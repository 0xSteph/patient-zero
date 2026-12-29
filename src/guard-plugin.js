import { existsSync, readlinkSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/**
 * The guard as a plugin of Claude Code, with the hooks in hooks/hooks.json instead of in the person's settings.
 * This is only text and paths, because guard-run.js loads it before every command.
 */

/** What starts a plugin's hook. No option for a folder, since its own place says which one Claude Code uses. */
export const PLUGIN_ARGS = ['${CLAUDE_PLUGIN_ROOT}/bin/guard.js', '--plugin', '--sealed', '--patient-zero'];
/** Tools that write a file. Settings can forbid them a folder. A plugin cannot, so it has to look at each one. */
const EDITS = /^(?:Edit|MultiEdit|Write|NotebookEdit)$/;
/** `<claude>/plugins/cache/<marketplace>/<plugin>/<version>` */
const INSTALLED = /^((.*)[\\/]([^\\/]+))[\\/]cache[\\/]([^\\/]+)[\\/]([^\\/]+)[\\/][^\\/]+$/s;

/** The parts of that place, or null. CLAUDE_CODE_PLUGIN_CACHE_DIR can have any name, and then Claude Code's own list shows what it is. */
export function installedAt(dir) {
  const [, root, above, called, marketplace, name] = INSTALLED.exec(dir) ?? [];
  if (!root || (called !== 'plugins' && !existsSync(path.join(root, 'installed_plugins.json')))) return null;
  return { root, above: called === 'plugins' ? above : null, marketplace, name };
}

/** `\\?\c:\x`, `\\localhost\c$\x` and `\\wsl$\Ubuntu\mnt\c\x` are `c:\x`. A drive of another machine is taken for one of this one. */
const DRIVE_BY_NETWORK = /^[\\/]{2}(?:[?.][\\/]UNC[\\/])?(?:wsl(?:\$|\.localhost)[\\/][^\\/]+[\\/]mnt[\\/]([a-z])|[^\\/]+[\\/]([a-z])\$)(?=[\\/]|$)/i;
const OTHER_MACHINE = /^[\\/]{2}(?:[?.][\\/]UNC[\\/]|(?![?.][\\/]))/i;
/** `\\?\GLOBALROOT\Device\Mup\x` and `\\.\Global\UNC\x` are `\\x`. */
const NETWORK = /^[\\/]{2}[?.][\\/](?:GLOBALROOT[\\/](?:(?!Harddisk)[^\\/]+[\\/]){0,3}|Global[\\/])?(?:UNC|Mup)[\\/]/i;
const byDrive = (p) => (process.platform === 'win32' ? p.replace(NETWORK, () => '\\\\').replace(/^[\\/]{2}[?.][\\/](?=[a-z]:)/i, '').replace(DRIVE_BY_NETWORK, (all, a, b) => `${a ?? b}:`) : p);

/** As Windows and links would have it, also for a file that is not there yet. `steps` ends links that go round. */
function real(file, steps = 40) {
  const full = byDrive(path.resolve(file));
  // Even a look at such a path connects to that machine, and nobody was asked yet.
  if (process.platform === 'win32' && OTHER_MACHINE.test(full)) return full;
  try {
    return byDrive(realpathSync.native(full));
  } catch {
    const parent = path.dirname(full);
    if (parent === full) return full;
    const above = real(parent, steps);
    try {
      if (steps > 0) return real(path.resolve(above, readlinkSync(full)), steps - 1);
    } catch {
      // no link
    }
    return path.join(above, path.basename(full));
  }
}

/** Letter case is ignored because Windows and macOS ignore it. */
function inside(dir, file) {
  const way = path.relative(dir.toLowerCase(), file.toLowerCase());
  return !/^\.\.(?:[\\/]|$)/.test(way) && !path.isAbsolute(way);
}

/**
 * Where is this plugin? Nothing in a project can change that, unlike CLAUDE_CONFIG_DIR and CLAUDE_PLUGIN_ROOT.
 * @param {string} script the path of bin/guard.js as it was started
 * @param {string} home
 * @returns {{ dir: string, claude: string|null, id: string|null, files: string[], places: string[] }} `dir` holds every version of it.
 *   `claude` is Claude Code's folder when that is not ~/.claude. A folder that is only for plugins, which one can have
 *   elsewhere too, says nothing about that. `id` is what the settings call the plugin, and `files` decide whether it is there in the next session. A plugin that runs from another place has none of these three.
 *   `places` are folders that a command can name without the usual words in it
 */
export function pluginPlace(script, home) {
  const dir = path.dirname(path.dirname(path.resolve(script)));
  const { root: plugins, above: claude, marketplace, name } = installedAt(dir) ?? {};
  if (!plugins) return { dir, claude: null, id: null, files: [dir], places: [dir] };
  const all = path.dirname(dir);
  const isUsual = !claude || path.relative(real(claude), real(path.join(home, '.claude'))) === '';
  return {
    dir: all,
    claude: !isUsual && ['settings.json', 'projects'].some((name) => existsSync(path.join(claude, name))) ? claude : null,
    id: `${name}@${marketplace}`,
    files: [all, path.join(plugins, 'marketplaces', marketplace), ...['installed_plugins.json', 'known_marketplaces.json'].map((f) => path.join(plugins, f))],
    places: path.basename(plugins) === 'plugins' ? [] : [plugins],
  };
}

/**
 * Does Claude's own tool write where only the person should?
 * @returns {{ block?: string, ask?: string }|null}
 */
export function guardedEdit(event, { home, ownPlugin }) {
  if (!EDITS.test(event.tool_name ?? '')) return null;
  const file = event.tool_input?.file_path ?? event.tool_input?.notebook_path;
  if (typeof file !== 'string' || !file) return null;
  const named = byDrive(path.resolve(event.cwd || '.', file.replace(/^~(?=[\\/]|$)/, () => home)));
  // A link on the way there can lead into the folder, and one in the folder can lead out of it.
  const within = (dir) => inside(real(dir), real(named)) || inside(path.resolve(dir), named);
  if (within(path.join(home, '.patient-zero'))) return { block: 'patient-zero: only the user can change what is approved. Tell them what you wanted to do, and do not work around this.' };
  if (ownPlugin.files.some(within)) return { ask: 'patient-zero: this changes a file of the patient-zero plugin or the list of your plugins, which can switch this guard off. Allow it only if you asked for it.' };
  return null;
}

/** What the check needs. Claude Code gets them with npm, and goes on without them when that fails. */
const PACKAGES = ['yaml', 'semver', 'smol-toml'];

export function hasPackages() {
  const { resolve } = createRequire(import.meta.url);
  return PACKAGES.every((name) => {
    try {
      return Boolean(resolve(name));
    } catch (err) {
      return err.code !== 'MODULE_NOT_FOUND';
    }
  });
}

const NAMED = '(?:(?:approve|approvals|revoke|trust|untrust|check|scan|install-hook|install(?!-))\\b|--help)';
const QUOTED = new RegExp(`run "patient-zero (${NAMED}[^"\\n]*)"\\.?`, 'g');
const PLAIN = new RegExp(`(?<=: )patient-zero(?= ${NAMED})`, 'g');
const SETTLE = /run "patient-zero install-guard" again(?: in your own terminal)?, with the options you used before\.?/g;

/**
 * What to type for someone who has only the plugin, and so no `patient-zero`. In a folder that nobody trusts yet, npx would
 * take its settings from there and could start something else. This names the copy that is on the disk.
 * @param {string} script a file next to bin/cli.js
 */
export const pluginCommand = (script) => `node "${path.join(path.dirname(path.resolve(script)), 'cli.js')}"`;

/** The same for the program itself, or null when it was started by its name. */
export const startedAs = (script) => (installedAt(path.dirname(path.dirname(script))) ? pluginCommand(script) : process.env.npm_command === 'exec' ? 'npx patient-zero@latest' : null);

/** A message with that command in it. What was read from the checked files stands further to the right, and stays as it is. */
export function withCommand(text, command) {
  if (!text || !command) return text;
  const line = (l) =>
    /^\s/.test(l)
      ? l
      : l
          .replace(SETTLE, () => `run this in your own terminal: ${command} approve --installed`)
          .replace(QUOTED, (all, rest) => `run this: ${command} ${rest}`)
          .replace(PLAIN, () => command);
  return text.split('\n').map(line).join('\n');
}

/** Said once, in the first session with the plugin. */
export const WELCOME = 'patient-zero is on. It checks skills, plugins and MCP servers before Claude uses them, and asks once about each one that you already have. To approve all of your own that pass the check in one go, run this in your own terminal: patient-zero approve --installed';
