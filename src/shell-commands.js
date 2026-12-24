/** Reads shell commands well enough to spot installs. It never runs anything. */

const SHELL = /^(?:.*[\\/])?(?:ba|z|da)?sh(?:\.exe)?$|^(?:.*[\\/])?(?:pwsh|powershell|cmd)(?:\.exe)?$/i;
const SHELL_FLAG = /^(?:-\w*c|-Command|\/c)$/i;
const RUNS_A_STRING = /^(?:eval|iex|Invoke-Expression)$/i;
const MAX_NESTING = 3;
/** Options between the name of a shell and its command. */
const MAX_SHELL_OPTIONS = 30;

/** Only look at files. */
const LOOKS = new Set('ls dir cat type head tail grep rg stat wc diff jq cd pwd get-content get-childitem select-string'.split(' '));
/** Look at files or move them. Something moved into a skill is a change, which is asked about when it is used. */
const READ_ONLY = new Set([...LOOKS, ...'less more find file echo printf test [ [[ tree du cp mv rm mkdir read true false sort uniq cut tr nl basename dirname realpath readlink md5sum sha256sum date which sleep set-location copy-item remove-item test-path resolve-path get-item select-object sort-object measure-object format-table out-string write-output write-host'.split(' ')]);
/** Options that make one of those start another program. Some tools also accept the start of a long option. */
const STARTS_ANOTHER = /^(?:-(?:exec|execdir|ok|okdir|delete)$|--(?:pre|hostname-bin)(?:=|$)|--comp)/;

/** Git's own commands, so no alias. Left out: those made to run a command, and `config`, which can prepare one. */
const GIT = new Set('add am apply archive blame branch cat-file check-ignore checkout cherry cherry-pick clean commit count-objects describe diff fetch for-each-ref fsck grep log ls-files ls-remote ls-tree merge merge-base mv name-rev notes pull push range-diff rebase reflog remote reset restore rev-list rev-parse revert rm shortlog show show-ref stash status switch symbolic-ref tag version whatchanged worktree'.split(' '));
const GIT_STARTS_ANOTHER = /^-[a-zA-Z]*[xO]|^--(?:exe|ext$|ext-|upl|rece|op|temp)/;

/** Words a shell puts before a command, and those that make up a line of their own. */
const BEFORE = /^(?:if|then|else|elif|while|until|do|!|\{)$/;
const ALONE = /^(?:for|done|fi|esac|\})$/;
const VALUE_FLAGS = /^(?:-a|--agent|-s|--skill|--scope|--pin|--dir|-d|-t|--transport|-e|--env|-H|--header|--ref|-b|--branch|--depth|--marketplace)$/;

const QUOTED = /"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'|\\(\r?\n|.)/g;
const JOINED = /\\\r?\n/g;
const TOKEN = /\\\r?\n|#[^\n]*|(&&|\|\||[;|\n()`]|&(?!>))|((?:>&|&>|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\(?:\r?\n|.)|[^\s;|&()`"'\\])+)/g;

/**
 * Split into words, honouring quotes. Shell operators become separate words. Comments are left out, also
 * because the quote in "# don't" would swallow the commands after it. `live` is the part of a word in
 * which a shell still fills things in, which single quotes prevent.
 */
export function shellWords(command) {
  const words = [];
  for (const text of [command, ...heredocs(command)]) {
    if (words.length > 0) words.push({ op: '\n' });
    for (const m of text.matchAll(TOKEN)) {
      if (m[1]) words.push({ op: m[1] });
      // A line that ends in a backslash goes on in the next one, also inside a word.
      else if (m[2]) words.push({ text: m[2].replace(QUOTED, (_, d, s, e) => d?.replace(JOINED, '') ?? s ?? e.replace(/\r?\n/, '')), live: m[2].replace(QUOTED, (_, d) => d?.replace(JOINED, '') ?? '') });
    }
  }
  return words;
}

/**
 * The parts of a command that writes text with `<<EOF`: the command without the texts, and each text. A
 * quote in "it's" would otherwise swallow the commands after it. They are read as well as the whole, not
 * instead of it, so nothing can hide by looking like such a text.
 */
function heredocs(command) {
  if (!command.includes('<<')) return [];
  const parts = [[]];
  let ends = [];
  for (const line of command.split('\n')) {
    if (ends.length === 0) {
      parts[0].push(line);
      ends = [...line.matchAll(/(?<!<)<<-?\s*\\?(["']?)([\w.-]+)\1/g)].map((m) => m[2]);
      if (ends.length > 0) parts.push([]);
    } else if (line.trim() !== ends[0]) parts.at(-1).push(line);
    else if (ends.shift() && ends.length > 0) parts.push([]);
  }
  return parts.length > 1 ? parts.map((lines) => lines.join('\n')) : [];
}

/** The words of each single command, without the operators between them. */
export function simpleCommands(command) {
  const out = [[]];
  for (const w of shellWords(command)) {
    if (w.op) out.push([]);
    else out.at(-1).push(w);
  }
  return out.filter((words) => words.length > 0);
}

/**
 * Take out every `$(...)` and backtick, which run a command wherever they stand.
 * @returns {{ inner: string[], rest: string }} the commands, and the text with `$_` in their place
 */
export function substitutions(text) {
  const inner = [];
  let rest = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\\') {
      rest += text.slice(i, i + 2);
      i += 1;
      continue;
    }
    let body;
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      body = text.slice(i + 1, end === -1 ? undefined : end);
      i += body.length + 1;
    } else if (text.startsWith('$(', i)) {
      let end = i + 2;
      for (let depth = 1; end < text.length; end += 1) {
        if (text[end] === '(') depth += 1;
        else if (text[end] === ')' && (depth -= 1) === 0) break;
      }
      body = text.slice(i + 2, end);
      i = end;
    } else {
      rest += text[i];
      continue;
    }
    rest += /^\s*(?:pwd|Get-Location)\s*$/i.test(body) ? '$PWD' : '$_';
    // `$((1 + 2))` is a sum.
    if (!(body.startsWith('(') && body.endsWith(')'))) inner.push(body);
  }
  return { inner, rest };
}

/** The command plus anything it hands to another shell, such as `bash -c "..."` or `"$(...)"`. */
export function nestedCommands(command, level = 0) {
  const out = [command];
  if (level >= MAX_NESTING) return out;
  const words = shellWords(command);
  words.forEach((w, i) => {
    if (w.text === undefined) return;
    for (const inner of substitutions(w.live).inner) out.push(...nestedCommands(inner, level + 1));
    if (RUNS_A_STRING.test(w.text) && words[i + 1]?.text) out.push(...nestedCommands(words[i + 1].text, level + 1));
    if (!SHELL.test(w.text)) return;
    for (let j = i + 1; words[j]?.text !== undefined && j <= i + MAX_SHELL_OPTIONS; j += 1) {
      if (!SHELL_FLAG.test(words[j].text)) continue;
      // cmd has no comments, so there the rest of the line counts.
      const inner = words[j + 1]?.text?.replace(/#/g, /cmd(?:\.exe)?$/i.test(w.text) ? '_' : '#');
      if (inner) out.push(...nestedCommands(inner, level + 1));
      break;
    }
  });
  return out;
}

/** The words of a command without what a shell puts before it, such as `then`. */
export function withoutKeywords(texts) {
  let at = 0;
  while (BEFORE.test(texts[at])) at += 1;
  return texts.slice(at);
}

/** Does every command in here, also inside quotes, pass `allowed(name, arguments)`? */
function everyCommand(command, allowed, level = 0) {
  if (level > MAX_NESTING) return false;
  return simpleCommands(command).every((words) => {
    if (!words.every((w) => substitutions(w.live).inner.every((c) => everyCommand(c, allowed, level + 1)))) return false;
    const [name, ...args] = withoutKeywords(words.map((w) => w.text));
    // Variables that other programs obey, such as PATH, are written in capitals.
    if (name === undefined || ALONE.test(name) || [name, ...args].every((w) => /^[a-z_][a-z0-9_]*=/.test(w))) return true;
    return allowed(name.toLowerCase(), args);
  });
}

/** True when every part of the command only looks at files or moves them, and runs nothing. */
export const isReadOnly = (command) =>
  everyCommand(command, (name, args) => {
    if (name === 'git') return gitRunsNothing(args);
    // In PowerShell, a block in braces is code.
    return READ_ONLY.has(name) && !args.some((a) => STARTS_ANOTHER.test(a) || (name.includes('-') && a.includes('{')));
  });

/** @param {string[]} args what follows `git` */
export function gitRunsNothing(args) {
  let at = 0;
  while (/^(?:-C|--no-pager|-P|--no-optional-locks)$/.test(args[at])) at += args[at] === '-C' ? 2 : 1;
  return (at >= args.length || GIT.has(args[at])) && !args.slice(at).some((a) => GIT_STARTS_ANOTHER.test(a));
}

/** Writing to a file, except to nowhere. */
const WRITES = />(?!&\d|\s*(?:\/dev\/null|\$null|nul)\b)/i;

/** Stricter than isReadOnly: nothing is written, copied or moved either. */
export function onlyLooks(command) {
  // Inside quotes the sign means "greater than".
  if (nestedCommands(command).some((c) => WRITES.test(c.replace(QUOTED, '_')))) return false;
  return everyCommand(command, (name, args) => LOOKS.has(name) && !args.some((a) => STARTS_ANOTHER.test(a)));
}

/** `patient-zero@latest`, `p0.cmd` or `.../patient-zero/bin/cli.js`. */
const isOwnName = (word) => /^(?:patient-zero|p0)(?:\.(?:cmd|exe|ps1))?(?:@.*)?$/i.test(word.slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1)) || (/bin[\\/]cli\.js$/i.test(word) && /(?:^|[\\/])patient-zero[\\/]/i.test(word));

/** The patient-zero commands this would run, such as `approve`, whatever starts patient-zero. */
export function guardCommands(command) {
  const out = [];
  for (const words of simpleCommands(command)) {
    if (LOOKS.has(words[0].text.toLowerCase())) continue;
    let next;
    for (const { text } of words.reverse()) {
      if (next && isOwnName(text)) out.push(next);
      if (!text.startsWith('-')) next = text;
    }
  }
  return out;
}

/** Arguments after position `at`, without options, up to the next shell operator. */
function positionals(words, at) {
  const out = [];
  for (; words[at]?.text !== undefined; at += 1) {
    const word = words[at].text;
    if (word === '--') continue;
    if (VALUE_FLAGS.test(word)) at += 1;
    else if (!word.startsWith('-')) out.push(word);
  }
  return out;
}

/** The value of an option after position `at`, written as `--ref x`, `--ref=x`, `-b x` or `-bx`. */
function optionValue(words, at, names) {
  for (; words[at]?.text !== undefined; at += 1) {
    const word = words[at].text;
    if (names.includes(word)) return words[at + 1]?.text;
    const name = names.find((n) => word.startsWith(n.startsWith('--') ? `${n}=` : n));
    if (name) return word.slice(name.length).replace(/^=/, '');
  }
  return undefined;
}

/** Sources named in `skills add|install|use <source>` commands, whatever runner starts them. */
export const skillInstallSources = (command) => simpleCommands(command).flatMap(sourcesIn);

function sourcesIn(words) {
  const sources = [];
  for (let i = 0; i < words.length; i += 1) {
    // `skills`, `skills@latest`, `/usr/bin/skills`, `add-skill`, `openskills`
    const m = /^(?:.*\/)?(skills|openskills|add-skill)(?:@[\w.^~-]+)?$/.exec(words[i].text);
    if (!m || words[i - 1]?.text === 'gh') continue;
    let at = i + 1;
    if (m[1] !== 'add-skill') {
      while (words[at]?.text.startsWith('-')) at += 1;
      if (!/^(?:add|a|install|i|use)$/.test(words[at]?.text ?? '')) continue;
      at += 1;
    }
    for (; at < words.length; at += 1) {
      const word = words[at].text;
      if (/^(?:-s|--skill|-a|--agent)$/.test(word)) {
        while (words[at + 1] && !words[at + 1].text.startsWith('-')) at += 1;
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
const MAX_READ = 5_000_000;

/**
 * Everything a command would install into an AI agent.
 * @returns {Array<{ kind: 'source'|'plugin'|'mcp'|'opaque'|'copy', value: string, command?: string, ref?: string, catalogue?: boolean, marketplace?: string }>}
 *   `copy` is a folder on this machine that is copied, moved or linked to where skills are loaded from.
 *   `ref` is the branch, tag or commit the command asks for. `catalogue` marks a plugin marketplace, and
 *   `marketplace` is the one a plugin is taken from
 */
export function agentInstalls(command, cwd = '') {
  const found = [];
  const parts = nestedCommands(command);
  for (const part of parts) for (const value of skillInstallSources(part)) found.push({ kind: 'source', value });
  for (const words of parts.flatMap(simpleCommands)) {
    const at = (i) => words[i]?.text ?? '';
    let read = 0;
    words.forEach((w, i) => {
      const name = w.text.replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd)$/i, '').replace(/@[\w.^~-]+$/, '');
      if (!INSTALLERS.test(name)) return;
      // Each of these reads the rest of the words, which adds up in a command written to be slow.
      read += words.length;
      if (read > MAX_READ) throw new Error('this command is too long to check');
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
        const [value, ...rest] = positionals(words, i + 3);
        // Everything after the name, options included: `-y some-package` matters here.
        const all = words.slice(i + 3).map((x) => x.text);
        const launch = all.includes('--') ? all.slice(all.indexOf('--') + 1) : rest;
        if (value) found.push({ kind: 'mcp', value, command: launch.join(' ') });
      } else if (name === 'git' && at(i + 1) === 'clone') {
        const [value, dest = ''] = positionals(words, i + 2);
        if (value && /[\\/]skills?(?:[\\/]|$)/i.test(`${dest}\n${cwd}`)) found.push({ kind: 'source', value, ref: optionValue(words, i + 2, ['-b', '--branch', '--revision']) });
      } else if (COPIES.test(name)) {
        const names = words.slice(i + 1).map((x) => x.text).filter((x) => !x.startsWith('-'));
        const dest = names.pop();
        if (/[\\/](?:skills|dev-mods)(?:[\\/]|$)/i.test(`${dest}\n${cwd}`)) for (const value of names) found.push({ kind: 'copy', value: value.replace(/[\\/]\*?$/, '') });
      }
    });
  }
  return [...new Map(found.map((f) => [`${f.kind}\0${f.value}\0${f.ref ?? ''}\0${f.marketplace ?? ''}`, f])).values()];
}
