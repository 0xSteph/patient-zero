import { homedir, userInfo } from 'node:os';
import path from 'node:path';
import { mentionOf, useClaudeDir } from './claude-dir.js';
import { guardedEdit, hasPackages, pluginCommand, pluginPlace, withCommand } from './guard-plugin.js';
import { readWarning, settingsChanged, showThatItRuns, standsAside, startWatching, warningFile, warningNow, warningSaid } from './guard-watch.js';

/**
 * Entry point for the hooks of Claude Code, and of Codex with `--agent codex`. Everything heavy is
 * loaded only when an event needs it, because this starts before every shell command.
 */

export const DEADLINE_MS = 150_000;
const INCOMPLETE = 'the packages that the patient-zero plugin needs are missing. Run "claude plugin uninstall patient-zero" and then "claude plugin install patient-zero" in your own terminal, where "npm --version" has to work.';
/** At the start of a session, both agents wait 30 seconds, as the installers ask. Starting this program is part of that. */
export const NOTICE_MS = 20_000;
const RELEVANT_COMMAND = /skill|plugin|dev-mods|\bmcp\b|claw(?:d)?hub|patient-zero|\bp0\b|managed-(?:settings|[*?[{$])|disableAllHooks/i;
/** Only looked for in the command, since a worktree can lie below .claude. The folder of the machine-wide settings is called claude-code. */
const RELEVANT_HERE = /\.(?:claude|agents)(?![\w-])|CLAUDE_CONFIG_DIR|approvals\.json|(?:etc|files|support)[\\/]+claude-?code(?![\w-])/i;
/** Folders that matter. A command can also spell their names in parts. */
const FOLDERS = ['.claude', '.agents', '.patient-zero', 'skills'];

/** Copies, unpacks or deletes something, for example all of the home folder or into this one. `.claude` can be in it. The last ones do that with files that something else found. */
const MOVES = /\b(?:g?cp|cpi|g?mv|mi|ln|mklink|rm|unlink|shred|trash|rimraf|rsync|scp|ditto|install|(?:bsd|g)?tar|unzip|7z[az]?|clone|worktree|submodule|download|degit|tiged|giget|copy|xcopy|robocopy|move|del|erase|rd|rmdir|ri|ren|rni|rename|(?:copy|move|remove|rename)-item|expand-archive|delete|exec(?:dir)?|xargs)\b/i;
/** `fd` only goes into folders such as `.claude` when it is told to, and then nothing has to name them. */
const FD_HIDDEN = /\bfd(?:find)?(?=[^|;&]{0,500}\s-(?:-hidden|-unrestricted|[a-zA-Z]{0,9}[Hu]))(?=.{0,500}(?:\s-[a-zA-Z]{0,9}[xX]\b|--exec|\||[)`]))/s;
/** Can look up the script behind the hooks, and starts something. */
const FINDS_HOOK = /^(?=.*\bguard\b)(?=.*\b(?:node(?:js)?|bun|deno|tsx|ts-node|nvm|fnm|volta|asdf|mise)\b).*\b(?:g?find|bfs|fd|fdfind|rg|[ef]?grep|locate|ls|du|dir|gci|get-childitem|tree)\b/is;
/** `~`, and also `~/.`, `~//` and `~/x/..` */
const HOME_ITSELF = /(?:^|[\s"'=,(]|\s-\w)(?:~|\$(?:env:)?\{?(?:HOME|USERPROFILE)\}?|%USERPROFILE%|(?:\/home|\/Users|(?:\/[a-z]|[a-z]:)[\\/]Users)[\\/][^\s\\/"';&|]+|\/root)["']?(?:[\\/]+(?:\.|(?!\.\.?[\\/])[^\s\\/;&|]+[\\/]+\.\.)(?=[\\/\s;&|)"']|$))*[\\/]*[.*]?["']?(?=$|[\s;&|)<>,])/im;
/** `cp -r x/. .` and `../..`, also with an option or `2>/dev/null` behind it. */
const TO_HERE = /[\s,(]["']?(?:\.\.?|\$\{?PWD\}?|\$\(pwd\)|`pwd`)["']?(?:[\\/]+\.\.?(?![^\s\\/;&|)"']))*[\\/]*["']?[ \t]{0,9}(?:$|[\n;&|)]|[ \t]-|\d?>)/;
/** This folder by another name, at the start of a path. The quotes of `pwd` are gone by then. */
const HERE = /(?:\$\(pwd\)|\$(?:env:)?\{?PWD\}?|%CD%|(?<![\w\\/.-])pwd)(?=[\\/])/gi;
/** `cd` alone leads home. */
const GOES_HOME = /(?:^|[\n;&|(])[ \t]{0,9}cd[ \t]{0,9}(?=$|[\n;&|)])/;
/** For a command that starts below the folder of the settings. */
const SETTINGS_ABOVE = /settings|(?<![\w.])\.\.(?![\w.])/i;
/** A short name that Windows made up, such as `SETTIN~1.JSO`. `HEAD~1` is one of git's. */
const SHORT_NAME = /(?<!^|[\s"'(=\\/]|\bHEAD)~\d/;
/** `\\.\C:\x` and `\\localhost\C$\x` are folders of this machine. */
const DEVICE = /(?:^|[\s"'=,(])[\\/]{2}(?:[?.][\\/]|[^\\/\s]+[\\/]+[a-z]\$)/im;
/** `claude -p "/deploy"` */
const CLAUDE = /\bclaude(?:-code)?(?:@[\w.-]+|\.exe|\.cmd)?["']?[\s;]/i;
const PRINTS = /\s(?:-[a-z]*p[a-z]*|--print)(?=[\s=;&|()<>]|$)/;
const TYPED = /(?:^|["'\s=])\/[a-z$`{]/i;

/** Letters next to something that stands for more of them: `rs$V`, `m{cp,x}`, `m*` and `${V}ync`. */
const IN_PIECES = String.raw`(?:[\w@/.-]{0,99}[a-z](?:[$\`*?[]|\{(?!\}))|(?:\$\{\w{1,99}\}|\$\([^()\n]{0,99}\)|\`[^\`\n]{0,99}\`)["']?[a-z])`;
/** The program is written like that, or a word behind an agent or behind something that starts a package. */
const PROGRAM_IN_PIECES = new RegExp(String.raw`(?:^|[\n;&|(]|\b(?:sudo|env|command|exec|xargs)[ \t]|(?:\s-\w{0,9}c|\beval)[ \t]["']?)[ \t]{0,9}${IN_PIECES}`, 'i');
const AGENT = /(?<![\w.])(?:claude|codex|npx|bunx|pnpx|dlx)(?:\.(?:cmd|exe|ps1))?(?![\w.])/i;
const WORD_IN_PIECES = new RegExp(`[\\s/"']${IN_PIECES}`, 'i');

/**
 * What can stand for a name or a whole command that is not written out: `{cp,-r}`, `{a..c}`, `$A$B`, `%a%%b%` and `'a' + 'b'`.
 * There is no end to such spellings, so the full check looks at all of them instead of only at those that spell something here.
 */
const HIDES_NAMES = /(?<!\$)\{(?:\$\{|[^{,])*,|\{(?:[a-z]\.\.[a-z]|(\d)\.\.\1)|(?:\$\w+|[)}`])["']*(?:\$[\w({]|`)|%\w+%%\w+%|["']\s{0,9}\+\s{0,9}["'$(]|[\w)]\s{0,9}\+\s{0,9}["']/i;

/** The same for a word with a pattern. Without a slash it can only be one of these names. */
function patternHides(word, names) {
  if (!/[*?]|\[[^\]]/.test(word) || /^https?:\/\//i.test(word)) return false;
  if (/[\\/~]/.test(word)) return true;
  const parts = word.toLowerCase().split(/[*?]+|\[[^\]]{0,30}\]|\$\{?\w+\}?/);
  if (!parts.some(Boolean)) return word.includes('*') || parts.length > 5 || /^\?{6}/.test(word);
  return names.some((name) => {
    let at = 0;
    return name.startsWith(parts[0]) && name.endsWith(parts.at(-1)) && parts.every((part) => (at = name.indexOf(part, at) + part.length) >= part.length);
  });
}

/** Letters as numbers, as in `$'\x2eclaude'`. That is rare, so there is no need to know what they spell. */
const ESCAPED = /\$'(?:[^'\\]|\\[^xu0-7])*\\[xu0-7]/i;
/** The start of a name: behind a space, a slash, a quote and the like, or behind an option such as `-t.claude`. */
const STARTS = String.raw`(?:^|[^\w.)\]}*?]|\s-\w+)`;
/** Where a word ends. */
const ENDS = String.raw`(?=["']*(?:[\s;&|)<>]|$))`;

/** A name of which something else spells a part: a pattern, a variable or a command. */
export function inParts(name) {
  const letters = [...name].map((c) => c.replace(/\W/, '\\$&'));
  const maybe = (from, to) => letters.slice(from, to).map((c) => `${c}?`).join('');
  const start = letters[0] + maybe(1);
  return new RegExp(
    [
      `${STARTS}${start}[*?[{$\`]`, // `.cl*`, `.cl$X`
      `${STARTS}${letters[0]}${letters[1]}${maybe(2)}${ENDS}`, // `$(echo .cl)aude`
      `=\\s{0,3}["']?(?:[^\\s;&|"'=]{0,200}[\\\\/])?${start}${ENDS}`, // `X=.cl`, `X=~/.cl`
      `(?:[)}\`*?\\]]|\\$\\w+["'])["']*${maybe(0, -3)}${letters.slice(-3).join('')}(?![\\w-])`, // `${X}aude`, `*aude`
    ].join('|'),
    'im'
  );
}
const IN_PARTS = FOLDERS.map(inParts);

/**
 * A command as it is written, and as a shell reads it: `.cl"au"de` and `.cl\aude` are `.claude`. The second one keeps every
 * backslash, because PowerShell and Windows have it in a path. `cmd` has a `^` where others have a backslash.
 */
export function readings(command) {
  const plain = command.replace(/\\\r?\n/g, '').replace(/\$?["']|[`^]/g, '');
  return [command, plain, plain.replace(/\\/g, '')];
}

/**
 * Cheap test run on every event, so ordinary commands pay almost nothing. Everything that command-changes.js knows has to pass it.
 * @param {Object} event
 * @param {string|null} [moved] Claude Code's folder when that is not ~/.claude
 * @param {string} [home]
 */
export function isRelevant(event, moved, home) {
  switch (event?.hook_event_name ?? 'PreToolUse') {
    case 'UserPromptExpansion':
    case 'PreSkillShellCommand':
    case 'PostToolUse':
    case 'PostToolUseFailure':
    case 'SessionStart':
      return true;
    case 'PreToolUse':
      if (event?.tool_name === 'Skill' || event?.tool_name?.startsWith('mcp__')) return true;
      return ['Bash', 'PowerShell', 'Monitor'].includes(event?.tool_name) && isRelevantCommand(String(event.tool_input?.command ?? ''), String(event.cwd ?? ''), moved, home);
    default:
      return false;
  }
}

/** The way from a folder to one inside it, or null when it is not. */
export function below(dir, inside) {
  const rel = path.relative(dir, inside);
  return /^\.\.(?:[\\/]|$)/.test(rel) || path.isAbsolute(rel) ? null : rel;
}

/** Everything that command-changes.js and the guard for Claude Code look for in a shell command. `moved` can be more than one folder. */
export function isRelevantCommand(command, cwd, moved, home) {
  const texts = readings(command);
  const has = (...patterns) => patterns.some((re) => texts.some((text) => re.test(text)));
  if (RELEVANT_COMMAND.test(cwd) || ESCAPED.test(command) || has(RELEVANT_COMMAND, RELEVANT_HERE, FD_HIDDEN, ...IN_PARTS)) return true;
  if (process.platform === 'win32' && has(SHORT_NAME, DEVICE)) return true;
  const dirs = [moved].flat().filter(Boolean);
  const names = [...FOLDERS, ...dirs.map((dir) => path.basename(dir).toLowerCase())];
  if (HIDES_NAMES.test(command) || texts[1].split(/[\s;&|()<>,=]+/).some((word) => patternHides(word, names))) return true;
  // In the folder of the settings, or of skills, nothing has to name it. Below the first they are one or more folders up.
  if (/[\\/](?:\.claude|\.agents|claude-?code)[\\/]?$/i.test(cwd) || (/[\\/]\.claude[\\/]/i.test(cwd) && has(SETTINGS_ABOVE))) return true;
  for (const dir of dirs) {
    const inside = below(dir, cwd);
    if (inside === '' || has(mentionOf(dir), inParts(path.basename(dir)), /settings/i) || (inside !== null && has(SETTINGS_ABOVE))) return true;
  }
  if (has(PROGRAM_IN_PIECES) || (has(AGENT) && has(WORD_IN_PIECES))) return true;
  if (has(MOVES) && (HOME_ITSELF.test(cwd) || has(HOME_ITSELF, TO_HERE, GOES_HOME) || leadsUp(texts[1], cwd, home, dirs))) return true;
  return has(CLAUDE) && has(PRINTS) && has(TYPED);
}

/**
 * Does a command that is not relevant by its words look up the script behind the hooks and start it? Ordinary ones have
 * a `guard` in them too, so this reads the command. That is only needed for the few that have all of these words.
 */
export async function startsHook({ tool_name: tool, tool_input: input, cwd }) {
  const command = input?.command;
  if (typeof command !== 'string' || !readings(command).some((text) => FINDS_HOOK.test(text))) return false;
  const [{ guardCommands }, { fromPowerShell }] = await Promise.all([import('./shell-commands.js'), import('./shell-syntax.js')]);
  return guardCommands(tool === 'PowerShell' ? fromPowerShell(command) : command, String(cwd ?? '')).length > 0;
}

/**
 * Whether a word of the command, the end of `-o../..` too, is the home folder, one of `dirs`, this folder or one above any of those.
 * Below this folder, any word can lead there.
 */
function leadsUp(command, cwd, home, dirs) {
  const goals = [...(home ? [home] : []), ...dirs];
  if (goals.some((dir) => below(cwd, dir) !== null)) return true;
  const full = (word) => {
    const p = word.replace(/^(?:~|\$(?:env:)?\{?(?:HOME|USERPROFILE)\}?|%USERPROFILE%)(?=[\\/]|$)/i, () => home ?? '~');
    return path.resolve(cwd, process.platform === 'win32' ? p.replace(/^\/(?:mnt\/|(?:proc\/)?cygdrive\/|proc\/self\/root\/)?([a-z])(?=\/|$)/i, '$1:/') : p);
  };
  // `cd` to where it is already says nothing, and it is in front of many commands.
  const words = command.replace(HERE, '.').replace(/\bcd[ \t]+([^\s;&|()<>]+)/g, (all, to) => (path.relative(cwd, full(to)) === '' ? '' : all)).split(/[\s;&|()<>=*,]+|(?<=\s-\w)/);
  return words.some((word) => /\.\.|^[\\/~$%]|^[a-z]:/i.test(word) && [cwd, ...goals].some((dir) => below(full(word), dir) !== null));
}

/** The account's real home folder. HOME can be changed by a project's settings; this cannot. */
export function realHome() {
  try {
    return userInfo().homedir || homedir();
  } catch {
    return homedir();
  }
}

/** The value after an option on the hook's own command line. */
export const option = (args, name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

async function readInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * The settings changed, or the file with a warning did. Refusing new settings is only right when they are without the guard:
 * nobody is told, so a mistake in here must never do that.
 */
async function aboutSettings(name, event, where, finish) {
  try {
    if (name === 'ConfigChange') {
      const wrong = await settingsChanged(event, where);
      return finish(wrong ? 2 : 0, process.stderr, wrong);
    }
    // Others can have files watched too.
    const warning = path.relative(event.file_path ?? '', warningFile(where, event.session_id) ?? '/') === '' ? readWarning(where, event.session_id) : null;
    return finish(0, process.stdout, warning && { systemMessage: warning });
  } catch {
    return finish(0);
  }
}

/** Claude Code hook contract: exit 2 blocks and shows stderr; JSON on stdout with exit 0 can ask. */
export async function runGuard(args = []) {
  if (option(args, '--agent') === 'codex') return (await import('./agents/codex-hook.js')).runCodexHook(await readInput(), args);
  let event;
  try {
    event = JSON.parse(await readInput());
  } catch {
    process.exit(0); // not a hook call
  }
  if (!event || typeof event !== 'object') process.exit(0);
  // These come from the hook's own command line, in the user's settings or in the plugin. All but --claude-dir, --plugin and --sealed are for tests.
  const home = option(args, '--home') ?? realHome();
  const offline = args.includes('--offline');
  const plugin = args.includes('--plugin') ? pluginPlace(process.argv[1], home) : undefined;
  const moved = plugin ? plugin.claude : (option(args, '--claude-dir') ?? null);
  const said = (value) => (plugin && typeof value === 'string' ? withCommand(value, pluginCommand(process.argv[1])) : value);
  /** `what` is a text, or what becomes JSON. */
  const finish = (code, stream, what) => (what ? stream.write(typeof what === 'string' ? said(what) : JSON.stringify(what, (key, value) => said(value)), () => process.exit(code)) : process.exit(code));
  const name = event.hook_event_name ?? 'PreToolUse';
  const where = { home, moved, project: process.env.CLAUDE_PROJECT_DIR || event.cwd, managedDir: option(args, '--managed-dir'), ownPlugin: plugin };
  if (!plugin) showThatItRuns(event, where);
  // When that cannot be decided, the plugin does the work.
  else if (await standsAside(event, where).catch(() => false)) return finish(0);
  if (['ConfigChange', 'FileChanged'].includes(name)) return aboutSettings(name, event, where, finish);
  // What a subagent's command says does not reach the person.
  const warning = name === 'PreToolUse' && !event.agent_id ? await warningNow(event, where) : null;
  /** Let it go on, or ask, and say what is waiting to be said. */
  const answer = (doc) => {
    if (!warning) return finish(0, process.stdout, doc);
    warningSaid(event, where, warning);
    return finish(0, process.stdout, { ...doc, systemMessage: warning });
  };
  const toAsk = (reason) => ({ hookSpecificOutput: { hookEventName: name, permissionDecision: 'ask', permissionDecisionReason: reason } });
  const edit = plugin && name === 'PreToolUse' ? guardedEdit(event, where) : null;
  // Without permission prompts, nobody would be asked.
  if (edit) return edit.block || event.permission_mode === 'bypassPermissions' ? finish(2, process.stderr, `${edit.block ?? edit.ask}\n`) : answer(toAsk(edit.ask));
  // When that cannot be decided, the full check runs.
  if (!isRelevant(event, plugin ? [moved, ...plugin.places] : moved, home) && !(await startsHook(event).catch(() => true))) return answer();
  useClaudeDir(home, moved);

  // Decide before Claude Code gives up waiting: older versions let the call through on a timeout.
  const deadline = Date.now() + DEADLINE_MS;
  setTimeout(() => finish(2, process.stderr, 'patient-zero ran out of time checking this, so it was stopped. Tell the user.\n'), DEADLINE_MS);

  const needsRules = !name.startsWith('PostToolUse');
  if (plugin && needsRules && !hasPackages()) {
    if (name === 'SessionStart') return finish(0, process.stdout, { systemMessage: `patient-zero: WARNING. It cannot check anything, and stops what it would check: ${INCOMPLETE}` });
    return finish(2, process.stderr, `patient-zero could not check this, so it was stopped: ${INCOMPLETE} Tell the user.\n`);
  }
  try {
    const guard = await import('./guard.js');
    if (args.includes('--sealed')) await (await import('./approvals.js')).keepSealsOn(home).catch(() => {});
    const lists = { offline, ignoreEnv: true, cacheDir: path.join(home, '.patient-zero/cache') };
    if (name === 'SessionStart') {
      const timeUp = new Promise((resolve) => setTimeout(resolve, NOTICE_MS));
      // Whatever list is here already. A new session does not wait for a newer one.
      const { iocs } = await (await import('./ioc-loader.js')).loadIocs({ ...lists, fetchFn: async () => Promise.reject(new Error('not now')) });
      const notice = await guard.sessionNotice({ home, cwd: event.cwd ?? process.cwd(), sessionId: event.session_id, env: process.env, iocs, transcript: event.transcript_path, timeUp: () => timeUp, ownPlugin: plugin }).catch(() => null);
      const { notice: about, watch } = await startWatching(event, where).catch(() => ({}));
      const systemMessage = [about, notice].filter(Boolean).join('\n');
      return finish(0, process.stdout, (systemMessage || watch) && { ...(systemMessage && { systemMessage }), ...(watch && { hookSpecificOutput: { hookEventName: name, watchPaths: [watch] } }) });
    }
    // The usual cache folder is named by an environment variable, which a project could point at its own files.
    const { iocs } = needsRules ? await (await import('./ioc-loader.js')).loadIocs({ ...lists, atOnce: true }) : { iocs: null };
    const { decision, reason } = await guard.evaluate(event, iocs, { home, deadline, online: !offline, ownPlugin: plugin });
    // Claude Code does not wait for this event, so this is the time to use a slow network.
    if (!needsRules && !offline) await (await import('./ioc-loader.js')).refreshIocs({ cacheDir: lists.cacheDir });
    // A typed command is answered to the person, and this form shows them the reason without the hook's file path.
    if (decision === 'block' && name === 'UserPromptExpansion') return finish(0, process.stdout, { decision: 'block', reason });
    if (decision === 'block') return finish(2, process.stderr, `${reason}\n`);
    return answer(decision === 'ask' ? toAsk(reason) : undefined);
  } catch (err) {
    return finish(2, process.stderr, `patient-zero could not check this (${err.message}), so it was stopped. Tell the user.\n`);
  }
}
