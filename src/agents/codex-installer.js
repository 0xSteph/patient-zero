import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { otherClaudeDir } from '../claude-dir.js';
import { assertPermanent, lastingNode } from '../guard-installer.js';
import { systemFolder } from './codex.js';

/**
 * Adds the guard to Codex's hooks.json. Codex reads that file next to config.toml, and it holds
 * nothing but hooks, so config.toml and its comments are never rewritten:
 * https://learn.chatgpt.com/docs/hooks.md#where-codex-looks-for-hooks
 */

const TAG = '--patient-zero';
const isOurHook = (hook) => String(hook?.command ?? '').endsWith(` ${TAG}`);
const isOurs = (group) => Array.isArray(group.hooks) && group.hooks.length > 0 && group.hooks.every(isOurHook);
/** Someone may have moved the guard into a group of their own. */
const withoutOurHook = (group) => (!isOurs(group) && Array.isArray(group.hooks) && group.hooks.some(isOurHook) ? { ...group, hooks: group.hooks.filter((h) => !isOurHook(h)) } : group);

function hooksFor(command) {
  // onFailure is in the source but not in the docs (openai/codex#62831). Versions without it ignore it.
  const checked = { type: 'command', command, timeout: 180, onFailure: 'block' };
  return {
    PreToolUse: { matcher: '^(Bash|apply_patch|mcp__.+|.+_mcp_resource.*|skills.*)$', hooks: [checked] },
    // Looks things up once a call is over, and never makes Codex wait.
    PostToolUse: { matcher: '^(Bash|mcp__.+|.+_mcp_resource.*)$', hooks: [{ type: 'command', command, timeout: 60, async: true }] },
    UserPromptSubmit: { hooks: [checked] },
    SessionStart: { matcher: 'startup|resume', hooks: [{ type: 'command', command, timeout: 30 }] },
  };
}

/**
 * `managed` writes the machine-wide file. Codex trusts that one without a review. `project` only works for removing.
 * @returns {Promise<{ path: string, action: 'created'|'updated', notes: string[] }>}
 */
export async function installCodexGuard(options) {
  const { guardPath, nodePath = process.execPath, platform = process.platform, codexHome, home = homedir() } = options;
  // Claude Code has a settings file for one project that is not shared. Codex only has the one that is.
  if (options.project) throw new Error("--project does not work for Codex. Its only hooks file for a project, .codex/hooks.json, is shared with everybody who works on it, and the guard would write paths of this machine into it: on another one the hook fails, and then everything is blocked. Leave out --project to add the guard for your account. That covers this project too.");
  assertPermanent(guardPath, 'patient-zero install-guard --agent codex');
  const file = hooksFile(options);
  const doc = await load(file);
  // A machine-wide hook runs for every user, so it cannot carry one user's CODEX_HOME or CLAUDE_CONFIG_DIR.
  const folders = options.managed ? {} : { '--codex-home': codexHome, '--claude-dir': otherClaudeDir(home) };
  const command = commandLine([await lastingNode(nodePath), guardPath], folders, platform);
  doc.hooks ??= {};
  let existed = false;
  for (const [event, group] of Object.entries(hooksFor(command))) {
    const groups = (doc.hooks[event] = (doc.hooks[event] ?? []).map(withoutOurHook));
    // Codex remembers which hooks the user trusts by their position, so stay in the same place.
    const at = groups.findIndex(isOurs);
    if (at === -1) groups.push(group);
    else groups[at] = group;
    existed ||= at !== -1;
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  return { path: file, action: existed ? 'updated' : 'created', notes: await settingsNotes(options) };
}

/** Is there a guard, of any version? @throws when the file has a mistake */
export const hasCodexGuard = async (options) => Object.values((await load(hooksFile(options))).hooks ?? {}).some((groups) => groups.some((g) => Array.isArray(g.hooks) && g.hooks.some(isOurHook)));

/** `moved` is true when hooks listed after ours changed position, which makes Codex ask about them again. */
export async function removeCodexGuard(options) {
  const file = hooksFile(options);
  const doc = await load(file);
  let removed = false;
  let moved = false;
  for (const [event, groups] of Object.entries(doc.hooks ?? {})) {
    const kept = groups.map(withoutOurHook).filter((g) => !isOurs(g));
    if (JSON.stringify(kept) === JSON.stringify(groups)) continue;
    removed = true;
    moved ||= kept.length > 0 && groups.findIndex(isOurs) < kept.length;
    doc.hooks[event] = kept;
    if (doc.hooks[event].length === 0) delete doc.hooks[event];
  }
  if (removed) {
    if (Object.keys(doc.hooks).length === 0) delete doc.hooks;
    if (Object.keys(doc).length === 0) await rm(file);
    else await writeFile(file, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  }
  return { path: file, removed, moved };
}

function hooksFile({ project = false, managed = false, cwd = process.cwd(), home = homedir(), codexHome = path.join(home, '.codex'), systemDir = systemFolder() }) {
  return path.join(managed ? systemDir : project ? path.join(cwd, '.codex') : codexHome, 'hooks.json');
}

async function load(file) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  const refuse = (why) => new Error(`${file} ${why}; fix it first, nothing was changed`);
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    throw refuse(`is not valid JSON (${err.message})`);
  }
  const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!plain(doc) || (doc.hooks !== undefined && !plain(doc.hooks))) throw refuse('does not look like a Codex hooks file');
  for (const groups of Object.values(doc.hooks ?? {})) if (!Array.isArray(groups) || !groups.every(plain)) throw refuse('does not look like a Codex hooks file');
  // Codex skips the whole file over one key it does not know, and the guard with it.
  const extra = Object.keys(doc).filter((k) => k !== 'hooks' && k !== 'description');
  if (extra.length > 0) throw refuse(`has settings Codex does not accept there (${extra.join(', ')}), so Codex ignores the whole file`);
  return doc;
}

/**
 * One line that starts the guard. On Windows it has to work in both PowerShell and cmd, because Codex
 * uses either. PowerShell does not run a command that begins with a quote, so only the parts of the
 * program's path that need quotes get them. `folders` are options that each name a folder.
 *
 * NODE_OPTIONS is not taken out here, as it is for Claude Code. There a project's settings can set it.
 * Codex gives hooks the environment it was started with, and a project's config.toml cannot add to that
 * (codex-rs/hooks/src/registry.rs).
 */
export function commandLine([node, guard], folders, platform) {
  const given = Object.entries(folders).filter(([, folder]) => folder);
  const paths = [node, guard, ...given.map(([, folder]) => folder)];
  const odd = paths.find((p) => (platform === 'win32' ? /["\u201c-\u201e$%`\r\n]/ : /[\0\r\n]/).test(p));
  if (odd) throw new Error(`cannot start a hook from ${odd}, because of the characters in that path`);
  const quote = platform === 'win32' ? (p) => `"${p}"` : (p) => `'${p.replaceAll("'", "'\\''")}'`;
  const program = platform === 'win32' ? node.split('\\').map((part) => (/^[\w.:~-]*$/.test(part) ? part : quote(part))).join('\\') : quote(node);
  return [program, quote(guard), '--agent codex', ...given.flatMap(([name, folder]) => [name, quote(folder)]), TAG].join(' ');
}

/** Things in config.toml that change what the hooks do. It is only read, never written. */
async function settingsNotes({ home = homedir(), codexHome = path.join(home, '.codex') }) {
  const raw = await readFile(path.join(codexHome, 'config.toml'), 'utf8').catch(() => null);
  if (raw === null) return [];
  let doc;
  try {
    doc = (await import('smol-toml')).parse(raw);
  } catch (err) {
    return [`Your config.toml could not be read (${String(err.message).split('\n')[0]}), so check that hooks are not switched off in it.`];
  }
  const notes = [];
  if (doc.features?.hooks === false || doc.features?.codex_hooks === false) notes.push('Hooks are switched off in your config.toml, so the guard will not run. Switch them on with: codex features enable hooks');
  if (Object.keys(doc.hooks ?? {}).some((k) => k !== 'state')) notes.push('You also have hooks in config.toml. They keep working. Codex shows a warning about using both places, which is harmless.');
  return notes;
}
