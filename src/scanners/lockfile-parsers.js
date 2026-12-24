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
 *   { name, version, ecosystem, git?, address?, registry?, public?, claimed?, unasked?, integrity?, paths? }
 * An entry says what it is called and, separately, where it is downloaded from, and only the second
 * decides what you get. So `name` and `version` follow the address. When that differs from what the
 * entry calls itself, `claimed` holds the entry's own words. It also does when the entry installs
 * another package than the project asks for, and then `unasked` is true. For anything that is not
 * from the public registry, these say where it does come from:
 *   git       this repository
 *   address   this web address or file
 *   registry  the host of another registry. `address` can then be the full address there
 * `public` is true when the entry has an address on the public npm registry. `integrity` is the hash
 * of the contents and `paths` where npm puts the package, as far as the lockfile says.
 * Folders of the project itself are left out: they are not downloaded.
 *
 * Names are returned as-is (case preserved); the scanner lowercases for index lookup.
 */

const PUBLIC_NPM = /^registry\.(?:npmjs\.org|yarnpkg\.com)$/;
const PUBLIC_PYPI = /^(?:pypi\.org|(?:pypi|files)\.python(?:hosted)?\.org)$/;
const ARCHIVE = /\.(?:tgz|tar\.gz|tar|tar\.bz2|tar\.xz|zip|whl)$/i;
const LOCAL = /^(?:file|link|portal|workspace|root):/;
const DEPENDENCIES = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const MAX_WORKSPACES = 5_000;
/** An address can hold a password, and it is shown in reports. */
const withoutLogin = (address) => address.replace(/\/\/[^/@]*@/, '//');
const withoutQuery = (address) => address.replace(/[?#].*$/s, '');
/** Anybody can write anything in a lockfile. A number where a text belongs must not hide the rest of the file. */
const text = (value) => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '');
const object = (value) => (value && typeof value === 'object' ? value : {});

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
  const from = PUBLIC_NPM.test(host) ? { public: true } : { registry: host, address: shown };
  if (dash > 0 && dash < parts.length - 1 && file.endsWith('.tgz')) {
    const start = `${parts[dash - 1]}-`;
    return { ...from, name: scoped(dash - 1), version: file.startsWith(start) ? file.slice(start.length, -4) : undefined };
  }
  // GitHub Packages has a form of its own: /download/@owner/name/1.0.0/<hash>
  if (host === 'npm.pkg.github.com' && parts[0] === 'download' && parts.length === 5) return { ...from, name: scoped(2), version: parts[3] };
  // So have the Chinese mirrors: /name/download/name-1.0.0.tgz, and /packages/name/1.0.0/name-1.0.0.tgz for their file server.
  const mark = parts.indexOf('download');
  if (mark > 0 && (parts.length === mark + 2 || (parts.length === mark + 3 && parts[mark + 1] === parts[mark - 2])) && isArchiveOf(file, parts[mark - 1])) return { ...from, name: scoped(mark - 1), version: file.slice(parts[mark - 1].length + 1, -4) };
  const [folder, version] = [parts.length - 3, parts.at(-2)];
  if (folder > 0 && file === `${parts[folder]}-${version}.tgz` && parts[scoped(folder) === parts[folder] ? folder - 1 : folder - 2] === 'packages') return { ...from, name: scoped(folder), version };
  return { address: shown };
}

const isArchiveOf = (file, base) => file.startsWith(`${base}-`) && file.endsWith('.tgz') && /^\d/.test(file.slice(base.length + 1));

/**
 * True when an address outside a registry ends in the file name a registry gives this very package,
 * such as left-pad-1.3.0.tgz. It then is most likely a copy, and worth asking a list about.
 */
export function looksLikeCopy({ name, version, address }) {
  const file = withoutQuery(address ?? '').split(/[\\/]/).at(-1);
  return Boolean(version) && [name.split('/').at(-1), name.replace('/', '-'), name.replace('/', '-').slice(1)].some((n) => file === `${n}-${version}.tgz`);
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
  const alias = /^npm:(@?[^@]+)@(.+)$/s.exec(version);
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
  const doc = object(JSON.parse(await readLockfile(filePath)));
  const out = [];
  const add = (name, entry, paths) => {
    const found = npmEntry(text(entry.name) || name, text(entry.version), text(entry.resolved));
    if (found) out.push({ entry: { ...found, ...(entry.integrity ? { integrity: text(entry.integrity) } : {}), ...(paths ? { paths } : {}) }, name, says: text(entry.name) || name });
  };

  // v7+ shape: `packages` map keyed by path
  const packages = Object.entries(object(doc.packages));
  for (const [key, entry] of packages) {
    const name = extractNameFromNodeModulesPath(key);
    if (name && !entry?.link && (entry?.version || entry?.resolved)) add(name, entry, [key]);
  }
  const v7 = out.length > 0;

  // v5/v6 shape: `dependencies` recursive tree
  const old = [];
  if (!v7) for (const [name, entry] of walkV5Tree(doc.dependencies)) {
    if (entry.version) add(name, entry);
    old.push({ dependencies: entry.requires });
  }

  const others = out.filter(({ entry, name }) => !sameName(entry.name, name));
  if (others.length > 0) {
    const folders = v7 ? packages.filter(([key]) => !key.includes('node_modules/')) : [];
    const wanted = await requests(path.dirname(filePath), new Map([['', {}], ...folders]), v7 ? packages.map(([, entry]) => entry) : old);
    for (const { entry, name, says } of others) checkAlias(entry, name, says, wanted.get(name));
  }
  return dedupe(out.map(({ entry }) => entry));
}

const sameName = (a, b) => packageKey('npm', a) === packageKey('npm', b);

/** The package an `npm:` request stands for. Yarn 1 also takes one without a version. */
const aliasOf = (spec) => /^npm:(@?[^@]+)(?:@|$)/.exec(spec)?.[1];

/**
 * The other packages that whoever writes these requests gets on purpose. With an address, that can be any.
 * As a set, because a lockfile can hold thousands of requests for one name, and as many packages under it.
 */
function standInsFor(specs) {
  const names = new Set();
  let any = false;
  for (const spec of specs) {
    const alias = aliasOf(spec);
    if (alias !== undefined) names.add(packageKey('npm', alias));
    else if (/[:/]/.test(spec)) any = true;
  }
  return { any, named: (name) => names.has(packageKey('npm', name)) };
}

/**
 * An entry can hold another package than the one it is named after. That is an alias when somebody
 * asks for it, and a swapped package when nobody does: npm installs it either way.
 */
function checkAlias(entry, name, says, wanted) {
  const asked = Boolean(wanted) && (wanted.any || wanted.named(entry.name));
  if (entry.claimed && says === name && asked) delete entry.claimed;
  else if (!entry.claimed && !asked && wanted) Object.assign(entry, { claimed: `${name}@${entry.version}`, unasked: true });
}

/**
 * What a project and its packages ask for under each name, from requests such as "^1.0.0" or "npm:other@1".
 * A project's own package.json is read where there is one. The lockfile has a copy of it, but
 * `npm ci` does not notice when that copy asks for another package.
 *
 * @param {string} dir where the lockfile is
 * @param {Map<string, Object>} folders the project and its workspaces, with the lockfile's copy of each
 * @param {Object[]} packages the other entries
 * @param {(spec: string, name: string) => string} [resolve] for requests that refer to another place in the lockfile
 * @returns {Promise<Map<string, ReturnType<typeof standInsFor>>>}
 */
async function requests(dir, folders, packages, resolve = (spec) => spec) {
  const wanted = new Map();
  const add = (name, spec) => {
    if (typeof spec !== 'string') return;
    if (!wanted.has(name)) wanted.set(name, []);
    wanted.get(name).push(resolve(spec, name));
  };
  const addAll = (doc) => {
    for (const key of DEPENDENCIES) for (const [name, spec] of Object.entries(object(doc?.[key]))) add(name, spec);
  };
  const root = (await readManifest(dir)) ?? folders.get('');
  for (const [folder, copy] of [...folders].slice(0, MAX_WORKSPACES)) addAll(folder === '' ? root : (await readManifest(dir, folder)) ?? copy);
  const copies = new Set(folders.values());
  for (const entry of packages) if (!copies.has(entry)) addAll(entry);

  // An override replaces what a package asks for, and npm only writes that in package.json.
  const direct = Object.assign({}, ...DEPENDENCIES.map((key) => object(root?.[key])));
  const addOverrides = (map, parent, level = 0) => {
    for (const [key, value] of Object.entries(object(map))) {
      const name = key === '.' ? parent : overridden(key);
      if (typeof value === 'string') add(name, value.startsWith('$') ? direct[value.slice(1)] : value);
      else if (level < 20) addOverrides(value, name, level + 1);
    }
  };
  for (const map of [root?.overrides, root?.resolutions, root?.pnpm?.overrides]) addOverrides(map);
  return new Map([...wanted].map(([name, specs]) => [name, standInsFor(specs)]));
}

/** The package an override is for: b in "a/b", "a>b" and "b@^1", but not in "a@>1". */
function overridden(key) {
  const parts = key.split(/(?<=[^@>|\s])>(?=[@\w])/).at(-1).split('/');
  const name = parts.at(-2)?.startsWith('@') ? parts.slice(-2).join('/') : parts.at(-1);
  const at = name.indexOf('@', 1);
  return at > 0 ? name.slice(0, at) : name;
}

async function readManifest(dir, folder = '') {
  if (folder.split(/[\\/]/).includes('..')) return null;
  try {
    return JSON.parse((await readFile(path.join(dir, folder, 'package.json'), 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

/** "node_modules/a/node_modules/@s/b" and "packages/x/node_modules/b" both name the LAST package. */
function extractNameFromNodeModulesPath(p) {
  const marker = 'node_modules/';
  const at = p.lastIndexOf(marker);
  if (at === -1) return null; // workspace folder, not an installed package
  return p.slice(at + marker.length) || null;
}

function walkV5Tree(tree) {
  const out = [];
  const trees = [tree];
  for (const deps of trees) {
    for (const [name, entry] of Object.entries(object(deps))) {
      out.push([name, object(entry)]);
      if (entry?.dependencies) trees.push(entry.dependencies);
    }
  }
  return out;
}

export async function parsePnpmLock(filePath) {
  const out = [];
  // pnpm 11 can put a second document in the same file, for pnpm itself.
  for (const parsed of parseAllDocuments(await readLockfile(filePath))) {
    if (parsed.errors.length > 0) throw parsed.errors[0];
    const doc = parsed.toJS();
    const format = Number.parseFloat(doc?.lockfileVersion);
    const swapped = pnpmSwaps(object(doc), format);
    for (const [key, entry] of Object.entries(object(doc?.packages))) {
      const found = pnpmEntry(key, object(entry), format < 6);
      const claimed = found && !found.claimed && swapped.get(`${found.name}@${found.version}`);
      out.push(claimed ? { ...found, claimed, unasked: true } : found);
    }
  }
  return dedupe(out);
}

/**
 * Packages that stand in for another one the project asked for. pnpm only writes down what the
 * project itself asked for, so for the dependencies of a dependency nobody can tell from here.
 */
function pnpmSwaps(doc, format) {
  const out = new Map();
  const reference = format < 6 ? /^\/((?:@[^@/]+\/)?[^@/]+)\/(\d[^/_]*)/ : format < 9 ? /^\/((?:@[^@/]+\/)?[^@/]+)@(\d[^(]*)/ : /^((?:@[^@/]+\/)?[^@/(]+)@(\d[^(]*)/;
  const overrides = standInsFor(Object.values(object(doc.overrides)).filter((spec) => typeof spec === 'string'));
  for (const project of [doc, ...Object.values(object(doc.importers))]) {
    for (const [name, entry] of DEPENDENCIES.flatMap((key) => Object.entries(object(project?.[key])))) {
      const [, found, version] = reference.exec(text(entry?.version ?? entry)) ?? [];
      let spec = text(entry?.specifier ?? project.specifiers?.[name]);
      const catalog = /^catalog:(.*)/.exec(spec)?.[1];
      if (catalog !== undefined) spec = doc.catalogs?.[catalog || 'default']?.[name]?.specifier ?? spec;
      if (!found || sameName(found, name) || spec === '') continue;
      if (![standInsFor([spec]), overrides].some((wanted) => wanted.any || wanted.named(found))) out.set(`${found}@${version}`, `${name}@${version}`);
    }
  }
  return out;
}

/**
 * The keys of `packages`, by lockfile version:
 *   9      name@1.0.0, name@https://...
 *   6, 7   /name@1.0.0(peer@2.0.0)
 *   5      /name/1.0.0_peer@2.0.0
 * Versions 5 to 7 put the host in front for a registry that is not the usual one.
 */
function pnpmEntry(key, entry, old) {
  const { tarball, type, repo, commit, integrity } = object(entry.resolution);
  if (type === 'directory') return null;
  const [, host, id] = /^(?:\/|([\w-]+(?:\.[\w-]+)+(?::\d+)?)\/)?([^(]*)/.exec(key);
  const at = old ? id.indexOf('/', id.startsWith('@') ? id.indexOf('/') + 1 : 0) : id.indexOf('@', 1);
  const name = text(entry.name) || (at > 0 ? id.slice(0, at) : id);
  const rest = at > 0 ? id.slice(at + 1) : '';
  const isAddress = !old && /[:/]/.test(rest);
  const version = text(entry.version) || (isAddress ? '' : old ? rest.split('_')[0] : rest);
  const address = text(tarball) || (repo ? `git+${text(repo).replace(/^git\+/, '')}#${commit}` : isAddress ? rest : '');
  const out = npmEntry(name, version, address, isAddress);
  if (out && integrity) out.integrity = text(integrity);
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
  // Yarn 1 lists a package that "resolutions" puts in place of another one under both names.
  if (out.some((entry) => entry?.claimed)) {
    const wanted = await requests(path.dirname(filePath), new Map([['', {}]]), []);
    for (const entry of out) if (entry?.claimed && wanted.get(nameIn(entry.claimed))?.named(entry.name)) delete entry.claimed;
  }
  return dedupe(out);
}

const nameIn = (spec) => spec.slice(0, spec.indexOf('@', 1));

function yarnEntries({ specs, version, resolved, resolution }) {
  if (resolution) {
    const entry = berryEntry(resolution);
    const other = entry && !entry.claimed && specs.find((spec) => berryName(spec) && !sameName(berryName(spec), entry.name));
    return [other ? { ...entry, claimed: `${nameIn(other)}@${entry.version}`, unasked: true } : entry];
  }
  if (!version) return [];
  return specs.map((spec) => {
    // spec like: "react@^17.0.0" or "@scope/pkg@^1.0.0" or "react@npm:^17.0.0"
    // Find the @ that splits name from range. For scoped pkgs, name itself starts with @.
    const at = spec.indexOf('@', 1);
    if (at <= 0) return null;
    const range = spec.slice(at + 1);
    // Aliases: "nice-name@npm:real-package@^1.0.0" installs real-package.
    const isAddress = LOCAL.test(range) || /:\/\//.test(range);
    return npmEntry(aliasOf(range) ?? spec.slice(0, at), version, resolved ?? (isAddress ? range : ''), isAddress);
  });
}

/** The package a request in a lockfile of yarn 2 and later stands for, such as "chalk@npm:^5.0.0". Undefined when that can be any. */
function berryName(spec, level = 0) {
  const at = spec.indexOf('@', 1);
  if (at <= 0 || level > 3) return undefined;
  const [name, range] = [spec.slice(0, at), spec.slice(at + 1)];
  if (range.startsWith('patch:')) return berryName(decodeURIComponent(range.slice(6).split('#')[0]), level + 1);
  if (!range.startsWith('npm:')) return /[:/]/.test(range) ? undefined : name;
  return /^npm:(@?[^@]+)@/.exec(range)?.[1] ?? name;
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
  const doc = object(parseJsonc(await readLockfile(filePath)));
  const out = [];
  const others = [];
  for (const [key, entry] of Object.entries(object(doc.packages))) {
    const [spec, address] = Array.isArray(entry) ? entry : [];
    const at = typeof spec === 'string' ? spec.indexOf('@', 1) : -1;
    const found = at > 0 ? npmEntry(spec.slice(0, at), spec.slice(at + 1), text(address)) : null;
    if (!found) continue;
    // For a registry of its own, bun can write down only where that is.
    if (found.address && !found.registry && !ARCHIVE.test(withoutQuery(text(address))) && hostOf(address)) found.registry = hostOf(address);
    out.push(found);
    // The key is the package, or the way to it: "parent/@scope/name".
    const parts = key.split('/');
    const name = parts.at(-2)?.startsWith('@') ? parts.slice(-2).join('/') : parts.at(-1);
    if (!found.claimed && !sameName(found.name, name)) others.push([found, name]);
  }
  if (others.length > 0) {
    const folders = new Map(Object.entries({ ...object(doc.workspaces), '': { ...object(doc.workspaces?.['']), overrides: doc.overrides } }));
    const fromCatalog = (spec, name) => {
      const catalog = /^catalog:(.*)/.exec(spec)?.[1];
      return catalog === undefined ? spec : text((catalog ? doc.catalogs?.[catalog] : doc.catalog)?.[name]) || spec;
    };
    const wanted = await requests(path.dirname(filePath), folders, Object.values(doc.packages).map((entry) => (Array.isArray(entry) ? entry[2] : null)), fromCatalog);
    for (const [entry, name] of others) checkAlias(entry, name, name, wanted.get(name));
  }
  return dedupe(out);
}

// ---------- Python ----------

const MAX_INCLUDED = 50;
/** pip ends a line at all of these, so a package can be behind what an editor shows as one long comment. */
const PIP_LINE_END = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/;
const PIP_OPTIONS = {
  '--index-url': 'index', '--pypi-url': 'index', '-i': 'index', '--extra-index-url': 'extra', '--find-links': 'links', '-f': 'links',
  '--requirement': 'file', '-r': 'file', '--constraint': 'file', '-c': 'file', '--editable': 'editable', '-e': 'editable',
  '--no-binary': 'value', '--only-binary': 'value', '--trusted-host': 'value', '--use-feature': 'value', '--hash': 'value', '--global-option': 'value', '--config-settings': 'value',
  '--no-index': 'no-index', '--prefer-binary': '', '--require-hashes': '', '--pre': '',
};

/** The lines of a requirements.txt the way pip puts them together, without comments. */
function* pipLines(content) {
  let start = '';
  for (const line of content.split(PIP_LINE_END)) {
    const comment = /^\s*#/.test(line);
    if (line.endsWith('\\') && !comment) {
      start += line.slice(0, -1);
      continue;
    }
    const whole = `${start}${comment ? ' ' : ''}${line}`;
    start = '';
    const at = whole.search(/(?:^|\s)#/);
    yield (at === -1 ? whole : whole.slice(0, at)).trim();
  }
  yield start.trim();
}

/** The options on a line as [what, value]. pip takes the first letters of a long option too, when only one starts with them. */
function* pipOptions(line) {
  const words = (line.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^(["'])(.*)\1$/s, '$2'));
  for (let i = 0; i < words.length; i += 1) {
    const [, flag, inline] = /^(--[\w-]+|-\w)=?(.*)$/s.exec(words[i]) ?? [];
    const known = flag?.startsWith('--') ? Object.keys(PIP_OPTIONS).filter((o) => o.startsWith(flag)) : [flag];
    const what = PIP_OPTIONS[flag] ?? (known.length === 1 ? PIP_OPTIONS[known[0]] : undefined);
    if (what) yield [what, what === 'no-index' ? '' : inline || (words[(i += 1)] ?? '')];
  }
}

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
  const servers = { index: 'https://pypi.org/simple', extra: [], links: [] };

  async function read(file) {
    seen.add(file);
    for (const line of pipLines(await readLockfile(file))) {
      if (line && !line.startsWith('-')) requirement(line);
      else for (const [what, value] of pipOptions(line)) await option(what, value, file);
    }
  }

  /** The options for the whole install: they count for every file, wherever they are. */
  async function option(what, value, file) {
    if (what === 'file') await follow(value, file);
    else if (what === 'editable') requirement(value);
    else if (what === 'index') servers.index = value;
    else if (what === 'no-index') servers.index = null;
    else if (what !== 'value') servers[what].push(value);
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
    const m = /^([A-Za-z0-9][\w.-]*)\s*(?:\[[^\]]*\])?\s*(.*)$/s.exec(line);
    const [, name, rest] = m ?? [];
    const pin = /^\(?\s*={2,3}\s*([\w.+!*-]+)/.exec(rest ?? '')?.[1];
    if (pin && !pin.includes('*')) return void out.push({ name, version: pin, ecosystem: 'pypi' });
    const address = rest?.startsWith('@') ? rest.slice(1).trim() : /^[\w+]+:|^[.~\\/]|[\\/]/.test(line) ? line : null;
    if (address === null) return void loose.set(packageKey('pypi', name ?? line), line);
    const label = rest?.startsWith('@') ? name : /[#&]egg=([\w.-]+)/.exec(address)?.[1] ?? withoutQuery(address).split(/[\\/]/).filter(Boolean).at(-1) ?? address;
    const from = pypiSource(address.split(/\s+;?\s*/)[0]);
    if (from) out.push({ name: label, version: '', ecosystem: 'pypi', ...from });
  }

  await read(await realPath(filePath));
  // A constraints file can pin what another file leaves open.
  for (const { name } of out) loose.delete(packageKey('pypi', name));
  for (const line of loose.values()) note('unpinned', line);
  // pip looks in all of them and takes the best match, so nobody can tell from here which one it was.
  const places = [...new Set([servers.index, ...(servers.index ? servers.extra : []), ...servers.links].filter(Boolean).map(pypiHost))];
  if (places.some((place) => place !== 'pypi.org')) for (const e of out) if (!e.git && !e.address) e.registry = places.join(' or ');
  return dedupe(out);
}

/** The host of a server for Python packages, or the folder. */
function pypiHost(address) {
  const host = hostOf(address) ?? withoutLogin(address);
  return PUBLIC_PYPI.test(host) ? 'pypi.org' : host;
}

/** Null for a folder of the project itself. */
function pypiSource(address) {
  const shown = withoutLogin(address);
  if (/^(?:git|hg|svn|bzr)\+/.test(address)) return { git: shown };
  return /^https?:/.test(address) || ARCHIVE.test(withoutQuery(address)) ? { address: shown } : null;
}

export async function parsePoetryLock(filePath) {
  const doc = parseToml(await readLockfile(filePath));
  const out = [];
  for (const pkg of Array.isArray(doc.package) ? doc.package : []) {
    if (!pkg?.name) continue;
    const from = pythonSource(object(pkg.source));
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
  const file = withoutQuery(url).split('/').at(-1);
  const bare = file.replace(/\.(?:whl|tar\.gz|zip)$/i, '');
  const start = `${packageKey('pypi', name)}-`;
  const found = packageKey('pypi', bare);
  if (bare === file || (found.startsWith(start) && /^v?\d/.test(found.slice(start.length)))) return null;
  const at = bare.search(/-v?\d/);
  return at > 0 ? { name: bare.slice(0, at), version: bare.slice(at + 1).split('-')[0] } : null;
}

function dedupe(entries) {
  const seen = new Map();
  for (const e of entries) {
    if (!e) continue;
    // Two copies from a web address with other contents are two packages. A registry has one per version.
    const key = JSON.stringify([e.ecosystem, e.name, e.version, e.git, e.address, e.registry, e.claimed, e.registry || !(e.git || e.address) ? '' : e.integrity]);
    if (!seen.has(key)) seen.set(key, e);
    else if (e.paths) seen.get(key).paths?.push(...e.paths);
  }
  return [...seen.values()];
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
