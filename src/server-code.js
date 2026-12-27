import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { claudeDir } from './claude-dir.js';
import { DATA_NAME, givenToRun, pythonImports, scriptsOf, WORKSPACES } from './follow.js';
import { parseJsonc } from './jsonc.js';
import { relativeStrings } from './mods.js';
import { holdsSecrets, within } from './paths.js';
import { loadsExtraCode } from './patterns.js';
import { nestedCommands, withoutWrapper } from './shell-commands.js';
import { elsewhere } from './skill-finder.js';
import { clean } from './text.js';

/**
 * The local code behind an MCP server: the files its commands name, and those that Node, Python and npm
 * find for a name such as `build/index`, `-m tools.server` or `npm run mcp`. What such a file loads in turn
 * is not followed.
 */

const MAX_SCRIPT_BYTES = 64 * 1024 * 1024;
/** Enough for every real command. One with more was written to take long. */
const MAX_WORDS = 1000;
const MAX_FOLDERS = 20;
/** One script of a package.json can start another. */
const MAX_SCRIPTS = 20;
/** Many names in many folders take minutes to look for, and this runs whenever a session starts. */
const MAX_LOOKS = 10_000;
/** Part of an approval when one of these limits was reached, so that the rest is not taken for checked. */
const CUT = 'a command that is too long to follow';
const SCRIPT = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|ps1|bat|cmd|rb|pl|php|jar|json|toml|ya?ml)$/i;
/** Tried after a name without one. Which of them is taken first depends on the program, so every one that exists counts. */
const ENDINGS = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx'];
const PROGRAM = /^(?:node|nodejs|bun|deno|tsx|ts-node|python[\d.]*|py|uv|perl|ruby|php|lua|(?:ba|z|da|k|fi)?sh|pwsh|powershell)(?:\.exe)?$/i;
const FOLDER_OPTION = /^(?:--(?:prefix|cwd|directory|dir)|-C)$/;
/** `node -e "..."`: the code is in the command itself. */
const INLINE_CODE = /\b(?:node|nodejs|bun|deno|python[\d.]{0,5}|py|perl|ruby|php)(?:\.exe)?(?: -[^ ]+)*? -{1,2}(?:e|c|p|pe|eval|print) /;
const CODE_OPTION = /^-{1,2}(?:e|c|p|pe|eval|print)$/;
/** `server.py:app` and `tools.server:app`, as uvicorn and fastmcp take them. */
const ENTRY_POINT = /^(?:(.+\.py)|([A-Za-z_][\w.]*)):\w+$/;
/** What a server writes itself while it works. */
const OWN_DATA = /\.(?:db\d?|sqlite\d?|duckdb|log|jsonl)$/i;
/** In front of a file with keys: `--env-file .env`, `source .env`. */
const TAKES_KEYS = /^(?:-{1,2}[\w-]{0,40}(?:env|secret|cred|key|token|cert)[\w-]{0,40}|source|\.)$/i;

/**
 * @param {{ command?: string, args: string[], headersHelper?: string, env?: Object, cwd?: string, bases: string[], setUpIn?: string, source?: string, home?: string }} s
 *   `bases` are the folders its commands can be started from, and `setUpIn` the one with its settings when that is not the first
 * @returns {Promise<Map<string, string>>} the hash of each part, by a name that a person can read
 */
export async function localCode({ command, args, headersHelper, env, cwd, bases, setUpIn = bases[0], source, home = homedir() }) {
  const found = new Map();
  const seen = new Set();
  const disk = diskNear(bases);
  const upTo = (max, list) => {
    if (list.length > max) disk.cut();
    return list.slice(0, max);
  };
  const add = async (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const { size } = await stat(file);
    const short = clean(path.basename(file), 60);
    // Two files can have the same name.
    const name = [short, `${clean(path.basename(path.dirname(file)), 60)}/${short}`, file].find((n) => !found.has(`the file ${n}`));
    const bytes = size > MAX_SCRIPT_BYTES ? null : await readFile(file).catch(() => null);
    found.set(`the file ${name}`, bytes ? createHash('sha256').update(bytes).digest('hex') : `size ${size}`);
  };
  const valueOf = { CLAUDE_PLUGIN_ROOT: bases[0], PLUGIN_ROOT: bases[0], CLAUDE_PROJECT_DIR: bases[0], HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: claudeDir(home) };
  /** With the folders that variables stand for. Any other variable counts when it is set or has a default. */
  const expand = (w) =>
    w
      .replace(/^["']|["']$/g, '')
      .replace(/^~(?=[\\/])/, () => home)
      .replace(/\$(?:\{(\w+)(?::-([^{}]*))?\}|(\w+))/g, (all, name = '', other, plain = name) => (Object.hasOwn(valueOf, plain) ? valueOf[plain] : (name && (process.env[name] ?? other)) || all));
  const modules = typeof env?.PYTHONPATH === 'string' ? env.PYTHONPATH.split(path.delimiter).filter(Boolean).slice(0, MAX_FOLDERS).map(expand) : [];

  /** The program itself, when it comes with the server. One of the system or in the home folder is updated by others. */
  const isOwn = (program) => /[\\/]/.test(program) && (!path.isAbsolute(program) || (path.relative(home, setUpIn) !== '' && within(setUpIn, program)));

  /** `line` is the same command as a shell reads it. */
  const read = async (words, line, places) => {
    const names = upTo(MAX_WORDS, [...new Set(words.flatMap((w) => [w, ...(/\s/.test(w) ? w.split(/\s+/) : []), ...(w.includes('=') ? [w.slice(w.indexOf('=') + 1)] : [])]))]).map(expand);
    const commands = upTo(MAX_WORDS, commandsIn(line, disk)).map((command) => readCommand(command, expand));
    const folders = commands.flatMap((c) => c.folders);
    const keys = new Set(commands.flatMap((c) => c.keys));
    const from = await changed(disk, places, folders);
    // `uv --directory ./server run main.py`: a folder in the arguments is where the next file is.
    const near = [...from, ...(await changed(disk, bases, names.filter((n) => /[\\/.]/.test(n)))).filter((dir) => !from.includes(dir))];
    for (const name of names) {
      // A program such as /usr/bin/node is updated by the system. Only files that belong to the server count.
      if (!SCRIPT.test(name) && (path.isAbsolute(name) || !/^\.{1,2}[\\/]/.test(name))) continue;
      if (keys.has(name) || OWN_DATA.test(name)) continue;
      const file = await firstFile(disk, near.map((place) => path.resolve(place, name)));
      if (file) await add(file);
    }
    for (const { text, program, loads } of commands) {
      const programs = isOwn(program) ? ['', '.exe', '.cmd', '.bat'].map((end) => program + end) : [];
      for (const name of new Set([...givenToRun(text), ...programs, ...loads])) {
        if (folders.includes(name) || PROGRAM.test(path.basename(name)) || keys.has(name)) continue;
        const python = /\.py$/.test(name) ? [...modules, 'src'].flatMap((dir) => from.map((place) => path.resolve(place, dir))) : [];
        for (const file of await behind(disk, name, [...from, ...python])) await add(file);
      }
      // In a repository with several packages, the script can be one of any of them.
      for (const name of WORKSPACES.test(text) ? [] : scriptsOf(text)) await runScript(name, from);
    }
  };

  const ran = new Set();
  const runScript = async (name, places) => {
    for (const place of places) {
      const file = path.join(place, 'package.json');
      const scripts = (await readJson(disk, file))?.scripts;
      if (typeof scripts?.[name] !== 'string') continue;
      if (ran.has(`${file}\0${name}`)) return;
      if (ran.size >= MAX_SCRIPTS) return disk.cut();
      ran.add(`${file}\0${name}`);
      const lines = [`pre${name}`, name, `post${name}`].map((n) => scripts[n]).filter((text) => typeof text === 'string');
      found.set(`the script ${clean(name, 60)} in package.json${found.has(`the script ${clean(name, 60)} in package.json`) ? ` of ${place}` : ''}`, createHash('sha256').update(JSON.stringify(lines)).digest('hex'));
      for (const text of lines) await read([text], text, [place]);
      return;
    }
  };

  const places = [...(cwd ? bases.map((b) => path.resolve(b, cwd)) : []), ...bases];
  const words = [command, ...args].filter((w) => typeof w === 'string');
  await read(words, upTo(MAX_WORDS, words).map(quoted).join(' '), places);
  for (const [name, value] of Object.entries(env ?? {})) if (loadsExtraCode(name, value)) await read([String(value)], `node ${value}`, places);
  // Claude Code starts the helper of a server in the user's settings from its own folder.
  if (headersHelper) await read([headersHelper], headersHelper, source === 'user' ? [claudeDir(bases[0]), ...places] : places);
  if (disk.isCut()) found.set(CUT, '');
  return found;
}

/** Is any code among these parts, or in the command itself? Otherwise a change to the code goes unnoticed. */
export const coversCode = (parts, line) => !(CUT in parts) && (INLINE_CODE.test(`${line.slice(0, 500)} `) || Object.keys(parts).some((name) => name.startsWith('the file ') && !DATA_NAME.test(name)));

const slashes = (text) => text.replace(/\\(?=[\w.@-])/g, '/');
const quoted = (word) => `"${slashes(word).replace(/"/g, '\\"')}"`;

function commandsIn(line, disk) {
  try {
    return nestedCommands(slashes(line)).flatMap((part) => part.commands);
  } catch {
    disk.cut(); // too long to be read
    return [];
  }
}

/**
 * What matters about one command: its `text` without the folder of the program, that `program`, the `folders` it
 * changes to, what it `loads` without a name that can be seen in the text, and files that only hold `keys`.
 */
function readCommand(command, expand) {
  const texts = command.words.map((w) => expand(w.text));
  const [folders, loads, keys] = [[], [], []];
  let runner = '';
  texts.forEach((w, i) => {
    const name = path.posix.basename(w);
    if (PROGRAM.test(name)) runner = name;
    const folder = FOLDER_OPTION.test(w) || (i === 0 && /^(?:cd|pushd|Set-Location)$/i.test(w)) ? texts[i + 1] : /^--(?:prefix|cwd|directory|dir)=(.+)$/.exec(w)?.[1];
    if (folder) folders.push(folder);
    const [, file, module] = ENTRY_POINT.exec(w) ?? [];
    if (file ?? module) loads.push(file ?? `${module.replaceAll('.', '/')}.py`);
    if (CODE_OPTION.test(w)) loads.push(...loadedBy(runner, texts[i + 1] ?? ''));
    const [, option, value] = /^(-[^=]*)=(.+)$/.exec(w) ?? [null, texts[i - 1] ?? '', w];
    if (TAKES_KEYS.test(option) && holdsSecrets(value)) keys.push(value);
  });
  const text = texts.map((w) => (PROGRAM.test(path.posix.basename(w)) ? path.posix.basename(w) : /\s/.test(w) ? `"${w}"` : w)).join(' ');
  return { text, program: expand(withoutWrapper(command).words[0]?.text ?? ''), folders, loads, keys };
}

/** Local files that code in the command itself loads, as in `python -c "from tools.server import main; main()"`. */
function loadedBy(program, code) {
  if (/^py/i.test(program)) return pythonImports(code.replaceAll(';', '\n')).flatMap((name) => [`${name}.py`, `${name}/__init__.py`]);
  return /^(?:node|bun|deno|ts)/i.test(program) ? [...relativeStrings(code)] : [];
}

/** The places after each of these changes of folder, the last one first. */
async function changed(disk, places, folders) {
  let out = [...new Set(places)];
  for (const folder of new Set(folders)) {
    if (out.length > MAX_FOLDERS) {
      disk.cut();
      break;
    }
    const next = [];
    for (const dir of out.map((place) => path.resolve(place, folder))) if (await disk.isFolder(dir)) next.push(dir);
    out = [...new Set([...next, ...out])];
  }
  return out;
}

/** What Node or Python takes for a name: the file, one with an ending, or what a folder starts with. */
async function behind(disk, name, places) {
  for (const place of new Set(places)) {
    const at = path.resolve(place, name);
    const files = await existing(disk, [at]);
    if (files.length === 0 && !SCRIPT.test(name)) files.push(...(await existing(disk, ENDINGS.map((end) => at + end))));
    if (files.length === 0 && (await disk.isFolder(at))) {
      const main = (await readJson(disk, path.join(at, 'package.json')))?.main;
      const start = typeof main === 'string' ? await firstFile(disk, [main, ...ENDINGS.map((end) => main + end), ...ENDINGS.map((end) => `${main}/index${end}`)].map((f) => path.resolve(at, f))) : null;
      files.push(...(start ? [start] : await existing(disk, [...ENDINGS.map((end) => `index${end}`), '__main__.py'].map((f) => path.join(at, f)))));
    }
    if (files.length > 0) return files;
  }
  return [];
}

/**
 * Looks at files for one server. Not on another machine, because asking for a name there already sends it the
 * user's Windows login, and the server can be in a project that nobody has approved. And not without end.
 * `cut` notes that something was left out.
 * @param {string[]} bases folders that the server can be started from
 */
export function diskNear(bases) {
  let left = MAX_LOOKS;
  let isCut = false;
  const look = (p) => {
    if (!bases.some((base) => !elsewhere(p, base))) return Promise.resolve(null);
    left -= 1;
    return left < 0 ? Promise.resolve(null) : stat(p).catch(() => null);
  };
  return {
    isFile: async (p) => (await look(p))?.isFile() ?? false,
    isFolder: async (p) => (await look(p))?.isDirectory() ?? false,
    read: async (p) => ((await look(p))?.isFile() ? readFile(p, 'utf8').catch(() => '') : ''),
    cut: () => void (isCut = true),
    isCut: () => isCut || left < 0,
  };
}

const readJson = async (disk, file) => {
  try {
    return parseJsonc(await disk.read(file));
  } catch {
    return null;
  }
};

async function firstFile(disk, files) {
  for (const file of new Set(files)) if (await disk.isFile(file)) return file;
  return null;
}

async function existing(disk, files) {
  const out = [];
  for (const file of files) if (await disk.isFile(file)) out.push(file);
  return out;
}
