import { homedir } from 'node:os';
import path from 'node:path';
import { serverHost } from './launchers.js';
import { diskNear } from './server-code.js';
import { elsewhere, realPath } from './skill-finder.js';

/**
 * Which registry npx, uvx and the like ask, as far as the server's own environment and the files of the
 * project decide it. What the person set up for all projects is their own choice and is left out.
 */

const UV_INDEXES = ['UV_DEFAULT_INDEX', 'UV_INDEX_URL', 'UV_INDEX', 'UV_EXTRA_INDEX_URL', 'UV_FIND_LINKS'];
const PIP_INDEXES = ['PIP_INDEX_URL', 'PIP_EXTRA_INDEX_URL', 'PIP_FIND_LINKS'];
/** The same settings in the command itself: `npm_config_registry=... npx`, `npx --userconfig own.rc`, `uvx --config-file my.toml`. */
const IN_COMMAND = /(?:^|[\s"'`;&|(])(?:((?:npm_config_|UV_|PIP_)[^\s=;&|"']{1,100})=|--(userconfig|globalconfig|config-file|@[^\s:=]{1,100}:registry)[ =])["']?([^\s"'`;&|<>()]{1,1000})/gi;
/** Folders the command changes to, where other settings can be. */
const FOLDER = /(?:^|[\s"'`;&|(])(?:cd|pushd|--(?:prefix|cwd|dir|directory|project)|-C)[ =]["']?([^\s"'`;&|<>()]{1,300})/g;
const MAX_FOLDERS = 20;

/**
 * Adds to each package the `server` it comes from, when that is not the public registry, and `copy` when
 * the project has one of its own that can run instead.
 * @param {Array<Object>} packages from `packagesOf`
 * @param {{ env?: Object, cwd?: string, bases?: string[], home?: string }} [server] `bases` are the folders it can be started from
 * @param {string} [line] the commands that name the packages
 */
export async function withRegistry(packages, { env: given, cwd = '.', bases = [], home = homedir() } = {}, line = '') {
  const last = packages.findLast((pkg) => !pkg.address && !pkg.unclear);
  if (!last) return packages.map(({ tool, ...pkg }) => pkg);
  // What stands behind the package is for the package.
  const before = line.slice(0, line.lastIndexOf(last.name));
  const env = { ...given, ...Object.fromEntries([...before.matchAll(IN_COMMAND)].map(([, name, option, value]) => [name ?? (/^config-file$/i.test(option) ? 'UV_CONFIG_FILE' : `npm_config_${option}`), value])) };
  const moves = [...before.matchAll(FOLDER)].slice(0, MAX_FOLDERS).map((m) => m[1].replace(/\\/g, '/'));
  const disk = diskNear(bases);
  // Even to look for a file on another machine would tell it who is asking.
  const places = [...new Set(bases.flatMap((base) => [...moves, '.'].map((to) => path.resolve(base, cwd, to)).filter((dir) => !elsewhere(dir, base))))];
  const fill = (text, values) => String(text).replace(/\$\{([^${}?:]+)\??(?::-([^{}]*))?\}/g, (all, name, other) => values[name] ?? other ?? all);
  /** What the person's own variables hold can be a secret. It decides, but is not shown. */
  const hostOf = (address, ecosystem) => serverHost(fill(address, { ...process.env, ...env }), ecosystem) && (serverHost(fill(address, env), ecosystem) ?? String(address));
  let npm;
  const out = [];
  for (const { tool, ...pkg } of packages) {
    if (pkg.address || pkg.unclear) out.push(pkg);
    else if (pkg.ecosystem === 'npm') {
      npm ??= await npmSettings(env, places, home, disk);
      // The registry of a scope comes before the one for everything else, even before the one in the command.
      const scoped = npm.settings.get(`${pkg.name.split('/')[0]}:registry`);
      const address = scoped ?? (pkg.server === undefined ? npm.settings.get('registry') : undefined);
      const server = address === undefined ? pkg.server : hostOf(address, 'npm');
      const copy = tool === 'npx' && (await firstOf(npm.folders, (dir) => disk.isFolder(path.join(dir, 'node_modules', pkg.name))));
      out.push({ ...pkg, server: server ?? undefined, ...(copy ? { copy: true } : {}) });
    } else out.push({ ...pkg, server: pkg.server ?? (await pythonAddresses(tool, env, places, disk)).map((a) => hostOf(a, 'pypi')).find(Boolean) });
  }
  return out;
}

async function firstOf(list, test) {
  for (const item of list) if (await test(item)) return item;
  return undefined;
}

/** The environment comes before the project, and that before other files. In each, the last value counts. */
async function npmSettings(env, places, home, disk) {
  const { projectFolders } = await import('./scanners/project-copy.js');
  const settings = new Map();
  const add = (entries) => {
    for (const [key, value] of new Map(entries)) if (value !== '' && !settings.has(key)) settings.set(key, value);
  };
  add(Object.entries(env).filter(([key]) => /^npm_config_/i.test(key)).map(([key, value]) => [key.slice(11).toLowerCase().replaceAll('_', '-'), String(value)]));
  const folders = [...new Set(places.flatMap(projectFolders))];
  const own = await realPath(path.join(home, '.npmrc'));
  const files = folders.map((dir) => path.join(dir, '.npmrc'));
  for (const key of ['userconfig', 'globalconfig']) if (settings.has(key)) files.push(...places.map((dir) => path.resolve(dir, settings.get(key))));
  for (const file of files) {
    const text = await disk.read(file);
    if (text === '' || (await realPath(file)) === own) continue;
    const lines = text.split(/[\r\n]+/).map((line) => /^\s*(["']?)((?:@[^:=\s]+:)?registry)\1\s*=(.*)$/.exec(line));
    add(lines.filter(Boolean).map(([, , key, value]) => [key, value.trim().replace(/^(["'])(.*)\1$/, '$2')]));
  }
  return { settings, folders };
}

/** Every index a Python tool would look in. The package can come from any of them. */
async function pythonAddresses(tool, env, places, disk) {
  const names = tool === 'pipx' ? PIP_INDEXES : UV_INDEXES;
  const out = names.flatMap((name) => String(env[name] ?? '').split(/[\s,]+/).filter(Boolean));
  if (tool === 'pipx') return out;
  const files = env.UV_CONFIG_FILE ? places.map((dir) => path.resolve(dir, String(env.UV_CONFIG_FILE))) : [];
  // What uvx runs is no part of the project, and it leaves the project's settings alone.
  if (files.length === 0 && tool === 'uv run') for (const place of places) files.push(...above(place).flatMap((dir) => ['uv.toml', 'pyproject.toml'].map((name) => path.join(dir, name))));
  for (const file of files) {
    const text = await disk.read(file);
    if (!/index|find-links/.test(text)) continue;
    const doc = await import('smol-toml').then((toml) => toml.parse(text)).catch(() => null);
    const settings = path.basename(file) === 'pyproject.toml' ? doc?.tool?.uv : doc;
    if (!settings) continue; // uv itself stops at a file it cannot read
    const indexes = [settings.index ?? []].flat().filter((index) => !index?.explicit).map((index) => index?.url);
    out.push(...[indexes, settings['index-url'], settings['extra-index-url'], settings['find-links']].flat().filter((a) => typeof a === 'string'));
    break;
  }
  return out;
}

function above(dir) {
  const out = [dir];
  while (path.dirname(out.at(-1)) !== out.at(-1)) out.push(path.dirname(out.at(-1)));
  return out;
}
