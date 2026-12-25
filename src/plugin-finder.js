import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { claudeDir } from './claude-dir.js';
import { parseJsonc } from './jsonc.js';
import { projectFolder, realPath } from './skill-finder.js';

/**
 * Finds the plugins Claude Code would load. Besides ~/.claude/plugins that is any folder with a
 * manifest in a skills folder, where nothing was installed and nobody was asked.
 */

/**
 * @param {string} home
 * @param {{ cwd?: string, sessionId?: string, env?: Object, claude?: string }} [where] `cwd` adds the project's own
 *   skills folders; `sessionId` adds the mods Claude wrote in that session, or in any with "*"; `env`
 *   is searched for plugin folders like the user's settings are; `claude` is the folder with those settings
 * @returns {Promise<Array<{ name: string, path: string, ids: string[] }>>} real paths, each once. `ids` are what the
 *   record of installed plugins calls it, as `plugin@marketplace`; several entries can share one folder
 */
export async function installedPlugins(home, { cwd, sessionId, env = {}, claude = claudeDir(home) } = {}) {
  const found = new Map();
  const add = async (dir, name, id) => {
    if (!(await isFolder(dir))) return;
    const real = await realPath(dir);
    if (!found.has(real)) found.set(real, { name: (await manifestName(real)) ?? name ?? path.basename(real), path: real, ids: [] });
    if (id && !found.get(real).ids.includes(id)) found.get(real).ids.push(id);
  };
  /** Folders of plugins: each child with a manifest is one. Links count, since installers link skills between agents. */
  const addChildren = async (dir) => {
    for (const name of await folders(dir)) if (await hasManifest(path.join(dir, name))) await add(path.join(dir, name));
  };

  const root = path.join(claude, 'plugins');
  const local = await localMarketplaces(root);
  async function walk(dir, level) {
    if (await hasManifest(dir)) return add(dir);
    if (level >= 5) return;
    // The marketplaces folder only lists what is available.
    const names = (await folders(dir, false)).filter((n) => n !== 'node_modules' && n !== '.git' && !(level === 0 && n === 'marketplaces'));
    await Promise.all(names.filter((n) => !(path.basename(dir) === 'cache' && local.has(n))).map((n) => walk(path.join(dir, n), level + 1)));
  }
  await walk(root, 0);
  for (const { name, dir, id } of await recorded(root, local)) await add(dir, name, id);

  for (const dir of new Set([claude, ...(cwd ? await upToProject(cwd) : []).map((d) => path.join(d, '.claude'))])) await addChildren(path.join(dir, 'skills'));
  // Mods Claude writes for a session load again when that session is resumed.
  const devMods = path.join(claude, 'dev-mods');
  for (const id of await folders(devMods)) if (sessionId === '*' || sessionId === id) await addChildren(path.join(devMods, id));

  const settings = await readJson(path.join(claude, 'settings.json'));
  const listed = [env.CLAUDE_CODE_PLUGIN_DIRS, settings.env?.CLAUDE_CODE_PLUGIN_DIRS].filter((v) => typeof v === 'string');
  for (const entry of new Set(listed.flatMap((v) => v.split(path.delimiter)).filter(Boolean))) {
    const dir = entry.replace(/^~(?=[\\/]|$)/, () => home);
    // One plugin, which needs no manifest here, or a folder of them.
    if ((await hasManifest(dir)) || (await isFolder(path.join(dir, 'hooks')))) await add(dir);
    else await addChildren(dir);
  }
  return [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Marketplaces that are a folder on this machine. Claude Code runs their plugins from that folder,
 * so the copy it keeps in its cache can differ from what really runs.
 */
async function localMarketplaces(root) {
  const known = await readJson(path.join(root, 'known_marketplaces.json'));
  return new Map(Object.entries(known).filter(([, m]) => ['directory', 'file'].includes(m?.source?.source) && typeof m.installLocation === 'string').map(([name, m]) => [name, m.installLocation]));
}

/** What the record of installed plugins says, which also covers plugins without a manifest. */
async function recorded(root, local) {
  const { plugins } = await readJson(path.join(root, 'installed_plugins.json'));
  const out = [];
  for (const [id, installs] of Object.entries(plugins ?? {})) {
    const [name, marketplace] = id.split('@');
    for (const install of [installs].flat()) {
      const source = install?.entryDeclarations?.relativeSource;
      const inPlace = local.has(marketplace) && typeof source === 'string' ? path.resolve(local.get(marketplace), source) : null;
      const dir = inPlace && (await isFolder(inPlace)) ? inPlace : install?.installPath;
      if (typeof dir === 'string') out.push({ name, dir, id, marketplace, inPlace: dir === inPlace });
    }
  }
  return out;
}

/**
 * Installed plugins with this name that run from a marketplace in a folder on this machine, and not from the
 * copy in the cache.
 * @returns {Promise<Array<{ dir: string, copies: string }>>} `copies` is where the cache keeps those that do not run
 */
export async function runInPlace(name, home) {
  const root = path.join(claudeDir(home), 'plugins');
  const found = (await recorded(root, await localMarketplaces(root))).filter((p) => p.inPlace && p.name === name);
  return found.map(({ dir, marketplace }) => ({ dir, copies: path.join(root, 'cache', marketplace, name) }));
}

/** The folder of the session and those above it, up to the one of the project. */
async function upToProject(cwd) {
  const top = await projectFolder(cwd);
  const out = [cwd];
  while (out.at(-1) !== top) out.push(path.dirname(out.at(-1)));
  return out;
}

const readJson = (file) => readFile(file, 'utf8').then(parseJsonc).then((doc) => (doc && typeof doc === 'object' ? doc : {}), () => ({}));
const isFolder = (dir) => stat(dir).then((s) => s.isDirectory(), () => false);
const hasManifest = (dir) => stat(path.join(dir, '.claude-plugin/plugin.json')).then((s) => s.isFile(), () => false);
const manifestName = async (dir) => {
  const { name } = await readJson(path.join(dir, '.claude-plugin/plugin.json'));
  return typeof name === 'string' && name ? name : null;
};
async function folders(dir, links = true) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory() || (links && e.isSymbolicLink())).map((e) => e.name);
}
