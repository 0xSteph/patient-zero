import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { safePath } from './safe-start.js';

const execFileAsync = promisify(execFile);

/**
 * The full path of a program on PATH. On Windows, Node 18 and 20 look in the current folder first
 * whatever they are told, so a bare name could start a program that the scanned repo ships.
 * @throws an ENOENT error, like starting a missing program does
 */
export function findProgram(name, { platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32' || /[\\/]/.test(name)) return name;
  for (const dir of safePath(env.PATH).split(path.delimiter)) {
    for (const ext of /\.(?:exe|com)$/i.test(name) ? [''] : ['.exe', '.com']) {
      const file = path.join(dir.replace(/^"|"$/g, ''), name + ext);
      if (dir && statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
    }
  }
  throw Object.assign(new Error(`${name} was not found`), { code: 'ENOENT' });
}

/**
 * execFile with a program from PATH and never from the current folder. npm and pnpm are .cmd files on
 * Windows, which only a shell can start. cmd.exe looks them up itself, and safe-start.js keeps it out
 * of the current folder.
 */
export const execProgram = async (name, args, options) => execFileAsync(options?.shell ? name : findProgram(name), args, options);
