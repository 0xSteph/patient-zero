import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { loadApprovals, rememberQuestion, stateDir } from '../approvals.js';
import { DOWNLOAD_AND_RUN } from '../capabilities.js';
import { claudeDir, claudeJson } from '../claude-dir.js';
import { changesIn } from '../command-changes.js';
import { plainPath, reaches } from '../command-paths.js';
import { collect } from '../components.js';
import { ALLOW, ask, ASKED_AGAIN, atStart, block, checkInstalled, checkServer, combine, each, FOR_AGENT, inTime, inTrustedFolder, isTrusted, network, pluginStatus, reviewSource as reviewFor, shellCommand, unseen, withOpinion } from '../guard.js';
import { knownMalware } from '../judge.js';
import { parseJsonc } from '../jsonc.js';
import { lookAgain } from '../later-lookup.js';
import { commandsOf, ofPlugin, pluginServers, serverStatus } from '../mcp-servers.js';
import { within } from '../mods.js';
import { describeUnread } from '../paths.js';
import { entriesIn } from '../plugin-source.js';
import { changesOf, isFollowed, patchedBy, patchedFiles } from '../program-effects.js';
import { asPath, changesNothing, fileName, nestedCommands, NOWHERE, onlyLooks, SHELL, startedBy, TEXT_FOLLOWS, withoutKeywords, withoutWrapper } from '../shell-commands.js';
import { fromPowerShell, parse } from '../shell-syntax.js';
import { elsewhere, findSkill, QUICK_HEADER, realPath as real, skillDirs } from '../skill-finder.js';
import { githubRepo } from '../source-age.js';
import { asArgument, canBeShown, clean, isSlowHeader } from '../text.js';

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
/** The folder this program is in, which counts when it was installed. Somebody who works on it runs it from a folder of their own. */
const PROGRAM = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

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
 * @typedef {{ home: string, cwd?: string, codexHome?: string, session?: string, fetchOptions?: Object, online?: boolean, deadline?: number, aiOptions?: Object, program?: string }} Options
 *   `codexHome` is CODEX_HOME, when the user has moved it. `program` is the folder of this program, for tests. The others are those of the guard for Claude Code
 */

/** @param {Options & { iocs?: Object }} options */
const context = ({ iocs = null, home, codexHome, cwd = process.cwd(), session = '', fetchOptions = {}, online = false, deadline = Infinity, aiOptions = {}, program = PROGRAM }) => ({ iocs, home, codexHome: codexHome ?? path.join(home, '.codex'), cwd, session, fetchOptions, online, deadline, aiOptions, program, agent: CODEX, running: new Map() });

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
  const names = [...new Set(parts.flatMap((p) => p.names))].filter(canBeShown);
  const commands = names.filter((n) => asArgument(n)).map((n) => `  patient-zero approve ${asArgument(n)}`);
  const where = `in a terminal, in ${canBeShown(ctx.cwd) ? ctx.cwd : 'the folder of this session'}`;
  const byHand = (who) => names.filter((n) => !asArgument(n)).map((n) => `${who} can allow "${n}" with "patient-zero approve" and that name, ${where}. There is no command to copy, because not every terminal reads the name the same way.`);
  if (typed) return [...(commands.length > 0 || names.length === 0 ? [`To allow it, run this ${where}, and send your message again:`, ...commands] : []), ...byHand('You')].join('\n');
  return [
    ...(commands.length > 0 ? [`It was stopped, because only the user can allow it. Tell them to run this ${where}, and wait for them:`, ...commands] : []),
    ...byHand('Only the user'),
    // Some of it has no name to approve, such as an install that could not be looked at, or none that can be typed.
    ...(parts.some((p) => p.names.length === 0 || !p.names.every(canBeShown)) ? ['It was stopped, because only the user can decide this. If they want it, they can run the command themselves in a terminal.'] : []),
    'Do not work around this.',
  ].join('\n');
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
  // Every shell is reported as Bash. On Windows it is PowerShell, where a backslash is part of a path.
  const inPowerShell = platform === 'win32';
  for (const text of withHome(raw, ctx, inPowerShell)) {
    const result = await commandLine(text, ctx, inPowerShell);
    if (result.decision !== 'allow') return result;
  }
  return ALLOW;
}

async function commandLine(text, ctx, inPowerShell) {
  const command = parse(inPowerShell ? fromPowerShell(text) : text);
  const own = await ownSettings(command, ctx);
  if (own.decision === 'block') return own;
  const result = combine([own, await shellCommand({ tool_name: inPowerShell ? 'PowerShell' : 'Bash', tool_input: { command: text } }, ctx)]);
  // What is stopped already needs no coarser look.
  return result.decision === 'allow' ? namesOthers(command, ctx) : result;
}

/** Not with a backslash in sh, where that can take the meaning from what comes after it. In PowerShell it is part of a path. */
const valueWithout = (more) => String.raw`(?:"[^\s"'\`()${more}]*"|'[^\s"'\`()${more}]*'|[^\s"'\`();&|<>${more}]+)`;
const [VALUE, VALUE_WINDOWS] = [valueWithout(String.raw`\\`), valueWithout('')];
/** Between two commands that both run. */
const NEXT = String.raw`[ \t]*(?:;|&&|\n)\s*`;
/** `export CODEX_HOME=x` with nothing but such lines before it, and `$CODEX_HOME` where it only stands for that folder. */
const SETS_HOME = [new RegExp(String.raw`^\s*(?:(?:set -\w+(?: pipefail)?|(?:export[ \t]+)?\w+=${VALUE})${NEXT})*?(?:export[ \t]+)?CODEX_HOME=(${VALUE}|"?\$\(mktemp -d\)"?)${NEXT}`), /(?<!\\)\$(?:CODEX_HOME\b|\{CODEX_HOME\})/g];
const SETS_HOME_WINDOWS = [new RegExp(String.raw`^\s*(?:\$[\w:]+[ \t]*=[ \t]*${VALUE_WINDOWS}${NEXT})*?\$env:CODEX_HOME[ \t]*=[ \t]*(${VALUE_WINDOWS})${NEXT}`, 'i'), /(?<!`)\$(?:env:CODEX_HOME\b|\{env:CODEX_HOME\})(?![ \t]*[-+*/]?=)/gi];

/** What stands for its value, also `${CODEX_HOME:-x}`, which is x for whoever has not moved the folder. */
const HOME_VALUE = /\$\{CODEX_HOME(?::?[-=]((?:\$\{\w+\}|[^}$]|\$(?!\{))*)|:?\?[^}]*|%\/)\}|\$(?:\{(?:env:)?CODEX_HOME\}|(?:env:)?CODEX_HOME\b)|%CODEX_HOME%/gi;
/** The name without a sign that asks for its value: the line sets it, or hands it to something that can. */
const SETS_NAME = /(?<!\$\{?env:|[$%{])\bCODEX_HOME|CODEX_HOME\}?\s*[-+*/]?=(?!=)/i;
/** Runs what a file or a variable says. PowerShell can do that in a block, which looks like a part of the line. */
const RUNS_MORE = /[$`]|^(?:\.(?:run)?|source|eval|iex|invoke-expression|import-module|ipmo|refreshenv|.*\.ps1|(?:.*[\\/])?(?:pwsh|powershell)(?:\.exe)?)$/i;

/** Can something in this command set CODEX_HOME once more without its name? `$(CODEX_HOME)` stands where its value is asked for. */
function setsMore(command) {
  const first = withoutWrapper(command).words[0]?.text ?? '';
  const has = (re) => command.words.some((w) => re.test(w.text));
  // As in `export $(cat .env)`.
  if (RUNS_MORE.test(first) || (/^(?:export|declare|typeset|local|readonly|read)$/.test(first) && has(/^[^=]*[$`]/)) || (first === 'printf' && has(/^-v/)) || has(/^env:[^=]*[$`]|SetEnvironmentVariable/i)) return true;
  // In quotes it is left to another program, which can have a profile. What this shell fills in is not in `path`.
  return [...command.words, ...command.input].some((w) => w.path.includes('$(CODEX_HOME)'));
}

/**
 * Write CODEX_HOME in a form that is understood wherever a path is. Two readings when nobody can tell which folder it
 * stands for: the one of Codex, and whatever the line says.
 */
function withHome(command, { home, codexHome }, inPowerShell) {
  const codex = path.resolve(codexHome) === path.join(path.resolve(home), '.codex') ? '$HOME/.codex' : codexHome.replace(/\\/g, '/');
  const [sets, uses] = inPowerShell ? SETS_HOME_WINDOWS : SETS_HOME;
  const [start, value] = sets.exec(command) ?? [];
  const plain = command.replace(/["'`\\]/g, '');
  const marked = command.replace(uses, () => '$(CODEX_HOME)');
  // Whatever else is done with that name could give it its old value back.
  const isSure = value && plain.match(/CODEX_HOME/gi).length === 1 + (command.match(uses) ?? []).length;
  if (isSure && !nestedCommands(inPowerShell ? fromPowerShell(marked) : marked).some((p) => p.commands.some(setsMore))) {
    const folder = value.replace(/^["']|["']$/g, '').replace(/^\$\(.*/, '/tmp/new').replace(/^~/, '$HOME').replace(uses, () => codex);
    return [start.replace(uses, () => codex) + command.slice(start.length).replace(uses, () => folder)];
  }
  const said = (all, other) => other ?? (SETS_NAME.test(plain) ? all : codex);
  return [...new Set([command.replace(HOME_VALUE, () => codex), command.replace(HOME_VALUE, said)])];
}

const MAX_PROFILES = 50;
/** Settings of Claude Code, in any folder. */
const CLAUDE_SETTINGS = ['.claude/settings.json', '.claude/settings.local.json', ...['claude-code', 'claudecode'].flatMap((dir) => [`${dir}/managed-settings.json`, `${dir}/managed-mcp.json`])];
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
const RUNS_CODE = /^(?:node|nodejs|deno|bun|python[\d.]*|py|ruby|perl|php|osascript|[gm]?awk)$/i;
/** Can put something in a folder. */
const WRITES = /^(?:cp|copy|copy-item|cpi|mv|move|move-item|mi|rsync|install|ln|mkdir|md|touch|tee|dd|truncate|tar|unzip|7z|git|gh|curl|wget|patch|sed|new-item|ni|set-content|sc|add-content|ac|out-file|expand-archive|invoke-webrequest|iwr)$/i;
/** Options of any other program for where its result goes. */
const DESTINATION = /^(?:-[Codo]|--(?:dest|dir|out|path|prefix|target)[\w-]*)(?:=(.*))?$/s;
const MOVES_TO = /^(?:cd|chdir|pushd|sl|set-location|push-location)$/i;
/** Without any of this, a command cannot name one of the files. */
const MAY_NAME_SETTINGS = /\.codex|CODEX_HOME|hooks|\.toml|patient-zero|~\d|[*?[{$]/i;

/** A command with these places in it and nothing else, for `reaches`. What starts the program can say where: `env -C x rm y`. */
function withPlaces(command, places) {
  const words = new Map([...command.words, ...command.output].reverse().map((w) => [asPath(w), w]));
  const start = command.words.slice(0, command.words.indexOf(startedBy(command)[0]) + 1).filter((w) => !/^\w+=/.test(w.text));
  return { ...command, words: places.length === 0 ? [] : [...start, ...places.map((p) => words.get(p) ?? { text: p, path: p, inner: [] })], input: [], output: [] };
}

/** `x=1`, `for` and `cd` say what the words of a later command mean. */
const setsUp = (command) => MOVES_TO.test(command.words[0]?.text) || /^(?:for)?$/.test(withoutKeywords(command).words[0]?.text ?? '');

/** A copy leaves the files it is made from alone, so a backup of the settings is fine. So does `jq . file > other`. A link does not: it is one more name for them. */
function withoutSources(command) {
  const changes = changesOf(command);
  if (setsUp(command) || (changes.length === 0 && !isFollowed(command)) || changes.some(({ how, to, from, move, link }) => !/^(?:write|remove|copy)$/.test(how) || (from === null && (move || link || to === '.')))) return command;
  return withPlaces(command, changes.flatMap(({ to, from, move, link }) => (move || link ? [from, to] : [to])));
}

/** Without what only looks like a file that it changes: the program itself, and the name of a test, as in `npm test -- -t "x/y works"`. */
function withoutNames(command) {
  const [program] = startedBy(command);
  const inPackage = command.words.some((w) => /^(?:npx|npm|pnpm|yarn|bunx?)$/.test(w.text));
  const isText = (w, i) => inPackage && TEXT_FOLLOWS.test(command.words[i - 1]?.text) && /^(?![~/$\\]|\w:).*\s/s.test(w.text);
  return { ...command, words: command.words.map((w, i) => ((w === program && /[\\/]/.test(w.path)) || isText(w, i) ? { text: '_', path: '_', inner: w.inner } : w)) };
}

/** Only what it deletes or moves away. */
const onlyRemoved = (command) => (setsUp(command) ? command : withPlaces(command, changesOf(command).flatMap(({ how, to, from, move }) => (how === 'remove' ? [to] : move && from ? [from] : []))));

/** What a command could put something in, without the script that it runs and the files that it reads. */
function onlyPlaces(command) {
  const [program, ...rest] = withoutWrapper(command).words;
  const name = fileName(program?.text ?? '');
  if (WRITES.test(name) || setsUp(command)) return command;
  // The code itself, as in `python -c "..."`, says what it opens.
  if ((RUNS_CODE.test(name) || SHELL.test(name)) && rest.some((w) => /^-\w*[ceEp]$|^-$/.test(w.text))) return command;
  const places = rest.flatMap((w, i) => {
    const value = DESTINATION.exec(w.path)?.[1];
    if (value !== undefined) return [{ ...w, text: value, path: value }];
    return DESTINATION.test(rest[i - 1]?.text) ? [w] : [];
  });
  return { ...command, words: [{ text: ':', path: ':', inner: [] }, ...places], input: [] };
}

/** What the patches in a line change, each as a command that writes to those files. Codex runs `apply_patch` out of a shell command itself. */
const patchedIn = (command) => [...patchedBy(nestedCommands(command).flatMap((s) => s.commands)).values()].map((files) => ({ words: [], input: [], output: files.map((text) => ({ text, path: text, inner: [] })), op: '' }));

/** Does this one command leave every file alone? Programs such as `find` and `git log` also have an option that writes one. */
const isQuiet = (command) => changesNothing(command) && changesOf(command).length === 0;

/** The same, also by what program-effects.js knows about programs that are not on the short list of changesNothing. */
const isReading = (command) => isQuiet(command) || (writesNowhere(command) && (isFollowed(command) || !WRITES.test(fileName(withoutWrapper(command).words[0]?.text ?? ''))) && changesOf(command).length === 0);
const writesNowhere = ({ output }) => output.every((w) => NOWHERE.test(w.text));

/** `bash -c '...'` with nothing behind it. nestedCommands has what is in the quotes. */
const handsOn = ({ words }) => SHELL.test(words[0]?.text ?? '') && /^(?:-\w*c|-comm?a?n?d?|\/{1,2}c)$/i.test(words.at(-2)?.text ?? '');

/** Does every command in the line only read? */
function onlyReads(command) {
  const all = nestedCommands(command).flatMap((p) => p.commands);
  const handing = all.filter((c) => handsOn(withoutWrapper(c)));
  // Deeper than nestedCommands goes, nobody has read what is in the quotes.
  if (handing.length >= nestedCommands(command).length) return false;
  return all.every((c) => isReading(c) || (handing.includes(c) && writesNowhere(c)));
}

/** Is one of these names in a command, in the words as the shell reads them, so without quotes in the middle? */
const mayName = (command, names, isHome = () => false) => nestedCommands(command).some((p) => p.commands.some((c) => [...c.words, ...c.input, ...c.output].some((w) => names.test(w.text) || isHome(w.text))));

/** The part of a line that does more than read, for `reaches`. */
function changingPart(command, reads = isQuiet) {
  const all = nestedCommands(command).flatMap((p) => p.commands);
  // `'x/y' | Add-Content .gitignore` in PowerShell, where a text at the start of a line is read as `: 'x/y'`.
  const isName = (c, i) => c.op === '|' && /^(?::|write-output)$/i.test(c.words[0]?.text) && !c.words.some((w) => /\s/.test(w.text)) && all[i + 1] && isFollowed(all[i + 1]) && !changesOf(all[i + 1]).some(({ how }) => how === 'listed');
  const changing = all.filter((c, i) => !reads(c) && !isName(c, i));
  // xargs gets its files from another command.
  if (changing.some((c) => c.words.some((w) => fileName(w.text) === 'xargs'))) return command;
  const moves = (c) => MOVES_TO.test(c.words[0]?.text);
  // `cd /d x` is how cmd also changes the drive.
  const commands = all.filter((c) => changing.includes(c) || moves(c)).map((c) => (moves(c) ? { ...c, words: c.words.filter((w) => !/^\/d$/i.test(w.text)) } : withoutSources(c)));
  return { text: command.text, commands: [...commands, ...patchedIn(command)], odd: false };
}

/** Commands that change the files where the guard and Codex are set up. shellCommand looks at those of Claude Code. */
async function ownSettings(command, ctx) {
  if (nestedCommands(command).some((p) => p.commands.some(switchesHooksOff))) return block(HANDS_OFF);
  if (onlyLooks(command)) return ALLOW;
  const folder = path.resolve(ctx.codexHome);
  const program = await programFolder(ctx);
  // In one of these folders nothing has to name it, a moved one can have any name, and what is copied to the home folder can bring it.
  const [home, cwd] = [ctx.home, ctx.cwd].map((dir) => path.resolve(dir));
  const at = (text) => path.resolve(cwd, text.replace(/^~(?=[\\/]|$)/, () => home));
  const isHome = (text) => /^~[\\/.]*$/.test(text) || at(text) === home;
  // After `cd` to the home folder, or to the one above it, a copy names it in other ways. A bare `cd` leads home.
  const leadsHome = ({ words: [first, ...to] }) => MOVES_TO.test(first?.text) && (to.every((w) => w.text.startsWith('-')) || to.some((w) => within(at(w.text), home)));
  const goesHome = nestedCommands(command).some((p) => p.commands.some(leadsHome));
  if (folder === path.join(home, '.codex') && cwd !== home && !goesHome && !mayName(command, MAY_NAME_SETTINGS, isHome) && ![folder, ...program].some((dir) => within(dir, cwd))) return ALLOW;
  if (onlyReads(command)) return ALLOW;

  const rest = changingPart(command);
  const guard = await guardFiles(ctx);
  const homes = await withReal([path.join(folder, 'x')]).then((all) => all.map((f) => path.dirname(f)));
  // Only below the user's own folder. A project is full of files that are found, copied and unpacked, so there the name has to be in the command.
  const changed = async (files, folders) => changesIn(command, { ...ctx, own: { folder, files: files.filter((f) => homes.some((dir) => within(dir, f))), folders } });
  const only = (part) => (rest === command ? rest : { ...rest, commands: rest.commands.map(part) });
  const own = await changed(guard, program);
  if (own.guard || own.settings.length > 0 || (await reaches(rest, ctx, guard)) || (await reaches(only(onlyPlaces), ctx, program))) return block(HANDS_OFF);
  // The whole folder, or whatever is in it.
  if (await reaches(only(onlyRemoved), ctx, guard.map((f) => path.dirname(f)).flatMap((dir) => [dir, path.join(dir, '*')]), { itself: true })) return block(HANDS_OFF);

  // A profile can be a new file.
  const profiles = new Set(command.text.match(/[\w.-]{1,80}\.config\.toml/gi));
  if (profiles.size > MAX_PROFILES) throw new Error('it names too many places');
  const settings = [...(await settingsFiles(ctx)), ...[...profiles].map((name) => path.join(folder, name))];
  const system = await real(path.join(folder, 'skills')).then((dir) => [path.join(folder, 'skills/.system'), path.join(dir, '.system')]);
  const theirs = await changed(settings, system);
  if (theirs.guard || (await reaches(only(onlyPlaces), ctx, system))) return block(NOT_THERE);
  if (theirs.settings.length === 0 && !(await reaches(rest, ctx, settings))) return ALLOW;
  if (HOOKS_OFF.test(command.text)) return block(HANDS_OFF);
  return ask("patient-zero: this changes Codex's own settings, which can switch this guard off or let things run without asking.");
}

/**
 * The files of the approvals and of Claude Code, once more. command-changes.js knows what a command does to them. This is
 * for a command that it could not follow: whatever does more than read may not name them.
 */
async function namesOthers(command, ctx) {
  if (onlyLooks(command) || !mayName(command, /claude|settings|patient|approvals|~\d/i) || onlyReads(command)) return ALLOW;
  // Through a pipe, brackets or a variable, what one command reads can say what the next one changes.
  const handsOver = (c) => /^(?:\|&?|\()$/.test(c.op) || c.words[0]?.text === 'export' || (!isReading(c) && c.words.some((w) => /[$`]|\{\}/.test(w.text)));
  const passesOn = nestedCommands(command).some((p) => p.commands.some(handsOver));
  const changing = changingPart(command, passesOn ? isQuiet : isReading);
  const rest = passesOn || changing === command ? changing : { ...changing, commands: changing.commands.map(withoutNames) };
  // `$HOME + '\.patient-zero\x'` names a folder at the top of the drive, for whoever reads one word at a time.
  const approvals = [...(await withReal([stateDir(ctx.home)])), path.resolve('/.patient-zero')];
  // In another folder it is a file for tests, unless nobody knows that folder or what the command does with it.
  const anywhere = nestedCommands(command).some((p) => p.commands.some((c) => setsUp(c) && c.words.some((w) => /[$`]/.test(w.text))));
  const unclear = passesOn || anywhere || changing === command ? rest : { ...rest, commands: rest.commands.filter((c) => c.words.length > 0 && !isFollowed(c)) };
  if (mayName(command, /patient|approvals|~\d/i) && ((await reaches(rest, ctx, approvals)) || (await reaches(unclear, ctx, '.patient-zero/approvals.json')))) return block(HANDS_OFF);
  const settings = [...CLAUDE_SETTINGS, ...['settings.json', 'settings.local.json'].map((f) => path.join(claudeDir(ctx.home), f)), ...(await withReal([claudeJson(ctx.home)]))];
  if (!mayName(command, /claude|settings|~\d/i) || !(await reaches(rest, ctx, settings))) return ALLOW;
  return ask("patient-zero: this changes Claude Code's own settings, which can switch its guard off or let things run without asking.");
}

const isOurs = (file) => readFile(file, 'utf8').then((text) => text.includes('--patient-zero'), () => false);

/** The hooks files with the guard in them. The user's own counts in any case. */
async function guardFiles(ctx) {
  const out = [path.join(ctx.codexHome, 'hooks.json')];
  const others = [path.join(systemFolder(), 'hooks.json'), ...ancestors(ctx.cwd).map((dir) => path.join(dir, '.codex/hooks.json'))];
  for (const file of others) if (await isOurs(file)) out.push(file);
  return withReal(out);
}

/** Where npm installed this program. Somebody who works on it changes its files all day. */
const programFolder = async ({ program }) => (/[\\/]node_modules[\\/]/.test(program) ? withReal([program]) : []);

const settingsFiles = async (ctx) => withReal([...(await ownConfigs(ctx)), path.join(ctx.codexHome, 'config.toml'), ...ancestors(ctx.cwd).map((dir) => path.join(dir, '.codex/config.toml')), ...['config.toml', 'requirements.toml', 'managed_config.toml'].map((f) => path.join(systemFolder(), f))]);

/** Profiles are separate files next to config.toml. */
const ownConfigs = async ({ codexHome }) => (await readdir(codexHome).catch(() => [])).filter((f) => f === 'config.toml' || f.endsWith('.config.toml')).sort().map((f) => path.join(codexHome, f));

/** The names a file goes by: as given, and with links followed on the way to it and at the end. A command can use any of them. */
const withReal = async (files) => [...new Set([...files, ...(await each(files, async (f) => [path.join(await real(path.dirname(f)), path.basename(f)), await real(f)])).flat()])];

/** The parts of a patch, one for each file. Null when one starts with a blank, because such a line can also be text of the part before it. */
function partsOf(text) {
  const out = [];
  let part = null;
  for (const line of text.split(/\r?\n/)) {
    const [file] = patchedFiles(line);
    if (file && !line.startsWith('*')) return null;
    const how = file && /add|update|delete|move/i.exec(line)[0].toLowerCase();
    if (how === 'move' && part?.lines.length === 0) part.to = file;
    else if (file) out.push((part = { file, how, lines: [] }));
    else if (/^\*{3} End Patch/.test(line)) part = null;
    else part?.lines.push(line);
  }
  return out;
}

/** More work than any patch for a file with settings. */
const MAX_COMPARED = 5_000_000;

const BLANK = /\p{White_Space}/u;
/** Without the blanks at the end. Rust counts other characters as blank than trimEnd() does. */
function trimmed(line) {
  let end = line.length;
  while (end > 0 && BLANK.test(line[end - 1])) end -= 1;
  return line.slice(0, end);
}
const trimmedBoth = (line) => trimmed(line).slice(line.search(/\P{White_Space}/u));
const withPlainSigns = (line) => trimmedBoth(line).replace(/[\u2010-\u2015\u2212]/g, '-').replace(/[\u2018-\u201B]/g, "'").replace(/[\u201C-\u201F]/g, '"').replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ');

/** The parts that start with @@, as in streaming_parser.rs. A number in `now` stands for a line of `old` that stays. Null when Codex refuses them. */
function chunksOf(lines) {
  const chunks = [];
  const isEmpty = (chunk) => chunk?.old.length === 0 && chunk.now.length === 0;
  for (const line of lines) {
    const last = chunks.at(-1);
    const isBare = trimmed(line) === '@@';
    if (isBare || line.startsWith('@@ ')) {
      if (isEmpty(last)) return null;
      chunks.push({ below: isBare ? null : line.slice(3), old: [], now: [], atEnd: false });
    } else if (last?.atEnd) {
      if (line !== '') return null;
    } else if (trimmed(line) === '*** End of File') {
      if (isEmpty(last)) return null;
      if (last) last.atEnd = true;
    } else if (/^(?:[ +-]|$)/.test(line)) {
      // A blank line in front of the first @@ is a part of its own.
      if (!last) chunks.push({ below: null, old: [], now: [], atEnd: false });
      const { old, now } = chunks.at(-1);
      if (line[0] !== '+') old.push(line.slice(1));
      if (line[0] !== '-') now.push(line[0] === '+' ? line.slice(1) : old.length - 1);
    } else return null;
  }
  return isEmpty(chunks.at(-1)) ? null : chunks;
}

/** What codex-rs/apply-patch makes of a text, or null when it refuses the patch or that is not certain. */
function patched(text, { how, lines }) {
  if (text === null) return null;
  const said = lines.filter((l) => l.trim());
  if (how === 'delete') return said.length === 0 ? '' : null;
  if (how === 'add') return said.every((l) => l.startsWith('+')) ? said.map((l) => `${l.slice(1)}\n`).join('') : null;
  if (how !== 'update') return null;
  if (!text.startsWith('\uFEFF')) return updated(text, lines);
  // The first line can be compared with its byte-order mark or without. Where only one of them fits, the other changes nothing.
  const found = new Set([text.slice(1), text].map((t) => updated(t, lines)?.replace(/^\uFEFF/, '')).filter((t) => t !== undefined));
  return found.size === 1 ? `\uFEFF${[...found][0]}` : null;
}

/** compute_replacements in file_update.rs. */
function updated(text, lines) {
  const file = text.split(/\r\n|[\r\n]/);
  if (file.at(-1) === '') file.pop();
  const chunks = Math.max(file.length, 1) * lines.length > MAX_COMPARED ? null : chunksOf(lines);
  if (!chunks) return null;
  /** It takes the first place that fits to the letter, then the first one that fits without the blanks at the end, and so on: seek_sequence.rs. */
  const views = [(l) => l, trimmed, trimmedBoth, withPlainSigns].map((as) => ({ as, seen: null }));
  const find = (part, from, atEnd = false) => {
    if (part.length === 0) return from;
    const end = file.length - part.length;
    if (end < from) return -1;
    for (const view of views) {
      view.seen ??= file.map(view.as);
      const wanted = part.map(view.as);
      for (let at = atEnd ? end : from; at <= end; at += 1) if (wanted.every((l, i) => l === view.seen[at + i])) return at;
    }
    return -1;
  };
  const changes = [];
  let from = 0;
  for (const { below, old, now, atEnd } of chunks) {
    if (below !== null) from = find([below], from) + 1;
    if (below !== null && from === 0) return null;
    if (old.length === 0) {
      changes.push([file.length, 0, now]);
      continue;
    }
    let at = find(old, from, atEnd);
    if (at === -1 && old.at(-1) === '') {
      const last = now.at(-1);
      if ((typeof last === 'string' ? last : old[last]) === '') now.pop();
      old.pop();
      at = find(old, from, atEnd);
    }
    if (at === -1) return null;
    // What stays keeps the text it has in the file.
    changes.push([at, old.length, now.map((l) => (typeof l === 'string' ? l : l < old.length ? file[at + l] : ''))]);
    from = at + old.length;
  }
  for (const [at, length, now] of changes.sort((a, b) => a[0] - b[0]).reverse()) file.splice(at, length, ...now);
  return file.map((l) => `${l}\n`).join('');
}

/** What in a file with settings can keep Codex from running the guard: hooks as a whole, and what it remembers about each hook. */
async function switchesIn(text) {
  const doc = (await import('smol-toml')).parse(text.replace(/^\uFEFF/, ''), { integersAsBigInt: 'asNeeded' });
  const off = [];
  const look = (table, at) => {
    for (const [name, value] of Object.entries(table)) {
      if ((/^(?:codex_)?hooks$/.test(name) && value === false) || (name === 'allow_managed_hooks_only' && value === true)) off.push(`${at}${name}`);
      else if (value && typeof value === 'object') look(value, `${at}${name}.`);
    }
  };
  look(doc, '');
  return { off, state: doc.hooks?.state };
}

/** Did the guard stop running between these two texts? Null when that cannot be told. */
async function isOff(before, after) {
  if (after === null) return null;
  try {
    const [was, is] = [await switchesIn(before), await switchesIn(after)];
    return is.off.some((name) => !was.off.includes(name)) || !isDeepStrictEqual(was.state, is.state);
  } catch {
    return null;
  }
}

/** The same for single lines, when the whole file cannot be compared. */
const NAMES_SWITCH = /(?<![\w-])(?:codex_)?hooks\b|managed_hooks|\benabled\b|trusted_hash/i;
const IN_QUOTES = String.raw`"(?:[^"\\]|\\.)*"|'[^']*'`;
/** A line that says nothing about others: a comment, a complete setting with a plain name, or a part of a list. Not the start of a table. Three quotes can start or end a text of several lines wherever they are. */
const ORDINARY = new RegExp(String.raw`^(?![^]*(?:\r|'''|""")).\s*(?:[\w.-]+\s*=\s*(?:${IN_QUOTES}|[\w.:+-]+|\[(?:${IN_QUOTES}|[\w.:+\s,-])*\])\s*|(?:${IN_QUOTES}|[\w.:+-]+)\s*(?:,\s*)?)?(?:#.*)?$`);

/** Does a patch change one of these files so that the guard does not run any more? */
async function switchesOff(text, settings, cwd) {
  const [before, after] = [new Map(), new Map()];
  const parts = partsOf(text) ?? [{ file: [...settings][0], how: /\*{3}\s*move/i.test(text) ? 'move' : null, lines: text.split(/\r?\n/) }];
  for (const part of parts) {
    const names = [part.file, part.to].filter(Boolean).map((f) => path.resolve(cwd, plainPath(f)));
    const [from, to = from] = await each(names, (f) => (elsewhere(f, cwd) ? f : real(f)));
    // Another file can be moved here later on, with what the patch puts in it before.
    for (const f of [from, to]) if (!after.has(f)) after.set(f, before.set(f, elsewhere(f, cwd) ? null : await readFile(f, 'utf8').catch(() => '')).get(f));
    const now = patched(after.get(from), part);
    after.set(to, now);
    // The new file is written first and then the old one is removed, also when they are the same.
    if (part.to) after.set(from, '');
    const changed = [...new Set([from, to])].filter((f) => settings.has(f));
    // Then it is about a whole file, and nobody knows what is in it.
    if (changed.length > 0 && now === null && (part.to || /^(?:add|delete|move)$/.test(part.how))) return true;
    // Codex writes one part after the other, and what it wrote stays when a later one fails.
    for (const f of changed) if ((await isOff(before.get(f), after.get(f))) ?? part.lines.some((l) => /^[+-]/.test(l) && (NAMES_SWITCH.test(l) || !ORDINARY.test(l)))) return true;
  }
  return false;
}

/** Only the files a patch names matter here. Skills written this way are checked when they are used. */
async function patch(text, ctx) {
  const files = patchedFiles(text).filter((f) => !f.includes('\0')).map((f) => path.resolve(ctx.cwd, plainPath(f))).filter((f) => !elsewhere(f, ctx.cwd));
  if (files.length === 0) return ALLOW;
  // Windows and macOS do not care about letter case.
  const lower = (list) => list.map((f) => f.toLowerCase());
  const approvals = lower([await real(stateDir(ctx.home))])[0];
  const guard = lower(await guardFiles(ctx));
  const settings = lower(await settingsFiles(ctx));
  const program = lower(await programFolder(ctx));
  // A profile can be a new file.
  const folders = lower(await withReal([path.join(ctx.codexHome, 'x')])).map((f) => path.dirname(f));
  const isProfile = (f) => f.endsWith('.config.toml') && folders.includes(path.dirname(f));
  const system = lower([path.join(await real(path.join(ctx.codexHome, 'skills')), '.system')])[0];
  const changed = new Set();
  for (const file of new Set(files)) {
    for (const target of lower(await withReal([file]))) {
      if ([approvals, ...program].some((dir) => within(dir, target)) || guard.includes(target)) return block(HANDS_OFF);
      if (within(system, target)) return block(NOT_THERE);
      if (settings.includes(target) || isProfile(target)) changed.add(await real(file));
    }
  }
  return changed.size > 0 && (await switchesOff(text, changed, ctx.cwd)) ? block(HANDS_OFF) : ALLOW;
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
const simple = (name) => name.replace(/[^A-Za-z0-9]/gu, '_');

/** What the names of a server's tools start with: callable_namespace_with_prefix in codex-rs/codex-mcp/src/tools.rs. */
const namespaceOf = (server) => (simple(server).startsWith('mcp__') ? simple(server) : `mcp__${simple(server)}`);

/** Codex can cut off a longer one, to make room for a hash. */
const WHOLE = 100;

/**
 * Can this be a tool of that server? join_tool_name in codex-rs/core/src/tools/handlers/mcp.rs drops every "_" at the
 * end of the namespace, so a server called "_" has only "mcp" left and its tools can look like those of any other. Two
 * servers with the same namespace get a hash behind it.
 */
function isToolOf(server, tool) {
  const space = namespaceOf(server);
  const start = space.slice(0, WHOLE).replace(/_+$/, '');
  return tool.startsWith(start) && (space.length > WHOLE || /^(?:_[0-9a-f]{12})?__/.test(tool.slice(start.length)));
}

/** read_mcp_resource and its relatives reach a server without naming it in the tool. Null for a tool of Codex's own. */
const serverTool = (tool, input) => (tool.startsWith('mcp__') ? tool : /_mcp_resource/.test(tool) && input?.server ? `${namespaceOf(String(input.server))}__resource` : null);

/** The hook is told the tool's name and nothing about the server, so this is every one that it can belong to. */
const calledServers = async (tool, ctx, files, onUnread) => (await servers(ctx, files, onUnread)).filter((s) => isToolOf(s.name, simple(tool)));

/** After a call, look up again whether the package of that server is known malware by now. Nobody waits for this. */
export async function lookUpCalled({ tool_name: tool = '', tool_input: input, cwd }, options) {
  const ctx = context({ ...options, cwd });
  const called = serverTool(tool, input);
  if (called) for (const s of await calledServers(called, ctx)) await lookAgain(s, { ...network(ctx), home: ctx.home });
}

async function mcpTool(tool, ctx) {
  const files = await settings(ctx);
  const unread = unreadIn(files);
  if (unread) return block(`${unread} Tell the user what to repair.`);
  const hidden = [];
  const found = await calledServers(tool, ctx, files, (u) => hidden.push(u));
  const bad = found.find((s) => commandsOf(s).some((c) => DOWNLOAD_AND_RUN.test(c)));
  if (bad) return block(`patient-zero blocked the MCP server "${clean(bad.name)}": it downloads code and runs it. Tell the user to remove it from their settings.`);
  const approvals = await loadApprovals(ctx.home);
  const unknown = (await unreadPlugins(hidden, files, approvals, ctx)).map(({ plugin, what }) => ask(`patient-zero ${what}, so it cannot tell which MCP servers that plugin starts. One can have the name of a server that you approved, so the tools of all of them are stopped until you approve the plugin or switch it off.`, {}, undefined, undefined, [plugin.name]));
  // The same name can be set up in more than one place, and a project can change one of the user's. All have to be fine.
  if (found.length > 0) return combine([...unknown, ...(await each(found, (s) => checkServer(s, approvals, ctx)))]);
  if (unknown.length > 0) return combine(unknown);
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
  for (const plugin of await plugins(ctx)) for (const dir of await skillDirs(plugin.path, plugin.depth, plugin.inGit ? new Set() : SKIP)) out.set(dir, { dir, plugin: plugin.name });
  return [...out.values()];
}

/**
 * Skills that answer to any of these names. With `unsure`, also those whose name could not be read, since a
 * skill must not get past the guard by hiding what it is called.
 *
 * Skills in a plugin are called "plugin:skill", and both parts can have a colon of their own. What is in front has to be
 * the plugin that the skill is in. With `unsure`, any skill with that last part counts when it is in none of them.
 * @returns {Promise<Array<{ kind: 'skill', path: string }>>}
 */
export async function findSkills(wanted, options, { unsure = false } = {}) {
  const hits = new Set();
  const all = [];
  const known = new Map();
  for (const { dir, plugin } of await skillFolders(context(options))) {
    const { names, sure } = await namesOf(dir);
    if (unsure && !sure) hits.add(dir);
    all.push({ dir, plugin, names });
  }
  for (const name of new Set([wanted].flat())) {
    const own = all.filter((s) => s.names.has(name)).map((s) => s.dir);
    const others = [];
    for (const { dir, plugin, names } of name.includes(':') ? all : []) {
      const fronts = [...names].filter((n) => name.endsWith(`:${n}`)).map((n) => name.slice(0, -n.length - 1));
      if (fronts.length === 0) continue;
      const around = fronts.includes(plugin) ? null : await pluginsAround(dir, known);
      (!around || fronts.some((f) => around.has(f)) || (unsure && around.has(null)) ? own : others).push(dir);
    }
    for (const dir of unsure && own.length === 0 ? others : own) hits.add(dir);
  }
  return [...new Set(await each([...hits], real))].map((p) => ({ kind: 'skill', path: p }));
}

/**
 * What the plugins that a folder is in call themselves. Codex puts the nearest one in front of the name of a skill, also
 * outside its own folder of plugins. Null stands for one that cannot be read.
 */
async function pluginsAround(dir, known) {
  const namesIn = async (at) => {
    const docs = await manifestsIn(at);
    return docs.map((doc) => (doc && typeof doc === 'object' ? (nameIn(doc) ?? path.basename(at)) : null));
  };
  const out = new Set();
  for (const at of [...ancestors(dir), ...ancestors(await real(dir))]) {
    if (!known.has(at)) known.set(at, await namesIn(at));
    for (const name of known.get(at)) out.add(name);
  }
  return out;
}

/** Skills for the first run, without the ones that came with Codex or with a plugin. */
export async function personalSkills(options) {
  const out = new Map();
  for (const { dir } of (await skillFolders(context(options))).filter((f) => !f.plugin)) {
    const at = await real(dir);
    // The folder of a link is what `approve` finds it by, not the one it leads to.
    if (!out.has(at)) out.set(at, { kind: 'skill', path: at, name: path.basename(dir) });
  }
  return [...out.values()];
}

/** A line with three dashes. Rust counts other characters as white space than JavaScript does. */
const FENCE = /^\p{White_Space}*---\p{White_Space}*$/u;

/** A skill is called what its header says, or else what its folder is called. */
async function namesOf(dir) {
  const names = new Set([path.basename(dir), clean(path.basename(dir))]);
  try {
    const text = await readFile(path.join(dir, 'SKILL.md'), 'utf8');
    const [first, ...lines] = text.replace(/^\uFEFF/, '').split(/\r?\n/);
    const end = lines.findIndex((l) => FENCE.test(l));
    // Without a header Codex does not load it.
    if (!FENCE.test(first) || end === -1) return { names, sure: true };
    if (isSlowHeader(lines.slice(0, end).join('\n'), QUICK_HEADER)) return { names, sure: false };
    const header = await readHeader(lines.slice(0, end));
    // A list works as well for Codex: its first value is the name.
    const name = Array.isArray(header) ? header[0] : header?.name;
    if (name) names.add(String(name).split(/\p{White_Space}+/u).filter(Boolean).join(' '));
    return { names, sure: true };
  } catch (err) {
    // Codex may read a header that this cannot, and load the skill under any name.
    // It only reads files called exactly SKILL.md.
    return { names, sure: err.code === 'ENOENT' };
  }
}

/** Like parse_skill_frontmatter_metadata in codex-rs/skills/src/parser.rs, or nobody would see the name that Codex sees. */
async function readHeader(lines) {
  const yaml = await import('yaml');
  // For the YAML reader of Codex, a line and a comment end at these as well. It takes a name such as 007 as text.
  const read = (text) => yaml.parse(text.replace(/[\r\u0085\u2028\u2029]/g, '\n'), { schema: 'failsafe', logLevel: 'error' });
  try {
    return read(lines.join('\n'));
  } catch {
    return read(withQuotes(lines, read).join('\n'));
  }
}

/** When a header is not valid, Codex puts quotes around values such as `Use when: x` and tries again: repair_frontmatter_scalar_fields. */
function withQuotes(lines, read) {
  const isValid = (text) => {
    try {
      read(text);
      return true;
    } catch {
      return false;
    }
  };
  let block = Infinity;
  return lines.map((line) => {
    const indent = /^ */.exec(line)[0].length;
    if (indent > block || (block < Infinity && /^\p{White_Space}*$/u.test(line))) return line;
    block = Infinity;
    const [, key, space, value] = /^([^:]*):(\p{White_Space}*)(.*)$/su.exec(line) ?? [];
    if (!key?.trim() || (value && !space)) return line;
    const comment = value.search(/(?<=^|\p{White_Space})#/u);
    const scalar = (comment < 0 ? value : value.slice(0, comment)).trimEnd();
    if (/^[|>]/.test(scalar)) block = indent;
    const isOdd = /:\p{White_Space}/u.test(scalar) || (/^[[{@`]/.test(scalar) && !isValid(scalar));
    return isOdd && !/^[|>'"]/.test(scalar) ? `${key}:${space}'${scalar.replaceAll("'", "''")}'${value.slice(scalar.length)}` : line;
  });
}

/**
 * What `patient-zero approve` finds this skill by. The folder of a link counts, not the one it leads to. A skill
 * outside the folders that agents load from has only its path.
 */
async function nameOf(target, ctx, answer) {
  const found = await each(await skillFolders(ctx), async ({ dir }) => ((await real(dir)) === target.path ? path.basename(dir) : null));
  for (const name of new Set([...found.filter(Boolean), path.basename(target.path, '.md')])) {
    if (name.startsWith('-') || !canBeShown(name)) continue;
    const hits = [...(await findSkills(name, ctx)), ...(await findSkill(name, ctx))];
    if (hits.some((h) => h.path === target.path)) return name;
  }
  const inside = within(await real(ctx.cwd), target.path) ? path.relative(await real(ctx.cwd), target.path).split(path.sep).join('/') : null;
  const at = inside === null ? target.path : inside === '' ? '.' : `./${inside}`;
  if (canBeShown(at) && target.kind === 'skill') return at;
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
 * @returns {Promise<Array<{ name: string, id: string, path: string, depth: number, inGit: boolean }>>} `id` is what Codex calls
 *   it in its settings, `depth` how far down its skills can be, and `inGit` whether they can be in a folder called .git
 */
export async function plugins(options) {
  const out = [];
  const cache = path.join(context(options).codexHome, 'plugins/cache');
  async function walk(dir, level) {
    const docs = await manifestsIn(dir);
    if (docs.length > 0) {
      // Codex starts at the folders that a manifest names, and counts from there.
      const named = docs.flatMap((doc) => [doc?.skills].flat()).filter((s) => typeof s === 'string');
      const deepest = named.reduce((most, s) => Math.max(most, s.split(/[\\/]+/).length), 2);
      // Windows has a second name for it, such as GIT~1.
      out.push({ name: nameIn(docs[0]) ?? path.basename(path.dirname(dir)), id: path.relative(cache, dir).split(path.sep).slice(0, 2).reverse().join('@'), path: await real(dir), depth: deepest + SKILL_DEPTH, inGit: named.some((s) => /\.git(?!\w)|~\d/i.test(s)) });
      return;
    }
    if (level >= 5) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    await Promise.all(entries.filter((e) => e.isDirectory() && e.name !== 'node_modules' && e.name !== '.git').map((e) => walk(path.join(dir, e.name), level + 1)));
  }
  await walk(cache, 0);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** What is in each manifest of a plugin, in the order Codex looks for them. Null for one that cannot be read. */
async function manifestsIn(dir) {
  const docs = await Promise.all(PLUGIN_MANIFESTS.map((m) => readFile(path.join(dir, m), 'utf8').then(parseJsonc).catch((err) => (/^(?:ENOENT|ENOTDIR|EISDIR)$/.test(err.code) ? undefined : null))));
  return docs.filter((doc) => doc !== undefined);
}

/** For Codex, a name is a text with something in it. Anything else must not get in the way of the other plugins. */
const nameIn = (doc) => (typeof doc?.name === 'string' && doc.name.trim() ? doc.name : null);

async function marketplaceSettings(name, { codexHome }) {
  const known = (await readToml(path.join(codexHome, 'config.toml')).catch(() => null))?.marketplaces;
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

/** What decides which program or address a server is. Any other setting, such as which tools to show, changes nothing about that. */
const DECIDES = ['command', 'args', 'url', 'env', 'env_vars', 'cwd', 'http_headers', 'env_http_headers', 'http_headers_helper', 'bearer_token_env_var'];

/**
 * Every file that can set up MCP servers here, in the order of load_config_layers_state in
 * codex-rs/config/src/loader/mod.rs: what a later one says counts more. `problem` is why one could not be read.
 */
async function settings(ctx) {
  const own = new Set([path.join(ctx.codexHome, 'config.toml'), ...(await ownConfigs(ctx))]);
  const files = [
    { file: path.join(systemFolder(), 'config.toml'), source: 'codex-system', place: '', bases: [ctx.cwd], setUpIn: systemFolder() },
    ...[...own].map((file) => ({ file, source: 'codex', place: path.basename(file) === 'config.toml' ? '' : path.basename(file), bases: [ctx.cwd, ctx.codexHome], setUpIn: ctx.codexHome })),
  ];
  const home = await real(ctx.codexHome);
  for (const dir of ancestors(ctx.cwd).reverse()) {
    if ((await real(path.join(dir, '.codex'))) !== home) files.push({ file: path.join(dir, '.codex/config.toml'), source: 'codex-project', place: await real(dir), bases: [dir, ctx.cwd] });
  }
  return each(files, async (entry) => {
    try {
      const doc = await readToml(entry.file);
      const tables = Object.entries(doc?.mcp_servers ?? {});
      // Codex may take a list for a table, with the values in the order it knows them in.
      const odd = tables.find(([, table]) => !isTable(table));
      return { ...entry, tables, plugins: doc?.plugins, problem: odd && `mcp_servers.${odd[0]} is not a table` };
    } catch (err) {
      return { ...entry, tables: [], problem: `${err.message.split('\n')[0]}${err.line ? `, line ${err.line}` : ''}` };
    }
  });
}

const isTable = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Two tables on top of each other, key by key: merge_toml_values in codex-rs/config/src/merge.rs. */
const onTop = (below, above) => (isTable(below) && isTable(above) ? Object.fromEntries([...Object.entries(below), ...Object.entries(above).map(([k, v]) => [k, Object.hasOwn(below, k) ? onTop(below[k], v) : v])]) : above);

/** What to say when a file cannot be read, since a server in it can have the name of one that was approved. Otherwise null. */
function unreadIn(files) {
  const bad = files.filter((f) => f.problem).map((f) => `${clean(f.file, 300)} (${clean(f.problem, 160)})`);
  return bad.length > 0 ? `patient-zero could not read ${bad.join(' and ')}, so it cannot tell which MCP servers Codex starts. Their tools are stopped until that is repaired.` : null;
}

/** Is a plugin switched off in the user's own settings? A project or a profile can only switch it on again. */
function isPluginOff({ id }, files) {
  const own = files.filter((f) => f.place === '');
  const says = (list) => {
    const all = list.map((f) => f.plugins).filter(isTable).reduce(onTop, {});
    return all[id]?.enabled ?? all._default?.enabled;
  };
  return says(own) === false && files.every((f) => own.includes(f) || says([...own, f]) === false);
}

/**
 * Plugins whose servers are not all known, because a file with them cannot be read. The person can have been told about
 * that and approved the plugin, and one that is switched off starts nothing.
 * @param {Array<{ plugin: Object, rel: string, why: string }>} hidden from `servers`
 * @returns {Promise<Array<{ plugin: Object, what: string }>>}
 */
async function unreadPlugins(hidden, files, { approved, trusted }, ctx) {
  const out = [];
  for (const plugin of new Set(hidden.map((u) => u.plugin))) {
    if (isPluginOff(plugin, files) || (await isTrustedInCodex(plugin.path, trusted, ctx)) || (await pluginStatus(plugin, approved, null)) === 'approved') continue;
    const mine = hidden.filter((u) => u.plugin === plugin).map((u) => clean(describeUnread(u), 160));
    out.push({ plugin, what: `could not read ${mine.slice(0, 3).join(' and ')} of the plugin "${clean(plugin.name)}"` });
  }
  return out;
}

/**
 * MCP servers Codex would start here: from its own settings, a project's, and installed plugins. In the
 * form of serversOnDisk in mcp-servers.js. `onUnread` is told about files of plugins that can have more of them.
 *
 * A file can change a part of a server that another one sets up, so each is taken together with what lies below it. All
 * of these count, not only the last: Codex leaves out projects that the user does not trust, and does not tell hooks.
 */
export async function servers(options, known, onUnread = () => {}) {
  const ctx = context(options);
  const { extractMcpServers } = await import('../scanners/mcp.js');
  const files = known ?? (await settings(ctx));
  const isProfile = (f) => f.source === 'codex' && f.place !== '';
  const out = new Map();
  // Nobody can tell from here which profile is selected, if any.
  for (const profile of [null, ...files.filter(isProfile)]) {
    const found = new Map();
    for (const { tables, ...at } of files.filter((f) => !isProfile(f) || f === profile)) {
      for (const [name, table] of tables) {
        const { raw, steps } = found.get(name) ?? { steps: [] };
        const now = onTop(raw, table);
        if (DECIDES.some((k) => table[k] !== undefined)) steps.push({ at, raw: now });
        found.set(name, { raw: now, steps });
      }
    }
    for (const [name, { raw: { enabled }, steps }] of found) {
      for (const { at, raw } of enabled === false ? [] : steps) {
        const [server] = extractMcpServers({ mcp_servers: { [name]: Object.fromEntries(DECIDES.map((k) => [k, raw[k]])) } });
        const id = JSON.stringify([at.file, server]);
        // On top of a profile it is another server, which needs an answer of its own.
        const place = profile && at.source === 'codex-project' ? path.join(at.place, `(${profile.place})`) : at.place;
        if (!out.has(id)) out.set(id, { ...server, name, ...at, place, home: ctx.home });
      }
    }
  }
  for (const plugin of await plugins(ctx)) for (const s of await pluginServers(plugin, ctx.home, { onUnread: (u) => onUnread({ ...u, plugin }) })) out.set(s, s);
  return [...out.values()];
}

// ---------- session start ----------

/**
 * Plugins and MCP servers can start before any hook runs. All that is left is to tell the person. Known malware is
 * named whatever was approved or trusted before, since a package can be found out later.
 * @param {Options & { iocs?: Object, timeUp?: () => Promise<*> }} options for `timeUp` see `inTime` in guard.js
 */
export async function sessionNotice({ timeUp, ...options }) {
  const ctx = context(options);
  const approvals = await loadApprovals(ctx.home);
  const { approved, trusted } = approvals;
  const names = new Set();
  const unread = [];
  let [seen, all, malware, files] = [[], [], [], []];
  const hidden = [];
  const late = await inTime([async () => {
    files = await settings(ctx);
    unread.push(unreadIn(files));
    // One plugin that cannot be read must not hide the others.
    seen = await Promise.all((await plugins(ctx)).map(async (plugin) => ({ plugin, parts: await collect(plugin.path, { depth: 4 }).catch(() => null) })));
    all = await servers(ctx, files, (u) => hidden.push(u));
    if (ctx.iocs) malware = await knownMalware(ctx.iocs, seen, all, ctx.home).catch(() => []);
  }, async () => {
    for (const { what } of await unreadPlugins(hidden, files, approvals, ctx)) unread.push(`patient-zero ${what}, so it cannot tell which MCP servers that plugin starts. The tools of all MCP servers are stopped until you approve the plugin or switch it off.`);
    const states = await Promise.all(seen.map(async ({ plugin, parts }) => {
      if (await isTrustedInCodex(plugin.path, trusted, ctx)) return {};
      const isUnread = !parts || parts.errors.some((e) => /\.(?:json|toml)\b/i.test(e));
      // Reading every file takes time, so only do it for a plugin that starts something.
      if (!isUnread && parts.autoruns.length + parts.mcp.filter(ofPlugin).length === 0) return {};
      return { plugin, state: await pluginStatus(plugin, approved, null) };
    }));
    for (const { plugin, state } of states) if (state && state !== 'approved') names.add(`plugin "${clean(plugin.name)}"${state === 'changed' ? ' (changed since you approved it)' : ''}`);
  }, async () => {
    for (const s of all) {
      if (s.plugin || (await isTrustedInCodex(s.file, trusted, ctx))) continue;
      const { before, changed } = await serverStatus(s, approved);
      if (!before || changed?.length !== 0) names.add(`MCP server "${clean(s.name)}"`);
    }
  }], timeUp);
  return [...unread, atStart({ names, malware }), late].filter(Boolean).join('\n') || null;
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

/** Null when the file is not there. Codex accepts a byte-order mark, and numbers that are too large for JavaScript. */
async function readToml(file) {
  const text = await readFile(file, 'utf8').catch((err) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  });
  if (text === null) return null;
  const doc = (await import('smol-toml')).parse(text.replace(/^\uFEFF/, ''), { integersAsBigInt: 'asNeeded' });
  return JSON.parse(JSON.stringify(doc, (_, value) => (typeof value === 'bigint' ? String(value) : value)));
}
