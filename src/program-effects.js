import { piecesOf, RUNNER, whatItRuns, WILDCARD, withoutBraces } from './command-paths.js';
import { readFind, readFd } from './find-expression.js';
import { readOptions } from './program-options.js';
import { ABSOLUTE, asPath, BEFORE_START, clonedBy, fillIn, gitLeavesFiles, handsOver, isGitCommand, isHarmless, nestedCommands, NOWHERE, printed, programName, SHELL, startedBy, variablesIn } from './shell-commands.js';

/**
 * Knows which files common programs write to, delete or copy. Words in the text of a command say nothing about that.
 * A program that is not known here may change every file it is given. What the changes mean is judged in command-changes.js.
 */

/**
 * One thing a command does. `how` says what:
 *   write, remove: the file or folder `to`
 *   tree: `to` gets the content it has somewhere else, with everything in it
 *   copy: `from` goes to `to`. `contents` puts it there and not in there, which is `'folder'` when that is so for a folder
 *     and not for a file, `deep` takes folders along, and
 *     `replaces` takes the place of a link that is there
 *   unpack: files that nobody has seen go into the folder `to`
 *   given: `to` is an argument of a program that is not known. With `folder` it is one of a program that can write, with
 *     an option that is not known, so that a folder counts as well
 *   found: the files that `find` comes to below `from`, of which `finds` says which ones it acts on. `names` are those that it asks for
 *   listed: whatever was printed before it
 *   code: a program in another language, as text
 *   runs: starts something that is not known, in the folder it is in
 *   updates: gives files in the folder `to` other content, such as `git pull`
 *   unclear: has options that are not known here, and one of them could write to a file
 * @typedef {{ how: string, to?: string, from?: string|null, contents?: boolean|'folder', deep?: boolean, replaces?: boolean, link?: boolean, move?: boolean, names?: string[], finds?: import('./find-expression.js').Finds, removes?: boolean, text?: string, folder?: boolean }} Change
 */

// ---------- what programs do ----------

/** Options of PowerShell with a value, for a program that program-options.js does not have. */
const PS = /^-(?:path|pspath|lit\w*|filep\w*|dest\w*|val\w*|enc\w*|filter|incl\w*|excl\w*|cred\w*|name|newn\w*|item\w*|type|target|stream|errora\w*|ea|outf\w*)$/i;
const PS_PATH = /^-(?:path|pspath|lp|lit\w*|filep\w*)$/i;
/** `copy /Y a b` */
const CMD_OPTION = /^\/{1,2}(?:-?[a-z]|mir|purge|move|mov|copyall|xo|xd|xf|np|nfl|ndl|njh|njs|(?:r|w|mt|copy|dcopy):\w+)$/i;
/** The same for programs that only Windows has, such as `/exclude:x`. */
const WINDOWS_OPTION = /^\/{1,2}-?[a-z]+(?:\+?:.*)?$/is;
/** `host:/path` */
const REMOTE = /^(?:[\w.-]+@)?[\w.-]{2,}:(?!\/\/)/;

/** `-t.claude` and `-Path:x`, with the value in the same word. */
const GLUED = /^(-[A-Za-z]+?)(?::|(?=[.~$\\/]))(?=.)/;

/** Sorts arguments into options, the values of those that `takes` matches, and the rest. */
function sorted(words, takes = PS) {
  const [flags, values, rest] = [[], [], []];
  for (let i = 0; i < words.length; i += 1) {
    // program-options.js has said it for a program that it knows.
    const { text, path: p, takes: hasValue = takes.test(text) } = words[i];
    if (text === '--') {
      rest.push(...words.slice(i + 1).map((w) => w.path));
      break;
    }
    if (hasValue) values.push([text, words[(i += 1)]?.path]);
    else if (/^-./.test(text)) {
      flags.push(text);
      const [start, name] = GLUED.exec(text) ?? [];
      if (name && takes.test(name)) values.push([name, p.slice(start.length)]);
      else if (text.includes('=')) values.push([text.slice(0, text.indexOf('=')), p.slice(p.indexOf('=') + 1)]);
    } else if (text) rest.push(p);
  }
  const all = (re) => values.filter(([n, v]) => v !== undefined && re.test(n)).map(([, v]) => v);
  return { rest, all, value: (re) => all(re)[0], has: (re) => flags.some((f) => re.test(f)) };
}

const write = (paths) => paths.filter(Boolean).map((to) => ({ how: 'write', to }));
const gone = (paths) => paths.map((to) => ({ how: 'remove', to }));
const remove = (paths) => (paths.length > 0 ? gone(paths) : [{ how: 'listed', removes: true }]);
const lastPart = (p) => p.replace(/[?#].*$/, '').replace(/[\\/]+$/, '').replace(/^.*[\\/:]/, '');
const join = (dir, p) => (dir ? `${dir}/${p}` : p);
const withoutCmdOptions = (words) => words.filter((w) => !CMD_OPTION.test(w.text));

/** `cp`, `mv`, `ln` and the like: everything but the last goes to the last, or to where an option says. */
function copies(words, { into = /^(?:-t|--target-directory|-dest\w*)$/, contents = () => false, ...kind } = {}) {
  const { rest, value, has } = sorted(words);
  const named = value(PS_PATH);
  // `cp a{.bak,}` is `cp a.bak a`.
  const from = named ? [named, ...rest] : rest.length === 1 ? withoutBraces(rest[0]).reverse() : rest;
  // `xargs cp` may get both from the pipe.
  const to = value(into) ?? (from.length > 1 ? from.pop() : from[0] === '{}' ? '{}' : '.');
  const deep = kind.deep || kind.move || kind.link || has(/^-[a-z]*[ra]|^--(?:recursive|archive)/i);
  const exact = has(/^(?:-T|--no-target-directory)$/);
  const replaces = kind.link && has(/^(?:-[a-zA-Z]*[nh][a-zA-Z]*|--no-dereference)$/);
  return [...(kind.move && from.length === 0 ? remove([]) : []), ...from.map((f) => ({ how: 'copy', to, ...kind, deep, replaces, from: f, contents: exact || contents(f) || /[\\/]\.$/.test(f) })), ...(from.length === 0 ? [{ how: 'copy', to, from: null, deep: true }] : [])];
}

function rsync(words) {
  const { has } = sorted(words);
  if (has(/^(?:-n|--dry-run)$/)) return [];
  const all = copies(words, { into: /^$/, deep: true, contents: (f) => /[\\/]$/.test(f) }).filter((c) => !REMOTE.test(c.to));
  const cleared = [...(has(/^--del/) ? all.slice(0, 1).map((c) => `${c.to}/*`) : []), ...(has(/^--remove-s/) ? all.map((c) => c.from).filter((f) => f && !REMOTE.test(f)) : [])];
  return [...all.map((c) => (REMOTE.test(c.from ?? '') ? { ...c, from: null } : c)), ...gone(cleared)];
}

function tar(words) {
  const { value, all, has, rest } = sorted(words);
  const dir = all(/^(?:-C|--directory)$/).reduce(under, '.');
  if (has(/^(?:-x|--extract|--get)$/)) return has(/^(?:-O|--to-stdout)$/) ? [] : [{ how: 'unpack', to: dir }];
  if (has(/^(?:-t|--list)$/)) return [];
  return [...write([value(/^(?:-f|--file)$/)]), ...(has(/^--remove-files$/) ? gone(rest.map((f) => under(dir, f))) : [])];
}

function sevenZip(words) {
  const [verb, ...rest] = words.map((w) => w.path);
  if (/^[xe]$/.test(verb ?? '')) return [{ how: 'unpack', to: rest.find((r) => /^-o./.test(r))?.slice(2) ?? '.' }];
  const files = rest.filter((r) => !r.startsWith('-'));
  return /^[adu]$/.test(verb ?? '') ? [...write(files.slice(0, 1)), ...(rest.includes('-sdel') ? gone(files.slice(1)) : [])] : [];
}

/** Where a download goes: the file it says, or the name at the end of the address. */
function download(words, { file, dir, named }) {
  const { rest, all, value, has } = sorted(words);
  const files = all(file);
  const urls = [...rest, ...all(/^--url$/)].filter((p) => /:\/\//.test(p));
  if (named ? has(named) : files.length === 0) files.push(...urls.map(lastPart));
  return write(files.filter((o) => o && o !== '-').map((o) => join(value(dir), o)));
}

const CURL = { file: /^(?:-o|--output)$/, dir: /^--output-dir$/, named: /^(?:-O|--remote-name(?:-all)?)$/ };
const WGET = { file: /^(?:-O|--output-document)$/, dir: /^(?:-P|--directory-prefix)$/ };
const ARIA = { file: /^(?:-o|--out)$/, dir: /^(?:-d|--dir)$/ };

function sed(words, command) {
  const { rest, value, has } = sorted(words);
  const hasProgram = value(/e$|^--expression$|f$|^--file$/) !== undefined;
  const files = hasProgram ? rest : rest.slice(1);
  // Its `w` step writes to a file as well. GNU sed also takes `w./x`.
  const own = harmless(command) ? [] : words.flatMap((w) => [...w.path.matchAll(/w(?:[ \t]+|(?=[.$/]|[a-z]:[\\/]))([^\s;}]+)/gi)].map((m) => m[1]));
  // Its `e` step runs a command.
  const runs = harmless(command) ? [] : words.filter((w) => /(?:^|[;{}\n\d$/])[ \t]{0,9}e[ \t]+\S/.test(w.path)).map((w) => ({ how: 'code', text: w.path }));
  return [...runs, ...write([...(has(/^(?:-i|--in-place)/) ? files : []), ...own])];
}

/** A `>` in awk with a name behind it that is not just one text. A number or a `=` is for comparing. */
const PRINTS_TO = />[ \t]*(?:[^"\s>=\d]|"[^"\n]*"[ \t]*[^\s;}#])/;

function awk(words, command) {
  // `print > "a/" "b"` writes to a/b.
  const files = write(words.flatMap((w) => [...w.path.replace(/"[ \t]+"/g, '').matchAll(/>[ \t]*"([^"]+)"/g)].map((m) => m[1])));
  // `print > f`, where `f` can be any of its other words. What is printed can have every sign in it, so all behind it counts.
  if (words.some((w, i) => (/^(?:-i|--include)$/.test(w.text) && /^inplace(?:\.awk)?$/.test(words[i + 1]?.text)) || PRINTS_TO.test(w.text.slice(w.text.search(/\bprintf?\b|$/))))) return [...files, ...given(words)];
  const code = harmless(command) ? [] : [{ how: 'code', text: words.map((w) => w.path).join('\n') }];
  return [...files, ...code];
}

/** A `*` at the start stands for a dot too here, unlike in a shell. */
const WITH_DOT = (all, sign) => (sign === '*' ? '{*,.*}' : '{?,.}');
/** More than anybody writes of `find -exec find -exec`. */
const MAX_FINDS = 5;

/** The same as lastPart for a pattern, where a `?` is a letter and not what follows an address. */
const lastName = (p) => p.replace(/[\\/]+$/, '').replace(/^.*[\\/]/, '');

/** What `find` does with what it finds, also when it hands that to another program. With `prints`, a program that changes files gets what it prints. */
function find(words, { finds: depth = 0, prints = false, byFd = {} }) {
  const texts = words.map((w) => w.text);
  const out = write(words.filter((_, i) => /^-(?:fprint0?|fprintf|fls)$/.test(texts[i - 1])).map((w) => w.path));
  if (!prints && !texts.some((t) => /^-(?:delete|exec|execdir|ok|okdir)$/.test(t))) return out;
  if (depth === MAX_FINDS) return [...given(words), { how: 'runs' }];
  // `find -L x`, `find -D tree x` and, on a Mac, `find -f x`
  const start = texts.findIndex((t, i) => !BEFORE_START.test(t) && texts[i - 1] !== '-D');
  const first = texts.findIndex((t, i) => i >= start && /^(?:[-!]|\\?\()/.test(t));
  const from = start === -1 ? [] : words.slice(start, first === -1 ? words.length : first).map((w) => w.path);
  let removes = false;
  let changes = false;
  let sure = false;
  const finds = readFind(first === -1 ? [] : words.slice(first), (program, deletes) => {
    const does = deletes ? [{ how: 'remove', to: '{}' }] : [...changesOf({ words: program, input: [], output: [], op: '', finds: depth + 1 }), ...byShell(program, depth)];
    const own = does.filter((d) => [d.to, d.from].some((p) => p?.includes('{}')) || d.how === 'listed');
    const changed = own.filter((d) => d.how !== 'copy' || d.move || d.to?.includes('{}'));
    out.push(...does.filter((d) => !own.includes(d)), ...own.filter((d) => d.how === 'copy').map((d) => ({ ...d, from: null })));
    removes ||= changed.some((d) => d.how === 'remove' || d.removes || d.move);
    changes ||= changed.length > 0;
    sure ||= changed.some((d) => d.how !== 'given' || d.inPlace);
    return changed.length > 0;
  }, prints);
  Object.assign(finds, byFd);
  if (!changes && !prints) return out;
  const nots = (i) => {
    let n = 0;
    while (/^(?:!|-not)$/.test(texts[i - 1 - n])) n += 1;
    return n;
  };
  const names = words.flatMap((w, i) => {
    // What is left out is no name of what is found.
    if (!/^-i?(?:name|path|wholename)$/.test(texts[i - 1]) || nots(i - 1) % 2 === 1) return [];
    const last = lastName(w.path);
    // `-path "./x/*"` finds what is in x.
    return [last, ...(/^[*?]+$/.test(last) ? [lastName(w.path.slice(0, -last.length))] : [])].filter(Boolean).map((n) => n.replace(/^([*?])(?=[*?]*[^*?])/, WITH_DOT));
  });
  return [...out, ...(from.length > 0 ? from : ['.']).map((f) => ({ how: 'found', from: f, names, finds, removes, sure }))];
}

/** `sh -c 'rm "$1"' _ {}` removes what was found. */
function byShell(program, depth) {
  const words = startedBy({ words: program });
  const at = words.findIndex((w) => /^-[a-z]*c$/.test(w.text));
  if (!SHELL.test(words[0]?.text ?? '') || at === -1 || !words.slice(at + 1).some((w, i) => (i === 0 ? w.text.includes('{}') : w.text === '{}'))) return [];
  const code = words[at + 1].text.replace(/\$\{?[\d@*]\}?(?!\w)/g, '{}').replace(/\bfor (\w+)(?=\s*(?:;|\n)?\s*do\b)/g, 'for $1 in {}');
  const values = variablesIn(code);
  const filled = (text) => (text ? fillIn(text, values).find((t) => t.includes('{}')) ?? text : text);
  return nestedCommands(code).flatMap((s) => s.commands).flatMap((c) => changesOf({ ...c, finds: depth + 1 })).map((d) => ({ ...d, ...(d.to && { to: filled(d.to) }), ...(d.from && { from: filled(d.from) }) })).filter((d) => [d.to, d.from].some((p) => p?.includes('{}')));
}

/** `fd -e json . x -X rm` is `find x -exec rm {}`. */
function fd(words, command) {
  const at = words.findIndex((w) => /^(?:-[xX]|--exec|--exec-batch)$/.test(w.text));
  if (at === -1) return [];
  // Behind a `;` there can be more options.
  const end = words.findIndex((w, i) => i > at && /^\\?;$/.test(w.text));
  const { patterns, folders, endings, under, inside, hidden } = readFd([...words.slice(0, at), ...(end === -1 ? [] : words.slice(end + 1))].map((w) => w.path));
  const program = words.slice(at + 1, end === -1 ? undefined : end);
  // `{.}` is the name without its ending, so that says nothing about the file that is written.
  const isOther = program.some((w) => /\{(?:\.|\/[./])\}/.test(w.text));
  const names = (list) => (isOther || !list?.length ? [] : [...list.flatMap((name, i) => [i === 0 ? '(' : '-o', '-iname', name]), ')']);
  // It never names the folder where it starts.
  const from = (places, list) => find([...[...places, ...(inside ? ['-path', inside] : []), ...names(list), ...names(endings.map((e) => `*.${e.replace(/^\./, '')}`)), '-exec'].map(wordOf), ...program, ...(program.some((w) => /\{[./]*\}/.test(w.text)) ? [] : [wordOf('{}')])], { ...command, byFd: { min: 1, noDots: !hidden } });
  const places = folders.length > 0 ? folders : ['.'];
  // The folder where it starts can fit too, and then all in it does.
  const fits = under ? places.filter((f) => `/${f}/`.includes(`/${under.replace(/^\/+/, '')}`)) : [];
  return [...from(places, patterns), ...(fits.length > 0 ? from(fits, null) : []), ...(under && hidden ? from(places.map((f) => (f === '.' ? under : `${f}/${under}`)), null) : [])];
}

/** Give files in a repository other content, without a word about which. */
const UPDATES = /^(?:am|apply|bisect|cherry-pick|clean|init|merge|pull|rebase|reset|revert|stash|submodule|subtree|switch|worktree)$/;
/** Options with a value of those that take the names of files, and of the others. */
const GIT_VALUES = [/^(?:-[a-zA-Z]*[sbBUe]|--(?:source|conflict|orphan|exclude|unified|pathspec-from-file))$/, /^(?:-[msbBCoFSutU]|--(?:message|source|outp\w*|output-directory|file|author|date|format|since|until|pathspec-from-file))$/];

function git(words, command) {
  const cloned = clonedBy(['git', ...words.map((w) => w.path)]);
  if (cloned) return [{ how: 'unpack', to: cloned.to }];
  let at = 0;
  let dir = command.words.map((w) => /^GIT_WORK_TREE=(.+)$/s.exec(asPath(w))?.[1]).find(Boolean);
  for (; words[at]?.text.startsWith('-'); at += 1) {
    const [, name, value] = /^(-C$|--work-tree(?:=|$))(.*)$/s.exec(words[at].path) ?? [];
    if (name) dir = under(dir ?? '.', value || (words[(at += 1)]?.path ?? '.'));
    else if (/^(?:-c|--git-dir|--namespace)$/.test(words[at].text)) at += 1;
  }
  const verb = words[at]?.text;
  const args = words.slice(at + 1);
  const inDir = (changes) => (dir ? changes.map((c) => ({ ...c, ...(c.to && { to: under(dir, c.to) }), ...(c.from && { from: under(dir, c.from) }) })) : changes);
  const { rest, value, has } = sorted(args, GIT_VALUES[/^(?:checkout|restore|rm|clean)$/.test(verb ?? '') ? 0 : 1]);
  const out = write([value(/^--outp?u?t?$/), ...(verb === 'archive' ? [value(/^-o$/)] : [])]);
  // `git -c core.pager="tee x" log`
  for (let i = 1; i < at; i += 1) if (words[i - 1].text === '-c') out.push(...started(words[i].text));
  if (gitLeavesFiles(verb, args.map((w) => w.text))) return inDir(out);
  if (/^(?:checkout|restore)$/.test(verb ?? '')) {
    out.push(...rest.map((to) => ({ how: 'tree', to })));
    if (rest.length === 0) out.push({ how: 'updates', to: '.' });
  } else if (verb === 'rm' && !has(/^(?:-n|--dry-run)$/)) out.push(...rest.map((to) => ({ how: 'remove', to })));
  else if (verb === 'mv') out.push(...copies(args, { move: true }));
  else if (verb === 'clean' && !has(/^(?:-[a-z]*n[a-z]*|--dry-run)$/)) out.push(...rest.map((to) => ({ how: 'remove', to })));
  // An alias, or a program such as `git-x`.
  else if (!isGitCommand(verb)) out.push(...given(args));
  if (/^(?:submodule|worktree)$/.test(verb ?? '') && args[0]?.text === 'add') {
    const { rest: [first = '', second = lastPart(first).replace(/\.git$/, '')] } = sorted(args.slice(1), /^(?:-[bB]|--(?:branch|name|reference|depth|reason))$/);
    out.push({ how: 'unpack', to: verb === 'worktree' ? first : second });
  }
  if (UPDATES.test(verb ?? '')) out.push({ how: 'updates', to: '.' });
  return inDir(out);
}
const under = (dir, p) => (ABSOLUTE.test(p) ? p : `${dir}/${p}`);

function gh(words) {
  const cloned = clonedBy(['gh', ...words.map((w) => w.path)]);
  if (cloned) return [{ how: 'unpack', to: cloned.to }];
  const [what, verb, ...rest] = words;
  if (/^(?:codespace|cs)$/.test(what?.text) && verb?.text === 'cp') return effects('scp', rest);
  if (what?.text === 'gist' && verb?.text === 'clone') return [{ how: 'unpack', to: rest[1]?.path ?? '.' }];
  if (!/^(?:run|release)$/.test(what?.text) || verb?.text !== 'download') return [];
  const { value } = sorted(rest, /^(?:-[DOnpRA]|--(?:dir|output|name|pattern|repo|archive))$/);
  const file = value(/^(?:-O|--output)$/);
  return file ? write([file]) : [{ how: 'unpack', to: value(/^(?:-D|--dir)$/) ?? '.' }];
}

function robocopy(words) {
  const [from, to] = words.filter((w) => !WINDOWS_OPTION.test(w.text));
  // The names behind `/xf` go on until the next option, so in front of the folders they look the same.
  const names = words.findIndex((w) => /^\/{1,2}(?:x[fd]|if)$/i.test(w.text));
  const logs = words.map((w) => /^\/{1,2}(?:uni)?log\+?:(.+)$/is.exec(w.path)?.[1]);
  const has = (re) => words.some((w) => re.test(w.text));
  return [...copies([from, to].filter(Boolean), { deep: true, contents: () => true, move: has(/^\/{1,2}move?$/i) }), ...(to && has(/^\/{1,2}(?:mir|purge)$/i) ? gone([`${to.path}/*`]) : []), ...write(logs), ...(names !== -1 && names < words.indexOf(to) ? given(words, { folder: true }) : [])];
}

function newItem(words) {
  const { rest, value } = sorted(words);
  const type = value(/^-(?:item\w*|type)$/i) ?? '';
  const to = [value(PS_PATH) ?? rest[0], value(/^-name$/i)].filter(Boolean).join('/');
  if (/^dir/i.test(type) || !to) return [];
  return /link|junction/i.test(type) ? [{ how: 'copy', link: true, deep: true, contents: true, from: value(/^-(?:target|val\w*)$/i) ?? null, to }] : write([to]);
}

function rename(words) {
  const { rest, value } = sorted(words);
  // The one from Perl: `rename 's/a/b/' x y`
  if (/^(?:s|y|tr)\W/.test(rest[0] ?? '')) return write(rest.slice(1));
  // The one from Linux: `rename .json .bak x.json`
  if (rest.length > 2) return [...gone(rest), ...write(rest.slice(2).map((f) => f.replace(rest[0], () => rest[1])))];
  const from = value(PS_PATH) ?? rest.shift();
  const name = value(/^-newn/i) ?? rest[0];
  if (!from || !name) return remove(from ? [from] : []);
  return [{ how: 'copy', move: true, deep: true, from, to: /[\\/]/.test(name) || !/[\\/]/.test(from) ? name : from.replace(/[^\\/]*$/, () => name) }];
}

const second = (words) => write([sorted(words).rest[1]]);
const target = (words) => {
  const { rest, value } = sorted(words);
  const to = value(PS_PATH) ?? rest[0];
  // `Get-Item x | Set-Content -Value y`
  return to ? write([to]) : [{ how: 'listed' }];
};
const everyPath = (words) => {
  const { rest, value } = sorted(words);
  return write([value(PS_PATH), ...rest]);
};
const everyRemoved = (words) => {
  const { rest, value } = sorted(withoutCmdOptions(words));
  return remove([value(PS_PATH), ...rest].filter(Boolean));
};

const CP = (words) => copies(withoutCmdOptions(words));
const MV = (words) => copies(withoutCmdOptions(words), { move: true });
const FETCH = (words) => write([sorted(words).value(/^-outf/i)]);
const BITS = (words) => {
  const { rest, value } = sorted(words);
  const from = value(/^-source$/i) ?? rest.shift() ?? '';
  const to = value(/^-dest/i) ?? rest[0];
  // Into a folder it goes under its own name.
  return write([to, join(to, lastPart(from))]);
};
const CHMOD = (words) => {
  const { rest, value, has } = sorted(words);
  return write(has(/^-[rwxXst]$/) || value(/^--reference$/) ? rest : rest.slice(1));
};
const UNPACK = (words) => {
  return [{ how: 'unpack', to: sorted(words).value(/^-d$/) ?? '.' }];
};
const EXPAND = (words) => {
  const { rest, value } = sorted(words);
  return [{ how: 'unpack', to: value(/^-dest/i) ?? rest[value(PS_PATH) ? 0 : 1] ?? '.' }];
};
const ZIP = (words) => {
  const { rest, has } = sorted(words);
  return [...write(rest.slice(0, 1)), ...(has(/^(?:-[a-zA-Z]*m[a-zA-Z]*|--move)$/) ? gone(rest.slice(1)) : [])];
};
const DEGIT = (words) => {
  const { rest } = sorted(words, /^$/);
  return rest.length === 0 ? [] : [{ how: 'unpack', to: rest[1] ?? lastPart(rest[0]) }];
};

/** By the name of the program: its arguments in, what it changes out. */
const PROGRAMS = {
  cp: CP, cpi: CP, copy: CP, 'copy-item': CP, gcp: CP,
  mv: MV, move: MV, mi: MV, 'move-item': MV, gmv: MV,
  ln: (words) => copies(words, { link: true }),
  mklink: (words) => copies(withoutCmdOptions(words).reverse(), { link: true, contents: () => true }),
  install: (words) => (words.some((w) => /^(?:-[a-zA-Z]*d|--directory)$/.test(w.text)) ? [] : copies(words)),
  rsync,
  scp: (words) => copies(words, { into: /^$/ }).filter((c) => !REMOTE.test(c.to)).map((c) => (REMOTE.test(c.from ?? '') ? { ...c, from: null } : c)),
  ditto: (words) => (words.some((w) => /^-[a-z]*x/.test(w.text)) ? [{ how: 'unpack', to: words.at(-1).path }] : copies(words, { deep: true, contents: () => 'folder' })),
  xcopy: (words) => copies(words.filter((w) => !WINDOWS_OPTION.test(w.text)), { deep: true, contents: () => 'folder' }),
  robocopy,
  rm: everyRemoved, del: everyRemoved, erase: everyRemoved, ri: everyRemoved, 'remove-item': everyRemoved, unlink: everyRemoved, shred: everyRemoved, trash: everyRemoved, rimraf: everyRemoved,
  // Without an option these only take away empty folders.
  rd: (words) => (words.some((w) => /^(?:\/{1,2}s|-r\w*)$/i.test(w.text)) ? everyRemoved(words) : []),
  rmdir: (words) => PROGRAMS.rd(words),
  tee: everyPath, 'tee-object': everyPath, sponge: everyPath, touch: everyPath, truncate: everyPath,
  chmod: CHMOD, chown: CHMOD, chgrp: CHMOD,
  dd: (words) => write(words.filter((w) => /^of=/.test(w.text)).map((w) => w.path.slice(3))),
  sed, gsed: sed, awk, gawk: awk, mawk: awk, find, fd, fdfind: fd,
  uniq: second, xxd: second,
  fx: (words) => (words.some((w) => /\bsave\b/.test(w.text)) ? given(words) : []),
  // `-w` can write to a file too, with `%output{x}` in its text.
  curl: (words) => (words.some((w) => /^-outf/i.test(w.text)) ? FETCH(words) : [...download(words, CURL), ...write(words.flatMap((w) => [...w.path.matchAll(/%output\{(?:>>)?((?:\$\{\w+\}|[^{}])+)\}/g)].map((m) => m[1])))]),
  wget: (words) => (words.some((w) => /^-outf/i.test(w.text)) ? FETCH(words) : download(words, WGET)),
  aria2c: (words) => download(words, ARIA),
  iwr: FETCH, irm: FETCH, 'invoke-webrequest': FETCH, 'invoke-restmethod': FETCH, 'start-bitstransfer': BITS,
  'set-content': target, sc: target, 'add-content': target, ac: target, 'clear-content': target, clc: target, 'out-file': target, 'export-clixml': target, 'export-csv': target,
  'new-item': newItem, ni: newItem, 'rename-item': rename, rni: rename, ren: rename, rename,
  tar, bsdtar: tar, gtar: tar, '7z': sevenZip, '7za': sevenZip, '7zz': sevenZip,
  unzip: (words) => (words.some((w) => /^-[a-zA-Z]*[lptZvz]/.test(w.text)) ? [] : UNPACK(words)), 'expand-archive': EXPAND,
  zip: ZIP, 'compress-archive': (words) => write([sorted(words).value(/^-dest/i)]),
  degit: DEGIT, tiged: DEGIT, giget: DEGIT,
  git, gh,
};

/** Only read what they are given, next to what isHarmless knows. */
const READERS = new Set('sort tree less ncdu base64 xmllint yq bat batcat most cygpath wslpath format-hex open xdg-open code cursor xxd od hexdump strings md5 shasum sha1sum sha224sum sha384sum sha512sum b2sum cksum sum ag ack dust duf eza exa lsd glow look tac fmt pr zcat zgrep zless jo gron export local declare typeset readonly unset shift return break continue exit for select case in function wait jobs kill type hash alias unalias trap source . popd dirs shopt set setopt umask ulimit eval convertfrom-json convertto-json convertto-html get-filehash get-acl get-itemproperty get-date get-command get-unique compare-object invoke-item ii add-member param throw write-verbose write-warning write-error claude claude-code zipinfo lsof mdls'.split(' '));
/** Start another program, and can write down what they see of it. */
const WRITING_WRAPPER = /^(?:strace|time)$/;
/** Have more options that write to a file than are known here. */
const MANY_OPTIONS = /^(?:curl|wget|aria2c|git|gh)$/;
/** Run what is in a file of their own, which the same line can write. */
const BUILDS = /^(?:g?make|just|npm|pnpm|yarn|bun)$/;
const BUILD_FILE = /^(?:(?:gnu)?makefile|.*\.mk|\.?justfile|package\.json)$/i;
/** Only change files when they are told to. */
const CHECKERS = new Set('prettier eslint biome stylelint jsonlint ajv check-jsonschema cspell markdownlint markdownlint-cli2 dprint oxlint ruff'.split(' '));
const FIXES = /^(?:-w|-i|--(?:write|fix\S*|apply\S*|in-place|unsafe|add-noqa\S*)|fmt|format|migrate)$/;

/** Change each file that they are given, or put another one in its place, unless one of these options is there. */
const IN_PLACE = /^(?:gzip|bzip2|xz|zstd|sd|dos2unix|unix2dos)$/;
const KEEPS = /^(?:-[a-zA-Z\d]*[cktlnp]|--(?:stdout|to-stdout|keep|test|list|preview))$/;

// In `--execute=output_document=x` the name comes two steps later.
const given = (words, more) => [...new Set(words.flatMap((w) => piecesOf(w.path)).flatMap(piecesOf))].map((to) => ({ how: 'given', to, ...more }));
/** What a command in an option changes, as in `tar -I "tee x"`. A file that it is only given says nothing. */
const started = (text) => nestedCommands(text.replace(/^(?:[|!]|[\w.-]+=)/, '')).flatMap((s) => s.commands).flatMap((c) => changesOf(c)).filter(({ how }) => !/^(?:given|listed|runs|unclear)$/.test(how));
/** What a program does, by its options. With one that is not known, any of its words can be a file that it writes to. */
function effects(name, words, command) {
  const all = readOptions(name, words);
  const does = all.flatMap((r) => [...write(r.writes), ...r.starts.flatMap(started), ...(Object.hasOwn(PROGRAMS, name) ? PROGRAMS[name](r.words, command) : [])]);
  return [...does, ...(all.every((r) => r.sure) ? [] : given(words, { folder: true }))];
}
/** Without what is in `$(...)`, which is judged by itself. */
const harmless = (command) => isHarmless({ ...command, words: command.words.map((w) => ({ ...w, inner: [] })), input: [], output: [] });

/** What comes in through `xargs` stands at the end, or where `-I` says. Here it is `{}`, wherever it stands. */
function withPiped(command, words) {
  const own = command.words.slice(0, command.words.length - words.length);
  const at = own.findLastIndex((w) => programName(w.text) === 'xargs');
  if (at === -1 || words.length === 0) return words;
  const PIPED = { text: '{}', path: '{}', inner: [] };
  const [mark, next] = own.slice(at + 1).flatMap((w, i, all) => {
    const [, value] = /^(?:-[IiJ]|--replace=?)(.*)$/.exec(w.text) ?? [];
    return value === undefined ? [] : [value, all[i + 1]?.text];
  });
  if (mark === undefined) return [...words, PIPED];
  const stands = mark || (own.some((w) => /^-[IJ]$/.test(w.text)) ? next : '{}');
  return words.map((w) => (w.text.includes(stands) ? { ...w, text: w.text.replaceAll(stands, '{}'), path: w.path.replaceAll(stands, '{}') } : w));
}

/** Programs that change the files which a patch names. The first is the one of Codex. */
const PATCHES = /^(?:apply_?patch|g?patch)$/;
/** Say what a patch would do, and do not do it, unless one of the others is there too. */
const ONLY_TRIES = /^--(?:check|dry-run|stat|numstat|summary)$/;
const APPLIES = /^--(?:app|no-)/;
/** Options of these with a value in the next word. */
const PATCH_VALUES = /^(?:-[a-zA-Z]*[BCDFVYdgioprxz]|--(?:prefix|ifdef|fuzz|version-control|basename-prefix|directory|get|input|output|strip|reject-file|debug|suffix|quoting-style|read-only|reject-format|exclude|include|whitespace|build-fake-ancestor))$/;
/** `-d x`, `-dx`, `-C x` and `--directory=x` */
const PATCH_FOLDER = /^(?:-[a-zA-Z]*?[dC]|--(?:dir[a-z]*|work-tree)(?:=|$))(.*)$/s;
/** A line in a diff that names a file it changes. `patch` also takes one that is indented, or behind a dash as in a mail. */
const DIFFED = /^(?:\w+=)?[\sX]*(?:- )?(?:(?:(diff --git)|---|\+{3}|\*{3}(?! (?:begin|end|add|update|delete|move) )|rename (?:from|to|old|new)|copy to) |index:)\s*(\S.*)$/i;
/** Leading folders that are removed one by one, counted from the end. No file that matters is deeper below where a patch starts. */
const MAX_REMOVED = 40;
/** More than any patch that somebody writes into a command. */
const MAX_PATCHED = 50_000;

/**
 * The files that a patch for Codex names. It allows blanks around such a line (codex-rs/apply-patch/src/streaming_parser.rs).
 * This also takes one that Codex would refuse, or would read as text, since a file missed here is a way past the guard.
 */
export function patchedFiles(text) {
  const out = [];
  for (const line of text.replaceAll('\u0085', ' ').split('\n')) {
    const [, file] = /^\*{3}\s*(?:(?:add|update|delete)\s+file|move\s+to)\b\s*:?(.*)$/is.exec(line.trim()) ?? [];
    if (file?.trim()) out.push(file.trim());
  }
  return out;
}

/** `"a/\150ooks.json"`, as git writes a name with unusual letters. */
const unquoted = (name) => (name.startsWith('"') ? name.replace(/^"|"$/g, '').replace(/\\([0-7]{1,3}|.)/g, (_, c) => (/[0-7]/.test(c) ? String.fromCharCode(Number.parseInt(c, 8)) : c)) : name);

/** How many leading folders `-p` removes, for each way the program could take it. Null when it could be any number, as for `patch` without it. */
function removedBy(words, inGit) {
  const all = words.flatMap((w, i) => {
    const [found, letters = '', n] = /^(?:-([a-zA-Z]*?)p|--st(?:r|ri|rip)?(?:=|$))(.*)$/s.exec(w) ?? [];
    if (found === undefined) return [];
    // In `-ip1` and `-i -p1` it is the name of a file.
    return [/[BCDFVYdgiorxz]/.test(letters) || PATCH_VALUES.test(words[i - 1]) ? '' : n || words[i + 1]];
  });
  // Git takes 1, and 0 for a name without a folder that is not in its own form.
  if (all.length === 0) return inGit ? [0, 1] : null;
  return all.length === 1 && /^\d{1,2}$/.test(all[0]) ? [Number(all[0])] : null;
}

/**
 * The files that a diff names.
 * @param {string} text
 * @param {number[]|null} [removed] how many leading folders are removed from a name. Without it, every number counts
 */
export function diffedFiles(text, removed = null) {
  const out = new Set();
  for (const line of text.split('\n')) {
    const [, two, all = ''] = DIFFED.exec(line.trimEnd()) ?? [];
    const words = all.match(/"(?:[^"\\]|\\.)*"|\S+/g) ?? [];
    // `diff --git` has the same name twice when no other line says it. Behind the others a date can stand.
    const half = all.length >> 1;
    for (const name of two ? [...words, all.slice(0, half), all.slice(half + 1)] : [all.replace(/\t.*$/s, ''), ...words.slice(0, 1)]) {
      const file = unquoted(name.trim());
      if (!file || file === '/dev/null') continue;
      const parts = file.split(/[\\/]+/);
      // Lines such as `rename to x` have no `a/` in front, so one folder less is removed there.
      const counts = removed?.flatMap((n) => (/(?:rename|copy) (?:from|to|old|new) /i.test(line) ? [n, n - 1] : [n])) ?? [...parts.keys()].filter((n) => n === 0 || n >= parts.length - MAX_REMOVED);
      for (const n of counts) if (n >= 0 && n < parts.length) out.add(n === 0 ? file : parts.slice(n).join('/'));
    }
  }
  return [...out].filter(Boolean);
}

/**
 * In a folder of a repository, `git apply` takes the names from the top of that repository, and leaves alone what is not in
 * the folder. So `.codex/x` is `x` in a folder that ends in `/.codex`.
 */
function fromTop(file, folder) {
  const [parts, at] = [file, folder].map((p) => p.split(/[\\/]+/).filter((part) => part && part !== '.'));
  const isSame = (part, name) => WILDCARD.test(part) || part.toLowerCase() === name?.toLowerCase();
  const out = [];
  for (let n = 1; n < parts.length && n <= Math.min(at.length, MAX_REMOVED); n += 1) if (at.slice(-n).every((part, i) => isSame(part, parts[i]))) out.push(`${folder}/${parts.slice(n).join('/')}`);
  return out;
}

/** Is a word one of these programs, also as `$(which patch)`? */
const isProgram = (w, names) => names.test(programName(w.text)) || w.inner.some((s) => s.commands.some((c) => c.words.some((x) => isProgram(x, names))));
/** Does a command change what a patch names? The program can also stand behind `find -exec` or `xargs`. */
export function appliesPatch(words) {
  const inGit = words.some((w) => isProgram(w, /^git$/)) && words.some((w) => /^(?:apply|am)$/.test(w.text));
  // `which patch` runs nothing.
  if (!inGit && (!words.some((w) => isProgram(w, PATCHES)) || harmless({ words, op: '' }))) return false;
  const { has } = sorted(words, PATCH_VALUES);
  return !has(ONLY_TRIES) || has(APPLIES);
}

/**
 * The files that the patches in a line change, when a command in it applies one. The text of a patch can take many ways to
 * that command, such as a pipe, a variable or a file. So every patch in the line counts, whichever way it takes.
 * @param {import('./shell-syntax.js').Command[]} commands all of a line, with those inside others
 * @param {(command: import('./shell-syntax.js').Command) => string[]} [foldersOf] where a command could start
 * @returns {Map<import('./shell-syntax.js').Command, string[]>} for each that applies a patch, the files by every name they could have there
 */
export function patchedBy(commands, foldersOf = () => []) {
  const out = new Map();
  const applying = commands.filter((c) => appliesPatch(startedBy(c)));
  if (applying.length === 0) return out;
  const texts = new Set([...printed(commands), ...commands.flatMap((c) => [...c.words.map(asPath), ...c.input.map((w) => w.text)])]);
  const all = [...new Set([...texts].flatMap((text) => [text, text.replace(/\\n|`n/g, '\n')]))];
  /** The same for each command with the same options. */
  const named = new Map();
  let count = 0;
  for (const c of applying) {
    const words = startedBy(c).map(asPath);
    const dirs = [''];
    for (const [i, word] of words.entries()) {
      const [, dir] = PATCH_FOLDER.exec(word) ?? [];
      // `git -C x apply --directory=y` works in x/y.
      if (dir !== undefined) dirs.push(dir || words[i + 1] || '.', under(dirs.at(-1) || '.', dir || words[i + 1] || '.'));
    }
    const [inGit, inPatch] = [/^git$/, PATCHES].map((names) => startedBy(c).some((w) => isProgram(w, names)));
    const removed = removedBy(words, inGit && !inPatch);
    const key = `${removed}`;
    if (!named.has(key)) named.set(key, [...new Set(all.flatMap((text) => [...patchedFiles(text), ...diffedFiles(text, removed)]))]);
    const files = named.get(key);
    const folders = inGit ? foldersOf(c).flatMap((from) => dirs.map((dir) => (dir ? under(from, dir) : from))) : [];
    count += files.length * dirs.length * (1 + folders.length);
    if (count > MAX_PATCHED) throw new Error('it names too many places');
    const there = dirs.flatMap((dir) => files.map((file) => (dir ? under(dir, file) : file)));
    out.set(c, [...new Set([...there, ...there.flatMap((file) => folders.flatMap((folder) => fromTop(file, folder)))])]);
  }
  return out;
}

/**
 * Everything one command changes.
 * @param {import('./shell-syntax.js').Command} command
 * @param {{ texts?: string[], written?: Map<string, string[]> }} [around] what is written to it through a pipe, and
 *   to files by the same line
 * @returns {Change[]}
 */
export function changesOf(command, { texts = [], written = new Map() } = {}) {
  const out = write(command.output.filter((w) => !NOWHERE.test(w.text)).map(asPath));
  const own = startedBy(command);
  const words = withPiped(command, own).map((w) => ({ ...w, path: asPath(w) }));
  if (words.length === 0) return out;
  const [first, ...args] = words;
  // `strace -o x ls`
  const outer = command.words.slice(0, command.words.length - own.length);
  const at = outer.findIndex((w) => WRITING_WRAPPER.test(programName(w.text)));
  if (at !== -1) out.push(...effects(programName(outer[at].text), command.words.slice(at + 1).map((w) => ({ ...w, path: asPath(w) }))));
  // `$x = a + b` was written as `x=a + b`.
  if (at === -1 && /^(?:\+|-f)$/i.test(first.text) && !/\s/.test(putTogether(command.words)[0])) return out;
  const name = programName(first.text);
  // `xargs sh -c 'rm "$@"' _`
  if (SHELL.test(name) && words.length > own.length) out.push(...byShell(words, command.finds ?? 0));
  // `xargs cp a b` is `cp a b` when nothing comes in.
  if (/^(?:cp|mv|ln|install)$/.test(name) && words.length > own.length && own.length > 2) out.push(...effects(name, own.slice(1).map((w) => ({ ...w, path: asPath(w) })), command));
  const repairs = CHECKERS.has(name) && args.some((w) => FIXES.test(w.text));
  if (!repairs) out.push(...effects(name, args, command));
  if (Object.hasOwn(PROGRAMS, name)) return [...out, ...(MANY_OPTIONS.test(name) && !harmless(command) ? [{ how: 'unclear' }] : [])];
  if (harmless({ ...command, words }) || READERS.has(name) || (CHECKERS.has(name) && !repairs)) return out;

  const known = [first.text.replace(/^.*[\\/]/, ''), ...(BUILDS.test(name) ? [...written.keys()].filter((f) => BUILD_FILE.test(f)) : [])].flatMap((f) => written.get(f) ?? []);
  const inPlace = repairs || (IN_PLACE.test(name) ? !args.some((w) => KEEPS.test(w.text)) : /^(?:perl|ruby)$/.test(name) && args.some((w) => /^-[\dacnlpswT]*i/.test(w.text)));
  // `conda run -n x python -c "..."`
  const other = RUNNER.test(name) || SHELL.test(name) ? -1 : args.findIndex((w) => RUNNER.test(programName(w.text)));
  if (other !== -1) out.push(...changesOf({ ...command, words: args.slice(other), output: [] }, { texts, written }));
  if (!RUNNER.test(name) || inPlace) return [...out, ...given(SHELL.test(name) || handsOver(name) ? args.filter((w) => !/\s/.test(w.text)) : args, { inPlace }), ...known.map((text) => ({ how: 'code', text })), { how: 'runs' }];
  if (args.some((w, i) => w.text === '-m' && args[i + 1]?.text === 'json.tool')) return [...out, ...write([sorted(args, /^(?:-m|--indent)$/).rest[1]])];
  const { files, code, input } = whatItRuns(words, 0, name);
  const inputs = input ? [...texts, ...command.input.filter((w) => w.given).map((w) => w.text)] : [];
  const programs = [...(code ? [code.text] : []), ...inputs, ...files.flatMap((f) => written.get(f?.text.replace(/^.*[\\/]/, '')) ?? [])];
  // What a file with a program does with its arguments is not known. Of a program on the command line it is.
  const others = args.filter((w) => w !== code && !files.includes(w));
  if (programs.length === 0) return [...out, ...given(others), { how: 'runs' }];
  return [...out, ...programs.map((text) => ({ how: 'code', text: [text, ...others.map((w) => w.path)].join('\n') })), { how: 'runs' }];
}

/** Is it known for certain what this program writes to, with these options? Then nothing else in the command counts. */
export function isFollowed(command) {
  const [first, ...args] = startedBy(command).map((w) => ({ ...w, path: asPath(w) }));
  const name = programName(first?.text ?? '');
  return Object.hasOwn(PROGRAMS, name) && (!MANY_OPTIONS.test(name) || harmless(command)) && readOptions(name, args).every((r) => r.sure);
}

// ---------- brackets of PowerShell ----------

export const GETS_FILE = /^(?:get-item|gi|get-childitem|gci)$/;
/** `[IO.File]::WriteAllText("x", "y")` and `[IO.StreamWriter]::new("x")` */
const WINDOWS_WRITES = /^\[.*\]::(?:Write|Append|Copy|Move|Delete|Replace|Create|OpenWrite)|(?:Writer|FileStream)\]::new$/i;
/** What comes out of these is text from a file, and not the name of one. */
const PRINTS_CONTENT = /^(?:get-content|gc|cat|type)$/;
/** `ri @a` takes its options from the table `$a = @{Path='x'}`. */
const SPLAT = /^@\w+$/;
const TABLE_KEY = /^(?:path|lit\w*|filep\w*|dest\w*|outf\w*)$/i;
const FILE_CLASS = /^\[(?:System\.)?IO\./i;
const SCRIPT = /\.(?:ps1|psm1|bat|cmd|sh|py|rb|pl|[cm]?js)$/i;
/** Does the program in front of a bracket take a text in it for a text, and not for something to run? */
function takesText(front) {
  const [program] = startedBy({ words: front });
  if (!program || front.some((w) => SCRIPT.test(w.text))) return false;
  const name = programName(program.text);
  return FILE_CLASS.test(program.text) || Object.hasOwn(PROGRAMS, name) || READERS.has(name) || harmless({ words: front, op: '' });
}
/**
 * Is it only a text, such as `("x")` and `("x" + "y")`? In a shell `("rm" -f x)` starts something, so more than one
 * word also needs a program in front with a name that only PowerShell has.
 */
const isText = ({ output, input }, words, front) => words[0]?.quotes && output.length + input.length === 0 && takesText(front) && (words.length === 1 || (/^(?:[a-z]+-[a-z]+$|\[)/i.test(front[0].text) && (words.every((w) => w.quotes) || /^(?:\+|-f)$/i.test(words[1].text))));
/** Words put together for one line. Only a line written to be slow needs more. */
const MAX_IN_BRACKETS = 200_000;
const wordOf = (path) => ({ text: path, path, inner: [] });

/** Words the way PowerShell puts them together: `a + b`, and `'{0}/b' -f a`. */
export function putTogether(words) {
  const out = [];
  words.forEach((w, i) => {
    const text = asPath(w);
    if (words[i - 1]?.text === '+' && out.length > 0) out.push(out.pop() + text);
    else if (/^-f$/i.test(text) && out.length > 0) out.push(out.pop().replace(/\{(\d+)\}/g, (all, n) => (words[i + 1 + Number(n)] ? asPath(words[i + 1 + Number(n)]) : all)));
    else if (text !== '+') out.push(text);
  });
  return out;
}

/**
 * What programs change when brackets or a table say where, as in `Set-Content ($HOME + '/x') y`. For `parse` a bracket
 * ends the command. So what is in it, and what stands behind it, is given to the program in front of it here.
 * @param {import('./shell-syntax.js').Command[]} commands those of one script, in their order
 * @returns {{ changes: Map<import('./shell-syntax.js').Command, Change[]>, values: Set<import('./shell-syntax.js').Command> }}
 *   `values` are those that start nothing, such as the text in `Get-Content ("x")`
 */
export function changesInBrackets(commands) {
  const changes = new Map();
  const values = new Set();
  const hasFile = commands.some((c) => GETS_FILE.test(programName(c.words[0]?.text ?? '')));
  const table = commands.flatMap(({ words: [first, is, value] }) => {
    const [, key, own] = /^(\w+)=(.+)$/s.exec(first?.path ?? '') ?? (is?.text === '=' && value ? ['', first.path, value.path] : []);
    return TABLE_KEY.test(key ?? '') ? [wordOf(`-${key}`), wordOf(own)] : [];
  });
  let left = MAX_IN_BRACKETS;
  const spend = (n) => {
    left -= n;
    if (left < 0) throw new Error('it names too many places');
  };
  const changedBy = (words) => {
    spend(words.length);
    return changesOf({ words, input: [], output: [], op: '' });
  };
  const mayChange = (program) => (program?.startsWith('[') ? WINDOWS_WRITES.test(program) : Boolean(program) && (program !== '.method' || hasFile));
  const open = [];
  /** Those of them whose words matter. */
  const watched = [];
  /** The words of the program whose bracket was closed just now. */
  let before = null;
  commands.forEach((c, i) => {
    // The options behind a bracket were written as `: -Path x`.
    const words = c.words[0]?.text === ':' ? c.words.slice(1) : c.words;
    const goesOn = before !== null && (commands[i - 1].op === ')' || words[0]?.text.startsWith('-'));
    const own = goesOn ? [...before, ...words] : words;
    const found = goesOn && words.length > 0 ? changedBy(own) : [];
    if (table.length > 0 && words.some((w) => SPLAT.test(w.text))) found.push(...changedBy([...words.filter((w) => !SPLAT.test(w.text)), ...table]));

    if (open.length > 0 && isText(c, words, open.at(-1).front)) values.add(c);
    const texts = words.length === 0 || PRINTS_CONTENT.test(programName(words[0].text)) ? [] : putTogether(words);
    for (const o of words.length > 0 ? watched : []) {
      spend(1);
      o.isEmpty = false;
      o.texts.push(...texts);
    }
    if (c.op === '(') {
      const program = startedBy({ words: own })[0]?.text;
      open.push({ front: own, program, counts: mayChange(program), texts: [], isEmpty: true });
      if (open.at(-1).counts) watched.push(open.at(-1));
    } else if (c.op === ')') {
      const { front, program, counts, texts, isEmpty } = open.pop() ?? {};
      if (counts) watched.pop();
      // The parts of a list, or what is in more brackets, can be one path: `[IO.Path]::Combine($HOME, 'x')`.
      const paths = counts ? new Set([...texts, texts.filter((t) => !t.startsWith('-')).join('/')]) : [];
      for (const to of paths) {
        // A text with spaces in it is no path, but it can be code: `iex ("rm x")`.
        if (/\s/.test(to) && !/^[.~$\\/]|^[A-Za-z]:/.test(to) && takesText(front)) continue;
        if (handsOver(programName(program))) found.push(...nestedCommands(to).flatMap((s) => s.commands).flatMap((x) => changesOf(x)));
        for (const it of changedBy([...front, wordOf(to)])) if (it.to === to || (it.move && it.from === to)) found.push(it.to === to ? it : { how: 'remove', to });
      }
      before = counts && !isEmpty ? [...front, wordOf(texts.length === 1 ? texts[0] : '_')] : null;
    } else if (words.length > 0 || c.op !== ';') before = null;
    if (found.length > 0) changes.set(c, found);
  });
  return { changes, values };
}
