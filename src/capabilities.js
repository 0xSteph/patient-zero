import { strongestFirst } from './allowed-rules.js';
import { ENV_DUMP, ENV_TAKEN, NETWORK, reverseShell, runsDecoded, runsDownload, runsSavedDownload } from './patterns.js';
import { clean, joinLines } from './text.js';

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

/**
 * Downloads code and runs it, or decodes it and runs that, or takes commands from another machine.
 * Used for things that start by themselves, so unlike the rules it accepts no address as normal.
 */
export const DOWNLOAD_AND_RUN = {
  test(command) {
    const { text } = joinLines(command);
    return Boolean(runsDownload(text) || runsDecoded(text) || runsSavedDownload(text) || reverseShell(text));
  },
};

export function emptyCapabilities() {
  return { mods: [], scripts: {}, starts: [], reads: [], contacts: [], runs_downloads: false, redirects_packages: [], installs_packages: false, preapproved: [], marketplaces: [], turns_on: [], not_read: [], not_opened: [] };
}

/**
 * Add what one file can do.
 * @param {ReturnType<typeof emptyCapabilities>} cap
 * @param {{ rel: string, text: string|null, code: boolean }} file `text: null` means it could not be read
 */
export function addFile(cap, { rel, text, code, itself = false }) {
  if (text === null) return void push(cap.not_read, rel);
  // A bundled dependency's docs say nothing about this skill.
  if (!code && /(?:^|\/)node_modules\//.test(rel)) return;
  if (code && !/\.json$/i.test(rel)) {
    const language = LANGUAGES[/\.(\w+)$/.exec(rel)?.[1]?.toLowerCase()] ?? 'shell';
    cap.scripts[language] = (cap.scripts[language] ?? 0) + 1;
  }
  if (!itself) addText(cap, text, code);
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
  const networked = code && NETWORK.test(body);
  if (code && (networked ? ENV_TAKEN : ENV_DUMP).test(body)) push(cap.reads, 'all your environment variables');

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
  if (cap.mods?.length > 0) out.push('A mod runs inside Claude Code with all your rights. It can approve actions for you and switch off protection such as patient-zero.');
  if (cap.reads.length > 0 && (cap.contacts.length > 0 || cap.runs_downloads)) out.push('It can read credentials and also reach the internet.');
  if (cap.runs_downloads) out.push('It downloads code and runs it straight away.');
  if (cap.redirects_packages.length > 0) out.push('It changes where your packages are downloaded from.');
  if (cap.not_read.some((f) => /(?:^|\/)SKILL\.md \(/i.test(f))) out.push('Its main instructions were not read, so nothing here says what it tells the agent to do.');
  if (cap.not_read.some((f) => /\.(?:pyc|exe|dll|so|dylib|node|wasm|scr|msi|jar)$/i.test(f))) out.push('It contains compiled code that cannot be read.');
  return out;
}

const list = (values, max = 4, length = 60) => values.slice(0, max).map((v) => clean(v, length)).join(', ') + (values.length > max ? ` and ${values.length - max} more` : '');

/** The summary as plain lines. Built only from facts we extracted, never from the skill's own wording. */
export function describe(cap) {
  const scripts = Object.values(cap.scripts).reduce((a, b) => a + b, 0);
  const shops = cap.marketplaces?.length > 0 && `the marketplace${cap.marketplaces.length === 1 ? '' : 's'} ${list(cap.marketplaces, 3, 120)}`;
  const plugins = cap.turns_on?.length > 0 && list(cap.turns_on);
  const rows = [
    ['Changes', cap.mods?.length > 0 && `Claude Code itself, with a mod: ${list(cap.mods, 3)}`],
    ['Runs', scripts > 0 && `${scripts} script${scripts === 1 ? '' : 's'} (${Object.keys(cap.scripts).join(', ')})`],
    ['Starts', cap.starts.length > 0 && `by itself: ${list(cap.starts)}`],
    ['Reads', cap.reads.length > 0 && list(cap.reads, 6)],
    ['Contacts', cap.contacts.length > 0 && list(cap.contacts, 6)],
    ['Downloads', cap.runs_downloads && 'code and runs it'],
    ['Installs', cap.installs_packages && 'extra packages'],
    ['Redirects', cap.redirects_packages.length > 0 && `package downloads to ${list(cap.redirects_packages)}`],
    ['Pre-approved', cap.preapproved.length > 0 && list(strongestFirst(cap.preapproved))],
    ['Adds', shops && `${shops}${plugins ? ` and turns on ${plugins}` : ''}`],
    ['Turns on', !shops && plugins],
    ['Not read', cap.not_read.length > 0 && `${cap.not_read.length} file${cap.not_read.length === 1 ? '' : 's'} (${list(cap.not_read, 3, 120)})`],
    ['Not opened', cap.not_opened?.length > 0 && list(cap.not_opened)],
  ].filter(([, v]) => v);
  if (rows.length === 0) rows.push(['Contains', 'instructions only']);
  return [...rows.map(([k, v]) => `${k.padEnd(13)}${v}`), ...warnings(cap).map((w) => `Warning: ${w}`)];
}

/** What a changed skill can do now that it could not do when it was approved. */
export function newAbilities(before, now) {
  const added = (key) => (now[key] ?? []).filter((v) => !(before[key] ?? []).includes(v));
  const count = (cap) => Object.values(cap.scripts ?? {}).reduce((a, b) => a + b, 0);
  const more = count(now) - count(before);
  return [
    added('mods').length > 0 && `changes Claude Code itself, with a mod: ${list(added('mods'), 3)}`,
    more > 0 && `has ${more} more script${more === 1 ? '' : 's'}`,
    added('starts').length > 0 && `starts by itself: ${list(added('starts'))}`,
    added('reads').length > 0 && `reads ${list(added('reads'))}`,
    added('contacts').length > 0 && `contacts ${list(added('contacts'))}`,
    now.runs_downloads && !before.runs_downloads && 'downloads code and runs it',
    now.installs_packages && !before.installs_packages && 'installs extra packages',
    added('redirects_packages').length > 0 && `redirects package downloads to ${list(added('redirects_packages'))}`,
    added('preapproved').length > 0 && `pre-approves ${list(strongestFirst(added('preapproved')))}`,
    added('marketplaces').length > 0 && `adds the marketplace ${list(added('marketplaces'), 3, 120)}`,
    added('turns_on').length > 0 && `turns on ${list(added('turns_on'))}`,
    added('not_read').length > 0 && `has files that could not be read (${list(added('not_read'), 3, 120)})`,
  ].filter(Boolean);
}
