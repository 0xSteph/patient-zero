#!/usr/bin/env node
// Measures the skill rules on labelled samples. See docs/BENCHMARK.md before running it: the public
// dataset holds real malware and belongs on a throwaway machine, not on yours.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadIocs } from '../src/ioc-loader.js';
import { checkSamples } from './pool.js';
import { BenchmarkError, fromDataset, fromFolder } from './samples.js';
import { score, toMarkdown } from './score.js';

const USAGE = `Usage:
  node benchmark/run.js --out <folder> --folder <folder with malicious/<id> and benign/<id>>
  node benchmark/run.js --out <folder> --primary <file.jsonl> --split <file.jsonl> [--partition test]
Options: --timeout <seconds per sample, default 30>  --jobs <n>`;

const readJson = async (rel) => JSON.parse(await readFile(new URL(rel, import.meta.url), 'utf8'));

function options() {
  let values;
  try {
    const text = { type: 'string' };
    ({ values } = parseArgs({ options: { out: text, folder: text, primary: text, split: text, partition: text, timeout: text, jobs: text } }));
  } catch (err) {
    throw new BenchmarkError(`${err.message}\n${USAGE}`);
  }
  const number = (value, fallback) => (value === undefined ? fallback : Number(value));
  const timeout = number(values.timeout, 30);
  const jobs = number(values.jobs, Math.min(4, Math.max(1, cpus().length - 1)));
  const oneSource = Boolean(values.folder) !== Boolean(values.primary && values.split);
  if (!values.out || !oneSource || !(timeout > 0) || !Number.isInteger(jobs) || jobs < 1) throw new BenchmarkError(USAGE);
  return { ...values, partition: values.partition ?? 'test', timeout, jobs };
}

/** Only the workflow checks the dataset's checksums, so a report says whether it came from there. */
function workflowRun({ GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env) {
  return GITHUB_RUN_ID ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` : null;
}

async function main() {
  const { out, folder, primary, split, partition, timeout, jobs } = options();
  let samples;
  let dataset;
  if (folder) {
    samples = await fromFolder(folder);
    dataset = { id: 'local folder' };
  } else {
    const pin = await readJson('./dataset.json');
    samples = await fromDataset({ primary, split, partition, pin });
    const { id, url, revision, protocol, files } = pin;
    dataset = { id, url, revision, protocol, partition, files, redacted: samples.filter((s) => s.redacted).length };
  }

  const { iocs } = await loadIocs({ offline: true, ignoreEnv: true });
  const started = Date.now();
  const results = await checkSamples(samples, {
    jobs,
    timeoutMs: timeout * 1000,
    onDone: (n) => (n % 100 === 0 || n === samples.length) && console.log(`${n} of ${samples.length} checked`),
  });

  const report = {
    generated_at: new Date().toISOString(),
    workflow_run: workflowRun(),
    tool: {
      name: 'patient-zero',
      version: (await readJson('../package.json')).version,
      commit: process.env.GITHUB_SHA ?? null,
      database: { generated_at: iocs.generated_at, indicator_count: iocs.indicator_count },
      node: process.version,
      platform: process.platform,
      timeout_seconds: timeout,
    },
    dataset,
    duration_seconds: Math.round((Date.now() - started) / 1000),
    summary: score(results),
    samples: results,
  };
  await mkdir(out, { recursive: true });
  await writeFile(path.join(out, 'results.json'), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(path.join(out, 'results.md'), toMarkdown(report));
  console.log(`Wrote results.json and results.md to ${out}`);

  // 0% caught because nothing ran must not pass for a result.
  if (results.every((r) => r.errors.length > 0)) throw new BenchmarkError('no sample could be fully checked, so these results mean nothing');
}

main().catch((err) => {
  // Messages from elsewhere, such as a JSON or file error, can quote a sample.
  console.error(`benchmark: ${err instanceof BenchmarkError ? err.message : `unexpected ${err.name} ${err.code ?? ''}`}`);
  process.exitCode = 2;
});
