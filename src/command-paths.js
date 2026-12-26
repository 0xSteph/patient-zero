import { readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BY_VARIABLE, claudeDir } from './claude-dir.js';
import { CHANGES_FOLDER, fileName, isHarmless, isUsuallyHarmless, nestedCommands, onlyLists, onlyReads, SHELL, valuesIn, withoutKeywords, withoutWrapper } from './shell-commands.js';
import { elsewhere, skillDirs } from './skill-finder.js';

/**
 * Finds the skill folders a shell command reaches, however the path is written. A path that leads
 * nowhere would look like "no skill here", so when in doubt more folders are tried, not fewer.
 *
 * Being named is not the same as being run. So each skill comes with whether something in the command
 * could run it: only those are worth a question.
 */

/** Options that say in which folder a program starts. */
const FOLDER_OPTION = /^(?:-C|--(?:cwd|prefix|directory|dir|chdir)|-wo\w*)$/i;
/** Programs that run the first file they are given. */
export const RUNNER = /^(?:node|deno|bun|tsx|ts-node|pythonw?[\d.]*|py|ruby|perl|php|lua|osascript|rscript|uv|poetry|pipenv|pdm|hatch)$/i;
/** `bun run x.ts`, `uv run x.py` */
const WITH_VERB = /^(?:deno|bun|uv|poetry|pipenv|pdm|hatch)$/i;
/** Options of those with a file that is run first, and options with some other value. */
const LOADS = /^(?:-r|--(?:require|import|loader|experimental-loader|rcfile|init-file|preload))$/;
const HAS_VALUE = /^(?:-[WXoO]|--(?:conditions|env-file|config|tsconfig|project|import-map|with|python))$/;
/** Code that runs something, or loads code from a path. */
const RUNS_MORE = /\b(?:system|popen\w*|subprocess|child_process|spawn\w*|runpy|importlib|sys\.path|eval|source|require_relative|load|shell)\b|(?:(?<!\.)\b|\bos\.)exec\w*\s*\(|\b(?:require|import)\s*\(\s*(?:['"]\s*[.~/]|[^'"\s])|\b(?:import|from)\s*['"]\s*[.~/]/;
/** Code that writes to a file, or starts something that can. */
const CHANGES_FILES = /write|append|copy|move|rename|remove|unlink|rm(?:tree|sync|dir)|\brm\b|delete|mkdir|touch|truncate|dump\(|extract|link\(|os\.replace|["'][rwax]?[wax+]b?\+?["']|["']\s?>|system|popen|subprocess|child_process|spawn|exec/i;
/** Print the files in a folder, for something later in the line to run. */
const LISTS = /^(?:find|fd|fdfind|ls|dir|tree|du|rg|grep|git|gci|get-childitem)$/i;
const STARTS_FOR_EACH = /^(?:-(?:exec|execdir|ok|okdir)|-[xX]|--exec|--exec-batch)$/;
/** Get names from what comes in, and read those files. */
const READS_LISTED = /^(?:get-content|gc|select-string|sls)$/;
/** Their first word is what to look for, or what to do. */
const HAS_PROGRAM = /^(?:grep|rg|[gm]?awk|sed|jq)$/;
/** Search the folder they are in when no file is named. */
const SEARCHES = /^(?:rg|git)$/;
export const WILDCARD = /[*?[\]{}$`]|%\w+%/;
/** JSON and the like, or a placeholder such as `[file]`. Only looks like a pattern. */
const NO_PATTERN = /["\n]|[:,] |^[^\\/*?]*[[\]{}][^\\/*?]*$/;
/** Nothing but variables, such as `$FILE` or `$DIR/$FILE`, which could be anything. */
const UNKNOWN = /^(?:\.[\\/]+)?(?:[$`%][^\\/]*(?:[\\/]+|$))+$/;
/** Starts with something only the shell knows, or that `xargs` and `find` fill in. */
const FILLED_IN = /^(?:\$(?!\{?(?:env:)?(?:PWD|HOME|USERPROFILE)\b)|\{\}|`|%\w+%)/i;
/** The same for a variable with a name, and names in a command that are not the use of a variable. */
const FROM_VARIABLE = /^\$\{?(?:env:)?([A-Za-z]\w*)/i;
const NAMES = /(?<![\w$]|\$\{|\$env:|\$\{env:)[a-z]\w*/gi;
export const CLAUDE_DIR = new RegExp(`^${BY_VARIABLE}(?=[\\\\/]|$)`, 'i');
const MAX_FOLDERS = 32;
const MAX_MATCHES = 2_000;
/** Files of one skill that a pattern names when a command only looks. */
const MAX_NAMED = 100;
/** Folders and names compared for one command. Only a command written to be slow needs more. */
const MAX_WORK = 100_000;
/** What one look at a folder counts for. It takes about a millisecond, and a short command can ask for thousands. */
export const LOOK = 20;
/** Longer than any path a program could open. */
const MAX_LENGTH = 4_096;

/**
 * How a path is used: not worth following, only named, shown to the agent, or something in the command can
 * run it. Showing only matters for an agent that loads a skill by reading it.
 */
const [IGNORED, NAMED, SHOWN, RUN] = [0, 1, 2, 3];
const inAgentFolder = (dir) => /[\\/]\.(?:claude|agents)(?:[\\/]|$)/i.test(dir);

/** @typedef {import('./shell-syntax.js').Word} Word */

/**
 * @param {string|import('./shell-syntax.js').Script} command
 * @param {{ cwd: string, home: string }} where
 * @param {{ looks?: boolean, reading?: boolean, fill?: boolean, places?: (dir: string) => boolean, roots?: string[] }} [options] `looks` is for a
 *   command that runs nothing: patterns such as `skills/*` and text in quotes are then left out.
 *   `reading` also finds out what is shown to the agent. `fill` puts in what the command's own variables stand for.
 *   `places` says whether an agent keeps skills there, and
 *   `roots` are more folders where a path that starts with something unknown can be
 * @returns {Promise<Array<{ dir: string, sure: boolean, shown: boolean, files: string[] }>>} folders that hold a
 *   SKILL.md. `sure` when the command could run it, `shown` when it puts what is in there in front of the agent, and
 *   `files` are the paths in it that were named
 */
export async function skillsInCommand(command, { cwd, home }, { looks: runsNothing = false, reading = false, fill = false, places = inAgentFolder, roots = [] } = {}) {
  const root = await projectRoot(cwd);
  const disk = reader(root, places);
  const spare = reader(root, places);
  // Names of files are not worth more to an agent that loads by reading. What is in them is.
  const looks = runsNothing && !(reading && !onlyLists(command));
  const { mentions, folders, above } = await readLine(command, { cwd, home }, disk, { looks, reading, runsNothing, fill });
  above.push(...roots);

  const found = new Map();
  const add = (dir, use, file) => {
    if (!dir) return;
    if (!found.has(dir)) found.set(dir, { dir, sure: false, shown: false, files: new Set() });
    const entry = found.get(dir);
    entry.sure ||= use === RUN && !runsNothing;
    entry.shown ||= use === SHOWN;
    if (file && file !== dir) entry.files.add(file);
  };
  for (const [dir, use] of folders) if (!elsewhere(dir, cwd)) add(await disk.enclosing(dir), use);

  for (const [word, { literal, pattern, bare }] of mentions) {
    for (const [p, guess] of spellings(word, home)) {
      const [first] = p.replace(/^\.[\\/]+/, '').split(/[\\/]/);
      const isPath = /[\\/]/.test(p);
      const isPattern = WILDCARD.test(p);
      if (UNKNOWN.test(p) || (isPattern && NO_PATTERN.test(p))) continue;
      for (const from of guess ? [...folders.keys(), ...above] : folders.keys()) {
        disk.work(1);
        // A bare word only matters when it is the name of something there. So does the start of a guess.
        if (!(isPath && !guess) && !WILDCARD.test(first) && !(await disk.has(from, first))) continue;
        const full = path.resolve(from, p);
        if (elsewhere(full, cwd)) continue;
        const inside = await disk.enclosing(full);
        add(inside, isPath ? literal : bare, isPattern ? null : full);
        if (!isPattern) continue;
        if (!looks && pattern > IGNORED) for (const [file, dir] of await disk.matching(full)) add(dir, pattern, file);
        // Of a skill too large to read in full, only what is named is read. This may give up without a word:
        // `ls */*` in a large repository is no reason to stop anyone.
        else if (inside) for (const [file, dir] of (await spare.matching(full).catch(() => [])).slice(0, MAX_NAMED)) add(dir, NAMED, file);
      }
    }
  }
  return [...found.values()].map((f) => ({ ...f, files: [...f.files] }));
}

/**
 * Does a command name one of these files or folders, or something in it, or could a pattern in the command stand for it?
 * Text in quotes only counts when it is code, and what a variable is set to only where that variable is used.
 * @param {string|import('./shell-syntax.js').Script} command
 * @param {{ cwd: string, home: string }} where
 * @param {string|string[]} files one that is not a full path can be in any folder
 * @param {{ spelled?: boolean, itself?: boolean }} [options] without `spelled` only patterns count, and with
 *   `itself` not what is in it
 */
export async function reaches(command, { cwd, home }, files, { spelled = true, itself = false } = {}) {
  const disk = reader(null);
  const { mentions, folders } = await readLine(command, { cwd, home }, disk, { fill: spelled, onlyUse: spelled });
  const targets = [files].flat().map((file) => ({ names: (path.isAbsolute(file) ? path.resolve(file) : path.normalize(file)).toLowerCase().split(path.sep), anywhere: !path.isAbsolute(file) }));
  const named = (parts, { names, anywhere }) => {
    const more = parts.length - names.length;
    return more >= 0 && (more === 0 || !itself) && names.every((name, i) => {
      const part = parts[anywhere ? more + i : i];
      return couldBe(part, name) || (spelled && isShortFor(part, name));
    });
  };
  for (const word of mentions.keys()) {
    if (!spelled && !WILDCARD.test(word)) continue;
    for (const [p, guess] of spellings(word, home)) {
      for (const from of !guess ? folders.keys() : spelled ? [home, ...folders.keys()] : [home]) {
        const parts = path.resolve(from, p).toLowerCase().split(path.sep);
        if (targets.some((target) => named(parts, target))) return true;
      }
    }
  }
  return false;
}

/** Windows also gives a file a short name: `HOOKS~1.JSO` for hooks.json. */
export function isShortFor(part, name) {
  const [, start, end = ''] = (process.platform === 'win32' && /^([^.~]{1,6})~\d{1,4}(?:\.([^.]{0,3}))?$/.exec(part)) || [];
  return start !== undefined && name.replace(/^\.+/, '').startsWith(start) && path.extname(name).slice(1).startsWith(end);
}

/** Every path a command names, each with how it is used, and every folder it could be in. */
async function readLine(command, { cwd, home }, disk, { looks = false, reading = false, runsNothing = false, fill = false, onlyUse = false } = {}) {
  const scripts = nestedCommands(command);
  const values = fill ? valuesIn(scripts) : new Map();
  /** For each word, what it means when it is a path, a pattern, or a word without a slash. */
  const mentions = new Map();
  const mention = (anyWord, literal, pattern, bare) => {
    for (const word of anyWord ? filledIn(anyWord, values, disk.work, onlyUse) : []) {
      const before = mentions.get(word) ?? { literal: IGNORED, pattern: IGNORED, bare: IGNORED };
      mentions.set(word, { literal: Math.max(literal, before.literal), pattern: Math.max(pattern, before.pattern), bare: Math.max(bare, before.bare) });
    }
  };
  const above = [];
  for (let dir = cwd; dir !== path.dirname(dir); dir = path.dirname(dir)) above.push(path.dirname(dir));
  above.push(home);
  const folders = new Map([[cwd, RUN]]);
  /** Those that the next path can start from. Of the ones that are not there and only stand in a setting such as `A=x`, just the first count. */
  const bases = new Set([cwd]);
  let missing = 0;
  const tried = new Set();
  // `for d in */` leaves out names with a dot in front. Only a loop with `done` is one of sh: PowerShell has those names too.
  const plainStars = scripts.some(({ commands }) => commands.some((c) => c.words[0]?.text === 'done')) && !/dotglob|globdots/i.test(scripts[0].text);
  /** Which `cd` ran, and whether it worked, is not known. So remember every folder it could be in. */
  const enter = async (target, use, moves = true) => {
    const attempt = `${bases.size} ${use} ${moves} ${target}`;
    if (!target || tried.has(attempt)) return;
    tried.add(attempt);
    for (const [p, guess] of filledIn(target, values, disk.work, onlyUse).flatMap((t) => spellings(t, home))) {
      if (UNKNOWN.test(p) || (WILDCARD.test(p) && (looks || NO_PATTERN.test(p)))) continue;
      const could = [...bases, ...(guess ? above : [])].map((f) => path.resolve(f, p)).filter((dir) => !elsewhere(dir, cwd));
      disk.work(could.length);
      const known = WILDCARD.test(p) ? (await Promise.all(could.map((c) => disk.matching(c, plainStars)))).flat().map(([dir]) => dir) : could;
      const real = (await Promise.all(known.map(async (dir) => (await disk.list(dir)) !== null && dir))).filter(Boolean);
      // One that does not exist yet may be made by the same command.
      for (const dir of real.length > 0 || guess ? real : known.slice(-1)) {
        folders.set(dir, Math.max(use, folders.get(dir) ?? NAMED));
        if (moves || real.length > 0 || (missing += 1) < MAX_FOLDERS) bases.add(dir);
      }
    }
  };

  const steps = scripts.flatMap(({ commands }) => commands.map((c, i) => readStep(c, /^\|&?$/.test(commands[i - 1]?.op ?? ''), reading)));
  const loops = steps.flatMap((s) => s.loops);
  const inLoop = (word) => /\$_\b|\{\}/.test(word) || loops.some((name) => word.includes(`$${name}`) || word.includes(`$\{${name}`));
  // A variable that this command does not set cannot hold something that it listed.
  const picks = steps.flatMap((s) => s.picks);
  const names = new Set(picks.length + steps.flatMap((s) => s.showsNames).length === 0 ? [] : scripts.flatMap(({ text }) => text.match(NAMES) ?? []).map((n) => n.toLowerCase()));
  // Something is run whose name comes from a list, so everything that is listed counts as run.
  const anything = picks.some((n) => names.has(n)) || steps.some((s) => s.loose || s.folders.some(({ raw, whole }) => inLoop(raw) && (whole || !s.harmless)));
  // The same for what is shown, as in `find skills -name SKILL.md | xargs cat`.
  const shows = steps.some((s) => s.shows && (s.showsList || s.showsNames.some((n) => names.has(n)) || s.words.some(({ raw }) => inLoop(raw))));
  const passedOn = shows || steps.some((s) => s.passesOn || (!s.harmless && s.words.some(({ raw }) => inLoop(raw))));

  for (const step of steps) {
    for (const { word, whole } of step.folders) await enter(word, whole || !step.harmless ? RUN : NAMED);
    for (const { word } of onlyUse && step.onlySets ? [] : step.settings) await enter(word, NAMED, false);
    const named = !anything && (step.reads || (reading && runsNothing)) ? NAMED : RUN;
    const pattern = anything ? RUN : step.harmless && !passedOn ? IGNORED : NAMED;
    for (const { word, runs, shown } of onlyUse && step.onlySets ? [] : step.words) {
      const least = shown || shows ? SHOWN : IGNORED;
      for (const piece of piecesOf(word)) mention(piece, runs ? RUN : Math.max(named, least), runs ? RUN : Math.max(pattern, least), runs ? RUN : Math.max(NAMED, least));
    }
    if (step.searches) mention('./', SHOWN, IGNORED, IGNORED);
    // Something written into a skill is a change, which is asked about when the skill is used.
    for (const word of step.output) mention(word, NAMED, IGNORED, NAMED);
    if (looks) continue;
    // Text that nothing runs changes nothing, and neither does code that only reads.
    if (onlyUse) step.texts = step.texts.filter((t) => t.code && CHANGES_FILES.test(t.text)).map((t) => ({ ...t, runs: true }));
    if (anything || passedOn) for (const word of step.lists) mention(`${word}/**`, NAMED, shows ? Math.max(pattern, SHOWN) : pattern, NAMED);
    for (const { text, runs, code } of step.texts) for (const piece of pathsInText(text, runs || (reading && code))) mention(piece, runs ? RUN : reading && code ? SHOWN : NAMED, runs ? RUN : IGNORED, NAMED);
  }
  return { mentions, folders, above };
}

/**
 * One command: its words, which of them it runs, and the folders it moves to.
 * @param {import('./shell-syntax.js').Command} command
 * @param {boolean} piped whether another command writes to it
 * @param {boolean} reading whether it matters what is shown
 */
function readStep(command, piped, reading) {
  const own = withoutKeywords(command).words;
  const { words, folders: startsIn } = withoutWrapper(command);
  const program = fileName(words[0]?.text ?? '').toLowerCase();
  const harmless = isHarmless(command);
  const shows = reading && harmless && !onlyLists({ text: '', commands: [command], odd: false }, { piped });
  // In PowerShell, `iex (Get-Content x)` and `node (Join-Path a b)` take what comes out of the brackets.
  const opens = command.op === '(';
  const byXargs = command.words.some((w) => fileName(w.text) === 'xargs');
  const starts = words.findIndex((w, i) => i > 0 && /^(?:find|fd|fdfind)$/.test(program) && STARTS_FOR_EACH.test(w.text));
  const started = starts === -1 ? [] : words.slice(starts + 1);

  const runs = new Set();
  const code = new Set();
  /** Runs something that only the shell knows, or, in `picks`, whatever is in these variables. */
  let loose = false;
  const picks = [];
  const runsFile = (w) => {
    if (!w) return;
    runs.add(w);
    const name = FROM_VARIABLE.exec(w.path)?.[1];
    if (name) picks.push(name.toLowerCase());
    else if (FILLED_IN.test(w.path)) loose = true;
  };
  for (const list of harmless ? [] : [words, started]) {
    if (list.length === 0) continue;
    // A shell looks for a program called "x" in its own places, not in this folder.
    if (/[\\/]/.test(list[0].path) || FILLED_IN.test(list[0].path)) runsFile(list[0]);
    if (/^(?:\.|source)$/.test(list[0].text)) runsFile(list[1]);
    if (/^(?:eval|iex|invoke-expression)$/i.test(list[0].text) && (piped || opens || list.slice(1).some((w) => FILLED_IN.test(w.path)))) loose = true;
    if (/^\.(?:run)?$/.test(list[0].text) && opens) loose = true;
    list.forEach((w, i) => {
      const name = fileName(w.text);
      if (!RUNNER.test(name) && !SHELL.test(name)) return;
      const { files, code: at, input } = whatItRuns(list, i, name);
      files.forEach(runsFile);
      if (at) {
        code.add(at);
        if (piped && RUNS_MORE.test(at.text)) loose = true;
      }
      if (input && (byXargs || opens || list === started || (piped && !command.input.some((x) => x.given)))) loose = true;
      if (input) for (const x of command.input) x.given ? code.add(x) : runsFile(x);
    });
  }

  // A program that usually runs nothing, given something that can: `git -c alias.x="!cmd"`, `less "+!cmd"`.
  const turned = isUsuallyHarmless(program) && !isHarmless({ ...command, words: command.words.map((w) => ({ ...w, inner: [] })) });
  const texts = [];
  for (const w of [...command.words, ...command.input]) {
    if (w.given || /[\s(]/.test(w.text)) texts.push({ text: w.text, runs: turned || (code.has(w) && RUNS_MORE.test(w.text)), code: code.has(w) });
  }

  const folders = startsIn.map((word) => ({ word, raw: word }));
  const settings = [];
  command.words.forEach((w, i) => {
    const next = command.words[i + 1];
    if ((w === own[0] || w === words[0]) && CHANGES_FOLDER.test(w.text)) {
      const target = command.words.slice(i + 1, i + 5).find((x) => !x.text.startsWith('-'));
      if (target) folders.push({ word: target.path, raw: target.text, whole: true });
    } else if (FOLDER_OPTION.test(w.text)) next && folders.push({ word: next.path, raw: next.text });
    else {
      const [, option, value] = /^(-C|--?\w[\w-]*=|[A-Za-z_]\w*=)([\s\S]+)$/.exec(w.path) ?? [];
      if (option && FOLDER_OPTION.test(option.replace(/=$/, ''))) folders.push({ word: value, raw: w.text });
      else if (option && /^\w/.test(option)) settings.push({ word: value });
    }
  });
  if (program === 'join-path') settings.push({ word: words.slice(1).map((w) => w.path).filter((p) => !p.startsWith('-')).join('/') });

  const [first, ...names] = own.map((w) => w.text);
  const files = shows ? words.slice(1).filter((w) => !w.text.startsWith('-')) : [];
  if (HAS_PROGRAM.test(program) && !words.some((w) => /^-[ef]|^--(?:regexp|expression|file)/.test(w.text))) files.shift();
  return {
    harmless,
    // `x=1`, `for` and `cd` name a place for a later command. By themselves they do nothing to it.
    onlySets: own.length === 0 || own[0].text === 'for' || CHANGES_FOLDER.test(own[0].text),
    reads: harmless && onlyReads(command),
    shows,
    showsList: shows && (byXargs || (piped && READS_LISTED.test(program)) || started.length > 0 || files.some((w) => FILLED_IN.test(w.path) && !FROM_VARIABLE.test(w.path))),
    showsNames: files.map((w) => FROM_VARIABLE.exec(w.path)?.[1]?.toLowerCase()).filter(Boolean),
    searches: shows && !piped && (SEARCHES.test(program) || (program === 'grep' && words.some((w) => /^-[a-zA-Z]*[rR]|^--(?:dereference-)?recursive$/.test(w.text)))),
    loose,
    picks,
    passesOn: !harmless && (byXargs || started.length > 0),
    words: [...command.words, ...command.input.filter((w) => !w.given)].filter((w) => w !== words[0] || /[\\/=]/.test(w.path)).map((w) => ({ word: w.path, raw: w.text, runs: runs.has(w), shown: shows && (files.includes(w) || !words.includes(w)) })),
    output: command.output.map((w) => w.path),
    texts,
    folders,
    settings,
    lists: LISTS.test(program) ? words.slice(1, starts === -1 ? undefined : starts).map((w) => w.path).filter((p) => !p.startsWith('-') && !WILDCARD.test(p)) : [],
    loops: /^(?:for|select)$/.test(first) ? names.slice(0, 1) : /^(?:read|mapfile|readarray)$/.test(first) ? names.filter((n) => /^\w+$/.test(n)) : [],
  };
}

/** What `node`, `bash` and the like at position `at` run: files, a piece of code, or what comes in. */
export function whatItRuns(words, at, name) {
  const files = [];
  const flagOf = (n) => (SHELL.test(n) || /^py/i.test(n) ? /^-\w*c$/ : /^php/i.test(n) ? /^-\w*r$/ : /^-\w*[epE]$|^--(?:eval|print)$/);
  let codeFlag = flagOf(name);
  for (let i = at + 1; i < words.length; i += 1) {
    const { text } = words[i];
    if (text === '-') return { files, input: true };
    if (codeFlag.test(text)) return { files, code: words[i + 1] };
    if (text === '-m' && /^py/i.test(name)) return { files };
    if (LOADS.test(text)) files.push(words[(i += 1)]);
    else if (text.startsWith('-')) i += HAS_VALUE.test(text) ? 1 : 0;
    else if (text === 'eval' && WITH_VERB.test(name)) return { files, code: words[i + 1] };
    else if (WITH_VERB.test(name) && RUNNER.test(fileName(text))) codeFlag = flagOf((name = fileName(text))); // `uv run python -c x`
    else if (!(WITH_VERB.test(name) && /^(?:run|x|exec|test)$/.test(text))) return { files: [...files, words[i]] };
  }
  return { files, input: true };
}

/** A word, and the paths in it: `--config=skills/x`, `PATH=skills/x:$PATH`, `-Cskills/x` and `./skills/x:/inside`. */
export function piecesOf(word) {
  const out = [word];
  if (word.length > MAX_LENGTH) return [];
  if (word.includes('=')) out.push(word.slice(word.indexOf('=') + 1), ...(/^\w+=/.test(word) ? word.split(/[=:;]/).slice(1) : []));
  const glued = /^-[A-Za-z]((?:[.~$\\/]|[\w-]+[\\/]).*)$/.exec(word);
  if (glued) out.push(glued[1]);
  const volume = /^((?:[A-Za-z]:(?=[\\/]))?[^:=]*[\\/][^:=]*):/.exec(word);
  if (volume) out.push(volume[1]);
  return out;
}

/** Paths in code, or in text that somebody might still run. Text is only searched for what names a skill. */
function pathsInText(text, isCode) {
  const pieces = new Set(text.split(/[\s"'`()<>|;&,=]+/));
  return [...pieces].filter((p) => /[\\/]/.test(p) && (isCode || (!WILDCARD.test(p) && /skill|\.claude|\.agents/i.test(p))));
}

/**
 * `~/.codex/$d/SKILL.md` as it is, and with the values of `d` that are more than one folder. For the others, a
 * look at the disk with `$d` as a pattern does the same. `every` is for when there is no such look.
 */
function filledIn(word, values, work, every) {
  const out = [[word, []]];
  if (values.size === 0 || word.length > MAX_LENGTH || !word.includes('$')) return [word];
  const add = (text, used) => {
    work(1 + text.length / 50);
    out.push([text, used]);
  };
  for (const [text, used] of out) {
    const name = [...text.matchAll(/\$\{?([A-Za-z_]\w*)/g)].map((m) => m[1].toLowerCase()).find((n) => !used.includes(n) && values.has(n));
    if (name === undefined) continue;
    const at = new RegExp(`\\$(?:\\{${name}(?:\\[[^\\]{}]{0,20}\\])?\\}|${name}(?!\\w))`, 'gi');
    let more = false;
    for (const value of values.get(name)) {
      if (!(every || /[\\/]/.test(value)) || text.length + value.length > MAX_LENGTH) continue;
      more = true;
      add(text.replace(at, () => value), [...used, name]);
    }
    // Another variable in the same word may still hold more.
    if (!more || values.get(name).size > 1) add(text, [...used, name]);
  }
  return [...new Set(out.map(([text]) => text))];
}

/**
 * Windows opens `hooks.json.`, `hooks.json::$DATA` and `\\localhost\C$\x` as the plain file on this machine. The
 * drive of any other machine is taken for one of this one, because only asking that machine would tell.
 */
export function plainPath(p, platform = process.platform) {
  if (platform !== 'win32') return p;
  const here = p
    // A volume can be named without its letter. The one with Windows on it is where a home folder nearly always is.
    .replace(/^([\\/]{2}[?.][\\/])(?:Volume\{[^\\/]*\}|(?:GLOBALROOT[\\/]Device[\\/])?HarddiskVolume\d+)(?=[\\/])/i, (_, start) => start + (process.env.SystemDrive ?? 'C:'))
    .replace(/^[\\/]{2}[?.][\\/](?:GLOBALROOT[\\/](?:(?:GLOBAL)?\?\?|DosDevices)[\\/])?(?:Global[\\/])*(?:UNC[\\/])?(?=[^\\/])/i, (m) => (/unc.$/i.test(m) ? '//' : ''))
    .replace(/^[\\/]{2}[^\\/]+[\\/]([A-Za-z])\$(?=[\\/]|$)/, '$1:');
  const drive = /^[A-Za-z]:/.exec(here)?.[0] ?? '';
  const parts = here.slice(drive.length).split(/([\\/])/).map((part) => {
    const name = part.split(':', 1)[0];
    let end = name.length;
    while (end > 0 && /[. ]/.test(name[end - 1])) end -= 1;
    return end === 0 ? part : name.slice(0, end);
  });
  return drive + parts.join('');
}

/**
 * A word as paths this machine understands.
 * @returns {Array<[string, boolean]>} `true` marks a guess: the word starts with something unknown, such as
 *   `$ROOT/x`, and what follows has to be looked for
 */
export function spellings(word, home) {
  if (!word || word.length > MAX_LENGTH || word.includes('\0') || /^(?!file:)[a-z][\w+.-]+:\/\//i.test(word)) return [];
  let p = word
    .replace(/^file:\/\/(?:localhost)?(?=\/)/i, '')
    // `${DIR:-$HOME/x}`
    .replace(/^\$\{\w+:?-([^}]*)\}/, '$1')
    .replace(/^(?:~|\$(?:env:)?(?:HOME|USERPROFILE)\b|\$\{(?:env:)?(?:HOME|USERPROFILE)\}|%USERPROFILE%)(?=[\\/]|$)/i, () => home)
    .replace(/^(?:\$(?:env:)?PWD\b|\$\{(?:env:)?PWD\}|%CD%)(?=[\\/]|$)/i, '.')
    // `${NAME##*/}` has no folder in it, and `$@` and `$!` are mostly empty.
    .replace(/\$\{[^}]*\}|\$[@!]/g, '$_');
  if (process.platform === 'win32') {
    // Git Bash, Cygwin and WSL write C:\ as /c/, /cygdrive/c/ and /mnt/c/, and in /proc it is once more.
    p = plainPath(
      p
        .replace(/^\/tmp(?=[\\/]|$)/, () => tmpdir())
        .replace(/^\/(?=[A-Za-z]:[\\/])/, '')
        .replace(/^\/(?:mnt\/|(?:proc\/)?cygdrive\/|proc\/self\/root\/)?([A-Za-z])(?=[\\/]|$)/, '$1:/'),
    );
  }
  const unknown = /^(?:[$`]|%\w+%)[^\\/]*(?=[\\/])/.exec(p);
  const out = unknown ? [[p, false], [`.${p.slice(unknown[0].length)}`, true]] : [[p, false]];
  if (CLAUDE_DIR.test(word)) out.push([word.replace(CLAUDE_DIR, () => claudeDir(home)), false]);
  return out;
}

/** Looks at folders, each once. */
export function reader(project, places = inAgentFolder) {
  const lists = new Map();
  const enclosings = new Map();
  let left = MAX_WORK;
  const work = (n) => {
    left -= n;
    if (left < 0) throw new Error('it names too many places');
  };
  const list = (dir) => {
    if (!lists.has(dir)) {
      work(LOOK);
      lists.set(dir, readdir(dir, { withFileTypes: true }).catch(() => null));
    }
    return lists.get(dir);
  };
  const isSkill = async (dir) => Boolean((await list(dir))?.some((e) => e.name.toLowerCase() === 'skill.md'));
  const names = new Map();
  const has = async (dir, name) => {
    if (!names.has(dir)) names.set(dir, new Set((await list(dir))?.map((e) => e.name.toLowerCase())));
    return names.get(dir).has(name.toLowerCase());
  };
  /** Compares only what comes before and after the unknown part, which is quick and never misses one. */
  const matches = async (dir, part, plainStars) => {
    const text = part.toLowerCase();
    const start = text.split(WILDCARD)[0];
    // Where the name of a variable ends is not known, so nothing is assumed about what follows it.
    const end = /[$`%]/.test(text) ? '' : text.slice(Math.max(...['*', '?', ']', '}'].map((c) => text.lastIndexOf(c))) + 1);
    const all = (await list(dir)) ?? [];
    work(1 + all.length / 10);
    return all.map((e) => e.name).filter((n) => n.toLowerCase().startsWith(start) && n.toLowerCase().endsWith(end) && !(plainStars && n.startsWith('.') && /^[*?]/.test(part)));
  };
  /**
   * A place for skills. A pattern over a whole project says nothing about the skills in it, also when
   * the project itself is in a folder called "skills".
   */
  const holdsSkills = (dir) => places(dir) || /(?:^|[\\/])skills(?:[\\/]|$)/i.test(project ? path.relative(project, dir) : dir);
  return {
    list,
    has,
    work,
    /** The nearest folder with a SKILL.md, from a path upwards. The path itself does not have to exist. */
    async enclosing(start) {
      const passed = [];
      let found = null;
      for (let dir = start; ; dir = path.dirname(dir)) {
        if (enclosings.has(dir)) found = enclosings.get(dir);
        else {
          passed.push(dir);
          if (await isSkill(dir)) found = dir;
          else if (dir !== path.dirname(dir)) continue;
        }
        for (const d of passed) enclosings.set(d, found);
        return found;
      }
    },
    /** What a pattern such as `.claude/skills/ev*` or `skills/$NAME/run.sh` can mean, each with the skill it is in. `plainStars` when a `*` does not stand for a dot in front. */
    async matching(pattern, plainStars = false) {
      const { root } = path.parse(pattern);
      const parts = pattern.slice(root.length).split(/[\\/]+/).filter(Boolean);
      let at = [[root, null]];
      let guessed = false;
      for (const part of parts) {
        if (part.includes('**')) {
          const deep = await Promise.all(at.map(([dir]) => (holdsSkills(dir) ? skillDirs(dir, 6) : [])));
          return deep.flat().map((dir) => [dir, dir]);
        }
        const next = [];
        for (const [dir, skill] of at) {
          if (WILDCARD.test(part)) for (const name of await matches(dir, part, plainStars)) next.push([path.join(dir, name), skill]);
          else if (!guessed || (await has(dir, part))) next.push([path.join(dir, part), skill]);
        }
        guessed ||= WILDCARD.test(part);
        work(next.length);
        at = await Promise.all(next.slice(0, MAX_MATCHES).map(async ([dir, skill]) => [dir, (await isSkill(dir)) ? dir : skill]));
      }
      return at;
    },
  };
}

/** The repository a folder is in, or null. */
async function projectRoot(cwd) {
  for (let dir = cwd, last; dir !== last; last = dir, dir = path.dirname(dir)) if (await stat(path.join(dir, '.git')).catch(() => null)) return dir;
  return null;
}

/** `{a,b}` and variables with several values, all of them together. */
export const MAX_SPELLINGS = 64;

/** `a{b,c}d` as `acd` and `abd`, before it is split into folders. The last one comes first. */
export function withoutBraces(text) {
  const out = [];
  for (const queue = [text]; queue.length > 0 && out.length < MAX_SPELLINGS; ) {
    const next = queue.pop();
    const m = /(?<!\$)\{([^{},]*(?:,[^{},]*)+)\}/.exec(next);
    if (m) queue.push(...m[1].split(',', MAX_SPELLINGS).map((c) => next.slice(0, m.index) + c + next.slice(m.index + m[0].length)));
    else out.push(next);
  }
  return out;
}

/** Can the pattern of one folder or file name stand for this name? */
export function couldBe(pattern, name) {
  if (pattern === name) return true;
  if (!WILDCARD.test(pattern)) return false;
  const choice = /^([^{]*)\{([^{}]*,[^{}]*)\}(.*)$/s.exec(pattern);
  if (choice) return choice[2].split(',', 50).some((c) => couldBe(choice[1] + c + choice[3], name));
  // What a variable stands for is not known, so any text fits. A * or ? does not stand for a dot at the start.
  const parts = pattern.replace(/\[[^\]]*\]/g, '?').replace(/\$\{[^}]*\}|\$\w*|`[^`]*`|%\w+%/g, '*').replace(/\*+/g, '*');
  if ((/^[*?]/.test(pattern) && name.startsWith('.')) || !/[^*?]/.test(parts)) return false;
  let [p, n, star, from] = [0, 0, -1, 0];
  while (n < name.length) {
    if (parts[p] === '*') [star, from, p] = [p, n, p + 1];
    else if (parts[p] === '?' || parts[p] === name[n]) [p, n] = [p + 1, n + 1];
    else if (star !== -1) [p, n, from] = [star + 1, from + 1, from + 1];
    else return false;
  }
  return /^\*?$/.test(parts.slice(p));
}
