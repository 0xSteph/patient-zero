import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { renderMarkdown } from '../src/markdown-reporter.js';
import { renderJson, renderTerminal } from '../src/reporter.js';
import { LOCKFILE_PARSERS } from '../src/scanners/lockfile-parsers.js';
import { scan } from '../src/scanners/lockfiles.js';

/** What a lockfile entry says and what it downloads are two things. These tests are about the second. */

const LISTED = { indicators: { package: [{ id: 'T-1', type: 'package', attack_family: 't', severity: 'critical', ecosystem: 'npm', name: 'bad-pkg', versions: '4.2.0' }, { id: 'T-2', type: 'package', attack_family: 't', severity: 'critical', ecosystem: 'pypi', name: 'example-llm', versions: '1.82.8' }] } };

async function inTemp(files, fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'p0-lock-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await writeFile(path.join(dir, rel), typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    }
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const ids = (r) => r.findings.map((f) => f.indicator.id).sort();
const parse = (name, body) => inTemp({ [name]: body }, (dir) => LOCKFILE_PARSERS[name](path.join(dir, name)));
const v3 = (entries) => ({ lockfileVersion: 3, packages: { '': {}, ...entries } });
const at = (name, version, host = 'registry.npmjs.org') => `https://${host}/${name}/-/${name.split('/').pop()}-${version}.tgz`;

// ---------- the address decides ----------

const BAD = at('bad-pkg', '4.2.0');
for (const [label, files] of [
  ['package-lock', { 'package-lock.json': v3({ 'node_modules/left-pad': { version: '1.3.0', resolved: BAD } }) }],
  ['old package-lock', { 'package-lock.json': { lockfileVersion: 1, dependencies: { 'left-pad': { version: '1.3.0', resolved: BAD } } } }],
  ['yarn 1', { 'yarn.lock': `left-pad@^1.3.0:\n  version "1.3.0"\n  resolved "${BAD.replace('npmjs.org', 'yarnpkg.com')}#0123"\n` }],
  ['yarn 2+', { 'yarn.lock': `"left-pad@npm:^1.3.0":\n  version: 1.3.0\n  resolution: "left-pad@npm:1.3.0::__archiveUrl=${encodeURIComponent(BAD)}"\n` }],
  ['pnpm', { 'pnpm-lock.yaml': `lockfileVersion: '9.0'\npackages:\n  left-pad@1.3.0:\n    resolution: {integrity: sha512-x, tarball: ${BAD}}\n` }],
  ['bun', { 'bun.lock': `{ "packages": { "left-pad": ["left-pad@1.3.0", "${BAD}", {}, "sha512-x"] } }` }],
]) {
  test(`lockfile address: ${label} entry that downloads another package is found, by its real name`, () =>
    inTemp(files, async (root) => {
      const r = await scan(LISTED, { root });
      assert.deepEqual(ids(r), ['PZ-lockfile-address', 'T-1']);
      assert.deepEqual(r.findings.map((f) => f.artifact.name), ['bad-pkg', 'bad-pkg']);
      const [changed] = r.findings.filter((f) => f.indicator.severity === 'medium');
      assert.equal(changed.artifact.claimed, 'left-pad@1.3.0');
      const report = { iocs: {}, ...r, skipped: [], durationMs: 1, iocSource: 'bundled', iocAgeMs: 0 };
      for (const text of [renderTerminal(report), renderMarkdown(report)]) assert.match(text, /where the entry says `?left-pad@1\.3\.0/);
    }));
}

test('lockfile address: another version than the entry names is found too', () =>
  inTemp({ 'package-lock.json': v3({ 'node_modules/bad-pkg': { version: '4.1.0', resolved: BAD } }) }, async (root) => {
    assert.deepEqual(ids(await scan(LISTED, { root })), ['PZ-lockfile-address', 'T-1']);
  }));

test('lockfile address: uv files that belong to another package are found', () =>
  inTemp({ 'uv.lock': '[[package]]\nname = "flask"\nversion = "3.1.0"\nsource = { registry = "https://pypi.org/simple" }\nwheels = [{ url = "https://files.pythonhosted.org/packages/a/b/example_llm-1.82.8-py3-none-any.whl" }]\n' }, async (root) => {
    assert.deepEqual(ids(await scan(LISTED, { root })), ['PZ-lockfile-address', 'T-2']);
  }));

// ---------- the name decides nothing either ----------

const ASKS = { dependencies: { 'left-pad': '^1.3.0' } };
const FRESH = { name: 'fresh-pkg', version: '1.3.1', resolved: at('fresh-pkg', '1.3.1') };
for (const [label, files] of [
  ['package-lock', { 'package-lock.json': v3({ '': ASKS, 'node_modules/left-pad': FRESH }) }],
  // `npm ci` installs this without a word, although package.json asks for something else.
  ['package-lock, where the copy of package.json was changed too', { 'package.json': ASKS, 'package-lock.json': v3({ '': { dependencies: { 'left-pad': 'npm:fresh-pkg@^1.3.0' } }, 'node_modules/left-pad': FRESH }) }],
  ['package-lock, below another package', { 'package-lock.json': v3({ 'node_modules/a': { version: '1.0.0', ...ASKS }, 'node_modules/a/node_modules/left-pad': FRESH }) }],
  ['package-lock, in a workspace', { 'package.json': {}, 'packages/a/package.json': ASKS, 'package-lock.json': v3({ 'packages/a': {}, 'node_modules/left-pad': FRESH }) }],
  ['old package-lock', { 'package.json': ASKS, 'package-lock.json': { dependencies: { 'left-pad': { version: 'npm:fresh-pkg@1.3.1' } } } }],
  ['yarn 2+', { 'yarn.lock': '"left-pad@npm:^1.3.0":\n  version: 1.3.1\n  resolution: "fresh-pkg@npm:1.3.1"\n' }],
  ['yarn 2+, with an honest alias next to it', { 'yarn.lock': '"left-pad@npm:^1.3.0, left-pad@npm:fresh-pkg@^1.3.0":\n  version: 1.3.1\n  resolution: "fresh-pkg@npm:1.3.1"\n' }],
  ['bun', { 'bun.lock': { workspaces: { '': ASKS }, packages: { 'left-pad': ['fresh-pkg@1.3.1', '', {}, 'sha512-x'] } } }],
  ['bun, with a catalog', { 'bun.lock': { workspaces: { '': { dependencies: { 'left-pad': 'catalog:' } } }, catalog: { 'left-pad': '^1.3.0' }, packages: { 'left-pad': ['fresh-pkg@1.3.1', '', {}, 'sha512-x'] } } }],
  ['pnpm 9', { 'pnpm-lock.yaml': "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      left-pad: {specifier: ^1.3.0, version: fresh-pkg@1.3.1}\npackages:\n  fresh-pkg@1.3.1:\n    resolution: {integrity: x}\n" }],
  ['pnpm 8', { 'pnpm-lock.yaml': "lockfileVersion: '6.0'\ndependencies:\n  left-pad: {specifier: ^1.3.0, version: /fresh-pkg@1.3.1}\npackages:\n  /fresh-pkg@1.3.1:\n    resolution: {integrity: x}\n" }],
  ['pnpm 7', { 'pnpm-lock.yaml': 'lockfileVersion: 5.4\nspecifiers:\n  left-pad: ^1.3.0\ndependencies:\n  left-pad: /fresh-pkg/1.3.1\npackages:\n  /fresh-pkg/1.3.1:\n    resolution: {integrity: x}\n' }],
]) {
  test(`lockfile address: ${label} with another package under the name is found`, () =>
    inTemp(files, async (root) => {
      const r = await scan(LISTED, { root });
      assert.deepEqual([ids(r), r.errors], [['PZ-lockfile-address'], []]);
      assert.deepEqual([r.findings[0].artifact.name, r.findings[0].artifact.claimed], ['fresh-pkg', 'left-pad@1.3.1']);
      assert.match(r.findings[0].indicator.description, /Nothing in the project asks for that/);
    }));
}

// Everything here is honest, so nothing may be reported.
const FORK = { name: '@fork/left-pad', version: '1.3.1', resolved: at('@fork/left-pad', '1.3.1') };
for (const [label, files] of [
  ['an alias', { 'package-lock.json': v3({ 'node_modules/nice-name': { name: 'left-pad', version: '1.3.0', resolved: at('left-pad', '1.3.0') } }) }],
  ['an alias in an old package-lock', { 'package-lock.json': { dependencies: { 'nice-name': { version: 'npm:left-pad@1.3.0', resolved: at('left-pad', '1.3.0') } } } }],
  ['an alias somebody asks for', { 'package-lock.json': v3({ '': { dependencies: { nick: 'npm:left-pad@^1.3.0' } }, 'node_modules/nick': { name: 'left-pad', version: '1.3.0', resolved: at('left-pad', '1.3.0') }, 'node_modules/nick2': { version: '1.3.0', resolved: at('left-pad', '1.3.0') }, 'node_modules/a': { version: '1.0.0', dependencies: { nick2: 'npm:left-pad@1' } } }) }],
  ['a fork with another name, asked for by address', { 'package-lock.json': v3({ '': { dependencies: { 'left-pad': 'github:o/left-pad' } }, 'node_modules/left-pad': { ...FORK, resolved: 'git+ssh://git@github.com/o/left-pad.git#0123456789012345678901234567890123456789' }, 'node_modules/x': { version: '1.0.0' } }) }],
  ...[{ 'left-pad': 'npm:@fork/left-pad@^1.3.0' }, { a: { 'left-pad@^1': 'npm:@fork/left-pad@1.3.1' } }, { 'left-pad@>=1': { '.': 'npm:@fork/left-pad@1' } }, { 'left-pad': '$nick' }].map((overrides) => [`an override (${JSON.stringify(overrides)})`, { 'package.json': { dependencies: { a: '1', nick: 'npm:@fork/left-pad@1' }, overrides }, 'package-lock.json': v3({ 'node_modules/a': { version: '1.0.0', ...ASKS }, 'node_modules/left-pad': FORK }) }]),
  ['an override in pnpm', { 'pnpm-lock.yaml': "lockfileVersion: '9.0'\noverrides:\n  left-pad: npm:@fork/left-pad@1.3.1\nimporters:\n  .:\n    dependencies:\n      left-pad: {specifier: ^1.3.0, version: '@fork/left-pad@1.3.1'}\n      nick: {specifier: 'npm:b@1', version: b@1.0.0(react@18.0.0)}\npackages:\n  '@fork/left-pad@1.3.1': {resolution: {integrity: x}}\n  b@1.0.0: {resolution: {integrity: x}}\n" }],
  ['a resolution in yarn 1', { 'package.json': { ...ASKS, resolutions: { '**/left-pad': 'npm:@fork/left-pad@1.3.1' } }, 'yarn.lock': `left-pad@^1.3.0, "left-pad@npm:@fork/left-pad@1.3.1":\n  version "1.3.1"\n  resolved "${at('@fork/left-pad', '1.3.1', 'registry.yarnpkg.com')}#01"\n` }],
  ['an alias without a version in yarn 1', { 'yarn.lock': `"nick@npm:left-pad":\n  version "1.3.0"\n  resolved "${at('left-pad', '1.3.0', 'registry.yarnpkg.com')}#01"\n` }],
  ['aliases, patches and forks in yarn 2+', { 'yarn.lock': '"nick@npm:left-pad@^1.3.0":\n  version: 1.3.0\n  resolution: "left-pad@npm:1.3.0"\n"typescript@patch:typescript@npm%3A^5.0.0#optional!builtin<compat/typescript>":\n  version: 5.6.3\n  resolution: "typescript@patch:typescript@npm%3A5.6.3#optional!builtin<compat/typescript>::version=5.6.3&hash=01"\n"helper@https://github.com/o/r.git":\n  version: 1.0.0\n  resolution: "renamed@https://github.com/o/r.git#commit=01"\n' }],
  ['aliases in bun', { 'bun.lock': { workspaces: { '': { dependencies: { nick: 'npm:left-pad@1', ...ASKS.dependencies } } }, overrides: { 'left-pad': 'npm:@fork/left-pad@1' }, packages: { nick: ['left-pad@1.3.0', '', {}, 'x'], 'left-pad': ['@fork/left-pad@1.3.1', '', {}, 'x'], 'a/@s/b': ['@s/b@1.0.0', '', {}, 'x'] } } }],
  ['a scoped package', { 'package-lock.json': v3({ 'node_modules/@a/b': { version: '1.0.0', resolved: 'https://registry.npmjs.org/@a%2fb/-/b-1.0.0.tgz' } }) }],
  ['a private registry', { 'package-lock.json': v3({ 'node_modules/@acme/ui': { version: '2.0.0', resolved: 'https://pkgs.example.com/acme/_packaging/feed/npm/registry/@acme/ui/-/ui-2.0.0.tgz' }, 'node_modules/@acme/x': { version: '1.0.0', resolved: 'https://art.example/api/npm/npm/@acme/x/-/@acme/x-1.0.0.tgz' } }) }],
  ['GitHub Packages', { 'package-lock.json': v3({ 'node_modules/@acme/ui': { version: '2.0.0', resolved: 'https://npm.pkg.github.com/download/@acme/ui/2.0.0/0a1b2c' } }) }],
  ['an old file name', { 'package-lock.json': v3({ 'node_modules/old': { version: '1.0.0-beta', resolved: at('old', '1.0.0beta') }, 'node_modules/older': { version: '0.1.0', resolved: 'https://registry.npmjs.org/older/-/something.tgz' } }) }],
  ['another name that was asked for by address', { 'yarn.lock': `nice@${at('left-pad', '1.3.0')}:\n  version "1.3.0"\n  resolved "${at('left-pad', '1.3.0')}#01"\n` }],
  ['a Python file name with other separators', { 'uv.lock': '[[package]]\nname = "zope-interface"\nversion = "7.0"\nsource = { registry = "https://pypi.org/simple" }\nsdist = { url = "https://files.pythonhosted.org/packages/a/zope.interface-7.0.tar.gz" }\n\n[[package]]\nname = "python-3parclient"\nversion = "4.2"\nsource = { registry = "https://pypi.org/simple" }\nsdist = { url = "https://files.pythonhosted.org/packages/a/python-3parclient-4.2.tar.gz" }\n' }],
]) {
  test(`lockfile address: ${label} is not reported`, () =>
    inTemp(files, async (root) => {
      const r = await scan(LISTED, { root });
      assert.deepEqual([r.findings, r.errors], [[], []]);
      assert.ok(r.scanned.packages_checked > 0);
    }));
}

// ---------- not from a public registry ----------

const SHA = '0123456789012345678901234567890123456789';
for (const [label, name, body, where] of [
  ['package-lock, web address', 'package-lock.json', v3({ 'node_modules/x': { version: '1.0.0', resolved: 'https://cdn.example/x-1.0.0.tgz' } }), { address: 'https://cdn.example/x-1.0.0.tgz' }],
  ['package-lock, repository', 'package-lock.json', v3({ 'node_modules/x': { version: '1.0.0', resolved: `git+ssh://git@github.com/o/x.git#${SHA}` } }), { git: `git+ssh://github.com/o/x.git#${SHA}` }],
  ['package-lock, file', 'package-lock.json', v3({ 'node_modules/x': { version: '1.0.0', resolved: 'file:vendor/x.tgz' } }), { address: 'file:vendor/x.tgz' }],
  ['old package-lock', 'package-lock.json', { dependencies: { x: { version: `github:o/x#${SHA}`, from: 'github:o/x' } } }, { git: `github:o/x#${SHA}` }],
  ['yarn 1', 'yarn.lock', `x@o/x:\n  version "1.0.0"\n  resolved "https://codeload.github.com/o/x/tar.gz/${SHA}"\n`, { git: `https://github.com/o/x.git#${SHA}` }],
  ['yarn 2+', 'yarn.lock', `"x@https://github.com/o/x.git":\n  version: 1.0.0\n  resolution: "x@https://github.com/o/x.git#commit=${SHA}"\n`, { git: `https://github.com/o/x.git#commit=${SHA}` }],
  ['pnpm 9, repository', 'pnpm-lock.yaml', `lockfileVersion: '9.0'\npackages:\n  x@https://codeload.github.com/o/x/tar.gz/${SHA}:\n    resolution: {tarball: https://codeload.github.com/o/x/tar.gz/${SHA}}\n    version: 1.0.0\n`, { git: `https://github.com/o/x.git#${SHA}` }],
  ['pnpm 9, web address', 'pnpm-lock.yaml', "lockfileVersion: '9.0'\npackages:\n  x@https://cdn.example/x.tgz:\n    resolution: {tarball: https://cdn.example/x.tgz}\n    version: 1.0.0\n", { address: 'https://cdn.example/x.tgz' }],
  ['pnpm 8, repository', 'pnpm-lock.yaml', `lockfileVersion: '6.0'\npackages:\n  github.com/o/x/${SHA}:\n    resolution: {tarball: https://codeload.github.com/o/x/tar.gz/${SHA}}\n    name: x\n    version: 1.0.0\n`, { git: `https://github.com/o/x.git#${SHA}` }],
  ['bun', 'bun.lock', `{ "packages": { "x": ["x@github:o/x#${SHA}", {}, "o-x-0123"] } }`, { git: `github:o/x#${SHA}` }],
  ['poetry', 'poetry.lock', '[[package]]\nname = "x"\nversion = "1.0.0"\n[package.source]\ntype = "git"\nurl = "https://github.com/o/x.git"\n', { git: 'https://github.com/o/x.git' }],
  ['uv', 'uv.lock', '[[package]]\nname = "x"\nversion = "1.0.0"\nsource = { url = "https://cdn.example/x.whl" }\n', { address: 'https://cdn.example/x.whl' }],
  ['requirements, repository', 'requirements.txt', 'x @ git+https://user:secret@github.com/o/x.git@v1 ; python_version > "3"\n', { git: 'git+https://github.com/o/x.git@v1' }],
  ['requirements, web address', 'requirements.txt', 'https://cdn.example/x-1.0-py3-none-any.whl#egg=x\n', { address: 'https://cdn.example/x-1.0-py3-none-any.whl#egg=x' }],
]) {
  test(`lockfile source: ${label} is not counted as checked, and is named`, async () => {
    const [entry, ...more] = await parse(name, body);
    assert.equal(more.length, 0);
    assert.deepEqual([entry.name, { ...(entry.git ? { git: entry.git } : {}), ...(entry.address ? { address: entry.address } : {}) }], ['x', where]);
    await inTemp({ [name]: body }, async (root) => {
      let asked = 0;
      const r = await scan(LISTED, { root, osv: true, fetchFn: async () => (asked++, { ok: true, json: async () => ({ results: [{}] }) }) });
      // Only a file name such as x-1.0.0.tgz says which package it is meant to be a copy of.
      assert.deepEqual([asked, r.scanned.packages_checked, r.findings.length, r.errors.length], [/\/x-1\.0\.0\.tgz$/.test(where.address) ? 1 : 0, 0, 0, 0]);
      assert.match(r.notChecked.join(), /^1 package from a repository, web address or file instead of a registry: x \(/);
      assert.doesNotMatch(r.notChecked.join(), /secret/);
      const report = { iocs: {}, ...r, skipped: [], durationMs: 1, iocSource: 'bundled', iocAgeMs: 0 };
      assert.match(renderTerminal(report), /Not checked[\s\S]*1 package from a repository/);
      assert.match(renderMarkdown(report), /## Not checked\n\n- 1 package from a repository/);
      assert.equal(JSON.parse(renderJson(report)).not_checked.length, 1);
    });
  });
}

test('lockfile source: an entry without a version is not counted as checked', () =>
  inTemp({ 'package-lock.json': v3({ 'node_modules/x': { resolved: 'https://registry.npmjs.org/x/-/package.tgz' } }), 'pnpm-lock.yaml': "lockfileVersion: '9.0'\npackages:\n  odd:\n    resolution: {integrity: x}\n" }, async (root) => {
    const r = await scan(LISTED, { root });
    assert.deepEqual([r.scanned.packages_checked, r.notChecked.length], [0, 1]);
    assert.match(r.notChecked[0], /^2 packages from a repository/);
  }));

test('lockfile source: folders of the project itself are not packages', async () => {
  assert.deepEqual(await parse('package-lock.json', v3({ 'packages/a': { name: '@acme/a', version: '1.0.0' }, 'node_modules/@acme/a': { resolved: 'packages/a', link: true } })), []);
  assert.deepEqual(await parse('yarn.lock', '"@acme/a@workspace:packages/a":\n  version: 0.0.0-use.local\n  resolution: "@acme/a@workspace:packages/a"\n'), []);
  assert.deepEqual(await parse('pnpm-lock.yaml', "lockfileVersion: '9.0'\npackages:\n  a@file:lib/a:\n    resolution: {directory: lib/a, type: directory}\n"), []);
  assert.deepEqual(await parse('bun.lock', '{ "packages": { "a": ["a@workspace:packages/a"] } }'), []);
  assert.deepEqual(await parse('uv.lock', '[[package]]\nname = "own"\nversion = "1.0"\nsource = { editable = "." }\n\n[[package]]\nname = "own2"\nsource = { virtual = "lib" }\n'), []);
  assert.deepEqual(await parse('requirements.txt', '-e .\n./lib\n'), []);
});

test('lockfile source: another registry is looked up by name, and named', () =>
  inTemp({ 'package-lock.json': v3({ 'node_modules/@acme/ui': { version: '2.0.0', resolved: at('@acme/ui', '2.0.0', 'npm.acme.example') }, 'node_modules/left-pad': { version: '1.3.0', resolved: at('left-pad', '1.3.0') } }) }, async (root) => {
    const r = await scan(LISTED, { root });
    assert.equal(r.scanned.packages_checked, 2);
    assert.deepEqual(r.notChecked, ['1 package from npm.acme.example, beyond the name (@acme/ui). The malware lists only know the public registries']);
  }));

test('lockfile source: a package from a mirror is looked up, whatever the form of its address', async () => {
  const lock = (resolved, name = 'known') => ({ 'package-lock.json': v3({ [`node_modules/${name}`]: { version: '1.0.0', resolved } }) });
  const fetchFn = async (_, init) => ({ ok: true, json: async () => ({ results: JSON.parse(init.body).queries.map((q) => (/known$/.test(q.package.name) ? { vulns: [{ id: 'MAL-1' }] } : {})) }) });
  for (const [files, checked, said] of [
    [lock('https://registry.npmmirror.com/known/download/known-1.0.0.tgz?cache=0'), 1, /1 package from registry\.npmmirror\.com, beyond the name/],
    [lock('https://registry.npm.taobao.org/@s/known/download/@s/known-1.0.0.tgz', '@s/known'), 1, /1 package from registry\.npm\.taobao\.org, beyond the name \(@s\/known\)/],
    [lock('https://cdn.npmmirror.com/packages/known/1.0.0/known-1.0.0.tgz'), 1, /1 package from cdn\.npmmirror\.com, beyond the name/],
    [lock('https://cdn.npmmirror.com/packages/@s/known/1.0.0/known-1.0.0.tgz', '@s/known'), 1, /1 package from cdn\.npmmirror\.com, beyond the name/],
    // Only the name is known here, so it is asked about and still does not count as checked.
    [{ 'yarn.lock': 'known@^1.0.0:\n  version "1.0.0"\n  resolved known-1.0.0.tgz#aa\n' }, 0, /1 package from a repository, web address or file/],
    [{ 'yarn.lock': '"@s/known@^1.0.0":\n  version "1.0.0"\n  resolved "@s-known-1.0.0.tgz#aa"\n' }, 0, /1 package from a repository, web address or file/],
    [{ 'bun.lock': { packages: { known: ['known@1.0.0', 'https://npm.acme.example/', {}, 'x'] } } }, 1, /1 package from npm\.acme\.example, beyond the name/],
  ]) {
    await inTemp(files, async (root) => {
      const r = await scan(LISTED, { root, osv: true, fetchFn });
      assert.deepEqual([ids(r), r.scanned.packages_checked, r.errors], [['MAL-1'], checked, []], JSON.stringify(files));
      assert.match(r.notChecked.join(), said);
    });
  }
  await inTemp(lock('https://registry.npmmirror.com/other-known/download/other-known-1.0.0.tgz', 'left-pad'), async (root) => {
    assert.deepEqual(ids(await scan(LISTED, { root, osv: true, fetchFn })), ['MAL-1', 'PZ-lockfile-address']);
  });
  // A download from GitHub looks similar and is no registry.
  await inTemp(lock('https://github.com/o/releases/releases/download/v1.0.0/thing-1.0.0.tgz', 'thing'), async (root) => {
    assert.match((await scan(LISTED, { root })).notChecked.join(), /1 package from a repository, web address or file/);
  });
});

// ---------- entries that used to be passed over ----------

test('lockfiles: pnpm 5 names, other registries, and a second document are read', async () => {
  const names = async (text) => (await parse('pnpm-lock.yaml', text)).map((e) => `${e.name}@${e.version}${e.registry ? ` ${e.registry}` : ''}`);
  assert.deepEqual(await names('lockfileVersion: 5.4\npackages:\n  /a/1.0.0_react@17.0.2:\n    resolution: {integrity: x}\n  /@s/b/2.0.0:\n    resolution: {integrity: x}\n  npm.acme.example/c/3.0.0:\n    resolution: {integrity: x}\n'), ['a@1.0.0', '@s/b@2.0.0', 'c@3.0.0 npm.acme.example']);
  assert.deepEqual(await names("lockfileVersion: '6.0'\npackages:\n  /@s/b@2.0.0(react@17.0.2):\n    resolution: {integrity: x}\n  /socket.io@4.0.0:\n    resolution: {integrity: x}\n"), ['@s/b@2.0.0', 'socket.io@4.0.0']);
  assert.deepEqual(await names("lockfileVersion: '9.0'\npackages:\n  pnpm@11.0.0:\n    resolution: {integrity: x}\n---\nlockfileVersion: '9.0'\npackages:\n  a@1.0.0:\n    resolution: {integrity: x}\n"), ['pnpm@11.0.0', 'a@1.0.0']);
});

test('lockfiles: yarn entries without empty lines, below a comment or with a long key are read', async () => {
  const entries = await parse('yarn.lock', '# yarn lockfile v1\na@^1:\n  version "1.0.0"\nb@^1, b@^1.2:\n  dependencies:\n    version "9.9.9"\n  version "1.2.0"\n# note\n? "c@npm:^1, c@npm:^1.1"\n:\n  version: 1.1.0\n  resolution: "c@npm:1.1.0"\n');
  assert.deepEqual(entries.map((e) => `${e.name}@${e.version}`), ['a@1.0.0', 'b@1.2.0', 'c@1.1.0']);
});

// ---------- requirements.txt ----------

const utf16 = (text, bigEndian) => {
  const body = Buffer.from(`\uFEFF${text}`, 'utf16le');
  return bigEndian ? body.swap16() : body;
};
for (const [label, files] of [
  ['an extra', { 'requirements.txt': 'example-llm[proxy]==1.82.8\n' }],
  ['several extras and spaces', { 'requirements.txt': 'Example_LLM [proxy, s3] == 1.82.8 ; python_version > "3.8"\n' }],
  ['three equals signs', { 'requirements.txt': 'example-llm===1.82.8\n' }],
  ['brackets around the version', { 'requirements.txt': 'example-llm (==1.82.8)\n' }],
  ['a line that goes on', { 'requirements.txt': 'example-llm \\\n    ==1.82.8 \\\n    --hash=sha256:00\n' }],
  ['UTF-16 from Windows PowerShell', { 'requirements.txt': utf16('example-llm==1.82.8\r\n') }],
  ['UTF-16, big-endian', { 'requirements.txt': utf16('example-llm==1.82.8\r\n', true) }],
  ['a UTF-8 mark', { 'requirements.txt': '\uFEFFexample-llm==1.82.8\r\n' }],
  ['a file it includes', { 'requirements.txt': '-r requirements/prod.txt\n', 'requirements/prod.txt': '--requirement=../more.txt\n', 'more.txt': '-r requirements.txt\nexample-llm==1.82.8\n' }],
  ['a constraints file', { 'requirements.txt': 'example-llm\n-c constraints.txt\n', 'constraints.txt': 'example-llm==1.82.8\n' }],
]) {
  test(`requirements.txt: a pinned package is found with ${label}`, () =>
    inTemp(files, async (root) => {
      const r = await scan(LISTED, { root });
      assert.deepEqual([ids(r), r.errors, r.notChecked], [['T-2'], [], []]);
    }));
}

test('requirements.txt: what is not pinned or not read is said, and is no error', () =>
  inTemp({ 'proj/requirements.txt': 'flask>=3\nrequests\ndjango==4.*\nnumpy<3\nurllib3==2.0.0\n-r ../secret.txt\n-r gone.txt\n-r https://x.example/r.txt\n--index-url https://pypi.org/simple\n', 'secret.txt': 'example-llm==1.82.8\n' }, async (dir) => {
    const r = await scan(LISTED, { root: path.join(dir, 'proj') });
    assert.deepEqual([r.findings, r.errors, r.scanned.packages_checked], [[], [], 1]);
    assert.deepEqual(r.notChecked, ['4 packages without an exact version in requirements.txt: flask>=3, requests, django==4.* and 1 more', '3 more files with Python packages: ../secret.txt (named in requirements.txt), gone.txt (named in requirements.txt), https://x.example/r.txt (named in requirements.txt)']);
    assert.deepEqual((await scan(LISTED, { root: path.join(dir, 'proj'), ecosystem: 'npm' })).notChecked, []);
  }));

for (const [label, text, said] of [
  ['--index-url', '--index-url https://user:secret@pypi.acme.example/simple\nflask==3.1.0\n', 'pypi.acme.example'],
  ['-i, below the packages', 'flask==3.1.0\n-i https://pypi.acme.example/simple # ours\n', 'pypi.acme.example'],
  ['a shortened option', '--index "https://pypi.acme.example/simple"\nflask==3.1.0\n', 'pypi.acme.example'],
  ['--extra-index-url and --find-links', '--extra-index-url=https://pypi.acme.example/simple --find-links ./wheels\nflask==3.1.0\n', 'pypi.org or pypi.acme.example or ./wheels'],
  ['only a folder', '--no-index\n--extra-index-url https://pypi.acme.example/simple\n-f ./wheels\nflask==3.1.0\n', './wheels'],
  ['a file it includes', '-r more.txt\nflask==3.1.0\n', 'pypi.acme.example'],
  ['PyPI itself', '-i https://pypi.org/simple/ --extra-index-url https://pypi.python.org/simple\nflask==3.1.0\n', null],
]) {
  test(`requirements.txt: another server is named, with ${label}`, () =>
    inTemp({ 'requirements.txt': text, 'more.txt': '--index-url https://pypi.acme.example/simple\n' }, async (root) => {
      const r = await scan(LISTED, { root });
      assert.deepEqual([r.findings, r.errors, r.scanned.packages_checked], [[], [], 1]);
      assert.deepEqual(r.notChecked, said ? [`1 package from ${said}, beyond the name (flask). The malware lists only know the public registries`] : []);
    }));
}

test('requirements.txt: lines end and go on where they do for pip', async () => {
  for (const [label, text] of [
    ['behind a comment, for an editor', 'flask==3.1.0 # fine\u2028example-llm==1.82.8\n'],
    ['after a lone carriage return', '# fine\rexample-llm==1.82.8\r'],
    ['below a comment that ends in a backslash', '# fine \\\nexample-llm==1.82.8\n'],
    ['with a version on two lines', 'example-llm==1.82\\\n.8\n'],
  ]) {
    await inTemp({ 'requirements.txt': text }, async (root) => assert.deepEqual(ids(await scan(LISTED, { root })), ['T-2'], label));
  }
});

test('requirements.txt: many files give one line, not one each', () =>
  inTemp({ 'a/requirements.txt': 'flask\nrequests\n', 'b/requirements.txt': 'requests\nnumpy\nscipy\n' }, async (root) => {
    assert.deepEqual((await scan(LISTED, { root })).notChecked, ['4 packages without an exact version in 2 requirements.txt files: flask, requests, numpy and 1 more']);
  }));

test('requirements.txt: a file that is not text is an error, not an empty list', () =>
  inTemp({ 'requirements.txt': Buffer.from('example-llm==1.82.8\0\0') }, async (root) => {
    assert.match((await scan(LISTED, { root })).errors.join(), /failed to parse .*not readable as text/);
  }));

test('lockfiles: hostile input does not slow the readers down', async () => {
  const long = 100_000;
  const start = performance.now();
  for (const s of [`a==${'1'.repeat(long)}*`, `a${' '.repeat(long)}x`, `a[${','.repeat(long)}`, `a @ ${'x '.repeat(long / 2)}`, `-${' -x "'.repeat(long / 5)}`, `a${'\\\n'.repeat(long / 2)}`]) for (const end of ['', '\u2028x', '\rx']) await parse('requirements.txt', s + end);
  const hashes = `https://x/${'#'.repeat(long)}`;
  await parse('uv.lock', `[[package]]\nname = "a"\nversion = "1"\nsdist = { url = "${hashes}\\nx" }\n`);
  await parse('package-lock.json', v3({ 'node_modules/a': { version: '1', resolved: `${hashes}\nx` } }));
  await inTemp({ 'package.json': { overrides: { ['a@>'.repeat(long / 3)]: 'npm:b@1', ['@a/'.repeat(long / 3)]: '1' } }, 'package-lock.json': v3({ '': ASKS, 'node_modules/left-pad': FRESH }) }, (dir) => LOCKFILE_PARSERS['package-lock.json'](path.join(dir, 'package-lock.json')));
  await parse('uv.lock', `[[package]]\nname = "a"\nversion = "1"\nsdist = { url = "https://x/${'-1'.repeat(long / 2)}.whl" }\n`);
  await parse('package-lock.json', v3({ 'node_modules/a': { version: '1', resolved: `https://x${'//'.repeat(long / 2)}` }, 'node_modules/b': { version: `npm:${'a@'.repeat(long / 2)}` } }));
  assert.ok(performance.now() - start < 5_000);
});

test('lockfiles: many renamed packages and many requests for one name are no trouble', async () => {
  const many = Array.from({ length: 20_000 }, (_, i) => i);
  const start = performance.now();
  const npm = await parse('package-lock.json', v3(Object.fromEntries(many.flatMap((i) => [[`node_modules/p${i}`, { version: '1.0.0', dependencies: { x: `^${i}.0.0` } }], [`node_modules/p${i}/node_modules/x`, { name: `y${i}`, version: '1.0.0' }]]))));
  const bun = await parse('bun.lock', { packages: Object.fromEntries(many.flatMap((i) => [[`p${i}`, [`p${i}@1.0.0`, '', { dependencies: { x: `^${i}.0.0` } }]], [`p${i}/x`, [`y${i}@1.0.0`, '', {}]]])) });
  assert.deepEqual([npm, bun].map((list) => list.filter((e) => e.unasked).length), [many.length, many.length]);
  assert.ok(performance.now() - start < 5_000);
});

test('lockfiles: one odd entry does not hide the others', async () => {
  const good = { version: '4.2.0', resolved: BAD };
  for (const odd of [5, true, null, [], { toString: 1 }]) {
    for (const [name, body] of [
      ...['name', 'version', 'resolved', 'integrity', 'dependencies'].map((key) => ['package-lock.json', v3({ '': odd, 'node_modules/a': { version: '1.0.0', [key]: odd }, 'node_modules/b': { name: 'c', version: '1.0.0' }, 'node_modules/bad-pkg': good })]),
      ['package-lock.json', { dependencies: { a: { version: odd, requires: odd }, b: odd, 'bad-pkg': good } }],
      ['bun.lock', { workspaces: odd, catalogs: odd, packages: { a: odd, b: [odd, odd, odd], c: ['d@1.0.0', odd, { dependencies: odd }], 'bad-pkg': ['bad-pkg@4.2.0', '', {}, 'x'] } }],
      // JSON is YAML too.
      ['pnpm-lock.yaml', { lockfileVersion: '9.0', overrides: odd, importers: { '.': { dependencies: { a: odd, b: { specifier: odd, version: 'c@1.0.0' } } } }, packages: { 'a@1.0.0': odd, 'b@1.0.0': { name: odd, version: odd, resolution: odd }, 'bad-pkg@4.2.0': {} } }],
    ]) {
      await inTemp({ [name]: body }, async (root) => {
        const r = await scan(LISTED, { root });
        assert.deepEqual([ids(r).includes('T-1'), r.errors], [true, []], `${name} ${JSON.stringify(body)}`);
      });
    }
  }
});
