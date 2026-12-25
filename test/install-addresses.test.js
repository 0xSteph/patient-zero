import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { outsideRegistry } from '../src/install-interceptor.js';
import { APP, found, home, install, inTemp, npm, other, registry, useRegistries } from './fixtures/npm-registries.js';

useRegistries();

test('install: a package that comes from a web address one level down stops it', () =>
  inTemp({ 'package.json': APP }, async (dir) => {
    const asked = [];
    const fetchFn = async (_, init) => (asked.push(init.body), { ok: true, json: async () => ({ results: [] }) });
    const r = await install(dir, ['uses-address'], { osv: true, fetchFn });
    assert.equal(r.exitCode, 2);
    assert.match(r.error, /helper comes from http:\/\/127\.0\.0\.1:\d+\/files\/helper\.tgz, not the npm registry/);
    assert.deepEqual(asked, []);
  }));

test('install: a package from a web address that is installed already is named, and is no reason to stop', () => {
  const locked = (host) => ({ lockfileVersion: 3, packages: { '': { ...APP, dependencies: { helper: `${host}/files/helper.tgz` } }, 'node_modules/helper': { version: '1.0.0', resolved: `${host}/files/helper.tgz`, integrity: 'sha512-AAAA' } } });
  const files = (host) => ({ 'package.json': { ...APP, dependencies: { helper: `${host}/files/helper.tgz` } }, 'package-lock.json': locked(host), 'node_modules/.package-lock.json': locked(host) });
  return inTemp(files(other.base), async (dir) => {
    // The list says so, but the folder is not there: npm would fetch it.
    assert.equal((await install(dir)).exitCode, 2);
    await mkdir(path.join(dir, 'node_modules/helper'));
    await writeFile(path.join(dir, 'node_modules/helper/package.json'), '{"name":"helper","version":"1.0.0"}');
    const r = await install(dir);
    assert.deepEqual([r.error, r.passedThrough], [undefined, true]);
    assert.match(r.notChecked.join(), /1 package from a repository, web address or file instead of a registry: helper \(http.*Already installed in this project/);
  });
});

test('install: after installing a package from an address, as the message says, it no longer stops', () =>
  inTemp({ 'package.json': { ...APP, dependencies: { helper: `${other.base}/files/helper.tgz` } } }, async (dir) => {
    // Forks often keep a name of their own, so the folder is not called like the package.
    other.helper = { name: 'renamed-fork', version: '1.0.0' };
    try {
      assert.match((await install(dir)).error, /renamed-fork comes from http.*install it with your package manager first\. After that it no longer stops this check/);
      await npm(['install', '--ignore-scripts'], dir);
      const r = await install(dir);
      assert.deepEqual([r.error, r.passedThrough], [undefined, true]);
      assert.match(r.notChecked.join(), /renamed-fork \(http.*Already installed in this project/);

      // Somebody puts another hash in the lockfile, for other code at the same address. npm would fetch that.
      const lockfile = path.join(dir, 'package-lock.json');
      const lock = await readFile(lockfile, 'utf8');
      for (const integrity of [`"integrity": "sha512-${Buffer.alloc(64).toString('base64')}"`, '"license": "MIT"']) {
        await writeFile(lockfile, lock.replace(/"integrity": "[^"]*"/, integrity));
        assert.match((await install(dir)).error, /renamed-fork comes from http/, integrity);
      }
    } finally {
      other.helper = { name: 'helper', version: '1.0.0' };
    }
  }));

test('install: a lockfile entry that downloads another package stops it', () =>
  inTemp({ 'package.json': { ...APP, dependencies: { 'left-pad': '1.3.0' } }, 'package-lock.json': { lockfileVersion: 3, packages: { '': { ...APP, dependencies: { 'left-pad': '1.3.0' } }, 'node_modules/left-pad': { version: '1.3.0', resolved: 'https://registry.npmjs.org/bad-pkg/-/bad-pkg-4.2.0.tgz', integrity: 'sha512-AAAA' } } } }, async (dir) => {
    const r = await install(dir);
    assert.deepEqual([r.exitCode, r.findings.map((f) => f.indicator.id)], [1, ['PZ-lockfile-address', 'T-1']]);
  }));

test('install: a package under another name is checked by its real one', () =>
  inTemp({ 'package.json': APP }, async (dir) => assert.deepEqual(found(await install(dir, ['nick@npm:bad-pkg@4.2.0'])), [1, ['bad-pkg']])));

test('install: paths and archives on this machine cannot be looked up', () => {
  assert.deepEqual(outsideRegistry(['./lib', '../lib', '/opt/lib', '~/lib', '..\\lib', 'x.tgz', 'x@file:lib', 'C:\\lib', 'left-pad']).other, ['./lib', '../lib', '/opt/lib', '~/lib', '..\\lib', 'x.tgz', 'x@file:lib', 'C:\\lib']);
});

test('install: only the repository that was read is accepted, not one with the same name', async () => {
  const run = (git) => install(tmpdir(), ['github:a/good'], { fetchSourceFn: async () => ({ dir: home, revision: '1'.repeat(40), cleanup: async () => {} }), resolveFn: async () => [{ name: 'good', version: '1.0.0', ecosystem: 'npm', git }] });
  assert.equal((await run('git+ssh://github.com/A/good.git#1')).passedThrough, true);
  assert.equal((await run('git+ssh://github.com/x/good.git#1')).exitCode, 2);
  assert.equal((await run(`git+ssh://github.com/a/good.git#${'1'.repeat(40)}`)).passedThrough, true);
  assert.equal((await run(`git+ssh://github.com/a/good.git#${'2'.repeat(40)}`)).exitCode, 2);
});
