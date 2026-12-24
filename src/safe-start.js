import path from 'node:path';

/**
 * Imported first by every program here, for its effect: nothing from the folder being checked may be
 * started because it has the name of a program we use.
 *
 * - npx and npm put the current project's node_modules/.bin first in PATH, so a repo could ship its
 *   own `git` or `ps` there. An empty or relative entry means the current folder itself.
 * - Windows looks in the current folder before PATH. cmd.exe and newer Node versions obey the
 *   variable below. For older ones, see programs.js.
 */
export const safePath = (value, { delimiter, isAbsolute } = path) =>
  (value ?? '')
    .split(delimiter)
    .filter((dir) => isAbsolute(dir.replace(/^"|"$/g, '')) && !/[\\/]node_modules[\\/]+\.bin[\\/]*"?$/i.test(dir))
    .join(delimiter);

process.env.PATH = safePath(process.env.PATH);
process.env.NoDefaultCurrentDirectoryInExePath = '1';
