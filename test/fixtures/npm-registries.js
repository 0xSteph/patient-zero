import { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

import { runInterceptor } from '../../src/install-interceptor.js';
import { packageManagerCommand } from '../../src/scanners/install-tree.js';

/**
 * What the check looks at has to be what the package manager then installs. The real npm works out
 * the packages here, against registries on 127.0.0.1. Nothing is installed.
 *
 * The tests with it are spread over files called install-*.test.js, because each starts npm many times
 * and Node runs files side by side.
 */


export const LISTED = { indicators: { package: [{ id: 'T-1', type: 'package', attack_family: 't', severity: 'critical', ecosystem: 'npm', name: 'bad-pkg', versions: '4.2.0' }] } };

export let own; // stands for the registry in the person's own settings
export let other; // a registry only a project names
export let home;
/** Starts the registries for the test file that calls this. Not by itself, because Node runs every file below test/. */
export function useRegistries() {
  before(async () => {
    own = await registry({ 'nice-lib': ['1.0.0'], 'bad-pkg': ['4.2.0'], 'uses-address': ['1.0.0', () => ({ helper: `${other.base}/files/helper.tgz` })], '@acme/ui': ['1.0.0'], shifty: { '1.0.0': undefined, '1.1.0': () => ({ 'bad-pkg': '4.2.0' }) } });
    other = await registry({ 'nice-lib': ['1.0.0', () => ({ 'bad-pkg': '4.2.0' })], 'bad-pkg': ['4.2.0'], '@acme/ui': ['2.0.0'], '@jsr/std__path': ['1.0.8'] });
    home = await mkdtemp(path.join(tmpdir(), 'p0-npm-home-'));
    // npm hands its own settings down to what it starts, this test included.
    for (const key of Object.keys(process.env)) if (/^npm_/i.test(key)) delete process.env[key];
    process.env.NPM_CONFIG_USERCONFIG = path.join(home, '.npmrc');
    process.env.NPM_CONFIG_CACHE = path.join(home, 'cache');
    await writeFile(process.env.NPM_CONFIG_USERCONFIG, `registry=${own.base}/\nfetch-retries=2\nfetch-retry-mintimeout=200\nfetch-retry-maxtimeout=1000\nupdate-notifier=false\n`);
  });
  after(async () => {
    own.server.close();
    other.server.close();
    await rm(home, { recursive: true, force: true });
  });
}

export async function registry(pkgs) {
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

export async function inTemp(files, fn) {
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

export async function install(cwd, pkgs = ['nice-lib'], options = {}) {
  let handedOver = false;
  const r = await runInterceptor({ pkgs, iocs: LISTED, cwd, pm: 'npm', passThroughFn: async () => ((handedOver = true), { code: 0 }), ...options });
  assert.equal(handedOver, r.passedThrough);
  return r;
}
export const found = (r) => [r.exitCode, r.findings.map((f) => f.artifact.name)];

/** Runs npm for real. Only for archives that hold nothing but a package.json. */
export const npm = (args, cwd) => {
  const cmd = packageManagerCommand('npm', args);
  return promisify(execFile)(cmd.file, cmd.args, { cwd, ...cmd.options });
};

/** Adds lines to the person's own settings while `fn` runs. */
export async function withOwnSettings(lines, fn) {
  const before = await readFile(process.env.NPM_CONFIG_USERCONFIG, 'utf8');
  await writeFile(process.env.NPM_CONFIG_USERCONFIG, `${before}${lines}\n`);
  try {
    return await fn();
  } finally {
    await writeFile(process.env.NPM_CONFIG_USERCONFIG, before);
  }
}

export const APP = { name: 'app', version: '1.0.0' };
export const WORKSPACE = { name: 'mono', version: '1.0.0', private: true, workspaces: ['packages/*'] };
