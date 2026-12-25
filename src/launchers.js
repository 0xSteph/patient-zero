import { nestedCommands, shellWords } from './shell-commands.js';

/**
 * Works out which npm or PyPI packages a command downloads and starts, as in `npx -y some-server`.
 * It only reads. Which options take a value matters, because the first word that is neither an option
 * nor the value of one is the package. The lists are from npm 11.21, uv 0.13 and the pnpm documentation.
 */

const list = (text) => new Set(text.trim().split(/\s+/));

const NPM_SWITCHES = list(`all allow-same-version allow-scripts-pending allow-scripts-pin audit bin-links bun bypass-2fa color commit-hooks
  dangerously-allow-all-scripts dd ddd desc description dev dry-run engine-strict force foreground-scripts fund git-tag-version global global-style
  help if-present ignore-existing ignore-scripts ignore-workspace include-attestations include-workspace-root install-links iwr json legacy-bundling
  legacy-peer-deps link local long no offline optional package-lock package-lock-only parseable prefer-dedupe prefer-offline prefer-online
  production progress provenance quiet read-only rebuild-bundle recursive save save-bundle save-dev save-exact save-optional save-peer save-prod
  shell-auto-fallback shell-mode shrinkwrap silent stream strict-allow-scripts strict-peer-deps strict-ssl timing unicode update-notifier
  usage use-stderr aggregate-output verbose version versions workspace-root workspaces workspaces-update ws yes`);
const NPM_VALUES = list(`access allow-build allow-directory allow-file allow-git allow-remote allow-scripts also audit-level auth-type before ca cache cache-dir
  cache-max cache-min cafile call cert child-concurrency cidr config cpu cwd depth dir editor fetch-retries fetch-retry-factor fetch-retry-maxtimeout
  fetch-retry-mintimeout fetch-timeout filter filter-prod git globalconfig heading https-proxy include init-module install-strategy key libc
  local-address location lockfile-dir lockfile-version loglevel logs-dir logs-max maxsockets message min-release-age min-release-age-exclude
  modules-dir network-concurrency node-arg node-gyp node-options noproxy omit only os otp prefix preload proxy reporter replace-registry-host
  resolution-mode save-prefix scope script-shell shell store-dir tag umask user-agent userconfig virtual-store-dir workspace workspace-concurrency`);
const PYTHON_SWITCHES = list(`active all-extras all-groups all-packages compile-bytecode exact fetch-missing-python frozen gui-script help isolated lfs locked
  managed-python module native-tls offline only-dev preview quiet refresh reinstall require-build-hashes script system-certs system-site-packages
  upgrade verbose version`);
const PYTHON_VALUES = list(`allow-insecure-host backend build-constraints cache-dir color config-file config-setting config-settings config-settings-package
  constraints directory env-file exclude-newer exclude-newer-package extra fork-strategy group index-strategy keyring-provider link-mode
  no-binary-package no-build-isolation-package no-build-package no-editable-package no-extra no-group no-sources-package only-group overrides
  package pip-args prerelease prerelease-package preview-features project python python-platform python-preference refresh-package
  reinstall-package resolution torch-backend trusted-host upgrade-group upgrade-package with-editable`);

/** `tool` tells apart what listens to other settings: npx takes a copy the project has, and only `uv run` reads the project's files. */
const NPM = { ecosystem: 'npm', switches: NPM_SWITCHES, values: NPM_VALUES, letters: 'cCLmw', package: /^(?:package|p)$/, server: /^(?:registry|reg)$/ };
const PYTHON = { ecosystem: 'pypi', tool: 'uvx', switches: PYTHON_SWITCHES, values: PYTHON_VALUES, letters: 'bcpCP', package: /^(?:from|spec)$/, also: /^(?:with|w)$/, server: /^(?:index|default-index|index-url|i|extra-index-url|find-links|f)$/, unread: /^with-requirements$/, joined: true };
/** `steps` are the words that have to follow before anything is downloaded. */
const LAUNCHERS = {
  npx: { ...NPM, tool: 'npx' },
  npm: { ...NPM, tool: 'npx', steps: [/^(?:exec?|x)$/], anywhere: true },
  pnpx: { ...NPM, letters: 'CF' },
  pnpm: { ...NPM, letters: 'CF', steps: [/^dlx$/] },
  yarn: { ...NPM, letters: '', steps: [/^dlx$/] },
  bunx: { ...NPM, tool: 'npx', letters: 'cr' },
  bun: { ...NPM, tool: 'npx', letters: 'cr', steps: [/^x$/] },
  deno: { ...NPM, letters: 'c', values: list('cert config env-file host import-map location lock port seed'), switches: list('allow-all cached-only check no-check quiet unstable'), package: /^$/, steps: [/^(?:run|x|serve)$/], script: true },
  uvx: PYTHON,
  uv: { ...PYTHON, steps: [/^tool$/, /^run$/] },
  'uv run': { ...PYTHON, tool: 'uv run', package: /^$/, steps: [/^run$/], script: true },
  pipx: { ...PYTHON, tool: 'pipx', letters: 'p', steps: [/^run$/] },
};

const programName = (w) => (w ?? '').replace(/^.*[\\/]/s, '').replace(/\.(?:exe|cmd|ps1)$/i, '').toLowerCase();
const isLauncher = (w) => Object.hasOwn(LAUNCHERS, programName(w));
const isOption = (w) => w.length > 1 && w.startsWith('-');

/**
 * @param {string[]} words the command and its arguments
 * @returns {Array<{ ecosystem: 'npm'|'pypi', name: string, version: string|null, wanted: string|null, address?: boolean, unclear?: boolean, server?: string|null, tool?: string }>}
 *   `version` when it is exact; `wanted` is what the command says instead, such as a tag or a range.
 *   With `address`, `name` is a repository or web address, which no list can be asked about.
 *   With `unclear`, something is downloaded and `name` is all the command says about it.
 *   `server` is where the command says to get it, and null when that is the public registry
 */
export function launchedPackages(words) {
  const all = words.filter((w) => typeof w === 'string').map(withDefaults).flatMap((w, i) => (i === 0 ? shellWords(w.replace(/\\/g, '/')) : [w]));
  // Windows setups often wrap the launcher: `cmd /c npx ...`
  if (programName(all[0]) === 'cmd' && /^\/c$/i.test(all[1] ?? '')) all.splice(0, 2);
  const name = programName(all[0]);
  if (!isLauncher(name)) return [];
  const found = read(all, LAUNCHERS[name]);
  return found.length === 0 && name === 'uv' ? read(all, LAUNCHERS['uv run']) : found;
}

/** `${NAME:-value}` stands for the value unless something sets NAME, and Claude Code fills it in the same way. */
const withDefaults = (w) => w.replace(/\$\{\w+:-([^{}]*)\}/g, '$1');

function read(words, launcher) {
  const steps = [...(launcher.steps ?? [])];
  const specs = [];
  const also = []; // installed next to it, so it runs too
  const programs = [];
  const unread = [];
  const servers = [];
  let unsure = false; // after an option that is not on the lists: the next word can be its value or the package
  let onlyWords = false;
  let i = 1;
  const value = (inline) => {
    if (inline !== undefined) return inline;
    if (words[i + 1] === undefined || isOption(words[i + 1])) return '';
    return words[(i += 1)];
  };
  const option = (name, inline) => {
    if (launcher.package.test(name)) specs.push(value(inline));
    else if (launcher.also?.test(name)) also.push(...splitSpecs(value(inline)));
    else if (launcher.server.test(name)) servers.push(value(inline));
    else if (launcher.unread?.test(name)) unread.push(`--${name} ${value(inline)}`);
    else if (name.length === 1 ? launcher.letters.includes(name) : launcher.values.has(name)) value(inline);
    else if (name.length === 1 || launcher.switches.has(name) || name.startsWith('no-')) {
      if (inline === undefined && /^(?:true|false|always|auto|never)$/.test(words[i + 1] ?? '')) i += 1;
    } else unsure = inline === undefined;
  };

  for (; i < words.length; i += 1) {
    const word = words[i];
    if (word === '--') onlyWords = true;
    else if (isOption(word) && !onlyWords) {
      unsure = false;
      const [, long, inline] = /^--([^=]+)(?:=(.*))?$/s.exec(word) ?? [];
      if (long) option(long.replace(/^config\./, ''), inline);
      // `-qw name`, `-wname` and `-w=name` are all the same to uv.
      else if (launcher.joined) letters(word, launcher, option);
      else option(...(/^-(.)=(.*)$/s.exec(word)?.slice(1) ?? [word.slice(1)]));
    } else if (steps.length > 0) {
      if (steps[0].test(word)) steps.shift();
      else if (!unsure) return [];
      unsure = false;
    } else {
      programs.push(word);
      if (!unsure) break;
      unsure = false;
    }
  }
  if (steps.length > 0) return [];
  // npm itself also takes its options from behind the program, up to `--`.
  if (launcher.anywhere && !onlyWords) {
    for (i += 1; i < words.length && words[i] !== '--'; i += 1) {
      const [, name, inline] = /^--(package|registry)(?:=(.*))?$/s.exec(words[i]) ?? [];
      if (name) (name === 'package' ? specs : servers).push(value(inline));
    }
  }

  const server = servers.map((s) => serverHost(s, launcher.ecosystem)).find(Boolean) ?? (servers.length > 0 ? null : undefined);
  const from = { ...(server === undefined ? {} : { server }), ...(launcher.tool ? { tool: launcher.tool } : {}) };
  const known = [];
  // With a package named by an option, the first plain word is only a program inside it.
  if (launcher.script) known.push(...programs.map(scriptPackage));
  else if (specs.length === 0) known.push(...programs.map((spec) => packageOf(spec, launcher.ecosystem)).filter((p) => programs.length === 1 || !p?.unclear));
  known.push(...[...specs, ...also].map((spec) => packageOf(spec, launcher.ecosystem)), ...unread.map((name) => unclear(name, launcher.ecosystem)));
  return known.filter(Boolean).map((p) => (p.address || p.unclear ? p : { ...p, ...from }));
}

function letters(word, launcher, option) {
  for (let at = 1; at < word.length; at += 1) {
    const name = word[at];
    const takes = launcher.letters.includes(name) || launcher.also.test(name) || launcher.server.test(name);
    const rest = word.slice(at + 1).replace(/^=/, '');
    if (takes) return option(name, rest === '' ? undefined : rest);
  }
  return undefined;
}

/** At the commas between packages, not at those in "mcp[cli,ws]" or "mcp>=1,<2". */
function splitSpecs(text) {
  const out = [''];
  let depth = 0;
  for (const part of text.split(/([,[\]])/)) {
    if (part === '[') depth += 1;
    if (part === ']') depth -= 1;
    if (part === ',' && depth <= 0) out.push('');
    else if (/^\s*[<>=!~]/.test(part) && out.length > 1 && out.at(-1) === '') out.splice(-2, 2, `${out.at(-2)},${part}`);
    else out[out.length - 1] += part;
  }
  return out.map((s) => s.trim()).filter(Boolean);
}

const unclear = (name, ecosystem) => ({ ecosystem, name, version: null, wanted: null, unclear: true });
const fromAddress = (address, ecosystem) => ({ ecosystem, name: address.replace(/\/\/[^/@]*@/, '//'), version: null, wanted: null, address: true });

/** What `uv run` and `deno run` start is usually a file, but it can be something to download. */
function scriptPackage(word) {
  if (/^npm:/.test(word)) return packageOf(word.replace(/^npm:\/?/, ''), 'npm');
  return /^(?:https?|jsr):/i.test(word) ? fromAddress(word, 'npm') : null;
}

/** Null for something on this machine. */
function packageOf(spec, ecosystem) {
  // `x@npm:real@1.0.0` installs `real` under another name.
  const text = spec.trim().replace(/^(?:(?:@[\w.-]+\/)?[\w.-]+@)?npm:/, '');
  if (text === '' || /^(?:[.~\\/]|[a-z]:[\\/]|file:|(?:\$\{?|%)(?:CLAUDE_\w+|HOME|PWD|USERPROFILE|workspace\w+|extensionPath|__dirname)\b)/i.test(text)) return null;
  if (!text.includes('://') && /\.(?:tgz|tar|tar\.gz|whl)$/i.test(text)) return null;
  if (/:\/\/|^(?:github|gitlab|bitbucket|gist|jsr):|^git@/.test(text) || (ecosystem === 'npm' && /^[\w-][\w.-]*\/[\w.-]+(?:#.*)?$/s.test(text))) return fromAddress(text, ecosystem);
  const m = ecosystem === 'npm' ? /^((?:@[\w.-]+\/)?[\w-][\w.-]*)(?:@(.+))?$/.exec(text) : /^([\w-][\w.-]*)(?:\s*\[[\w\s,.-]*\])?\s*(?:(?:={2,3}|@)\s*([^\s<>=,]+)|([<>=!~].*))?$/.exec(text.split(';')[0].trim());
  if (!m) return unclear(text, ecosystem);
  // "At least this version" means the newest one.
  const asked = ecosystem === 'pypi' && /^>=?\s*[\w.]+$/.test(m[3] ?? '') ? undefined : (m[2] ?? m[3]);
  const exact = /^\d+(?:\.\d+)+[\w.+-]*$/.test(asked ?? '');
  return { ecosystem, name: m[1], version: exact ? asked : null, wanted: exact || !asked || asked === 'latest' ? null : asked };
}

const PUBLIC = { npm: /^registry\.(?:npmjs\.org|yarnpkg\.com)$/, pypi: /^(?:pypi\.org|(?:pypi|files)\.python(?:hosted)?\.org)$/ };

/** Undefined for the public registry. uv also takes "name=https://...". */
export function serverHost(address, ecosystem) {
  const text = address.replace(/^[\w-]+=(?=\w+:)/, '');
  let host = '';
  try {
    host = new URL(text).host;
  } catch {
    // A folder, or a variable.
  }
  if (host === '') host = text.replace(/\/\/[^/@]*@/, '//');
  return host === '' || PUBLIC[ecosystem].test(host) ? undefined : host;
}

/** The same for a command line, where the launcher can be one of several commands or inside `bash -c`. */
function packagesInLine(line) {
  const out = [];
  for (const { commands } of nestedCommands(line.replace(/\\(?=[\w.@-])/g, '/'))) {
    for (const command of commands) {
      const words = command.words.map((w) => w.text).filter(Boolean);
      const at = words.findIndex(isLauncher);
      if (at !== -1) out.push(...launchedPackages(words.slice(at)));
    }
  }
  return out;
}

/** @param {{ words?: string[], line?: string }} command either a program with its arguments or a shell line */
export function packagesOf({ words, line }) {
  if (line !== undefined) return packagesInLine(line);
  const direct = launchedPackages(words);
  if (direct.length > 0) return direct;
  return packagesInLine(words.filter((w) => typeof w === 'string').map((w) => `"${w.replace(/\\/g, '/').replace(/"/g, '\\"')}"`).join(' '));
}
