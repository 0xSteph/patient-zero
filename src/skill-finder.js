import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { listedFolders } from './approvals.js';
import { claudeDir, otherClaudeDir } from './claude-dir.js';
import { trackedFiles } from './git-index.js';
import { MANAGED } from './guard-installer.js';
import { parseJsonc } from './jsonc.js';
import { within } from './mods.js';
import { githubRepo } from './source-age.js';
import { frontmatter, isSlowHeader } from './text.js';

const SKIP = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv']);
/** How far to look for skills in the subfolders of a project. Those that git tracks are found at any depth. */
const MAX_NESTED_LEVELS = 12;
const MAX_NESTED_FOLDERS = 5_000;
const HOLDS_SKILLS = /^\.(?:claude|agents)$/i;

/** Shipped inside Claude Code itself, so there is no file on disk to check. */
const BUILT_IN = new Set(['artifact-capabilities', 'artifact-design', 'artifact-diagramming', 'batch', 'claude-api', 'claude-approvals', 'code-review', 'dataviz', 'debug', 'eval-builder', 'fewer-permission-prompts', 'init', 'keybindings-help', 'loop', 'plugin-authoring', 'review', 'run', 'schedule', 'security-review', 'ship', 'ship-local', 'simplify', 'steward', 'update-config', 'verify', 'workflow-authoring']);
export const isBuiltIn = (name) => BUILT_IN.has(name);

/**
 * Find the files behind a skill or command name. Hooks only get the name, and a skill answers to
 * its folder name and to the `name` in its header, so both are tried in every place skills live.
 *
 * @param {{ cwd: string, home: string, session?: string, onPartial?: () => void, onUnclear?: (dir: string) => void }} where
 *   `session` is the one whose mods count, or "*" for any. `onPartial` is called when nothing was found and the project
 *   has folders that were not searched, and `onUnclear` for a skill whose header cannot be read, so that it may have this name
 * @returns {Promise<Array<{ kind: 'skill'|'command', path: string }>>} real paths; empty if not found
 */
export async function findSkill(name, { cwd, home, session = '*', onPartial, onUnclear }) {
  const full = String(name ?? '').replace(/^\//, '');
  const parts = full.split(':');
  const leaf = parts.pop();
  if (!leaf || leaf === '.' || leaf === '..' || /[\\\0]/.test(full)) return [];
  const prefix = parts.join(':');

  const hits = new Map();
  const add = async (kind, p) => hits.set(await realpath(p).catch(() => p), kind);
  const wanted = async (dir) => {
    if (path.basename(dir) === leaf || path.basename(dir) === full) return true;
    const { names, unclear } = await declaredNames(path.join(dir, 'SKILL.md'));
    if (unclear) onUnclear?.(dir);
    return names.includes(leaf) || names.includes(full);
  };

  // Personal and project skills. A prefix can be a subfolder of the project ("apps/web:deploy").
  const own = otherClaudeDir(home);
  const bases = own ? [] : [home];
  for (let dir = cwd; dir; dir = path.dirname(dir) === dir ? null : path.dirname(dir)) {
    bases.push(dir);
    if (prefix && !/\.\./.test(prefix)) bases.push(path.join(dir, prefix));
  }
  const lookIn = async (base, called = full, claude = path.join(base, '.claude')) => {
    for (const agent of [claude, path.join(base, '.agents')]) {
      for (const dir of await skillDirs(path.join(agent, 'skills'), 3)) if (await wanted(dir)) await add('skill', dir);
    }
    const command = path.join(claude, 'commands', ...called.split(':')) + '.md';
    if (await isFile(command)) await add('command', command);
  };
  if (own) await lookIn(home, full, own);
  for (const base of new Set(bases)) await lookIn(base);

  // Plugins. `marketplaces` is a catalogue, so it only counts when no installed copy exists.
  if (prefix) {
    const root = path.join(claudeDir(home), 'plugins');
    const { installedPlugins, runInPlace } = await import('./plugin-finder.js');
    const inPlace = await runInPlace(prefix, home);
    const inPlugin = (p) => inPlace.some(({ dir }) => within(dir, p)) || (path.relative(root, p).split(path.sep).includes(prefix) && !inPlace.some(({ copies }) => within(copies, p)));
    const collect = async (dirs) => {
      for (const top of dirs) {
        for (const dir of await skillDirs(top, 8)) if (inPlugin(dir) && (await wanted(dir))) await add('skill', dir);
        for (const file of await commandFiles(top, leaf, 8)) if (inPlugin(file)) await add('command', file);
      }
    };
    await collect(inPlace.map(({ dir }) => dir));
    const tops = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter((e) => !e.isFile()).map((e) => path.join(root, e.name));
    await collect(tops.filter((t) => path.basename(t) !== 'marketplaces'));
    // A plugin can also lie in a folder of skills, or in one that a setting names.
    for (const { path: top } of (await installedPlugins(home, { cwd, sessionId: session })).filter((p) => p.name === prefix)) {
      for (const dir of await skillDirs(top, 8)) if (await wanted(dir)) await add('skill', dir);
      for (const file of await commandFiles(top, leaf, 8)) await add('command', file);
    }
    if (hits.size === 0) await collect([path.join(root, 'marketplaces')]);
  }

  // Last, the places that take longer to find. A name that leads nowhere can only be asked about unseen.
  if (hits.size === 0) {
    const { folders, all } = await otherFolders({ cwd, home });
    for (const base of folders) {
      // The folder's own name comes first when another skill already has this one: `cli:verify`.
      if (!prefix) await lookIn(base);
      else if (`/${base.split(path.sep).join('/')}`.endsWith(`/${prefix}`)) await lookIn(base, leaf);
    }
    if (hits.size === 0 && !all) onPartial?.();
  }
  return [...hits].map(([p, kind]) => ({ kind, path: p }));
}

/** Folders that Claude Code reads along with the project: the machine-wide one, the main checkout of a worktree and what settings add. */
export async function foldersBeside({ cwd, home }) {
  const project = await projectFolder(cwd);
  const out = [MANAGED[process.platform]].filter(Boolean);
  // A worktree without skills of its own gets those of the main checkout.
  const [, main] = /^gitdir: (.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+\s*$/.exec(await readFile(path.join(project, '.git'), 'utf8').catch(() => '')) ?? [];
  if (main) out.push(path.resolve(project, main));

  for (let dir = cwd, last; dir !== last; last = dir, dir = path.dirname(dir)) {
    for (const file of ['settings.json', 'settings.local.json']) out.push(...(await addedFolders(path.join(dir, '.claude', file), dir, home)));
  }
  out.push(...(await addedFolders(path.join(claudeDir(home), 'settings.json'), cwd, home)), ...(await listedFolders(home)));
  return out.filter((dir) => !elsewhere(dir, cwd));
}

/** Everywhere else Claude Code can load a skill or command from, apart from plugins. */
async function otherFolders({ cwd, home }) {
  const project = await projectFolder(cwd);
  const out = await foldersBeside({ cwd, home });
  // Skills in a subfolder load once Claude works on files there. Not below the home folder, which is no project.
  const nested = within(await realPath(project), await realPath(home)) ? { folders: [], all: true } : await nestedFolders(project);
  return { folders: new Set([...out, ...nested.folders].filter((dir) => !elsewhere(dir, cwd))), all: nested.all };
}

/**
 * On another machine? Only looking at such a folder sends the user's Windows login to whoever runs that
 * machine, and a project can name one. A folder on the share that the user works on is fine.
 */
export function elsewhere(p, cwd) {
  if (process.platform !== 'win32' || !/^[\\/]{2}(?![?.][\\/][A-Za-z]:)/.test(p)) return false;
  return path.parse(p).root.toLowerCase() !== path.parse(cwd).root.toLowerCase();
}

async function addedFolders(file, from, home) {
  const doc = await readFile(file, 'utf8').then(parseJsonc).catch(() => null);
  return [doc?.permissions?.additionalDirectories]
    .flat()
    .filter((d) => typeof d === 'string' && !d.includes('\0'))
    .map((d) => path.resolve(from, d.replace(/^~(?=[\\/]|$)/, () => home)));
}

/**
 * Subfolders with skills of their own, the nearest first.
 * @returns {Promise<{ folders: string[], all: boolean }>} `all` is false when a skill could be in a folder
 *   that was not reached
 */
async function nestedFolders(root) {
  const out = [];
  let level = [root];
  let left = MAX_NESTED_FOLDERS;
  let depth = 0;
  for (; depth <= MAX_NESTED_LEVELS && level.length > 0 && left > 0; depth += 1) {
    const now = level.slice(0, left);
    const beyond = level.slice(left);
    left -= now.length;
    const lists = await Promise.all(now.map((dir) => readdir(dir, { withFileTypes: true }).catch(() => [])));
    if (depth > 0) out.push(...now.filter((_, i) => lists[i].some((e) => HOLDS_SKILLS.test(e.name))));
    level = [...beyond, ...now.flatMap((dir, i) => (isPackages(dir, lists[i]) ? [] : lists[i].filter((e) => e.isDirectory() && e.name !== '.git' && !HOLDS_SKILLS.test(e.name)).map((e) => path.join(dir, e.name))))];
  }
  // What came with a repository is in the list git keeps, however deep and in whatever folder.
  const tracked = await trackedFiles(root);
  const bases = new Set((tracked ?? []).map((name) => /^(.+?)\/\.(?:claude|agents)\//i.exec(name)?.[1]).filter(Boolean));
  const folders = new Set([...out, ...[...bases].map((base) => path.join(root, base))]);
  return { folders: [...folders], all: level.length === 0 || (tracked !== null && !tracked.includes('.gitmodules')) };
}

/** Filled by a package manager, with thousands of folders. Somebody can also give their own folder such a name. */
function isPackages(dir, entries) {
  const name = path.basename(dir);
  return SKIP.has(name) && (!/^\.?venv$/.test(name) || entries.some((e) => e.name === 'pyvenv.cfg'));
}

/** The repository a folder is in, or the folder itself. */
export async function projectFolder(cwd) {
  for (let dir = cwd, last; dir !== last; last = dir, dir = path.dirname(dir)) if (await stat(path.join(dir, '.git')).catch(() => null)) return dir;
  return cwd;
}

/**
 * Folders below `root` that hold a SKILL.md. Links are followed, since installers link skills between agents.
 * @param {string} root
 * @param {number} depth
 * @param {Set<string>} [skip] names of folders to leave out
 */
export async function skillDirs(root, depth, skip = SKIP) {
  const out = [];
  const seen = new Set();
  async function walk(dir, level) {
    const real = await realpath(dir).catch(() => null);
    if (!real || seen.has(real)) return;
    seen.add(real);
    const entries = await readdir(real, { withFileTypes: true }).catch(() => []);
    if (entries.some((e) => e.name.toLowerCase() === 'skill.md')) out.push(dir);
    if (level >= depth) return;
    // A skill can be called "venv" too. Then only its own SKILL.md matters, not everything below it.
    const mayBeSkill = [dir, real].some((d) => path.basename(d).toLowerCase() === 'skills');
    const next = entries.filter((e) => !e.isFile() && (!skip.has(e.name) || (mayBeSkill && e.name !== '.git')));
    await Promise.all(next.map((e) => walk(path.join(dir, e.name), skip.has(e.name) ? depth : level + 1)));
  }
  await walk(root, 0);
  return out.sort();
}

async function commandFiles(root, leaf, depth) {
  const out = [];
  async function walk(dir, level) {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && level < depth && !SKIP.has(e.name)) await walk(p, level + 1);
      else if (e.isFile() && e.name === `${leaf}.md` && path.basename(dir) === 'commands') out.push(p);
    }
  }
  await walk(root, 0);
  return out;
}

/**
 * How much of a file is read to find the end of its header. The first is also the longest header that is read as YAML,
 * because one that was made for it can keep a YAML reader busy for minutes.
 */
export const QUICK_HEADER = 8 * 1024;
const MAX_HEADER = 256 * 1024;
const PLAIN_NAME = /^name\s*:\s*(\S.*)$/gm;
/** Without a backslash, a type, an anchor or a block, YAML and a simple reading agree. */
const PLAIN_VALUE = /^(?:[\w.-][^\\]*|"[^"\\]*"|'[^'\\]*')$/;
/** The start of a line that can set a key in a way that does not look like one. */
const UNUSUAL_KEY = /^[?{"'&!*]/m;
/** After comments, a plain key at the margin. Inside a `{` that is not there, a line can look like a key and be text. */
const PLAIN_START = /^(?:[ \t]*(?:#[^\r\n]*)?[\r\n])*\w/;

/**
 * The names a skill gives itself. Nearly every header has one plain line for it. Any other is read the way YAML
 * is, because a skill of a project that takes a built-in skill's name replaces that one, however it is written.
 * @returns {Promise<{ names: string[], unclear: boolean }>} `unclear` means there may be a name that could not be read
 */
async function declaredNames(file) {
  let handle;
  try {
    handle = await open(file, 'r');
    const read = async (size) => {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(size), 0, size, 0);
      return { text: buffer.toString('utf8', 0, bytesRead), whole: bytesRead < size };
    };
    let { text, whole } = await read(QUICK_HEADER);
    if (!/^\uFEFF?---[ \t]*\r?\n/.test(text)) return { names: [], unclear: false };
    if (!whole && !frontmatter(text)) ({ text, whole } = await read(MAX_HEADER));
    const header = frontmatter(text);
    if (!header) return { names: [], unclear: !whole };
    const found = [...header.matchAll(PLAIN_NAME)].map((m) => m[1].split(/\s#/, 1)[0].trim());
    const names = found.map((v) => v.replace(/^(["'])(.*)\1$/, '$2'));
    const plain = PLAIN_START.test(header) && !UNUSUAL_KEY.test(header) && found.every((v) => PLAIN_VALUE.test(v));
    if (names.length > 0 ? plain : !/\bname\b|\\/.test(header)) return { names, unclear: false };
    if (isSlowHeader(header, QUICK_HEADER)) return { names, unclear: true };
    try {
      const { name } = (await import('yaml')).parse(header, { merge: true, logLevel: 'error' }) ?? {};
      return { names: [...names, String(name ?? '').trim()].filter(Boolean), unclear: false };
    } catch {
      return { names, unclear: true };
    }
  } catch {
    return { names: [], unclear: false };
  } finally {
    await handle?.close();
  }
}

/** The GitHub owner of the marketplace an installed plugin came from, or null. */
export async function marketplaceOwner(dir, home) {
  // Only the user's own plugins folder counts. A project can contain a folder that looks like it.
  const root = await realPath(path.join(claudeDir(home), 'plugins'));
  const [kind, name, ...rest] = path.relative(root, await realPath(dir)).split(path.sep);
  if (!/^(?:cache|marketplaces)$/.test(kind) || !name || rest.length === 0) return null;
  try {
    const known = JSON.parse(await readFile(path.join(root, 'known_marketplaces.json'), 'utf8'));
    const source = Object.hasOwn(known, name) ? known[name]?.source : null;
    return /^([\w.-]+)\/[\w.-]+$/.exec(source?.repo ?? '')?.[1] ?? githubRepo(source?.url)?.owner ?? null;
  } catch {
    return null;
  }
}

/** Where a path really leads. Installers link skills between agents, and one folder must have one name. */
export const realPath = (p) => realpath(p).catch(() => path.resolve(p));

const isFile = (p) => stat(p).then((s) => s.isFile(), () => false);
