import { readFile } from 'node:fs/promises';

/**
 * The rules of patient-zero spell out what thieves do, so a file that holds them looks like one. That matters since
 * patient-zero is a plugin itself. A file is only passed over when it is, to the letter, one that is running this check:
 * nothing is learned from its name or from who published it, and a copy with one more line is judged like any other.
 */
const OWN = /(?:^|\/)(src\/(?:[\w-]+\/)?[\w-]+\.js)$/;
const plain = (bytes) => bytes.toString('utf8').replace(/\r\n/g, '\n');

/** @param {string} rel with slashes @param {Buffer} raw */
export async function isOwnFile(rel, raw) {
  const [, name] = OWN.exec(rel) ?? [];
  if (!name) return false;
  const own = await readFile(new URL(`../${name}`, import.meta.url)).catch(() => null);
  return own !== null && plain(own) === plain(raw);
}
