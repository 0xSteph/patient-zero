import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * Which files git keeps track of, read from its index. Asking git itself is not an option: the settings
 * of a repository can make it run a program.
 */

/**
 * @param {string} repo the top folder of a repository
 * @returns {Promise<string[]|null>} paths relative to it, or null when there is no index in a form this can read
 */
export async function trackedFiles(repo) {
  try {
    let dir = path.join(repo, '.git');
    // A worktree has a file here that says where its folder is.
    if ((await stat(dir)).isFile()) dir = path.resolve(repo, /^gitdir: (.+?)\s*$/.exec(await readFile(dir, 'utf8'))[1]);
    // A split index keeps most of its names in a second file.
    if ((await readdir(dir)).some((name) => name.startsWith('sharedindex.'))) return null;
    return namesIn(await readFile(path.join(dir, 'index')));
  } catch {
    return null;
  }
}

function namesIn(raw) {
  // Version 4 shortens each name to how it differs from the one before.
  if (raw.toString('latin1', 0, 4) !== 'DIRC' || ![2, 3].includes(raw.readUInt32BE(4))) return null;
  const names = [];
  let at = 12;
  for (let left = raw.readUInt32BE(8); left > 0; left -= 1) {
    const flags = raw.readUInt16BE(at + 60);
    const start = at + (flags & 0x4000 ? 64 : 62);
    const end = raw.indexOf(0, start);
    // Its length is written down as well. When the two differ, this is not laid out the way we think.
    if (end === -1 || Math.min(end - start, 0xfff) !== (flags & 0xfff)) return null;
    names.push(raw.toString('utf8', start, end));
    at += (end - at + 8) & ~7;
  }
  return names;
}
