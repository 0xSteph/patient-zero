import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import { outsideRegistry, runInterceptor } from '../src/install-interceptor.js';
import { detectPackageManager, resolveInstallTree } from '../src/scanners/install-tree.js';

/**
 * What the check looks at has to be what the package manager then installs. The real npm works out
 * the packages here, against registries on 127.0.0.1. Nothing is installed.
 */

const LISTED = { indicators: { package: [{ id: 'T-1', type: 'package', attack_family: 't', severity: 'critical', ecosystem: 'npm', name: 'bad-pkg', versions: '4.2.0' }] } };

let own; // stands for the registry in the person's own settings
let other; // a registry only a project names
let home;
before(async () => {
  own = await registry({ 'nice-lib': ['1.0.0'], 'bad-pkg': ['4.2.0'], 'uses-address': ['1.0.0', () => ({ helper: `${other.base}/files/helper.tgz` })], '@acme/ui': ['1.0.0'] });
  other = await registry({ 'nice-lib': ['1.0.0', () => ({ 'bad-pkg': '4.2.0' })], 'bad-pkg': ['4.2.0'], '@acme/ui': ['2.0.0'] });
  home = await mkdtemp(path.join(tmpdir(), 'p0-npm-home-'));
  // npm hands its own settings down to what it starts, this test included.
  for (const key of Object.keys(process.env)) if (/^npm_/i.test(key)) delete process.env[key];
  process.env.NPM_CONFIG_USERCONFIG = path.join(home, '.npmrc');
  process.env.NPM_CONFIG_CACHE = path.join(home, 'cache');
  await writeFile(process.env.NPM_CONFIG_USERCONFIG, `registry=${own.base}/\nfetch-retries=0\nupdate-notifier=false\n`);
});
after(async () => {
  own.server.close();
  other.server.close();
  await rm(home, { recursive: true, force: true });
});

async function registry(pkgs) {
  const self = { asked: [], logins: [] };
  self.server = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url.slice(1));
    self.asked.push(name);
    if (req.headers.authorization) self.logins.push(req.headers.authorization);
    if (name.endsWith('.tgz')) return res.end(archive({ name: 'helper', version: '1.0.0' }));
    const [version, dependencies = () => ({})] = pkgs[name] ?? [];
    res.writeHead(version ? 200 : 404, { 'content-type': 'application/json' });
    const dist = { tarball: `${self.base}/${name}/-/${name.split('/').pop()}-${version}.tgz`, shasum: '0'.repeat(40) };
    return res.end(JSON.stringify(version ? { name, 'dist-tags': { latest: version }, versions: { [version]: { name, version, dependencies: dependencies(), dist } } } : { error: 'not found' }));
  });
  await new Promise((ready) => self.server.listen(0, '127.0.0.1', ready));
  self.base = `http://127.0.0.1:${self.server.address().port}`;
  return self;
}

/** A package archive that holds only a package.json. */
function archive(pkg) {
  const body = Buffer.from(JSON.stringify(pkg));
  const head = Buffer.alloc(512);
  for (const [text, at] of [['package/package.json', 0], ['0000644\0', 100], ['0000000\0', 108], ['0000000\0', 116], [`${body.length.toString(8).padStart(11, '0')}\0`, 124], ['00000000000\0', 136], ['        ', 148], ['0', 156], ['ustar\x0000', 257]]) head.write(text, at);
  head.write(`${head.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return gzipSync(Buffer.concat([head, body, Buffer.alloc((512 - (body.length % 512)) % 512 + 1024)]));
}

async function inTemp(files, fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'p0-tree-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await writeFile(path.join(dir, rel), typeof body === 'string' ? body : JSON.stringify(body));
    }
    other.asked.length = 0;
    other.logins.length = 0;
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function install(cwd, pkgs = ['nice-lib'], options = {}) {
  let handedOver = false;
  const r = await runInterceptor({ pkgs, iocs: LISTED, cwd, pm: 'npm', passThroughFn: async () => ((handedOver = true), { code: 0 }), ...options });
  assert.equal(handedOver, r.passedThrough);
  return r;
}
const found = (r) => [r.exitCode, r.findings.map((f) => f.artifact.name)];

// ---------- the same packages as the real install ----------

const APP = { name: 'app', version: '1.0.0' };
const WORKSPACE = { name: 'mono', version: '1.0.0', private: true, workspaces: ['packages/*'] };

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

test('install: a lockfile entry that downloads another package stops it', () =>
  inTemp({ 'package.json': { ...APP, dependencies: { 'left-pad': '1.3.0' } }, 'package-lock.json': { lockfileVersion: 3, packages: { '': { ...APP, dependencies: { 'left-pad': '1.3.0' } }, 'node_modules/left-pad': { version: '1.3.0', resolved: 'https://registry.npmjs.org/bad-pkg/-/bad-pkg-4.2.0.tgz', integrity: 'sha512-AAAA' } } } }, async (dir) => {
    const r = await install(dir);
    assert.deepEqual([r.exitCode, r.findings.map((f) => f.indicator.id)], [1, ['PZ-lockfile-address', 'T-1']]);
  }));

test('install: a package under another name is checked by its real one', () =>
  inTemp({ 'package.json': APP }, async (dir) => assert.deepEqual(found(await install(dir, ['nick@npm:bad-pkg@4.2.0'])), [1, ['bad-pkg']])));

// ---------- registries ----------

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

test('install: a registry in a lockfile that nobody chose stops it', () =>
  inTemp({ 'package.json': { ...APP, dependencies: { 'left-pad': '1.3.0' } }, 'package-lock.json': { lockfileVersion: 3, packages: { '': { ...APP, dependencies: { 'left-pad': '1.3.0' } }, 'node_modules/left-pad': { version: '1.3.0', resolved: 'https://npm.evil.example/left-pad/-/left-pad-1.3.0.tgz', integrity: 'sha512-AAAA' } } } }, async (dir) => {
    assert.match((await install(dir)).error, /left-pad comes from npm\.evil\.example, .*--allow-registry npm\.evil\.example/);
    assert.equal((await install(dir, ['nice-lib'], { allowRegistries: ['npm.evil.example'] })).passedThrough, true);
  }));

// ---------- projects that cannot be copied faithfully ----------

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

// ---------- pnpm ----------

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
