import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from '../bin/modelpace.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE_CONFIG = path.join(REPO_ROOT, 'examples', 'multi-account.config.json');
const EXAMPLE_SNAPSHOT = path.join(REPO_ROOT, 'examples', 'multi-account.snapshot.json');
const FIXED_NOW = Date.parse('2026-11-23T07:05:00.000Z');
const BASE_ENV = { HOME: os.tmpdir(), XDG_DATA_HOME: path.join(os.tmpdir(), 'modelpace-plan-skill-none') };

async function cli(args, { env = BASE_ENV } = {}) {
  let out = '';
  const code = await runCli(args, {
    env,
    write: (text) => { out += text; },
    now: () => FIXED_NOW,
    signal: AbortSignal.abort(),
  });
  return { code, out };
}

function makeSkillDir(parentDir, name, content) {
  const dir = path.join(parentDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content, 'utf8');
  return dir;
}

test('CLI --help documents --skill-ref and --skill-copy in English', async () => {
  const { code, out } = await cli(['--help']);
  assert.equal(code, 0);
  assert.match(out, /--skill-ref\s+DIR/);
  assert.match(out, /--skill-copy\s+ID=DIR|--skill-copy\s+INSTANCE=DIR/);
});

test('plan without skill check flags preserves default JSON and text output (en & zh)', async () => {
  const baseArgs = [
    'plan', '--config', EXAMPLE_CONFIG, '--snapshot', EXAMPLE_SNAPSHOT,
    '--task', 'slice', '--tier', 'personal',
  ];
  const jsonRes = await cli([...baseArgs, '--format', 'json']);
  assert.equal(jsonRes.code, 0);
  const decision = JSON.parse(jsonRes.out);
  assert.equal('skillChecks' in decision, false);
  assert.equal(decision.action, 'run');
  assert.equal(decision.recommended.delegateReady, true);

  const enRes = await cli([...baseArgs, '--lang', 'en']);
  assert.equal(enRes.code, 0);
  assert.doesNotMatch(enRes.out, /Skill copy check/);

  const zhRes = await cli([...baseArgs, '--lang', 'zh']);
  assert.equal(zhRes.code, 0);
  assert.doesNotMatch(zhRes.out, /Skill 副本对照/);
});

test('a matching copy cannot turn an expired snapshot into a recommendation', async () => {
  const skill = path.join(REPO_ROOT, 'skills', 'modelpace');
  const base = [
    'plan', '--config', EXAMPLE_CONFIG, '--snapshot', EXAMPLE_SNAPSHOT,
    '--task', 'slice', '--tier', 'personal', '--now', '2026-11-23T07:35:00Z',
  ];
  const args = [...base, '--skill-ref', skill, '--skill-copy', `codex=${skill}`];
  const { skillChecks, ...checked } = JSON.parse((await cli([...args, '--format', 'json'])).out);
  assert.deepEqual(checked, JSON.parse((await cli([...base, '--format', 'json'])).out));
  assert.equal(checked.action, 'refresh');
  assert.equal(skillChecks.find((item) => item.instanceId === 'codex').status, 'match');
  assert.doesNotMatch((await cli(args)).out, /\[RECOMMENDED\]/);
});

test('plan validates --skill-ref and --skill-copy arguments strictly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-skill-args-'));
  try {
    const refDir = makeSkillDir(tmpDir, 'ref', '---\nname: demo\ndescription: demo\n---\nref body\n');
    const copyDir = makeSkillDir(tmpDir, 'copy', '---\nname: demo\ndescription: demo\n---\nref body\n');
    const base = ['plan', '--config', EXAMPLE_CONFIG, '--snapshot', EXAMPLE_SNAPSHOT, '--task', 'slice', '--tier', 'personal'];

    // Missing pair
    await assert.rejects(cli([...base, '--skill-ref', refDir]), /--skill-copy/);
    await assert.rejects(cli([...base, '--skill-copy', `codex=${copyDir}`]), /--skill-ref/);

    // Duplicate --skill-ref
    await assert.rejects(
      cli([...base, '--skill-ref', refDir, '--skill-ref', copyDir, '--skill-copy', `codex=${copyDir}`]),
      /Duplicate --skill-ref/,
    );

    // Duplicate instance in --skill-copy
    await assert.rejects(
      cli([...base, '--skill-ref', refDir, '--skill-copy', `codex=${copyDir}`, '--skill-copy', `codex=${refDir}`]),
      /Duplicate --skill-copy/,
    );

    // Empty arguments or malformed INSTANCE=DIR
    await assert.rejects(
      cli([...base, '--skill-ref', '', '--skill-copy', `codex=${copyDir}`]),
      /non-empty/,
    );
    await assert.rejects(
      cli([...base, '--skill-ref', '   ', '--skill-copy', `codex=${copyDir}`]),
      /non-empty/,
    );
    await assert.rejects(
      cli([...base, '--skill-ref', refDir, '--skill-copy', '']),
      /non-empty/,
    );
    await assert.rejects(
      cli([...base, '--skill-ref', refDir, '--skill-copy', 'codex']),
      /INSTANCE=DIR/,
    );
    await assert.rejects(
      cli([...base, '--skill-ref', refDir, '--skill-copy', `=${copyDir}`]),
      /missing instance/,
    );
    await assert.rejects(
      cli([...base, '--skill-ref', refDir, '--skill-copy', 'codex=']),
      /missing directory/,
    );
    await assert.rejects(
      cli([...base, '--skill-ref', refDir, '--skill-copy', 'codex=   ']),
      /missing directory/,
    );
    await assert.rejects(
      cli([...base, '--skill-ref', refDir, '--skill-copy']),
      /Missing value for --skill-copy/,
    );
    await assert.rejects(
      cli([...base, '--skill-copy', `codex=${copyDir}`, '--skill-ref']),
      /Missing value for --skill-ref/,
    );

    for (const malformed of [copyDir, '=' + copyDir, copyDir + '=x']) {
      await assert.rejects(
        cli([...base, '--skill-ref', refDir, '--skill-copy', malformed]),
        (err) => err.message.includes('--skill-copy') && !err.message.includes(copyDir),
      );
    }

    // Instance not in current plan's candidates
    await assert.rejects(
      cli([...base, '--skill-ref', refDir, '--skill-copy', `not-a-candidate=${copyDir}`]),
      /Unknown instance in --skill-copy/,
    );
    // review slot only has claude and codex, not antigravity
    await assert.rejects(
      cli([
        'plan', '--config', EXAMPLE_CONFIG, '--snapshot', EXAMPLE_SNAPSHOT,
        '--task', 'review', '--tier', 'personal',
        '--skill-ref', refDir, '--skill-copy', `antigravity=${copyDir}`,
      ]),
      /Unknown instance in --skill-copy/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('non-plan commands reject --skill-ref and --skill-copy', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-skill-other-cmds-'));
  try {
    const refDir = makeSkillDir(tmpDir, 'ref', '---\nname: demo\ndescription: demo\n---\nref\n');
    const copyDir = makeSkillDir(tmpDir, 'copy', '---\nname: demo\ndescription: demo\n---\nref\n');

    for (const cmd of ['init', 'validate', 'record', 'scores', 'speed', 'dashboard', 'serve']) {
      await assert.rejects(cli([cmd, '--skill-ref', refDir]), /Unknown option: --skill-ref/);
      await assert.rejects(cli([cmd, '--skill-copy', `codex=${copyDir}`]), /Unknown option: --skill-copy/);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('plan with --skill-ref and --skill-copy compares copies, preserves baseline plan, and formats JSON & EN/ZH text', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-skill-check-'));
  try {
    const refSecretBody = 'SECRET_SKILL_BODY_SHOULD_NOT_LEAK_IN_OUTPUT';
    const refContent = `---\nname: demo-skill\ndescription: Demo skill\n---\n${refSecretBody}\n`;
    const diffSecretBody = 'DIFFERENT_COPY_BODY_DO_NOT_LEAK';
    const diffContent = `---\nname: demo-skill\ndescription: Demo skill\ndisable-model-invocation: true\n---\n${diffSecretBody}\n`;

    const refDir = makeSkillDir(tmpDir, 'ref-dir', refContent);
    // Path containing '=' must be accepted
    const matchDirWithEquals = makeSkillDir(tmpDir, 'copy=with=equals', refContent);
    const diffDir = makeSkillDir(tmpDir, 'diff-dir', diffContent);

    const cfg = JSON.parse(fs.readFileSync(EXAMPLE_CONFIG, 'utf8'));
    // Add duplicate instanceId in worker slot to verify skillChecks deduplication & ordering
    cfg.slots.worker.candidates.push({
      id: 'codex-worker-alt',
      instanceId: 'codex',
      model: 'gpt-5.2-codex',
      effort: 'medium',
      priority: 5,
    });
    const cfgPath = path.join(tmpDir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');

    const baseArgs = [
      'plan', '--config', cfgPath, '--snapshot', EXAMPLE_SNAPSHOT,
      '--task', 'slice', '--tier', 'personal',
    ];
    const skillArgs = [
      '--skill-ref', refDir,
      '--skill-copy', `codex=${matchDirWithEquals}`,
      '--skill-copy', `claude=${diffDir}`,
    ];

    // 1. Baseline vs enabled JSON deep comparison (only top-level skillChecks added)
    const baselineJson = JSON.parse((await cli([...baseArgs, '--format', 'json'])).out);
    const enabledJsonRaw = (await cli([...baseArgs, ...skillArgs, '--format', 'json'])).out;
    const enabledJson = JSON.parse(enabledJsonRaw);

    const { skillChecks, ...withoutSkillChecks } = enabledJson;
    assert.deepEqual(withoutSkillChecks, baselineJson);
    assert.equal(enabledJson.recommended.delegateReady, true);

    assert.ok(Array.isArray(skillChecks));
    assert.deepEqual(
      skillChecks.map((item) => item.instanceId),
      ['codex', 'antigravity-pro', 'antigravity', 'claude'],
    );
    const byId = Object.fromEntries(skillChecks.map((item) => [item.instanceId, item]));
    assert.equal(byId.codex.status, 'match');
    assert.equal(byId.codex.invocation, 'unknown');
    assert.equal(byId.claude.status, 'different');
    assert.equal(byId.claude.invocation, 'manual-only');
    assert.equal(byId['antigravity-pro'].status, 'unknown');
    assert.equal(byId['antigravity-pro'].invocation, 'unknown');
    assert.equal(byId.antigravity.status, 'unknown');
    assert.equal(byId.antigravity.invocation, 'unknown');

    // No paths or file contents leaked in JSON
    for (const forbidden of [refDir, matchDirWithEquals, diffDir, refSecretBody, diffSecretBody]) {
      assert.equal(enabledJsonRaw.includes(forbidden), false, `JSON output must not contain ${forbidden}`);
    }

    // 2. English text output
    const baselineEn = (await cli([...baseArgs, '--lang', 'en'])).out;
    const enabledEn = (await cli([...baseArgs, ...skillArgs, '--lang', 'en'])).out;
    assert.ok(enabledEn.startsWith(baselineEn));
    assert.match(enabledEn, /files compared only/i);
    assert.match(enabledEn, /not verified|unverified/i);
    assert.match(enabledEn, /\*\s+\[RECOMMENDED\]\s+codex:\s+files match,/);
    assert.match(enabledEn, /^-\s+claude:\s+files differ, declares manual-only/m);
    assert.match(enabledEn, /^-\s+antigravity:\s+files unknown,\s+auto-invocation unverified/m);
    for (const forbidden of [refDir, matchDirWithEquals, diffDir, refSecretBody, diffSecretBody]) {
      assert.equal(enabledEn.includes(forbidden), false, `EN output must not contain ${forbidden}`);
    }

    // 3. Chinese text output
    const baselineZh = (await cli([...baseArgs, '--lang', 'zh'])).out;
    const enabledZh = (await cli([...baseArgs, ...skillArgs, '--lang', 'zh'])).out;
    assert.ok(enabledZh.startsWith(baselineZh));
    assert.match(enabledZh, /仅比对文件/);
    assert.match(enabledZh, /未证实/);
    assert.match(enabledZh, /\*\s+\[推荐\]\s+codex:\s+文件相同/);
    assert.match(enabledZh, /^-\s+claude:\s+文件不同，声明禁用模型自行调用/m);
    assert.match(enabledZh, /^-\s+antigravity:\s+文件未知，自动调用未核实/m);
    for (const forbidden of [refDir, matchDirWithEquals, diffDir, refSecretBody, diffSecretBody]) {
      assert.equal(enabledZh.includes(forbidden), false, `ZH output must not contain ${forbidden}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
