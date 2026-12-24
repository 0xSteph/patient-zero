import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { detectHookSystem, installHook, removeHook } from '../src/hook-installer.js';

async function makeGitRepo() {
  const dir = await mkdtemp(path.join(tmpdir(), 'p0-hook-'));
  await mkdir(path.join(dir, '.git/hooks'), { recursive: true });
  return dir;
}

// ---------- detectHookSystem ----------

test('detectHookSystem: returns native for a bare git repo', async () => {
  const dir = await makeGitRepo();
  try {
    assert.equal(detectHookSystem(dir), 'native');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('detectHookSystem: returns husky when .husky/ exists', async () => {
  const dir = await makeGitRepo();
  try {
    await mkdir(path.join(dir, '.husky'), { recursive: true });
    assert.equal(detectHookSystem(dir), 'husky');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('detectHookSystem: returns lefthook when lefthook.yml exists', async () => {
  const dir = await makeGitRepo();
  try {
    await writeFile(path.join(dir, 'lefthook.yml'), '', 'utf8');
    assert.equal(detectHookSystem(dir), 'lefthook');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('detectHookSystem: returns pre-commit when .pre-commit-config.yaml exists', async () => {
  const dir = await makeGitRepo();
  try {
    await writeFile(path.join(dir, '.pre-commit-config.yaml'), '', 'utf8');
    assert.equal(detectHookSystem(dir), 'pre-commit');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------- installHook ----------

test('installHook: native — creates executable .git/hooks/pre-commit when none exists', async () => {
  const dir = await makeGitRepo();
  try {
    const result = await installHook({ cwd: dir });
    assert.equal(result.system, 'native');
    assert.equal(result.action, 'created');
    const hookPath = path.join(dir, '.git/hooks/pre-commit');
    const body = await readFile(hookPath, 'utf8');
    assert.match(body, /^#!/m, 'shebang present');
    assert.match(body, /patient-zero/);
    // Skip exec-bit assertion on Windows — NTFS has no Unix permission bits.
    if (process.platform !== 'win32') {
      const st = await stat(hookPath);
      assert.equal(st.mode & 0o111, 0o111, 'executable bits set');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('installHook: native — idempotent (re-install replaces managed block only)', async () => {
  const dir = await makeGitRepo();
  try {
    await installHook({ cwd: dir });
    const after1 = await readFile(path.join(dir, '.git/hooks/pre-commit'), 'utf8');
    await installHook({ cwd: dir });
    const after2 = await readFile(path.join(dir, '.git/hooks/pre-commit'), 'utf8');
    assert.equal(after1, after2, 'second install must be a no-op');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('installHook: native — preserves unrelated existing hook content', async () => {
  const dir = await makeGitRepo();
  try {
    const userHook = '#!/bin/sh\necho "my custom check"\nmake lint\n';
    await writeFile(path.join(dir, '.git/hooks/pre-commit'), userHook, 'utf8');
    await installHook({ cwd: dir });
    const after = await readFile(path.join(dir, '.git/hooks/pre-commit'), 'utf8');
    assert.match(after, /my custom check/);
    assert.match(after, /make lint/);
    assert.match(after, /patient-zero/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('installHook: husky — creates .husky/pre-commit', async () => {
  const dir = await makeGitRepo();
  try {
    await mkdir(path.join(dir, '.husky'), { recursive: true });
    const result = await installHook({ cwd: dir });
    assert.equal(result.system, 'husky');
    const body = await readFile(path.join(dir, '.husky/pre-commit'), 'utf8');
    assert.match(body, /patient-zero/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('installHook: lefthook — appends pre-commit entry', async () => {
  const dir = await makeGitRepo();
  try {
    await writeFile(path.join(dir, 'lefthook.yml'), 'pre-push:\n  commands:\n    test:\n      run: npm test\n', 'utf8');
    const result = await installHook({ cwd: dir });
    assert.equal(result.system, 'lefthook');
    const body = await readFile(path.join(dir, 'lefthook.yml'), 'utf8');
    assert.match(body, /patient-zero/);
    assert.match(body, /pre-commit:/);
    assert.match(body, /pre-push:/, 'must preserve existing pre-push config');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('installHook: pre-commit — appends a local repo entry', async () => {
  const dir = await makeGitRepo();
  try {
    await writeFile(path.join(dir, '.pre-commit-config.yaml'), 'repos:\n- repo: https://github.com/example/repo\n  rev: v1\n  hooks: []\n', 'utf8');
    const result = await installHook({ cwd: dir });
    assert.equal(result.system, 'pre-commit');
    const body = await readFile(path.join(dir, '.pre-commit-config.yaml'), 'utf8');
    assert.match(body, /patient-zero/);
    assert.match(body, /local/);
    assert.match(body, /repos:/, 'must preserve existing repos: header');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('installHook: explicit --system override beats auto-detect', async () => {
  const dir = await makeGitRepo();
  try {
    await mkdir(path.join(dir, '.husky'), { recursive: true });
    // Auto-detect would say husky; force native.
    const result = await installHook({ cwd: dir, system: 'native' });
    assert.equal(result.system, 'native');
    assert.equal(result.path, '.git/hooks/pre-commit');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('installHook: errors when cwd is not a git repository', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'p0-nongit-'));
  try {
    await assert.rejects(installHook({ cwd: dir }), /not a git repository/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------- removeHook ----------

test('removeHook: removes managed block from native hook, preserving user content', async () => {
  const dir = await makeGitRepo();
  try {
    const userHook = '#!/bin/sh\necho "my own thing"\n';
    await writeFile(path.join(dir, '.git/hooks/pre-commit'), userHook, 'utf8');
    await installHook({ cwd: dir });
    const result = await removeHook({ cwd: dir });
    assert.ok(result.removed.length >= 1);
    const after = await readFile(path.join(dir, '.git/hooks/pre-commit'), 'utf8');
    assert.match(after, /my own thing/);
    assert.doesNotMatch(after, /patient-zero/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('removeHook: deletes hook file entirely if it had only our content', async () => {
  const dir = await makeGitRepo();
  try {
    await installHook({ cwd: dir });
    const result = await removeHook({ cwd: dir });
    assert.ok(result.removed.includes('.git/hooks/pre-commit'));
    // File should be gone
    await assert.rejects(stat(path.join(dir, '.git/hooks/pre-commit')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('removeHook: no-op when no patient-zero hook is installed', async () => {
  const dir = await makeGitRepo();
  try {
    const result = await removeHook({ cwd: dir });
    assert.equal(result.removed.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------- what is there already keeps working ----------

const inRepo = async (files, fn) => {
  const dir = await makeGitRepo();
  try {
    for (const [rel, body] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await writeFile(path.join(dir, rel), body, 'utf8');
    }
    return await fn(dir, (rel) => readFile(path.join(dir, rel), 'utf8'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Makes a commit with git itself. `npx` is replaced by a script that notes it ran and exits with `code`. */
function commit(dir, code) {
  const env = { ...process.env, PATH: `${path.join(dir, 'bin')}${path.delimiter}${process.env.PATH}`, NPX_EXIT: String(code), GIT_CONFIG_GLOBAL: path.join(dir, 'none'), GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of Object.keys(env)) if (key !== 'PATH' && /^path$/i.test(key)) delete env[key];
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-m', 'x'], { cwd: dir, env, encoding: 'utf8' });
  return { ok: r.status === 0, ran: r.stderr.includes('NPX --yes patient-zero@latest scan --no-user'), text: r.stderr };
}
const NPX = '#!/bin/sh\necho "NPX $*" >&2\nexit $NPX_EXIT\n';

for (const [label, script, without, withClean] of [
  ['whose last check fails', '#!/bin/sh\nfalse\n', false, false],
  ['that ends in exit 0', '#!/usr/bin/env bash\nexit 0\n', true, true],
]) {
  test(`installHook: native, with a hook ${label}`, () =>
    inRepo({ 'bin/npx': NPX }, async (dir, read) => {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      const { chmod } = await import('node:fs/promises');
      await chmod(path.join(dir, 'bin/npx'), 0o755);
      const hook = path.join(dir, '.git/hooks/pre-commit');
      await writeFile(hook, script);
      await chmod(hook, 0o755);
      assert.equal(commit(dir, 0).ok, without);
      await installHook({ cwd: dir });
      assert.deepEqual([commit(dir, 0).ok, commit(dir, 0).ran], [withClean, true]);
      const stopped = commit(dir, 1);
      assert.deepEqual([stopped.ok, stopped.ran], [false, true]);
      assert.match(stopped.text, /patient-zero stopped this commit[\s\S]*git commit --no-verify/);
      await removeHook({ cwd: dir });
      assert.equal(await read('.git/hooks/pre-commit'), script);
    }));
}

// Git checks files out like this on Windows. Only its own shell there reads them.
for (const [label, rel, script] of [
  ['husky 8', '.husky/pre-commit', '#!/usr/bin/env sh\r\n. "$(dirname -- "$0")/_/husky.sh"\r\n\r\necho OWN >&2\r\n'],
  ['plain git', '.git/hooks/pre-commit', '#!/bin/sh\r\necho OWN >&2\r\n'],
]) {
  test(`installHook: ${label}, a hook with Windows line endings keeps its own lines`, () =>
    inRepo({ 'bin/npx': NPX, '.husky/_/husky.sh': '#!/usr/bin/env sh\nif [ -z "$husky_skip_init" ]; then\n  readonly husky_skip_init=1\n  export husky_skip_init\n  sh -e "$0" "$@"\n  exit $?\nfi\n' }, async (dir, read) => {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      if (rel.startsWith('.husky')) execFileSync('git', ['config', 'core.hooksPath', '.husky'], { cwd: dir });
      const { chmod } = await import('node:fs/promises');
      for (const [file, body] of [['bin/npx', NPX], [rel, script]]) {
        await writeFile(path.join(dir, file), body);
        await chmod(path.join(dir, file), 0o755);
      }
      await installHook({ cwd: dir, system: rel.startsWith('.husky') ? 'husky' : 'native' });
      const lines = (await read(rel)).split('\n');
      for (const line of script.split('\n')) assert.ok(lines.includes(line), JSON.stringify(line));
      if (process.platform === 'win32') {
        const passed = commit(dir, 0);
        assert.deepEqual([passed.ok, passed.ran, passed.text.match(/OWN/g)?.length], [true, true, 1], passed.text);
        assert.deepEqual([commit(dir, 1).ok, commit(dir, 1).ran], [false, true]);
      }
      await removeHook({ cwd: dir });
      assert.equal(await read(rel), script);
    }));
}

test('installHook: native, a hook without a first line for the shell gets one', () =>
  inRepo({ '.git/hooks/pre-commit': 'make lint\n' }, async (dir, read) => {
    await installHook({ cwd: dir });
    assert.match(await read('.git/hooks/pre-commit'), /^#!\/bin\/sh\n# >>> patient-zero[\s\S]*<<<\nmake lint\n$/);
  }));

test('installHook: a hook in another language is left alone', () =>
  inRepo({ '.git/hooks/pre-commit': '#!/usr/bin/env python3\nprint(1)\n' }, async (dir, read) => {
    await assert.rejects(installHook({ cwd: dir, system: 'native' }), /not a shell script, so it was left as it is[\s\S]*npx --yes patient-zero@latest scan/);
    assert.equal(await read('.git/hooks/pre-commit'), '#!/usr/bin/env python3\nprint(1)\n');
  }));

test('installHook: husky 8 runs the block once, after its own first lines', () =>
  inRepo({ '.husky/pre-commit': '#!/usr/bin/env sh\n. "$(dirname -- "$0")/_/husky.sh"\n\nnpm test\n' }, async (dir, read) => {
    await installHook({ cwd: dir });
    assert.match(await read('.husky/pre-commit'), /husky\.sh"\n# >>> patient-zero[\s\S]*<<<\n\nnpm test\n$/);
    await removeHook({ cwd: dir });
    assert.equal(await read('.husky/pre-commit'), '#!/usr/bin/env sh\n. "$(dirname -- "$0")/_/husky.sh"\n\nnpm test\n');
  }));

test('installHook: the block of an older version is replaced, wherever it is', () =>
  inRepo({ '.git/hooks/pre-commit': '#!/bin/sh\nmake lint\n\n# >>> patient-zero hook (managed by `npx patient-zero install-hook`) >>>\nnpx patient-zero@latest scan --no-github --ecosystem npm --offline\n# <<< patient-zero hook <<<\n' }, async (dir, read) => {
    await installHook({ cwd: dir });
    const text = await read('.git/hooks/pre-commit');
    assert.equal(text.match(/>>> patient-zero/g).length, 1);
    assert.doesNotMatch(text, /--ecosystem/);
    assert.match(text, /<<<\nmake lint\n$/);
  }));

const LEFTHOOK = '# our hooks\npre-commit:\n    parallel: true # fast\n    commands:\n        lint:\n            run: npm run lint\n\npre-push:\n    commands:\n        test: { run: npm test }\n';
const PRE_COMMIT = '# our hooks\nrepos:\n  # first\n  - repo: https://github.com/example/one\n    rev: v1\n    hooks:\n      - id: lint\n';
const COMMAND = 'npx --yes patient-zero@latest scan --no-user';

for (const [label, file, text] of [
  ['lefthook with commands', 'lefthook.yml', LEFTHOOK],
  ['lefthook with only jobs', 'lefthook.yml', 'pre-commit:\n  jobs:\n    - run: npm test\n'],
  ['lefthook with an empty section', 'lefthook.yml', 'pre-commit:\n'],
  ['lefthook without the section, and no line end', '.lefthook.yml', 'pre-push:\n  commands:\n    test:\n      run: npm test'],
  ['lefthook, only comments', 'lefthook.yml', '# nothing yet\n'],
  ['pre-commit with indented items', '.pre-commit-config.yaml', PRE_COMMIT],
  ['pre-commit without indentation', '.pre-commit-config.yaml', PRE_COMMIT.replace(/^ {2}/gm, '')],
  ['pre-commit without repos', '.pre-commit-config.yaml', 'repos: []\n'],
  ['pre-commit with settings after the list', '.pre-commit-config.yaml', `${PRE_COMMIT}\nci:\n  autofix_prs: false\n`],
]) {
  test(`installHook: ${label} stays valid and comes back unchanged`, () =>
    inRepo({ [file]: text }, async (dir, read) => {
      const before = parse(text) ?? {};
      await installHook({ cwd: dir });
      const once = await read(file);
      const now = parse(once);
      if (file.includes('lefthook')) {
        assert.equal(now['pre-commit'].commands['patient-zero'].run, COMMAND);
        assert.deepEqual({ ...now, 'pre-commit': 0 }, { ...before, 'pre-commit': 0 });
        for (const [name, c] of Object.entries(before['pre-commit']?.commands ?? {})) assert.deepEqual(now['pre-commit'].commands[name], c);
      } else {
        assert.equal(now.repos[0].hooks[0].entry, COMMAND);
        assert.deepEqual({ ...now, repos: now.repos.slice(1) }, before);
      }
      // Every line that was there is still there.
      for (const line of text.split('\n')) if (line !== 'repos: []') assert.ok(once.split('\n').includes(line), line);
      await installHook({ cwd: dir });
      assert.equal(await read(file), once);
      await installHook({ cwd: dir, offline: true });
      assert.match(await read(file), /scan --no-user --offline\n/);
      await removeHook({ cwd: dir });
      assert.deepEqual(parse(await read(file)) ?? {}, label.includes('empty section') ? {} : before);
      if (!label.includes('empty section')) assert.equal((await read(file)).trimEnd(), text.trimEnd());
    }));
}

test('installHook: a file it cannot add to safely is left alone, with the lines to add', async () => {
  for (const [file, text] of [
    ['lefthook.yml', 'pre-commit: { commands: { lint: { run: x } } }\n'],
    ['lefthook.yml', 'a: 1\na: 2\n'],
    ['.pre-commit-config.yaml', 'repos: [{ repo: local, hooks: [] }]\n'],
  ]) {
    await inRepo({ [file]: text }, async (dir, read) => {
      await assert.rejects(installHook({ cwd: dir }), /so it was left as it is\. To add patient-zero yourself:\n[\s\S]*npx --yes patient-zero@latest scan/);
      assert.equal(await read(file), text);
    });
  }
});

test('installHook: what an older version broke is repaired', () =>
  inRepo({ 'lefthook.yml': `${LEFTHOOK}\n# Added by \`npx patient-zero install-hook\`\npre-commit:\n  commands:\n    patient-zero:\n      run: npx patient-zero@latest scan --no-github --ecosystem npm --offline\n` }, async (dir, read) => {
    await assert.rejects(async () => parse(await read('lefthook.yml')), /unique/);
    await installHook({ cwd: dir });
    assert.deepEqual(Object.keys(parse(await read('lefthook.yml'))['pre-commit'].commands), ['patient-zero', 'lint']);
    await removeHook({ cwd: dir });
    assert.equal(await read('lefthook.yml'), LEFTHOOK);
  }));

test('removeHook: takes out only our entry, not what was added below or beside it', () =>
  inRepo({ '.pre-commit-config.yaml': PRE_COMMIT }, async (dir, read) => {
    await installHook({ cwd: dir });
    const file = path.join(dir, '.pre-commit-config.yaml');
    await writeFile(file, `${(await read('.pre-commit-config.yaml')).replace('      pass_filenames: false\n', '      pass_filenames: false\n      - id: mine\n        name: mine\n        language: system\n        entry: make\n')}  - repo: https://github.com/example/two\n    rev: v2\n    hooks:\n      - id: two\n`);
    assert.deepEqual((await removeHook({ cwd: dir })).removed, ['.pre-commit-config.yaml (entry stripped)']);
    assert.deepEqual(parse(await read('.pre-commit-config.yaml')).repos.map((r) => r.hooks.map((h) => h.id)), [['mine'], ['lint'], ['two']]);
  }));

test('removeHook: says so when it cannot read the file our entry is in', () =>
  inRepo({ 'lefthook.yml': 'pre-commit:\n  commands:\n    patient-zero:\n      run: x\npre-commit:\n' }, async (dir) => {
    await assert.rejects(removeHook({ cwd: dir }), /lefthook\.yml is not valid YAML, so it was left as it is\. To finish, delete patient-zero/);
  }));

test('removeHook: does not claim to have changed a hook without our block', () =>
  inRepo({ '.git/hooks/pre-commit': '#!/bin/sh\nmake\n' }, async (dir) => {
    assert.deepEqual((await removeHook({ cwd: dir })).removed, []);
  }));

test('installHook: checks Python too, and looks packages up unless told not to', () =>
  inRepo({}, async (dir) => {
    assert.equal((await installHook({ cwd: dir })).command, COMMAND);
    assert.equal((await installHook({ cwd: dir, offline: true })).command, `${COMMAND} --offline`);
  }));
