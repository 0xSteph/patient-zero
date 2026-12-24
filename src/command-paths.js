import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitRunsNothing, nestedCommands, simpleCommands, substitutions, withoutKeywords } from './shell-commands.js';
import { elsewhere, skillDirs } from './skill-finder.js';

/**
 * Finds the skill folders a shell command reaches, however the path is written. A path that leads
 * nowhere would look like "no skill here", so when in doubt more folders are tried, not fewer.
 */

const CHANGES_FOLDER = /^(?:cd|chdir|pushd|sl|set-location|push-location)$/i;
/** Options that say in which folder a program starts. */
const FOLDER_OPTION = /^(?:-C|--(?:cwd|prefix|directory|dir|chdir)|-WorkingDirectory)$/i;
/** Programs that are given code or a command as one quoted word. */
const RUNS_TEXT = /^(?:node|deno|bun|tsx|ts-node|python[\d.]*|py|ruby|perl|php|osascript|script|watch|tmux|screen|ssh|wsl|xargs|parallel|concurrently|nodemon|entr|su|sudo|start|start-process|winpty|expect)(?:\.exe)?$/i;
const WILDCARD = /[*?[\]{}$`]|%\w+%/;
/** JSON and the like, or a placeholder such as `[file]`. Only looks like a pattern. */
const NO_PATTERN = /["\n]|[:,] |^[^\\/*?]*[[\]{}][^\\/*?]*$/;
/** Nothing but variables, such as `$FILE` or `$DIR/$FILE`, which could be anything. */
const UNKNOWN = /^(?:\.[\\/]+)?(?:[$`%][^\\/]*(?:[\\/]+|$))+$/;
const MAX_FOLDERS = 32;
const MAX_MATCHES = 2_000;
/** Longer than any path a program could open. */
const MAX_LENGTH = 4_096;

/**
 * @param {string} command
 * @param {{ cwd: string, home: string }} where
 * @param {{ literal?: boolean }} [options] `literal` leaves out patterns such as `skills/*` and paths inside code
 * @returns {Promise<string[]>} folders that hold a SKILL.md
 */
export async function skillsInCommand(command, { cwd, home }, { literal = false } = {}) {
  const disk = reader();
  const words = new Set();
  const folders = [cwd];
  const tried = new Set();
  /** Which `cd` ran, and whether it worked, is not known. So remember every folder it could be in. */
  const enter = async (target) => {
    const attempt = `${folders.length} ${target}`;
    if (tried.has(attempt)) return;
    tried.add(attempt);
    const could = folders.map((f) => path.resolve(f, target)).filter((dir) => !elsewhere(dir, cwd));
    const known = WILDCARD.test(target) ? (await Promise.all(could.map((p) => disk.matching(p)))).flat().map(([dir]) => dir) : could;
    const real = (await Promise.all(known.map(async (dir) => (await disk.list(dir)) !== null && dir))).filter(Boolean);
    // One that does not exist yet may be made by the same command.
    for (const dir of real.length > 0 ? real : known.slice(-1)) if (!folders.includes(dir) && folders.length < MAX_FOLDERS) folders.push(dir);
  };

  for (const single of nestedCommands(command).flatMap(readTwice)) {
    const [program, ...texts] = withoutKeywords(single.map((w) => w.text));
    if (program === undefined) continue;
    // A shell looks for a program called "x" in its own places, not in this folder.
    texts.unshift(/[\\/=]/.test(program) || CHANGES_FOLDER.test(program) ? program : '');
    const git = [program, ...texts.slice(1)].indexOf('git');
    const runsText = !literal && ([program, ...texts].some((w) => RUNS_TEXT.test(w.replace(/^.*[\\/]/, ''))) || (git !== -1 && !gitRunsNothing(texts.slice(git + 1))));
    for (const [i, word] of texts.entries()) {
      words.add(word);
      // `--config=skills/x`, `NAME=skills/x` and `PATH=skills/x:$PATH`
      if (word.includes('=')) for (const piece of [word.slice(word.indexOf('=') + 1), ...(/^\w+=/.test(word) ? word.split(/[=:;]/).slice(1) : [])]) words.add(piece);
      if (runsText && /[\s(]/.test(word)) for (const piece of word.split(/[\s"'`()<>|;&,=]+/)) if (/[\\/]/.test(piece)) words.add(piece);
      for (const [p, guess] of spellings(folderNamed(texts, i), home)) if (!guess && !UNKNOWN.test(p) && !(WILDCARD.test(p) && (literal || NO_PATTERN.test(p)))) await enter(p);
    }
  }

  const parents = [];
  for (let dir = cwd; dir !== path.dirname(dir); dir = path.dirname(dir)) parents.push(path.dirname(dir));
  const paths = new Set(folders);
  for (const word of words) {
    for (const [p, guess] of spellings(word, home)) {
      const [first] = p.replace(/^\.[\\/]+/, '').split(/[\\/]/);
      const isPath = /[\\/]/.test(p);
      if (UNKNOWN.test(p) || (WILDCARD.test(p) && NO_PATTERN.test(p))) continue;
      for (const from of guess ? [...folders, ...parents, home] : folders) {
        // A bare word only matters when it is the name of something there. So does the start of a guess.
        if ((isPath && !guess) || WILDCARD.test(first) || (await disk.has(from, first))) paths.add(path.resolve(from, p));
      }
    }
  }

  const found = new Set();
  for (const p of paths) {
    if (elsewhere(p, cwd)) continue;
    found.add(await disk.enclosing(p));
    if (!literal && WILDCARD.test(p)) for (const [, skill] of await disk.matching(p)) found.add(skill);
  }
  found.delete(null);
  return [...found];
}

/** `$(pwd)/x` is split at the brackets, so read it once more with the bracket as part of a word. */
function readTwice(command) {
  const { inner, rest } = substitutions(command);
  return [...simpleCommands(command), ...(inner.length > 0 ? simpleCommands(rest) : [])];
}

/** The folder that later paths could start from: `cd x`, `-C x`, `--prefix=x`, `NAME=x` or `$name = x`. */
function folderNamed(texts, i) {
  if (!texts[i]) return undefined;
  const [name, value] = texts[i].includes('=') ? [texts[i].slice(0, texts[i].indexOf('=')), texts[i].slice(texts[i].indexOf('=') + 1)] : [texts[i]];
  if (CHANGES_FOLDER.test(name)) return texts.slice(i + 1, i + 5).find((w) => !w.startsWith('-'));
  if (FOLDER_OPTION.test(name) || name === '') return value || texts[i + 1];
  return /^\$?\w+$/.test(name) ? value : undefined;
}

/**
 * A word as paths this machine understands.
 * @returns {Array<[string, boolean]>} `true` marks a guess: the word starts with something unknown, such as
 *   `$ROOT/x`, and what follows has to be looked for
 */
function spellings(word, home) {
  if (!word || word.length > MAX_LENGTH || word.includes('\0') || /^(?!file:)[a-z][\w+.-]+:\/\//i.test(word)) return [];
  let p = word
    .replace(/^file:\/\/(?:localhost)?(?=\/)/i, '')
    // `${DIR:-$HOME/x}`
    .replace(/^\$\{\w+:?-([^}]*)\}/, '$1')
    .replace(/^(?:~|\$(?:env:)?(?:HOME|USERPROFILE)\b|\$\{(?:env:)?(?:HOME|USERPROFILE)\}|%USERPROFILE%)(?=[\\/]|$)/i, () => home)
    .replace(/^(?:\$(?:env:)?PWD\b|\$\{(?:env:)?PWD\}|%CD%)(?=[\\/]|$)/i, '.')
    // `${NAME##*/}` has no folder in it.
    .replace(/\$\{[^}]*\}/g, '$_');
  if (process.platform === 'win32') {
    // Git Bash, Cygwin and WSL write C:\ as /c/, /cygdrive/c/ and /mnt/c/.
    p = p
      .replace(/^\/tmp(?=[\\/]|$)/, () => tmpdir())
      .replace(/^\/(?=[A-Za-z]:[\\/])/, '')
      .replace(/^\/(?:mnt\/|cygdrive\/)?([A-Za-z])(?=[\\/]|$)/, '$1:/');
  }
  const unknown = /^(?:[$`]|%\w+%)[^\\/]*(?=[\\/])/.exec(p);
  return unknown ? [[p, false], [`.${p.slice(unknown[0].length)}`, true]] : [[p, false]];
}

/** Looks at folders, each once. */
function reader() {
  const lists = new Map();
  const enclosings = new Map();
  const list = (dir) => {
    if (!lists.has(dir)) lists.set(dir, readdir(dir, { withFileTypes: true }).catch(() => null));
    return lists.get(dir);
  };
  const isSkill = async (dir) => Boolean((await list(dir))?.some((e) => e.name.toLowerCase() === 'skill.md'));
  const names = new Map();
  const has = async (dir, name) => {
    if (!names.has(dir)) names.set(dir, new Set((await list(dir))?.map((e) => e.name.toLowerCase())));
    return names.get(dir).has(name.toLowerCase());
  };
  /** Compares only what comes before and after the unknown part, which is quick and never misses one. */
  const matches = async (dir, part) => {
    const text = part.toLowerCase();
    const start = text.split(WILDCARD)[0];
    // Where the name of a variable ends is not known, so nothing is assumed about what follows it.
    const end = /[$`%]/.test(text) ? '' : text.slice(Math.max(...['*', '?', ']', '}'].map((c) => text.lastIndexOf(c))) + 1);
    return ((await list(dir)) ?? []).map((e) => e.name).filter((n) => n.toLowerCase().startsWith(start) && n.toLowerCase().endsWith(end));
  };
  return {
    list,
    has,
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
    /** What a pattern such as `.claude/skills/ev*` or `skills/$NAME/run.sh` can mean, each with the skill it is in. */
    async matching(pattern) {
      const { root } = path.parse(pattern);
      const parts = pattern.slice(root.length).split(/[\\/]+/).filter(Boolean);
      let at = [[root, null]];
      let guessed = false;
      for (const part of parts) {
        if (part.includes('**')) {
          // Only in a place for skills. A pattern over a whole project says nothing about the skills in it.
          const deep = await Promise.all(at.map(([dir]) => (/[\\/](?:skills|\.claude|\.agents)(?:[\\/]|$)/i.test(dir) ? skillDirs(dir, 6) : [])));
          return deep.flat().map((dir) => [dir, dir]);
        }
        const next = [];
        for (const [dir, skill] of at) {
          if (WILDCARD.test(part)) for (const name of await matches(dir, part)) next.push([path.join(dir, name), skill]);
          else if (!guessed || (await has(dir, part))) next.push([path.join(dir, part), skill]);
        }
        guessed ||= WILDCARD.test(part);
        at = await Promise.all(next.slice(0, MAX_MATCHES).map(async ([dir, skill]) => [dir, (await isSkill(dir)) ? dir : skill]));
      }
      return at;
    },
  };
}
