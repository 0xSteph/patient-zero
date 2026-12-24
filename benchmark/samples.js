import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Reads labelled samples and writes them to a folder for checking. Everything about a sample is
 * hostile: its text, its file names and its id. Nothing here runs, imports or prints any of it.
 *
 * @typedef {Object} Sample
 * @property {string} id
 * @property {'malicious'|'benign'} label
 * @property {string[]} categories
 * @property {boolean} [redacted]
 * @property {string} [problem] why there is nothing to check
 * @property {() => AsyncIterable<{ rel: string, read?: () => Promise<Buffer>|string }>} [files]
 */

/** An error whose message is ours and safe to print. Any other message could quote a sample. */
export class BenchmarkError extends Error {}

const safeId = (id, n) => (/^[\w.-]{1,80}$/.test(id) ? id : `sample-${n}`);

/** `<dir>/malicious/<id>/...` and `<dir>/benign/<id>/...`, one folder per sample. */
export async function fromFolder(dir) {
  const samples = [];
  for (const label of ['malicious', 'benign']) {
    const entries = await readdir(path.join(dir, label), { withFileTypes: true }).catch(() => []);
    for (const e of entries.filter((entry) => entry.isDirectory()).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const from = path.join(dir, label, e.name);
      samples.push({ id: safeId(e.name, samples.length + 1), label, categories: [], files: () => walk(from) });
    }
  }
  if (samples.length === 0) throw new BenchmarkError('found no samples: expected folders named malicious/<id> and benign/<id>');
  return samples;
}

async function* walk(dir, below = '') {
  for (const e of await readdir(path.join(dir, below), { withFileTypes: true })) {
    const rel = below ? `${below}/${e.name}` : e.name;
    if (e.isDirectory()) yield* walk(dir, rel);
    // A link could point at this machine's own files, so it is reported and not followed.
    else yield e.isFile() ? { rel, read: () => readFile(path.join(dir, rel)) } : { rel };
  }
}

/**
 * One part of MaliciousSkillBench, from its `primary` table and a split table, both as JSON lines.
 * Each sample there is the text of a single SKILL.md.
 */
export async function fromDataset({ primary, split, partition, pin }) {
  const members = new Map();
  for (const row of await jsonLines(split)) if (row.split === partition) members.set(row.benchmark_id, labelOf(row));

  const samples = new Map();
  for (const row of await jsonLines(primary)) {
    if (!members.has(row.benchmark_id)) continue;
    if (samples.has(row.benchmark_id)) throw new BenchmarkError('the dataset lists a sample twice');
    if (labelOf(row) !== members.get(row.benchmark_id)) throw new BenchmarkError('the split and the samples disagree about a label');
    // Five samples held real credentials. For those the dataset publishes a cleaned copy instead.
    const text = row.skill_text ?? row.public_skill_text;
    samples.set(row.benchmark_id, {
      id: safeId(row.benchmark_id, samples.size + 1),
      label: labelOf(row),
      categories: (row.attack_category_codes ?? []).map((c) => (/^[a-z_]{1,60}$/.test(c) ? c : 'other')),
      redacted: row.skill_text === null && Boolean(text),
      ...(text ? { files: async function* () { yield { rel: 'SKILL.md', read: () => text }; } } : { problem: 'no-text' }),
    });
  }

  const found = [...members].map(([id, label], n) => samples.get(id) ?? { id: safeId(id, n + 1), label, categories: [], problem: 'missing' });
  const counts = { samples: found.length };
  for (const { label } of found) counts[label] = (counts[label] ?? 0) + 1;
  for (const [what, expected] of Object.entries(pin.partitions[partition] ?? {})) {
    if (counts[what] !== expected) throw new BenchmarkError(`expected ${expected} ${what} in '${partition}' but found ${counts[what] ?? 0}`);
  }
  if (found.length === 0) throw new BenchmarkError(`the split has no part named '${partition}'`);
  return found;
}

function labelOf({ label }) {
  if (label === '1') return 'malicious';
  if (label === '0') return 'benign';
  throw new BenchmarkError('the dataset uses a label this benchmark does not know');
}

async function jsonLines(file) {
  const lines = (await readFile(file, 'utf8')).split('\n').filter(Boolean);
  return lines.map((line, n) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new BenchmarkError(`line ${n + 1} of ${path.basename(file)} is not JSON`);
    }
  });
}

/**
 * Write a sample below `root`, a new and empty folder.
 * @returns {Promise<Set<string>>} what went wrong, as fixed words
 */
export async function writeSample(root, sample) {
  const problems = new Set();
  try {
    for await (const { rel, read } of sample.files()) {
      const target = below(root, rel);
      if (!read) problems.add('link');
      else if (!target) problems.add('unsafe-path');
      else {
        const data = await read();
        await mkdir(path.dirname(target), { recursive: true });
        // 'wx' never replaces a file, so two names that mean the same file cannot hide one another.
        await writeFile(target, data, { flag: 'wx', mode: 0o600 });
      }
    }
  } catch {
    problems.add('unreadable');
  }
  return problems;
}

const RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

/** The full path for `rel`, or null unless it is a plain path that stays below `root` on every system. */
function below(root, rel) {
  const parts = rel.split(/[\\/]/);
  if (parts.some((p) => p === '' || /[\0-\x1f<>:"|?*]|[. ]$/.test(p) || RESERVED.test(p))) return null;
  const target = path.join(root, ...parts);
  return target.startsWith(root + path.sep) ? target : null;
}
