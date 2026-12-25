import { homedir, userInfo } from 'node:os';
import path from 'node:path';

/**
 * Entry point for the hooks of Claude Code, and of Codex with `--agent codex`. Everything heavy is
 * loaded only when an event needs it, because this starts before every shell command.
 */

export const DEADLINE_MS = 150_000;
export const RELEVANT_COMMAND = /skill|plugin|dev-mods|\bmcp\b|claw(?:d)?hub|patient-zero|\bp0\b|managed-settings|disableAllHooks/i;
/**
 * Only looked for in the command, since a worktree can lie below .claude. The last part is a pattern such as
 * `.pat*` that can stand for the folder of the approvals.
 */
export const RELEVANT_HERE = /\.(?:claude|agents)(?![\w-])|approvals\.json|(?:^|[\s\\/"'=:])\.p?a?t?i?e?n?t?-?z?e?r?[*?[{]/i;

/** Cheap test run on every event, so ordinary commands pay almost nothing. */
export function isRelevant(event) {
  switch (event?.hook_event_name ?? 'PreToolUse') {
    case 'UserPromptExpansion':
    case 'PreSkillShellCommand':
    case 'PostToolUse':
    case 'PostToolUseFailure':
    case 'SessionStart':
      return true;
    case 'PreToolUse':
      if (event?.tool_name === 'Skill' || event?.tool_name?.startsWith('mcp__')) return true;
      return ['Bash', 'PowerShell', 'Monitor'].includes(event?.tool_name) && (RELEVANT_COMMAND.test(`${event.tool_input?.command ?? ''}\n${event.cwd ?? ''}`) || RELEVANT_HERE.test(event.tool_input?.command ?? ''));
    default:
      return false;
  }
}

/** The account's real home folder. HOME can be changed by a project's settings; this cannot. */
export function realHome() {
  try {
    return userInfo().homedir || homedir();
  } catch {
    return homedir();
  }
}

/** The value after an option on the hook's own command line. */
export const option = (args, name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

async function readInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/** Claude Code hook contract: exit 2 blocks and shows stderr; JSON on stdout with exit 0 can ask. */
export async function runGuard(args = []) {
  if (option(args, '--agent') === 'codex') return (await import('./agents/codex-hook.js')).runCodexHook(await readInput(), args);
  let event;
  try {
    event = JSON.parse(await readInput());
  } catch {
    process.exit(0); // not a hook call
  }
  if (!isRelevant(event)) process.exit(0);

  const finish = (code, stream, text) => (text ? stream.write(text, () => process.exit(code)) : process.exit(code));
  // Decide before Claude Code gives up waiting: older versions let the call through on a timeout.
  const deadline = Date.now() + DEADLINE_MS;
  setTimeout(() => finish(2, process.stderr, 'patient-zero ran out of time checking this, so it was stopped. Tell the user.\n'), DEADLINE_MS);

  // These come from the hook's own command line in the user's settings, for tests.
  const home = option(args, '--home') ?? realHome();
  const offline = args.includes('--offline');
  const name = event.hook_event_name ?? 'PreToolUse';
  try {
    const guard = await import('./guard.js');
    if (name === 'SessionStart') {
      const notice = await guard.sessionNotice({ home, cwd: event.cwd ?? process.cwd(), sessionId: event.session_id, env: process.env }).catch(() => null);
      return finish(0, process.stdout, notice && JSON.stringify({ systemMessage: notice }));
    }
    const needsRules = !name.startsWith('PostToolUse');
    // The usual cache folder is named by an environment variable, which a project could point at its own files.
    const { iocs } = needsRules ? await (await import('./ioc-loader.js')).loadIocs({ offline, ignoreEnv: true, cacheDir: path.join(home, '.patient-zero/cache') }) : { iocs: null };
    const { decision, reason } = await guard.evaluate(event, iocs, { home, deadline, online: !offline });
    // A typed command is answered to the person, and this form shows them the reason without the hook's file path.
    if (decision === 'block' && name === 'UserPromptExpansion') return finish(0, process.stdout, JSON.stringify({ decision: 'block', reason }));
    if (decision === 'block') return finish(2, process.stderr, `${reason}\n`);
    if (decision === 'ask') return finish(0, process.stdout, JSON.stringify({ hookSpecificOutput: { hookEventName: name, permissionDecision: 'ask', permissionDecisionReason: reason } }));
    return finish(0);
  } catch (err) {
    return finish(2, process.stderr, `patient-zero could not check this (${err.message}), so it was stopped. Tell the user.\n`);
  }
}
