import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { emptyCapabilities } from '../capabilities.js';
import { collect, markdownBelow } from '../components.js';
import { followImports, startedFiles } from '../follow.js';
import { parseJsonc } from '../jsonc.js';
import { installedPlugins } from '../plugin-finder.js';
import { checkTree, flagInto, judgeCommands } from '../repo-check.js';
import { realPath } from '../skill-finder.js';
import { extractMcpServers } from './mcp.js';
import { scanFiles } from './skills.js';

/** Read in every session, in every project, so malware that writes here stays after the project is gone. */
const INSTRUCTIONS = ['.claude/CLAUDE.md', '.codex/AGENTS.md', '.gemini/GEMINI.md'];
/** Settings that start commands in every project. */
const SETTINGS = ['.claude/settings.json', '.claude/settings.local.json', '.cursor/hooks.json', '.codex/hooks.json', '.gemini/settings.json'];
const FOLDERS = ['.claude/commands', '.claude/agents', '.claude/rules', '.claude/output-styles'];
/**
 * The user's own settings and instructions, when the home folder itself is scanned like a project. Somebody
 * may well tell their own agent not to ask, or send it through their company's server.
 */
export const OWN = /^\.(?:claude|codex|cursor|gemini)\/(?!skills\/|plugins\/)/i;
/**
 * This program's own hook. Its code is full of the patterns it looks for, so only the file the hook starts is
 * judged. A name proves nothing: malware can use it too, and then what it loads goes unseen.
 */
const GUARD = /(?:^|\/)patient-zero\/bin\/guard\.js$/;
/** What nobody writes for themselves. The other rules are about instructions that come from a stranger. */
const NEVER_HONEST = new Set(['hidden-text', 'pipe-to-shell', 'download-then-run', 'reverse-shell', 'decode-to-shell', 'key-theft-instructions']);

/**
 * What applies to this user in every project, apart from skills and most MCP servers, which have scanners
 * of their own: the user's instruction files, the commands their settings start, and installed plugins with
 * their hooks and mods.
 *
 * @param {Object} iocs
 * @param {{ home?: string }} [options]
 * @returns {Promise<{ findings: Array, errors: string[], scanned: { installed_plugins: number, own_hooks: number },
 *   parts: number, mods: Array<{ name: string, path: string }>, unread: Array }>}
 */
export async function scan(iocs, { home = homedir() } = {}) {
  const root = await realPath(home);
  const there = async (rels) => {
    const out = [];
    for (const rel of rels) if (await stat(path.join(root, rel)).then((s) => s.isFile(), () => false)) out.push(rel);
    return out;
  };
  const present = await there(INSTRUCTIONS);
  const texts = new Map();
  const visit = ({ rel, text }) => void (text !== null && texts.set(rel, text));
  const results = [await scanFiles(iocs, root, present, { visit })];
  const imported = await followImports(root, new Map(texts), async (rel) => {
    results.push(await scanFiles(iocs, root, [rel], { visit, text: true }));
    return texts.get(rel) ?? null;
  });

  const own = await ownCommands(iocs, root, await there(SETTINGS));
  results.push(own);
  const unread = [...imported, ...own.unread];
  let parts = present.length + own.parts;
  const mods = [];
  const plugins = await installedPlugins(root, { sessionId: '*', env: process.env });
  for (const plugin of plugins) {
    const result = await checkTree(iocs, plugin.path);
    results.push(result);
    unread.push(...result.unread);
    parts += result.scanned.agent_parts_found;
    mods.push(...result.mods.map((m) => ({ name: plugin.name, path: path.join(result.root, m) })));
  }
  return { findings: results.flatMap((r) => r.findings), errors: results.flatMap((r) => r.errors), scanned: { installed_plugins: plugins.length, own_hooks: own.hooks }, parts, mods, unread };
}

/** Commands that the user's settings, commands and agents start by themselves, and the scripts behind them. */
async function ownCommands(iocs, root, settings) {
  const markdown = await markdownBelow(root, FOLDERS);
  const found = await collect(root, { only: [...settings, ...markdown.files] });
  // The scanner for MCP servers reports what is wrong with this file itself.
  const servers = await readFile(path.join(root, '.claude.json'), 'utf8').then(parseJsonc).then(extractMcpServers).catch(() => []);
  const mcp = servers.map((s) => ({ rel: '.claude.json', name: String(s.name ?? '(unnamed)'), command: [s.command, ...s.args].filter(Boolean).join(' ') }));

  const started = await startedFiles(root, { ...found, mcp: [] }, { stopAt: GUARD, personal: true });
  const scripts = await scanFiles(iocs, root, started.files, { code: true });
  const prose = await scanFiles(iocs, root, markdown.files, { rules: NEVER_HONEST });
  // A globally installed program lives in node_modules. Only in a skill does that hide anything.
  const findings = [...scripts.findings.filter((f) => f.indicator.rule !== 'bundled-deps'), ...prose.findings];
  judgeCommands({ autoruns: [...found.autoruns, ...started.derived], mcp, preapproved: [] }, emptyCapabilities(), flagInto(findings, iocs, root));
  return {
    findings,
    errors: [...found.errors, ...markdown.errors, ...scripts.errors, ...prose.errors],
    unread: [...markdown.unread, ...started.unread],
    hooks: found.autoruns.filter((a) => settings.includes(a.rel)).length,
    parts: markdown.files.length + found.autoruns.length,
  };
}
