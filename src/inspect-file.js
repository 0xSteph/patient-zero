import { stat } from 'node:fs/promises';
import path from 'node:path';
import { emptyCapabilities, addFile } from './capabilities.js';
import { collect } from './components.js';
import { followImports, startedFiles } from './follow.js';
import { copiesIn, fromHome, ownerOf } from './owner.js';
import { describeAll, relativeTo } from './paths.js';
import { flagInto, judgeCommands, judgeStarted, lostWhy, scanText } from './repo-check.js';
import { scanFiles } from './scanners/skills.js';
import { realPath } from './skill-finder.js';

/**
 * Check a single command file such as .claude/commands/deploy.md, the same way as a skill: what it says,
 * what its header starts and allows, and the scripts that are started.
 * @param {string} given
 * @param {{ home?: string, cwd?: string }} [options] `cwd` is the folder of the session, when it is not that of
 *   this process. `home` is for tests
 */
export async function inspectFile(iocs, given, options = {}) {
  // Its scripts are found by comparing real paths.
  const file = await realPath(given);
  const dir = path.dirname(file);
  const name = path.basename(file);
  const { root, places, personal = false } = (await ownerOf(file, 'command', options)) ?? { root: await besideCommands(dir), places: ['.'] };

  const capabilities = emptyCapabilities();
  const relFiles = Object.create(null);
  const texts = new Map();
  const isCopy = copiesIn(places);
  const visit = ({ rel, sha256, text, code, secret, itself }) => {
    if (isCopy(rel, sha256)) return;
    relFiles[rel] = sha256;
    if (text !== null) texts.set(rel, secret ? '' : text);
    addFile(capabilities, { rel, text, code, itself });
  };
  // An approval knows the command by its own name, and its scripts by where they are in the project.
  const parts = await collect(dir, { only: [name] });
  const command = await scanFiles(iocs, dir, [name], { visit });
  const self = relativeTo(root, file);
  const autoruns = personal ? await fromHome(parts.autoruns, root, options.home) : parts.autoruns;
  const started = await startedFiles(root, { ...parts, autoruns }, { personal, places });
  const scripts = await judgeStarted(iocs, root, { ...started, files: started.files.filter((rel) => rel !== self) }, { visit });

  // Pulled in with `@path`: judged every time, and not part of the approval, because it is often what the user works on.
  const results = [command, scripts];
  const readImport = async (rel) => {
    let body = null;
    results.push(await scanFiles(iocs, root, [rel], { visit: ({ text }) => void (body = text), text: true }));
    return body;
  };
  const imported = await followImports(root, new Map([...texts].filter(([rel]) => rel === name).map(([, text]) => [self, text])), readImport, { places: () => places });

  const findings = results.flatMap((r) => r.findings);
  for (const { text } of parts.inline) findings.push(...scanText(iocs, { root: dir, rel: name, text }).filter((f) => !findings.some((g) => g.indicator.id === f.indicator.id && g.artifact.path === f.artifact.path)));
  judgeCommands({ ...parts, autoruns: [...parts.autoruns, ...started.derived] }, capabilities, flagInto(findings, iocs, dir));
  const lost = started.lost.map((rel) => ({ rel, why: lostWhy(personal) }));
  capabilities.not_read.push(...describeAll([...lost, ...started.unread, ...imported]));
  if (started.packages) capabilities.not_opened.push('installed packages');
  return { findings, errors: [...results.flatMap((r) => r.errors), ...parts.errors], capabilities, relFiles, texts, root: dir, autoruns: parts.autoruns, derived: started.derived, launches: started.launches };
}

/** For a command of a plugin, or one in no known place: the folder that holds "commands", since that has the scripts too. */
async function besideCommands(dir) {
  const above = /^(.*?)(?:[\\/]commands)+$/i.exec(dir)?.[1];
  return above && (await stat(above).then((s) => s.isDirectory(), () => false)) ? above : dir;
}
