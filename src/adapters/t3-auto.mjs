import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  T3RpcError,
  connectT3,
  splitCommandArgs,
  unwrapRpcExit,
  validateT3ServerConfig,
} from './t3-rpc.mjs';
import { DEFAULT_PACING_CONFIG, evaluateFreshness, parseTimestampMs } from '../core/pacing.mjs';

const execFileAsync = promisify(execFile);

export const T3_BUNDLE_ID = 'com.t3tools.t3code';
const SESSION_TTL = '2m';
const SESSION_LABEL = 'modelpace';
// server.getConfig、server.getHostResources 与 server.refreshProviders 只需要这一项权限；不传 --scope 时 T3 会签发包含终端与文件写入的标准客户端全套权限。
const SESSION_SCOPE = 'orchestration:read';
const SERVER_ENTRY = 'Contents/Resources/app.asar/apps/server/dist/bin.mjs';
const DEFAULT_REFRESH_TIMEOUT_MS = 0;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const SETTLE_AFTER_PROGRESS_MS = 10_000;

const isExecutable = (file) => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

function findOnPath(name, env) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

function bundleId(appDir) {
  try {
    const plist = fs.readFileSync(path.join(appDir, 'Contents', 'Info.plist'), 'utf8');
    return /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1] ?? null;
  } catch {
    return null;
  }
}

function findMacApp(appDirs) {
  for (const dir of appDirs) {
    let names;
    try {
      names = fs.readdirSync(dir).filter((name) => name.endsWith('.app'));
    } catch {
      continue;
    }
    for (const name of names) {
      const appDir = path.join(dir, name);
      if (bundleId(appDir) !== T3_BUNDLE_ID) continue;
      const exeDir = path.join(appDir, 'Contents', 'MacOS');
      const exe = fs.readdirSync(exeDir).map((entry) => path.join(exeDir, entry)).find(isExecutable);
      const entry = path.join(appDir, SERVER_ENTRY);
      if (exe) return { file: exe, args: [entry], env: { ELECTRON_RUN_AS_NODE: '1' }, source: 'app-bundle' };
    }
  }
  return null;
}

/** 发现本机 T3 Code CLI：MODELPACE_T3_BIN > PATH 上的 t3 > macOS 应用包（bundle id 匹配）。 */
export function discoverT3Cli({ env = process.env, homeDir = os.homedir(), platform = process.platform, appDirs } = {}) {
  if (env.MODELPACE_T3_BIN?.trim()) {
    const [file, ...args] = splitCommandArgs(env.MODELPACE_T3_BIN);
    return { file, args, env: {}, source: 'env' };
  }
  const onPath = findOnPath('t3', env);
  if (onPath) return { file: onPath, args: [], env: {}, source: 'path' };
  if (platform === 'darwin') {
    const found = findMacApp(appDirs ?? ['/Applications', path.join(homeDir, 'Applications')]);
    if (found) return found;
  }
  throw new T3RpcError('Local T3 Code CLI not found (set MODELPACE_T3_BIN, or put t3 on PATH)', {
    code: 'T3_CLI_NOT_FOUND',
  });
}

const processAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

/** 本机服务 origin 取自运行态记录（只含 pid/端口/origin，不含任何凭据）。 */
export function discoverT3Origin({ baseDir, origin } = {}) {
  if (origin) return origin;
  const file = path.join(baseDir, 'userdata', 'server-runtime.json');
  let state;
  try {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new T3RpcError('No running local T3 Code server found (start T3 Code, or pass an origin)', {
      code: 'T3_SERVER_NOT_FOUND',
    });
  }
  if (typeof state?.origin !== 'string' || (Number.isInteger(state.pid) && !processAlive(state.pid))) {
    throw new T3RpcError('The recorded local T3 Code server is not running', { code: 'T3_SERVER_NOT_RUNNING' });
  }
  return state.origin;
}

function policyInstanceIds(policy) {
  if (!policy || typeof policy !== 'object') return null;
  const ids = new Set();
  for (const id of Object.keys(policy.instances ?? {})) {
    ids.add(id);
  }
  for (const slot of Object.values(policy.slots ?? {})) {
    for (const candidate of slot?.candidates ?? []) {
      if (candidate?.enabled !== false && candidate?.instanceId) {
        ids.add(candidate.instanceId);
      }
    }
  }
  return ids.size > 0 ? ids : null;
}

function isRetryableUnavailableProbe(subject) {
  const unavailable = subject?.usageLimits?.unavailable;
  if (!unavailable || typeof unavailable !== 'object') return false;
  if (unavailable.reason === 'probeFailed') return true;
  return (
    subject.driver === 'antigravity' &&
    subject.auth?.status === 'authenticated' &&
    unavailable.reason === 'unsupported' &&
    /sign in/i.test(unavailable.message ?? '')
  );
}

function isRefreshEligibleProvider(provider, policy, knownIds) {
  const id = typeof provider?.instanceId === 'string' ? provider.instanceId.trim() : '';
  if (!id) return false;
  if (provider.enabled === false || provider.installed === false) return false;
  if (provider.auth?.status === 'unauthenticated') return false;
  if (policy?.instances?.[id]?.enabled === false) return false;
  if (knownIds !== null && !knownIds.has(id)) return false;
  return true;
}

function isRefreshEligibleSourceAccount(key, policy, knownIds) {
  if (policy?.instances?.[key]?.enabled === false) return false;
  if (knownIds !== null && !knownIds.has(key)) return false;
  return true;
}

function isQuotaMissingOrStale(usageLimits, nowMs, maxSnapshotAgeMinutes) {
  const { freshness } = evaluateFreshness(usageLimits?.checkedAt, nowMs, maxSnapshotAgeMinutes);
  return freshness === 'unknown' || freshness === 'stale';
}

function isUnavailableCooldownElapsed(usageLimits, nowMs, cooldownMs) {
  const checkedAtMs = parseTimestampMs(usageLimits?.checkedAt);
  return checkedAtMs === null || Number.isNaN(checkedAtMs) || nowMs - checkedAtMs >= cooldownMs;
}

function classifyRefreshNeed(subject, nowMs, maxAgeMinutes, cooldownMs) {
  const usageLimits = subject?.usageLimits;
  if (usageLimits?.unavailable) {
    if (!isRetryableUnavailableProbe(subject)) return null;
    if (!isUnavailableCooldownElapsed(usageLimits, nowMs, cooldownMs)) return null;
    return { kind: 'unavailable', initialCheckedAt: usageLimits.checkedAt ?? null };
  }
  if (isQuotaMissingOrStale(usageLimits, nowMs, maxAgeMinutes)) {
    return { kind: 'stale', initialCheckedAt: null };
  }
  return null;
}

function findStaleRefreshPlan(config, policy, nowMs) {
  const maxAge = policy?.pacing?.maxSnapshotAgeMinutes ?? DEFAULT_PACING_CONFIG.maxSnapshotAgeMinutes;
  const rawCooldown = policy?.pacing?.unavailableRetryCooldownMinutes;
  const cooldownMinutes = Number.isFinite(rawCooldown) && rawCooldown >= 0
    ? rawCooldown
    : DEFAULT_PACING_CONFIG.unavailableRetryCooldownMinutes;
  const cooldownMs = cooldownMinutes * 60_000;
  const knownIds = policyInstanceIds(policy);
  const staleProviderIds = [];
  const unavailableRetryInitialCheckedAt = new Map();

  for (const provider of config.providers ?? []) {
    if (!isRefreshEligibleProvider(provider, policy, knownIds)) continue;
    const id = provider.instanceId.trim();
    const need = classifyRefreshNeed(provider, nowMs, maxAge, cooldownMs);
    if (!need) continue;
    staleProviderIds.push(id);
    if (need.kind === 'unavailable') {
      unavailableRetryInitialCheckedAt.set(`provider:${id}`, need.initialCheckedAt);
    }
  }

  const staleSourceAccountKeys = [];
  for (const source of Array.isArray(config.usageLimitSources) ? config.usageLimitSources : []) {
    if (!source || typeof source.id !== 'string') continue;
    for (const account of Array.isArray(source.accounts) ? source.accounts : []) {
      if (!account || typeof account.id !== 'string') continue;
      const key = `${source.id}:${account.id}`;
      if (!isRefreshEligibleSourceAccount(key, policy, knownIds)) continue;
      const need = classifyRefreshNeed(account, nowMs, maxAge, cooldownMs);
      if (!need) continue;
      staleSourceAccountKeys.push(key);
      if (need.kind === 'unavailable') {
        unavailableRetryInitialCheckedAt.set(`source:${key}`, need.initialCheckedAt);
      }
    }
  }

  return {
    staleProviderIds,
    staleSourceAccountKeys,
    unavailableRetryInitialCheckedAt,
    needsGlobalRefresh: staleSourceAccountKeys.length > 0,
  };
}

function isTargetSettled(subject, targetKey, plan, nowMs, maxAgeMinutes) {
  if (!subject) return true;
  if (plan.unavailableRetryInitialCheckedAt.has(targetKey)) {
    const initialCheckedAt = plan.unavailableRetryInitialCheckedAt.get(targetKey);
    const currentCheckedAt = subject.usageLimits?.checkedAt ?? null;
    // 因 unavailable 触发的实时重探只要时间戳刷新（无论恢复或继续失败）即立即退出等待，避免白等总超时。
    if (currentCheckedAt !== initialCheckedAt) return true;
    if (!subject.usageLimits?.unavailable && !isQuotaMissingOrStale(subject.usageLimits, nowMs, maxAgeMinutes)) {
      return true;
    }
    if (subject.usageLimits?.unavailable && !isRetryableUnavailableProbe(subject)) {
      return true;
    }
    return false;
  }
  if (subject.usageLimits?.unavailable && !isRetryableUnavailableProbe(subject)) {
    return true;
  }
  return !isQuotaMissingOrStale(subject.usageLimits, nowMs, maxAgeMinutes);
}

function collectSettledTargets(config, plan, policy, nowMs) {
  const maxAge = policy?.pacing?.maxSnapshotAgeMinutes ?? DEFAULT_PACING_CONFIG.maxSnapshotAgeMinutes;
  const knownIds = policyInstanceIds(policy);
  const settled = new Set();
  const byId = new Map(
    (config.providers ?? [])
      .filter((p) => typeof p?.instanceId === 'string' && p.instanceId.trim())
      .map((p) => [p.instanceId.trim(), p]),
  );
  for (const id of plan.staleProviderIds) {
    const targetKey = `provider:${id}`;
    const provider = byId.get(id);
    if (
      !provider ||
      !isRefreshEligibleProvider(provider, policy, knownIds) ||
      isTargetSettled(provider, targetKey, plan, nowMs, maxAge)
    ) {
      settled.add(targetKey);
    }
  }
  if (plan.staleSourceAccountKeys.length > 0) {
    const byKey = new Map();
    for (const source of Array.isArray(config.usageLimitSources) ? config.usageLimitSources : []) {
      for (const account of Array.isArray(source?.accounts) ? source.accounts : []) {
        if (source?.id && account?.id) byKey.set(`${source.id}:${account.id}`, account);
      }
    }
    for (const key of plan.staleSourceAccountKeys) {
      const targetKey = `source:${key}`;
      const account = byKey.get(key);
      if (
        !account ||
        !isRefreshEligibleSourceAccount(key, policy, knownIds) ||
        isTargetSettled(account, targetKey, plan, nowMs, maxAge)
      ) {
        settled.add(targetKey);
      }
    }
  }
  return settled;
}

async function withDeadline(promise, remainingMs) {
  if (remainingMs <= 0) {
    promise.catch(() => {});
    return { timedOut: true, value: undefined };
  }
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      promise.catch(() => {});
      resolve({ timedOut: true, value: undefined });
    }, remainingMs);
  });
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false, value })),
      timeoutPromise,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function refreshStaleTargets({
  rpc,
  getConfig,
  initialConfig,
  plan,
  policy,
  readNow,
  monotonicNow,
  sleep,
  refreshTimeoutMs,
  pollIntervalMs,
}) {
  let config = initialConfig;
  const targetCount = plan.staleProviderIds.length + plan.staleSourceAccountKeys.length;
  const deadline = monotonicNow() + refreshTimeoutMs;

  try {
    if (plan.needsGlobalRefresh) {
      const refreshResult = await withDeadline(
        rpc.call('server.refreshProviders', {}).then(unwrapRpcExit),
        deadline - monotonicNow(),
      );
      if (refreshResult.timedOut) return config;
    } else {
      const refreshResult = await withDeadline(
        Promise.allSettled(
          plan.staleProviderIds.map((instanceId) =>
            rpc.call('server.refreshProviders', { instanceId }).then(unwrapRpcExit),
          ),
        ),
        deadline - monotonicNow(),
      );
      if (refreshResult.timedOut) return config;
      if (refreshResult.value.every((entry) => entry.status === 'rejected')) return config;
    }
  } catch {
    return config;
  }

  const settled = new Set();
  let lastProgressAt = null;

  while (true) {
    const nowTick = monotonicNow();
    const remainingToDeadline = deadline - nowTick;
    if (remainingToDeadline <= 0) break;

    const effectiveDeadline = lastProgressAt === null
      ? deadline
      : Math.min(deadline, lastProgressAt + SETTLE_AFTER_PROGRESS_MS);
    const pollTimeout = lastProgressAt === null
      ? remainingToDeadline
      : Math.min(remainingToDeadline, Math.max(pollIntervalMs, effectiveDeadline - nowTick));

    let pollResult;
    try {
      pollResult = await withDeadline(getConfig(), pollTimeout);
    } catch {
      return config;
    }
    if (pollResult.timedOut) break;
    config = pollResult.value;

    const currentTick = monotonicNow();
    let progressed = false;
    for (const key of collectSettledTargets(config, plan, policy, readNow())) {
      if (!settled.has(key)) {
        settled.add(key);
        progressed = true;
      }
    }
    if (progressed) lastProgressAt = currentTick;

    if (settled.size >= targetCount) break;

    const stopAt = lastProgressAt === null
      ? deadline
      : Math.min(deadline, lastProgressAt + SETTLE_AFTER_PROGRESS_MS);
    const remaining = stopAt - monotonicNow();
    if (remaining <= 0) break;
    await sleep(Math.min(pollIntervalMs, remaining));
  }

  return config;
}

/**
 * 经本机官方 CLI 签发只含 `scope` 的 2 分钟会话令牌，把本机服务 origin 与令牌交给 `use`，
 * 无论成败都吊销该会话。不读取任何凭据或 auth 缓存文件。
 */
export async function withT3Session(
  {
    scope,
    env = process.env,
    homeDir = os.homedir(),
    baseDir,
    origin,
    cli,
    run = (file, args, options) => execFileAsync(file, args, options),
    timeoutMs = 15_000,
    platform = process.platform,
  },
  use,
) {
  const resolvedBase = baseDir ?? env.T3CODE_HOME ?? path.join(homeDir, '.t3');
  const command = cli ?? discoverT3Cli({ env, homeDir });
  const serverOrigin = discoverT3Origin({ baseDir: resolvedBase, origin: origin ?? env.MODELPACE_ORIGIN });
  // Windows 上 npm 装的 t3 是 t3.cmd，Node 只能经 shell 执行批处理，参数需逐个加引号。
  const viaShell = platform === 'win32' && /\.(cmd|bat)$/i.test(command.file);
  const quote = (arg) => `"${String(arg).replace(/"/g, '""')}"`;
  const exec = (args) => {
    const argv = [command.file, ...command.args, ...args, '--base-dir', resolvedBase];
    const [file, ...rest] = viaShell ? argv.map(quote) : argv;
    return run(file, rest, {
      env: { ...env, ...command.env },
      timeout: timeoutMs,
      maxBuffer: 64 * 1024,
      windowsHide: true,
      shell: viaShell,
    });
  };

  let issued;
  try {
    const { stdout } = await exec(['auth', 'session', 'issue', '--scope', scope, '--ttl', SESSION_TTL, '--label', SESSION_LABEL, '--json']);
    issued = JSON.parse(String(stdout));
  } catch {
    throw new T3RpcError('Failed to issue a temporary T3 session via the local T3 CLI', { code: 'T3_ISSUE_FAILED' });
  }
  if (typeof issued?.token !== 'string' || !/^[\w-]+$/.test(issued?.sessionId ?? '')) {
    throw new T3RpcError('The local T3 CLI returned an unexpected session payload', { code: 'T3_ISSUE_FAILED' });
  }

  try {
    return await use({ origin: serverOrigin, bearer: issued.token });
  } finally {
    // 失败时不掩盖原错误，令牌自身 2 分钟后也会过期。
    await exec(['auth', 'session', 'revoke', issued.sessionId]).catch(() => {});
  }
}

/**
 * 零配置连接本机 T3 Code：经官方 CLI 签发 2 分钟、仅含 orchestration:read 的会话令牌，拉取 server.getConfig；
 * 仅当显式传入 refreshTimeoutMs > 0 且存在启用实例的额度缺失、过期或命中可重试的 unavailable 探针（超出冷却期）时，
 * 才调用 server.refreshProviders 并轮询 server.getConfig
 * （全部完成、至少一个完成且随后 10 秒无新进展、或到达上限即停；刷新/轮询出错返回最后一次成功读到的配置），
 * 无论成败都吊销该会话。不读取任何凭据或 auth 缓存文件。
 */
export function fetchT3AutoConfig(options = {}) {
  return withT3AutoConfig(options, (config) => config);
}

export async function withT3AutoConfig({
  env = process.env,
  homeDir = os.homedir(),
  baseDir,
  origin,
  cli,
  policy = null,
  now = Date.now,
  monotonicNow = Date.now,
  sleep = defaultSleep,
  run,
  connect = connectT3,
  fetchConfig,
  timeoutMs = 15_000,
  refreshTimeoutMs = DEFAULT_REFRESH_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  platform = process.platform,
}, use) {
  const readNow = typeof now === 'function' ? now : () => now;
  const readMonotonic = typeof monotonicNow === 'function' ? monotonicNow : () => monotonicNow;
  return withT3Session(
    { scope: SESSION_SCOPE, env, homeDir, baseDir, origin, cli, run, timeoutMs, platform },
    async ({ origin: serverOrigin, bearer }) => {
      if (fetchConfig) {
        return await use(await fetchConfig({ origin: serverOrigin, bearer, timeoutMs }));
      }
      const initController = new AbortController();
      const initTimer = setTimeout(() => initController.abort(), timeoutMs);
      let rpc;
      let config;
      try {
        rpc = await connect({
          origin: serverOrigin,
          bearer,
          timeoutMs: refreshTimeoutMs > 0 ? timeoutMs + refreshTimeoutMs + 5_000 : timeoutMs,
          signal: initController.signal,
        });
        const getConfig = () => rpc.call('server.getConfig', {}).then((exit) => validateT3ServerConfig(unwrapRpcExit(exit)));
        config = await getConfig();
        clearTimeout(initTimer);

        if (refreshTimeoutMs > 0) {
          const plan = findStaleRefreshPlan(config, policy, readNow());
          if (plan.staleProviderIds.length > 0 || plan.staleSourceAccountKeys.length > 0) {
            config = await refreshStaleTargets({
              rpc,
              getConfig,
              initialConfig: config,
              plan,
              policy,
              readNow,
              monotonicNow: readMonotonic,
              sleep,
              refreshTimeoutMs,
              pollIntervalMs,
            });
          }
        }
        return await use(config, rpc);
      } finally {
        clearTimeout(initTimer);
        rpc?.close();
      }
    },
  );
}
