import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseJsonc } from './jsonc.js';
import { candidates, relativeStrings } from './mods.js';
import { CODE_NAME, follow, holdsSecrets, leaves, locate, onDisk, relativeTo, within } from './paths.js';
import { RUNS_PIPE } from './patterns.js';

/**
 * What a command, a script or an instruction file leads to: the scripts it starts, the files those load
 * in turn, and the files it imports. Everything is found by looking at text. One file too many does no
 * harm, so a name counts wherever it stands, but only when that file exists inside the folder checked.
 */

const MAX_FILES = 200;
const MAX_BYTES = 4 * 1024 * 1024;
/** Hostile text can name any number of files that do not exist. Each costs time, and some a look at the disk. */
const MAX_WORDS = 50_000;
const MAX_LOOKS = 10_000;
/** Instructions of a whole repository, where a name is nearly always found or ruled out without the disk. */
const MAX_TOLD_WORDS = 400_000;
const MAX_SCRIPTS = 100;
const MAX_LAUNCHES = 1000;

/** Text a script may hand to the agent. */
const PROSE_NAME = /\.(?:mdx?|mdc|txt)$/i;
/** Written in the language of a command line, where a line can start with the file to run. */
const SHELL_NAME = /\.(?:sh|bash|zsh|ps1|psm1|bat|cmd)$/i;
/** Data that a command may name. Nobody starts it, unless the command does so in so many words. */
export const DATA_NAME = /\.(?:json[5c]?|ya?ml|toml|lock|xml|html?|css|csv|tsv|log|png|jpe?g|gif|svg|ico|webp|pdf)$/i;
/** What a package manager put there. Only followed in something that is not installed yet. */
export const IN_PACKAGES = /(?:^|\/)(?:node_modules|\.venv|venv)\//;

// ---------- names in text ----------

/** The folder in front of a path, when it is a variable: `${CLAUDE_PLUGIN_ROOT}/`, `"$DIR"/`, `%DIR%/`. */
const VARIABLE = /(["']?)(?:\$\{?\w{1,80}(?::-[^}\n]{0,80})?\}?|\$env:\w{1,80}|%\w{1,80}%|~)\1\//g;
/** `$(dirname "$0")` and the like, which stand for a folder too. */
const FOLDER_COMMAND = /\$\([^()\n]{0,200}?\b(?:dirname|pwd|realpath|readlink|rev-parse)\b[^()\n]{0,200}\)/g;
/** The folder itself, as in `node "${CLAUDE_PLUGIN_ROOT}"`. */
const WHOLE_FOLDER = /(["']?)\$\{?(?:CLAUDE_(?:PROJECT_DIR|SKILL_DIR)|(?:CLAUDE_)?PLUGIN_ROOT)\}?\1(?=[\s;|&)]|$)/g;
const BREAKS = /[\s"'`;|&<>()=,{}[\]]+/;
const PROGRAM = String.raw`(?:(?:ba|z|da|k|fi)?sh|source|\.|node|nodejs|bun|deno|tsx|ts-node|python[\d.]{0,5}|py|uv|perl|ruby|php|lua|pwsh|powershell|exec|sudo|nohup)(?:\.exe)?`;
const STARTS = new RegExp(String.raw`(?:^|[\s\x60"'(;|&$])(${PROGRAM}|eval|iex|Invoke-Expression)(?=[ \t<])`, 'gm');
const WORD = /[ \t]*(?:(<{1,3})[ \t]*)?(?:(["'])([^"'\n]{1,300})\2|["']?([^\s"'`;|&<>()]{1,300})["']?)/y;
/** `$(cat x)` where a command is expected: what it prints is run. */
const OUTPUT_OF = /[ \t]*(?:<<<[ \t]*|<[ \t]+)?["']?(\$\(|<\(|\(|`)[ \t]*([^()`\n]{1,300})/y;
const PIPED = new RegExp(RUNS_PIPE, 'gi');
/** Options with a value that can look like a path, so that the file to run comes after it. */
const TAKES_PATH = /^-[rCWXIdp]$/;
/** Long options that take none. After any other one, both the next word and the one behind it can be the file. */
const TAKES_NOTHING = /^--(?:no-|experimental-(?!loader|default|config|sea)|enable|disable|expose|allow|throw|trace-(?!event)|inspect|strict|test$|watch$|silent|quiet|verbose|yes|login|norc|noprofile|posix|frozen|locked|offline|isolated|hot|smol|preserve|abort|force|unstable|esm|transpile|check|interactive)/;
const LOADS_FILE = /^--(?:import|require|loader|experimental-loader|preload|rcfile|init-file|file)=(.+)$/;
/** The first word of a command, which can be the file itself: `scripts/setup --fast`. */
const FIRST = /(?:^|[;|&({]|\$[ \t])[ \t]*(?:(?:then|do|else|if|while|!)[ \t]+){0,3}[@-]?(?:\w{1,40}=[^\s;|&]{0,200}[ \t]+){0,3}(?:(["'])([^"'\n]{1,300})\1|([^\s"'`;|&<>()=,]{1,300}))/gm;
const DOT_SLASH = /(?:^|[\s`"'(;|&])(\.{1,2}[\\/][^\s"'`;|&<>()]{1,300})/gm;
/** A path in a document, where a command could start. */
const PATH_IN_TEXT = /(?:^|[;|&({`]|\$[ \t])[ \t]*((?:\.{1,2}\/)?[\w@-][\w.@+-]{0,100}\/[^\s"'`;|&<>()=,]{1,300}|\.{1,2}\/[^\s"'`;|&<>()=,]{1,300})|[ \t"'](\.{1,2}\/[^\s"'`;|&<>()=,]{1,300})/gm;
/** In front of a path in code: this starts it. */
const EXECUTES = /\b(?:exec|spawn|fork|system|popen|run|call)\w{0,20}\(\s{0,5}\[?\s{0,5}["'`]?$/i;
/** "Run" just in front of a path, or an option right behind it: more than a mention. */
const ORDER = /\b(?:run|execute|invoke|launch)\w{0,4}\b[^\n]{0,20}$/i;
const OPTION = /^[ \t]+--?\w/;
const MAKE = /(?:^|[;|&(`"']|\$[ \t])[ \t]*(?:sudo[ \t]+)?(g?make|just)(?=[ \t;&|`"')]|$)(?![ \t]+(?:sure|it|the|a|an|any|your|this|that|no|all)\b)([^\n;|&`]{0,300})/gm;
const MAKEFILES = { make: ['GNUmakefile', 'makefile', 'Makefile'], gmake: ['GNUmakefile', 'makefile', 'Makefile'], just: ['justfile', '.justfile'] };

const PACKAGE_MANAGER = /\b(npm|pnpm|yarn|bun)(?:\.cmd)?((?:[ \t]+[^\s;|&"'`]{1,200}){1,12})/g;
const NODE_RUN = /\bnode[ \t]+--run[ \t=]+["']?([\w:.-]{1,100})/g;
/** The script can be one of any package in the repository. */
export const WORKSPACES = /[ \t](?:-w|-ws|-F|-r|--workspaces?|--filter|--recursive|workspaces?)(?=[ \t=]|$)/;
const PYTHON_IMPORT = /^[ \t]*(?:from[ \t]+(\.{0,3}[\w.]{0,200})[ \t]+import[ \t]+([\w, \t]{1,300})|import[ \t]+([\w., \t]{1,300}))/gm;
const PACKAGE_IMPORT = /\b(?:from|import|require)\s{0,3}\(?\s{0,3}(["'])((?:@[\w.-]{1,100}\/)?[\w-][\w.-]{0,100})(\/[\w.@/-]{1,200})?\1/g;
const FOLDER_CHANGE = /(?:\b(?:cd|pushd|Set-Location)|[ \t](?:--prefix|--cwd|--directory|--dir|-C))[ \t=]+["']?([^\s"';|&<>()]{1,300})/g;

/** `node -e "..."`: a program, in which nothing is the name of a file. */
const CODE_ARGUMENT = /\b(?:node|nodejs|bun|deno|python[\d.]{0,5}|perl|ruby|php)[^"'\n]{0,80}?[ \t]-{1,2}(?:[ecpr]|eval|print)[ \t]+(["'])(?:(?!\1)[\s\S]){0,5000}\1/;
const CODE_ARGUMENTS = new RegExp(CODE_ARGUMENT, 'g');
/** A line of a shell script that may download a package and start it. src/launchers.js finds out. */
const MAY_LAUNCH = /\b(?:p?npx|bunx|uvx|pipx|npm|pnpm|yarn|bun|deno|uv)\b/i;
const COMMENT = /^[ \t]*(?:#(?!!)|\/\/|\/?\*|REM\b)[^\n]*/gim;

/** Without the punctuation of the sentence it stood in. A loop, because a pattern would take minutes on a million dots. */
function tidy(word, ends = '.,:') {
  let end = word.length;
  while (end > 0 && ends.includes(word[end - 1])) end -= 1;
  return word.slice(0, end);
}
/** Text with every folder that is a variable taken off, so that what is left can be looked for. */
export function plainPaths(text) {
  let plain = text.replace(/\\\r?\n[ \t]*/g, ' ').replace(/\\/g, '/').replace(/%~dp0\/?/gi, '');
  // Twice, for `$(cd "$(dirname "$0")" && pwd)/x`.
  if (plain.includes('$(')) plain = plain.replace(FOLDER_COMMAND, '$_').replace(FOLDER_COMMAND, '$_');
  return plain.replace(WHOLE_FOLDER, '.').replace(VARIABLE, '');
}
/** The user's home folder at the start of a path. Marked with a character no file name has, as its real name can hold spaces. */
const HOME = /(["']?)(?:~|\$\{?(?:HOME|USERPROFILE)\}?|\$env:(?:HOME|USERPROFILE)|%USERPROFILE%)\1\//gi;
const AT_HOME = '\x01/';
/** Git Bash on Windows writes C:/ as /c/. */
const withDrives = (text) => (process.platform === 'win32' ? text.replace(/(?<![\w.:/])\/([a-z])\//gi, '$1:/') : text);
/** Every word that could be the name of a file. */
export const wordsIn = (plain) => new Set(plain.split(BREAKS).filter((w) => w.length <= 1000 && /\w/.test(w)).map((w) => tidy(w)));

/**
 * Files that text says to run, whatever their names end in: `bash scripts/setup`, `./start`, `sh < x.log`,
 * `cat x.json | sh`, `make`.
 * @param {string} text best after `plainPaths`
 * @param {'command'|'script'|'text'|null} [kind] where a path can stand by itself and be run. In a command and a
 *   shell script that is wherever a line or a part of it starts. In a document most paths are only mentioned.
 *   Null is for other code, where only `./x` looks like it.
 */
export function namesRun(text, kind = null) {
  const names = givenToRun(text);
  const add = adder(names);
  if (kind === 'text') {
    for (const m of text.matchAll(PATH_IN_TEXT)) {
      const word = tidy(m[1] ?? m[2]);
      // "Run the steps in docs/setup.md" is about reading.
      if (DATA_NAME.test(word) || PROSE_NAME.test(word)) continue;
      const end = m.index + m[0].length;
      const plain = SHELL_NAME.test(word) || !/\.\w{1,10}$/.test(word);
      if (plain || OPTION.test(text.slice(end, end + 4)) || ORDER.test(text.slice(Math.max(0, m.index - 30), end - (m[1] ?? m[2]).length))) add(word);
    }
  } else {
    for (const { 0: all, 1: word, index } of text.matchAll(DOT_SLASH)) {
      const start = index + all.length - word.length;
      if (!DATA_NAME.test(tidy(word)) || EXECUTES.test(text.slice(Math.max(0, start - 40), start))) add(word);
    }
    if (kind) {
      for (const m of text.matchAll(FIRST)) if (kind === 'command' || (m[2] ?? m[3]).includes('/')) add(m[2] ?? m[3]);
    }
  }
  if (text.includes('|')) {
    let last = 0;
    for (const { index, 0: pipe } of text.matchAll(PIPED)) {
      const before = text.slice(Math.max(last, index - 600), index);
      last = index + pipe.length;
      // A row of a table.
      if (/^[ \t]*\|/.test(before.slice(before.lastIndexOf('\n') + 1))) continue;
      const start = Math.max(...['\n', ';', '&', '(', '`'].map((c) => before.lastIndexOf(c)));
      for (const word of before.slice(start + 1).split(BREAKS)) add(word);
    }
  }
  if (/\b(?:g?make|just)\b/.test(text)) {
    for (const [, tool, rest] of text.matchAll(MAKE)) {
      const own = /[ \t](?:-f|--file|--makefile|--justfile)[ \t=]*([^\s"']{1,300})/.exec(rest)?.[1];
      for (const name of own ? [own] : MAKEFILES[tool]) add(name);
    }
  }
  return names;
}

/** Files that a shell or interpreter in the text is given to run. The first part of `namesRun`. */
export function givenToRun(text) {
  const names = new Set();
  const add = adder(names);
  for (const m of text.matchAll(STARTS)) filesOf(text, m.index + m[0].length, m[1].replace(/\.exe$/, ''), add, names);
  return names;
}

const adder = (names) => (word) => {
  const name = tidy(word);
  if (/\w/.test(name)) names.add(name);
};

/** What a shell or interpreter is given to run, reading from right behind its name. */
function filesOf(text, from, program, add, names) {
  const evals = /^(?:eval|iex|Invoke-Expression)$/.test(program);
  let at = from;
  let option = null;
  for (let left = 12; left > 0; left -= 1) {
    OUTPUT_OF.lastIndex = at;
    const output = OUTPUT_OF.exec(text);
    // In a sentence, a bracket or backtick after the name of a program starts something else.
    if (output && (output[1].length === 2 || evals || (output[1] === '`' && /c$/.test(option ?? '')))) {
      for (const word of output[2].split(BREAKS)) add(word);
      return;
    }
    if (evals) return;
    WORD.lastIndex = at;
    const m = WORD.exec(text);
    if (!m) return;
    at = WORD.lastIndex;
    const word = m[3] ?? m[4];
    if (m[1]) return add(word);
    if (/^[-+]./.test(word)) {
      const loaded = LOADS_FILE.exec(word)?.[1];
      if (loaded) add(loaded);
      option = word.includes('=') ? null : word;
      continue;
    }
    if (option === null && (/^(?:run|exec|x|tool)$/.test(word) || /^\w+=/.test(word))) continue;
    if (/^-\w{0,8}m$/.test(option ?? '') && /^(?:py|uv)/.test(program)) {
      const module = tidy(word).replaceAll('.', '/');
      for (const end of ['.py', '/__main__.py', '/__init__.py']) add(module + end);
      return;
    }
    if (word === '.' && /^(?:node|bun|deno|py)/.test(program)) names.add('.');
    add(word);
    const more = option !== null && (!/[./]/.test(word) || TAKES_PATH.test(option) || (option.startsWith('--') && !TAKES_NOTHING.test(option)));
    if (!more) return;
    option = null;
  }
}

/** The package.json scripts a command line starts. */
export function scriptsOf(plain) {
  const text = plain.replace(/(["'])([\w:.@/-]{1,100})\1/g, '$2');
  const out = [...text.matchAll(NODE_RUN)].map((m) => tidy(m[1]));
  for (const [, tool, rest] of text.matchAll(PACKAGE_MANAGER)) {
    const list = rest.trim().split(/[ \t]+/);
    let given = false;
    for (let i = 0; i < list.length; i += 1) {
      const w = list[i];
      if (/^(?:--prefix|--cwd|--dir|-C|-w|--workspace|--filter|-F)$/.test(w) || (!given && w === 'workspace')) i += 1;
      else if (w.startsWith('-') || (!given && /^(?:workspaces|foreach)$/.test(w))) continue;
      else if (!given && /^(?:run|run-script|rum|urn)$/.test(w)) given = true;
      else {
        // Installing runs the scripts of the package itself as well.
        if (!given && /^(?:i|ci|install|add)$/.test(w)) out.push('install', 'prepare');
        else if (given || tool !== 'npm' || /^(?:start|test|stop|restart|t|tst)$/.test(w)) out.push(/^(?:t|tst)$/.test(w) ? 'test' : w);
        break;
      }
    }
  }
  return new Set(out);
}

/** Modules of a Python file, as paths from its folder. */
export function pythonImports(text) {
  const out = new Set();
  for (const [, from, what, plain] of text.matchAll(PYTHON_IMPORT)) {
    if (plain) for (const name of plain.split(',')) out.add(name.trim().split(/\s/)[0].replaceAll('.', '/'));
    if (from === undefined) continue;
    const dots = /^\.*/.exec(from)[0].length;
    const base = '../'.repeat(Math.max(0, dots - 1)) + from.slice(dots).replaceAll('.', '/');
    if (from.length > dots) out.add(base);
    for (const name of what.split(',')) out.add(`${base}${base && !base.endsWith('/') ? '/' : ''}${name.trim().split(/\s/)[0]}`);
  }
  return [...out].filter((n) => n && n !== '..');
}

// ---------- files ----------

/**
 * Looks for files below `root`. Almost every name in a text is of nothing, and the list of folders that
 * were walked knows that without the disk.
 *
 * A name in another letter case counts too. It works on Windows and macOS, and what is checked on Linux
 * can be meant for them.
 * @param {{ listed?: string[], walked?: Set<string>, closed?: Set<string> }} parts from `collect`
 */
function finder(root, { listed = [], walked = new Set(), closed = new Set() }) {
  const lower = (s) => s.toLowerCase();
  const known = new Set(listed);
  const spelled = new Map(listed.map((rel) => [lower(rel), rel]));
  /** By the name without its ending, as Node looks for it. The endings of `candidates`, turned around. */
  const short = new Map();
  for (const rel of listed) {
    const bare = lower(rel).replace(/\.[cm]?[jt]sx?$/, '');
    if (bare === lower(rel)) continue;
    for (const name of bare.endsWith('/index') ? [bare, bare.slice(0, -6)] : bare === 'index' ? [bare, '.'] : [bare]) if (!short.has(name)) short.set(name, rel);
  }
  const folders = new Set([...walked].map(lower));
  const shut = new Set([...closed].map(lower));
  const missing = new Set();
  /** Links that were not followed. Everything behind one is reported as that link. */
  const barred = new Set();
  const out = { unread: [], cut: false, looks: 0, behind: 0 };
  const starts = (rel) => rel.split('/').map((_, i, all) => all.slice(0, i + 1).join('/'));
  /**
   * The file at `rel` as it is really called, or null. `behind` counts the names that a link kept from being read.
   * One that `runs` is judged also when the link leads to a file that can hold secrets, since any program can be called that.
   */
  out.find = async (rel, runs = false) => {
    if (known.has(rel)) return rel;
    if (missing.has(rel) || rel === '.' || leaves(rel)) return null;
    const twin = spelled.get(lower(rel));
    if (twin || out.isListed(rel)) return twin ?? null;
    if (!runs && starts(rel).some((start) => barred.has(start))) return (out.behind += 1), null;
    if ((out.looks += 1) > MAX_LOOKS) return (out.cut = true), null;
    const { info, why } = await follow(root, rel);
    if (info?.isFile() && (!why || runs || CODE_NAME.test(rel))) return known.add(rel), rel;
    if (why && why !== 'missing') {
      for (const start of starts(rel)) {
        const link = start === rel ? { why } : await follow(root, start);
        if (!link.why || link.why === 'missing') continue;
        if (barred.has(start)) break;
        barred.add(start);
        out.unread.push({ rel: start, why: link.why });
        break;
      }
      out.behind += 1;
    } else missing.add(rel);
    return null;
  };
  /** Is everything in the folder that `rel` would be in on the list? Then a name that is not has no file. */
  out.isListed = (rel) => {
    let at = lower(rel);
    let above = path.posix.dirname(at);
    // The folder above "/" is "/" again.
    while (above !== '.' && above !== at && !folders.has(above)) [at, above] = [above, path.posix.dirname(above)];
    return folders.has(above === '.' ? '' : above) && !shut.has(at);
  };
  /** The same as `find`, also with the endings Node would try. */
  out.findLoose = async (rel, runs) => {
    const exact = await out.find(rel, runs);
    if (exact || leaves(rel)) return exact;
    if (out.isListed(rel)) return short.get(lower(rel)) ?? short.get(lower(rel).replace(/\.[cm]?[jt]sx?$/, '')) ?? null;
    for (const name of candidates(rel).slice(1)) {
      const there = await out.find(name, runs);
      if (there) return there;
    }
    return null;
  };
  /** Could there be a folder at `rel`? */
  out.mayBeFolder = (rel) => rel === '.' || folders.has(lower(rel)) || !out.isListed(rel);
  /** Is any part of `rel` a link? */
  out.isLinked = (rel) => folders.size === 0 || starts(lower(rel)).some((start) => shut.has(start));
  return out;
}

/** Looks like a file, for a name that led nowhere. Programs of the system are not worth a word. */
const likeAFile = (word) => (word.includes('/') || CODE_NAME.test(word)) && !/["'`()=;,|&<>$*?{}%\s]|^-|:\/\/|^@/.test(word) && !/^(?:[A-Za-z]:)?\/(?:(?:usr\/)?(?:local\/)?s?bin|opt\/homebrew\/bin|dev|proc|Windows|Program)(?:\/|$)/i.test(word);
/** A path in quotes can have spaces in it. */
const FULL_PATH = /^(?:[A-Za-z]:)?\/[^"'`;|&<>$*?{}%]+$/;

/**
 * The files behind everything that starts by itself, in the order they were found, and then the ones that
 * instructions tell the agent to run.
 *
 * @param {string} root a real path
 * @param {{ autoruns: Array, mcp: Array, programs?: string[], plugins?: string[], listed?: string[], walked?: Set<string>, closed?: Set<string> }} parts from `collect`
 * @param {{ shipped?: boolean, texts?: Map<string, string>, judged?: (rel: string) => boolean, stopAt?: RegExp, personal?: boolean, places?: string[] }} [options]
 *   `shipped` also follows packages in a node_modules folder, for something that is not installed yet: then npm did
 *   not put them there. `texts` are instructions that may tell the agent to run a file, and `judged` knows which
 *   files need no second look when they do. `stopAt` matches files to open without following what they load.
 *   `personal` means `root` is the user's home folder, where commands are started from some project: then only a path
 *   from the home folder counts, and not a file that happens to have that name. `places` are the folders commands
 *   are started from, when that is known; a file counts in each of them.
 * @returns {Promise<{ files: string[], run: Set<string>, lost: string[], met: Set<string>, packages: boolean,
 *   derived: Array<{ rel: string, when: string, command: string }>, launches: Array<{ rel: string, when: string, command: string }>,
 *   cut: boolean, unread: Array }>}
 *   `run` are the files that are run and not only opened. `lost` are names that a command starts and that are not
 *   here, and `met` those that are. `packages` means that something in node_modules is run, and what it loads was
 *   not followed. `derived` is what `npm run` and the like start in turn, and `launches` has the lines of shell scripts
 *   that may download a package. `cut` means there were more files than are followed.
 */
export async function startedFiles(root, parts, { shipped = false, texts = new Map(), judged = () => false, stopAt, personal = false, places: given } = {}) {
  const { autoruns, mcp, programs = [], plugins = [], listed = [] } = parts;
  const disk = finder(root, parts);
  const byName = new Map();
  for (const rel of listed) {
    const name = path.posix.basename(rel).toLowerCase();
    if (!CODE_NAME.test(name)) continue;
    if (byName.has(name)) byName.get(name).push(rel);
    else byName.set(name, [rel]);
  }
  const derived = [];
  const launches = [];
  const files = new Set();
  const run = new Set();
  const lost = new Set();
  const met = new Set();
  const queue = [];
  const prose = [];
  let words = 0;
  let mostWords = MAX_WORDS;
  let mostFiles = MAX_FILES;
  let cut = false;
  let packages = false;

  const open = (rel, { plugin, when, runs, told }) => {
    // `cat .env` prints a secret of whoever runs it. It says nothing about the command that is not in the command.
    if (holdsSecrets(rel) && !runs) return;
    if ((files.has(rel) && (!runs || run.has(rel))) || (told && judged(rel))) return;
    if (!runs && PROSE_NAME.test(rel)) return void prose.push([rel, plugin, when]);
    if (files.size >= mostFiles && !files.has(rel)) return void (cut = true);
    if (runs) run.add(rel);
    files.add(rel);
    queue.push([rel, plugin, when]);
  };
  const addLaunches = (script, rel, when) => {
    // The mark at the end of a line that goes on is another one in PowerShell and in cmd. A "@" in front keeps a line quiet.
    const lines = script.replace(/[\\`^]\r?\n/g, ' ').split('\n').filter((l) => MAY_LAUNCH.test(l)).map((l) => l.replace(/^[ \t]*@/, ''));
    for (const command of new Set(lines)) {
      if (launches.length >= MAX_LAUNCHES) return void (cut = true);
      launches.push({ rel, when, command });
    }
  };
  const join = (...at) => path.posix.normalize(path.posix.join(...at)).replace(/(?<=.)\/$/, '');
  const readPackage = async (pkg) => ((await disk.find(pkg)) ? await readFile(onDisk(root, pkg), 'utf8').then(parseJsonc).catch(() => null) : null);

  /**
   * Open what a word names, seen from any of `places`.
   * @param {{ plugin: string, when?: string, runs?: boolean, loose?: boolean, told?: boolean }} how `loose` also tries
   *   the endings Node would, and `told` leaves out files that only have the same name
   * @returns {Promise<boolean>} false when it leads nowhere
   */
  const openWord = async (word, places, how) => {
    const { plugin, runs = false, loose = false, told = false } = how;
    // The endings Node tries make a word many times as much work.
    if ((words += loose ? 5 : 1) > mostWords) return (cut = true);
    let name = word === '.' ? word : tidy(word);
    if (!name || name.includes('\0') || name.length > 1000) return true;
    let from = places;
    if (name.startsWith(AT_HOME)) (name = name.slice(AT_HOME.length)), (from = personal ? ['.'] : places);
    else if (/^(?:[A-Za-z]:)?\/(?!\/)/.test(name) && (disk.looks += 1) < MAX_LOOKS) {
      const real = await locate(root, name);
      if (real && within(root, real) && real !== root) (name = relativeTo(root, real)), (from = ['.']);
      else name = name.replace(/^[A-Za-z]:/, '');
    }
    name = name.replace(/^\/+/, '');
    if (!name) return true;
    let found = false;
    const { behind } = disk;
    for (const place of from) {
      const rel = join(place, name);
      const there = await (loose ? disk.findLoose(rel, runs) : disk.find(rel, runs));
      if (there) open(there, how), (found = true);
      // `node .` and `python app` start what the folder says.
      else if (runs && !CODE_NAME.test(name) && !DATA_NAME.test(name) && disk.mayBeFolder(rel)) found = (await openFolder(rel, how)) || found;
      if (found && !given) return true;
    }
    if (disk.behind > behind) return true;
    if (found || told || from.length === 0 || !CODE_NAME.test(name)) return found;
    // Paths are often put together from pieces: path.join(here, 'lib', 'x.js').
    const same = (byName.get(path.posix.basename(name).toLowerCase()) ?? []).filter((rel) => !plugin || rel.startsWith(`${plugin}/`));
    if (same.length > 3) cut ||= runs;
    else for (const rel of same) open(rel, how);
    return same.length > 0;
  };

  /** What Node, or Python, starts when it is given a folder. */
  const openFolder = async (dir, how) => {
    const doc = await readPackage(join(dir, 'package.json'));
    for (const entry of [doc?.main, doc?.module, 'index.js', 'index.mjs', 'index.cjs', 'index.ts', '__main__.py']) {
      const there = typeof entry === 'string' ? await disk.findLoose(join(dir, entry), true) : null;
      if (there) return open(there, how), true;
    }
    return false;
  };

  const ran = new Set();
  const manifests = listed.filter((rel) => /(?:^|\/)package\.json$/.test(rel)).slice(0, MAX_SCRIPTS);
  /** Everything a command line starts: files it names, and scripts of a package.json. */
  const readCommand = async (command, plugin, places, when, depth = 0) => {
    const plain = plainPaths(withDrives(command.replace(/\\/g, '/').replace(HOME, AT_HOME)));
    const at = [...places];
    for (const [, dir] of plain.matchAll(FOLDER_CHANGE)) at.unshift(...(personal && dir.startsWith(AT_HOME) ? [dir.slice(AT_HOME.length)] : places.map((p) => join(p, dir.replace(AT_HOME, '')))));
    const quoted = [...plain.matchAll(/"([^"\n]{1,300})"|'([^'\n]{1,300})'/g)].map((m) => m[1] ?? m[2]).filter((w) => w.includes(' '));
    const runs = namesRun(plain, 'command');
    const started = CODE_ARGUMENT.test(plain) ? namesRun(plain.replace(CODE_ARGUMENTS, ' '), 'command') : runs;
    for (const word of new Set([...runs, ...wordsIn(plain), ...quoted])) {
      if (!runs.has(word) && DATA_NAME.test(word)) continue;
      const found = await openWord(word, at, { plugin, when, runs: runs.has(word), loose: runs.has(word) || word.includes('/') });
      if (found) met.add(word.replace(AT_HOME, '~/'));
      else if ((started.has(word) && likeAFile(word)) || (quoted.includes(word) && FULL_PATH.test(word) && CODE_NAME.test(word))) lost.add(word.replace(AT_HOME, '~/'));
    }
    await runScripts(plain, at, plugin, when, depth);
  };

  /** Scripts of a package.json that a command line names. */
  const runScripts = async (plain, at, plugin, when, depth) => {
    const wide = WORKSPACES.test(plain) ? manifests : [];
    for (const name of [...scriptsOf(plain)].slice(0, MAX_SCRIPTS)) {
      for (const pkg of new Set([...at.map((place) => join(place, 'package.json')), ...wide])) {
        if (ran.has(`${pkg} ${name}`) || depth > 5) continue;
        ran.add(`${pkg} ${name}`);
        const doc = await readPackage(pkg);
        for (const key of [`pre${name}`, name, `post${name}`]) {
          const body = doc?.scripts?.[key];
          if (typeof body !== 'string') continue;
          derived.push({ rel: pkg, when, command: body });
          await readCommand(body, plugin, [path.posix.dirname(pkg), ...at], when, depth + 1);
        }
      }
    }
  };

  /** Everything the opened files load or start in turn. */
  const drain = async () => {
    while (queue.length > 0) {
      const [rel, plugin, when] = queue.shift();
      const { size } = await stat(onDisk(root, rel)).catch(() => ({ size: Infinity }));
      // Text is worth judging when a script hands it to the agent, but nothing in it is started.
      if (size > MAX_BYTES || (PROSE_NAME.test(rel) && !run.has(rel)) || stopAt?.test(rel)) continue;
      if (!shipped && IN_PACKAGES.test(rel)) {
        packages = true;
        continue;
      }
      const text = await readFile(onDisk(root, rel), 'utf8').catch(() => '');
      // Behind a link, Node looks next to the file itself and a shell next to the link.
      const { target } = disk.isLinked(rel) ? await follow(root, rel) : {};
      const dirs = [...new Set([rel, target ? relativeTo(root, target) : rel].map((p) => path.posix.dirname(p)))];
      const near = personal ? dirs : [...new Set([...dirs, plugin, ...(given ?? []), ''])];
      const shell = SHELL_NAME.test(rel) || !CODE_NAME.test(rel);
      for (const name of relativeStrings(text)) if (!DATA_NAME.test(name)) await openWord(name, dirs, { plugin, when, loose: true });
      // A backslash is a folder in `scripts\run.ps1` and the end of a line in "scripts/run.sh\n".
      // Comments name files too, but do not start them.
      const live = text.replace(COMMENT, '');
      for (const plain of new Set([plainPaths(live), plainPaths(live.replace(/\\[nrt"'`]/g, ' '))])) {
        for (const word of wordsIn(plain)) if (CODE_NAME.test(word) || PROSE_NAME.test(word)) await openWord(word, near, { plugin, when });
        for (const word of namesRun(plain, shell ? 'script' : null)) await openWord(word, near, { plugin, when, runs: true, loose: true });
        if (shell) await runScripts(plain, near, plugin, when, 1);
      }
      if (shell && run.has(rel)) addLaunches(live, rel, when);
      for (const dir of dirs) {
        if (/\.py$/i.test(rel)) await openModules(text, dir, plugin, when);
        if (shipped) for (const [, , name, inner = ''] of text.matchAll(PACKAGE_IMPORT)) await openPackage(name, inner, dir, { plugin, when });
      }
    }
  };

  const openModules = async (text, dir, plugin, when) => {
    // With this, a module can be in any folder.
    const anywhere = /\bsys\.path\b/.test(text);
    for (const name of pythonImports(text)) {
      let found = false;
      for (const end of ['.py', '/__init__.py']) {
        const there = await disk.find(join(dir, name + end));
        if (there) open(there, { plugin, when }), (found = true);
      }
      if (!found && anywhere) await openWord(`${path.posix.basename(name)}.py`, [dir], { plugin, when });
    }
  };

  /** The file Node would load for a package name, from the nearest node_modules inside the folder checked. */
  async function openPackage(name, inner, from, how) {
    for (let dir = from; ; dir = path.posix.dirname(dir)) {
      const pkg = join(dir, 'node_modules', name);
      const doc = await readPackage(`${pkg}/package.json`);
      const entries = inner ? [inner] : [doc?.main, doc?.module, ...strings(doc?.exports?.['.'] ?? doc?.exports), 'index.js'].filter((e) => typeof e === 'string');
      for (const entry of entries) {
        const there = await disk.findLoose(join(pkg, entry));
        if (there) return open(there, how);
      }
      if (dir === '.' || dir === '') return;
    }
  }

  const owner = (rel) => pluginOf(rel, plugins);
  const from = (rel) => given ?? (personal ? [] : placesOf(rel, owner(rel)));
  for (const { rel, when, command } of autoruns) await readCommand(command, owner(rel), from(rel), when);
  for (const { rel, name, command, server } of mcp) {
    const own = owner(rel);
    const cwd = typeof server?.cwd === 'string' ? [join(own, plainPaths(`${server.cwd}/`))] : [];
    await readCommand(command, own, [...cwd, ...from(rel)], `MCP server '${name}'`);
  }
  for (const rel of programs) {
    const there = await disk.find(rel);
    if (there) open(there, { plugin: owner(rel), runs: !PROSE_NAME.test(there) });
  }
  await drain();
  // Documents do not take the place of code.
  for (const [rel, plugin, when] of prose.splice(0)) if (files.size < mostFiles) files.add(rel), queue.push([rel, plugin, when]);
  queue.length = 0;

  // Last, what the agent is told to run, with a limit of its own. A mention is not enough, and only the very file counts.
  mostWords = words + MAX_TOLD_WORDS;
  mostFiles = files.size + MAX_FILES;
  for (const [rel, text] of texts) {
    const plugin = owner(rel);
    const plain = plainPaths(text);
    const told = namesRun(plain, 'text');
    // Codex calls it PLUGIN_ROOT.
    if (text.includes('PLUGIN_ROOT')) {
      for (const [, name] of text.matchAll(/PLUGIN_ROOT\}?["']?[\\/]([^\s"'`;|&<>(){}]{1,300})/g)) if (CODE_NAME.test(tidy(name))) told.add(tidy(name.replace(/\\/g, '/')));
    }
    const places = placesOf(rel, plugin);
    for (const word of told) {
      if (shipped || !IN_PACKAGES.test(word)) await openWord(word, places, { plugin, runs: true, loose: true, told: true });
    }
  }
  await drain();
  for (const [rel] of prose) if (files.size < mostFiles) files.add(rel);

  return { files: [...files], run, lost: [...lost], met, packages, derived, launches, cut: cut || disk.cut, unread: disk.unread };
}

const strings = (value, depth = 0) => (typeof value === 'string' ? [value] : value && typeof value === 'object' && depth < 4 ? Object.values(value).slice(0, 20).flatMap((v) => strings(v, depth + 1)) : []);

/** The plugin a file belongs to: the nearest folder that is one. Empty when it is the whole folder, or there is none. */
export function pluginOf(rel, plugins) {
  const above = plugins.filter((p) => p !== '.' && p !== '' && rel.startsWith(`${p}/`));
  return above.sort((a, b) => b.length - a.length)[0] ?? '';
}

/** Where a command written in `rel` may be started from: its plugin, the project, or the folder it is in. */
export function placesOf(rel, plugin) {
  const project = rel.replace(/(?:^|\/)(?:\.[\w-]+|hooks|monitors|commands|agents)\/.*$|(?:^|\/)[^/]+$/, '');
  return [...new Set([plugin, project, '', path.posix.dirname(rel)])];
}

// ---------- imports of instruction files ----------

const IMPORT = /(?:^|\s)@((?:\\ |[^\s\\]){1,500})/g;
const MAX_IMPORTS = 100;
const MAX_NAMES = 10_000;

/**
 * Files that instruction files pull in with `@path`, and the ones those pull in. Claude Code reads them
 * together with the file that names them, four steps deep.
 *
 * @param {string} root a real path
 * @param {Map<string, string>} texts instruction files, by path
 * @param {(rel: string) => Promise<string|null>} read reads and judges a file, and returns its text
 * @param {{ parts?: Object, places?: (rel: string) => string[] }} [options] `parts` from `collect` save looking at the
 *   disk. `places` are more folders a path in that file can start from
 * @returns {Promise<Array<{ rel: string, why: string }>>} imports that lead out of the folder checked
 */
export async function followImports(root, texts, read, { parts = {}, places = () => [] } = {}) {
  const disk = finder(root, parts);
  const unread = [];
  const seen = new Set(texts.keys());
  const looked = new Set();
  let ahead = [...texts];
  for (let step = 0; step < 5 && ahead.length > 0; step += 1) {
    const next = [];
    for (const [rel, text] of ahead) {
      const { target } = text.includes('@') && disk.isLinked(rel) ? await follow(root, rel) : {};
      // Behind a link, a path counts from the file that holds it.
      const from = new Set([path.posix.dirname(rel), ...(target ? [path.posix.dirname(relativeTo(root, target))] : []), ...places(rel)]);
      for (const [, raw] of text.matchAll(IMPORT)) {
        const name = raw.replace(/\\ /g, ' ');
        for (const word of new Set([name, tidy(name, '.,:;!?)]`*_\'"'), name.replace(/#.*$/, '')])) {
          if (looked.has(`${rel} ${word}`)) continue;
          if (looked.size >= MAX_NAMES) {
            if (looked.size === MAX_NAMES) looked.add(''), unread.push({ rel, why: `only the first ${MAX_NAMES} names with an @ were looked up` });
            continue;
          }
          looked.add(`${rel} ${word}`);
          const found = await importedFile(root, word, from, disk);
          if (!found) continue;
          if (found.why) unread.push({ rel: `@${word}`, why: `imported by ${rel}, ${found.why}` });
          else if (!seen.has(found.rel) && seen.size < MAX_IMPORTS + texts.size) {
            seen.add(found.rel);
            const body = await read(found.rel);
            if (body !== null) next.push([found.rel, body]);
          } else if (!seen.has(found.rel)) unread.push({ rel: `@${word}`, why: `imported by ${rel}, after ${MAX_IMPORTS} others` });
          break;
        }
      }
    }
    ahead = next;
  }
  return unread;
}

/** Most words with an @ are people, packages or decorators, so a name only counts when that file is there. */
async function importedFile(root, word, from, disk) {
  if (!word || word.includes('\0') || /^[\\/]{2}/.test(word)) return null;
  const absolute = word.startsWith('~/') ? path.join(homedir(), word.slice(2)) : path.isAbsolute(word) ? word : null;
  for (const dir of absolute ? [''] : from) {
    const rel = absolute ?? path.posix.normalize(path.posix.join(dir, word));
    if (!absolute && !leaves(rel)) {
      const { behind } = disk;
      const there = await disk.find(rel);
      if (there) return holdsSecrets(there) ? { why: 'which can hold secrets' } : { rel: there };
      if (disk.behind > behind) return { why: 'through a link that was not followed' };
      continue;
    }
    const { target, info, why } = await follow(root, rel);
    if (info?.isFile()) return holdsSecrets(relativeTo(root, target)) ? { why: 'which can hold secrets' } : { rel: relativeTo(root, target) };
    if (why === 'network') return { why: 'which is on another computer' };
    if (why === 'secret') return { why: 'which can hold secrets' };
    if (why === 'outside' && (!target || (await stat(target).then((s) => s.isFile(), () => false)))) return { why: 'which is outside this folder' };
  }
  return null;
}
