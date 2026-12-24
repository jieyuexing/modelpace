#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizePolicy,
  starterPolicy,
  appendDispatchRecord,
  collectDispatchScores,
  formatDispatchScores,
  formatDecisionText,
  collectSpeed,
  collectSpeedFromT3,
  formatSpeedText,
  hideSpeedRows,
  renderSharePng,
  renderDashboardHtml,
  startDashboardServer,
} from '../src/index.mjs';
import { formatMachineHint } from '../src/core/machines.mjs';
import { collectDispatchPairScores, formatDispatchPairScores } from '../src/core/scores.mjs';
import { planDispatch, resolveDays, resolveT3RefreshTimeoutMsFromSources } from '../src/context.mjs';

const HELP_EN = `modelpace - Multi-model dispatch, quota pacing & acceptance scoring for T3 Code

Usage:
  modelpace plan [options]       Recommend the best delegate_task target
  modelpace record --json FILE|- [--format text|json] Append a dispatch acceptance record (JSONL)
  modelpace scores [options]     Summarize and rank acceptance scores
  modelpace speed [options]      Local Speed leaderboard from session logs
  modelpace dashboard [options]  Write a self-contained HTML dashboard (quota, speed, scores)
  modelpace serve [options]      Serve the live dashboard on localhost
  modelpace validate --config F  Validate a dispatch.config.json (schemaVersion 2)
  modelpace init [--out FILE]    Print or write a starter dispatch.config.json

Plan options:
  --config FILE         Path to dispatch.config.json (or MODELPACE_CONFIG)
  --slot SLOT           Target slot name (defaults via taskToSlot)
  --task TASK           general | research | review | slice | long (default: general)
  --tier TIER           Sensitivity / permission tier
  --wait-minutes N      Max minutes willing to wait for a reset (0..1440)
  --claude-model ID     Optional Claude model family (e.g. sonnet, opus)
  --snapshot FILE|-     Usage snapshot JSON file (v2, T3 getConfig, v1, or Claude JSON)
  --machines FILE|-     Array of t3_environment_read results for machine load hints (plan only)
  --budget FILE         Optional pay-as-you-go budget overlay JSON file
  --t3-origin URL       Live T3 server origin (or MODELPACE_ORIGIN)
  --t3-token TOKEN      Bearer token for T3 server (or MODELPACE_TOKEN)
  --t3-token-cmd CMD    Command to mint a short-lived bearer token (or MODELPACE_TOKEN_CMD)
  --t3-auto             Discover the local T3 Code and use a 2-minute session (or MODELPACE_AUTO=1)
  --t3-refresh-timeout N  Max seconds to refresh stale/missing quota via T3 and poll (default: 0, off; or MODELPACE_T3_REFRESH_TIMEOUT)
  --scores FILE         JSONL acceptance scores file (or MODELPACE_SCORES; default: $XDG_DATA_HOME/modelpace/scores.jsonl)
  --speed FILE          Optional speed metrics JSON ({ "<model>": { "longRate": 120 } })
  --speed-scan          Measure Speed from local session logs and use it as a tie-breaker
  --days N              Speed window in days (default: 30)
  --now ISO             Evaluate at this instant instead of the current time (replays a saved snapshot)
  --format text|json    Output format (default: text)
  --lang en|zh          Output language (default: en)
  --skill-ref DIR       Reference skill directory for read-only copy comparison (requires --skill-copy)
  --skill-copy ID=DIR   Repeatable instanceId=dir copy to compare against --skill-ref

Scores options:
  --by-pair             Summarize rework, duration and quota by task, executor identity and scorer label
  --scores FILE         Acceptance ledger (or MODELPACE_SCORES)
  --config FILE         Policy with scoring aliases and sample threshold (or MODELPACE_CONFIG)
  --format text|json    Output format (default: text)
  --lang en|zh          Output language (default: en)

Speed options:
  --days N              Window in days (default: 30; today counts as the last day)
  --source local|t3     local: scan session logs (default); t3: ask the local T3 Code for its usage (Claude Code, Codex, OpenCode, Antigravity, Pi ...)
  --since DAY --until DAY   Exact window YYYY-MM-DD (needs --source t3)
  --hide TEXT[,TEXT]    Leave out rows whose provider/model contains TEXT (case-insensitive)
  --t3-origin URL       T3 server origin for --source t3 (default: the running local server)
  --format text|json|html|png   Output format (default: text); png is the 1200px @2x Share Image, needs --out and Chrome or Chromium (MODELPACE_CHROME)
  --lang en|zh          Language of text output and the png
  --out FILE            Write the output to FILE instead of stdout
  --scores FILE         Add the Dispatch Pass column from an acceptance ledger

Dashboard / serve options:
  Accept the plan options above (snapshot source, --scores, --days, --task, ...).
  dashboard --out FILE  Write HTML to FILE (default: stdout)
  serve --port N        Listen on 127.0.0.1:N (default: 0, a free port)

Next steps:
  1. modelpace plan --t3-auto --task slice            Ask the local T3 Code for a recommendation
     (offline replay: plan --snapshot examples/sample-snapshot.json --now 2026-11-23T07:05:00Z --task slice)
  2. Read the "Action:" line: run -> pass the printed delegate_task target; refresh -> see the hint in the reasons
  3. After verifying the delegated result: modelpace record --json record.json   (template: examples/record.example.json)
  Agents: read AGENTS.md; field reference: docs/SCHEMA.md
`;

const HELP_ZH = `modelpace - 面向 T3 Code 的多模型派发、节奏门控与验收评分引擎

用法：
  modelpace plan [选项]          推荐最合适的 delegate_task 目标
  modelpace record --json FILE|- 追加一条派发验收记录（JSONL）
  modelpace scores [选项]        汇总并排序历史验收评分
  modelpace speed [选项]         从本机会话日志统计 Speed 排行
  modelpace dashboard [选项]     输出自包含 HTML 仪表盘（额度、速度、评分）
  modelpace serve [选项]         在本机启动实时仪表盘
  modelpace validate --config F  校验 dispatch.config.json (schemaVersion 2)
  modelpace init [--out FILE]    输出或写入初始配置模板

评分选项：
  --by-pair             按任务类型、执行身份和评分标签汇总返工、耗时与额度（仅 scores）
  --scores FILE         验收账本（或 MODELPACE_SCORES）
  --config FILE         提供执行身份别名与样本门槛的配置（或 MODELPACE_CONFIG）
  --format text|json    输出格式（默认 text）
  --lang en|zh          输出语言（默认 en）

下一步：
  1. modelpace plan --t3-auto --task slice --lang zh   向本机 T3 Code 要一个派发建议
     （离线回放：plan --snapshot examples/sample-snapshot.json --now 2026-11-23T07:05:00Z --task slice）
  2. 看 "建议动作" 一行：run 就把打印的 delegate_task target 交给 delegate_task；refresh 看理由里的提示
  3. 独立验证结果后记录：modelpace record --json record.json（模板：examples/record.example.json）
  --machines FILE|-     传入 t3_environment_read 结果的 JSON 数组，用于机器忙闲提示（仅 plan）
  其他选项见英文帮助（modelpace --help）；Agent 请读 AGENTS.md
`;

async function readStdin(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

function readJsonFile(filePath, hint) {
  let raw;
  try {
    raw = fs.readFileSync(path.resolve(filePath), 'utf8');
  } catch (error) {
    throw new Error(`Cannot read ${filePath}: ${error.code ?? error.message}${hint ? ` (${hint})` : ''}`);
  }
  return parseJson(raw, filePath);
}

function parseFlags(args, valueFlags, booleanFlags = [], repeatableFlags = []) {
  const opts = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (booleanFlags.includes(arg)) {
      opts[arg.slice(2)] = true;
      continue;
    }
    if (valueFlags.includes(arg) || repeatableFlags.includes(arg)) {
      const val = args[i + 1];
      if (val === undefined || (val.startsWith('--') && val !== '-')) {
        throw new Error(`Missing value for ${arg}`);
      }
      const key = arg.slice(2);
      if (repeatableFlags.includes(arg)) {
        (opts[key] ??= []).push(val);
      } else {
        opts[key] = val;
      }
      i++;
      continue;
    }
    if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`);
    }
    positional.push(arg);
  }
  return { opts, positional };
}

/** 解析并校验可选的 --skill-ref 与可重复的 --skill-copy INSTANCE=DIR 参数。 */
function parseSkillCheckArgs(skillRefs = [], skillCopies = []) {
  if (skillRefs.length === 0 && skillCopies.length === 0) return null;
  if (skillRefs.length > 1) {
    throw new Error('Duplicate --skill-ref option (expected at most one)');
  }
  if (skillRefs.length === 0) {
    throw new Error('--skill-copy requires --skill-ref DIR');
  }
  if (skillCopies.length === 0) {
    throw new Error('--skill-ref requires at least one --skill-copy INSTANCE=DIR');
  }
  const reference = skillRefs[0];
  if (typeof reference !== 'string' || reference.trim() === '') {
    throw new Error('--skill-ref requires a non-empty directory');
  }
  const copies = new Map();
  for (const entry of skillCopies) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error('--skill-copy requires a non-empty INSTANCE=DIR');
    }
    const eqIdx = entry.indexOf('=');
    if (eqIdx === -1) {
      throw new Error(`Invalid --skill-copy: expected INSTANCE=DIR`);
    }
    const instanceId = entry.slice(0, eqIdx);
    const dir = entry.slice(eqIdx + 1);
    if (!instanceId || instanceId.trim() === '' || instanceId !== instanceId.trim()) {
      throw new Error(`Invalid --skill-copy: missing instance id before "="`);
    }
    if (!dir || dir.trim() === '') {
      throw new Error(`Invalid --skill-copy: missing directory after "="`);
    }
    if (copies.has(instanceId)) {
      throw new Error(`Duplicate --skill-copy for the same instance`);
    }
    copies.set(instanceId, dir);
  }
  return { reference, copies };
}

const SKILL_STATUS_LABELS = {
  en: { match: 'files match', different: 'files differ', unknown: 'files unknown' },
  zh: { match: '文件相同', different: '文件不同', unknown: '文件未知' },
};

const SKILL_INVOCATION_LABELS = {
  en: { 'manual-only': 'declares manual-only', unknown: 'auto-invocation unverified' },
  zh: { 'manual-only': '声明禁用模型自行调用', unknown: '自动调用未核实' },
};

/** 格式化只读 Skill 副本对照结果（仅展示实例状态，不输出路径或文件正文）。 */
function formatSkillChecksText(skillChecks, recommendedInstanceId, { lang = 'en' } = {}) {
  const zh = lang === 'zh';
  const statusLabels = SKILL_STATUS_LABELS[lang] ?? SKILL_STATUS_LABELS.en;
  const invocationLabels = SKILL_INVOCATION_LABELS[lang] ?? SKILL_INVOCATION_LABELS.en;
  const lines = [
    zh
      ? 'Skill 副本对照（仅比对文件，未证实运行时加载或权限）：'
      : 'Skill copy check (files compared only; runtime loading and permissions not verified):',
  ];
  for (const item of skillChecks) {
    const statusText = statusLabels[item.status] ?? statusLabels.unknown;
    const invocationText = invocationLabels[item.invocation] ?? invocationLabels.unknown;
    const isRecommended = Boolean(recommendedInstanceId && item.instanceId === recommendedInstanceId);
    const prefix = isRecommended ? (zh ? '* [推荐] ' : '* [RECOMMENDED] ') : '- ';
    const sep = zh ? '，' : ', ';
    lines.push(`${prefix}${item.instanceId}: ${statusText}${sep}${invocationText}`);
  }
  return lines.join('\n') + '\n';
}

function writeOutput(out, content, write) {
  if (!out) {
    write(content);
    return;
  }
  const outPath = path.resolve(out);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, content, 'utf8');
  write(`Wrote ${outPath}\n`);
}

/** 未指定配置时回落到内置默认策略（官方 T3 Code 实例 id），builtin 标记用来在输出里提示。 */
function loadConfig(configPath, env) {
  const resolved = configPath ?? env.MODELPACE_CONFIG;
  if (!resolved) return { policy: normalizePolicy(starterPolicy()), builtin: true };
  return { policy: normalizePolicy(readJsonFile(resolved, 'create one with "modelpace init --out FILE", or omit --config to use the built-in policy')), builtin: false };
}

const BUILTIN_NOTE = {
  en: 'Note: using the built-in default policy (official T3 Code instance ids). Pass --config FILE to use your own; "modelpace init" writes a starting point.\n',
  zh: '提示：正在使用内置默认策略（官方 T3 Code 实例 id）。用 --config FILE 指定自己的策略，"modelpace init" 可生成起点。\n',
};

export async function runCli(
  argv,
  { env = process.env, stdin = process.stdin, write = (s) => process.stdout.write(s), now = () => Date.now(), signal } = {},
) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    const lang = argv.includes('zh') ? 'zh' : 'en';
    write(lang === 'zh' ? HELP_ZH : HELP_EN);
    return 0;
  }
  if (cmd === '--version' || cmd === '-v') {
    const pkg = JSON.parse(
      fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    );
    write(`${pkg.version}\n`);
    return 0;
  }

  if (cmd === 'init') {
    const { opts } = parseFlags(rest, ['--out']);
    const content = JSON.stringify(starterPolicy(), null, 2) + '\n';
    if (opts.out) {
      const outPath = path.resolve(opts.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, content, 'utf8');
      write(`Wrote starter config to ${outPath}\n`);
    } else {
      write(content);
    }
    return 0;
  }

  if (cmd === 'validate') {
    const { opts } = parseFlags(rest, ['--config']);
    const cfgPath = opts.config ?? env.MODELPACE_CONFIG;
    if (!cfgPath) throw new Error('validate requires --config FILE (create one with "modelpace init --out dispatch.config.json")');
    const policy = normalizePolicy(readJsonFile(cfgPath, 'create one with "modelpace init --out FILE"'));
    write(`Valid dispatch policy (schemaVersion=${policy.schemaVersion}, slots=${Object.keys(policy.slots).join(', ')})\n`);
    return 0;
  }

  if (cmd === 'record') {
    const { opts } = parseFlags(rest, ['--json', '--scores', '--config', '--format']);
    if (!opts.json) throw new Error('record requires --json FILE|- (a record file; see examples/record.example.json)');
    const format = opts.format ?? 'text';
    if (!['text', 'json'].includes(format)) throw new Error('--format must be text or json');
    const record = opts.json === '-' ? parseJson(await readStdin(stdin), 'The record on stdin') : readJsonFile(opts.json, 'see examples/record.example.json');
    const { policy } = loadConfig(opts.config, env);
    const result = appendDispatchRecord(record, {
      scoresFile: opts.scores,
      env,
      config: policy.scoring,
      instances: policy.instances,
    });
    if (format === 'json') {
      write(JSON.stringify(result, null, 2) + '\n');
    } else {
      write(`Recorded ${result.identity} × ${result.task} -> ${result.file}\n`);
      for (const warning of result.warnings) {
        write(`Warning: ${warning}\n`);
      }
    }
    return 0;
  }

  if (cmd === 'scores') {
    const { opts, positional } = parseFlags(rest, ['--scores', '--config', '--format', '--lang'], ['--by-pair']);
    if (opts['by-pair'] && positional.length) {
      throw new Error('scores --by-pair does not accept positional arguments');
    }
    const format = opts.format ?? 'text';
    const lang = opts.lang ?? 'en';
    if (!['text', 'json'].includes(format)) throw new Error('--format must be text or json');
    if (!['en', 'zh'].includes(lang)) throw new Error('--lang must be en or zh');

    const { policy } = loadConfig(opts.config, env);
    const collect = opts['by-pair'] ? collectDispatchPairScores : collectDispatchScores;
    const formatText = opts['by-pair'] ? formatDispatchPairScores : formatDispatchScores;
    const summary = collect({ scoresFile: opts.scores, env }, policy.scoring);
    if (format === 'json') {
      write(JSON.stringify(summary, null, 2) + '\n');
    } else {
      write(formatText(summary, { lang }).join('\n') + '\n');
    }
    return 0;
  }

  if (['plan', 'dashboard', 'serve'].includes(cmd)) {
    const { opts } = parseFlags(
      rest,
      [
        '--config', '--slot', '--task', '--tier', '--wait-minutes', '--claude-model',
        '--snapshot', '--budget', '--t3-origin', '--t3-token', '--t3-token-cmd',
        '--t3-refresh-timeout',
        ...(cmd === 'plan' ? ['--machines'] : []),
        '--scores', '--speed', '--format', '--lang', '--days', '--out', '--port', '--now',
      ],
      ['--t3-auto', '--speed-scan'],
      cmd === 'plan' ? ['--skill-ref', '--skill-copy'] : [],
    );
    const format = opts.format ?? 'text';
    const lang = opts.lang ?? 'en';
    if (!['text', 'json'].includes(format)) throw new Error('--format must be text or json');
    if (!['en', 'zh'].includes(lang)) throw new Error('--lang must be en or zh');
    const skillCheckSpec = cmd === 'plan'
      ? parseSkillCheckArgs(opts['skill-ref'], opts['skill-copy'])
      : null;
    const days = resolveDays(opts.days, '--days');
    const refreshTimeoutMs = resolveT3RefreshTimeoutMsFromSources({
      explicit: opts['t3-refresh-timeout'],
      explicitLabel: '--t3-refresh-timeout',
      env,
    });
    const fixedNow = opts.now === undefined ? null : Date.parse(opts.now);
    if (fixedNow !== null && !Number.isFinite(fixedNow)) throw new Error('--now must be an ISO 8601 timestamp');
    if (fixedNow !== null && cmd === 'serve') throw new Error('--now is not supported for serve');

    const { policy, builtin } = loadConfig(opts.config, env);
    const snapshotSource = opts.snapshot ?? env.MODELPACE_SNAPSHOT;
    if (cmd === 'serve' && snapshotSource === '-') throw new Error('serve cannot read the snapshot from stdin');
    if (snapshotSource === '-' && opts.machines === '-') {
      throw new Error('--snapshot and --machines cannot both read from stdin');
    }
    const waitMinutes = opts['wait-minutes'] !== undefined ? Number(opts['wait-minutes']) : 0;
    const request = {
      ...(opts.slot ? { slot: opts.slot } : {}),
      ...(opts.task ? { task: opts.task } : {}),
      ...(opts.tier ? { tier: opts.tier } : {}),
      ...(opts['claude-model'] ? { claudeModel: opts['claude-model'] } : {}),
      waitMinutes,
    };
    const hasSource = Boolean(snapshotSource || opts['t3-origin'] || env.MODELPACE_ORIGIN || opts['t3-auto'] || env.MODELPACE_AUTO === '1');

    const load = async () => {
      const rawSnapshot = !snapshotSource
        ? null
        : snapshotSource === '-'
          ? parseJson(await readStdin(stdin), 'The snapshot on stdin')
          : readJsonFile(snapshotSource, 'a saved usage snapshot; examples/sample-snapshot.json shows the shape');
      const machines = opts.machines === '-'
        ? parseJson(await readStdin(stdin), 'The machines on stdin')
        : opts.machines === undefined ? undefined : readJsonFile(opts.machines);
      return planDispatch({
        policy,
        request,
        rawSnapshot,
        machines,
        inspectMachines: cmd === 'plan',
        origin: opts['t3-origin'] ?? env.MODELPACE_ORIGIN,
        bearer: opts['t3-token'] ?? env.MODELPACE_TOKEN,
        tokenCommand: opts['t3-token-cmd'] ?? env.MODELPACE_TOKEN_CMD,
        auto: Boolean(opts['t3-auto']) || env.MODELPACE_AUTO === '1',
        refreshTimeoutMs,
        budget: opts.budget ? readJsonFile(opts.budget) : null,
        scoresPath: opts.scores ?? env.MODELPACE_SCORES,
        speedMetrics: opts.speed ? readJsonFile(opts.speed) : null,
        speedScan: Boolean(opts['speed-scan']) || cmd !== 'plan',
        days,
        env,
        now: fixedNow ?? now,
      });
    };

    if (cmd === 'plan') {
      if (!hasSource) throw new Error('plan needs a usage source: pass --t3-auto (local T3 Code), --t3-origin URL with --t3-token, or --snapshot FILE (replay a saved snapshot with --now)');
      const { decision } = await load();
      let outputDecision = decision;
      if (skillCheckSpec) {
        const candidateInstanceIds = decision.candidates.map((c) => c.instanceId);
        const candidateSet = new Set(candidateInstanceIds);
        for (const instanceId of skillCheckSpec.copies.keys()) {
          if (!candidateSet.has(instanceId)) {
            throw new Error(
              `Unknown instance in --skill-copy: expected one of ${[...candidateSet].join(', ') || '(none)'}`,
            );
          }
        }
        const { checkSkillCopies } = await import('../src/adapters/skill-check.mjs');
        const skillChecks = checkSkillCopies({
          reference: skillCheckSpec.reference,
          copies: skillCheckSpec.copies,
          instanceIds: candidateInstanceIds,
        });
        outputDecision = { ...decision, skillChecks };
      }
      if (format === 'json') {
        write(JSON.stringify(outputDecision, null, 2) + '\n');
      } else {
        if (builtin) write(BUILTIN_NOTE[lang]);
        write(formatDecisionText(outputDecision, { lang }));
        const hint = outputDecision.machines && formatMachineHint(outputDecision.machines, { lang });
        if (hint) write(hint + '\n');
        if (outputDecision.skillChecks) {
          write(formatSkillChecksText(outputDecision.skillChecks, outputDecision.recommended?.instanceId, { lang }));
        }
      }
      return 0;
    }

    const toDashboardInput = (loaded) => ({
      decision: loaded.decision,
      snapshot: loaded.snapshot,
      policy,
      scoresSummary: loaded.scoresSummary,
      speedRanking: loaded.speed?.ranking ?? [],
      options: { now: loaded.now, days, warnings: loaded.speed?.warnings ?? [] },
    });

    if (cmd === 'dashboard') {
      const html = renderDashboardHtml(toDashboardInput(await load()));
      writeOutput(opts.out, html, write);
      return 0;
    }

    const port = opts.port === undefined ? 0 : Number(opts.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be an integer in 0..65535');
    const dashboard = await startDashboardServer({
      port,
      load: async () => toDashboardInput(await load()),
      options: { days },
    });
    write(`modelpace dashboard: ${dashboard.url}\n`);
    await new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      signal?.addEventListener('abort', resolve, { once: true });
      if (!signal) {
        process.once('SIGINT', resolve);
        process.once('SIGTERM', resolve);
      }
    });
    await dashboard.close();
    return 0;
  }

  if (cmd === 'speed') {
    const { opts } = parseFlags(rest, [
      '--days', '--since', '--until', '--source', '--hide', '--t3-origin', '--format', '--out', '--scores', '--config', '--lang',
    ]);
    const format = opts.format ?? 'text';
    const lang = opts.lang ?? 'en';
    const source = opts.source ?? 'local';
    if (!['text', 'json', 'html', 'png'].includes(format)) throw new Error('--format must be text, json, html or png');
    if (!['en', 'zh'].includes(lang)) throw new Error('--lang must be en or zh');
    if (!['local', 't3'].includes(source)) throw new Error('--source must be local or t3');
    if (source === 'local' && (opts.since || opts.until)) throw new Error('--since and --until need --source t3');
    if (format === 'png' && !opts.out) throw new Error('--format png needs --out FILE');
    const days = resolveDays(opts.days, '--days');
    const { policy } = loadConfig(opts.config, env);
    const currentMs = now();
    const scoring = { scoresFile: opts.scores ?? env.MODELPACE_SCORES, scoring: policy.scoring, env };
    const collected = source === 't3'
      ? await collectSpeedFromT3({ days, sinceDay: opts.since, untilDay: opts.until, now: currentMs, origin: opts['t3-origin'], ...scoring })
      : await collectSpeed({ days, now: currentMs, ...scoring });
    const speed = hideSpeedRows(collected, (opts.hide ?? '').split(','));
    if (format === 'png') {
      const png = await renderSharePng({ speed, lang, now: currentMs, env });
      const outPath = path.resolve(opts.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, png);
      write(`Wrote ${outPath}\n`);
      return 0;
    }
    let output;
    if (format === 'json') {
      output = JSON.stringify({ days, ranking: speed.ranking, metrics: speed.metrics, sources: speed.sources, warnings: speed.warnings }, null, 2) + '\n';
    } else if (format === 'html') {
      output = renderDashboardHtml({
        speedRanking: speed.ranking,
        options: { now: currentMs, days, warnings: speed.warnings, sinceDay: speed.sinceDay, untilDay: speed.untilDay },
      });
    } else {
      output = formatSpeedText(speed, { lang }).join('\n') + '\n';
    }
    writeOutput(opts.out, output, write);
    return 0;
  }

  throw new Error(`Unknown command: ${cmd}. Run "modelpace --help" for usage.`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`${error?.message ?? error}\n`);
      process.exit(1);
    },
  );
}
