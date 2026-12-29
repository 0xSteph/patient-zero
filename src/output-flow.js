import { programName, startedBy, withoutKeywords } from './shell-commands.js';

/**
 * Works out where the output of each command of a line goes: to the screen, into a file, or to something else in the line.
 * What only goes to the screen cannot matter to what comes after it.
 */

/** Print what they get, or a part of it, and do nothing else with it. */
const FILTERS = new Set('head tail sort uniq wc tr cut tac rev nl cat bat less more column fold paste fmt grep egrep fgrep zgrep rg sed awk gawk mawk jq tee select select-object sort-object measure measure-object group-object format-table ft format-list fl format-wide fw out-string out-host oh out-null out-file set-content add-content select-string sls convertto-json convertfrom-json'.split(' '));
/** What `xargs` may start for that: these do not start anything with the names they are given. */
const HANDS_NOTHING_ON = new Set([...FILTERS, ...'ls dir stat file du echo printf basename dirname realpath readlink md5sum sha1sum sha256sum cksum diff cmp rm cp mv ln touch chmod chown mkdir rmdir trash'.split(' ')]);
/** An `awk` that starts something. */
const AWK_STARTS = /\bsystem[ \t]*\(|\bgetline\b|\|[ \t]*"/;
/** Write what they get to the files that they name, or put one file in the place of another. */
const WRITERS = /^(?:tee|tee-object|sponge|out-file|set-content|add-content|sc|ac|cp|mv|ln|install|copy|cpi|copy-item|move|mi|move-item|ren|rni|rename-item)$/;
/** `sort -o x`, `find -fprint x` and `dd of=x` */
const WRITES_NEXT = /^(?:-o|-O|--output|-fprint0?|-fprintf|-fls)$/;
const WRITES_IT = /^(?:of|--output)=(.+)$/;
const NOWHERE = /^(?:\/dev\/(?:null|stdout|stderr|tty)|nul|\$null|&?\d|-)$/i;
const OPENS = /^(?:if|while|until|for|foreach|case|\{)$/i;
/** Their next words are names. */
const TAKES_NAMES = /^(?:for|foreach|case)$/i;
const PASSES = /^(?:then|do|else|elif|elseif|time|coproc|!)$/i;
const CLOSES = /^(?:fi|done|esac|\})$/;
/** In PowerShell the block of these comes after them, and then an empty command. */
const HAS_BLOCK = /^(?:%|\?|foreach|where|(?:foreach|where)-object)$/i;
/** Longer than anybody writes. */
const MAX_PIPE = 100;

const isPipe = (step) => /^\|&?$/.test(step?.command.op ?? '');
const textsOf = (c) => c.words.map((w) => w.text);
const written = (c) => c.output.filter((w) => !NOWHERE.test(w.text)).map((w) => w.text);
/** The files that this writes what it gets or prints to. */
const writtenBy = (c) => {
  const words = withoutKeywords(c).words.map((w) => w.text);
  const named = words.map((t, i) => (WRITES_NEXT.test(words[i - 1]) ? t : WRITES_IT.exec(t)?.[1])).filter(Boolean);
  return [...written(c), ...named, ...(WRITERS.test(programName(words[0] ?? '')) ? words.slice(1).filter((t) => !t.startsWith('-')) : [])];
};
const writes = (c) => writtenBy(c).length > 0;
/** The folder can be written in another way the next time, or a `cd` can lead there. */
export const fileKey = (text) => text.replace(/[\\/]+$/, '').replace(/^.*[\\/]/s, '').toLowerCase();
/** `>(command)` gets it. */
const feedsCommand = (words) => words.some((w) => w.inner.length > 0 && w.text.includes('>('));
/** `x=_` and `for f in _` in front of a command: that is where its output goes. */
const takesNext = (step) => /(?:^|=)_$/.test(step?.command.words.at(-1)?.text ?? '');

/** @returns {'count'|'filter'|null} */
function filterKind(c) {
  const texts = textsOf(c);
  if (texts.length === 0 || OPENS.test(texts[0]) || PASSES.test(texts[0])) return null;
  const [first, ...args] = startedBy(c).map((w) => w.text);
  const program = programName(first ?? '');
  const isGiven = texts.some((t) => programName(t) === 'xargs');
  // `xargs wc` prints the names too.
  if (!isGiven && (/^(?:wc|measure|measure-object)$/.test(program) || (/^[ef]?grep$|^rg$/.test(program) && args.some((t) => /^-[a-zA-Z]*c$|^--count$/.test(t))))) return 'count';
  if (feedsCommand(c.words)) return null;
  if (/awk$/.test(program) && args.some((t) => AWK_STARTS.test(t))) return null;
  return (isGiven ? HANDS_NOTHING_ON : FILTERS).has(program) ? 'filter' : null;
}

/**
 * @typedef {{ from: number, to?: number, outer: Group|null, isBracket?: boolean, isHeader?: boolean, isFunction?: boolean, isTaken?: boolean }} Group
 *   a loop, a block or brackets, from its first command to its last. `isTaken` when something gets all that it prints
 */

/**
 * @param {ReturnType<import('./shell-commands.js').walk>} all
 * @param {(text: string) => string[]} [spell] the same text with the values of its variables in it
 */
export function outputFlow(all, spell = (text) => [text]) {
  /** @type {Array<Group|null>} the innermost one that each command stands in */
  const around = [];
  /** @type {Map<number, Group>} by its last command */
  const closed = new Map();
  const functions = new Set();
  /** From here on, a block of PowerShell gives what it prints to a variable. Nothing says where it ends. */
  const taken = [];
  let open = null;
  let isFunction = false;
  let isTaken = false;
  const enter = (group) => {
    open = { ...group, isFunction, outer: open };
    isFunction = false;
  };
  const leave = (i, isBracket) => {
    if (!open || Boolean(open.isBracket) !== isBracket) return;
    open.to = i;
    closed.set(i, open);
    open = open.outer;
  };
  all.forEach(({ command: c, last }, i) => {
    if (!last) [open, isFunction, isTaken] = [null, false, false];
    if (last?.op === ')') leave(i, true);
    const texts = textsOf(c);
    let n = 0;
    for (; n < texts.length; n += 1) {
      if (texts[n] === 'function' && n === 0) {
        functions.add(texts[(n += 1)] ?? '');
        isFunction = true;
      } else if (OPENS.test(texts[n])) {
        enter({ from: i });
        if (TAKES_NAMES.test(texts[n])) break;
      } else if (CLOSES.test(texts[n])) {
        leave(i, false);
        break;
      } else if (!PASSES.test(texts[n])) break;
    }
    // `function f` of PowerShell, where nothing says where it ends either
    if (isFunction && texts.length > 0 && texts[0] !== 'function' && !open?.isHeader) enter({ from: i });
    if (last && takesNext(all[i - 1]) && (texts.length === 0 ? c.op !== '(' : /^(?:if|for|foreach|while|do|switch|try)$/i.test(texts[0]))) isTaken = true;
    around[i] = open;
    taken[i] = isTaken;
    if (c.op !== '(') return;
    // `f() {`
    const isHeader = isFunction || (texts.length - n === 1 && all[i + 1]?.command.op === ')' && all[i + 1].command.words.length === 0);
    if (isHeader && texts.length > n) functions.add(texts[n]);
    if (isHeader && texts.length === 0) enter({ from: i, isBracket: true });
    else {
      isFunction = false;
      enter({ from: i, isBracket: true, isHeader, isTaken: texts.length > n || takesNext(all[i - 1]) });
      isFunction = isHeader;
    }
  });

  const kinds = new Map();
  const kindOf = (i) => {
    if (!kinds.has(i)) kinds.set(i, filterKind(all[i].command));
    return kinds.get(i);
  };
  const known = new Map();
  /**
   * Where does what this prints end up? `line` when something else in the line gets it. For a `file`, see `wrote`.
   * @returns {'screen'|'file'|'line'}
   */
  /** Is it in a block of PowerShell that has a pipe behind it? Such a block ends with an empty command. */
  const inPipedBlock = (at) => {
    for (let [n, depth] = [at + 1, 0]; n < all.length && all[n].last; n += 1) {
      const { words, op } = all[n].command;
      if (words.length === 1 && HAS_BLOCK.test(words[0].text)) depth += 1;
      else if (words.length === 0 && op !== '(' && all[n - 1].command.op !== ')') {
        if (depth === 0 && /^\|/.test(op)) return true;
        depth = Math.max(0, depth - 1);
      }
    }
    return false;
  };
  const goesTo = (i) => {
    if (known.has(i)) return known.get(i);
    const answer = (() => {
      let place = 'screen';
      for (let at = i; ; ) {
        let end = at;
        for (; isPipe(all[end]) && all[end + 1]; end += 1) {
          const kind = kindOf(end + 1);
          if (kind === 'count') return place;
          if (!kind || end - at > MAX_PIPE) return 'line';
          if (writes(all[end + 1].command)) place = 'file';
        }
        const { command: c, inner } = all[end];
        if (inner || taken[at] || feedsCommand(c.output) || /^coproc$/.test(c.words[0]?.text ?? '')) return 'line';
        if (writes(c)) return 'file';
        let from = at;
        while (from > 0 && isPipe(all[from - 1])) from -= 1;
        if (takesNext(all[from - 1]) || /^(?:=|in)$/.test(all[from].command.words[1]?.text ?? '')) return 'line';
        let group = around[at];
        while (group && group.to === undefined && !group.isFunction && !group.isTaken) group = group.outer;
        if (!group) return inPipedBlock(at) ? 'line' : place;
        if (group.isFunction || group.isTaken) return 'line';
        // `(gci x).ForEach({ ... })` and `(gc x) -join ' '` of PowerShell
        const [first, second] = textsOf(all[group.to + 1]?.command ?? { words: [] });
        if (first === '.method' || (first === ':' && /^-\w/.test(second ?? ''))) return 'line';
        at = group.to;
      }
    })();
    known.set(i, answer);
    return answer;
  };

  /** All that writes to this command through a pipe, with what stands in a block or in brackets there. */
  const before = (i) => {
    const out = [];
    const add = (from, to) => {
      for (let n = Math.max(from, to - MAX_PIPE); n <= to; n += 1) out.push(all[n].command);
    };
    for (let at = i - 1; at >= 0 && out.length < MAX_PIPE && isPipe(all[at]) && all[at + 1].last; at -= 1) {
      let from = closed.get(at)?.from ?? at;
      // The end of a block of PowerShell
      if (from === at && all[at].command.words.length === 0) while (from > 0 && all[from].last && !(all[from].command.words.length === 1 && HAS_BLOCK.test(all[from].command.words[0].text))) from -= 1;
      add(from, at);
      at = from;
    }
    return out;
  };

  /** What comes in when that is no pipe: words behind `<`, also of the loop that this stands in, or a pipe to that. */
  const input = (i) => {
    const own = before(i);
    if (own.length > 0) return { commands: own };
    if (all[i].command.input.length > 0) return { input: all[i].command.input };
    for (let group = around[i]; group; group = group.outer) {
      const last = group.to === undefined ? undefined : all[group.to].command;
      if (last?.input.length > 0) return { input: last.input };
      const piped = before(group.from);
      if (piped.length > 0) return { commands: piped };
    }
    return null;
  };

  /** What stands in the brackets that open behind this command. */
  const inBrackets = (i) => {
    const out = [];
    for (let [at, depth] = [i + 1, 1]; at < all.length && depth > 0; at += 1) {
      out.push(all[at].command);
      depth += { '(': 1, ')': -1 }[all[at].command.op] ?? 0;
    }
    return out;
  };

  /** @type {Map<string, import('./shell-syntax.js').Command[]>} the files that the line writes, with the commands that what is in them comes from */
  const wrote = new Map();
  all.forEach(({ command: c }, i) => {
    const files = writtenBy(c);
    if (files.length === 0) return;
    const group = closed.get(i);
    const from = [c, ...before(i), ...(c.op === '(' ? inBrackets(i) : []), ...(group ? all.slice(Math.max(group.from, i - MAX_PIPE), i).map((x) => x.command) : [])];
    for (const f of new Set(files.flatMap(spell).map(fileKey))) wrote.set(f, [...(wrote.get(f) ?? []), ...from]);
  });
  /** The commands that what is in this file comes from. */
  const inFile = (text) => (wrote.size === 0 ? [] : [...new Set(spell(text).map(fileKey))].flatMap((f) => wrote.get(f) ?? []));

  return { goesTo, before, input, inBrackets, inFile, functions, counts: (i) => kindOf(i) === 'count' };
}
