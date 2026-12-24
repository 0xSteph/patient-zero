import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { githubRepo } from './source-age.js';
import { frontmatter } from './text.js';

const SKIP = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv']);

/** Shipped inside Claude Code itself, so there is no file on disk to check. */
const BUILT_IN = new Set(['artifact-capabilities', 'artifact-design', 'artifact-diagramming', 'batch', 'claude-api', 'claude-approvals', 'code-review', 'dataviz', 'debug', 'eval-builder', 'fewer-permission-prompts', 'init', 'keybindings-help', 'loop', 'plugin-authoring', 'review', 'run', 'schedule', 'security-review', 'ship', 'ship-local', 'simplify', 'steward', 'update-config', 'verify', 'workflow-authoring']);
export const isBuiltIn = (name) => BUILT_IN.has(name);

/**
 * Find the files behind a skill or command name. Hooks only get the name, and a skill answers to
 * its folder name and to the `name` in its header, so both are tried in every place skills live.
 *
 * @returns {Promise<Array<{ kind: 'skill'|'command', path: string }>>} real paths; empty if not found
 */
export async function findSkill(name, { cwd, home }) {
  const full = String(name ?? '').replace(/^\//, '');
  const parts = full.split(':');
  const leaf = parts.pop();
  if (!leaf || leaf === '.' || leaf === '..' || /[\\\0]/.test(full)) return [];
  const prefix = parts.join(':');

  const hits = new Map();
  const add = async (kind, p) => hits.set(await realpath(p).catch(() => p), kind);
  const wanted = async (dir) =>
    path.basename(dir) === leaf || path.basename(dir) === full || [leaf, full].includes(await declaredName(path.join(dir, 'SKILL.md')));

  // Personal and project skills. A prefix can be a subfolder of the project ("apps/web:deploy").
  const bases = [home];
  for (let dir = cwd; dir; dir = path.dirname(dir) === dir ? null : path.dirname(dir)) {
    bases.push(dir);
    if (prefix && !/\.\./.test(prefix)) bases.push(path.join(dir, prefix));
  }
  for (const base of new Set(bases)) {
    for (const agent of ['.claude', '.agents']) {
      for (const dir of await skillDirs(path.join(base, agent, 'skills'), 3)) if (await wanted(dir)) await add('skill', dir);
    }
    const command = path.join(base, '.claude/commands', ...full.split(':')) + '.md';
    if (await isFile(command)) await add('command', command);
  }

  // Plugins. `marketplaces` is a catalogue, so it only counts when no installed copy exists.
  if (prefix) {
    const root = path.join(home, '.claude/plugins');
    const inPlugin = (p) => path.relative(root, p).split(path.sep).includes(prefix);
    const collect = async (dirs) => {
      for (const top of dirs) {
        for (const dir of await skillDirs(top, 8)) if (inPlugin(dir) && (await wanted(dir))) await add('skill', dir);
        for (const file of await commandFiles(top, leaf, 8)) if (inPlugin(file)) await add('command', file);
      }
    };
    const tops = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter((e) => !e.isFile()).map((e) => path.join(root, e.name));
    await collect(tops.filter((t) => path.basename(t) !== 'marketplaces'));
    if (hits.size === 0) await collect([path.join(root, 'marketplaces')]);
  }
  return [...hits].map(([p, kind]) => ({ kind, path: p }));
}

/** Folders below `root` that hold a SKILL.md. Links are followed, since installers link skills between agents. */
export async function skillDirs(root, depth) {
  const out = [];
  const seen = new Set();
  async function walk(dir, level) {
    const real = await realpath(dir).catch(() => null);
    if (!real || seen.has(real)) return;
    seen.add(real);
    const entries = await readdir(real, { withFileTypes: true }).catch(() => []);
    if (entries.some((e) => e.name.toLowerCase() === 'skill.md')) out.push(dir);
    if (level >= depth) return;
    await Promise.all(entries.filter((e) => !e.isFile() && !SKIP.has(e.name)).map((e) => walk(path.join(dir, e.name), level + 1)));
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

async function declaredName(file) {
  let handle;
  try {
    handle = await open(file, 'r');
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(8192), 0, 8192, 0);
    const value = /^name\s*:\s*(.+?)\s*$/m.exec(frontmatter(buffer.toString('utf8', 0, bytesRead)))?.[1];
    return value?.replace(/\s+#.*$/, '').replace(/^(["'])(.*)\1$/, '$2');
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

/** The GitHub owner of the marketplace an installed plugin came from, or null. */
export async function marketplaceOwner(dir, home) {
  // Only the user's own plugins folder counts. A project can contain a folder that looks like it.
  const root = await realPath(path.join(home, '.claude/plugins'));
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
