import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { loadApprovals, rememberQuestion, stateDir } from '../approvals.js';
import { DOWNLOAD_AND_RUN } from '../capabilities.js';
import { plainPath, reaches } from '../command-paths.js';
import { collect } from '../components.js';
import { ALLOW, ask, ASKED_AGAIN, atStart, block, checkInstalled, checkServer, combine, each, FOR_AGENT, inTrustedFolder, isTrusted, network, pluginStatus, reviewSource as reviewFor, shellCommand, unseen, withOpinion } from '../guard.js';
import { knownMalware } from '../judge.js';
import { parseJsonc } from '../jsonc.js';
import { lookAgain } from '../later-lookup.js';
import { commandsOf, ofPlugin, pluginServers, serverStatus } from '../mcp-servers.js';
import { within } from '../mods.js';
import { entriesIn } from '../plugin-source.js';
import { changesNothing, fileName, nestedCommands, onlyLooks, SHELL, withoutWrapper } from '../shell-commands.js';
import { fromPowerShell, parse } from '../shell-syntax.js';
import { elsewhere, findSkill, realPath as real, skillDirs } from '../skill-finder.js';
import { githubRepo } from '../source-age.js';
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
/** Codex takes the first one it finds in a marketplace. */
const MARKETPLACES = ['.agents/plugins/marketplace.json', '.agents/plugins/api_marketplace.json', '.claude-plugin/marketplace.json', '.cursor-plugin/marketplace.json'];
const SKILL_DEPTH = 6;
/** Codex does look inside node_modules, so the usual list of folders to leave out would hide skills. */
const SKIP = new Set(['.git']);
const HANDS_OFF = 'patient-zero: only the user can change the guard or switch hooks off. Tell them what you wanted to do and let them do it themselves.';
const NOT_THERE = 'patient-zero: only Codex itself puts skills in its folder skills/.system, and those are trusted without a question. Put a skill in the folder above it instead. The user is asked about it there.';
/**
 * The skills in codex-rs/skills/src/assets/samples from 0.173.0 on. Codex keeps whatever else is in their folder,
 * so being in there says nothing.
 */
const SHIPPED = new Set(['create-statusline', 'imagegen', 'match-settings-to-the-task', 'openai-docs', 'review-agent', 'skill-creator', 'skill-installer']);

const CODEX = {
  name: 'Codex',
  clis: ['claude', 'codex'],
  // Hooks of a plugin wait until the user trusts them.
  startsWith: 'MCP servers',
  loadsMods: false,
  asks: false,
  plugins,
  pluginEntries,
  isTrusted: isTrustedInCodex,
  serverName: (s) => s.name,
  nameOf,
  paths: ({ home, codexHome }) => ({ reading: true, fill: true, places: (dir) => /[\\/]\.(?:claude|agents|codex)(?:[\\/]|$)/i.test(dir) || within(codexHome, dir), roots: [codexHome, path.join(home, '.agents')] }),
  loadsByReading: isLoadable,
};

/**
 * @typedef {{ home: string, cwd?: string, codexHome?: string, session?: string, fetchOptions?: Object, online?: boolean, deadline?: number, aiOptions?: Object }} Options
 *   `codexHome` is CODEX_HOME, when the user has moved it. The others are those of the guard for Claude Code
 */

/** @param {Options & { iocs?: Object }} options */
const context = ({ iocs = null, home, codexHome, cwd = process.cwd(), session = '', fetchOptions = {}, online = false, deadline = Infinity, aiOptions = {} }) => ({ iocs, home, codexHome: codexHome ?? path.join(home, '.codex'), cwd, session, fetchOptions, online, deadline, aiOptions, agent: CODEX, running: new Map() });

/**
 * @param {Object} event hook input from Codex
 * @param {Object} iocs
 * @param {Options & { platform?: string }} options
 * @returns {Promise<{ decision: 'allow'|'block', reason?: string }>}
 */
export async function evaluate(event, iocs, { platform = process.platform, ...options }) {
  const ctx = context({ ...options, iocs, cwd: event.cwd, session: event.session_id });
  const typed = event.hook_event_name === 'UserPromptSubmit';
  const result = typed ? await prompt(String(event.prompt ?? ''), ctx) : await toolCall(event, ctx, platform);
  if (result.decision === 'ask') {
    const reason = (await withOpinion(result, ctx)).replace(ASKED_AGAIN, 'Those need an approval of their own.');
    return block(`${reason}\n${howToAllow(result.parts, ctx, typed)}`);
  }
  // The person reads this one themselves, so drop the advice meant for the agent.
  if (result.decision === 'block' && typed) return block(result.reason.replace(FOR_AGENT, 'Delete it unless you know why it does this.'));
  return result;
}

/** A prompt is answered to the person who typed it, everything else to the agent. */
function howToAllow(parts, ctx, typed) {
  const commands = [...new Set(parts.flatMap((p) => p.names))].map((n) => `  patient-zero approve ${n.startsWith('-') ? '-- ' : ''}${quoted(n)}`);
  const where = `in a terminal, in ${clean(ctx.cwd, 300)}`;
  if (typed) return [`To allow it, run this ${where}, and send your message again:`, ...commands].join('\n');
  return [
    ...(commands.length > 0 ? [`It was stopped, because only the user can allow it. Tell them to run this ${where}, and wait for them:`, ...commands] : []),
    // Some of it has no name to approve, such as an install that could not be looked at.
    ...(parts.some((p) => p.names.length === 0) ? ['It was stopped, because only the user can decide this. If they want it, they can run the command themselves in a terminal.'] : []),
    'Do not work around this.',
  ].join('\n');
}

/** Letters of any language stay, because a path without them leads nowhere. */
const printable = (name) => String(name).replace(/[^\x20-\x7E\p{L}\p{M}\p{N}]+/gu, ' ').replace(/["`]/g, "'").slice(0, 300);

/** The user copies this into a shell, and somebody else chose the name. */
function quoted(name) {
  const text = printable(name);
  if (/^[\w.@:/\\#~+-]+$/.test(text)) return text;
  if (/^[\w.@:/\\#~+ (),=-]+$/.test(text)) return `"${text}"`;
  return `'${text.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''")}'`;
}

// ---------- what Codex is about to do ----------

async function toolCall({ tool_name: tool = '', tool_input: input }, ctx, platform) {
  const called = serverTool(tool, input);
  if (called) return mcpTool(called, ctx);
  if (tool === 'apply_patch') return patch(Object.values(input ?? {}).filter((v) => typeof v === 'string').join('\n'), ctx);
  if (tool === 'Bash') return shell(input?.command, ctx, platform);
  if (isSkillReader(tool)) return skillReader(String(input?.package ?? ''), ctx);
  return ALLOW;
}

/** Codex's own tool for reading a skill. Hooks see the namespace and the name joined together. */
export const isSkillReader = (tool) => /^skills[._]*read$/.test(tool);

async function shell(raw, ctx, platform) {
  if (typeof raw !== 'string') return block('patient-zero could not read this command, so it was stopped. Codex may have changed how it describes commands. Tell the user to update patient-zero.');
  const text = withHome(raw, ctx);
  // Every shell is reported as Bash. On Windows it is PowerShell, where a backslash is part of a path.
  const inPowerShell = platform === 'win32';
  const own = await ownSettings(parse(inPowerShell ? fromPowerShell(text) : text), ctx);
  if (own.decision === 'block') return own;
  return combine([own, await shellCommand({ tool_name: inPowerShell ? 'PowerShell' : 'Bash', tool_input: { command: text } }, ctx)]);
}

/** Write CODEX_HOME in a form that is understood wherever a path is. */
function withHome(command, { home, codexHome }) {
  const codex = path.resolve(codexHome) === path.join(path.resolve(home), '.codex') ? '$HOME/.codex' : codexHome.replace(/\\/g, '/');
  return command.replace(/\$\{CODEX_HOME:?-(?:\$\{\w+\}|[^}$]|\$(?!\{))*\}|\$(?:\{(?:env:)?CODEX_HOME\}|(?:env:)?CODEX_HOME\b)|%CODEX_HOME%/gi, () => codex);
}

const MAX_PROFILES = 50;
const HOOKS_OFF = /(?:\b|\\n)(?:codex_)?hooks["']?\s*=\s*["']?false\b/;

/** The ways the codex command line has to run without hooks. */
function switchesHooksOff({ words }) {
  const at = words.findIndex((w) => /^codex(?:\.(?:cmd|ps1|js))?(?:@[\w.^~-]+)?$/i.test(fileName(w.text)));
  if (at === -1) return false;
  const args = words.slice(at + 1).map((w) => w.text);
  const features = args.indexOf('features');
  if (features !== -1 && args[features + 1] === 'disable' && args.slice(features + 2).some((a) => /^(?:codex_)?hooks$/.test(a))) return true;
  return args.some((a, i) => (/^--disable$/.test(args[i - 1]) && /^(?:codex_)?hooks$/.test(a)) || /^--disable=(?:codex_)?hooks$/.test(a) || ((/^(?:-c|--config)$/.test(args[i - 1]) || /^(?:-c.|--config=)/.test(a)) && HOOKS_OFF.test(a)));
}
const REMOVES = /^(?:rm|rmdir|rd|del|erase|mv|move|ren|ri|mi|remove-item|move-item|rename-item)$/i;
const FILLS = /^(?:cp|copy|rsync|install|copy-item|cpi)$/i;
/** Those of its options that say nothing about where the copy goes. */
const FILLS_PLAIN = /^-(?:[abdfinpruvhxz]+|-(?:archive|delete|force|recursive|verbose)|recurse|force)$/i;
const RUNS_CODE = /^(?:node|nodejs|deno|bun|python[\d.]*|py|ruby|perl|php|osascript|[gm]?awk)$/i;
/** Can put something in a folder. */
const WRITES = /^(?:cp|copy|copy-item|cpi|mv|move|move-item|mi|rsync|install|ln|mkdir|md|touch|tee|dd|truncate|tar|unzip|7z|git|gh|curl|wget|patch|sed|new-item|ni|set-content|sc|add-content|ac|out-file|expand-archive|invoke-webrequest|iwr)$/i;
/** Options of any other program for where its result goes. */
const DESTINATION = /^(?:-[Codo]|--(?:dest|dir|out|path|prefix|target)[\w-]*)(?:=(.*))?$/s;
const MOVES_TO = /^(?:cd|chdir|pushd|sl|set-location|push-location)$/i;
/** Without any of this, a command cannot name one of the files. */
const MAY_NAME_SETTINGS = /codex|hooks|\.toml|~\d|[*?[{$]/i;

/** `cp -r x/. y` and `rsync x/ y` copy whatever is in x, and only the disk knows what that is. */
function copiesContents(command) {
  const [program, ...rest] = withoutWrapper(command).words.map((w) => w.text);
  const name = fileName(program ?? '');
  return FILLS.test(name) && rest.some((w) => /[\\/]\.$/.test(w) || (/^rsync$/i.test(name) && /\/$|^--delete/.test(w)));
}

/** A copy leaves the files it is made from alone, so a backup of the settings is fine. So does `jq . file > other`. */
function withoutSources(command) {
  if (MOVES_TO.test(command.words[0]?.text)) return command;
  const [program, ...rest] = withoutWrapper(command).words;
  if (program && changesNothing({ ...command, output: [] })) return { ...command, words: [program] };
  if (!FILLS.test(fileName(program?.text ?? ''))) return command;
  const files = rest.filter((w) => !w.text.startsWith('-'));
  return files.length > 1 && rest.every((w) => files.includes(w) || FILLS_PLAIN.test(w.text)) ? { ...command, words: [program, files.at(-1)] } : command;
}

/** What a command could put something in, without the script that it runs and the files that it reads. */
function onlyPlaces(command) {
  const [program, ...rest] = withoutWrapper(command).words;
  const name = fileName(program?.text ?? '');
  if (!program || WRITES.test(name) || MOVES_TO.test(name)) return command;
  // The code itself, as in `python -c "..."`, says what it opens.
  if ((RUNS_CODE.test(name) || SHELL.test(name)) && rest.some((w) => /^-\w*[ceEp]$|^-$/.test(w.text))) return command;
  const places = rest.flatMap((w, i) => {
    const value = DESTINATION.exec(w.path)?.[1];
    if (value !== undefined) return [{ ...w, text: value, path: value }];
    return DESTINATION.test(rest[i - 1]?.text) ? [w] : [];
  });
  return { ...command, words: [{ text: ':', path: ':', inner: [] }, ...places], input: [] };
}

/** Codex runs `apply_patch` out of a shell command itself, so what such a patch names is written to as well. */
function patchedIn(command) {
  if (!/apply_?patch/i.test(command.text)) return [];
  const texts = nestedCommands(command).flatMap((s) => s.commands).flatMap((c) => [...c.words, ...c.input].map((w) => w.text)).filter((t) => t.includes('***'));
  const files = new Set(texts.flatMap((t) => [...patched(t), ...patched(t.replace(/\\n|`n/g, '\n'))]));
  return files.size === 0 ? [] : [{ words: [], input: [], output: [...files].map((text) => ({ text, path: text, inner: [] })), op: '' }];
}

/** Commands that change the files where the guard and Codex are set up. shellCommand looks at those of Claude Code. */
async function ownSettings(command, ctx) {
  const all = nestedCommands(command).flatMap((p) => p.commands);
  if (all.some(switchesHooksOff)) return block(HANDS_OFF);
  if (onlyLooks(command)) return ALLOW;
  const folder = path.resolve(ctx.codexHome);
  if (!MAY_NAME_SETTINGS.test(command.text) && !within(folder, path.resolve(ctx.cwd)) && !command.text.includes(ctx.codexHome)) return ALLOW;

  const changing = all.filter((c) => !changesNothing(c));
  if (changing.length === 0) return ALLOW;
  const programs = changing.map((c) => fileName(withoutWrapper(c).words[0]?.text ?? ''));
  // Where a path leads can depend on a `cd`, which changes nothing by itself. xargs gets its files from another command.
  const byXargs = changing.some((c) => c.words.some((w) => fileName(w.text) === 'xargs'));
  const commands = [...all.filter((c) => changing.includes(c) || MOVES_TO.test(c.words[0]?.text)).map(withoutSources), ...patchedIn(command)];
  const rest = byXargs ? command : { text: command.text, commands, odd: false };
  const guard = await guardFiles(ctx);
  if (await reaches(rest, ctx, guard)) return block(HANDS_OFF);
  // In a piece of code, a path can be put together from parts.
  if (changing.some((c, i) => RUNS_CODE.test(programs[i]) && [/\.codex\b|CODEX_HOME/i, /hooks\.json/i].every((re) => [...c.words, ...c.input].some((w) => re.test(w.text))))) return block(HANDS_OFF);
  // The whole folder, or whatever is in it.
  const wide = programs.some((p) => REMOVES.test(p)) || (/hooks|\*/i.test(command.text) && programs.some((p) => FILLS.test(p) || /^(?:find|xargs)$/i.test(p))) || changing.some(copiesContents);
  if (wide && (await reaches(rest, ctx, guard.map((f) => path.dirname(f)).flatMap((dir) => [dir, path.join(dir, '*')]), { itself: true }))) return block(HANDS_OFF);

  const system = await real(path.join(folder, 'skills')).then((dir) => [path.join(folder, 'skills/.system'), path.join(dir, '.system')]);
  if (await reaches(byXargs ? command : { ...rest, commands: commands.map(onlyPlaces) }, ctx, system)) return block(NOT_THERE);

  // A profile can be a new file.
  const profiles = new Set(command.text.match(/[\w.-]{1,80}\.config\.toml/gi));
  if (profiles.size > MAX_PROFILES) throw new Error('it names too many places');
  if (!(await reaches(rest, ctx, [...(await settingsFiles(ctx)), ...[...profiles].map((name) => path.join(folder, name))]))) return ALLOW;
  if (HOOKS_OFF.test(command.text)) return block(HANDS_OFF);
  return ask("patient-zero: this changes Codex's own settings, which can switch this guard off or let things run without asking.");
}

const isOurs = (file) => readFile(file, 'utf8').then((text) => text.includes('--patient-zero'), () => false);

/** The hooks files with the guard in them. The user's own counts in any case. */
async function guardFiles(ctx) {
  const out = [path.join(ctx.codexHome, 'hooks.json')];
  const others = [path.join(systemFolder(), 'hooks.json'), ...ancestors(ctx.cwd).map((dir) => path.join(dir, '.codex/hooks.json'))];
  for (const file of others) if (await isOurs(file)) out.push(file);
  return withReal(out);
}

const settingsFiles = async (ctx) => withReal([...(await ownConfigs(ctx)), path.join(ctx.codexHome, 'config.toml'), ...ancestors(ctx.cwd).map((dir) => path.join(dir, '.codex/config.toml')), ...['config.toml', 'requirements.toml', 'managed_config.toml'].map((f) => path.join(systemFolder(), f))]);

/** Profiles are separate files next to config.toml. */
const ownConfigs = async ({ codexHome }) => (await readdir(codexHome).catch(() => [])).filter((f) => f === 'config.toml' || f.endsWith('.config.toml')).sort().map((f) => path.join(codexHome, f));

/** A folder can be a link, and a command can use either name. */
const withReal = async (files) => [...new Set([...files, ...(await each(files, async (f) => path.join(await real(path.dirname(f)), path.basename(f))))])];

/**
 * The files a patch names. Codex allows blanks around such a line (codex-rs/apply-patch/src/streaming_parser.rs).
 * This also takes one that Codex would refuse, or would read as text, since a file missed here is a way past the guard.
 */
function patched(text) {
  const out = [];
  for (const line of text.replaceAll('\u0085', ' ').split('\n')) {
    const [, file] = /^\*{3}\s*(?:(?:add|update|delete)\s+file|move\s+to)\b\s*:?(.*)$/is.exec(line.trim()) ?? [];
    if (file?.trim()) out.push(file.trim());
  }
  return out;
}

/** The names a file goes by: as given, and with links followed on the way to it and at the end. */
const namesFor = async (file) => [...new Set([...(await withReal([file])), await real(file)])];

/** Only the files a patch names matter here. Skills written this way are checked when they are used. */
async function patch(text, ctx) {
  const files = patched(text).filter((f) => !f.includes('\0')).map((f) => path.resolve(ctx.cwd, plainPath(f))).filter((f) => !elsewhere(f, ctx.cwd));
  if (files.length === 0) return ALLOW;
  // Windows and macOS do not care about letter case.
  const lower = (list) => list.map((f) => f.toLowerCase());
  const approvals = lower([await real(stateDir(ctx.home))])[0];
  const guard = lower(await guardFiles(ctx));
  const settings = lower(await settingsFiles(ctx));
  const system = lower([path.join(await real(path.join(ctx.codexHome, 'skills')), '.system')])[0];
  const switchesOff = text.split('\n').some((l) => l.startsWith('+') && HOOKS_OFF.test(l));
  for (const target of lower((await each(files, namesFor)).flat())) {
    if (within(approvals, target) || guard.includes(target) || (switchesOff && settings.includes(target))) return block(HANDS_OFF);
    if (within(system, target)) return block(NOT_THERE);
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
  for (const [, link] of text.matchAll(/\[[$@][\w:-]+\]\s*\(([^)]{1,4096})\)/g)) {
    const file = path.resolve(ctx.cwd, link.trim().replace(/^skill:\/\//, ''));
    if (!/[\\/]SKILL\.md$/i.test(file) || file.includes('\0') || elsewhere(file, ctx.cwd)) continue;
    if (await stat(file).then((s) => s.isFile(), () => false)) add([{ kind: 'skill', path: await real(path.dirname(file)) }]);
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
  return [...new Set(names.flatMap((n) => [n, withoutColons(n)]))];
}

/** Not with a pattern, which would try every colon of a long row in turn. */
function withoutColons(name) {
  let end = name.length;
  while (name[end - 1] === ':') end -= 1;
  return name.slice(0, end);
}

async function skillReader(wanted, ctx) {
  const name = wanted.replace(/^skill:\/\//, '').replace(/@[^@/]*$/, '');
  const targets = await findSkills([name, name.split('/').filter(Boolean).pop() ?? ''], ctx);
  if (targets.length === 0) return unlocated('skill', name, `patient-zero could not find the files of the skill "${clean(name)}", so it could not be checked.`, ctx);
  return combine(await each(targets, (t) => checkInstalled(t, ctx)));
}

/** Codex replaces characters in the names of servers and tools, so both sides are simplified before they are compared. */
const simple = (name) => name.replace(/[^A-Za-z0-9]/g, '_');

/** read_mcp_resource and its relatives reach a server without naming it in the tool. Null for a tool of Codex's own. */
const serverTool = (tool, input) => (tool.startsWith('mcp__') ? tool : /_mcp_resource/.test(tool) && input?.server ? `mcp__${input.server}__resource` : null);

/** The hook is told the tool's name and nothing about the server, so look for it in every place that can configure one. */
async function calledServers(tool, ctx) {
  const rest = simple(tool.slice('mcp__'.length));
  return (await servers(ctx)).filter((s) => rest.startsWith(`${simple(s.name).replace(/_+$/, '')}__`));
}

/** After a call, look up again whether the package of that server is known malware by now. Nobody waits for this. */
export async function lookUpCalled({ tool_name: tool = '', tool_input: input, cwd }, options) {
  const ctx = context({ ...options, cwd });
  const called = serverTool(tool, input);
  if (called) for (const s of await calledServers(called, ctx)) await lookAgain(s, { ...network(ctx), home: ctx.home });
}

async function mcpTool(tool, ctx) {
  const found = await calledServers(tool, ctx);
  const bad = found.find((s) => commandsOf(s).some((c) => DOWNLOAD_AND_RUN.test(c)));
  if (bad) return block(`patient-zero blocked the MCP server "${clean(bad.name)}": it downloads code and runs it. Tell the user to remove it from their settings.`);
  if (found.length > 0) {
    const { approved, trusted } = await loadApprovals(ctx.home);
    // The same name can be set up in more than one place, and a project can change one of the user's. All have to be fine.
    return combine(await each(found, (s) => checkServer(s, { approved, trusted }, ctx)));
  }
  // Connectors from the user's ChatGPT account. Nothing of theirs is on this machine.
  if (/^mcp__codex_apps(?:__|$)/.test(simple(tool))) return ALLOW;
  const name = tool.slice('mcp__'.length).split('__')[0];
  return unlocated('server', name, `patient-zero could not find the settings of the MCP server "${clean(name)}", so it could not be checked.`, ctx);
}

/** Something with no files here. Keep it for a day, so that `patient-zero approve` knows the name. */
async function unlocated(kind, name, reason, ctx) {
  const result = await unseen(`codex:${kind}:${name}`, name, reason, ctx);
  if (result.decision === 'ask') await rememberQuestion(ctx.home, `name:${clean(name)}`, { records: result.answer.records, reason: result.reason });
  return result;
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
  // Skills in a plugin are called "plugin:skill".
  const all = [wanted].flat().flatMap((n) => [n, n.split(':').pop()]);
  const hits = new Set();
  for (const { dir } of await skillFolders(context(options))) {
    const { names, sure } = await namesOf(dir);
    if (all.some((n) => names.has(n)) || (unsure && !sure)) hits.add(await real(dir));
  }
  return [...hits].map((p) => ({ kind: 'skill', path: p }));
}

/** Skills for the first run, without the ones that came with Codex or with a plugin. */
export async function personalSkills(options) {
  const dirs = new Set(await each((await skillFolders(context(options))).filter((f) => !f.plugin), (f) => real(f.dir)));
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
 * What `patient-zero approve` finds this skill by. The folder of a link counts, not the one it leads to. A skill
 * outside the folders that agents load from has only its path.
 */
async function nameOf(target, ctx, answer) {
  const found = await each(await skillFolders(ctx), async ({ dir }) => ((await real(dir)) === target.path ? path.basename(dir) : null));
  for (const name of new Set([...found.filter(Boolean), path.basename(target.path, '.md')])) {
    if (name.startsWith('-') || printable(name) !== name) continue;
    const hits = [...(await findSkills(name, ctx)), ...(await findSkill(name, ctx))];
    if (hits.some((h) => h.path === target.path)) return name;
  }
  const inside = within(await real(ctx.cwd), target.path) ? path.relative(await real(ctx.cwd), target.path).split(path.sep).join('/') : null;
  const at = inside === null ? target.path : inside === '' ? '.' : `./${inside}`;
  if (printable(at) === at && target.kind === 'skill') return at;
  // Nobody can type this one, so keep the question under a name that can be.
  const name = clean(path.basename(target.path, '.md'));
  await rememberQuestion(ctx.home, `name:${name}`, answer);
  return name;
}

/** Would Codex load this skill from here? One that somebody is still writing in another folder may be read. */
async function isLoadable(dir, ctx) {
  // The same for every skill in one command.
  ctx.loadable ??= skillFolders(ctx).then((all) => each(all, (f) => real(f.dir)));
  return (await ctx.loadable).includes(await real(dir));
}

/** The skills Codex installs for itself, folders the user trusts, and plugins from a trusted publisher. */
export async function isTrustedInCodex(location, trusted, { home, codexHome }) {
  const dir = await real(location);
  if (await inTrustedFolder(dir, trusted)) return true;
  // Below the real folder only: a skill named ".system", or a link with that name, is somebody else's.
  const system = path.join(await real(path.join(codexHome, 'skills')), '.system');
  if (within(system, dir)) return SHIPPED.has(path.relative(system, dir).split(path.sep)[0]);
  const own = await real(codexHome);
  if (!within(own, dir)) return isTrusted(dir, trusted, home);
  // Marketplaces have the same folder layout for both agents, but each has its own list of names.
  const [, name] = /^(?:plugins[\\/]cache|\.tmp[\\/]marketplaces)[\\/]([^\\/]+)[\\/]./.exec(path.relative(own, dir)) ?? [];
  const { source_type: type, source } = (name && (await marketplaceSettings(name, { codexHome }))) || {};
  if (typeof source !== 'string') return false;
  if (type === 'local') return inTrustedFolder(source, trusted);
  const owner = /^([\w-][\w.-]*)\/[\w.-]+$/.exec(source)?.[1] ?? githubRepo(source)?.owner;
  return Boolean(owner) && trusted.some((t) => t.toLowerCase() === owner.toLowerCase());
}

// ---------- plugins ----------

/**
 * Codex runs plugins from this copy, wherever they were installed from. What a marketplace says instead
 * of a plugin's own manifest is written into it as well.
 * @returns {Promise<Array<{ name: string, path: string }>>}
 */
export async function plugins(options) {
  const out = [];
  async function walk(dir, level) {
    for (const manifest of PLUGIN_MANIFESTS.map((m) => path.join(dir, m))) {
      if (!(await stat(manifest).then((s) => s.isFile(), () => false))) continue;
      const doc = await readFile(manifest, 'utf8').then(parseJsonc).catch(() => null);
      out.push({ name: String(doc?.name ?? path.basename(path.dirname(dir))), path: await real(dir) });
      return;
    }
    if (level >= 5) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    await Promise.all(entries.filter((e) => e.isDirectory() && e.name !== 'node_modules' && e.name !== '.git').map((e) => walk(path.join(dir, e.name), level + 1)));
  }
  await walk(path.join(context(options).codexHome, 'plugins/cache'), 0);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

async function marketplaceSettings(name, { codexHome }) {
  const known = (await readToml(path.join(codexHome, 'config.toml')))?.marketplaces;
  return known && typeof known === 'object' && Object.hasOwn(known, name) ? known[name] : null;
}

/**
 * What `plugin@marketplace` can mean here, in the form of pluginEntries in plugin-source.js. What an entry
 * adds to the plugin only counts for Codex when the plugin has no manifest. It is judged either way.
 */
async function pluginEntries(value, ctx) {
  const [plugin, marketplace] = value.split('@');
  if (!marketplace || /[\\/]|^\.\.?$/.test(marketplace)) return [];
  const settings = await marketplaceSettings(marketplace, ctx);
  const roots = [settings?.source_type === 'local' && typeof settings.source === 'string' ? path.resolve(ctx.codexHome, settings.source) : path.join(ctx.codexHome, '.tmp/marketplaces', marketplace)];
  // Codex also finds one in the home folder and in the project, under the name it gives itself.
  for (const dir of [ctx.home, ...ancestors(ctx.cwd)]) if ((await catalogue(dir))?.doc.name === marketplace) roots.push(dir);
  const out = [];
  for (const root of new Set(roots.map((r) => path.resolve(r)))) {
    const found = await catalogue(root);
    for (const hit of found ? await entriesIn(root, plugin, { name: marketplace, file: found.file }) : []) {
      const source = asSource(hit.entry.source, found.file.startsWith('.cursor-plugin'));
      if (source) out.push({ ...hit, bare: undefined, entry: { ...hit.entry, source } });
    }
  }
  return out;
}

async function catalogue(root) {
  for (const file of MARKETPLACES) {
    const doc = await readFile(path.join(root, file), 'utf8').then(parseJsonc).catch(() => undefined);
    if (doc !== undefined) return doc && typeof doc === 'object' ? { doc, file } : null;
  }
  return null;
}

/** A source as Claude Code writes it, or null for one that Codex skips. */
function asSource(source, loose) {
  const local = source?.source === 'local' ? source.path : source;
  if (typeof local === 'string') return (loose || /^\.(?:\/|$)/.test(local)) && !local.split(/[\\/]/).includes('..') ? local : null;
  return /^(?:url|git-subdir|npm)$/.test(source?.source) ? source : null;
}

/** Look at something before it is installed, for `patient-zero approve`. */
export const reviewSource = (name, iocs, options) => reviewFor(name, context({ ...options, iocs }));

// ---------- MCP servers ----------

/**
 * MCP servers Codex would start here: from its own settings, a project's, and installed plugins. In the
 * form of serversOnDisk in mcp-servers.js.
 */
export async function servers(options) {
  const ctx = context(options);
  const { extractMcpServers } = await import('../scanners/mcp.js');
  const tables = [];
  const read = async (file, source, place, bases) => {
    const { mcp_servers: table } = (await readToml(file)) ?? {};
    for (const [name, raw] of Object.entries(table ?? {})) if (raw && typeof raw === 'object') tables.push({ name, raw, at: { file, source, place, bases } });
  };
  for (const file of await ownConfigs(ctx)) await read(file, 'codex', path.basename(file) === 'config.toml' ? '' : path.basename(file), [ctx.cwd, ctx.codexHome]);
  await read(path.join(systemFolder(), 'config.toml'), 'codex-system', '', [ctx.cwd]);
  for (const dir of ancestors(ctx.cwd)) {
    if ((await real(path.join(dir, '.codex'))) !== (await real(ctx.codexHome))) await read(path.join(dir, '.codex/config.toml'), 'codex-project', await real(dir), [dir, ctx.cwd]);
  }
  const out = [];
  for (const { name, raw, at } of tables) {
    // Codex puts the places on top of each other, so a project can switch off a server of the user. A profile
    // only counts while it is selected, and nobody can tell from here whether it is.
    const others = tables.filter((t) => t.name === name && t.raw !== raw);
    const above = others.filter((t) => t.at.source === 'codex-project' || (at.source === 'codex-system' && t.at.source === 'codex' && t.at.place === ''));
    if ([raw, ...above.map((t) => t.raw)].some((r) => r.enabled === false) && !others.some((t) => t.raw.enabled === true)) continue;
    // Only settings such as which tools to show. They change nothing about what runs.
    if (!['command', 'args', 'url', 'env', 'env_vars', 'cwd', 'http_headers', 'env_http_headers', 'http_headers_helper', 'bearer_token_env_var'].some((k) => raw[k] !== undefined)) continue;
    for (const s of extractMcpServers({ mcp_servers: { [name]: raw } })) out.push({ ...s, name, ...at, home: ctx.home });
  }
  for (const plugin of await plugins(ctx)) out.push(...(await pluginServers(plugin, ctx.home)));
  return out;
}

// ---------- session start ----------

/**
 * Plugins and MCP servers can start before any hook runs. All that is left is to tell the person. Known malware is
 * named whatever was approved or trusted before, since a package can be found out later.
 * @param {Options & { iocs?: Object }} options
 */
export async function sessionNotice(options) {
  const ctx = context(options);
  const { approved, trusted } = await loadApprovals(ctx.home);
  const names = new Set();
  const seen = await Promise.all((await plugins(ctx)).map(async (plugin) => {
    // One plugin that cannot be read must not hide the others.
    const found = { plugin, parts: await collect(plugin.path, { depth: 4 }).catch(() => null) };
    if (await isTrustedInCodex(plugin.path, trusted, ctx)) return found;
    const unread = !found.parts || found.parts.errors.some((e) => /\.(?:json|toml)\b/i.test(e));
    // Reading every file takes time, so only do it for a plugin that starts something.
    if (!unread && found.parts.autoruns.length + found.parts.mcp.filter(ofPlugin).length === 0) return found;
    return { ...found, state: await pluginStatus(plugin, approved, null) };
  }));
  for (const { plugin, state } of seen) if (state && state !== 'approved') names.add(`plugin "${clean(plugin.name)}"${state === 'changed' ? ' (changed since you approved it)' : ''}`);
  const all = await servers(ctx);
  const malware = ctx.iocs ? await knownMalware(ctx.iocs, seen, all).catch(() => []) : [];
  for (const s of all) {
    if (s.plugin || (await isTrustedInCodex(s.file, trusted, ctx))) continue;
    const { before, changed } = await serverStatus(s, approved);
    if (!before || changed?.length !== 0) names.add(`MCP server "${clean(s.name)}"`);
  }
  return atStart({ names, malware });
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
