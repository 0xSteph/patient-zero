/**
 * Splits a command line the way a shell does. It never runs anything and does not judge: what the
 * parts mean is decided in shell-commands.js and command-paths.js.
 *
 * A mistake here could hide a command inside what looks like text. So anything unusual is marked `odd`,
 * and a command with something odd in it never counts as harmless.
 */

/**
 * @typedef {{ text: string, path: string, inner: Script[], quotes?: boolean, fills?: boolean, given?: boolean, adds?: boolean }} Word
 *   `text` is the word without its quotes. `path` is the same with `$_` (or `$PWD`) in place of what
 *   `$(...)` and backticks fill in, and `inner` holds those commands. `fills` says that a variable is filled in, `given` marks text, not a file name, and `adds` a file behind `>>`
 * @typedef {{ words: Word[], input: Word[], output: Word[], op: string }} Command
 *   `input` and `output` are what follows `<` and `>`, `op` is what comes after the command, such as `|`
 * @typedef {{ text: string, commands: Command[], odd: boolean }} Script
 */

/** Deeper than anyone writes, and safe for the call stack. */
const MAX_DEPTH = 50;
/** Words that braces may make in one command, and the characters in them. */
const MAX_SPREAD = 1_000;
const MAX_SPREAD_TEXT = 1_000_000;
const TOO_MANY = 'its braces stand for too many words';

const BLANK = /(?:[ \t]|\\\n)+/y;
const COMMENT = /#[^\n]*/y;
const OPERATOR = /&&|\|\||\|&|;;&?|;&|[;|]|&(?!>)/y;
const REDIRECT = /(?:\d+|\{\w+\})?(?:<<<|<<-?|<&|<>|<(?!\()|>>|>&|>\||>(?!\()|&>>?)/y;
const PLAIN = /[^ \t\n;|&()<>"'`\\$]+/y;
const PLAIN_IN_QUOTES = /[^"`\\$]+/y;
const PLAIN_IN_BRACES = /[^"'`\\$}]+/y;
/** What makes a list of words in braces. In `{a..c}` nothing but the dots does. */
const BRACE = /[{,}]|\.\.(?!\})/g;
const LETTERS = /^\{(?:([a-z])\.\.([a-z])(?:\.\.-?(\d{1,3}))?|(\d)\.\.\4)\}$/i;
const SETS = /^\w+\+?=/;
/** A calculation such as `$((1 + $n))`, with nothing in it that runs a command. */
const SUM = /\$\(\([\w\s+\-*/%$<>=!&|^~?:,()]{0,200}?\)\)/y;
/** `${NAME}` and `${NAME:-text}`, without quotes or commands in it. */
const VARIABLE = /\$\{(?:[^{}'"`\\\n$]|\$(?![({'"]))*\}/y;
/** `$'a\nb'` */
const ESCAPED = /\$'((?:[^'\\]|\\[\s\S])*)'/y;
const ESCAPE = /\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3})|([\s\S]))/g;
const NAMED = { n: '\n', r: '\r', t: '\t' };
const letter = (_, x, u, U, octal, c) => {
  if (c !== undefined) return NAMED[c] ?? c;
  const code = octal ? Number.parseInt(octal, 8) : Number.parseInt(x ?? u ?? U, 16);
  return code > 0x10ffff ? '' : String.fromCodePoint(code);
};

/** @returns {Script} */
export const parse = (text) => reader(text, 0).script(false);

/** @param {{ words: number, text: number }} spread what braces have made so far */
function reader(src, depth, spread = { words: 0, text: 0 }) {
  let i = 0;
  /** Some `${` has no end, so nobody looks for one again. */
  let endless = false;
  const take = (re) => {
    re.lastIndex = i;
    const m = re.exec(src);
    if (m) i = re.lastIndex;
    return m;
  };

  /** Commands up to the end, or up to the bracket that closes the `$(` before them. */
  function script(inBrackets) {
    const start = i;
    const commands = [];
    const waiting = [];
    let odd = false;
    let brackets = 0;
    let cases = 0;
    /** Is there nothing but `x=1` before this word? */
    let inFront = true;
    let now = { words: [], input: [], output: [], op: '' };
    const note = (w) => {
      odd ||= Boolean(w.odd);
      delete w.odd;
      if (w.text.endsWith('\r')) [w.text, w.path] = [w.text.replace(/\r+$/, ''), w.path.replace(/\r+$/, '')];
      return w;
    };
    const end = (op) => {
      now.op = op;
      inFront = true;
      const first = now.words[0]?.text;
      if (first === 'case') cases += 1;
      if (first === 'esac') cases -= 1;
      // An operator by itself is kept, because `(a; b) | sh` has one after the bracket.
      commands.push(now);
      now = { words: [], input: [], output: [], op: '' };
    };
    const done = (stop) => {
      end('');
      return { text: src.slice(start, stop), commands: commands.filter((c) => c.op || c.words.length + c.input.length + c.output.length > 0), odd };
    };

    for (;;) {
      take(BLANK);
      if (i >= src.length) {
        if (inBrackets) odd = true;
        return done(src.length);
      }
      const c = src[i];
      if (c === '\n') {
        i += 1;
        end('\n');
        for (const w of waiting.splice(0)) odd = readText(w, inBrackets) || odd;
      } else if (c === '#') take(COMMENT);
      else if (c === '(') {
        // `((` is a calculation, where `<<` does not mean what it means elsewhere.
        if (src[i + 1] === '(') odd = true;
        brackets += 1;
        i += 1;
        end('(');
      } else if (c === ')') {
        const first = now.words[0]?.text;
        const inCase = cases + (first === 'case' ? 1 : 0) - (first === 'esac' ? 1 : 0) > 0;
        i += 1;
        if (inBrackets && brackets === 0 && !inCase) return done(i - 1);
        if (brackets > 0) brackets -= 1;
        end(')');
      } else {
        const op = take(OPERATOR)?.[0];
        if (op) {
          end(op);
          continue;
        }
        const redirect = take(REDIRECT)?.[0].replace(/^(?:\d+|\{\w+\})/, '');
        if (!redirect) {
          now.words.push(...words(inFront).map(note));
          inFront &&= SETS.test(now.words.at(-1)?.text ?? '');
          continue;
        }
        take(BLANK);
        const w = note(word());
        if (redirect === '<<<') now.input.push({ ...w, given: true });
        else if (redirect.startsWith('<<')) {
          const text = { text: '', path: '', inner: [], given: true };
          now.input.push(text);
          waiting.push({ text, name: w.text, live: !w.quotes, tabs: redirect === '<<-' });
        } else if (/&$/.test(redirect) && /^\d*-?$/.test(w.text)) continue; // 2>&1
        // `<>` opens a file for both.
        else (redirect.startsWith('<') && redirect !== '<>' ? now.input : now.output).push(/>>/.test(redirect) ? { ...w, adds: true } : w);
      }
    }
  }

  /** The lines after `<<EOF`. They end where the shell ends them, to the letter: anything else would let text and commands trade places. */
  function readText({ text: into, name, live, tabs }, inBrackets) {
    const from = i;
    let odd = false;
    let stop = src.length;
    for (;;) {
      if (i >= src.length) {
        odd = true;
        break;
      }
      const newline = src.indexOf('\n', i);
      const end = newline === -1 ? src.length : newline;
      const skipped = tabs ? /^\t*/.exec(src.slice(i, end))[0].length : 0;
      if (src.startsWith(name, i + skipped)) {
        const after = i + skipped + name.length;
        if (after === end || (inBrackets && src[after] === ')')) {
          odd = after !== end;
          stop = i;
          i = odd ? after : Math.min(end + 1, src.length);
          break;
        }
      }
      i = end + 1;
    }
    into.text = src.slice(from, stop);
    into.path = into.text;
    if (live) {
      const { inner, odd: strange } = reader(into.text, depth + 1, spread).text();
      into.inner = inner;
      odd ||= Boolean(strange);
    }
    return odd;
  }

  /**
   * The next word, or all that braces make of it: `{cp,"x y",z}` is a whole command. A shell does that first, to the text as it is written.
   * In front of a command `x={a,b}` stays as it is. Behind one, such as `export`, most shells read it as `x=a x=b`, so it is both there.
   */
  function words(inFront) {
    const start = i;
    const marks = [];
    const w = word(marks);
    const sets = SETS.test(w.text);
    const lists = inFront && sets ? [] : braces(src, marks);
    if (lists.length === 0) return [w];
    const all = spelledOut(src, start, i, lists).filter(Boolean);
    spread.words += all.length;
    spread.text += all.reduce((sum, text) => sum + text.length, 0);
    if (spread.words > MAX_SPREAD || spread.text > MAX_SPREAD_TEXT) throw new Error(TOO_MANY);
    const made = all.map((text) => reader(text, depth, spread).word());
    if (w.odd && made.length > 0) made[0].odd = true;
    return sets ? [w, ...made] : made;
  }

  /**
   * @param {number[]} [marks] gets the places of `{`, `,`, `..` and `}` without quotes, and -1 for a `{` that starts no list
   * @param {boolean} [inBraces] whether this is what stands in `${`, where only a `}` ends it
   */
  function word(marks = [], inBraces = false) {
    const w = { text: '', path: '', inner: [], quotes: false };
    while (i < src.length && !(inBraces && (endless || src[i] === '}'))) {
      const from = i;
      const plain = take(inBraces ? PLAIN_IN_BRACES : PLAIN)?.[0];
      if (plain !== undefined) {
        for (const m of plain.matchAll(BRACE)) marks.push(from + m.index);
        add(w, plain);
        continue;
      }
      const c = src[i];
      if (c === '\\') {
        // A line that ends in a backslash goes on in the next one, also inside a word.
        if (src[i + 1] !== '\n') add(w, src[i + 1] ?? '');
        w.quotes = true;
        i += 2;
      } else if (c === "'") {
        const end = src.indexOf("'", i + 1);
        if (end === -1) w.odd = true;
        add(w, src.slice(i + 1, end === -1 ? undefined : end));
        w.quotes = true;
        i = end === -1 ? src.length : end + 1;
      } else if (c === '"') {
        i += 1;
        w.quotes = true;
        if (!inQuotes(w, true)) w.odd = true;
      } else if (c === '$' && src[i + 1] === '"') i += 1;
      else if (c === '$' && src[i + 1] === "'") {
        const m = take(ESCAPED);
        if (!m) {
          w.odd = true;
          i += 1;
        } else add(w, m[1].replace(ESCAPE, letter));
        w.quotes = true;
      } else if (c === '$' || c === '`') dollar(w, marks);
      else if ((c === '<' || c === '>') && src[i + 1] === '(') command(w, i + 2);
      else break;
    }
    return w;
  }

  /** Text in which a shell still fills things in, up to the closing quote. */
  function inQuotes(w, closes) {
    while (i < src.length) {
      const plain = take(PLAIN_IN_QUOTES)?.[0];
      if (plain !== undefined) add(w, plain);
      else if (src[i] === '"') {
        i += 1;
        if (closes) return true;
        add(w, '"');
      } else if (src[i] === '\\') {
        const next = src[i + 1] ?? '';
        if (next !== '\n') add(w, '$`"\\'.includes(next) ? next : `\\${next}`);
        i += 2;
      } else dollar(w);
    }
    return !closes;
  }

  /** At a `$` or a backtick. Without `marks` it stands in quotes. */
  function dollar(w, marks = null) {
    if (src[i] === '`') {
      let end = i + 1;
      while (end < src.length && src[end] !== '`') end += src[end] === '\\' ? 2 : 1;
      if (end >= src.length) w.odd = true;
      const body = src.slice(i + 1, end).replace(/\\([$`\\])/g, '$1');
      if (depth < MAX_DEPTH) fill(w, src.slice(i, end + 1), reader(body, depth + 1, spread).script(false));
      else w.odd = true;
      i = end + 1;
      return;
    }
    const plain = take(SUM)?.[0];
    if (plain !== undefined) return add(w, plain, '$_');
    if (src[i + 1] === '(') {
      if (src[i + 2] === '(') w.odd = true;
      return command(w, i + 2);
    }
    w.fills = true;
    const name = take(VARIABLE)?.[0];
    if (name !== undefined) return add(w, name);
    if (src[i + 1] === '{' || src[i + 1] === '[') w.odd = true;
    if (marks && src[i + 1] === '{' && variable(w, marks)) return;
    add(w, '$');
    i += 1;
  }

  /** `${x:-"a b"}` up to its `}`, with the quotes, blanks and commands in it. */
  function variable(w, marks) {
    if (endless || depth >= MAX_DEPTH) return false;
    const start = i;
    const inner = [];
    i += 2;
    depth += 1;
    const inside = word(inner, true);
    depth -= 1;
    endless ||= i >= src.length;
    if (endless) {
      i = start;
      return false;
    }
    i += 1;
    add(w, `\${${inside.text}}`, `\${${inside.path}}`);
    w.inner.push(...inside.inner);
    // For the variable the first `}` is the end. For the braces around it each `{` in there still takes one of its own.
    for (const at of inner) if (at < 0 || src[at] === '{') marks.push(-1);
    return true;
  }

  /** The commands in `$(...)`, `<(...)` or `>(...)`, which start at `from`. */
  function command(w, from) {
    const start = i;
    i = from;
    if (depth >= MAX_DEPTH) {
      w.odd = true;
      return add(w, src.slice(start, from));
    }
    depth += 1;
    const inner = script(true);
    depth -= 1;
    fill(w, src.slice(start, i), inner);
  }

  function fill(w, raw, inner) {
    add(w, raw, /^\s*(?:pwd|Get-Location)\s*$/i.test(inner.text) ? '$PWD' : '$_');
    w.inner.push(inner);
    w.odd ||= inner.odd;
  }

  const add = (w, text, path = text) => {
    w.text += text;
    w.path += path;
  };
  const text = () => {
    const w = { text: '', path: '', inner: [] };
    inQuotes(w, false);
    return w;
  };
  return { script, text, word };
}

/**
 * Each `{a,b}` in a text, as the places of its `{`, of its commas and of its `}`, and each `{a..c}` with its letters.
 * `{}`, `{a}` and `{1..3}` are none. In `{a},b}` the first `}` ends nothing, because no comma came before it.
 */
function braces(text, marks) {
  const out = [];
  const open = [];
  /** The first `{a}` that a comma can still make a list of. One inside another `{` ends with that one. */
  let waiting = null;
  for (const at of marks) {
    const list = open.length > 0 ? open.at(-1) : waiting;
    if (at < 0) open.push(null);
    else if (text[at] === '{') open.push([at]);
    else if (text[at] === ',') list?.push(at);
    else if (text[at] === '.') list && (list.dots = true);
    else {
      if (open.length > 0) open.pop();
      else if (list?.length > 1 || list?.dots) waiting = null;
      if (!list) continue;
      if (list.length > 1) out.push([...list, at]);
      else if (list.dots) out.push(...lettersIn(text, list[0], at));
      else if (open.length === 0) waiting ??= list;
    }
  }
  // Each comma makes at least one more word.
  if (out.reduce((sum, places) => sum + places.length - 2, 0) > MAX_SPREAD) throw new Error(TOO_MANY);
  return out.sort((a, b) => a[0] - b[0]);
}

/** `{a..c}`, which can spell a name. Of the numbers only one by itself does, as in `p{0..0}`, and others can be a million. */
function lettersIn(text, from, to) {
  const [, first, last, step, digit] = LETTERS.exec(to - from < 15 ? text.slice(from, to + 1) : '') ?? [];
  if (digit) return [Object.assign([from, to], { letters: [digit] })];
  if (!first) return [];
  const [a, b] = [first, last].map((c) => c.charCodeAt(0));
  const all = Array.from({ length: Math.floor(Math.abs(b - a) / (Number(step) || 1)) + 1 }, (_, n) => String.fromCharCode(a + Math.sign(b - a) * n * (Number(step) || 1)));
  return [Object.assign([from, to], { letters: all.filter((c) => /[a-z]/i.test(c)) })];
}

/** Every text that the part from `start` to `end` stands for. */
function spelledOut(text, start, end, lists) {
  let out = [''];
  let from = start;
  for (const places of lists) {
    // bash leaves `{}` alone at the start of a text, whatever comes behind it.
    if (places[0] < from || places.at(-1) >= end || (places[0] === from && text[from + 1] === '}')) continue;
    const before = text.slice(from, places[0]);
    const choices = places.letters ?? places.slice(1).flatMap((to, n) => spelledOut(text, places[n] + 1, to, lists));
    if (out.length * choices.length > MAX_SPREAD) throw new Error(TOO_MANY);
    out = out.flatMap((a) => choices.map((b) => a + before + b));
    from = places.at(-1) + 1;
  }
  return out.map((a) => a + text.slice(from, end));
}

// ---------- PowerShell ----------

const PS_ASSIGN = /\$(env:|\w+:)?(\w+)[ \t]*[-+*/]?=(?!=)[ \t]*/iy;
const PS_VALUE = /\$(?:\w+:)?\w+(?:\.\w+|\[[\w$]*\])*(?![\w.(:[])/y;
const PS_FOREACH = /foreach\s*\(\s*\$(\w+)\s+in\s/iy;
/** Only read, and are called without a command. */
const PS_READS = /\[(?:System\.)?IO\.(?:File|Directory)\]::(?:Exists|ReadAllText|ReadAllLines|ReadAllBytes|ReadLines|GetFiles)\(/iy;
const PS_TEXT = /@(['"])[ \t]*\n/y;
/** `Join-Path a b`, when its parts are plain. A word in quotes takes its place. */
const PS_PART = String.raw`(?:-\w*Path\s+)?(?:"[\w.$:/~ -]*"|'[\w.:/~ -]*'|[\w.$:/~][\w.$:/~-]*)`;
const PS_JOIN = String.raw`Join-Path((?:\s+${PS_PART}){1,6})(?:\s+-Resolve)?`;
const PS_JOINED = new RegExp(String.raw`\(\s*${PS_JOIN}\s*\)(?=[\s;)|,]|$)`, 'iy');
/** `("$HOME/x")` and `($HOME + '/x')` */
const PS_SUM = /\(\s*((?:(?:"[\w.$:/~ -]*"|'[\w.:/~ -]*'|\$(?:\w+:)?\w+)\s*(?:\+\s*(?=["'$])|(?=\)))){1,8})\)(?=[\s;)|,]|$)/iy;
const summed = (parts) => `"${[...parts.matchAll(/"([^"]*)"|'([^']*)'|\$([\w:]+)/g)].map((m) => m[1] ?? m[2] ?? `\${${m[3]}}`).join('')}"`;
const PS_JOINS = new RegExp(String.raw`${PS_JOIN}(?=[ \t]*(?:[;\n]|$))`, 'iy');
const joined = (parts) => `"${[...parts.matchAll(/"([^"]*)"|'([^']*)'|(?<!\S)(?!-)(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]).join('/')}"`;
const PS_AFTER_BRACKET = /\)(?:\.\w+)*(?![\w(])(?:[ \t]*(?=-\w))?/y;

/**
 * The same command, written the way `parse` reads. In PowerShell a backslash is part of a path, a
 * backtick is the escape, a comma separates words, a block in braces is code, and a line can start with
 * a value instead of a command, such as `$x` or `'a', 'b'`. It becomes `: value`, a command that does nothing.
 */
export function fromPowerShell(raw) {
  const src = raw.replace(/\r\n?/g, '\n').replace(/\\/g, '/');
  /** One entry per open quote or `$(`, with the number of open brackets in it. */
  const stack = [{ quote: false, open: 0 }];
  /** Quotes of a long text that never ends, so that nobody looks for the end again. */
  const endless = new Set();
  let out = '';
  let i = 0;
  /** Is this where a command could start? */
  let start = true;
  /** The variable that this list of values goes to, as in `$x = 'a', 'b'`. */
  let list = '';
  const take = (re) => {
    re.lastIndex = i;
    const m = re.exec(src);
    if (m) i = re.lastIndex;
    return m;
  };
  const put = (text, used = 1) => {
    out += text;
    i += used;
  };

  while (i < src.length) {
    const top = stack.at(-1);
    const c = src[i];
    if (src.startsWith('$(', i)) {
      stack.push({ quote: false, open: 0 });
      put('$(', 2);
      start = true;
      continue;
    }
    if (top.quote) {
      if (c === '`') put(`\\${src[i + 1] ?? ''}`, 2);
      else if (src.startsWith('""', i)) put('\\"', 2);
      else {
        if (c === '"') stack.pop();
        put(c);
      }
      continue;
    }
    if (/[ \t]/.test(c)) {
      put(c);
      continue;
    }
    const first = start;
    start = false;
    if (first) list = '';
    let m;
    if (c === '`') put(`\\${src[i + 1] ?? ''}`, 2);
    else if (c === '"') {
      if (first) out += ': ';
      stack.push({ quote: true, open: 0 });
      put(c);
    } else if (c === "'") {
      const text = take(/'(?:[^']|'')*'?/y)[0];
      if (first) out += ': ';
      out += text.length > 1 && text.endsWith("'") ? `'${text.slice(1, -1).replace(/''/g, "'\\''")}'` : text;
    } else if (c === '@') {
      const from = i;
      m = take(PS_TEXT);
      const end = m && !endless.has(m[1]) ? src.indexOf(`\n${m[1]}@`, i - 1) : -1;
      if (end === -1) {
        if (m) endless.add(m[1]);
        i = from;
        // `@(` and `@{` are lists. Their bracket is read next.
        put(/[({]/.test(src[i + 1] ?? '') ? '' : c);
        start = first;
      } else {
        const body = src.slice(i, end);
        if (first) out += ': ';
        out += m[1] === "'" ? `'${body.replace(/'/g, "'\\''")}'` : `"${body.replace(/`/g, '\\').replace(/(?<!\\)"/g, '\\"')}"`;
        i = end + 3;
      }
    } else if (src.startsWith('<#', i)) {
      const end = src.indexOf('#>', i + 2);
      i = end === -1 ? src.length : end + 2;
      start = first;
    } else if (c === '#' && (i === 0 || /[\s;{}()|&]/.test(src[i - 1]))) {
      take(COMMENT);
      start = first;
    } else if (first && take(/\.(?=["'$]|\s+[^\s(])/y)) out += '&'; // Both start a program by any name.
    else if (first && take(/-not(?![\w-])/iy)) [out, start] = [`${out}! `, true];
    // Bash would read `$x[1]` as `$x` and a `[1]`.
    else if (!first && (m = take(/\$(?!_\b)(\w+)\[([\w$-]{0,20})\]/y))) out += `\${${m[1]}[${m[2]}]}`;
    else if (src.startsWith('${', i)) out += take(/\$\{[^}]*\}?/y)[0];
    else if (c === '{' || c === '}') {
      put(' ; ');
      start = true;
    } else if (take(/,\s*/y)) out += list && stack.length === 1 && top.open === 0 ? ` ${list}=` : ' ';
    else if (c === '(' && (m = take(PS_JOINED))) out += (first ? ': ' : '') + joined(m[1]);
    else if (c === '(') {
      top.open += 1;
      put(c);
      start = true;
    } else if (c === ')') {
      if (top.open === 0 && stack.length > 1) {
        stack.pop();
        put(c);
        continue;
      }
      if (top.open > 0) top.open -= 1;
      // `(...).Length -gt 5`
      m = take(PS_AFTER_BRACKET);
      if (!m) put(c);
      else out += /[ \t]$/.test(m[0]) ? ') ; : ' : ')';
    } else if ((m = take(/&&|\|\||[;|\n]/y))) {
      out += m[0];
      start = true;
    } else if ((c === '&' || (first && c === '.')) && /^.\s*\(/.test(src.slice(i, i + 20))) {
      // `& (Get-Item x.ps1)` runs whatever comes out of the brackets.
      put(' ; .run ');
      // The file itself, when its name is there.
      const at = i;
      i += /^\s*/.exec(src.slice(i))[0].length;
      if ((m = take(PS_JOINED))) out = `${out.slice(0, -5)}${joined(m[1])}`;
      else if ((m = take(PS_SUM))) out = `${out.slice(0, -5)}${summed(m[1])}`;
      else i = at;
    } else if (take(/-wo\w*(?::|\s+)(?=\()/iy)) {
      // `-WorkingDirectory (Resolve-Path x)`: the folder is made of the paths in the brackets, which are read next.
      const paths = src.slice(i, i + 300).split(')', 1)[0].match(/[\w.:~-]*[$/~][\w.:$/~-]*/g);
      out += `-WorkingDirectory ${(m = take(PS_SUM)) ? summed(m[1]) : `"${paths?.join('') ?? '$_'}" `}`;
    } else if (first && (m = take(PS_ASSIGN))) {
      start = !/["'$@\d]/.test(src[i] ?? '');
      // Windows does not care about the letter case of these.
      const name = m[1]?.toLowerCase() === 'env:' ? m[2].toUpperCase() : m[2];
      if ((m = take(PS_JOINS))) [out, start] = [`${out}${name}=${joined(m[1])}`, false];
      else out += start ? `${name}=_ ; ` : `${(list = name)}=`;
    } else if (first && (m = take(PS_VALUE))) out += `: ${m[0]}`;
    else if (first && /^[%?]\s*\{/.test(src.slice(i, i + 20))) put('ForEach-Object');
    else if (first && take(PS_READS)) {
      out += '( : ';
      top.open += 1;
    } else if (first && (m = take(PS_FOREACH))) {
      out += `for ${m[1]} in _ ; ( `;
      top.open += 1;
      start = true;
    } else if (take(/\.(?:Delete|MoveTo)(?=\()/iy)) out += ' ; .delete';
    else if (take(/\.\w+(?=\()/y)) out += ' ; .method'; // Calling a method can do anything.
    else out += take(/[^\s"'`$@<#{},();|&.]+|[\s\S]/y)[0];
  }
  return out;
}
