import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { BY_VARIABLE, otherClaudeDir } from './claude-dir.js';
import { realHome } from './guard-run.js';
import { locate, relativeTo, within } from './paths.js';
import { realPath } from './skill-finder.js';

/** Where a project or home folder keeps them. The disk decides whether another letter case is the same place. */
const PLACES = { command: ['.claude/commands'], skill: ['.claude/skills', '.agents/skills', '.codex/skills'] };
const MAX_LINKS = 500;
const SETTINGS_FOLDER = new RegExp(`(["']?)${BY_VARIABLE}\\1(?=[\\\\/\\s;&|)]|$)`, 'gi');

/**
 * Which project, home folder or plugin an installed skill or command belongs to. Its commands are started
 * from there, so that is where the scripts they name are. The path alone does not say it: `.claude/commands`
 * can be a link, have a folder "commands" in it, or be spelled `.claude/Commands`.
 *
 * @param {string} target the real path of a skill folder or a command file
 * @param {'skill'|'command'} kind
 * @param {{ home?: string, cwd?: string }} [where] `cwd` is the folder of the session. The guard is started there.
 * @returns {Promise<{ root: string, places: string[], personal?: boolean, plugin?: boolean }|null>} `root` is a real
 *   path, and `places` are the folders in it that commands can be started from. For something `personal`, `root` is the
 *   home folder and there are none, because it is started from whatever project is open.
 */
export async function ownerOf(target, kind, { home = realHome(), cwd = process.cwd() } = {}) {
  const homes = await Promise.all([home, homedir()].map(realPath));
  const session = await realPath(cwd);
  const own = [home, homedir()].map(otherClaudeDir).find(Boolean);
  if (own && (await leadsTo(await realPath(path.join(own, `${kind}s`)), target, kind))) return { root: homes[0], places: [], personal: true };
  for (const start of [path.dirname(target), session]) {
    const found = [];
    for (const dir of andAbove(start)) if (await holds(dir, target, kind)) found.push(dir);
    // The outermost one, since a project can hold a folder that only looks like another.
    const projects = found.filter((dir) => !homes.includes(dir));
    const root = projects.at(-1);
    if (root) return { root, places: [...new Set([...projects, ...(within(root, session) ? [session] : [])].map((dir) => relativeTo(root, dir) || '.'))] };
    if (found.length > 0) return { root: found[0], places: [], personal: true };
  }
  return pluginAround(target);
}

/**
 * For something `personal`: its commands with `${CLAUDE_CONFIG_DIR}` written as a path from the home folder `root`, since
 * that is where its scripts are looked for. A folder elsewhere cannot be written that way and stays as it is.
 */
export async function fromHome(commands, root, home = realHome()) {
  if (!commands.some(({ command }) => /CLAUDE_CONFIG_DIR/i.test(command))) return commands;
  const other = [home, homedir()].map(otherClaudeDir).find(Boolean);
  const dir = other ? await realPath(other) : path.join(root, '.claude');
  if (!within(root, dir)) return commands;
  return commands.map((c) => ({ ...c, command: String(c.command ?? '').replace(SETTINGS_FOLDER, () => `~/${relativeTo(root, dir)}`) }));
}

/** The plugin a skill or command is in, or null. A folder of skills can hold a whole plugin, so there can be a project or home folder as well. */
export async function pluginAround(target) {
  for (const dir of andAbove(path.dirname(target))) if (await isFile(path.join(dir, '.claude-plugin/plugin.json'))) return { root: dir, places: ['.'], plugin: true };
  return null;
}

/**
 * For scripts named from more than one of `places`: is this one already known from the top of the project, with the same
 * contents? A git worktree inside the project has a copy of all of them, and is no change.
 */
export function copiesIn(places) {
  const seen = new Map();
  return (rel, sha256) => {
    seen.set(rel, sha256);
    return places.some((p) => p !== '.' && rel.startsWith(`${p}/`) && seen.get(rel.slice(p.length + 1)) === sha256);
  };
}

/** Would an agent that works in `dir` find `target` there? */
async function holds(dir, target, kind) {
  for (const place of PLACES[kind]) {
    const at = await locate(dir, place);
    if (at && (await leadsTo(at, target, kind))) return true;
  }
  return false;
}

async function leadsTo(at, target, kind) {
  if (within(at, target)) return true;
  if (kind !== 'skill') return false;
  // Installers link each skill to where it really is.
  const links = (await readdir(at, { withFileTypes: true }).catch(() => [])).filter((e) => e.isSymbolicLink());
  for (const e of links.slice(0, MAX_LINKS)) if ((await locate(at, e.name)) === target) return true;
  return false;
}

function andAbove(start) {
  const out = [start];
  while (path.dirname(out.at(-1)) !== out.at(-1)) out.push(path.dirname(out.at(-1)));
  return out;
}

const isFile = (p) => stat(p).then((s) => s.isFile(), () => false);
