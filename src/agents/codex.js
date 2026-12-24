import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { keyFor, loadApprovals, rememberQuestion, stateDir } from '../approvals.js';
import { collect } from '../components.js';
import { ALLOW, ask, block, checkInstalled, checkServers, combine, each, FOR_AGENT, isInAny, isTrusted, isTrustedOwner, JUST_SHOWS, notApproved, pathsIn, pluginsBelow, pluginSource, real, serverPrint, shellCommand } from '../guard.js';
import { parseJsonc } from '../jsonc.js';
import { isReadOnly, nestedCommands, onlyLists, shellWords } from '../shell-commands.js';
import { skillDirs } from '../skill-finder.js';
import { clean } from '../text.js';

/**
 * OpenAI's Codex CLI, on top of the decisions in guard.js. Two things are different from Claude Code:
 *   - its hooks can stop something but cannot ask, so a question becomes a block that names the
 *     command to run in a terminal
 *   - it has no event for loading a skill, so naming one in a prompt or reading its SKILL.md counts
 *
 * Event names, fields and folders come from https://learn.chatgpt.com/docs/hooks.md and
 * https://learn.chatgpt.com/docs/build-skills.md, checked against openai/codex at rust-v0.180.0.
 */

/** The first release where a hook can ask to block when it fails (openai/codex#62831). */
export const MIN_CODEX = '0.173.0';

const PLUGIN_MANIFESTS = ['.codex-plugin/plugin.json', '.claude-plugin/plugin.json', '.cursor-plugin/plugin.json', 'plugin.json'];
const MARKETPLACES = ['.agents/plugins/marketplace.json', '.agents/plugins/api_marketplace.json', '.claude-plugin/marketplace.json', '.cursor-plugin/marketplace.json'];
const SKILL_DEPTH = 6;
/** Codex does look inside node_modules, so the usual list of folders to leave out would hide skills. */
const SKIP = new Set(['.git']);
const HANDS_OFF = 'patient-zero: only the user can change the guard or switch hooks off. Tell them what you wanted to do and let them do it themselves.';

const CODEX = {
  name: 'Codex',
  clis: ['claude', 'codex'],
  onInstall: 'Its MCP servers can start as soon as it is installed.',
  pluginSource: (value, ctx, cli) => (cli === 'codex' ? marketplacePlugin(value, ctx) : pluginSource(value, ctx.home)),
  isTrusted: isTrustedInCodex,
  namedSkills,
  /** Codex loads a skill by reading it, so only a listing of file names is harmless there. */
  mayLook: async (command, dir, ctx) => isReadOnly(command) && (onlyLists(command) || !(await isLoadable(dir, ctx))),
};

/** @param {{ home: string, cwd?: string, codexHome?: string }} options `codexHome` is CODEX_HOME, when the user has moved it */
const context = ({ iocs = null, home, codexHome, cwd = process.cwd(), fetchOptions = {} }) => ({ iocs, home, codexHome: codexHome ?? path.join(home, '.codex'), cwd, fetchOptions, agent: CODEX });

/**
 * @param {Object} event hook input from Codex
 * @param {Object} iocs
 * @param {{ home: string, codexHome?: string, fetchOptions?: Object, platform?: string }} options
 * @returns {Promise<{ decision: 'allow'|'block', reason?: string }>}
 */
export async function evaluate(event, iocs, { platform = process.platform, ...options }) {
  const ctx = context({ ...options, iocs, cwd: event.cwd });
  const typed = event.hook_event_name === 'UserPromptSubmit';
  const result = combine([typed ? await prompt(String(event.prompt ?? ''), ctx) : await toolCall(event, ctx, platform)]);
  if (result.decision === 'ask') return block(`${result.reason}\n${howToAllow(result.answer, ctx, typed)}`);
  // The person reads this one themselves, so drop the advice meant for the agent.
  if (result.decision === 'block' && typed) return block(result.reason.replace(FOR_AGENT, 'Delete it unless you know why it does this.'));
  return result;
}

/** A prompt is answered to the person who typed it, everything else to the agent. */
function howToAllow({ approve, unnamed }, ctx, typed) {
  const commands = [...new Set(approve)].map((n) => `  patient-zero approve ${/^[\w.@:/\\#~+-]+$/.test(n) ? n : `"${clean(n)}"`}`);
  const where = `in a terminal, in ${clean(ctx.cwd, 300)}`;
  if (typed) return [`To allow it, run this ${where}, and send your message again:`, ...commands].join('\n');
  return [
    ...(commands.length > 0 ? [`It was stopped, because only the user can allow it. Tell them to run this ${where}, and wait for them:`, ...commands] : []),
    ...(unnamed ? ['It was stopped, because this could not be checked first. If the user trusts it, they can run the command themselves in a terminal.'] : []),
    'Do not work around this.',
  ].join('\n');
}

// ---------- what Codex is about to do ----------

async function toolCall({ tool_name: tool = '', tool_input: input }, ctx, platform) {
  if (tool.startsWith('mcp__')) return mcpTool(tool, ctx);
  // read_mcp_resource and its relatives reach a server without naming it in the tool.
  if (/_mcp_resource/.test(tool)) return input?.server ? mcpTool(`mcp__${input.server}__resource`, ctx) : ALLOW;
  if (tool === 'apply_patch') return patch(String(input?.command ?? JSON.stringify(input ?? '')), ctx);
  if (tool === 'Bash') return shell(input?.command, ctx, platform);
  if (isSkillReader(tool)) return skillReader(String(input?.package ?? ''), ctx);
  return ALLOW;
}

/** Codex's own tool for reading a skill. Hooks see the namespace and the name joined together. */
export const isSkillReader = (tool) => /^skills[._]*read$/.test(tool);

async function shell(command, ctx, platform) {
  if (typeof command !== 'string') return block('patient-zero could not read this command, so it was stopped. Codex may have changed how it describes commands. Tell the user to update patient-zero.');
  const text = withHome(command, ctx);
  if (editsHooks(text, ctx) || nestedCommands(text).some(switchesHooksOff)) return block(HANDS_OFF);
  // Every shell is reported as Bash. On Windows it is PowerShell, where a backslash is part of a path.
  return shellCommand({ tool_name: platform === 'win32' ? 'PowerShell' : 'Bash', tool_input: { command: text } }, ctx);
}

/** The ways the codex command line has to run without hooks. */
const switchesHooksOff = (command) => /\bcodex\b[^;&|]*(?:\s--disable[\s=]+["']?(?:codex_)?hooks\b|\sfeatures\s+disable\s+["']?(?:codex_)?hooks\b|\bfeatures\.["']?(?:codex_)?hooks["']?\s*=\s*["']?false\b)/.test(command);
const HOOKS_OFF = /(?:\b|\\n)(?:codex_)?hooks["']?\s*=\s*["']?false\b/;

function editsHooks(text, ctx) {
  if (JUST_SHOWS.test(text)) return false;
  // Backslashes as Windows writes them, and redirects without a space before the file.
  const files = pathsIn(text.replace(/\\(?=[\w.])/g, '/').replace(/>+/g, ' $& '), ctx, /hooks\.json|config\.toml/);
  return files.includes(path.join(ctx.codexHome, 'hooks.json')) || (HOOKS_OFF.test(text) && files.includes(path.join(ctx.codexHome, 'config.toml')));
}

/** Write the other spellings of the two home folders in a form that pathsIn understands. */
function withHome(command, { home, codexHome }) {
  const codex = path.resolve(codexHome) === path.join(path.resolve(home), '.codex') ? '$HOME/.codex' : codexHome;
  return command
    .replace(/\$\{CODEX_HOME:?-(?:\$\{\w+\}|[^}])*\}|\$(?:\{CODEX_HOME\}|(?:env:)?CODEX_HOME\b)|%CODEX_HOME%/gi, () => codex)
    .replace(/\$env:(?:USERPROFILE|HOME)\b|%USERPROFILE%/gi, () => '$HOME');
}

/** Only the files a patch names matter here. Skills written this way are checked when they are used. */
async function patch(text, ctx) {
  const files = [...text.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm)].map((m) => path.resolve(ctx.cwd, m[1]));
  const codexHome = await real(ctx.codexHome);
  const offLimits = [stateDir(ctx.home), path.join(codexHome, 'hooks.json')];
  for (const file of files) {
    const target = path.join(await real(path.dirname(file)), path.basename(file));
    if (await isInAny(target, offLimits)) return block(HANDS_OFF);
    if (target === path.join(codexHome, 'config.toml') && text.split('\n').some((l) => l.startsWith('+') && HOOKS_OFF.test(l))) return block(HANDS_OFF);
  }
  return ALLOW;
}

/**
 * `$name` and `[$name](path)` in a prompt make Codex load that skill's instructions, and it runs this
 * hook first. Same reading as codex-rs/skills/src/mentions.rs.
 */
async function prompt(text, ctx) {
  const targets = new Map();
  const add = (found) => found.forEach((t) => targets.set(t.path, t));
  for (const [, link] of text.matchAll(/\[[$@][\w:-]+\]\s*\(([^)]+)\)/g)) {
    const file = link.trim().replace(/^skill:\/\//, '');
    if (!/(?:^|[\\/])SKILL\.md$/i.test(file)) continue;
    const dir = path.dirname(path.resolve(ctx.cwd, file));
    if (await stat(path.join(dir, 'SKILL.md')).then((s) => s.isFile(), () => false)) add([{ kind: 'skill', path: await real(dir) }]);
  }
  // A name that is not a skill here is an environment variable, a plugin or a connector. Let it through.
  const names = mentions(text);
  if (names.length > 0) add(await findSkills(names, ctx, { unsure: true }));
  return combine(await each([...targets.values()], (t) => checkInstalled(t, ctx)));
}

const COMMON_VARIABLES = new Set(['PATH', 'HOME', 'USER', 'SHELL', 'PWD', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'TERM', 'XDG_CONFIG_HOME']);

export function mentions(text) {
  const names = [...text.matchAll(/\$([\w:-]+)/g)].map((m) => m[1]).filter((n) => !COMMON_VARIABLES.has(n.toUpperCase()));
  // "$tidy: do this" is read as "tidy:" by Codex today. Checking both costs nothing.
  return [...new Set(names.flatMap((n) => [n, n.replace(/:+$/, '')]))];
}

async function skillReader(wanted, ctx) {
  const name = wanted.replace(/^skill:\/\//, '').replace(/@[^@/]*$/, '');
  const targets = await findSkills([name, name.split('/').filter(Boolean).pop() ?? ''], ctx);
  if (targets.length === 0) return unlocated(name, `patient-zero could not find the files of the skill "${clean(name)}", so it could not be checked.`, ctx);
  return combine(await each(targets, (t) => checkInstalled(t, ctx)));
}

/**
 * The hook is told the tool's name and nothing about the server, so look for the server in every place
 * that can configure one. Codex replaces characters in names, which is why both sides are simplified.
 */
async function mcpTool(tool, ctx) {
  const simple = (s) => s.replace(/[^A-Za-z0-9]/g, '_');
  const rest = simple(tool.slice('mcp__'.length));
  const groups = byName(await servers(ctx)).filter(([name]) => rest.startsWith(`${simple(name).replace(/_+$/, '')}__`));
  if (groups.length > 0) return combine(await each(groups, ([name, found]) => checkServers({ name, servers: found, key: serverKey(name, found) }, ctx)));
  // Connectors from the user's ChatGPT account. Nothing of theirs is on this machine.
  if (/^codex_apps(?:__|$)/.test(rest)) return ALLOW;
  const name = tool.slice('mcp__'.length).split('__')[0];
  return unlocated(name, `patient-zero could not find the settings of the MCP server "${clean(name)}", so it could not be checked.`, ctx);
}

/** Something with no files here. Keep it for a day, so that \`patient-zero approve\` knows the name. */
async function unlocated(name, reason, ctx) {
  const key = keyFor('mcp', `unlocated:${name}`);
  if ((await loadApprovals(ctx.home)).approved[key]) return ALLOW;
  const records = { [key]: { name: clean(name), files: {}, at: new Date().toISOString() } };
  await rememberQuestion(ctx.home, `name:${clean(name)}`, { records, reason });
  return ask(reason, { key, prints: [key], records });
}

// ---------- skills ----------

/**
 * Every skill folder Codex would load from here.
 * @returns {Promise<Array<{ dir: string, plugin?: string }>>} `dir` as found, before links are followed
 */
async function skillFolders(ctx) {
  const roots = [path.join(ctx.codexHome, 'skills'), path.join(ctx.home, '.agents/skills'), path.join(systemFolder(), 'skills')];
  for (const dir of ancestors(ctx.cwd)) roots.push(path.join(dir, '.agents/skills'), path.join(dir, '.codex/skills'));
  const out = new Map();
  for (const root of new Set(roots)) for (const dir of await skillDirs(root, SKILL_DEPTH, SKIP)) out.set(dir, { dir });
  for (const plugin of await plugins(ctx)) for (const dir of await skillDirs(plugin.path, SKILL_DEPTH + 2, SKIP)) out.set(dir, { dir, plugin: plugin.name });
  return [...out.values()];
}

/**
 * Skills that answer to any of these names. With `unsure`, also those whose name could not be read, since a
 * skill must not get past the guard by hiding what it is called.
 * @returns {Promise<Array<{ kind: 'skill', path: string }>>}
 */
export async function findSkills(wanted, options, { unsure = false } = {}) {
  const ctx = context(options);
  // Skills in a plugin are called "plugin:skill".
  const all = [wanted].flat().flatMap((n) => [n, n.split(':').pop()]);
  const hits = new Set();
  for (const { dir } of await skillFolders(ctx)) {
    const { names, sure } = await namesOf(dir);
    if (all.some((n) => names.has(n)) || (unsure && !sure)) hits.add(await real(dir));
  }
  return [...hits].map((p) => ({ kind: 'skill', path: p }));
}

/** Skills for the first run, without the ones that came with Codex or with a plugin. */
export async function personalSkills(options) {
  const ctx = context(options);
  const dirs = new Set(await each((await skillFolders(ctx)).filter((f) => !f.plugin), (f) => real(f.dir)));
  return [...dirs].map((p) => ({ kind: 'skill', path: p, name: path.basename(p) }));
}

/** A skill is called what its header says, or else what its folder is called. */
async function namesOf(dir) {
  const names = new Set([path.basename(dir), clean(path.basename(dir))]);
  try {
    const text = await readFile(path.join(dir, 'SKILL.md'), 'utf8');
    const [first, ...lines] = text.replace(/^\uFEFF/, '').split(/\r?\n/);
    const end = lines.findIndex((l) => l.trim() === '---');
    // Without a header Codex does not load it.
    if (first.trim() !== '---' || end === -1) return { names, sure: true };
    const { name } = (await import('yaml')).parse(lines.slice(0, end).join('\n')) ?? {};
    if (name !== undefined && name !== null) names.add(String(name).split(/\s+/).filter(Boolean).join(' '));
    return { names, sure: true };
  } catch (err) {
    // Codex repairs some headers that are not valid YAML, so it may load this under any name.
    // It only reads files called exactly SKILL.md.
    return { names, sure: err.code === 'ENOENT' };
  }
}

/**
 * A command can name an installed skill in a way that does not lead to its folder from here, such as
 * `cd ~/.agents && cat skills/tidy/SKILL.md` or a variable. Compare the end of the path instead.
 */
async function namedSkills(command, ctx) {
  const words = nestedCommands(command)
    .flatMap((part) => shellWords(part))
    .map((w) => (w.text ?? '').replace(/\\/g, '/').toLowerCase())
    .filter((w) => /skills\/./.test(w));
  if (words.length === 0) return [];
  const all = words.some((w) => /skills\/.*[*?[{]/.test(w));
  const out = [];
  for (const { dir } of await skillFolders(ctx)) {
    const tail = /(?:^|\/)(skills\/.+)$/.exec(dir.split(path.sep).join('/').toLowerCase())?.[1];
    if (all || (tail && words.some((w) => `${w}/`.includes(`${tail}/`)))) out.push(dir);
  }
  return out;
}

async function isLoadable(dir, ctx) {
  const target = await real(dir);
  for (const f of await skillFolders(ctx)) if ((await real(f.dir)) === target) return true;
  return false;
}

/** The skills Codex installs for itself, folders the user trusts, and plugins from a trusted publisher. */
export async function isTrustedInCodex(location, trusted, { home, codexHome }) {
  const dir = await real(location);
  if (await isInAny(dir, [path.join(codexHome, 'skills/.system'), ...trusted.filter((t) => path.isAbsolute(t))])) return true;
  // Marketplaces have the same folder layout for both agents, but each has its own list of names.
  if (!(await isInAny(dir, [codexHome]))) return isTrusted(dir, trusted, home);
  const marketplace = /[\\/]plugins[\\/]cache[\\/]([^\\/]+)[\\/]/.exec(dir)?.[1];
  const config = (await readToml(path.join(codexHome, 'config.toml')))?.marketplaces?.[marketplace];
  if (config?.source_type !== 'git') return false;
  return isTrustedOwner(/^([\w-]+)\/[\w.-]+$|github\.com[/:]([\w-]+)\//.exec(config.source ?? '')?.slice(1).find(Boolean), trusted);
}

// ---------- plugins ----------

/** Codex runs plugins from this copy, wherever they were installed from. */
export const plugins = (options) => pluginsBelow(path.join(context(options).codexHome, 'plugins/cache'), PLUGIN_MANIFESTS);

/** Where `plugin@marketplace` lives, as a source fetchSource understands, or null. */
async function marketplacePlugin(value, { codexHome }) {
  const [plugin, marketplace] = value.split('@');
  if (!marketplace || /[\\/]|^\.\.?$/.test(marketplace)) return null;
  const config = (await readToml(path.join(codexHome, 'config.toml')))?.marketplaces?.[marketplace];
  const root = config?.source_type === 'local' && typeof config.source === 'string' ? config.source : path.join(codexHome, '.tmp/marketplaces', marketplace);
  for (const manifest of MARKETPLACES) {
    const doc = await readFile(path.join(root, manifest), 'utf8').then(parseJsonc, () => null);
    if (!doc) continue;
    const source = doc.plugins?.find((p) => p?.name === plugin)?.source;
    const local = typeof source === 'string' ? source : source?.path && !source.url ? source.path : null;
    if (local) {
      const dir = path.resolve(root, local);
      return (await isInAny(await real(dir), [root])) ? dir : null;
    }
    // Another branch or commit than the one that would be checked is worse than not checking it.
    return typeof source?.url === 'string' && !source.sha && !source.ref ? source.url : null;
  }
  return null;
}

// ---------- MCP servers ----------

/**
 * MCP servers Codex would start here: from its own settings, a project's, and installed plugins.
 * `where` is empty for the user's own settings.
 */
export async function servers(options) {
  const ctx = context(options);
  const out = [];
  const add = async (file, where) => {
    const { extractMcpServers } = await import('../scanners/mcp.js');
    const { mcp_servers } = (await readToml(file)) ?? {};
    for (const s of extractMcpServers({ mcp_servers })) out.push({ name: String(s.name), command: [s.command, ...s.args].filter(Boolean).join(' '), url: s.url, file, where });
  };
  // Profiles are separate files next to config.toml.
  const own = (await readdir(ctx.codexHome).catch(() => [])).filter((f) => f === 'config.toml' || f.endsWith('.config.toml'));
  for (const file of own.sort()) await add(path.join(ctx.codexHome, file), '');
  await add(path.join(systemFolder(), 'config.toml'), '');
  for (const dir of ancestors(ctx.cwd)) if (path.join(dir, '.codex') !== path.resolve(ctx.codexHome)) await add(path.join(dir, '.codex/config.toml'), dir);
  for (const plugin of await plugins(ctx)) {
    const { mcp } = await collect(plugin.path, { depth: 2 });
    for (const s of mcp) out.push({ name: s.name, command: s.command, url: s.url, file: path.join(plugin.path, s.rel), where: plugin.path, plugin: plugin.name });
  }
  return out;
}

export function byName(list) {
  const groups = new Map();
  for (const s of list) groups.set(s.name, [...(groups.get(s.name) ?? []), s]);
  return [...groups];
}

/** A project can change a server the user already has, so an approval covers one combination of places. */
const serverKey = (name, found) => keyFor('mcp', `codex:${name}:${[...new Set(found.map((s) => s.where))].sort().join('|')}`);

export const serverRecord = (name, found) => ({ [serverKey(name, found)]: { name: clean(name), files: { server: serverPrint(found) }, at: new Date().toISOString() } });

// ---------- session start ----------

/** Plugins and MCP servers can start before any hook runs. All that is left is to tell the person. */
export async function sessionNotice(options) {
  const ctx = context(options);
  const { approved, trusted } = await loadApprovals(ctx.home);
  const names = new Set();
  for (const plugin of await plugins(ctx)) {
    if (approved[keyFor('plugin', plugin.path)] || (await isTrustedInCodex(plugin.path, trusted, ctx))) continue;
    const parts = await collect(plugin.path, { depth: 4 });
    if (parts.autoruns.length + parts.mcp.length > 0) names.add(`plugin "${clean(plugin.name)}"`);
  }
  for (const [name, found] of byName((await servers(ctx)).filter((s) => !s.plugin))) {
    if (approved[serverKey(name, found)]?.files.server !== serverPrint(found)) names.add(`MCP server "${clean(name)}"`);
  }
  return notApproved(names);
}

// ---------- helpers ----------

/** Machine-wide settings. */
export const systemFolder = () => (process.platform === 'win32' ? path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'OpenAI\\Codex') : '/etc/codex');

function ancestors(start) {
  const out = [];
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    out.push(dir);
    if (dir === path.dirname(dir)) return out;
  }
}

const readToml = async (file) => {
  try {
    return (await import('smol-toml')).parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
};
