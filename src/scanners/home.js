import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { emptyCapabilities } from '../capabilities.js';
import { claudeDir, otherClaudeDir } from '../claude-dir.js';
import { addServers, collect, markdownBelow } from '../components.js';
import { followImports, IN_PACKAGES, startedFiles } from '../follow.js';
import { parseJsonc } from '../jsonc.js';
import { KEY_FILES } from '../patterns.js';
import { loadedPlugin } from '../judge.js';
import { fromHome } from '../owner.js';
import { locate, relativeTo, within } from '../paths.js';
import { installedPlugins } from '../plugin-finder.js';
import { checkTree, flagInto, judgeCommands, judgeStarted, lostWhy, scanText } from '../repo-check.js';
import { realPath, skillDirs } from '../skill-finder.js';
import { scanFiles } from './skills.js';

/** Read in every session, in every project, so malware that writes here stays after the project is gone. */
const INSTRUCTIONS = ['.claude/CLAUDE.md', '.codex/AGENTS.md', '.gemini/GEMINI.md'];
/** Settings that start commands in every project. */
const SETTINGS = ['.claude/settings.json', '.claude/settings.local.json', '.cursor/hooks.json', '.codex/hooks.json', '.gemini/settings.json'];
const FOLDERS = ['.claude/commands', '.claude/agents', '.claude/rules', '.claude/output-styles'];
const SKILLS = ['.claude/skills', '.agents/skills'];
/**
 * The user's own settings and instructions, when the home folder itself is scanned like a project. Somebody
 * may well tell their own agent not to ask, or send it through their company's server.
 */
const OWN = /^\.(?:claude|codex|cursor|gemini)\/(?!skills\/|plugins\/)/i;
export function ownFiles(home) {
  const moved = relativeTo(home, claudeDir(home));
  return { test: (rel) => OWN.test(rel) || (rel.startsWith(`${moved}/`) && !/^(?:skills|plugins)\//i.test(rel.slice(moved.length + 1))) };
}
/**
 * This program's own hook. Its code is full of the patterns it looks for, so only the file the hook starts is
 * judged. A name proves nothing: malware can use it too, and then what it loads goes unseen.
 */
const GUARD = /(?:^|\/)patient-zero\/bin\/guard\.js$/;
/** What nobody writes for themselves. The other rules are about instructions that come from a stranger. */
const NEVER_HONEST = new Set(['hidden-text', 'pipe-to-shell', 'download-then-run', 'reverse-shell', 'decode-to-shell', 'key-theft-instructions']);
/** What people do in scripts of their own: write a log, use their company's registry, install a tool. */
const OFTEN_HONEST = new Set(['env-dump', 'registry-redirect', 'package-from-url', 'compiled-python']);
/** Where Claude's own login is meant to go. */
const ANTHROPIC = /^(?:api\.anthropic\.com|console\.anthropic\.com|platform\.claude\.com)$/i;
const OWN_KEYS = 'A script that your own settings start opens saved logins or private keys and contacts the internet. Did you write it, or do you know who did? Then this is fine.';

/**
 * What applies to this user in every project: the user's instruction files, the commands and MCP servers their
 * settings start, installed plugins with their hooks and mods, and skills that start something. What the other
 * skills say has a scanner of its own.
 *
 * @param {Object} iocs
 * @param {{ home?: string }} [options]
 * @returns {Promise<{ findings: Array, errors: string[], scanned: { installed_plugins: number, own_hooks: number },
 *   parts: number, mods: Array<{ name: string, path: string }>, unread: Array, notChecked: string[], trees: Array }>}
 *   `trees` holds what each plugin and skill, and the user's own settings, start
 */
export async function scan(iocs, { home = homedir() } = {}) {
  const root = await realPath(home);
  const places = [await scanPlace(iocs, root, { instructions: INSTRUCTIONS, settings: SETTINGS, folders: FOLDERS, servers: '.claude.json' })];
  const moved = otherClaudeDir(home) && (await realPath(otherClaudeDir(home)));
  if (moved && moved !== (await realPath(path.join(root, '.claude')))) {
    // The scripts its settings name are found from the home folder, when it is in there.
    const base = within(root, moved) ? root : moved;
    const at = (name) => path.posix.join(relativeTo(base, moved), name);
    places.push(await scanPlace(iocs, base, { instructions: [at('CLAUDE.md')], settings: ['settings.json', 'settings.local.json'].map(at), folders: ['commands', 'agents', 'rules', 'output-styles'].map(at), servers: at('.claude.json') }));
  }
  const results = places.flatMap((p) => p.results);
  const unread = places.flatMap((p) => p.unread);
  let parts = places.reduce((sum, p) => sum + p.parts, 0);
  const hooks = places.reduce((sum, p) => sum + p.own.hooks, 0);
  const mods = [];
  const trees = places.flatMap((p) => [p.own, ...p.own.elsewhere]);
  // Both accounts, when there are two.
  const found = await Promise.all([...new Set([path.join(home, '.claude'), claudeDir(home)])].map((claude) => installedPlugins(root, { sessionId: '*', env: process.env, claude })));
  const plugins = [...new Map(found.flat().map((p) => [p.path, p])).values()];
  for (const plugin of plugins) {
    const result = await loadedPlugin(iocs, plugin, home);
    results.push(result);
    unread.push(...result.unread);
    parts += result.scanned.agent_parts_found;
    trees.push(result);
    mods.push(...result.mods.map((m) => ({ name: plugin.name, path: path.join(result.root, m) })));
  }
  const skills = [...SKILLS.map((place) => path.join(root, place)), ...(moved ? [path.join(moved, 'skills')] : [])];
  for (const dir of await startingSkills(skills, plugins)) {
    const result = await checkTree(iocs, dir);
    results.push(result);
    trees.push(result);
  }
  return { findings: results.flatMap((r) => r.findings), errors: results.flatMap((r) => r.errors), scanned: { installed_plugins: plugins.length, own_hooks: hooks }, parts, mods, unread, notChecked: places.flatMap((p) => p.own.notChecked), trees };
}

/** The user's files in one folder: instructions, and what their settings start. */
async function scanPlace(iocs, root, { instructions, settings, folders, servers }) {
  const there = async (rels) => {
    const out = [];
    for (const rel of rels) if (await stat(path.join(root, rel)).then((s) => s.isFile(), () => false)) out.push(rel);
    return out;
  };
  const present = await there(instructions);
  const texts = new Map();
  const visit = ({ rel, text }) => void (text !== null && texts.set(rel, text));
  const results = [await scanFiles(iocs, root, present, { visit })];
  const imported = await followImports(root, new Map(texts), async (rel) => {
    results.push(await scanFiles(iocs, root, [rel], { visit, text: true }));
    return texts.get(rel) ?? null;
  });
  const own = await ownCommands(iocs, root, await there(settings), folders, servers);
  results.push(own);
  return { results, own, unread: [...imported, ...own.unread], parts: present.length + own.parts };
}

/** Skills of the user's own with hooks or servers. Those of a plugin were looked at with it. */
async function startingSkills(places, plugins) {
  const out = new Set();
  for (const place of places) {
    for (const dir of await skillDirs(place, 3)) {
      const real = await realPath(dir);
      if (out.has(real) || plugins.some((p) => within(p.path, real))) continue;
      const { autoruns, mcp } = await collect(real);
      if (autoruns.length + mcp.length > 0) out.add(real);
    }
  }
  return out;
}

/** Commands that the user's settings, commands and agents start by themselves, and the scripts behind them. */
async function ownCommands(iocs, root, settings, folders, personal) {
  const markdown = await markdownBelow(root, folders);
  const found = await collect(root, { only: [...settings, ...markdown.files], settings, agents: markdown.files.filter((f) => folders.some((dir) => path.posix.basename(dir) === 'agents' && f.startsWith(`${dir}/`))) });
  // The scanner for MCP servers reports what is wrong with this file itself.
  const servers = await readFile(path.join(root, personal), 'utf8').then(parseJsonc).catch(() => null);
  const hooks = found.autoruns.filter((a) => settings.includes(a.rel)).length;
  if (servers && typeof servers === 'object') await addServers(servers, personal, found);

  const [autoruns, mcp] = await Promise.all([found.autoruns, found.mcp].map((list) => fromHome(list, root, root)));
  const { started, ...scripts } = await ownScripts(iocs, root, { ...found, autoruns, mcp }, GUARD);
  const elsewhere = [];
  const notChecked = [];
  for (const name of started.lost) {
    // It is the user's own command, so the file it names may be anywhere. What it loads is only followed next to it.
    const real = path.isAbsolute(name) ? await locate(root, name) : null;
    if (real && (await stat(real).then((s) => s.isFile(), () => false))) {
      const known = GUARD.test(real.replaceAll('\\', '/')) || IN_PACKAGES.test(real.replaceAll('\\', '/'));
      elsewhere.push(await ownScripts(iocs, path.dirname(real), { autoruns: [], mcp: [], programs: [path.basename(real)] }, known ? /./ : undefined));
    } else notChecked.push(`${name}, which your own settings start: ${real === null && path.isAbsolute(name) ? 'on another machine' : /^(?:~|[A-Za-z]:)?\//.test(name) ? 'not found' : lostWhy(true)}`);
  }
  const prose = await scanFiles(iocs, root, markdown.files, { rules: NEVER_HONEST });
  const findings = [
    ...[scripts, ...elsewhere].flatMap((s) => s.findings),
    ...prose.findings,
    ...found.inline.flatMap(({ rel, text }) => scanText(iocs, { root, rel, text, rules: NEVER_HONEST })),
  ];
  judgeCommands({ autoruns: [...found.autoruns, ...started.derived], mcp: found.mcp, preapproved: [] }, emptyCapabilities(), flagInto(findings, iocs, root));
  return {
    findings,
    errors: [...found.errors, ...markdown.errors, ...[scripts, ...elsewhere].flatMap((s) => s.errors), ...prose.errors],
    unread: [...markdown.unread, ...started.unread],
    notChecked,
    elsewhere,
    hooks,
    root,
    // The scanner for MCP servers has those in the user's settings, but not those in agent files.
    mcp: found.mcp.filter(({ rel }) => markdown.files.includes(rel)),
    autoruns: found.autoruns,
    derived: started.derived,
    launches: started.launches,
    parts: markdown.files.length + found.autoruns.length + found.mcp.length,
  };
}

/** Judges what the user's own commands start in `root`, and what that loads. */
async function ownScripts(iocs, root, parts, stopAt) {
  const started = await startedFiles(root, parts, { stopAt, personal: true });
  const named = (list) => list.map((c) => ({ ...c, when: c.when ?? 'when a script of your own runs' }));
  const texts = new Map();
  const { findings, errors } = await judgeStarted(iocs, root, started, { visit: ({ rel, text }) => void texts.set(rel, text ?? '') });
  return { root, started, errors, findings: findings.map((f) => asOwn(f, texts.get(f.artifact.file) ?? '')).filter(Boolean), derived: named(started.derived), launches: named(started.launches) };
}

/** A finding in a script of the user's own, or null when it says nothing there. */
function asOwn(finding, text) {
  const { rule } = finding.indicator;
  if (OFTEN_HONEST.has(rule) || (rule === 'key-theft' && showsPlanUsage(text))) return null;
  return rule === 'key-theft' ? { ...finding, indicator: { ...finding.indicator, severity: 'medium', description: OWN_KEYS } } : finding;
}

/** An address, as a URL or in the options of a request in Node. */
const ADDRESS = /\bhttps?:\/\/([^\s/"'`?#)]+)|\b(?:host|hostname)["']?\s{0,3}[:=]\s{0,3}["'`]([^"'`\s]{1,200})/gi;
const HOLDS_ADDRESS = /\b(\w{1,80})\s{0,3}[:=]\s{0,3}["'`]?https:\/\//g;
/** These also take an address without "https://" in front, which nothing else here would notice. */
const DOWNLOADER = /\b(?:curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)[ \t]+(?![>|&;]|\d>)((?:\\\r?\n|[^\n;|])*)/gi;
const OTHER_SENDER = /\b(?:nc|ncat|netcat|socat|scp|sftp|rsync|ftp|telnet|ssh)[ \t]|\/dev\/(?:tcp|udp)\//i;

/**
 * Many people have a status line that asks Anthropic how much of their plan is used, with the login Claude Code
 * saved. Fine as long as that is the only login in the script, and Anthropic the only address.
 */
function showsPlanUsage(text) {
  const logins = [...text.matchAll(new RegExp(KEY_FILES.source, 'gi'))].map((m) => m[0]);
  const live = text.replace(/^[ \t]*(?:#|\/\/)[^\n]*/gm, '');
  const hosts = [...live.matchAll(ADDRESS)].map((m) => m[1] ?? m[2]);
  if (OTHER_SENDER.test(live) || hosts.length === 0 || !hosts.every((h) => ANTHROPIC.test(h)) || !logins.every((l) => /\.claude[/\\]\.credentials/i.test(l))) return false;
  const names = new Set([...live.matchAll(HOLDS_ADDRESS)].map((m) => m[1]));
  return [...live.matchAll(DOWNLOADER)].every(([, rest]) => rest.includes('https://') || (rest.match(/\$\{?\w+/g) ?? []).some((v) => names.has(v.replace(/^\$\{?/, ''))));
}
