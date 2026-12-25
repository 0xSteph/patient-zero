import { opinionLines } from './ai-lines.js';
import { aiReview, concernsOf, earlierReview } from './ai-review.js';
import { recallOpinions, rememberOpinions } from './approvals.js';
import { fingerprint } from './repo-check.js';

/**
 * The AI second opinion inside a question from the guard. Loaded only when one is about to be asked
 * and the person turned it on. It returns lines to add, never a decision.
 */

/** For everything in one question together, since Claude Code gives the whole guard one time limit. */
const LIMIT_MS = 60_000;
/** Kept free after the model was told to stop, for a slow machine to still ask the question. */
const SPARE_MS = 15_000;
/** Not worth starting a model for less. */
const MIN_MS = 10_000;
/** Each one starts a model, and a single command can name any number of skills. */
const MAX_AT_ONCE = 3;

/**
 * @param {Array<{ texts: Map<string, string>, print: string } | undefined>} subjects
 *   what each part of the question is about; undefined when it has no files
 * @param {{ model?: string, command?: string }} ai what the person chose
 * @param {{ home: string, deadline: number, aiOptions?: Object }} options
 * @returns {Promise<string[][]>} the lines for each subject
 */
export async function opinionsOn(subjects, ai, { home, deadline, aiOptions = {} }) {
  const earlier = await recallOpinions(home);
  const left = deadline - Date.now() - SPARE_MS;
  const fresh = {};
  let started = 0;
  const lines = await Promise.all(
    subjects.map(async (subject) => {
      if (!subject) return [];
      const { texts, print } = subject;
      // Another model could see it differently, so changing the choice asks again.
      const key = fingerprint({ files: print, asked: ai.command ?? ai.model ?? '' });
      if (earlier[key]) return opinionLines(earlierReview(texts, earlier[key]));
      if (left < MIN_MS) return opinionLines({ findings: [], error: 'there was no time left for it' });
      if (++started > MAX_AT_ONCE) return opinionLines({ findings: [], error: `it reads at most ${MAX_AT_ONCE} things at once` });
      const opinion = await aiReview(texts, { ...ai, timeoutMs: Math.min(LIMIT_MS, left), isolate: true, ...aiOptions });
      if (!opinion.error) fresh[key] = concernsOf(opinion);
      return opinionLines(opinion);
    }),
  );
  if (Object.keys(fresh).length > 0) await rememberOpinions(home, fresh).catch(() => {}); // it runs again next time
  return lines;
}
