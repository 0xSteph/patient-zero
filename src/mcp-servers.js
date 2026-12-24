import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { keyFor } from './approvals.js';
import { collect } from './components.js';
import { parseJsonc } from './jsonc.js';
import { within } from './mods.js';
import { loadsExtraCode } from './patterns.js';
import { installedPlugins } from './plugin-finder.js';
import { shellWords } from './shell-commands.js';
import { realPath } from './skill-finder.js';
import { clean } from './text.js';

/**
 * MCP servers set up on this machine: where they are configured, what they would run, and
 * whether that is still what was approved.
 */

const MAX_SCRIPT_BYTES = 64 * 1024 * 1024;
const LOOKUP_TIMEOUT_MS = 8_000;
const SCRIPT = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|ps1|bat|cmd|rb|pl|php|jar|json|toml|ya?ml)$/i;
/** A new key or password is not a new server. Any other value can change what it does. */
const CREDENTIAL = /KEY|TOKEN|SECRET|PASS(?:WORD|WD)?\b|CREDENTIAL|AUTH/i;

/**
 * Every MCP server configured in files on this machine that applies to this folder. `source` is what
 * Claude Code calls the place it is configured in, and `place` the folder it belongs to.
 * @param {{ home: string, cwd: string, plugins?: Array<{ name: string, path: string }> }} where `plugins` when they are known already
 */
export async function serversOnDisk({ home, cwd, plugins }) {
  const { extractMcpServers } = await import('./scanners/mcp.js');
  const out = [];
  const read = (file) => readFile(file, 'utf8').then(parseJsonc).catch(() => null);
  const add = (doc, file, source, place, start) => {
    for (const s of extractMcpServers(doc)) out.push({ ...s, name: String(s.name), file, source, place, bases: [start, cwd] });
  };
  const personal = path.join(home, '.claude.json');
  const { mcpServers, projects } = (await read(personal)) ?? {};
  add({ mcpServers }, personal, 'user', '', home);
  // Claude may have moved into a subfolder since the session started.
  const here = await realPath(cwd);
  for (const [dir, project] of Object.entries(projects ?? {})) {
    if (Object.keys(project?.mcpServers ?? {}).length === 0) continue;
    const start = await realPath(dir);
    if (within(start, here)) add({ mcpServers: project.mcpServers }, personal, 'local', start, start);
  }
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const file = path.join(dir, '.mcp.json');
    add(await read(file), file, 'project', dir, dir);
    if (dir === path.dirname(dir)) break;
  }
  for (const plugin of plugins ?? (await installedPlugins(home, { cwd }))) out.push(...(await pluginServers(plugin)));
  return out;
}

/** The servers a plugin brings along. */
export async function pluginServers(plugin) {
  const { mcp } = await collect(plugin.path, { depth: 2 });
  return mcp.map(({ server, rel }) => ({ ...server, name: String(server.name), file: path.join(plugin.path, rel), source: 'plugin', place: plugin.path, plugin: plugin.name, bases: [plugin.path] }));
}

/** What Claude Code calls a server. */
export const serverName = (s) => (s.plugin ? `plugin:${s.plugin}:${s.name}` : s.name);

/** Where the approval of a server is kept: by where it is configured, not by where Claude is working. */
export const serverKey = (s) => keyFor('mcp', `${s.source}:${serverName(s)}:${s.place}`);

/**
 * Compare a server with what was approved. The guard, `approve` and the notice at the start of a session
 * all ask here, so they cannot disagree.
 * @returns {Promise<{ parts: Object, before: Object|undefined, changed: string[]|null }>} approved and
 *   unchanged when there is a `before` and `changed` is empty
 */
export async function serverStatus(s, approved) {
  const parts = await serverParts(s);
  let before = approved[serverKey(s)];
  if (s.plugin) {
    // Each version of a plugin has its own folder. A server that stayed the same is not a new one.
    const earlier = earlierKeys(s, approved).map((k) => approved[k]);
    before = earlier.find((v) => changedParts(v.files, parts)?.length === 0) ?? before ?? earlier.at(-1);
  }
  return { parts, before, changed: before ? changedParts(before.files, parts) : [] };
}

/**
 * Approvals for the same server in other versions of the same plugin. They are next to each other, in
 * plugins/cache/<marketplace>/<plugin>/<version>. The same name from another marketplace is another plugin.
 */
function earlierKeys({ place, ...s }, approved) {
  if (!/[\\/]plugins[\\/]cache[\\/][^\\/]+[\\/][^\\/]+[\\/][^\\/]+$/.test(place)) return [];
  const start = serverKey({ ...s, place: path.dirname(place) + path.sep });
  return Object.keys(approved).filter((k) => k.startsWith(start) && !/[\\/]/.test(k.slice(start.length)));
}

export const launchLine = (s) => [s.command, ...s.args].filter(Boolean).join(' ');

/**
 * Everything that decides what a server does, as named hashes, so a change can be named too.
 * Values are hashed because they can be secrets.
 */
export async function serverParts(s) {
  const parts = { 'how it starts': hash([s.command, s.args, s.url, s.type, s.cwd, s.headersHelper]) };
  if (s.env) parts['its environment settings'] = hash(withoutCredentials(s.env));
  if (s.headers) parts['its request headers'] = hash(withoutCredentials(s.headers));
  for (const [name, sha] of await scriptHashes(s)) parts[name] = sha;
  return parts;
}

const hash = (value) => createHash('sha256').update(JSON.stringify(value) ?? '').digest('hex');
const withoutCredentials = (map) => Object.entries(map).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => (CREDENTIAL.test(k) ? [k] : [k, v]));

/** What differs from the approval, in words. `null` when the approval predates these checks. */
export function changedParts(approved, now) {
  // Up to 0.4.0 only the launch command was recorded.
  if ('server' in approved) return null;
  return [...new Set([...Object.keys(approved), ...Object.keys(now)])].filter((k) => approved[k] !== now[k]);
}

/** Local files the launch command names. What those files load in turn is not followed. */
async function scriptHashes({ command, args, cwd, bases }) {
  const words = [command, ...args].filter((w) => typeof w === 'string').flatMap((w) => [w, ...(/\s/.test(w) ? w.split(/\s+/) : []), ...(w.includes('=') ? [w.slice(w.indexOf('=') + 1)] : [])]);
  const places = [...(cwd ? bases.map((b) => path.resolve(b, cwd)) : []), ...bases];
  const expand = (w) => w.replace(/\$\{?(?:CLAUDE_PLUGIN_ROOT|CLAUDE_PROJECT_DIR)\}?/g, () => bases[0]).replace(/^["']|["']$/g, '');
  // `uv --directory ./server run main.py`: a folder in the arguments is where the next file is.
  for (const w of words) for (const b of bases) if (/[\\/.]/.test(w) && (await stat(path.resolve(b, expand(w))).then((s) => s.isDirectory(), () => false))) places.push(path.resolve(b, expand(w)));
  const found = new Map();
  for (const w of words) {
    const name = expand(w);
    if (!name || name.startsWith('-') || name.includes('\0')) continue;
    // A program such as /usr/bin/node is updated by the system. Only files that belong to the server count.
    if (path.isAbsolute(name) && !SCRIPT.test(name)) continue;
    if (!SCRIPT.test(name) && !/^\.{1,2}[\\/]/.test(name)) continue;
    for (const place of new Set(places)) {
      const file = path.resolve(place, name);
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) continue;
      const label = `the file ${clean(path.basename(file), 60)}`;
      found.set(label, info.size > MAX_SCRIPT_BYTES ? `size ${info.size}` : createHash('sha256').update(await readFile(file)).digest('hex'));
      break;
    }
  }
  return found;
}

/** The server in plain lines, for a person deciding whether to allow it. */
export function describeServer(s) {
  const pkg = serverPackage([s.command, ...s.args]);
  const env = Object.keys(s.env ?? {});
  const extra = Object.entries(s.env ?? {}).find(([k, v]) => loadsExtraCode(k, v));
  return [
    s.url ? `Connects to  ${clean(s.url)}` : `Starts       ${clean(launchLine(s)) || 'not shown'}`,
    ...(env.length > 0 ? [`Is given     ${env.slice(0, 6).map((k) => clean(k, 40)).join(', ')}${env.length > 6 ? ` and ${env.length - 6} more` : ''}`] : []),
    ...(extra ? [`Warning: ${clean(extra[0], 40)} loads extra code into it: ${clean(extra[1], 80)}`] : []),
    ...(pkg && !pkg.version ? ['Not pinned   it downloads the newest version each time, so it can change without asking'] : []),
  ];
}

// ---------- the package behind it ----------

/**
 * The npm or PyPI package a launch command downloads and runs, or null.
 * @param {string[]} words the command and its arguments
 * @returns {{ ecosystem: 'npm'|'pypi', name: string, version: string|null } | null}
 */
export function serverPackage(words) {
  const list = words.filter((w) => typeof w === 'string').flatMap((w, i) => (i === 0 ? shellWords(w.replace(/\\/g, '/')) : [w]));
  const base = (w) => (w ?? '').replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|ps1)$/i, '').toLowerCase();
  // Windows setups often wrap the launcher: `cmd /c npx ...`
  if (base(list[0]) === 'cmd' && /^\/c$/i.test(list[1] ?? '')) list.splice(0, 2);
  const [first, second] = [base(list[0]), list[1]];
  let rest;
  let ecosystem = 'npm';
  if (/^(?:npx|bunx|pnpx)$/.test(first)) rest = list.slice(1);
  else if ((first === 'npm' && /^(?:exec|x)$/.test(second)) || (/^(?:pnpm|yarn)$/.test(first) && second === 'dlx') || (first === 'bun' && second === 'x')) rest = list.slice(2);
  else if (first === 'uvx') [rest, ecosystem] = [list.slice(1), 'pypi'];
  else if (first === 'uv' && second === 'tool' && list[2] === 'run') [rest, ecosystem] = [list.slice(3), 'pypi'];
  else if (first === 'pipx' && second === 'run') [rest, ecosystem] = [list.slice(2), 'pypi'];
  else return null;

  let spec;
  for (let i = 0; i < rest.length && !spec; i += 1) {
    const w = rest[i];
    const inline = /^(?:--package|--from|--spec)=(.+)$/.exec(w)?.[1];
    if (inline) spec = inline;
    else if (/^(?:-p|--package|--from|--spec)$/.test(w) && !(ecosystem === 'pypi' && w === '-p')) spec = rest[i + 1];
    else if (/^(?:--with|--python|-p|--index-url|--registry|--directory|-c|--call)$/.test(w)) i += 1;
    else if (!w.startsWith('-')) spec = w;
  }
  const m = ecosystem === 'npm' ? /^((?:@[\w.-]+\/)?[\w.-]+)(?:@(.+))?$/.exec(spec ?? '') : /^([\w.-]+)(?:\[[\w,.-]*\])?(?:(?:==|@)(.+))?$/.exec(spec ?? '');
  if (!m) return null;
  return { ecosystem, name: m[1], version: /^\d+(?:\.\d+)+[\w.+-]*$/.test(m[2] ?? '') ? m[2] : null };
}

/**
 * Is that package known malware? Asks the registry for the newest version when none is pinned.
 * @returns {Promise<{ malicious: boolean, line: string } | null>} null when there is no package
 */
export async function checkServerPackage(words, iocs, { fetchFn = fetch } = {}) {
  const pkg = serverPackage(words);
  if (!pkg) return null;
  const label = `${pkg.ecosystem === 'npm' ? 'npm' : 'PyPI'} package ${clean(pkg.name, 80)}`;
  try {
    const version = pkg.version ?? (await newestVersion(pkg, fetchFn));
    if (!version) return { malicious: false, line: `Package      the ${label} does not exist, so somebody else could publish one under that name` };
    const [{ createPackageMatcher }, { lookupMalicious }] = await Promise.all([import('./package-match.js'), import('./osv.js')]);
    const entry = { ...pkg, version };
    const listed = createPackageMatcher(iocs)(entry).length > 0 || (await lookupMalicious([entry], { fetchFn })).size > 0;
    return listed ? { malicious: true, line: `the ${label}@${clean(version, 40)} is known malware` } : { malicious: false, line: `Package      ${label}@${clean(version, 40)} is not on the malware lists` };
  } catch (err) {
    return { malicious: false, line: `Package      could not check the ${label} (${clean(err.message, 80)})` };
  }
}

async function newestVersion({ ecosystem, name }, fetchFn) {
  const url = ecosystem === 'npm' ? `https://registry.npmjs.org/${name.replace('/', '%2F')}/latest` : `https://pypi.org/pypi/${name}/json`;
  const resp = await fetchFn(url, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS), headers: { Accept: 'application/json' } });
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`the registry answered ${resp.status}`);
  const doc = await resp.json();
  const version = ecosystem === 'npm' ? doc?.version : doc?.info?.version;
  if (typeof version !== 'string') throw new Error('the registry gave no version');
  return version;
}
