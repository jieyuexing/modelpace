import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { runCli } from '../bin/modelpace.mjs';
import { handleJsonRpcMessage, handleToolCall } from '../bin/modelpace-mcp.mjs';
import { gatherDispatchInputs } from '../src/context.mjs';
import { starterPolicy } from '../src/core/policy.mjs';
import { startMockT3Server } from './helpers/mock-t3-server.mjs';

const NOW = Date.parse('2026-11-23T07:05:00Z');
const ENV = { MODELPACE_SCORES: fileURLToPath(new URL('./absent-scores.jsonl', import.meta.url)), MODELPACE_TOKEN: 'secret-token' };
const SERVER_CONFIG = {
  environment: { environmentId: 'laptop', label: 'laptop' },
  providers: [{
    instanceId: 'codex', driver: 'codex', enabled: true, installed: true, status: 'ready',
    auth: { status: 'authenticated' },
    models: [{ id: 'gpt-5.3-codex' }],
    usageLimits: {
      checkedAt: new Date(NOW).toISOString(),
      windows: [
        { id: 'primary', kind: 'session', usedPercent: 15, resetsAt: '2026-11-23T11:00:00Z', windowDurationMins: 300 },
        { id: 'secondary', kind: 'weekly', usedPercent: 40, resetsAt: '2026-11-28T07:00:00Z', windowDurationMins: 10080 },
      ],
    },
  }],
};

const HOST_RESOURCES = {
  sampledAt: NOW, cpuCount: 8, cpuUtilization: 0.9, availableMemoryBytes: 8, totalMemoryBytes: 16,
};
const pressure = { memory: 'none', cpu: 'none', io: 'none', disk: 'none' };
const machine = (label, metrics = {}) => ({
  environmentId: label,
  label,
  platform: 'linux',
  machine: {
    pressure, cpuCount: 8, cpuUsedPercent: 10, memoryAvailableGb: 8, memoryTotalGb: 16, diskFreeGb: 20,
    ...metrics,
  },
});

async function cli(args, { stdin, env = ENV } = {}) {
  let out = '';
  const code = await runCli(['plan', ...args], {
    env, now: () => NOW, stdin: Readable.from(stdin === undefined ? [] : [stdin]), write: (s) => { out += s; },
  });
  return { code, out };
}

function mcp(args) {
  return handleToolCall('dispatch_plan', args, { env: ENV, now: () => NOW });
}

test('live origin keeps the quota decision intact and names the roomiest linked machine', async (t) => {
  const server = await startMockT3Server({ serverConfigPayload: SERVER_CONFIG, getHostResources: () => HOST_RESOURCES });
  t.after(() => server.close());
  const baseline = await mcp({ snapshot: SERVER_CONFIG, task: 'slice' });
  assert.equal(baseline.action, 'run');
  assert.equal(baseline.machines, null);

  const others = [
    machine('laptop'),
    machine('small'),
    machine('desktop', { cpuCount: 16, cpuUsedPercent: 40, memoryAvailableGb: 15 }),
    machine('busy', { cpuCount: 64, pressure: { ...pressure, io: 'elevated' } }),
  ];
  const cliArgs = ['--t3-origin', server.origin, '--task', 'slice', '--machines', '-'];
  const { code, out } = await cli([...cliArgs, '--format', 'json'], { stdin: JSON.stringify(others) });
  assert.equal(code, 0);
  assert.equal(server.connectionCount, 1);
  assert.deepEqual(server.requests, [
    { tag: 'server.getConfig', payload: {} }, { tag: 'server.getHostResources', payload: {} },
  ]);
  const { machines, ...quotaDecision } = JSON.parse(out);
  const { machines: ignored, ...baselineQuota } = baseline;
  assert.deepEqual(quotaDecision, baselineQuota);
  assert.deepEqual(machines.local, {
    environmentId: 'laptop', label: 'laptop', busy: true, reasons: ['CPU usage is at least 90%.'],
    cpuCount: 8, cpuUsedPercent: 90, memoryAvailablePercent: 50, sampledAt: NOW,
  });
  assert.deepEqual(machines.others.map((entry) => entry.environmentId), ['small', 'desktop', 'busy']);
  assert.equal(machines.roomiest.environmentId, 'desktop');
  assert.match(machines.hint, /laptop is busy.*desktop.*local quota.*provider.*project/);
  assert.deepEqual((await mcp({ t3Origin: server.origin, machines: others, task: 'slice' })).machines, machines);
  const text = await cli([...cliArgs, '--lang', 'zh'], { stdin: JSON.stringify(others) });
  assert.match(text.out, /laptop.*繁忙.*desktop.*本机额度.*提供方.*项目/);
});

test('busy host hints cover missing readings, all busy, and incomplete readings', async (t) => {
  const server = await startMockT3Server({ serverConfigPayload: SERVER_CONFIG, getHostResources: () => HOST_RESOURCES });
  t.after(() => server.close());
  const t3Origin = server.origin;
  const noOthers = (await mcp({ t3Origin })).machines;
  assert.equal(noOthers.roomiest, null);
  assert.match(noOthers.hint, /t3_environment_links.*t3_environment_read.*machines/);
  const full = (await mcp({
    t3Origin,
    machines: [machine('desktop', { memoryAvailableGb: 1 }), machine('server', { cpuUsedPercent: 95 })],
  })).machines;
  assert.equal(full.roomiest, null);
  assert.ok(full.others.every((entry) => entry.busy));
  assert.match(full.hint, /other machines are also busy/);
  const incomplete = (await mcp({
    t3Origin,
    machines: [machine('desktop', { cpuUsedPercent: null, memoryAvailableGb: 0, memoryTotalGb: 0 })],
  })).machines;
  assert.equal(incomplete.others[0].busy, null);
  assert.equal(incomplete.roomiest, null);
  assert.match(incomplete.hint, /no other machine has confirmed spare capacity/);
});

test('an idle live host leaves CLI text byte-for-byte unchanged, even in Chinese', async (t) => {
  const server = await startMockT3Server({
    serverConfigPayload: SERVER_CONFIG,
    getHostResources: () => ({ ...HOST_RESOURCES, cpuUtilization: 0.89, availableMemoryBytes: 1, totalMemoryBytes: 10 }),
  });
  t.after(() => server.close());
  for (const lang of ['en', 'zh']) {
    const offline = await cli(['--snapshot', '-', '--lang', lang], { stdin: JSON.stringify(SERVER_CONFIG) });
    const live = await cli(['--t3-origin', server.origin, '--lang', lang]);
    assert.deepEqual(live, offline);
  }
  assert.equal((await mcp({ t3Origin: server.origin })).machines.local.busy, false);
});

test('machine inputs report an indexed field error over CLI and MCP', async () => {
  const invalid = [machine('desktop'), machine('server', { cpuUsedPercent: 101 })];
  const expected = /machines\[1\]\.machine\.cpuUsedPercent/;
  await assert.rejects(cli(['--snapshot', 'examples/sample-snapshot.json', '--machines', '-'], {
    stdin: JSON.stringify(invalid),
  }), expected);
  const response = await handleJsonRpcMessage({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'dispatch_plan', arguments: { snapshot: SERVER_CONFIG, machines: invalid } },
  }, { env: ENV, now: () => NOW });
  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0].text, expected);
  await assert.rejects(mcp({ snapshot: SERVER_CONFIG, machines: null }), /machines must be an array/);
  await assert.rejects(cli(['--snapshot', '-', '--machines', '-']), /--snapshot and --machines cannot both read from stdin/);
});

test('resource errors, missing method and no reply leave quota intact with a bounded wait', async (t) => {
  const baseline = await mcp({ snapshot: SERVER_CONFIG });
  const variants = [
    ['RPC error', () => { throw new Error('Resources unavailable'); }],
    ['missing method', undefined],
    ['no reply', () => undefined],
  ];
  for (const [name, getHostResources] of variants) {
    await t.test(name, async (st) => {
      const readResources = name === 'no reply' ? () => {
        // 资源请求挂起时跨过额度新鲜度上限，本次计划仍按额度读完时的时刻判断。
        clock = NOW + 60 * 60 * 1000;
        return undefined;
      } : getHostResources;
      let clock = NOW;
      const server = await startMockT3Server({ serverConfigPayload: SERVER_CONFIG, getHostResources: readResources });
      st.after(() => server.close());
      const start = performance.now();
      const live = await handleToolCall('dispatch_plan', { t3Origin: server.origin }, { env: ENV, now: () => clock });
      assert.deepEqual(live, baseline);
      assert.deepEqual(server.requests.map((r) => r.tag), ['server.getConfig', 'server.getHostResources']);
      assert.ok(performance.now() - start < 4_000);
    });
  }
});

test('an input reading for this environment is the fallback when live telemetry fails', async (t) => {
  const server = await startMockT3Server({ serverConfigPayload: SERVER_CONFIG });
  t.after(() => server.close());
  const machines = [
    machine('laptop', { pressure: { ...pressure, io: 'severe' }, cpuUsedPercent: null, memoryAvailableGb: 0, memoryTotalGb: 0 }),
    machine('desktop'),
    { environmentId: 'older', label: 'older' },
  ];
  const res = (await mcp({ t3Origin: server.origin, machines })).machines;
  assert.equal(res.local.busy, true);
  assert.equal(res.local.sampledAt, null);
  assert.equal(res.roomiest.environmentId, 'desktop');
  assert.deepEqual(res.others.map((entry) => entry.environmentId), ['desktop', 'older']);
  assert.equal(res.others[1].busy, null);
});

test('live data without load percentages also falls back to the input reading', async (t) => {
  const server = await startMockT3Server({
    serverConfigPayload: SERVER_CONFIG,
    getHostResources: () => ({ sampledAt: NOW, cpuCount: 8, cpuUtilization: null, availableMemoryBytes: null, totalMemoryBytes: null }),
  });
  t.after(() => server.close());
  const { local } = (await mcp({ t3Origin: server.origin, machines: [machine('laptop', { cpuUsedPercent: 95 })] })).machines;
  assert.equal(local.busy, true);
  assert.equal(local.cpuUsedPercent, 95);
});

test('a wrapped T3 config identifies the local machine, and labels stay on one trimmed line', async () => {
  const snapshot = {
    _tag: 'Success',
    value: { ...SERVER_CONFIG, environment: { environmentId: 'laptop', label: '\nmy\r\n laptop\u0007' } },
  };
  const { machines } = await mcp({
    snapshot,
    machines: [machine('laptop', { cpuUsedPercent: 95 }), { ...machine('desktop'), label: ' big\u2028desktop\n' }],
  });
  assert.deepEqual(machines.others.map((entry) => entry.environmentId), ['desktop']);
  assert.match(machines.hint, /^my laptop is busy.* on big desktop \(/);
  await assert.rejects(mcp({ snapshot, machines: [{ ...machine('desktop'), label: '\u0007' }] }), /machines\[0\]\.label/);
});

test('the T3 connection closes before local speed logs are scanned', async (t) => {
  const server = await startMockT3Server({ serverConfigPayload: SERVER_CONFIG, getHostResources: () => HOST_RESOURCES });
  t.after(() => server.close());
  const originalClose = WebSocket.prototype.close;
  let closed = false;
  WebSocket.prototype.close = function close(...args) {
    if (this.url.startsWith(server.origin.replace(/^http/, 'ws'))) closed = true;
    return originalClose.apply(this, args);
  };
  t.after(() => { WebSocket.prototype.close = originalClose; });
  let closedAtScan = null;
  await gatherDispatchInputs({
    policy: starterPolicy(), origin: server.origin, bearer: 'secret-token', inspectMachines: true, speedScan: true,
    scoresPath: ENV.MODELPACE_SCORES, now: () => NOW, env: ENV,
    scan: { cache: false, get providers() { closedAtScan ??= closed; return []; } },
  });
  assert.equal(closedAtScan, true);
});
