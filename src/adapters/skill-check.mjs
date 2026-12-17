import fs from 'node:fs';
import path from 'node:path';

const MAX_DEPTH = 8;
const MAX_ENTRIES = 256;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

const REFERENCE_ERRORS = {
  invalid: 'Invalid reference skill directory',
  unsafe: 'Invalid reference skill directory: unsafe entry',
  incomplete: 'Invalid reference skill directory: incomplete skill package',
  limit: 'Invalid reference skill directory: size or depth limit exceeded',
};

const SENSITIVE_NAME_PATTERNS = [
  /(?:^|[-_.])o?auth(?:\.(?:json|ya?ml|toml|ini|conf|cfg|txt|xml|env|key|db|sqlite3?)|[-_.]?(?:config|data|state|store)\.(?:json|ya?ml|toml|ini|txt))?$/i,
  /credential/i,
  /(?:^|[-_.])tokens?(?:[-_.]|$)/i,
  /(?:^|[-_.])secrets?(?:[-_.]|$)/i,
  /(?:^|[-_.])(passw(?:or)?d|(?:api|private|access|secret|signing|master|encryption|ssh|gpg|auth)[-_]?keys?|service[-_]?account)(?:[-_.]|$)/i,
  /\.env(?:\.|$)/i,
  /^env\.(?:local|prod|production|dev|development|staging|test|json|ya?ml|toml)$/i,
  /\.(?:pem|key|p12|pfx|p8|jks|keystore|kdbx|ppk|ovpn|gpg)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?$/i,
  /^(?:known_hosts|authorized_keys|kubeconfig|netrc|pgpass|htpasswd)(?:\..*)?$/i,
  /密钥/,
];

function isDisallowedEntryName(name) {
  if (!name || name === '.' || name === '..' || name.startsWith('.')) return true;
  if (name.includes('\0') || name.includes('/') || name.includes('\\')) return true;
  return SENSITIVE_NAME_PATTERNS.some((pattern) => pattern.test(name));
}

function normalizeRootDir(rawDir) {
  if (typeof rawDir !== 'string' || !rawDir.trim() || rawDir.includes('\0')) return null;
  return path.resolve(rawDir);
}

function readRegularFileSafely(filePath, state) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink > 1) return { ok: false, reason: 'unsafe' };
    if (stat.size > MAX_FILE_BYTES || state.totalBytes + stat.size > MAX_TOTAL_BYTES) {
      return { ok: false, reason: 'limit' };
    }
    const buf = fs.readFileSync(fd);
    if (buf.length > MAX_FILE_BYTES || state.totalBytes + buf.length > MAX_TOTAL_BYTES) {
      return { ok: false, reason: 'limit' };
    }
    state.totalBytes += buf.length;
    return { ok: true, buffer: buf };
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'ENXIO')) {
      return { ok: false, reason: 'unsafe' };
    }
    return { ok: false, reason: 'invalid' };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure on already-failed read
      }
    }
  }
}

function readSkillPackage(rawDir) {
  const rootPath = normalizeRootDir(rawDir);
  if (!rootPath) return { ok: false, reason: 'invalid' };

  let rootStat;
  try {
    rootStat = fs.lstatSync(rootPath);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (rootStat.isSymbolicLink()) return { ok: false, reason: 'unsafe' };
  if (!rootStat.isDirectory()) return { ok: false, reason: 'invalid' };

  // 先核实入口文件，避免传错目录时遍历无关文件。
  try {
    const entry = fs.lstatSync(path.join(rootPath, 'SKILL.md'));
    if (!entry.isFile() || !entry.size) return { ok: false, reason: 'incomplete' };
  } catch {
    return { ok: false, reason: 'incomplete' };
  }

  const dirs = [];
  const files = new Map();
  const state = { entries: 0, totalBytes: 0 };

  function walk(currentDir, relPrefix, depth) {
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return 'invalid';
    }
    if (state.entries + entries.length > MAX_ENTRIES) return 'limit';
    state.entries += entries.length;
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const dirent of entries) {
      if (depth > MAX_DEPTH) return 'limit';
      if (isDisallowedEntryName(dirent.name) || dirent.isSymbolicLink()) return 'unsafe';

      const entryPath = path.join(currentDir, dirent.name);
      let stat;
      try {
        stat = fs.lstatSync(entryPath);
      } catch {
        return 'invalid';
      }
      if (stat.isSymbolicLink()) return 'unsafe';

      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      if (stat.isDirectory()) {
        dirs.push(relPath);
        const childErr = walk(entryPath, relPath, depth + 1);
        if (childErr) return childErr;
      } else if (stat.isFile()) {
        const readResult = readRegularFileSafely(entryPath, state);
        if (!readResult.ok) return readResult.reason;
        files.set(relPath, readResult.buffer);
      } else {
        return 'unsafe';
      }
    }
    return null;
  }

  const walkErr = walk(rootPath, '', 1);
  if (walkErr) return { ok: false, reason: walkErr };

  const skillMd = files.get('SKILL.md');
  if (!skillMd?.toString('utf8').trim()) return { ok: false, reason: 'incomplete' };

  return { ok: true, dirs, files, skillMd };
}

function parseInvocation(skillMdBuffer) {
  if (skillMdBuffer.includes(0)) return 'unknown';
  const lines = skillMdBuffer.toString('utf8').split(/\r?\n/);
  if (lines.length < 3 || !/^---[ \t]*$/.test(lines[0])) return 'unknown';

  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^---[ \t]*$/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) return 'unknown';

  const matches = [];
  for (let i = 1; i < endIdx; i += 1) {
    if (/^disable-model-invocation[ \t]*:/.test(lines[i])) {
      matches.push(lines[i]);
    }
  }
  if (matches.length !== 1) return 'unknown';

  return /^disable-model-invocation:[ \t]+true(?:[ \t]+(?:#.*)?)?$/.test(matches[0])
    ? 'manual-only'
    : 'unknown';
}

function packagesEqual(refPkg, copyPkg) {
  if (refPkg.dirs.length !== copyPkg.dirs.length || refPkg.files.size !== copyPkg.files.size) {
    return false;
  }
  for (let i = 0; i < refPkg.dirs.length; i += 1) {
    if (refPkg.dirs[i] !== copyPkg.dirs[i]) return false;
  }
  for (const [relPath, refBuf] of refPkg.files) {
    const copyBuf = copyPkg.files.get(relPath);
    if (!copyBuf || !refBuf.equals(copyBuf)) return false;
  }
  return true;
}

/**
 * 同步只读对照参考 Skill 目录与各候选实例副本的整包路径、字节及前端调用声明。
 */
export function checkSkillCopies(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error(REFERENCE_ERRORS.invalid);
  }
  const { reference, copies, instanceIds } = options;

  const refPkg = readSkillPackage(reference);
  if (!refPkg.ok) {
    throw new Error(REFERENCE_ERRORS[refPkg.reason] ?? REFERENCE_ERRORS.invalid);
  }

  if (copies != null && !(copies instanceof Map)) {
    throw new TypeError('Invalid copies: expected a Map');
  }
  const copyMap = copies ?? new Map();

  if (instanceIds == null) return [];
  if (!Array.isArray(instanceIds)) {
    throw new TypeError('Invalid instanceIds: expected an array');
  }

  const seen = new Set();
  const results = [];
  for (const instanceId of instanceIds) {
    if (typeof instanceId !== 'string' || !instanceId.trim()) {
      throw new TypeError('Invalid instanceIds: entries must be non-empty strings');
    }
    if (seen.has(instanceId)) continue;
    seen.add(instanceId);

    const copyDir = copyMap.get(instanceId);
    const copyPkg = typeof copyDir === 'string' && copyDir.trim() ? readSkillPackage(copyDir) : null;
    if (!copyPkg || !copyPkg.ok) {
      results.push({ instanceId, status: 'unknown', invocation: 'unknown' });
      continue;
    }

    results.push({
      instanceId,
      status: packagesEqual(refPkg, copyPkg) ? 'match' : 'different',
      invocation: parseInvocation(copyPkg.skillMd),
    });
  }

  return results;
}
