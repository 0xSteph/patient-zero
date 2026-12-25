import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Remembers what a person has approved, tied to a location and the exact files, never to a name.
 * Malware already running as this user could edit these files; they protect against what is
 * about to run, not against a machine that is already compromised.
 */

const TYPED_WINDOW_MS = 10 * 60_000;
const ASKED_WINDOW_MS = 24 * 60 * 60_000;
const OPINION_WINDOW_MS = 24 * 60 * 60_000;
const UNSEEN_WINDOW_MS = 24 * 60 * 60_000;
const LOOKUP_KEPT_MS = 30 * 24 * 60 * 60_000;
// Claude Code installs these itself, from Anthropic and from the user's own claude.ai account.
const DEFAULT_TRUSTED = ['anthropics', 'claude.ai'];
/** Files a skill or the system writes. They are never a change to the skill. */
const WORK = /\.(?:log|db|sqlite3?|tmp|cache|pid)$|(?:^|\/)\.DS_Store$/i;
/** Data that a skill can write, but can also come with and tell the agent to read. Only new files are ignored. */
const DATA = /\.(?:csv|tsv|json)$/i;
const CONFIG_JSON = /(?:^|\/)(?:package|hooks|plugin|marketplace|monitors|settings(?:\.local)?|\.mcp|\.lsp)\.json$/i;

export const stateDir = (home) => path.join(home, '.patient-zero');

export async function loadApprovals(home) {
  const doc = await readState(path.join(stateDir(home), 'approvals.json'));
  return { approved: doc.approved ?? {}, trusted: Array.isArray(doc.trusted) ? doc.trusted : [...DEFAULT_TRUSTED] };
}

/** Change the approvals file. `change` receives the current contents and edits them in place. */
export async function updateApprovals(home, change) {
  const doc = await loadApprovals(home);
  const result = change(doc);
  for (const [key, approval] of Object.entries(doc.approved)) if (!stillCounts(approval)) delete doc.approved[key];
  await writeState(path.join(stateDir(home), 'approvals.json'), { version: 1, ...doc });
  return result;
}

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

/**
 * Compare what was approved with what is there now.
 * @returns {{ added: string[], changed: string[] }} both empty when nothing that matters changed
 */
export function compareFiles(approved, now) {
  const added = Object.keys(now).filter((f) => !Object.hasOwn(approved, f) && !WORK.test(f) && (!DATA.test(f) || CONFIG_JSON.test(f)));
  const changed = Object.keys(now).filter((f) => Object.hasOwn(approved, f) && approved[f] !== now[f] && !WORK.test(f));
  return { added, changed };
}

/** Worth telling, but not a question by itself: a missing file gives nobody anything new. */
export const removedFiles = (approved, now) => Object.keys(approved).filter((f) => !Object.hasOwn(now, f) && !WORK.test(f));

// ---------- questions waiting for an answer ----------

const pendingFile = (home) => path.join(stateDir(home), 'pending.json');

async function updatePending(home, change) {
  const doc = await readState(pendingFile(home));
  const now = Date.now();
  for (const group of ['typed', 'asked', 'installed']) {
    doc[group] = Object.fromEntries(Object.entries(doc[group] ?? {}).filter(([, v]) => now - v.at < (group === 'typed' ? TYPED_WINDOW_MS : ASKED_WINDOW_MS)));
  }
  const result = change(doc, now);
  await writeState(pendingFile(home), doc);
  return result;
}

/**
 * True the second time the same unchanged skill is typed within ten minutes, in the same session. A
 * script that starts Claude twice is not a person answering.
 */
export function typedAgain(home, key, print, session) {
  return updatePending(home, (doc) => {
    const again = doc.typed[key]?.print === print && doc.typed[key].session === session;
    if (again) delete doc.typed[key];
    return again;
  });
}

/** Call this last. Someone who gives up waiting and types it again has not seen the question yet. */
export const rememberTyped = (home, key, print, session) => updatePending(home, (doc, at) => void (doc.typed[key] = { print, session, at }));

/** Keep what a prompt was about, so it can be recorded if the person says yes. */
export const rememberQuestion = (home, id, answer) => updatePending(home, (doc, at) => void (doc.asked[id] = { ...answer, at }));

/** The tool ran, so the person said yes to the prompt with this id. */
export async function recordAnswer(home, id) {
  const pending = await readState(pendingFile(home));
  if (!pending.asked?.[id]) return false;
  const answer = await updatePending(home, (doc, at) => {
    const found = doc.asked[id];
    delete doc.asked[id];
    for (const print of found?.prints ?? []) doc.installed[print] = { at };
    return found;
  });
  if (answer?.records) await updateApprovals(home, (doc) => void Object.assign(doc.approved, answer.records));
  return Boolean(answer);
}

/** Were exactly these files approved when they were installed, moments ago? */
export async function approvedAtInstall(home, print) {
  const at = (await readState(pendingFile(home))).installed?.[print]?.at;
  return at !== undefined && Date.now() - at < ASKED_WINDOW_MS;
}

/** Someone who was allowed to install from a trusted source does not need to be asked again. */
export const allowPrints = (home, prints) => updatePending(home, (doc, at) => void prints.forEach((p) => (doc.installed[p] = { at })));

/** After a revoke, nothing that was allowed earlier today may bring the approval back. */
export const forgetRecent = (home) => updatePending(home, (doc) => void Object.assign(doc, { typed: {}, asked: {}, installed: {} }));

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
  await writeState(configFile(home), { ...(await readState(configFile(home))), version: 1, ai: ai ? { on: true, ...ai } : { on: false } });
  return configFile(home);
}

/** Opinions from the last day, as lists of concerns by key. */
export async function recallOpinions(home) {
  const age = (v) => Date.now() - v?.at;
  const recent = Object.entries(await readState(opinionsFile(home))).filter(([, v]) => age(v) >= 0 && age(v) < OPINION_WINDOW_MS && Array.isArray(v.concerns));
  return Object.fromEntries(recent.map(([key, v]) => [key, v.concerns]));
}

export async function rememberOpinions(home, fresh) {
  const doc = await readState(opinionsFile(home));
  const at = Date.now();
  for (const key of Object.keys(doc)) if (!(at - doc[key]?.at < OPINION_WINDOW_MS)) delete doc[key];
  for (const [key, concerns] of Object.entries(fresh)) doc[key] = { at, concerns };
  await writeState(opinionsFile(home), doc);
}

// ---------- answers about packages ----------

const lookupsFile = (home) => path.join(stateDir(home), 'lookups.json');

/** What OSV.dev said about the packages of servers that are in use, with the time as `at`. */
export const recallLookups = (home) => readState(lookupsFile(home));

export async function rememberLookup(home, key, answer) {
  const doc = await recallLookups(home);
  const at = Date.now();
  for (const old of Object.keys(doc)) if (!(at - doc[old]?.at < LOOKUP_KEPT_MS)) delete doc[old];
  await writeState(lookupsFile(home), { ...doc, [key]: { at, ...answer } });
}

// ---------- files ----------

/** A missing or damaged file means nothing is approved. That asks again; it never lets something in. */
async function readState(file) {
  try {
    const doc = JSON.parse(await readFile(file, 'utf8'));
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {};
  } catch {
    return {};
  }
}

async function writeState(file, doc) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, file);
}
