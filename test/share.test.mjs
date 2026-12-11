import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addToBins,
  binsToPairs,
  collectSpeedFromT3,
  findChrome,
  hideSpeedRows,
  rankSpeedRows,
  renderSharePng,
  resolveWindow,
} from '../src/index.mjs';
import { withT3Session } from '../src/adapters/t3-auto.mjs';
import { runCli } from '../bin/modelpace.mjs';
import { renderDashboardHtml } from '../src/index.mjs';
import { runDashboardClient } from './helpers/fake-dom.mjs';

const NOW = Date.parse('2026-12-11T04:00:00Z');

function speedRow(provider, model, rate, count) {
  const bins = new Map();
  for (let i = 0; i < count; i++) addToBins(bins, rate);
  const pairs = binsToPairs(bins);
  return { provider, model, outputTokens: count * 2000, firstMs: NOW - 1000, lastMs: NOW, long: pairs, all: pairs, short: [] };
}

const ROWS = [
  speedRow('claude', 'claude-opus-5-5', 100, 30),
  speedRow('opencode', 'gemini-4-neon', 90, 25),
  speedRow('pi', 'local/private-model', 40, 30),
  speedRow('claude', 'claude-haiku-4-5-20251001', 145, 2),
];

function fakeT3(summary, calls = []) {
  return {
    session: async (options, use) => use({ origin: 'http://127.0.0.1:1', bearer: 'token' }).finally(() => calls.push(options.scope)),
    connect: async () => ({
      call: async (tag, payload) => {
        calls.push([tag, payload]);
        return { _tag: 'Success', value: summary };
      },
      close() {},
    }),
  };
}

test('resolveWindow counts today as the last of N days and validates dates', () => {
  assert.deepEqual(resolveWindow({ days: 7, now: NOW, timeZone: 'Asia/Shanghai' }), {
    sinceDay: '2026-12-05',
    untilDay: '2026-12-11',
    timeZone: 'Asia/Shanghai',
  });
  assert.equal(resolveWindow({ sinceDay: '2026-11-01', untilDay: '2026-11-30', timeZone: 'UTC' }).sinceDay, '2026-11-01');
  assert.throws(() => resolveWindow({ sinceDay: '12-01' }), /--since must be YYYY-MM-DD/);
  assert.throws(() => resolveWindow({ sinceDay: '2026-12-09', untilDay: '2026-12-01' }), /must not be after/);
});

test('collectSpeedFromT3 asks T3 for the window and ranks its rows with the dispatch scores T3 returns', async () => {
  const calls = [];
  const summary = { requestSpeed: ROWS, dispatchScores: [{ provider: 'claude', model: 'claude-opus-5-5', successes: 9, total: 10 }], accessRequests: [{ provider: 'codex' }] };
  const speed = await collectSpeedFromT3({ days: 7, sinceDay: '2026-12-01', untilDay: '2026-12-07', now: NOW, ...fakeT3(summary, calls) });
  assert.deepEqual(calls[0][0], 'server.getUsageSummary');
  assert.equal(calls[0][1].sinceDay, '2026-12-01');
  assert.equal(calls[0][1].untilDay, '2026-12-07');
  assert.equal(calls.at(-1), 'diagnostics:read');
  assert.deepEqual(speed.ranking.map((row) => row.model), ['claude-haiku-4-5-20251001', 'claude-opus-5-5', 'gemini-4-neon', 'local/private-model']);
  assert.deepEqual(speed.ranking.find((row) => row.model === 'claude-opus-5-5').dispatch, { successes: 9, total: 10 });
  assert.match(speed.warnings[0], /codex/);
  assert.equal(speed.sinceDay, '2026-12-01');
});

test('collectSpeedFromT3 explains a T3 server that reports no request speed', async () => {
  await assert.rejects(() => collectSpeedFromT3({ now: NOW, ...fakeT3({ buckets: [] }) }), { code: 'T3_NO_REQUEST_SPEED' });
});

test('hideSpeedRows drops rows by provider/model substring and keeps the rest ranked', () => {
  const speed = { ranking: rankSpeedRows(ROWS), metrics: {} };
  const shown = hideSpeedRows(speed, ['PI/', ' neon ']);
  assert.deepEqual(shown.ranking.map((row) => row.model), ['claude-haiku-4-5-20251001', 'claude-opus-5-5']);
  assert.equal(hideSpeedRows(speed, ['']), speed);
});

test('withT3Session issues a session with the asked scope and revokes it even when the callback fails', async () => {
  const commands = [];
  const run = async (_file, args) => {
    commands.push(args.includes('--scope') ? `${args.slice(0, 3).join(' ')} ${args[args.indexOf('--scope') + 1]}` : args.slice(0, 4).join(' '));
    return { stdout: JSON.stringify({ token: 'tok', sessionId: 'sess-1' }) };
  };
  await assert.rejects(
    () => withT3Session({ scope: 'diagnostics:read', origin: 'http://127.0.0.1:1', cli: { file: 't3', args: [], env: {} }, baseDir: '/nonexistent', run }, async () => { throw new Error('boom'); }),
    /boom/,
  );
  assert.deepEqual(commands, ['auth session issue diagnostics:read', 'auth session revoke sess-1']);
});

test('speed CLI rejects a window without --source t3 and a png without --out', async () => {
  const write = () => {};
  await assert.rejects(() => runCli(['speed', '--since', '2026-12-01'], { write }), /need --source t3/);
  await assert.rejects(() => runCli(['speed', '--format', 'png'], { write }), /needs --out/);
  await assert.rejects(() => runCli(['speed', '--source', 'nope'], { write }), /--source must be/);
});

test('renderSharePng draws a 2x PNG from the ranking in either language, and refuses an empty one', { skip: (() => { try { findChrome(); return false; } catch { return 'no Chrome'; } })() }, async () => {
  const speed = { days: 7, sinceDay: '2026-12-05', untilDay: '2026-12-11', warnings: [], ranking: rankSpeedRows(ROWS.slice(0, 2)) };
  for (const lang of ['en', 'zh']) {
    const png = await renderSharePng({ speed, lang, now: NOW });
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    assert.equal(png.readUInt32BE(16), 2400);
  }
  await assert.rejects(() => renderSharePng({ speed: { ...speed, ranking: [] }, lang: 'en', now: NOW }), /No rows to draw/);
});

test('the client names models and clients like the T3 usage page did', async () => {
  const cases = [
    ['claude', 'claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (high)', 'Claude Code'],
    ['claude', 'claude-haiku-4-5-20251001', 'Claude Haiku 4.5', 'Claude Code'],
    ['codex', 'gpt-oss-120b-medium', 'GPT-OSS 120B (medium)', 'Codex'],
    ['grok', 'grok-4.6-build', 'Grok 4.6', 'Grok CLI'],
    ['opencode', 'deepseek-flash', 'DeepSeek V4.1 Flash', 'OpenCode'],
    ['pi', 'lmstudio/qwen4-35b-a3b', 'Qwen4 35B A3b', 'Pi'],
    ['cursor', 'gpt-6.1-sol', 'GPT-6.1 Sol', 'Cursor'],
    ['muse', 'deepseek-v4-pro', 'DeepSeek V4 Pro', 'Muse Code'],
  ];
  const ranking = rankSpeedRows(cases.map(([provider, model], index) => speedRow(provider, model, 100 - index * 5, 25)));
  const page = runDashboardClient(renderDashboardHtml({ speedRanking: ranking, options: { now: NOW } }));
  await page.buttons('Speed Leaderboard')[0].click();
  await page.buttons('Share Image')[0].click();
  await page.flush();
  for (const [, , name, channel] of cases) {
    assert.ok(page.drawn.texts.includes(name), name);
    assert.ok(page.drawn.texts.includes(channel), channel);
  }
});
