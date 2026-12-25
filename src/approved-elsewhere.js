import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { keyFor } from './approvals.js';
import { relativeTo } from './paths.js';
import { elsewhere, projectFolder, realPath } from './skill-finder.js';

/**
 * The same skill can be in more than one place: every version of a plugin has a folder of its own, and so has every
 * worktree of a repository. A yes for one of them is good for the others while every file is the same.
 */

/** plugins/cache/<marketplace>/<plugin>/<version>. The same plugin name from another marketplace is another plugin. */
const VERSION = /^(.*[\\/]plugins[\\/]cache[\\/][^\\/]+[\\/][^\\/]+[\\/])[^\\/]+(.*)$/s;

/** The folder that holds all versions of the plugin a path is in, with a separator at the end, or null. */
export const allVersions = (location) => VERSION.exec(location)?.[1] ?? null;

/**
 * What the person approved for the same thing in another version of its plugin or in the main checkout.
 * @returns {Promise<Array<{ files: Object, capabilities?: Object }>>} the newest first
 */
export async function approvedElsewhere(kind, location, approved) {
  const found = [];
  const [, start, rest] = VERSION.exec(keyFor(kind, location)) ?? [];
  if (start) {
    for (const [key, approval] of Object.entries(approved)) {
      const other = key.startsWith(start) && VERSION.exec(key);
      if (other && other[1] === start && other[2] === rest) found.push(approval);
    }
  }
  const twin = await inMainCheckout(location);
  if (twin) found.push(approved[keyFor(kind, await realPath(twin))]);
  return found.filter(Boolean).sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

/** Like compareFiles, but with every file. What a skill writes itself is not in another copy of it, so there is nothing to leave out. */
export function everyDifference(approved, now) {
  const names = Object.keys(now);
  return { added: names.filter((f) => !Object.hasOwn(approved, f)), changed: names.filter((f) => Object.hasOwn(approved, f) && approved[f] !== now[f]) };
}

/**
 * Where a path in a git worktree is in the main checkout, or null when it is in no worktree. Both sides have to say
 * so, because a repository could claim to be a worktree of one that somebody trusts.
 */
export async function inMainCheckout(location) {
  const project = await projectFolder(location);
  const pointer = path.join(project, '.git');
  const entry = path.resolve(project, /^gitdir: (.+?)\s*$/.exec(await text(pointer))?.[1] ?? '.');
  const main = /^(.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(entry)?.[1];
  // Only looking at a folder on another computer can already send a login there.
  if (!main || elsewhere(entry, project)) return null;
  const back = (await text(path.join(entry, 'gitdir'))).trim();
  if (!back || elsewhere(back, project) || (await realPath(path.resolve(entry, back))) !== (await realPath(pointer))) return null;
  return path.join(main, relativeTo(project, location));
}

const text = (file) => readFile(file, 'utf8').catch(() => '');
