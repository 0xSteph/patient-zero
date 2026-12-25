import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { APP, found, install, inTemp, npm, other, own, registry, useRegistries, withOwnSettings, WORKSPACE } from './fixtures/npm-registries.js';

useRegistries();

test('install: a registry that only the project names is not even asked', () =>
  inTemp({ 'package.json': APP, '.npmrc': `registry=${other.base}/\n` }, async (dir) => {
    const r = await install(dir);
    assert.equal(r.exitCode, 2);
    assert.match(r.error, /takes its packages from http:\/\/127\.0\.0\.1:\d+\/, which is not the public npm registry and not in your own npm settings.*--allow-registry http.*Nothing was installed/);
    assert.deepEqual(other.asked, []);
    // npx passes the project's registry on as if the person had set it.
    process.env.npm_command = 'exec';
    process.env.npm_config_registry = `${other.base}/`;
    try {
      assert.equal((await install(dir)).exitCode, 2);
    } finally {
      delete process.env.npm_command;
      delete process.env.npm_config_registry;
    }
    assert.deepEqual(other.asked, []);
  }));

test('install: with --allow-registry it is used, checked by name, and named', () =>
  inTemp({ 'package.json': APP, '.npmrc': `registry=${other.base}/\n//${new URL(other.base).host}/:_authToken=for-other\n` }, async (dir) => {
    assert.deepEqual(found(await install(dir, ['nice-lib'], { allowRegistries: [other.base] })), [1, ['bad-pkg']]);
    const r = await install(dir, ['@acme/ui'], { allowRegistries: [new URL(other.base).host] });
    assert.deepEqual([r.error, r.passedThrough], [undefined, true]);
    assert.match(r.notChecked.join(), /1 package from 127\.0\.0\.1:\d+, beyond the name \(@acme\/ui\)/);
    assert.ok(other.logins.every((l) => l === 'Bearer for-other') && other.logins.length > 0);
    assert.match((await install(dir, ['nice-lib'], { allowRegistries: ['not an address'] })).error, /"not an address" is not the address of a registry/);
  }));

test('install: a scope with its own registry only matters where that scope is used', () =>
  inTemp({ 'package.json': APP, '.npmrc': `@acme:registry=${other.base}/\n//${new URL(other.base).host}/:_authToken=\${HOME_SECRET}\n` }, async (dir) => {
    process.env.HOME_SECRET = 'must-not-leave';
    try {
      assert.equal((await install(dir)).passedThrough, true);
      assert.match((await install(dir, ['@acme/ui'])).error, /takes the @acme packages from http/);
      await writeFile(path.join(dir, 'package.json'), JSON.stringify({ ...APP, dependencies: { '@acme/ui': '*' } }));
      assert.match((await install(dir)).error, /takes the @acme packages from http/);
    } finally {
      delete process.env.HOME_SECRET;
    }
    assert.deepEqual([other.asked, other.logins], [[], []]);
  }));

test('install: packages of the project itself do not come from a registry, whatever their scope', () =>
  inTemp({ 'package.json': { ...WORKSPACE, name: '@acme/mono' }, '.npmrc': `@acme:registry=${other.base}/\n`, 'packages/a/package.json': { name: '@acme/a', version: '1.0.0', dependencies: { '@acme/b': '1.0.0' } }, 'packages/b/package.json': { name: '@acme/b', version: '1.0.0' } }, async (dir) => {
    const r = await install(dir);
    assert.deepEqual([r.error, r.passedThrough], [undefined, true]);
    assert.doesNotMatch(r.notChecked.join(), /@acme/);
    assert.match((await install(dir, ['@acme/ui'])).error, /takes the @acme packages from http/);
  }));

test('install: a registry with addresses of a form of its own can be chosen too', () =>
  inTemp({ 'package.json': APP, '.npmrc': `@jsr:registry=${other.base}/\n` }, async (dir) => {
    assert.match((await install(dir, ['@jsr/std__path'])).error, /takes the @jsr packages from http/);
    const allowed = await install(dir, ['@jsr/std__path'], { allowRegistries: [other.base] });
    await writeFile(path.join(dir, '.npmrc'), '');
    const own = await withOwnSettings(`@jsr:registry=${other.base}/`, () => install(dir, ['@jsr/std__path']));
    for (const r of [allowed, own]) {
      assert.deepEqual([r.error, r.passedThrough], [undefined, true]);
      assert.deepEqual(r.notChecked, [`1 package from ${new URL(other.base).host}, beyond the name (@jsr/std__path). The malware lists only know the public registries`]);
    }
  }));

test('install: an address of the public registry in the lockfile is not where npm goes when the settings name another', () => {
  const app = { ...APP, dependencies: { 'left-pad': '1.3.0', '@acme/x': '1.0.0' } };
  const lock = { lockfileVersion: 3, packages: { '': app, 'node_modules/left-pad': { version: '1.3.0', resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz', integrity: 'sha512-AAAA' }, 'node_modules/@acme/x': { version: '1.0.0', resolved: 'https://registry.npmjs.org/@acme/x/-/x-1.0.0.tgz', integrity: 'sha512-AAAA' } } };
  return inTemp({ 'package.json': app, 'package-lock.json': lock }, async (dir) => {
    const r = await install(dir);
    assert.deepEqual([r.error, r.passedThrough], [undefined, true]);
    assert.deepEqual(r.notChecked, [`3 packages from ${new URL(own.base).host}, beyond the names (@acme/x, left-pad, nice-lib). The malware lists only know the public registries`]);
  });
});

test('install: a registry in a lockfile that nobody chose stops it', () =>
  inTemp({ 'package.json': { ...APP, dependencies: { 'left-pad': '1.3.0' } }, 'package-lock.json': { lockfileVersion: 3, packages: { '': { ...APP, dependencies: { 'left-pad': '1.3.0' } }, 'node_modules/left-pad': { version: '1.3.0', resolved: 'https://npm.evil.example/left-pad/-/left-pad-1.3.0.tgz', integrity: 'sha512-AAAA' } } } }, async (dir) => {
    assert.match((await install(dir)).error, /left-pad comes from npm\.evil\.example, .*--allow-registry npm\.evil\.example/);
    assert.equal((await install(dir, ['nice-lib'], { allowRegistries: ['npm.evil.example'] })).passedThrough, true);
  }));
