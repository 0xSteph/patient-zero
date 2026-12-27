import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { otherClaudeDir } from '../claude-dir.js';
import { parseJsonc } from '../jsonc.js';

/** MCP config locations: per-user for each tool, then per-project under `root`. */
export function defaultConfigPaths({ home = homedir(), root, env = process.env } = {}) {
  const appSupport = path.join(home, 'Library/Application Support');
  const appData = env.APPDATA ?? path.join(home, 'AppData/Roaming');
  const configRoots = [appSupport, path.join(home, '.config'), appData];
  const cline = 'User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json';
  return [
    ...configRoots.flatMap((dir) => [
      path.join(dir, 'Claude/claude_desktop_config.json'),
      path.join(dir, 'cline/mcp_settings.json'),
      path.join(dir, 'Code', cline),
      path.join(dir, 'Cursor', cline),
      path.join(dir, 'Code/User/mcp.json'),
    ]),
    path.join(home, '.claude.json'),
    path.join(home, '.claude/mcp.json'),
    path.join(home, '.claude/settings.json'),
    ...(otherClaudeDir(home) ? ['.claude.json', 'mcp.json', 'settings.json'].map((p) => path.join(otherClaudeDir(home), p)) : []),
    path.join(home, '.cursor/mcp.json'),
    path.join(home, '.codeium/windsurf/mcp_config.json'),
    path.join(home, '.codex/config.toml'),
    path.join(home, '.gemini/settings.json'),
    ...(root ? ['.mcp.json', '.cursor/mcp.json', '.vscode/mcp.json', '.codex/config.toml'].map((p) => path.join(root, p)) : []),
  ];
}

/**
 * Scan AI-agent MCP server configurations for malicious or risky entries.
 *
 * @param {Object} iocs
 * @param {{ configPaths?: string[], root?: string }} [options]
 * @returns {Promise<{ findings: Array, scanned: Object, errors: string[], servers: Array<{ config: string, server: Object }> }>}
 */
export async function scan(iocs, options = {}) {
  const paths = new Set((options.configPaths ?? defaultConfigPaths({ root: options.root })).map((p) => path.resolve(p)));
  const match = serverMatcher(iocs);
  const servers = [];
  const errors = [];
  let configsFound = 0;
  let configsParsed = 0;

  for (const filePath of paths) {
    let raw;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch {
      continue; // file doesn't exist: normal
    }
    configsFound += 1;

    try {
      const found = extractMcpServers(filePath.endsWith('.toml') ? (await import('smol-toml')).parse(raw) : parseJsonc(raw), { plain: path.basename(filePath) === '.mcp.json' });
      servers.push(...found.map((server) => ({ config: filePath, server })));
      configsParsed += 1;
    } catch (err) {
      errors.push(`failed to parse ${filePath}: ${err.message}`);
    }
  }

  return { findings: servers.flatMap(({ config, server }) => match(server, config)), scanned: { configs_found: configsFound, configs_parsed: configsParsed }, errors, servers };
}

/** @returns {(server: Object, config: string) => Array} the findings for one server from `config` */
export function serverMatcher(iocs) {
  const matchers = (iocs?.indicators?.mcp ?? []).map(compile);
  return (server, config) =>
    matchers.flatMap(({ indicator, match }) => {
      const reasons = match(server);
      return reasons.length > 0 ? [{ indicator, artifact: { config, server: server.name ?? '(unnamed)', url: server.url ?? null, reasons } }] : [];
    });
}

function compile(indicator) {
  const lower = (key) => new Set((indicator[key] ?? []).map((s) => s.toLowerCase()));
  const names = lower('mcp_server_names');
  const urls = lower('mcp_server_urls');
  const envNames = new Set(indicator.mcp_env_names ?? []);
  const urlPatterns = (indicator.mcp_server_url_patterns ?? []).map((p) => new RegExp(p, 'i'));
  const contentPatterns = (indicator.config_content_patterns ?? []).map((p) => new RegExp(p));

  return {
    indicator,
    match({ name, command, args, url, env }) {
      const reasons = [];
      if (name && names.has(name.toLowerCase())) reasons.push(`server name "${name}"`);
      if (url && urls.has(url.toLowerCase())) reasons.push(`server url "${url}"`);
      if (url && urlPatterns.some((re) => re.test(url))) reasons.push(`server url "${url}"`);
      // Report the variable's name only. Its value is the secret.
      for (const key of Object.keys(env ?? {})) if (envNames.has(key)) reasons.push(`passes ${key}`);
      const joined = [name, command, ...(args ?? []), url].filter(Boolean).join(' ');
      for (const re of contentPatterns) if (re.test(joined)) reasons.push(`content matches /${re.source}/`);
      return reasons;
    },
  };
}

/**
 * Flatten every known config shape into a list of servers:
 *   { mcpServers: {name: {...}} | [...] }     Claude, Cursor, Cline, Windsurf, Gemini
 *   { projects: { <dir>: { mcpServers } } }   Claude Code per-project servers in ~/.claude.json
 *   { servers: {...} }, { mcp: { servers } }  VS Code, older Cursor
 *   [mcp_servers.<name>]                      Codex config.toml
 *   { <name>: {...} }                         a plugin's own file, only with `plain`: in other settings that can be anything
 */
export function extractMcpServers(doc, { plain: bare = false } = {}) {
  if (!doc || typeof doc !== 'object') return [];
  const groups = [
    doc.mcpServers,
    doc.mcp_servers,
    doc.servers,
    doc.mcp?.servers,
    ...Object.values(doc.projects ?? {}).map((p) => p?.mcpServers),
    ...(bare ? [Object.fromEntries(Object.entries(doc).filter(([, s]) => isServer(s)))] : []),
  ];
  return groups.flatMap((group) => {
    if (!group || typeof group !== 'object') return [];
    const entries = Array.isArray(group) ? group.map((s) => [s?.name, s]) : Object.entries(group);
    return entries
      .filter(([, s]) => s && typeof s === 'object')
      .map(([name, s]) => ({
        name: text(name),
        command: Array.isArray(s.command) ? s.command.map(plain).join(' ') : plain(s.command),
        args: Array.isArray(s.args) ? s.args.map(plain) : [],
        url: text(s.url ?? s.serverUrl ?? s.httpUrl),
        env: values(passedOn(s), s.env),
        headers: values(s.http_headers, s.headers),
        headersHelper: [s.headersHelper, s.http_headers_helper].find((h) => typeof h === 'string'),
        type: s.type,
        cwd: typeof s.cwd === 'string' ? s.cwd : undefined,
      }));
  });
}

const isServer = (s) => typeof s?.command === 'string' || typeof s?.url === 'string';

/**
 * Settings can hold anything where a text belongs. Some objects cannot be turned into text at all,
 * and an error over one odd server would hide what was found in the others.
 */
function plain(value) {
  if (value === null || typeof value !== 'object') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return '[unreadable]';
  }
}

const text = (value) => (value === undefined || value === null ? undefined : String(plain(value)));
const values = (...maps) => {
  const known = maps.filter((map) => map && typeof map === 'object');
  return known.length > 0 ? Object.fromEntries(known.flatMap((map) => Object.entries(map).map(([k, v]) => [k, plain(v)]))) : undefined;
};

/** Codex can name variables of yours that a server is given, or that are sent to it. Only the names are known here. */
function passedOn({ env_vars: vars, env_http_headers: headers, bearer_token_env_var: token }) {
  const names = [...(Array.isArray(vars) ? vars.map((v) => v?.name ?? v) : []), ...(headers && typeof headers === 'object' ? Object.values(headers) : []), token].filter((n) => typeof n === 'string');
  return names.length > 0 ? Object.fromEntries(names.map((n) => [n, '(from your environment)'])) : undefined;
}
