import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const MATCHER = 'Bash|PowerShell|Skill';
const MARKER = /(?:bin[\\/]cli\.js|patient-zero)"? guard$/;

/**
 * Add or remove the patient-zero PreToolUse hook in Claude Code settings.
 * Other settings and hooks are left untouched.
 */
export async function installGuard({ cliPath, project = false, cwd = process.cwd(), home = homedir(), nodePath = process.execPath }) {
  // npx runs from a cache that is cleaned up later. A hook pointing there would stop
  // working without telling anyone, which is worse than having no guard.
  if (/[\\/]_npx[\\/]|[\\/]dlx-/.test(cliPath)) {
    throw new Error('the guard needs a permanent install. Run `npm install -g patient-zero`, then `patient-zero install-guard`.');
  }
  const { file, settings } = await load({ project, cwd, home });
  const command = `"${nodePath}" "${cliPath}" guard`;
  const existed = strip(settings);
  settings.hooks ??= {};
  settings.hooks.PreToolUse ??= [];
  settings.hooks.PreToolUse.push({ matcher: MATCHER, hooks: [{ type: 'command', command, timeout: 180 }] });
  await save(file, settings);
  return { path: file, action: existed ? 'updated' : 'created' };
}

export async function removeGuard({ project = false, cwd = process.cwd(), home = homedir() }) {
  const { file, settings } = await load({ project, cwd, home });
  const removed = strip(settings);
  if (removed) await save(file, settings);
  return { path: file, removed };
}

async function load({ project, cwd, home }) {
  const file = path.join(project ? cwd : home, '.claude/settings.json');
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { file, settings: {} };
    throw err;
  }
  try {
    const settings = JSON.parse(raw);
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('not a JSON object');
    return { file, settings };
  } catch (err) {
    throw new Error(`${file} is not valid JSON (${err.message}); fix it first, nothing was changed`);
  }
}

async function save(file, settings) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
}

function strip(settings) {
  const groups = settings.hooks?.PreToolUse;
  if (!Array.isArray(groups)) return false;
  let found = false;
  const kept = groups
    .map((g) => {
      if (!Array.isArray(g?.hooks)) return g;
      const hooks = g.hooks.filter((h) => !MARKER.test(h?.command ?? ''));
      if (hooks.length === g.hooks.length) return g;
      found = true;
      return { ...g, hooks };
    })
    .filter((g) => !Array.isArray(g?.hooks) || g.hooks.length > 0);
  if (!found) return false;
  settings.hooks.PreToolUse = kept;
  if (kept.length === 0) delete settings.hooks.PreToolUse;
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return true;
}
