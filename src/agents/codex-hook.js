import path from 'node:path';
import { useClaudeDir } from '../claude-dir.js';
import { below, DEADLINE_MS, inParts, isRelevantCommand, NOTICE_MS, option, readings, realHome, startsHook } from '../guard-run.js';

/** The hook process for Codex. Everything heavy is loaded only when an event needs it. */

/** Files and folders of Codex's own. Only looked for in the command, since a worktree can lie below ~/.codex. */
const CODEX_FILES = [/\.codex(?![\w-])|CODEX_HOME|hooks|(?:config|requirements)\.toml/i, inParts('.codex')];
/** A working folder in which nothing has to name them. Below `worktrees` Codex keeps ordinary projects. */
const CODEX_FOLDER = /(?:^|[\\/])\.(?:codex(?![\\/]worktrees[\\/])|agents)(?=[\\/]|$)/i;

/**
 * Cheap test run on every event, so ordinary commands pay almost nothing. `codexHome` can have any name, and so can
 * `moved`, the folder of Claude Code when CLAUDE_CONFIG_DIR names one.
 */
export function isRelevant({ hook_event_name: name, tool_name: tool = '', tool_input: input, prompt, cwd }, codexHome, home, moved = null) {
  if (name === 'SessionStart') return true;
  if (name === 'UserPromptSubmit') return /[$@]/.test(prompt ?? '');
  if (/^mcp__|_mcp_resource|^skills/.test(tool)) return true;
  if (tool !== 'Bash' && tool !== 'apply_patch') return false;
  let command = input?.command;
  // Of a patch only the lines that name a file matter. The code in the others can look like anything. Their `***` is no pattern.
  if (tool === 'apply_patch' && typeof command === 'string') command = command.split('\n').filter((line) => line.includes('***')).join('\n').replaceAll('***', ' ');
  const dir = String(cwd ?? '');
  // A command in a shape this does not know has to be looked at, not waved through.
  if (typeof command !== 'string' || isRelevantCommand(command, dir, [moved, codexHome], home) || readings(command).some((text) => CODEX_FILES.some((re) => re.test(text)))) return true;
  // A short name that Windows made up, such as `HOOKS~1.JSO`.
  if (tool === 'apply_patch' && /~\d/.test(command)) return true;
  const own = codexHome && dir ? below(codexHome, dir) : null;
  return CODEX_FOLDER.test(own === null ? dir : `.codex/${own}`);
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
  // Codex calls every shell Bash.
  const isStart = async () => event.tool_name === 'Bash' && startsHook({ ...event, tool_name: process.platform === 'win32' ? 'PowerShell' : 'Bash' }).catch(() => true);
  if (!isRelevant(event, codexHome, home, moved) && !(await isStart())) return finish(0);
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
      const timeUp = new Promise((resolve) => setTimeout(resolve, NOTICE_MS));
      // Whatever list is here already. A new session does not wait for a newer one.
      const { iocs } = await loadIocs({ ...lists, fetchFn: async () => Promise.reject(new Error('not now')) });
      const notice = await codex.sessionNotice({ home, codexHome, cwd: event.cwd, iocs, timeUp: () => timeUp }).catch(() => null);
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
