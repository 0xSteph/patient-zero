import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Remembers what a person has approved, tied to a location and the exact files, never to a name.
 * Malware already running as this user could edit these files; they protect against what is
 * about to run, not against a machine that is already compromised. A script that an agent writes to
 * "fix" a question by adding an approval is stopped by the seals below.
 */

const TYPED_WINDOW_MS = 10 * 60_000;
const ASKED_WINDOW_MS = 24 * 60 * 60_000;
const OPINION_WINDOW_MS = 24 * 60 * 60_000;
const UNSEEN_WINDOW_MS = 24 * 60 * 60_000;
const LOOKUP_KEPT_MS = 30 * 24 * 60 * 60_000;
// Claude Code installs these itself, from Anthropic and from the user's own claude.ai account.
const DEFAULT_TRUSTED = ['anthropics', 'claude.ai'];
/** Files a skill or the system writes. They are never a change to the skill. */
const WORK = /\.(?:log|db|sqlite3?|tmp|cache|pid)$|(?:^|\/)\.(?:DS_Store|orphaned_at)$/i;
/** Data that a skill can write, but can also come with and tell the agent to read. Only new files are ignored. */
const DATA = /\.(?:csv|tsv|json)$/i;
const CONFIG_JSON = /(?:^|\/)(?:package|hooks|plugin|marketplace|monitors|settings(?:\.local)?|\.mcp|\.lsp)\.json$/i;

export const stateDir = (home) => path.join(home, '.patient-zero');

const approvalsFile = (home) => path.join(stateDir(home), 'approvals.json');

/**
 * What counts. `unsealed` and `unsealedTrust` are in the file as well, but something other than patient-zero put them there.
 */
export async function loadApprovals(home) {
  const [saved, config] = await Promise.all([approvalsFile(home), configFile(home)].map(readState));
  const doc = { ...approvalsIn(saved), unsealed: {}, unsealedTrust: [] };
  const { guarded = [], trusted: seals = {} } = config.sealed ?? {};
  if (Array.isArray(guarded)) doc.guarded = [...new Set([...doc.guarded, ...guarded])];
  if (!needsSeals(saved, config)) return doc;
  const [good, bad] = split(Object.entries(doc.approved), ([key, approval]) => isSealed(key, approval));
  const [known, unknown] = split(doc.trusted, (value) => DEFAULT_TRUSTED.includes(value) || seals?.[value] === sealOf(`trust:${value}`));
  return { ...doc, approved: Object.fromEntries(good), trusted: known, unsealed: Object.fromEntries(bad.filter(([, approval]) => stillCounts(approval))), unsealedTrust: unknown };
}

const split = (list, test) => [list.filter(test), list.filter((x) => !test(x))];

/** `revoked` is what was taken back, by key. `guarded` lists the settings folders where install-guard has been run. */
const approvalsIn = (doc) => ({ approved: doc.approved ?? {}, trusted: Array.isArray(doc.trusted) ? doc.trusted : [...DEFAULT_TRUSTED], revoked: doc.revoked ?? {}, guarded: Array.isArray(doc.guarded) ? doc.guarded : [] });

/**
 * Change the approvals file. `change` receives the current contents and edits them in place. It also gets what has no seal,
 * and that stays without one. Whatever it adds is an answer of the person.
 */
export async function updateApprovals(home, change) {
  const config = await readState(configFile(home));
  return updateState(approvalsFile(home), (saved) => {
    const doc = approvalsIn(saved);
    const before = { ...doc.approved };
    const seals = needsSeals(saved, config) || hasNothing(doc);
    const result = change(doc);
    for (const [key, approval] of Object.entries(doc.approved)) {
      if (!stillCounts(approval)) delete doc.approved[key];
      else if (seals && approval !== before[key]) doc.approved[key] = sealed(key, approval);
    }
    // One that something else wrote must not undo that the person took it back.
    const back = new Set(Object.keys(doc.approved).filter((key) => !seals || isSealed(key, doc.approved[key])).map(anyVersion));
    for (const key of Object.keys(doc.revoked)) if (back.has(anyVersion(key))) delete doc.revoked[key];
    return { doc: { version: 1, ...doc }, result };
  });
}

// ---------- seals ----------

/**
 * Every approval carries a seal, made from what it says and where it is kept. One that a script wrote into the file, or
 * changed there, has none that fits, so it does not count and the person is asked. This is no secret: a program written
 * against patient-zero can make one too. The seals are for everything that is not.
 *
 * install-guard switches them on for an account, in config.json, and so does the first answer when there is nothing yet. That
 * is not done by the version of the program, because after an update everything approved before would stop counting. Where
 * that file is gone, a seal in the other one still tells, and where both are, the guard's own command line does.
 */
const sealOf = (key, approval) => {
  const { seal, ...rest } = approval ?? {};
  return createHash('sha256').update(`patient-zero ${key}\n${JSON.stringify(rest)}`).digest('hex');
};
const isSealed = (key, approval) => approval?.seal === sealOf(key, approval);
const sealed = (key, approval) => ({ ...approval, seal: sealOf(key, approval) });
const needsSeals = (saved, config) => Boolean(config.sealed) || Object.values(saved.approved ?? {}).some((v) => v?.seal !== undefined);
const hasNothing = ({ approved, trusted }) => !Object.values(approved).some(stillCounts) && trusted.every((t) => DEFAULT_TRUSTED.includes(t));

/** For a guard that was installed with the seals on. When they are off now, somebody cleared the folder, and what is there since has none. */
export async function keepSealsOn(home) {
  const [saved, config] = await Promise.all([approvalsFile(home), configFile(home)].map(readState));
  if (!needsSeals(saved, config)) await sealApprovals(home, 'leave');
}

/** Everything in the file that has no seal, also before they are switched on. */
export async function withoutSeal(home) {
  const [saved, config] = await Promise.all([approvalsFile(home), configFile(home)].map(readState));
  const { approved, trusted } = approvalsIn(saved);
  return {
    on: needsSeals(saved, config),
    names: [
      ...Object.entries(approved).filter(([key, v]) => stillCounts(v) && !isSealed(key, v)).map(([key, v]) => String(v.name ?? key)),
      ...trusted.filter((t) => !DEFAULT_TRUSTED.includes(t) && config.sealed?.trusted?.[t] !== sealOf(`trust:${t}`)).map((t) => `trust in ${t}`),
    ],
  };
}

/** Switch the seals on. What has none yet gets one with `keep`, is taken out with `drop`, and with `leave` stays without. */
export async function sealApprovals(home, what) {
  if (what === 'leave') return updateSeals(home, () => {});
  const keep = what === 'keep';
  const config = await readState(configFile(home));
  const { trusted, guarded } = await updateState(approvalsFile(home), (saved) => {
    const doc = approvalsIn(saved);
    for (const [key, approval] of Object.entries(doc.approved)) {
      if (isSealed(key, approval)) continue;
      if (keep && stillCounts(approval)) doc.approved[key] = sealed(key, approval);
      else delete doc.approved[key];
    }
    if (!keep) doc.trusted = doc.trusted.filter((t) => DEFAULT_TRUSTED.includes(t) || config.sealed?.trusted?.[t] === sealOf(`trust:${t}`));
    return { doc: { version: 1, ...doc }, result: doc };
  });
  return updateSeals(home, (seals) => {
    seals.trusted = Object.fromEntries(trusted.filter((t) => !DEFAULT_TRUSTED.includes(t)).map((t) => [t, sealOf(`trust:${t}`)]));
    seals.guarded = [...new Set([...seals.guarded, ...guarded])];
  });
}

/** Trust is a list of names, so its seals are kept apart. To be called before the list changes. `isIt` finds the other spellings of the same account. */
export async function sealTrust(home, value, on, isIt) {
  await ifSealed(home, (seals) => {
    for (const t of Object.keys(seals.trusted)) if (isIt(t)) delete seals.trusted[t];
    if (on) seals.trusted[value] = sealOf(`trust:${value}`);
  });
}

/** That install-guard was run for this settings folder. Also here, since the list in the other file goes when somebody deletes that. */
export const rememberGuarded = (home, folder) => ifSealed(home, (seals) => void (seals.guarded = [...new Set([...seals.guarded, folder])]));

async function ifSealed(home, change) {
  const { on, names } = await withoutSeal(home);
  if (on || names.length === 0) await updateSeals(home, change);
}

const updateSeals = (home, change) => updateState(configFile(home), (doc) => {
  const { trusted, guarded } = doc.sealed ?? {};
  const seals = { trusted: { ...trusted }, guarded: Array.isArray(guarded) ? guarded : [] };
  change(seals);
  return { doc: { ...doc, version: 1, sealed: seals } };
});

/**
 * Is this approval still good? One without files says nothing about what it covers, and that can
 * change without a trace, so it lasts a day.
 */
export function stillCounts(approval) {
  if (!approval) return false;
  if (Object.keys(approval.files ?? {}).length > 0) return true;
  const age = Date.now() - Date.parse(approval.at);
  return age >= 0 && age < UNSEEN_WINDOW_MS;
}

export function keyFor(kind, id) {
  const where = kind === 'mcp' ? id : path.resolve(id);
  return `${kind}:${process.platform === 'win32' ? where.toLowerCase() : where}`;
}

/** plugins/cache/<marketplace>/<plugin>/<version>. The same plugin name from another marketplace is another plugin. */
export const VERSION = /^(.*[\\/]plugins[\\/]cache[\\/][^\\/]+[\\/][^\\/]+[\\/])[^\\/]+(.*)$/s;

/** A key that is the same for every version of a plugin. */
export const anyVersion = (key) => key.replace(VERSION, '$1*$2');

/**
 * Compare what was approved with what is there now.
 * @param {{ strict?: boolean, matters?: (file: string) => boolean }} [options] with `strict`, any change to a file that
 *   was approved counts. `matters` says which files count although their names look like data.
 * @returns {{ added: string[], changed: string[] }} both empty when nothing that matters changed
 */
export function compareFiles(approved, now, { strict = false, matters = () => false } = {}) {
  const added = Object.keys(now).filter((f) => !Object.hasOwn(approved, f) && ((!WORK.test(f) && (!DATA.test(f) || CONFIG_JSON.test(f))) || matters(f)));
  const changed = Object.keys(now).filter((f) => Object.hasOwn(approved, f) && approved[f] !== now[f] && (strict || !WORK.test(f) || matters(f)));
  return { added, changed };
}

/** Worth telling, but not a question by itself: a missing file gives nobody anything new. */
export const removedFiles = (approved, now) => Object.keys(approved).filter((f) => !Object.hasOwn(now, f) && !WORK.test(f));

// ---------- questions waiting for an answer ----------

/**
 * Claude often calls several tools at once, and each starts a guard of its own. So every question has its own
 * small file here, and no two guards write to the same one:
 *   typed      a command the person typed, which counts as approved when they send it again
 *   asked      what a prompt was about, until it is known whether the tool ran
 *   installed  the files of something that was allowed, for the first use
 */
const pendingDir = (home) => path.join(stateDir(home), 'pending');
const WINDOW_MS = { typed: TYPED_WINDOW_MS, asked: ASKED_WINDOW_MS, installed: ASKED_WINDOW_MS };
const pendingFile = (home, group, id) => path.join(pendingDir(home), `${group}-${createHash('sha256').update(String(id)).digest('hex').slice(0, 40)}.json`);

async function readPending(file, group) {
  const found = await readState(file);
  return Date.now() - found.at < WINDOW_MS[group] ? found : null;
}

async function writePending(home, group, id, value) {
  await writeState(pendingFile(home, group, id), { ...value, at: Date.now() });
  await Promise.all((await pendingFiles(home)).map(async (file) => {
    const age = Date.now() - (await stat(file).then((s) => s.mtimeMs, () => Date.now()));
    if (age > ASKED_WINDOW_MS) await remove(file);
  }));
}

const pendingFiles = async (home, group = '') => (await readdir(pendingDir(home)).catch(() => [])).filter((n) => n.startsWith(group)).map((n) => path.join(pendingDir(home), n));
const remove = (file) => rm(file, { force: true, recursive: true, maxRetries: 5 }).catch(() => {});

/**
 * True the second time the same unchanged skill is typed within ten minutes, in the same session. A
 * script that starts Claude twice is not a person answering.
 */
export async function typedAgain(home, key, print, session) {
  const file = pendingFile(home, 'typed', key);
  const found = await readPending(file, 'typed');
  if (found?.print !== print || found.session !== session) return false;
  await remove(file);
  return true;
}

/** Call this last. Someone who gives up waiting and types it again has not seen the question yet. */
export const rememberTyped = (home, key, print, session) => writePending(home, 'typed', key, { print, session });

/** Keep what a prompt was about, so it can be recorded if the person says yes. */
export const rememberQuestion = (home, id, answer) => writePending(home, 'asked', id, answer);

/** The tool ran, so the person said yes to the prompt with this id. */
export async function recordAnswer(home, id) {
  const file = pendingFile(home, 'asked', id);
  const answer = await readPending(file, 'asked');
  if (!answer) return false;
  await remove(file);
  if (answer.prints?.length > 0) await allowPrints(home, answer.prints);
  if (answer.records) await updateApprovals(home, (doc) => void Object.assign(doc.approved, answer.records));
  return true;
}

/** What was stopped under this name in the last day, for things that have no files to look up. */
export const stoppedEarlier = (home, name) => readPending(pendingFile(home, 'asked', `name:${name}`), 'asked');

/** Were exactly these files approved when they were installed, moments ago? */
export async function approvedAtInstall(home, print) {
  const all = await Promise.all((await pendingFiles(home, 'installed')).map((file) => readPending(file, 'installed')));
  return all.some((found) => Array.isArray(found?.prints) && found.prints.includes(print));
}

/** Someone who was allowed to install from a trusted source does not need to be asked again. */
export const allowPrints = (home, prints) => writePending(home, 'installed', prints.join(), { prints });

/** After a revoke, nothing that was allowed earlier today may bring the approval back. */
export async function forgetRecent(home) {
  // Up to 0.4.1 all of it was in one file.
  await Promise.all([pendingDir(home), path.join(stateDir(home), 'pending.json')].map(remove));
}

// ---------- the AI second opinion ----------

const configFile = (home) => path.join(stateDir(home), 'config.json');
const opinionsFile = (home) => path.join(stateDir(home), 'opinions.json');

/**
 * What the person chose when they installed the guard. It is kept here because Claude cannot change
 * this folder, and because a project's settings can set environment variables.
 * @returns {Promise<{ ai: { model?: string, command?: string } | null }>} null means off, also when damaged
 */
export async function loadConfig(home) {
  const { ai } = await readState(configFile(home));
  const usable = ai?.on === true && [ai.model, ai.command].every((v) => v === undefined || (typeof v === 'string' && v.trim() !== ''));
  return { ai: usable ? { model: ai.model, command: ai.command } : null };
}

/** Folders the person listed as `folders` in that file, for skills loaded with `--add-dir`. Hooks are not told about those. */
export async function listedFolders(home) {
  const { folders } = await readState(configFile(home));
  return Array.isArray(folders) ? folders.filter((f) => typeof f === 'string' && path.isAbsolute(f)) : [];
}

/** Turn the second opinion on with `{ model?, command? }`, or off with null. */
export async function setAi(home, ai) {
  await updateState(configFile(home), (doc) => ({ doc: { ...doc, version: 1, ai: ai ? { on: true, ...ai } : { on: false } } }));
  return configFile(home);
}

/** Opinions from the last day, as lists of concerns by key. */
export async function recallOpinions(home) {
  const age = (v) => Date.now() - v?.at;
  const recent = Object.entries(await readState(opinionsFile(home))).filter(([, v]) => age(v) >= 0 && age(v) < OPINION_WINDOW_MS && Array.isArray(v.concerns));
  return Object.fromEntries(recent.map(([key, v]) => [key, v.concerns]));
}

export function rememberOpinions(home, fresh) {
  return updateState(opinionsFile(home), (doc) => {
    const at = Date.now();
    for (const key of Object.keys(doc)) if (!(at - doc[key]?.at < OPINION_WINDOW_MS)) delete doc[key];
    for (const [key, concerns] of Object.entries(fresh)) doc[key] = { at, concerns };
    return { doc };
  });
}

// ---------- answers about packages ----------

const lookupsFile = (home) => path.join(stateDir(home), 'lookups.json');

/** What OSV.dev said about the packages of servers that are in use, with the time as `at`. */
export const recallLookups = (home) => readState(lookupsFile(home));

export function rememberLookup(home, key, answer) {
  return updateState(lookupsFile(home), (doc) => {
    const at = Date.now();
    for (const old of Object.keys(doc)) if (!(at - doc[old]?.at < LOOKUP_KEPT_MS)) delete doc[old];
    return { doc: { ...doc, [key]: { at, ...answer } } };
  });
}

// ---------- files ----------

const LOCK_WAIT_MS = 5_000;
/** Reading, changing and writing takes some milliseconds. After this long, whoever took the lock is gone. */
const LOCK_STALE_MS = 4_000;
/** What Windows says about a file that somebody else has open at this moment. */
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** A missing or damaged file means nothing is approved. That asks again; it never lets something in. */
const readState = (file) => readDoc(file).catch(() => ({}));

/** @throws when there is a file and it cannot be read, since its contents may still be good */
async function readDoc(file) {
  let text;
  try {
    text = await patiently(() => readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  try {
    const doc = JSON.parse(text);
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {};
  } catch {
    return {};
  }
}

async function writeState(file, doc) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await patiently(() => rename(tmp, file));
  } catch (err) {
    await remove(tmp);
    throw err;
  }
}

/**
 * Change a file that several guards can want to change at the same moment, one after the other.
 * @param {(doc: Object) => { doc: Object, result?: any }} change gets what is in the file and returns what has to be
 */
async function updateState(file, change) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const held = await takeLock(lock);
  try {
    const { doc, result } = change(await readDoc(file));
    await writeState(file, doc);
    return result;
  } finally {
    if (held) await remove(lock);
  }
}

/** @returns {Promise<boolean>} false when it took too long. Going on without it can lose an answer, stopping always does. */
async function takeLock(lock) {
  const start = Date.now();
  for (let refused = 0; ; ) {
    try {
      await writeFile(lock, '', { flag: 'wx', mode: 0o600 });
      return true;
    } catch (err) {
      // Windows also refuses for a moment while a lock is being deleted. A folder that is read-only refuses every time.
      refused = err.code === 'EEXIST' ? 0 : refused + 1;
      if ((refused > 0 && !BUSY.has(err.code)) || refused > 20 || Date.now() - start > LOCK_WAIT_MS) return false;
    }
    const age = Date.now() - (await stat(lock).then((s) => s.mtimeMs, () => Date.now()));
    if (age > LOCK_STALE_MS) await remove(lock);
    else await sleep(5 + Math.random() * 20);
  }
}

async function patiently(work) {
  for (let wait = 10; ; wait *= 2) {
    try {
      return await work();
    } catch (err) {
      if (!BUSY.has(err.code) || wait > 320) throw err;
      await sleep(wait * (0.5 + Math.random()));
    }
  }
}
