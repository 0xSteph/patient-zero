import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { opinionLines } from './ai-lines.js';
import { anyVersion, forgetRecent, keyFor, loadApprovals, updateApprovals } from './approvals.js';
import { allVersions } from './approved-elsewhere.js';
import { claudeDir } from './claude-dir.js';
import { collect } from './components.js';
import { facts, inspect, isTrusted, malicious, modWarning, record } from './guard.js';
import { checkServerPackage, describeServer, pluginServers, serverKey, serverName, serverParts, serversOnDisk } from './mcp-servers.js';
import { within } from './mods.js';
import { installedPlugins } from './plugin-finder.js';
import { addedByMarketplace, asLoaded, ENTRY } from './plugin-source.js';
import { checkTree, filesUnder, STARTS, startsPrint } from './repo-check.js';
import { findSkill, realPath, skillDirs } from './skill-finder.js';
import { clean } from './text.js';

/**
 * Everything on this machine that a name could mean.
 * @returns {Promise<Array<{ label: string, key: string, records: Object, lines: string[], blocked: string|null, mods?: string[] }>>}
 */
export async function lookUp(name, iocs, { home, cwd, online = false }) {
  const out = [];
  const plugins = await installedPlugins(home, { cwd, sessionId: '*' });
  const targets = await findSkill(name, { home, cwd });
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
  for (const s of (await serversOnDisk({ home, cwd, plugins })).filter((x) => x.name === name && !x.plugin)) out.push(await serverEntry(s, iocs, { online }));
  return out;
}

/** A plugin, together with the skills and MCP servers inside it. */
async function pluginEntry(plugin, iocs, home) {
  const result = await checkTree(iocs, plugin.path);
  const added = await addedByMarketplace(plugin.path, home);
  const seen = added ? await withAdditions(plugin, added, iocs) : result;
  const target = { kind: 'plugin', path: plugin.path };
  const key = keyFor('plugin', plugin.path);
  const records = { [key]: { ...record({ ...result, relFiles: filesUnder(result.files, result.root) }, target), name: clean(plugin.name) } };
  records[key].files[STARTS] = startsPrint(result);
  if (added) records[key].files[ENTRY] = added.print;
  const starts = [...result.autoruns, ...result.mcp].map(({ rel }) => path.join(result.root, rel));
  for (const dir of result.skillDirs) {
    // One that starts something is looked at the way the guard does it, because scripts elsewhere in the plugin then belong to it.
    const { relFiles } = starts.some((file) => within(dir, file)) ? await inspect({ kind: 'skill', path: dir }, iocs) : { relFiles: filesUnder(result.files, dir) };
    records[keyFor('skill', dir)] = record({ relFiles, capabilities: result.capabilities }, { path: dir });
  }
  for (const s of await pluginServers(plugin)) Object.assign(records, await serverRecord(s));
  return { label: `plugin ${plugin.path}`, key, records, lines: facts(seen), blocked: malicious(seen, clean(plugin.name))?.reason ?? null, odd: oddities(seen), texts: seen.texts, mods: seen.mods };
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

/** Things worth a look that are not enough to block. */
const oddities = ({ findings }) => findings.filter((f) => f.indicator.severity === 'medium').map((f) => `${f.indicator.description} (${clean(f.artifact.file)})`);

const serverRecord = async (s) => ({ [serverKey(s)]: { name: clean(serverName(s)), files: await serverParts(s), at: new Date().toISOString() } });

async function serverEntry(s, iocs, { online }) {
  const records = await serverRecord(s);
  const pkg = await checkServerPackage([s.command, ...s.args], iocs, { online });
  return { label: `MCP server in ${s.file}`, key: Object.keys(records)[0], records, lines: [...describeServer(s), ...(pkg && !pkg.malicious ? [pkg.line] : [])], blocked: pkg?.malicious ? `patient-zero blocked this: ${pkg.line}.` : null };
}

/** Show what `name` is and record it as approved if the person at the terminal agrees. */
export async function approve(name, iocs, { home, cwd, print, confirm = askInTerminal, review = async () => null, online = false }) {
  const entries = await lookUp(name, iocs, { home, cwd, online });
  if (entries.length === 0) throw new Error(`nothing called "${name}" was found. Write a skill, command, plugin or MCP server by its name, and one that belongs to a plugin as plugin:skill. Looked in ${claudeDir(home)}, in your plugins, and from ${cwd}. For something in another project, run this there`);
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
    approved += 1;
  }
  return approved;
}

/** An agent's shell has no terminal, so it cannot answer for the user. */
export function needPerson(what) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(`${what} needs a person. Run this in your own terminal.`);
}

export async function askInTerminal(question) {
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
    // All its versions, since an approval of one is good for what is the same in another.
    const plugins = named.filter((k) => k.startsWith('plugin:')).map((k) => k.slice('plugin:'.length)).map((p) => allVersions(p) ?? p + path.sep);
    const within = (k) => plugins.some((p) => k.replace(/^\w+:/, '').startsWith(p)) || (plugins.length > 0 && k.startsWith(`mcp:plugin:plugin:${name.toLowerCase()}:`)) || (plugins.length > 0 && k.startsWith(`mcp:plugin:plugin:${name}:`));
    const all = new Set([...named, ...Object.keys(doc.approved).filter(within)]);
    // Kept, because install-guard would otherwise approve it again as something that was there already.
    for (const k of all) {
      doc.revoked[k] = { name: doc.approved[k].name, at: new Date().toISOString() };
      delete doc.approved[k];
    }
    return all.size;
  });
}

/** The ways to write a GitHub account, or one of its repositories. */
const GITHUB = /^(@|github:|(?:https?:\/\/)?(?:www\.)?github\.com\/|git@github\.com:|)([\w-][\w.-]*)((?:\/[\w.-]*)*)$/i;

/**
 * Trust a GitHub owner, or a folder such as one where you write your own skills. A bare name that is also a
 * folder or something installed here is refused, because trusting the wrong one trusts a stranger.
 * @returns {Promise<{ value: string, kind: string, changed?: boolean }>} `changed` when trust is taken away: was there any
 */
export async function setTrust(what, on, { home, cwd }) {
  const [, prefix, name, rest] = GITHUB.exec(what) ?? [];
  const owner = name && !rest && /^(?:github:)?$/i.test(prefix) ? name : null;
  const at = path.resolve(cwd, what);
  const folder = await realpath(at).catch(() => at);
  // A folder can be gone by the time somebody takes the trust away.
  const isFolder = (await stat(at).then((s) => s.isDirectory(), () => false)) || (!on && (await loadApprovals(home)).trusted.includes(folder));
  if (owner && !prefix && isFolder) throw new Error(`"${what}" is a folder here and could also be a GitHub account. Say which: ./${what} or github:${what}`);
  if (!owner && !isFolder && name) throw new Error(`"${what}" is not a folder here. Trust is for a folder or for a whole GitHub account. For the account: patient-zero ${on ? 'trust' : 'untrust'} github:${name}`);
  if (!owner && !isFolder && on) throw new Error(`${what} is not a folder`);
  const installed = owner && !prefix && on ? await installedAs(owner, { home, cwd }) : null;
  if (installed) throw new Error(`"${what}" is also a ${installed} on this machine. To approve that: patient-zero approve ${what}. To trust everything from the GitHub account of that name: patient-zero trust github:${what}`);
  const value = owner ?? folder;
  const isIt = (t) => (owner ? t.toLowerCase() === owner.toLowerCase() : t === folder);
  const changed = await updateApprovals(home, (doc) => {
    const others = doc.trusted.filter((t) => !isIt(t));
    const known = others.length < doc.trusted.length;
    if (!on) doc.trusted = others;
    else if (!known) doc.trusted.push(value);
    return known !== on;
  });
  return { value, kind: owner ? 'GitHub account' : 'folder', ...(on ? {} : { changed }) };
}

/** What kind of thing on this machine has this name, or null. */
async function installedAs(name, { home, cwd }) {
  const [skill] = await findSkill(name, { home, cwd });
  if (skill) return skill.kind;
  const plugins = await installedPlugins(home, { cwd, sessionId: '*' });
  if (plugins.some((p) => p.name === name)) return 'plugin';
  return (await serversOnDisk({ home, cwd, plugins })).some((s) => s.name === name) ? 'MCP server' : null;
}

/** The place an approval is for, whether it was given as a skill or as a plugin. */
const placeOf = (key) => anyVersion(key).replace(/^(?:plugin|skill|command):/, '');

/**
 * What is already installed when the guard is added. Approve what passes, so day one is not all
 * prompts. Never a mod: it could undo the guard, so that takes a yes of its own, trusted or not.
 * Nor what the person took back. When it runs again, what arrived in between needs a yes as well. So does a skill
 * that every settings folder shares, when only the one in use is new: it was no part of what the first run approved.
 * @param {{ again?: boolean, confirm?: (names: string[]) => Promise<boolean> }} options `again` when there is a guard
 *   already. `confirm` asks about everything that arrived since, at once
 */
export async function approveExisting(iocs, { home, cwd, online = false, again = false, confirm = async () => false }) {
  let passed = [];
  const failed = [];
  const review = [];
  const revoked = [];
  const { approved, trusted, revoked: takenBack, guarded } = await loadApprovals(home);
  const first = !again && !guarded.includes(claudeDir(home));
  const arrived = ({ shared }) => !first || (shared && guarded.length > 0);
  const left = new Set(Object.keys(takenBack).map(placeOf));
  const add = (entry, name) => {
    if (approved[entry.key]) return;
    if (entry.blocked) failed.push({ name, reason: entry.blocked });
    else if (left.has(placeOf(entry.key))) revoked.push(name);
    else if (entry.mods?.length > 0) review.push({ name, reason: `It changes Claude Code itself, with a mod (${clean(entry.mods[0], 60)}), and could switch this guard off. To review it: patient-zero approve <name>` });
    else if (entry.odd?.length > 0) review.push({ name, reason: entry.odd[0] });
    else passed.push({ name, shared: entry.shared, records: Object.fromEntries(Object.entries(entry.records).filter(([key]) => !left.has(placeOf(key)))) });
  };
  const plugins = await installedPlugins(home, { cwd: home });
  for (const plugin of plugins) {
    if ((await isTrusted(plugin.path, trusted, home)) && (await collect(plugin.path)).mods.length === 0) continue;
    add(await pluginEntry(plugin, iocs, home), plugin.name);
  }
  // A skill inside one of those was looked at with it. Approving it here would skip that answer.
  const inPlugin = (p) => plugins.some((x) => within(x.path, p));
  const seen = new Set();
  const ownDir = await realPath(claudeDir(home));
  for (const root of [path.join(claudeDir(home), 'skills'), path.join(home, '.agents/skills')]) {
    for (const dir of await skillDirs(root, 3)) {
      const [target] = (await findSkill(path.basename(dir), { home, cwd: home })).filter((t) => t.kind === 'skill');
      if (!target || seen.has(target.path) || inPlugin(target.path) || (await isTrusted(target.path, trusted, home))) continue;
      seen.add(target.path);
      const result = await inspect(target, iocs);
      const key = keyFor('skill', target.path);
      add({ key, shared: !within(ownDir, target.path), records: { [key]: record(result, target) }, blocked: malicious(result, clean(path.basename(dir)))?.reason ?? null, odd: oddities(result) }, path.basename(dir));
    }
  }
  for (const s of await serversOnDisk({ home, cwd: home, plugins })) if (!s.plugin) add(await serverEntry(s, iocs, { online }), `${s.name} (MCP server)`);
  const names = passed.filter(arrived).map((p) => p.name);
  const waiting = names.length === 0 || (await confirm(names)) ? [] : names;
  if (waiting.length > 0) passed = passed.filter((p) => !arrived(p));
  await updateApprovals(home, (doc) => {
    Object.assign(doc.approved, ...passed.map((p) => p.records));
    doc.guarded = [...new Set([...doc.guarded, claudeDir(home)])];
  });
  return { passed: passed.map((p) => p.name), waiting, revoked, review, failed };
}
