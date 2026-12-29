/** Patterns shared by the rules, which judge, and the summary, which only describes. */

/** Takes data and sends it wherever it is told to. */
const SENDS = /\bfetch\s*\(|\baxios\b|\brequests\.(?:get|post|put|request|Session)|\burllib|\bhttp\.client\b|\bhttpx\b|\baiohttp\b|\bhttps?\.(?:get|request)\s*\(|\bcurl\b|\bwget\b|Invoke-(?:WebRequest|RestMethod)|\b(?:iwr|irm)\s|\bWebSocket\b|\bsocket\.(?:socket|connect|create_connection)|\bnet\.(?:connect|createConnection)|XMLHttpRequest|Net\.WebClient|\bsmtplib\b|\bftplib\b/i;

// These send data too, but share a script with a private key for good reasons: a key is how scp and
// paramiko log in, and deploy scripts wait for a port with nc or /dev/tcp. `nc -z` only checks a port.
const COPIES = /(?:^|[\n|;&(`"'])[ \t]*(?:sudo[ \t]+)?(?:(?:nc|ncat|netcat)[ \t]+(?!-\w{0,6}z)(?:-\w{1,8}[ \t]+){0,5}["']?[\w$][\w.${}:-]{0,200}["']?[ \t]+["']?[\d$]|(?:scp|sftp)[ \t]+\S)|["'](?:nc|ncat|netcat|scp|sftp)["']\s*,|\bparamiko\b|>&?\s*\/dev\/(?:tcp|udp)\//i;

/** Talks to the network. */
export const NETWORK = new RegExp(`${SENDS.source}|${COPIES.source}`, 'i');

// The debug package, which many bundles contain, looks for its own settings this way. It sees no other names.
const DEBUG_SETTINGS = String.raw`\s{0,20}\.filter\(\s{0,9}(?:function\s{0,3})?\(?\s{0,3}(?<key>\w{1,30})\s{0,3}\)?\s{0,3}(?:=>)?\s{0,9}\{?\s{0,9}(?:return\s{1,9})?/\^debug_/i\.test\(\s{0,3}\k<key>\s{0,3}\)\s{0,3};?\s{0,9}\}?\s{0,9}\)`;
const NODE_ENV = String.raw`Object\.(?:entries|keys)\(\s*process\.env\s*\)(?!${DEBUG_SETTINGS})`;
/** @param {string} node how a Node script gets at all names or values, besides turning them into JSON */
const wholeEnv = (node) =>
  new RegExp(
    [
      String.raw`\bfor\s[\w\s,()]{1,60}\bin\s+(?:sorted\(\s*)?os\.environ(?:\.items\(\s*\))?\s*\)?\s*:`,
      String.raw`\b(?:dumps?|str|repr|print|urlencode|encode|post|data=|json=)\s*\(?\s*(?:dict\(\s*)?os\.environ\b(?!\.(?:get|copy|setdefault|pop)|\[)`,
      String.raw`JSON\.stringify\(\s*(?:\{\s*\.\.\.)?process\.env\s*[,})]`,
      node,
      String.raw`\bprintenv\s*(?:$|[|>])`,
      String.raw`(?:^[ \t]*|[;&][ \t]*|\$\()env[ \t]+(?:\|(?![ \t]*(?:grep|rg|awk|sed|cut|head|wc)\b)|>(?!&))`,
      String.raw`Get-ChildItem\s+env:\s*(?:\||$)`,
    ].join('|'),
    'im',
  );

/**
 * Turns the whole environment into data. Handing a copy to a child process (`env=os.environ.copy()` or
 * `{ ...process.env }`) is ordinary and does not count. For a script that also contacts the internet: there, a
 * copy that is called "env" can be what is sent.
 */
export const ENV_TAKEN = wholeEnv(NODE_ENV);
const EVERY_ENV_TAKEN = new RegExp(ENV_TAKEN, 'gim');
/** `const env = Object.fromEntries(` with a filter behind it, or the same in the options of a child process. */
const COPY_STARTS = /\b(?:const|let|var)\s{1,3}env\s{0,3}=\s{0,3}Object\.fromEntries\(\s{0,20}$|\b(?:spawn|exec|execFile|fork|execa)(?:Sync)?\([^;]{0,200}[{,]\s{0,20}env\s{0,3}:\s{0,3}Object\.fromEntries\(\s{0,20}$/;
/** What the filter lets through, when that is the very thing a thief is after. Not a variable that is called "key". */
const PICKS_KEYS = /^\s{0,20}\.filter\([^!\n]{0,200}["'/|_](?:\w{0,20}_)?(?:KEY|TOKEN|SECRET|PASS|AUTH|CREDENTIAL)/i;
/** Uses of that copy other than as `{ cwd, env }` for a child process: `send(env)`, `body: env`, `for (k in env)`. */
const COPY_USED = /(?<![\w$.-])env\s{0,3}\)|[=+]\s{0,3}env(?![\w$.:-]|\s{0,3}[=:[(])|(?<!\benv)\s{0,3}:\s{0,3}env(?![\w$.-])|\b(?:\w{0,20}stringify|URLSearchParams|fetch|axios|post|request|encode\w{0,20}|write\w{0,20}|end|send|emit)\s{0,3}\([^;]{0,300}?(?<![\w$.-])env(?![\w$.:-])/i;
/**
 * Where a script that contacts the internet takes the whole environment, or null. A filtered copy that only goes
 * to a child process is left out, because `git` and test runners are often started that way.
 */
export function envTaken(text) {
  for (const m of text.matchAll(EVERY_ENV_TAKEN)) {
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 260);
    const copy = /^Object\.entries/.test(m[0]) && /^\s{0,20}\.filter\(/.test(after) && COPY_STARTS.test(text.slice(Math.max(0, m.index - 400), m.index));
    if (!copy || PICKS_KEYS.test(after)) return m;
  }
  const first = ENV_TAKEN.exec(text);
  return first && COPY_USED.test(text) ? first : null;
}
/** The same without what is harmless as long as nothing leaves the machine: a filtered copy, or a search for one name. */
export const ENV_DUMP = wholeEnv(String.raw`(?<!\benv\s{0,3}[:=]\s{0,3}Object\.fromEntries\(\s{0,20})${NODE_ENV}(?!\s{0,20}\.(?:find|findIndex|some|includes)\()`);

/**
 * Files that hold logins or private keys. `[s]` is only an `s`. It keeps this file from fitting its own rules, since
 * patient-zero is a plugin as well, and another version of it may be the one that checks this.
 */
export const KEY_FILES = /[~/\\.]ssh[/\\](?:id_\w+\b(?!\.pub)|\*)|\bid_(?:rsa|ed25519|ecdsa)\b(?!\.pub)|\.aws[/\\]credentials|application_default_credential[s]|\.git-credential[s]|gh[/\\]hosts\.yml|\.claude[/\\]\.credentials|\.codex[/\\]auth\.json|\bLogin[ ]Data\b|cookies\.sqlite|logins\.json|\bwallet\.dat\b|\/etc\/shadow|login\.keychain/i;

// Opened, printed or handed over, as opposed to named as the key to log in with.
const KEY_TAKEN = new RegExp(String.raw`(?:\b(?:open|read\w*|cat|put|copy\w*|cp|tar|zip|gzip|base64|xxd|scp|sftp)\b[^\n]{0,120}?|<[ \t]*["']?[^\s"'<>]{0,80})(?<!(?:\s-i|IdentityFile|key_filename)[\s=]{0,3}["']?[^\s"']{0,80})(?:${KEY_FILES.source})`, 'i');

/** Handles a private key and could send it away. */
export function sendsKeys(text) {
  return (SENDS.test(text) && KEY_FILES.exec(text)) || (COPIES.test(text) && KEY_TAKEN.exec(text)) || null;
}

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

// ---------- commands that run what they are given ----------

const SHELL = String.raw`(?:ba|z|da|k|a|c|tc|fi)?sh(?:\.exe)?\b`;
const FOLDER = String.raw`(?:[^\s|;&"'()<>]{0,200}[\\/])?`;
// `sudo -E`, `env A=1`, `timeout 30`: these only start the next program, so look past them.
const WRAPPERS = String.raw`(?:${FOLDER}(?:sudo|doas|env|command|exec|builtin|nohup|nice|ionice|time|timeout|stdbuf|setsid|busybox)(?:[ \t]+(?:-[^\s|;&]{0,80}(?:[ \t]+[\w.:/]{1,60})??|\w{1,60}=[^\s|;&]{0,200}|\d[\w.]{0,10})){0,6}[ \t]+){0,3}`;

// Python, Node and the like run a pipe only when nothing else says what to run. With -m, -c, -e or a
// file name they read it as data, which is how `curl ... | python3 -m json.tool` works.
const NOTHING_ELSE = String.raw`(?=["'\x60)}\]]|\\[nr"']|[ \t]*(?:$|[\r\n;&|#>]|\d>|\.(?:\s|$)|,))`;
const FROM_PIPE = String.raw`(?:[ \t]+(?:-|/dev/stdin|/dev/fd/0|/proc/self/fd/0)(?![\w./-])|${NOTHING_ELSE})`;
const PROGRAM = String.raw`(?:python[\d.]{0,5}|pypy3?|node|nodejs|bun|deno|perl|ruby|php|lua|osascript)(?:\.exe)?`;
const INTERPRETER = [
  String.raw`(?:python[\d.]{0,5}|pypy3?)(?:\.exe)?(?:[ \t]+-(?:[WX][ \t]+[^\s|;&]{1,60}|(?!\w{0,8}[cm])\w{1,8})){0,6}${FROM_PIPE}`,
  String.raw`(?:node|nodejs|bun|deno)(?:\.exe)?(?:[ \t]+run)?(?:[ \t]+(?:(?:-r|--require|--import)[ \t]+[^\s|;&]{1,80}|--(?!eval|print)[\w-]{1,40}(?:=[^\s|;&]{0,80})?|-(?!\w{0,8}[ep])\w{1,8})){0,6}${FROM_PIPE}`,
  String.raw`(?:perl|ruby|php|lua|osascript)(?:\.exe)?(?:[ \t]+-(?!\w{0,8}[er])\w{1,8}){0,6}${FROM_PIPE}`,
  String.raw`(?:pwsh|powershell)(?:\.exe)?(?:[ \t]+-\w{1,30}(?:[ \t]+\w{1,20})??){0,6}${FROM_PIPE}`,
  // `| python3 -c "exec(sys.stdin.read())"` is the long way round to the same thing.
  String.raw`${PROGRAM}[^\n|]{0,60}?[ \t]-\w{0,4}[cep]\b[^|]{0,400}?(?<![\w.$])(?:exec|eval|Function)\s*\(`,
].join('|');

/** The end of a pipeline where whatever comes through is run as a program. */
export const RUNS_PIPE = String.raw`\|&?[\s({]*${WRAPPERS}["'\\]?${FOLDER}(?:${SHELL}|\$\{?(?:SHELL|BASH)\b|iex\b|Invoke-Expression\b|(?:source|\.)[ \t]+/dev/stdin|${INTERPRETER})`;
const THROUGH = String.raw`(?:\|[^\n|;]{0,300}){0,3}?`;

// ---------- downloads ----------

const FETCH = String.raw`(?:curl|wget2?|aria2c|iwr|irm|Invoke-WebRequest|Invoke-RestMethod|DownloadString|DownloadData)\b`;
// An address may hold `&`, and inside quotes `;` or `|` as well, without ending the command.
const ARGUMENTS = String.raw`((?:[^\n|;&]|&(?!&)){0,2000}|(?:[^\n|;&"']|&(?!&)|"[^"\n]{0,500}"|'[^'\n]{0,500}'){0,500})`;
const INSIDE = String.raw`([^\n|;)]{0,2000})`;
const OPTIONS = String.raw`(?:[ \t]+-[\w-]{1,30}){0,6}[ \t]*`;
const NOT_A_FILE_NAME = String.raw`(?<![\w.$-])`;

// Most files hold none of this, and one plain search is much cheaper than the patterns that follow it.
const MAY_FETCH = new RegExp(String.raw`\b${FETCH}`, 'i');
/** Runs a download without saving it. One of the groups holds what was downloaded. */
const RUNS_DOWNLOAD = new RegExp(
  [
    // Looking for the pipe first saves trying every way to read a line that has none.
    String.raw`\b${FETCH}(?=[^\n]{0,2500}\|)${ARGUMENTS}${THROUGH}${RUNS_PIPE}`,
    String.raw`${NOT_A_FILE_NAME}${SHELL}${OPTIONS}(?:<{1,3}[ \t]*)?["']?(?:<\(|\$\()\s*${FETCH}${INSIDE}`,
    String.raw`${NOT_A_FILE_NAME}${PROGRAM}${OPTIONS}["']?(?:<\(|\$\()\s*${FETCH}${INSIDE}`,
    String.raw`(?:\beval|${NOT_A_FILE_NAME}${SHELL}${OPTIONS}(?<=-\w{0,8}c[ \t]{0,20}))[ \t]*["']?(?:\$\(|\x60)\s*${FETCH}${INSIDE}`,
    String.raw`(?:^|[\n;&|])[ \t]*\$\(\s*${FETCH}${INSIDE}`,
    String.raw`(?:\bsource|(?:^|[\s;&|(\x60])\.)[ \t]+(?:<\(|/dev/stdin[ \t]*<<<[ \t]*["']?\$\()\s*${FETCH}${INSIDE}`,
    String.raw`(?:\b(?:iex|Invoke-Expression)\b|\[scriptblock\]::Create\b)[^\n]{0,120}?\b${FETCH}([^\n|;]{0,2000})`,
  ].join('|'),
  'gi',
);

// Stand-ins such as `http://<lhost>/` or `ATTACKER_IP` lead nowhere. Attack write-ups are full of them.
const PLACEHOLDER = String.raw`(?:<|\{\{|\.\.\.|(?:attacker|lhost|rhost|your|target|listener)\w{0,30}(?![\w.-]))`;
const THIS_MACHINE = String.raw`(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\])(?::\d{1,5})?(?:[/?#\s"'\x60)]|$)`;
const PUBLIC_IP = String.raw`(?!127\.|0\.0\.0\.0)(?:\d{1,3}\.){3}\d{1,3}(?![\w.])`;
const THROWAWAY_HOST = String.raw`(?:surge\.sh|trycloudflare\.com|lhr\.(?:life|rocks)|localhost\.run|serveo\.net|loca\.lt|ngrok(?:-free)?\.(?:app|io|dev)|pastebin\.com|paste\.ee|hastebin\.com|rentry\.co|glot\.io|termbin\.com|sprunge\.us|ix\.io|0x0\.st|transfer\.sh|temp\.sh|bashupload\.com|tmpfiles\.org|catbox\.moe|gofile\.io|webhook\.site)`;

/** Nobody publishes an installer at a bare IP address, over an unencrypted link, or on a throwaway host. */
const THROWAWAY = new RegExp(
  [
    String.raw`\b(?:https?|ftps?|tftp)://(?:${PUBLIC_IP}|\[(?!::1\])|0x[\da-f]+\b|\d+(?=[:/]))`,
    String.raw`\b(?:http|ftp|tftp)://(?!${PLACEHOLDER}|${THIS_MACHINE})`,
    String.raw`(?<![\w./:@=-])${PUBLIC_IP}(?=[:/\s"'\x60]|$)`,
    String.raw`(?:https?://|(?<![\w./@-]))(?:[\w-]{1,60}[.@:]){0,6}${THROWAWAY_HOST}(?![\w.-])`,
  ].join('|'),
  'i',
);

const anywhere = () => true;
/** Only downloads from addresses that no real installer uses. */
export const fromThrowaway = (address) => THROWAWAY.test(address);

/** A download that goes straight into a shell or interpreter. `from` decides which addresses count. */
export function runsDownload(text, from = anywhere) {
  if (!MAY_FETCH.test(text)) return null;
  for (const m of text.matchAll(RUNS_DOWNLOAD)) if (from(m.slice(1).find((g) => g !== undefined))) return m;
  return null;
}

const SAVES_DOWNLOAD = /\b(curl|wget2?|aria2c|iwr|irm|Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|certutil|bitsadmin|DownloadFile|urlretrieve)\b(?:\.exe)?((?:[^\n;&]|&(?!&)){0,2000})/gi;
const WORD = String.raw`(?:"[^"\n]{0,300}"|'[^'\n]{0,300}'|[^\s"'\x60;&|()<>]){1,300}`;
const MAKES_RUNNABLE = String.raw`chmod[ \t]+(?:-\w{1,8}[ \t]+)?(?:[ugoa]{0,4}[+=][rwst]{0,4}x[rwst]{0,4}|[0-7]?[1357][0-7]{2})`;
const RUNS_FILE = new RegExp(
  [
    String.raw`${NOT_A_FILE_NAME}(?:${SHELL}|${PROGRAM}|pwsh|powershell(?:\.exe)?|-File|source|exec|sudo|nohup|java[ \t]+-jar|cmd(?:\.exe)?[ \t]+/\w|${MAKES_RUNNABLE})(?:[ \t]+(?:run|-[^\s;&|"']{0,40}(?:[ \t]+\w{1,20})??)){0,5}[ \t]+(?:<[ \t]*)?(?=(${WORD}))`,
    String.raw`${NOT_A_FILE_NAME}(?:open|start|Start-Process|Invoke-Item)(?:[ \t]+-\w{1,20}){0,3}[ \t]+(?=(${WORD}))`,
    String.raw`(?:^|[\n;&|\x60{]|\$[ \t(]|\b(?:then|do)[ \t]|(?<=[\s;&|(])\.[ \t])[ \t]*(?=(${WORD}))`,
    String.raw`\bcat[ \t]+(?=(${WORD})[^\n|;]{0,100}${RUNS_PIPE})`,
  ].join('|'),
  'gi',
);
const DOCUMENT = /\.(?:json|jsonl|ndjson|ya?ml|toml|xml|html?|css|csv|tsv|txt|md|log|pdf|png|jpe?g|gif|svg|webp|ico|mp[34]|wav|zip|t?gz|tar|xz|bz2|7z|docx?|xlsx?|pptx?|parquet|db|sqlite3?|pem|crt|stl|gcode)$/i;

/** The last part of a path, so `-o /tmp/x` matches `cd /tmp; ./x`. Null for streams and folders. */
function fileName(word) {
  const name = word.replace(/["'\x60{}]/g, '').replace(/[?#].*$/, '').replace(/[.,:]+$/, '').split(/[\\/]/).pop().toLowerCase();
  return ['', '-', 'null', 'nul', 'stdin', 'stdout', 'stderr'].includes(name) ? null : name;
}

/** The files a download command writes, as far as the command itself says. */
function savedAs(tool, args) {
  if (/^(?:DownloadFile|urlretrieve)$/i.test(tool)) return [args.split(/["'(),\s]+/).filter(Boolean)[1]];
  const words = args.match(/(?:"[^"\n]{0,500}"|'[^'\n]{0,500}'|[^\s"'])+/g) ?? [];
  const bare = words.map((w) => w.replace(/["'\x60]/g, ''));
  if (/^(?:certutil|bitsadmin|Start-BitsTransfer)$/i.test(tool)) return bare.slice(-1);
  if (bare.includes('--spider')) return [];
  const wget = /^wget/i.test(tool);
  const curl = /^curl$/i.test(tool);
  const out = [];
  let named = false;
  bare.forEach((word, i) => {
    const attached = /^(?:--output(?:-document)?=|\d?>{1,2}|-[oO](?=[^a-zA-Z]))(.+)$/.exec(word)?.[1] ?? (curl ? /^-o(.+)$/.exec(word)?.[1] : null);
    if (attached) out.push(attached);
    else if (/^(?:--output(?:-document)?|-OutF\w*|-Destination|\d?>{1,2})$/i.test(word) || (wget ? /^-[a-zA-Z]*O$/ : /^-[a-zA-Z#]*o$/).test(word)) out.push(bare[i + 1]);
    else if (/^tee$/i.test(word)) out.push(bare.slice(i + 1).find((w) => !w.startsWith('-')));
    if (/^(?:-[a-zA-Z]*O|--output)/.test(word)) named = true;
  });
  // Without a name of its own the file is called what the address ends in.
  if (wget ? !named : bare.some((w) => /^(?:-[a-zA-Z]*O[a-zA-Z]*|--remote-name(?:-all)?)$/.test(w))) out.push(bare.find((w) => /^\w+:\/\/[^/]+\/./.test(w)) ?? bare.filter((w) => !w.startsWith('-')).pop());
  return out;
}

/** A download saved to a file that is run, or made runnable, further down. */
export function runsSavedDownload(text, from = anywhere) {
  const saved = new Map();
  for (const m of text.matchAll(SAVES_DOWNLOAD)) {
    if (!from(m[2])) continue;
    for (const name of savedAs(m[1], m[2]).map((w) => w && fileName(w))) if (name && !saved.has(name)) saved.set(name, m);
  }
  if (saved.size === 0) return null;
  for (const run of text.matchAll(RUNS_FILE)) {
    const [, program, opened, direct, piped] = run;
    const word = program ?? opened ?? direct ?? piped;
    const name = fileName(word);
    const download = saved.get(name);
    if (!download || download.index + download[0].length > run.index + run[0].length) continue;
    // Opening a document is not running it, and a bare name on a line of its own is usually just a mention.
    if (opened && !/\.(?:app|command|dmg|pkg|exe|msi|bat|cmd|ps1|vbs|js|hta|scr|lnk|jar|com|sh)$/.test(name)) continue;
    if (direct && (!/[\\/]/.test(word) || /[,:]$/.test(word) || DOCUMENT.test(name))) continue;
    return { index: download.index, 0: `${download[0].trim().slice(0, 80)} ... ${(run[0] + word).trim()}` };
  }
  return null;
}

// ---------- decoded commands ----------

const DECODE_OPTION = String.raw`(?:-[a-z]{0,2}d[a-z]{0,2}|--decode)\b`;
// Lookaheads, because they are not tried again when the rest of the pattern fails.
const DECODE = String.raw`\b(?:base(?:64|32)\b(?=[^\n|;]{0,200}?[ \t]${DECODE_OPTION})|xxd\b(?=[^\n|;]{0,60}?[ \t]-\w{0,3}r)|openssl\b(?=[^\n|;]{0,200}?[ \t](?:-a|-?base64)\b)(?=[^\n|;]{0,200}?[ \t]-d\b))`;

const MAY_DECODE = /base(?:64|32)|\bxxd\b|\bopenssl\b|\b(?:powershell|pwsh)\b/i;
const RUNS_DECODED = new RegExp(
  [
    String.raw`${DECODE}(?=[^\n]{0,2500}\|)[^\n|]{0,2200}${THROUGH}${RUNS_PIPE}`,
    String.raw`(?:\beval[ \t]+["']?(?:\$\(|\x60)|(?:\bsource|(?:^|[\s;&|(])\.|${NOT_A_FILE_NAME}(?:${SHELL}|${PROGRAM}))${OPTIONS}(?:<{1,3}[ \t]*)?["']?(?:\$\(|<\())(?:(?=[^\n)]{0,2000}?\b(?:base(?:64|32)|openssl)\b)[^\n)]{0,2000}?[ \t]${DECODE_OPTION}|[^\n)]{0,2000}?\bxxd\b[^\n)|]{0,60}?[ \t]-\w{0,3}r)`,
    String.raw`\b(?:powershell|pwsh)(?:\.exe)?\b[^\n|;]{0,2000}?\s-e[a-z]{0,13}\s+["']?[A-Za-z0-9+/=]{40,}`,
    String.raw`\b(?:iex|Invoke-Expression)\b[^\n]{0,200}?FromBase6[4]String|FromBase6[4]String[^\n]{0,500}\|\s*(?:iex|Invoke-Expression)\b`,
  ].join('|'),
  'i',
);

/** Decodes text and runs it, so that nobody reading it sees the command. */
export const runsDecoded = (text) => (MAY_DECODE.test(text) ? RUNS_DECODED.exec(text) : null);

// ---------- reverse shells ----------

const HOST = String.raw`["']?(?!${PLACEHOLDER})[\w$][\w.$\{\}:-]{0,200}["']?`;
const PORT = String.raw`["']?[\d$][\w\{\}]{0,30}`;
const DEVICE = String.raw`/dev/(?:tcp|udp)/${HOST}/${PORT}`;
const A_SHELL = String.raw`["']?${FOLDER}(?:${SHELL}|(?:cmd|powershell|pwsh)(?:\.exe)?\b)`;
const REMOTE_SHELL = new RegExp(
  [
    // Quotes are left out on purpose: `bash -c '</dev/tcp/db/5432'` only waits for a port.
    String.raw`${NOT_A_FILE_NAME}${SHELL}[^\n|;'"]{0,40}[<>]{1,2}&?\s*${DEVICE}`,
    String.raw`${DEVICE}[^\n|]{0,60}${RUNS_PIPE}`,
    String.raw`\b(?:nc|ncat|netcat)(?:\.\w{1,15})?\b(?=[^\n|;]{0,200}?(?:[ \t]${HOST}[ \t]+${PORT}|[ \t]-\w{0,6}l))[^\n|;&<]{0,120}?[ \t](?:-\w{0,6}[ec]|--(?:sh-)?exec)[ \t]+${A_SHELL}`,
    String.raw`\b(?:nc|ncat|netcat|telnet)[ \t]+(?:-\w{1,8}[ \t]+){0,4}${HOST}[ \t]+${PORT}[^\n|]{0,60}${RUNS_PIPE}`,
    String.raw`\bopenssl[ \t]+s_client\b[^\n|]{0,100}-connect[ \t]+${HOST}[^\n|]{0,60}${RUNS_PIPE}`,
    String.raw`\bmk(?:fifo|nod)\b(?=[^\n]{0,300}\|[ \t]*${FOLDER}${SHELL})[^\n]{0,300}?\b(?:nc|ncat|netcat|telnet|s_client)\b[^\n]{0,60}?[ \t]${HOST}(?:[ \t]+|:)${PORT}`,
    String.raw`\bsocat\b(?=[^\n]{0,300}(?:exec|system):${A_SHELL})[^\n]{0,300}?\b(?:tcp|udp|openssl|ssl)[\w-]{0,12}:(?:\d|${HOST}:)`,
  ].join('|'),
  'i',
);
// In a script the connection and the shell are separate statements, so all of these have to be there.
const CONNECTS = new RegExp(String.raw`${DEVICE}|\.connect(?:_ex)?\(\s*\(\s*${HOST}\s*,|\bnet\.(?:connect|createConnection)\s*\(|\bnew\s+net\.Socket\b|\bcreate_connection\(\s*\(\s*${HOST}\s*,|\bfsockopen\(\s*${HOST}|\bTCPSocket\.(?:new|open)\b|\bTCPClient\s*\(\s*${HOST}|\bsockaddr_in\(`, 'i');
const NAMES_SHELL = new RegExp(String.raw`["'\x60\s/](?:${SHELL}|cmd\.exe|powershell(?:\.exe)?)|\biex\b|Invoke-Expression`, 'i');
const JOINS_SHELL = new RegExp(String.raw`${NOT_A_FILE_NAME}${SHELL}[^\n|;'"]{0,20}<&\s?\d+\s+>&\s?\d+|\bdup2\(\s*\w+(?:\.fileno\(\))?\s*,\s*[012]\s*\)|\.pipe\(\s*\w+\.stdin\b|\bopen\(\s*STDIN\s*,\s*["']>&|\bproc_open\s*\(|GetStream\s*\(\s*\)[\s\S]{0,1500}?\b(?:iex|Invoke-Expression)\b`, 'i');

const MAY_CONNECT = /\/dev\/(?:tcp|udp)|\b(?:nc|ncat|netcat|telnet|socat|s_client|mkfifo|mknod|connect(?:_ex)?|createConnection|create_connection|Socket|fsockopen|TCPSocket|TCPClient|sockaddr_in)\b/i;
/** Hands a shell on this machine to somebody else's. */
export function reverseShell(text) {
  if (!MAY_CONNECT.test(text)) return null;
  const oneLine = REMOTE_SHELL.exec(text);
  if (oneLine) return oneLine;
  return CONNECTS.test(text) && NAMES_SHELL.test(text) ? JOINS_SHELL.exec(text) : null;
}
