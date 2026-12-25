import { clean } from './text.js';

/** What the AI did, worded so that silence is never taken for approval. */
export function describeAi({ findings, sent, total, held, unclear = 0, error }) {
  if (error) return [`No opinion: ${error}. This is not a pass.`];
  const kept = held.length > 0 ? ` ${held.length} that could hold secrets ${held.length === 1 ? 'was' : 'were'} not sent.` : '';
  return [
    findings.length > 0 ? `It raised ${findings.length} concern${findings.length === 1 ? '' : 's'}, listed above. It can be wrong.` : 'It raised no concerns. That does not mean this is safe.',
    ...(unclear > 0 ? [`${unclear} more could not be understood. Read the files yourself.`] : []),
    `It read ${sent} of ${total} files.${kept}${sent + held.length < total ? ' The rest were over the size limit.' : ''}`,
  ];
}

/** The whole opinion as plain text, for places without a findings list of their own. */
export const opinionLines = (ai) => [
  'AI second opinion',
  ...ai.findings.map((f) => `  - ${f.indicator.severity === 'low' ? 'Possibly: ' : ''}${f.indicator.description} (${clean(f.artifact.file)})`),
  ...describeAi(ai).map((l) => `  ${l}`),
];
