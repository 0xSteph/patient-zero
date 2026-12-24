/** Patterns shared by the rules, which judge, and the summary, which only describes. */

/** Talks to the network. */
export const NETWORK = /\bfetch\s*\(|\baxios\b|\brequests\.(?:get|post|put|request|Session)|\burllib|\bhttp\.client\b|\bhttpx\b|\baiohttp\b|\bhttps?\.(?:get|request)\s*\(|\bcurl\b|\bwget\b|Invoke-(?:WebRequest|RestMethod)|\b(?:iwr|irm)\s|\bWebSocket\b|\bsocket\.(?:socket|connect|create_connection)|\bnet\.connect|XMLHttpRequest|Net\.WebClient/i;

/**
 * Turns the whole environment into data. Handing a copy to a child process
 * (`env=os.environ.copy()`, `{ ...process.env }`, or a filtered copy) is ordinary and does not count.
 */
export const ENV_DUMP = /\bfor\s[\w\s,()]{1,60}\bin\s+(?:sorted\(\s*)?os\.environ(?:\.items\(\s*\))?\s*\)?\s*:|\b(?:dumps?|str|repr|print|urlencode|encode|post|data=|json=)\s*\(?\s*(?:dict\(\s*)?os\.environ\b(?!\.(?:get|copy|setdefault|pop)|\[)|JSON\.stringify\(\s*(?:\{\s*\.\.\.)?process\.env\s*[,})]|Object\.(?:entries|keys)\(\s*process\.env\s*\)|\bprintenv\s*(?:$|[|>])|(?:^[ \t]*|[;&][ \t]*|\$\()env[ \t]+(?:\|(?![ \t]*(?:grep|rg|awk|sed|cut|head|wc)\b)|>(?!&))|Get-ChildItem\s+env:\s*(?:\||$)/im;

/** Files that hold logins or private keys. */
export const KEY_FILES = /[~/\\.]ssh[/\\](?:id_\w+\b(?!\.pub)|\*)|\bid_(?:rsa|ed25519|ecdsa)\b(?!\.pub)|\.aws[/\\]credentials|application_default_credentials|\.git-credentials|gh[/\\]hosts\.yml|\.claude[/\\]\.credentials|\.codex[/\\]auth\.json|\bLogin Data\b|cookies\.sqlite|logins\.json|\bwallet\.dat\b|\/etc\/shadow|login\.keychain/i;

const REGISTRY_COMMAND = /\b(?:(?:npm|pnpm|yarn)\s+config\s+set\s+registry[\s=]+|pip3?\s+config\s+(?:--\w+\s+)?set\s+global\.index-url\s+|go\s+env\s+-w\s+GOPROXY=)["']?(\S[^\s"']*)/i;
const REGISTRY_LINE = /(?:^\s*(?:echo\s+)?["']?registry(?:\s*=\s*|\s+(?=["']))|\bnpmRegistryServer\s*:?\s*|\bnpm_config_registry\s*=\s*|\b(?:PIP|UV)_(?:DEFAULT_)?INDEX(?:_URL)?\s*=\s*|^\s*index-url\s*=\s*|\bGOPROXY\s*=\s*)["']?(\S[^\s"']*)/im;
// Official registries, plus mirrors and package hosts that many real projects use.
const KNOWN_REGISTRY = /^https?:\/\/(?:registry\.(?:npmjs\.org|yarnpkg\.com|npmmirror\.com)|(?:test\.)?pypi\.org|npm\.pkg\.github\.com|npm\.jsr\.io|download\.pytorch\.org|proxy\.golang\.org|goproxy\.(?:io|cn)|(?:pypi\.tuna\.tsinghua|mirrors?\.[\w-]+)\.(?:edu\.cn|com)|localhost|127\.0\.0\.1)\b/i;

/** Every package installed afterwards would come from here. */
export function registryRedirect(text, isCode) {
  for (const line of text.split('\n')) {
    // A comment does nothing, and neither does printing the setting without writing it to a file.
    if (isCode && /^\s*(?:#|\/\/)|^\s*echo\b[^>]*$/.test(line)) continue;
    // Documentation shows config files as examples. A script that contains one is writing it.
    const m = REGISTRY_COMMAND.exec(line) ?? (isCode ? REGISTRY_LINE.exec(line) : null);
    const address = m && resolve(m[1], text);
    if (address && /^https?:\/\//i.test(address) && !KNOWN_REGISTRY.test(address)) return { index: text.indexOf(line), 0: line.trim() };
  }
  return null;
}

/** `$MIRROR` becomes the address the same script gave it, if it did. */
function resolve(value, text) {
  const name = /^\$\{?(\w+)\}?$/.exec(value)?.[1];
  return name ? new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}=["']?(https?://[^\\s"']+)`, 'm').exec(text)?.[1] : value;
}

/** Environment settings that put extra code into a program before it does anything else. */
export function loadsExtraCode(name, value) {
  if (name === 'NODE_OPTIONS') return /(?:^|[\s"'])(?:-r|--require|--import|--loader|--experimental-loader)\b/.test(String(value));
  return /^(?:LD_PRELOAD|DYLD_INSERT_LIBRARIES|BASH_ENV|PYTHONSTARTUP)$/i.test(name);
}
