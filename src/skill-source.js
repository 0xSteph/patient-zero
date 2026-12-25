import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { follow, forgetClone, lookInside, rememberClone } from './paths.js';
import { execProgram } from './programs.js';
import { temporaryFolder } from './temporary.js';
import { clean } from './text.js';

const CLONE_TIMEOUT_MS = 90_000;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_REMOTE_FILES = 3000;
/** No system takes a longer link. */
const MAX_LINK_BYTES = 4096;

/**
 * Work out what a `skills add` source refers to. Mirrors the forms the skills CLI accepts:
 * local paths, owner/repo[/path][@skill], GitHub and git URLs, and plain sites that publish
 * a /.well-known skills index (which is how the surge.sh wave was delivered).
 */
export function parseSource(source) {
  if (!source || source.startsWith('-') || source.includes('\0')) throw new Error(`not a skill source: ${source}`);
  // The only kind that can have a space in it.
  if (/^(?:\.{1,2}(?:[\\/]|$)|[\\/~]|[A-Za-z]:[\\/])/.test(source)) return { type: 'local', path: source };
  if (/\s/.test(source)) throw new Error(`not a skill source: ${source}`);

  const gh = source.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/?#]+)(?:\/[^?#]*)?)?\/?(?:[?#].*)?$/);
  if (gh) return { type: 'git', url: `https://github.com/${gh[1]}/${gh[2]}.git`, ref: gh[3] };

  const short = source.match(/^(?:github:)?([\w-][\w.-]*)\/([\w.-]+?)(?:\/[\w./-]+)?(?:#([\w./-]+))?(?:@[\w.-]+)?$/);
  if (short && !source.includes('://')) return { type: 'git', url: `https://github.com/${short[1]}/${short[2]}.git`, ref: short[3] };

  if (/^git@[\w.-]+:[\w./-]+$/.test(source) || /^(?:https|ssh):\/\/[^?#]+\.git$/.test(source)) return { type: 'git', url: source };
  if (/^https:\/\/(?:gitlab\.com|bitbucket\.org)\/[\w./-]+$/.test(source)) return { type: 'git', url: source };
  if (/^https:\/\//.test(source)) return { type: 'site', url: source };
  throw new Error(`unsupported skill source: ${source}`);
}

/**
 * What a person means by a source they typed. A folder here can be written like a GitHub repository, and checking
 * the wrong one would call it safe.
 * @returns {Promise<{ type: string, url?: string, ref?: string, path?: string }>}
 */
export async function typedSource(source, { cwd = process.cwd() } = {}) {
  // An empty name, from a variable that was not set, would be this folder.
  const isFolder = Boolean(source) && (await stat(path.resolve(cwd, source)).then((s) => s.isDirectory(), () => false));
  let parsed;
  try {
    parsed = parseSource(source);
  } catch (err) {
    if (isFolder) return { type: 'local', path: source };
    throw new Error(`${err.message}. Write it as owner/repo, as an address that starts with https://, or as a folder: ./folder`);
  }
  if (isFolder && parsed.type === 'git' && !/^(?:github:|git@|\w+:\/\/)/.test(source)) throw new Error(`"${source}" is a folder here and could also be a GitHub repository. Say which: ./${source} or github:${source}`);
  return parsed;
}

/** The address of a source that is not on this machine, for a report: without a login that is written into it. */
export const shownAddress = ({ url }) => url?.replace(/^(\w+:\/\/)[^/]*@/, '$1').replace(/^(https:\/\/github\.com\/.+)\.git$/, '$1');

/**
 * Download a skill source into a temporary folder without running anything from it.
 * @param {string|{ type: string, url?: string, ref?: string, sha?: string, path?: string }} source as text, or
 *   already parsed. `inside` is the folder a local one belongs to. `sha` is an exact commit and goes before `ref`; `path` is a folder in the repository.
 * @returns {Promise<{ dir: string, revision: string|null, cleanup: () => Promise<void> }>}
 */
export async function fetchSource(source, { cwd = process.cwd(), execFn = execProgram, fetchFn = fetch } = {}) {
  const parsed = typeof source === 'string' ? parseSource(source) : source;
  if (parsed.type === 'local') {
    if (parsed.inside) {
      // A plugin's folder in a marketplace can be a link, which git may have written down as a small file.
      const name = path.relative(parsed.inside, parsed.path).split(path.sep).join('/');
      const { target, info, why } = await follow(await realpath(parsed.inside), name);
      if (!info?.isDirectory()) throw new Error(why === 'outside' || why === 'network' ? `its folder ${name} is a link out of the marketplace` : `${name} is not a folder`);
      return { dir: target, revision: null, cleanup: async () => {} };
    }
    const dir = path.resolve(cwd, parsed.path.replace(/^~(?=[\\/]|$)/, process.env.HOME ?? process.env.USERPROFILE ?? '~'));
    if (!(await stat(dir).catch(() => null))?.isDirectory()) throw new Error(`${parsed.path} is not a folder`);
    return { dir, revision: null, cleanup: async () => {} };
  }

  const { tmp, remove } = await temporaryFolder('p0-skill-');
  const dir = path.join(tmp, 'src');
  const cleanup = () => {
    forgetClone(dir);
    return remove();
  };
  try {
    const revision = parsed.type === 'git' ? await clone(parsed, dir, execFn) : await download(parsed.url, dir, fetchFn);
    if (parsed.type !== 'git') return { dir, revision, cleanup };
    rememberClone(dir, await notInFiles(dir, execFn));
    return { dir: parsed.path ? await folderIn(dir, parsed.path) : dir, revision, cleanup };
  } catch (err) {
    await cleanup();
    throw parsed.type === 'git' ? inGitsWords(err) : err;
  }
}

/** Git passing on what the server said. That can have more than one line, and the next can start like one of git's own. */
const FROM_SERVER = /^remote:|^(?:fatal|error): (?:git fetch-pack: )?(?:remote error|protocol error|(?:un)?expected |unknown object format|mismatched |invalid (?!path)|error (?:in|processing) |object not found|no shallow)/;
/** Asked for a login. GitHub does that for a repository that is not there too. */
const NO_LOGIN = /^fatal: (?:could not read (?:Username|Password)|unable to get password from user)/;
/** These have no room for anything else than an address. */
const ONLY_GIT = /^fatal: (?:repository '\S+' not found|Authentication failed for '\S+'|unable to access '\S+': The requested URL returned error: \d+|Could not read from remote repository\.)$/;

/**
 * Why git failed, in its own words. Node puts the whole command in front of them, which is all that then fits. What
 * the server says is left out, because a person or an agent would read it as if patient-zero had said it.
 */
function inGitsWords(err) {
  const because = (why) => new Error(clean(why, 240), { cause: err });
  if (err.killed) return because(`git took longer than ${CLONE_TIMEOUT_MS / 1000} seconds`);
  const lines = String(err.stderr ?? '').split(/\r?\n/);
  // Over ssh, the server can write before git says anything.
  const from = lines.includes('fatal: Could not read from remote repository.') ? 0 : lines.findIndex((line) => FROM_SERVER.test(line));
  const own = lines.filter((line, i) => from === -1 || i < from || NO_LOGIN.test(line) || ONLY_GIT.test(line));
  if (own.some((line) => NO_LOGIN.test(line))) return because('the repository does not exist, or is private');
  const said = (kind) => own.filter((line) => line.startsWith(kind)).map((line) => line.slice(kind.length)).at(-1);
  const [fatal, error] = [said('fatal: '), said('error: ')];
  if (!fatal && !error) return from === -1 ? err : because('the server gave an error instead of the files');
  return because(fatal && error ? `${fatal} (${error})` : (fatal ?? error));
}

async function folderIn(root, sub) {
  const found = await lookInside(root, sub);
  if (!found?.info.isDirectory()) throw new Error(`there is no folder ${sub} in that repository`);
  return found.target;
}

async function clone({ url, ref, sha }, dir, execFn) {
  // In English, because its messages are read below.
  const env = { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' };
  const opts = { env, timeout: CLONE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 };
  // No hooks, no submodules, no symlinks out of the checkout, and no window that asks for a login.
  const safe = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.symlinks=false', '-c', 'protocol.ext.allow=never', '-c', 'core.longpaths=true', '-c', 'credential.interactive=false'];
  if (sha) {
    // `clone` takes a branch or a tag, not a commit.
    const git = (...args) => execFn('git', [...safe, '-C', dir, ...args], opts);
    await execFn('git', [...safe, 'init', '--quiet', '--template=', '--', dir], opts);
    await git('fetch', '--quiet', '--depth', '1', '--no-recurse-submodules', '--', url, sha)
      // Some servers only hand out branches and tags, with all commits on them.
      .catch(() => git('fetch', '--quiet', '--no-recurse-submodules', '--', url, ref ?? 'HEAD'));
    await git('checkout', '--quiet', '--detach', sha);
  } else {
    await execFn('git', [...safe, 'clone', '--quiet', '--depth', '1', '--no-recurse-submodules', ...(ref ? ['--branch', ref] : []), '--', url, dir], opts);
  }
  const { stdout } = await execFn('git', ['-C', dir, 'rev-parse', 'HEAD'], opts);
  return stdout.trim();
}

/**
 * What the files of a clone do not show. Links were switched off for it, but not for whoever installs from the
 * same address, so what they lead to has to be checked under their names. A submodule is an empty folder here,
 * while Claude Code downloads the ones that hold files of a plugin.
 */
async function notInFiles(dir, execFn) {
  const { stdout } = await execFn('git', ['-C', dir, 'ls-files', '--stage', '-z'], { timeout: CLONE_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024 });
  const links = new Map();
  const submodules = [];
  for (const entry of stdout.split('\0')) {
    const [, mode, id, name] = /^(120000|160000) (\w+) \d\t([\s\S]+)$/.exec(entry) ?? [];
    if (mode === '160000') submodules.push(name);
    if (mode !== '120000') continue;
    const file = path.join(dir, name);
    const info = await lstat(file).catch(() => null);
    const bytes = info?.isFile() && info.size <= MAX_LINK_BYTES ? await readFile(file) : null;
    // Where letter case is ignored, a file or folder can have the same name, and then only one of the two is there.
    if (info && (!bytes || blobId(bytes, id) !== id)) continue;
    links.set(name, bytes ? bytes.toString('utf8') : '');
  }
  // Asked of the disk and not of the system, because both kinds exist on each.
  const ignoresCase = await stat(path.join(dir, '.GIT')).then(() => true, () => false);
  return { links, submodules, ignoresCase };
}

/** The name git gives to these contents, with the same hash as in `like`. */
const blobId = (bytes, like) => createHash(like.length === 40 ? 'sha1' : 'sha256').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

/** Download every skill a site lists in its well-known index. */
async function download(siteUrl, dir, fetchFn) {
  const base = siteUrl.replace(/[?#].*$/, '').replace(/\/+$/, '');
  const origin = new URL(base).origin;
  let index;
  let indexUrl;
  for (const prefix of [...new Set([base, origin])]) {
    for (const known of ['.well-known/agent-skills', '.well-known/skills']) {
      indexUrl = `${prefix}/${known}/index.json`;
      const body = await get(indexUrl, fetchFn, MAX_INDEX_BYTES);
      if (!body) continue;
      try {
        index = JSON.parse(body.toString('utf8'));
      } catch {
        continue; // sites often answer 200 with an HTML page
      }
      if (Array.isArray(index?.skills)) break;
      index = undefined;
    }
    if (index) break;
  }
  if (!index) throw new Error(`no skill index found at ${siteUrl}`);

  let count = 0;
  for (const skill of index.skills) {
    if (!/^[A-Za-z0-9][\w.-]*$/.test(skill?.name ?? '')) throw new Error('the site lists a skill with an unsafe name');
    const files = Array.isArray(skill.files)
      ? skill.files.map((f) => [f, new URL(`${skill.name}/${f}`, indexUrl)])
      : skill.type === 'skill-md' && skill.url
        ? [['SKILL.md', new URL(skill.url, indexUrl)]]
        : null;
    if (!files) throw new Error(`skill ${skill.name} is published in a format patient-zero cannot check`);

    for (const [rel, url] of files) {
      const target = path.resolve(dir, skill.name, String(rel));
      if (!target.startsWith(path.resolve(dir, skill.name) + path.sep)) throw new Error(`skill ${skill.name} lists a file outside its own folder: ${rel}`);
      // Git keeps its own files in such a folder, and tools leave it out. No site has a reason to offer one.
      if (/(?:^|[\\/])\.git(?:[\\/]|$)/i.test(String(rel))) throw new Error(`skill ${skill.name} lists a file in a folder named .git: ${rel}`);
      if (url.protocol !== 'https:') throw new Error(`skill ${skill.name} is served over an unencrypted connection`);
      count += 1;
      if (count > MAX_REMOTE_FILES) throw new Error(`the site lists more than ${MAX_REMOTE_FILES} files, too many to check`);
      const body = await get(url.href, fetchFn, MAX_FILE_BYTES);
      if (!body) throw new Error(`could not download ${rel} from skill ${skill.name}`);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, body);
    }
  }
  return null;
}

async function get(url, fetchFn, maxBytes) {
  const resp = await fetchFn(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { 'User-Agent': 'node' } });
  if (!resp.ok) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of resp.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error(`${url} is too large to check`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
