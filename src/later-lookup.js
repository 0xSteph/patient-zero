import { recallLookups, rememberLookup } from './approvals.js';
import { packagesOf } from './launchers.js';
import { checkServerPackage } from './mcp-servers.js';

/**
 * A package can turn out to be malware after its server was approved. Asking OSV.dev before each call would
 * make every call wait, so it is asked after one, by a hook that nobody waits for. The answer counts from the
 * next call on.
 */

const DAY_MS = 24 * 60 * 60_000;
/** When there was no answer, the next try can come sooner. */
const HOUR_MS = 60 * 60_000;

/** The packages a server starts, as one text. Empty when there is nothing to ask about. */
const keyOf = (words) => packagesOf({ words }).filter((p) => !p.address && !p.unclear).map((p) => `${p.ecosystem}:${p.name}@${p.version ?? p.wanted ?? 'newest'}`).sort().join(' ');

/** Ask about the packages of a server that was just used, at most once a day. */
export async function lookAgain(words, { home, fetchFn }) {
  const key = keyOf(words);
  if (!key) return;
  const before = (await recallLookups(home))[key];
  if (before && Date.now() - before.at < (before.failed ? HOUR_MS : DAY_MS)) return;
  const answer = await checkServerPackage(words, null, { online: true, fetchFn });
  await rememberLookup(home, key, { malicious: answer?.malicious === true, failed: answer?.failed === true, line: answer?.line });
}

/** What was found out about a server after an earlier call: null, or `{ malicious, line }`. */
export async function foundLater(words, home) {
  const answer = (await recallLookups(home))[keyOf(words)];
  return answer?.malicious ? answer : null;
}

/** The report about it was withdrawn. */
export const takeBack = (words, home) => rememberLookup(home, keyOf(words), { malicious: false, failed: false });
