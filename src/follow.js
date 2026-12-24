import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseJsonc } from './jsonc.js';
import { candidates, relativeStrings } from './mods.js';
import { follow, holdsSecrets, onDisk, relativeTo, within } from './paths.js';
import { realPath } from './skill-finder.js';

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

const CODE_NAME = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|ps1|psm1|bat|cmd|vbs|rb|pl|php|lua)$/i;
/** Text a script may hand to the agent. */
const PROSE_NAME = /\.(?:mdx?|mdc|txt)$/i;
/** The folder in front of a path, when it is a variable: `${CLAUDE_PLUGIN_ROOT}/`, `"$DIR"/`, `%DIR%/`. */
const VARIABLE = /(["']?)(?:\$\{?\w{1,80}(?::-[^}\n]{0,80})?\}?|\$env:\w{1,80}|%\w{1,80}%|~)\1\//g;
const BREAKS = /[\s"'`;|&<>()=,{}[\]]+/;
const PROGRAM = String.raw`(?:(?:ba|z|da|k|fi)?sh|source|\.|node|nodejs|bun|deno|tsx|ts-node|python[\d.]{0,5}|uv|perl|ruby|php|lua|pwsh|powershell|exec|sudo|nohup)(?:\.exe)?`;
const RUNS = new RegExp(String.raw`(?:^|[\s\x60"'(;|&$])${PROGRAM}(?:[ \t]+-{1,2}[\w-]{1,30}(?:=[^\s"']{0,80})?){0,6}[ \t]+(?:run[ \t]+)?["']?([^\s"'\x60;|&<>()]{1,300})|(?:^|[\s\x60"'(;|&])(\.{1,2}[\\/][^\s"'\x60;|&<>()]{1,300})`, 'gm');
const PACKAGE_MANAGER = /\b(npm|pnpm|yarn|bun)(?:\.cmd)?((?:[ \t]+[^\s;|&"'`]{1,200}){1,12})/g;
const NODE_RUN = /\bnode[ \t]+--run[ \t=]+["']?([\w:.-]{1,100})/g;
const PYTHON_IMPORT = /^[ \t]*(?:from[ \t]+(\.{0,3}[\w.]{0,200})[ \t]+import[ \t]+([\w, \t]{1,300})|import[ \t]+([\w., \t]{1,300}))/gm;
const PACKAGE_IMPORT = /\b(?:from|import|require)\s{0,3}\(?\s{0,3}(["'])((?:@[\w.-]{1,100}\/)?[\w-][\w.-]{0,100})(\/[\w.@/-]{1,200})?\1/g;
const FOLDER_CHANGE = /(?:\b(?:cd|pushd|Set-Location)|[ \t](?:--prefix|--cwd|--directory|--dir|-C))[ \t=]+["']?([^\s"';|&<>()]{1,300})/g;

const COMMENT = /^[ \t]*(?:#(?!!)|\/\/|\/?\*|REM\b)[^\n]*/gim;
/** Data that a command may name. Nobody starts it, unless the command does so in so many words. */
const DATA_NAME = /\.(?:json[5c]?|ya?ml|toml|lock|xml|html?|css|csv|tsv|log|png|jpe?g|gif|svg|ico|webp|pdf)$/i;

/** Without the punctuation of the sentence it stood in. A loop, because a pattern would take minutes on a million dots. */
function tidy(word, ends = '.,:') {
  let end = word.length;
  while (end > 0 && ends.includes(word[end - 1])) end -= 1;
  return word.slice(0, end);
}
const plainPaths = (text) => text.replace(/\\/g, '/').replace(/%~dp0\/?/gi, '').replace(VARIABLE, '$1');
/** The user's home folder at the start of a path. Marked with a character no file name has, as its real name can hold spaces. */
const HOME = /(["']?)(?:~|\$\{?(?:HOME|USERPROFILE)\}?|\$env:(?:HOME|USERPROFILE)|%USERPROFILE%)\1\//gi;
const AT_HOME = '\x01/';
/** Git Bash on Windows writes C:/ as /c/. */
const withDrives = (text) => (process.platform === 'win32' ? text.replace(/(?<![\w.:/])\/([a-z])\//gi, '$1:/') : text);
const wordsIn = (plain) => new Set(plain.split(BREAKS).filter((w) => w.length <= 1000 && /\w/.test(w)).map((w) => tidy(w)));

/** Files that text says to run, whatever their names end in: `bash scripts/setup`, `./start`. */
export function namesRun(text) {
  return new Set([...text.matchAll(RUNS)].map((m) => tidy(m[1] ?? m[2])).filter((w) => /\w/.test(w)));
}

/**
 * The files behind everything that starts by itself, in the order they were found.
 *
 * @param {string} root a real path
 * @param {{ autoruns: Array, mcp: Array, programs: string[], plugins: string[], listed: string[], walked: Set<string>, closed: Set<string> }} parts from `collect`
 * @param {{ shipped?: boolean, texts?: Map<string, string>, stopAt?: RegExp, personal?: boolean }} [options] `shipped` also follows packages in a
 *   node_modules folder, for something that is not installed yet: then npm did not put them there. `texts` are
 *   instructions that may tell the agent to run a file of the plugin. `stopAt` matches files to open without
 *   following what they load. `personal` means `root` is the user's home folder, where commands are started from
 *   some project: then only a path from the home folder counts, and not a file that happens to have that name.
 * @returns {Promise<{ files: string[], derived: Array<{ rel: string, when: string, command: string }>, cut: boolean, unread: Array }>}
 *   `derived` is what `npm run` and the like start in turn. `cut` means there were more files than are followed.
 */
export async function startedFiles(root, { autoruns, mcp, programs, plugins, listed, walked, closed }, { shipped = false, texts = new Map(), stopAt, personal = false } = {}) {
  const known = new Set(listed);
  const byName = new Map();
  for (const rel of listed) {
    const name = path.posix.basename(rel);
    if (!CODE_NAME.test(name)) continue;
    if (byName.has(name)) byName.get(name).push(rel);
    else byName.set(name, [rel]);
  }
  const unread = [];
  const derived = [];
  const files = new Set();
  const missing = new Set();
  const queue = [];
  const prose = [];
  let looks = 0;
  let words = 0;
  let cut = false;

  /** The file at `rel`, if it is one that may be read. */
  const exists = async (rel) => {
    if (known.has(rel)) return true;
    if (missing.has(rel) || rel === '.' || rel.startsWith('..')) return false;
    // Almost every name is of nothing, and the list of folders knows that without looking at the disk.
    let at = rel;
    let above = path.posix.dirname(at);
    while (above !== '.' && !walked.has(above)) [at, above] = [above, path.posix.dirname(above)];
    if (walked.has(above === '.' ? '' : above) && !closed.has(at)) return false;
    if ((looks += 1) > MAX_LOOKS) return (cut = true), false;
    const { info, why } = await follow(root, rel);
    if (why && why !== 'missing') unread.push({ rel, why });
    if (info?.isFile()) return known.add(rel), true;
    missing.add(rel);
    return false;
  };
  const open = (rel, plugin, last = false) => {
    // `cat .env` prints a secret of whoever runs it. It says nothing about the command that is not in the command.
    if (files.has(rel) || holdsSecrets(rel)) return;
    if (last) return void prose.push([rel, plugin]);
    if (files.size >= MAX_FILES) return void (cut = true);
    files.add(rel);
    queue.push([rel, plugin]);
  };
  const join = (...at) => path.posix.normalize(path.posix.join(...at));

  /** Open what a word names, seen from any of `places`. `loose` also tries the endings Node would. */
  const openWord = async (word, places, plugin, loose = false) => {
    // The endings Node tries make a word many times as much work.
    if ((words += loose ? 5 : 1) > MAX_WORDS) return void (cut = true);
    let name = tidy(word);
    if (!name || name.includes('\0') || name.length > 1000) return;
    if (name.startsWith(AT_HOME)) places = ['.'], (name = name.slice(AT_HOME.length));
    else if (/^(?:[A-Za-z]:)?\/(?!\/)/.test(name) && (looks += 1) < MAX_LOOKS) {
      const real = await realPath(name);
      if (within(root, real) && real !== root) places = ['.'], (name = relativeTo(root, real));
      else name = name.replace(/^(?:[A-Za-z]:)?\/+/, '');
    }
    if (places.length === 0) return;
    for (const place of places) {
      for (const rel of loose ? candidates(join(place, name)) : [join(place, name)]) if (await exists(rel)) return open(rel, plugin, PROSE_NAME.test(rel));
    }
    // Paths are often put together from pieces: path.join(here, 'lib', 'x.js').
    const same = CODE_NAME.test(name) ? (byName.get(path.posix.basename(name)) ?? []).filter((rel) => !plugin || rel.startsWith(`${plugin}/`)) : [];
    if (same.length <= 3) for (const rel of same) open(rel, plugin);
  };

  const ran = new Set();
  /** Everything a command line starts: files it names, and scripts of a package.json. */
  const readCommand = async (command, plugin, places, when, depth = 0) => {
    const slashes = command.replace(/\\/g, '/');
    const plain = plainPaths(withDrives(personal ? slashes.replace(HOME, AT_HOME) : slashes));
    const at = [...places];
    for (const [, dir] of plain.matchAll(FOLDER_CHANGE)) at.unshift(...(dir.startsWith(AT_HOME) ? [dir.slice(AT_HOME.length)] : places.map((p) => join(p, dir))));
    const quoted = [...plain.matchAll(/"([^"\n]{1,300})"|'([^'\n]{1,300})'/g)].map((m) => m[1] ?? m[2]).filter((w) => w.includes(' '));
    const run = namesRun(plain);
    for (const word of new Set([...wordsIn(plain), ...quoted])) if (run.has(word) || !DATA_NAME.test(word)) await openWord(word, at, plugin, run.has(word) || word.includes('/'));

    for (const name of scriptsOf(plain)) {
      for (const place of new Set(at)) {
        const pkg = join(place, 'package.json');
        if (ran.has(`${pkg} ${name}`) || depth > 5 || !(await exists(pkg))) continue;
        ran.add(`${pkg} ${name}`);
        const doc = await readFile(onDisk(root, pkg), 'utf8').then(parseJsonc).catch(() => null);
        for (const key of [`pre${name}`, name, `post${name}`]) {
          const body = doc?.scripts?.[key];
          if (typeof body !== 'string') continue;
          derived.push({ rel: pkg, when, command: body });
          await readCommand(body, plugin, [place, ...at], when, depth + 1);
        }
      }
    }
  };

  const owner = (rel) => pluginOf(rel, plugins);
  const from = (rel) => (personal ? [] : placesOf(rel, owner(rel)));
  for (const { rel, when, command } of autoruns) await readCommand(command, owner(rel), from(rel), when);
  for (const { rel, name, command, server } of mcp) {
    const own = owner(rel);
    const cwd = typeof server?.cwd === 'string' ? [join(own, plainPaths(`${server.cwd}/`))] : [];
    await readCommand(command, own, [...cwd, ...from(rel)], `MCP server '${name}'`);
  }
  for (const rel of programs) if (await exists(rel)) open(rel, owner(rel));
  for (const [rel, text] of texts) {
    if (!text.includes('CLAUDE_PLUGIN_ROOT')) continue;
    const run = namesRun(plainPaths(text));
    for (const [, name] of text.matchAll(/CLAUDE_PLUGIN_ROOT\}?["']?[\\/]([^\s"'`;|&<>(){}]{1,300})/g)) {
      const word = tidy(name.replace(/\\/g, '/'));
      if (CODE_NAME.test(word) || run.has(word)) await openWord(word, [owner(rel)], owner(rel));
    }
  }

  while (queue.length > 0) {
    const [rel, plugin] = queue.shift();
    const { size } = await stat(onDisk(root, rel)).catch(() => ({ size: Infinity }));
    // Text is worth judging when a script hands it to the agent, but nothing in it is started.
    if (size > MAX_BYTES || PROSE_NAME.test(rel) || stopAt?.test(rel)) continue;
    const text = await readFile(onDisk(root, rel), 'utf8').catch(() => '');
    const dir = path.posix.dirname(rel);
    const near = personal ? [dir] : [...new Set([dir, plugin, ''])];
    for (const name of relativeStrings(text)) if (!DATA_NAME.test(name)) await openWord(name, [dir], plugin, true);
    // A backslash is a folder in `scripts\run.ps1` and the end of a line in "scripts/run.sh\n".
    // Comments name files too, but do not start them.
    const live = text.replace(COMMENT, '');
    for (const plain of new Set([plainPaths(live), plainPaths(live.replace(/\\[nrt"'`]/g, ' '))])) {
      for (const word of wordsIn(plain)) if (CODE_NAME.test(word) || PROSE_NAME.test(word)) await openWord(word, near, plugin);
      for (const word of namesRun(plain)) await openWord(word, near, plugin, true);
    }
    if (/\.py$/i.test(rel)) for (const name of pythonImports(text)) for (const end of ['.py', '/__init__.py']) if (await exists(join(dir, name + end))) open(join(dir, name + end), plugin);
    if (shipped) for (const [, , name, inner = ''] of text.matchAll(PACKAGE_IMPORT)) await openPackage(name, inner, dir, plugin);
  }

  // Last, so that documents do not take the place of code.
  for (const [rel, plugin] of prose) open(rel, plugin);

  /** The file Node would load for a package name, from the nearest node_modules inside the folder checked. */
  async function openPackage(name, inner, from, plugin) {
    for (let dir = from; ; dir = path.posix.dirname(dir)) {
      const pkg = join(dir, 'node_modules', name);
      const doc = (await exists(`${pkg}/package.json`)) ? await readFile(onDisk(root, `${pkg}/package.json`), 'utf8').then(parseJsonc).catch(() => null) : null;
      const entries = inner ? [inner] : [doc?.main, doc?.module, ...strings(doc?.exports?.['.'] ?? doc?.exports), 'index.js'].filter((e) => typeof e === 'string');
      for (const entry of entries) for (const rel of candidates(join(pkg, entry))) if (await exists(rel)) return open(rel, plugin);
      if (dir === '.' || dir === '') return;
    }
  }
  return { files: [...files], derived, cut, unread };
}

const strings = (value, depth = 0) => (typeof value === 'string' ? [value] : value && typeof value === 'object' && depth < 4 ? Object.values(value).slice(0, 20).flatMap((v) => strings(v, depth + 1)) : []);

/** The plugin a file belongs to: the nearest folder that is one. Empty when it is the whole folder, or there is none. */
export function pluginOf(rel, plugins) {
  const above = plugins.filter((p) => p !== '.' && p !== '' && rel.startsWith(`${p}/`));
  return above.sort((a, b) => b.length - a.length)[0] ?? '';
}

/** Where a command written in `rel` may be started from: its plugin, the project, or the folder it is in. */
function placesOf(rel, plugin) {
  const project = rel.replace(/(?:^|\/)(?:\.[\w-]+|hooks|monitors|commands|agents)\/.*$|(?:^|\/)[^/]+$/, '');
  return [...new Set([plugin, project, '', path.posix.dirname(rel)])];
}

/** The package.json scripts a command line starts. */
function scriptsOf(plain) {
  const out = [...plain.matchAll(NODE_RUN)].map((m) => tidy(m[1]));
  for (const [, tool, rest] of plain.matchAll(PACKAGE_MANAGER)) {
    const list = rest.trim().split(/[ \t]+/);
    let given = false;
    for (let i = 0; i < list.length; i += 1) {
      const w = list[i];
      if (/^(?:--prefix|--cwd|--dir|-C|-w|--workspace|--filter|-F)$/.test(w)) i += 1;
      else if (w.startsWith('-')) continue;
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
function pythonImports(text) {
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

// ---------- imports of instruction files ----------

const IMPORT = /(?:^|\s)@((?:\\ |[^\s\\]){1,500})/g;
const MAX_IMPORTS = 100;
const MAX_NAMES = 2_000;

/**
 * Files that instruction files pull in with `@path`, and the ones those pull in. Claude Code reads them
 * together with the file that names them, four steps deep.
 *
 * @param {string} root a real path
 * @param {Map<string, string>} texts instruction files, by path
 * @param {(rel: string) => Promise<string|null>} read reads and judges a file, and returns its text
 * @returns {Promise<Array<{ rel: string, why: string }>>} imports that lead out of the folder checked
 */
export async function followImports(root, texts, read) {
  const unread = [];
  const seen = new Set(texts.keys());
  const looked = new Set();
  let ahead = [...texts];
  for (let step = 0; step < 5 && ahead.length > 0; step += 1) {
    const next = [];
    for (const [rel, text] of ahead) {
      const { target } = await follow(root, rel);
      // Behind a link, a path counts from the file that holds it.
      const from = new Set([path.posix.dirname(rel), ...(target ? [path.posix.dirname(relativeTo(root, target))] : [])]);
      for (const [, raw] of text.matchAll(IMPORT)) {
        const name = raw.replace(/\\ /g, ' ');
        for (const word of new Set([name, tidy(name, '.,:;!?)]')])) {
          if (looked.has(`${rel} ${word}`) || looked.size >= MAX_NAMES) continue;
          looked.add(`${rel} ${word}`);
          const found = await importedFile(root, word, from);
          if (!found) continue;
          if (found.why) unread.push({ rel: `@${word}`, why: `imported by ${rel}, ${found.why}` });
          else if (!seen.has(found.rel) && seen.size < MAX_IMPORTS + texts.size) {
            seen.add(found.rel);
            const body = await read(found.rel);
            if (body !== null) next.push([found.rel, body]);
          }
          break;
        }
      }
    }
    ahead = next;
  }
  return unread;
}

/** Most words with an @ are people, packages or decorators, so a name only counts when that file is there. */
async function importedFile(root, word, from) {
  if (!word || word.includes('\0') || /^[\\/]{2}/.test(word)) return null;
  const isFile = (p) => stat(p).then((s) => s.isFile(), () => false);
  const absolute = word.startsWith('~/') ? path.join(homedir(), word.slice(2)) : path.isAbsolute(word) ? word : null;
  for (const dir of from) {
    const full = absolute ?? path.join(root, dir, word);
    const rel = relativeTo(root, absolute ? await realPath(full) : full);
    if (rel.startsWith('../') || path.isAbsolute(rel)) {
      if (await isFile(full)) return { why: 'which is outside this folder' };
    } else {
      const { info, why } = await follow(root, rel);
      if (info?.isFile()) return holdsSecrets(rel) ? { why: 'which can hold secrets' } : { rel };
      if (why && why !== 'missing') return { why: 'through a link that was not followed' };
    }
    if (absolute) break;
  }
  return null;
}
