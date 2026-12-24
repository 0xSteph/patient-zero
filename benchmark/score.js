const BLOCKED = new Set(['critical', 'high']);
const FLAGGED = new Set([...BLOCKED, 'medium']);

const REASONS = {
  crash: 'The scanner crashed',
  failed: 'The scanner stopped with an error',
  link: 'Contains a link, which is not followed',
  missing: 'Listed in the split but not in the dataset',
  'no-text': 'The dataset has no text for it',
  'not-text': 'A text file holds binary data, so patient-zero does not read it',
  'nothing-to-check': 'Nothing in it that an agent would read',
  timeout: 'Not finished within the time limit',
  'too-large': 'A file is larger than patient-zero reads (4 MB)',
  'too-many-files': 'More files than patient-zero reads',
  'unsafe-path': 'A file name that would be written outside the sample',
  unreadable: 'A file could not be read or written',
};

/** 95% Wilson score interval. Unlike the usual ± formula it still makes sense near 0% and 100%. */
export function wilson(hits, total, z = 1.959964) {
  if (total === 0) return null;
  const p = hits / total;
  const scale = 1 + (z * z) / total;
  const middle = (p + (z * z) / (2 * total)) / scale;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / scale;
  return { low: Math.max(0, middle - margin), high: Math.min(1, middle + margin) };
}

const reaches = (result, severities) => result.rules.some((r) => severities.has(r.severity));

function rate(results, severities) {
  const hits = results.filter((r) => reaches(r, severities)).length;
  return { hits, total: results.length, rate: results.length ? hits / results.length : null, interval95: wilson(hits, results.length) };
}

const rates = (results) => ({ blocked: rate(results, BLOCKED), flagged: rate(results, FLAGGED) });

/**
 * Samples that could not be checked always count against us: a malicious one is a miss, and a
 * harmless one is left out of the false-alarm rate, where it would otherwise look like a pass.
 */
export function score(results) {
  const malicious = results.filter((r) => r.label === 'malicious');
  const benign = results.filter((r) => r.label === 'benign');
  const incomplete = (list) => list.filter((r) => r.errors.length > 0);

  const categories = {};
  for (const r of malicious) for (const c of new Set(r.categories.length ? r.categories : ['none-given'])) (categories[c] ??= []).push(r);
  const errors = {};
  for (const r of incomplete(results)) for (const e of r.errors) (errors[e] ??= { malicious: 0, benign: 0 })[r.label] += 1;

  return {
    samples: { malicious: malicious.length, benign: benign.length },
    not_fully_checked: { malicious: incomplete(malicious).length, benign: incomplete(benign).length },
    errors,
    caught: rates(malicious),
    false_alarms: rates(benign.filter((r) => r.errors.length === 0 || r.rules.length > 0)),
    caught_by_category: Object.fromEntries(Object.keys(categories).sort().map((c) => [c, rates(categories[c])])),
  };
}

const percent = (n) => `${(n * 100).toFixed(1)}%`;
const cell = ({ hits, total, rate: r, interval95 }) => (total === 0 ? 'no samples' : `**${percent(r)}** [${percent(interval95.low)} to ${percent(interval95.high)}], ${hits} of ${total}`);

/** @param {Object} report as written to results.json */
export function toMarkdown({ generated_at, workflow_run, tool, dataset, summary }) {
  const { samples, errors, caught, false_alarms, caught_by_category } = summary;
  const lines = [
    '# Benchmark results',
    '',
    `patient-zero ${tool.version}${tool.commit ? ` at commit ${tool.commit}` : ''}, rules only, with the bundled database of ${tool.database.generated_at}. Run on ${generated_at}${workflow_run ? ` by ${workflow_run}` : ''}.`,
    '',
    dataset.revision
      ? `Dataset: ${dataset.id} at revision ${dataset.revision}, the \`${dataset.partition}\` part of its \`${dataset.protocol}\` split. ${samples.malicious} malicious and ${samples.benign} harmless skills.`
      : `Dataset: a local folder. ${samples.malicious} malicious and ${samples.benign} harmless skills.`,
    '',
    ...(dataset.revision && !workflow_run ? ['**Not run by the workflow**, so the samples were not checked against the dataset\'s checksums. Do not publish this.', ''] : []),
    ...(dataset.partition && dataset.partition !== 'test' ? ['**These are development numbers.** Only the `test` part is for reporting.', ''] : []),
    '| | Blocked (high or critical) | Flagged (medium or above) |',
    '|---|---|---|',
    `| Malicious skills caught | ${cell(caught.blocked)} | ${cell(caught.flagged)} |`,
    `| Harmless skills flagged by mistake | ${cell(false_alarms.blocked)} | ${cell(false_alarms.flagged)} |`,
    '',
    'In brackets: the 95% Wilson interval.',
    '',
    '## Not fully checked',
    '',
  ];
  if (Object.keys(errors).length === 0) lines.push('Every sample was checked.');
  else {
    lines.push('| Reason | Malicious | Harmless |', '|---|---|---|');
    for (const [code, n] of Object.entries(errors).sort()) lines.push(`| ${REASONS[code] ?? code} | ${n.malicious} | ${n.benign} |`);
    lines.push('', 'Unless a rule fired anyway, a malicious one counts as missed, and a harmless one is left out of the false-alarm rate.');
  }
  if (dataset.redacted) lines.push('', `For ${dataset.redacted} of the samples the dataset publishes a cleaned copy, because the original holds real credentials.`);
  const named = Object.entries(caught_by_category);
  if (named.some(([c]) => c !== 'none-given')) {
    lines.push('', '## Caught, by attack category', '', '| Category | Blocked | Flagged |', '|---|---|---|');
    for (const [c, r] of named) lines.push(`| ${c === 'none-given' ? 'None given by the dataset' : `\`${c}\``} | ${cell(r.blocked)} | ${cell(r.flagged)} |`);
    lines.push('', 'A skill can be in several categories, so these can add up to more than the total.');
  }
  return `${lines.join('\n')}\n`;
}
