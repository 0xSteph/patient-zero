import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { forgetRecent, keyFor, loadApprovals, updateApprovals } from './approvals.js';
import { describe } from './capabilities.js';
import { inspect, isTrusted, malicious, record } from './guard.js';
import { checkServerPackage, describeServer, installedPlugins, pluginServers, serverKey, serverParts, serversOnDisk } from './mcp-servers.js';
import { checkTree, filesUnder } from './repo-check.js';
import { describeAi } from './reporter.js';
import { skillDirs, findSkill } from './skill-finder.js';
import { clean } from './text.js';

/**
 * Everything on this machine that a name could mean.
 * @returns {Promise<Array<{ label: string, key: string, records: Object, lines: string[], blocked: string|null }>>}
 */
export async function lookUp(name, iocs, { home, cwd, online = false }) {
  const out = [];
  for (const target of await findSkill(name, { home, cwd })) {
    const result = await inspect(target, iocs);
    const key = keyFor(target.kind, target.path);
    out.push({ label: `${target.kind} ${target.path}`, key, records: { [key]: record(result, target) }, lines: describe(result.capabilities), blocked: malicious(result, clean(name))?.reason ?? null, odd: oddities(result), texts: result.texts });
  }
  for (const plugin of (await installedPlugins(home)).filter((p) => p.name === name)) out.push(await pluginEntry(plugin, iocs));
  for (const s of (await serversOnDisk({ home, cwd })).filter((x) => x.name === name && !x.plugin)) out.push(await serverEntry(s, iocs, { cwd, online }));
  return out;
}

/** A plugin, together with the skills and MCP servers inside it. */
async function pluginEntry(plugin, iocs) {
  const result = await checkTree(iocs, plugin.path);
  const target = { kind: 'plugin', path: plugin.path };
  const key = keyFor('plugin', plugin.path);
  const records = { [key]: { ...record({ ...result, relFiles: filesUnder(result.files, result.root) }, target), name: clean(plugin.name) } };
  for (const dir of result.skillDirs) records[keyFor('skill', dir)] = record({ relFiles: filesUnder(result.files, dir), capabilities: result.capabilities }, { path: dir });
  for (const s of await pluginServers(plugin)) Object.assign(records, await serverRecord('plugin', `plugin:${plugin.name}:${s.name}`, s));
  return { label: `plugin ${plugin.path}`, key, records, lines: describe(result.capabilities), blocked: malicious(result, clean(plugin.name))?.reason ?? null, odd: oddities(result), texts: result.texts };
}

/** Things worth a look that are not enough to block. */
const oddities = ({ findings }) => findings.filter((f) => f.indicator.severity === 'medium').map((f) => `${f.indicator.description} (${clean(f.artifact.file)})`);

const serverRecord = async (source, name, server) => ({ [serverKey(source, name, [server])]: { name: clean(name), files: await serverParts([server]), at: new Date().toISOString() } });

async function serverEntry(s, iocs, { online }) {
  const inProject = path.basename(s.file) === '.mcp.json';
  const records = inProject ? await serverRecord('project', s.name, s) : { ...(await serverRecord('user', s.name, s)), ...(await serverRecord('local', s.name, s)) };
  const pkg = online ? await checkServerPackage([s.command, ...s.args], iocs) : null;
  return { label: `MCP server in ${s.file}`, key: Object.keys(records)[0], records, lines: [...describeServer(s), ...(pkg && !pkg.malicious ? [pkg.line] : [])], blocked: pkg?.malicious ? `patient-zero blocked this: ${pkg.line}.` : null };
}

/** Show what `name` is and record it as approved if the person at the terminal agrees. */
export async function approve(name, iocs, { home, cwd, print, confirm = askInTerminal, review = async () => null, online = false }) {
  const entries = await lookUp(name, iocs, { home, cwd, online });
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
    approved += 1;
  }
  return approved;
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

/** What is already installed when the guard is added. Approve what passes, so day one is not all prompts. */
export async function approveExisting(iocs, { home, cwd, online = false }) {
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
  const plugins = await installedPlugins(home);
  for (const plugin of plugins) if (!(await isTrusted(plugin.path, trusted, home))) add(await pluginEntry(plugin, iocs), plugin.name);
  const seen = new Set();
  for (const root of ['.claude/skills', '.agents/skills']) {
    for (const dir of await skillDirs(path.join(home, root), 3)) {
      const [target] = (await findSkill(path.basename(dir), { home, cwd: home })).filter((t) => t.kind === 'skill');
      if (!target || seen.has(target.path) || (await isTrusted(target.path, trusted, home))) continue;
      seen.add(target.path);
      const result = await inspect(target, iocs);
      const key = keyFor('skill', target.path);
      add({ key, records: { [key]: record(result, target) }, blocked: malicious(result, clean(path.basename(dir)))?.reason ?? null, odd: oddities(result) }, path.basename(dir));
    }
  }
  for (const s of await serversOnDisk({ home, cwd: home })) if (!s.plugin) add(await serverEntry(s, iocs, { cwd, online }), `${s.name} (MCP server)`);
  await updateApprovals(home, (doc) => void Object.assign(doc.approved, ...passed.map((p) => p.records)));
  return { passed: passed.map((p) => p.name), review, failed };
}
