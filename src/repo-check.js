import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { addCommand, addFile, DOWNLOAD_AND_RUN, emptyCapabilities } from './capabilities.js';
import { collect, holdsKeys } from './components.js';
import { followImports, pluginOf, startedFiles } from './follow.js';
import { writtenByClaude } from './mods.js';
import { describeUnread, relativeTo, within } from './paths.js';
import { scan, scanFiles } from './scanners/skills.js';
import { clean, maskKeys } from './text.js';

/** Instruction files that can pull in others with `@path`. */
const IMPORTS = /(?:^|\/)(?:CLAUDE(?:\.local)?|AGENTS|GEMINI)\.md$|(?:^|\/)\.claude\/rules\/.+\.md$/i;
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|ps1|psm1|bat|cmd|vbs|rb|pl|php|lua)$/i;

/**
 * Check everything in a folder that a coding agent would read or run: skills, commands, agents, rules,
 * hooks, mods, MCP servers, settings and instruction files. Nothing from it is run.
 *
 * @param {Object} iocs
 * @param {string} folder
 * @param {{ depth?: number, strict?: boolean, installScripts?: boolean, own?: RegExp }} [options]
 *   `own` matches files that are the user's own settings and instructions, not those of a project. The scan of
 *   the home folder judges them, more mildly.
 * @returns {Promise<{ findings: Array, errors: string[], scanned: Object, capabilities: Object,
 *   root: string, files: Map<string, string>, skillDirs: string[], mcp: Array, autoruns: Array, mods: string[], unread: Array }>}
 *   `files` maps each file's full path to its SHA-256, `texts` its relative path to its contents. All paths are real ones, below the returned `root`.
 *   For a link, that is the path of the link. `mods` lists the modules that would run inside Claude Code, relative to `root`.
 *   `unread` has links that were not followed and files that are named but could not be opened.
 */
export async function checkTree(iocs, folder, { depth = 12, strict = false, installScripts = false, own } = {}) {
  // The scanner reports real paths. Compare against anything else and every file seems to be outside.
  const root = await realpath(folder);
  const capabilities = emptyCapabilities();
  const files = new Map();
  const texts = new Map();
  let linked = 0;
  const parts = await collect(root, { depth, installScripts });
  if (own) for (const kind of ['settings', 'autoruns', 'instructions']) parts[kind] = parts[kind].filter((p) => !own.test(p.rel ?? p));
  const inMods = new Set(parts.mods.flatMap((m) => m.files));
  const generated = [];
  const visit = ({ full, sha256, text, code, again, link }) => {
    if (files.has(full) && !again) return;
    const rel = relativeTo(root, full);
    if (writtenByClaude(rel) && !inMods.has(rel)) return void generated.push([full, sha256]);
    files.set(full, sha256);
    if (link) return void (linked += 1);
    if (text !== null) texts.set(rel, text);
    addFile(capabilities, { rel, text, code });
  };
  const skills = await scan(iocs, { root, home: null, depth, strict, also: parts.skillFolders, visit });
  const fresh = (rels) => [...new Set(rels)].filter((rel) => !files.has(path.join(root, rel)));
  const others = [await scanFiles(iocs, root, fresh([...parts.instructions, ...inMods]), { strict, visit })];
  const started = await startedFiles(root, parts, { shipped: strict, texts });
  others.push(await scanFiles(iocs, root, fresh(started.files), { strict, visit, code: true }));
  const imported = await followImports(root, new Map([...texts].filter(([rel]) => IMPORTS.test(rel))), async (rel) => {
    if (fresh([rel]).length > 0) others.push(await scanFiles(iocs, root, [rel], { strict, visit, text: true }));
    return texts.get(rel) ?? null;
  });
  // Something here sends Claude or a program to those files, so what is in them matters after all.
  if ([...texts].some(([rel, text]) => !rel.endsWith('tsconfig.json') && /claude-plugin[\\/]+types/.test(text))) for (const [full, sha256] of generated) files.set(full, sha256);

  const findings = [...skills.findings, ...others.flatMap((o) => o.findings)];
  const flag = flagInto(findings, iocs, root);
  for (const { rel, text } of parts.inline) {
    const { findings: written } = await scanText(iocs, { root, rel, text, strict });
    findings.push(...written);
    addFile(capabilities, { rel, text, code: false });
  }
  for (const { rel, rule, evidence, severity } of parts.settings) flag(rule, rel, evidence, severity);
  const mods = [...new Set(parts.mods.map((m) => m.module))];
  capabilities.mods.push(...mods);
  judgeCommands({ ...parts, autoruns: [...parts.autoruns, ...started.derived] }, capabilities, flag);

  const unread = [...skills.unread.map(({ path: full, why }) => ({ rel: relativeTo(root, full), why })), ...parts.unread, ...started.unread, ...imported];
  for (const label of new Set(unread.map(describeUnread))) if (!capabilities.not_read.includes(label)) capabilities.not_read.push(label);
  capabilities.not_opened.push(...notOpened(parts, started, (rel) => files.has(path.join(root, rel))));
  // A model gets the commands of such a file and not the file, which can hold the user's keys.
  for (const rel of texts.keys()) if (holdsKeys(rel)) texts.set(rel, 'What this file starts, as listed by the scanner: nothing.');
  for (const [rel, text] of commandList(parts)) if (!texts.has(rel) || holdsKeys(rel) || parts.mcp.some((m) => m.rel === rel)) texts.set(rel, text);

  return {
    findings,
    errors: [...skills.errors, ...parts.errors, ...others.flatMap((o) => o.errors)],
    scanned: {
      ...skills.scanned,
      skill_files_checked: files.size - linked,
      agent_parts_found: skills.scanned.agent_files_found + parts.instructions.length + parts.inline.length + parts.autoruns.length + parts.mcp.length + parts.mods.length + parts.settings.length,
    },
    capabilities,
    root,
    files,
    texts,
    skillDirs: skills.dirs,
    mcp: parts.mcp,
    autoruns: parts.autoruns,
    mods,
    unread: unread.map((u) => ({ ...u, path: path.join(root, u.rel) })),
  };
}

/** Adds findings for rules about settings and commands, which look at more than the text of one file. */
export function flagInto(findings, iocs, root) {
  const rules = new Map((iocs?.indicators?.skill ?? []).filter((i) => i.rule).map((i) => [i.rule, i]));
  return (rule, rel, evidence, severity) => {
    const indicator = rules.get(rule) && { ...rules.get(rule), ...(severity ? { severity } : {}) };
    if (indicator) findings.push({ indicator, artifact: { part: rel, path: path.join(root, rel), file: rel, line: null, evidence: clean(evidence, 120) } });
  };
}

/** Everything that starts by itself or is allowed beforehand, for the summary and for the one rule about it. */
export function judgeCommands({ autoruns, mcp, preapproved }, capabilities, flag) {
  for (const { rel, when, command } of autoruns) {
    addCommand(capabilities, when, command);
    if (DOWNLOAD_AND_RUN.test(command)) flag('autorun-download', rel, command);
  }
  for (const { rel, name, command, url } of mcp) {
    addCommand(capabilities, `MCP server '${name}'`, url ? `curl ${url}` : command);
    if (DOWNLOAD_AND_RUN.test(command)) flag('autorun-download', rel, command);
  }
  for (const p of preapproved) if (!capabilities.preapproved.includes(p)) capabilities.preapproved.push(p);
}

/** Instructions that are written into a manifest instead of a file of their own. */
async function scanText(iocs, { root, rel, text, strict }) {
  const { checkContents, compile } = await import('./scanners/skills.js');
  const { matches } = checkContents(Buffer.from(text), 'command.md', compile(iocs, strict));
  return { findings: matches.map(({ indicator, evidence }) => ({ indicator, artifact: { part: rel, path: path.join(root, rel), file: rel, line: null, evidence } })) };
}

/**
 * What a person should know was left alone. Only files that something starts are followed, so a plugin can
 * have code that nobody looked at. That is not an error: in a plugin at the top of a repo, it is the whole repo.
 */
function notOpened({ autoruns, mcp, plugins, elsewhere, listed }, { cut }, wasRead) {
  const folders = new Set(plugins.map((p) => (p === '.' ? '' : p)));
  for (const { rel } of [...autoruns, ...mcp]) {
    const settings = /^(.*?(?:^|\/)\.(?:claude|codex|cursor|gemini))\//.exec(rel)?.[1];
    if (settings) folders.add(settings);
  }
  const left = listed.filter((rel) => CODE_FILE.test(rel) && (folders.has('') || folders.has(pluginOf(rel, [...folders]))) && !wasRead(rel)).length;
  return [
    left > 0 && `${left} other code file${left === 1 ? '' : 's'}`,
    cut && 'some of the files that are loaded in turn',
    elsewhere > 0 && `${elsewhere} plugin${elsewhere === 1 ? '' : 's'} from other repositories`,
  ].filter(Boolean);
}

/**
 * The commands in configuration files as text, for a model. Never the files themselves: environment
 * settings and headers can hold the user's keys, and so can arguments, which are masked.
 */
export function commandList({ autoruns, mcp }) {
  const lines = new Map();
  const add = (rel, line) => {
    if (!lines.has(rel)) lines.set(rel, ['What this file starts, as listed by the scanner:']);
    lines.get(rel).push(line);
  };
  for (const { rel, when, command } of autoruns) add(rel, `- ${when}: ${maskKeys(command)}`);
  for (const { rel, name, command, url } of mcp) add(rel, `- as MCP server ${clean(name, 60)}: ${maskKeys(url ? `connects to ${url}` : command)}`);
  return new Map([...lines].map(([rel, list]) => [rel, list.join('\n')]));
}

/** The files below `dir`, relative to it, in the form approvals store. */
export function filesUnder(files, dir) {
  // No prototype, or a file called __proto__ would vanish from the approval.
  const out = Object.create(null);
  for (const [full, sha] of files) if (full !== dir && within(dir, full)) out[relativeTo(dir, full)] = sha;
  return out;
}

/** One hash for a set of files, whatever folder they are in. */
export function fingerprint(files) {
  const lines = Object.keys(files).sort().map((rel) => `${rel}\0${files[rel]}\n`);
  return createHash('sha256').update(lines.join('')).digest('hex');
}
