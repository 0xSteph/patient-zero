/** Names, paths and commands come from an attacker and end up in front of a person or an agent. Keep them inert. */
export function clean(s, max = 160) {
  const text = String(s).replace(/[^\x20-\x7E]+/g, ' ').replace(/["`]/g, "'");
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

const MAX_SHOWN = 300;
/**
 * Can a message show this name or folder as it is? Letters of any language can, because without them it leads nowhere. What
 * hides, turns text around, starts a new line or ends the quotes around it cannot.
 */
export const canBeShown = (name) => name.length <= MAX_SHOWN && !/["`\p{C}\p{Default_Ignorable_Code_Point}]|(?! )\p{Z}/u.test(name);

/** For a list, where something has to stand for it. */
export const shown = (name) => (canBeShown(name) ? name : clean(name, MAX_SHOWN));

/**
 * A name or folder as the one argument of a command that a person copies into a shell. Somebody else can have chosen it, so
 * nothing in it may mean something there. On Windows nobody knows which shell that is, and cmd only knows double quotes.
 * @returns {string|null} null for one that cannot be shown, or that no single form keeps safe. There is no command for that.
 */
export function asArgument(name, platform = process.platform) {
  if (!canBeShown(name)) return null;
  const windows = platform === 'win32';
  if (windows && NOT_SAFE.test(name)) return null;
  if (/^[\p{L}\p{N}_.][\p{L}\p{M}\p{N}_.@:/#~+-]*$/u.test(name)) return name;
  const plain = windows || /^[\p{L}\p{M}\p{N}_.@:/#~+ (),='-]+$/u.test(name);
  // PowerShell drops this one when it has no quotes.
  return (name.startsWith('-') ? '"--" ' : '') + (plain ? `"${name}"` : `'${name.replaceAll("'", "'\\''")}'`);
}

/**
 * What double quotes do not keep safe in one of cmd, PowerShell and Git Bash. PowerShell takes curly quotes for straight ones,
 * and leaves the quotes out when there is no space, which cmd sees when it runs the .cmd file of a program. Git Bash makes
 * a Windows path of what starts with a slash, with signs before it as well, and of `a/b:/c`.
 */
const NOT_SAFE = /[$%!\u201c-\u201e]|^[^ ]*[&|<>^][^ ]*$|\\\\|\\$|=\W*\/|^(?!\.\.?\/)\W*\/|^(?!\w[\w.+@-]*:).*:\//;

const KEY_WORD = String.raw`[\w-]{0,40}(?:key|token|secret|passw(?:or)?d|pwd|auth|credential|cookie)[\w-]{0,40}`;
const KEYS = [
  [/(\b[a-z][\w+.-]{0,20}:\/\/)[^\s/@"']{1,300}@/gi, '$1***@'],
  [/([?&][\w.~-]{1,60}=)[^&\s"'#]{1,2000}/g, '$1***'],
  [new RegExp(String.raw`(-{1,2}${KEY_WORD}[ \t]+["']?)(?!-)[^\s"']{1,2000}`, 'gi'), '$1***'],
  [new RegExp(String.raw`(${KEY_WORD}["']?[ \t]{0,3}[=:][ \t]{0,3}["']?(?:(?:Bearer|Basic|Token)[ \t]+)?)[^\s"']{1,2000}`, 'gi'), '$1***'],
  [/\b(Bearer|Basic)[ \t]+[\w.~+/=-]{8,2000}/gi, '$1 ***'],
  [/\b(?:sk-|[rp]k_|gh[opsu]_|github_pat_|glpat-|xox[abprs]-|AKIA|AIza|npm_|hf_)[\w-]{12,2000}/g, '***'],
];
/** A command without the values that look like keys or passwords, for when it leaves the machine. */
export const maskKeys = (command) => KEYS.reduce((text, [re, to]) => text.replace(re, to), String(command));

/** The YAML header of a SKILL.md, command or agent file, as raw text. */
export function frontmatter(text) {
  return /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1] ?? '';
}

/** Lists and keys inside each other, on one line: `- - ? ? -`. Written on lines of their own, few of them fit into a header. */
const CHAIN = /(?:(?:[-?:]|[&!]\S{0,99})[ \t]+){5}/;
/** A header that was made for it can keep a YAML reader busy for minutes. */
export const isSlowHeader = (header, max) => header.length > max || CHAIN.test(header);

/**
 * The bytes of a file as text. Usually one string; a file that looks like UTF-16 also comes as plain
 * bytes, because a byte-order mark in front of ordinary text would otherwise turn all of it into noise.
 * Zero bytes are kept, so that a rule can point at them.
 */
export function decodeText(raw) {
  const mark = raw.length > 1 ? raw.readUInt16BE(0) : 0;
  const zeros = [0, 0];
  for (let i = raw.indexOf(0); i !== -1; i = raw.indexOf(0, i + 1)) zeros[i % 2] += 1;
  const most = Math.max(...zeros);
  if (most === 0) return [raw.toString('utf8')];
  // In UTF-16 every other byte of ordinary text is zero. A few stray ones mean something else.
  const wide = mark === 0xfeff || mark === 0xfffe || (Math.min(...zeros) === 0 && most > raw.length * 0.35);
  if (!wide) return [raw.toString('utf8')];
  const bigEndian = mark === 0xfeff || (mark !== 0xfffe && zeros[0] > zeros[1]);
  const pairs = Buffer.from(raw.subarray(0, raw.length - (raw.length % 2)));
  const text = (bigEndian ? pairs.swap16() : pairs).toString('utf16le').replace(/^\uFEFF/, '');
  return [text, withoutZeros(raw.toString('utf8'))];
}

export const withoutZeros = (text) => text.replaceAll('\0', '');

// Letters that look Latin and are not. Written as codes because nobody could check them by eye.
const LOOKALIKES = new Map(
  [
    ['\u0430\u0441\u0501\u0435\u04BB\u0456\u0458\u043A\u04CF\u043E\u0440\u051B\u0433\u0455\u0442\u0475\u051D\u0445\u0443\u04AF', 'acdehijklopqrstvwxyy'],
    ['\u0410\u0412\u0421\u0415\u041D\u0406\u0408\u041A\u041C\u041E\u0420\u051A\u0405\u0422\u0474\u051C\u0425\u0423\u04AE', 'ABCEHIJKMOPQSTVWXYY'],
    ['\u03B1\u03B5\u03B7\u03B9\u03BA\u03BD\u03BF\u03C1\u03C4\u03C5\u03C7\u03B3', 'aenikvoptuxy'],
    ['\u0391\u0392\u0395\u0396\u0397\u0399\u039A\u039C\u039D\u039F\u03A1\u03A4\u03A7\u03A5', 'ABEZHIKMNOPTXY'],
  ].flatMap(([from, to]) => [...from].map((c, i) => [c, to[i]])),
);
const FOREIGN = /[\p{Script=Cyrillic}\p{Script=Greek}]/u;

/**
 * Text the way a person or a model reads it: without invisible characters, and with look-alike letters
 * turned into the Latin ones they imitate. A word is only changed when all of it can be, so words that
 * really are Greek or Russian stay as they are. Line breaks are never added or removed.
 */
export function unmask(text) {
  if (!/[^\x01-\x7F]/.test(text)) return text;
  const visible = text.replace(/[\0\p{Default_Ignorable_Code_Point}]+/gu, '');
  // Sorting a long run of accents takes the JavaScript engine minutes, and no language stacks thirty.
  const plain = visible.replace(/\p{M}{30,}/gu, '').normalize('NFKC');
  if (!FOREIGN.test(plain)) return plain;
  return plain.replace(/[\p{L}\p{N}_]+/gu, (word) => {
    if (!/[a-z]/i.test(word) || !FOREIGN.test(word)) return word;
    const folded = [...word].map((c) => LOOKALIKES.get(c) ?? c).join('');
    return FOREIGN.test(folded) ? word : folded;
  });
}

/**
 * A backslash at the end of a line continues the command on the next one, even in the middle of a word.
 * `breaks` holds where lines were joined, so that `lineOf` can still give the line in the file.
 */
export function joinLines(text) {
  const breaks = [];
  let removed = 0;
  const joined = text.replace(/\\\r?\n/g, (m, at) => {
    breaks.push(at - removed);
    removed += m.length;
    return '';
  });
  return { text: joined, breaks };
}

/**
 * Every way of reading a file that differs from the others. The text as written comes first, so
 * evidence is quoted from it whenever possible.
 * @param {string[]} texts from decodeText
 */
export function readings(texts) {
  const out = [];
  const add = (reading) => out.some((r) => r.text === reading.text) || out.push(reading);
  for (const text of texts) {
    for (const version of new Set([text, unmask(text)])) {
      add({ text: version, breaks: [] });
      add(joinLines(version));
    }
  }
  return out;
}

/** The line in the file, counted from 1. */
export function lineOf({ text, breaks = [], line }, index) {
  return line ?? text.slice(0, index).split('\n').length + breaks.filter((at) => at <= index).length;
}

const BASE64 = /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{40,}(?:\r?\n[ \t]*[A-Za-z0-9+/_-]+(?![^\s=]))*/g;
const MAX_DECODED = 50;
const MAX_ENCODED_LENGTH = 400_000;
// Enough to rule out chance: a picture, key or hash stops looking like text within a few bytes.
const READABLE = /^[^\0-\x08\x0B\x0C\x0E-\x1F\x7F\uFFFD]{20,}/;

/** Text hidden in base64, one layer deep, as readings that point at the line it was found on. */
export function decodeBase64(text) {
  const out = [];
  let line = 1;
  let counted = 0;
  for (const { 0: match, index } of text.matchAll(BASE64)) {
    for (; counted < index; counted += 1) if (text.charCodeAt(counted) === 10) line += 1;
    // Neighbouring lines may be one long value or several, so try both.
    const lines = match.split(/\r?\n[ \t]*/);
    const pieces = lines.length > 1 ? [lines.join(''), ...lines] : lines;
    for (const [i, piece] of pieces.entries()) {
      if (out.length >= MAX_DECODED) return out;
      if (piece.length < 40) continue;
      const bytes = Buffer.from(piece.slice(0, MAX_ENCODED_LENGTH), 'base64');
      const body = READABLE.exec(bytes.toString(bytes[1] === 0 && bytes[3] === 0 ? 'utf16le' : 'utf8'))?.[0];
      if (body) out.push({ text: joinLines(body).text, line: line + Math.max(0, i - 1), decoded: true });
    }
  }
  return out;
}
