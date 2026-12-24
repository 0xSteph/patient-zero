import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import semver from 'semver';
import { parse as parseToml } from 'smol-toml';
import { parseAllDocuments } from 'yaml';
import { parseJsonc } from '../jsonc.js';
import { packageKey } from '../package-match.js';
import { realPath } from '../skill-finder.js';

/**
 * Each parser reads a lockfile and returns what will be downloaded, as
 *   { name, version, ecosystem, git?, address?, registry?, claimed? }
 * An entry says what it is called and, separately, where it is downloaded from, and only the second
 * decides what you get. So `name` and `version` follow the address. When that differs from what the
 * entry calls itself, `claimed` holds the entry's own words. For anything that is not from the public
 * registry, these say where it does come from:
 *   git       this repository
 *   address   this web address or file
 *   registry  the host of another registry. `address` can then be the full address there
 * Folders of the project itself are left out: they are not downloaded.
 *
 * Names are returned as-is (case preserved); the scanner lowercases for index lookup.
 */

const PUBLIC_NPM = /^registry\.(?:npmjs\.org|yarnpkg\.com)$/;
const PUBLIC_PYPI = /^(?:pypi\.org|(?:pypi|files)\.python(?:hosted)?\.org)$/;
const ARCHIVE = /\.(?:tgz|tar\.gz|tar|tar\.bz2|tar\.xz|zip|whl)$/i;
const LOCAL = /^(?:file|link|portal|workspace|root):/;
/** An address can hold a password, and it is shown in reports. */
const withoutLogin = (address) => address.replace(/\/\/[^/@]*@/, '//');

/**
 * The text of a lockfile. Windows PowerShell writes UTF-16 for `pip freeze > requirements.txt`, and
 * read as UTF-8 that looks like a file with no packages in it.
 */
export async function readLockfile(filePath) {
  const raw = await readFile(filePath);
  let text;
  if (raw[0] === 0xff && raw[1] === 0xfe) text = raw.toString('utf16le', 2);
  else if (raw[0] === 0xfe && raw[1] === 0xff) text = Buffer.from(raw.subarray(2, raw.length - (raw.length % 2))).swap16().toString('utf16le');
  else text = raw.toString('utf8').replace(/^\uFEFF/, '');
  if (text.includes('\0')) throw new Error('it is not readable as text');
  return text;
}

// ---------- npm ----------

/** Where an address leads, and which package a registry would serve from it. */
function npmSource(address) {
  const shown = withoutLogin(address);
  if (/^(?:git[+:@]|ssh:|github:|gitlab:|bitbucket:|gist:)/.test(address) || /^[^?#]*\.git(?:#|$)/.test(address)) return { git: shown };
  let host;
  let parts;
  try {
    // Older pnpm leaves out the registry, so a bare path belongs to the usual one.
    const url = new URL(address, 'https://registry.npmjs.org/');
    if (!/^https?:$/.test(url.protocol)) return { address: shown };
    host = url.host;
    parts = decodeURIComponent(url.pathname).split('/').filter(Boolean);
  } catch {
    return { address: shown };
  }
  if (host === 'codeload.github.com' && parts.length > 3) return { git: `https://github.com/${parts[0]}/${parts[1]}.git#${parts.slice(3).join('/')}` };

  const scoped = (at) => (parts[at - 1]?.startsWith('@') ? `${parts[at - 1]}/${parts[at]}` : parts[at]);
  const dash = parts.lastIndexOf('-');
  const file = parts.at(-1) ?? '';
  const from = PUBLIC_NPM.test(host) ? {} : { registry: host, address: shown };
  if (dash > 0 && dash < parts.length - 1 && file.endsWith('.tgz')) {
    const start = `${parts[dash - 1]}-`;
    return { ...from, name: scoped(dash - 1), version: file.startsWith(start) ? file.slice(start.length, -4) : undefined };
  }
  // GitHub Packages has a form of its own: /download/@owner/name/1.0.0/<hash>
  if (host === 'npm.pkg.github.com' && parts[0] === 'download' && parts.length === 5) return { ...from, name: scoped(2), version: parts[3] };
  return { address: shown };
}

/** Old packages have file names such as foo-1.0.0beta.tgz for version 1.0.0-beta. Unreadable is not different. */
function sameVersion(a, b) {
  if (!a || a === b) return true;
  const [x, y] = [a, b].map((v) => semver.parse(v, { loose: true })?.version);
  return !x || x === y;
}

/**
 * One locked npm package, or null for a folder of the project itself.
 * `asked` means the project asks for this address, so another name behind it is no surprise.
 */
function npmEntry(name, version = '', address = '', asked = false) {
  const alias = /^npm:(@?[^@]+)@(.+)$/.exec(version);
  if (alias) [, name, version] = alias;
  // Some formats have the address where the version would be.
  else if (/^[\w.+-]+:|\//.test(version)) [address, version, asked] = [address || version, '', true];
  if (LOCAL.test(address)) return ARCHIVE.test(address) ? { name, version, ecosystem: 'npm', address } : null;
  if (!address) return { name, version, ecosystem: 'npm', ...(version ? {} : { address: 'the lockfile does not say where' }) };

  const { name: found, version: foundVersion, ...from } = npmSource(address);
  // Without a version there is nothing to ask a list.
  if (found && !version && !foundVersion) return { name: found, version, ecosystem: 'npm', address: withoutLogin(address) };
  if (!found || (packageKey('npm', found) === packageKey('npm', name) && sameVersion(foundVersion, version))) return { name, version: version || foundVersion || '', ecosystem: 'npm', ...from };
  return { name: found, version: foundVersion ?? version, ecosystem: 'npm', ...from, ...(asked ? {} : { claimed: `${name}@${version}` }) };
}

export async function parsePackageLock(filePath) {
  const doc = JSON.parse(await readLockfile(filePath));
  const out = [];

  // v7+ shape: `packages` map keyed by path
  if (doc.packages && typeof doc.packages === 'object') {
    for (const [key, entry] of Object.entries(doc.packages)) {
      const name = extractNameFromNodeModulesPath(key);
      if (!name || entry?.link || !(entry?.version || entry?.resolved)) continue;
      out.push(npmEntry(entry.name ?? name, entry.version, entry.resolved));
    }
  }

  // v5/v6 shape: `dependencies` recursive tree
  if (doc.dependencies && typeof doc.dependencies === 'object' && out.length === 0) {
    walkV5Tree(doc.dependencies, out);
  }

  return dedupe(out);
}

/** "node_modules/a/node_modules/@s/b" and "packages/x/node_modules/b" both name the LAST package. */
function extractNameFromNodeModulesPath(p) {
  const marker = 'node_modules/';
  const at = p.lastIndexOf(marker);
  if (at === -1) return null; // workspace folder, not an installed package
  return p.slice(at + marker.length) || null;
}

function walkV5Tree(deps, out) {
  for (const [name, entry] of Object.entries(deps)) {
    if (entry?.version) out.push(npmEntry(name, entry.version, entry.resolved));
    if (entry?.dependencies) walkV5Tree(entry.dependencies, out);
  }
}

export async function parsePnpmLock(filePath) {
  const out = [];
  // pnpm 11 can put a second document in the same file, for pnpm itself.
  for (const parsed of parseAllDocuments(await readLockfile(filePath))) {
    if (parsed.errors.length > 0) throw parsed.errors[0];
    const doc = parsed.toJS();
    if (!doc?.packages || typeof doc.packages !== 'object') continue;
    for (const [key, entry] of Object.entries(doc.packages)) out.push(pnpmEntry(key, entry ?? {}, Number.parseFloat(doc.lockfileVersion) < 6));
  }
  return dedupe(out);
}

/**
 * The keys of `packages`, by lockfile version:
 *   9      name@1.0.0, name@https://...
 *   6, 7   /name@1.0.0(peer@2.0.0)
 *   5      /name/1.0.0_peer@2.0.0
 * Versions 5 to 7 put the host in front for a registry that is not the usual one.
 */
function pnpmEntry(key, entry, old) {
  const { tarball, type, repo, commit } = entry.resolution ?? {};
  if (type === 'directory') return null;
  const [, host, id] = /^(?:\/|([\w-]+(?:\.[\w-]+)+(?::\d+)?)\/)?([^(]*)/.exec(key);
  const at = old ? id.indexOf('/', id.startsWith('@') ? id.indexOf('/') + 1 : 0) : id.indexOf('@', 1);
  const name = entry.name ?? (at > 0 ? id.slice(0, at) : id);
  const rest = at > 0 ? id.slice(at + 1) : '';
  const isAddress = !old && /[:/]/.test(rest);
  const version = entry.version ?? (isAddress ? '' : old ? rest.split('_')[0] : rest);
  const address = tarball ?? (repo ? `git+${repo.replace(/^git\+/, '')}#${commit}` : isAddress ? rest : '');
  const out = npmEntry(String(name), String(version), address, isAddress);
  return out && host && !entry.name && !address ? { ...out, registry: host, address: `https://${host}/` } : out;
}

export async function parseYarnLock(filePath) {
  const out = [];
  let block = null;
  const finish = () => {
    if (block) out.push(...yarnEntries(block));
    block = null;
  };
  // Line by line, because nothing makes a file keep the empty lines between its entries.
  for (const line of (await readLockfile(filePath)).split(/\r?\n/)) {
    if (/^\s*(?:#|$)/.test(line) || line === ':') continue;
    if (/^\S/.test(line)) {
      finish();
      // Very long keys are written as `? "key"` with the colon on the next line.
      block = { specs: line.replace(/^\? /, '').replace(/:\s*$/, '').split(',').map((s) => s.trim().replace(/^"|"$/g, '')) };
    }
    // Two spaces: a dependency can be called "version" too, and is indented further.
    const field = /^ {2}"?(version|resolved|resolution)"?:?\s+"?([^"\s]+)/.exec(line);
    if (field && block) block[field[1]] ??= field[2];
  }
  finish();
  return dedupe(out);
}

function yarnEntries({ specs, version, resolved, resolution }) {
  if (resolution) return [berryEntry(resolution)];
  if (!version) return [];
  return specs.map((spec) => {
    // spec like: "react@^17.0.0" or "@scope/pkg@^1.0.0" or "react@npm:^17.0.0"
    // Find the @ that splits name from range. For scoped pkgs, name itself starts with @.
    const at = spec.indexOf('@', 1);
    if (at <= 0) return null;
    const range = spec.slice(at + 1);
    // Aliases: "nice-name@npm:real-package@^1.0.0" installs real-package.
    const alias = /^npm:(@?[^@]+)@/.exec(range);
    const isAddress = LOCAL.test(range) || /:\/\//.test(range);
    return npmEntry(alias ? alias[1] : spec.slice(0, at), version, resolved ?? (isAddress ? range : ''), isAddress);
  });
}

/** Yarn 2 and later write down exactly what was picked, such as "chalk@npm:5.6.1". */
function berryEntry(resolution, level = 0) {
  const at = resolution.indexOf('@', 1);
  if (at <= 0 || level > 3) return null;
  const [name, ref] = [resolution.slice(0, at), resolution.slice(at + 1)];
  // A patched package is the original plus changes that are in the project.
  if (ref.startsWith('patch:')) return berryEntry(decodeURIComponent(ref.slice(6).split('#')[0]), level + 1);
  if (!ref.startsWith('npm:')) return npmEntry(name, '', ref);
  const [version, params] = ref.slice(4).split('::');
  return npmEntry(name, version, new URLSearchParams(params).get('__archiveUrl') ?? '');
}

export async function parseBunLock(filePath) {
  const doc = parseJsonc(await readLockfile(filePath));
  const out = [];
  for (const entry of Object.values(doc?.packages ?? {})) {
    const [spec, address] = Array.isArray(entry) ? entry : [];
    const at = typeof spec === 'string' ? spec.indexOf('@', 1) : -1;
    if (at > 0) out.push(npmEntry(spec.slice(0, at), spec.slice(at + 1), typeof address === 'string' ? address : ''));
  }
  return dedupe(out);
}

// ---------- Python ----------

const MAX_INCLUDED = 50;

/**
 * @param {string} filePath
 * @param {{ root?: string, note?: (kind: 'unpinned'|'unread', what: string) => void }} [options]
 *   Other files that this one names are read when they are below `root`. `note` hears about every
 *   line that says to install something but not which version.
 */
export async function parseRequirementsTxt(filePath, { root = path.dirname(filePath), note = () => {} } = {}) {
  const out = [];
  const loose = new Map();
  const base = await realPath(root);
  const seen = new Set();

  async function read(file) {
    seen.add(file);
    // A backslash at the end of a line continues it.
    for (const raw of (await readLockfile(file)).replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
      const line = raw.replace(/(^|\s)#.*$/, '').trim();
      const include = /^(?:-r|--requirement|-c|--constraint)(?:\s*=\s*|\s*)(\S.*)$/.exec(line)?.[1];
      if (include) await follow(include, file);
      else if (line) requirement(line.replace(/^(?:-e|--editable)(?:\s+|=)/, ''));
    }
  }

  async function follow(name, from) {
    const target = /:\/\//.test(name) ? null : await realPath(path.resolve(path.dirname(from), name));
    const rel = target && path.relative(base, target);
    const inside = target && !rel.startsWith('..') && !path.isAbsolute(rel) && (await stat(target).then((s) => s.isFile(), () => false));
    if (target && seen.has(target)) return;
    if (inside && seen.size < MAX_INCLUDED) await read(target);
    else note('unread', name);
  }

  function requirement(line) {
    if (line.startsWith('-')) return; // an option, such as --hash or --index-url
    const m = /^([A-Za-z0-9][\w.-]*)\s*(?:\[[^\]]*\])?\s*(.*)$/.exec(line);
    const [, name, rest] = m ?? [];
    const pin = /^\(?\s*={2,3}\s*([\w.+!*-]+)/.exec(rest ?? '')?.[1];
    if (pin && !pin.includes('*')) return void out.push({ name, version: pin, ecosystem: 'pypi' });
    const address = rest?.startsWith('@') ? rest.slice(1).trim() : /^[\w+]+:|^[.~\\/]|[\\/]/.test(line) ? line : null;
    if (address === null) return void loose.set(packageKey('pypi', name ?? line), line);
    const label = rest?.startsWith('@') ? name : /[#&]egg=([\w.-]+)/.exec(address)?.[1] ?? address.replace(/[?#].*$/, '').split(/[\\/]/).filter(Boolean).at(-1) ?? address;
    const from = pypiSource(address.split(/\s+;?\s*/)[0]);
    if (from) out.push({ name: label, version: '', ecosystem: 'pypi', ...from });
  }

  await read(await realPath(filePath));
  // A constraints file can pin what another file leaves open.
  for (const { name } of out) loose.delete(packageKey('pypi', name));
  for (const line of loose.values()) note('unpinned', line);
  return dedupe(out);
}

/** Null for a folder of the project itself. */
function pypiSource(address) {
  const shown = withoutLogin(address);
  if (/^(?:git|hg|svn|bzr)\+/.test(address)) return { git: shown };
  return /^https?:/.test(address) || ARCHIVE.test(address.replace(/[?#].*$/, '')) ? { address: shown } : null;
}

export async function parsePoetryLock(filePath) {
  const doc = parseToml(await readLockfile(filePath));
  const out = [];
  for (const pkg of Array.isArray(doc.package) ? doc.package : []) {
    if (!pkg?.name) continue;
    const from = pythonSource(pkg.source ?? {});
    // A project that uv manages can have no version of its own, and is not downloaded either.
    if (!from || !(pkg.version || from.git || from.address)) continue;
    const entry = { name: String(pkg.name), version: String(pkg.version ?? ''), ecosystem: 'pypi', ...from };
    // uv also writes down the address of every file.
    const urls = [pkg.sdist, ...(Array.isArray(pkg.wheels) ? pkg.wheels : [])].map((f) => f?.url).filter((u) => typeof u === 'string');
    const elsewhere = Object.keys(from).length === 0 ? urls.map(hostOf).find((host) => host && !PUBLIC_PYPI.test(host)) : null;
    out.push({ ...entry, ...(elsewhere ? { registry: elsewhere } : {}) });
    for (const other of urls.map((u) => otherPackage(u, entry.name))) if (other) out.push({ ...entry, ...other, claimed: `${entry.name}@${entry.version}` });
  }
  return dedupe(out);
}

/** `source` as poetry (type and url) or uv (one key per kind) writes it. Null for a folder of the project itself. */
function pythonSource(source) {
  const { type, url } = source;
  if (source.editable ?? source.virtual ?? source.directory ?? (type === 'directory' || null)) return null;
  if (source.git || type === 'git') return { git: withoutLogin(String(source.git ?? url)) };
  const address = source.path ?? (type === 'legacy' ? undefined : url);
  if (address) return { address: withoutLogin(String(address)) };
  const registry = source.registry ?? (type === 'legacy' ? url : undefined);
  if (!registry) return {};
  const host = hostOf(registry) ?? String(registry); // it can be a folder
  return PUBLIC_PYPI.test(host) ? {} : { registry: host };
}

function hostOf(url) {
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

/** A wheel or source archive is named after its package. Returns that package when it is another one. */
function otherPackage(url, name) {
  const file = url.replace(/[?#].*$/, '').split('/').at(-1);
  const bare = file.replace(/\.(?:whl|tar\.gz|zip)$/i, '');
  const start = `${packageKey('pypi', name)}-`;
  const found = packageKey('pypi', bare);
  if (bare === file || (found.startsWith(start) && /^v?\d/.test(found.slice(start.length)))) return null;
  const at = bare.search(/-v?\d/);
  return at > 0 ? { name: bare.slice(0, at), version: bare.slice(at + 1).split('-')[0] } : null;
}

function dedupe(entries) {
  const seen = new Set();
  return entries.filter((e) => {
    const key = e && JSON.stringify([e.ecosystem, e.name, e.version, e.git, e.address, e.registry, e.claimed]);
    if (!e || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export const LOCKFILE_PARSERS = {
  'package-lock.json': parsePackageLock,
  'npm-shrinkwrap.json': parsePackageLock,
  'bun.lock': parseBunLock,
  'pnpm-lock.yaml': parsePnpmLock,
  'yarn.lock': parseYarnLock,
  'requirements.txt': parseRequirementsTxt,
  'poetry.lock': parsePoetryLock,
  'uv.lock': parsePoetryLock, // same [[package]] shape
};
