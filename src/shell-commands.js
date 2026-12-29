import { posix } from 'node:path';
import { couldBeCalled, readFd, readFind } from './find-expression.js';
import { couldBeHook, findsHook, listsHook } from './hook-script.js';
import { endOfIf, outputFlow } from './output-flow.js';
import { fromPowerShell, parse } from './shell-syntax.js';

/** Knows what common shell commands do, well enough to spot installs and to tell looking from running. It never runs anything. */

export const SHELL = /^(?:.*[\\/])?(?:(?:ba|z|da|k|mk|fi|a|c|tc)?sh|pwsh|powershell|cmd)(?:\.exe)?$/i;
const CMD = /cmd(?:\.exe)?$/i;
const POWERSHELL = /(?:pwsh|powershell)(?:\.exe)?$/i;
/** Git Bash needs //c where Windows wants /c. PowerShell accepts the start of -Command. */
const SHELL_FLAG = /^(?:-\w*c|-comm?a?n?d?|\/{1,2}[ck])$/i;
const RUNS_A_STRING = /^(?:eval|iex|Invoke-Expression)$/i;
/** Programs that are given a command as one quoted word. */
const TAKES_COMMANDS = /^(?:npx|npm|pnpm|yarn|bunx|su|script|watch|tmux|screen|ssh|wsl|parallel|concurrently|nodemon|entr|env|flock|hyperfine|expect|unbuffer|winpty|start|start-process|saps)$/i;
/** What follows these is the name of a test or a message, also when `npx` starts the program. */
export const TEXT_FOLLOWS = /^(?:-[tmg]|--(?:testNamePattern|grep|message|title|body))$/;
/** Print what they are given, which a pipe can hand to a shell. */
const PRINTS = /^(?:echo|printf|print|cat|tee|yes|write-output|write-host)$/i;
const MAX_NESTING = 3;
/** Options between the name of a shell and its command. */
const MAX_SHELL_OPTIONS = 30;
/** How many values of one variable are tried in a path as they are. The others only count by their shape. */
const MAX_PATHS = 32;
/** Commands that write to one through pipes. */
const MAX_BEFORE = 32;
/** What is counted for the folders of one command. Only one written to be slow needs more. */
const MAX_WORK = 100_000;
const TOO_MANY = 'it names too many places';
/** Characters and words read for one command, everything nested included. */
const MAX_READ = 5_000_000;
export const TOO_LONG = 'this command is too long to check';
/** `sudo env nice ...` in front of one command. */
const MAX_WRAPPERS = 50;

/** Only look at files. */
const LOOKS = new Set('ls dir cat type head tail grep rg stat wc diff jq cd pwd get-content gc get-childitem gci select-string sls'.split(' '));
/** Look at files or move them. Something moved into a skill is a change, which is asked about when it is used. */
const READ_ONLY = new Set([...LOOKS, ...': less more file cmp comm column fold paste rev tac seq echo printf test [ [[ tree du cp mv ln tee rm mkdir touch chmod read set true false sort uniq cut tr nl basename dirname realpath readlink md5sum sha256sum shellcheck date which sleep set-location copy-item remove-item test-path resolve-path join-path split-path get-item gi select-object select sort-object measure-object measure group-object where-object where format-table ft format-list fl out-string out-null write-output write-host'.split(' ')]);
/** What `xargs` and `find -exec` may start: none of these can start another program, whatever they are given. */
const PLAIN = new Set('basename cat cmp cut diff dirname du echo file grep head ls md5sum nl realpath sha256sum shellcheck stat tail tr uniq wc'.split(' '));
/** Options that make one of those start another program. Some tools also accept the start of a long option. */
const STARTS_ANOTHER = /^(?:-(?:exec|execdir|ok|okdir|delete)$|--(?:pre|hostname-bin)(?:=|$)|--co(?:m|mp)?(?:=|$)|--compr)/;

/** Git's own commands, so no alias. Left out: those made to run a command, and `config`, which can prepare one. */
const GIT = new Set('add am apply archive blame branch cat-file check-attr check-ignore checkout cherry cherry-pick clean commit count-objects describe diff fetch for-each-ref fsck grep hash-object log ls-files ls-remote ls-tree merge merge-base mv name-rev notes pull push range-diff rebase reflog remote reset restore rev-list rev-parse revert rm shortlog show show-ref stash status switch symbolic-ref tag update-index version whatchanged worktree'.split(' '));
const GIT_STARTS_ANOTHER = /^-[a-zA-Z]*[xO]|^--(?:exe|ext$|ext-|upl|rece|op|temp)/;
/** Talk to GitHub. `gh` does not let an alias take the place of these. */
const GH = /^(?:pr|issue|run|label|search|status)$/;

export const CHANGES_FOLDER = /^(?:cd|chdir|pushd|sl|set-location|push-location)$/i;
/** Words a shell puts before a command, and those that make up a line of their own. */
const BEFORE = /^(?:if|then|else|elif|elseif|while|until|do|time|coproc|!|\{)$/i;
const ALONE = /^(?:done|fi|esac|\})$/;
const ASSIGNS = /^([A-Za-z_]\w*)\+?=([\s\S]*)$/;
/** Start other programs with the rest of their words. */
const WRAPS = /^(?:sudo|doas|env|command|builtin|exec|nohup|nice|ionice|time|timeout|stdbuf|setsid|chronic|caffeinate|unbuffer|winpty|strace|busybox|start|start-process|saps|xargs|cross-env)$/i;
/** A variable may already be one that other programs obey, and then a new value reaches them. */
const OBEYED = /^(?:PATH|HOME|SHELL|ENV|PS\d|VISUAL|TMPDIR|USERPROFILE)$|LESS|GIT|LD_|DYLD|XDG|BASH|GREP|AWK|PAGER|EDITOR|PROMPT|OPT|CONFIG|SSH|PYTHON|NODE/;
/** A value with options in it, which can turn a harmless command into another one. */
const HOLDS_OPTIONS = /(?:^|\s)-/;
/** Safe to set for one command. */
const HARMLESS_SETTING = /^(?:LC_\w+|LANG|LANGUAGE|TZ|IFS|COLUMNS|LINES|TERM|NO_COLOR|FORCE_COLOR|CI)$/;
/** Options of those with a value in the next word. */
const WRAPPER_VALUES = { sudo: /^(?:-[ABbEeHiKklNnPSsVv]*[ugUCDhpRrtT]|--(?:user|group|other-user|close-from|chdir|host|prompt|chroot|role|type|command-timeout))$/, doas: /^-[uC]$/, env: /^(?:-[i0v]*[uC]|--(?:unset|chdir))$/, timeout: /^(?:-[ks]|--(?:kill-after|signal))$/, xargs: /^(?:-[aEILnPsdJRS]|--(?:arg-file|delimiter|max-args|max-procs|max-lines|max-chars))$/, exec: /^-a$/, strace: /^-[oepaEus]$/, time: /^-[fo]$/, ionice: /^-[cnp]$/, stdbuf: /^-[ioe]$/ };
/** Options of those that name the folder in which the command starts, with that folder in the same word or in the next one. */
const WRAPPER_FOLDER = { sudo: /^(?:-[ABbEeHiKklNnPSsVv]*D|--chdi?r?(?:=|$))/, env: /^(?:-[i0v]*C|--ch?d?i?r?(?:=|$))/ };
/** `env -S 'node x'`, also with the text in the same word. */
const ENV_SPLITS = /^(?:-[i0v]*S|--s[a-z-]*(?:=|$))/;
const VALUE_FLAGS = /^(?:-a|--agent|-s|--skill|--scope|--pin|--dir|-d|-t|--transport|-e|--env|-H|--header|--ref|-b|--branch|--depth|--marketplace)$/;

/** @typedef {import('./shell-syntax.js').Script} Script */
/** @typedef {import('./shell-syntax.js').Command} Command */

/** @param {string|Script} command @returns {Script} */
const asScript = (command) => (typeof command === 'string' ? parse(command) : command);
export const fileName = (word) => word.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
const wordsOf = ({ words }) => words.map((w) => w.text);

/** All words of a command line, without redirections. Used for lines that start one program. */
export const shellWords = (command) => parse(command).commands.flatMap((c) => wordsOf(c)).filter(Boolean);

/**
 * A command without what a shell puts before it.
 * @param {Command} command
 * @returns {{ set: Array<[string, string]>, words: import('./shell-syntax.js').Word[] }} the settings in `NAME=value cmd`, and the rest
 */
export function withoutKeywords({ words }) {
  let at = 0;
  const set = [];
  for (; at < words.length; at += 1) {
    const m = ASSIGNS.exec(words[at].path);
    if (m) set.push([m[1], m[2]]);
    // `function name { command`
    else if (set.length === 0 && words[at].text === 'function') at += 1;
    else if (set.length > 0 || !BEFORE.test(words[at].text)) break;
  }
  return { set, words: words.slice(at) };
}

/** Where `env` is given its words as one text, or -1. */
function envSplitsAt(words) {
  let options = false;
  for (let i = 0; i < words.length; i += 1) {
    const { text } = words[i];
    if (fileName(text) === 'env') options = true;
    else if (options && ENV_SPLITS.test(text)) return i;
    else if (options && WRAPPER_VALUES.env.test(text)) i += 1;
    else if (!text.startsWith('-')) options = false;
  }
  return -1;
}

/** `env -S '-C x node' y` as `env -C x node y`, which is how `env` reads it. */
function withEnvSplit(c) {
  let { words } = c;
  for (let [at, left] = [envSplitsAt(words), MAX_WRAPPERS]; at !== -1; at = envSplitsAt(words), left -= 1) {
    if (left === 0) throw new Error(TOO_LONG);
    const here = words[at].text.replace(ENV_SPLITS, '');
    const text = here || words[at + 1]?.text || '';
    // There, `\_` is a space.
    words = [...words.slice(0, at), ...parse(text.replaceAll('\\_', ' ')).commands.flatMap((x) => x.words), ...words.slice(at + (here ? 1 : 2))];
  }
  return words === c.words ? c : { ...c, words };
}

// ---------- commands inside commands ----------

/** Several questions are asked about one command. */
const nested = new WeakMap();

/**
 * The command plus everything it hands to another shell: `bash -c "..."`, `"$(...)"`, `CMD="..."; $CMD` or
 * `echo "..." | sh`. Text that only looks like a command, such as a commit message, is left out.
 * @param {string|Script} command
 * @returns {Script[]}
 */
export function nestedCommands(command) {
  if (nested.has(command)) return nested.get(command);
  const out = [];
  const seen = new Set();
  /** @type {Map<string, Set<string>>} */
  const values = new Map();
  let left = MAX_READ;
  const use = (n) => {
    left -= n;
    if (left < 0) throw new Error(TOO_LONG);
  };

  const filled = (text) => fillIn(text, values, use);
  const run = (text, level) => {
    if (level > MAX_NESTING || !text?.trim()) return;
    for (const version of filled(text)) {
      if (seen.has(version)) continue;
      seen.add(version);
      use(version.length);
      visit(parse(version), level);
    }
  };
  const runWindows = (text, shell, level) => run(CMD.test(shell) ? text.replace(/\^(?=.)/g, '').replace(/\\/g, '/').replace(/#/g, '_') : POWERSHELL.test(shell) ? fromPowerShell(text) : text, level);

  function visit(asWritten, level) {
    // Each with a command in it is looked at like one of its own, however short it is.
    if (asWritten.commands.some((c) => c.words.length > 0)) use(2_000);
    const commands = asWritten.commands.map(withEnvSplit);
    out.push(commands.some((c, i) => c !== asWritten.commands[i]) ? { ...asWritten, commands } : asWritten);
    for (const c of commands) for (const w of c.words) remember(values, w.text);
    for (const c of commands) for (const w of loopValues(c)) remember(values, w);
    for (const c of commands) {
      for (const w of [...c.words, ...c.input, ...c.output]) if (level < MAX_NESTING) for (const inner of w.inner) visit(inner, level + 1);
      use(c.words.length);
      runWords(c, level + 1);
    }
    // What is printed or written before a shell that reads it.
    const reader = commands.findLastIndex((c) => readsCommands(c));
    if (reader > 0 && commands.slice(0, reader).some((c) => c.op.startsWith('|'))) for (const text of printed(commands.slice(0, reader))) run(text, level + 1);
    for (const text of writtenAndRun(commands)) run(text, level + 1);
  }

  function runWords(c, level) {
    const { words } = withoutWrapper(c);
    const texts = words.map((w) => w.text);
    const name = fileName(texts[0] ?? '');
    const rest = () => {
      use(texts.length);
      return texts.slice(1).join(' ');
    };
    if (/\$/.test(texts[0] ?? '') && filled(texts[0])[0] !== texts[0]) run([texts[0], rest()].join(' '), level);
    if (/^eval$/i.test(name)) run(rest(), level);
    else if (RUNS_A_STRING.test(name)) for (const text of filled(rest())) run(fromPowerShell(text), level);
    else if (name === 'trap') run(texts[1], level);
    // `git -c alias.x='!command' x`
    else if (name === 'git') for (const t of texts) run(/^alias\.[\w.-]+=!([\s\S]+)$/i.exec(t)?.[1], level);
    else if (name === 'alias') for (const t of texts.slice(1)) run(ASSIGNS.exec(t)?.[2] ?? t.replace(/^[^=]*=/, ''), level);
    else if (TAKES_COMMANDS.test(name) || WRAPS.test(fileName(withoutKeywords(c).words[0]?.text ?? ''))) for (const [i, t] of texts.entries()) if (/\s/.test(t) && !(STARTS_PACKAGE.test(name) && TEXT_FOLLOWS.test(texts[i - 1]))) run(t, level);

    // `. /dev/stdin <<< "command"`, `at now <<< "command"` and `source <(echo command)`
    if (readsCommands(c)) for (const w of c.input) if (w.given) run(w.text, level);
    if (/^(?:source|\.)$/.test(name)) for (const w of words) for (const inner of w.inner) for (const text of printed(inner.commands)) run(text, level);

    const all = wordsOf(c);
    all.forEach((shell, i) => {
      if (!SHELL.test(shell)) return;
      if (!readsCommands(c)) for (const w of c.input) if (w.given) run(w.text, level);
      for (const w of c.words.slice(i + 1)) for (const inner of w.inner) for (const text of printed(inner.commands)) run(text, level);
      for (let j = i + 1; j < all.length && j <= i + MAX_SHELL_OPTIONS; j += 1) {
        const flag = SHELL_FLAG.test(all[j]);
        // PowerShell takes its first plain word for a command as well.
        if (!flag && (!POWERSHELL.test(shell) || /^-/.test(all[j]))) {
          if (POWERSHELL.test(shell) && /^-(?:f|ex|ep|v|w|o|i|config)/i.test(all[j])) j += 1;
          continue;
        }
        // In sh the words after the command are its arguments. The others run all of them.
        const inner = /^(?:-\w*c)$/.test(all[j]) && !POWERSHELL.test(shell) ? all[j + 1] : all.slice(flag ? j + 1 : j).join(' ');
        use(inner?.length ?? 0);
        runWindows(inner, shell, level);
        break;
      }
    });
    if (RUNS_A_STRING.test(name)) for (const w of words) for (const inner of w.inner) for (const text of printed(inner.commands)) run(text, level);
  }

  visit(asScript(command), 0);
  if (typeof command !== 'string') nested.set(command, out);
  return out;
}

/**
 * What the variables that a command sets can stand for, under their names in small letters, because PowerShell
 * does not care about those.
 * @param {Script[]} scripts
 * @returns {Map<string, Set<string>>}
 */
export function valuesIn(scripts) {
  const values = new Map();
  for (const c of scripts.flatMap((s) => s.commands)) {
    const [first, name, , ...list] = c.words.map((w) => w.path);
    const set = c.words.map((w) => ASSIGNS.exec(w.path)).filter(Boolean).map((m) => [m[1], m[2]]);
    for (const [key, value] of [...set, ...(first === 'for' && name ? list.map((v) => [name, v]) : [])]) {
      const known = values.get(key.toLowerCase());
      if (known) known.add(value);
      else values.set(key.toLowerCase(), new Set([value]));
    }
  }
  return values;
}

function remember(values, text, max = Infinity) {
  const m = ASSIGNS.exec(text);
  if (m) keepValue(values, m[1], m[2], max);
}

/** Files that the guard is about. There are never many of them in one command. */
const MATTERS = /(?:settings(?:\.local)?|managed-\w+|approvals|hooks|\.claude)\.json|config\.toml|\.patient-zero/i;

/** From `max` on, any other value is only kept by its shape: `.github/a.yml` as `.*` with a `/*` behind it. */
function keepValue(values, name, value, max) {
  if (!values.has(name)) values.set(name, new Set());
  const known = values.get(name);
  if (known.size >= max && !known.has(value) && !MATTERS.test(value)) value = value.replace(/[^\\/]+/g, (part) => (/[$`~]|^\.\.?$|^[a-z]:$/i.test(part) ? part : part.startsWith('.') ? '.*' : '*'));
  known.add(value);
  if (known.size > 2 * max) throw new Error(TOO_MANY);
}

/** `for c in "a b" "c d"` as `c=a b` and `c=c d`. */
function loopValues(c, as = 'text') {
  const [first, name, , ...values] = c.words;
  return first?.text === 'for' && name ? values.map((v) => `${name.text}=${v[as]}`) : [];
}

/** The text once for every value its variables had. `use` is told how much was filled in. */
export function fillIn(text, values, use = () => {}) {
  const known = [...new Set([...text.matchAll(/\$\{?(\w+|[@*])/g)].map((m) => m[1]))].filter((n) => values.has(n));
  if (known.length === 0) return [text];
  const options = new Map(known.map((n) => [n, [...values.get(n)]]));
  return Array.from({ length: Math.max(...known.map((n) => options.get(n).length)) }, (_, i) => {
    use(text.length);
    return text.replace(/\$(?:\{(\w+|[@*])(?:\[[^\]{}]{0,20}\])?\}|(\w+|[@*]))/g, (all, a, b) => {
      const list = options.get(a ?? b) ?? [all];
      const value = list[Math.min(i, list.length - 1)];
      use(value.length);
      return value;
    });
  });
}

/**
 * What the variables in a command can hold when they are used in a path. `$()` stands for what a command in
 * brackets prints, `{}` for what comes in through a pipe, and `$=` for what PowerShell keeps of a command.
 * @returns {Map<string, Set<string>>}
 */
export function variablesIn(command) {
  const values = new Map();
  // `$x = command` was written as `x=_`.
  const keep = (text) => remember(values, text.replace(/^(\w+=)_$/, '$1$$='), MAX_PATHS);
  const given = (c) => c.input.filter((w) => w.given).map((w) => w.text.trim());
  for (const { commands } of nestedCommands(command)) {
    // `while read x; do ...; done <<< y`: what a loop is given stands at its end.
    const toLoops = commands.filter((c) => c.words[0]?.text === 'done').flatMap(given);
    for (const [i, c] of commands.entries()) {
      const words = c.words.map((w) => ({ ...w, path: asPath(w) }));
      // `x=(a b)`
      const list = c.op === '(' && /^\w+=$/.exec(words.at(-1)?.text ?? '')?.[0];
      if (list) for (const w of commands[i + 1]?.words ?? []) keep(list + asPath(w));
      for (const w of words) keep(w.path);
      for (const v of loopValues({ words }, 'path')) keep(v);
      // `${x:=y}` keeps a value too.
      for (const w of words) keep(w.path.replace(/^\$\{(\w+):?=([^{}]*)\}$/, '$1=$2'));
      const [first, ...names] = withoutKeywords({ words }).words.map((w) => w.path);
      if (/^(?:read|mapfile|readarray)$/.test(first)) {
        const parts = [...given(c), ...toLoops].flatMap((t) => [t, ...t.split(names.length > 1 ? /\s+/ : /\n/)]);
        for (const n of names) for (const text of ['{}', ...parts]) keep(`${n}=${text}`);
      }
      if (first === 'set' && names[0] === '--') {
        for (const [at, v] of names.slice(1).entries()) for (const n of [`${at + 1}`, '@', '*']) keepValue(values, n, v, MAX_PATHS);
      }
    }
  }
  return values;
}

/** A word as a path, with `$()` for what a command in it prints. The parser writes `$_`, which PowerShell has for what a pipe brings. */
export const asPath = (w) => (w.inner?.length > 0 ? w.path.replace(/\$_/g, () => '$()') : w.path);

/**
 * Every command in here, with the folders it may start in. A `cd` counts for what comes after it, until the
 * bracket around it closes. Where a command inside another one starts is not known, so that can be any folder seen before.
 * @param {string|Script} command
 * @param {string} cwd
 * @param {(from: string, to: string) => string[]} go where `cd` leads. Without a word that is `~`
 * @returns {Array<{ command: Command, before: Command[], last: Command|null, inner: boolean, folders: string[] }>}
 *   `before` are the commands that write to this one through pipes, and `last` is the one just before it.
 *   `inner` marks one that is inside another command
 */
export function walk(command, cwd, go) {
  const out = [];
  const seen = new Set([cwd]);
  const enough = counter();
  /** Where `cd to` leads from any of these, each once. */
  const reached = (from, to) => {
    const all = new Set();
    for (const f of from) {
      for (const t of go(f, to)) {
        enough(1 + t.length / 100);
        all.add(t);
      }
    }
    for (const t of all) seen.add(t);
    return [...all];
  };
  nestedCommands(command).forEach(({ commands }, n) => {
    let folders = [...seen];
    let before = [];
    const outside = [];
    commands.forEach((c, i) => {
      const last = commands[i - 1] ?? null;
      // After a loop or brackets, that is everything in there.
      before = !last || !/^\|&?$/.test(last.op) ? [] : /^(?:done|fi|esac|\})?$/.test(last.words[0]?.text ?? '') ? commands.slice(Math.max(0, i - MAX_BEFORE), i) : [...before, last].slice(-MAX_BEFORE);
      const own = withoutWrapper(c).folders.reduce(reached, folders);
      // Whoever asks looks at each command in each folder.
      enough(own.length / 20);
      out.push({ command: c, before, last, inner: n > 0, folders: own });
      const { words } = withoutKeywords(c);
      const name = words[0]?.text ?? '';
      const to = words.slice(1, 5).find((w) => !/^-./.test(w.text))?.path;
      if (/^popd$/i.test(name) || (CHANGES_FOLDER.test(name) && to === '-')) folders = [...seen];
      else if (CHANGES_FOLDER.test(name)) folders = reached(folders, to ?? '~');
      if (c.op === '(') outside.push(folders);
      else if (c.op === ')') folders = outside.pop() ?? folders;
    });
  });
  return out;
}

/** Counts the paths that are made for one command: each word can be one in each folder. */
function counter() {
  let left = MAX_WORK;
  return (n) => {
    left -= n;
    if (left < 0) throw new Error(TOO_MANY);
  };
}

/** A command after `timeout 5`, `sudo -u me` and the like. `folders` are those that `env -C` and the like start it in, one inside the other. */
export function withoutWrapper(command) {
  let { set, words } = withoutKeywords(command);
  const folders = [];
  // The words after `Start-Process cp -ArgumentList` are those of `cp`.
  if (/^(?:start|start-process|saps)$/i.test(fileName(words[0]?.text ?? ''))) {
    words = words.filter((w) => !/^-(?:arg\w*|filep\w*)$/i.test(w.text));
    const at = words.findIndex((w) => /^-wo\w*(?::|$)/i.test(w.path));
    const here = words[at]?.path.replace(/^[^:]*:?/, '');
    if (at !== -1) folders.push(...[here, ...words.splice(at, here ? 1 : 2).slice(1).map((w) => w.path)].filter(Boolean));
  }
  for (let left = MAX_WRAPPERS; words.length > 1 && WRAPS.test(fileName(words[0].text)); left -= 1) {
    if (left === 0) throw new Error(TOO_LONG);
    const wrapper = fileName(words[0].text).toLowerCase();
    const takes = WRAPPER_VALUES[wrapper];
    let at = 1;
    while (at < words.length - 1 && /^-|^\d+(?:\.\d+)?[smhd]?$/.test(words[at].text)) {
      const option = WRAPPER_FOLDER[wrapper]?.exec(words[at].path)?.[0];
      const here = option && words[at].path.slice(option.length);
      if (option) folders.push(here || words[at + 1].path);
      at += here === '' || takes?.test(words[at].text) ? 2 : 1;
    }
    at = Math.min(at, words.length - 1);
    const next = withoutKeywords({ words: words.slice(at) });
    set = [...set, ...next.set];
    words = next.words;
  }
  return { set, words, folders };
}

/** The name of a program without its folder, version and ending, in small letters. */
export const programName = (word) => fileName(word).replace(/\.(?:cmd|bat|ps1|com)$/i, '').replace(/(?<=.)@[\w.^~-]*$/, '').toLowerCase().replace(/^(?:gfind|bfs)$/, 'find');

/** Start a program from a package, as in `npx x` and `pnpm dlx x`. */
const STARTS_PACKAGE = /^(?:npx|bunx|pnpx)$/;
const STARTS_PACKAGE_WITH = { npm: /^(?:exec|x)$/, pnpm: /^(?:exec|dlx)$/, yarn: /^(?:exec|dlx)$/, bun: /^x$/, deno: /^(?:run|x)$/, corepack: /^(?:npm|pnpm|yarn)$/ };

/** Options of these with a value in the next word. */
const PACKAGE_VALUES = /^(?:-[pwCF]|--(?:package|workspace|dir|cwd|prefix|registry|cache|userconfig|globalconfig|loglevel|filter|script-shell|node-options|config|import-map))$/;
/** The position of the first word from `i` on that is no option. */
const afterOptions = (words, i) => {
  while (/^-/.test(words[i]?.text ?? '')) i += PACKAGE_VALUES.test(words[i].text) ? 2 : 1;
  return i;
};

/** The position of the program that a word such as `npx` at `at` starts in the end, or `at` itself. */
function afterRunner(words, at) {
  // One such word after the other is not worth more steps.
  for (let [from, left] = [at, 5]; ; left -= 1) {
    const name = programName(words[from]?.text ?? '');
    const verbs = Object.hasOwn(STARTS_PACKAGE_WITH, name) ? STARTS_PACKAGE_WITH[name] : null;
    if (left === 0 || (!verbs && !STARTS_PACKAGE.test(name))) return from;
    let next = afterOptions(words, from + 1);
    if (verbs && !verbs.test(words[next]?.text ?? '')) return from;
    if (verbs && name !== 'corepack') next = afterOptions(words, next + 1);
    if (next >= words.length) return from;
    from = next;
  }
}

/** The words of a command from the program on that it starts, also behind `sudo` or `npx`. */
export function startedBy(command) {
  const { words } = withoutWrapper(command);
  return words.slice(afterRunner(words, 0));
}

/** Is a quoted word after this program one more command? nestedCommands has those. */
export const handsOver = (name) => TAKES_COMMANDS.test(name) || RUNS_A_STRING.test(name);

/** A shell without a file or a command of its own reads them from what comes in. */
function readsCommands(c) {
  const [first, ...rest] = withoutWrapper(c).words.map((w) => w.text);
  if (first === undefined) return false;
  if (/^(?:at|batch|crontab)$/.test(first)) return true;
  return (SHELL.test(first) && rest.every((w) => /^-|^\/dev\/stdin$/.test(w) && !SHELL_FLAG.test(w))) || (/^(?:iex|Invoke-Expression)$/i.test(first) && rest.length === 0) || (/^(?:source|\.)$/.test(first) && rest[0] === '/dev/stdin') || (SHELL.test(first) && rest[0] === '-s') || (POWERSHELL.test(first) && rest.at(-1) === '-');
}

/** Text that these commands print. */
export function printed(commands) {
  const out = [];
  for (const c of commands) {
    const [first, ...rest] = wordsOf(c);
    // In PowerShell a text by itself is printed. The parser puts a `:` in front of it.
    if (first !== undefined && (PRINTS.test(first) || first === ':')) out.push(rest.join(' ').replace(/\\n/g, '\n'));
    for (const w of c.words) if (/\s/.test(w.text)) out.push(w.text.replace(/\\n/g, '\n'));
    for (const w of c.input) if (w.given) out.push(w.text);
  }
  return out;
}

/** Text that these commands write to files, by the name of the file. */
export function writtenBy(commands) {
  const written = new Map();
  for (const c of commands) {
    const targets = [...c.output, ...(/^tee$/.test(c.words[0]?.text) ? c.words.slice(1) : [])];
    if (targets.length === 0) continue;
    const texts = printed([c]);
    if (texts.length > 0) for (const t of targets) written.set(fileName(t.text), texts);
  }
  return written;
}

/** Text that one command writes to a file and another command names again, as in `cat > x.sh <<EOF ... EOF` and `sh x.sh`. */
function writtenAndRun(commands) {
  const written = writtenBy(commands);
  if (written.size === 0) return [];
  return commands.flatMap((c) => {
    const [first, ...rest] = withoutWrapper(c).words.map((w) => w.text);
    const file = SHELL.test(first ?? '') || /^(?:source|\.)$/.test(first ?? '') ? rest.find((w) => !/^-/.test(w)) : first;
    return written.get(fileName(file ?? '')) ?? [];
  });
}

// ---------- looking or running ----------

/**
 * Does every command in here, also inside quotes, pass `allowed(name, arguments, command, words)`? `unnamed` is
 * asked about those that start no program: `x=1`, `done < file`, or what follows the bracket in `(cat) < file`.
 */
function everyCommand(script, allowed, unnamed = () => true, level = 0) {
  if (level > MAX_NESTING || script.odd) return false;
  return script.commands.every((c) => {
    for (const w of [...c.words, ...c.input, ...c.output]) if (!w.inner.every((s) => everyCommand(s, allowed, unnamed, level + 1))) return false;
    const { set, words } = withoutKeywords(c);
    const [name, ...args] = words.map((w) => w.text);
    if ((name === undefined || ALONE.test(name)) && !unnamed(c)) return false;
    if (name === undefined) return set.every(([n, value]) => !OBEYED.test(n) && !HOLDS_OPTIONS.test(value));
    if (!set.every(([n]) => HARMLESS_SETTING.test(n) || (/^[a-z]/.test(n) && !OBEYED.test(n)))) return false;
    if (name === 'for') return !args.some((a) => OBEYED.test(a) || HOLDS_OPTIONS.test(a));
    return ALONE.test(name) || allowed(name.toLowerCase(), args, c, words);
  });
}

/** True when every part of the command only looks at files or moves them, and runs nothing. */
export const isReadOnly = (command) => everyCommand(asScript(command), runsNothing);
/** The same for one command of a line. @param {Command} command */
export const isHarmless = (command) => everyCommand({ commands: [command], odd: false }, runsNothing);

export const isUsuallyHarmless = (name) => READ_ONLY.has(name) || /^(?:git|[gm]?awk|sed)$/.test(name);

function runsNothing(name, args, command, words) {
  // A program for awk or sed that comes out of a variable could be any program.
  const known = (i) => words[i + 1] !== undefined && !words[i + 1].fills;
  switch (name) {
    case 'git':
      return gitRunsNothing(args);
    case 'gh':
      return GH.test(args[0]);
    case 'awk':
    case 'gawk':
    case 'mawk':
      return awkRunsNothing(args, known);
    case 'sed':
      return sedRunsNothing(args, known);
    case 'find':
      return findRunsNothing(args);
    case 'xargs':
      return xargsRunsNothing(args);
    // Without a block, this calls a method by its name.
    case 'foreach-object':
      return args.every((a) => /^-(?:begin|process|end)$/i.test(a));
    // Only checks the syntax.
    case 'bash':
    case 'sh':
    case 'zsh':
      return args.length === 2 && args[0] === '-n' && !/^[-+]/.test(args[1]);
    case 'node':
      return args.length === 2 && args[0] === '--check' && !args[1].startsWith('-');
    // These work out the number in `a[$(command)]`, also inside single quotes.
    case 'test':
    case '[':
    case '[[':
    case 'read':
    case 'printf':
      return !args.some((a) => /\[[^\]]*(?:\$\(|`)|^-v$/.test(a) || (name === 'read' && OBEYED.test(a)));
    // `less +!command`
    case 'less':
    case 'more':
      return !args.some((a) => a.startsWith('+'));
    default:
      return READ_ONLY.has(name) && !args.some((a) => STARTS_ANOTHER.test(a));
  }
}

export const isGitCommand = (verb) => verb === undefined || GIT.has(verb);

/** Settings for one git command that cannot start a program. */
const GIT_SETTING = /^(?:(?:advice|color|column|i18n|status|user)\.[\w.-]+|core\.(?:abbrev|autocrlf|eol|filemode|ignorecase|longpaths|precomposeunicode|quotepath|safecrlf|whitespace)|diff\.(?:algorithm|colormoved|context|mnemonicprefix|noprefix|renamelimit|renames)|init\.defaultbranch|log\.(?:date|decorate)|pull\.(?:ff|rebase))(?:=|$)|^(?:core\.(?:pager|fsmonitor)|(?:commit|tag)\.gpgsign)=(?:cat|false)?$/i;

/** Where git's own command is, after the options before it that are harmless. */
export function gitCommandAt(args) {
  let at = 0;
  while (/^(?:-C|--no-pager|-P|--no-optional-locks|--(?:git-dir|work-tree)(?:=.*)?)$/s.test(args[at]) || (args[at] === '-c' && GIT_SETTING.test(args[at + 1] ?? ''))) at += /^(?:-[Cc]|--git-dir|--work-tree)$/.test(args[at]) ? 2 : 1;
  return at;
}

/** @param {string[]} args what follows `git` */
export function gitRunsNothing(args) {
  const at = gitCommandAt(args);
  return (at >= args.length || GIT.has(args[at])) && !args.slice(at).some((a) => GIT_STARTS_ANOTHER.test(a));
}

/** A pipe in an awk program starts a command, unless it stands in a pattern such as `/a|b/` or means "or". */
function awkRunsNothing(args, known) {
  let at = 0;
  for (; args[at]?.startsWith('-') && args[at] !== '--'; at += 1) {
    if (/^-[Fv]$/.test(args[at])) at += 1;
    else if (!/^-[Fv]./.test(args[at])) return false;
  }
  if (args[at] === '--') at += 1;
  const program = (args[at] ?? '').replace(/\|\|/g, ' ').replace(/\/[\w^$.\\:#+*?-]*(?:\|[\w^$.\\:#+*?-]+)+\//g, ' ');
  return known(at) && !/system|getline|[@|]/.test(program);
}

const SED_PLACE = String.raw`(?:\d+|\$|\/(?:[^/\\\n]|\\.)*\/I?)`;
const SED_STEP = String.raw`(?:${SED_PLACE}(?:,[+~]?${SED_PLACE})?[ ]*(?:![ ]*)?)?(?:[pdqDPNnhHgGxl=]|s\/(?:[^/\\\n]|\\.)*\/(?:[^/\\\n]|\\.)*\/[gpiIm\d]*|s\|(?:[^|\\\n]|\\.)*\|(?:[^|\\\n]|\\.)*\|[gpiIm\d]*|s#(?:[^#\\\n]|\\.)*#(?:[^#\\\n]|\\.)*#[gpiIm\d]*)`;
/** A step of a sed program that is easy to recognise. Its `e` step runs a command. */
const SED = new RegExp(String.raw`${SED_STEP}(?=[\s;]|$)`, 'y');

function sedStepsAreKnown(program) {
  let at = 0;
  for (;;) {
    while (/[\s;]/.test(program[at] ?? '')) at += 1;
    if (at >= program.length) return true;
    SED.lastIndex = at;
    if (!SED.test(program)) return false;
    at = SED.lastIndex;
  }
}

function sedRunsNothing(args, known) {
  /** Positions in `args`. */
  const programs = [];
  const files = [];
  for (let i = 0; i < args.length; i += 1) {
    if (/^(?:-[nErsuzi]*e|--expression)$/.test(args[i])) programs.push((i += 1));
    else if (/^--expression=/.test(args[i])) programs.push(i);
    else if (/^(?:-[nErsuz]+|-i\S*|-n?E?r?i(?:\.\w+)?|--(?:quiet|silent|regexp-extended|separate|in-place\S*|null-data|sandbox))$/.test(args[i])) continue;
    else if (/^-./.test(args[i])) return false;
    else files.push(i);
  }
  if (programs.length === 0) programs.push(files[0] ?? args.length);
  return programs.every((i) => known(i) && sedStepsAreKnown(args[i].replace(/^--expression=/, '')));
}

/** `find -exec grep x {} +` looks. `find -exec bash {} +` does not. */
function findRunsNothing(args) {
  const rest = [];
  for (let i = 0; i < args.length; i += 1) {
    if (!/^-exec(?:dir)?$/.test(args[i])) rest.push(args[i]);
    else if (!PLAIN.has(args[i + 1])) return false;
    else while (i + 1 < args.length && !/^[;+]$/.test(args[i])) i += 1;
  }
  return !rest.some((a) => STARTS_ANOTHER.test(a));
}

function xargsRunsNothing(args) {
  let at = 0;
  while (args[at]?.startsWith('-')) at += /^-[aEILnPsd]$/.test(args[at]) ? 2 : 1;
  return PLAIN.has(args[at]);
}

/** The ones in READ_ONLY that show what is inside a file, or hand it on. */
const SHOWS = new Set('cat type head tail grep rg diff jq get-content gc select-string sls less more comm column fold paste rev tac tee sort uniq cut tr nl shellcheck awk gawk mawk sed'.split(' '));
/** Those of git, and the options that make others do so. */
const GIT_SHOWS = /^(?:show|diff|cat-file|blame|grep|whatchanged|range-diff|archive|notes|apply|am)$/;
const GIT_SHOWS_TOO = /^(?:-p$|-L|-U\d|-c$|--(?:patch|cc|unified|word-diff|textconv|contents))/;
/** The same for `git log` only. In `git add -u` it means something else. */
const GIT_LOG_SHOWS = /^(?:-u$|--(?:dd|remerge-diff|binary|color-words))/;
/** Lines that came through a pipe, with no file named. The first word of grep and sed is a pattern. */
const FILTERS = { head: 0, tail: 0, sort: 0, uniq: 0, nl: 0, tac: 0, column: 0, cut: 0, tr: 2, grep: 1 };

/**
 * Narrower than isReadOnly: names of files may be shown, but nothing puts what is inside one in front of
 * the agent. For agents that load a skill by reading it. `piped` says that something writes to the first command.
 */
export function onlyLists(command, { piped = false } = {}) {
  const script = asScript(command);
  const hasInput = (c) => {
    const at = script.commands.indexOf(c);
    return at === 0 ? piped : /^\|&?$/.test(script.commands[at - 1]?.op ?? '');
  };
  // The shell itself can read a file too: `$(<file)`, or a loop that prints each line of it.
  return everyCommand(script, (name, args, c, words) => runsNothing(name, args, c, words) && !showsContents(name, args, c, hasInput(c)), (c) => !readsFile(c));
}

/** What stands in `<(...)` is looked at by itself. */
const readsFile = (command) => command.input.some((w) => !w.given && !w.text.startsWith('<('));

function showsContents(name, args, command, piped) {
  if (readsFile(command)) return true;
  if (name === 'git') {
    const what = args[gitCommandAt(args)];
    return GIT_SHOWS.test(what) || args.some((a) => GIT_SHOWS_TOO.test(a) || (/^(?:log|reflog)$/.test(what) && GIT_LOG_SHOWS.test(a)));
  }
  if (name === 'xargs' || (name === 'find' && args.some((a) => /^-exec/.test(a)))) return args.some((a) => SHOWS.has(a));
  if (!SHOWS.has(name)) return false;
  // `ls | head -5` shows names.
  if (FILTERS[name] === undefined || !piped) return true;
  if (args.some((a) => (name === 'grep' ? /^-[a-zA-Z]*[rRdf]|^--(?:recursive|dereference-recursive|directories|file)/ : /^--files0-from/).test(a))) return true;
  return args.filter((a) => !/^[-+]|^\d+$/.test(a)).length > FILTERS[name];
}

export const NOWHERE = /^(?:\/dev\/null|\$null|nul)$/i;

/** Stricter than isReadOnly: nothing is written, copied or moved either. */
export function onlyLooks(command) {
  const script = asScript(command);
  return everyCommand(script, (name, args) => LOOKS.has(name) && !args.some((a) => STARTS_ANOTHER.test(a))) && writesNothing(script);
}

/** A `>` can also come after `done`, after a bracket or without any command. */
const writesNothing = ({ commands }) => commands.every((c) => c.output.every((w) => NOWHERE.test(w.text)) && [...c.words, ...c.input, ...c.output].every((w) => w.inner.every(writesNothing)));

/** Does this one command only read, so that running something later in the line is no use of what it read? */
export function onlyReads(command) {
  const { words } = withoutKeywords(command);
  const [name = '', ...args] = words.map((w) => w.text);
  if (!command.output.every((w) => NOWHERE.test(w.text)) || command.words.some((w) => w.inner.length > 0)) return false;
  return (LOOKS.has(name.toLowerCase()) && !args.some((a) => STARTS_ANOTHER.test(a))) || (name === 'git' && gitRunsNothing(args) && !args.includes('mv')) || (/^(?:sed|awk|gh)$/.test(name) && runsNothing(name, args, command, words));
}

/** Git's own commands that only show something, or only change what git itself keeps. */
const GIT_LEAVES = /^(?:add|archive|blame|branch|cat-file|check-attr|check-ignore|commit|describe|diff|fetch|for-each-ref|grep|hash-object|log|ls-files|ls-remote|ls-tree|merge-base|push|rev-list|rev-parse|shortlog|show|show-ref|status|tag|update-index|whatchanged)$/;
/** Can this command of git leave the files in the folder as they are? `git rm --cached x` only changes what git remembers. */
export function gitLeavesFiles(verb = '', args = []) {
  // In `restore -s --staged` that is the name of a commit.
  const options = args.slice(0, args.includes('--') ? args.indexOf('--') : args.length).filter((_, i) => !/^(?:-[a-zA-Z]*s|--so[a-z]*)$/.test(args[i - 1]));
  const has = (re) => options.some((a) => re.test(a));
  if (GIT_LEAVES.test(verb)) return true;
  if (verb === 'reset') return !has(/^--(?:h|me|k)/);
  // In `-sS` the S is what comes behind `-s`.
  if (verb === 'restore') return has(/^(?:--staged|-[a-rt-zA-Z]*S[a-zA-Z]*)$/) && !has(/^(?:--(?:w|no-)|-[a-zA-Z]*W)/);
  return verb === 'rm' && has(/^--cached$/) && !has(/^--no-/);
}

/** Does this one command leave every file as it is? */
export function changesNothing(command) {
  const [name = '', ...args] = withoutKeywords(command).words.map((w) => w.text);
  if (/^(?:find|xargs|test|\[\[?|echo|printf|true|false)$/.test(name)) return isHarmless(command) && command.output.every((w) => NOWHERE.test(w.text));
  if (!onlyReads(command)) return false;
  if (name === 'git') return gitLeavesFiles(args[gitCommandAt(args)], args.slice(gitCommandAt(args) + 1));
  if (name === 'sed') return !args.some((a) => /^(?:-[a-zA-Z]*i|--in-place)/.test(a));
  return name !== 'awk' || !args.some((a) => a.includes('>'));
}

// ---------- patient-zero itself ----------

/** `patient-zero@latest`, `p0.cmd` or `.../patient-zero/bin/cli.js`. */
const isOwnName = (word) => /^(?:npm:)?(?:patient-zero|p0)(?:\.(?:cmd|exe|ps1))?(?:@.*)?$/i.test(word.slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1)) || (/bin[\\/]cli(?:\.js)?$/i.test(word) && /(?:^|[\\/])patient-zero[\\/]/i.test(word));
/** The hook itself, in the package or in the plugin. A pattern can stand for the name and the version. No path is longer. */
const isHookScript = (p) => p.length < 4_096 && couldBeHook(p);
/** The folder of that, where code can name it without the way there. */
const HOOK_FOLDER = /(?:^|[\\/])(?:node_modules|cache[\\/][^\\/]+)[\\/]patient-zero(?:[\\/][^\\/]+){0,2}$/i;
/** In a word that only the shell knows the text of. */
const UNKNOWN_WORD = /[$`*?[{(%]|^@/;
/** Options of `node`, `bun` and `deno` with nothing behind them that belongs to them. */
const ALONE_OPTION = /=|^-[ATb-]$|^--(?:watch|test|check|hot|smol|bun|quiet|silent|cpu-prof|heap-prof|prof|transpile-only|esm|swc|files|inspect.*|no-.*|enable-.*|expose.*|allow-.*|trace-.*|throw-.*|pending-.*|abort-.*|preserve-symlinks.*|harmony.*|unstable.*|experimental-(?!loader|config).*)$/;
/** Their code comes from the next word, so no word after it is a script. */
const HAS_CODE = /^(?:-[ep]+|--eval|--print)$/;
/** Start a file with JavaScript. */
const RUNS_JS = /^(?:node|nodejs|bun|deno|tsx|ts-node(?:-esm)?)$/;
/** Words of `find` in front of the first folder: `-L`, `-D tree`, `-O3`, `--` and, on a Mac, `-f x`. */
export const BEFORE_START = /^-(?:-|[DEHLPXdfsx]+|O\d)$/;

/** What `node` and the like may start: the first word that is no option. If that can belong to the option before it, the next one as well. */
function scriptsOf(words) {
  const out = [];
  for (let i = 1; i < words.length && !HAS_CODE.test(words[i].text); i += 1) {
    const { text } = words[i];
    // The script comes in, and what follows is for that.
    if (text === '-') break;
    if (text.startsWith('-') || text === 'run') continue;
    out.push(i);
    const before = words[i - 1].text;
    if (!before.startsWith('-') || ALONE_OPTION.test(before)) break;
  }
  return out;
}

/** What another program puts there: `{}`, `$1`, `$@` and `$_`. */
const PUT_IN = /^(?:\{\}|\$\{?[@*\d_]\}?|\$\(\))$/;
/** Everything in a word that only the shell knows the text of. */
const NOT_WRITTEN = /\$\{[^{}]*\}|\$\(\)|\$[\w@*]+|`[^`]*`|\{\}/g;
const nameIn = (text) => /^\$\{?[!#]?(\w+)/.exec(text)?.[1];
/** `$x.FullName` in PowerShell. */
const PROPERTY = /^\.(?:fullname|path|name|definition|source)\b/i;
const CHECKS_ONLY = /^(?:-c|--check)$/;
const SAYS_ONLY = /^(?:-v|--version|-h|--help)$/;
/** What these print can come from anywhere in the line. Of any other program it comes from its words, from what it gets and from the files it names. */
const TELLS_ALL = /^(?:eval|source|\.|iex|invoke-expression|icm|invoke-command|pbpaste|xclip|xsel|wl-paste|get-clipboard|gcb|(?:print)?env|set|declare|fc|history|receive-job)$/;
/** `$NODE x.js` starts JavaScript when the variable comes from `which node` or `nvm which 22`. */
const FINDS_JS = /^(?:node|nodejs|bun|deno|tsx|ts-node(?:-esm)?|nvm|fnm|volta|asdf|mise)$/;
/** From one variable or command to the next. Nobody writes more. */
const MAX_STEPS = 60;
/** Options of `grep` and `rg` with a value in the next word: names, and others. */
const GREP_NAMES = /^(?:-[a-zA-Z]*g|--(?:include|glob|iglob))$/;
const GREP_VALUES = /^(?:-[a-zA-Z]*[mABCdDef]|--(?:max-count|after-context|before-context|context|exclude|exclude-dir|exclude-from|regexp|file|type|type-not|max-depth|threads|sort|sortr|color|colour|binary-files|devices|directories)|-[tTjM])$/;
const isFound = (w) => /^-(?:exec|ok)(?:dir)?$|^-[xX]$|^--exec(?:-batch)?$/.test(w.text);

/** The word that `xargs -I{}` puts the names in for. */
function markOf(c) {
  const texts = c.words.map((w) => w.text);
  const at = texts.findLastIndex((t) => fileName(t) === 'xargs');
  if (at === -1) return undefined;
  return texts.slice(at).map((t, n, xs) => (/^-[IJ]$/.test(t) ? xs[n + 1] : /^(?:-[IiJ]|--replace=)(.+)$/.exec(t)?.[1])).find(Boolean);
}

/** Does `node` start this word, as in `find -exec node {}`? One behind the script is only an argument. */
function startsWord(words, isIt) {
  if (!RUNS_JS.test(programName(words[0]?.text ?? ''))) return isIt(words[0]?.text ?? '');
  const scripts = scriptsOf(words);
  return !words.slice(1, scripts[0]).some((w) => CHECKS_ONLY.test(w.text)) && scripts.some((n) => isIt(words[n].text));
}

/** Does this program look through folders? Then this is where it starts and what the names have to fit, for `listsHook`. */
function searchOf(program, words) {
  const texts = words.slice(1).map((w) => w.text);
  const has = (re) => texts.some((t) => re.test(t));
  const isPowerShell = /^(?:get-childitem|gci)$/.test(program) || (/^(?:ls|dir)$/.test(program) && has(/^-(?:rec\w*|fi\w*|inc\w*|name|path|lit\w*|force)$/i));
  const looks = isPowerShell ? has(/^-r/i) : /^(?:fd|fdfind)$/.test(program) || (/^(?:ls|dir)$/.test(program) && has(/^-[a-zA-Z]*R|^--recursive$/)) || (/^[ef]?grep$/.test(program) && has(/^-[a-zA-Z]*[rR]|^--(?:deref\w*-)?recursive$/)) || (/^(?:rg|ag|tree|du)$/.test(program) && has(/^(?:-[a-zA-Z]*[lgfa][a-zA-Z]*|--files.*)$/));
  if (!looks) return null;
  const own = words.slice(1).map(asPath);
  if (/^fd/.test(program)) {
    const { patterns, folders, endings, hidden } = readFd(own);
    return { folders, asks: [patterns ?? [], endings.map((e) => `*.${e.replace(/^\./, '')}`)], hidden };
  }
  const hidden = !/^(?:rg|ag|tree)$/.test(program) || has(/^(?:-[a-zA-Z]*[Hua.][a-zA-Z]*|--(?:hidden|unrestricted|no-ignore.*))$/);
  const greps = /grep$|^[ra]g$/.test(program);
  // What `grep` looks for says nothing about the name of the file.
  let isText = greps && !(program === 'ag' && has(/^-[a-zA-Z]*g$/)) && !has(/^(?:--files|-[a-zA-Z]*[ef]|--(?:regexp|file)(?:=.*)?)$/);
  const [folders, asks] = [[], []];
  for (const [i, text] of texts.entries()) {
    const before = texts[i - 1] ?? '';
    const name = greps ? /^--(?:include|i?glob)=(.*)$/s.exec(text)?.[1] ?? (GREP_NAMES.test(before) ? text : undefined) : isPowerShell && /^-(?:fi|inc)/i.test(before) ? text : undefined;
    if (name !== undefined) asks.push(...(name.startsWith('!') ? [] : [name]));
    else if (text.startsWith('-') || /^\d+$/.test(text) || (greps ? GREP_VALUES.test(before) : isPowerShell && /^-(?:e|dep|att)/i.test(before))) continue;
    else if (isText) isText = false;
    // The second word of `Get-ChildItem` is a pattern for the name.
    else if (isPowerShell && folders.length > 0 && !/[/~$]/.test(text)) asks.push(text);
    else folders.push(own[i]);
  }
  return { folders, asks: [asks], hidden };
}

/** How many commands get what this one prints, one after the other. */
function pipeLength(all, i) {
  let n = 0;
  while (/^\|&?$/.test(all[i + n].command.op) && i + n + 1 < all.length) n += 1;
  return n;
}

/** Does it name no file, as `cat` in `x | (y=$(cat))`? Then it reads what comes in. */
function readsInput(c) {
  const [first = '', ...args] = startedBy(c).map((w) => w.text);
  if (c.words.some((w) => fileName(w.text) === 'xargs')) return true;
  if (/^(?:perl|python[\d.]*|ruby|node|bun|deno|php)$/.test(first)) return args.some((t) => READS_STDIN.test(t));
  const names = args.filter((t) => !/^[-+]|^\d+$/.test(t)).length;
  return /^(?:cat|head|tail|tac|sort|uniq|tee|rev|nl|paste|column|fold|fmt)$/.test(first) ? names === 0 : /^(?:sed|g?awk|[ef]?grep|jq)$/.test(first) ? names < 2 : /^(?:tr|cut)$/.test(first);
}
/** Code, or `perl -ne`, that takes what comes in. */
const READS_STDIN = /stdin|<>|<STDIN>|\binput\(|readFileSync\(0|\bgets\b|^-[lap]*n[lape]*$|^-[ln]*p[lne]*$/i;
const IS_STDIN = /^\/dev\/(?:stdin|fd\/0)$|^\/proc\/self\/fd\/0$/;
/** Code that starts or loads what is put there. */
const LOADS = /\b(?:import|require|fork|spawn\w*|exec\w*|eval|from)\b[^;\n]{0,1000}(?:\$[({\w]|`)/;
/** `F=x` with nothing behind it, so that it is for the whole line. */
const isAssignment = (text) => /^\$?\w+=/.test(text);

/** Tells which words start JavaScript, also behind `NODE=$(which node)`. */
function startsJs(all) {
  const isNamed = (words) => words.some((w) => FINDS_JS.test(programName(w.text)) || w.inner.some((s) => s.commands.some((c) => isNamed(c.words))));
  const names = new Set();
  for (const [i, { command: c }] of all.entries()) {
    for (const w of c.words) {
      const [, name, value] = /^\$?(\w+)=(.*)$/s.exec(w.text) ?? [];
      // `$n = (Get-Command node).Source` was written as `n=_` and then the command.
      if (name && isNamed([{ ...w, text: value }, ...(value === '_' ? all.slice(i + 1, i + 3).flatMap((x) => x.command.words) : [])])) names.add(name);
    }
  }
  return ([first]) => Boolean(first) && (RUNS_JS.test(programName(first.text)) || (/^[$`]/.test(first.text) && (names.has(nameIn(first.text)) || isNamed([first]))));
}

/**
 * Does a command here look up where the script behind the hooks is, and is something started here of which only the shell
 * knows the name? Each name is followed back to the commands that it can come from. When that is not possible, all that
 * does not just go to the screen counts.
 */
function startsFoundHook(all, values, isJs) {
  const go = leadsTo(values);
  const known = new Map(all.map(({ command, folders }, i) => [command, { folders, i }]));
  const inFolders = (text, folders) => fillIn(text, values).flatMap((t) => [t, ...folders.flatMap((from) => go(from, t))]);
  const flow = outputFlow(all, (text) => fillIn(text, values));

  /** Variables that get what a command prints, with the words or commands that each gets it from. */
  const filled = new Map();
  /** The same for text that is all written there. It only matters because it takes the place of what the variable had before. */
  const written = new Map();
  let here = 0;
  const put = (to, name, from, isPlain) => to.set(name, [...(to.get(name) ?? []), { i: here, from, isPlain, isOpen: to === filled }]);
  /** @param {boolean} [isPlain] it always gets that, and has nothing left of what it had */
  const fill = (name, from, isPlain = false) => put(filled, name, from, isPlain);
  /** `$x = command` of PowerShell was written as `x=_` and then the command. A block can print anything that is in it. */
  const nextTo = (i) => {
    const next = all[i + 1]?.command;
    const end0 = endOfIf(all, i);
    if (end0 !== -1) return { commands: all.slice(i + 1, end0).map((x) => x.command) };
    if (!next || (next.words.length === 0 ? next.op !== '(' : /^(?:if|for|foreach|while|do|switch|try)$/i.test(next.words[0].text))) return null;
    const own = next.words.length === 0 ? flow.inBrackets(i + 1) : [];
    let end = i + 1 + (own.length > 0 ? own.length + 1 : 0);
    const out = [...own];
    for (; end < all.length; end += 1) {
      out.push(all[end].command);
      if (!/^\|&?$/.test(all[end].command.op)) break;
    }
    return { commands: out };
  };
  for (const [i, { command: c }] of all.entries()) {
    const texts = c.words.map((w) => w.text);
    here = i;
    const isOpen = (w) => w.inner.length > 0 || /[$`]/.test(w.text);
    const own = withoutKeywords(c).words.map((w) => w.text);
    const isPlain = own.every((t, n) => isAssignment(t) || (n === 0 && /^(?:export|local|declare|typeset|readonly)$/.test(t)));
    for (const [n, w] of c.words.entries()) {
      const [, name, value] = /^\$?(\w+)(?:\[[^\]]*\])?\+?=(.*)$/s.exec(w.text) ?? [];
      // `x=(a b)`
      if (name && value === '' && c.op === '(' && n === c.words.length - 1) fill(name, { commands: flow.inBrackets(i) }, isPlain && isAssignment(w.text));
      else if (name && value === '_') fill(name, nextTo(i), isPlain && isAssignment(w.text));
      else if (name && (value === '' || isOpen(w))) fill(name, { words: [w] }, isPlain && isAssignment(w.text));
      else if (name && isPlain && isAssignment(w.text)) put(written, name, {}, true);
      // `${x:=$(command)}`
      for (const [, other] of w.inner.length > 0 ? w.text.matchAll(/\$\{(\w+):?=/g) : []) fill(other, { words: [w] });
    }
    // `$x = command` and `[string]$x = command`, where the parser left it as it is
    const set = texts.slice(0, 6).indexOf('=');
    const names = (set > 0 ? texts.slice(0, set) : texts[1] === 'in' ? texts.slice(0, 1) : []).flatMap((t) => [...t.matchAll(/\$\{?(\w+)/g)].map((m) => m[1]));
    for (const name of names) fill(name, texts.length === 2 && c.op === '(' ? { commands: flow.inBrackets(i) } : { commands: [c, ...all.slice(i + 1, i + 1 + pipeLength(all, i)).map((x) => x.command)] });
    // `gci -OutVariable x`, `gci | Tee-Object -Variable x` and `gci | Set-Variable x`
    for (const [n, t] of texts.entries()) if (/^-(?:ov|outvariable|pv|pipelinevariable|variable)$/i.test(t) && texts[n + 1]) fill(texts[n + 1].replace(/^\+/, ''), { commands: [c] });
    if (/^(?:set-variable|sv)$/i.test(texts[0])) for (const t of texts.slice(1)) if (/^\w+$/.test(t)) fill(t, { words: c.words.slice(1), ...flow.input(i) });
    const at = texts.slice(0, 3).findIndex((t) => /^(?:for|foreach|select|read|mapfile|readarray)$/.test(t));
    // A loop of PowerShell has `_` there, and the command in brackets behind it.
    if (/^for|^select/.test(texts[at])) {
      const from = texts.includes('_') ? nextTo(i) : texts[at + 2] === 'in' ? { words: c.words.slice(at + 3) } : null;
      if (!/^for/.test(texts[at]) && texts[at + 2] !== 'in') continue;
      if (!from?.words || from.words.some(isOpen)) fill(texts[at + 1], from, true);
      else put(written, texts[at + 1], {}, true);
    } else if (at !== -1) for (const t of [...texts.slice(at + 1), 'REPLY', 'MAPFILE']) if (/^\w+$/.test(t)) fill(t, flow.input(i));
  }

  /** Does this say what the variable is itself, as in `F=$(basename $F)`? */
  const usesName = (name, { words = [], commands = [] }) => words.some((w) => new RegExp(`\\$\\{?[!#]?${name}\\b`).test(w.text) || w.inner.some((x) => usesName(name, x))) || commands.some((c) => usesName(name, c) || usesName(name, { words: c.input }));
  /** What a variable can have been given by the time that `at` runs. */
  const fillsAt = (name, at) => {
    const isNew = (x) => x.isPlain && Boolean(x.from) && !usesName(name, x.from);
    return flow.inUse([...filled.get(name), ...(written.get(name) ?? [])], at, isNew).filter((x) => x.isOpen);
  };

  const origins = new Map();
  /** Where a variable gets its text from. One that takes part in its own making over others is not followed. */
  const originOfName = (name, level, at) => {
    const fills = fillsAt(name, at);
    const key = `${name} ${fills.map((x) => x.i)}`;
    if (!origins.has(key)) {
      origins.set(key, null);
      const from = fills.map((x) => x.from && originOf(x.from, x.i, level + 1, name));
      if (!from.includes(null)) origins.set(key, new Set(from.flatMap((x) => [...x])));
    }
    return origins.get(key);
  };
  /** What `xargs` or `find -exec` puts into the code of a shell. */
  const marks = all.some(({ command: c }) => c.words.some((w) => SHELL.test(fileName(w.text)))) ? all.flatMap(({ command: c }) => (c.words.some(isFound) ? ['{}'] : [markOf(c)])).filter(Boolean) : [];
  /**
   * The commands that this text can come from, or null when that takes more than a look at them.
   * @param {{ words?: Word[], commands?: Command[], input?: Word[], isGiven?: boolean }} from `isGiven` for the words of `xargs` itself
   * @param {number} [here] the command that uses it
   */
  const originOf = ({ words = [], commands = [], input = [], isGiven = false }, here, level = 0, self = '', seen = new Set()) => {
    const out = new Set();
    const add = (from) => {
      for (const c of from ?? []) out.add(c);
      return Boolean(from);
    };
    if (level > MAX_STEPS) return null;
    const files = [];
    for (const w of [...words, ...input]) {
      for (const c of flow.inFile(w.text, here)) files.push(c);
      if (IS_STDIN.test(w.text) || (!isGiven && marks.some((mark) => w.text.includes(mark)))) return null;
      if (w.quotes && !w.fills && w.inner.length === 0) continue;
      if ([...w.text.matchAll(NOT_WRITTEN)].some(([x]) => PUT_IN.test(x) && x !== '$()' && x !== '{}') || (w.inner.length === 0 && /`|\$\(/.test(w.text))) return null;
      if (!w.inner.every((x) => add(originOf({ commands: x.commands }, here, level + 1, self, seen)))) return null;
      const names = new Set([...w.text.matchAll(/\$\{?[!#]?(\w+)/g)].map((m) => m[1]).filter((name) => name !== self && filled.has(name)));
      if (![...names].every((name) => add(originOfName(name, level, here)))) return null;
    }
    for (const c of [...commands, ...files]) {
      if (seen.has(c)) continue;
      seen.add(c);
      flow.use(20);
      const program = programName(startedBy(c)[0]?.text ?? '');
      const at = known.get(c)?.i;
      if (at === undefined || TELLS_ALL.test(program) || SHELL.test(program) || /^[$`]/.test(program) || flow.functions.has(program)) return null;
      // Of what it counts, only a number is left.
      const from = flow.counts(at) ? { commands: [] } : (flow.input(at) ?? {});
      // `$(cat)` gets what the command around it gets.
      if (!from.commands && !from.input && readsInput(c)) return null;
      const isGiven = c.words.some((w) => isFound(w) || fileName(w.text) === 'xargs');
      const own = c.op === '(' ? flow.inBrackets(at) : [];
      if (!add(originOf({ words: c.words, isGiven, commands: [...(from.commands ?? []), ...own], input: [...c.input, ...(from.input ?? [])] }, all[at].inner ? here : at, level + 1, self, seen))) return null;
      out.add(c);
    }
    return out;
  };

  /** What the rest of the line can get in a way that nobody can follow here. */
  let others = null;
  const feeds = () => {
    if (others) return others;
    others = new Set();
    for (const [i, { command: c }] of all.entries()) {
      const isLine = flow.goesTo(i) === 'line' || (c.words.some(isFound) && c.words.some((w) => SHELL.test(w.text)));
      if (isLine) others.add(c);
      // What is in a file that is read, and what a function is given.
      const from = isLine ? { commands: [c] } : flow.functions.has(programName(startedBy(c)[0]?.text ?? '')) ? { words: c.words, ...flow.input(i) } : {};
      for (const other of originOf(from, i) ?? []) others.add(other);
    }
    return others;
  };

  /** What stands behind the part that only the shell knows, or null when all of it is written there. */
  const restOf = (text) => {
    const open = [...text.matchAll(NOT_WRITTEN)];
    if (open[0]?.index !== 0 || !open.some(([x]) => PUT_IN.test(x) || filled.has(nameIn(x)))) return null;
    return text.slice(open.at(-1).index + open.at(-1)[0].length).replace(PROPERTY, '');
  };
  /** The same for the folders that a `cd` leads to. */
  const moves = all.flatMap(({ command: c }, i) => {
    const { words } = withoutKeywords(c);
    return CHANGES_FOLDER.test(words[0]?.text ?? '') ? words.slice(1).map((w) => [restOf(asPath(w))?.replace(/\/$/, ''), { words: [w] }, i]).filter(([rest]) => rest !== undefined) : [];
  });
  /** What stands behind such a part in something that is started, each with the commands that the part can come from. */
  const starts = new Map();
  const made = new Map();
  const start = (rest, from, here) => {
    if (rest !== '' && !['guard.js', 'guard'].some((name) => couldBeCalled(fileName(rest), name))) return;
    if (!starts.has(rest)) starts.set(rest, new Set());
    if (from && !made.has(from)) made.set(from, originOf(from, here));
    for (const c of made.get(from) ?? feeds()) {
      flow.use();
      starts.get(rest).add(c);
    }
    // In a `switch` of PowerShell, it is something else.
    if (from?.isOpen) for (const c of feeds()) starts.get(rest).add(c);
  };
  /** Does it print names, or text of its own? That is no script, whatever the names are of. */
  const printsNames = (c) => {
    const own = startedBy(c);
    const program = programName(own[0]?.text ?? '');
    if (c.words.some((w) => fileName(w.text) === 'xargs') || c.input.some((w) => !w.given) || [...c.words, ...c.input].some((w) => LOADS.test(w.text))) return false;
    if (/^(?:find|fd|fdfind)$/.test(program)) return !own.some(isFound);
    return own.length === 0 || /^(?:ls|tree|du|dir|gci|get-childitem|echo|printf|write-output|wc|:|basename|dirname|realpath|jq)$/.test(program) || (/^rg$|^[ef]?grep$/.test(program) && own.some((w) => /^-[a-zA-Z]*[lLc]|^--(?:files|count)/.test(w.text))) || readsInput(c);
  };
  /** Can what is in a file, or comes in, be a script that was looked up? */
  const isCode = (from, here) => {
    const origin = from && originOf(from, here);
    return !origin || ![...origin].every(printsNames);
  };
  /** `$_` is what comes through the pipe in PowerShell, and the last word before in Bash. */
  const lastOf = (i) => {
    for (let n = i - 1; n >= 0 && all[n + 1].last; n -= 1) if (/^(?:%|foreach-object)$/i.test(all[n].command.words[0]?.text ?? '')) return { commands: flow.before(n) };
    return all[i].last ? { commands: [all[i].last], isOpen: true } : null;
  };
  for (const [i, { command: c }] of all.entries()) {
    const started = startedBy(c);
    const own = c.words.slice(0, c.words.length - started.length).map((w) => w.text);
    const at = own.findLastIndex((t) => fileName(t) === 'xargs');
    // In `xargs -I% sh -c 'node %'` it stands for the same.
    const mark = markOf(c) ?? (all[i].inner ? marks.find((x) => x !== '{}') : undefined);
    const scripts = isJs(started) ? scriptsOf(started) : [0];
    if (started.length === 0 || (isJs(started) && started.slice(1, scripts[0]).some((w) => CHECKS_ONLY.test(w.text)))) continue;
    const file = own.findIndex((t, n) => n > at && at !== -1 && /^(?:-a|--arg-file)$/.test(own[n - 1]));
    const given = file === -1 ? flow.input(i) : { words: [c.words[file]] };
    // `node (x)` in PowerShell, `xargs node`, and `cat x | node`
    if (scripts.length === 0 && c.op === '(') start('', { commands: flow.inBrackets(i) }, i);
    else if (scripts.length === 0 && (at !== -1 || given) && !started.some((w) => HAS_CODE.test(w.text) || SAYS_ONLY.test(w.text)) && (at !== -1 || given.input?.some((w) => !w.given) || isCode(given, i))) start('', given, i);
    // `deno run x` reads like `npx x`.
    const isScript = isJs(started) || own.some((t) => programName(t) === 'deno');
    for (const n of scripts) {
      const text = mark ? asPath(started[n]).replaceAll(mark, '{}') : asPath(started[n]);
      const rest = restOf(text);
      // A copy of it
      const from = { words: [started[n]], isGiven: at !== -1 };
      if (rest === null && isScript && flow.inFile(text, i).length > 0 && isCode(from, i)) start('', from, i);
      if (rest !== null) start(rest, /^\{\}/.test(text) ? (at === -1 ? null : given) : /^\$_/.test(text) ? (c.words.some((w) => /^(?:%|foreach-object)$/i.test(w.text)) ? flow.input(i) : lastOf(i)) : from, i);
      else if (isScript && !ABSOLUTE.test(text)) for (const [front, to, n] of moves) start(`${front}/${text}`, to, n);
    }
  }

  const search = (words, folders, prints, near) => {
    const texts = words.map((w) => w.text);
    const start = texts.findIndex((t, i) => i > 0 && !BEFORE_START.test(t) && texts[i - 1] !== '-D');
    const first = texts.findIndex((t, i) => i >= start && start > 0 && /^(?:[-!]|\\?\()/.test(t));
    const from = start === -1 ? [] : words.slice(start, first === -1 ? words.length : first).map(asPath);
    const finds = readFind(first === -1 ? [] : words.slice(first), (program, deletes) => !deletes && startsWord(startedBy({ words: program, input: [], output: [], op: '' }), (t) => t === '{}'), prints);
    return (from.length > 0 ? from : ['.']).some((f) => fillIn(f, values).some((t) => findsHook(t, folders.flatMap((x) => go(x, t)), finds, near)));
  };
  /** Does this command print where the script is? With `rest` behind it, that can be the folder. */
  const shows = (c, rest, folders = known.get(c)?.folders ?? []) => {
    let words = startedBy(c);
    const at = words.slice(0, 6).findIndex((w) => /^(?:=|in)$/.test(w.text));
    if (at !== -1) words = words.slice(at + 1);
    const program = programName(words[0]?.text ?? '');
    const near = rest !== '';
    if (program === 'find') return search(words, folders, true, near);
    const looks = searchOf(program, words);
    if (looks) return listsHook(looks.folders, looks.asks, (t) => inFolders(t, folders), { hidden: looks.hidden, near });
    if (program === 'locate') return words.some((w) => /patient-zero|\.claude/i.test(w.text));
    if (near && words.some((w) => /installed_plugins\.json$/i.test(w.text))) return true;
    // Without `-d`, these print what is in the folder.
    const inside = near && /^(?:ls|dir|gci|get-childitem)$/.test(program);
    return words.some((w) => [asPath(w), ...(near ? [asPath(w) + rest] : []), ...(inside ? [`${asPath(w)}/*${rest}`] : [])].some((t) => inFolders(t, folders).some(isHookScript)));
  };
  if ([...starts].some(([rest, from]) => [...from].some((c) => shows(c, rest)))) return true;

  // `find -exec node {}` and `fd -x node`
  return all.some(({ command: c, folders }) => {
    const started = startedBy(c);
    const at = started.findIndex(isFound);
    if (at === -1) return false;
    const program = programName(started[0].text);
    if (program === 'find') return search(started, folders, false, false);
    if (!/^(?:fd|fdfind)$/.test(program)) return false;
    const run = started.slice(at + 1);
    const isAlone = RUNS_JS.test(programName(run[0]?.text ?? '')) && scriptsOf(run).length === 0 && !run.some((w) => CHECKS_ONLY.test(w.text) || HAS_CODE.test(w.text));
    return (isAlone || startsWord(run, (t) => t === '{}')) && shows({ ...c, words: started.slice(0, at) }, '', folders);
  });
}

/** The commands that only show a file to whoever reads what the line prints, so that nothing else in it gets that. */
export function onlyShown(command) {
  const all = walk(command, '', () => []);
  // `cat x > /dev/null; node $_`, and `exec > x` for all that comes after it
  if (all.some(({ command: c }) => c.words.some((w) => /\$(?:_|\{_\})/.test(w.text)) || (c.words[0]?.text === 'exec' && c.output.length > 0))) return new Set();
  const flow = outputFlow(all);
  return new Set(all.filter(({ command: c }, i) => LOOKS.has(withoutKeywords(c).words[0]?.text.toLowerCase()) && flow.goesTo(i) === 'screen').map((x) => x.command));
}

/**
 * The patient-zero commands this would run, such as `approve`, whatever starts patient-zero. It is `?` when only the
 * shell knows which one: `patient-zero $c`, `patient-zero $(...)` or `xargs patient-zero`.
 */
export function guardCommands(command, cwd = '') {
  const out = [];
  const values = variablesIn(command);
  const go = leadsTo(values);
  const all = walk(command, cwd.replace(/\\/g, '/'), go);
  const isJs = startsJs(all);
  all.forEach(({ command: c, folders, before }, i) => {
    const words = wordsOf(c);
    if (LOOKS.has(words[0]?.toLowerCase())) return;
    let next;
    for (const text of words.reverse()) {
      if (next && isOwnName(text)) out.push(next);
      if (!text.startsWith('-')) next = text;
    }
    const isOwn = (w) => fillIn(w.path, values).some((t) => isOwnName(t) || (/cli(?:\.js)?$/i.test(t) && folders.some((from) => go(from, t).some(isOwnName)))) || w.inner.some((s) => s.commands.some((x) => x.words.some((y) => isOwnName(y.text))));
    const started = startedBy(c);
    const scripts = isJs(started) ? scriptsOf(started) : started.length > 0 ? [0] : [];
    if (scripts.some((n) => fillIn(started[n].path, values).some((t) => /guard(?:\.js)?$|[*?[{]/i.test(t) && [t, ...folders.flatMap((from) => go(from, t))].some(isHookScript)))) out.push('guard');
    if (/^(?:node|bun|deno|python[\d.]*|py)$/.test(programName(started[0]?.text ?? '')) && folders.some((f) => HOOK_FOLDER.test(f)) && [...started, ...c.input.filter((w) => w.given)].map((w) => w.text).concat(printed(before)).some((t) => /[(\s]/.test(t) && /\bguard(?:\.js)?\b|\bapprovals\b/.test(t))) out.push('guard');
    const at = scripts.find((n) => isOwn(started[n])) ?? -1;
    // `& (gcm patient-zero) approve x`
    const byBrackets = all[i - 2]?.command.words[0]?.text === '.run' && all[i - 1].command.op === ')' && all[i - 1].command.words.some(isOwn);
    if (at === -1 && !byBrackets) return;
    const [sub] = (byBrackets ? c.words : started.slice(at + 1)).filter((w) => w.text !== '--');
    // With an option in front, patient-zero scans, whatever comes after it.
    if (sub) out.push(...fillIn(asPath(sub), values).map((t) => t.trim().split(/\s/)[0]).map((t) => (t === '' || UNKNOWN_WORD.test(t) ? '?' : t)));
    else if (c.op === '(' || c.words.some((w) => fileName(w.text) === 'xargs')) out.push('?');
  });
  return !out.includes('guard') && startsFoundHook(all, values, isJs) ? [...out, 'guard'] : out;
}

/**
 * Is this patient-zero's own `check`, which changes nothing? Any program can be given these words, so only the one that
 * starts counts.
 */
export function onlyChecks(command) {
  const [first = '', second = '', third] = startedBy(command).map((w) => w.text);
  return (/^(?:patient-zero|p0)(?:@[\w.-]+)?$/.test(first) && second === 'check') || (programName(first) === 'node' && isOwnName(second) && third === 'check');
}

/** Where a `cd` leads, for `walk`, with the variables of the command filled in. */
const leadsTo = (values, enough = counter()) => (from, to) => fillIn(to, values).map((t) => {
  const all = ABSOLUTE.test(t) ? t : `${from}/${t}`;
  enough(1 + all.length / 100);
  return all === t ? t : posix.normalize(all);
});

/** Options of Claude Code that are followed by one or more paths. */
const CLAUDE_PATHS = /^--(?:add-dir|mcp-config|plugin-dir|settings|system-prompt-file|append-system-prompt-file|debug-file)$/;
/** The name of a skill or command as it is typed, and no path. */
const TYPED = /^\s*\/[a-z][\w:-]*(?=\s|$)/i;

/** Does this start another Claude and type a skill or command into it? Its own prompt is then all there is to see. */
export function typesIntoClaude(command) {
  const values = variablesIn(command);
  return walk(command, '', () => []).some(({ command: c, before }) => {
    const [first, ...words] = startedBy(c).map((w) => w.text);
    if (!/^claude(?:-code)?$/.test(programName(first ?? '')) || !words.some((w) => /^(?:-[a-z]*p[a-z]*|--print)$/.test(w))) return false;
    const prompts = [...printed(before), ...c.input.filter((w) => w.given).map((w) => w.text)];
    let inPaths = false;
    for (const word of words) {
      if (word.startsWith('-')) inPaths = CLAUDE_PATHS.test(word);
      else if (!inPaths) prompts.push(...fillIn(word, values));
    }
    return prompts.some((p) => TYPED.test(p));
  });
}

// ---------- installs ----------

/** Arguments after position `at`, without options and the values of those that `takes` matches. */
function positionals(words, at, takes = VALUE_FLAGS) {
  const out = [];
  for (; at < words.length; at += 1) {
    const word = words[at];
    if (word === '--') continue;
    if (takes.test(word)) at += 1;
    else if (!word.startsWith('-')) out.push(word);
  }
  return out;
}

/** The variables in `-e A=1 B=2 --env=C=3`, in front of the command. */
function envOptions(words) {
  const env = {};
  let isEnv = false;
  for (const word of words.slice(0, words.includes('--') ? words.indexOf('--') : undefined)) {
    const inline = /^(?:--env=|-e)(?=\w+=)/.exec(word)?.[0] ?? '';
    const [, name, value] = (isEnv || inline ? ASSIGNS.exec(word.slice(inline.length)) : null) ?? [];
    if (name) env[name] = value;
    isEnv = /^(?:-e|--env)$/.test(word) || (isEnv && Boolean(name));
  }
  return env;
}

/** The value of an option after position `at`, written as `--ref x`, `--ref=x`, `-b x` or `-bx`. */
function optionValue(words, at, names) {
  for (; at < words.length; at += 1) {
    const word = words[at];
    if (names.includes(word)) return words[at + 1];
    const name = names.find((n) => word.startsWith(n.startsWith('--') ? `${n}=` : n));
    if (name) return word.slice(name.length).replace(/^=/, '');
  }
  return undefined;
}

/** Every value given to an option, as `--name value` or `--name=value`. */
function optionValues(words, at, name) {
  const out = [];
  for (; at < words.length; at += 1) {
    if (words[at] === name && words[at + 1]) out.push(words[at + 1]);
    else if (words[at].startsWith(`${name}=`)) out.push(words[at].slice(name.length + 1));
  }
  return out;
}

const CLONE_VALUES = /^(?:-[bocuj]|--(?:branch|depth|origin|config|upload-pack|reference|reference-if-able|template|filter|jobs|shallow-since|shallow-exclude|separate-git-dir|revision|server-option|bundle-uri))$/;

/**
 * What `git clone` or `gh repo clone` downloads, or null for another command.
 * @param {string[]} words from `git` or `gh` on
 * @returns {{ url: string, to: string, ref?: string }|null} `to` is the folder it makes
 */
export function clonedBy(words) {
  let at = 1;
  let dir = '';
  if (programName(words[0]) === 'gh') {
    if (words[1] !== 'repo') return null;
    at = 2;
  } else {
    for (; words[at]?.startsWith('-'); at += 1) {
      if (words[at] === '-C') dir = `${words[(at += 1)]}/`;
      else if (/^(?:-c|--git-dir|--work-tree|--namespace)$/.test(words[at])) at += 1;
    }
  }
  if (words[at] !== 'clone') return null;
  const [url, to = url?.replace(/[\\/]+$/, '').replace(/^.*[\\/:]/, '').replace(/\.git$/, '')] = positionals(words, at + 1, CLONE_VALUES);
  if (!url) return null;
  return { url, to: ABSOLUTE.test(to) ? to : dir + to, ref: optionValue(words, at + 1, ['-b', '--branch', '--revision']) };
}
export const ABSOLUTE = /^(?:[\\/~$]|[A-Za-z]:)/;

/** Can start `skills add`, wherever they stand in a command such as `docker run node npx skills add x`. */
const RUNS_SKILLS = /^(?:npx|bunx|pnpx|npm|pnpm|yarn|bun|deno|corepack|node)$/;

/** Sources named in `skills add|install|use <source>` commands, whatever runner starts them. */
export const skillInstallSources = (command) => asScript(command).commands.flatMap(sourcesIn);

function sourcesIn(command) {
  if (onlyMentions(command)) return [];
  const all = withoutWrapper(command).words;
  const words = all.map((w) => w.text);
  const sources = [];
  for (let from = 0; from < words.length; from += 1) {
    const runner = programName(words[from]);
    if (from > 0 && !RUNS_SKILLS.test(runner)) continue;
    // `skills`, `skills@latest`, `/usr/bin/skills`, `add-skill`, `openskills`
    let i = runner === 'node' ? from + 1 : afterRunner(all, from);
    // These also start a program of the project by its name alone.
    if (i === from && /^(?:pnpm|yarn|bun)$/.test(runner)) {
      i = afterOptions(all, from + 1);
      if (words[i] === 'run') i += 1;
    }
    const m = /^(?:.*\/|npm:)?(skills|openskills|add-skill)(?:@[\w.^~-]+)?$/.exec(words[i]);
    if (!m) continue;
    let at = i + 1;
    if (m[1] !== 'add-skill') {
      while (words[at]?.startsWith('-')) at += 1;
      if (!/^(?:add|a|install|i|use)$/.test(words[at] ?? '')) continue;
      // `--list` only shows what is there. Behind `npm exec` without a `--` it is an option of npm itself. In `find -exec`
      // and the like it can be one of the program in front, those of `Start-Process` can stand anywhere, and `xargs -I --list` puts something else there.
      const runners = words.slice(from, i);
      const given = words.slice(at, words.includes('--', at) ? words.indexOf('--', at) : undefined);
      const direct = from === 0 && !command.words.some((w) => /^(?:start|start-process|saps|xargs)$/i.test(fileName(w.text)));
      if (m[1] === 'skills' && words[at] !== 'use' && direct && given.some((w) => /^(?:-l|--list)$/.test(w)) && (runners.includes('--') || !runners.some((w) => programName(w) === 'npm'))) break;
      at += 1;
    }
    for (; at < words.length; at += 1) {
      const word = words[at];
      if (/^(?:-s|--skill|-a|--agent)$/.test(word)) {
        while (words[at + 1] && !words[at + 1].startsWith('-')) at += 1;
      } else if (!word.startsWith('-')) {
        sources.push(word);
      }
    }
    if (sources.length === 0 && command.words.some((w) => fileName(w.text) === 'xargs')) sources.push('{}');
    // The rest of this command was read just now.
    break;
  }
  return sources;
}

/** Options of Codex with a value. They can come before a subcommand as well as after it. */
const CODEX_VALUE = /^(?:-[acCimps]|--(?:add-dir|ask-for-approval|cd|config|disable|enable|image|local-provider|marketplace|model|profile|ref|remote|remote-auth-token-env|sandbox|sparse))$/;
/**
 * The script behind Codex's own $skill-installer. It takes the source as an option, not an argument:
 * https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/skills/src/assets/samples/skill-installer/scripts/install-skill-from-github.py
 */
const CODEX_INSTALLER = 'install-skill-from-github.py';
const INSTALLERS = /^(?:gh|claw(?:d)?hub|git)$/i;
/** `echo claude plugin install x` installs nothing. */
const onlyMentions = (command) => isHarmless({ ...command, words: command.words.map((w) => ({ ...w, inner: [] })) });

/**
 * Everything a command would install into an AI agent.
 * @param {string|Script} command
 * @param {string} [cwd]
 * @param {string[]} [clis] agents whose own command line counts: `claude`, `codex`
 * @param {string|null} [plugin] what the settings call the plugin of patient-zero, when that is what runs
 * @returns {Array<{ kind: 'source'|'plugin'|'mcp'|'opaque'|'removal', value: string, command?: string, env?: Object, ref?: string, catalogue?: boolean, clone?: boolean, marketplace?: string, cli?: string }>}
 *   `removal` takes the plugin of patient-zero away. `ref` is the branch, tag or commit the command asks for. `catalogue` marks a plugin marketplace, and
 *   `marketplace` is the one a plugin is taken from, and `cli` the agent a plugin or server is added to. `clone` marks a repository that git puts in a folder for
 *   skills, which can also be one of another kind
 */
export function agentInstalls(command, cwd = '', clis = ['claude'], plugin = null) {
  const market = plugin?.split('@').pop().toLowerCase();
  const found = [];
  for (const part of nestedCommands(command)) for (const value of skillInstallSources(part)) found.push({ kind: 'source', value });
  const values = variablesIn(command);
  const go = leadsTo(values);
  for (const { command: c, folders } of walk(command, cwd.replace(/\\/g, '/'), go)) {
    if (onlyMentions(c)) continue;
    const words = wordsOf(c);
    const at = (i) => words[i] ?? '';
    let read = 0;
    words.forEach((w, i) => {
      const name = w.replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd)$/i, '').replace(/@[\w.^~-]+$/, '');
      // `npx @anthropic-ai/claude-code` is the same program.
      const own = clis.includes(name) || (name === 'codex.js' && clis.includes('codex')) || (name === 'claude-code' && clis.includes('claude'));
      const script = name === CODEX_INSTALLER && clis.includes('codex');
      if (!own && !script && !INSTALLERS.test(name)) return;
      // Each of these reads the rest of the words, which adds up in a command written to be slow.
      read += words.length;
      if (read > MAX_READ) throw new Error(TOO_LONG);
      if (name === 'gh' && /^skills?$/.test(at(i + 1)) && /^(?:install|add)$/.test(at(i + 2))) {
        const [value] = positionals(words, i + 3);
        if (value) found.push({ kind: 'source', value, ref: optionValue(words, i + 3, ['--pin', '--ref']) });
      } else if (/^claw(?:d)?hub$/.test(name) && /^(?:install|add)$/.test(at(i + 1))) {
        for (const value of positionals(words, i + 2)) found.push({ kind: 'opaque', value });
      } else if (own) found.push(...cliInstalls(words, i, name.replace(/\.js$|-code$/, ''), market, values));
      else if (script) found.push(...skillInstaller(words, i + 1));
      else if (name === 'git' || name === 'gh') {
        const cloned = clonedBy(words.slice(i));
        if (cloned && folders.some((from) => go(from, cloned.to).some((to) => /[\\/]skills?(?:[\\/]|$)/i.test(to)))) found.push({ kind: 'source', value: cloned.url, ref: cloned.ref, clone: true });
      }
    });
  }
  // The name of a server says nothing about the command behind it, so only what is the same in everything counts once.
  return [...new Map(found.map((f) => [JSON.stringify(f), f])).values()];
}

/** `claude` or `codex` at position `i`, adding a plugin, a marketplace or an MCP server to itself. */
function cliInstalls(words, i, cli, market, values = new Map()) {
  const at = (n) => words[n] ?? '';
  if (cli === 'codex') {
    const plain = codexWords(words, i + 1);
    // What follows `exec` and the like is text for the model.
    const stop = plain.findIndex(({ word, sure }) => sure && /^(?:exec|e|review|resume|fork)$/.test(word));
    const first = plain.findIndex(({ word }, j) => (stop === -1 || j < stop) && /^(?:plugins?|mcp)$/.test(word));
    if (first === -1) return [];
    const [{ word: sub }, ...rest] = plain.slice(first);
    const said = rest.map((w) => w.word);
    // Only one word can be the source. With an option this does not know, any of them could be, so all are looked at.
    if (sub !== 'mcp' && said[0] === 'marketplace' && said[1] === 'add') return said.slice(2).map((value) => ({ kind: 'source', value, catalogue: true, ref: optionValue(words, rest[1].at, ['--ref']), cli }));
    if (sub !== 'mcp' && said[0] === 'add') {
      // Here the option holds the name of a marketplace, not its address.
      const marketplace = optionValue(words, rest[0].at, ['--marketplace', '-m']);
      return said.slice(1).map((value) => ({ kind: 'plugin', value: marketplace && !value.includes('@') ? `${value}@${marketplace}` : value, cli }));
    }
    return sub === 'mcp' && said[0] === 'add' ? serverAdded(words, rest[0].at + 1, cli) : [];
  }
  // Options can stand in front: `claude --model opus plugin ...`. Some take more than one value.
  let sub = i + 1;
  const ends = (n) => !at(n) || /^(?:-|plugins?$|mcp$)/.test(at(n));
  while (at(sub).startsWith('-')) {
    const many = /^--(?:add-dir|mcp-config|(?:dis)?allowed-?tools|tools)$/i.test(at(sub));
    sub += 1;
    if (!ends(sub)) sub += 1;
    while (many && !ends(sub)) sub += 1;
  }
  // The value of an option in front can be called that as well.
  while (/^(?:plugins?|mcp)$/.test(at(sub)) && /^(?:plugins?|mcp)$/.test(at(sub + 1))) sub += 1;
  if (/^plugins?$/.test(at(sub))) {
    if (at(sub + 1) === 'marketplace' && at(sub + 2) === 'add') {
      const [value] = positionals(words, sub + 3);
      return value ? [{ kind: 'source', value, catalogue: true, ref: undefined, cli }] : [];
    }
    const off = /^(?:disable|uninstall|remove|rm)$/.test(at(sub + 1)) ? sub + 2 : at(sub + 1) === 'marketplace' && /^(?:remove|rm)$/.test(at(sub + 2)) ? sub + 3 : null;
    if (off !== null) {
      const given = words.slice(off, words.includes('--', off) ? words.indexOf('--', off) : undefined);
      if (given.some((w, n) => /^(?:-h|--help)$/.test(w) && !/^(?:-s|--scope)$/.test(given[n - 1]))) return [];
      const named = positionals(words, off).flatMap((n) => fillIn(n, values));
      // Only where the plugin runs can a name that nobody knows here, or all of them, be this one.
      const isThis = (n) => /^patient-zero(?:@|$)/i.test(n) || (market !== undefined && /[$`*?[{]/.test(n)) || (off === sub + 3 && n.toLowerCase() === market);
      const all = market !== undefined && (named.length === 0 || given.some((w) => /^(?:-a|--all)$/.test(w)));
      return all || named.some(isThis) ? [{ kind: 'removal', value: named.find(isThis) ?? 'all plugins', cli }] : [];
    }
    if (/^(?:install|i)$/.test(at(sub + 1))) return positionals(words, sub + 2).map((value) => ({ kind: 'plugin', value, marketplace: optionValue(words, sub + 2, ['--marketplace']), cli }));
  } else if (at(sub) === 'mcp' && /^add(?:-json)?$/.test(at(sub + 1))) return serverAdded(words, sub + 2, cli);
  return [];
}

/** The words from position `from` that are no options, and whether each can only be read that way. */
function codexWords(words, from) {
  const out = [];
  let sure = true;
  for (let at = from; at < words.length; at += 1) {
    const word = words[at];
    if (CODEX_VALUE.test(word)) at += 1;
    else if (word.startsWith('-')) sure = word === '--' || word.includes('=');
    else {
      out.push({ word, at, sure });
      sure = true;
    }
  }
  return out;
}

/** What `mcp add` sets up, where `at` is the first word after that. */
function serverAdded(words, at, cli) {
  const all = words.slice(at);
  const env = envOptions(all);
  const [value, ...rest] = positionals(words, at).filter((w) => !Object.hasOwn(env, ASSIGNS.exec(w)?.[1] ?? ''));
  if (!value) return [];
  // Everything after the name, options included: `-y some-package` matters here.
  let launch = rest;
  if (all.includes('--')) launch = all.slice(all.indexOf('--') + 1);
  else if (cli === 'codex') launch = all.some((w) => /^--url(?:=|$)/.test(w)) ? optionValues(all, 0, '--url') : all.slice(all.indexOf(value) + 1);
  return [{ kind: 'mcp', value, command: launch.join(' '), env, cli }];
}

function skillInstaller(words, at) {
  const ref = optionValue(words, at, ['--ref']);
  // The address of a page on a branch says which branch.
  const sources = ['--url', '--repo'].flatMap((name) => optionValues(words, at, name)).map((value) => ({ kind: 'source', value, ref: value.includes('/tree/') ? undefined : ref }));
  return sources.length > 0 ? sources : [{ kind: 'opaque', value: CODEX_INSTALLER }];
}
