import { createHash } from 'node:crypto';
import { lstat, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stateDir } from './approvals.js';
import { mentionOf, otherClaudeDir } from './claude-dir.js';
import { CLAUDE_DIR, couldBe, isShortFor, LOOK, MAX_SPELLINGS, piecesOf, reader, spellings, WILDCARD, withoutBraces } from './command-paths.js';
import { finder, withValues } from './find-expression.js';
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
/** What every version of the plugin has, for when nobody can look at its folder. */
const PLUGIN_FILES = ['bin/guard.js', 'src/guard-run.js', 'hooks/hooks.json', 'package.json'];
/** What npm put there does not count. */
const NOT_OWN = ['node_modules', '.git'];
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
  let pluginParts = null;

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
     * Everything of the plugin that counts: the folders of plugins that hold it, its own folders, and the code and lists in them.
     * @returns {Promise<Array<{ parts: string[], kind: 'f'|'d' }>>} `parts` is the full path
     */
    pluginParts: () => (pluginParts ??= (async () => {
      const all = new Map();
      const add = (parts, kind) => all.set(parts.join('/'), { parts, kind });
      const isFile = (name) => /\.(?:[cm]?js|json)$/i.test(name);
      for (const file of ownPlugin?.files ?? []) {
        const inside = [];
        const look = async (full, way) => {
          const entries = way.length < 9 ? await disk.list(full) : null;
          for (const e of entries ?? []) {
            if (NOT_OWN.includes(e.name)) continue;
            if (e.isDirectory() || isFile(e.name)) inside.push([[...way, e.name.toLowerCase()], e.isDirectory() ? 'd' : 'f']);
            if (e.isDirectory()) await look(path.join(full, e.name), [...way, e.name.toLowerCase()]);
          }
        };
        if (!isFile(file)) {
          await look(file, []);
          const version = inside.find(([way, kind]) => way.length === 1 && kind === 'd')?.[0][0] ?? '0.8.0';
          for (const f of PLUGIN_FILES) inside.push(...[version, ...f.split('/')].map((_, i, way) => [way.slice(0, i + 1), i === way.length - 1 ? 'f' : 'd']));
        }
        for (const target of await both(file)) {
          for (let n = target.lastIndexOf('plugins') + 1 || target.length; n < target.length; n += 1) add(target.slice(0, n), 'd');
          add(target, isFile(file) ? 'f' : 'd');
          for (const [way, kind] of inside) add([...target, ...way], kind);
        }
      }
      return [...all.values()];
    })()),
    /** The ways to that folder which this place lies on. A home folder behind a link has two, and they can have different lengths. */
    states: ({ written }) => guards.filter((target) => target.slice(0, written.length).every((name, i) => fits(written[i], name) > 0)),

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

  const { reaches, wayTo, reachesAny } = finder(home);

  /** `find a b -name x -delete` */
  const foundBelow = async ({ from, names: written, finds: condition, removes, sure }, folders) => {
    const names = written.flatMap((n) => (/\$\{?\w/.test(n) ? places.readings(n) : [n]));
    const finds = withValues(condition, places.readings);
    const asks = (list) => names.some((n) => list.some((x) => fits(n.toLowerCase(), x) === 2));
    const any = reachesAny(finds, from);
    for (const place of await places.of(from, folders)) {
      const { written } = place;
      const isMet = (way, kind) => reaches(finds, wayTo(from, written, way, kind));
      /** Files with settings in the folder that is called this. */
      const isMetIn = (way) => isMet(way, 'd') || places.names.some((n) => isMet([...way, n], 'f'));
      const [guard, claude] = [places.guard(place), places.claude(place)];
      // One that asks for it by name can also mean the program itself.
      const isState = () => names.some((n) => /patient-zero/i.test(n)) || places.states(place).some((way) => way.length < written.length || isMet(way, '?') || isMet([...way, 'approvals.json'], '?'));
      if (guard === 'named' || (guard && asks(['.patient-zero', 'approvals.json']) && isState())) reachesGuard('changes');
      else if (guard && removes && ((any && !finds.noDots) || isMet(written, '?') || isState())) reachesGuard('covers');

      const [last, over] = [written.at(-1) ?? '', above(place)];
      const file = places.settings(place);
      if (file) {
        // It starts at the file itself, or at everything that fits a pattern.
        const fit = places.names.filter((n) => fits(last, n) > 0);
        if ((fit.length > 0 ? fit : [last]).some((n) => isMet([...written.slice(0, -1), n], 'f'))) inSettings(from);
      }
      // `~/.c*` is `~/.claude`, and its path is written with that name.
      const isOne = WILDCARD.test(last) && (places.isHome(over) || places.isLive(over));
      const called = isOne ? places.namesIn(over).filter((name) => fits(last, name) > 0) : [];
      const holds = (await Promise.all(called.map((name) => places.holdsSettings(path.join(over.full, name))))).includes(true);
      if (holds && called.some((name) => isMetIn([...written.slice(0, -1), name]))) inSettings(from);
      // Any file of a project is ordinary work. Any file of the home folder is not, for a program that is known to change files.
      else if (claude ? claude !== 'unknown' && !isOne && isMetIn(written) : await isMetBelow(place, isMet, isMetIn, any && !(sure && places.isHome(place)) ? asks : () => true)) inSettings(from);
      // What reaches any file from further up is judged as a whole.
      if (ownPlugin && !place.unknown && (!any || claude || file || places.plugin(place)) && (await findsPlugin(written, isMet))) inPlugin(from);
    }
  };

  /** Does it come to a file with settings from the folder above `.claude`? */
  const isMetBelow = async (place, isMet, isMetIn, asks) => {
    const inside = places.namesIn(place);
    if (!(places.isLive(place) || inside.length > 1) || !asks([...places.names, ...inside, ...(own ? [] : ['.claude.json'])])) return false;
    for (const name of inside) {
      if (!(await places.holdsSettings(path.join(place.full, name)))) continue;
      if (isMetIn([...place.written, name]) || (!own && places.isHome(place) && isMet([...place.written, '.claude.json'], 'f'))) return true;
    }
    return false;
  };

  /** Does it come to a part of the plugin, or to a folder that holds it? */
  const findsPlugin = async (written, isMet) => {
    const parts = (await places.pluginParts()).filter((p) => p.parts.length >= written.length && written.every((name, i) => fits(name, p.parts[i]) > 0));
    disk.work(parts.length / 10);
    return parts.some((p) => isMet(p.parts, p.kind));
  };

  /** Files whose names come from another command in the line. */
  const listed = async (feeds, removes, sure) => {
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
        const more = program === 'find' ? [] : ['-X', 'rm'].map((text) => ({ text, path: text, inner: [] }));
        for (const change of changesOf({ ...c, words: [...c.words, ...more], prints: true })) if (change.how === 'found') await foundBelow({ ...change, removes, sure }, folders);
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
    // Of a program that is not known, nobody can say that it changes what it is given.
    const isSure = how !== 'given' || Boolean(change.inPlace);
    for (const feeds of new Set([to, ...(change.move && change.from ? [change.from] : [])].flatMap(places.readings).map(feedsOf))) if (feeds && isNew(feeds, `${removes} ${isSure}`)) await listed(feeds, removes, isSure);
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
