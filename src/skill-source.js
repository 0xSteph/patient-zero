import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execProgram } from './programs.js';

const CLONE_TIMEOUT_MS = 90_000;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_REMOTE_FILES = 3000;

/**
 * Work out what a `skills add` source refers to. Mirrors the forms the skills CLI accepts:
 * local paths, owner/repo[/path][@skill], GitHub and git URLs, and plain sites that publish
 * a /.well-known skills index (which is how the surge.sh wave was delivered).
 */
export function parseSource(source) {
  if (!source || source.startsWith('-') || /[\s\0]/.test(source)) throw new Error(`not a skill source: ${source}`);
  if (/^(?:\.{1,2}(?:[\\/]|$)|[\\/~]|[A-Za-z]:[\\/])/.test(source)) return { type: 'local', path: source };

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
 * Download a skill source into a temporary folder without running anything from it.
 * @param {string|{ type: string, url?: string, ref?: string, sha?: string, path?: string }} source as text, or
 *   already parsed. `sha` is an exact commit and goes before `ref`; `path` is a folder in the repository.
 * @returns {Promise<{ dir: string, revision: string|null, missing?: string[], cleanup: () => Promise<void> }>}
 *   `missing` names folders that git takes from other repositories, which are not downloaded
 */
export async function fetchSource(source, { cwd = process.cwd(), execFn = execProgram, fetchFn = fetch } = {}) {
  const parsed = typeof source === 'string' ? parseSource(source) : source;
  if (parsed.type === 'local') {
    const dir = path.resolve(cwd, parsed.path.replace(/^~(?=[\\/]|$)/, process.env.HOME ?? process.env.USERPROFILE ?? '~'));
    if (!(await stat(dir)).isDirectory()) throw new Error(`${parsed.path} is not a folder`);
    return { dir, revision: null, cleanup: async () => {} };
  }

  const tmp = await mkdtemp(path.join(tmpdir(), 'p0-skill-'));
  const cleanup = () => rm(tmp, { recursive: true, force: true });
  try {
    const dir = path.join(tmp, 'src');
    const revision = parsed.type === 'git' ? await clone(parsed, dir, execFn) : await download(parsed.url, dir, fetchFn);
    const missing = parsed.type === 'git' ? await submodules(dir, parsed.path ?? '') : [];
    return { dir: parsed.type === 'git' && parsed.path ? await folderIn(dir, parsed.path) : dir, revision, missing, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

async function folderIn(dir, sub) {
  const [root, target] = await Promise.all([realpath(dir), realpath(path.join(dir, sub)).catch(() => null)]);
  if (!target || !`${target}${path.sep}`.startsWith(root + path.sep) || !(await stat(target)).isDirectory()) throw new Error(`there is no folder ${sub} in that repository`);
  return target;
}

/** Submodules inside the part that is looked at. */
async function submodules(dir, sub) {
  const text = await readFile(path.join(dir, '.gitmodules'), 'utf8').catch(() => '');
  const inside = path.posix.join(sub, '/').replace(/^\.?\//, '');
  return [...text.matchAll(/^[ \t]*path[ \t]*=[ \t]*(\S.*)$/gm)].map((m) => m[1].trim()).filter((p) => `${p}/`.startsWith(inside));
}

async function clone({ url, ref, sha }, dir, execFn) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' };
  const opts = { env, timeout: CLONE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 };
  // No hooks, no submodules, no symlinks out of the checkout.
  const safe = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.symlinks=false', '-c', 'protocol.ext.allow=never', '-c', 'core.longpaths=true'];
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
