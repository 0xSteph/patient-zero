import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { WELCOME } from './guard-plugin.js';

/**
 * Watches over the guard's own hooks. A script can take them out of the settings, or set `disableAllHooks`, and no check
 * of a command sees that coming. A second later Claude Code reads its settings again, and until then the old hooks run:
 * ConfigChange can refuse the new settings, and the session keeps its guard. Claude Code shows nobody that this happened,
 * so the guard writes it down and says it with the next command. Without one, FileChanged shows it for a moment.
 *
 * A plugin of Claude Code keeps its hooks for as long as a session is open, whatever happens to it. There only
 * `disableAllHooks` has to be refused, and for the rest it is enough to tell the person before the next session.
 *
 * This is only text and a few small files, because guard-run.js loads it before every command.
 */

const DAY_MS = 24 * 60 * 60_000;
const REMOVED_MS = 60_000;
/** Two hooks for the same event start at once, but not at the very same moment. */
const SAME_TIME_MS = 5_000;
const RESTART = 'The guard still runs in this session until you restart Claude Code or save a permission rule, for example with "don\'t ask again". Until then, this session also ignores other changes to your settings.';
const AGAIN = 'run "patient-zero install-guard" again in your own terminal, with the options you used before';
const BACK = 'patient-zero: the guard was switched off or missing in your settings for a while, and is back now. It kept running in this session. If another Claude Code session was started in that time, it runs without the guard, so restart that one.';
const MISTAKE = 'has a mistake in it, so Claude Code leaves out the whole file, and the guard with it.';

const ADDED = 'has a guard of its own now.';

export const watchFolder = (home) => path.join(home, '.patient-zero', 'warnings');
/** Each session has its own, since another one can have other settings. */
const fileOf = (home, session, kind) => (/^[\w-]{1,100}$/.test(session ?? '') ? path.join(watchFolder(home), `${session}.${kind}`) : null);

const textOf = (file) => quietly(() => readFileSync(file, 'utf8')) || null;
const forget = (file) => quietly(() => rmSync(file, { force: true }));

/** A plugin has its own, because it can run next to a guard in the settings and sees other things than that one. */
export const warningFile = ({ home, ownPlugin }, session) => fileOf(home, session, ownPlugin ? 'plugin.txt' : 'txt');

/** What has to be said in this session, or null. */
export const readWarning = (where, session) => textOf(warningFile(where, session));

/** The person heard it. A plugin does not repeat it with every later change, since it lets those through. */
export function warningSaid({ session_id: id }, where, text) {
  forget(warningFile(where, id));
  if (where.ownPlugin) write(where.home, fileOf(where.home, id, 'said'), text);
}

/**
 * The person takes the guard out, which only works in a terminal. Open sessions then let go of it too. If they kept it, every
 * command there would be stopped once patient-zero is uninstalled. Sessions notice within seconds, so this counts for a minute.
 */
const removedFile = (home) => path.join(watchFolder(home), 'removed');
export const rememberRemoval = (home) => write(home, removedFile(home), '');
export const forgetRemoval = (home) => forget(removedFile(home));
const removedByPerson = (home) => quietly(() => Math.abs(Date.now() - statSync(removedFile(home)).mtimeMs) < REMOVED_MS) ?? false;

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
    mkdirSync(watchFolder(home), { recursive: true, mode: 0o700 });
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

/**
 * Is there a whole guard in the settings of the person or of the machine? A plugin leaves the work to that one, which is
 * harder to switch off. One in a project does not count, because the project can write anything there.
 */
export async function hasOtherGuard({ home, moved, managedDir, ownPlugin }) {
  const { MANAGED, missingHooks } = await import('./guard-installer.js');
  const ofMachine = path.join(managedDir ?? MANAGED[process.platform] ?? '/nowhere', 'managed-settings.json');
  const machine = readSettings(ofMachine)?.doc;
  if (missingHooks(machine).every((event) => event === 'ConfigChange')) return ofMachine;
  // An organization that switches this plugin on can also have switched off the hooks of the person.
  if (machine?.enabledPlugins?.[ownPlugin?.id]) return null;
  const user = path.join(moved ?? path.join(home, '.claude'), 'settings.json');
  return missingHooks(readSettings(user)?.doc).length === 0 ? user : null;
}

/** The version of the guard in these settings, when it is from before 0.8.0 and does not show that it runs. */
function olderVersion(file) {
  const hooks = Object.values(readSettings(file)?.doc?.hooks ?? {}).flat().flatMap((g) => g?.hooks ?? []);
  const script = hooks.flatMap((h) => [...(Array.isArray(h?.args) ? h.args : []), h?.command]).map((t) => (typeof t === 'string' ? /(?:^|["'\s])((?:[a-z]:)?[\\/][^"']*[\\/]bin[\\/]guard\.js)(?=["'\s]|$)/i.exec(t)?.[1] : null)).find(Boolean);
  const version = script && quietly(() => JSON.parse(readFileSync(path.join(path.dirname(script), '..', 'package.json'), 'utf8')).version);
  return /^0\.[0-7]\./.test(version) ? version : null;
}

/**
 * A guard in the settings shows a plugin next to it that Claude Code started it in this session. The settings alone do not
 * say that: an organization can switch off the hooks of the person, and one wrong value makes Claude Code leave out the file.
 */
export function showThatItRuns({ session_id: id, hook_event_name: name }, { home }) {
  const file = fileOf(home, id, 'runs');
  const at = (f) => quietly(() => statSync(f).mtimeMs) ?? 0;
  // A plugin that was loaded into an open session does not go by a mark from before that.
  if (file && (name === 'SessionStart' || !existsSync(file) || at(file) < at(fileOf(home, id, 'plugin')))) write(home, file, '');
}

/** Did it show that since then? Both start at once, and a session that is continued can have a mark from the last time. Up to 0.7.1 there is only the list of its hooks. */
const isRunning = (home, id, since) => ['runs', 'hooks'].some((kind) => quietly(() => statSync(fileOf(home, id, kind)).mtimeMs > since - SAME_TIME_MS) ?? false);

/**
 * What a plugin found when the session started: `enabled` and the file that says so, `aside` for another guard, or `other`.
 * With `unsure` and that file, it is not decided yet whether another guard does the work. With `either` there is one in the
 * settings, which did not show yet that it runs.
 */
const recordOf = (event, where) => textOf(fileOf(where.home, event.session_id, 'plugin'))?.split('\n') ?? [];

/**
 * Should the plugin leave this session to another guard? That is decided when the session starts, or with the first event
 * after /clear, which gives it another name, and after the plugin was loaded into an open session. A script that writes
 * something that looks like a guard into the settings later does not switch the plugin off with it. Until the other guard
 * shows that it runs, the plugin checks as well.
 */
export async function standsAside(event, where) {
  const { home, moved } = where;
  const id = event.session_id;
  const opens = event.hook_event_name === 'SessionStart';
  const starts = opens && !['clear', 'compact'].includes(event.source);
  // Nothing from the last time counts, also when another guard does the work now.
  if (starts) for (const old of [warningFile(where, id), fileOf(home, id, 'said'), fileOf(home, id, 'plugin')]) forget(old);
  const [had, from] = recordOf(event, where);
  if (had && !['aside', 'unsure', 'either'].includes(had)) return false;
  const guard = await hasOtherGuard(where);
  const other = Boolean(guard);
  if (had === 'aside' && (other || !removedByPerson(home))) return other;
  if (had === 'either' && (other || !removedByPerson(home))) {
    const runs = isRunning(home, id, quietly(() => statSync(fileOf(home, id, 'plugin')).mtimeMs) ?? Infinity);
    if (runs) write(home, fileOf(home, id, 'plugin'), 'aside');
    return runs && other;
  }
  // Settings that Claude Code did not take over say nothing about the guards that run. So it is decided with the next event.
  const undecided = (await lookForGuard(where)).off || (!other && readSettings(path.join(moved ?? path.join(home, '.claude'), 'settings.json'))?.broken);
  if (undecided && had) return false;
  const { enabled, file, files } = await lookForPlugin(where);
  // Which file switched the plugin on is known already, so that it is noticed when it is taken out there.
  if (undecided) {
    if (enabled) write(home, fileOf(home, id, 'plugin'), `unsure\n${file}`);
    return false;
  }
  if (other) {
    const since = opens ? performance.timeOrigin : Date.now();
    let runs = isRunning(home, id, since);
    // Both start at once, and this is the first thing that the other one does. An older one only does it for a new session of the person.
    const shows = opens && ((starts && path.basename(guard) !== 'managed-settings.json') || !olderVersion(guard));
    for (let i = 0; shows && !runs && i < 15; i += 1) {
      await sleep(100);
      runs = isRunning(home, id, since);
    }
    write(home, fileOf(home, id, 'plugin'), runs ? 'aside' : `either\n${enabled ? file : ''}`);
    return runs;
  }
  const last = had === 'unsure' && !enabled ? { from } : !enabled && !starts && where.ownPlugin.id ? lastFound(home, files) : null;
  write(home, fileOf(home, id, 'plugin'), enabled ? `enabled\n${file}` : last ? `enabled\n${last.from}` : 'other');
  if (last?.said) write(home, fileOf(home, id, 'said'), last.said);
  return false;
}

/**
 * After /clear the same program goes on, and what it had before can be gone by now. Another program can be open as well, so
 * only what comes from one of the files `used` here counts.
 */
function lastFound(home, used) {
  const at = (file) => quietly(() => statSync(file).mtimeMs) ?? 0;
  const found = (quietly(() => readdirSync(watchFolder(home))) ?? []).filter((name) => name.endsWith('.plugin')).map((name) => {
    const file = path.join(watchFolder(home), name);
    const [had, from] = textOf(file)?.split('\n') ?? [];
    return { had, from, at: at(file), said: file.replace(/plugin$/, 'said') };
  }).filter((r) => ['enabled', 'either'].includes(r.had) && used.includes(r.from)).sort((x, y) => y.at - x.at)[0];
  return found ? { from: found.from, said: textOf(found.said) } : null;
}

/** Where is the plugin in the settings this session uses? */
async function lookForPlugin(where) {
  const { off } = await lookForGuard(where);
  const { home, moved, project, ownPlugin, managedDir } = where;
  const { MANAGED } = await import('./guard-installer.js');
  const user = path.join(moved ?? path.join(home, '.claude'), 'settings.json');
  // The first one that says something about it decides.
  const files = [path.join(managedDir ?? MANAGED[process.platform] ?? '/nowhere', 'managed-settings.json'), ...(project ? ['settings.local.json', 'settings.json'].map((name) => path.join(project, '.claude', name)) : []), user];
  const said = files.map((file) => ({ file, value: readSettings(file)?.doc?.enabledPlugins?.[ownPlugin.id] })).find((f) => f.value !== undefined);
  const enabled = said ? said.value !== false : false;
  // Claude Code keeps the hooks of a plugin that the machine's settings switch on.
  return { off: enabled && said.file === files[0] ? undefined : off, enabled, file: said?.file, files };
}

async function startWatchingPlugin(event, where) {
  const { home } = where;
  const id = event.session_id;
  quietly(() => mkdirSync(watchFolder(home), { recursive: true, mode: 0o700 }));
  sweep(home);
  // Next to the approvals and not in the folder above, which is swept.
  const welcomed = path.join(home, '.patient-zero', 'plugin-welcome');
  const other = recordOf(event, where)[0] === 'either' && (await hasOtherGuard(where));
  const old = other && olderVersion(other);
  const told = path.join(watchFolder(home), 'older');
  if (old) {
    const isTold = existsSync(told);
    if (!isTold) write(home, told, '');
    const { shown } = await import('./text.js');
    return { notice: isTold ? null : `patient-zero: the guard in ${shown(other)} is version ${old}. Until you update it, that one and this plugin can both ask about the same thing. To update it, run "npm install -g patient-zero@latest" and then "patient-zero install-guard" in your own terminal, with the options you used before.`, watch: warningFile(where, id) };
  }
  const isFirst = !existsSync(welcomed) && !existsSync(path.join(home, '.patient-zero', 'approvals.json'));
  if (isFirst) write(home, welcomed, '');
  return { notice: isFirst ? WELCOME : null, watch: warningFile(where, id) };
}

/** What is wrong with the settings for a plugin. `refuse` when it would stop at once, and not only in the next session. */
async function whatIsWrongForPlugin(event, where) {
  const { shown } = await import('./text.js');
  const { off, enabled, file } = await lookForPlugin(where);
  const [had, from] = recordOf(event, where);
  // The other guard says that.
  if (off) return { text: aboutHooksOff(shown(off)), refuse: true, quiet: had === 'aside' };
  if (!had || had === 'aside') return null;
  if (['enabled', 'unsure', 'either'].includes(had) && from && !enabled) {
    // Only a mistake in the file that switched it on explains that. One in another file would hide what happened.
    if (readSettings(from)?.broken) return { text: `patient-zero: ${shown(from)} ${MISTAKE} It still runs in this session. Repair the file before you start another one.` };
    // Where it says yes as before, another file says no.
    const by = readSettings(from)?.doc?.enabledPlugins?.[where.ownPlugin.id] ? (file ?? from) : from;
    return { text: `patient-zero: this plugin was switched off or taken away (${shown(by)}). It still runs in this session. If you did not do this, switch it on again before you start another one: claude plugin enable ${where.ownPlugin.id}` };
  }
  // It was taken out of one file, and another one still says yes.
  if (['enabled', 'either'].includes(had) && from && file !== from) write(where.home, fileOf(where.home, event.session_id, 'plugin'), `${had}\n${file}`);
  const added = had === 'either' ? null : await hasOtherGuard(where);
  return added ? { text: `patient-zero: ${shown(added)} ${ADDED} From the next session on, this plugin leaves the work to it. If you did not run "patient-zero install-guard" just now, something else wrote that: take the hooks with "--patient-zero" out of that file before you start another session.` } : null;
}

/** At the start of a session: only what is there now can be taken out during it. */
export async function startWatching(event, where) {
  if (where.ownPlugin) return startWatchingPlugin(event, where);
  const { home } = where;
  const { NEEDED } = await import('./guard-installer.js');
  const { missing, managed } = await lookForGuard(where);
  const id = event.session_id;
  sweep(home);
  if (managed) return {};
  quietly(() => mkdirSync(watchFolder(home), { recursive: true, mode: 0o700 }));
  // After /clear or a summary the same program goes on, perhaps without settings that it refused before.
  const isNew = !['clear', 'compact'].includes(event.source);
  if (isNew) {
    forget(warningFile(where, id));
    write(home, fileOf(home, id, 'hooks'), NEEDED.filter((e) => !missing.includes(e)).join('\n'));
  }
  // Not in any file: someone starts it another way, such as with --settings.
  const notice = isNew && missing.length > 0 && missing.length < 5 ? `patient-zero: part of the guard is missing from your settings (${missing.join(', ')}), so it does not notice everything. That is so after an update, or when something changed them. To repair it, ${AGAIN}.` : null;
  return { notice, watch: missing.includes('ConfigChange') ? null : warningFile(where, id) };
}

function sweep(home) {
  for (const name of quietly(() => readdirSync(watchFolder(home))) ?? []) {
    const file = path.join(watchFolder(home), name);
    quietly(() => Date.now() - statSync(file).mtimeMs > 7 * DAY_MS && rmSync(file, { force: true }));
  }
}

const aboutHooksOff = (file) => `patient-zero: ${file} now has "disableAllHooks", which switches this guard off. ${RESTART} If you did not do this, take that line out before you start another session. If you did, restart Claude Code.`;

/** What is wrong with the settings as they are now, for the person. */
async function whatIsWrong(event, where) {
  if (where.ownPlugin) return whatIsWrongForPlugin(event, where);
  const text = await whatIsWrongInSettings(event, where);
  return text ? { text, refuse: true } : null;
}

async function whatIsWrongInSettings(event, where) {
  const { shown } = await import('./text.js');
  const { missing, off, broken } = await lookForGuard(where);
  // Without this list the start of the session was not noticed, or the hook for it was not there.
  const had = quietly(() => readFileSync(fileOf(where.home, event.session_id, 'hooks'), 'utf8'))?.split('\n');
  const lost = removedByPerson(where.home) ? [] : missing.filter((e) => (had ? had.includes(e) : e !== 'SessionStart'));
  if (off) return aboutHooksOff(shown(off));
  if (lost.length > 0 && broken) return `patient-zero: ${shown(broken)} ${MISTAKE} ${RESTART} Repair the file before you start another session.`;
  return lost.length > 0 ? `patient-zero: the guard was taken out of your settings, or changed so that it no longer works${event.file_path ? ` (${shown(event.file_path)})` : ''}. ${RESTART} If you did not do this, ${AGAIN}. Do that before you start another session. If you did, restart Claude Code.` : null;
}

/**
 * The settings changed. @returns {Promise<string|null>} what is wrong with them, for the person, or null when this session can use them
 */
export async function settingsChanged(event, where) {
  const { home } = where;
  const id = event.session_id;
  let wrong = await whatIsWrong(event, where);
  // Somebody can be in the middle of writing the file.
  if (wrong) {
    await sleep(250);
    wrong = await whatIsWrong(event, where);
  }
  const said = where.ownPlugin ? fileOf(home, id, 'said') : null;
  if (!wrong) forget(said);
  const waiting = wrong?.quiet ? null : (wrong?.text ?? whenOver(readWarning(where, id)));
  if (waiting && (wrong?.refuse || waiting !== textOf(said))) write(home, warningFile(where, id), waiting);
  else forget(warningFile(where, id));
  return wrong?.refuse ? wrong.text : null;
}

/** Nobody has heard of it yet, and it is over. A mistake is what someone makes who edits the file by hand, so that needs no word. */
const whenOver = (waiting) => (waiting && ![MISTAKE, ADDED].some((text) => waiting.includes(text)) ? BACK : null);

/** What is waiting to be said. Claude Code reports a change a second late, so it is looked at again. */
export async function warningNow(event, where) {
  const waiting = readWarning(where, event.session_id);
  if (!waiting) return null;
  const isWrong = await whatIsWrong(event, where).catch(() => true);
  return isWrong ? waiting : whenOver(waiting);
}
