import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

// Also matches the hook written by 0.3.0, so an upgrade replaces it.
const TAG = '--patient-zero';
const MARKER = /(?:bin[\\/]cli\.js|patient-zero)"? guard$|\s--patient-zero$/;
const DENY_EDITS = 'Edit(~/.patient-zero/**)';
/** PreSkillShellCommand is the newest event used here. */
export const MIN_CLAUDE_CODE = '2.1.332';

const MANAGED = {
  win32: 'C:\\Program Files\\ClaudeCode',
  darwin: '/Library/Application Support/ClaudeCode',
  linux: '/etc/claude-code',
};

/** Checks that fail, time out or cannot start stop the action instead of letting it through. */
const checked = (command) => ({ type: 'command', command, timeout: 180, onFailure: 'block' });

function hooksFor(command) {
  return {
    PreToolUse: { matcher: 'Bash|PowerShell|Skill|mcp__.*', hooks: [checked(command)] },
    UserPromptExpansion: { hooks: [checked(command)] },
    PreSkillShellCommand: { hooks: [checked(command)] },
    // Only records an answer you already gave, so it never makes Claude wait.
    PostToolUse: { matcher: 'Bash|PowerShell|Skill|mcp__.*', hooks: [{ type: 'command', command, timeout: 60, async: true }] },
    SessionStart: { hooks: [{ type: 'command', command, timeout: 30 }] },
  };
}

/**
 * Add the patient-zero hooks to Claude Code settings. Other settings and hooks are left untouched.
 * `managed` writes the machine-wide settings, which a project cannot switch off. Having any also
 * makes Claude Code load its own guard, which keeps mods from overruling the hooks.
 */
export async function installGuard({ guardPath, project = false, managed = false, cwd = process.cwd(), home = homedir(), nodePath = process.execPath, managedDir = MANAGED[process.platform] }) {
  // npx runs from a cache that is cleaned up later. A hook pointing there would stop
  // working without telling anyone, which is worse than having no guard.
  if (/[\\/]_npx[\\/]|[\\/]dlx-/.test(guardPath)) {
    throw new Error('the guard needs a permanent install. Run `npm install -g patient-zero`, then `patient-zero install-guard`.');
  }
  const { file, settings } = await load({ project, managed, cwd, home, managedDir });
  const existed = strip(settings);
  settings.hooks ??= {};
  for (const [event, group] of Object.entries(hooksFor(`"${nodePath}" "${guardPath}" ${TAG}`))) {
    settings.hooks[event] ??= [];
    settings.hooks[event].push(group);
  }
  settings.permissions ??= {};
  settings.permissions.deny = [...new Set([...(settings.permissions.deny ?? []), DENY_EDITS])];
  await save(file, settings);
  return { path: file, action: existed ? 'updated' : 'created' };
}

export async function removeGuard({ project = false, managed = false, cwd = process.cwd(), home = homedir(), managedDir = MANAGED[process.platform] }) {
  const { file, settings } = await load({ project, managed, cwd, home, managedDir });
  const removed = strip(settings);
  if (removed) await save(file, settings);
  return { path: file, removed };
}

async function load({ project, managed, cwd, home, managedDir }) {
  if (managed && !managedDir) throw new Error(`machine-wide settings are not supported on ${process.platform}`);
  const file = managed ? path.join(managedDir, 'managed-settings.json') : path.join(project ? cwd : home, '.claude/settings.json');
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

/** Take out everything installGuard added, and anything left empty by that. */
function strip(settings) {
  let found = false;
  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    const kept = groups
      .map((g) => {
        if (!Array.isArray(g?.hooks)) return g;
        const hooks = g.hooks.filter((h) => !MARKER.test(h?.command ?? ''));
        if (hooks.length === g.hooks.length) return g;
        found = true;
        return { ...g, hooks };
      })
      .filter((g) => !Array.isArray(g?.hooks) || g.hooks.length > 0);
    settings.hooks[event] = kept;
    if (kept.length === 0) delete settings.hooks[event];
  }
  if (!found) return false;
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  const deny = settings.permissions?.deny;
  if (Array.isArray(deny) && deny.includes(DENY_EDITS)) {
    settings.permissions.deny = deny.filter((r) => r !== DENY_EDITS);
    if (settings.permissions.deny.length === 0) delete settings.permissions.deny;
    if (Object.keys(settings.permissions).length === 0) delete settings.permissions;
  }
  return true;
}
