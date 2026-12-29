import { couldBeCalled, finder } from './find-expression.js';

/** Where the script behind the hooks can be, and whether a search comes to it. */

const SCRIPT = ['bin', 'guard.js'];
/** The last parts of the ways to it. The first name in the cache is that of the marketplace, and the last one the version. */
const IN_CACHE = ['plugins', 'cache', 'patient-zero', 'patient-zero', '0.8.0', ...SCRIPT];
const IN_PACKAGE = ['node_modules', 'patient-zero', ...SCRIPT];
/** Which of those names can be any other. */
const isFree = (way, i) => way === IN_CACHE && (i === 2 || i === 4);
const HOME = /^(?:~|\$HOME|\$\{HOME\}|\/root|(?:\/?[a-z]:?)?\/(?:home|users)\/[^/]+)$/i;

const partsOf = (p) => p.replace(/\\/g, '/').split('/').filter((x, i) => i === 0 || (x !== '' && x !== '.'));

/** Can this path be the script, whatever stands for its patterns? One that only has patterns says nothing. */
export function couldBeHook(p) {
  const parts = partsOf(p);
  if (!couldBeCalled(parts.at(-1), 'guard.js')) return false;
  const says = (...names) => parts.some((x) => names.includes(x.toLowerCase()));
  return [IN_CACHE, IN_PACKAGE].some((way) => {
    if (!says('patient-zero', 'guard.js') && (way === IN_PACKAGE || !/plugins\/(?:cache|\*)/i.test(parts.join('/')))) return false;
    // How many names of the way can still stand in front of what was read.
    let left = new Set([way.length]);
    for (const part of [...parts].reverse()) {
      const next = new Set();
      for (const n of left) {
        if (part === '**') for (let i = 0; i <= n; i += 1) next.add(i);
        else if (isFree(way, n - 1) || couldBeCalled(part, way[n - 1])) next.add(n - 1);
      }
      // The folder with the plugins can be in another place than usual.
      if (next.has(0) || (way === IN_CACHE && next.has(1))) return true;
      left = next;
    }
    return false;
  });
}

/** What comes behind this folder on the ways to the script. */
function waysFrom(place) {
  const parts = partsOf(place).filter((x, i, all) => x !== '' || all.length === 1);
  const path = partsOf(place).join('/');
  if (HOME.test(path) || path === '') return [['.claude', ...IN_CACHE]];
  if (HOME.test(path.replace(/\/\.claude$/i, '')) && /\/\.claude$/i.test(path)) return [IN_CACHE];
  const isOn = (way, n, at) => parts.length >= n && way.slice(0, n).every((name, i) => isFree(way, i) || couldBeCalled(parts[parts.length - n + i], name)) && n >= at;
  return [IN_CACHE, IN_PACKAGE].flatMap((way) => {
    const n = way.findLastIndex((_, i) => isOn(way, i + 1, 1));
    // A project can have a folder with this name too.
    return n === -1 || (way === IN_CACHE && n === 0 && !/\.claude\/plugins$/i.test(path)) ? [] : [way.slice(n + 1)];
  });
}

const { reaches, wayTo } = finder('~');

/**
 * Does `find` come to the script?
 * @param {string} from where it starts, as in the command
 * @param {string[]} places the same with the folder in front, for each folder that it can be
 * @param {import('./find-expression.js').Finds} finds
 */
export function findsHook(from, places, finds) {
  const comesTo = (place, rest) => {
    const start = partsOf(place);
    return reaches(finds, wayTo(from, start, [...start, ...rest], 'f'));
  };
  return places.some((place) => waysFrom(place).some((rest) => comesTo(place, rest))
    // From anywhere else it has to ask for this one, and not for each file that is called that.
    || [IN_CACHE, IN_PACKAGE].some((way) => comesTo(place, way) && !comesTo(place, way.map((name) => (name === 'patient-zero' ? 'other' : name)))));
}

/** The same for a program that looks through folders for a name or a part of one, such as `fd`. */
export function listsHook(words, resolve) {
  const isPlace = words.map((w) => resolve(w).some((p) => waysFrom(p).length > 0));
  const asks = words.filter((_, i) => !isPlace[i]);
  if (!isPlace.includes(true) && !resolve('.').some((p) => waysFrom(p).length > 0)) return false;
  return asks.length === 0 || asks.some((text) => {
    try {
      return new RegExp(text.slice(0, 100), 'i').test('guard.js') || couldBeCalled(text, 'guard.js');
    } catch {
      return true;
    }
  });
}
