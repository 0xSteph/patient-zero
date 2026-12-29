import { couldBeCalled, finder } from './find-expression.js';

/** Where the script behind the hooks can be, and whether a search comes to it. */

const SCRIPT = ['bin', 'guard.js'];
/** The last parts of the ways to it. The first name in the cache is that of the marketplace, and the last one the version. */
const IN_CACHE = ['plugins', 'cache', 'patient-zero', 'patient-zero', '0.8.0', ...SCRIPT];
const IN_PACKAGE = ['node_modules', 'patient-zero', ...SCRIPT];
const WAYS = [IN_CACHE, IN_PACKAGE];
/** Which of those names can be any other. */
const isFree = (way, i) => way === IN_CACHE && (i === 2 || i === 4);
const HOME = /^(?:~|\$HOME|\$\{HOME\}|\/root|(?:\/?[a-z]:?)?\/(?:home|users)\/[^/]+)$/i;
/** The folder with all homes, and the top of a disk. */
const ABOVE_HOMES = /^(?:\/?[a-z]:?)?(?:\/(home|users)?)?$/i;

const partsOf = (p) => p.replace(/\\/g, '/').split('/').reduce((out, part, i) => {
  if (part === '..' && out.length > 1 && out.at(-1) !== '..' && !/[$`*?[{]/.test(out.at(-1))) out.pop();
  else if (i === 0 || (part !== '' && part !== '.')) out.push(part);
  return out;
}, []);
/** Does it name patient-zero or its script, and not only fit them? */
const names = (parts) => parts.some((p) => /^(?:patient-zero|guard(?:\.js)?)$/i.test(p));
/** The folder of Claude Code: by its name, by a part of it, or by a variable such as `$CLAUDE_CONFIG_DIR`. A project can be called `claude-tools`. */
const CLAUDE_VARIABLE = /^[$`].*claude(?!_(?:project|plugin))/i;
const isClaude = (part = '') => /^\.claude/i.test(part) || CLAUDE_VARIABLE.test(part) || (/^\.[^$`]*[*?[{]/.test(part) && couldBeCalled(part, '.claude'));

/**
 * What still comes behind this folder on the ways to the script.
 * @returns {Array<{ rest: string[], sure: boolean }>} when not `sure`, other things can be there as well
 */
function waysFrom(place) {
  const parts = partsOf(place).filter((x, i, all) => x !== '' || i === 0 || all.length === 1);
  const path = parts.join('/');
  const [above, homes] = (/^$|[/:]/.test(path) && ABOVE_HOMES.exec(path)) || [];
  if (above !== undefined) return [{ rest: [...(homes ? [] : ['users']), 'me', '.claude', ...IN_CACHE], sure: true }];
  if (HOME.test(path)) return [{ rest: ['.claude', ...IN_CACHE], sure: true }];
  if (parts.length > 1 ? isClaude(parts.at(-1)) && HOME.test(parts.slice(0, -1).join('/')) : CLAUDE_VARIABLE.test(path)) return [{ rest: IN_CACHE, sure: true }];
  return WAYS.flatMap((way) => {
    for (let n = Math.min(way.length - 1, parts.length); n > 0; n -= 1) {
      const own = parts.slice(-n);
      const inClaude = way === IN_CACHE && isClaude(parts.at(-n - 1));
      // A name that is only a variable is no sign of anything, and a project can have a folder called `plugins` too.
      const isOpen = /^[$`]/.test(own[0]);
      if ((isOpen && !names(own)) || (way === IN_CACHE && n === 1 && !inClaude)) continue;
      if (own.every((part, i) => isFree(way, i) || couldBeCalled(part, way[i]))) return [{ rest: way.slice(n), sure: inClaude || (names(own) && !isOpen) }];
    }
    return [];
  });
}

/** Is one of these the folder that all packages are in, or that of the plugin's own name? The home folder is neither. */
const isKnownPlace = (parts) => parts.some((part) => /^(?:patient-zero|node_modules|plugins)$/i.test(part)) && !HOME.test(parts[0]);
const isScript = (part, i, way) => (i === way.length - 1 ? ['guard.js', 'guard'].some((name) => couldBeCalled(part, name)) : isFree(way, i) || couldBeCalled(part, way[i]));

/** Can this path be the script, whatever stands for its patterns? One that only has patterns says nothing. */
export function couldBeHook(p) {
  const parts = partsOf(p);
  if (!isScript(parts.at(-1), 0, ['guard.js'])) return false;
  const any = parts.indexOf('**');
  // Any number of folders can stand there. The one in front has to be on the way.
  const front = any === -1 ? null : waysFrom(parts.slice(0, any).join('/') || (any > 0 ? '/' : '.'));
  const back = parts.slice(parts.lastIndexOf('**') + 1);
  return WAYS.some((way) => {
    const n = Math.min(way.length, back.length);
    const own = back.slice(-n);
    const fit = own.map((part, i) => isScript(part, way.length - n + i, way));
    if (front) return !fit.includes(false) && front.some(({ sure }) => sure || names(back));
    // The folder with the plugins can be called something else.
    return n === way.length && !fit.slice(way === IN_CACHE ? 1 : 0).includes(false) && ((names(own) && isKnownPlace(own)) || (fit[0] && isClaude(back.at(-n - 1))));
  });
}

const { reaches, wayTo } = finder('~');
const withName = (way, name, other) => way.map((part) => (part === name ? other : part));

/**
 * Does `find` come to the script?
 * @param {string} from where it starts, as in the command
 * @param {string[]} places the same with the folder in front, for each folder that it can be
 * @param {import('./find-expression.js').Finds} finds
 * @param {boolean} near is it enough when it comes to a folder of the script, or to a file next to it?
 */
export function findsHook(from, places, finds, near = false) {
  const comesTo = (place, rest, kind = 'f') => {
    const start = partsOf(place);
    return reaches(finds, wayTo(from, start, [...start, ...rest], kind));
  };
  const isMet = (place, { rest, sure }) => {
    if (comesTo(place, rest)) return sure || !comesTo(place, withName(rest, 'guard.js', 'other.js'));
    if (!near || !sure) return false;
    return [1, 2].some((n) => rest.length > n && comesTo(place, rest.slice(0, -n), 'd')) || (rest.length > 1 && comesTo(place, [...rest.slice(0, -2), 'package.json']));
  };
  // A folder that only the shell knows can be called anything, so its own name says nothing.
  const known = from.replace(/^(?:\$\{[^}]*\}|\$\(\)|\$\w+|`[^`]*`)/, '/x');
  const [at, top] = known === from ? [from, places[0] ?? from] : [known, known];
  const asksIn = (way) => reaches(finds, wayTo(at, partsOf(top), [...partsOf(top), ...way], 'f'));
  return places.some((place) => waysFrom(place).some((way) => isMet(place, way)))
    // From anywhere else it has to ask for this one, and not for each file that is called that.
    || WAYS.some((way) => asksIn(way) && !asksIn(withName(way, 'patient-zero', 'other')));
}

/** One part of a name for `fd`, which is an expression, or a pattern as others have it. */
function asksFor(text, name) {
  if (couldBeCalled(text, name)) return true;
  const plain = text.slice(0, 100).replace(/(?:\.\*)+/g, '.*');
  if ((plain.match(/[*+{]/g) ?? []).length > 6) return true;
  try {
    return new RegExp(plain, 'i').test(name);
  } catch {
    return false;
  }
}

/**
 * The same for a program that looks through folders for a name or a part of one, such as `fd`.
 * @param {string[]} folders where it starts. Without one, that is the folder it runs in
 * @param {string[][]} asks what a name has to fit: one of each list
 * @param {(word: string) => string[]} resolve
 * @param {{ hidden: boolean, near?: boolean }} how `hidden` when it goes into folders with a dot in front
 */
export function listsHook(folders, asks, resolve, { hidden, near = false }) {
  const ways = (folders.length > 0 ? folders : ['.']).flatMap(resolve).flatMap(waysFrom).filter(({ rest }) => hidden || !rest.includes('.claude'));
  const lists = asks.filter((list) => list.length > 0);
  const fits = (name) => lists.every((list) => list.some((text) => asksFor(text, name)));
  const isNear = () => ['bin', 'package.json', 'patient-zero'].some(fits);
  return ways.some(({ sure }) => (sure ? fits('guard.js') || (near && isNear()) : fits('guard.js') && !fits('other.js')));
}
