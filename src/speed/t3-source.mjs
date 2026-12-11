import { withT3Session } from '../adapters/t3-auto.mjs';
import { T3RpcError, connectT3, unwrapRpcExit } from '../adapters/t3-rpc.mjs';
import { DEFAULT_SCORING_CONFIG, readDispatchRecords } from '../core/scores.mjs';
import { rankSpeedRows, speedDispatchScores, toSpeedMetricsMap } from './histogram.mjs';

// server.getUsageSummary 只认诊断读取权限；会话 2 分钟过期且读完即吊销。
const USAGE_SCOPE = 'diagnostics:read';
const DAY_MS = 86_400_000;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const localDay = (ms, timeZone) => new Intl.DateTimeFormat('en-CA', { timeZone }).format(ms);

/** 缺省窗口是含今天在内的最近 `days` 天，与 T3 用量页的“最近 N 天”一致；日期按本机时区。 */
export function resolveWindow({ days = 30, sinceDay, untilDay, now = Date.now(), timeZone }) {
  const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  for (const [label, value] of [['--since', sinceDay], ['--until', untilDay]]) {
    if (value !== undefined && !DAY_PATTERN.test(value)) throw new Error(`${label} must be YYYY-MM-DD`);
  }
  const until = untilDay ?? localDay(now, zone);
  const since = sinceDay ?? localDay(Date.parse(`${until}T12:00:00Z`) - (days - 1) * DAY_MS, 'UTC');
  if (since > until) throw new Error('--since must not be after --until');
  return { sinceDay: since, untilDay: until, timeZone: zone };
}

/**
 * 经本机 T3 Code 的只读接口取任意时段的速度行，覆盖 T3 自己读得到的全部通道（含 Antigravity、Pi），
 * 再用与本地扫描相同的排名。派发评分优先用 T3 配置的评分文件，其次用本地账本。
 */
export async function collectSpeedFromT3({
  days = 30,
  sinceDay,
  untilDay,
  now = Date.now(),
  env = process.env,
  origin,
  scoresFile,
  scoring = {},
  timeoutMs = 120_000,
  session = withT3Session,
  connect = connectT3,
} = {}) {
  const window = resolveWindow({ days, sinceDay, untilDay, now });
  const summary = await session({ scope: USAGE_SCOPE, env, origin, timeoutMs }, async ({ origin: serverOrigin, bearer }) => {
    const rpc = await connect({ origin: serverOrigin, bearer, timeoutMs });
    try {
      const exit = await rpc.call('server.getUsageSummary', { ...window, awaitRefresh: true });
      return unwrapRpcExit(exit);
    } finally {
      rpc.close();
    }
  });
  if (!Array.isArray(summary?.requestSpeed)) {
    throw new T3RpcError('This T3 Code server does not report request speed (needs a build with the usage Speed section)', {
      code: 'T3_NO_REQUEST_SPEED',
    });
  }

  let scores = Array.isArray(summary.dispatchScores) ? summary.dispatchScores : null;
  if (scores === null) {
    try {
      const records = readDispatchRecords({ scoresFile, env, config: scoring });
      scores = speedDispatchScores(records, scoring.aliases ?? DEFAULT_SCORING_CONFIG.aliases);
    } catch {
      scores = [];
    }
  }
  const warnings = (summary.accessRequests ?? []).map(
    (request) => `T3 has not been allowed to read ${request.provider} usage; its rows are missing.`,
  );
  const ranking = rankSpeedRows(summary.requestSpeed, scores);
  return {
    days,
    sinceDay: window.sinceDay,
    untilDay: window.untilDay,
    sinceMs: Date.parse(`${window.sinceDay}T00:00:00Z`),
    untilMs: now,
    ranking,
    metrics: toSpeedMetricsMap(ranking),
    sources: [],
    warnings,
  };
}
