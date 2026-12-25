import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { claudeDir } from './claude-dir.js';
import { DATA_NAME, givenToRun, scriptsOf, WORKSPACES } from './follow.js';
import { parseJsonc } from './jsonc.js';
import { holdsSecrets } from './paths.js';
import { nestedCommands } from './shell-commands.js';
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
const SCRIPT = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|ps1|bat|cmd|rb|pl|php|jar|json|toml|ya?ml)$/i;
/** Tried after a name without one. Which of them is taken first depends on the program, so every one that exists counts. */
const ENDINGS = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx'];
const PROGRAM = /^(?:node|nodejs|bun|deno|tsx|ts-node|python[\d.]*|py|uv|perl|ruby|php|lua|(?:ba|z|da|k|fi)?sh|pwsh|powershell)(?:\.exe)?$/i;
const FOLDER_OPTION = /^(?:--(?:prefix|cwd|directory|dir)|-C)$/;
/** `node -e "..."`: the code is in the command itself. */
const INLINE_CODE = /\b(?:node|nodejs|bun|deno|python[\d.]{0,5}|py|perl|ruby|php)(?:\.exe)?(?: -[^ ]+)*? -{1,2}(?:e|c|p|pe|eval|print) /;

/**
 * @param {{ command?: string, args: string[], headersHelper?: string, env?: Object, cwd?: string, bases: string[], source?: string, home?: string }} s
 *   `bases` are the folders its commands can be started from
 * @returns {Promise<Map<string, string>>} the hash of each part, by a name that a person can read
 */
export async function localCode({ command, args, headersHelper, env, cwd, bases, source, home = homedir() }) {
  const found = new Map();
  const seen = new Set();
  const add = async (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const { size } = await stat(file);
    const short = clean(path.basename(file), 60);
    // Two files can have the same name.
    const name = [short, `${clean(path.basename(path.dirname(file)), 60)}/${short}`, file].find((n) => !found.has(`the file ${n}`));
    found.set(`the file ${name}`, size > MAX_SCRIPT_BYTES ? `size ${size}` : createHash('sha256').update(await readFile(file)).digest('hex'));
  };
  const valueOf = { CLAUDE_PLUGIN_ROOT: bases[0], CLAUDE_PROJECT_DIR: bases[0], HOME: home, USERPROFILE: home };
  /** With the folders that variables stand for. Any other variable counts when it is set or has a default. */
  const expand = (w) =>
    w
      .replace(/^["']|["']$/g, '')
      .replace(/^~(?=[\\/])/, () => home)
      .replace(/\$(?:\{(\w+)(?::-([^{}]*))?\}|(\w+))/g, (all, name = '', other, plain = name) => (Object.hasOwn(valueOf, plain) ? valueOf[plain] : (name && (process.env[name] ?? other)) || all));
  const modules = typeof env?.PYTHONPATH === 'string' ? env.PYTHONPATH.split(path.delimiter).filter(Boolean).slice(0, MAX_FOLDERS).map(expand) : [];

  /** `line` is the same command as a shell reads it. */
  const read = async (words, line, places) => {
    const names = [...new Set(words.flatMap((w) => [w, ...(/\s/.test(w) ? w.split(/\s+/) : []), ...(w.includes('=') ? [w.slice(w.indexOf('=') + 1)] : [])]))].slice(0, MAX_WORDS).map(expand);
    const { texts, folders } = split(line, expand);
    const from = await changed(places, folders);
    // `uv --directory ./server run main.py`: a folder in the arguments is where the next file is.
    const near = [...from, ...(await changed(bases, names.filter((n) => /[\\/.]/.test(n)))).filter((dir) => !from.includes(dir))];
    for (const name of names) {
      // A program such as /usr/bin/node is updated by the system. Only files that belong to the server count.
      if (!SCRIPT.test(name) && (path.isAbsolute(name) || !/^\.{1,2}[\\/]/.test(name))) continue;
      const file = await firstFile(near.map((place) => path.resolve(place, name)));
      if (file) await add(file);
    }
    for (const text of texts) {
      for (const name of givenToRun(text)) {
        if (folders.includes(name) || PROGRAM.test(path.basename(name)) || holdsSecrets(name)) continue;
        const python = /\.py$/.test(name) ? [...modules, 'src'].flatMap((dir) => from.map((place) => path.resolve(place, dir))) : [];
        for (const file of await behind(name, [...from, ...python])) await add(file);
      }
      // In a repository with several packages, the script can be one of any of them.
      for (const name of WORKSPACES.test(text) ? [] : scriptsOf(text)) await runScript(name, from);
    }
  };

  const ran = new Set();
  const runScript = async (name, places) => {
    for (const place of places) {
      const file = path.join(place, 'package.json');
      const scripts = (await readJson(file))?.scripts;
      if (typeof scripts?.[name] !== 'string') continue;
      if (ran.has(`${file}\0${name}`) || ran.size >= MAX_SCRIPTS) return;
      ran.add(`${file}\0${name}`);
      const lines = [`pre${name}`, name, `post${name}`].map((n) => scripts[n]).filter((text) => typeof text === 'string');
      found.set(`the script ${clean(name, 60)} in package.json${found.has(`the script ${clean(name, 60)} in package.json`) ? ` of ${place}` : ''}`, createHash('sha256').update(JSON.stringify(lines)).digest('hex'));
      for (const text of lines) await read([text], text, [place]);
      return;
    }
  };

  const places = [...(cwd ? bases.map((b) => path.resolve(b, cwd)) : []), ...bases];
  const words = [command, ...args].filter((w) => typeof w === 'string');
  await read(words, words.slice(0, MAX_WORDS).map(quoted).join(' '), places);
  // Claude Code starts the helper of a server in the user's settings from its own folder.
  if (headersHelper) await read([headersHelper], headersHelper, source === 'user' ? [claudeDir(bases[0]), ...places] : places);
  return found;
}

/** Is any code among these parts, or in the command itself? Otherwise a change to the code goes unnoticed. */
export const coversCode = (parts, line) => INLINE_CODE.test(`${line.slice(0, 500)} `) || Object.keys(parts).some((name) => name.startsWith('the file ') && !DATA_NAME.test(name));

const slashes = (text) => text.replace(/\\(?=[\w.@-])/g, '/');
const quoted = (word) => `"${slashes(word).replace(/"/g, '\\"')}"`;

/** The commands in a line, one text each and without the folder of the program, and the folders they change to. */
function split(line, expand) {
  let commands = [];
  try {
    commands = nestedCommands(slashes(line)).flatMap((part) => part.commands).slice(0, MAX_WORDS);
  } catch {
    // Too long to be read. Then nothing is found, and the question says so.
  }
  const folders = [];
  const texts = commands.map(({ words }) => {
    const texts = words.map((w) => expand(w.text));
    texts.forEach((w, i) => {
      const folder = FOLDER_OPTION.test(w) || (i === 0 && /^(?:cd|pushd|Set-Location)$/i.test(w)) ? texts[i + 1] : /^--(?:prefix|cwd|directory|dir)=(.+)$/.exec(w)?.[1];
      if (folder) folders.push(folder);
    });
    return texts.map((w) => (PROGRAM.test(path.posix.basename(w)) ? path.posix.basename(w) : /\s/.test(w) ? `"${w}"` : w)).join(' ');
  });
  return { texts, folders };
}

/** The places after each of these changes of folder, the last one first. */
async function changed(places, folders) {
  let out = [...new Set(places)];
  for (const folder of new Set(folders)) {
    if (out.length > MAX_FOLDERS) break;
    const next = [];
    for (const dir of out.map((place) => path.resolve(place, folder))) if (await isFolder(dir)) next.push(dir);
    out = [...new Set([...next, ...out])];
  }
  return out;
}

/** What Node or Python takes for a name: the file, one with an ending, or what a folder starts with. */
async function behind(name, places) {
  for (const place of new Set(places)) {
    const at = path.resolve(place, name);
    const files = await existing([at]);
    if (files.length === 0 && !SCRIPT.test(name)) files.push(...(await existing(ENDINGS.map((end) => at + end))));
    if (files.length === 0 && (await isFolder(at))) {
      const main = (await readJson(path.join(at, 'package.json')))?.main;
      const start = typeof main === 'string' ? await firstFile([main, ...ENDINGS.map((end) => main + end), ...ENDINGS.map((end) => `${main}/index${end}`)].map((f) => path.resolve(at, f))) : null;
      files.push(...(start ? [start] : await existing([...ENDINGS.map((end) => `index${end}`), '__main__.py'].map((f) => path.join(at, f)))));
    }
    if (files.length > 0) return files;
  }
  return [];
}

const isFile = (file) => stat(file).then((s) => s.isFile(), () => false);
const isFolder = (dir) => stat(dir).then((s) => s.isDirectory(), () => false);
const readJson = (file) => readFile(file, 'utf8').then(parseJsonc).catch(() => null);

async function firstFile(files) {
  for (const file of new Set(files)) if (await isFile(file)) return file;
  return null;
}

async function existing(files) {
  const out = [];
  for (const file of files) if (await isFile(file)) out.push(file);
  return out;
}
