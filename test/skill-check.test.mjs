import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkSkillCopies } from '../src/adapters/skill-check.mjs';

function makeTempRoot(prefix = 'modelpace-skill-check-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(baseDir, entries) {
  fs.mkdirSync(baseDir, { recursive: true });
  for (const [relPath, content] of Object.entries(entries)) {
    const fullPath = path.join(baseDir, relPath);
    if (content === null) {
      fs.mkdirSync(fullPath, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
  }
}

function assertNoLeak(err, forbiddenTerms) {
  assert.ok(err instanceof Error);
  const text = `${err.name}: ${err.message}`;
  for (const term of forbiddenTerms) {
    assert.equal(text.includes(term), false, `Error message must not expose "${term}": ${text}`);
  }
}

test('checkSkillCopies deduplicates instanceIds in order, returns strict shape, and handles missing/match/different', () => {
  const root = makeTempRoot();
  try {
    const refDir = path.join(root, 'ref-skill');
    const matchDir = path.join(root, 'copy-match');
    const diffBodyDir = path.join(root, 'copy-diff-body');
    const diffScriptDir = path.join(root, 'copy-diff-script');
    const extraFileDir = path.join(root, 'copy-extra-file');
    const missingFileDir = path.join(root, 'copy-missing-file');
    const extraEmptyDir = path.join(root, 'copy-extra-empty-dir');

    const baseFiles = {
      'SKILL.md': '---\nname: demo-skill\n---\n\n# Demo\n',
      'scripts/helper.mjs': 'export const ok = true;\n',
      'assets/icon.bin': Buffer.from([0x00, 0x01, 0x02, 0xff]),
    };

    writeFiles(refDir, baseFiles);
    writeFiles(matchDir, baseFiles);
    writeFiles(diffBodyDir, {
      ...baseFiles,
      'SKILL.md': '---\nname: demo-skill\n---\n\n# Modified\n',
    });
    writeFiles(diffScriptDir, {
      ...baseFiles,
      'scripts/helper.mjs': 'export const ok = false;\n',
    });
    writeFiles(extraFileDir, {
      ...baseFiles,
      'references/extra.md': 'extra\n',
    });
    writeFiles(missingFileDir, {
      'SKILL.md': baseFiles['SKILL.md'],
      'scripts/helper.mjs': baseFiles['scripts/helper.mjs'],
    });
    writeFiles(extraEmptyDir, {
      ...baseFiles,
      'empty-subdir': null,
    });

    const copies = new Map([
      ['inst-match', matchDir],
      ['inst-diff-body', diffBodyDir],
      ['inst-diff-script', diffScriptDir],
      ['inst-extra-file', extraFileDir],
      ['inst-missing-file', missingFileDir],
      ['inst-extra-dir', extraEmptyDir],
      ['inst-empty-path', ''],
      ['inst-nonexistent', path.join(root, 'does-not-exist')],
      ['inst-unlisted-bad', path.join(root, 'also-missing')],
    ]);

    const result = checkSkillCopies({
      reference: refDir,
      copies,
      instanceIds: [
        'inst-match',
        'inst-diff-body',
        'inst-match',
        'inst-diff-script',
        'inst-extra-file',
        'inst-missing-file',
        'inst-extra-dir',
        'inst-unprovided',
        'inst-empty-path',
        'inst-nonexistent',
        'inst-diff-body',
      ],
    });

    assert.deepEqual(
      result.map((r) => r.instanceId),
      [
        'inst-match',
        'inst-diff-body',
        'inst-diff-script',
        'inst-extra-file',
        'inst-missing-file',
        'inst-extra-dir',
        'inst-unprovided',
        'inst-empty-path',
        'inst-nonexistent',
      ],
    );

    for (const item of result) {
      assert.deepEqual(Object.keys(item).sort(), ['instanceId', 'invocation', 'status']);
    }

    assert.deepEqual(result[0], { instanceId: 'inst-match', status: 'match', invocation: 'unknown' });
    assert.deepEqual(result[1], { instanceId: 'inst-diff-body', status: 'different', invocation: 'unknown' });
    assert.deepEqual(result[2], { instanceId: 'inst-diff-script', status: 'different', invocation: 'unknown' });
    assert.deepEqual(result[3], { instanceId: 'inst-extra-file', status: 'different', invocation: 'unknown' });
    assert.deepEqual(result[4], { instanceId: 'inst-missing-file', status: 'different', invocation: 'unknown' });
    assert.deepEqual(result[5], { instanceId: 'inst-extra-dir', status: 'different', invocation: 'unknown' });
    assert.deepEqual(result[6], { instanceId: 'inst-unprovided', status: 'unknown', invocation: 'unknown' });
    assert.deepEqual(result[7], { instanceId: 'inst-empty-path', status: 'unknown', invocation: 'unknown' });
    assert.deepEqual(result[8], { instanceId: 'inst-nonexistent', status: 'unknown', invocation: 'unknown' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkSkillCopies parses invocation conservatively from top-level single-line boolean frontmatter only', () => {
  const root = makeTempRoot();
  try {
    const refDir = path.join(root, 'ref');
    writeFiles(refDir, {
      'SKILL.md': '---\nname: base\ndisable-model-invocation: true\n---\n\n# Base\n',
    });

    const cases = [
      ['manual-match', '---\nname: base\ndisable-model-invocation: true\n---\n\n# Base\n', 'match', 'manual-only'],
      ['manual-crlf', '---\r\nname: base\r\ndisable-model-invocation: true\r\n---\r\n', 'different', 'manual-only'],
      ['manual-comment-eof', '---\ndisable-model-invocation: true # manual\n---', 'different', 'manual-only'],
      ['explicit-false', '---\ndisable-model-invocation: false\n---\n', 'different', 'unknown'],
      ['user-invocable-false', '---\nuser-invocable: false\n---\n', 'different', 'unknown'],
      ['both-manual-and-user-invocable-false', '---\nuser-invocable: false\ndisable-model-invocation: true\n---\n', 'different', 'manual-only'],
      ['quoted-true', '---\ndisable-model-invocation: "true"\n---\n', 'different', 'unknown'],
      ['uppercase-True', '---\ndisable-model-invocation: True\n---\n', 'different', 'unknown'],
      ['indented-nested', '---\nmetadata:\n  disable-model-invocation: true\n---\n', 'different', 'unknown'],
      ['body-only', '---\nname: base\n---\n\ndisable-model-invocation: true\n', 'different', 'unknown'],
      ['unclosed-frontmatter', '---\ndisable-model-invocation: true\n# missing close\n', 'different', 'unknown'],
      ['leading-blank-line', '\n---\ndisable-model-invocation: true\n---\n', 'different', 'unknown'],
      ['duplicate-keys', '---\ndisable-model-invocation: true\ndisable-model-invocation: false\n---\n', 'different', 'unknown'],
      ['duplicate-true', '---\ndisable-model-invocation: true\ndisable-model-invocation: true\n---\n', 'different', 'unknown'],
      ['multiline-scalar', '---\ndisable-model-invocation: |\n  true\n---\n', 'different', 'unknown'],
    ];

    const copies = new Map();
    const instanceIds = [];
    for (const [id, content] of cases) {
      const dir = path.join(root, id);
      writeFiles(dir, { 'SKILL.md': content });
      copies.set(id, dir);
      instanceIds.push(id);
    }

    const result = checkSkillCopies({ reference: refDir, copies, instanceIds });
    for (let i = 0; i < cases.length; i += 1) {
      const [id, , expectedStatus, expectedInvocation] = cases[i];
      assert.deepEqual(result[i], {
        instanceId: id,
        status: expectedStatus,
        invocation: expectedInvocation,
      });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkSkillCopies rejects unsafe or incomplete copies as unknown without ignoring entries to report match', () => {
  const root = makeTempRoot();
  try {
    const refDir = path.join(root, 'ref');
    const outsideSecret = path.join(root, 'outside-secret.txt');
    const outsideDir = path.join(root, 'outside-dir');
    fs.writeFileSync(outsideSecret, 'SECRET_VALUE_XYZ');
    writeFiles(outsideDir, { 'SKILL.md': '---\ndisable-model-invocation: true\n---\n' });

    const baseSkill = '---\nname: safe\ndisable-model-invocation: true\n---\n\n# Safe\n';
    writeFiles(refDir, { 'SKILL.md': baseSkill });

    const copies = new Map();

    // 1. Root is a symlink (also test trailing slash)
    const rootSymlink = path.join(root, 'copy-root-symlink');
    fs.symlinkSync(refDir, rootSymlink, process.platform === 'win32' ? 'junction' : 'dir');
    copies.set('root-symlink', rootSymlink);
    copies.set('root-symlink-slash', `${rootSymlink}${path.sep}`);

    // 2. Child symlink (file and directory)
    if (process.platform !== 'win32') {
      const childFileSymDir = path.join(root, 'copy-child-file-symlink');
      writeFiles(childFileSymDir, { 'SKILL.md': baseSkill });
      fs.symlinkSync(outsideSecret, path.join(childFileSymDir, 'link.txt'));
      copies.set('child-file-symlink', childFileSymDir);
    }

    const childDirSymDir = path.join(root, 'copy-child-dir-symlink');
    writeFiles(childDirSymDir, { 'SKILL.md': baseSkill });
    fs.symlinkSync(outsideDir, path.join(childDirSymDir, 'sub'), process.platform === 'win32' ? 'junction' : 'dir');
    copies.set('child-dir-symlink', childDirSymDir);

    // 3. Hidden entries (.env, .DS_Store, .git/config)
    for (const [id, rel] of [
      ['hidden-env', '.env'],
      ['hidden-ds', '.DS_Store'],
      ['hidden-git', '.git/config'],
    ]) {
      const dir = path.join(root, id);
      writeFiles(dir, { 'SKILL.md': baseSkill, [rel]: 'TOP_SECRET=1\n' });
      copies.set(id, dir);
    }

    // 4. Sensitive filenames (auth.json, credentials, token, key, etc.)
    for (const [id, rel] of [
      ['sens-auth', 'auth.json'],
      ['sens-codex-auth', 'codex-auth.json'],
      ['sens-cred', 'credentials.json'],
      ['sens-cred-dir', 'credentials/aws.txt'],
      ['sens-token', 'token.txt'],
      ['sens-api-token', 'api_token.json'],
      ['sens-pem', 'cert.pem'],
      ['sens-key', 'private.key'],
      ['sens-master-key', 'master-key.txt'],
      ['sens-ssh', 'id_ed25519'],
      ['sens-prod-env', 'prod.env'],
    ]) {
      const dir = path.join(root, id);
      writeFiles(dir, { 'SKILL.md': baseSkill, [rel]: 'SENSITIVE_DATA\n' });
      copies.set(id, dir);
    }

    const hardLinked = path.join(root, 'hard-linked');
    writeFiles(hardLinked, { 'SKILL.md': baseSkill });
    fs.linkSync(outsideSecret, path.join(hardLinked, 'linked.txt'));
    copies.set('hard-link', hardLinked);

    const empty = path.join(root, 'empty-skill');
    writeFiles(empty, { 'SKILL.md': '  ' });
    copies.set('empty', empty);

    // 5. Missing or non-regular SKILL.md
    const missingSkillMd = path.join(root, 'missing-skill-md');
    writeFiles(missingSkillMd, { 'README.md': '# Not a skill\n' });
    copies.set('missing-skill-md', missingSkillMd);

    const dirSkillMd = path.join(root, 'dir-skill-md');
    writeFiles(dirSkillMd, { 'SKILL.md': null, 'SKILL.md/nested.md': 'x' });
    copies.set('dir-skill-md', dirSkillMd);

    if (process.platform !== 'win32') {
      const symSkillMd = path.join(root, 'sym-skill-md');
      fs.mkdirSync(symSkillMd, { recursive: true });
      fs.symlinkSync(path.join(refDir, 'SKILL.md'), path.join(symSkillMd, 'SKILL.md'));
      copies.set('sym-skill-md', symSkillMd);
    }

    // 6. Regular file instead of directory
    const regularFileRoot = path.join(root, 'file-as-dir');
    fs.writeFileSync(regularFileRoot, baseSkill);
    copies.set('regular-file-root', regularFileRoot);

    // Windows 上 Git Bash 的 mkfifo 可能生成普通文件。仅用原生 FIFO 验证特殊文件。
    if (process.platform !== 'win32') {
      const fifoDir = path.join(root, 'fifo-dir');
      writeFiles(fifoDir, { 'SKILL.md': baseSkill });
      const pipe = path.join(fifoDir, 'pipe');
      execFileSync('mkfifo', [pipe]);
      assert.ok(fs.lstatSync(pipe).isFIFO());
      copies.set('special-fifo', fifoDir);
    }

    // 8. Safe lookalike filenames should NOT be falsely rejected
    const safeLookalike = path.join(root, 'safe-lookalike');
    writeFiles(safeLookalike, {
      'SKILL.md': baseSkill,
      'scripts/tokenizer.mjs': 'export default 1;\n',
      'references/keyboard.md': '# Keys\n',
      'references/auth-guide.md': '# Auth guide\n',
    });
    copies.set('safe-lookalike', safeLookalike);

    const ids = [...copies.keys()];
    const results = checkSkillCopies({ reference: refDir, copies, instanceIds: ids });
    const byId = new Map(results.map((r) => [r.instanceId, r]));

    for (const id of ids) {
      if (id === 'safe-lookalike') {
        assert.deepEqual(byId.get(id), {
          instanceId: 'safe-lookalike',
          status: 'different',
          invocation: 'manual-only',
        });
      } else {
        assert.deepEqual(
          byId.get(id),
          { instanceId: id, status: 'unknown', invocation: 'unknown' },
          `Expected ${id} to be rejected as unknown/unknown`,
        );
      }
    }
    if (process.platform !== 'win32') {
      assert.deepEqual(byId.get('special-fifo'), {
        instanceId: 'special-fifo',
        status: 'unknown',
        invocation: 'unknown',
      });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkSkillCopies enforces depth, entry-count, single-file, and total-byte limits', () => {
  const root = makeTempRoot();
  try {
    const refDir = path.join(root, 'ref');
    const baseSkill = '---\ndisable-model-invocation: true\n---\n';
    writeFiles(refDir, { 'SKILL.md': baseSkill });

    // Too deep (> 8 levels)
    const deepDir = path.join(root, 'too-deep');
    writeFiles(deepDir, {
      'SKILL.md': baseSkill,
      'd1/d2/d3/d4/d5/d6/d7/d8/d9/leaf.txt': 'deep\n',
    });

    // Too many entries (> 256)
    const manyDir = path.join(root, 'too-many');
    const manyEntries = { 'SKILL.md': baseSkill };
    for (let i = 0; i < 300; i += 1) {
      manyEntries[`items/f-${i}.txt`] = 'x';
    }
    writeFiles(manyDir, manyEntries);

    // Single file too large (> 1 MiB)
    const bigFileDir = path.join(root, 'big-file');
    writeFiles(bigFileDir, {
      'SKILL.md': baseSkill,
      'assets/big.bin': Buffer.alloc(1024 * 1024 + 1, 0x41),
    });

    // Total bytes too large (> 4 MiB across multiple valid-sized files)
    const bigTotalDir = path.join(root, 'big-total');
    const chunk = Buffer.alloc(900 * 1024, 0x42);
    writeFiles(bigTotalDir, {
      'SKILL.md': baseSkill,
      'assets/a.bin': chunk,
      'assets/b.bin': chunk,
      'assets/c.bin': chunk,
      'assets/d.bin': chunk,
      'assets/e.bin': chunk,
    });

    const copies = new Map([
      ['too-deep', deepDir],
      ['too-many', manyDir],
      ['big-file', bigFileDir],
      ['big-total', bigTotalDir],
    ]);

    const results = checkSkillCopies({
      reference: refDir,
      copies,
      instanceIds: ['too-deep', 'too-many', 'big-file', 'big-total'],
    });

    for (const item of results) {
      assert.deepEqual(item, {
        instanceId: item.instanceId,
        status: 'unknown',
        invocation: 'unknown',
      });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkSkillCopies throws on invalid/unsafe reference without exposing paths or contents', () => {
  const root = makeTempRoot();
  try {
    const secretBody = 'TOP_SECRET_REFERENCE_CONTENT_999';
    const missingRef = path.join(root, 'missing-ref-secret-name');
    assert.throws(
      () => checkSkillCopies({ reference: missingRef, copies: new Map(), instanceIds: [] }),
      (err) => {
        assertNoLeak(err, [root, missingRef, 'missing-ref-secret-name']);
        return true;
      },
    );

    assert.throws(
      () => checkSkillCopies({ reference: '', copies: new Map(), instanceIds: [] }),
      (err) => err instanceof Error,
    );

    const noSkillDir = path.join(root, 'no-skill-dir');
    writeFiles(noSkillDir, { 'notes.md': secretBody });
    assert.throws(
      () => checkSkillCopies({ reference: noSkillDir, copies: new Map(), instanceIds: [] }),
      (err) => {
        assertNoLeak(err, [root, noSkillDir, 'notes.md', secretBody]);
        return true;
      },
    );

    const badSensitiveRef = path.join(root, 'sensitive-ref');
    writeFiles(badSensitiveRef, {
      'SKILL.md': `# Skill\n${secretBody}\n`,
      'auth.json': '{"token":"SECRET_TOKEN_ABC"}',
    });
    assert.throws(
      () => checkSkillCopies({ reference: badSensitiveRef, copies: new Map(), instanceIds: [] }),
      (err) => {
        assertNoLeak(err, [root, badSensitiveRef, 'auth.json', 'SECRET_TOKEN_ABC', secretBody]);
        return true;
      },
    );

    const symRef = path.join(root, 'sym-ref');
    const validRef = path.join(root, 'valid-ref');
    writeFiles(validRef, { 'SKILL.md': '# Valid\n' });
    fs.symlinkSync(validRef, symRef, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(
      () => checkSkillCopies({ reference: `${symRef}${path.sep}`, copies: new Map(), instanceIds: [] }),
      (err) => {
        assertNoLeak(err, [root, symRef, validRef]);
        return true;
      },
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkSkillCopies does not execute scripts inside skill directories and handles unreadable files safely', () => {
  const root = makeTempRoot();
  try {
    const marker = path.join(root, 'executed.marker');
    const refDir = path.join(root, 'ref');
    const copyDir = path.join(root, 'copy');
    const script = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'pwned');\n`;
    writeFiles(refDir, { 'SKILL.md': '# Skill\n', 'scripts/run.mjs': script });
    writeFiles(copyDir, { 'SKILL.md': '# Skill\n', 'scripts/run.mjs': script });

    const res = checkSkillCopies({
      reference: refDir,
      copies: new Map([['codex', copyDir]]),
      instanceIds: ['codex'],
    });
    assert.deepEqual(res, [{ instanceId: 'codex', status: 'match', invocation: 'unknown' }]);
    assert.equal(fs.existsSync(marker), false);

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const unreadableDir = path.join(root, 'unreadable-copy');
      writeFiles(unreadableDir, {
        'SKILL.md': '---\ndisable-model-invocation: true\n---\n',
        'scripts/locked.txt': 'secret',
      });
      const lockedFile = path.join(unreadableDir, 'scripts/locked.txt');
      fs.chmodSync(lockedFile, 0o000);
      try {
        const lockedRes = checkSkillCopies({
          reference: refDir,
          copies: new Map([['codex', unreadableDir]]),
          instanceIds: ['codex'],
        });
        assert.deepEqual(lockedRes, [{ instanceId: 'codex', status: 'unknown', invocation: 'unknown' }]);
      } finally {
        fs.chmodSync(lockedFile, 0o644);
      }
    }

    assert.deepEqual(checkSkillCopies({ reference: refDir, copies: undefined, instanceIds: ['codex'] }), [
      { instanceId: 'codex', status: 'unknown', invocation: 'unknown' },
    ]);
    assert.deepEqual(checkSkillCopies({ reference: refDir, copies: new Map(), instanceIds: [] }), []);
    assert.throws(() => checkSkillCopies({ reference: refDir, copies: {}, instanceIds: [] }), TypeError);
    assert.throws(() => checkSkillCopies({ reference: refDir, copies: new Map(), instanceIds: 'codex' }), TypeError);
    assert.throws(() => checkSkillCopies({ reference: refDir, copies: new Map(), instanceIds: [''] }), TypeError);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
