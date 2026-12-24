import { clean } from './text.js';

/**
 * States what a skill, plugin or repo can do. These are facts for a person to weigh, not
 * accusations, so nothing here decides whether something is malicious.
 */

const LANGUAGES = { js: 'Node', mjs: 'Node', cjs: 'Node', jsx: 'Node', ts: 'Node', mts: 'Node', cts: 'Node', tsx: 'Node', py: 'Python', sh: 'shell', bash: 'shell', zsh: 'shell', ps1: 'PowerShell', psm1: 'PowerShell', bat: 'Windows batch', cmd: 'Windows batch', vbs: 'VBScript', rb: 'Ruby', pl: 'Perl', php: 'PHP', lua: 'Lua' };

const SECRETS = [
  ['your SSH keys', /[~/\\.]ssh[/\\](?!config\b|known_hosts\b)|\bid_(?:rsa|ed25519|ecdsa)\b/],
  ['your AWS keys', /\.aws[/\\]credentials|\bAWS_SECRET_ACCESS_KEY\b/],
  ['your cloud credentials', /\.config[/\\]gcloud|application_default_credentials|\.azure[/\\]|\.kube[/\\]config/],
  ['your npm or PyPI token', /\bNPM_TOKEN\b|_authToken|\.pypirc\b/],
  ['your GitHub credentials', /\.git-credentials|gh[/\\]hosts\.yml|\bGH_TOKEN\b|\bGITHUB_TOKEN\b/],
  ['your AI tool logins', /\.claude[/\\]\.credentials|\.claude\.json\b|\.codex[/\\]auth\.json/],
  ['saved browser passwords or cookies', /Login Data\b|cookies\.sqlite|logins\.json|User Data[/\\]Default/],
  ['crypto wallets', /\bwallet\.dat\b|Exodus[/\\]|nkbihfbeogaeaoehlefnkodbefgpgknn|\.config[/\\]solana/],
  ['.env files', /(?:^|[\s"'`(/\\=])\.env(?:\.local|\.production)?(?=$|[\s"'`),;:/\\])/m],
];
const ALL_ENV = /\bdict\(\s*os\.environ|\bos\.environ\.(?:items|copy)\s*\(|JSON\.stringify\(\s*process\.env\s*[,)]|Object\.(?:entries|keys|assign)\([^)\n]*\bprocess\.env\s*\)|\bprintenv\s*(?:$|[|>])|(?:^|[;&|]\s*)env\s*(?:\||>|$)|Get-ChildItem\s+env:/im;

const NETWORK = /\bfetch\s*\(|\baxios\b|\brequests\.(?:get|post|put|request|Session)|\burllib|\bhttp\.client\b|\bhttpx\b|\baiohttp\b|\bhttps?\.(?:get|request)\s*\(|\bcurl\b|\bwget\b|Invoke-(?:WebRequest|RestMethod)|\b(?:iwr|irm)\s|\bWebSocket\b|\bsocket\.(?:socket|connect|create_connection)|\bnet\.connect|XMLHttpRequest|Net\.WebClient/i;
const URLS = /\b(?:https?|wss?):\/\/([a-z0-9][a-z0-9.-]*[a-z0-9])(?::\d+)?(?=[/\s"'`)<>\],;?#]|$)/gi;
const NOT_A_DESTINATION = /^(?:localhost|127\.|0\.0\.0\.0|www\.w3\.org$|schemas\.|json-?schema\.|json\.schemastore\.org$|purl\.org$|www\.apache\.org$|spdx\.org$|opensource\.org$|creativecommons\.org$)/i;
const COMMENT = /^\s*(?:#(?!!)|\/\/|\*|\/\*|<!--|REM\b|;)/i;
// In prose, a link is just a link. An instruction to send or fetch something is a destination.
const PROSE_NETWORK = /\b(?:curl|wget|iwr|irm|Invoke-(?:WebRequest|RestMethod)|post|upload|send|fetch|download|submit|webhook)\b/i;
const PROSE_READ = /\b(?:read|cat|open|load|copy|collect|upload|send|include|print|get|type|Get-Content)\b/i;
const OPENS_FILE = /\b(?:open|read\w*|load\w*|dotenv|cat|source|cp|scp|tar|zip|curl|config|Get-Content)\b/i;
const NEGATED = /\b(?:never|not|don't|avoid|without|exclude[sd]?|ignore[sd]?|gitignore\w*)\b/i;

const REGISTRY = /\b(?:npm|pnpm|yarn)\s+config\s+set\s+(?:\S*:)?registry\b|^\s*(?:echo\s+)?["']?(?:@[\w-]+:)?registry\s*=|\bnpmRegistryServer\b|\b(?:extra-)?index-url\b|\b(?:PIP|UV)_(?:EXTRA_)?INDEX(?:_URL)?\b|\bGOPROXY\s*=|\bnpm_config_registry\b/im;
const HOME_REGISTRY = /https?:\/\/(?:registry\.npmjs\.org|registry\.yarnpkg\.com|pypi\.org|proxy\.golang\.org)\b/i;
const INSTALLS = /\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add)\s+(?!-)[@\w]|\bnpx\s+(?:-y\s+|--yes\s+)?[@\w]|\bpip3?\s+install\s+(?!-r)|\buvx\s+\w|\bcargo\s+install\b|\bgo\s+install\b|\bbrew\s+install\b/i;

/** Downloads code and hands it straight to an interpreter, or decodes it into one. */
export const DOWNLOAD_AND_RUN = new RegExp(
  [
    String.raw`\b(?:curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|;&]*\|\s*(?:sudo\s+(?:-\w+\s+)*)?(?:(?:ba|z|da)?sh|iex|Invoke-Expression|node|bun|python3?)\b`,
    String.raw`\b(?:ba|z|da)?sh\b[^\n|;&]{0,20}(?:<\(|\$\()\s*(?:curl|wget)\b`,
    String.raw`\beval\s+["']?\$\(\s*(?:curl|wget)\b`,
    String.raw`\b(?:iex|Invoke-Expression)\b[^\n]{0,80}(?:DownloadString|\biwr\b|\birm\b|Invoke-WebRequest|Invoke-RestMethod)`,
    String.raw`\bbase64\s+(?:-d|-D|--decode)\b[^\n|]*\|\s*(?:ba|z|da)?sh\b`,
    String.raw`\b(?:powershell|pwsh)(?:\.exe)?\b[^\n|;]*\s-e(?:nc|ncodedcommand)?\s+[A-Za-z0-9+/=]{40,}`,
  ].join('|'),
  'i',
);

export function emptyCapabilities() {
  return { scripts: {}, starts: [], reads: [], contacts: [], runs_downloads: false, redirects_packages: [], installs_packages: false, preapproved: [], not_read: [] };
}

/**
 * Add what one file can do.
 * @param {ReturnType<typeof emptyCapabilities>} cap
 * @param {{ rel: string, text: string|null, code: boolean }} file `text: null` means it could not be read
 */
export function addFile(cap, { rel, text, code }) {
  if (text === null) return void push(cap.not_read, rel);
  // A bundled dependency's docs say nothing about this skill.
  if (!code && /(?:^|\/)node_modules\//.test(rel)) return;
  if (code && !/\.json$/i.test(rel)) {
    const language = LANGUAGES[/\.(\w+)$/.exec(rel)?.[1]?.toLowerCase()] ?? 'shell';
    cap.scripts[language] = (cap.scripts[language] ?? 0) + 1;
  }
  addText(cap, text, code);
}

/** Add what a command that starts by itself can do. */
export function addCommand(cap, when, command) {
  push(cap.starts, when);
  addText(cap, command, true);
}

function addText(cap, text, code) {
  const lines = text.split('\n').filter((l) => !(code && COMMENT.test(l)));
  const body = lines.join('\n');
  if (DOWNLOAD_AND_RUN.test(body)) cap.runs_downloads = true;
  if (INSTALLS.test(body)) cap.installs_packages = true;
  if (code && ALL_ENV.test(body)) push(cap.reads, 'all your environment variables');

  const networked = code && NETWORK.test(body);
  for (const line of lines) {
    const negated = NEGATED.test(line);
    if (code ? networked : PROSE_NETWORK.test(line) && !negated) {
      for (const [, host] of line.matchAll(URLS)) if (!NOT_A_DESTINATION.test(host)) push(cap.contacts, host.toLowerCase());
    }
    if (!negated && (code || PROSE_READ.test(line))) {
      // Scripts mention .env in messages and .gitignore entries, so look for something that opens it.
      for (const [label, re] of SECRETS) if (re.test(line) && (label !== '.env files' || !code || OPENS_FILE.test(line))) push(cap.reads, label);
    }
    if (REGISTRY.test(line) && !HOME_REGISTRY.test(line)) push(cap.redirects_packages, [...line.matchAll(URLS)][0]?.[1]?.toLowerCase() ?? 'another address');
  }
}

const push = (list, value) => {
  if (!list.includes(value)) list.push(value);
};

/** Combinations worth stopping at, even when no single part is unusual. */
export function warnings(cap) {
  const out = [];
  if (cap.reads.length > 0 && (cap.contacts.length > 0 || cap.runs_downloads)) out.push('It can read credentials and also reach the internet.');
  if (cap.runs_downloads) out.push('It downloads code and runs it straight away.');
  if (cap.redirects_packages.length > 0) out.push('It changes where your packages are downloaded from.');
  if (cap.not_read.some((f) => /\.(?:pyc|exe|dll|so|dylib|node|wasm|scr|msi|jar)$/i.test(f))) out.push('It contains compiled code that cannot be read.');
  return out;
}

const list = (values, max = 4) => values.slice(0, max).map((v) => clean(v, 60)).join(', ') + (values.length > max ? ` and ${values.length - max} more` : '');

/** The summary as plain lines. Built only from facts we extracted, never from the skill's own wording. */
export function describe(cap) {
  const scripts = Object.values(cap.scripts).reduce((a, b) => a + b, 0);
  const rows = [
    ['Runs', scripts > 0 && `${scripts} script${scripts === 1 ? '' : 's'} (${Object.keys(cap.scripts).join(', ')})`],
    ['Starts', cap.starts.length > 0 && `by itself: ${list(cap.starts)}`],
    ['Reads', cap.reads.length > 0 && list(cap.reads, 6)],
    ['Contacts', cap.contacts.length > 0 && list(cap.contacts, 6)],
    ['Downloads', cap.runs_downloads && 'code and runs it'],
    ['Installs', cap.installs_packages && 'extra packages'],
    ['Redirects', cap.redirects_packages.length > 0 && `package downloads to ${list(cap.redirects_packages)}`],
    ['Pre-approved', cap.preapproved.length > 0 && list(cap.preapproved)],
    ['Not read', cap.not_read.length > 0 && `${cap.not_read.length} file${cap.not_read.length === 1 ? '' : 's'} (${list(cap.not_read, 3)})`],
  ].filter(([, v]) => v);
  if (rows.length === 0) rows.push(['Contains', 'instructions only']);
  return [...rows.map(([k, v]) => `${k.padEnd(13)}${v}`), ...warnings(cap).map((w) => `Warning: ${w}`)];
}

/** What a changed skill can do now that it could not do when it was approved. */
export function newAbilities(before, now) {
  const added = (key) => now[key].filter((v) => !(before[key] ?? []).includes(v));
  const count = (cap) => Object.values(cap.scripts ?? {}).reduce((a, b) => a + b, 0);
  const more = count(now) - count(before);
  return [
    more > 0 && `has ${more} more script${more === 1 ? '' : 's'}`,
    added('starts').length > 0 && `starts by itself: ${list(added('starts'))}`,
    added('reads').length > 0 && `reads ${list(added('reads'))}`,
    added('contacts').length > 0 && `contacts ${list(added('contacts'))}`,
    now.runs_downloads && !before.runs_downloads && 'downloads code and runs it',
    now.installs_packages && !before.installs_packages && 'installs extra packages',
    added('redirects_packages').length > 0 && `redirects package downloads to ${list(added('redirects_packages'))}`,
    added('preapproved').length > 0 && `pre-approves ${list(added('preapproved'))}`,
    added('not_read').length > 0 && `has files that could not be read (${list(added('not_read'), 3)})`,
  ].filter(Boolean);
}
