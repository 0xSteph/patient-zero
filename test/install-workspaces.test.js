import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { APP, found, install, inTemp, useRegistries, WORKSPACE } from './fixtures/npm-registries.js';

useRegistries();

test('install: works in a plain project and in an empty folder', () =>
  inTemp({ 'app/package.json': APP, 'app/.npmrc': '; a comment\nsave-exact=true\n//registry.npmjs.org/:_authToken=${NOT_SET_HERE}\n', 'empty/x': '' }, async (dir) => {
    for (const cwd of ['app', 'empty']) {
      const r = await install(path.join(dir, cwd));
      assert.deepEqual([r.error, r.passedThrough, r.resolvedCount], [undefined, true, 1]);
    }
    // The project itself is not touched.
    assert.deepEqual((await readdir(path.join(dir, 'app'))).sort(), ['.npmrc', 'package.json']);
  }));

test('install: what the other workspaces need is checked too, from any folder of the project', () =>
  inTemp({ 'package.json': WORKSPACE, 'packages/a/package.json': { name: 'a', version: '1.0.0', dependencies: { 'bad-pkg': '4.2.0' } }, 'packages/b/package.json': { name: 'b', version: '1.0.0' }, 'packages/b/src/x.js': '', 'tools/x/package.json': { name: 'x', version: '1.0.0' } }, async (dir) => {
    assert.deepEqual(found(await install(dir)), [1, ['bad-pkg']]);
    assert.deepEqual(found(await install(path.join(dir, 'packages/b/src'))), [1, ['bad-pkg']]);
    // Not a workspace, so npm installs nothing else for it.
    assert.deepEqual(found(await install(path.join(dir, 'tools/x'))), [0, []]);
  }));

test('install: what a local package needs is checked too', () =>
  inTemp({ 'app/package.json': { ...APP, dependencies: { lib: 'file:./lib' } }, 'app/lib/package.json': { name: 'lib', version: '1.0.0', dependencies: { deep: 'file:../deep' } }, 'app/deep/package.json': { name: 'deep', version: '1.0.0', dependencies: { 'bad-pkg': '4.2.0' } }, 'sibling/package.json': { ...APP, dependencies: { app: 'file:../app' } }, 'gone/package.json': { ...APP, dependencies: { lib: 'file:../nowhere' } } }, async (dir) => {
    assert.deepEqual(found(await install(path.join(dir, 'app'))), [1, ['bad-pkg']]);
    // npm links a folder outside the project and does not install what that one needs.
    assert.deepEqual(found(await install(path.join(dir, 'sibling'))), [0, []]);
    const r = await install(path.join(dir, 'gone'));
    assert.equal(r.exitCode, 2);
    assert.match(r.error, /uses a package from .*nowhere, which does not exist\. Nothing was installed/);
  }));

test('install: a folder that is no workspace may name packages that are not there', () =>
  inTemp({
    'package.json': WORKSPACE,
    'packages/a/package.json': { name: 'a', version: '1.0.0', dependencies: { 'bad-pkg': '4.2.0' } },
    'examples/demo/package.json': { name: 'demo', dependencies: { lib: 'file:../../dist', near: 'file:../near' }, workspaces: ['../../../x'] },
    'examples/near/package.json': { name: 'near', dependencies: { gone: 'file:./gone.tgz' } },
    'fixtures/tpl/package.json': { name: '{{name}}', dependencies: { x: './{{path}}' } },
    'fixtures/broken/package.json': '{ not json',
    'fixtures/odd/package.json/x': '',
  }, async (dir) => {
    assert.deepEqual(found(await install(dir)), [1, ['bad-pkg']]);
    // In a real workspace the same thing is a reason to stop.
    for (const [spec, why] of [['file:../../dist', /links lib to the folder dist, which the check could not read/], ['file:../../lib.tgz', /lib\.tgz/]]) {
      await writeFile(path.join(dir, 'packages/a/package.json'), JSON.stringify({ name: 'a', version: '1.0.0', dependencies: { lib: spec } }));
      const r = await install(dir);
      assert.deepEqual([r.exitCode, r.passedThrough], [2, false]);
      assert.match(r.error, why);
    }
  }));
