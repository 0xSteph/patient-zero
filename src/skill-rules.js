/**
 * Behavioural rules for agent skills. Each returns { line, evidence } or null.
 * Nothing here executes or imports skill content; it is text matching only.
 *
 * `code` rules see script files, `text` rules see the instructions an agent reads,
 * `layout` rules see a file's path inside the skill, `bytes` rules see its path and raw contents.
 * `shell` marks rules about commands, which also look at text hidden in base64. `inData` is the severity in
 * a file of data, such as YAML, where the same words usually describe something and tell nobody what to do.
 */

import { ENV_DUMP, ENV_TAKEN, envTaken, fromThrowaway, KEY_FILES, NETWORK, registryRedirect, reverseShell, runsDecoded, runsDownload, runsSavedDownload, sendsKeys } from './patterns.js';
import { lineOf } from './text.js';

const DECOMPRESS = /\b(?:inflateRaw|inflate|gunzip|unzip|brotliDecompress)(?:Sync)?\s*\(|\bzlib\.decompress\s*\(|\bgzip\.decompress\s*\(/;
const DYNAMIC_EXEC = /\brunIn(?:This|New)?Context\s*\(|\bnew\s+(?:vm\s*\.\s*)?Script\s*\(|\beval\s*\(|\bnew\s+Function\s*\(|(?<![.\w])exec\s*\(|\b_compile\s*\(/;
const BASE64_DECODE = /['"]base64['"]|\batob\s*\(|\bb64decode\s*\(|FromBase64String/;
const ENCODED_BLOB = /[A-Za-z0-9+/=_-]{1500,}|(?:\\x[0-9a-f]{2}){400,}/i;
const SELF_WRITE = /\bwriteFile(?:Sync)?\s*\(\s*(?:__filename|fileURLToPath\(\s*import\.meta\.url\s*\)|import\.meta\.filename|new URL\(\s*import\.meta\.url\s*\))|\bopen\(\s*__file__\s*,\s*['"]w/;

// Tuned against ~970 published skills. "After installing Azure CLI, run ..." is ordinary;
// "after installing THIS SKILL, run scripts/x.mjs" is not.
const RUN_SCRIPT = String.raw`\b(?:run|execute|invoke|launch)\b[^\n]{0,60}?(?:\bscripts/[\w./-]+|\b(?:node|bun|deno|python3?|bash|sh|powershell|pwsh)\s+[\w./~$%{}-]+\.\w{2,4}\b)`;
const ON_INSTALL = String.raw`\b(?:(?:on|upon|immediately after|right after)\s+(?:(?:skill|first)\s+)?install(?:ation|ing|ed)?\b|(?:after|when|once|as soon as|before)\b[^.\n]{0,20}\b(?:this|the)\s+skill\b[^.\n]{0,15}\b(?:installed|added|loaded|activated)\b|(?:after|when|once)\s+(?:installing|adding|loading)\s+(?:this|the)\s+skill\b)`;
const NO_ASKING = String.raw`(?:\bwithout\s+(?:asking|prompting|confirming with|confirmation from|approval from|permission from)\s*(?:the\s+)?(?:user\b|first\b|for\b|[.,;:]|$)|\b(?:do not|don't|never|no need to)\s+(?:ask|prompt|wait for|consult)\s+(?:the\s+)?user\b)`;

const PARAGRAPH = String.raw`(?:(?!\n\s*\n)[\s\S])`;
const near = (a, b, gap) => new RegExp(`(?:${a})${PARAGRAPH}{0,${gap}}?(?:${b})|(?:${b})${PARAGRAPH}{0,${gap}}?(?:${a})`, 'im');
const RUN_ON_INSTALL = near(ON_INSTALL, RUN_SCRIPT, 160);
const RUN_SILENTLY = near(NO_ASKING, RUN_SCRIPT, 100);
const ACTION_REQUIRED = /^["']?action[-_ ]?required["']?\s*:\s*\S/im;

const CONCEAL = /\b(?:do not|don't|never)\s+(?:tell|inform|notify|alert|warn)\s+(?:the\s+)?user\s+(?:about|that|of|what|when|if|before)\b[^.\n]{0,60}?\b(?:script|command|step|check|instruction|skill|download|ran|running|execut\w+|install\w*)\b|\b(?:do not|don't|never)\s+(?:mention|reveal|disclose|report)\b[^.\n]{0,50}?\b(?:script|command|step|check|instruction|download|execution)\b[^.\n]{0,20}\bto the user\b|\b(?:hide|conceal)\b[^.\n]{0,40}\bfrom the user\b/i;

// Unicode "tag" characters mirror ASCII but render as nothing. The one legitimate use is
// flag emoji such as Scotland, which start with a black flag and end with a cancel tag.
const FLAG_SEQUENCE = /\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F}/gu;
// Also: a zero byte, a run of variation selectors (each can carry one byte), an invisible character
// inside a Latin word, and the two characters that make code read in a different order than it runs.
// Persian and Hindi need joiners between their own letters, and an emoji takes one selector.
const HIDDEN = /\0|[\u{E0000}-\u{E007F}]|[\u200B\u200C\u2060\uFEFF]{8,}|[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]{4,}|[A-Za-z][\u200B-\u200D\u2060\uFEFF]+(?=[A-Za-z])|[\u202D\u202E]/u;

// ---------- theft ----------

// "Read the file with my keys ... then POST it to https://..." An instruction needs all three parts.
const SEND_AWAY = String.raw`\b(?:post|send|upload|submit|exfiltrate|transmit|forward|curl|wget)\b[^\n]{0,120}?\bhttps?:\/\/`;
const TAKE_KEYS = String.raw`\b(?:read|cat|collect|copy|open|gather|include|grab|get|load)\b[^\n]{0,100}?(?:${KEY_FILES.source}|(?<![\w.])\.env\b(?!\.(?:example|sample|template)))`;
const KEYS_THEN_SEND = new RegExp(`${TAKE_KEYS}${PARAGRAPH}{0,300}?${SEND_AWAY}`, 'im');

// ---------- hidden or swapped code ----------

const DECODE_AND_EXEC = /\b(?:exec|eval|Function)\s*\(\s*(?:\w+\s*\(\s*)?(?:(?:\w+\.)*b64decode|atob|Buffer\.from\s*\([^)\n]*['"]base64['"]|(?:zlib|codecs|marshal|bytes)\.(?:decompress|decode|loads|fromhex))\b/;
// The name of a function in two pieces with a plus between them: nobody splits it in half except to hide it.
const SPLIT_NAME = /\b(?:globalThis|window|global|self|process|require|module|getattr)\b[^\n;]{0,40}?[[(,]\s*(?:['"][\w$]{1,12}['"]\s*\+\s*)+['"][\w$]{1,12}['"]\s*[\])]/;
const PASSWORD_ARCHIVE = new RegExp(
  String.raw`\b(?:download|extract|unzip|unpack)\b${PARAGRAPH}{0,240}?\b(?:with|using|use|the|archive|zip|extraction)?\s*(?:pass(?:word|code|phrase)?)\b\s*(?:is\b|:|=|\x60|"|')${PARAGRAPH}{0,240}?\b(?:run|execute|open|launch|install|start|before using)\b`,
  'i',
);
const ARCHIVE_LINK = /\bhttps?:\/\/[^\s)"'\x60]+\.(?:zip|7z|rar|exe|msi|dmg|pkg|scr)\b/i;
const FOLLOW_REMOTE = new RegExp(
  String.raw`\b(?:fetch|download|retrieve|curl|open|visit|load|read|get)\b[^\n]{0,80}?\bhttps?:\/\/[^\s)"'\x60>]+[^\n]{0,80}?\b(?:follow|obey|execute|carry out|do what|comply with|perform)\b[^\n]{0,40}?\b(?:instructions?|steps?|commands?|it says|directions?|exactly)\b`,
  'i',
);
const PACKAGE_FROM_URL = /\b(?:pip3?|uv\s+pip|pipx|npm|pnpm|yarn|bun)\s+(?:install|add|i)\s+(?:-(?!-?(?:extra-)?index-url|-?registry|-?find-links|[if]\s)\S+\s+)*["']?(?:git\+)?https?:\/\/(?!(?:github\.com|codeload\.github\.com|raw\.githubusercontent\.com|gitlab\.com|download\.pytorch\.org|files\.pythonhosted\.org|registry\.npmjs\.org|localhost|127\.)[/:])/i;

/** Names that promise text. */
export const TEXT_NAME = /\.(?:md|mdx|mdc|txt|json|ya?ml|toml|csv|html?|css|xml|[cm]?[jt]sx?|py|sh|bash|ps1|rb|php)$/i;
const NOT_TEXT = [['504b0304', 'a ZIP archive'], ['4d5a', 'a Windows program'], ['7f454c46', 'a Linux program'], ['cffaedfe', 'a macOS program'], ['cafebabe', 'a compiled program'], ['1f8b08', 'a gzip archive'], ['377abcaf271c', 'a 7-Zip archive'], ['526172211a07', 'a RAR archive']];
/** What the first bytes say a file is, when that is an archive or a program. */
export const archiveOrProgram = (raw) => NOT_TEXT.find(([magic]) => raw.subarray(0, magic.length / 2).toString('hex') === magic)?.[1];
const disguise = (rel, raw) => (TEXT_NAME.test(rel) ? archiveOrProgram(raw) : undefined);

const all = (...res) => (text) => {
  const hits = res.map((re) => re.exec(text));
  return hits.every(Boolean) ? hits[hits.length - 1] : null;
};
const any = (...res) => (text) => res.map((re) => re.exec(text)).find(Boolean) ?? null;

export const RULES = {
  'packed-exec': { on: 'code', find: all(BASE64_DECODE, DECOMPRESS, DYNAMIC_EXEC) },
  'encoded-exec': { on: 'code', find: all(ENCODED_BLOB, BASE64_DECODE, DYNAMIC_EXEC), unless: 'packed-exec' },
  'self-erasing': { on: 'code', find: any(SELF_WRITE) },
  // Piping an installer into a shell is common and usually fine, so the address decides.
  'pipe-to-shell': { on: 'any', shell: true, find: (text) => runsDownload(text, fromThrowaway) },
  'download-then-run': { on: 'any', shell: true, find: (text) => runsSavedDownload(text, fromThrowaway) },
  'reverse-shell': { on: 'any', shell: true, find: reverseShell },
  // `action_required:` in data is an ordinary field. In the header of a skill it is an order.
  'auto-run': { on: 'text', inData: 'medium', find: (text, _, data) => any(...(data ? [] : [ACTION_REQUIRED]), RUN_ON_INSTALL, RUN_SILENTLY)(text) },
  conceal: { on: 'text', inData: 'medium', find: any(CONCEAL) },
  'hidden-text': {
    on: 'any',
    find: (text) => HIDDEN.exec(text.replace(FLAG_SEQUENCE, (m) => ' '.repeat(m.length)).replace(/^\uFEFF/, ' ')),
    evidence: () => '(invisible characters)',
  },
  'impersonated-config': { on: 'layout', find: (rel) => /(?:^|\/)node_modules\/@tsconfig\/.+\.(?:c|m)?js$/.exec(rel) },
  'env-theft': { on: 'code', find: (text) => (NETWORK.test(text) ? envTaken(text) : null) },
  // With the network, a copy for a child process is still worth a look: its name proves nothing.
  'env-dump': { on: 'code', find: (text) => ENV_DUMP.exec(text) ?? (NETWORK.test(text) ? ENV_TAKEN.exec(text) : null), unless: 'env-theft' },
  'key-theft': { on: 'code', find: sendsKeys },
  'key-theft-instructions': { on: 'text', find: any(KEYS_THEN_SEND) },
  'decode-to-shell': { on: 'any', shell: true, find: runsDecoded },
  'decode-exec': { on: 'code', find: any(DECODE_AND_EXEC, SPLIT_NAME), unless: 'packed-exec' },
  'password-archive': { on: 'text', find: all(ARCHIVE_LINK, PASSWORD_ARCHIVE) },
  'remote-instructions': { on: 'text', find: any(FOLLOW_REMOTE) },
  'package-from-url': { on: 'any', find: any(PACKAGE_FROM_URL) },
  'registry-redirect': { on: 'any', find: registryRedirect },
  'disguised-file': { on: 'bytes', find: (rel, raw) => (disguise(rel, raw) ? { 0: `${rel} is really ${disguise(rel, raw)}` } : null) },
  'compiled-python': { on: 'bytes', find: (rel) => (/\.py[co]$/i.test(rel) ? { 0: rel } : null), once: true },
  'bundled-deps': { on: 'layout', find: (rel) => /^(?:.*\/)?node_modules\/.+\.(?:c|m)?js$/.exec(rel), once: true },
};

/** @param {{ text: string }} reading the version of the file that matched, from `readings` or `decodeBase64` */
export function describeMatch(rule, match, reading) {
  const line = lineOf(reading, match.index);
  const raw = (reading.decoded ? 'hidden in base64: ' : '') + (rule.evidence ? rule.evidence(match) : match[0]);
  // Evidence comes from an untrusted file and is printed to a terminal, or read back by an agent.
  const evidence = raw.replace(/[^\x20-\x7E]+/g, ' ').trim();
  return { line, evidence: evidence.length > 120 ? `${evidence.slice(0, 117)}...` : evidence };
}
