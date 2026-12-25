import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { APP, found, install, inTemp, own, useRegistries, withOwnSettings, WORKSPACE } from './fixtures/npm-registries.js';

useRegistries();

test('install: npm settings that switch the lockfile off count, wherever they are', () => {
  const app = { ...APP, dependencies: { shifty: '^1.0.0' } };
  // Version 1.0.0 is harmless, and what npm picks without the lockfile is not.
  const lock = { lockfileVersion: 3, packages: { '': app, 'node_modules/shifty': { version: '1.0.0', resolved: `${own.base}/shifty/-/shifty-1.0.0.tgz` } } };
  return inTemp({ 'package.json': app, 'package-lock.json': lock }, async (dir) => {
    for (const line of ['package-lock=false', 'shrinkwrap=false']) await withOwnSettings(line, async () => assert.deepEqual(found(await install(dir)), [1, ['bad-pkg']], line));
    // The environment counts for more than the project's settings, and those for more than the person's.
    await writeFile(path.join(dir, '.npmrc'), 'package-lock=true\n');
    process.env.npm_config_package_lock = 'false';
    try {
      assert.deepEqual(found(await install(dir)), [1, ['bad-pkg']]);
    } finally {
      delete process.env.npm_config_package_lock;
    }
    await withOwnSettings('package-lock=false', async () => assert.deepEqual(found(await install(dir)), [0, []]));
  });
});

test('install: in a workspace, the npm settings of the folder around it count', () => {
  const inner = { name: 'a', version: '1.0.0', dependencies: { shifty: '^1.0.0' } };
  const lock = { lockfileVersion: 3, packages: { '': WORKSPACE, 'node_modules/a': { resolved: 'packages/a', link: true }, 'packages/a': inner, 'node_modules/shifty': { version: '1.0.0', resolved: `${own.base}/shifty/-/shifty-1.0.0.tgz` } } };
  return inTemp({ 'package.json': WORKSPACE, 'package-lock.json': lock, '.npmrc': 'package-lock=false\n', 'packages/a/package.json': inner, 'packages/a/.npmrc': 'package-lock=true\n' }, async (dir) => {
    assert.deepEqual(found(await install(path.join(dir, 'packages/a'))), [1, ['bad-pkg']]);
    // npm does not read the settings of the workspace itself.
    await writeFile(path.join(dir, '.npmrc'), '');
    await writeFile(path.join(dir, 'packages/a/.npmrc'), 'package-lock=false\n');
    assert.deepEqual(found(await install(path.join(dir, 'packages/a'))), [0, []]);
  });
});

test('install: a setting that saves nothing does not make the old lockfile the answer', () =>
  inTemp({ 'package.json': { ...APP, dependencies: { shifty: '1.0.0' } }, 'package-lock.json': { lockfileVersion: 3, packages: { '': { ...APP, dependencies: { shifty: '1.0.0' } }, 'node_modules/shifty': { version: '1.0.0', resolved: `${own.base}/shifty/-/shifty-1.0.0.tgz` } } } }, async (dir) => {
    for (const line of ['save=false', 'lockfile-version=1']) await withOwnSettings(line, async () => assert.deepEqual(found(await install(dir, ['shifty@1.1.0'])), [1, ['bad-pkg']], line));
  }));
