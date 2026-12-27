import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { emptyCapabilities } from './capabilities.js';
import { collect, partsOfEntry } from './components.js';
import { startedFiles } from './follow.js';
import { foundLater } from './later-lookup.js';
import { checkLaunches } from './mcp-servers.js';
import { addedByMarketplace, asLoaded, ENTRY, MANIFEST } from './plugin-source.js';
import { checkTree, flagInto, judgeCommands, judgeStarted } from './repo-check.js';
import { serverMatcher } from './scanners/mcp.js';
import { scanFiles } from './scanners/skills.js';
import { clean } from './text.js';

/**
 * Puts a verdict together from its parts: what the files say, which packages the hooks and servers in them
 * download and start, and what a marketplace adds to a plugin. `check`, `scan`, the guard, `approve` and
 * `install-guard` all come here, so that none of them forgets a part. test/parity.test.js holds them to it.
 */

/**
 * @typedef {{ online?: boolean, fetchFn?: typeof fetch }} Network offline, packages are only looked up in the list
 *   that is already here, which takes no time
 */

/**
 * Check a folder, with the packages it starts.
 * @param {Object} iocs
 * @param {string} folder
 * @param {Network & Object} [options] the rest goes to checkTree
 * @returns {Promise<Object>} what checkTree returns, and what `withStarted` adds to it
 */
export async function judgeFolder(iocs, folder, { online = false, fetchFn, ...options } = {}) {
  return withStarted(await checkTree(iocs, folder, options), iocs, { online, fetchFn });
}

/**
 * Check an installed plugin the way Claude Code loads it: with the hooks and servers that its marketplace adds,
 * which are in none of its files.
 * @param {{ path: string, ids?: string[] }} plugin as from installedPlugins
 * @param {Network & { home: string }} where
 */
export async function judgePlugin(iocs, plugin, { home, online = false, fetchFn }) {
  return withStarted(await loadedPlugin(iocs, plugin, home), iocs, { online, fetchFn });
}

/**
 * Only what a plugin starts without being asked: that is running while one of its skills is used. What its other
 * skills say is judged when those are used, and reading all of it each time would make a large plugin slow.
 * @returns {Promise<{ findings: Array, errors: string[] }>}
 */
export async function judgeRunning(iocs, plugin, { home }) {
  const root = await realpath(plugin.path);
  const added = await addedByMarketplace(plugin, home);
  const parts = await collect(root, { prose: false });
  const all = [parts, ...(await Promise.all((added?.hits ?? []).map(({ entry }) => partsOfEntry(root, entry, MANIFEST))))];
  // A hook in the header of a skill or an agent only runs along with that.
  const itself = ({ rel }) => !/\.md$/i.test(rel);
  const autoruns = all.flatMap((p) => p.autoruns).filter(itself);
  const mcp = all.flatMap((p) => p.mcp).filter(itself);
  const mods = [...new Set(all.flatMap((p) => p.mods).flatMap((m) => m.files))];
  if (autoruns.length + mcp.length + mods.length === 0) return { findings: [], errors: [] };
  const started = await startedFiles(root, { ...parts, autoruns, mcp, programs: [] });
  const visit = () => {};
  const code = [await judgeStarted(iocs, root, started, { visit }), await scanFiles(iocs, root, mods, { visit })];
  const findings = code.flatMap((c) => c.findings);
  judgeCommands({ autoruns: [...autoruns, ...started.derived], mcp, preapproved: [] }, emptyCapabilities(), flagInto(findings, iocs, root));
  return withStarted({ root, findings, errors: [], autoruns, mcp, derived: started.derived, launches: started.launches }, iocs, {});
}

/**
 * The files of an installed plugin and what its marketplace adds, without looking up packages.
 * @returns {Promise<Object>} what checkTree returns for the installed files, with the verdict about all of it.
 *   `added` is what addedByMarketplace found, and `itself` what the plugin starts without that
 */
export async function loadedPlugin(iocs, plugin, home) {
  const tree = await checkTree(iocs, plugin.path);
  const added = await addedByMarketplace(plugin, home);
  // What is in the plugin's own files, to compare it with an approval later.
  const itself = { autoruns: tree.autoruns, mcp: tree.mcp };
  if (!added) return { ...tree, added, itself };
  let loaded = { dir: tree.root, cleanup: async () => {} };
  try {
    for (const hit of added.hits) loaded = await asLoaded({ ...loaded, revision: null }, { ...hit, root: loaded.dir });
    const { root, findings, errors, unread, files, skillDirs, ...full } = await checkTree(iocs, loaded.dir);
    // It was a copy that is gone in a moment. A person needs the place where the plugin is.
    const here = (p) => path.join(tree.root, path.relative(root, p));
    const moved = findings.map((f) => ({ ...f, artifact: { ...f.artifact, path: here(f.artifact.path) } }));
    return {
      ...tree,
      ...full,
      findings: unite(tree.findings, moved, nameEntry),
      errors: [...new Set([...tree.errors, ...errors])],
      unread: unread.map((u) => ({ ...u, path: here(u.path) })),
      added,
      itself,
    };
  } catch (err) {
    // Said about this one, so that a plugin too large to copy does not end the check of all the others.
    return { ...tree, errors: [...tree.errors, `could not check what the marketplace adds to it: ${err.message}`], added, itself };
  } finally {
    await loaded.cleanup();
  }
}

/** The manifest that was checked has what the marketplace adds in it, and somebody who opens the file will not find that. */
export const nameEntry = (f) => (f.artifact.file === MANIFEST ? { ...f, artifact: { ...f.artifact, file: `${MANIFEST}, or ${ENTRY}` } } : f);

/**
 * Add what is known about the packages that a checked folder or file starts.
 * @param {{ root: string, findings: Array, mcp?: Array, autoruns?: Array, derived?: Array, launches?: Array }} result from checkTree or inspectFile
 * @param {Network} network
 * @returns {Promise<Object>} the same with more `findings`. `doubts` are packages that could not be looked up, and
 *   `notChecked` those that no list knows. Neither is among the errors: a registry that does not answer is no
 *   reason to block, but has to be said
 */
export async function withStarted(result, iocs, network) {
  const { findings, errors, notChecked } = await checkStarted([result], iocs, network);
  return { ...result, findings: unite(result.findings, findings), doubts: errors, notChecked };
}

/**
 * What MCP servers and hooks would download and start, and the rules for MCP servers.
 * @param {Array} trees results of checkTree
 * @param {Object} iocs
 * @param {Network & { servers?: Array }} [options] `servers` come from settings outside the trees
 * @returns {Promise<{ findings: Array, errors: string[], notChecked: string[] }>}
 */
export async function checkStarted(trees, iocs, { online = false, fetchFn, servers = [] } = {}) {
  const match = serverMatcher(iocs);
  const where = (tree, rel) => ({ path: path.join(tree.root, rel), file: rel });
  // A .npmrc in one of these folders can say where a package comes from.
  const bases = (tree, rel) => [path.join(tree.root, path.dirname(rel)), tree.root];
  const launches = trees.flatMap((tree) => [
    ...(tree.mcp ?? []).map(({ rel, name, server }) => ({ ...where(tree, rel), what: `The MCP server "${clean(name)}"`, words: [server.command, ...server.args], server: { ...server, bases: bases(tree, rel) } })),
    ...[...(tree.autoruns ?? []), ...(tree.derived ?? []), ...(tree.launches ?? [])].map(({ rel, when, command }) => ({ ...where(tree, rel), what: when ? `A command that runs ${when}` : 'A script that Claude is told to run', line: command, server: { bases: bases(tree, rel) } })),
  ]);
  // Only files that were read for servers. One that was read for its hooks can have servers as well.
  const known = new Set(trees.flatMap((tree) => (tree.mcp ?? []).map(({ rel }) => where(tree, rel).path)));
  for (const { config, server } of servers) {
    if (known.has(config)) continue;
    const at = { path: config, file: config, what: `The MCP server "${clean(server.name)}"`, server: { ...server, bases: server.bases ?? [path.dirname(config)] } };
    launches.push({ ...at, words: [server.command, ...server.args] });
    // In a tree this one is among the commands that run by themselves.
    if (server.headersHelper) launches.push({ ...at, line: server.headersHelper });
  }
  const result = await checkLaunches(launches, iocs, { online, fetchFn });
  result.findings.push(...trees.flatMap((tree) => (tree.mcp ?? []).flatMap(({ rel, server }) => match(server, where(tree, rel).path))));
  return result;
}

/**
 * Known malware that plugins and MCP servers start, from the list that is already here. For the start of a
 * session, where every plugin counts and none is read in full.
 * @param {Array<{ plugin: Object, parts: Object, added: Object|null }>} plugins `parts` from `collect`
 * @param {Array} servers from serversOnDisk
 * @param {string} home where the answers are that came after an earlier call
 * @returns {Promise<string[]>} one sentence for each
 */
export async function knownMalware(iocs, plugins, servers, home) {
  const trees = [];
  for (const { plugin, parts, added } of plugins) {
    trees.push({ ...parts, root: plugin.path });
    for (const { entry } of added?.hits ?? []) trees.push({ ...(await partsOfEntry(plugin.path, entry, MANIFEST)), root: plugin.path });
  }
  const { findings } = await checkStarted(trees, iocs, { servers: servers.map((server) => ({ config: server.file, server })) });
  const out = new Set(findings.filter((f) => f.indicator.severity === 'critical').map((f) => `${f.indicator.description} It is in ${clean(f.artifact.path ?? f.artifact.config, 200)}.`));
  for (const s of servers) {
    const [what, where] = [`The MCP server "${clean(s.name)}"`, `It is in ${clean(s.file, 200)}.`];
    const later = await foundLater(s, home);
    if (later && ![...out].some((line) => line.startsWith(what) && line.endsWith(where))) out.add(`${what} downloads and runs it: ${later.line}. ${where}`);
  }
  return [...out];
}

/** Findings of both, each once. The same file can be reached in more than one way. */
function unite(first, second, change = (f) => f) {
  const key = ({ indicator, artifact: a }) => JSON.stringify([indicator.id, indicator.description, a.path ?? a.config, a.line, a.evidence, a.server]);
  const seen = new Set(first.map(key));
  return [...first, ...second.filter((f) => !seen.has(key(f)) && seen.add(key(f))).map(change)];
}
