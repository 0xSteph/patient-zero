import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { detectPackageManager, resolveInstallTree } from '../src/scanners/install-tree.js';
import { APP, found, install, inTemp, npm, own, useRegistries, WORKSPACE } from './fixtures/npm-registries.js';

useRegistries();

const noRun = async () => assert.fail('nothing may be started');
for (const [label, pm, files, why] of [
  ['a program for git', 'npm', { '.npmrc': 'git=./tools/git\n' }, /sets "git", which can run a program/],
  ['a cache of its own', 'npm', { '.npmrc': ' cache = ./.cache\n' }, /sets "cache"/],
  ['a proxy', 'npm', { '.npmrc': 'https-proxy=http://x.example\n' }, /sets "https-proxy".*move it to your own settings/],
  ['a hidden setting', 'npm', { '.npmrc': 'reg${NOPE?}istry=https://x.example/\n' }, /cannot tell what "reg/],
  ['a registry written as a list', 'npm', { '.npmrc': 'registry[]=https://x.example/\n' }, /takes its packages from https:\/\/x\.example\//],
  ['code for pnpm', 'pnpm', { '.pnpmfile.cjs': 'x' }, /has a \.pnpmfile\.cjs, which is code/],
  ['packages that configure pnpm', 'pnpm', { 'pnpm-workspace.yaml': 'configDependencies:\n  pnpm-plugin-x: 1.0.0\n' }, /sets "configDependencies"/],
  ['a registry in the pnpm settings', 'pnpm', { 'pnpm-workspace.yaml': 'registries:\n  default: https://x.example/\n' }, /takes its packages from https:\/\/x\.example\//],
  ['workspaces outside the project', 'npm', { 'package.json': { ...WORKSPACE, workspaces: ['../other'] } }, /workspaces outside its own folder/],
  ['yarn', 'yarn', {}, /for npm and pnpm, not for yarn/],
]) {
  test(`install: a project with ${label} stops with a reason`, () =>
    inTemp({ 'package.json': APP, ...files }, async (dir) => {
      const settings = async (_, args, { cwd }) => (/config/.test(`${_} ${args}`) && cwd !== dir ? { stdout: '{}' } : noRun());
      const r = await install(dir, ['nice-lib'], { pm, resolveFn: (args) => resolveInstallTree({ ...args, execFn: settings }) });
      assert.equal(r.exitCode, 2);
      assert.match(r.error, why);
      assert.match(r.error, /Nothing was installed\.$/);
    }));
}

/** Stands in for pnpm: notes what it was given and writes the lockfile that goes with it. */
function fakePnpm(lock, settings = {}) {
  const seen = { files: [] };
  seen.execFn = async (file, args, { cwd }) => {
    if (/config/.test(`${file} ${args}`)) return { stdout: JSON.stringify(settings) };
    seen.cwd = cwd;
    let root = cwd;
    while (!existsSync(path.join(root, 'pnpm-workspace.yaml')) && path.dirname(root) !== root) root = path.dirname(root);
    if (path.dirname(root) === root) root = cwd;
    const walk = async (dir) => {
      for (const e of await readdir(dir, { withFileTypes: true })) if (e.isDirectory()) await walk(path.join(dir, e.name)); else seen.files.push(path.relative(root, path.join(dir, e.name)).split(path.sep).join('/'));
    };
    await walk(root);
    await writeFile(path.join(root, 'pnpm-lock.yaml'), lock);
    return { stdout: '' };
  };
  return seen;
}

test('install: pnpm gets the whole workspace, and runs in the same folder of it', () =>
  inTemp({ 'pnpm-workspace.yaml': 'packages: [packages/*]\ncatalog: { x: 1.0.0 }\n', 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n", 'package.json': APP, 'packages/a/package.json': { name: 'a' }, 'packages/a/node_modules/z/package.json': '{}', 'packages/b/package.json': { name: 'b' }, 'packages/b/index.js': '' }, async (dir) => {
    const cwd = path.join(dir, 'packages/b');
    assert.equal(detectPackageManager(cwd), 'pnpm');
    const pnpm = fakePnpm("lockfileVersion: '9.0'\npackages:\n  bad-pkg@4.2.0:\n    resolution: {integrity: x}\n  nice-lib@1.0.0:\n    resolution: {integrity: x}\n");
    const r = await install(cwd, ['nice-lib'], { pm: undefined, resolveFn: (args) => resolveInstallTree({ ...args, execFn: pnpm.execFn }) });
    assert.deepEqual([r.pm, ...found(r)], ['pnpm', 1, ['bad-pkg']]);
    assert.deepEqual(pnpm.files.sort(), ['package.json', 'packages/a/package.json', 'packages/b/package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']);
    assert.equal(path.basename(pnpm.cwd), 'b');
  }));

test('install: pnpm does not write down registries, so they come from the settings', () =>
  inTemp({ 'package.json': APP }, async (dir) => {
    const pnpm = fakePnpm("lockfileVersion: '9.0'\npackages:\n  '@acme/ui@1.0.0':\n    resolution: {integrity: x}\n  left-pad@1.3.0:\n    resolution: {integrity: x}\n", { '@acme:registry': 'https://npm.acme.example/' });
    const r = await install(dir, ['@acme/ui'], { pm: 'pnpm', resolveFn: (args) => resolveInstallTree({ ...args, execFn: pnpm.execFn }) });
    assert.equal(r.passedThrough, true);
    assert.deepEqual(r.notChecked, ['1 package from npm.acme.example, beyond the name (@acme/ui). The malware lists only know the public registries']);
  }));

test('install: with pnpm, a package from an address counts as installed wherever pnpm keeps it', () => {
  const address = 'https://cdn.example/files/helper.tgz';
  const lock = `lockfileVersion: '9.0'\npackages:\n  renamed-fork@${address}:\n    resolution: {tarball: ${address}}\n    version: 1.0.0\n  x@1.0.0: {}\n`;
  return inTemp({ 'package.json': APP, 'node_modules/.pnpm/lock.yaml': lock }, async (dir) => {
    const run = (text) => install(dir, ['x'], { pm: 'pnpm', resolveFn: (args) => resolveInstallTree({ ...args, execFn: fakePnpm(text).execFn }) });
    assert.match((await run(lock)).error, /renamed-fork comes from https:/);
    const place = path.join(dir, 'node_modules/.pnpm/renamed-fork@https+++cdn.example+files+helper.tgz/node_modules/renamed-fork');
    await mkdir(place, { recursive: true });
    await writeFile(path.join(place, 'package.json'), '{}');
    assert.match((await run(lock)).notChecked.join(), /renamed-fork \(https.*Already installed in this project/);
    assert.match((await run(lock.replace('{tarball', '{integrity: sha512-x, tarball'))).error, /renamed-fork comes from https:/);
  });
});

test('install: links inside a workspace are followed once, and not in circles', () =>
  inTemp({ 'package.json': WORKSPACE, 'real/a/package.json': { name: 'a' }, 'packages/b/package.json': { name: 'b' }, 'x/f': '', 'y/f': '' }, async (dir) => {
    await symlink(path.join(dir, 'real/a'), path.join(dir, 'packages/a'), 'junction');
    await symlink(dir, path.join(dir, 'packages/b/round'), 'junction');
    await symlink(path.join(dir, 'y'), path.join(dir, 'x/to-y'), 'junction');
    await symlink(path.join(dir, 'x'), path.join(dir, 'y/to-x'), 'junction');
    const pnpm = fakePnpm("lockfileVersion: '9.0'\npackages:\n  x@1.0.0: {}\n");
    await resolveInstallTree({ pm: 'pnpm', pkgs: ['x'], cwd: dir, execFn: pnpm.execFn });
    assert.deepEqual(pnpm.files.sort(), ['package.json', 'packages/a/package.json', 'packages/b/package.json', 'real/a/package.json']);
  }));

test('detectPackageManager: looks up to the root of the repository, and no further', () =>
  inTemp({ 'yarn.lock': '', 'repo/.git/HEAD': '', 'repo/package.json': APP, 'repo/pnpm-lock.yaml': '', 'repo/packages/web/package.json': APP, 'other/.git/HEAD': '', 'other/package.json': APP, 'repo/tools/package-lock.json': '{}' }, async (dir) => {
    assert.equal(detectPackageManager(path.join(dir, 'repo/packages/web')), 'pnpm');
    assert.equal(detectPackageManager(path.join(dir, 'repo/tools')), 'npm');
    assert.equal(detectPackageManager(path.join(dir, 'other')), 'npm');
  }));

test('install: a package manager that does nothing and calls it a success is not a pass', () =>
  inTemp({ 'package.json': APP, 'package-lock.json': { lockfileVersion: 3, packages: { '': APP } } }, async (dir) => {
    for (const pm of ['npm', 'pnpm']) {
      const r = await install(dir, ['@acme/ui@^1.0.0'], { pm, resolveFn: (args) => resolveInstallTree({ ...args, execFn: async () => ({ stdout: '{}' }) }) });
      assert.deepEqual([r.exitCode, r.error], [2, `${pm} did not tell what installing @acme/ui brings in. Nothing was installed.`]);
    }
  }));

test('install: nothing is left behind in the temporary folder', () =>
  inTemp({ 'package.json': APP }, async (dir) => {
    const pnpm = fakePnpm("lockfileVersion: '9.0'\npackages:\n  x@1.0.0: {}\n");
    await resolveInstallTree({ pm: 'pnpm', pkgs: ['x'], cwd: dir, execFn: pnpm.execFn });
    assert.equal(existsSync(pnpm.cwd), false);
    assert.equal(await readFile(path.join(dir, 'package.json'), 'utf8'), JSON.stringify(APP));
  }));
