import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

/** The whole install command with the real npm, on every system, against a registry on 127.0.0.1. */

const cli = fileURLToPath(new URL('../bin/cli.js', import.meta.url));
const LISTED = '@teselagen/liquibase-tools'; // 0.4.1 is in the bundled database

let server;
let home;
let env;
before(async () => {
  const versions = { 'nice-lib': '1.0.0', [LISTED]: '0.4.1' };
  const archives = Object.fromEntries(Object.entries(versions).map(([name, version]) => [name, archive({ name, version })]));
  server = http.createServer((req, res) => {
    const [name, file] = decodeURIComponent(req.url.slice(1)).split('/-/');
    if (!versions[name]) return res.writeHead(404).end('{}');
    if (file) return res.end(archives[name]);
    const version = versions[name];
    const dist = { tarball: `http://${req.headers.host}/${name}/-/file-${version}.tgz`, shasum: createHash('sha1').update(archives[name]).digest('hex') };
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name, 'dist-tags': { latest: version }, versions: { [version]: { name, version, dist } } }));
  });
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  home = await mkdtemp(path.join(tmpdir(), 'p0-real-home-'));
  await writeFile(path.join(home, '.npmrc'), `registry=http://127.0.0.1:${server.address().port}/\nfetch-retries=2\nfetch-retry-mintimeout=200\nfetch-retry-maxtimeout=1000\nupdate-notifier=false\naudit=false\nfund=false\n`);
  // npm hands its own settings down to what it starts, this test included.
  // Without the variable that keeps Windows out of the current folder: that is for the tool to set.
  env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_|^NoDefaultCurrentDirectoryInExePath$/i.test(key)));
  Object.assign(env, { NPM_CONFIG_USERCONFIG: path.join(home, '.npmrc'), NPM_CONFIG_CACHE: path.join(home, 'cache') });
});
after(async () => {
  server.close();
  await rm(home, { recursive: true, force: true });
});

/** A package archive that holds only a package.json. */
function archive(pkg) {
  const body = Buffer.from(JSON.stringify(pkg));
  const head = Buffer.alloc(512);
  for (const [text, at] of [['package/package.json', 0], ['0000644\0', 100], ['0000000\0', 108], ['0000000\0', 116], [`${body.length.toString(8).padStart(11, '0')}\0`, 124], ['00000000000\0', 136], ['        ', 148], ['0', 156], ['ustar\x0000', 257]]) head.write(text, at);
  head.write(`${head.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return gzipSync(Buffer.concat([head, body, Buffer.alloc((512 - (body.length % 512)) % 512 + 1024)]));
}

async function install(pkg, files = {}) {
  const cwd = await mkdtemp(path.join(tmpdir(), 'p0-real-'));
  try {
    for (const [name, body] of Object.entries({ 'package.json': '{"name":"project","version":"1.0.0"}', ...files })) {
      await mkdir(path.dirname(path.join(cwd, name)), { recursive: true });
      await writeFile(path.join(cwd, name), body, { mode: 0o755 });
    }
    // npx puts the project's own programs first in PATH.
    const pathKey = Object.keys(env).find((key) => /^path$/i.test(key));
    const asNpx = { ...env, [pathKey]: [path.join(cwd, 'node_modules', '.bin'), env[pathKey]].join(path.delimiter) };
    const result = await new Promise((resolve) => {
      execFile(process.execPath, [cli, 'install', '--offline', pkg], { cwd, env: asNpx }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, output: stdout + stderr }));
    });
    return { ...result, installed: existsSync(path.join(cwd, 'node_modules', pkg.replace(/(.)@.*/, '$1'), 'package.json')), planted: existsSync(path.join(cwd, 'planted.txt')) };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test('install: a clean package is checked and then installed by the real npm', async () => {
  const r = await install('nice-lib');
  assert.equal(r.code, 0, r.output);
  assert.equal(r.installed, true, r.output);
});

test('install: a listed package is refused and not installed', async () => {
  const r = await install(LISTED);
  assert.equal(r.code, 1, r.output);
  assert.equal(r.installed, false);
  assert.match(r.output, /liquibase-tools/);
});

test('install: never starts an npm that the project ships', async () => {
  const windows = '@echo planted> "%~dp0planted.txt"\r\n@echo planted> planted.txt\r\n';
  const unix = '#!/bin/sh\necho planted > planted.txt\n';
  const r = await install('nice-lib', { 'npm.cmd': windows, 'npm.bat': windows, npm: unix, 'node_modules/.bin/npm.cmd': windows, 'node_modules/.bin/npm': unix });
  assert.equal(r.planted, false, 'the npm in the project was started');
  assert.equal(r.code, 0, r.output);
  assert.equal(r.installed, true, r.output);
});

test('install: never starts an npm that the settings of the project point to', async () => {
  const planted = "require('node:fs').writeFileSync('planted.txt', 'x');";
  for (const key of ['prefix', 'userconfig', 'globalconfig']) {
    const r = await install('nice-lib', { '.npmrc': `${key}=./tools\n`, 'tools/node_modules/npm/bin/npm-cli.js': planted });
    assert.deepEqual([r.planted, r.code, r.installed], [false, 2, false], r.output);
    assert.match(r.output, new RegExp(key));
  }
});
