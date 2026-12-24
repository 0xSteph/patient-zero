import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Remembers what a person has approved, tied to a location and the exact files, never to a name.
 * Malware already running as this user could edit these files; they protect against what is
 * about to run, not against a machine that is already compromised.
 */

const TYPED_WINDOW_MS = 10 * 60_000;
const ASKED_WINDOW_MS = 24 * 60 * 60_000;
// Claude Code installs these itself, from Anthropic and from the user's own claude.ai account.
const DEFAULT_TRUSTED = ['anthropics', 'claude.ai'];
/** Files a skill writes while it works. New ones are not a change to the skill. */
const DATA = /\.(?:log|csv|tsv|db|sqlite3?|tmp|cache|pid)$/i;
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
  await writeState(path.join(stateDir(home), 'approvals.json'), { version: 1, ...doc });
  return result;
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
  const added = Object.keys(now).filter((f) => !(f in approved) && !DATA.test(f) && (!/\.json$/i.test(f) || CONFIG_JSON.test(f)));
  const changed = Object.keys(now).filter((f) => f in approved && approved[f] !== now[f] && !DATA.test(f));
  return { added, changed };
}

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
  return updatePending(home, (doc, at) => {
    const again = doc.typed[key]?.print === print && doc.typed[key].session === session;
    if (again) delete doc.typed[key];
    else doc.typed[key] = { print, session, at };
    return again;
  });
}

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
