import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import path from 'node:path';

const MAX_CONTENT_BYTES = 5 * 1024 * 1024;

/**
 * Scan for files matching IoC file indicators:
 *   - `path_patterns`: regexes for absolute paths. `~` and `%LOCALAPPDATA%` are expanded;
 *     under WSL, `%LOCALAPPDATA%` means every Windows user on the mounted drives.
 *   - `project_files`: fixed paths below the scanned directory, optionally with a `content` regex.
 *
 * @param {Object} iocs
 * @param {{ home?: string, platform?: string, root?: string, localAppData?: string[] }} [options]
 */
export async function scan(iocs, options = {}) {
  const home = options.home ?? homedir();
  const plat = options.platform ?? platform();
  const platformKey = plat === 'darwin' || plat === 'win32' ? plat : 'linux';
  const localAppData = options.localAppData ?? (await localAppDataDirs(platformKey, home));

  const findings = [];
  const errors = [];
  let pathsChecked = 0;

  for (const indicator of iocs?.indicators?.file ?? []) {
    const platforms = indicator.platforms ?? ['all'];
    if (!platforms.includes('all') && !platforms.includes(platformKey)) continue;

    for (const pattern of indicator.path_patterns ?? []) {
      for (const { dir, regex } of expandPattern(pattern, { home, localAppData })) {
        let entries;
        try {
          entries = await readdir(dir);
        } catch {
          continue; // directory doesn't exist on this machine: normal
        }
        for (const name of entries) {
          const full = path.join(dir, name);
          pathsChecked += 1;
          if (regex.test(slash(full)) && (await isFile(full))) findings.push({ indicator, artifact: { path: full } });
        }
      }
    }

    for (const { path: rel, content } of options.root ? (indicator.project_files ?? []) : []) {
      const full = path.join(options.root, rel);
      if (!(await isFile(full))) continue;
      pathsChecked += 1;
      if (content) {
        try {
          if ((await stat(full)).size > MAX_CONTENT_BYTES) throw new Error('file too large to check');
          if (!new RegExp(content).test(slash(await readFile(full, 'utf8')))) continue;
        } catch (err) {
          errors.push(`could not check ${full}: ${err.message}`);
          continue;
        }
      }
      findings.push({ indicator, artifact: { path: rel } });
    }
  }

  return { findings, scanned: { paths_checked: pathsChecked }, errors };
}

const slash = (p) => p.replace(/\\/g, '/');
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Split a pattern into the directory to list and a regex for the full path. */
function expandPattern(pattern, { home, localAppData }) {
  let bases = [''];
  let rest = pattern;
  if (pattern.startsWith('~')) {
    bases = [home];
    rest = pattern.slice(1);
  } else if (pattern.startsWith('%LOCALAPPDATA%')) {
    bases = localAppData;
    rest = pattern.slice('%LOCALAPPDATA%'.length);
  }
  return bases.map((base) => ({
    dir: base + staticPrefixDirectory(rest),
    // Windows paths are case-insensitive.
    regex: new RegExp(`^${escapeRegex(slash(base))}${rest}$`, pattern.startsWith('%') ? 'i' : ''),
  }));
}

/** "/Library/LaunchAgents/com\\.x.*" -> "/Library/LaunchAgents" */
function staticPrefixDirectory(pattern) {
  const meta = pattern.search(/(?<!\\)[.*+?(){}[\]|^$]/);
  const prefix = (meta === -1 ? pattern : pattern.slice(0, meta)).replace(/\\(.)/g, '$1');
  return prefix.slice(0, prefix.lastIndexOf('/')) || '/';
}

async function isFile(p) {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

async function localAppDataDirs(platformKey, home) {
  if (platformKey === 'win32') return [process.env.LOCALAPPDATA ?? path.join(home, 'AppData/Local')];
  if (platformKey !== 'linux') return [];
  // WSL mounts Windows drives under /mnt/<letter>.
  const dirs = [];
  for (const drive of await readdir('/mnt').catch(() => [])) {
    if (!/^[a-z]$/.test(drive)) continue;
    for (const user of await readdir(`/mnt/${drive}/Users`).catch(() => [])) {
      dirs.push(`/mnt/${drive}/Users/${user}/AppData/Local`);
    }
  }
  return dirs;
}
