import { homedir, userInfo } from 'node:os';

/**
 * Entry point for the hooks. Claude Code's are handled here and Codex's in agents/codex-hook.js.
 * Everything heavy is loaded only when an event needs it, because this starts before every shell command.
 */

const DEADLINE_MS = 150_000;
const RELEVANT_COMMAND = /skill|plugin|\bmcp\b|claw(?:d)?hub|patient-zero|\bp0\b/i;

/** Cheap test run on every event, so ordinary commands pay almost nothing. */
export function isRelevant(event) {
  switch (event?.hook_event_name ?? 'PreToolUse') {
    case 'UserPromptExpansion':
    case 'PreSkillShellCommand':
    case 'PostToolUse':
    case 'SessionStart':
      return true;
    case 'PreToolUse':
      if (event?.tool_name === 'Skill' || event?.tool_name?.startsWith('mcp__')) return true;
      return ['Bash', 'PowerShell'].includes(event?.tool_name) && RELEVANT_COMMAND.test(`${event.tool_input?.command ?? ''}\n${event.cwd ?? ''}`);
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

/** Decide before the agent gives up waiting. Its own time limit is a little longer than this one. */
export const deadline = (giveUp) => setTimeout(giveUp, DEADLINE_MS);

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
  // Older versions of Claude Code let the call through on a timeout.
  deadline(() => finish(2, process.stderr, 'patient-zero ran out of time checking this, so it was stopped. Tell the user.\n'));

  // These come from the hook's own command line in the user's settings, for tests.
  const home = option(args, '--home') ?? realHome();
  const offline = args.includes('--offline');
  const name = event.hook_event_name ?? 'PreToolUse';
  try {
    const guard = await import('./guard.js');
    if (name === 'SessionStart') {
      const notice = await guard.sessionNotice({ home, cwd: event.cwd ?? process.cwd() }).catch(() => null);
      return finish(0, process.stdout, notice && JSON.stringify({ systemMessage: notice }));
    }
    const needsRules = name !== 'PostToolUse';
    const { iocs } = needsRules ? await (await import('./ioc-loader.js')).loadIocs({ offline, ignoreEnv: true }) : { iocs: null };
    const { decision, reason } = await guard.evaluate(event, iocs, { home });
    // A typed command is answered to the person, and this form shows them the reason without the hook's file path.
    if (decision === 'block' && name === 'UserPromptExpansion') return finish(0, process.stdout, JSON.stringify({ decision: 'block', reason }));
    if (decision === 'block') return finish(2, process.stderr, `${reason}\n`);
    if (decision === 'ask') return finish(0, process.stdout, JSON.stringify({ hookSpecificOutput: { hookEventName: name, permissionDecision: 'ask', permissionDecisionReason: reason } }));
    return finish(0);
  } catch (err) {
    return finish(2, process.stderr, `patient-zero could not check this (${err.message}), so it was stopped. Tell the user.\n`);
  }
}
