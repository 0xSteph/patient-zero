import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { serverHost } from './launchers.js';
import { realPath } from './skill-finder.js';

/**
 * Which registry npx, uvx and the like ask, as far as the server's own environment and the files of the
 * project decide it. What the person set up for all projects is their own choice and is left out.
 */

const UV_INDEXES = ['UV_DEFAULT_INDEX', 'UV_INDEX_URL', 'UV_INDEX', 'UV_EXTRA_INDEX_URL', 'UV_FIND_LINKS'];
const PIP_INDEXES = ['PIP_INDEX_URL', 'PIP_EXTRA_INDEX_URL', 'PIP_FIND_LINKS'];

/**
 * Adds to each package the `server` it comes from, when that is not the public registry, and `copy` when
 * the project has one of its own that can run instead.
 * @param {Array<Object>} packages from `packagesOf`
 * @param {{ env?: Object, cwd?: string, bases?: string[], home?: string }} [server] `bases` are the folders it can be started from
 */
export async function withRegistry(packages, { env = {}, cwd = '.', bases = [], home = homedir() } = {}) {
  if (!packages.some((pkg) => !pkg.address && !pkg.unclear)) return packages.map(({ tool, ...pkg }) => pkg);
  const places = [...new Set(bases.map((base) => path.resolve(base, cwd)))];
  const fill = (text) => String(text).replace(/\$\{([^${}?:]+)\??(?::-([^{}]*))?\}/g, (all, name, other) => env[name] ?? process.env[name] ?? other ?? all);
  let npm;
  const out = [];
  for (const { tool, ...pkg } of packages) {
    if (pkg.address || pkg.unclear) out.push(pkg);
    else if (pkg.ecosystem === 'npm') {
      npm ??= await npmSettings(env, places, home);
      // The registry of a scope comes before the one for everything else, even before the one in the command.
      const scoped = npm.settings.get(`${pkg.name.split('/')[0]}:registry`);
      const address = scoped ?? (pkg.server === undefined ? npm.settings.get('registry') : undefined);
      const server = address === undefined ? pkg.server : serverHost(fill(address), 'npm');
      const copy = tool === 'npx' && (await firstOf(npm.folders, (dir) => isThere(path.join(dir, 'node_modules', pkg.name))));
      out.push({ ...pkg, server: server ?? undefined, ...(copy ? { copy: true } : {}) });
    } else out.push({ ...pkg, server: pkg.server ?? (await pythonAddresses(tool, env, places)).map((a) => serverHost(fill(a), 'pypi')).find(Boolean) });
  }
  return out;
}

const isThere = (file) => stat(file).then(() => true, () => false);
const read = (file) => readFile(file, 'utf8').catch(() => '');

async function firstOf(list, test) {
  for (const item of list) if (await test(item)) return item;
  return undefined;
}

/** The environment comes before the project, and that before other files. In each, the last value counts. */
async function npmSettings(env, places, home) {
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
    if ((await realPath(file)) === own) continue;
    const lines = (await read(file)).split(/[\r\n]+/).map((line) => /^\s*(["']?)((?:@[^:=\s]+:)?registry)\1\s*=(.*)$/.exec(line));
    add(lines.filter(Boolean).map(([, , key, value]) => [key, value.trim().replace(/^(["'])(.*)\1$/, '$2')]));
  }
  return { settings, folders };
}

/** Every index a Python tool would look in. The package can come from any of them. */
async function pythonAddresses(tool, env, places) {
  const names = tool === 'pipx' ? PIP_INDEXES : UV_INDEXES;
  const out = names.flatMap((name) => String(env[name] ?? '').split(/[\s,]+/).filter(Boolean));
  if (tool === 'pipx') return out;
  const files = env.UV_CONFIG_FILE ? places.map((dir) => path.resolve(dir, String(env.UV_CONFIG_FILE))) : [];
  // What uvx runs is no part of the project, and it leaves the project's settings alone.
  if (files.length === 0 && tool === 'uv run') for (const place of places) files.push(...above(place).flatMap((dir) => ['uv.toml', 'pyproject.toml'].map((name) => path.join(dir, name))));
  for (const file of files) {
    const text = await read(file);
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
