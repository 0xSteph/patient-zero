/**
 * Works out which files `find` acts on, from the words of the command alone. What nobody can know here, such as how old a
 * file is, can go both ways. So the answer is yes when it could reach a file, and no only when it cannot.
 */

/**
 * One file or folder that `find` comes to. `path` is the way `find` writes it. When `open`, nobody knows how that starts.
 * @typedef {{ name: string, path: string, open?: boolean, kind: 'f'|'d'|'?' }} Stop
 * @typedef {{ tree: object, min: number, max: number, deep: boolean, noDots?: boolean }} Finds plain data, so that two of them can be compared as text
 */

/** More ways to write one name than anybody uses. */
const MAX_NAMES = 100;

/**
 * Patterns for `-iname` that fit at least the names that this part of a regular expression fits. `^` and `$` are left in it.
 * @returns {string[]|null} null when that takes more than a look
 */
function looseNames(text) {
  let i = 0;
  const join = (heads, tails) => {
    if (heads.length * tails.length > MAX_NAMES) throw new Error('too many');
    return heads.flatMap((a) => tails.map((b) => a + b));
  };
  const one = () => {
    const sign = text[i];
    i += 1;
    if (sign === '(') {
      if (text[i] === '?' && text.slice(i, i + 2) !== '?:') throw new Error('not known');
      if (text[i] === '?') i += 2;
      const inside = some();
      if (text[i] !== ')') throw new Error('no end');
      i += 1;
      return inside;
    }
    if (sign === '[') {
      const [whole] = /^\^?\]?(?:\\.|\[:\w+:\]|[^\]\\])*\]/.exec(text.slice(i)) ?? [];
      if (!whole) throw new Error('no end');
      i += whole.length;
      return [/^\^?[\w.,-]+\]$/.test(whole) ? `[${whole}` : '?'];
    }
    if (sign === '.') return ['?'];
    if (sign !== '\\') return [sign];
    const next = text[i] ?? '';
    i += 1;
    // `\x2e` and `\p{L}`
    if (/[xuUpP]/.test(next)) throw new Error('not known');
    return /[bB<>AzZ]/.test(next) ? [''] : /[\w*?[\]{}\\]/.test(next) || next === '' ? ['?'] : [next];
  };
  const row = () => {
    let out = [''];
    while (i < text.length && !/[|)]/.test(text[i])) {
      let own = one();
      const [times] = /^(?:[*+?]|\{\d*,?\d*\})[?+]?/.exec(text.slice(i)) ?? [''];
      i += times.length;
      if (times[0] === '?') own = ['', ...own];
      else if (times[0] === '+') own = own.map((x) => `${x}*`);
      else if (times) own = ['*'];
      out = join(out, own);
    }
    return out;
  };
  const some = () => {
    const out = row();
    while (text[i] === '|') {
      i += 1;
      out.push(...row());
      if (out.length > MAX_NAMES) throw new Error('too many');
    }
    return out;
  };
  if (text.length > 200) return null;
  try {
    const out = some();
    return i === text.length ? out : null;
  } catch {
    return null;
  }
}

/** What a regular expression such as `^a.*\.(js|ts)$` stands for, as patterns for the whole name, or null. */
function asNames(text) {
  const out = looseNames(text)?.map((name) => {
    const [, start, own, end] = /^(\^?)(.*?)(\$?)$/s.exec(name);
    return /[\^$]/.test(own.replace(/\[\^/g, '[')) ? null : `${start ? '' : '*'}${own}${end ? '' : '*'}`.replace(/\*{2,}/g, '*');
  });
  return !out || out.some((name) => name === null || name === '*') ? null : out;
}

/** What the names end in that fit a regular expression for a whole path, such as `.*\.\(js\|ts\)`, or null when that takes more than a look at its end. */
function endingsOf(pattern) {
  if (/\$[\w({]|[`%]|\\[+?'`]/.test(pattern)) return null;
  const [, end] = /^(?:[^|\\]|\\[^|])*?\\\.((?:[^\\/.]|\\[^./])*)$/.exec(pattern) ?? [];
  // Some kinds write `(` for a letter and `\(` for a bracket, and others the other way round.
  return end ? (asNames(`^${end.replace(/\\([(|){}])/g, '$1').replace(/\$$/, '')}$`)?.filter((name) => name !== '') ?? null) : null;
}

/** Tests with one word behind them. What they say depends on the file. */
const WITH_VALUE = /^-(?:[aBcm](?:min|time)|anewer|cnewer|newer\w*|context|flags|fstype|gid|group|i?lname|inum|links|perm|samefile|size|uid|used|user|xattrname|xtype)$/;
/** These say nothing about a file. */
const ALWAYS = /^-(?:true|noleaf|nowarn|warn|follow|mount|xdev|x|daystart|ignore_readdir_race|noignore_readdir_race|quit)$/;
const PRINTS = /^-(?:print0?|ls|printf|fprint0?|fprintf|fls)$/;
/** How many words come behind those. */
const PRINT_VALUES = { '-printf': 1, '-fprint': 1, '-fprint0': 1, '-fls': 1, '-fprintf': 2 };
const OPENS = /^\\?\($/;
const CLOSES = /^\\?\)$/;
/** Deeper than anybody writes. */
const MAX_DEPTH = 40;

/**
 * @param {import('./shell-syntax.js').Word[]} words what comes after the folders where it starts
 * @param {(words: import('./shell-syntax.js').Word[], deletes: boolean) => boolean} changes does `-delete`, or the program behind `-exec`, change what it is given?
 * @param {boolean} [prints] is what it prints what matters, because another program gets it?
 * @returns {Finds}
 */
export function readFind(words, changes, prints = false) {
  const out = { tree: null, min: 0, max: Infinity, deep: false };
  const texts = words.map((w) => w.text);
  let [i, depth, acts] = [0, 0, false];
  const value = () => words[(i += 1)];

  const test = () => {
    const word = texts[i];
    const act = (yes, more) => {
      acts = true;
      return { act: yes, is: true, ...more };
    };
    const [, fold, kind] = /^-(i?)(name|path|wholename)$/.exec(word) ?? [];
    if (kind) {
      const { path: pattern = '', quotes = false, fills = false, inner = [] } = value() ?? {};
      return { [kind === 'name' ? 'name' : 'path']: pattern, fold: fold !== '', quotes, fills: fills || inner.length > 0 };
    }
    if (word === '-type') return { type: value()?.text ?? '' };
    if (/^-i?regex$/.test(word)) {
      const endings = endingsOf(value()?.path ?? '');
      return { all: [{ is: null }, ...(endings ? [{ some: endings.map((e) => ({ name: `*.${e}`, fold: true })) }] : [])] };
    }
    if (word === '-prune') return { prune: true, is: true };
    if (word === '-delete') {
      out.deep = true;
      return act(changes([], true), { deletes: true });
    }
    if (/^-(?:exec|ok)(?:dir)?$/.test(word)) {
      const from = i + 1;
      do i += 1;
      while (i < texts.length && texts[i] !== ';' && !(texts[i] === '+' && texts[i - 1] === '{}'));
      return act(changes(words.slice(from, i), false) || prints, { is: texts[i] === '+' ? true : null });
    }
    if (PRINTS.test(word)) {
      i += PRINT_VALUES[word] ?? 0;
      return act(prints);
    }
    if (/^-(?:max|min)depth$/.test(word)) {
      const n = Number(value()?.text || NaN);
      out[word === '-maxdepth' ? 'max' : 'min'] = n >= 0 ? n : word === '-maxdepth' ? Infinity : 0;
      return { is: true };
    }
    // On a Mac, `-depth 1` is a test.
    if (word === '-depth' && /^[-+]?\d+$/.test(texts[i + 1])) return { is: null, skip: value() && undefined };
    if (word === '-depth' || word === '-d') {
      out.deep = true;
      return { is: true };
    }
    if (word === '-regextype') i += 1;
    if (word === '-regextype' || ALWAYS.test(word)) return { is: true };
    // The files that matter here have something in them.
    if (word === '-empty' || word === '-false') return { is: false };
    if (WITH_VALUE.test(word)) i += 1;
    return { is: null };
  };
  const one = () => {
    let not = false;
    for (; /^(?:!|-not)$/.test(texts[i]); i += 1) not = !not;
    let node = { is: null };
    if (OPENS.test(texts[i])) {
      depth += 1;
      if (depth > MAX_DEPTH) throw new Error('too deep');
      i += 1;
      node = list();
      depth -= 1;
      i += 1;
    } else if (i < texts.length && !CLOSES.test(texts[i])) {
      node = test();
      i += 1;
    }
    return not ? { not: node } : node;
  };
  const row = (next, sign, kind) => {
    const all = [next()];
    while (sign.test(texts[i] ?? '')) {
      i += 1;
      all.push(next());
    }
    return all.length > 1 ? { [kind]: all } : all[0];
  };
  const both = () => {
    const all = [];
    while (i < texts.length && !/^(?:-o|-or|,)$/.test(texts[i]) && !CLOSES.test(texts[i])) {
      if (/^-(?:a|and)$/.test(texts[i])) i += 1;
      else all.push(one());
    }
    return { all };
  };
  const list = () => row(() => row(both, /^-(?:o|or)$/, 'some'), /^,$/, 'each');

  try {
    out.tree = list();
  } catch {
    out.tree = null;
  }
  // Brackets that do not fit are a mistake, or something that is not known here. Then each action in it can act on anything.
  if (!out.tree || i < texts.length) {
    let act = prints;
    for (i = 0; i < texts.length; i += 1) act = Boolean(test().act) || act;
    Object.assign(out, { tree: { act, is: null }, min: 0, max: Infinity, deep: true });
  }
  // Without an action, it prints what the whole condition is true for.
  if (prints && !acts) out.tree = { all: [out.tree, { act: true, is: true }] };
  return out;
}

/** The patterns that `a.{js,ts}` stands for, or null when those are too many. */
function withoutBraces(text) {
  let out = [text];
  for (let n = 0; n < 20 && out.some((t) => t.includes('{')); n += 1) {
    out = out.flatMap((t) => {
      const [all, inside] = /\{([^{}]*)\}/.exec(t) ?? [];
      return all ? inside.split(',').map((part) => t.replace(all, () => part)) : [t];
    });
    if (out.length > MAX_NAMES) return null;
  }
  return out.some((t) => /[{}]/.test(t)) ? null : [...new Set(out)];
}

/** Options of `fd` with a value in the next word. After a letter that takes one, the rest of the word is the value. */
const FD_VALUES = /^(?:-[^tdeESocjC-]*[tdESocj]|--(?:type|max-depth|maxdepth|min-depth|exact-depth|exclude|size|owner|color|threads|changed-within|changed-before|changed-after|change-newer-than|change-older-than|newer|older|max-results|path-separator|ignore-file|format|batch-size|and|max-buffer-time))$/;
const FD_ENDING = /^(?:-[^tdeESocjC-]*e|--extension(?==|$))=?(.+)?$/s;
const FD_FOLDER = /^(?:-[^tdeESocjC-]*C|--(?:base-directory|search-path)(?==|$))=?(.+)?$/s;

/** With `-p '\.claude/skills'`, all that is in this folder fits as well. */
function folderIn(pattern) {
  const text = pattern.replace(/^\^|^.*\.\*\//, '');
  const [plain] = /^(?:[\w.@/-]|\\\.)*/.exec(text);
  // In `src/.*js` only the folder is plain.
  return (plain === text ? plain : plain.replace(/[^/]*$/, '')).replace(/\\/g, '').replace(/\/$/, '') || null;
}

/**
 * The words of `fd` in front of `-x`. The first one that belongs to no option is the pattern, and folders come behind it.
 * @param {string[]} words
 * @returns {{ patterns: string[]|null, folders: string[], endings: string[], under: string|null, inside: string|null, hidden: boolean }} a name has to fit one of the `patterns` for
 *   `-iname`, which are null when nobody can tell. All in the folder `under` fits too. `hidden` when it goes into folders with a dot in front as well
 */
export function readFd(words) {
  const [endings, bases, free] = [[], [], []];
  let [isGlob, isFixed, isPath, isPlain, hidden] = [false, false, false, false, false];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    const [option, list] = [[FD_ENDING, endings], [FD_FOLDER, bases]].map(([re, to]) => [re.exec(word), to]).find(([is]) => is) ?? [];
    if (isPlain || !word.startsWith('-')) free.push(word);
    else if (word === '--') isPlain = true;
    else {
      const [letters] = /^-[^-tdeESocjC]*/.exec(word);
      isGlob ||= letters.includes('g') || word === '--glob';
      isFixed ||= letters.includes('F') || word === '--fixed-strings';
      isPath ||= letters.includes('p') || word === '--full-path';
      hidden ||= /[Hu]/.test(letters) || /^--(?:hidden|unrestricted)$/.test(word);
      if (option) list.push(option[1] ?? words[(i += 1)] ?? '');
      else if (FD_VALUES.test(word)) i += 1;
    }
  }
  const [asked = '', ...folders] = free;
  // One with a slash is a mistake, and only the shell knows how many words a variable is.
  const isOpen = /\$[\w({]|`/.test(asked);
  const isFolder = !isPath && /\/|^~|^[a-z]:/i.test(asked);
  if (isOpen && folders.length === 0) folders.push('.');
  if (isOpen || isFolder) folders.push(asked);
  const isAny = /^(?:\.|\^|\.\*)?$/.test(asked) && !isFixed;
  // With `-p` it has to fit the whole path, so the part behind the last `/` is about the name.
  const [, front, own] = /^(.*\/)?([^/]*)$/s.exec(asked);
  const part = isPath ? own : asked;
  const isWhole = isPath && (!front || !own || /[[({|]/.test(front));
  const patterns = isAny || isOpen || isFolder || isWhole ? null : isGlob ? withoutBraces(part) : isFixed ? [`${front ? '' : '*'}${part}*`] : asNames(front ? `^${part}` : part);
  const all = [...folders, ...bases.flatMap((base) => (folders.length > 0 ? folders.map((f) => `${base}/${f}`) : [base]))];
  // `-e $EXT` can be anything.
  return { patterns, folders: all, endings: endings.some((e) => /[$`]/.test(e)) ? [] : endings, under: isPath && !isGlob && !asked.endsWith('$') ? folderIn(asked) : null, inside: isPath && !isGlob && !own && /^(?:[\w@/-]|\\?\.)+$/.test(front ?? '') ? `*${front.replace(/\\/g, '')}*` : null, hidden: hidden || isOpen };
}

const UNKNOWN = /^(?:\$\{[^}]*\}|\$\(\)|\$\w*|`[^`]*`|%\w+%)/;
/** No path is longer. */
const MAX_LENGTH = 4_096;
const CLASSES = { alpha: 'a-zA-Z', digit: '\\d', alnum: 'a-zA-Z\\d', upper: 'A-Z', lower: 'a-z', space: '\\s', blank: ' \\t', punct: '!-\\/:-@\\[-`{-~', xdigit: 'a-fA-F\\d', print: ' -~\\u0080-\\uffff', graph: '!-~\\u0080-\\uffff', cntrl: '\\0-\\x1f\\x7f' };

/** What stands in `[...]`, as a test for one letter. */
function letters(text) {
  const not = /^[!^]/.test(text);
  let inside = '';
  for (let rest = text.slice(not ? 1 : 0); rest; ) {
    const [whole, name] = /^\[:(\w+):\]/.exec(rest) ?? [];
    inside += whole ? (CLASSES[name] ?? '') : rest[0] === '-' ? '-' : rest[0].replace(/[\\\]^[]/, '\\$&');
    rest = rest.slice(whole ? whole.length : 1);
  }
  try {
    const re = new RegExp(`^[${not ? '^' : ''}${inside}]$`, 's');
    const loose = new RegExp(re.source, 'is');
    return (c, fold) => (fold ? loose : re).test(c);
  } catch {
    return () => true;
  }
}

/** A pattern in pieces: a letter, a test for one, or null for a star. A star and a `?` stand for a slash and for a dot too. With `fills`, the shell puts something in the place of a variable. */
function piecesOf(pattern, fills) {
  if (pattern.length > MAX_LENGTH) return { pieces: [null], isKnown: false, says: true };
  const out = [];
  let isKnown = true;
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    const unknown = fills && /[$`%]/.test(c) && UNKNOWN.exec(pattern.slice(i));
    const set = c === '[' && /^\[[!^]?\]?(?:\[:\w+:\]|[^\]])*\]/.exec(pattern.slice(i));
    if (unknown) {
      isKnown = false;
      out.push(null);
      i += unknown[0].length - 1;
    } else if (set) {
      out.push(letters(set[0].slice(1, -1)));
      i += set[0].length - 1;
    } else if (c === '*') out.push(null);
    else if (c === '?') out.push(() => true);
    else if (c === '\\' && i + 1 < pattern.length) out.push(pattern[(i += 1)]);
    else out.push(c);
  }
  return { pieces: out.filter((p, i) => p !== null || out[i - 1] !== null), isKnown, says: out.some((p) => typeof p === 'string' && p !== '.') };
}

function fits(pieces, text, fold) {
  const is = (p, c) => (typeof p === 'function' ? p(c, fold) : p === c || (fold && p.toLowerCase() === c.toLowerCase()));
  let [p, n, star, from] = [0, 0, -1, 0];
  while (n < text.length) {
    if (pieces[p] === null) [star, from, p] = [p, n, p + 1];
    else if (p < pieces.length && is(pieces[p], text[n])) [p, n] = [p + 1, n + 1];
    else if (star !== -1) [p, n, from] = [star + 1, from + 1, from + 1];
    else return false;
  }
  return pieces.slice(p).every((x) => x === null);
}

/** What the variables of one condition can hold, all together. With more, they can hold anything. */
const MAX_VALUES = 128;

/**
 * The same condition with what its variables hold.
 * @param {Finds} finds
 * @param {(text: string) => string[]} readings
 */
export function withValues(finds, readings) {
  let left = MAX_VALUES;
  const filled = (node) => {
    if (node.not) return { ...node, not: filled(node.not) };
    const kind = ['all', 'some', 'each'].find((k) => node[k]);
    if (kind) return { ...node, [kind]: node[kind].map(filled) };
    const pattern = node.name ?? node.path;
    if (!node.fills || !/\$\{?\w/.test(pattern ?? '')) return node;
    const values = readings(pattern);
    left -= values.length;
    if (left < 0) return { is: null };
    return values.length > 0 ? { ...node, values } : node;
  };
  return { ...finds, tree: filled(finds.tree) };
}

/** Can a file with this name be meant by that part of a path in a command? */
export const couldBeCalled = (part, name) => fits(piecesOf(part.replace(/\{[^{}]*\}/g, '*'), true).pieces, name, true);

const HOME = /^(?:~|\$HOME\b|\$\{HOME\})(?=[\\/]|$)/;
/** Git Bash writes `/c/x` for `C:/x`. `find` prints the one that it was given, and compares letters. */
const slashed = (p) => p.replace(/\\/g, '/').replace(/^([a-z]):(?=\/|$)/i, (_, drive) => `/${drive.toLowerCase()}`);
const isPattern = (part) => /[*?[\]{}]/.test(part);

/**
 * @param {string} home
 * @returns {{ reaches: (finds: Finds, way: Stop[]) => boolean, wayTo: (from: string, written: string[], parts: string[], kind: Stop['kind']) => Stop[], reachesAny: (finds: Finds, from: string) => boolean }}
 */
export function finder(home) {
  const known = new Map();
  const at = slashed(home);
  const read = (pattern, fills) => {
    const key = `${fills} ${pattern}`;
    if (!known.has(key)) {
      const front = fills || pattern[0] === '~' ? HOME.exec(pattern)?.[0] : undefined;
      const { pieces, ...more } = piecesOf(front === undefined ? pattern : pattern.slice(front.length), fills);
      const other = slashed(pattern);
      known.set(key, { pieces: front === undefined ? pieces : [...at, ...pieces], other: front === undefined && /^[a-z]:\//i.test(pattern) ? piecesOf(other, fills).pieces : null, ...more });
    }
    return known.get(key);
  };
  /** @returns {boolean|null} null when it can go both ways */
  const matches = ({ fold, quotes, fills }, pattern, text, open) => {
    const { pieces, other, isKnown, says } = read(pattern, fills);
    if (open && pieces[0] !== null) return null;
    const isExact = fits(pieces, text, false);
    const isLoose = fits(pieces, text, true);
    if (!isExact && !isLoose) return open || ((other || /^[a-z]:/i.test(text)) && fits(other ?? pieces, slashed(text), true)) ? null : false;
    // A range of letters can have both kinds in it, by the language that is set.
    if (isExact && !isLoose) return null;
    // A name that is only a variable says nothing.
    if (!isKnown) return says ? null : false;
    // The shell can put other names in the place of a pattern without quotes, and in quotes a `~` is only a letter.
    return (isExact || fold) && !(quotes ? pattern[0] === '~' : isPattern(pattern)) ? true : null;
  };

  /** Can it be true, can it be false, does it act on this one, and does it surely stay out of the folder? */
  const judge = (node, stop, sure) => {
    const answer = (is, more) => ({ yes: is !== false, no: is !== true, acts: false, stays: false, ...more });
    if (node.not) {
      const x = judge(node.not, stop, sure);
      return { ...x, yes: x.no, no: x.yes };
    }
    const list = node.all ?? node.some ?? node.each;
    if (list) {
      let out = answer(!node.some);
      let still = sure;
      list.forEach((n, i) => {
        if (i > 0 && ((node.all && !out.yes) || (node.some && !out.no))) return;
        const x = judge(n, stop, still);
        out = { yes: node.some ? out.yes || x.yes : x.yes, no: node.all ? out.no || x.no : x.no, acts: out.acts || x.acts, stays: out.stays || x.stays };
        if (node.all) still &&= !x.no;
        else if (node.some) still &&= !x.yes;
      });
      return out;
    }
    const [text, open] = node.name === undefined ? [stop.path, stop.open] : [stop.name, false];
    const pattern = node.name ?? node.path;
    if (pattern !== undefined) {
      // A variable can have had more than one value, and not all of them have to fit.
      const all = new Set((node.values ?? [pattern]).map((p) => matches(node, p, text, open)));
      return answer(all.size === 1 ? [...all][0] : null);
    }
    if (node.type !== undefined) {
      const kinds = node.type.split(',');
      // The files that matter can be links to another place.
      const fit = (stop.kind === 'd' ? ['d'] : ['f', 'l']).filter((k) => kinds.includes(k)).length;
      return answer(stop.kind === '?' || !/^[a-zA-Z](?:,[a-zA-Z])*$/.test(node.type) ? null : fit === (stop.kind === 'd' ? 1 : 2) ? true : fit > 0 ? null : false);
    }
    // A folder with something in it cannot be deleted that way.
    return answer(node.is, { acts: Boolean(node.act) && !(node.deletes && stop.kind === 'd'), stays: Boolean(node.prune) && sure });
  };

  const reaches = ({ tree, min, max, deep, noDots }, way) => {
    const last = way.length - 1;
    if (last < min || last > max || (noDots && way.some((stop, i) => i > 0 && stop.name.startsWith('.')))) return false;
    if (!deep) for (let i = min; i < last; i += 1) if (judge(tree, way[i], true).stays) return false;
    return judge(tree, way[last], true).acts;
  };

  /**
   * How `find` comes to a file: the place where it starts, and each folder from there on.
   * @param {string} from where it starts, as in the command
   * @param {string[]} written the full path of that, in parts, which can have patterns in them
   * @param {string[]} parts the full path of the file
   */
  const wayTo = (from, written, parts, kind) => {
    let own = (HOME.test(from) ? slashed(from.replace(HOME, () => home)) : from.replace(/\\/g, '/')).split('/');
    while (own.length > 1 && own.at(-1) === '') own.pop();
    const shift = written.length - own.length;
    own = own.map((p, i) => (isPattern(p) && i + shift >= 0 ? (parts[i + shift] ?? p) : p));
    // Nobody knows here what a variable or a pattern stands for, or where `..` leads.
    const unknown = Math.max(own.findLastIndex((p) => /[$`%]/.test(p) || isPattern(p)), own.lastIndexOf('..'), from.includes('\\') ? 0 : -1);
    const open = unknown !== -1;
    const start = open ? own.slice(unknown + 1).map((p) => `/${p}`).join('') : own.join('/');
    const last = own.at(-1);
    const name = !last || (open && unknown === own.length - 1) ? (parts[written.length - 1] ?? '/') : last;
    const rest = parts.slice(written.length);
    return [
      { name, path: start || (open ? '' : '/'), open, kind: rest.length === 0 ? kind : 'd' },
      ...rest.map((n, i) => ({ name: n, path: `${start}/${rest.slice(0, i + 1).join('/')}`, open, kind: i === rest.length - 1 ? kind : 'd' })),
    ];
  };

  /** Does its condition leave open what a file is called? Then it can act on any file. */
  const reachesAny = (finds, from) => [1, 3, 9].some((n) => reaches(finds, wayTo(from, ['x'], ['x', ...Array(n).fill('\u0001')], '?')));

  return { reaches, wayTo, reachesAny };
}
