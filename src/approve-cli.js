import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import * as codex from './agents/codex.js';
import { allowPrints, keyFor, loadApprovals, stoppedEarlier, updateApprovals } from './approvals.js';
import { describe, DOWNLOAD_AND_RUN } from './capabilities.js';
import { inspect, installedPlugins, isTrusted, malicious, record, reviewSource, serverPrint, serversOnDisk } from './guard.js';
import { checkTree, filesUnder, fingerprint } from './repo-check.js';
import { describeAi } from './reporter.js';
import { skillDirs, findSkill } from './skill-finder.js';
import { clean } from './text.js';

/**
 * Everything on this machine that a name could mean, whichever agent it belongs to.
 * @returns {Promise<Array<{ label: string, key: string, records: Object, lines: string[], blocked: string|null }>>}
 */
export async function lookUp(name, iocs, { home, cwd, codexHome }) {
  const out = [];
  const places = { home, cwd, codexHome };
  // Both agents read ~/.agents/skills. One skill is one entry.
  const targets = new Map([...(await findSkill(name, places)), ...(await codex.findSkills(name, places))].map((t) => [t.path, t]));
  for (const target of targets.values()) out.push(await skillEntry(target, iocs, name));
  for (const plugin of (await installedPlugins(home)).filter((p) => p.name === name)) out.push(await pluginEntry(plugin, iocs));
  for (const plugin of (await codex.plugins(places)).filter((p) => p.name === name)) out.push(await pluginEntry(plugin, iocs, codexServerRecords));
  for (const s of (await serversOnDisk({ home, cwd })).filter((x) => x.name === name && !x.plugin)) out.push(serverEntry(s, { home, cwd }));
  out.push(...codexServerEntries((await codex.servers(places)).filter((s) => s.name === name)));
  return out;
}

async function skillEntry(target, iocs, name) {
  const result = await inspect(target, iocs);
  const key = keyFor(target.kind, target.path);
  return { label: `${target.kind} ${target.path}`, key, records: { [key]: record(result, target) }, lines: describe(result.capabilities), blocked: malicious(result, clean(name))?.reason ?? null, odd: oddities(result), texts: result.texts };
}

/** A plugin, together with the skills and MCP servers inside it. */
async function pluginEntry(plugin, iocs, serverRecords = claudeServerRecords) {
  const result = await checkTree(iocs, plugin.path);
  const target = { kind: 'plugin', path: plugin.path };
  const key = keyFor('plugin', plugin.path);
  const records = { [key]: { ...record({ ...result, relFiles: filesUnder(result.files, result.root) }, target), name: clean(plugin.name) } };
  for (const dir of result.skillDirs) records[keyFor('skill', dir)] = record({ relFiles: filesUnder(result.files, dir), capabilities: result.capabilities }, { path: dir });
  Object.assign(records, ...serverRecords(result.mcp, plugin));
  return { label: `plugin ${plugin.path}`, key, records, lines: describe(result.capabilities), blocked: malicious(result, clean(plugin.name))?.reason ?? null, odd: oddities(result), texts: result.texts };
}

/** Things worth a look that are not enough to block. */
const oddities = ({ findings }) => findings.filter((f) => f.indicator.severity === 'medium').map((f) => `${f.indicator.description} (${clean(f.artifact.file)})`);

function serverRecord(source, name, servers, cwd) {
  return { [keyFor('mcp', `${source}:${name}:${source === 'project' ? path.resolve(cwd) : ''}`)]: { name: clean(name), files: { server: serverPrint(servers) }, at: new Date().toISOString() } };
}
const claudeServerRecords = (servers, plugin) => servers.map((s) => serverRecord('plugin', `plugin:${plugin.name}:${s.name}`, [s], ''));
const codexServerRecords = (servers, plugin) => codex.byName(servers.map((s) => ({ ...s, where: plugin.path }))).map(([name, found]) => codex.serverRecord(name, found));

/** Codex merges the places that configure one server, so they are approved together. */
function codexServerEntries(servers) {
  return codex.byName(servers).map(([name, found]) => {
    const records = codex.serverRecord(name, found);
    const blocked = found.some((s) => DOWNLOAD_AND_RUN.test(s.command)) ? `The MCP server "${clean(name)}" downloads code and runs it.` : null;
    return { label: `Codex MCP server in ${[...new Set(found.map((s) => s.file))].join(' and ')}`, key: Object.keys(records)[0], records, lines: found.map((s) => `Starts       ${clean(s.url ?? s.command)}`), blocked };
  });
}

function serverEntry(s, { home, cwd }) {
  const inProject = path.basename(s.file) === '.mcp.json';
  const records = inProject ? serverRecord('project', s.name, [s], cwd) : { ...serverRecord('user', s.name, [s], ''), ...serverRecord('local', s.name, [s], '') };
  return { label: `MCP server in ${s.file}`, key: Object.keys(records)[0], records, lines: [`Starts       ${clean(s.url ?? s.command)}`], blocked: null };
}

/** Show what `name` is and record it as approved if the person at the terminal agrees. */
export async function approve(name, iocs, { home, cwd, codexHome, fetchOptions, print, confirm = askInTerminal, review = async () => null }) {
  const entries = await lookUp(name, iocs, { home, cwd, codexHome });
  if (entries.length === 0) entries.push(...(await notInstalled(name, iocs, { home, cwd, fetchOptions })));
  if (entries.length === 0) throw new Error(`nothing called "${name}" was found on this machine`);
  let approved = 0;
  for (const entry of entries) {
    print(`\n${entry.label}\n${[...(entry.odd ?? []).map((o) => `Look at this: ${o}`), ...entry.lines].map((l) => `  ${l}`).join('\n')}\n`);
    if (entry.blocked) {
      print(`\n${entry.blocked}\nThis cannot be approved.\n`);
      continue;
    }
    const ai = entry.texts?.size > 0 ? await review(entry.texts) : null;
    if (ai) print(`\nAI second opinion\n${[...describeAi(ai), ...ai.findings.map((f) => `- ${f.indicator.severity === 'low' ? 'Possibly: ' : ''}${f.indicator.description} (${clean(f.artifact.file)})`)].map((l) => `  ${l}`).join('\n')}\n`);
    if (!(await confirm('Approve this? [y/N] '))) continue;
    await updateApprovals(home, (doc) => void Object.assign(doc.approved, entry.records));
    if (entry.prints) await allowPrints(home, entry.prints);
    approved += 1;
  }
  return approved;
}

/** A source to install from, or something the guard stopped earlier that has no files here. */
async function notInstalled(name, iocs, { home, cwd, fetchOptions }) {
  const stopped = await stoppedEarlier(home, name);
  if (stopped) return [{ label: name, records: stopped.records, lines: [stopped.reason], blocked: null }];
  if (!/[\\/]/.test(name)) return [];
  const result = await reviewSource(name, iocs, { home, cwd, fetchOptions });
  if (result.decision === 'allow') throw new Error(`${name} is already approved or trusted`);
  const lines = result.decision === 'ask' ? [...result.reason.split('\n'), 'A yes covers installing exactly these files, for one day.'] : [];
  return [{ label: name, records: {}, prints: [...(result.answer?.prints ?? []), result.whole], lines, blocked: result.decision === 'block' ? result.reason : null, texts: result.texts }];
}

async function askInTerminal(question) {
  // An agent's shell has no terminal, so it cannot answer for the user.
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('approving needs a person. Run this in your own terminal.');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(?:es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

export async function revoke(name, { home }) {
  return updateApprovals(home, (doc) => {
    const keys = Object.keys(doc.approved).filter((k) => doc.approved[k].name === name);
    for (const k of keys) delete doc.approved[k];
    return keys.length;
  });
}

/** Trust a GitHub owner, or a folder such as one where you write your own skills. */
export async function setTrust(what, on, { home, cwd }) {
  const value = /^[\w.-]+$/.test(what) && what !== '.' && what !== '..' ? what : await realpath(path.resolve(cwd, what)).catch(() => path.resolve(cwd, what));
  await updateApprovals(home, (doc) => void (doc.trusted = on ? [...new Set([...doc.trusted, value])] : doc.trusted.filter((t) => t !== value)));
  return value;
}

/** What each agent already has for this user, for the first run. */
const EXISTING = {
  claude: {
    plugins: ({ home }) => installedPlugins(home),
    async skills({ home }) {
      const out = [];
      for (const root of ['.claude/skills', '.agents/skills']) {
        for (const dir of await skillDirs(path.join(home, root), 3)) {
          const target = (await findSkill(path.basename(dir), { home, cwd: home })).find((t) => t.kind === 'skill');
          if (target) out.push({ ...target, name: path.basename(dir) });
        }
      }
      return out;
    },
    servers: async ({ home }, cwd) => (await serversOnDisk({ home, cwd: home })).filter((s) => !s.plugin).map((s) => ({ name: s.name, entry: serverEntry(s, { home, cwd }) })),
    isTrusted: (location, trusted, { home }) => isTrusted(location, trusted, home),
    serverRecords: claudeServerRecords,
  },
  codex: {
    plugins: codex.plugins,
    skills: codex.personalSkills,
    servers: async (places) => codex.byName((await codex.servers(places)).filter((s) => !s.plugin)).map(([name, found]) => ({ name, entry: codexServerEntries(found)[0] })),
    isTrusted: codex.isTrustedInCodex,
    serverRecords: codexServerRecords,
  },
};

/** What is already installed when the guard is added. Approve what passes, so day one is not all prompts. */
export async function approveExisting(iocs, { home, cwd, codexHome = path.join(home, '.codex'), agent = 'claude' }) {
  const existing = EXISTING[agent];
  const places = { home, codexHome, cwd: home };
  const passed = [];
  const failed = [];
  const review = [];
  const { approved, trusted } = await loadApprovals(home);
  const add = (entry, name) => {
    if (approved[entry.key]) return;
    if (entry.blocked) failed.push({ name, reason: entry.blocked });
    else if (entry.odd?.length > 0) review.push({ name, reason: entry.odd[0] });
    else passed.push({ name, records: entry.records });
  };
  for (const plugin of await existing.plugins(places)) if (!(await existing.isTrusted(plugin.path, trusted, places))) add(await pluginEntry(plugin, iocs, existing.serverRecords), plugin.name);
  const seen = new Set();
  for (const target of await existing.skills(places)) {
    if (seen.has(target.path) || (await existing.isTrusted(target.path, trusted, places))) continue;
    seen.add(target.path);
    add(await skillEntry(target, iocs, target.name), target.name);
  }
  for (const { name, entry } of await existing.servers(places, cwd)) add(entry, `${name} (MCP server)`);
  await updateApprovals(home, (doc) => void Object.assign(doc.approved, ...passed.map((p) => p.records)));
  return { passed: passed.map((p) => p.name), review, failed };
}
