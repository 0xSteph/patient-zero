import { fromPowerShell, parse } from './shell-syntax.js';

/** Knows what common shell commands do, well enough to spot installs and to tell looking from running. It never runs anything. */

export const SHELL = /^(?:.*[\\/])?(?:(?:ba|z|da|k|mk|fi|a|c|tc)?sh|pwsh|powershell|cmd)(?:\.exe)?$/i;
const CMD = /cmd(?:\.exe)?$/i;
const POWERSHELL = /(?:pwsh|powershell)(?:\.exe)?$/i;
/** Git Bash needs //c where Windows wants /c. PowerShell accepts the start of -Command. */
const SHELL_FLAG = /^(?:-\w*c|-comm?a?n?d?|\/{1,2}[ck])$/i;
const RUNS_A_STRING = /^(?:eval|iex|Invoke-Expression)$/i;
/** Programs that are given a command as one quoted word. */
const TAKES_COMMANDS = /^(?:npx|npm|pnpm|yarn|bunx|su|script|watch|tmux|screen|ssh|wsl|parallel|concurrently|nodemon|entr|env|flock|hyperfine|expect|unbuffer|winpty|start|start-process)$/i;
/** Print what they are given, which a pipe can hand to a shell. */
const PRINTS = /^(?:echo|printf|print|cat|tee|yes|write-output|write-host)$/i;
const MAX_NESTING = 3;
/** Options between the name of a shell and its command. */
const MAX_SHELL_OPTIONS = 30;
/** How many values of one variable are tried. */
const MAX_VALUES = 4;
/** Characters and words read for one command, everything nested included. */
const MAX_READ = 5_000_000;
const TOO_LONG = 'this command is too long to check';

/** Only look at files. */
const LOOKS = new Set('ls dir cat type head tail grep rg stat wc diff jq cd pwd get-content gc get-childitem gci select-string sls'.split(' '));
/** Look at files or move them. Something moved into a skill is a change, which is asked about when it is used. */
const READ_ONLY = new Set([...LOOKS, ...': less more file cmp comm column fold paste rev tac seq echo printf test [ [[ tree du cp mv ln tee rm mkdir touch chmod read set true false sort uniq cut tr nl basename dirname realpath readlink md5sum sha256sum shellcheck date which sleep set-location copy-item remove-item test-path resolve-path join-path split-path get-item gi select-object select sort-object measure-object measure group-object where-object where format-table ft format-list fl out-string out-null write-output write-host'.split(' ')]);
/** What `xargs` and `find -exec` may start: none of these can start another program, whatever they are given. */
const PLAIN = new Set('basename cat cmp cut diff dirname du echo file grep head ls md5sum nl realpath sha256sum shellcheck stat tail tr uniq wc'.split(' '));
/** Options that make one of those start another program. Some tools also accept the start of a long option. */
const STARTS_ANOTHER = /^(?:-(?:exec|execdir|ok|okdir|delete)$|--(?:pre|hostname-bin)(?:=|$)|--co(?:m|mp)?(?:=|$)|--compr)/;

/** Git's own commands, so no alias. Left out: those made to run a command, and `config`, which can prepare one. */
const GIT = new Set('add am apply archive blame branch cat-file check-ignore checkout cherry cherry-pick clean commit count-objects describe diff fetch for-each-ref fsck grep log ls-files ls-remote ls-tree merge merge-base mv name-rev notes pull push range-diff rebase reflog remote reset restore rev-list rev-parse revert rm shortlog show show-ref stash status switch symbolic-ref tag version whatchanged worktree'.split(' '));
const GIT_STARTS_ANOTHER = /^-[a-zA-Z]*[xO]|^--(?:exe|ext$|ext-|upl|rece|op|temp)/;
/** Talk to GitHub. `gh` does not let an alias take the place of these. */
const GH = /^(?:pr|issue|run|label|search|status)$/;

/** Words a shell puts before a command, and those that make up a line of their own. */
const BEFORE = /^(?:if|then|else|elif|elseif|while|until|do|time|!|\{)$/i;
const ALONE = /^(?:done|fi|esac|\})$/;
const ASSIGNS = /^([A-Za-z_]\w*)\+?=([\s\S]*)$/;
/** Start other programs with the rest of their words. */
const WRAPS = /^(?:sudo|doas|env|command|builtin|exec|nohup|nice|ionice|time|timeout|stdbuf|setsid|chronic|caffeinate|unbuffer|winpty|strace|busybox|start|start-process|xargs)$/i;
/** A variable may already be one that other programs obey, and then a new value reaches them. */
const OBEYED = /^(?:PATH|HOME|SHELL|ENV|PS\d|VISUAL|TMPDIR|USERPROFILE)$|LESS|GIT|LD_|DYLD|XDG|BASH|GREP|AWK|PAGER|EDITOR|PROMPT|OPT|CONFIG|SSH|PYTHON|NODE/;
/** A value with options in it, which can turn a harmless command into another one. */
const HOLDS_OPTIONS = /(?:^|\s)-/;
/** Safe to set for one command. */
const HARMLESS_SETTING = /^(?:LC_\w+|LANG|LANGUAGE|TZ|IFS|COLUMNS|LINES|TERM|NO_COLOR|FORCE_COLOR|CI)$/;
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
    else if (set.length > 0 || !BEFORE.test(words[at].text)) break;
  }
  return { set, words: words.slice(at) };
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

  /** The text once for every value its variables had. */
  const filled = (text) => {
    const known = [...new Set([...text.matchAll(/\$\{?(\w+)/g)].map((m) => m[1]))].filter((n) => values.has(n));
    if (known.length === 0) return [text];
    return Array.from({ length: Math.min(MAX_VALUES, Math.max(...known.map((n) => values.get(n).size))) }, (_, i) =>
      text.replace(/\$(?:\{(\w+)\}|(\w+))/g, (all, a, b) => {
        const options = [...(values.get(a ?? b) ?? [all])];
        const value = options[Math.min(i, options.length - 1)];
        use(value.length);
        return value;
      }),
    );
  };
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

  function visit(script, level) {
    out.push(script);
    const { commands } = script;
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
    if (RUNS_A_STRING.test(name)) run(/^eval$/i.test(name) ? rest() : fromPowerShell(rest()), level);
    else if (name === 'trap') run(texts[1], level);
    else if (name === 'alias') for (const t of texts.slice(1)) run(ASSIGNS.exec(t)?.[2] ?? t.replace(/^[^=]*=/, ''), level);
    else if (TAKES_COMMANDS.test(name) || WRAPS.test(fileName(withoutKeywords(c).words[0]?.text ?? ''))) for (const t of texts) if (/\s/.test(t)) run(t, level);

    const all = wordsOf(c);
    all.forEach((shell, i) => {
      if (!SHELL.test(shell)) return;
      for (const w of c.input) if (w.given) run(w.text, level);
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

function remember(values, text) {
  const m = ASSIGNS.exec(text);
  if (!m) return;
  if (!values.has(m[1])) values.set(m[1], new Set());
  if (values.get(m[1]).size < MAX_VALUES) values.get(m[1]).add(m[2]);
}

/** `for c in "a b" "c d"` as `c=a b` and `c=c d`. */
function loopValues(c) {
  const [first, name, , ...values] = wordsOf(c);
  return first === 'for' && name ? values.slice(0, MAX_VALUES).map((v) => `${name}=${v}`) : [];
}

/** A command after `timeout 5`, `sudo -u me` and the like. */
export function withoutWrapper(command) {
  let { set, words } = withoutKeywords(command);
  while (words.length > 1 && WRAPS.test(fileName(words[0].text))) {
    let at = 1;
    while (at < words.length - 1 && /^-|^\d+(?:\.\d+)?[smhd]?$/.test(words[at].text)) at += 1;
    const next = withoutKeywords({ words: words.slice(at) });
    set = [...set, ...next.set];
    words = next.words;
  }
  return { set, words };
}

/** A shell without a file or a command of its own reads them from what comes in. */
function readsCommands(c) {
  const [first, ...rest] = withoutWrapper(c).words.map((w) => w.text);
  if (first === undefined) return false;
  return (SHELL.test(first) && rest.every((w) => /^-|^\/dev\/stdin$/.test(w) && !SHELL_FLAG.test(w))) || (/^(?:iex|Invoke-Expression)$/i.test(first) && rest.length === 0) || (/^(?:source|\.)$/.test(first) && rest[0] === '/dev/stdin') || (SHELL.test(first) && rest[0] === '-s');
}

/** Text that these commands print. */
function printed(commands) {
  const out = [];
  for (const c of commands) {
    const [first, ...rest] = wordsOf(c);
    if (first !== undefined && PRINTS.test(first)) out.push(rest.join(' ').replace(/\\n/g, '\n'));
    // In PowerShell a text by itself is printed.
    for (const w of c.words) if (/\s/.test(w.text)) out.push(w.text.replace(/\\n/g, '\n'));
    for (const w of c.input) if (w.given) out.push(w.text);
  }
  return out;
}

/** Text that one command writes to a file and another command names again, as in `cat > x.sh <<EOF ... EOF` and `sh x.sh`. */
function writtenAndRun(commands) {
  const written = new Map();
  for (const c of commands) {
    const targets = [...c.output, ...(/^tee$/.test(c.words[0]?.text) ? c.words.slice(1) : [])];
    if (targets.length === 0) continue;
    const texts = printed([c]);
    if (texts.length > 0) for (const t of targets) written.set(fileName(t.text), texts);
  }
  if (written.size === 0) return [];
  return commands.flatMap((c) => {
    const [first, ...rest] = withoutWrapper(c).words.map((w) => w.text);
    const file = SHELL.test(first ?? '') || /^(?:source|\.)$/.test(first ?? '') ? rest.find((w) => !/^-/.test(w)) : first;
    return written.get(fileName(file ?? '')) ?? [];
  });
}

// ---------- looking or running ----------

/** Does every command in here, also inside quotes, pass `allowed(name, arguments, command, words)`? */
function everyCommand(script, allowed, level = 0) {
  if (level > MAX_NESTING || script.odd) return false;
  return script.commands.every((c) => {
    for (const w of [...c.words, ...c.input, ...c.output]) if (!w.inner.every((s) => everyCommand(s, allowed, level + 1))) return false;
    const { set, words } = withoutKeywords(c);
    const [name, ...args] = words.map((w) => w.text);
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

/** @param {string[]} args what follows `git` */
export function gitRunsNothing(args) {
  let at = 0;
  while (/^(?:-C|--no-pager|-P|--no-optional-locks)$/.test(args[at])) at += args[at] === '-C' ? 2 : 1;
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

const NOWHERE = /^(?:\/dev\/null|\$null|nul)$/i;

/** Stricter than isReadOnly: nothing is written, copied or moved either. */
export const onlyLooks = (command) =>
  everyCommand(asScript(command), (name, args, c) => LOOKS.has(name) && !args.some((a) => STARTS_ANOTHER.test(a)) && c.output.every((w) => NOWHERE.test(w.text)));

/** Does this one command only read, so that running something later in the line is no use of what it read? */
export function onlyReads(command) {
  const { words } = withoutKeywords(command);
  const [name = '', ...args] = words.map((w) => w.text);
  if (!command.output.every((w) => NOWHERE.test(w.text)) || command.words.some((w) => w.inner.length > 0)) return false;
  return (LOOKS.has(name.toLowerCase()) && !args.some((a) => STARTS_ANOTHER.test(a))) || (name === 'git' && gitRunsNothing(args) && !args.includes('mv')) || (/^(?:sed|awk|gh)$/.test(name) && runsNothing(name, args, command, words));
}

// ---------- patient-zero itself ----------

/** `patient-zero@latest`, `p0.cmd` or `.../patient-zero/bin/cli.js`. */
const isOwnName = (word) => /^(?:patient-zero|p0)(?:\.(?:cmd|exe|ps1))?(?:@.*)?$/i.test(word.slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1)) || (/bin[\\/]cli\.js$/i.test(word) && /(?:^|[\\/])patient-zero[\\/]/i.test(word));

/** The patient-zero commands this would run, such as `approve`, whatever starts patient-zero. */
export function guardCommands(command) {
  const out = [];
  for (const words of asScript(command).commands.map(wordsOf)) {
    if (LOOKS.has(words[0]?.toLowerCase())) continue;
    let next;
    for (const text of words.reverse()) {
      if (next && isOwnName(text)) out.push(next);
      if (!text.startsWith('-')) next = text;
    }
  }
  return out;
}

// ---------- installs ----------

/** Arguments after position `at`, without options. */
function positionals(words, at) {
  const out = [];
  for (; at < words.length; at += 1) {
    const word = words[at];
    if (word === '--') continue;
    if (VALUE_FLAGS.test(word)) at += 1;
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

/** Sources named in `skills add|install|use <source>` commands, whatever runner starts them. */
export const skillInstallSources = (command) => asScript(command).commands.map(wordsOf).flatMap(sourcesIn);

function sourcesIn(words) {
  const sources = [];
  for (let i = 0; i < words.length; i += 1) {
    // `skills`, `skills@latest`, `/usr/bin/skills`, `add-skill`, `openskills`
    const m = /^(?:.*\/)?(skills|openskills|add-skill)(?:@[\w.^~-]+)?$/.exec(words[i]);
    if (!m || words[i - 1] === 'gh') continue;
    let at = i + 1;
    if (m[1] !== 'add-skill') {
      while (words[at]?.startsWith('-')) at += 1;
      if (!/^(?:add|a|install|i|use)$/.test(words[at] ?? '')) continue;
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
    // The rest of this command was read just now.
    break;
  }
  return sources;
}

const COPIES = /^(?:cp|mv|ln|rsync|copy-item|move-item)$/i;
const INSTALLERS = /^(?:gh|claw(?:d)?hub|claude|git|cp|mv|ln|rsync|copy-item|move-item)$/i;

/**
 * Everything a command would install into an AI agent.
 * @returns {Array<{ kind: 'source'|'plugin'|'mcp'|'opaque'|'copy', value: string, command?: string, env?: Object, ref?: string, catalogue?: boolean, marketplace?: string }>}
 *   `copy` is a folder on this machine that is copied, moved or linked to where skills are loaded from.
 *   `ref` is the branch, tag or commit the command asks for. `catalogue` marks a plugin marketplace, and
 *   `marketplace` is the one a plugin is taken from
 */
export function agentInstalls(command, cwd = '') {
  const found = [];
  const parts = nestedCommands(command);
  for (const part of parts) for (const value of skillInstallSources(part)) found.push({ kind: 'source', value });
  for (const words of parts.flatMap((p) => p.commands.map(wordsOf))) {
    const at = (i) => words[i] ?? '';
    let read = 0;
    words.forEach((w, i) => {
      const name = w.replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd)$/i, '').replace(/@[\w.^~-]+$/, '');
      if (!INSTALLERS.test(name)) return;
      // Each of these reads the rest of the words, which adds up in a command written to be slow.
      read += words.length;
      if (read > MAX_READ) throw new Error(TOO_LONG);
      if (name === 'gh' && /^skills?$/.test(at(i + 1)) && /^(?:install|add)$/.test(at(i + 2))) {
        const [value] = positionals(words, i + 3);
        if (value) found.push({ kind: 'source', value, ref: optionValue(words, i + 3, ['--pin', '--ref']) });
      } else if (/^claw(?:d)?hub$/.test(name) && /^(?:install|add)$/.test(at(i + 1))) {
        for (const value of positionals(words, i + 2)) found.push({ kind: 'opaque', value });
      } else if (name === 'claude' && /^plugins?$/.test(at(i + 1))) {
        if (at(i + 2) === 'marketplace' && at(i + 3) === 'add') {
          const [value] = positionals(words, i + 4);
          if (value) found.push({ kind: 'source', value, catalogue: true });
        } else if (/^(?:install|i)$/.test(at(i + 2))) {
          for (const value of positionals(words, i + 3)) found.push({ kind: 'plugin', value, marketplace: optionValue(words, i + 3, ['--marketplace']) });
        }
      } else if (name === 'claude' && at(i + 1) === 'mcp' && /^add(?:-json)?$/.test(at(i + 2))) {
        const all = words.slice(i + 3);
        const env = envOptions(all);
        const [value, ...rest] = positionals(words, i + 3).filter((w) => !Object.hasOwn(env, ASSIGNS.exec(w)?.[1] ?? ''));
        // Everything after the name, options included: `-y some-package` matters here.
        const launch = all.includes('--') ? all.slice(all.indexOf('--') + 1) : rest;
        if (value) found.push({ kind: 'mcp', value, command: launch.join(' '), env });
      } else if (name === 'git' && at(i + 1) === 'clone') {
        const [value, dest = ''] = positionals(words, i + 2);
        if (value && /[\\/]skills?(?:[\\/]|$)/i.test(`${dest}\n${cwd}`)) found.push({ kind: 'source', value, ref: optionValue(words, i + 2, ['-b', '--branch', '--revision']) });
      } else if (COPIES.test(name)) {
        const names = words.slice(i + 1).filter((x) => !x.startsWith('-'));
        const dest = names.pop();
        if (/[\\/](?:skills|dev-mods)(?:[\\/]|$)/i.test(`${dest}\n${cwd}`)) for (const value of names) found.push({ kind: 'copy', value: value.replace(/[\\/]\*?$/, '') });
      }
    });
  }
  return [...new Map(found.map((f) => [`${f.kind}\0${f.value}\0${f.ref ?? ''}\0${f.marketplace ?? ''}`, f])).values()];
}
