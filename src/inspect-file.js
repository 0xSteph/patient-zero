import path from 'node:path';
import { addCommand, addFile, DOWNLOAD_AND_RUN, emptyCapabilities } from './capabilities.js';
import { scanFiles } from './scanners/skills.js';

/** Check a single command file such as .claude/commands/deploy.md. */
export async function inspectFile(iocs, file) {
  const root = path.dirname(file);
  const rel = path.basename(file);
  const capabilities = emptyCapabilities();
  const relFiles = {};
  const texts = new Map();
  let body = '';
  const { findings, errors } = await scanFiles(iocs, root, [rel], {
    visit: ({ sha256, text, code }) => {
      relFiles[rel] = sha256;
      body = text ?? '';
      if (text !== null) texts.set(rel, text);
      addFile(capabilities, { rel, text, code });
    },
  });
  for (const [, command] of body.matchAll(/(?:^|\s)!`([^`\n]+)`/g)) {
    addCommand(capabilities, 'while it loads', command);
    const indicator = (iocs?.indicators?.skill ?? []).find((i) => i.rule === 'autorun-download');
    if (indicator && DOWNLOAD_AND_RUN.test(command)) findings.push({ indicator, artifact: { part: rel, path: file, file: rel, line: null, evidence: command.slice(0, 120) } });
  }
  return { findings, errors, capabilities, relFiles, texts };
}
