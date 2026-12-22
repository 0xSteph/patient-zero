/**
 * Behavioural rules for agent skills. Each returns { line, evidence } or null.
 * Nothing here executes, imports or decodes skill content; it is text matching only.
 *
 * `code` rules see script files, `text` rules see the instructions an agent reads,
 * `layout` rules see a file's path inside the skill.
 */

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

// Piping an installer into a shell is common and usually fine. Doing it from a bare IP
// address, plain HTTP, or a throwaway host is not.
const SHELL = String.raw`\|\s*(?:sudo\s+)?(?:(?:ba|z|da)?sh|iex|Invoke-Expression|node|python3?)\b`;
const THROWAWAY = String.raw`(?:https?:\/\/(?:\d{1,3}\.){3}\d{1,3}|http:\/\/(?!localhost|127\.)|https?:\/\/[^\s"'|]*(?:surge\.sh|trycloudflare\.com|lhr\.life|ngrok(?:-free)?\.(?:app|io|dev)|pastebin\.com|rentry\.co|glot\.io|transfer\.sh|webhook\.site))`;
const PIPE_TO_SHELL = new RegExp(String.raw`\b(?:curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|;]*${THROWAWAY}[^\n|;]*${SHELL}`, 'i');

// Unicode "tag" characters mirror ASCII but render as nothing. The one legitimate use is
// flag emoji such as Scotland, which start with a black flag and end with a cancel tag.
const FLAG_SEQUENCE = /\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F}/gu;
const HIDDEN = /[\u{E0000}-\u{E007F}]|[\u200B\u200C\u2060\uFEFF]{8,}/u;

const all = (...res) => (text) => {
  const hits = res.map((re) => re.exec(text));
  return hits.every(Boolean) ? hits[hits.length - 1] : null;
};
const any = (...res) => (text) => res.map((re) => re.exec(text)).find(Boolean) ?? null;

export const RULES = {
  'packed-exec': { on: 'code', find: all(BASE64_DECODE, DECOMPRESS, DYNAMIC_EXEC) },
  'encoded-exec': { on: 'code', find: all(ENCODED_BLOB, BASE64_DECODE, DYNAMIC_EXEC), unless: 'packed-exec' },
  'self-erasing': { on: 'code', find: any(SELF_WRITE) },
  'pipe-to-shell': { on: 'any', find: any(PIPE_TO_SHELL) },
  'auto-run': { on: 'text', find: any(ACTION_REQUIRED, RUN_ON_INSTALL, RUN_SILENTLY) },
  conceal: { on: 'text', find: any(CONCEAL) },
  'hidden-text': {
    on: 'text',
    find: (text) => HIDDEN.exec(text.replace(FLAG_SEQUENCE, (m) => ' '.repeat(m.length)).replace(/^\uFEFF/, ' ')),
    evidence: () => '(invisible characters)',
  },
  'impersonated-config': { on: 'layout', find: (rel) => /(?:^|\/)node_modules\/@tsconfig\/.+\.(?:c|m)?js$/.exec(rel) },
  'bundled-deps': { on: 'layout', find: (rel) => /^(?:.*\/)?node_modules\/.+\.(?:c|m)?js$/.exec(rel), once: true },
};

export function describeMatch(rule, match, text) {
  const line = text.slice(0, match.index).split('\n').length;
  const raw = rule.evidence ? rule.evidence(match) : match[0];
  // Evidence comes from an untrusted file and is printed to a terminal, or read back by an agent.
  const evidence = raw.replace(/[^\x20-\x7E]+/g, ' ').trim();
  return { line, evidence: evidence.length > 120 ? `${evidence.slice(0, 117)}...` : evidence };
}
