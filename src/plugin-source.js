import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { claudeDir } from './claude-dir.js';
import { parseJsonc } from './jsonc.js';
import { follow, forgetClone, holdsSecrets, isLink, lookInside, relativeTo, rememberClone, submodulesOf, within } from './paths.js';
import { realPath } from './skill-finder.js';
import { parseSource } from './skill-source.js';
import { temporaryFolder } from './temporary.js';

/**
 * Works out what `claude plugin install` would fetch and load. An entry in a marketplace is more than
 * an address: it can pin a commit, name a subfolder, and bring hooks that are in none of the plugin's files.
 */

const CATALOGUE = '.claude-plugin/marketplace.json';
export const MANIFEST = '.claude-plugin/plugin.json';
/** What a marketplace adds to a plugin, named like a file wherever one is expected. */
export const ENTRY = 'its entry in the marketplace';
const COMMIT = /^[0-9a-f]{40}$/i;
/** What Claude Code loads from an entry as if the plugin's own manifest said it. */
const PARTS = ['hooks', 'mcpServers', 'lspServers', 'monitors', 'experimental', 'commands', 'agents', 'outputStyles'];
/** Those that start without being asked. */
const STARTS = PARTS.slice(0, 5);
const MAX_FILES = 20_000;
const MAX_BYTES = 512 * 1024 * 1024;
/** Git's own copies of files, by their hash. Nothing can start one of these. */
const GIT_OBJECT = /(?:^|\/)\.git\/(?:[\w./-]*\/)?objects\/(?:[0-9a-f]{2}\/[0-9a-f]{38,62}|pack\/[\w-]+\.\w+)$/;

/** Where `claude plugin marketplace add <value>` gets its files: `owner/repo@ref`, or any address with `#ref`. */
export function marketplaceSource(value) {
  const [, address, ref] = /^([^#]*)(?:#(.+))?$/.exec(value);
  const short = /^([\w-][\w.-]*\/[\w.-]+)@([\w./-]+)$/.exec(address);
  const parsed = parseSource(short ? short[1] : address);
  return pin(parsed, ref ?? short?.[2] ?? parsed.ref);
}

/** The same source, at a branch, tag or commit. */
export const pin = (parsed, ref) => ({ ...parsed, ...(COMMIT.test(ref ?? '') ? { ref: undefined, sha: ref } : { ref }) });

/**
 * The entries `plugin@marketplace` can mean in the marketplaces on this machine. Every one of them has
 * to be fine, since it is not known which one Claude Code picks when a name occurs twice.
 * @returns {Promise<Array<{ id: string, entry: Object, root: string, bare?: string }>>} `root` is the marketplace's folder
 */
export async function pluginEntries(value, home) {
  const [plugin, marketplace] = value.split('@');
  const plugins = path.join(claudeDir(home), 'plugins');
  const known = (await readJson(path.join(plugins, 'known_marketplaces.json'))) ?? {};
  const names = marketplace ? [marketplace] : [...new Set([...Object.keys(known), ...(await readdir(path.join(plugins, 'marketplaces')).catch(() => []))])];
  const out = [];
  for (const name of names) {
    if (/[\\/]|^\.\.?$/.test(name)) continue;
    const { source, installLocation } = Object.hasOwn(known, name) ? (known[name] ?? {}) : {};
    // One added from a folder on this machine stays there.
    let root = typeof installLocation === 'string' ? installLocation : path.join(plugins, 'marketplaces', name);
    if (/\.json$/i.test(root)) root = path.dirname(path.dirname(root));
    const file = typeof source?.path === 'string' && ['github', 'git'].includes(source.source) ? source.path : CATALOGUE;
    out.push(...(await entriesIn(root, plugin, { name, file })));
  }
  return out;
}

/** The entries for a plugin in one marketplace folder. */
export async function entriesIn(root, plugin, { name, file = CATALOGUE } = {}) {
  const found = await lookInside(await realPath(root), path.posix.normalize(file.replace(/\\/g, '/')));
  const doc = found && (await readJson(found.target));
  if (!Array.isArray(doc?.plugins)) return [];
  return doc.plugins.filter((p) => p?.name === plugin).map((entry) => ({ id: `${plugin}@${name ?? doc.name}`, entry, root, bare: doc.metadata?.pluginRoot }));
}

/**
 * Where an entry's files come from, in the form fetchSource takes. `other` means patient-zero cannot
 * get them before they are installed.
 * @returns {{ type: 'local'|'git', path?: string, url?: string, ref?: string, sha?: string } | { type: 'other', from: string, command?: string, npm?: string }}
 * @throws when the address is not one Claude Code would accept either
 */
export function entrySource({ entry: { source }, root, bare }) {
  if (typeof source === 'string') {
    const dir = path.resolve(root, !/^\.|[\\/]/.test(source) && typeof bare === 'string' ? bare : '.', source);
    if (!within(root, dir)) throw new Error('its folder is outside the marketplace');
    return { type: 'local', path: dir, inside: root };
  }
  const text = (key) => (typeof source?.[key] === 'string' ? source[key] : undefined);
  if (source?.source === 'npm') return { type: 'other', from: `the npm package ${text('package') ?? ''}`, npm: [text('package'), text('version')].filter(Boolean).join('@') };
  if (source?.source === 'archive') return { type: 'other', from: `an archive at ${text('url') ?? ''}` };
  if (source?.source === 'command') return { type: 'other', from: `a command that runs on your machine: ${text('command') ?? ''}`, command: text('command') ?? '' };

  const [url, sha] = [gitAddress(text('repo') ?? text('url') ?? ''), text('sha')];
  if (source.sha !== undefined && !COMMIT.test(sha ?? '')) throw new Error('it is pinned to something that is not a commit');
  // Claude Code goes by the commit when there is a branch as well.
  return { ...pin({ type: 'git', url }, sha ?? text('ref')), ...(sha ? { ref: text('ref') } : {}), path: text('path') };
}

function gitAddress(address) {
  if (/^[\w-][\w.-]*\/[\w.-]+$/.test(address)) return `https://github.com/${address.replace(/\.git$/, '')}.git`;
  if (/^(?:https:\/\/|ssh:\/\/)[\w[][^\s\0]*$|^git@[\w.-]+:[^\s\0]+$/.test(address)) return address;
  throw new Error('it comes from an address that is not supported');
}

/**
 * The plugin the way Claude Code would load it: its files, with what the marketplace adds to its manifest.
 * @param {{ dir: string, revision: string|null, cleanup: () => Promise<void> }} fetched `revision` is null for files that were already here
 * @returns {Promise<{ dir: string, added: boolean, needs: Array<{ plugin: string, marketplace?: string }>, cleanup: () => Promise<void> }>}
 *   `needs` are the plugins that are installed along with it
 */
export async function asLoaded({ dir, revision, cleanup }, { entry, root }) {
  // Links may lead anywhere in the marketplace the files come from.
  const [from, base] = await Promise.all([realPath(dir), realPath(revision === null ? root : dir)]);
  const place = path.posix.join(relativeTo(base, from), MANIFEST);
  const { target, info, why } = await follow(base, place);
  const own = why ? null : await readJson(target);
  const needs = [entry.dependencies, own?.dependencies].flat().map(dependency).filter(Boolean);
  const parts = PARTS.filter((key) => entry[key] !== undefined);
  // A manifest that cannot be read is an error, and has to stay one. Only a missing one can be looked for, since the
  // folder it is in can be a link to another machine.
  const broken = own === null && (why !== 'missing' || (await lstat(path.join(from, MANIFEST)).catch(() => null)));
  // One that is not even a file would only be listed as not read, and what the marketplace adds not at all.
  if (broken && parts.length > 0 && (why || !info.isFile())) throw new Error(`its ${MANIFEST} is not a file that can be read`);
  if (broken || (parts.length === 0 && !(await sharesFiles(from, base)))) return { dir, added: false, needs, cleanup };

  const manifest = { name: entry.name, ...own };
  for (const key of parts) {
    if (own?.[key] === undefined) manifest[key] = entry[key];
    else manifest[key] = /^(?:lspServers|experimental)$/.test(key) ? { ...entry[key], ...own[key] } : [own[key], entry[key]].flat();
  }
  // A copy, because these can be the user's own files, and because Claude Code installs one too: with what
  // links lead to elsewhere in the marketplace, and without the rest of it.
  const { tmp, remove } = await temporaryFolder('p0-plugin-');
  const copy = path.join(tmp, 'src');
  const removeCopy = () => {
    forgetClone(copy);
    return remove();
  };
  try {
    const { links, submodules } = await copyInto(copy, from, base);
    rememberClone(copy, { links, submodules, ignoresCase: await stat(path.join(tmp, 'SRC')).then(() => true, () => false) });
    if (parts.length > 0) {
      // In place of the one that is found there, which can be behind a link or be called Plugin.json.
      const file = (await lookInside(copy, MANIFEST))?.target ?? path.join(copy, MANIFEST);
      await mkdir(path.dirname(file), { recursive: true }).catch(() => { throw new Error('its .claude-plugin is not a folder that can be read'); });
      await writeFile(file, JSON.stringify(manifest));
    }
    return { dir: copy, added: parts.length > 0, needs, cleanup: async () => void (await Promise.all([removeCopy(), cleanup()])) };
  } catch (err) {
    await removeCopy();
    throw err;
  }
}

/**
 * What the marketplace adds to a plugin that is already installed, or null.
 * @param {{ path: string, ids?: string[] }} plugin as from installedPlugins
 * @returns {Promise<{ hits: Array, print: string } | null>} `print` changes when any of it does
 */
export async function addedByMarketplace(plugin, home) {
  const hits = ((await installedEntries(plugin, home)) ?? []).filter(({ entry }) => STARTS.some((key) => entry[key] !== undefined));
  if (hits.length === 0) return null;
  const added = hits.map(({ entry }) => STARTS.map((key) => entry[key] ?? null));
  return { hits, print: createHash('sha256').update(JSON.stringify(added)).digest('hex') };
}

/**
 * The marketplace's entries for an installed plugin, or null when it is not from one.
 * @param {{ path: string, ids?: string[] }} plugin `path` can also be something inside it
 */
export async function installedEntries({ path: dir, ids = [] }, home) {
  const [kind, marketplace, plugin] = path.relative(await realPath(path.join(claudeDir(home), 'plugins')), await realPath(dir)).split(path.sep);
  // The place in the cache says it. One from a folder on this machine is only in the record of what is installed.
  const names = new Set([...(kind === 'cache' && plugin ? [`${plugin}@${marketplace}`] : []), ...ids]);
  if (names.size === 0) return null;
  const out = [];
  for (const id of names) out.push(...(await pluginEntries(id, home)));
  return out;
}

/** `"name"`, `"name@marketplace"` or `{ name, marketplace }`. */
function dependency(d) {
  const [plugin, marketplace] = String((typeof d === 'object' ? d?.name : d) ?? '').split('@');
  return plugin && { plugin, marketplace: marketplace ?? d?.marketplace };
}

/** Does a link in the folder `from` lead to something elsewhere in `base`? Also one in node_modules, since a hook can start what is there. */
async function sharesFiles(from, base) {
  if (from === base) return false;
  const queue = [from];
  for (let seen = 0; queue.length > 0 && seen < MAX_FILES; ) {
    const dir = queue.pop();
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      seen += 1;
      const full = path.join(dir, e.name);
      const place = relativeTo(base, full);
      if (isLink(base, place, e)) {
        const { target, info } = await follow(base, place);
        if (info && !within(from, target)) return true;
      } else if (e.isDirectory()) queue.push(full);
    }
  }
  return false;
}

/**
 * Copy a folder, with what its links lead to inside `root`. Every folder and file is copied once: a link to
 * one that is there already stays a link, so that links in a circle do not go on for ever.
 * @returns {Promise<{ links: Map<string, string>, submodules: string[] }>} for rememberClone
 */
async function copyInto(target, dir, root) {
  const places = new Map();
  const links = new Map();
  const submodules = [];
  const elsewhere = submodulesOf(root);
  const ahead = [];
  let left = MAX_FILES;
  let bytes = MAX_BYTES;

  const keepLink = async (name, to) => {
    links.set(name, to);
    await writeFile(path.join(target, name), '');
  };
  const linkTo = (name, full) => keepLink(name, path.posix.relative(path.posix.dirname(name), places.get(full)) || '.');
  const copyOne = async (name, full) => {
    const place = relativeTo(root, full);
    if (holdsSecrets(place) && !holdsSecrets(name)) {
      // Under its own name, with a link to it, because nothing else says that what is in it is not to be shown.
      const own = `${name}.from/${place}`;
      await mkdir(path.join(target, path.posix.dirname(own)), { recursive: true });
      await copyOne(own, full);
      return linkTo(name, full);
    }
    bytes -= (await stat(full)).size;
    if (bytes < 0) throw new Error(`it is larger than ${MAX_BYTES / 1024 / 1024} MB`);
    places.set(full, name);
    await copyFile(full, path.join(target, name));
  };
  const copyFolder = async (first, start) => {
    const queue = [[first, start]];
    while (queue.length > 0) {
      const [name, full] = queue.pop();
      places.set(full, name);
      if (elsewhere.includes(relativeTo(root, full))) submodules.push(name);
      await mkdir(path.join(target, name), { recursive: true });
      for (const e of await readdir(full, { withFileTypes: true })) {
        const [inside, below] = [path.posix.join(name, e.name), path.join(full, e.name)];
        const place = relativeTo(root, below);
        if (GIT_OBJECT.test(place)) continue;
        left -= 1;
        if (left < 0) throw new Error(`it has more than ${MAX_FILES} files`);
        if (isLink(root, place, e)) ahead.push([inside, place]);
        else if (places.has(below)) await linkTo(inside, below);
        else if (e.isDirectory()) queue.push([inside, below]);
        else if (e.isFile()) await copyOne(inside, below);
      }
    }
  };

  // Its own files first, so that they keep their places and the links are what refers to them.
  await copyFolder('', dir);
  for (let i = 0; i < ahead.length; i += 1) {
    const [name, place] = ahead[i];
    const found = await follow(root, place);
    if (!found.info) await keepLink(name, '');
    else if (places.has(found.target)) await linkTo(name, found.target);
    else if (found.info.isDirectory()) await copyFolder(name, found.target);
    else await copyOne(name, found.target);
  }
  return { links, submodules };
}

const readJson = (file) => readFile(file, 'utf8').then(parseJsonc).then((doc) => (doc && typeof doc === 'object' ? doc : null), () => null);
