import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * Mods: JavaScript a plugin loads into Claude Code itself, named by `modules` in a hooks file.
 * One can answer permission questions and overrule hooks, so every file it is made of matters.
 */

const MODULE = /\.[cm]?[jt]sx?$/i;
const EXTENSIONS = ['.ts', '.tsx', '.jsx', '.js', '.mjs', '.cjs', '.mts', '.cts'];
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 2_000;
/** Cannot run and is not read by Claude. Anything unknown counts, since a mod can start any program. */
const NOT_CODE = /\.(?:mdx?|txt|png|jpe?g|gif|svg|webp|ico|bmp|woff2?|ttf|otf|mp3|wav|ogg|mp4|webm|csv|map|lock)$|(?:^|\/)(?:LICEN[CS]E|NOTICE|CHANGELOG|AUTHORS|\.gitignore|\.gitattributes|\.editorconfig|\.DS_Store)$/i;

export function within(dir, p) {
  const rel = path.relative(dir, p);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * What a path in a plugin leads to, or null when that is nothing or lies outside `root`. A link to,
 * say, a private key must not end up in a report or in front of a model.
 * @param {string} root a real path
 */
export async function lookInside(root, rel) {
  const target = await realpath(path.join(root, rel)).catch(() => null);
  return target && within(root, target) ? stat(target).then((info) => ({ target, info }), () => null) : null;
}

/** The modules a hooks file names. Claude Code loads one, but refusing the rest is its job, not ours. */
export const modulesIn = (doc) => (Array.isArray(doc?.modules) ? doc.modules : []).filter((m) => typeof m === 'string' && MODULE.test(m));

/**
 * Every file of the plugin a mod could run: whatever lies in its folder, and whatever the module
 * imports from folders that are otherwise skipped, such as node_modules or .git.
 *
 * @param {string} root a real path
 * @param {string} base the plugin's folder, relative to root
 * @param {string} entry the module, relative to root
 * @param {string[]} listed files below root
 * @returns {Promise<string[]|null>} relative to root; null when there are too many to follow
 */
export async function modFiles(root, base, entry, listed) {
  const inPlugin = (rel) => (base === '.' || base === '' ? !rel.startsWith('../') : rel.startsWith(`${base}/`));
  const imported = new Set();
  const queue = [entry];
  while (queue.length > 0) {
    if (imported.size >= MAX_FILES) return null;
    const rel = queue.pop();
    if (imported.has(rel) || !inPlugin(rel)) continue;
    const info = (await lookInside(root, rel))?.info;
    if (!info?.isFile()) continue;
    imported.add(rel);
    // Too large to read is reported by the scanner, which gets every file in this list.
    if (info.size > MAX_BYTES) continue;
    const text = await readFile(path.join(root, rel), 'utf8').catch(() => '');
    // Repositories are downloaded with links switched off, and a link is then a small file with a path in it.
    const link = /^[^\s'"]{1,400}$/.test(text) ? [text] : [];
    for (const name of [...relativeStrings(text), ...link]) queue.push(...candidates(path.posix.normalize(path.posix.join(path.posix.dirname(rel), name))));
  }
  return [...new Set([...imported, ...listed.filter((rel) => inPlugin(rel) && !NOT_CODE.test(rel) && !writtenByClaude(rel))])];
}

/** Claude Code tries these for an import, so a file it would find must not be missed. */
function candidates(target) {
  const bare = target.replace(/\.[cm]?[jt]sx?$/i, '');
  return [target, ...EXTENSIONS.flatMap((e) => [target + e, `${target}/index${e}`, ...(bare === target ? [] : [bare + e])])];
}

// Stand-ins for characters that came from an escape, so that they do not end the string they are in.
const HELD = { "'": '\uE000', '"': '\uE001', '\n': '\uE002' };
const RELEASED = Object.fromEntries(Object.entries(HELD).map(([k, v]) => [v, k]));
const NAMED = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' };
const ESCAPE = /\\(?:\r\n|[\n\r\u2028\u2029]|x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|u\{([0-9a-fA-F]{1,6})\}|([\s\S]))/g;

/**
 * Every string that could be a relative import. Taken from anywhere in the text, comments included,
 * because one file too many does no harm and telling code from comments can be tricked.
 */
export function relativeStrings(text) {
  const plain = text.replace(ESCAPE, (_, x, u, long, char) => {
    const code = Number.parseInt(x ?? u ?? long ?? '', 16);
    const value = Number.isNaN(code) ? (NAMED[char] ?? char ?? '') : code <= 0x10ffff ? String.fromCodePoint(code) : '';
    return HELD[value] ?? value;
  });
  // A lookahead, so that a quote inside a comment cannot hide the string that starts after it.
  return new Set([...plain.matchAll(/(?=(['"])(\.{1,2}\/(?:(?!\1)[^\n])*)\1)/g)].map((m) => m[2].replace(/[\uE000-\uE002]/g, (c) => RELEASED[c])));
}

/**
 * Type declarations Claude Code writes into a mod's folder and refreshes with every update. Counting
 * them as changes would ask again each time. A mod can import one, and then it is a file like any other.
 */
export const writtenByClaude = (rel) => /(?:^|\/)\.claude-plugin\/types\/(?:[^/]+\/index\.d\.ts|tsconfig\.json)$/.test(rel);
