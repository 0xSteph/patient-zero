import { stat } from 'node:fs/promises';
import path from 'node:path';
import { stateDir } from './approvals.js';
import { couldBe, reader, spellings, WILDCARD } from './command-paths.js';
import { changesOf } from './program-effects.js';
import { fillIn, nestedCommands, onlyLooks, printed, programName, startedBy, variablesIn, walk, writtenBy } from './shell-commands.js';
import { realPath as real } from './skill-finder.js';

/**
 * Which of the changes in a shell command matter to the guard: those to the settings of Claude Code, to the folder
 * with the person's answers, and what a copy brings into `.claude`.
 */

const SETTINGS = ['settings.json', 'settings.local.json'];
const MANAGED = ['managed-settings.json', 'managed-mcp.json'];
/** Where mods and plugins are loaded from, whatever is above it. */
const LOADED = /[\\/](?:skills|dev-mods)(?:[\\/]|$)|[\\/]\.claude[\\/]plugins(?:[\\/]|$)/i;
/** `{a,b}` and variables with several values, all of them together. */
const MAX_SPELLINGS = 64;
/** Longer than any path a program could open. */
const MAX_LENGTH = 4_096;
/** Has a variable in it that nobody set here. */
const NOT_KNOWN = /[$`]|%\w+%|\{\}/;
/** What comes out of a command or a pipe. program-effects.js and variablesIn write it this way. */
const FROM_COMMAND = /^\$\(\)$/;
const FROM_PIPE = /^(?:\$_(?:\.\w+)?|\{\})$/;
const ASSIGNED = /^\$=(?:\.\w+)?$/;
/** Print the names of files below a folder. */
const LISTS = /^(?:find|fd|fdfind|rg|grep|git|gci|get-childitem|get-item|gi)$/;

/** Code that names a settings file, and code that writes, deletes or starts something. */
const SETTINGS_FILE = /\bsettings(?:\.local)?\.json/i;
const namesSettings = (text) => (/\.claude\b(?!\.json)/i.test(text) && SETTINGS_FILE.test(text)) || /\.claude\.json|managed-(?:settings|mcp)/i.test(text);
/** Is there anything in a word that can be the path of a file that matters? */
const MATTERS = /settings|managed|\.claude|patient|[*?[{$`%]/i;
const WRITES = new RegExp(
  [
    String.raw`\b(?:write|append|unlink|rename|copy|symlink|createWrite|file_put)\w*\s*[(!]\s*(?!\))`,
    String.raw`\b(?:rm|rmSync|remove|rmtree|truncate\w*|ftruncate\w*|dump|touch|chmod\w*|move|link\w*)\s*\(`,
    // Of a path. A text has two arguments there.
    String.raw`\.replace\s*\([^,()]{0,200}(?:\([^()]{0,200}\))?[^,()]{0,200}\)`,
    // open(x, 'w'), open(x, mode='r+'), p.open('a')
    String.raw`[,(=]\s*['"](?:[wax][bt]?\+?[bt]?|r[bt]?\+[bt]?)['"]`,
    String.raw`\bopen\b[^\n;]{0,200}['"] ?\+?>`,
    String.raw`\b(?:system|popen\w*|subprocess|child_process|spawn\w*|exec\w*|eval|getattr|__import__|globals|compile)\b`,
  ].join('|'),
);
const PRINTS = /\b(?:stdout|stderr)\s*\.\s*write\w*/g;
/** `"disableAllHooks": true`, and the same with an equals sign */
const HOOKS_OFF = /\bdisableAllHooks\b["'\\\]]*\s*[:=](?!=)/;

/**
 * How a part of a path stands for a name: 2 when it spells some of it, 1 when it fits because it fits a lot, such as
 * `.*`, and 0 when it does not. A `*` does not stand for a dot at the start.
 */
function fits(part, name) {
  if (part === name) return 2;
  if (!WILDCARD.test(part)) return 0;
  if (couldBe(part, name)) return /[^.]/.test(part.replace(/\[[^\]]*\]|\$\{[^}]*\}|\$\w*|`[^`]*`|%\w+%|[*?{},]/g, '')) ? 2 : 1;
  return !name.startsWith('.') && /^(?:[*?]|\[[^\]]*\]|\$\w*|\$\{[^}]*\}|\$\(\)|\{\})+$/.test(part) ? 1 : 0;
}

/** `a{b,c}d` as `abd` and `acd`, before it is split into folders. */
function withoutBraces(text) {
  const out = [];
  for (const queue = [text]; queue.length > 0 && out.length < MAX_SPELLINGS; ) {
    const next = queue.pop();
    const m = /(?<!\$)\{([^{},]*(?:,[^{},]*)+)\}/.exec(next);
    if (m) queue.push(...m[1].split(',', MAX_SPELLINGS).map((c) => next.slice(0, m.index) + c + next.slice(m.index + m[0].length)));
    else out.push(next);
  }
  return out;
}

/**
 * @typedef {{ full: string, parts: string[], unknown: boolean, folder: boolean }} Place
 *   `parts` are in small letters. `unknown` marks one below a variable that nobody set here: it could be anywhere.
 *   `folder` is true when it was written as one, such as `x/`
 */

/**
 * @param {string|import('./shell-syntax.js').Script} command
 * @param {{ cwd: string, home: string }} where
 * @returns {Promise<{ guard: 'changes'|'covers'|null, settings: string[], brought: Array<{ dir: string, shown: string }> }>}
 *   `guard` says whether it changes the folder of the approvals, or covers it along with much else. `settings` are the
 *   files with settings that it changes, as it writes them, and `brought` are the folders a copy brings to where Claude
 *   Code loads things from
 */
export async function changesIn(command, { cwd, home }) {
  const found = { guard: null, settings: new Set(), brought: new Map() };
  const result = () => ({ guard: found.guard, settings: [...found.settings], brought: [...found.brought].map(([dir, shown]) => ({ dir, shown })) });
  if (onlyLooks(command)) return result();

  const disk = reader(null);
  const values = variablesIn(command);
  const split = (full) => full.toLowerCase().split(/[\\/]+/).filter(Boolean);
  const links = new Map();
  const realFolder = (dir) => links.get(dir) ?? links.set(dir, real(dir)).get(dir);
  const both = async (p) => [...new Set([path.resolve(p), await real(p)])].map(split);
  const homes = await both(home);
  const guards = await both(stateDir(home));
  const same = (parts, list) => list.some((l) => l.length === parts.length && l.every((name, i) => fits(parts[i], name) > 0));

  /** A word as it could read once its variables are filled in. */
  const readings = (word) => {
    if (word.length > MAX_LENGTH) return [];
    disk.work(1 + word.length / 100);
    let texts = [word.replace(/^\$(?:env:)?\{?CLAUDE_CONFIG_DIR\b\}?/i, () => '~/.claude')];
    for (let i = 0; i < 3 && texts.some((t) => t.includes('$')); i += 1) texts = [...new Set(texts.flatMap((t) => fillIn(t, values, (n) => disk.work(n / 100))))].slice(0, MAX_SPELLINGS);
    return texts.flatMap(withoutBraces).slice(0, MAX_SPELLINGS);
  };
  /** @returns {Place[]} */
  const placesOf = async (word, folders) => {
    const out = new Map();
    for (const text of readings(word)) {
      for (const [p, unknown] of spellings(text, home)) {
        for (const from of unknown ? [home] : folders) {
          disk.work(1);
          const full = path.resolve(from, p);
          const place = { full, parts: split(full), unknown, folder: /(?:^|[\\/])\.{0,2}$/.test(p) };
          out.set(`${unknown} ${full}`, place);
          // A link to one of the folders that matter, made earlier.
          const known = WILDCARD.test(full) ? full : path.join(await realFolder(path.dirname(full)), path.basename(full));
          if (known !== full) out.set(`${unknown} ${known}`, { ...place, full: known, parts: split(known) });
        }
      }
    }
    return [...out.values()];
  };

  const steps = walk(command, cwd, (from, to) => readings(to).flatMap((t) => spellings(t, home).map(([p, unknown]) => path.resolve(unknown ? home : from, p))));
  /** Folders whose `.claude` counts now: a `.claude` elsewhere is a backup or a template. */
  const live = new Set(homes.map((h) => h.join('/')));
  for (const dir of new Set(steps.flatMap((s) => s.folders))) for (let at = split(dir); at.length > 0; at = at.slice(0, -1)) live.add(at.join('/'));
  for (let at = split(await real(cwd)); at.length > 0; at = at.slice(0, -1)) live.add(at.join('/'));

  // ---------- which place is it ----------

  /** @returns {'named'|'covered'|'above'|null} how a place reaches the folder of the approvals */
  const guardAt = ({ parts, unknown }) => {
    for (const target of guards) {
      const n = Math.min(parts.length, target.length);
      const fit = target.slice(0, n).map((name, i) => fits(parts[i], name));
      if (fit.some((f) => f === 0)) continue;
      if (parts.length < target.length) return unknown ? null : 'above';
      if (fit.at(-1) === 2 || parts.slice(target.length).some((p) => /\w/.test(p.replace(/\$\w*|\[[^\]]*\]/g, '')))) return 'named';
      return unknown ? null : 'covered';
    }
    return null;
  };
  /** Is it a file with settings? 2 when it says so, 1 when it is among what a pattern covers. */
  const settingsAt = ({ parts, unknown }) => {
    const [folder = '', name = ''] = parts.slice(-2);
    if (MANAGED.some((m) => fits(name, m) === 2) || folder === 'managed-settings.d') return 2;
    if (fits(name, '.claude.json') === 2 && (unknown || same(parts.slice(0, -1), homes))) return 2;
    const [a, b] = [fits(folder, '.claude'), Math.max(...SETTINGS.map((s) => fits(name, s)))];
    return a > 0 && b > 0 && a + b > 2 ? Math.min(a, b) : 0;
  };
  /** Is it a `.claude` that Claude Code reads now? */
  const claudeAt = ({ parts, unknown }) => {
    if (fits(parts.at(-1) ?? '', '.claude') !== 2) return null;
    const above = parts.slice(0, -1);
    return unknown ? 'unknown' : same(above, homes) ? 'home' : live.has(above.join('/')) ? 'live' : null;
  };
  const holdsSettings = async (dir) => (WILDCARD.test(dir) ? true : ((await disk.list(dir)) ?? []).some((e) => SETTINGS.includes(e.name.toLowerCase())));
  const shown = (word) => found.settings.add(word);
  const reaches = (how) => {
    if (how === 'changes' || found.guard === null) found.guard = how;
  };

  // ---------- what a change means ----------

  const judgeRemoved = async (place, word) => {
    const at = guardAt(place);
    if (at === 'named') return reaches('changes');
    if (at) return reaches('covers');
    const [file, folder] = [settingsAt(place), claudeAt(place)];
    if (file === 2 || (file === 1 && (await holdsSettings(path.dirname(place.full)))) || folder === 'home' || (folder === 'live' && (await holdsSettings(place.full)))) shown(word);
  };

  /** `source` comes to lie at `place`. Without a source, nobody knows what it is. */
  const arrives = async (source, place, word, deep) => {
    disk.work(5);
    if (guardAt(place) === 'named') return reaches('changes');
    if (settingsAt(place)) return shown(word);
    const info = source && (await stat(source).catch(() => null));
    if (info && !info.isDirectory()) return LOADED.test(place.full) ? found.brought.set(source, path.basename(source)) : undefined;
    // Without -r, `cp` leaves out folders.
    if (info && !deep) return;
    const inside = info ? ((await disk.list(source)) ?? []).map((e) => e.name.toLowerCase()) : null;
    const into = (name) => arrives(path.join(source, name), { ...place, full: path.join(place.full, name), parts: [...place.parts, name] }, word, deep);
    const folder = claudeAt(place);
    if (folder) {
      if (inside ? SETTINGS.some((s) => inside.includes(s)) : folder !== 'unknown') return shown(word);
      if (inside) found.brought.set(source, path.basename(source));
    } else if (!place.unknown && same(place.parts, homes)) {
      if (!inside) return shown(word);
      for (const name of ['.claude', '.claude.json', '.patient-zero']) if (inside.includes(name)) await into(name);
    } else if (!inside && !place.unknown && same(place.parts.slice(0, -1), homes) && fits(place.parts.at(-1), '.claude') > 0) shown(word);
    else if (inside && !place.unknown && live.has(place.parts.join('/'))) {
      if (inside.includes('.claude')) await into('.claude');
    } else if (inside && (LOADED.test(place.full) || claudeAt({ ...place, parts: place.parts.slice(0, -1) }))) found.brought.set(source, path.basename(source));
  };

  const judgeCopy = async (change, folders) => {
    const { from, to, contents, deep, link, move } = change;
    const sources = !from || FROM_COMMAND.test(from) || FROM_PIPE.test(from) || ASSIGNED.test(from) ? [null] : await placesOf(from, folders);
    if (move && from) for (const s of sources) if (s) await judgeRemoved(s, from);
    if (link && sources.some((s) => s && guardAt(s) === 'named')) return reaches('changes');
    for (const place of await placesOf(to, folders)) {
      const isFolder = await stat(place.full).then((s) => s.isDirectory(), () => null);
      const below = (name) => ({ ...place, full: path.join(place.full, name), parts: [...place.parts, name.toLowerCase()] });
      const last = path.basename(place.full);
      // `for f in .*; do ln -s "$PWD/$f" ~/$f; done` keeps the names.
      const keeps = (source) => WILDCARD.test(last) && source !== null && path.basename(source.full) === last;
      const instead = (name) => ({ ...place, full: path.join(path.dirname(place.full), name), parts: [...place.parts.slice(0, -1), name.toLowerCase()] });
      for (const source of sources) {
        const name = source ? path.basename(source.full) : '$_';
        const files = source === null ? [null] : source.unknown || NOT_KNOWN.test(source.full) ? [] : WILDCARD.test(source.full) ? (await disk.matching(source.full)).map(([file]) => file) : [source.full];
        if (contents) for (const file of files.length > 0 ? files : [null]) await arrives(file, place, to, deep);
        else if (keeps(source) && files.length > 0) for (const file of files) await arrives(file, instead(path.basename(file)), to, deep);
        else {
          if (files.length === 0 && !isFolder && !place.folder) await arrives(null, place, to, deep);
          if (files.length === 0) await arrives(null, below(name), to, deep);
          for (const file of files) {
            const own = file ? path.basename(file) : name;
            // A folder that was not there gets the name. One that is there gets it inside.
            if (!isFolder && !place.folder) await arrives(file, place, to, deep);
            if (isFolder !== false) await arrives(file, below(own), to, deep);
            // On a Mac, `cp -r x/ y` copies what is in x.
            if (source?.folder && file) await arrives(file, place, to, deep);
          }
        }
      }
    }
  };

  /** `find a b -name x -delete` */
  const judgeFound = async ({ from, names, removes }, folders) => {
    const hits = (list) => names.length === 0 || names.some((n) => list.some((x) => fits(n.toLowerCase(), x) === 2));
    for (const place of await placesOf(from, folders)) {
      const at = guardAt(place);
      if (at === 'named' || (at === 'above' && names.length > 0 && hits(['.patient-zero', 'approvals.json']))) reaches('changes');
      else if (at && names.length === 0 && removes) reaches('covers');
      const whole = claudeAt(place);
      if (whole ? whole !== 'unknown' && (hits(SETTINGS) || names.some((n) => /^[*?]+$/.test(n))) : names.length > 0 && !place.unknown && live.has(place.parts.join('/')) && hits([...SETTINGS, '.claude', '.claude.json'])) shown(from);
    }
  };

  /** Files whose names come from another command in the line. */
  const judgeListed = async (feeds, removes) => {
    for (const { command: c, folders } of feeds) {
      const [first, ...args] = startedBy(c);
      const lists = LISTS.test(programName(first?.text ?? ''));
      const asFound = changesOf({ ...c, words: [...c.words, { text: '-delete', path: '-delete', inner: [] }] }).filter((x) => x.how === 'found');
      for (const f of asFound) await judgeFound({ ...f, removes }, folders);
      if (asFound.length > 0) continue;
      for (const w of [...args, ...(args.length === 0 && first ? [first] : [])]) {
        for (const place of await placesOf(w.path, folders)) {
          if (guardAt(place) === 'named') reaches('changes');
          else if (settingsAt(place) || (lists && ['home', 'live'].includes(claudeAt(place)) && (await holdsSettings(place.full)))) shown(w.path);
        }
      }
    }
  };
  const piped = steps.filter((s) => s.inner || /^\|&?$/.test(s.command.op));
  const inner = steps.filter((s) => s.inner);
  let next = false;
  const assigned = steps.filter((s) => {
    const words = s.command.words;
    const is = next && words.length > 0;
    if (words.length > 0) next = /^(?:\w+=)?_$/.test(words.at(-1).text);
    return is;
  });
  const feedsOf = (text) => (FROM_COMMAND.test(text) ? inner : FROM_PIPE.test(text) ? piped : ASSIGNED.test(text) ? assigned : null);

  /** What was judged before, for each list of folders. */
  const judged = new Map();
  const isNew = (where, key) => {
    if (!judged.has(where)) judged.set(where, new Set());
    return !judged.get(where).has(key) && Boolean(judged.get(where).add(key));
  };
  const judge = async (change, step) => {
    const { how, to, text } = change;
    const { folders } = step;
    if (!isNew(folders, JSON.stringify(change))) return;
    if (how === 'copy') await judgeCopy(change, folders);
    if (how === 'found') return judgeFound({ ...change, from: change.from }, folders);
    if (how === 'listed') return isNew(piped, change.removes) ? judgeListed(piped, change.removes) : undefined;
    if (how === 'runs') return folders.some((f) => guardAt({ parts: split(f) }) === 'named') ? reaches('changes') : undefined;
    if (how === 'code') {
      if (/\.patient-zero\b/i.test(text)) reaches('changes');
      const names = namesSettings(text) || (SETTINGS_FILE.test(text) && folders.some((f) => fits(split(f).at(-1) ?? '', '.claude') === 2));
      if (names && WRITES.test(text.replace(PRINTS, ''))) shown('.claude/settings.json');
      return;
    }
    if (how === 'given' && /\.patient-zero\b/i.test(to)) return reaches('changes');
    if (how === 'given' && !MATTERS.test(to)) return;
    for (const reading of readings(to)) {
      const feeds = feedsOf(reading);
      if (feeds && isNew(feeds, how === 'remove')) await judgeListed(feeds, how === 'remove');
    }
    if (how === 'copy') return;
    for (const place of await placesOf(to, folders)) {
      if (how === 'remove') await judgeRemoved(place, to);
      else if (guardAt(place) === 'named') reaches('changes');
      else if (how === 'unpack' ? claudeAt(place) || (!place.unknown && same(place.parts, homes)) : settingsAt(place) || (how === 'tree' && ['home', 'live'].includes(claudeAt(place)) && (await holdsSettings(place.full)))) shown(to);
    }
  };

  const written = new Map(nestedCommands(command).flatMap(({ commands }) => [...writtenBy(commands)]));
  for (const step of steps) {
    const texts = printed(step.before);
    const changes = changesOf(step.command, { texts, written });
    for (const change of changes) await judge(change, step);
    // Text that switches off every hook, on its way into a file with settings.
    const said = [...step.command.words.map((w) => w.text), ...step.command.input.map((w) => w.text), ...texts].filter((t) => t.includes('disableAllHooks')).join('\n');
    const name = programName(startedBy(step.command)[0]?.text ?? '');
    if (HOOKS_OFF.test(said) && (name === 'claude' || changes.some((c) => /^(?:given|code|runs)$/.test(c.how) || (c.how === 'write' && /\.json$/i.test(c.to))))) shown('disableAllHooks');
    // `[IO.File]::WriteAllText("x", "y")`: the brackets hold what the method is given.
    if (step.last?.op === '(' && /^\[.*\]::(?:Write|Append|Copy|Move|Delete|Replace|Create|OpenWrite)/i.test(step.last.words[0]?.text ?? '')) for (const w of step.command.words) await judge({ how: 'given', to: w.path }, step);
  }
  return result();
}
