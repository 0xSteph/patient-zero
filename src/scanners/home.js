import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { installedPlugins } from '../plugin-finder.js';
import { checkTree } from '../repo-check.js';
import { realPath } from '../skill-finder.js';
import { scanFiles } from './skills.js';

/** Read in every session, in every project, so malware that writes here stays after the project is gone. */
const INSTRUCTIONS = ['.claude/CLAUDE.md', '.codex/AGENTS.md', '.gemini/GEMINI.md'];

/**
 * What applies to this user in every project, apart from skills and MCP servers, which have scanners
 * of their own: the user's instruction files and installed plugins with their hooks and mods.
 *
 * @param {Object} iocs
 * @param {{ home?: string }} [options]
 * @returns {Promise<{ findings: Array, errors: string[], scanned: {}, parts: number, mods: Array<{ name: string, path: string }>, trees: Array }>}
 *   `trees` holds what checkTree found in each plugin
 */
export async function scan(iocs, { home = homedir() } = {}) {
  const root = await realPath(home);
  const present = [];
  for (const rel of INSTRUCTIONS) if (await stat(path.join(root, rel)).then((s) => s.isFile(), () => false)) present.push(rel);
  const { findings, errors } = await scanFiles(iocs, root, present);
  let parts = present.length;
  const mods = [];
  const trees = [];
  for (const plugin of await installedPlugins(root, { sessionId: '*', env: process.env })) {
    const result = await checkTree(iocs, plugin.path);
    findings.push(...result.findings);
    errors.push(...result.errors);
    parts += result.scanned.agent_parts_found;
    trees.push(result);
    mods.push(...result.mods.map((m) => ({ name: plugin.name, path: path.join(result.root, m) })));
  }
  return { findings, errors, scanned: {}, parts, mods, trees };
}
