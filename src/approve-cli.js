import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import * as codex from './agents/codex.js';
import { opinionLines } from './ai-lines.js';
import { allowPrints, anyVersion, forgetRecent, keyFor, loadApprovals, rememberGuarded, sealApprovals, sealTrust, stillCounts, stoppedEarlier, updateApprovals, withoutSeal } from './approvals.js';
import { allVersions, approvedElsewhere } from './approved-elsewhere.js';
import { DOWNLOAD_AND_RUN } from './capabilities.js';
import { claudeDir } from './claude-dir.js';
import { collect } from './components.js';
import { facts, inspect, isTrusted, malicious, modWarning, oddities, record } from './guard.js';
import { watchFolder } from './guard-watch.js';
import { judgePlugin } from './judge.js';
import { checkServerPackage, commandsOf, describeServer, pluginServers, serverKey, serverName, serverParts, serversOnDisk } from './mcp-servers.js';
import { within } from './mods.js';
import { describeUnread, relativeTo } from './paths.js';
import { installedPlugins } from './plugin-finder.js';
import { ENTRY } from './plugin-source.js';
import { filesUnder, STARTS, startsPrint } from './repo-check.js';
import { elsewhere, findSkill, realPath, skillDirs } from './skill-finder.js';
import { clean } from './text.js';

/**
 * What a name can mean on this machine, whichever agent it belongs to. All commands here go by this, so that one takes
 * back or refuses to trust what another one approves under the same name.
 * @returns {Promise<{ skills: Object[], plugins: Object[], servers: Object[], codexServers: Object[], agentsFor: (path: string) => string[] }>}
 *   `plugins` are all there are. `agentsFor` names those that use the skill or plugin in a folder
 */
async function meaning(name, { home, cwd, codexHome = path.join(home, '.codex') }) {
  const inCodex = { home, cwd, codexHome };
  const ofClaude = await installedPlugins(home, { cwd, sessionId: '*' });
  const byPath = await skillAt(name, { home, cwd });
  const found = [
    { agent: EXISTING.claude.name, used: await exists(claudeDir(home)), skills: await findSkill(name, { home, cwd }), plugins: ofClaude },
    { agent: EXISTING.codex.name, used: await exists(codexHome), skills: await codex.findSkills(name, inCodex), plugins: await codex.plugins(inCodex) },
  ];
  // Both agents read ~/.agents/skills. One folder is one entry.
  const once = (items) => items.filter((a, i) => items.findIndex((b) => b.path === a.path) === i);
  const agentsFor = (at) => {
    const all = found.filter((f) => [...f.skills, ...f.plugins, ...byPath].some((x) => x.path === at));
    // One that nobody uses here has no say.
    const here = all.filter((f) => f.used);
    return (here.length > 0 ? here : all.slice(0, 1)).map((f) => f.agent);
  };
  return {
    skills: once([...found.flatMap((f) => f.skills), ...byPath]),
    plugins: once(found.flatMap((f) => f.plugins)),
    servers: (await serversOnDisk({ home, cwd, plugins: ofClaude })).filter((x) => x.name === name),
    codexServers: (await codex.servers(inCodex)).filter((x) => x.name === name),
    agentsFor,
  };
}

/**
 * Everything that a name could mean, looked at.
 * @returns {Promise<Array<{ label: string, key: string, records: Object, lines: string[], blocked: string|null, open?: string, mods?: string[] }>>}
 *   `open` says what could not be looked up, although it should have been
 */
export async function lookUp(name, iocs, { home, cwd, codexHome, online = false, fetchFn }) {
  const how = { home, online, fetchFn };
  const out = [];
  const { skills: targets, plugins, servers, codexServers, agentsFor } = await meaning(name, { home, cwd, codexHome });
  // A skill folder can also be a plugin. Look at it once, as the plugin, which covers the skill too.
  const also = new Set(targets.map((t) => t.path));
  const isPlugin = new Set(plugins.map((p) => p.path));
  for (const target of targets.filter((t) => !isPlugin.has(t.path))) {
    out.push({ ...(await skillEntry(target, iocs, how, clean(name), agentsFor(target.path))), label: `${target.kind} ${target.path}` });
  }
  // `plugin:tools:search` is what the guard calls a server that the plugin "tools" brings.
  for (const plugin of plugins.filter((p) => p.name === name || name.startsWith(`plugin:${p.name}:`) || also.has(p.path))) out.push(await pluginEntry(plugin, iocs, how, agentsFor(plugin.path)));
  for (const s of servers.filter((x) => !x.plugin)) out.push(await serverEntry(s, iocs, how));
  for (const s of codexServers) out.push(await codexServerEntry(s, iocs, how));
  return out;
}

const exists = (p) => stat(p).then(() => true, () => false);
const IS_PATH = /^(?:\.{1,2}(?:[\\/]|$)|[\\/~]|[A-Za-z]:[\\/])/;

/** The skill in a folder that is given by its path. That is how the guard for Codex names one no agent loads from there. */
async function skillAt(name, { home, cwd }) {
  if (!IS_PATH.test(name) || name.includes('\0')) return [];
  const dir = path.resolve(cwd, name.replace(/^~(?=[\\/]|$)/, () => home));
  if (elsewhere(dir, cwd) || !(await stat(path.join(dir, 'SKILL.md')).then((s) => s.isFile(), () => false))) return [];
  return [{ kind: 'skill', path: await realpath(dir) }];
}

/**
 * What every entry says about the thing that was checked. `agents` are the names of those that use it. The guard goes on
 * blocking what is malicious for one of them, whatever is approved. When that is all of them, there is nothing to approve.
 */
function verdictOn(result, name, agents) {
  const blocks = agents.map((agent) => ({ agent, reason: malicious(result, name, agent)?.reason })).filter((b) => b.reason);
  const everywhere = blocks.length === agents.length;
  const lines = [...facts(result), ...(everywhere ? [] : blocks.map((b) => `Stays blocked in ${b.agent}, whatever you answer`))];
  return { lines, blocked: everywhere ? blocks[0].reason : null, odd: oddities(result, agents.length === 1 ? agents[0] : undefined), open: result.doubts[0], texts: result.texts, mods: result.mods ?? [] };
}

/** A skill or a command. */
async function skillEntry(target, iocs, how, name, agents) {
  const result = await inspect(target, iocs, how);
  const key = keyFor(target.kind, target.path);
  return { key, records: { [key]: record(result, target) }, ...verdictOn(result, name, agents) };
}

const COMMAND = /(?:^|\/)commands\/.+\.md$/i;

/** A plugin, together with the skills, commands and MCP servers inside it. */
async function pluginEntry(plugin, iocs, how, agents) {
  const result = await judgePlugin(iocs, plugin, how);
  const target = { kind: 'plugin', path: plugin.path };
  const key = keyFor('plugin', plugin.path);
  const records = { [key]: { ...record({ ...result, relFiles: filesUnder(result.files, result.root) }, target), name: clean(plugin.name) } };
  // What the marketplace adds is in none of its files, so it is written down separately.
  records[key].files[STARTS] = startsPrint(result.itself);
  if (result.added) records[key].files[ENTRY] = result.added.print;
  const starts = [...result.itself.autoruns, ...result.itself.mcp].map(({ rel }) => path.join(result.root, rel));
  for (const dir of result.skillDirs) {
    // One that starts something is looked at the way the guard does it, because scripts elsewhere in the plugin then belong to it.
    const { relFiles } = starts.some((file) => within(dir, file)) ? await inspect({ kind: 'skill', path: dir }, iocs) : { relFiles: filesUnder(result.files, dir) };
    records[keyFor('skill', dir)] = record({ relFiles, capabilities: result.capabilities }, { path: dir });
  }
  for (const [file, sha] of result.files) {
    if (!within(result.root, file) || !COMMAND.test(relativeTo(result.root, file))) continue;
    const { relFiles } = starts.includes(file) ? await inspect({ kind: 'command', path: file }, iocs) : { relFiles: { [path.basename(file)]: sha } };
    records[keyFor('command', file)] = record({ relFiles, capabilities: result.capabilities }, { path: file });
  }
  const unread = [];
  for (const s of await pluginServers(plugin, how.home, { onUnread: (u) => unread.push(u) })) Object.assign(records, await serverRecord(s));
  // Codex starts such a plugin anyway, and stopping its servers for good would stop all others with them. So the person decides.
  const isTold = agents.every((a) => a === EXISTING.codex.name);
  const told = isTold ? unread.map((u) => `patient-zero could not read ${clean(describeUnread(u))}, so nobody knows which MCP servers it starts`) : [];
  const errors = result.errors.filter((e) => !isTold || !unread.some((u) => u.error === e));
  const verdict = verdictOn({ ...result, errors }, clean(plugin.name), agents);
  return { label: `plugin ${plugin.path}`, key, records, ...verdict, odd: [...told, ...verdict.odd] };
}

const serverRecord = async (s, name = serverName(s)) => ({ [serverKey(s)]: { name: clean(name), files: await serverParts(s), at: new Date().toISOString() } });

async function serverEntry(s, iocs, { online, fetchFn, name }) {
  const records = await serverRecord(s, name);
  const pkg = await checkServerPackage([s.command, ...s.args], iocs, { online, fetchFn, server: s });
  return { label: `MCP server in ${s.file}`, key: Object.keys(records)[0], records, lines: [...describeServer(s, Object.values(records)[0].files), ...(pkg && !pkg.malicious ? [pkg.line] : [])], blocked: pkg?.malicious ? `patient-zero blocked this: ${pkg.line}.` : null, open: pkg?.failed ? pkg.line.replace(/^Package\s+/, '') : undefined };
}

/** Codex has one kind of name for a server, also when a plugin brings it. */
async function codexServerEntry(s, iocs, how) {
  const entry = await serverEntry(s, iocs, { ...how, name: s.name });
  const blocked = commandsOf(s).some((c) => DOWNLOAD_AND_RUN.test(c)) ? `The MCP server "${clean(s.name)}" downloads code and runs it.` : entry.blocked;
  return { ...entry, label: `Codex ${entry.label}`, blocked };
}

/** Show what `name` is and record it as approved if the person at the terminal agrees. */
export async function approve(name, iocs, { home, cwd, codexHome, print, confirm = askInTerminal, review = async () => null, online = false, fetchFn }) {
  const entries = [...(await lookUp(name, iocs, { home, cwd, codexHome, online, fetchFn })), ...(await stoppedByName(name, home))];
  const source = () => notInstalled(name, iocs, { home, cwd, codexHome, online, fetchOptions: { fetchFn } });
  if (entries.length === 0) entries.push(...(await source()));
  else if (IS_PATH.test(name)) {
    // The same folder can be what an install was stopped for. One yes is for both.
    const [install] = await source().catch(() => []);
    if (install?.prints) for (const entry of entries) if (!entry.blocked) Object.assign(entry, { prints: install.prints, lines: [...entry.lines, 'A yes also covers installing exactly these files, for one day.'] });
  }
  if (entries.length === 0) throw new Error(`nothing called "${name}" was found. Write a skill, command, plugin or MCP server by its name, and one that belongs to a plugin as plugin:skill. Looked in ${claudeDir(home)} and ${codexHome ?? path.join(home, '.codex')}, in your plugins, and from ${cwd}. For something in another project, run this there`);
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

export async function askInTerminal(question) {
  needPerson('approving');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(?:es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

/**
 * The approvals that count for what `approve` finds under this name. That can be another name than the one they are kept
 * under: a path, the folder of a link, or what a skill calls itself.
 */
async function approvalsFor(name, where) {
  const { approved } = await loadApprovals(where.home);
  const { skills, plugins, servers, codexServers } = await meaning(name, where);
  const keys = new Set([...servers, ...codexServers].map(serverKey));
  // For Claude Code, a skill of the user's own counts by the last part of "plugin:skill" too. Nobody means that one when the plugin has it.
  const ofPlugin = skills.filter((s) => plugins.some((p) => name.startsWith(`${p.name}:`) && within(p.path, s.path)));
  for (const { path: at } of [...(ofPlugin.length > 0 ? ofPlugin : skills), ...plugins.filter((p) => p.name === name)]) {
    // A folder of skills can hold a plugin, and that can be approved as either.
    for (const kind of ['skill', 'command', 'plugin']) {
      const others = await approvedElsewhere(kind, at, approved);
      for (const key of [keyFor(kind, at), ...Object.keys(approved).filter((k) => others.includes(approved[k]))]) keys.add(key);
    }
  }
  return keys;
}

/** Take back an approval, together with everything approved as part of it. */
export async function revoke(name, { home, cwd = process.cwd(), codexHome }) {
  await forgetRecent(home);
  const meant = await approvalsFor(name, { home, cwd, codexHome });
  return updateApprovals(home, (doc) => {
    const named = Object.keys(doc.approved).filter((k) => doc.approved[k].name === name || meant.has(k));
    const ofPlugins = named.filter((k) => k.startsWith('plugin:'));
    // All its versions, since an approval of one is good for what is the same in another.
    const plugins = ofPlugins.map((k) => k.slice('plugin:'.length)).map((p) => allVersions(p) ?? p + path.sep);
    const names = ofPlugins.map((k) => doc.approved[k].name).flatMap((n) => [n, n.toLowerCase()]);
    const within = (k) => plugins.some((p) => k.replace(/^\w+:/, '').startsWith(p)) || names.some((n) => k.startsWith(`mcp:plugin:plugin:${n}:`));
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
export async function setTrust(what, on, { home, cwd, codexHome }) {
  const [, prefix, name, rest] = GITHUB.exec(what) ?? [];
  const owner = name && !rest && /^(?:github:)?$/i.test(prefix) ? name : null;
  // PowerShell leaves the ~ as it is.
  const at = path.resolve(cwd, what.replace(/^~(?=[\\/]|$)/, () => home));
  const folder = await realpath(at).catch(() => at);
  // A folder can be gone by the time somebody takes the trust away.
  const isFolder = (await stat(at).then((s) => s.isDirectory(), () => false)) || (!on && (await loadApprovals(home)).trusted.includes(folder));
  if (owner && !prefix && isFolder) throw new Error(`"${what}" is a folder here and could also be a GitHub account. Say which: ./${what} or github:${what}`);
  if (!owner && !isFolder && name) throw new Error(`"${what}" is not a folder here. Trust is for a folder or for a whole GitHub account. For the account: patient-zero ${on ? 'trust' : 'untrust'} github:${name}`);
  if (!owner && !isFolder && on) throw new Error(`${what} is not a folder`);
  const installed = owner && !prefix && on ? await installedAs(owner, { home, cwd, codexHome }) : null;
  if (installed) throw new Error(`"${what}" is also a ${installed} on this machine. To approve that: patient-zero approve ${what}. To trust everything from the GitHub account of that name: patient-zero trust github:${what}`);
  const value = owner ?? folder;
  const isIt = (t) => (owner ? t.toLowerCase() === owner.toLowerCase() : t === folder);
  await sealTrust(home, value, on, isIt);
  const changed = await updateApprovals(home, (doc) => {
    const others = doc.trusted.filter((t) => !isIt(t));
    const known = others.length < doc.trusted.length;
    doc.trusted = on ? [...others, value] : others;
    return known !== on;
  });
  return { value, kind: owner ? 'GitHub account' : 'folder', ...(on ? {} : { changed }) };
}

/** What kind of thing on this machine has this name, or null. */
async function installedAs(name, where) {
  const { skills, plugins, servers, codexServers } = await meaning(name, where);
  if (skills.length > 0) return skills[0].kind;
  if (plugins.some((p) => p.name === name)) return 'plugin';
  return servers.length + codexServers.length > 0 ? 'MCP server' : null;
}

/** The place an approval is for, whether it was given as a skill or as a plugin. */
const locationOf = (key) => anyVersion(key).replace(/^(?:plugin|skill|command):/, '');

/** What each agent already has for this user, for the first run. `dir` is its own folder. */
const EXISTING = {
  claude: {
    name: 'Claude Code',
    dir: ({ home }) => claudeDir(home),
    plugins: ({ home, cwd }) => installedPlugins(home, { cwd }),
    async skills(places) {
      const out = [];
      for (const root of [path.join(claudeDir(places.home), 'skills'), path.join(places.home, '.agents/skills')]) {
        for (const dir of await skillDirs(root, 3)) {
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
  codex: { name: 'Codex', dir: ({ codexHome }) => codexHome, plugins: codex.plugins, skills: codex.personalSkills, servers: codex.servers, serverEntry: codexServerEntry, isTrusted: codex.isTrustedInCodex },
};

/**
 * From now on only approvals that patient-zero wrote itself count. When this is the update that brings that, nothing older
 * has a seal, and all of it is kept. At any other time something else wrote what has none. A script can take the guard out
 * and add an approval in one go, and the person who then puts the guard back must not make that approval good.
 * @param {{ update: boolean, confirm?: (names: string[]) => Promise<boolean> }} options `update` when an older guard is there
 * @returns {Promise<string[]>} what does not count, when nobody could be asked
 */
export async function sealExisting(home, { update, confirm }) {
  const { on, names } = await withoutSeal(home);
  if (names.length === 0 || (!on && update)) await sealApprovals(home, 'keep');
  else if (confirm) await sealApprovals(home, (await confirm(names)) ? 'keep' : 'drop');
  else {
    await sealApprovals(home, 'leave');
    return names;
  }
  return [];
}

/**
 * What is already installed when the guard is added. Approve what passes, so day one is not all
 * prompts. Never a mod: it could undo the guard, so that takes a yes of its own, trusted or not. That
 * goes for Codex too, which does not load mods, because Claude Code goes by the same approvals.
 * Nor what the person took back. When it runs again, what arrived in between needs a yes as well. So does a skill
 * that every settings folder shares, when only the one in use is new: it was no part of what the first run approved.
 * @param {{ again?: boolean, confirm?: (names: string[]) => Promise<boolean> }} options `again` when there is a guard
 *   already. `confirm` asks about everything that arrived since, at once
 */
export async function approveExisting(iocs, { home, codexHome = path.join(home, '.codex'), online = false, fetchFn, agent = 'claude', again = false, confirm = async () => false }) {
  const how = { home, online, fetchFn };
  const existing = EXISTING[agent];
  const places = { home, codexHome, cwd: home };
  const folder = existing.dir(places);
  let passed = [];
  const failed = [];
  const review = [];
  const revoked = [];
  const { approved, trusted, revoked: takenBack, guarded } = await loadApprovals(home);
  // A guard was running here, and nothing is known about it any more. The person is putting back what a script took out.
  // One for the whole machine only leaves marks.
  const wasCleared = guarded.length === 0 && (await readdir(watchFolder(home)).then((names) => names.length === 0 || names.some((n) => !n.endsWith('.runs')), () => false));
  const first = !again && !wasCleared && !guarded.includes(folder);
  const arrived = ({ shared }) => !first || (shared && guarded.length > 0);
  const left = new Set(Object.keys(takenBack).map(locationOf));
  const add = (entry, name) => {
    if (approved[entry.key]) return;
    if (entry.blocked) failed.push({ name, reason: entry.blocked });
    else if (left.has(locationOf(entry.key))) revoked.push(name);
    else if (entry.mods?.length > 0) review.push({ name, reason: `It changes Claude Code itself, with a mod (${clean(entry.mods[0], 60)}), and could switch this guard off.`, how: 'To review it: patient-zero approve <name>' });
    else if (entry.odd?.length > 0) review.push({ name, reason: entry.odd[0] });
    // Nobody is there to weigh it, and without the answer this is not something that passed.
    else if (entry.open) review.push({ name, reason: `Not approved, because this is still open: ${entry.open}` });
    else passed.push({ name, shared: entry.shared, records: Object.fromEntries(Object.entries(entry.records).filter(([key]) => !left.has(locationOf(key)))) });
  };
  const plugins = await existing.plugins(places);
  for (const plugin of plugins) {
    if ((await existing.isTrusted(plugin.path, trusted, places)) && (await collect(plugin.path)).mods.length === 0) continue;
    add(await pluginEntry(plugin, iocs, how, [existing.name]), plugin.name);
  }
  // A skill inside one of those was looked at with it. Approving it here would skip that answer.
  const inPlugin = (p) => plugins.some((x) => within(x.path, p));
  const seen = new Set();
  const ownDir = await realPath(folder);
  for (const target of await existing.skills(places)) {
    if (seen.has(target.path) || inPlugin(target.path) || (await existing.isTrusted(target.path, trusted, places))) continue;
    seen.add(target.path);
    add({ ...(await skillEntry(target, iocs, how, clean(target.name), [existing.name])), shared: !within(ownDir, target.path) }, target.name);
  }
  for (const s of await existing.servers({ ...places, plugins })) if (!s.plugin) add(await existing.serverEntry(s, iocs, how), `${s.name} (MCP server)`);
  const names = passed.filter(arrived).map((p) => p.name);
  const waiting = names.length === 0 || (await confirm(names)) ? [] : names;
  if (waiting.length > 0) passed = passed.filter((p) => !arrived(p));
  await updateApprovals(home, (doc) => {
    Object.assign(doc.approved, ...passed.map((p) => p.records));
    doc.guarded = [...new Set([...doc.guarded, folder])];
  });
  await rememberGuarded(home, folder);
  return { passed: passed.map((p) => p.name), waiting, revoked, review, failed };
}
