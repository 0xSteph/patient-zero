import { createHash } from 'node:crypto';
import { lstat, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stateDir } from './approvals.js';
import { mentionOf, otherClaudeDir } from './claude-dir.js';
import { CLAUDE_DIR, couldBe, isShortFor, LOOK, MAX_SPELLINGS, piecesOf, reader, spellings, WILDCARD, withoutBraces } from './command-paths.js';
import { changesInBrackets, changesOf, GETS_FILE, patchedBy, putTogether } from './program-effects.js';
import { ABSOLUTE, asPath, CHANGES_FOLDER, fillIn, isHarmless, nestedCommands, NOWHERE, onlyChecks, onlyLooks, printed, programName, startedBy, variablesIn, walk, writtenBy } from './shell-commands.js';
import { elsewhere, realPath as real } from './skill-finder.js';

/**
 * Which of the changes that a shell command makes matter to the guard: those to the settings of Claude Code, those to
 * the folder with the person's answers, and what a copy brings into `.claude`. program-effects.js says what changes.
 */

const SETTINGS = ['settings.json', 'settings.local.json'];
const MANAGED = ['managed-settings.json', 'managed-mcp.json'];
/** Where mods and plugins are loaded from, whatever is above it. */
const LOADED = /[\\/](?:skills|dev-mods)(?:[\\/]|$)|[\\/]\.claude[\\/]plugins(?:[\\/]|$)/i;
/** Longer than any path a program could open. */
const MAX_LENGTH = 4_096;
/** Has a variable in it that nobody set here. */
const NOT_KNOWN = /[$`]|%\w+%|\{\}/;
/** Folders that every shell has a variable for. */
const KNOWN_FOLDER = /^\$(?:\{(?:HOME|PWD)\}|(?:HOME|PWD)\b)/;
/** The same for the one for files that are only needed for a while. It is not set everywhere. */
const TEMP_FOLDER = [/^\$(?:TMPDIR|TMP|TEMP|RUNNER_TEMP|\{(?:TMPDIR|TMP|TEMP|RUNNER_TEMP)\})(?=[\\/]|$)/, /^(?:\$env:(?:TMP|TEMP|RUNNER_TEMP)|\$\{env:(?:TMP|TEMP|RUNNER_TEMP)\}|%(?:TMP|TEMP)%)(?=[\\/]|$)/i];
/** Where that one is only read. */
const USES_TEMP = /(?:\$(?:env:)?(?:TMPDIR|TMP|TEMP|RUNNER_TEMP)\b|\$\{(?:env:)?(?:TMPDIR|TMP|TEMP|RUNNER_TEMP)\}|%(?:TMP|TEMP)%)(?![ \t]*(?:,|[-+*/]?=))/gi;
/** The name in any other place, which can give it a value: `TMP=x`, `read TMP`, `Set-Item env:temp x`. */
const SETS_TEMP = [/(?<![\w.\\/-])(?:TMPDIR|TMP|TEMP|RUNNER_TEMP)(?![\w.\\/-])/, /\benv:(?!\w)|(?:\benv:|['"])(?:TMP|TEMP|RUNNER_TEMP)\b/i];
/** Words that stand for what another command prints. variablesIn says which is which. */
const FROM_COMMAND = /^\$\(\)$/;
const FROM_PIPE = /^(?:\$_(?:\.\w+)?|\{\})$/;
const ASSIGNED = /^\$=(?:\.\w+)?$/;
/** Their first word is what they look for, unless an option says it. */
const GREPS = /^(?:[ef]?grep|rg|ag|ack)$/;
const SAYS_WHAT = /^(?:-[a-zA-Z]*[ef]|--(?:regexp|file|files))$/;
/** Print the names of files below a folder. */
const LISTS = /^(?:find|fd|fdfind|rg|grep|git|gci|get-childitem|get-item|gi)$/;
/** What these do only depends on their words and on the files they name. */
const PLAIN = /^(?:|cp|mv|ln|rm|rmdir|unlink|install|touch|mkdir|chmod|tee|sponge|sed|cd|pushd|popd|copy|move|del|erase|md|sl|(?:copy|move|remove|rename|new|clear)-(?:item|content)|(?:set|add|out)-(?:content|file|location)|push-location|pop-location|convertto-json|convertfrom-json|for|done|fi|esac|case|if|then|else|\{|\}|set|export|_)$/;
/** Their words are text, not files. */
const ECHOES = /^(?:echo|printf|write-(?:output|host))$/;
const MAX_COMPARED = 1024 * 1024;

const SETTINGS_FILE = /\bsettings(?:\.local)?\.json/i;
/** Does code name a file with settings? */
const namesSettings = (text) => (/\.claude\b(?!\.json)|CLAUDE_CONFIG_DIR/i.test(text) && SETTINGS_FILE.test(text)) || /\.claude\.json|managed-(?:settings|mcp)/i.test(text);
/** Is there anything in a word that can be the path of a file that matters? `~1` is in the short names of Windows. */
const MATTERS = /settings|installed_plugins|known_marketplaces|managed|\.claude|patient|~\d|[*?[{$`%]/i;
/** In code, where the plugin of the guard is, and what says that it is there. */
const NAMES_PLUGIN = /\.claude\W{1,9}plugins(?:\W{1,9}(?:cache|marketplaces))?[\\/]?["'`*]|plugins\W{1,9}(?:cache|marketplaces)\W{1,9}(?:[\w.-]{1,99}\W{1,9})?patient-zero|(?:installed_plugins|known_marketplaces)\.json/i;
const NAMES_GUARD = /\.patient-zero\b/i;
/** Names that every version of the plugin has, also when nobody can look at its folder. */
const PLUGIN_FILES = ['plugins', 'cache', 'patient-zero', 'guard.js', 'guard-run.js', 'hooks.json', 'installed_plugins.json', 'known_marketplaces.json'];
/** A path, also behind an option or `NAME=`. A text with spaces in it that starts another way is no path. */
const IS_PATH = /^\S*$|^(?:-[\w-]*[:=]?|\w+=)?(?:[~$\\/.]|[A-Za-z]:[\\/])/;
/** Options for what is left out. */
const LEAVES_OUT = /^--?(?:exclude|ignore|glob|iglob)/;
/** Look for a text. */
const SEARCHES = /^(?:[efz]?grep|rg|ag|ack|sed|git|select-string|sls|findstr)$/;
/** Hand on what is in a file, or a yes or no, but not its name. */
const PRINTS_CONTENT = /^(?:cat|bat|batcat|jq|head|tail|tac|nl|less|more|base64|tar|zip|type|get-content|gc|test|\[|\[\[|test-path)$/;
/** `| while read x; do ...`, `| ForEach-Object { ... }` and `| ( ... )` */
const FEEDS_BLOCK = /^(?:read|mapfile|readarray|foreach-object|foreach|%)?$/i;
/** Keep a name for later in the line. */
const KEEPS_NAME = /^(?:for|select|read|mapfile|readarray|set|export|declare|typeset|local|readonly|:)$/;
/** Bring a loop no more files, and give its variable no other value. */
const ONLY_LOOPS = /^(?:for|do|done|if|then|fi|continue|test|\[|\[\[|echo|basename)$/;
/** Code that writes, deletes or starts something. */
const WRITES = new RegExp(
  [
    String.raw`\b(?:write|append|unlink|rename|copy|symlink|createWrite|file_put)\w*\s*[(!]\s*(?!\))`,
    String.raw`\b(?:rm|rmSync|remove|rmtree|truncate\w*|ftruncate\w*|dump|touch|chmod\w*|move|link\w*)\s*\(`,
    // Perl and Ruby need no brackets, and `Path(x).unlink()` has nothing in them.
    String.raw`\b(?:unlink|rename)\s*["'$(]|\bFile\.delete\b|\bFileUtils\.\w|\binplace\s*=\s*True\b`,
    // Of a path. That of a text has two arguments.
    String.raw`\.replace\s*\([^,()]{0,200}(?:\([^()]{0,200}\))?[^,()]{0,200}\)`,
    // open(x, 'w'), open(x, mode='r+'), p.open('a')
    String.raw`[,(=]\s*['"](?:[wax][bt]?\+?[bt]?|r[bt]?\+[bt]?)['"]`,
    String.raw`\bopen\b[^\n;]{0,200}['"] ?\+?>`,
    String.raw`\b(?:system|popen\w*|subprocess|child_process|spawn\w*|exec\w*|eval|getattr|__import__|globals|compile)\b`,
  ].join('|'),
);
const PRINTS = /\b(?:stdout|stderr)\s*\.\s*write\w*/g;
/** `"disableAllHooks": true`, the same with an equals sign, and the words of `claude config set` */
const HOOKS_OFF = /\bdisableAllHooks\b["'\\\]]*\s*[:=](?!=)|\bconfig set (?:-\S+ )?disableAllHooks\b/;

/**
 * How a part of a path stands for a name: 2 when it spells some of it, 1 when it fits because it fits a lot, such as
 * `.*`, and 0 when it does not. A `*` does not stand for a dot at the start.
 */
function fits(part, name) {
  if (part === name || isShortFor(part, name)) return 2;
  // Whatever a command prints can be anything, like a variable.
  part = part.replace(/\$(?:\(\)|=)/g, () => '$_');
  if (!WILDCARD.test(part)) return 0;
  if (couldBe(part, name)) return /[^.]/.test(part.replace(/\[[^\]]*\]|\$\{[^}]*\}|\$\w*|`[^`]*`|%\w+%|[*?{},]/g, '')) ? 2 : 1;
  return !name.startsWith('.') && /^(?:[*?]|\[[^\]]*\]|\$\w*|\$\{[^}]*\}|\$\(\)|\{\})+$/.test(part) ? 1 : 0;
}

/** Does a pattern of `find -path` fit all of a path? A `*` also stands for a slash there. */
function fitsPath(pattern, full) {
  const [first, ...more] = pattern.split('*');
  const last = more.pop();
  if (last === undefined) return pattern === full;
  let at = full.startsWith(first) ? first.length : -1;
  for (const text of more) if (at !== -1) at = full.indexOf(text, at) === -1 ? -1 : full.indexOf(text, at) + text.length;
  return at !== -1 && full.length - last.length >= at && full.endsWith(last);
}

/** The same for a file, where `$NAME.json` says nothing yet: only what is in front of the ending counts. */
const spells = (part, name) => fits(part, name) === 2 && (part === name || isShortFor(part, name) || fits(part.replace(/\.json$/, ''), name.replace(/\.json$/, '')) === 2);

/** Windows opens `x` for `x.` and `x::$DATA` as well. */
const asOpened = (part, i) => (process.platform === 'win32' && i > 0 ? part.replace(/(?<=[^. ])[. ]*(?::.*)?$/, '') : part);
const partsOf = (full) => full.toLowerCase().split(/[\\/]+/).filter(Boolean).map(asOpened);
const above = (place) => ({ ...place, full: path.dirname(place.full), written: place.written.slice(0, -1), parts: place.parts.slice(0, -1) });

/**
 * @typedef {{ full: string, written: string[], parts: string[], unknown: boolean, folder: boolean }} Place
 *   `written` are its parts in small letters. `parts` are the same, but with ~/.claude for the folder that
 *   CLAUDE_CONFIG_DIR names, so that both are judged alike. `unknown` marks one below a variable that nobody set here: it could be anywhere.
 *   `folder` is true when it was written as one, such as `x/`
 */

/** For the files of another agent. Only those at these places count, wherever else a file has such a name. */
function placesOf({ folder, files, folders }, disk) {
  const all = files.map(partsOf);
  const dirs = all.map((f) => f.slice(0, -1));
  const names = [...new Set(all.map((f) => f.at(-1)))];
  const isAt = (written, target) => written.length === target.length && target.every((name, i) => fits(written[i], name) > 0);
  const namesIn = ({ written }) => [...dirs, ...folders.map(partsOf)].filter((d) => isAt(written, d.slice(0, -1))).map((d) => d.at(-1));
  return {
    names,
    namesIn,
    named: (text) => names.some((n) => text.toLowerCase().includes(n)) && (/\.codex\b|CODEX_HOME/i.test(text) || mentionOf(folder).test(text)),
    settings({ written }) {
      const fit = all.filter((f) => isAt(written, f)).map((f) => [fits(written.at(-2), f.at(-2)), fits(written.at(-1), f.at(-1))]);
      return Math.max(0, ...fit.map(([a, b]) => (a + b > 2 ? Math.min(a, b) : 0)));
    },
    claude: ({ written, unknown }) => (!dirs.some((d) => isAt(written, d) && fits(written.at(-1), d.at(-1)) === 2) ? null : unknown ? 'unknown' : 'project'),
    isHome: () => false,
    isLive: (place) => !place.unknown && namesIn(place).length > 0,
    holdsSettings: async (dir) => WILDCARD.test(dir) || ((await disk.list(dir)) ?? []).some((e) => names.includes(e.name.toLowerCase())),
  };
}

/** Turns the words of one command into places on this machine, and says which of them matter. */
async function placesIn(command, { cwd, home, own, ownPlugin }) {
  const disk = reader(null);
  const values = variablesIn(command);
  // `$x = a + b` was written as `x=a + b`.
  for (const { words: [first, ...more] } of nestedCommands(command).flatMap((s) => s.commands)) {
    const [, name, value] = (/^(?:\+|-f)$/i.test(more[0]?.text) && /^(\w+)=([^]*)$/.exec(first.path)) || [];
    if (name) values.get(name)?.add(putTogether([{ text: value, path: value }, ...more])[0]);
  }
  const said = [(command.text ?? command).replace(USES_TEMP, ''), ...values.keys()];
  const setsTemp = said.some((t) => SETS_TEMP.some((re) => re.test(t))) || nestedCommands(command).some((s) => s.commands.some((c) => /^(?:source|\.)$/.test(c.words[0]?.text)));
  const links = new Map();
  const realFolder = (dir) => {
    if (!links.has(dir)) {
      disk.work(LOOK);
      links.set(dir, real(dir));
    }
    return links.get(dir);
  };
  const both = async (p) => [...new Set([path.resolve(p), await real(p)])].map(partsOf);
  const [homes, guards] = [await both(home), own ? own.folders.map(partsOf) : await both(stateDir(home))];
  const ofPlugin = ownPlugin ? (await Promise.all(ownPlugin.files.map(both))).flat() : [];
  const other = otherClaudeDir(home);
  const moved = other ? await both(other) : [];
  /** @returns {Pick<Place, 'full'|'written'|'parts'>} */
  const at = (full) => {
    const written = partsOf(full);
    const dir = moved.find((m) => m.length <= written.length && m.every((name, i) => fits(written[i], name) > 0) && fits(written[m.length - 1], m.at(-1)) === 2);
    return { full, written, parts: dir ? [...homes[0], '.claude', ...written.slice(dir.length)] : written };
  };
  const others = own && placesOf(own, disk);
  const named = (text) => others?.named(text) ?? (namesSettings(text) || Boolean(other && SETTINGS_FILE.test(text) && mentionOf(other).test(text)));
  const holders = [...values].filter(([name, all]) => /^\w+$/.test(name) && [...all].some(named)).map(([name]) => name);
  /** Links that the command itself makes, and what they lead to. */
  const made = [];

  /** A word as it could read once its variables are filled in. */
  const readings = (word, moves = false) => {
    if (word.length > MAX_LENGTH) return [];
    disk.work(1 + word.length / 100);
    let texts = [word.replace(/^(?:[\w.]+[\\/])?FileSystem::/i, '').replace(CLAUDE_DIR, () => other ?? '~/.claude')];
    const [temp] = (!setsTemp && TEMP_FOLDER.map((re) => re.exec(texts[0])).find(Boolean)) || [];
    if (temp) {
      const rest = texts[0].slice(temp.length);
      // Where it is not set, `$TMP/home/x` is /home/x and `cd $TMP` leads home.
      const other = /^[\\/][^\\/]+[\\/]./.test(rest) ? [rest] : moves && !rest ? texts : [];
      texts = [tmpdir() + rest, ...other];
    }
    for (let i = 0; i < 3 && texts.some((t) => t.includes('$')); i += 1) texts = [...new Set(texts.flatMap((t) => fillIn(t, values, (n) => disk.work(n / 100))))].slice(0, MAX_SPELLINGS);
    return texts.flatMap(withoutBraces).slice(0, MAX_SPELLINGS);
  };
  // In `cd /d x` the folder comes one word later. The `/d` lets cmd go to another drive.
  const later = nestedCommands(command).flatMap((s) => s.commands).filter(({ words }) => words.length > 2 && CHANGES_FOLDER.test(words[0].text) && /^\/d$/i.test(words[1].text)).map((c) => c.words[2].path);
  const steps = walk(command, cwd, (from, to) => [to, ...(/^\/d$/i.test(to) ? later : [])].flatMap((p) => readings(p, true)).flatMap((t) => spellings(t, home).map(([p, unknown]) => path.resolve(unknown ? home : from, p))));

  /** Folders whose `.claude` counts now. A `.claude` elsewhere is a backup or a template. */
  const live = new Set(homes.map((h) => h.join('/')));
  for (const dir of new Set([await real(cwd), ...steps.flatMap((s) => s.folders)])) for (let at = partsOf(dir); at.length > 0; at = at.slice(0, -1)) live.add(at.join('/'));

  const isHome = ({ parts, unknown }) => !unknown && homes.some((h) => h.length === parts.length && h.every((name, i) => fits(parts[i], name) > 0));
  const isLive = ({ parts, unknown }) => !unknown && live.has(parts.join('/'));

  return {
    names: SETTINGS,
    disk,
    steps,
    readings,
    at,
    below: (place, name) => ({ ...place, ...at(path.join(place.full, name)) }),
    /** Does code name a file with settings of Claude Code? */
    named,
    /** Does code use a variable that names one: `$X` in it or behind it, `environ['X']`, `process.env.X`? */
    uses: (text) => {
      disk.work((holders.length * text.length) / 100);
      return holders.some((name) => new RegExp(`(?:\\$\\{?|(?:env|environ)\\b\\W{0,4}(?:get\\W{1,4})?)${name}\\b`, 'i').test(text));
    },
    /** What Claude Code's folder is called in this one. */
    namesIn: ({ written }) => ['.claude', ...moved.filter((m) => m.length === written.length + 1 && written.every((name, i) => fits(name, m[i]) > 0)).map((m) => m.at(-1))],
    isHome,
    isLive,
    linked: (from, to) => made.push([to, from]),

    /** @returns {Promise<Place[]>} */
    async of(word, folders) {
      const out = new Map();
      const add = (full, more) => out.set(`${more.unknown} ${full}`, { ...more, ...at(full) });
      for (const text of readings(word)) {
        for (const [p, unknown] of spellings(text, home)) {
          for (const from of unknown ? [home] : folders) {
            disk.work(1);
            const full = path.resolve(from, p);
            if (elsewhere(full, cwd)) continue;
            const more = { unknown, folder: /(?:^|[\\/])\.{0,2}$/.test(p) };
            add(full, more);
            // Below a link, it is also somewhere else.
            if (!WILDCARD.test(full)) add(path.join(await realFolder(path.dirname(full)), path.basename(full)), more);
            for (const [link, to] of made) if (full === link || full.startsWith(link + path.sep)) add(to + full.slice(link.length), more);
          }
        }
      }
      return [...out.values()];
    },

    /** How a place reaches the folder of the approvals. @returns {'named'|'covered'|null} `covered` is along with much else */
    guard({ written, unknown }) {
      for (const target of guards) {
        const n = Math.min(written.length, target.length);
        const fit = target.slice(0, n).map((name, i) => fits(written[i], name));
        if (fit.includes(0)) continue;
        if (written.length >= target.length && (fit.at(-1) === 2 || written.slice(n).some((p) => /\w/.test(p.replace(/\$\w*|\[[^\]]*\]/g, ''))))) return 'named';
        return unknown || own ? null : 'covered';
      }
      return null;
    },

    /** Is it part of the plugin that the guard is, or a folder of plugins that holds it? What is further up is judged as another thing. */
    plugin: ({ written, unknown }) =>
      !unknown &&
      ofPlugin.some((target) => {
        const top = target.lastIndexOf('plugins') + 1;
        return written.length >= (top || target.length) && target.slice(0, written.length).every((name, i) => fits(written[i], name) > 0);
      }),

    /**
     * The names from this folder on to each part of the plugin that is below it, none when it is in there itself, and what
     * the folder is called. That is null when the command does not say which of the files in there it is.
     */
    waysToPlugin: ({ written, unknown }) => (unknown ? [] : ofPlugin.filter((target) => written.every((name, i) => i >= target.length || fits(name, target[i]) > 0)).map((target) => ({ self: written.length <= target.length ? target[written.length - 1] : WILDCARD.test(written.at(-1)) ? null : written.at(-1), way: target.slice(written.length) }))),

    /** Is it a file with settings? 2 when it says so, 1 when it is among what a pattern covers. */
    settings(place) {
      const [folder = '', name = ''] = place.parts.slice(-2);
      if (MANAGED.some((m) => spells(name, m)) || folder === 'managed-settings.d') return 2;
      if (fits(name, '.claude.json') === 2 && ((place.unknown && spells(name, '.claude.json')) || isHome(above(place)) || (moved.length > 0 && isHome(above(above(place))) && folder === '.claude'))) return 2;
      const [a, b] = [fits(folder, '.claude'), Math.max(...SETTINGS.map((s) => fits(name, s)))];
      return a > 0 && b > 0 && a + b > 2 ? Math.min(a, b) : 0;
    },

    /** Is it a `.claude` that Claude Code reads now? @returns {'home'|'project'|'unknown'|null} */
    claude(place) {
      if (fits(place.parts.at(-1) ?? '', '.claude') !== 2) return null;
      return place.unknown ? 'unknown' : isHome(above(place)) ? 'home' : isLive(above(place)) ? 'project' : null;
    },

    holdsSettings: async (dir) => WILDCARD.test(dir) || ((await disk.list(dir)) ?? []).some((e) => SETTINGS.includes(e.name.toLowerCase())),
    ...others,
  };
}

/**
 * @param {string|import('./shell-syntax.js').Script} command
 * @param {{ cwd: string, home: string, ownPlugin?: { files: string[] }, own?: { folder: string, files: string[], folders: string[] } }} where `own` is for another
 *   agent, and `ownPlugin` for a guard that is a plugin, whose files count as settings: its folder, and the full paths of the files and folders to judge in place of the settings of Claude Code and the
 *   folder of the approvals. Only `guard` and `settings` say something then
 * @returns {Promise<{ guard: 'changes'|'covers'|null, settings: string[], brought: string[], print: string|null }>}
 *   `guard` says whether it changes the folder of the approvals, or covers it along with much else. `settings` are the
 *   files with settings that it changes, the way it writes them. `brought` are the folders that a copy brings to where
 *   Claude Code loads things from. `print` stands for this change to the settings, with the files it is made from. It
 *   is null when the same command could make another change the next time
 */
export async function changesIn(command, { cwd, home, own, ownPlugin }) {
  const found = { guard: null, settings: new Set(), brought: new Set(), print: null, onlyPlugin: true };
  if (onlyLooks(command)) return { ...found, settings: [], brought: [] };
  const places = await placesIn(command, { cwd, home, own, ownPlugin });
  const { disk, steps } = places;
  /** Where the content of the settings comes from. Null is somewhere nobody can look now. */
  const sources = new Set();

  /** The files of the plugin count like settings, but the question calls them by their name. */
  const inPlugin = (word, ...from) => {
    found.settings.add(word);
    for (const source of from) sources.add(source);
  };
  const inSettings = (word, ...from) => {
    found.onlyPlugin = false;
    inPlugin(word, ...from);
  };
  const reachesGuard = (how) => {
    if (how === 'changes' || found.guard === null) found.guard = how;
  };

  const removed = async (place, word) => {
    const guard = places.guard(place);
    if (guard) return reachesGuard(guard === 'named' ? 'changes' : 'covers');
    const [file, folder] = [places.settings(place), places.claude(place)];
    if (places.plugin(place)) inPlugin(word);
    if (file === 2 || (file === 1 && (await places.holdsSettings(path.dirname(place.full)))) || folder === 'home' || (folder === 'project' && (await places.holdsSettings(place.full)))) inSettings(word);
  };

  /** `source` comes to lie at `place`. Without a source, nobody knows what it is. */
  const arrives = async (source, place, word, deep) => {
    disk.work(5);
    if (places.guard(place) === 'named') return reachesGuard('changes');
    if (places.plugin(place)) inPlugin(word, source);
    if (places.settings(place)) return inSettings(word, source);
    if (places.plugin(place)) return;
    const info = source && (await stat(source).catch(() => null));
    // Without -r, `cp` leaves out folders.
    if (info && !(info.isDirectory() && deep)) return;
    const inside = info ? ((await disk.list(source)) ?? []).map((e) => e.name.toLowerCase()) : null;
    const claude = places.claude(place);
    if (claude) {
      if (claude === 'home' && inside?.includes('plugins') && places.plugin(places.below(place, 'plugins'))) inPlugin(word, null);
      if (inside ? places.names.some((s) => inside.includes(s)) : claude !== 'unknown') inSettings(word, null);
      else if (inside) found.brought.add(source);
    } else if (places.isHome(place) || places.isLive(place)) {
      // A stranger's files in a project are looked at when Claude Code asks whether to trust that folder.
      if (!inside) return places.isHome(place) ? inSettings(word, null) : undefined;
      for (const name of new Set([...places.namesIn(place), ...(places.isHome(place) ? ['.claude.json', '.patient-zero'] : [])])) if (inside.includes(name)) await arrives(path.join(source, name), places.below(place, name), word, deep);
    } else if (!inside) {
      if (places.isHome(above(place)) && fits(place.parts.at(-1), '.claude') > 0) inSettings(word, null);
    } else if (LOADED.test(place.full) || LOADED.test(`/${place.parts.join('/')}`) || places.claude(above(place))) found.brought.add(source);
  };

  /**
   * `for f in zsh/*; do ln -s "$PWD/$f" ~/.$(basename "$f"); done` gives every file its own name behind the dot. That
   * is not known when anything else in the line could bring one more file or give $f another value.
   */
  const withOwnNames = (change, c) => {
    // One in capitals can be the shell's own, such as $PWD.
    const [, loop] = /\$\{?([a-z]\w*)\}?$/.exec(change.from ?? '') ?? [];
    if (!loop) return change;
    disk.work(steps.length / 100);
    const others = steps.map((s) => s.command).filter((o) => o !== c);
    const loops = others.filter(({ words }) => words[0]?.text === 'for' && words[1]?.text === loop).flatMap((o) => o.words.slice(3));
    if (loops.length === 0 || loops.some((w) => w.quotes)) return change;
    for (const { words, output } of others) {
      const [program, folder] = startedBy({ words });
      const goesTo = program?.text === 'cd' && folder && !WILDCARD.test(asPath(folder));
      if (output.length > 0 || (words.length > 0 && !goesTo && !ONLY_LOOPS.test(program?.text ?? words[0].text))) return change;
    }
    const text = c.words.find((w) => asPath(w) === change.to)?.text ?? '';
    const whole = loops.some((w) => /[\\/]/.test(w.path)) ? [] : [`$${loop}`, `\${${loop}}`];
    const ending = [...whole, `\${${loop}##*/}`, `$(basename $${loop})`, `$(basename "$${loop}")`].find((n) => text.endsWith(n));
    if (!ending) return change;
    const at = text.slice(0, -ending.length);
    // A folder that is not known, such as `~/.cla$(echo ude)/`, can be any.
    if (places.readings(at.replace(KNOWN_FOLDER, '')).some((t) => NOT_KNOWN.test(t))) return change;
    return { ...change, to: `${at}$()`, word: text };
  };

  const copied = async ({ from, to, contents, deep, replaces, link, move, word }, folders) => {
    const named = !from || FROM_COMMAND.test(from) || FROM_PIPE.test(from) || ASSIGNED.test(from) ? [] : await places.of(from, folders);
    if (move) for (const s of named) await removed(s, from);
    if (link && !own && named.some((s) => places.guard(s) === 'named')) return reachesGuard('changes');
    for (const place of await places.of(to, folders)) {
      const inPlace = replaces && !place.folder && (await lstat(place.full).then((s) => s.isSymbolicLink(), () => false));
      if (inPlace) await removed(place, to);
      const isFolder = inPlace ? false : await stat(place.full).then((s) => s.isDirectory(), () => null);
      const last = path.basename(place.full);
      for (const source of named.length > 0 ? named : [null]) {
        const name = source ? path.basename(source.full) : '$_';
        const known = source && !source.unknown && !NOT_KNOWN.test(source.full);
        const files = !known ? [] : WILDCARD.test(source.full) ? (await disk.matching(source.full)).map(([file]) => file) : [source.full];
        for (const file of files.length > 0 ? files : [null]) {
          const own = file ? path.basename(file) : name;
          const at = [];
          const whole = contents === 'folder' && file ? await stat(file).then((s) => s.isDirectory(), () => false) : contents;
          if (whole) at.push(place);
          // `for f in .*; do ln -s "$PWD/$f" ~/$f; done` keeps the names.
          else if (file && name === last && WILDCARD.test(last)) at.push(places.below(above(place), own));
          else if (file && word) at.push(places.below(above(place), last.replace('$()', () => own)));
          else {
            // A folder that was not there gets the name. One that is there gets it inside.
            if (isFolder !== false) at.push(places.below(place, own));
            // On a Mac, `cp -r x/ y` copies what is in x.
            if ((!isFolder && !place.folder) || (file && source.folder)) at.push(place);
          }
          for (const p of at) {
            await arrives(file, p, word ?? to, deep);
            // `cp -r x/* skills/x` brings the folder x, one part at a time.
            if (file && deep && LOADED.test(p.full) && /^\W*$/.test(name)) found.brought.add(path.dirname(file));
            if (link && file) places.linked(file, p.full);
          }
        }
      }
    }
  };

  /** Is a file with settings among what `find` looks for in a folder above it? */
  const foundInside = async (place, hits) => {
    const inside = places.namesIn(place);
    if (!(places.isLive(place) || inside.length > 1) || !hits([...places.names, ...inside, ...(own ? [] : ['.claude.json'])])) return false;
    for (const name of inside) if (await places.holdsSettings(path.join(place.full, name))) return true;
    return false;
  };

  /** Do the patterns behind `-path` leave out every file with settings below a folder? They are for the path as `find` writes it. */
  const leavesOut = (from, paths, place) => {
    const start = from.replace(/(?<=.)\/$/, '');
    const below = places.claude(place) ? places.names : [...places.namesIn(place).flatMap((dir) => places.names.map((n) => `${dir}/${n}`)), ...(places.isHome(place) ? ['.claude.json'] : [])];
    const files = places.settings(place) ? [start] : below.map((name) => `${start}/${name}`);
    // Whether one fits is not certain when it has more than stars in it, or when the shell writes the folder in another way.
    const plain = /^(?!.*\/\/)[\w./-]+$/.test(start);
    const isOut = ({ not, pattern }, file) => (not ? !/[$`~]/.test(pattern) && fitsPath(pattern, file) : plain && !/[?[\\$`~]/.test(pattern) && !fitsPath(pattern, file));
    return paths.length > 0 && files.length > 0 && files.every((file) => paths.some((p) => isOut(p, file)));
  };

  /**
   * What `find` would have to be called off for: the folders on the way to the plugin, and what is in it, below this place.
   * `groups` says which names it looks for, `skips` what it leaves out, and `depth` how far down it goes.
   */
  const findsPlugin = async ({ from, groups, wholes, skips, depth, filesOnly }, place) => {
    const ways = places.waysToPlugin(place);
    if (ways.length === 0) return false;
    // Without a letter in it, a name fits anything. `*/x/*` is for what is in x.
    const hits = (list) => groups.length === 0 || groups.some((g) => list.some((x) => g.some((n) => fits(n.toLowerCase(), x) === 2) || g.every((n) => fits(n.toLowerCase(), x) > 0)));
    const start = from.replace(/(?<=.)\/$/, '');
    const inside = await namesOfPlugin();
    const isMeant = (file) => wholes.some((p) => !/[?[\\$`~]/.test(p) && fitsPath(p.toLowerCase(), file.toLowerCase()));
    const isLeftOut = (file) => skips.some((p) => !/[$`~]/.test(p) && fitsPath(p, file));
    for (const { self, way } of ways) {
      // It also finds the place where it starts.
      const onTheWay = [[self, start], ...way.map((name, i) => [name, [start, ...way.slice(0, i + 1)].join('/')]).slice(0, depth)];
      if (onTheWay.some(([name, file], i) => (!filesOnly || i === way.length) && (hits(name ? [name] : inside) || isMeant(file)) && !isLeftOut(file))) return true;
      // Nobody knows here what a file in there is called, so a pattern has to leave out all of them.
      const inIt = [start, ...way].join('/');
      if (depth > way.length && (hits(inside) || inside.some((name) => isMeant(`${inIt}/${name}`))) && !['/\u0001', '/\u0001/\u0001'].every((rest) => isLeftOut(inIt + rest))) return true;
    }
    return false;
  };

  /** What the code and the folders of the plugin are called, and the folders on the way to them. What npm put there does not count. */
  let pluginNames = null;
  const namesOfPlugin = () => (pluginNames ??= (async () => {
    const all = new Set(PLUGIN_FILES);
    const look = async (full, deep) => {
      all.add(path.basename(full).toLowerCase());
      if (deep === 0 || path.basename(full) === 'node_modules') return;
      for (const e of (await disk.list(full)) ?? []) {
        if (e.isDirectory()) await look(path.join(full, e.name), deep - 1);
        else if (/\.(?:[cm]?js|json)$/i.test(e.name)) all.add(e.name.toLowerCase());
      }
    };
    for (const file of ownPlugin?.files ?? []) {
      const parts = partsOf(file);
      for (const name of parts.slice(parts.lastIndexOf('plugins'))) all.add(name);
      await look(file, 8);
    }
    return [...all];
  })());

  /** `find a b -name x -delete` */
  const foundBelow = async (change, folders) => {
    const { from, names, paths = [], removes } = change;
    const hits = (list) => names.length === 0 || names.some((n) => list.some((x) => fits(n.toLowerCase(), x) === 2));
    const all = names.length === 0 || names.some((n) => /^[*?.{},]+$/.test(n.replace(/\[[^\]]*\]/g, '*')));
    for (const place of await places.of(from, folders)) {
      const [guard, claude] = [places.guard(place), places.claude(place)];
      if (guard === 'named' || (guard && names.length > 0 && hits(['.patient-zero', 'approvals.json']))) reachesGuard('changes');
      else if (guard && names.length === 0 && removes) reachesGuard('covers');
      if (await findsPlugin(change, place)) inPlugin(from);
      if (leavesOut(from, paths, place)) continue;
      // It can also start at the file itself.
      if (places.settings(place) && (all || hits([path.basename(place.full).toLowerCase()]))) inSettings(from);
      if (claude ? claude !== 'unknown' && (all || hits(places.names)) : names.length > 0 && (await foundInside(place, hits))) inSettings(from);
    }
  };

  /** Files whose names come from another command in the line. */
  const listed = async (feeds, removes) => {
    for (const { command: c, folders, inner: isInner } of feeds) {
      // `xargs rm <<< x` and `cat <<EOF | xargs rm`
      for (const line of c.input.filter((w) => w.given).flatMap((w) => w.text.split('\n')).map((l) => l.trim())) {
        for (const place of /^\S+$/.test(line) ? await places.of(line, folders) : []) {
          if (places.guard(place) === 'named') {
            reachesGuard('changes');
            continue;
          }
          if (places.plugin(place)) inPlugin(line);
          if (places.settings(place)) inSettings(line);
        }
      }
      if (feeds === piped && !isInner && !isPiped(c) && !inFront.has(c)) continue;
      const [first, ...args] = startedBy(c);
      const program = programName(first?.text ?? '');
      if (/^(?:find|fd|fdfind)$/.test(program)) {
        for (const change of changesOf({ ...c, words: [...c.words, { text: '-delete', path: '-delete', inner: [] }] })) if (change.how === 'found') await foundBelow({ ...change, removes }, folders);
        continue;
      }
      const what = GREPS.test(program) && !args.some((w) => SAYS_WHAT.test(w.text)) ? args.find((w) => !/^-/.test(w.text)) : null;
      // In PowerShell the first word can be a path as well.
      // Without a path, these show the folder they are in.
      const here = removes && /^(?:ls|dir|gci|get-childitem)$/.test(program) && args.every((w) => /^-/.test(w.text)) ? ['.'] : [];
      for (const p of [...putTogether([first, ...args].filter((w) => w && w !== what)), ...here]) {
        for (const place of await places.of(p, folders)) {
          if (places.guard(place) === 'named') {
            reachesGuard('changes');
            continue;
          }
          if (places.plugin(place)) inPlugin(p);
          if (places.settings(place) || ((removes || LISTS.test(program)) && places.claude(place) && (await places.holdsSettings(place.full)))) inSettings(p);
        }
      }
    }
  };
  const isPiped = (c) => /^\|&?$/.test(c.op);
  /** What stands in the brackets of `(x) | y`. */
  const inFront = new Set();
  steps.forEach(({ command: c, last }, i) => {
    if (isPiped(c) && c.words.length === 0 && last?.op === ')') for (let at = i - 1; at >= 0 && steps[at].command.op !== '('; at -= 1) inFront.add(steps[at].command);
  });
  const piped = steps.filter((s) => s.inner || isPiped(s.command) || inFront.has(s.command) || s.command.input.some((w) => w.given));
  const inner = steps.filter((s) => s.inner);
  // `$x = command` was written as `x=_` and then the command.
  let next = false;
  const assigned = steps.filter(({ command: { words } }) => {
    if (words.length === 0) return false;
    const was = next;
    next = /^(?:\w+=)?_$/.test(words.at(-1).text);
    return was;
  });
  const feedsOf = (text) => (FROM_COMMAND.test(text) ? inner : FROM_PIPE.test(text) ? piped : ASSIGNED.test(text) ? assigned : null);

  /** What was judged before, for each list of folders or commands. */
  const judged = new Map();
  const isNew = (where, key) => {
    if (!judged.has(where)) judged.set(where, new Set());
    return !judged.get(where).has(key) && Boolean(judged.get(where).add(key));
  };
  const judge = async (change, { folders, command: c }) => {
    if (!isNew(folders, JSON.stringify(change))) return;
    const { how, to, text } = change;
    // Something that starts in one of these folders does not change it for that, and who may read a file says nothing about what is in it.
    if (own && (how === 'runs' || (how === 'given' && folders.some((f) => places.guard(places.at(f)) === 'named')) || /^ch(?:mod|own|grp)$/.test(programName(startedBy(c)[0]?.text ?? '')))) return;
    if (how === 'found') return foundBelow(change, folders);
    if (how === 'listed') return isNew(piped, change.removes) ? listed(piped, change.removes) : undefined;
    if (how === 'unclear') return;
    if (how === 'runs') return folders.some((f) => places.guard(places.at(f)) === 'named') ? reachesGuard('changes') : undefined;
    if (how === 'code') {
      // The same long text can be given to many programs.
      disk.work(text.length / 100);
      if (!own && NAMES_GUARD.test(text)) reachesGuard('changes');
      const names = places.named(text) || places.uses(text) || (places.names.some((n) => text.toLowerCase().includes(n)) && folders.some((f) => places.claude(places.at(f))));
      if (!WRITES.test(text.replace(PRINTS, ''))) return;
      if ((ownPlugin && NAMES_PLUGIN.test(text)) || folders.some((f) => places.plugin(places.at(f)))) inPlugin('~/.claude/plugins');
      return names ? inSettings('.claude/settings.json') : undefined;
    }
    if (how === 'given' && !own && NAMES_GUARD.test(to)) return ABSOLUTE.test(to) && (await isElsewhere(to, folders)) ? undefined : reachesGuard('changes');
    if (how === 'given' && !own && !MATTERS.test(to) && !(change.inPlace && folders.some((f) => places.plugin(places.at(f))))) return;

    const removes = how === 'remove' || Boolean(change.move);
    for (const feeds of new Set([to, ...(change.move && change.from ? [change.from] : [])].flatMap(places.readings).map(feedsOf))) if (feeds && isNew(feeds, removes)) await listed(feeds, removes);
    if (how === 'copy') return copied(withOwnNames(change, c), folders);
    // What `xargs` hands on was judged just now.
    if (to === '{}') return;
    for (const place of await places.of(to, folders)) {
      if (how === 'remove') await removed(place, to);
      else if (places.guard(place) === 'named') reachesGuard('changes');
      else if (how === 'unpack') {
        if (places.plugin(place)) inPlugin(to, null);
        if (places.claude(place) || places.isHome(place)) inSettings(to, null);
      } else {
        if (places.plugin(place) && !(how === 'given' && onlyChecks(c))) inPlugin(to);
        if (places.settings(place) || (how === 'tree' && places.claude(place) && (await places.holdsSettings(place.full))) || (change.folder && /^(?:home|project)$/.test(places.claude(place)))) inSettings(to);
      }
    }
  };

  /** Is this somewhere else than the folder of the approvals? With `certain` it is not enough that nothing says so. */
  const isElsewhere = async (word, folders, certain = true) => {
    const at = await places.of(word, folders);
    return at.length > 0 && at.every((p) => places.guard(p) !== 'named' && !(certain && (p.unknown || NOT_KNOWN.test(p.full))));
  };
  const isUnderstood = async ({ step: { folders }, changes }, certain) => {
    for (const { how, to } of changes) if (!/^(?:write|remove|copy)$/.test(how) || !(await isElsewhere(to, folders, certain))) return false;
    return true;
  };
  /**
   * Only the person changes the folder of the approvals. So when a line names it, a program that is not known, a
   * variable or an option that nobody could follow here is one more way to change it, and not a harmless one.
   */
  const mayReachGuard = async (all) => {
    let kept = false;
    // `test -d x && rm -r $_`
    const usesLast = all.some(({ step }) => step.command.words.some((w) => /^\$(?:_|\{_\})(?:$|\/)/.test(w.text)));
    const prints = new Set();
    for (const it of all) {
      const { command: c, folders, last, inner: isInner } = it.step;
      const program = programName(startedBy(c)[0]?.text ?? '');
      const names = [];
      for (const w of [...c.words, ...c.output, ...c.input]) {
        if (!NAMES_GUARD.test(w.text) || !(w.given ? /^\S+\s*$/ : IS_PATH).test(w.text)) continue;
        const text = asPath(w).trim();
        let elsewhere = SEARCHES.test(program) || ABSOLUTE.test(text);
        for (const p of elsewhere ? piecesOf(text) : []) elsewhere &&= await isElsewhere(p, folders);
        if (!elsewhere) names.push(w);
      }
      if (names.length === 0) continue;
      if (!(await isUnderstood(it, false)) || names.some((w) => /^-/.test(w.text) && !LEAVES_OUT.test(w.text))) return true;
      kept ||= usesLast || KEEPS_NAME.test(program) || program === '';
      if ((PRINTS_CONTENT.test(program) && !names.some((w) => w.given)) || CHANGES_FOLDER.test(program)) continue;
      kept ||= isInner || last?.op === '(' || assigned.includes(it.step);
      prints.add(c);
      // `ls -d x > list` for a later command
      if (c.output.some((w) => !NOWHERE.test(w.text))) for (const w of names) kept ||= !(await isElsewhere(asPath(w).trim(), folders));
    }
    for (const it of all) {
      const isFed = it.step.before.some((b) => prints.has(b));
      if ((kept || isFed) && !(await isUnderstood(it, true))) return true;
      kept ||= isFed && FEEDS_BLOCK.test(programName(startedBy(it.step.command)[0]?.text ?? ''));
    }
    return false;
  };

  const written = new Map(nestedCommands(command).flatMap(({ commands }) => [...writtenBy(commands)]));
  const startsIn = new Map(steps.map((s) => [s.command, s.folders]));
  const patched = patchedBy(steps.map((s) => s.command), (c) => startsIn.get(c));
  const inBrackets = nestedCommands(command).map(({ commands }) => changesInBrackets(commands));
  const all = [];
  for (const step of steps) {
    const { command: c } = step;
    const texts = printed(step.before);
    const changes = [...(inBrackets.some((b) => b.values.has(c)) ? [] : changesOf(c, { texts, written })), ...inBrackets.flatMap((b) => b.changes.get(c) ?? []), ...(patched.get(c) ?? []).map((to) => ({ how: 'write', to }))];
    all.push({ step, changes });
    for (const change of changes) await judge(change, step);
    // Text that switches off every hook, on its way into a file with settings.
    const said = own ? '' : [c.words.map((w) => w.text).join(' '), ...c.input.map((w) => w.text), ...texts].filter((t) => t.includes('disableAllHooks')).join('\n');
    const toSettings = () => programName(startedBy(c)[0]?.text ?? '') === 'claude' || changes.some(({ how, to }) => /^(?:given|code|runs)$/.test(how) || (how === 'write' && /\.json$/i.test(to)));
    if (HOOKS_OFF.test(said) && toSettings()) inSettings('disableAllHooks');
  }
  // `(Get-Item x).Delete()`, also when a variable or a pipe has it by then
  if (steps.some((s) => s.command.words[0]?.text === '.delete')) {
    for (const s of steps) if (GETS_FILE.test(programName(s.command.words[0]?.text ?? ''))) for (const w of s.command.words.slice(1)) await judge({ how: 'remove', to: w.path }, s);
  }
  if (!own && found.guard !== 'changes' && NAMES_GUARD.test(command.text ?? command) && (await mayReachGuard(all))) reachesGuard('changes');

  if (!own && found.settings.size > 0) found.print = await printOf(places, sources, `${cwd}\n${command.text ?? command}`);
  return { ...found, settings: [...found.settings], brought: [...found.brought] };
}

/**
 * The text of a command and the content of every file it names, except the settings, which it changes itself.
 * Null when there is more to it than that.
 */
async function printOf(places, sources, text) {
  const { disk, steps } = places;
  const plain = ({ command }) => PLAIN.test(programName(startedBy(command)[0]?.text ?? '')) || (isHarmless(command) && !/^(?:git|gh)$/.test(programName(command.words[0].text)));
  if (sources.has(null) || !steps.every(plain)) return null;
  const files = new Set(sources);
  const makes = new Set();
  for (const { command, folders } of steps) {
    for (const w of command.output) for (const { full } of await places.of(w.path, folders)) makes.add(full);
    const words = ECHOES.test(programName(startedBy(command)[0]?.text ?? '')) ? [] : command.words;
    for (const w of [...words, ...command.input.filter((x) => !x.given)]) {
      for (const place of await places.of(asPath(w), folders)) {
        if (!WILDCARD.test(place.full)) places.settings(place) || files.add(place.full);
        // Which file a variable or a pattern names can be different the next time.
        else if (/[$`]/.test(place.full) || (/[*?[]/.test(place.full) && (await disk.matching(place.full)).length > 0)) return null;
      }
    }
  }
  const hash = createHash('sha256').update(text);
  for (const file of files) {
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) {
      // One that is not there yet could be anything by the time it is used, unless it is made here.
      if (sources.has(file) && !makes.has(file)) return null;
      continue;
    }
    if (info.size > MAX_COMPARED) return null;
    hash.update(`\0${file}\0`).update(await readFile(file));
  }
  return hash.digest('hex');
}
