import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../bin/modelpace.mjs';
import { starterPolicy } from '../src/core/policy.mjs';

const record = JSON.parse(fs.readFileSync(new URL('../examples/record.example.json', import.meta.url), 'utf8'));
const identity = 'codex/gpt-5.3-codex/high/default';

async function cli(args, env = {}) {
  let output = '';
  assert.equal(await runCli(args, { env, write: (text) => { output += text; } }), 0);
  return output;
}

test('scores --by-pair 按原始评分标签统计记录，只输出分组汇总', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modelpace-pairs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scores = path.join(dir, 'pair-scores.jsonl');
  const config = path.join(dir, 'pair-config.json');
  const entry = { ...record, title: 'fixture-private-title', note: '/fixture/private/path', durationMin: 8, quotaDelta: 2 };
  const unsuccessful = { ...entry, accepted: false, firstPass: false };
  const records = [
    entry,
    {
      ...entry,
      executor: { ...entry.executor, model: 'alias-model', site: 'remote' },
      executedModel: 'reported-reroute',
      firstPass: true, reworkRounds: 1, durationMin: 12, quotaDelta: null,
    },
    { ...unsuccessful, outcome: 'failed', reworkRounds: 3, durationMin: 40, quotaDelta: 0 },
    { ...entry, scopeViolation: true, durationMin: 20, quotaDelta: -2 },
    { ...unsuccessful, outcome: 'interrupted', durationMin: null, quotaDelta: null },
    { ...unsuccessful, outcome: 'cancelled', reworkRounds: 9, durationMin: 1000, quotaDelta: 1000 },
    { ...entry, scorer: 'Orchestrator', durationMin: null, quotaDelta: null },
    { ...entry, task: 'review' },
    { ...entry, executor: { ...entry.executor, model: 'another-model' } },
    { ...unsuccessful, scorer: 'orchestrator ', outcome: 'cancelled' },
  ];
  const ledger = records.map((row) => JSON.stringify(row)).join('\n') + '\n';
  fs.writeFileSync(scores, ledger);
  fs.writeFileSync(config, JSON.stringify({
    ...starterPolicy(),
    scoring: { minSamples: 4, aliases: { model: { 'alias-model': record.executor.model } } },
  }));

  const args = ['scores', '--scores', scores, '--config', config];
  const summary = JSON.parse(await cli([...args, '--by-pair', '--format', 'json']));
  assert.deepEqual(Object.keys(summary).sort(), ['cancelledRecords', 'minSamples', 'pairs', 'totalRecords', 'validRecords']);
  assert.equal(summary.totalRecords, 10);
  assert.equal(summary.validRecords, 8);
  assert.equal(summary.cancelledRecords, 2);
  assert.equal(summary.minSamples, 4);
  assert.equal(summary.pairs.length, 5);
  const pair = summary.pairs.find((row) => row.task === 'slice' && row.identity === identity && row.scorer === 'orchestrator');
  assert.deepEqual(pair, {
    task: 'slice', identity, scorer: 'orchestrator', validRecords: 5, cancelledRecords: 1,
    successfulRecords: 2, firstPassRecords: 1, firstPassConflicts: 1, reworkRounds: 4, reworkedRecords: 2,
    durationMedianMin: 16, durationSamples: 4, quotaDeltaMedian: 0, quotaDeltaSamples: 3, lowSample: false,
  });
  const missing = summary.pairs.find((row) => row.scorer === 'Orchestrator');
  assert.deepEqual(
    [missing.validRecords, missing.durationMedianMin, missing.durationSamples, missing.quotaDeltaMedian, missing.quotaDeltaSamples, missing.lowSample],
    [1, null, 0, null, 0, true],
  );
  const onlyCancelled = summary.pairs.find((row) => row.scorer === 'orchestrator ');
  assert.deepEqual([onlyCancelled.validRecords, onlyCancelled.cancelledRecords, onlyCancelled.lowSample], [0, 1, true]);
  assert.ok(summary.pairs.some((row) => row.task === 'review' && row.scorer === 'orchestrator' && row.identity === identity));
  assert.ok(summary.pairs.some((row) => row.task === 'slice' && row.scorer === 'orchestrator' && row.identity === 'codex/another-model/high/default'));

  const en = await cli([...args, '--by-pair']);
  const zh = await cli([...args, '--by-pair', '--lang', 'zh']);
  assert.match(en, /First-pass flag conflicts with rework on 1 record/);
  assert.match(zh, /首过标记与返工记录冲突 1 条/);
  assert.match(en, /Low sample/);
  assert.match(en, /0 pp \(3\/5 recorded, 2 missing\)/);
  assert.match(zh, /样本不足/);
  assert.match(zh, /0 个百分点（覆盖 3\/5，缺失 2）/);
  for (const output of [JSON.stringify(summary), en, zh]) {
    assert.doesNotMatch(output, /task-123|fixture-private-title|\/fixture\/private\/path|pair-scores\.jsonl|pair-config\.json|reported-reroute/);
  }
  assert.equal(fs.readFileSync(scores, 'utf8'), ledger);
  const legacy = JSON.parse(await cli([...args, '--format', 'json']));
  assert.equal(legacy.records.length, 10);
  assert.ok(legacy.ranking);
  assert.equal('pairs' in legacy, false);
});

test('scores --by-pair 处理空账本，其他命令拒绝该参数', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modelpace-pairs-empty-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { XDG_DATA_HOME: dir, LOCALAPPDATA: dir };
  const scores = path.join(dir, 'empty.jsonl');
  fs.writeFileSync(scores, '');
  const args = ['scores', '--by-pair', '--scores', scores];
  assert.deepEqual(JSON.parse(await cli([...args, '--format', 'json'], env)), {
    totalRecords: 0, validRecords: 0, cancelledRecords: 0, minSamples: 5, pairs: [],
  });
  assert.match(await cli([...args, '--lang', 'zh'], env), /暂无评分记录/);
  for (const cmd of ['plan', 'record', 'speed', 'dashboard', 'serve', 'validate', 'init']) {
    await assert.rejects(() => cli([cmd, '--by-pair'], env), /Unknown option: --by-pair/);
  }
});

test('组合报表拒绝多余参数，坏账本只报行号，不回显原文', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modelpace-pairs-invalid-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'records.jsonl');
  const args = ['scores', '--by-pair', '--scores', file];
  await assert.rejects(cli([...args, 'false']), /positional/);
  await assert.rejects(cli([...args, 'review']), /positional/);
  const lines = [0.1, 0.2].map(quotaDelta => JSON.stringify({ ...record, quotaDelta }));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  assert.match(await cli(args), /0\.15 pp/);
  for (const badLine of ['private-title-invalid', '{"private-title-invalid":true}']) {
    fs.writeFileSync(file, [...lines, badLine].join('\n'));
    await assert.rejects(cli(args), (error) => {
      assert.match(error.message, /line 3/);
      assert.doesNotMatch(error.message, /private-title/);
      return true;
    });
  }
});
