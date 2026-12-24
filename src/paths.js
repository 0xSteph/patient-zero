import { createHash } from 'node:crypto';
import { readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * How a folder from somebody else is walked: where its links lead, and which folders are left out.
 *
 * A link is followed only inside the folder being checked. One that leads anywhere else is named as
 * not read, because a link to, say, a private key must not end up in a report or in front of a model.
 *
 * `rel` is always relative to the folder being checked, with forward slashes. It keeps the names of the
 * links it goes through, so what is reported and approved has the name the agent will open.
 */

/** Finishes a sentence such as "scripts (a link out of this folder)". */
const NOT_FOLLOWED = {
  outside: 'a link out of this folder',
  missing: 'a link to nothing',
  secret: 'a link to a file that can hold secrets',
  around: 'a link to a folder it is in',
};
/** One thing that was not read, for a person. */
export const describeUnread = ({ rel, why }) => (why ? `${rel} (${NOT_FOLLOWED[why] ?? why})` : rel);

/** Could hold the user's own secrets. Never sent to a model, and never read under another name. */
const PRIVATE = /(?:^|\/)(?:\.env(?:\.(?!example|sample|template)[\w.-]+)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|credentials(?:\.json)?|id_(?:rsa|ed25519|ecdsa|dsa))$|\.(?:pem|key|p12|pfx|kdbx)$/i;
export const holdsSecrets = (rel) => PRIVATE.test(rel);

export function within(dir, p) {
  const rel = path.relative(dir, p);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export const relativeTo = (root, full) => path.relative(root, full).split(path.sep).join('/');

// ---------- links ----------

/**
 * Repositories are downloaded with links switched off, so that none can lead out of the download. Git
 * then writes a small file with the path in it, which reads like harmless text. This remembers which
 * files those are, by the real path of the download.
 */
const stored = new Map();
export const rememberLinks = (root, links) => void (links.size > 0 && stored.set(root, links));
export const forgetLinks = (root) => void stored.delete(root);

/** Where `rel` is once every stored link in it is followed, or null when that leaves the folder. */
function resolveStored(links, rel) {
  let ahead = rel.split('/');
  const at = [];
  for (let hops = 0; ahead.length > 0; ) {
    const part = ahead.shift();
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (at.length === 0) return null;
      at.pop();
      continue;
    }
    at.push(part);
    const to = links.get(at.join('/'));
    if (to === undefined) continue;
    hops += 1;
    if (hops > 40 || to === '' || /^(?:[\\/]|[A-Za-z]:)/.test(to)) return null;
    at.pop();
    ahead = [...to.split('/'), ...ahead];
  }
  return at.join('/');
}

/** Where to open a file or folder. The same as its name, except behind a stored link. */
export function onDisk(root, rel) {
  const links = stored.get(root);
  return path.join(root, (links && resolveStored(links, rel)) ?? rel);
}

/** @param {import('node:fs').Dirent} entry the last part of `rel` */
export function isLink(root, rel, entry) {
  if (entry.isSymbolicLink()) return true;
  const links = stored.get(root);
  if (!links) return false;
  const dir = resolveStored(links, path.posix.dirname(rel));
  return links.has(dir ? `${dir}/${entry.name}` : entry.name);
}

/**
 * What a path leads to, or why it was not followed.
 * @param {string} root a real path
 * @returns {Promise<{ target: string, info: import('node:fs').Stats, why?: undefined } | { why: string, target?: string }>}
 *   `target` is a real path. Next to `why` it is only there when it can be looked at without asking another machine.
 */
export async function follow(root, rel) {
  const links = stored.get(root);
  let target;
  if (links) {
    const at = resolveStored(links, rel);
    if (at === null) return { why: 'outside' };
    target = path.join(root, at);
  } else {
    // Looking up \\server\share already tells that server who is asking.
    const to = await readlink(path.join(root, rel)).catch(() => '');
    if (/^(?:[\\/]{2}(?!\?\\[A-Za-z]:)|\/(?:net|Network)\/)/.test(to)) return { why: 'outside' };
    target = await realpath(path.join(root, rel)).catch(() => null);
    if (!target) return { why: 'missing' };
    if (!within(root, target)) return { why: 'outside', target };
  }
  const info = await stat(target).catch(() => null);
  if (!info?.isFile() && !info?.isDirectory()) return { why: 'missing' };
  if (holdsSecrets(relativeTo(root, target)) && !holdsSecrets(rel)) return { why: 'secret' };
  return { target, info };
}

/** The same for callers that only want what can be read. */
export async function lookInside(root, rel) {
  const found = await follow(root, rel);
  return found.why ? null : found;
}

const MAX_MARKED = 500;
const MAX_MARKED_BYTES = 64 * 1024 * 1024;

/**
 * Hashes for a link that was not followed, so that an approval notices when something else is behind
 * it. The contents go nowhere. A large folder counts by the link alone.
 * @returns {Promise<Array<[string, string]>>} the names below `rel`, and their SHA-256
 */
export async function markLink(root, rel, { why, target }) {
  const text = await readlink(path.join(root, rel)).catch(() => stored.get(root)?.get(rel) ?? '');
  const alone = [[rel, sha256(`${why} ${text}`)]];
  if (why !== 'outside' || !target) return alone;
  const out = [];
  let bytes = 0;
  const queue = [[rel, target]];
  while (queue.length > 0) {
    const [name, at] = queue.pop();
    const info = await stat(at).catch(() => null);
    if (info?.isDirectory()) {
      const entries = await readdir(at, { withFileTypes: true }).catch(() => []);
      if (queue.length + entries.length > MAX_MARKED) return alone;
      for (const e of entries) if (e.name !== '.git' && (e.isFile() || e.isDirectory())) queue.push([`${name}/${e.name}`, path.join(at, e.name)]);
    } else if (info?.isFile()) {
      bytes += info.size;
      if (bytes > MAX_MARKED_BYTES || out.length >= MAX_MARKED) return alone;
      out.push([name, sha256(await readFile(at).catch(() => ''))]);
    }
  }
  return out.length > 0 ? out : alone;
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// ---------- folders ----------

const LEFT_OUT = new Set(['.git', '.svn', '.hg', 'node_modules', '.venv', 'venv', '__pycache__', '.tox', '.next', '.nuxt', '.turbo']);
// Claude Code loads what is in these by its place, whatever the folder is called.
const LOADED_FROM = /(?:^|\/)(?:skills\/[^/]+|(?:commands|agents|rules|output-styles)\/.+)$/i;

/**
 * Whether to walk past a folder of downloaded or generated files. A skill can be called "venv" too, and
 * is told apart by the Markdown directly inside it, which a real one does not have.
 * @param {string} name the path by which an agent would find the folder
 * @param {string} at where it is on disk
 */
export async function leftOut(name, at = name) {
  const plain = name.split(path.sep).join('/');
  const last = path.posix.basename(plain);
  if (!LEFT_OUT.has(last)) return false;
  if (last === '.git' || !LOADED_FROM.test(plain)) return true;
  const inside = await readdir(at).catch(() => []);
  return !inside.some((n) => /\.md$|^\.claude-plugin$/i.test(n));
}
