import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { addCommand, addFile, DOWNLOAD_AND_RUN, emptyCapabilities } from './capabilities.js';
import { collect } from './components.js';
import { scan, scanFiles } from './scanners/skills.js';
import { clean } from './text.js';

/**
 * Check everything in a folder that a coding agent would read or run: skills, commands, agents,
 * hooks, MCP servers, settings and instruction files. Nothing from it is run.
 *
 * @param {Object} iocs
 * @param {string} folder
 * @param {{ depth?: number, strict?: boolean, installScripts?: boolean }} [options]
 * @returns {Promise<{ findings: Array, errors: string[], scanned: Object, capabilities: Object,
 *   root: string, files: Map<string, string>, skillDirs: string[], mcp: Array, autoruns: Array }>}
 *   `files` maps each file's full path to its SHA-256, `texts` its relative path to its contents. All paths are real ones, below the returned `root`.
 */
export async function checkTree(iocs, folder, { depth = 12, strict = false, installScripts = false } = {}) {
  // The scanner reports real paths. Compare against anything else and every file seems to be outside.
  const root = await realpath(folder);
  const capabilities = emptyCapabilities();
  const files = new Map();
  const texts = new Map();
  const visit = ({ full, sha256, text, code }) => {
    if (files.has(full)) return;
    files.set(full, sha256);
    const rel = path.relative(root, full).split(path.sep).join('/');
    if (text !== null) texts.set(rel, text);
    addFile(capabilities, { rel, text, code });
  };
  const skills = await scan(iocs, { root, home: null, depth, strict, visit });
  const parts = await collect(root, { depth, installScripts });
  const rest = [...new Set([...parts.instructions, ...parts.scripts])].filter((rel) => !files.has(path.join(root, rel)));
  const others = await scanFiles(iocs, root, rest, { strict, visit });

  const rules = new Map((iocs?.indicators?.skill ?? []).filter((i) => i.rule).map((i) => [i.rule, i]));
  const findings = [...skills.findings, ...others.findings];
  const flag = (rule, rel, evidence) => {
    const indicator = rules.get(rule);
    if (indicator) findings.push({ indicator, artifact: { part: rel, path: path.join(root, rel), file: rel, line: null, evidence: clean(evidence, 120) } });
  };
  for (const { rel, rule, evidence } of parts.settings) flag(rule, rel, evidence);
  for (const { rel, when, command } of parts.autoruns) {
    addCommand(capabilities, when, command);
    if (DOWNLOAD_AND_RUN.test(command)) flag('autorun-download', rel, command);
  }
  for (const { rel, name, command, url } of parts.mcp) {
    addCommand(capabilities, `MCP server '${name}'`, url ? `curl ${url}` : command);
    if (DOWNLOAD_AND_RUN.test(command)) flag('autorun-download', rel, command);
  }
  for (const p of parts.preapproved) if (!capabilities.preapproved.includes(p)) capabilities.preapproved.push(p);

  return {
    findings,
    errors: [...skills.errors, ...parts.errors, ...others.errors],
    scanned: {
      ...skills.scanned,
      skill_files_checked: files.size,
      agent_parts_found: skills.scanned.agent_files_found + parts.instructions.length + parts.autoruns.length + parts.mcp.length + parts.settings.length,
    },
    capabilities,
    root,
    files,
    texts,
    skillDirs: skills.dirs,
    mcp: parts.mcp,
    autoruns: parts.autoruns,
  };
}

/** The files below `dir`, relative to it, in the form approvals store. */
export function filesUnder(files, dir) {
  const out = {};
  for (const [full, sha] of files) {
    const rel = path.relative(dir, full);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) out[rel.split(path.sep).join('/')] = sha;
  }
  return out;
}

/** One hash for a set of files, whatever folder they are in. */
export function fingerprint(files) {
  const lines = Object.keys(files).sort().map((rel) => `${rel}\0${files[rel]}\n`);
  return createHash('sha256').update(lines.join('')).digest('hex');
}
