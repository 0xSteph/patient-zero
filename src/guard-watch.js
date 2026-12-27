import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Watches over the guard's own hooks. A script can take them out of the settings, or set `disableAllHooks`, and no check
 * of a command sees that coming. A second later Claude Code reads its settings again, and until then the old hooks run:
 * ConfigChange can refuse the new settings, and the session keeps its guard. Claude Code shows nobody that this happened,
 * so the guard writes it down and says it with the next command. Without one, FileChanged shows it for a moment.
 *
 * This is only text and a few small files, because guard-run.js loads it before every command.
 */

const DAY_MS = 24 * 60 * 60_000;
const RESTART = 'The guard still runs in this session until you restart Claude Code or save a permission rule. Until then, this session also ignores other changes to your settings.';
const AGAIN = 'run "patient-zero install-guard" again in your own terminal, with the options you used before';

const folder = (home) => path.join(home, '.patient-zero', 'warnings');
/** Each session has its own, since another one can have other settings. */
const fileOf = (home, session, kind) => (/^[\w-]{1,100}$/.test(session ?? '') ? path.join(folder(home), `${session}.${kind}`) : null);

export const warningFile = (home, session) => fileOf(home, session, 'txt');

/** What has to be said in this session, or null. */
export function readWarning(home, session) {
  try {
    return readFileSync(warningFile(home, session), 'utf8') || null;
  } catch {
    return null;
  }
}

export const forgetWarning = (home, session) => quietly(() => rmSync(warningFile(home, session), { force: true }));

function quietly(work) {
  try {
    return work();
  } catch {
    return undefined;
  }
}

function write(home, file, text) {
  if (!file) return;
  quietly(() => {
    mkdirSync(folder(home), { recursive: true, mode: 0o700 });
    writeFileSync(file, text, { mode: 0o600 });
  });
}

/** `null` when there is no such file, and `{ broken: true }` when Claude Code would not use it. */
function readSettings(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    return ['ENOENT', 'ENOTDIR'].includes(err.code) ? null : { broken: true };
  }
  try {
    // No comments and no trailing commas, since Claude Code takes neither.
    const doc = JSON.parse(text.replace(/^\uFEFF/, ''));
    return isUsable(doc) ? { doc } : { broken: true };
  } catch {
    return { broken: true };
  }
}

/** Claude Code leaves out a whole file for one value of the wrong kind. These are the likely places, not all of them. */
function isUsable(doc) {
  const plain = (v) => v === undefined || (v !== null && typeof v === 'object' && !Array.isArray(v));
  const list = (v) => v === undefined || Array.isArray(v);
  if (!doc || ![doc, doc.permissions, doc.hooks, doc.env].every(plain) || !['string', 'undefined'].includes(typeof doc.model)) return false;
  if (![doc.permissions?.allow, doc.permissions?.ask, doc.permissions?.deny].every(list)) return false;
  return Object.values(doc.hooks ?? {}).every((groups) => Array.isArray(groups) && groups.every((g) => g && Array.isArray(g.hooks)));
}

/**
 * Where is the guard in the settings this session uses?
 * @returns {Promise<{ missing: string[], off?: string, broken?: string, managed?: boolean }>} the hooks that are in none of
 *   them, the file that switches off all hooks, and a file with a mistake
 */
export async function lookForGuard({ home, moved, project, managedDir }) {
  const { MANAGED, missingHooks } = await import('./guard-installer.js');
  const read = (file) => ({ file, ...readSettings(file) });
  // The installer finds the settings through HOME, and the guard through the account. Those can differ.
  const user = [...new Set(moved ? [moved] : [home, homedir()].map((h) => path.join(h, '.claude')))].map((dir) => read(path.join(dir, 'settings.json')));
  const [shared, local] = project ? ['settings.json', 'settings.local.json'].map((name) => read(path.join(project, '.claude', name))) : [{}, {}];
  const machine = read(path.join(managedDir ?? MANAGED[process.platform] ?? '/nowhere', 'managed-settings.json'));
  const lacks = (f) => missingHooks(f.doc);
  if (lacks(machine).every((event) => event === 'ConfigChange')) return { missing: [], managed: true };
  const files = [...user, shared, local];
  const lists = files.map(lacks);
  // Anything but `false` counts, as Claude Code does. The project's own local file goes before the others.
  const says = (f) => f.doc?.disableAllHooks;
  const off = says(local) !== undefined ? [local] : [...user, shared];
  return {
    missing: lists[0].filter((event) => lists.every((list) => list.includes(event))),
    off: off.find((f) => says(f) !== undefined && says(f) !== false)?.file,
    broken: files.find((f) => f.broken)?.file,
  };
}

/** At the start of a session: what is not there now was not taken out during it. */
export async function startWatching(event, where) {
  const { home } = where;
  const { missing, managed } = await lookForGuard(where);
  const id = event.session_id;
  if (managed) return {};
  quietly(() => mkdirSync(folder(home), { recursive: true, mode: 0o700 }));
  sweep(home);
  // After /clear or a summary the same program goes on, perhaps with settings that it refused before.
  const isNew = !['clear', 'compact'].includes(event.source);
  if (isNew && missing.length > 0) write(home, fileOf(home, id, 'known'), missing.join('\n'));
  // Not in any file: someone starts it another way, such as with --settings.
  const notice = isNew && missing.length > 0 && missing.length < 5 ? `patient-zero: part of the guard is missing from your settings (${missing.join(', ')}), so it does not notice everything. That is so after an update, or when something changed them. To repair it, ${AGAIN}.` : null;
  return { notice, watch: missing.includes('ConfigChange') ? null : warningFile(home, id) };
}

function sweep(home) {
  for (const name of quietly(() => readdirSync(folder(home))) ?? []) {
    const file = path.join(folder(home), name);
    quietly(() => Date.now() - statSync(file).mtimeMs > 7 * DAY_MS && rmSync(file, { force: true }));
  }
}

/**
 * The settings changed. @returns {Promise<string|null>} what is wrong with them, for the person, or null when they can be used
 */
export async function settingsChanged(event, { shown, ...where }) {
  const { home } = where;
  const id = event.session_id;
  const known = (quietly(() => readFileSync(fileOf(home, id, 'known'), 'utf8')) ?? '').split('\n');
  const look = async () => {
    const { missing, off, broken } = await lookForGuard(where);
    const lost = missing.filter((e) => !known.includes(e));
    if (off) return `patient-zero: ${shown(off)} now has "disableAllHooks", which switches this guard off. ${RESTART} If you did not do this, take that line out before you start another session.`;
    if (lost.length > 0 && broken) return `patient-zero: ${shown(broken)} has a mistake in it, so Claude Code leaves out the whole file, and the guard with it. ${RESTART} Repair the file before you start another session.`;
    return lost.length > 0 ? `patient-zero: the guard was taken out of your settings, or changed so that it no longer works${event.file_path ? ` (${shown(event.file_path)})` : ''}. ${RESTART} If you did not do this, ${AGAIN}, before you start another session.` : null;
  };
  let wrong = await look();
  // Somebody can be in the middle of writing the file.
  if (wrong) {
    await sleep(250);
    wrong = await look();
  }
  if (wrong) write(home, warningFile(home, id), wrong);
  else forgetWarning(home, id);
  return wrong;
}
