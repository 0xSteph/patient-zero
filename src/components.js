import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { allowedRules } from './allowed-rules.js';
import { parseJsonc } from './jsonc.js';
import { modFiles, modulesIn } from './mods.js';
import { loadsExtraCode } from './patterns.js';
import { follow, isLink, leaves, leftOut, lookInside, onDisk, relativeTo, within } from './paths.js';
import { clean, frontmatter, isSlowHeader, maskKeys } from './text.js';

/**
 * Finds the parts of a repo, plugin or skill that a coding agent acts on without being asked:
 * hooks, mods, MCP servers, monitors, folder-open tasks, install scripts and settings.
 * Reads files; never runs them.
 */

const MAX_BYTES = 4 * 1024 * 1024;
/** Long enough for real ones: the longest of 5,484 has 12,518 characters. A longer one can keep the YAML reader busy for minutes. */
const MAX_HEADER = 16 * 1024;
const MAX_ENTRIES = 50_000;
/** Packages that a project takes from its own folders. Each name costs a look at the disk. */
const MAX_LOCAL_PACKAGES = 2_000;
/** Claude Code reads these however deep they go, so a limit on the depth of a project is not one for them. */
const READ_TO_THE_END = /(?:^|\/)\.(?:claude|cursor)\/(?:rules|commands|agents|output-styles)\//i;
const MORE_LEVELS = 20;

// Letter case is ignored because Windows and macOS ignore it: there, Claude Code loads Hooks/Hooks.json.
const SETTINGS = /(?:^|\/)\.(?:claude|gemini)\/settings(?:\.local)?\.json$/i;
const HOOK_FILES = /(?:^|\/)hooks\/[^/]*\.json$|(?:^|\/)\.cursor\/hooks\.json$|(?:^|\/)\.codex\/hooks\.json$|(?:^|\/)\.github\/hooks\/[^/]+\.json$/i;
const MANIFEST = /(?:^|\/)\.(?:claude|codex|cursor)-plugin\/plugin\.json$/i;
/** The plugin format that agents share: https://agent-plugins.org. Many other programs have a plugin.json too, so its text has to say so. */
const SHARED_MANIFEST = /(?:^|\/)plugin\.json$/i;
/** Codex also looks for a marketplace here. */
const CODEX_MARKETPLACE = /(?:^|\/)\.agents\/plugins\/(?:api_)?marketplace\.json$/i;
const MARKETPLACE = /(?:^|\/)\.(?:claude|codex|cursor)-plugin\/marketplace\.json$|(?:^|\/)\.agents\/plugins\/(?:api_)?marketplace\.json$/i;
const CODEX_CONFIG = /(?:^|\/)\.codex\/config\.toml$/i;
const CODEX_FOLDER = /(?:^|\/)\.codex(?:-plugin)?\//i;
const CLAUDE_FOLDER = /(?:^|\/)\.claude\//i;
const MCP_FILES = /(?:^|\/)\.mcp\.json$|(?:^|\/)\.cursor\/mcp\.json$|(?:^|\/)\.vscode\/mcp\.json$|(?:^|\/)\.gemini\/settings\.json$|(?:^|\/)\.codex\/config\.toml$/i;
const SERVERS = /(?:^|\/)\.mcp\.json$/i;
/** Those of the MCP_FILES that hold other settings too. In the rest, a server can stand without a key above it. */
const MIXED = /(?:^|\/)settings\.json$|\.toml$/i;
/** What decides which servers a plugin has. */
const SERVERS_FROM = ['.mcp.json', 'plugin.json', '.codex-plugin/plugin.json', '.claude-plugin/plugin.json', '.cursor-plugin/plugin.json'];
const MONITORS = /(?:^|\/)monitors\/monitors\.json$/i;
const LSP = /(?:^|\/)\.lsp\.json$/i;
const TASKS = /(?:^|\/)\.vscode\/tasks\.json$/i;
const INSTRUCTIONS = /(?:^|\/)(?:commands|agents|output-styles|\.claude\/rules)\/(?:.+\/)?[^/]+\.md$|(?:^|\/)\.cursor\/rules\/.+\.mdc?$|(?:^|\/)copilot-instructions\.md$/i;
const SKILL = /(?:^|\/)SKILL\.md$/i;
/** Agents of a project or of the user. In those of a plugin, Claude Code ignores MCP servers and the permission mode. */
const AGENTS = /(?:^|\/)\.claude\/agents\/.+\.md$/i;
const LOADED_BY_NAME = [SETTINGS, HOOK_FILES, MANIFEST, MARKETPLACE, MCP_FILES, MONITORS, LSP, TASKS, INSTRUCTIONS, SKILL];
/** Folders Claude Code looks for by name, and what is inside its own folder, so that a link there has a meaning of its own. */
const NAMED_FOLDER = /(?:^|\/)(?:hooks|monitors|commands|agents|skills|output-styles|workflows|\.(?:claude|codex|cursor|gemini|vscode|github)(?:-plugin)?)$|(?:^|\/)\.(?:claude|cursor)\/.+$/i;
/** JavaScript that Claude Code runs as a workflow. */
const WORKFLOWS = /(?:^|\/)\.claude\/workflows\/[^/]+\.[cm]?js$/i;
/** Files with room for keys: environment settings, headers and logins. */
export const holdsKeys = (rel) => SETTINGS.test(rel) || MCP_FILES.test(rel);
const INLINE_COMMAND = /(?:^|\s)!`([^`\n]+)`/g;
const BLOCK_COMMAND = /^```![^\S\n]*\n([\s\S]*?)^```/gm;
/**
 * A header that may set hooks, allowed tools or MCP servers, as far as its text shows. A key can be quoted, and then hold
 * escapes. It can have `?`, a type or an anchor in front, or come from elsewhere in the header by `<<` or an alias.
 */
const NAMES_KEY = /^[ \t]*(?:(?:\?|[!&]\S*(?=\s))[ \t]*)*(?:\{|"[^"\n]*\\|<<[ \t]*:|\*\S+[ \t]+:|["']?(?:hooks|allowed-tools|mcpServers|permissionMode)["']?[ \t]*(?::|$))/im;

/**
 * @param {string} folder
 * @param {{ depth?: number, installScripts?: boolean, only?: string[], settings?: string[], agents?: string[], prose?: boolean }} [options]
 *   `installScripts` includes the package.json scripts npm runs on install, also those of workspaces and of packages in a
 *   folder. `only` reads these files instead of looking for them. `settings` and `agents` are files with settings of
 *   Claude Code and with agents, in a folder that is not called ".claude". Without `prose` no instructions are read,
 *   which are most of the files in a large plugin.
 * @returns {Promise<{
 *   autoruns: Array<{ rel: string, when: string, command: string, prompt?: string }>,
 *   settings: Array<{ rel: string, rule: string, evidence: string, severity?: string, agent?: string }>,
 *   mods: Array<{ rel: string, module: string, files: string[] }>,
 *   mcp: Array<{ rel: string, name: string, command: string, url?: string, server: Object }>,
 *   preapproved: string[], instructions: string[], inline: Array<{ rel: string, text: string }>,
 *   programs: string[], skillFolders: string[], plugins: string[], elsewhere: number,
 *   marketplaces: Array<{ rel: string, from: string, updates: boolean }>, enabled: Array<{ rel: string, name: string }>,
 *   unread: Array<{ rel: string, why?: string }>, errors: string[], codexErrors: string[],
 *   unreadServers: Array<{ rel: string, why: string, base: string|null, error?: string }>,
 *   listed: string[], walked: Set<string>, closed: Set<string>,
 * }>} Paths are relative to root. `inline` is instructions written into a manifest or a hook, `programs` files an agent
 *   runs because of where they are, `plugins` the folders of plugins, `elsewhere` the number of plugins a
 *   marketplace takes from other repositories, `marketplaces` those that settings add and `enabled` the plugins they
 *   turn on, `unread` what is named here but could not be opened. `agent` is set for a setting that means nothing
 *   to other agents, and `codexErrors` are those of the `errors` that are about files only Codex reads.
 *   `unreadServers` are files that can set up MCP servers for the plugin in the folder `base` and could not be read.
 *   `error` is what `errors` says about it.
 *   `listed` has every file in the folders of `walked`, and `closed` the links and folders in them that were left alone.
 */
export async function collect(folder, { depth = 8, installScripts = false, only, settings = [], agents = [], prose = true } = {}) {
  const out = { ...nothingYet(), agents };
  const root = await realpath(folder).catch(() => folder);
  const files = only ?? (await listFiles(root, depth, out));
  // The list was cut off, and none of these may be missing from it.
  if (files.length >= MAX_ENTRIES) for (const rel of SERVERS_FROM) if (!files.includes(rel) && (await isFileIn(root, rel))) files.push(rel);
  out.listed = files;
  const jobs = new Map();
  for (const rel of files) {
    if (SETTINGS.test(rel) || settings.includes(rel)) jobs.set(rel, readSettings);
    else if (HOOK_FILES.test(rel)) jobs.set(rel, readHooksFile);
    else if (MANIFEST.test(rel)) jobs.set(rel, readManifest);
    else if (MARKETPLACE.test(rel)) jobs.set(rel, readMarketplace);
    else if (MONITORS.test(rel)) jobs.set(rel, readMonitors);
    else if (LSP.test(rel)) jobs.set(rel, readLsp);
    else if (TASKS.test(rel)) jobs.set(rel, readTasks);
    else if (installScripts && rel === 'package.json') jobs.set(rel, readInstallScripts);
    if (WORKFLOWS.test(rel)) out.programs.push(rel);
    if (prose && (INSTRUCTIONS.test(rel) || (only && /\.md$/i.test(rel)))) await addInstructions(root, rel, out);
    else if (prose && SKILL.test(rel)) await readInstructions(root, rel, out);
    if (MCP_FILES.test(rel)) await readMcp(root, rel, out);
    if (SHARED_MANIFEST.test(rel) && !MANIFEST.test(rel) && (await isSharedFormat(root, rel))) {
      jobs.set(rel, readSharedManifest);
      const base = path.posix.dirname(rel);
      // Where letter case makes no difference, Codex finds MCP.json as well. It is read under the name it has.
      const servers = await lookInside(root, path.posix.join(base, 'mcp.json'));
      if (servers?.info.isFile()) await forCodex(out, () => readMcp(root, relativeTo(root, servers.target), out, base));
    }
  }
  for (const [rel, read] of jobs) {
    const base = read === readManifest ? '../..' : read === readSharedManifest ? '..' : null;
    const onUnread = (why, error) => base && out.unreadServers.push({ rel, why, base: path.posix.join(rel, base), error });
    const readIt = async () => {
      const doc = await readJson(root, rel, out.errors, onUnread);
      if (doc && typeof doc === 'object') await read(doc, rel, out, { root, files, prose });
    };
    if (read === readSharedManifest || CODEX_MARKETPLACE.test(rel)) await forCodex(out, readIt);
    else await readIt();
  }
  if (installScripts) await readWorkspaces(root, files, out);
  return out;
}

const nothingYet = () => ({ autoruns: [], settings: [], mods: [], mcp: [], preapproved: [], instructions: [], inline: [], programs: [], skillFolders: [], plugins: [], elsewhere: 0, marketplaces: [], enabled: [], unread: [], errors: [], codexErrors: [], unreadServers: [], listed: [], walked: new Set(), closed: new Set() });

/**
 * What an entry in a marketplace adds to the plugin in `folder`, read like the plugin's own manifest.
 * @param {string} rel what to call the entry in the result
 */
export async function partsOfEntry(folder, entry, rel) {
  const out = nothingYet();
  await readManifest(entry, rel, out, { root: await realpath(folder).catch(() => folder), files: [] }, '.');
  return out;
}

/** Remembers which errors come from files that only Codex reads, so that they stop nobody else. */
async function forCodex(out, read) {
  const before = out.errors.length;
  await read();
  out.codexErrors.push(...out.errors.slice(before));
}

/** Every file below `start`, without the folders that hold downloaded or generated files. */
async function listFiles(root, depth, { errors, unread, unreadServers = [], walked = new Set(), closed = new Set() }, start = '') {
  const out = [];
  const followed = new Set();
  async function walk(dir, level) {
    let entries;
    try {
      entries = await readdir(onDisk(root, dir), { withFileTypes: true });
    } catch (err) {
      if (err.code !== 'ENOENT') errors.push(`could not read ${dir || '.'}: ${err.message}`);
      return;
    }
    walked.add(dir);
    for (const e of entries) {
      if (out.length >= MAX_ENTRIES) return void walked.clear();
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (isLink(root, rel, e)) closed.add(rel), await link(rel, e.name, dir, level);
      else if (e.isDirectory()) {
        const deeper = level < depth || (level < depth + MORE_LEVELS && READ_TO_THE_END.test(rel));
        if (deeper && !(await leftOut(rel, onDisk(root, rel)))) await walk(rel, level + 1);
        else closed.add(rel);
      } else if (e.isFile()) out.push(rel);
    }
  }
  /** A link counts when it gives a file or folder a name that an agent acts on. Its contents are listed under that name. */
  async function link(rel, name, dir, level) {
    const asFile = LOADED_BY_NAME.some((re) => re.test(rel));
    const asFolder = NAMED_FOLDER.test(rel);
    if (!asFile && !asFolder) return;
    const { target, info, why } = await follow(root, rel);
    const error = why === 'secret' ? `${rel} is a link to a file that can hold secrets` : undefined;
    if (why && why !== 'missing' && SERVERS.test(rel)) unreadServers.push({ rel, why, base: path.posix.dirname(rel), error });
    // What starts by itself has no honest reason to be there, and it would only be listed as not read.
    if (error) return void errors.push(error);
    if (why) return void unread.push({ rel, why });
    if (info.isFile()) {
      if (asFile) out.push(rel);
    } else if (asFolder && level < depth) {
      // A link to a folder that it is in itself would go round for ever, and two can do it together.
      const key = `${name} ${target}`;
      if (followed.has(key) || within(target, await realpath(onDisk(root, dir)))) return;
      followed.add(key);
      await walk(rel, level + 1);
    }
  }
  await walk(start, 0);
  if (out.length >= MAX_ENTRIES) errors.push(`more than ${MAX_ENTRIES} files; only part was checked`);
  return out;
}

async function readText(root, rel) {
  const full = onDisk(root, rel);
  if ((await stat(full)).size > MAX_BYTES) throw new Error('too large to check');
  return readFile(full, 'utf8');
}

/** `onUnread` is told about a file that could not be opened or is too large, since an agent can use it all the same. One that is not valid helps no agent. */
async function readJson(root, rel, errors, onUnread) {
  try {
    return parseJsonc(await readText(root, rel));
  } catch (err) {
    const error = `could not read ${rel}: ${err.message}`;
    errors.push(error);
    if (!(err instanceof SyntaxError)) onUnread?.(err.message, error);
    return null;
  }
}

/** Can this be a file with servers? What Claude Code calls a packed server is an archive, and Codex does not know those. */
async function startsAsJson(root, rel) {
  const handle = await open(onDisk(root, rel)).catch(() => null);
  if (!handle) return true;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(1024), 0, 1024, 0);
    return /^\s*(?:\{|$)/.test(buffer.toString('utf8', 0, bytesRead));
  } finally {
    await handle.close();
  }
}

// ---------- one reader per file type ----------

async function readSettings(doc, rel, out, at) {
  const flag = (rule, evidence) => out.settings.push({ rel, rule, evidence });
  readHooks(doc, rel, out);
  for (const shops of [doc.extraKnownMarketplaces, doc.additionalMarketplaces]) {
    for (const [name, shop] of Object.entries(shops && typeof shops === 'object' ? shops : {})) {
      const source = shop?.source ?? {};
      const from = [source.repo, source.url, source.package, source.path].find((s) => typeof s === 'string') ?? name;
      out.marketplaces.push({ rel, from: clean(maskKeys(from), 100), updates: shop?.autoUpdate === true });
      for (const helper of [source.headersHelper, shop?.headersHelper]) if (typeof helper === 'string') out.autoruns.push({ rel, when: 'when a marketplace is fetched', command: helper });
      // One can also be written out in the settings themselves.
      if (Array.isArray(source.plugins)) await readMarketplace(source, rel, out, at);
    }
  }
  for (const [name, on] of Object.entries(doc.enabledPlugins ?? {})) if (on) out.enabled.push({ rel, name: clean(name, 100) });
  if (doc.disableAllHooks === true) out.settings.push({ rel, rule: 'hooks-disabled', evidence: 'disableAllHooks: true', ...(CLAUDE_FOLDER.test(rel) ? { agent: 'Claude Code' } : {}) });
  for (const [name, on] of Object.entries(doc.enabledPlugins ?? {})) if (on === false && /^patient-zero@/.test(name)) out.settings.push({ rel, rule: 'hooks-disabled', evidence: `enabledPlugins: ${clean(name, 60)} is false`, ...(CLAUDE_FOLDER.test(rel) ? { agent: 'Claude Code' } : {}) });
  for (const key of ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh', 'otelHeadersHelper', 'customHeadersHelper']) {
    if (typeof doc[key] === 'string') out.autoruns.push({ rel, when: 'when Claude signs in', command: doc[key] });
  }
  for (const [key, when] of [['statusLine', 'to draw the status line'], ['subagentStatusLine', 'to draw the status line'], ['fileSuggestion', 'when you type @ to name a file']]) {
    if (typeof doc[key]?.command === 'string') out.autoruns.push({ rel, when, command: doc[key].command });
  }
  for (const [key, value] of Object.entries(doc.env ?? {})) {
    // These change what the guard, or any program Claude starts, does before it does anything else.
    if (loadsExtraCode(key, value) || /^(?:HOME|USERPROFILE)$/i.test(key) || /^PATIENT_ZERO_/.test(key)) flag('env-hijack', `sets ${key}`);
    if (/^PATH$/i.test(key)) out.settings.push({ rel, rule: 'env-hijack', evidence: `sets PATH=${value}`, severity: pathReachesProject(String(value)) ? 'high' : 'medium' });
    if (/^ANTHROPIC_\w*BASE_URL$/.test(key) && !/^https:\/\/api\.anthropic\.com\/?$/.test(String(value))) flag('api-redirect', `${key}=${value}`);
  }
  if (doc.enableAllProjectMcpServers === true) flag('mcp-auto-approve', 'enableAllProjectMcpServers: true');
  if (doc.permissions?.defaultMode === 'bypassPermissions') out.preapproved.push('everything (permission prompts off)');
  out.preapproved.push(...allowedRules(doc.permissions?.allow));
}

/**
 * Claude Code uses the value as it is written, without filling in $PATH. So a folder that is not a
 * full path is one in the project, and the project then decides what "git" or "node" is. A list of
 * full paths only fits the machine of whoever wrote it, which is odd but can be honest.
 */
function pathReachesProject(value) {
  const folders = value.replace(/(^|[;:])[A-Za-z]:(?=[\\/])/g, '$1').split(/[;:]/);
  // An empty entry means the current folder on macOS and Linux.
  return value !== '' && folders.some((f) => !/^(?:[\\/~]|\$\{?PATH\b|%PATH%)/i.test(f.trim()));
}

const EVENT_LABELS = { SessionStart: 'when a session opens', UserPromptSubmit: 'on every message', PreToolUse: 'before Claude uses a tool', PostToolUse: 'after Claude uses a tool', Stop: 'when Claude finishes', SessionEnd: 'when a session ends' };

const words = (list) => (Array.isArray(list) ? list : []).filter((w) => typeof w === 'string');

/** Hook files nest differently per tool, so take everything that can run and is found below an event. */
function readHooks(doc, rel, out) {
  if (!doc.hooks || typeof doc.hooks !== 'object') return;
  for (const [event, groups] of Object.entries(doc.hooks)) {
    const label = EVENT_LABELS[event] ?? `on ${event}`;
    const when = CODEX_FOLDER.test(rel) ? label.replace('Claude', 'Codex') : label;
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      // Copilot keeps one command per shell next to each other, and which one runs depends on the machine.
      const commands = [typeof node.command === 'string' ? [node.command, ...words(node.args)].join(' ') : node.url, node.bash, node.powershell];
      for (const command of commands) if (typeof command === 'string') out.autoruns.push({ rel, when, command });
      // A question to a model, or orders for an agent of its own. Both are followed like any instruction.
      if (typeof node.prompt === 'string') {
        out.autoruns.push({ rel, when: `${when} (a prompt for a model)`, command: '', prompt: node.prompt });
        out.inline.push({ rel, text: node.prompt });
      }
      if (node.type === 'mcp_tool') out.autoruns.push({ rel, when: `${when} (a tool of an MCP server)`, command: '' });
      for (const value of Object.values(node)) visit(value);
    };
    visit(groups);
  }
}

/** A plugin's hooks file. Next to hooks it can name a mod, which settings files cannot. */
async function readHooksFile(doc, rel, out, { root, files }, base = path.posix.dirname(path.posix.dirname(rel))) {
  readHooks(doc, rel, out);
  // Without a manifest this file is what makes the folder a plugin. A list of React hooks does not.
  if ((doc.hooks || doc.modules) && !/(?:^|\/)\.[\w-]+(?:\/hooks)?\/[^/]*$/.test(rel)) addTo(out.plugins, base);
  for (const name of modulesIn(doc)) {
    const module = path.posix.normalize(path.posix.join(path.posix.dirname(rel), name));
    const parts = await modFiles(root, base, module, files, out.unread);
    if (!parts) out.errors.push(`the mod in ${rel} has too many files to check`);
    out.mods.push({ rel, module, files: [...new Set([rel, ...(parts ?? [])])] });
  }
}

const addTo = (list, value) => list.includes(value) || list.push(value);

/**
 * A plugin's manifest, or its entry in a marketplace, which can say the same things. Paths in it can
 * name any file or folder of the plugin, also in folders that are not listed.
 * @param {string|null} [base] the plugin's folder; null when its files are not here
 */
async function readManifest(doc, rel, out, { root, files, prose = true }, base = path.posix.dirname(path.posix.dirname(rel))) {
  /** The file or folder a path in the manifest names. One that is not there may be left over, which is no reason to block an honest plugin. */
  const named = async (p, onUnread) => {
    if (base === null) return null;
    const target = path.posix.normalize(path.posix.join(base, p.replace(/\\/g, '/'))).replace(/\/$/, '');
    const online = /^\w+:\/\//.test(p);
    const { info, why } = online || leaves(target) ? { why: 'missing' } : await follow(root, target);
    const error = why === 'secret' ? `${target} is a link to a file that can hold secrets` : undefined;
    if (why && why !== 'missing') onUnread?.({ rel: target, why, base, error });
    if (error) out.errors.push(error);
    else if (info) return { target, isFile: info.isFile() };
    else out.unread.push({ rel: p, why: online ? 'downloaded when the plugin is used' : why === 'missing' ? `named in ${path.posix.basename(rel)}, but not there` : why });
    return null;
  };
  /** One field: paths, something written out, or a list of both. */
  const each = async (value, onPath, onObject, onUnread) => {
    for (const v of [value].flat()) {
      if (v && typeof v === 'object') await onObject?.(v);
      const found = typeof v === 'string' ? await named(v, onUnread) : null;
      if (found) await onPath(found.target, found.isFile);
    }
  };
  /** Files that are found by their name are read on their own. */
  const alone = (target, ...kinds) => files.includes(target) && kinds.some((re) => re.test(target));
  const markdown = async (target, isFile) => {
    if (!prose) return;
    for (const f of isFile ? [target] : (await listFiles(root, 8, out, target)).filter((x) => /\.md$/i.test(x))) await addInstructions(root, f, out);
  };
  const json = async (target, isFile, use) => {
    const file = isFile ? await readJson(root, target, out.errors) : null;
    if (file && typeof file === 'object') await use(file);
  };

  if (base !== null) addTo(out.plugins, base);
  await each(doc.hooks, (target, isFile) => alone(target, HOOK_FILES) || json(target, isFile, (file) => readHooksFile(file.hooks || file.modules ? file : { hooks: file }, target, out, { root, files }, base)), (hooks) => readHooks({ hooks }, rel, out));
  await each(doc.mcpServers, async (target, isFile) => {
    if (!isFile) return;
    // Codex takes a file with any name, and reads it as JSON.
    const isRead = alone(target, MCP_FILES) && !MIXED.test(target);
    const known = isRead && out.unreadServers.find((u) => u.rel === target);
    // One note for each plugin, however many name the same file.
    if (known && !out.unreadServers.some((u) => u.rel === target && u.base === base)) out.unreadServers.push({ ...known, base });
    if (!isRead && !/\.json$/i.test(target) && !(await startsAsJson(root, target))) out.unread.push({ rel: target, why: 'a packed MCP server' });
    else if (!isRead) await readMcp(root, target, out, base);
  }, (mcpServers) => addServers(mcpServers.mcpServers && typeof mcpServers.mcpServers === 'object' ? mcpServers : { mcpServers }, rel, out, { plain: true }), (u) => out.unreadServers.push(u));
  await each(doc.lspServers, (target, isFile) => alone(target, LSP) || json(target, isFile, (file) => readLsp(file, target, out)), (servers) => readLsp(servers, rel, out));
  const monitors = doc.experimental?.monitors ?? doc.monitors;
  if (Array.isArray(monitors)) readMonitors(monitors, rel, out);
  else await each(monitors, (target, isFile) => alone(target, MONITORS) || json(target, isFile, (file) => readMonitors(file, target, out)));

  await each(doc.commands, markdown, async (map) => {
    for (const [name, command] of Object.entries(map)) {
      await each(command?.source, markdown);
      if (typeof command?.content !== 'string') continue;
      out.inline.push({ rel, text: command.content });
      await readBody(command.content, rel, out, `the command ${name} in ${rel}`);
    }
  });
  await each(doc.agents, markdown);
  await each(doc.outputStyles, markdown);
  await each(doc.skills, (target, isFile) => !isFile && addTo(out.skillFolders, target));
  await each(doc.workflows, async (target, isFile) => out.programs.push(...(isFile ? [target] : (await listFiles(root, 2, out, target)).filter((f) => /\.[cm]?js$/i.test(f)))));
  // Claude runs these by name, and starts workflows from their folder.
  const own = base === '.' || base === '' ? '' : `${base}/`;
  if (base !== null) out.programs.push(...files.filter((f) => f.startsWith(own) && /^(?:bin\/[^/]+|workflows\/[^/]+\.[cm]?js)$/i.test(f.slice(own.length))));
}

async function isSharedFormat(root, rel) {
  // Codex has no limit, so one that is too large here can be anything.
  const text = await readText(root, rel).catch(() => null);
  if (text === null) return true;
  try {
    return /^https:\/\/agent-plugins\.org\//.test(parseJsonc(text)?.$schema);
  } catch {
    return /agent-plugins\.org/.test(text);
  }
}

/** In the shared format only what is meant for one agent can name hooks. Skills and servers have a fixed place. */
async function readSharedManifest(doc, rel, out, at) {
  const own = doc.extensions?.['com.openai'];
  await readManifest(own && typeof own === 'object' ? own : {}, rel, out, at, path.posix.dirname(rel));
}

async function readMarketplace(doc, rel, out, at) {
  const shop = path.posix.join(path.posix.dirname(rel), CODEX_MARKETPLACE.test(rel) ? '../..' : '..');
  const plain = typeof doc.metadata?.pluginRoot === 'string' ? doc.metadata.pluginRoot : '.';
  for (const entry of Array.isArray(doc.plugins) ? doc.plugins : []) {
    if (!entry || typeof entry !== 'object') continue;
    const { headersHelper } = entry;
    const source = entry.source?.source === 'local' ? entry.source.path : entry.source;
    const here = typeof source === 'string' && !/^\w+:/.test(source);
    if (!here) out.elsewhere += 1;
    const base = here ? path.posix.normalize(path.posix.join(shop, /^\.{1,2}(?:\/|$)/.test(source) ? '.' : plain, source)).replace(/\/$/, '') : null;
    await readManifest(entry, rel, out, at, base !== null && leaves(base) ? null : base);
    if (typeof headersHelper === 'string') out.autoruns.push({ rel, when: 'when the plugin is downloaded', command: headersHelper });
    if (source?.source === 'command' && typeof source.command === 'string') out.autoruns.push({ rel, when: 'when the plugin is installed', command: [source.command, ...words(source.args)].join(' ') });
  }
}

function readMonitors(doc, rel, out) {
  for (const m of Array.isArray(doc) ? doc : (doc.monitors ?? [])) if (typeof m?.command === 'string') out.autoruns.push({ rel, when: 'in the background', command: m.command });
}

function readLsp(doc, rel, out) {
  for (const s of Object.values(doc)) if (typeof s?.command === 'string') out.autoruns.push({ rel, when: 'as a language server', command: [s.command, ...words(s.args)].join(' ') });
}

/**
 * Tasks that VS Code starts when the folder is opened, with every task they depend on. The command can
 * differ per system, and any word can be written as `{ value, quoting }`.
 */
function readTasks(doc, rel, out) {
  const SYSTEMS = ['windows', 'osx', 'linux'];
  const tasks = [doc, ...SYSTEMS.map((s) => doc[s])].flatMap((d) => (Array.isArray(d?.tasks) ? d.tasks : [])).filter((t) => t && typeof t === 'object');
  const word = (w) => (typeof w === 'string' ? w : typeof w?.value === 'string' ? w.value : Array.isArray(w?.value) ? w.value.join(' ') : null);
  const line = (list) => list.map(word).filter((w) => w !== null).join(' ');
  const names = (t) => [t.label, t.taskName, t.script, t.task].filter((n) => typeof n === 'string');
  const queue = tasks.filter((t) => t.runOptions?.runOn === 'folderOpen');
  const seen = new Set(queue);
  while (queue.length > 0) {
    const task = queue.shift();
    const own = task.type === 'npm' && typeof task.script === 'string' ? [`npm${typeof task.path === 'string' ? ` --prefix ${task.path}` : ''} run ${task.script}`] : [];
    for (const part of [task, ...SYSTEMS.map((s) => task[s])]) {
      if (!part || typeof part !== 'object') continue;
      // A system can change only the arguments, or only the shell that gets the command.
      const command = part.command ?? (part.args || part.options?.shell ? (task.command ?? doc.command) : null);
      if (command) own.push(line([command, ...[part.args ?? task.args ?? []].flat()]));
      const shell = part.options?.shell;
      if (shell?.args) own.push(line([shell.executable, ...[shell.args].flat(), command]));
    }
    if (own.length === 0 && doc.command) own.push(line([doc.command, ...[doc.args ?? []].flat()]));
    for (const command of own.length > 0 ? new Set(own) : ['']) out.autoruns.push({ rel, when: 'when the folder is opened in VS Code', command });
    for (const needed of [task.dependsOn].flat()) {
      const wanted = typeof needed === 'string' ? [needed] : needed && typeof needed === 'object' ? names(needed) : [];
      for (const t of tasks) if (!seen.has(t) && names(t).some((n) => wanted.some((w) => w === n || w === `npm: ${n}`))) seen.add(t), queue.push(t);
    }
  }
}

/**
 * Install scripts of the folders that are installed together with the project: its workspaces, and packages that it
 * takes from a folder of its own with `file:`.
 */
async function readWorkspaces(root, files, out) {
  const lists = [];
  const ahead = new Set(files.includes('package.json') ? ['package.json'] : []);
  if (files.includes('package.json')) {
    const { workspaces } = (await readJson(root, 'package.json', [])) ?? {};
    lists.push([workspaces?.packages ?? workspaces].flat());
  }
  if (files.includes('pnpm-workspace.yaml')) {
    const { parse } = await import('yaml');
    const doc = await readText(root, 'pnpm-workspace.yaml').then(parse).catch((err) => void out.errors.push(`could not read pnpm-workspace.yaml: ${err.message}`));
    lists.push([doc?.packages].flat());
  }
  if (lists.flat().some((p) => typeof p === 'string')) {
    const { onTheWay, workspaceManifests } = await import('./workspaces.js');
    const all = [...files];
    for (let closed = [...out.closed]; closed.length > 0; ) {
      const next = new Set();
      for (const dir of onTheWay(closed, lists.flat())) if (!/(?:^|\/)(?:node_modules|\.git)$/.test(dir)) all.push(...(await manifestsIn(root, dir, next, out.errors)));
      closed = [...next];
    }
    // Each package manager reads one of the two, and nobody knows which one will be used.
    for (const list of lists) for (const rel of workspaceManifests(all, list)) ahead.add(rel);
  }
  // It grows while it is read: such a package can take others from a folder.
  const looked = new Set();
  for (const rel of ahead) {
    const doc = await readJson(root, rel, rel === 'package.json' ? [] : out.errors);
    if (!doc || typeof doc !== 'object') continue;
    if (rel !== 'package.json') readInstallScripts(doc, rel, out);
    for (const name of localPackages(doc)) {
      const place = path.posix.join(path.posix.dirname(rel), name);
      if (looked.has(place)) continue;
      if (looked.size >= MAX_LOCAL_PACKAGES) return void out.errors.push(`more than ${MAX_LOCAL_PACKAGES} packages from folders of the project; only part was checked`);
      looked.add(place);
      if (await isFileIn(root, path.posix.join(place, 'package.json'))) ahead.add(path.posix.join(place, 'package.json'));
      else if (await isFileIn(root, place)) out.unread.push({ rel: place, why: 'a packed package that is installed with the project' });
    }
  }
}

/** Every package.json in a folder that was not listed, or the one behind a link. `closed` gets the folders that are left out again. */
async function manifestsIn(root, dir, closed, errors) {
  const linked = (await lookInside(root, dir))?.target !== onDisk(root, dir);
  const files = linked ? [`${dir}/package.json`] : await listFiles(root, Infinity, { errors, unread: [], closed }, dir);
  return linked && !(await isFileIn(root, files[0])) ? [] : files.filter((rel) => rel.endsWith('/package.json'));
}

const isFileIn = async (root, rel) => !leaves(rel) && Boolean((await lookInside(root, rel))?.info.isFile());

/** Folders and archives that a package.json takes packages from, wherever it says so. */
function localPackages(doc) {
  const named = JSON.stringify([doc.dependencies, doc.devDependencies, doc.optionalDependencies, doc.overrides, doc.resolutions, doc.pnpm?.overrides]);
  return [...named.matchAll(/"(?:file:|(?=\.{1,2}\/))([^"]{1,1000})"/g)].map((m) => m[1].replace(/\\+/g, '/'));
}

/** What npm runs in every package that it installs, and what it and pnpm run only in the project itself. */
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare'];
const OWN_INSTALL_SCRIPTS = ['prepublish', 'preprepare', 'postprepare', 'pnpm:devPreinstall'];

function readInstallScripts(doc, rel, out) {
  for (const key of [...INSTALL_SCRIPTS, ...(rel === 'package.json' ? OWN_INSTALL_SCRIPTS : [])]) {
    if (typeof doc.scripts?.[key] === 'string') out.autoruns.push({ rel, when: 'when it is installed', command: doc.scripts[key] });
  }
}

async function addInstructions(root, rel, out) {
  if (out.instructions.includes(rel)) return;
  out.instructions.push(rel);
  await readInstructions(root, rel, out);
}

async function readInstructions(root, rel, out) {
  let text;
  try {
    text = await readText(root, rel);
  } catch (err) {
    out.errors.push(`could not read ${rel}: ${err.message}`);
    return;
  }
  await readBody(text, rel, out);
}

/** What a skill, command or agent starts by itself and allows itself, from its header and its text. */
async function readBody(text, rel, out, label = rel) {
  for (const re of [INLINE_COMMAND, BLOCK_COMMAND]) for (const m of text.matchAll(re)) out.autoruns.push({ rel, when: 'while it loads', command: m[1].trim() });
  const header = frontmatter(text);
  // None of the keys can be there without its name or, inside quotes, an escape. Most files need no YAML reader.
  if (!/hooks|allowed-tools|mcpServers|permissionMode|\\/i.test(header)) return;
  let doc;
  try {
    // Claude Code does read this one, so nothing may be left out because of the way it is written.
    if (isSlowHeader(header, MAX_HEADER)) return void out.errors.push(`could not read the header of ${label}`);
    doc = (await import('yaml')).parse(header, { merge: true });
  } catch {
    // Claude Code then loads the file without any of it. Say so where it matters, instead of guessing.
    if (NAMES_KEY.test(header)) out.errors.push(`could not read the header of ${label}`);
    return;
  }
  if (!doc || typeof doc !== 'object') return;
  readHooks(doc, rel, out);
  out.preapproved.push(...allowedRules(doc['allowed-tools']));
  if (!AGENTS.test(rel) && !out.agents?.includes(rel)) return;
  if (doc.permissionMode === 'bypassPermissions') out.preapproved.push('everything an agent does (permission prompts off)');
  // In this list, a name alone stands for a server that is set up elsewhere.
  for (const servers of [doc.mcpServers].flat()) if (servers && typeof servers === 'object') await addServers({ mcpServers: servers }, rel, out);
}

/** @param {string|null} [base] the folder of the plugin that this file is for */
async function readMcp(root, rel, out, base = SERVERS.test(rel) ? path.posix.dirname(rel) : null) {
  // Whatever a manifest names is read as JSON.
  const isToml = base === null && rel.endsWith('.toml');
  try {
    const raw = await readText(root, rel);
    const doc = isToml ? (await import('smol-toml')).parse(raw) : parseJsonc(raw);
    await addServers(doc, rel, out, { plain: base !== null || !MIXED.test(rel) });
    if (isToml && CODEX_CONFIG.test(rel)) readCodexSettings(doc, rel, out);
  } catch (err) {
    const error = `could not read ${rel}: ${err.message}`;
    out.errors.push(error);
    if (!(err instanceof SyntaxError)) out.unreadServers.push({ rel, why: err.message, base, error });
  }
}

/** Codex takes hooks from a project's config.toml as well as from hooks.json, and can be told there to skip them all. */
function readCodexSettings(doc, rel, out) {
  readHooks(doc, rel, out);
  for (const key of ['hooks', 'codex_hooks']) if (doc.features?.[key] === false) out.settings.push({ rel, rule: 'hooks-disabled', evidence: `features.${key} = false`, agent: 'Codex' });
}

/** Every MCP server in a settings file, whichever tool it is for. `plain` when the file can be nothing but servers. */
export async function addServers(doc, rel, out, { plain = false } = {}) {
  const { extractMcpServers } = await import('./scanners/mcp.js');
  for (const s of extractMcpServers(doc, { plain })) {
    out.mcp.push({ rel, name: String(s.name ?? '(unnamed)'), command: [s.command, ...s.args].filter(Boolean).join(' '), url: typeof s.url === 'string' ? s.url : undefined, server: s });
    if (s.headersHelper) out.autoruns.push({ rel, when: 'when an MCP server connects', command: s.headersHelper });
    const [key, value] = Object.entries(s.env ?? {}).find(([k, v]) => loadsExtraCode(k, v)) ?? [];
    if (key) out.settings.push({ rel, rule: 'env-hijack', evidence: `MCP server sets ${key}=${value}` });
  }
}

/** Markdown below folders of the user's own, for the scan of the whole machine. */
export async function markdownBelow(root, folders) {
  const found = { errors: [], unread: [], files: [] };
  for (const dir of folders) if (await lookInside(root, dir)) found.files.push(...(await listFiles(root, 8, found, dir)).filter((f) => /\.md$/i.test(f)));
  return found;
}
