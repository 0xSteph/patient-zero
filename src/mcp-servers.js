import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { keyFor } from './approvals.js';
import { inMainCheckout } from './approved-elsewhere.js';
import { claudeDir, claudeJson, otherClaudeDir } from './claude-dir.js';
import { collect, markdownBelow, partsOfEntry } from './components.js';
import { parseJsonc } from './jsonc.js';
import { launchedPackages, packagesOf } from './launchers.js';
import { within } from './mods.js';
import { loadsExtraCode } from './patterns.js';
import { installedPlugins } from './plugin-finder.js';
import { addedByMarketplace, MANIFEST } from './plugin-source.js';
import { withRegistry } from './registry-settings.js';
import { coversCode, localCode } from './server-code.js';
import { foldersBeside, realPath } from './skill-finder.js';
import { clean } from './text.js';

/**
 * MCP servers set up on this machine: where they are configured, what they would run, and
 * whether that is still what was approved.
 */

const LOOKUP_TIMEOUT_MS = 8_000;
/** A new key or password is not a new server. Any other value can change what it does. */
const CREDENTIAL = /KEY|TOKEN|SECRET|PASS(?:WORD|WD)?\b|CREDENTIAL|AUTH/i;

/**
 * Every MCP server configured in files on this machine that applies to this folder. `source` is what
 * Claude Code calls the place it is configured in, and `place` the folder it belongs to.
 * @param {{ home: string, cwd: string, session?: string, plugins?: Array<{ name: string, path: string }>, agents?: boolean }} where `plugins`
 *   when they are known already. `agents` is false to leave out the agent files, which can be many
 */
export async function serversOnDisk({ home, cwd, session, plugins, agents = true }) {
  const { extractMcpServers } = await import('./scanners/mcp.js');
  const out = [];
  const read = (file) => readFile(file, 'utf8').then(parseJsonc).catch(() => null);
  const add = (doc, file, source, place, start) => {
    for (const s of extractMcpServers(doc)) out.push({ ...s, name: String(s.name), file, source, place, bases: [start, cwd], home });
  };
  const personal = claudeJson(home);
  const { mcpServers, projects } = (await read(personal)) ?? {};
  // Two accounts can each have a server with this name.
  add({ mcpServers }, personal, 'user', otherClaudeDir(home) ?? '', home);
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
  for (const plugin of plugins ?? (await installedPlugins(home, { cwd, sessionId: session }))) out.push(...(await pluginServers(plugin, home)));
  if (agents) out.push(...(await agentServers({ home, cwd })));
  return out;
}

/** The servers that agents of the user and of the project bring along, in the header of their own file. */
async function agentServers({ home, cwd }) {
  const own = otherClaudeDir(home) && (await realPath(claudeDir(home)));
  const folders = [...(own ? [] : [home]), ...(await foldersBeside({ home, cwd }))];
  for (let dir = cwd, last; dir !== last; last = dir, dir = path.dirname(dir)) folders.push(dir);
  const out = [];
  for (const root of new Set([...(own ? [own] : []), ...(await Promise.all(folders.map(realPath)))])) {
    const { files } = await markdownBelow(root, [root === own ? 'agents' : '.claude/agents']);
    const { mcp } = files.length > 0 ? await collect(root, { only: files, agents: files }) : { mcp: [] };
    // Two agents can each have a server with the same name, so it belongs to the file.
    for (const { server, rel } of mcp) out.push({ ...server, name: String(server.name), file: path.join(root, rel), source: 'agent', place: path.join(root, rel), bases: [root, cwd], home });
  }
  return out;
}

/** Is a server in a plugin loaded with it? Agents in a .claude folder are for work on the plugin itself. */
export const ofPlugin = ({ rel }) => !/\.md$/i.test(rel);

/**
 * The servers a plugin brings along, also those that only its marketplace names.
 * @param {{ onUnread?: (file: { rel: string, why: string, error?: string }) => void }} [options] `onUnread` is told about files of
 *   the plugin that can have servers and could not be read. Such a file further down belongs to an example or a test
 */
export async function pluginServers(plugin, home, { onUnread = () => {} } = {}) {
  const { mcp, unreadServers } = await collect(plugin.path, { depth: 2 });
  // A link that a manifest names is noted twice.
  for (const unread of new Map(unreadServers.filter((u) => u.base === '.').map((u) => [u.rel, u])).values()) onUnread(unread);
  const found = mcp.filter(ofPlugin).map((m) => ({ ...m, place: plugin.path }));
  for (const { entry } of (await addedByMarketplace(plugin, home))?.hits ?? []) {
    for (const m of (await partsOfEntry(plugin.path, { mcpServers: entry.mcpServers }, MANIFEST)).mcp) {
      const same = found.find((f) => f.name === m.name);
      // One with the same name that starts something else needs an answer of its own, or neither would ever be settled.
      if (!same || commandsOf(same.server).join('\n') !== commandsOf(m.server).join('\n') || same.server.url !== m.server.url) found.push({ ...m, place: same ? path.join(plugin.path, '(marketplace)') : plugin.path });
    }
  }
  return found.map(({ server, rel, place }) => ({ ...server, name: String(server.name), file: path.join(plugin.path, rel), source: 'plugin', place, plugin: plugin.name, ids: plugin.ids, bases: [plugin.path], home }));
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
  if (!before && ['project', 'codex-project', 'plugin', 'agent'].includes(s.source)) {
    // A worktree has a copy of the project's settings, agents and folder of skills.
    const place = await inMainCheckout(s.place);
    before = place ? await approvedAt({ ...s, place }, approved) : undefined;
  }
  const isSame = (v) => changedParts(v.files, parts)?.length === 0;
  // Before 0.5.0 an approval did not say for which project or plugin folder it was. It is still good for the same
  // server, but not when it says nothing about the code: `uv run server` is something else in another folder.
  const older = s.place && !isUncovered(s, parts) ? approved[serverKey({ ...s, place: '' })] : undefined;
  if (older && isSame(older) && !(before && isSame(before))) before = older;
  return { parts, before, changed: before ? changedParts(before.files, parts) : [] };
}

/** The approval of a server in a folder that git names. Git writes its real path, and the person may have opened it by a link. */
async function approvedAt(s, approved) {
  const start = serverKey({ ...s, place: '' });
  const real = async (place) => serverKey({ ...s, place: await realPath(place) });
  const wanted = await real(s.place);
  for (const key of Object.keys(approved)) if (key.startsWith(start) && (await real(key.slice(start.length))) === wanted) return approved[key];
  return undefined;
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

/** Every command Claude Code runs for a server: the one that starts it, and the one that signs it in. */
export const commandsOf = (s) => [launchLine(s), s.headersHelper].filter(Boolean);

/**
 * Everything that decides what a server does, as named hashes, so a change can be named too.
 * Values are hashed because they can be secrets.
 */
export async function serverParts(s) {
  const parts = { 'how it starts': hash([s.command, s.args, s.url, s.type, s.cwd, s.headersHelper]) };
  if (s.env) parts['its environment settings'] = hash(withoutCredentials(s.env));
  if (s.headers) parts['its request headers'] = hash(withoutCredentials(s.headers));
  for (const [name, sha] of await localCode(s)) parts[name] = sha;
  const registries = await registriesOf(s);
  if (registries.length > 0) parts['the registry its packages come from'] = hash(registries);
  parts[COVERS] = 'files by name';
  return parts;
}

/**
 * Where its packages come from, when the folder it is set up in says so. A `.npmrc` that comes later can put another
 * package under the same name. The folder of the session is left out: one server, used in many projects, would be
 * asked about in each of them again.
 */
async function registriesOf(s) {
  const packages = await withRegistry(packagesOfServer(s), { ...s, bases: s.setUpIn ? [s.setUpIn] : (s.bases ?? []).slice(0, 1) }, commandsOf(s).join(' '));
  return packages.filter((pkg) => pkg.server).map((pkg) => [pkg.name, pkg.server]);
}

const hash = (value) => createHash('sha256').update(JSON.stringify(value) ?? '').digest('hex');
const withoutCredentials = (map) => Object.entries(map).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => (CREDENTIAL.test(k) ? [k] : [k, v]));

/** Not a part of the server: which files were looked for when it was approved. */
const COVERS = 'what is covered';

/** What differs from the approval, in words. `null` when the approval predates these checks. */
export function changedParts(approved, now) {
  // Up to 0.4.0 only the launch command was recorded.
  if ('server' in approved) return null;
  // Before 0.5.0, a file only counted when the command had its full name, and the server's data and keys counted too.
  const isOlder = approved[COVERS] !== now[COVERS];
  const isDropped = (k) => isOlder && !(k in now) && k.startsWith('the file ');
  const changed = [...new Set([...Object.keys(approved), ...Object.keys(now)])].filter((k) => k !== COVERS && approved[k] !== now[k] && !isDropped(k));
  const isMore = isOlder && changed.length > 0 && changed.every((k) => /^the (?:file|script|registry) /.test(k) && !(k in approved));
  return isMore ? null : changed;
}

/**
 * The server in plain lines, for a person deciding whether to allow it.
 * @param {Object} [parts] from `serverParts`, when the answer is remembered
 */
export function describeServer(s, parts) {
  const first = [packagesOf({ words: [s.command, ...s.args] }), packagesOf({ line: s.headersHelper ?? '' })].map((list) => list.find(isNamed));
  const env = Object.keys(s.env ?? {});
  const extra = Object.entries(s.env ?? {}).find(([k, v]) => loadsExtraCode(k, v));
  return [
    ...(s.url ? [`Connects to  ${clean(s.url)}`] : []),
    // A project can add a command to a server that has an address.
    ...(s.command || !s.url ? [`Starts       ${ends(launchLine(s)) || 'not shown'}`] : []),
    ...(s.headersHelper ? [`Signs in     with a command: ${ends(s.headersHelper)}`] : []),
    ...(env.length > 0 ? [`Is given     ${env.slice(0, 6).map((k) => clean(k, 40)).join(', ')}${env.length > 6 ? ` and ${env.length - 6} more` : ''}`] : []),
    ...(extra ? [`Warning: ${clean(extra[0], 40)} loads extra code into it: ${clean(extra[1], 80)}`] : []),
    ...(first.some((pkg) => pkg && !pkg.version) ? ['Not pinned   it downloads the newest version each time, so it can change without asking'] : []),
    ...(parts && isUncovered(s, parts) ? ['Its code     is not covered by this approval, so you will not be asked when it changes'] : []),
  ];
}

/** Does an approval of this server say nothing about the code it runs? */
function isUncovered(s, parts) {
  // What `uv run --with` names is installed next to the server, and is not the server.
  return !s.url && packagesOf({ words: [s.command, ...s.args] }).every((p) => p.tool === 'uv run') && !coversCode(parts, launchLine(s));
}

/** A long command with its start and its end, because what matters can be in either. */
function ends(command) {
  const text = clean(command, Infinity);
  const left = text.length - 200;
  return left > 0 ? `${text.slice(0, 120)} [${left} characters left out] ${text.slice(-80)}` : text;
}

// ---------- the package behind it ----------

const LOOKUPS_AT_ONCE = 8;

/** Every package a server downloads, to start or to sign in. */
export const packagesOfServer = (s) => [...packagesOf({ words: [s.command, ...s.args] }), ...packagesOf({ line: s.headersHelper ?? '' })];

/** Something in a public registry, so its name and version can be looked up. */
const isNamed = (pkg) => !pkg.address && !pkg.unclear;

/** The npm or PyPI package a launch command downloads and runs, or null. When it names several, the first. */
export const serverPackage = (words) => launchedPackages(words).find(isNamed) ?? null;

const labelOf = (pkg) => `${pkg.ecosystem === 'npm' ? 'npm' : 'PyPI'} package ${clean(pkg.name, 80)}`;

/**
 * Is that package known malware? Online, asks the registry for the newest version when none is pinned.
 * Offline, only the bundled list is used.
 * @param {string[]} words the command and its arguments
 * @param {Object} iocs
 * @param {{ online?: boolean, fetchFn?: typeof fetch, server?: Object }} [options] `server` is the one it is for, whose other
 *   settings can say where the package comes from
 * @returns {Promise<{ malicious: boolean, line: string, failed?: boolean, clear?: boolean } | null>} null when there is no package.
 *   `failed` means that somebody should have been asked about it and did not answer, and `clear` that every package was
 *   looked up in the version that would run, and is on no list
 */
export async function checkServerPackage(words, iocs, { online = true, fetchFn = fetch, server } = {}) {
  const all = await withRegistry(packagesOfServer({ ...server, command: words[0], args: words.slice(1) }), server, [...words, server?.headersHelper ?? ''].join(' '));
  const { malicious, lines, errors, missing, open } = await lookUpPackages(all.filter(isNamed), iocs, { online, fetchFn });
  for (const pkg of all) if (pkg.unclear) lines.push(`Package      it downloads something, but the command does not say what: ${clean(pkg.name, 80)}`);
  for (const pkg of all) if (pkg.copy) lines.push(`Local copy   this project has ${clean(pkg.name, 80)} in its node_modules, which can run instead and was not looked up`);
  if (malicious.length > 0) return { malicious: true, line: `the ${malicious[0].label} is known malware` };
  return lines.length > 0 ? { malicious: false, line: lines.join('\n  '), failed: errors.length > 0, clear: online && errors.length + missing.length + open.length === 0 } : null;
}

/**
 * Known malware among the packages that MCP servers and hooks download and start.
 *
 * @param {Array<{ what: string, path: string, file: string, words?: string[], line?: string, server?: Object }>} launches
 *   `what` names it in a sentence; the command is either `words` or a shell `line`. `server` has the settings and
 *   the folders that can say where a package comes from
 * @param {Object} iocs
 * @param {{ online?: boolean, fetchFn?: typeof fetch }} [options] offline, only the bundled list is used
 * @returns {Promise<{ findings: Array, errors: string[], notChecked: string[] }>}
 */
export async function checkLaunches(launches, iocs, { online = true, fetchFn = fetch } = {}) {
  const uses = [];
  for (const launch of launches) for (const pkg of await withRegistry(packagesOf(launch), launch.server, launch.line ?? launch.words.join(' '))) uses.push({ launch, pkg, key: JSON.stringify(pkg) });
  const unique = [...new Map(uses.map((u) => [u.key, u.pkg])).values()];
  const outside = unique.filter((pkg) => pkg.address);
  const unclear = unique.filter((pkg) => pkg.unclear);
  const { malicious, errors, missing, open } = await lookUpPackages(unique.filter(isNamed), iocs, { online, fetchFn });
  const elsewhere = unique.filter((pkg) => pkg.server && !missing.includes(pkg) && !open.includes(pkg));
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
      ...(unclear.length > 0 ? [`what ${unclear.length === 1 ? 'an MCP server or hook downloads' : `${unclear.length} MCP servers or hooks download`}, because the command does not say which package it is: ${some(unclear)}`] : []),
      ...(elsewhere.length > 0 ? [`${plural(elsewhere)}, beyond ${elsewhere.length === 1 ? 'its name' : 'their names'}, because ${elsewhere.length === 1 ? 'it' : 'they'} can come from another registry: ${some(elsewhere.map((pkg) => ({ name: `${pkg.name} (${pkg.server})` })))}`] : []),
      ...(open.length > 0 ? [`${plural(open)}, because the command does not say which version: ${some(open)}`] : []),
      ...(missing.length > 0 ? [`${plural(missing)}, because the public registry does not have ${missing.length === 1 ? 'it' : 'them'}: ${some(missing)}`] : []),
    ],
  };
}

/** `open` are packages whose version is not known, `missing` those the public registry does not have. */
async function lookUpPackages(packages, iocs, { online = true, fetchFn }) {
  // Most of what starts by itself downloads nothing, and the lists take a moment to load.
  if (packages.length === 0) return { malicious: [], errors: [], missing: [], open: [], lines: [] };
  const [{ createPackageMatcher }, { lookupMalicious, osvIndicator, osvKey }] = await Promise.all([import('./package-match.js'), import('./osv.js')]);
  const match = createPackageMatcher(iocs);
  const [malicious, errors, missing, open, exact] = [[], [], [], [], []];
  // Of a package from elsewhere, the public registry and the lists only know another one with its name.
  const lines = [];
  const say = (pkg, line) => pkg.server || lines.push(line);
  const bad = (pkg, version, references) => malicious.push({ pkg, label: labelOf(pkg) + (version ? `@${clean(version, 40)}` : ''), references: references ?? [] });
  const failed = (pkg, err) => {
    errors.push(`could not check the ${labelOf(pkg)}, which an MCP server or hook starts: ${clean(err.message, 80)}`);
    say(pkg, `Package      could not check the ${labelOf(pkg)} (${clean(err.message, 80)})`);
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
      say(pkg, `Package      could not check the ${labelOf(pkg)}, because it is not clear which version "${clean(pkg.wanted, 40)}" stands for`);
      return open.push(pkg);
    }
    if (version === null) {
      say(pkg, `Package      the ${labelOf(pkg)} does not exist, so somebody else could publish one under that name`);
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
        else say(pkg, `Package      ${labelOf(pkg)}@${clean(entry.version, 40)} is not on the malware lists`);
      }
    } catch (err) {
      for (const { pkg } of exact) failed(pkg, err);
    }
  }
  for (const pkg of packages) if (pkg.server) lines.push(`Package      ${labelOf(pkg)} comes from another registry: ${clean(pkg.server, 80)}; the malware lists do not cover it`);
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
