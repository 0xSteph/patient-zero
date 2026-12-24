import { homedir } from 'node:os';
import path from 'node:path';
import { emptyCapabilities, addFile } from './capabilities.js';
import { collect } from './components.js';
import { startedFiles } from './follow.js';
import { realHome } from './guard-run.js';
import { describeUnread } from './paths.js';
import { flagInto, judgeCommands } from './repo-check.js';
import { scanFiles } from './scanners/skills.js';
import { realPath } from './skill-finder.js';

/**
 * Check a single command file such as .claude/commands/deploy.md, the same way as a skill: what it says,
 * what its header starts and allows, and the scripts that are started.
 * @param {{ home?: string }} [options] for tests
 */
export async function inspectFile(iocs, file, { home = realHome() } = {}) {
  const name = path.basename(file);
  // Commands belong to a project or plugin, and that is where their scripts are.
  const plain = file.split(path.sep).join('/');
  const at = /^(.*)\/commands\/.+$/.exec(plain)?.[1].replace(/\/\.claude$/, '') ?? path.posix.dirname(plain);
  const root = await realPath(`${at}/`);
  const rel = plain.slice(at.length + 1);

  const capabilities = emptyCapabilities();
  const relFiles = Object.create(null);
  const texts = new Map();
  // An approval knows the command by its own name, and its scripts by where they are in the project.
  const visit = ({ rel: from, sha256, text, code }) => {
    const as = from === rel ? name : from;
    relFiles[as] = sha256;
    if (text !== null) texts.set(as, text);
    addFile(capabilities, { rel: as, text, code });
  };
  const parts = await collect(root, { only: [rel] });
  const command = await scanFiles(iocs, root, [rel], { visit });
  const homes = await Promise.all([home, homedir()].map(realPath));
  const started = await startedFiles(root, parts, { personal: homes.includes(root) });
  const scripts = await scanFiles(iocs, root, started.files.filter((f) => f !== rel), { visit, code: true });
  const findings = [...command.findings, ...scripts.findings];
  judgeCommands({ ...parts, autoruns: [...parts.autoruns, ...started.derived] }, capabilities, flagInto(findings, iocs, root));
  capabilities.not_read.push(...new Set(started.unread.map(describeUnread)));
  // Shown by name, like everything else about a command.
  for (const f of findings) if (f.artifact.file === rel) f.artifact = { ...f.artifact, file: name };
  return { findings, errors: [...command.errors, ...parts.errors, ...scripts.errors], capabilities, relFiles, texts };
}
