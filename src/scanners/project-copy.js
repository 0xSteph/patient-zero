import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { realPath } from '../skill-finder.js';

/**
 * Copies the parts of a project that decide what an install brings in, so that the package manager
 * can work it out somewhere else. Leave a part out and it works out something else than the real
 * install does later, without a word.
 */

/** Something about the project makes the check impossible. The message is written for the person. */
export class CannotCheck extends Error {}

export const LOCKFILES = { npm: ['npm-shrinkwrap.json', 'package-lock.json'], pnpm: ['pnpm-lock.yaml'] };
export const PUBLIC_REGISTRY = 'https://registry.npmjs.org/';
const MAX_FOLDERS = 50_000;
const SKIP = new Set(['node_modules', '.git']);
const DEPENDENCIES = ['dependencies', 'devDependencies', 'optionalDependencies'];
const PNPM_HOOKS = ['.pnpmfile.cjs', '.pnpmfile.mjs', 'pnpmfile.js'];
const OUTSIDE = /(?:^|\/)\.\.(?:\/|$)/;
/** Settings that run a program, or decide who answers when a package is requested or where it goes. */
const RISKY = new Set(['ca', 'cafile', 'cache', 'cache-dir', 'config-dependencies', 'git', 'global', 'global-pnpmfile', 'globalconfig', 'http-proxy', 'https-proxy', 'location', 'node-gyp', 'node-options', 'npm-path', 'pnpmfile', 'prefix', 'proxy', 'script-shell', 'shell', 'store-dir', 'strict-ssl', 'userconfig']);

/**
 * The folder an install in `cwd` belongs to, found the way npm does: the nearest one with a
 * package.json or node_modules. After it, every folder above that has workspaces and may include it.
 */
export function projectFolders(cwd) {
  const out = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const has = (name) => existsSync(path.join(dir, name));
    if (out.length === 0 ? has('package.json') || has('node_modules') : hasWorkspaces(dir)) out.push(dir);
    if (dir === path.dirname(dir)) break;
  }
  return out.length > 0 ? out : [path.resolve(cwd)];
}

function hasWorkspaces(dir) {
  if (existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return true;
  const file = path.join(dir, 'package.json');
  return existsSync(file) && Boolean(readJson(readFileSync(file, 'utf8'))?.workspaces);
}

/** Null when it is not valid. The package manager will say what is wrong with it. */
function readJson(text) {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

/**
 * @param {string} dest an empty folder
 * @param {{ pm: 'npm'|'pnpm', cwd: string, pkgs: string[], chosen: ReturnType<typeof chosenRegistries> }} options
 * @returns {Promise<{ folders: string[], copyOf: (dir: string) => string, registries: Map<string, string>, refused: Map<string, string> }>}
 *   `folders` as from projectFolders. `registries` are the ones the project's settings name, by
 *   scope ('' for all other packages), and `refused` those the person did not choose
 */
export async function copyProject(dest, { pm, cwd, pkgs, chosen }) {
  const folders = projectFolders(cwd);
  const files = new Map(); // full path -> contents, or null to copy it as it is
  const settings = { registries: new Map(), refused: new Map() };
  const add = async (dir, name) => {
    const file = path.join(dir, name);
    if (!existsSync(file)) return '';
    files.set(file, await readFile(file, 'utf8'));
    return files.get(file);
  };

  // From the top down, because the settings of an inner folder overrule those of an outer one.
  for (const dir of [...folders].reverse()) {
    const file = path.join(dir, '.npmrc');
    if (existsSync(file) && !(await isOwnSettings(file))) files.set(file, await readNpmrc(file, settings, chosen));
    if (pm === 'pnpm') await readPnpmSettings(dir, await add(dir, 'pnpm-workspace.yaml'), settings, chosen);
  }
  if (settings.refused.has('')) throw refusal('This project takes its packages', settings.refused.get(''));
  for (const dir of folders) for (const name of LOCKFILES[pm]) await add(dir, name);

  const manifests = new Set();
  // The list grows while it is read: a local package can have local packages of its own.
  const follow = async (dirs, required) => {
    for (const dir of dirs) {
      if (manifests.has(dir)) continue;
      manifests.add(dir);
      const doc = readJson(await add(dir, 'package.json'));
      if (required) checkWorkspaces(doc?.workspaces?.packages ?? doc?.workspaces);
      for (const spec of localPackages(doc)) {
        const target = path.resolve(dir, spec);
        const info = await stat(target).catch(() => null);
        if (required && !info) throw new CannotCheck(`This project uses a package from ${target}, which does not exist`);
        if (!required && path.parse(target).root !== path.parse(dir).root) continue;
        if (info?.isDirectory()) dirs.push(target);
        else if (info?.isFile()) files.set(target, null);
      }
    }
  };
  await follow([...folders], true);
  // Only the package manager knows which of these are workspaces. The rest can be examples or templates that
  // name things nobody has built yet. When it is a workspace that does, checkLinks notices or npm fails.
  if (folders.some(hasWorkspaces)) await follow(await foldersWithManifest(folders.at(-1)), false);

  // A scope that nothing here uses is no reason to stop, and neither are packages of the project itself.
  const ownNames = new Set([...manifests].map((dir) => readJson(files.get(path.join(dir, 'package.json')))?.name));
  const everything = [...files.values(), ...pkgs].join('\n');
  for (const [scope, url] of settings.refused) {
    const names = everything.split(`${scope}/`).slice(1).map((rest) => `${scope}/${/^[\w.-]*/.exec(rest)[0]}`);
    if (names.some((name) => !ownNames.has(name))) throw refusal(`This project takes the ${scope} packages`, url);
  }

  const base = commonFolder([...folders, ...manifests, ...[...files.keys()].map((f) => path.dirname(f))]);
  const copyOf = (p) => path.join(dest, path.relative(base, p));
  for (const [file, text] of files) {
    await mkdir(path.dirname(copyOf(file)), { recursive: true });
    if (text === null) await copyFile(file, copyOf(file));
    else await writeFile(copyOf(file), text, 'utf8');
  }
  // Without one, npm would look for a project in the folders above the copy.
  const own = path.join(copyOf(folders[0]), 'package.json');
  if (!existsSync(own)) {
    await mkdir(path.dirname(own), { recursive: true });
    await writeFile(own, `${JSON.stringify({ name: 'p0-resolve', version: '0.0.0' })}\n`, 'utf8');
  }
  return { folders, copyOf, registries: settings.registries, refused: settings.refused };
}

function commonFolder(dirs) {
  let base = dirs[0];
  for (const dir of dirs) {
    while (path.relative(base, dir).startsWith('..') || path.isAbsolute(path.relative(base, dir))) {
      if (base === path.dirname(base)) throw new CannotCheck(`This project uses packages from another drive (${dir}), which the check cannot copy`);
      base = path.dirname(base);
    }
  }
  return base;
}

const refusal = (what, url) => new CannotCheck(`${what} from ${url}, which is not the public npm registry and not in your own npm settings. The malware lists do not know what is served there. If you trust it, --allow-registry ${url} accepts it`);

/** Every folder with a package.json. The package manager decides which of them are workspaces. */
async function foldersWithManifest(root) {
  const out = [];
  let count = 0;
  const isIn = (inner, outer) => !path.relative(outer, inner).startsWith('..') && !path.isAbsolute(path.relative(outer, inner));
  /** `left` are the real folders that links on the way here were in. */
  async function walk(dir, real, left = []) {
    if ((count += 1) > MAX_FOLDERS) throw new CannotCheck(`This project has more than ${MAX_FOLDERS} folders, too many to look for workspaces in`);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    if (entries.some((e) => e.name === 'package.json' && !e.isDirectory())) out.push(dir);
    for (const e of entries) {
      if (SKIP.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full, path.join(real, e.name), left);
      else if (e.isSymbolicLink() && (await stat(full).then((s) => s.isDirectory(), () => false))) {
        const target = await realPath(full);
        // A link back to a folder on the way here would go round for ever.
        if (![...left, real].some((p) => isIn(p, target))) await walk(full, target, [...left, real]);
      }
    }
  }
  await walk(root, await realPath(root));
  return out;
}

/** The folders and files on this machine that a package.json has as dependencies. */
function localPackages(doc) {
  return DEPENDENCIES.flatMap((key) => Object.values(doc?.[key] ?? {}))
    .filter((spec) => typeof spec === 'string' && /^(?:(?:file|link):|\.{1,2}(?:[\\/]|$)|[\\/]|[a-z]:[\\/])/i.test(spec))
    .map((spec) => spec.replace(/^(?:file|link):(?:\/\/(?=\/))?/i, ''));
}

function checkWorkspaces(patterns) {
  if ([patterns ?? []].flat().some((p) => OUTSIDE.test(String(p)))) throw new CannotCheck('This project has workspaces outside its own folder, so the check would miss what those need');
}

// ---------- settings ----------

/** In the home folder, the project's settings are the person's own. */
async function isOwnSettings(file) {
  const own = process.env.NPM_CONFIG_USERCONFIG ?? process.env.npm_config_userconfig ?? path.join(homedir(), '.npmrc');
  return (await realPath(file)) === (await realPath(own));
}

const risky = (file, key) => new CannotCheck(`${file} sets "${key}", which can run a program or change what is downloaded. If you need it, move it to your own settings`);

/**
 * A project's .npmrc, without what a stranger's project should not decide. Login keys only stay for
 * a registry the person chose, because a project can fill them from your environment.
 */
async function readNpmrc(file, settings, chosen) {
  const lines = [];
  for (const line of (await readFile(file, 'utf8')).split(/[\r\n]+/)) {
    if (/^\s*(?:[;#]|$)/.test(line)) continue;
    const eq = line.indexOf('=');
    const key = (eq === -1 ? line : line.slice(0, eq)).trim().replace(/\[\]$/, '');
    const value = eq === -1 ? 'true' : line.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, '$2');
    if (!/^[@\w./:+~%-]+$/.test(key)) throw new CannotCheck(`patient-zero cannot tell what "${key.slice(0, 60)}" in ${file} does`);
    if (RISKY.has(key)) throw risky(file, key);
    const scope = /^(?:(@[^:/]+):)?registry$/.exec(key);
    if (scope && !(await addRegistry(scope[1] ?? '', value, settings, chosen))) continue;
    if (key.startsWith('//') && !(await chosen.knowsHost(`https:${key}`))) continue;
    lines.push(line);
  }
  return `${lines.join('\n')}\n`;
}

/** pnpm can run code of the project, or of a package it names, to change what gets installed. */
async function readPnpmSettings(dir, text, settings, chosen) {
  const hook = PNPM_HOOKS.find((name) => existsSync(path.join(dir, name)));
  if (hook) throw new CannotCheck(`This project has a ${hook}, which is code that can change what pnpm installs. The check does not run it, so it cannot tell what you would get`);
  const doc = parseYaml(text) ?? {};
  for (const key of Object.keys(doc)) if (RISKY.has(key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`))) throw risky('pnpm-workspace.yaml', key);
  checkWorkspaces(doc.packages);
  if (doc.registry) await addRegistry('', String(doc.registry), settings, chosen);
  for (const [scope, url] of Object.entries(doc.registries ?? {})) await addRegistry(scope === 'default' ? '' : scope, String(url), settings, chosen);
}

async function addRegistry(scope, text, { registries, refused }, chosen) {
  const url = text.replace(/\$\{([^${}?]+)\??\}/g, (all, name) => process.env[name] ?? all);
  const allowed = await chosen.isAllowed(url);
  if (allowed) registries.set(scope, url);
  else refused.set(scope, text);
  return allowed;
}

/**
 * The registries a person chose: the public one, those named on the command line, and those in their
 * own settings. `listSettings` asks the package manager for the last, outside any project. That takes
 * a second or so, and most installs never need it.
 *
 * @param {{ allowed?: string[], listSettings: () => Promise<Object> }} options
 */
export function chosenRegistries({ allowed = [], listSettings }) {
  const named = allowed.map((url) => {
    if (!parseUrl(url)?.host) throw new CannotCheck(`"${url}" is not the address of a registry`);
    return url;
  });
  let own;
  const settings = () => (own ??= listSettings().then(registriesIn, () => new Map()));
  const all = async () => [...named, ...(await settings()).values()];
  const isPublic = (address) => /^https?:\/\/registry\.(?:npmjs\.org|yarnpkg\.com)(?:\/|$)/.test(address);
  const sameHost = (a, b) => parseUrl(a)?.host !== undefined && parseUrl(a).host === parseUrl(b)?.host;
  const below = (registry, address) => sameHost(registry, address) && `${parseUrl(address).pathname}/`.startsWith(parseUrl(registry).pathname.replace(/\/*$/, '/'));

  const isAllowed = async (address) => isPublic(address) || named.some((r) => below(r, address)) || (await all()).some((r) => below(r, address));
  /** Where a package with this name comes from, given what the project adds to the person's settings. */
  const registryFor = async (name, project) => {
    const scope = name.startsWith('@') ? name.split('/')[0] : '';
    return project.get(scope) ?? (await settings()).get(scope) ?? project.get('') ?? (await settings()).get('') ?? PUBLIC_REGISTRY;
  };
  return {
    isPublic,
    /** Is this registry, or an address below one, something the person chose? */
    isAllowed,
    /** Is a login for this address one for a registry the person chose? The two can differ in how far their paths go. */
    knowsHost: async (address) => sameHost(PUBLIC_REGISTRY, address) || (await all()).some((r) => sameHost(r, address)),
    registryFor,
    /** Some registries keep the files at another path than the one that is in the settings. */
    serves: async ({ name, address }, project) => (await isAllowed(address)) || sameHost(await registryFor(name, project), address),
  };
}

function parseUrl(text) {
  try {
    return new URL(/^[a-z][\w+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
}

/** The registries in the answer to `config list`, by scope, with '' for all other packages. */
export function registriesIn(settings) {
  const out = new Map();
  const add = (key, value) => {
    const scope = /^(?:(@[^:/]+):)?registry$/.exec(key);
    if (scope && typeof value === 'string') out.set(scope[1] ?? '', value);
  };
  for (const [key, value] of Object.entries(settings)) add(key, value);
  for (const [scope, url] of Object.entries(settings.registries ?? {})) add(scope === 'default' ? 'registry' : `${scope}:registry`, url);
  return out;
}
