import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { claudeDir, otherClaudeDir } from './claude-dir.js';
import { installedAt, PLUGIN_ARGS } from './guard-plugin.js';

// Also matches the hook written by 0.3.0, so an upgrade replaces it.
const TAG = '--patient-zero';
/** Tells the guard that the approvals had seals when it was installed. Not for the machine's guard, since other accounts can have none yet. */
const SEALED = '--sealed';
const MARKER = /(?:bin[\\/]cli\.js|patient-zero)"? guard$|\s--patient-zero$/;
const DENY_EDITS = 'Edit(~/.patient-zero/**)';
// Monitor runs a shell command as well.
const MATCHER = 'Bash|PowerShell|Monitor|Skill|mcp__.*';
/** PreSkillShellCommand is the newest event used here. */
export const MIN_CLAUDE_CODE = '2.1.332';

/** Where the machine's settings are, and skills an organisation installs for everybody. */
export const MANAGED = {
  win32: 'C:\\Program Files\\ClaudeCode',
  darwin: '/Library/Application Support/ClaudeCode',
  linux: '/etc/claude-code',
};

/** Checks that fail, time out or cannot start stop the action instead of letting it through. */
const checked = (program) => ({ type: 'command', ...program, timeout: 180, onFailure: 'block' });

/**
 * Start Node without NODE_OPTIONS. A project's settings can set it, and Node would run the project's
 * code before the first line of the guard, which could then answer yes to everything.
 */
export function cleanStart(words, plat = process.platform, systemRoot = process.env.SystemRoot ?? 'C:\\Windows') {
  if (plat !== 'win32') return { command: '/usr/bin/env', args: ['-u', 'NODE_OPTIONS', ...words] };
  // cmd would act on these characters. A guard that cannot start blocks everything, which is worse.
  if (words.some((w) => /[&|<>^%!"]/.test(w))) return { command: words[0], args: words.slice(1) };
  return { command: path.win32.join(systemRoot, 'System32', 'cmd.exe'), args: ['/d', '/c', 'set', 'NODE_OPTIONS=&', ...words] };
}

/** `program` is a command with a list of arguments, so no shell has to understand the quoting. */
function hooksFor(program, managed) {
  const matcher = MATCHER;
  const quick = { hooks: [{ type: 'command', ...program, timeout: 30 }] };
  // Only records an answer you already gave, so it never makes Claude wait.
  const recorder = { matcher, hooks: [{ type: 'command', ...program, timeout: 60, async: true }] };
  return {
    PreToolUse: { matcher, hooks: [checked(program)] },
    UserPromptExpansion: { hooks: [checked(program)] },
    PreSkillShellCommand: { hooks: [checked(program)] },
    PostToolUse: recorder,
    // What you said yes to can fail, and that is no reason to ask again.
    PostToolUseFailure: recorder,
    SessionStart: quick,
    // Someone takes the guard out of the settings, see guard-watch.js. Nobody can do that to the machine's settings from here.
    ...(managed ? {} : { ConfigChange: quick, FileChanged: quick }),
  };
}

/**
 * What hooks/hooks.json says. A plugin has the same file on every system, so Node is the one on PATH and NODE_OPTIONS stays.
 * Nor can it add a rule for ~/.patient-zero, so the guard looks at the tools that write files as well.
 */
export function pluginHooks() {
  const hooks = hooksFor({ command: 'node', args: PLUGIN_ARGS }, false);
  hooks.PreToolUse.matcher = `${MATCHER}|Edit|MultiEdit|Write|NotebookEdit`;
  return Object.fromEntries(Object.entries(hooks).map(([event, group]) => [event, [group]]));
}

/** Without one of these, something gets past the guard or nobody hears that it is gone. The first three have to stop things. */
export const NEEDED = ['PreToolUse', 'UserPromptExpansion', 'PreSkillShellCommand', 'ConfigChange', 'SessionStart'];

/** A project can write anything into its settings, also what has no text. */
const isOurs = (hook) => MARKER.test([hook?.command, ...(Array.isArray(hook?.args) ? hook.args : [])].filter((part) => typeof part === 'string').join(' '));

const covers = (matcher, event) => [undefined, '', '*'].includes(matcher) || (event === 'PreToolUse' && typeof matcher === 'string' && MATCHER.split('|').every((name) => matcher.split('|').includes(name)));

/** Which of those hooks does this settings file not have, or not in a way that works? The version of the guard and the place of Node don't matter. */
export function missingHooks(settings) {
  // Claude Code leaves out a hook with anything else in there.
  const isText = ({ args }) => args === undefined || (Array.isArray(args) && args.every((a) => typeof a === 'string'));
  const works = (hook, event) => isOurs(hook) && isText(hook) && hook.type === 'command' && !hook.async && !hook.asyncRewake && hook.if === undefined && (NEEDED.indexOf(event) > 2 || hook.onFailure === 'block');
  return NEEDED.filter((event) => {
    const groups = settings?.hooks?.[event];
    return !(Array.isArray(groups) && groups.some((g) => covers(g?.matcher, event) && Array.isArray(g?.hooks) && g.hooks.some((h) => works(h, event))));
  });
}

/**
 * npx runs from a cache that is cleaned up later. A hook pointing there would stop working without
 * telling anyone, which is worse than having no guard.
 */
export function assertPermanent(guardPath, command) {
  if (/[\\/]_npx[\\/]|[\\/]dlx-|[\\/]plugins[\\/]cache[\\/]/.test(guardPath) || [path.dirname(guardPath), path.dirname(path.dirname(guardPath))].some(installedAt)) throw new Error(`the guard needs a permanent install. Run \`npm install -g patient-zero\`, then \`${command}\`.`);
}

/**
 * Add the patient-zero hooks to Claude Code settings. Other settings and hooks are left untouched.
 * `managed` writes the machine-wide settings, which a project cannot switch off. Having any also
 * makes Claude Code load its own guard, which keeps mods from overruling the hooks.
 */
export async function installGuard({ guardPath, project = false, managed = false, cwd = process.cwd(), home = homedir(), nodePath = process.execPath, managedDir = MANAGED[process.platform] }) {
  assertPermanent(guardPath, 'patient-zero install-guard');
  if (project) await removeGuard({ cwd, home: cwd });
  const { file, settings } = await load({ project, managed, cwd, home, managedDir });
  const existed = strip(settings);
  settings.hooks ??= {};
  const other = otherClaudeDir(home);
  for (const [event, group] of Object.entries(hooksFor(cleanStart([await lastingNode(nodePath), guardPath, ...(other ? ['--claude-dir', other] : []), ...(managed ? [] : [SEALED]), TAG]), managed))) {
    settings.hooks[event] ??= [];
    settings.hooks[event].push(group);
  }
  settings.permissions ??= {};
  settings.permissions.deny = [...new Set([...(settings.permissions.deny ?? []), DENY_EDITS])];
  await save(file, settings);
  return { path: file, action: existed ? 'updated' : 'created' };
}

/**
 * Is there a guard in these settings? @returns {Promise<'sealed'|'other'|null>} `other` for one that says nothing about seals
 * @throws when the file has a mistake
 */
export async function hasGuard({ project = false, managed = false, cwd = process.cwd(), home = homedir(), managedDir = MANAGED[process.platform] } = {}) {
  const { settings } = await load({ project, managed, cwd, home, managedDir });
  const isSealed = Object.values(settings.hooks ?? {}).flat().flatMap((g) => g?.hooks ?? []).some((h) => isOurs(h) && Array.isArray(h.args) && h.args.includes(SEALED));
  return isSealed ? 'sealed' : strip(settings) ? 'other' : null;
}

export async function removeGuard({ project = false, managed = false, cwd = process.cwd(), home = homedir(), managedDir = MANAGED[process.platform] }) {
  // Up to 0.4.0, --project wrote to the file a team shares, with paths that only exist on one machine.
  if (project) await removeGuard({ cwd, home: cwd });
  const { file, settings } = await load({ project, managed, cwd, home, managedDir });
  const removed = strip(settings);
  if (removed) await save(file, settings);
  return { path: file, removed };
}

async function load({ project, managed, cwd, home, managedDir }) {
  if (managed && !managedDir) throw new Error(`machine-wide settings are not supported on ${process.platform}`);
  const file = managed ? path.join(managedDir, 'managed-settings.json') : project ? path.join(cwd, '.claude/settings.local.json') : path.join(claudeDir(home), 'settings.json');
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

/**
 * Package managers keep Node in a folder named after its version and delete that on an upgrade. The
 * guard would then be missing, and the agent would block everything it covers. Use the lasting name
 * when there is one that leads to the same program.
 */
export async function lastingNode(nodePath) {
  for (const link of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node', '/home/linuxbrew/.linuxbrew/bin/node']) {
    if ((await realpath(link).catch(() => null)) === (await realpath(nodePath).catch(() => nodePath))) return link;
  }
  return nodePath;
}

/** Take out everything installGuard added, and anything left empty by that. */
function strip(settings) {
  let found = false;
  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    const kept = groups
      .map((g) => {
        if (!Array.isArray(g?.hooks)) return g;
        const hooks = g.hooks.filter((h) => !isOurs(h));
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
