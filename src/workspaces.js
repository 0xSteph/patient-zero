/** Longer or more than anybody writes by hand. Then every folder counts, so that nothing can hide behind it. */
const MAX_PATTERN = 100;
const MAX_WORK = 200_000;
/** Everything that is more than a star, such as {a,b}, [ab] or !(a). */
const FANCY = /[?+*@!]?\(.*\)|\{.*\}|\[.*\]|\?/g;

/**
 * The package.json files of the folders that `workspaces` or pnpm-workspace.yaml names. An install in the
 * project runs their install scripts too. Others, in examples and tests, are not part of it.
 *
 * In doubt a folder counts: the package managers do not agree on every detail, and this decides what is checked.
 * @param {string[]} files everything in the project, relative to it
 * @param {Array} patterns as they were written
 * @returns {string[]}
 */
export function workspaceManifests(files, patterns) {
  const found = files.filter((rel) => rel.endsWith('/package.json') && !/(?:^|\/)node_modules\//.test(rel));
  const plain = patterns.filter((p) => typeof p === 'string');
  if (plain.length * found.length > MAX_WORK || plain.some((p) => p.length > MAX_PATTERN)) return found;
  const rules = plain.map(readRule).filter(Boolean);
  return found.filter((rel) => {
    const folders = rel.split('/').slice(0, -1);
    const lower = folders.map((name) => name.toLowerCase());
    // npm goes through them in order, so a later one can bring a folder back.
    return rules.reduce((counts, { out, parts }) => (counts === !out ? counts : fits(parts, out ? folders : lower) ? !out : counts), false);
  });
}

/**
 * Which of these folders are a workspace, or on the way to one? For folders that nobody listed, because of a name
 * such as "venv" or because they are very deep.
 * @param {string[]} folders relative to the project
 * @param {Array} patterns as they were written
 */
export function onTheWay(folders, patterns) {
  const plain = patterns.filter((p) => typeof p === 'string');
  if (plain.length * folders.length > MAX_WORK || plain.some((p) => p.length > MAX_PATTERN)) return folders;
  const rules = plain.map(readRule).filter((r) => r && !r.out);
  return folders.filter((dir) => {
    const names = dir.toLowerCase().split('/');
    return rules.some(({ parts }) => parts.some((_, i) => fits(parts.slice(0, i + 1), names)));
  });
}

/** @returns {{ out: boolean, parts: string[] }|null} null for one that leaves something out in a way that is not understood */
function readRule(pattern) {
  const bangs = /^!*(?!\()/.exec(pattern)?.[0].length ?? 0;
  const rest = pattern.slice(bangs).replace(/\\/g, '/');
  const out = bangs % 2 === 1;
  if (out) return rest.search(FANCY) >= 0 ? null : { out, parts: inParts(rest) };
  // A choice between whole paths, such as {apps/web,libs/ui}.
  if (/[{([][^\])}]*\//.test(rest)) return { out, parts: ['**'] };
  return { out, parts: inParts(rest.toLowerCase()) };
}

const inParts = (pattern) => pattern.split('/').filter((part) => part !== '' && part !== '.');

/** Does a path fit a pattern with * and **? Tries all ways at once, so no pattern can make it slow. */
function fits(pattern, folders) {
  let reached = new Set([0]);
  for (const part of pattern) {
    const next = new Set();
    for (const at of reached) {
      if (part === '**') for (let to = at; to <= folders.length; to += 1) next.add(to);
      else if (at < folders.length && fitsName(part, folders[at])) next.add(at + 1);
    }
    reached = next;
  }
  return reached.has(folders.length);
}

/** Anything fancier than a star counts as one. That can only include too much. */
function fitsName(part, name) {
  const [first, ...rest] = part.replace(FANCY, '*').split('*');
  if (rest.length === 0) return name === first;
  const last = rest.pop();
  if (!name.startsWith(first) || name.length < first.length + last.length || !name.endsWith(last)) return false;
  let at = first.length;
  for (const piece of rest) {
    const there = name.indexOf(piece, at);
    if (there < 0) return false;
    at = there + piece.length;
  }
  return at <= name.length - last.length;
}
