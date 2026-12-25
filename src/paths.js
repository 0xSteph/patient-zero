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
  network: 'a link out of this folder, to another computer',
  unwatched: 'a link out of this folder, where changes may go unnoticed',
  missing: 'a link to nothing',
  secret: 'a link to a file that can hold secrets',
  around: 'a link to a folder it is in',
  unclear: 'a link under another spelling of its name',
};
/** One thing that was not read, for a person. */
export const describeUnread = ({ rel, why }) => (why ? `${rel} (${NOT_FOLLOWED[why] ?? why})` : rel);
/** The same for a list, without what lies behind a link that is on it already, and each link once. */
export function describeAll(unread) {
  const links = new Map();
  for (const { rel, why } of unread) if (Object.hasOwn(NOT_FOLLOWED, why) && (!links.has(rel) || why === 'unwatched')) links.set(rel, why);
  const told = ({ rel, why }) => !rel.split('/').some((_, i, parts) => i > 0 && links.has(parts.slice(0, i).join('/'))) && (links.get(rel) ?? why) === why;
  return [...new Set(unread.filter(told).map(describeUnread))];
}

/** Could hold the user's own secrets. Never sent to a model, and never read under another name. */
const PRIVATE = new RegExp(
  [
    String.raw`(?:^|/)(?:\.env(?:\.(?!example|sample|template)[\w.-]+)?|\.envrc|(?!example|sample|template)[\w-][\w.-]*\.env)$`,
    String.raw`(?:^|/)(?:\.npmrc|[._]netrc|\.pypirc|\.pgpass|\.my\.cnf|\.htpasswd|(?:[\w.-]*[._-])?credentials(?:\.json|\.toml)?|\.codex/auth\.json|kubeconfig|\.kube/config|\.dockercfg|\.docker/config\.json)$`,
    String.raw`(?:^|/)(?:secrets?\.(?:ya?ml|json|toml)|(?:client_secret|service[-_]?account)(?![\w.-]*schema)[\w.-]*\.json|id_(?:rsa|ed25519|ecdsa|dsa))$`,
    String.raw`\.(?:pem|key|ppk|p12|pfx|kdbx|tfvars|tfvars\.json|tfstate|tfstate\.backup)$`,
  ].join('|'),
  'i',
);
export const holdsSecrets = (rel) => PRIVATE.test(rel);

export function within(dir, p) {
  const rel = path.relative(dir, p);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export const relativeTo = (root, full) => path.relative(root, full).split(path.sep).join('/');

/** Does a relative path go up and out? A name such as "..fmt" does not. */
export const leaves = (rel) => rel === '..' || rel.startsWith('../');

// ---------- links ----------

/** \\server\share, or a folder where macOS and Linux connect to a server as soon as somebody looks. Not Linux on this machine. */
const NETWORK = /^(?:[\\/]{2}(?![?.]\\(?:[A-Za-z]:|Volume\{)|wsl(?:\$|\.localhost)[\\/])|\/(?:net|Network)(?:\/|$))/i;
/** On another machine, except when the folder being checked is on the same share. */
function isRemote(p, root) {
  if (!NETWORK.test(p)) return false;
  const share = path.parse(root).root.toLowerCase();
  return share.length <= 3 || !p.toLowerCase().startsWith(share);
}
/** Windows takes both slashes, also in a link that git wrote down on another system. */
const inParts = (p) => p.split(process.platform === 'win32' ? /[\\/]+/ : /\/+/).filter((part) => part !== '' && part !== '.');
const MAX_HOPS = 40;
/** How much links may add to one path. Each can hold thousands of folders, and that for every file takes minutes. */
const MAX_LINKED_PARTS = 400;

/**
 * Where a path really leads. Links are followed one at a time and never to another machine: looking up
 * a name there already tells it who is asking, and on Windows can send it the user's login. `realpath`
 * would do that for a link that is only one step away.
 *
 * @param {string} from a real path
 * @param {string} p relative to it, or absolute
 * @returns {Promise<string|null|undefined>} a real path, null for another machine, undefined when nothing is there
 */
export async function locate(from, p) {
  if (isRemote(p, from)) return null;
  const start = path.isAbsolute(p) ? path.parse(path.resolve(from, p)).root : from;
  let at = start;
  let ahead = inParts(path.isAbsolute(p) ? p.slice(path.parse(p).root.length) : p);
  for (let hops = 0, added = 0; ahead.length > 0; ) {
    const part = ahead.shift();
    if (part === '..') {
      at = path.dirname(at);
      continue;
    }
    const next = path.join(at, part);
    if (isRemote(next, from)) return null;
    // Anything that is not a link gives an error here, and which one differs per system.
    const to = await readlink(next).catch((err) => (err.code === 'ENOENT' || err.code === 'ENOTDIR' ? undefined : null));
    if (to === undefined) return undefined;
    if (to === null) {
      at = next;
      continue;
    }
    if (isRemote(to, from)) return null;
    const plain = to.replace(/^\\\\[?.]\\(?=[A-Za-z]:)/, '');
    if (path.isAbsolute(plain)) at = path.parse(path.resolve(at, plain)).root;
    const parts = inParts(path.isAbsolute(plain) ? plain.slice(path.parse(plain).root.length) : plain);
    hops += 1;
    added += parts.length;
    if (hops > MAX_HOPS || added > MAX_LINKED_PARTS) return undefined;
    ahead = [...parts, ...ahead];
  }
  // No links are left, so this only finds out how the names are really spelled.
  return realpath(at).catch(() => undefined);
}

/**
 * Repositories are downloaded with links switched off, so that none can lead out of the download. Git
 * then writes a small file with the path in it, which reads like harmless text. This remembers which
 * files those are, by the real path of the download.
 */
const clones = new Map();
/**
 * @param {{ links: Map<string, string>, submodules: string[], ignoresCase?: boolean }} clone where each link leads,
 *   or '' for one that is not to be followed. `submodules` are folders that git takes from other repositories.
 *   `ignoresCase` when the disk finds run.sh under the name Run.sh too, and then the small file with it
 */
export function rememberClone(root, { links, submodules, ignoresCase = false }) {
  const fold = ignoresCase ? (name) => name.normalize('NFC').toLowerCase() : (name) => name;
  clones.set(root, { links: new Map([...links].map(([name, to]) => [fold(name), to])), submodules, fold, above: '' });
}
export function forgetClone(root) {
  for (const dir of [...clones.keys()]) if (within(root, dir)) clones.delete(dir);
}

/**
 * What is remembered about a folder, which can be one inside a download. The names of `links` start at the top of
 * it, and `above` is the way from there to the folder: a link can lead out of the folder and back into it.
 */
function cloneAt(root) {
  if (clones.size === 0 || clones.has(root)) return clones.get(root);
  const top = [...clones.keys()].find((dir) => within(dir, root));
  if (top === undefined) return undefined;
  const { links, submodules, fold, above } = clones.get(top);
  const start = `${relativeTo(top, root)}/`;
  const depth = start.split('/').length - 1;
  const part = {
    links,
    submodules: submodules.filter((name) => fold(name).startsWith(fold(start))).map((name) => name.split('/').slice(depth).join('/')),
    fold,
    above: above + start,
  };
  clones.set(root, part);
  return part;
}
/** The clone that `root` is in, when it has such links. */
function storedLinks(root) {
  const clone = cloneAt(root);
  return clone?.links.size > 0 ? clone : undefined;
}
/** Where the stored link with this name leads. */
const leadsTo = ({ links, fold, above }, name) => links.get(fold(above + name));
export const submodulesOf = (root) => cloneAt(root)?.submodules ?? [];

/** Where `rel` is once every stored link in it is followed, or null when that leaves the folder. */
function resolveStored({ links, fold, above }, rel) {
  let ahead = inParts(rel);
  const top = above.split('/').slice(0, -1);
  const at = [...top];
  for (let hops = 0, added = 0; ahead.length > 0; ) {
    const part = ahead.shift();
    if (part === '..') {
      if (at.length === 0) return null;
      at.pop();
      continue;
    }
    at.push(part);
    const to = links.get(fold(at.join('/')));
    if (to === undefined) continue;
    const parts = inParts(to);
    hops += 1;
    added += parts.length;
    if (hops > MAX_HOPS || added > MAX_LINKED_PARTS || to === '' || /^(?:[\\/]|[A-Za-z]:)/.test(to)) return null;
    at.pop();
    ahead = [...parts, ...ahead];
  }
  return top.every((name, i) => fold(at[i] ?? '') === fold(name)) ? at.slice(top.length).join('/') : null;
}

/** Where to open a file or folder. The same as its name, except behind a stored link. */
export function onDisk(root, rel) {
  const clone = storedLinks(root);
  return path.join(root, (clone && resolveStored(clone, rel)) ?? rel);
}

/** @param {import('node:fs').Dirent} entry the last part of `rel` */
export function isLink(root, rel, entry) {
  if (entry.isSymbolicLink()) return true;
  const clone = storedLinks(root);
  if (!clone) return false;
  const dir = resolveStored(clone, path.posix.dirname(rel));
  return leadsTo(clone, dir ? `${dir}/${entry.name}` : entry.name) !== undefined;
}

/**
 * What a path leads to, or why it was not followed.
 * @param {string} root a real path
 * @param {string} rel relative to it. An absolute path works too
 * @returns {Promise<{ target: string, info: import('node:fs').Stats, why?: undefined } | { why: string, target?: string, info?: import('node:fs').Stats }>}
 *   `target` is a real path. Next to `why` it is only there when it can be looked at without asking another machine,
 *   and `info` when it is in the folder and all that is wrong is that its name says it holds secrets.
 */
export async function follow(root, rel) {
  const clone = path.isAbsolute(rel) ? undefined : storedLinks(root);
  const at = clone ? resolveStored(clone, rel) : rel;
  if (at === null) return { why: 'outside' };
  // Also behind a stored link: what a system makes of a name is not left to the names alone.
  const target = await locate(root, at);
  if (target === null) return { why: 'network' };
  if (target === undefined) return { why: 'missing' };
  if (!within(root, target)) return { why: 'outside', target };
  // Found under a spelling this does not know. The small file that git wrote is not what the agent will open.
  if (clone && at !== '' && leadsTo(clone, relativeTo(root, target)) !== undefined) return { why: 'unclear' };
  const info = await stat(target).catch(() => null);
  if (!info?.isFile() && !info?.isDirectory()) return { why: 'missing' };
  if (holdsSecrets(relativeTo(root, target)) && !holdsSecrets(rel)) return { why: 'secret', target, info };
  return { target, info };
}

/** The same for callers that only want what can be read. */
export async function lookInside(root, rel) {
  const found = await follow(root, rel);
  return found.why ? null : found;
}

/** Up to here every file behind a link counts. In a larger folder, such as somebody's notes, only what can run or is named. */
const MAX_MARKED = 500;
const MAX_MARKED_CODE = 2_000;
const MAX_LISTED = 20_000;
const MAX_MARKED_BYTES = 64 * 1024 * 1024;
export const CODE_NAME = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|ps1|psm1|bat|cmd|vbs|rb|pl|php|lua)$/i;

/**
 * Hashes for a link that was not followed, so that an approval notices when something else is behind
 * it. The contents go nowhere.
 *
 * @param {Set<string>} [words] every path and file name in the texts that belong to the link
 * @returns {Promise<{ marks: Array<[string, string]>, partly: boolean }>} the names below `rel` with a hash.
 *   `partly` means that something behind the link can change without changing any of them
 */
export async function markLink(root, rel, { why, target }, words = new Set()) {
  const clone = storedLinks(root);
  const text = await readlink(path.join(root, rel)).catch(() => (clone && leadsTo(clone, rel)) ?? '');
  const itself = [rel, sha256(`${why} ${text}`)];
  if (why !== 'outside' || !target) return { marks: [itself], partly: false };

  const files = new Map();
  const been = new Set([target]);
  const queue = [[rel, target]];
  let listed = 0;
  let partly = false;
  for (let i = 0; i < queue.length && listed <= MAX_LISTED; i += 1) {
    const [name, at] = queue[i];
    const info = await stat(at).catch(() => null);
    if (!info?.isDirectory()) {
      if (info?.isFile()) files.set(name, at);
      continue;
    }
    for (const e of await readdir(at, { withFileTypes: true }).catch(() => [])) {
      if (e.name === '.git') continue;
      if ((listed += 1) > MAX_LISTED) break;
      const below = `${name}/${e.name}`;
      const to = e.isSymbolicLink() ? await locate(at, e.name) : path.join(at, e.name);
      if (to === null) partly = true;
      if (!to || (!e.isFile() && been.has(to))) continue;
      if (e.isFile()) files.set(below, to);
      else been.add(to), queue.push([below, to]);
    }
  }

  // Found by its path as well, in case the folder is too large to list or the file is in one that was left out.
  const last = rel.slice(rel.lastIndexOf('/') + 1).toLowerCase();
  const named = new Set();
  for (const word of words) {
    const at = `/${word}`.toLowerCase().indexOf(`/${last}/`);
    if (at === -1 || named.size >= MAX_MARKED) continue;
    const below = word.slice(at + last.length + 1);
    const to = await locate(target, below);
    if (to && (await stat(to).then((s) => s.isFile(), () => false))) named.add(`${rel}/${below}`), files.set(`${rel}/${below}`, to);
  }
  const basenames = new Set([...words].map((w) => w.slice(w.lastIndexOf('/') + 1)));
  const matters = (name) => (named.has(name) ? 0 : basenames.has(name.slice(name.lastIndexOf('/') + 1)) ? 1 : CODE_NAME.test(name) ? 2 : 3);
  let chosen = [...files.keys()].sort((a, b) => matters(a) - matters(b) || (a < b ? -1 : 1));
  if (listed > MAX_LISTED || chosen.length > MAX_MARKED) {
    chosen = chosen.filter((name) => matters(name) < 3).slice(0, MAX_MARKED_CODE);
    partly = true;
  }

  const marks = [];
  let bytes = 0;
  for (const name of chosen) {
    const { size, mtimeMs } = await stat(files.get(name)).catch(() => ({ size: 0 }));
    const read = bytes + size <= MAX_MARKED_BYTES;
    if (read) bytes += size;
    // The rest is too much to read each time, but a change nearly always shows in the size or the time.
    marks.push([name, sha256(read ? await readFile(files.get(name)).catch(() => '') : `${size} ${mtimeMs}`)]);
  }
  return { marks: partly || marks.length === 0 ? [itself, ...marks] : marks, partly };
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
