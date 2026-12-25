import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import * as codex from './agents/codex.js';
import { opinionLines } from './ai-lines.js';
import { allowPrints, forgetRecent, keyFor, loadApprovals, stillCounts, stoppedEarlier, updateApprovals } from './approvals.js';
import { DOWNLOAD_AND_RUN } from './capabilities.js';
import { collect } from './components.js';
import { facts, inspect, isTrusted, malicious, modWarning, oddities, record } from './guard.js';
import { checkServerPackage, describeServer, launchLine, pluginServers, serverKey, serverName, serverParts, serversOnDisk } from './mcp-servers.js';
import { within } from './mods.js';
import { installedPlugins } from './plugin-finder.js';
import { addedByMarketplace, asLoaded, ENTRY } from './plugin-source.js';
import { checkTree, filesUnder } from './repo-check.js';
import { elsewhere, findSkill, skillDirs } from './skill-finder.js';
import { clean } from './text.js';

/**
 * Everything on this machine that a name could mean, whichever agent it belongs to.
 * @returns {Promise<Array<{ label: string, key: string, records: Object, lines: string[], blocked: string|null, mods?: string[] }>>}
 */
export async function lookUp(name, iocs, { home, cwd, codexHome, online = false }) {
  const out = [];
  const inCodex = { home, cwd, codexHome };
  const ofClaude = await installedPlugins(home, { cwd, sessionId: '*' });
  // Both agents read ~/.agents/skills. One folder is one entry.
  const join = (some, more) => [...some, ...more.filter((m) => !some.some((s) => s.path === m.path))];
  const plugins = join(ofClaude, await codex.plugins(inCodex));
  const targets = join(await findSkill(name, { home, cwd }), [...(await codex.findSkills(name, inCodex)), ...(await skillAt(name, { home, cwd }))]);
  // A skill folder can also be a plugin. Look at it once, as the plugin, which covers the skill too.
  const also = new Set(targets.map((t) => t.path));
  const isPlugin = new Set(plugins.map((p) => p.path));
  for (const target of targets.filter((t) => !isPlugin.has(t.path))) {
    const result = await inspect(target, iocs);
    const key = keyFor(target.kind, target.path);
    out.push({ label: `${target.kind} ${target.path}`, key, records: { [key]: record(result, target) }, lines: facts(result), blocked: malicious(result, clean(name))?.reason ?? null, odd: oddities(result), texts: result.texts, mods: result.mods ?? [] });
  }
  // `plugin:tools:search` is what the guard calls a server that the plugin "tools" brings.
  for (const plugin of plugins.filter((p) => p.name === name || name.startsWith(`plugin:${p.name}:`) || also.has(p.path))) out.push(await pluginEntry(plugin, iocs, home));
  for (const s of (await serversOnDisk({ home, cwd, plugins: ofClaude })).filter((x) => x.name === name && !x.plugin)) out.push(await serverEntry(s, iocs, { online }));
  for (const s of (await codex.servers(inCodex)).filter((x) => x.name === name)) out.push(await codexServerEntry(s, iocs, { online }));
  return out;
}

const IS_PATH = /^(?:\.{1,2}(?:[\\/]|$)|[\\/~]|[A-Za-z]:[\\/])/;

/** The skill in a folder that is given by its path. That is how the guard for Codex names one no agent loads from there. */
async function skillAt(name, { home, cwd }) {
  if (!IS_PATH.test(name) || name.includes('\0')) return [];
  const dir = path.resolve(cwd, name.replace(/^~(?=[\\/]|$)/, () => home));
  if (elsewhere(dir, cwd) || !(await stat(path.join(dir, 'SKILL.md')).then((s) => s.isFile(), () => false))) return [];
  return [{ kind: 'skill', path: await realpath(dir) }];
}

/** A plugin, together with the skills and MCP servers inside it. `agent` is the name of the one it is for, when that is known. */
async function pluginEntry(plugin, iocs, home, agent) {
  const result = await checkTree(iocs, plugin.path);
  const added = await addedByMarketplace(plugin.path, home);
  const seen = added ? await withAdditions(plugin, added, iocs) : result;
  const target = { kind: 'plugin', path: plugin.path };
  const key = keyFor('plugin', plugin.path);
  const records = { [key]: { ...record({ ...result, relFiles: filesUnder(result.files, result.root) }, target), name: clean(plugin.name) } };
  if (added) records[key].files[ENTRY] = added.print;
  for (const dir of result.skillDirs) records[keyFor('skill', dir)] = record({ relFiles: filesUnder(result.files, dir), capabilities: result.capabilities }, { path: dir });
  for (const s of await pluginServers(plugin)) Object.assign(records, await serverRecord(s));
  return { label: `plugin ${plugin.path}`, key, records, lines: facts(seen), blocked: malicious(seen, clean(plugin.name), agent)?.reason ?? null, odd: oddities(seen, agent), texts: seen.texts, mods: seen.mods };
}

/** The plugin as Claude Code loads it, with the hooks and servers its marketplace adds. */
async function withAdditions(plugin, { hits }, iocs) {
  let loaded = { dir: plugin.path, cleanup: async () => {} };
  try {
    for (const hit of hits) loaded = await asLoaded({ ...loaded, revision: null }, { ...hit, root: loaded.dir });
    return await checkTree(iocs, loaded.dir);
  } finally {
    await loaded.cleanup();
  }
}

const serverRecord = async (s, name = serverName(s)) => ({ [serverKey(s)]: { name: clean(name), files: await serverParts(s), at: new Date().toISOString() } });

async function serverEntry(s, iocs, { online, name }) {
  const records = await serverRecord(s, name);
  const pkg = await checkServerPackage([s.command, ...s.args], iocs, { online });
  return { label: `MCP server in ${s.file}`, key: Object.keys(records)[0], records, lines: [...describeServer(s), ...(pkg && !pkg.malicious ? [pkg.line] : [])], blocked: pkg?.malicious ? `patient-zero blocked this: ${pkg.line}.` : null };
}

/** Codex has one kind of name for a server, also when a plugin brings it. */
async function codexServerEntry(s, iocs, { online }) {
  const entry = await serverEntry(s, iocs, { online, name: s.name });
  const blocked = DOWNLOAD_AND_RUN.test(launchLine(s)) ? `The MCP server "${clean(s.name)}" downloads code and runs it.` : entry.blocked;
  return { ...entry, label: `Codex ${entry.label}`, blocked };
}

/** Show what `name` is and record it as approved if the person at the terminal agrees. */
export async function approve(name, iocs, { home, cwd, codexHome, fetchOptions, print, confirm = askInTerminal, review = async () => null, online = false }) {
  const entries = [...(await lookUp(name, iocs, { home, cwd, codexHome, online })), ...(await stoppedByName(name, home))];
  const source = () => notInstalled(name, iocs, { home, cwd, codexHome, fetchOptions, online });
  if (entries.length === 0) entries.push(...(await source()));
  else if (IS_PATH.test(name)) {
    // The same folder can be what an install was stopped for. One yes is for both.
    const [install] = await source().catch(() => []);
    if (install?.prints) for (const entry of entries) if (!entry.blocked) Object.assign(entry, { prints: install.prints, lines: [...entry.lines, 'A yes also covers installing exactly these files, for one day.'] });
  }
  if (entries.length === 0) throw new Error(`nothing called "${name}" was found on this machine`);
  let approved = 0;
  for (const entry of entries) {
    print(`\n${entry.label}\n${[...(entry.odd ?? []).map((o) => `Look at this: ${o}`), ...entry.lines].map((l) => `  ${l}`).join('\n')}\n`);
    if (entry.blocked) {
      print(`\n${entry.blocked}\nThis cannot be approved.\n`);
      continue;
    }
    const ai = entry.texts?.size > 0 ? await review(entry.texts) : null;
    if (ai) print(`\n${opinionLines(ai).join('\n')}\n`);
    const warning = modWarning(entry.mods, { here: true });
    if (warning.length > 0) print(`\n${warning.join('\n')}`);
    if (!(await confirm(warning.length > 0 ? 'Approve this, mod included? [y/N] ' : 'Approve this? [y/N] '))) continue;
    await updateApprovals(home, (doc) => void Object.assign(doc.approved, entry.records));
    if (entry.prints) await allowPrints(home, entry.prints);
    approved += 1;
  }
  return approved;
}

/** Something the guard for Codex stopped in the last day that has no files here to find it by. */
async function stoppedByName(name, home) {
  const stopped = await stoppedEarlier(home, name);
  if (!stopped) return [];
  const { approved } = await loadApprovals(home);
  const open = Object.entries(stopped.records).filter(([key]) => !stillCounts(approved[key]));
  if (open.length === 0) return [];
  // The time it is good for starts now, not when it was stopped.
  const records = Object.fromEntries(open.map(([key, r]) => [key, { ...r, at: new Date().toISOString() }]));
  return [{ label: name, records, lines: stopped.reason.split('\n'), blocked: null }];
}

/** A source to install from. Codex cannot ask during the install, so the yes is given here, beforehand. */
async function notInstalled(name, iocs, where) {
  if (!/[\\/@]/.test(name)) return [];
  const result = await codex.reviewSource(name, iocs, where);
  if (result.decision === 'allow') throw new Error(`${name} is already approved or trusted`);
  if (result.decision === 'block') return [{ label: name, records: {}, lines: [], blocked: result.reason }];
  if (result.parts.every((p) => p.names.length === 0)) throw new Error(`there is nothing to approve for ${name}. ${result.reason.replace(/^patient-zero: /, '')}`);
  const { texts } = result.parts.find((p) => p.about)?.about ?? {};
  return [{ label: name, records: {}, prints: result.answer.prints, lines: [...result.reason.split('\n'), 'A yes covers installing exactly these files, for one day.'], blocked: null, texts }];
}

/** An agent's shell has no terminal, so it cannot answer for the user. */
export function needPerson(what) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(`${what} needs a person. Run this in your own terminal.`);
}

async function askInTerminal(question) {
  needPerson('approving');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(?:es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

/** Take back an approval, together with everything approved as part of it. */
export async function revoke(name, { home }) {
  await forgetRecent(home);
  return updateApprovals(home, (doc) => {
    const named = Object.keys(doc.approved).filter((k) => doc.approved[k].name === name);
    const plugins = named.filter((k) => k.startsWith('plugin:')).map((k) => k.slice('plugin:'.length));
    const within = (k) => plugins.some((p) => k.replace(/^\w+:/, '').startsWith(p + path.sep)) || (plugins.length > 0 && k.startsWith(`mcp:plugin:plugin:${name.toLowerCase()}:`)) || (plugins.length > 0 && k.startsWith(`mcp:plugin:plugin:${name}:`));
    const all = new Set([...named, ...Object.keys(doc.approved).filter(within)]);
    for (const k of all) delete doc.approved[k];
    return all.size;
  });
}

/**
 * Trust a GitHub owner, or a folder such as one where you write your own skills. A bare name that is
 * also a folder here is refused, because trusting the wrong one trusts a stranger.
 */
export async function setTrust(what, on, { home, cwd }) {
  const owner = /^(?:github:)?([\w-][\w.-]*)$/.exec(what)?.[1];
  const isFolder = (p) => stat(path.resolve(cwd, p)).then((s) => s.isDirectory(), () => false);
  if (owner && !what.startsWith('github:') && (await isFolder(what))) throw new Error(`"${what}" is a folder here and could also be a GitHub account. Say which: ./${what} or github:${what}`);
  if (!owner && on && !(await isFolder(what))) throw new Error(`${what} is not a folder`);
  const value = owner ?? (await realpath(path.resolve(cwd, what)).catch(() => path.resolve(cwd, what)));
  await updateApprovals(home, (doc) => void (doc.trusted = on ? [...new Set([...doc.trusted, value])] : doc.trusted.filter((t) => t !== value)));
  return { value, kind: owner ? 'GitHub account' : 'folder' };
}

/** What each agent already has for this user, for the first run. */
const EXISTING = {
  claude: {
    name: 'Claude Code',
    plugins: ({ home, cwd }) => installedPlugins(home, { cwd }),
    async skills(places) {
      const out = [];
      for (const root of ['.claude/skills', '.agents/skills']) {
        for (const dir of await skillDirs(path.join(places.home, root), 3)) {
          const [target] = (await findSkill(path.basename(dir), places)).filter((t) => t.kind === 'skill');
          if (target) out.push({ ...target, name: path.basename(dir) });
        }
      }
      return out;
    },
    servers: serversOnDisk,
    serverEntry,
    isTrusted: (location, trusted, { home }) => isTrusted(location, trusted, home),
  },
  codex: { name: 'Codex', plugins: codex.plugins, skills: codex.personalSkills, servers: codex.servers, serverEntry: codexServerEntry, isTrusted: codex.isTrustedInCodex },
};

/**
 * What is already installed when the guard is added. Approve what passes, so day one is not all
 * prompts. Never a mod: it could undo the guard, so that takes a yes of its own, trusted or not. That
 * goes for Codex too, which does not load mods, because Claude Code goes by the same approvals.
 */
export async function approveExisting(iocs, { home, codexHome = path.join(home, '.codex'), online = false, agent = 'claude' }) {
  const existing = EXISTING[agent];
  const places = { home, codexHome, cwd: home };
  const passed = [];
  const failed = [];
  const review = [];
  const { approved, trusted } = await loadApprovals(home);
  const add = (entry, name) => {
    if (approved[entry.key]) return;
    if (entry.blocked) failed.push({ name, reason: entry.blocked });
    else if (entry.mods?.length > 0) review.push({ name, reason: `It changes Claude Code itself, with a mod (${clean(entry.mods[0], 60)}), and could switch this guard off. To review it: patient-zero approve <name>` });
    else if (entry.odd?.length > 0) review.push({ name, reason: entry.odd[0] });
    else passed.push({ name, records: entry.records });
  };
  const plugins = await existing.plugins(places);
  for (const plugin of plugins) {
    if ((await existing.isTrusted(plugin.path, trusted, places)) && (await collect(plugin.path)).mods.length === 0) continue;
    add(await pluginEntry(plugin, iocs, home, existing.name), plugin.name);
  }
  // A skill inside one of those was looked at with it. Approving it here would skip that answer.
  const inPlugin = (p) => plugins.some((x) => within(x.path, p));
  const seen = new Set();
  for (const target of await existing.skills(places)) {
    if (seen.has(target.path) || inPlugin(target.path) || (await existing.isTrusted(target.path, trusted, places))) continue;
    seen.add(target.path);
    const result = await inspect(target, iocs);
    const key = keyFor('skill', target.path);
    // Claude Code's plugins above include every skill that brings a mod. The plugins of Codex do not.
    const mods = agent === 'claude' ? [] : result.mods;
    add({ key, records: { [key]: record(result, target) }, blocked: malicious(result, clean(target.name), existing.name)?.reason ?? null, odd: oddities(result, existing.name), mods }, target.name);
  }
  for (const s of await existing.servers({ ...places, plugins })) if (!s.plugin) add(await existing.serverEntry(s, iocs, { online }), `${s.name} (MCP server)`);
  await updateApprovals(home, (doc) => void Object.assign(doc.approved, ...passed.map((p) => p.records)));
  return { passed: passed.map((p) => p.name), review, failed };
}
