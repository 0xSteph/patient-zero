import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

import { outsideRegistry, runInterceptor } from '../src/install-interceptor.js';
import { detectPackageManager, packageManagerCommand, resolveInstallTree } from '../src/scanners/install-tree.js';

/**
 * What the check looks at has to be what the package manager then installs. The real npm works out
 * the packages here, against registries on 127.0.0.1. Nothing is installed.
 */

const LISTED = { indicators: { package: [{ id: 'T-1', type: 'package', attack_family: 't', severity: 'critical', ecosystem: 'npm', name: 'bad-pkg', versions: '4.2.0' }] } };

let own; // stands for the registry in the person's own settings
let other; // a registry only a project names
let home;
before(async () => {
  own = await registry({ 'nice-lib': ['1.0.0'], 'bad-pkg': ['4.2.0'], 'uses-address': ['1.0.0', () => ({ helper: `${other.base}/files/helper.tgz` })], '@acme/ui': ['1.0.0'], shifty: { '1.0.0': undefined, '1.1.0': () => ({ 'bad-pkg': '4.2.0' }) } });
  other = await registry({ 'nice-lib': ['1.0.0', () => ({ 'bad-pkg': '4.2.0' })], 'bad-pkg': ['4.2.0'], '@acme/ui': ['2.0.0'], '@jsr/std__path': ['1.0.8'] });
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
  const self = { asked: [], logins: [], helper: { name: 'helper', version: '1.0.0' } };
  self.server = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url.slice(1));
    self.asked.push(name);
    if (req.headers.authorization) self.logins.push(req.headers.authorization);
    if (name.endsWith('.tgz')) return res.end(archive(self.helper));
    const known = Array.isArray(pkgs[name]) ? { [pkgs[name][0]]: pkgs[name][1] } : pkgs[name];
    res.writeHead(known ? 200 : 404, { 'content-type': 'application/json' });
    if (!known) return res.end(JSON.stringify({ error: 'not found' }));
    const dist = (version) => ({ tarball: name.startsWith('@jsr/') ? `${self.base}/~/11/${name}/${version}.tgz` : `${self.base}/${name}/-/${name.split('/').pop()}-${version}.tgz`, shasum: '0'.repeat(40) });
    const versions = Object.fromEntries(Object.entries(known).map(([version, dependencies = () => ({})]) => [version, { name, version, dependencies: dependencies(), dist: dist(version) }]));
    return res.end(JSON.stringify({ name, 'dist-tags': { latest: Object.keys(versions).at(-1) }, versions }));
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

/** Runs npm for real. Only for archives that hold nothing but a package.json. */
const npm = (args, cwd) => {
  const cmd = packageManagerCommand('npm', args);
  return promisify(execFile)(cmd.file, cmd.args, { cwd, ...cmd.options });
};

/** Adds lines to the person's own settings while `fn` runs. */
async function withOwnSettings(lines, fn) {
  const before = await readFile(process.env.NPM_CONFIG_USERCONFIG, 'utf8');
  await writeFile(process.env.NPM_CONFIG_USERCONFIG, `${before}${lines}\n`);
  try {
    return await fn();
  } finally {
    await writeFile(process.env.NPM_CONFIG_USERCONFIG, before);
  }
}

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
