import path from 'node:path';
import { useClaudeDir } from '../claude-dir.js';
import { DEADLINE_MS, isRelevantCommand, option, realHome } from '../guard-run.js';

/** The hook process for Codex. Everything heavy is loaded only when an event needs it. */

/** Files and folders of Codex's own, or a pattern for them. Only looked for in the command, since a worktree can lie below ~/.codex. */
const CODEX_FILES = /\.codex(?![\w-])|CODEX_HOME|hooks|(?:config|requirements)\.toml|(?:^|[\s\\/"'=:])\.c?o?d?e?x?[*?[{]/i;

/**
 * Cheap test run on every event, so ordinary commands pay almost nothing. `codexHome` can have any name, and so can
 * `moved`, the folder of Claude Code when CLAUDE_CONFIG_DIR names one.
 */
export function isRelevant({ hook_event_name: name, tool_name: tool = '', tool_input: input, prompt, cwd }, codexHome, home, moved = null) {
  if (name === 'SessionStart') return true;
  if (name === 'UserPromptSubmit') return /[$@]/.test(prompt ?? '');
  if (/^mcp__|_mcp_resource|^skills/.test(tool)) return true;
  if (tool !== 'Bash' && tool !== 'apply_patch') return false;
  // A command in a shape this does not know has to be looked at, not waved through.
  const command = input?.command;
  if (typeof command !== 'string' || isRelevantCommand(command, String(cwd ?? ''), moved, home) || CODEX_FILES.test(command)) return true;
  // A short name that Windows made up, such as `HOOKS~1.JSO`.
  if (tool === 'apply_patch' && /~\d/.test(command)) return true;
  return Boolean(codexHome) && (command.includes(codexHome) || (Boolean(cwd) && path.resolve(cwd) === path.resolve(codexHome)));
}

/**
 * Codex blocks on this JSON with exit code 0. Exit code 2 would do as well, but older versions lost
 * it when the hook was started through PowerShell.
 */
const stopped = (name, reason) => (name === 'UserPromptSubmit' ? { decision: 'block', reason } : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

export async function runCodexHook(raw, args) {
  const finish = (code, stream, text) => (text ? stream.write(text, () => process.exit(code)) : process.exit(code));
  // Plain ASCII, because PowerShell may re-encode what passes through it.
  const reply = (doc) => finish(0, process.stdout, JSON.stringify(doc).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`));
  let event;
  try {
    event = JSON.parse(raw);
    if (!['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'SessionStart'].includes(event.hook_event_name)) throw new Error('unknown event');
  } catch {
    // Codex never sends this, so something changed. Its hooks.json entry says to block when a hook fails.
    return finish(2, process.stderr, 'patient-zero could not read what Codex sent, so this was stopped. Tell the user to update patient-zero.\n');
  }
  // These come from the hook's own command line, which the user trusted in Codex. The environment does not count.
  const home = option(args, '--home') ?? realHome();
  const codexHome = option(args, '--codex-home') ?? path.join(home, '.codex');
  const moved = option(args, '--claude-dir') ?? null;
  if (!isRelevant(event, codexHome, home, moved)) return finish(0);
  useClaudeDir(home, moved);

  const name = event.hook_event_name;
  const offline = args.includes('--offline');
  const deadline = Date.now() + DEADLINE_MS;
  // At these two there is nothing to stop.
  const isOver = name === 'SessionStart' || name === 'PostToolUse';
  setTimeout(() => (isOver ? finish(0) : reply(stopped(name, 'patient-zero ran out of time checking this, so it was stopped. Tell the user.'))), DEADLINE_MS);
  try {
    const codex = await import('./codex.js');
    const { loadIocs, refreshIocs } = await import('../ioc-loader.js');
    const lists = { offline, ignoreEnv: true, cacheDir: path.join(home, '.patient-zero/cache') };
    if (name === 'SessionStart') {
      // Whatever list is here already. A new session does not wait for a newer one.
      const { iocs } = await loadIocs({ ...lists, fetchFn: async () => Promise.reject(new Error('not now')) });
      const notice = await codex.sessionNotice({ home, codexHome, cwd: event.cwd, iocs }).catch(() => null);
      return notice ? reply({ systemMessage: notice }) : finish(0);
    }
    if (name === 'PostToolUse') {
      // Codex goes on without waiting for this one, so this is the time to use a slow network.
      if (!offline) await Promise.allSettled([codex.lookUpCalled(event, { home, codexHome, deadline, online: true }), refreshIocs({ cacheDir: lists.cacheDir })]);
      return finish(0);
    }
    const { iocs } = await loadIocs({ ...lists, atOnce: true });
    const { decision, reason } = await codex.evaluate(event, iocs, { home, codexHome, deadline, online: !offline });
    return decision === 'allow' ? finish(0) : reply(stopped(name, reason));
  } catch (err) {
    if (isOver) return finish(0);
    return reply(stopped(name, `patient-zero could not check this (${err.message}), so it was stopped. Tell the user.`));
  }
}
