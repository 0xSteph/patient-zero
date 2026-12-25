import { fork } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BenchmarkError, writeSample } from './samples.js';

const WORKER = fileURLToPath(new URL('./worker.js', import.meta.url));
const START_TIMEOUT_MS = 60_000;

/**
 * Check every sample in its own temporary folder. One that crashes the scanner or never finishes
 * is recorded as such, and the rest carry on.
 *
 * @param {import('./samples.js').Sample[]} samples
 * @param {{ jobs?: number, timeoutMs?: number, worker?: string, onDone?: (done: number) => void }} [options]
 * @returns {Promise<Array<{ id: string, label: string, categories: string[],
 *   rules: Array<{ rule: string, severity: string }>, errors: string[] }>>} in the order of `samples`
 */
export async function checkSamples(samples, { jobs = 1, timeoutMs = 30_000, worker = WORKER, onDone = () => {} } = {}) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'p0-benchmark-')));
  const results = new Array(samples.length);
  let next = 0;
  let done = 0;

  async function lane() {
    let child = null;
    try {
      while (next < samples.length) {
        const n = next++;
        const { id, label, categories, problem } = samples[n];
        const result = { id, label, categories, rules: [], errors: problem ? [problem] : [] };
        if (!problem) {
          const root = path.join(base, String(n));
          await mkdir(root);
          const problems = await writeSample(root, samples[n]);
          if (!child || child.exitCode !== null || child.signalCode !== null) child = await start(worker);
          child.send({ root }, () => {}); // a process that is gone shows up as an exit
          const answer = await reply(child, timeoutMs);
          const lost = typeof answer === 'string';
          if (lost) child = null;
          result.rules = lost ? [] : answer.rules;
          result.errors = [...new Set([...problems, ...(lost ? [answer] : answer.errors)])];
          await rm(root, { recursive: true, force: true, maxRetries: 5 });
        }
        results[n] = result;
        onDone(++done);
      }
    } catch (err) {
      next = samples.length; // stop the other lanes too
      throw err;
    } finally {
      child?.kill('SIGKILL');
    }
  }

  try {
    const lanes = await Promise.allSettled(Array.from({ length: Math.min(jobs, samples.length) }, lane));
    const broken = lanes.find((l) => l.status === 'rejected');
    if (broken) throw broken.reason;
    return results;
  } finally {
    await rm(base, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function start(worker) {
  // No shared output: a crash report would put sample text in the logs.
  const child = fork(worker, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [] });
  child.on('error', () => {}); // seen as an exit or a timeout below
  if ((await reply(child, START_TIMEOUT_MS)) !== 'ready') throw new BenchmarkError('the scanner process could not start');
  return child;
}

/** The child's next message, or 'crash' or 'timeout'. After either of those the child is gone. */
function reply(child, timeoutMs) {
  return new Promise((resolve) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (!child.kill('SIGKILL')) settle('timeout'); // it never started, so it will never exit either
    }, timeoutMs);
    const settle = (value) => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
      resolve(value);
    };
    // Too late is too late, or the next sample would be sent to a process that is already dying.
    const onMessage = (message) => timedOut || settle(message);
    // Waiting for the exit matters: Windows cannot delete a folder the process still has open.
    const onExit = () => settle(timedOut ? 'timeout' : 'crash');
    child.on('message', onMessage);
    child.on('exit', onExit);
  });
}
