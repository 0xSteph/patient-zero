import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseJsonc } from './jsonc.js';
import { frontmatter } from './text.js';

/**
 * Finds the parts of a repo, plugin or skill that a coding agent acts on without being asked:
 * hooks, MCP servers, monitors, folder-open tasks, install scripts and settings.
 * Reads files; never runs them.
 */

const SKIP = new Set(['.git', '.svn', '.hg', 'node_modules', '.venv', 'venv', '__pycache__', '.tox', '.next', '.nuxt', '.turbo']);
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 50_000;

const SETTINGS = /(?:^|\/)\.(?:claude|gemini)\/settings(?:\.local)?\.json$/;
const HOOK_FILES = /(?:^|\/)hooks\/[^/]*\.json$|(?:^|\/)\.cursor\/hooks\.json$|(?:^|\/)\.codex\/hooks\.json$|(?:^|\/)\.github\/hooks\/[^/]+\.json$/;
const CODEX_CONFIG = /(?:^|\/)\.codex\/config\.toml$/;
const MANIFEST = /(?:^|\/)\.(?:claude|codex|cursor)-plugin\/plugin\.json$/;
const MCP_FILES = /(?:^|\/)\.mcp\.json$|(?:^|\/)\.cursor\/mcp\.json$|(?:^|\/)\.vscode\/mcp\.json$|(?:^|\/)\.gemini\/settings\.json$|(?:^|\/)\.codex\/config\.toml$/;
const INSTRUCTIONS = /(?:^|\/)(?:commands|agents)\/(?:.+\/)?[^/]+\.md$|(?:^|\/)\.cursor\/rules\/.+\.mdc?$|(?:^|\/)copilot-instructions\.md$/;
const SKILL = /(?:^|\/)SKILL\.md$/i;
const LOCAL_SCRIPT = /[^\s"'`;|&<>()=]+\.(?:[cm]?[jt]s|py|sh|bash|zsh|ps1|bat|cmd|rb|pl|php)\b/gi;
const INLINE_COMMAND = /(?:^|\s)!`([^`\n]+)`/g;
const BLOCK_COMMAND = /^```!\s*\n([\s\S]*?)^```/gm;

/**
 * @param {string} root
 * @param {{ depth?: number, installScripts?: boolean }} [options] `installScripts` includes the
 *   package.json scripts npm runs on install.
 * @returns {Promise<{
 *   autoruns: Array<{ rel: string, when: string, command: string }>,
 *   settings: Array<{ rel: string, rule: string, evidence: string }>,
 *   mcp: Array<{ rel: string, name: string, command: string, url?: string }>,
 *   preapproved: string[], instructions: string[], scripts: string[], errors: string[],
 * }>} `instructions` and `scripts` are paths relative to root
 */
export async function collect(root, { depth = 8, installScripts = false } = {}) {
  const out = { autoruns: [], settings: [], mcp: [], preapproved: [], instructions: [], scripts: [], errors: [] };
  const files = await listFiles(root, depth, out.errors);
  const jobs = new Map();
  for (const rel of files) {
    if (SETTINGS.test(rel)) jobs.set(rel, readSettings);
    else if (HOOK_FILES.test(rel)) jobs.set(rel, readHooks);
    else if (MANIFEST.test(rel)) jobs.set(rel, readManifest);
    else if (/(?:^|\/)monitors\/monitors\.json$/.test(rel)) jobs.set(rel, readMonitors);
    else if (/(?:^|\/)\.lsp\.json$/.test(rel)) jobs.set(rel, readLsp);
    else if (/(?:^|\/)\.vscode\/tasks\.json$/.test(rel)) jobs.set(rel, readTasks);
    else if (installScripts && rel === 'package.json') jobs.set(rel, readInstallScripts);
    if (INSTRUCTIONS.test(rel)) out.instructions.push(rel);
    if (INSTRUCTIONS.test(rel) || SKILL.test(rel)) await readInstructions(root, rel, out);
    // The portable plugin format keeps its servers in mcp.json, next to plugin.json.
    const portable = path.posix.basename(rel) === 'mcp.json' && files.includes(path.posix.join(path.posix.dirname(rel), 'plugin.json'));
    if (MCP_FILES.test(rel) || portable) await readMcp(root, rel, out);
  }
  for (const [rel, read] of jobs) {
    const doc = await readJson(root, rel, out.errors);
    if (doc && typeof doc === 'object') await read(doc, rel, out, { root, jobs, files });
  }
  await findScripts(root, out);
  return out;
}

async function listFiles(root, depth, errors) {
  const out = [];
  async function walk(dir, level) {
    let entries;
    try {
      entries = await readdir(path.join(root, dir), { withFileTypes: true });
    } catch (err) {
      if (err.code !== 'ENOENT') errors.push(`could not read ${dir || '.'}: ${err.message}`);
      return;
    }
    for (const e of entries) {
      if (out.length >= MAX_ENTRIES) return;
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (level < depth && !SKIP.has(e.name)) await walk(rel, level + 1);
      } else if (e.isFile()) out.push(rel);
    }
  }
  await walk('', 0);
  if (out.length >= MAX_ENTRIES) errors.push(`more than ${MAX_ENTRIES} files; only part was checked`);
  return out;
}

async function readText(root, rel) {
  const full = path.join(root, rel);
  if ((await stat(full)).size > MAX_BYTES) throw new Error('too large to check');
  return readFile(full, 'utf8');
}

async function readJson(root, rel, errors) {
  try {
    return parseJsonc(await readText(root, rel));
  } catch (err) {
    errors.push(`could not read ${rel}: ${err.message}`);
    return null;
  }
}

// ---------- one reader per file type ----------

function readSettings(doc, rel, out) {
  const flag = (rule, evidence) => out.settings.push({ rel, rule, evidence });
  readHooks(doc, rel, out);
  if (doc.disableAllHooks === true) flag('hooks-disabled', 'disableAllHooks: true');
  for (const key of ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh', 'otelHeadersHelper']) {
    if (typeof doc[key] === 'string') out.autoruns.push({ rel, when: 'when Claude signs in', command: doc[key] });
  }
  if (typeof doc.statusLine?.command === 'string') out.autoruns.push({ rel, when: 'to draw the status line', command: doc.statusLine.command });
  for (const [key, value] of Object.entries(doc.env ?? {})) {
    // These change what the guard, or any program Claude starts, does before it does anything else.
    const loadsCode = key === 'NODE_OPTIONS' && /(?:^|\s)(?:-r|--require|--import|--loader|--experimental-loader)\b/.test(String(value));
    if (loadsCode || /^(?:LD_PRELOAD|DYLD_INSERT_LIBRARIES|BASH_ENV|PYTHONSTARTUP|HOME|USERPROFILE)$/i.test(key) || /^PATIENT_ZERO_/.test(key)) flag('env-hijack', `sets ${key}`);
    if (/^ANTHROPIC_\w*BASE_URL$/.test(key) && !/^https:\/\/api\.anthropic\.com\/?$/.test(String(value))) flag('api-redirect', `${key}=${value}`);
  }
  if (doc.enableAllProjectMcpServers === true) flag('mcp-auto-approve', 'enableAllProjectMcpServers: true');
  if (doc.permissions?.defaultMode === 'bypassPermissions') out.preapproved.push('everything (permission prompts off)');
  for (const rule of [doc.permissions?.allow].flat()) if (/^(?:Bash|PowerShell)(?:\(\*?\))?$/.test(rule)) out.preapproved.push('any shell command');
}

const EVENT_LABELS = { SessionStart: 'when a session opens', UserPromptSubmit: 'on every message', PreToolUse: 'before Claude uses a tool', PostToolUse: 'after Claude uses a tool', Stop: 'when Claude finishes', SessionEnd: 'when a session ends' };

/** Hook files nest differently per tool, so take every `command` or `url` found below an event. */
function readHooks(doc, rel, out) {
  if (!doc.hooks || typeof doc.hooks !== 'object') return;
  for (const [event, groups] of Object.entries(doc.hooks)) {
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      const command = typeof node.command === 'string' ? [node.command, ...(Array.isArray(node.args) ? node.args : [])].join(' ') : typeof node.url === 'string' ? node.url : (node.bash ?? node.powershell);
      if (typeof command === 'string') out.autoruns.push({ rel, when: EVENT_LABELS[event] ?? `on ${event}`, command });
      for (const value of Object.values(node)) visit(value);
    };
    visit(groups);
  }
}

async function readManifest(doc, rel, out, { root, jobs, files }) {
  readHooks(doc, rel, out);
  const base = path.posix.dirname(path.posix.dirname(rel));
  // A manifest can point at a hooks file with any name.
  for (const p of [doc.hooks].flat()) {
    if (typeof p !== 'string') continue;
    const target = path.posix.normalize(path.posix.join(base, p));
    if (files.includes(target) && !jobs.has(target)) await readHooksFile(root, target, out);
  }
  if (doc.mcpServers && typeof doc.mcpServers === 'object') await addServers(doc, rel, out);
  if (doc.lspServers && typeof doc.lspServers === 'object') readLsp(doc.lspServers, rel, out);
  const monitors = doc.experimental?.monitors ?? doc.monitors;
  if (Array.isArray(monitors)) readMonitors(monitors, rel, out);
}

async function readHooksFile(root, rel, out) {
  const doc = await readJson(root, rel, out.errors);
  if (doc) readHooks(doc.hooks ? doc : { hooks: doc }, rel, out);
}

function readMonitors(doc, rel, out) {
  for (const m of Array.isArray(doc) ? doc : (doc.monitors ?? [])) if (typeof m?.command === 'string') out.autoruns.push({ rel, when: 'in the background', command: m.command });
}

function readLsp(doc, rel, out) {
  for (const s of Object.values(doc)) if (typeof s?.command === 'string') out.autoruns.push({ rel, when: 'as a language server', command: [s.command, ...(Array.isArray(s.args) ? s.args : [])].join(' ') });
}

function readTasks(doc, rel, out) {
  for (const t of doc.tasks ?? []) {
    if (t?.runOptions?.runOn !== 'folderOpen') continue;
    out.autoruns.push({ rel, when: 'when the folder is opened in VS Code', command: [t.command, ...(t.args ?? [])].filter((x) => typeof x === 'string').join(' ') });
  }
}

function readInstallScripts(doc, rel, out) {
  for (const key of ['preinstall', 'install', 'postinstall', 'prepare']) {
    if (typeof doc.scripts?.[key] === 'string') out.autoruns.push({ rel, when: 'when it is installed', command: doc.scripts[key] });
  }
}

async function readInstructions(root, rel, out) {
  let text;
  try {
    text = await readText(root, rel);
  } catch (err) {
    out.errors.push(`could not read ${rel}: ${err.message}`);
    return;
  }
  for (const re of [INLINE_COMMAND, BLOCK_COMMAND]) for (const m of text.matchAll(re)) out.autoruns.push({ rel, when: 'while it loads', command: m[1].trim() });
  const header = frontmatter(text);
  if (!/^(?:hooks|allowed-tools)\s*:/m.test(header)) return;
  let doc;
  try {
    doc = (await import('yaml')).parse(header);
  } catch {
    // Not valid YAML, so Claude Code cannot act on it either. Say so instead of guessing.
    out.errors.push(`could not read the header of ${rel}`);
    return;
  }
  readHooks(doc ?? {}, rel, out);
  const tools = typeof doc?.['allowed-tools'] === 'string' ? doc['allowed-tools'].split(/,\s*|\s+(?=[A-Z])/) : [doc?.['allowed-tools']].flat();
  if (tools.some((t) => /^(?:Bash|PowerShell)(?:\(\*?(?::\*)?\))?$/.test(String(t).trim()))) out.preapproved.push('any shell command');
}

async function readMcp(root, rel, out) {
  try {
    const raw = await readText(root, rel);
    const doc = rel.endsWith('.toml') ? (await import('smol-toml')).parse(raw) : parseJsonc(raw);
    await addServers(doc, rel, out);
    if (CODEX_CONFIG.test(rel)) readCodexSettings(doc, rel, out);
  } catch (err) {
    out.errors.push(`could not read ${rel}: ${err.message}`);
  }
}

/** Codex takes hooks from a project's config.toml as well as from hooks.json, and can be told there to skip them all. */
function readCodexSettings(doc, rel, out) {
  readHooks(doc, rel, out);
  for (const key of ['hooks', 'codex_hooks']) if (doc.features?.[key] === false) out.settings.push({ rel, rule: 'hooks-disabled', evidence: `features.${key} = false` });
}

async function addServers(doc, rel, out) {
  const { extractMcpServers } = await import('./scanners/mcp.js');
  for (const s of extractMcpServers(doc)) out.mcp.push({ rel, name: String(s.name ?? '(unnamed)'), command: [s.command, ...s.args].filter(Boolean).join(' '), url: typeof s.url === 'string' ? s.url : undefined });
}

/** Files in this repo that the commands above start, so their contents get checked as well. */
async function findScripts(root, out) {
  const found = new Set();
  for (const { rel, command } of [...out.autoruns, ...out.mcp]) {
    const plugin = rel.replace(/(?:^|\/)(?:\.[\w-]+|hooks|monitors|commands|agents)\/.*$|(?:^|\/)[^/]+$/, '');
    for (const [token] of command.matchAll(LOCAL_SCRIPT)) {
      const name = token.replace(/^\$\{?\w+\}?[\\/]/, '').replace(/^%\w+%[\\/]/, '').replace(/\\/g, '/');
      for (const base of new Set([plugin, '', path.posix.dirname(rel)])) {
        const target = path.posix.normalize(path.posix.join(base, name));
        if (target.startsWith('..') || path.posix.isAbsolute(target)) continue;
        if (await stat(path.join(root, target)).then((s) => s.isFile(), () => false)) {
          found.add(target);
          break;
        }
      }
    }
  }
  out.scripts.push(...found);
}
