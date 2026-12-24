import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { keyFor } from './approvals.js';
import { collect } from './components.js';
import { parseJsonc } from './jsonc.js';
import { loadsExtraCode } from './patterns.js';
import { installedPlugins } from './plugin-finder.js';
import { nestedCommands, shellWords } from './shell-commands.js';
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
 * Every MCP server configured in files on this machine that applies to this folder.
 * @param {{ home: string, cwd: string, plugins?: Array<{ name: string, path: string }> }} where `plugins` when they are known already
 */
export async function serversOnDisk({ home, cwd, plugins }) {
  const { extractMcpServers } = await import('./scanners/mcp.js');
  const out = [];
  const add = async (file, pick = (d) => d) => {
    const doc = await readFile(file, 'utf8').then(parseJsonc, () => null);
    if (doc) for (const s of extractMcpServers(pick(doc) ?? {})) out.push({ ...s, name: String(s.name), file, bases: [path.dirname(file), cwd] });
  };
  await add(path.join(home, '.claude.json'), ({ mcpServers }) => ({ mcpServers }));
  await add(path.join(home, '.claude.json'), (d) => Object.entries(d.projects ?? {}).find(([dir]) => path.resolve(dir) === path.resolve(cwd))?.[1]);
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    await add(path.join(dir, '.mcp.json'));
    if (dir === path.dirname(dir)) break;
  }
  for (const plugin of plugins ?? (await installedPlugins(home, { cwd }))) out.push(...(await pluginServers(plugin)));
  return out;
}

/** The servers a plugin brings along. */
export async function pluginServers(plugin) {
  const { mcp } = await collect(plugin.path, { depth: 2 });
  return mcp.map(({ server, rel }) => ({ ...server, name: String(server.name), file: path.join(plugin.path, rel), plugin: plugin.name, bases: [plugin.path] }));
}

/**
 * Where an approval for a server is kept. A project's server belongs to the folder of its .mcp.json,
 * wherever inside it Claude Code was started.
 */
export const serverKey = (source, name, servers) => keyFor('mcp', `${source}:${name}:${source === 'project' ? servers.filter((s) => path.basename(s.file) === '.mcp.json').map((s) => path.dirname(s.file))[0] ?? '' : ''}`);

export const launchLine = (s) => [s.command, ...s.args].filter(Boolean).join(' ');

/**
 * Everything that decides what a server does, as named hashes, so a change can be named too.
 * Values are hashed because they can be secrets.
 */
export async function serverParts(servers) {
  const parts = {};
  for (const [i, s] of servers.entries()) {
    const at = servers.length > 1 ? ` (${i + 1})` : '';
    parts[`how it starts${at}`] = hash([s.command, s.args, s.url, s.type, s.cwd, s.headersHelper]);
    if (s.env) parts[`its environment settings${at}`] = hash(withoutCredentials(s.env));
    if (s.headers) parts[`its request headers${at}`] = hash(withoutCredentials(s.headers));
    for (const [name, sha] of await scriptHashes(s)) parts[`${name}${at}`] = sha;
  }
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

const LAUNCHER = /^(?:npx|bunx|pnpx|npm|pnpm|yarn|bun|uvx|uv|pipx)$/;
const LOOKUPS_AT_ONCE = 8;
const programName = (w) => (w ?? '').replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|ps1)$/i, '').toLowerCase();

/** The npm or PyPI package a launch command downloads and runs, or null. When it names several, the first. */
export const serverPackage = (words) => launchedPackages(words).find((p) => !p.address) ?? null;

/**
 * @param {string[]} words the command and its arguments
 * @returns {Array<{ ecosystem: 'npm'|'pypi', name: string, version: string|null, wanted: string|null, address?: boolean }>}
 *   `version` when it is exact; `wanted` is what the command says instead, such as a tag or a range.
 *   With `address`, `name` is a repository or web address, which no list can be asked about
 */
function launchedPackages(words) {
  const list = words.filter((w) => typeof w === 'string').flatMap((w, i) => (i === 0 ? shellWords(w.replace(/\\/g, '/')).map((x) => x.text).filter(Boolean) : [w]));
  // Windows setups often wrap the launcher: `cmd /c npx ...`
  if (programName(list[0]) === 'cmd' && /^\/c$/i.test(list[1] ?? '')) list.splice(0, 2);
  const [first, second] = [programName(list[0]), list[1]];
  let rest;
  let ecosystem = 'npm';
  if (/^(?:npx|bunx|pnpx)$/.test(first)) rest = list.slice(1);
  else if ((first === 'npm' && /^(?:exec|x)$/.test(second)) || (/^(?:pnpm|yarn)$/.test(first) && second === 'dlx') || (first === 'bun' && second === 'x')) rest = list.slice(2);
  else if (first === 'uvx') [rest, ecosystem] = [list.slice(1), 'pypi'];
  else if (first === 'uv' && second === 'tool' && list[2] === 'run') [rest, ecosystem] = [list.slice(3), 'pypi'];
  else if (first === 'pipx' && second === 'run') [rest, ecosystem] = [list.slice(2), 'pypi'];
  else return [];

  const specs = [];
  const also = []; // installed next to it, so it runs too
  let program;
  for (let i = 0; i < rest.length && program === undefined; i += 1) {
    const [, flag, inline] = /^(--[\w-]+)=(.+)$/.exec(rest[i]) ?? [null, rest[i]];
    const value = () => inline ?? rest[(i += 1)];
    if (/^(?:--package|--from|--spec)$/.test(flag) || (flag === '-p' && ecosystem === 'npm')) specs.push(value());
    else if (flag === '--with') also.push(...(value() ?? '').split(','));
    else if (/^(?:--python|-p|--index-url|--registry|--directory|-c|--call)$/.test(flag)) value();
    else if (!flag.startsWith('-')) program = flag;
  }
  // With a package named by an option, the first plain word is only a program inside it.
  if (specs.length === 0 && program !== undefined) specs.push(program);
  return [...specs, ...also].flatMap((spec) => {
    // `x@npm:real@1.0.0` installs `real` under another name.
    const text = (spec ?? '').replace(/^(?:@[\w.-]+\/)?[\w.-]+@npm:/, '');
    if (/:\/\/|^(?:github|gitlab|bitbucket|gist):|^git@/.test(text) || (ecosystem === 'npm' && /^[\w-][\w.-]*\/[\w.-]+(?:#.*)?$/.test(text))) return [{ ecosystem, name: text.replace(/\/\/[^/@]*@/, '//'), version: null, wanted: null, address: true }];
    const m = ecosystem === 'npm' ? /^((?:@[\w.-]+\/)?[\w-][\w.-]*)(?:@(.+))?$/.exec(text) : /^([\w-][\w.-]*)(?:\[[\w,.-]*\])?\s*(?:(?:={2,3}|@)\s*([^\s<>=]+)|([<>=!~].*))?$/.exec(text);
    if (!m) return [];
    // "At least this version" means the newest one.
    const asked = ecosystem === 'pypi' && /^>=?\s*[\w.]+$/.test(m[3] ?? '') ? undefined : (m[2] ?? m[3]);
    const exact = /^\d+(?:\.\d+)+[\w.+-]*$/.test(asked ?? '');
    return [{ ecosystem, name: m[1], version: exact ? asked : null, wanted: exact || !asked || asked === 'latest' ? null : asked }];
  });
}

/** The same for a command line, where the launcher can be one of several commands or inside `bash -c`. */
function packagesInLine(line) {
  const out = [];
  for (const part of nestedCommands(line.replace(/\\(?=[\w.@-])/g, '/'))) {
    let words = [];
    for (const w of [...shellWords(part), { op: ';' }]) {
      if (w.op === undefined) {
        words.push(w.text);
        continue;
      }
      const at = words.findIndex((x) => LAUNCHER.test(programName(x)));
      if (at !== -1) out.push(...launchedPackages(words.slice(at)));
      words = [];
    }
  }
  return out;
}

function packagesOf({ words, line }) {
  if (line !== undefined) return packagesInLine(line);
  const direct = launchedPackages(words);
  if (direct.length > 0) return direct;
  return packagesInLine(words.filter((w) => typeof w === 'string').map((w) => `"${w.replace(/\\/g, '/').replace(/"/g, '\\"')}"`).join(' '));
}

const labelOf = (pkg) => `${pkg.ecosystem === 'npm' ? 'npm' : 'PyPI'} package ${clean(pkg.name, 80)}`;

/**
 * Is that package known malware? Asks the registry for the newest version when none is pinned.
 * @returns {Promise<{ malicious: boolean, line: string } | null>} null when there is no package
 */
export async function checkServerPackage(words, iocs, { fetchFn = fetch } = {}) {
  const packages = packagesOf({ words }).filter((p) => !p.address);
  if (packages.length === 0) return null;
  const { malicious, lines } = await lookUpPackages(packages, iocs, { fetchFn });
  return malicious.length > 0 ? { malicious: true, line: `the ${malicious[0].label} is known malware` } : { malicious: false, line: lines.join('\n  ') };
}

/**
 * Known malware among the packages that MCP servers and hooks download and start.
 *
 * @param {Array<{ what: string, path: string, file: string, words?: string[], line?: string }>} launches
 *   `what` names it in a sentence; the command is either `words` or a shell `line`
 * @param {Object} iocs
 * @param {{ online?: boolean, fetchFn?: typeof fetch }} [options] offline, only the bundled list is used
 * @returns {Promise<{ findings: Array, errors: string[], notChecked: string[] }>}
 */
export async function checkLaunches(launches, iocs, { online = true, fetchFn = fetch } = {}) {
  const uses = launches.flatMap((launch) => packagesOf(launch).map((pkg) => ({ launch, pkg, key: JSON.stringify(pkg) })));
  const unique = [...new Map(uses.map((u) => [u.key, u.pkg])).values()];
  const outside = unique.filter((pkg) => pkg.address);
  const { malicious, errors, missing, open } = await lookUpPackages(unique.filter((pkg) => !pkg.address), iocs, { online, fetchFn });
  const seen = new Set();
  const findings = [];
  for (const { launch, key } of uses) {
    const hit = malicious.find((m) => JSON.stringify(m.pkg) === key);
    const id = `${launch.path}\0${launch.what}\0${key}`;
    if (!hit || seen.has(id)) continue;
    seen.add(id);
    findings.push({
      indicator: {
        id: 'PZ-mcp-malicious-package',
        type: 'skill',
        attack_family: 'osv-malicious',
        attack_family_display: 'Known malicious package (OSV.dev)',
        severity: 'critical',
        description: `${launch.what} downloads and runs the ${hit.label}, which is known malware.`,
        references: hit.references,
        remediation: { what_to_do: ['Remove it from this file, and do not open this folder in an AI coding agent before that', 'If it has already run, treat the machine as compromised and rotate credentials from a clean one'], commands: [] },
      },
      artifact: { part: launch.file, path: launch.path, file: launch.file, line: null, evidence: null },
    });
  }
  const some = (list) => list.slice(0, 3).map((pkg) => clean(pkg.name, 120)).join(', ') + (list.length > 3 ? ` and ${list.length - 3} more` : '');
  const plural = (list) => `${list.length} package${list.length === 1 ? '' : 's'} that an MCP server or hook starts`;
  return {
    findings,
    errors,
    notChecked: [
      ...(outside.length > 0 ? [`${plural(outside)} from a repository or web address instead of a registry: ${some(outside)}`] : []),
      ...(open.length > 0 ? [`${plural(open)}, because the command does not say which version: ${some(open)}`] : []),
      ...(missing.length > 0 ? [`${plural(missing)}, because the public registry does not have ${missing.length === 1 ? 'it' : 'them'}: ${some(missing)}`] : []),
    ],
  };
}

/** `open` are packages whose version is not known, `missing` those the public registry does not have. */
async function lookUpPackages(packages, iocs, { online = true, fetchFn }) {
  const [{ createPackageMatcher }, { lookupMalicious, osvIndicator, osvKey }] = await Promise.all([import('./package-match.js'), import('./osv.js')]);
  const match = createPackageMatcher(iocs);
  const [malicious, errors, missing, open, exact] = [[], [], [], [], []];
  const lines = [];
  const bad = (pkg, version, references) => malicious.push({ pkg, label: labelOf(pkg) + (version ? `@${clean(version, 40)}` : ''), references: references ?? [] });
  const failed = (pkg, err) => {
    errors.push(`could not check the ${labelOf(pkg)}, which an MCP server or hook starts: ${clean(err.message, 80)}`);
    lines.push(`Package      could not check the ${labelOf(pkg)} (${clean(err.message, 80)})`);
  };

  const one = async (pkg) => {
    // A name that is malware in every version needs no lookup.
    const [listed] = match(pkg);
    if (listed) return bad(pkg, pkg.version, listed.references);
    if (!pkg.version && !online) return open.push(pkg);
    let version;
    try {
      version = pkg.version ?? (await currentVersion(pkg, fetchFn));
    } catch (err) {
      return failed(pkg, err);
    }
    if (version === undefined) {
      lines.push(`Package      could not check the ${labelOf(pkg)}, because it is not clear which version "${clean(pkg.wanted, 40)}" stands for`);
      return open.push(pkg);
    }
    if (version === null) {
      lines.push(`Package      the ${labelOf(pkg)} does not exist, so somebody else could publish one under that name`);
      return missing.push(pkg);
    }
    const [current] = match({ ...pkg, version });
    return current ? bad(pkg, version, current.references) : exact.push({ pkg, entry: { ...pkg, version } });
  };
  for (let i = 0; i < packages.length; i += LOOKUPS_AT_ONCE) await Promise.all(packages.slice(i, i + LOOKUPS_AT_ONCE).map(one));

  if (online && exact.length > 0) {
    try {
      const hits = await lookupMalicious(exact.map((e) => e.entry), { fetchFn });
      for (const { pkg, entry } of exact) {
        const [id] = hits.get(osvKey(entry)) ?? [];
        if (id) bad(pkg, entry.version, osvIndicator(id, entry).references);
        else lines.push(`Package      ${labelOf(pkg)}@${clean(entry.version, 40)} is not on the malware lists`);
      }
    } catch (err) {
      for (const { pkg } of exact) failed(pkg, err);
    }
  }
  return { malicious, errors, missing, open, lines };
}

/** The version a launcher would pick now. Null when the registry does not have the package, undefined when it is not clear. */
async function currentVersion({ ecosystem, name, wanted }, fetchFn) {
  if (wanted && ecosystem === 'pypi') return undefined;
  const base = `https://registry.npmjs.org/${name.replace('/', '%2F')}`;
  const url = ecosystem === 'pypi' ? `https://pypi.org/pypi/${name}/json` : wanted ? base : `${base}/latest`;
  const resp = await fetchFn(url, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS), headers: { Accept: wanted ? 'application/vnd.npm.install-v1+json' : 'application/json' } });
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`the registry answered ${resp.status}`);
  const doc = await resp.json();
  if (wanted) {
    const { default: semver } = await import('semver');
    return Object.hasOwn(doc?.['dist-tags'] ?? {}, wanted) ? doc['dist-tags'][wanted] : (semver.maxSatisfying(Object.keys(doc?.versions ?? {}), wanted) ?? undefined);
  }
  const version = ecosystem === 'npm' ? doc?.version : doc?.info?.version;
  if (typeof version !== 'string') throw new Error('the registry gave no version');
  return version;
}
