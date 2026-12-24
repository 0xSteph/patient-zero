// Checks one sample folder at a time for pool.js. It is a separate process with its output thrown
// away, so a sample can only cost one result, and a crash report cannot put sample text in the logs.
import { loadIocs } from '../src/ioc-loader.js';
import { checkTree } from '../src/repo-check.js';

const { iocs } = await loadIocs({ offline: true, ignoreEnv: true });

// Unlike an image or a program, a file with such a name should have been read.
const READABLE = /\.(?:mdx?|mdc|txt|json|py|sh|ps1|[cm]?[jt]s)$/i;

/** The scanner's messages can quote a sample, so only the kind of problem is passed on. */
function kind(message) {
  if (/too large to check/.test(message)) return 'too-large';
  if (/more than \d+ files/.test(message)) return 'too-many-files';
  return 'unreadable';
}

process.on('message', async ({ root }) => {
  try {
    // The same options as `patient-zero check`.
    const { findings, errors, scanned, capabilities } = await checkTree(iocs, root, { strict: true, installScripts: true });
    const rules = new Map(findings.map(({ indicator }) => [indicator.rule ?? indicator.id, indicator.severity]));
    const problems = new Set(errors.map(kind));
    // The scanner lists these without an error, but no text rule has looked at them.
    if (capabilities.not_read.some((rel) => READABLE.test(rel))) problems.add('not-text');
    if (scanned.skills_found + scanned.agent_parts_found === 0) problems.add('nothing-to-check');
    process.send({ rules: [...rules].map(([rule, severity]) => ({ rule, severity })), errors: [...problems] });
  } catch {
    process.send({ rules: [], errors: ['failed'] });
  }
});
process.send('ready');
