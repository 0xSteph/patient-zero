import { realpathSync } from 'node:fs';
import path from 'node:path';

/**
 * Where Claude Code keeps the user's settings, skills and plugins: ~/.claude, or the folder that CLAUDE_CONFIG_DIR
 * names, which people use to keep two accounts apart.
 *
 * It is set once, at the start of a program. A command the person types may read the variable. The guard may
 * not: it is told the folder on its own command line, in the user's settings, so that nothing in a project can
 * send it to another one.
 */
const chosen = new Map();

/** @param {string|null} dir null for ~/.claude */
export function useClaudeDir(home, dir) {
  // A home folder can be a link, as /home is on some systems, and much of the code goes on with the real path.
  for (const name of [path.resolve(home), real(home)]) {
    if (dir) chosen.set(name, path.resolve(dir));
    else chosen.delete(name);
  }
}

/** Also writes out a short name such as RUNNER~1, like the `realPath` that the rest uses. */
function real(dir) {
  try {
    return realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** The folder the variable named, or null when that was not used. */
export const otherClaudeDir = (home) => chosen.get(path.resolve(home)) ?? null;

export const claudeDir = (home) => otherClaudeDir(home) ?? path.join(home, '.claude');

/** The file with the user's own MCP servers. It is next to ~/.claude, but inside a folder of another name. */
export const claudeJson = (home) => path.join(otherClaudeDir(home) ?? home, '.claude.json');

/** The variable in a command, also as `${CLAUDE_CONFIG_DIR:-$HOME/.claude}`, which is how scripts find that folder. For a pattern. */
export const BY_VARIABLE = String.raw`(?:\$(?:env:)?CLAUDE_CONFIG_DIR\b|\$\{(?:env:)?CLAUDE_CONFIG_DIR(?::?-(?:[^{}]|\{[^{}]*\})*)?\}|%CLAUDE_CONFIG_DIR%)`;

/** Finds that folder in the text of a command, by its last name or by the variable, with `rest` behind it. */
export const mentionOf = (dir, rest = '') => new RegExp(`(?:(?<![\\w.-])${path.basename(dir).replace(/\W/g, '\\$&')}(?![\\w.-])|CLAUDE_CONFIG_DIR\\}?["']?)${rest}`, 'i');

/** What the variable says in the person's own terminal, or null when it is not set. */
export function claudeDirFrom(env = process.env) {
  const dir = env.CLAUDE_CONFIG_DIR;
  if (!dir) return null;
  // From a folder that depends on where you are, a project could bring its own settings.
  if (!path.isAbsolute(dir)) throw new Error(`CLAUDE_CONFIG_DIR is set to "${dir}", which is not a full path, so it is not clear which folder Claude Code uses. Write it out in full, starting with ${process.platform === 'win32' ? 'the drive' : '/'}`);
  return path.resolve(dir);
}
