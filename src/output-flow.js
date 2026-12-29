import { ABSOLUTE, CHANGES_FOLDER, TOO_LONG, programName, startedBy } from './shell-commands.js';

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
const WRITERS = /^(?:tee|tee-object|sponge|out-file|set-content|add-content|sc|ac|epcsv|export-csv|export-clixml|cp|mv|ln|install|copy|cpi|copy-item|move|mi|move-item|ren|rni|rename-item)$/;
/** `sort -o x`, `sort -uo x`, `find -fprint x` and `dd of=x` */
const WRITES_NEXT = /^(?:-[a-zA-Z]*o|-O|--output|-fprint0?|-fprintf|-fls)$/;
const WRITES_IT = /^(?:(?:of|--output)=|-o)(.+)$/;
/** For these `-o` is `or`, or it says how to print. */
const OTHER_O = /^(?:find|[efz]?grep|rg|ag|ack|ls|ps|set|test|\[\[?)$/;
/** Options of `Out-File` and the like with a value that is no file. */
const NO_FILE = /^-(?:enc\w*|width|delimiter|var\w*|value)$/i;
/** Print what they write to a file as well. */
const PRINTS_TOO = /^(?:tee(?:-object)?|[gm]?awk|sed|find)$/;
/** These look at no more than 1,000 characters from where they start, so that a long text does not take long. `awk '{ print > "x" }'`, also with a name that is not written there, and `sed 's/a/b/w x'` */
const AWK_WRITES = /\bprintf?\b[^;}|]{0,1000}?>>?[ \t]*(?:"([^"]+)")?/g;
const SED_WRITES = /(?:^|[;{}\n/|#,$\d])[ \t]{0,20}[gpI\d]{0,20}w[ \t]+([^\s;}]*[^\s;}/|#])[ \t]*(?=$|[;}\n])/g;
/** Keep it in a variable too. */
const TO_VARIABLE = /^-(?:ov|outvariable|pv|pipelinevariable|variable)$/i;
const NOWHERE = /^(?:\/dev\/(?:null|stdout|stderr|tty)|nul|\$null|&?\d|-)$/i;
const OPENS = /^(?:if|while|until|for|foreach|case|\{)$/i;
/** Their next words are names. */
const TAKES_NAMES = /^(?:for|foreach|case|select)$/i;
/** In these, what comes later in the line can run first. */
const REPEATS = /^(?:for|foreach|while|until|select)$/;
const PASSES = /^(?:then|do|else|elif|elseif|time|coproc|!)$/i;
const CLOSES = /^(?:fi|done|esac|\})$/;
/** In PowerShell the block of these comes after them, and then an empty command. */
const HAS_BLOCK = /^(?:%|\?|foreach|where|(?:foreach|where)-object)$/i;
/** Longer than anybody writes. */
const MAX_PIPE = 100;
const MAX_WORK = 5_000_000;

const isPipe = (step) => /^\|&?$/.test(step?.command.op ?? '');
const textsOf = (c) => c.words.map((w) => w.text);
const written = (c) => c.output.filter((w) => !NOWHERE.test(w.text)).map((w) => w.text);
/** The files that this writes what it gets or prints to. */
const writtenBy = (c) => {
  const [first = '', ...words] = startedBy(c).map((w) => w.text);
  const program = programName(first);
  const isFile = (option) => !OTHER_O.test(program) || !/^-[a-zA-Z]*o/.test(option);
  const named = words.map((t, i) => (WRITES_NEXT.test(words[i - 1]) && isFile(words[i - 1]) ? t : isFile(t) && WRITES_IT.exec(t)?.[1]));
  const inCode = /^[gm]?awk$/.test(program) ? AWK_WRITES : program === 'sed' ? SED_WRITES : null;
  const own = inCode ? words.flatMap((t) => [...t.matchAll(inCode)].map((m) => m[1])) : WRITERS.test(program) ? words.filter((t, i) => !t.startsWith('-') && !NO_FILE.test(words[i - 1])) : [];
  return [...written(c), ...[...named, ...own].filter((t) => t && !NOWHERE.test(t))];
};
const writes = (c) => writtenBy(c).length > 0;
/** What only the shell knows of a name. */
const OPEN_NAMES = /\$(?:\(\)|=|\{[^}]{0,1000}\}|[\w@*]+)|\{\}|`[^`]*`/g;
const OPEN_NAME = new RegExp(OPEN_NAMES.source);
/** The folder can be written in another way the next time, or a `cd` can lead there. */
const fileKey = (text) => text.replace(/[\\/]+$/, '').replace(/^.*[\\/]/s, '').toLowerCase();
/** `>(command)` gets it. */
const feedsCommand = (words) => words.some((w) => w.inner.length > 0 && w.text.includes('>('));
/** `x=_` and `for f in _` in front of a command: that is where its output goes. */
const takesNext = (step) => /(?:^|=)_$/.test(step?.command.words.at(-1)?.text ?? '');

/** Where the `if` behind `$x =` of PowerShell ends, or -1 when there are other blocks in it. */
export function endOfIf(all, i) {
  if (!/^if$/i.test(all[i + 1]?.command.words[0]?.text ?? '')) return -1;
  let at = i + 1;
  let depth = 0;
  do {
    depth += { '(': 1, ')': -1 }[all[at].command.op] ?? 0;
    at += 1;
  } while (at < all.length && depth > 0);
  if (at >= all.length || all[at].command.words.length > 0) return -1;
  for (at += 1; at < all.length && all[at].last; at += 1) {
    const { words, op } = all[at].command;
    if (op === '(' || HAS_BLOCK.test(words[0]?.text ?? '') || OPENS.test(words[0]?.text ?? '')) return -1;
    if (words.length === 0) return at;
  }
  return -1;
}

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
  if (/awk$/.test(program) && args.some((t) => AWK_STARTS.test(t) || [...t.matchAll(AWK_WRITES)].some((m) => !m[1]))) return null;
  if (texts.some((t) => TO_VARIABLE.test(t))) return null;
  return (isGiven ? HANDS_NOTHING_ON : FILTERS).has(program) ? 'filter' : null;
}

/**
 * @typedef {{ from: number, to?: number, outer: Group|null, word?: string, isBracket?: boolean, isHeader?: boolean, isFunction?: boolean, isTaken?: boolean }} Group
 *   a loop, a block or brackets, from its first command to its last. `word` opens it, `isTaken` when something gets all that it prints
 */

/**
 * @param {ReturnType<import('./shell-commands.js').walk>} all
 * @param {(text: string) => string[]} [spell] the same text with the values of its variables in it
 */
export function outputFlow(all, spell = (text) => [text]) {
  let left = MAX_WORK;
  const use = (n = 1) => {
    left -= n;
    if (left < 0) throw new Error(TOO_LONG);
  };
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
  let endsAt = -1;
  const enter = (group) => {
    open = { ...group, isFunction, outer: open };
    isFunction = false;
  };
  const leave = (i, isBracket) => {
    if (!open || Boolean(open.isBracket) !== isBracket) return;
    open.to = i;
    // The brackets of `f()` end at the first command of `f`.
    if (!open.isHeader) closed.set(i, open);
    open = open.outer;
  };
  all.forEach(({ command: c, last }, i) => {
    if (!last) [open, isFunction, isTaken, endsAt] = [null, false, false, -1];
    if (last?.op === ')') leave(i, true);
    const texts = textsOf(c);
    let n = 0;
    for (; n < texts.length; n += 1) {
      if (texts[n] === 'function' && n === 0) {
        functions.add(programName(texts[(n += 1)] ?? ''));
        isFunction = true;
      } else if (OPENS.test(texts[n]) || (texts[n] === 'select' && texts[n + 2] === 'in')) {
        enter({ from: i, word: texts[n].toLowerCase() });
        if (TAKES_NAMES.test(texts[n])) break;
      } else if (CLOSES.test(texts[n])) {
        leave(i, false);
        break;
      } else if (!PASSES.test(texts[n])) break;
    }
    // `function f` of PowerShell, where nothing says where it ends either
    if (isFunction && texts.length > 0 && texts[0] !== 'function' && !open?.isHeader) enter({ from: i });
    if (last && takesNext(all[i - 1]) && (texts.length === 0 ? c.op !== '(' : /^(?:if|for|foreach|while|do|switch|try)$/i.test(texts[0]))) [isTaken, endsAt] = [true, endOfIf(all, i - 1)];
    else if (endsAt !== -1 && i > endsAt) [isTaken, endsAt] = [false, -1];
    around[i] = open;
    taken[i] = isTaken;
    if (c.op !== '(') return;
    // `f() {`
    const isHeader = isFunction || (texts.length - n === 1 && all[i + 1]?.command.op === ')' && all[i + 1].command.words.length === 0);
    if (isHeader && texts.length > n) functions.add(programName(texts[n]));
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
  /** Is it in a block of PowerShell that has a pipe behind it? Such a block ends with an empty command. */
  const inPipedBlock = (at) => {
    for (let [n, depth] = [at + 1, 0]; n < all.length && all[n].last; n += 1) {
      use();
      const { words, op } = all[n].command;
      if (words.length === 1 && HAS_BLOCK.test(words[0].text)) depth += 1;
      else if (words.length === 0 && op !== '(' && all[n - 1].command.op !== ')') {
        if (depth === 0 && /^\|/.test(op)) return true;
        depth = Math.max(0, depth - 1);
      }
    }
    return false;
  };
  /**
   * Where does what this prints end up? `line` when something else in the line gets it. For a `file`, see `wrote`.
   * @returns {'screen'|'file'|'line'}
   */
  const goesTo = (i) => {
    if (known.has(i)) return known.get(i);
    const answer = (() => {
      let place = 'screen';
      if (all[i].command.words.some((w) => TO_VARIABLE.test(w.text))) return 'line';
      for (let at = i; ; ) {
        use();
        let end = at;
        for (; isPipe(all[end]) && all[end + 1]; end += 1) {
          const kind = kindOf(end + 1);
          if (kind === 'count') return place;
          if (!kind || end - at > MAX_PIPE) return 'line';
          if (writes(all[end + 1].command)) place = 'file';
        }
        const { command: c, inner } = all[end];
        if (inner || taken[at] || feedsCommand(c.output) || /^coproc$/.test(c.words[0]?.text ?? '')) return 'line';
        if (writes(c)) place = 'file';
        if (written(c).length > 0 || (writes(c) && !PRINTS_TOO.test(programName(startedBy(c)[0]?.text ?? '')))) return place;
        let from = at;
        while (from > 0 && isPipe(all[from - 1])) {
          use();
          from -= 1;
        }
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
      const isStart = ({ command: c, last }) => !last || (c.words.length === 1 && HAS_BLOCK.test(c.words[0].text));
      if (from === at && all[at].command.words.length === 0) {
        while (from > 0 && !isStart(all[from])) {
          use();
          from -= 1;
        }
      }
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
      use();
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
      use();
      out.push(all[at].command);
      depth += { '(': 1, ')': -1 }[all[at].command.op] ?? 0;
    }
    return out;
  };

  /** The list of commands that each stands in: the line, or what is in one `$(...)`. */
  const lists = [];
  for (const [i, { last }] of all.entries()) lists.push(last ? lists[i - 1] : i);
  /** Is what `i` did always done, and not undone, when `at` runs? Not if it was only one of two ways, or in brackets or a function. */
  const isDone = (i, at, isFile) => {
    if (lists[i] !== lists[at] || i >= at) return false;
    let first = i;
    if (isFile) while (isPipe(all[first - 1])) first -= 1;
    else if (isPipe(all[i]) || all[i].command.op === '&') return false;
    // A block of PowerShell ends with an empty command, and it may not have run.
    for (let n = i + 1; n < at; n += 1) {
      use();
      const { words, op } = all[n].command;
      if (words.length === 0 && op !== '(' && all[n - 1].command.op !== ')') return false;
    }
    const op = all[first].last?.op ?? '';
    if (/^\|/.test(op)) return false;
    if (op === '&&') for (let n = i; n < at; n += 1) if (!/^(?:&&|\|&?)$/.test(all[n].command.op)) return false;
    const own = around[i];
    let group = around[at];
    for (; group && group !== own; group = group.outer) {
      use();
      if (group.isFunction) return false;
    }
    if (group !== own) return false;
    return !own || (REPEATS.test(own.word) && own.from === i) || (own.to !== undefined && !/^(?:if|case)$/.test(own.word));
  };
  /** Can `i` run before `at` although it comes later in the line? */
  const comesBack = (i, at) => {
    for (let group = around[at]; group; group = group.outer) {
      use();
      if (group.isFunction || ((REPEATS.test(group.word) || group.to === undefined) && (group.to ?? Infinity) >= i)) return true;
    }
    return false;
  };
  /**
   * What a variable or a file can still have in it when the command `at` runs.
   * @template {{ i: number }} T
   * @param {T[]} given all that it is given in the line, with the command that does it
   * @param {number|undefined} at
   * @param {(x: T) => boolean} isNew nothing is left of what it had before
   * @returns {T[]}
   */
  const inUse = (given, at, isNew, isFile = false) => {
    if (at === undefined || given.length === 0) return given;
    use(given.length);
    const last = [...given].sort((a, b) => b.i - a.i).find((x) => x.i < at && isNew(x) && isDone(x.i, at, isFile))?.i ?? -1;
    return given.filter(({ i }) => lists[i] !== lists[at] || i === at || (i > at ? comesBack(i, at) : i >= last));
  };

  /** @type {Map<string, Array<{ i: number, from: import('./shell-syntax.js').Command[], text: string, isNew: boolean }>>} the files that the line writes, with the commands that what is in them comes from */
  const wrote = new Map();
  const moves = all.some(({ command: c }) => CHANGES_FOLDER.test(textsOf(c)[0] ?? ''));
  /** A name that is only known in part, such as `$T` from `T=$(mktemp)`, is the same file where it is written the same way. */
  const keysOf = (text) => {
    const keys = new Set();
    for (const key of spell(text).map(fileKey)) {
      if (!OPEN_NAME.test(key)) keys.add(key);
      else if (/\$\{?[a-z_]\w*/i.test(text)) keys.add(text.replace(/^.*[\\/]/s, '').replace(/\.(?:fullname|path)$/i, ''));
      // `list-$(date).txt`
      if (OPEN_NAME.test(key) && /\w/.test(key.replace(OPEN_NAMES, '').replace(/\.\w*$/, ''))) keys.add(key);
    }
    return keys;
  };
  all.forEach(({ command: c }, i) => {
    const files = writtenBy(c);
    if (files.length === 0) return;
    const group = closed.get(i);
    const from = [c, ...before(i), ...(c.op === '(' ? inBrackets(i) : []), ...(group ? all.slice(Math.max(group.from, i - MAX_PIPE), i).map((x) => x.command) : [])];
    // `> x` leaves nothing of what was in it.
    const isNew = (text) => c.output.some((w) => w.text === text && !w.adds);
    for (const text of new Set(files)) {
      for (const key of keysOf(text)) {
        use(from.length);
        if (!wrote.has(key)) wrote.set(key, []);
        wrote.get(key).push({ i, from, text, isNew: isNew(text) });
      }
    }
  });
  /**
   * The commands that what is in this file comes from.
   * @param {number} [at] the command that reads it
   */
  const inFile = (text, at) => {
    if (wrote.size === 0) return [];
    const found = [...keysOf(text)].flatMap((key) => inUse(wrote.get(key) ?? [], at, (x) => x.isNew && x.text === text && (!moves || ABSOLUTE.test(text)), true));
    use(found.reduce((n, x) => n + x.from.length, 0));
    return [...new Set(found.flatMap((x) => x.from))];
  };

  return { use, inUse, goesTo, before, input, inBrackets, inFile, functions, counts: (i) => kindOf(i) === 'count' };
}
