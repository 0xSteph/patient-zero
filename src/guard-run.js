import { homedir, userInfo } from 'node:os';
import path from 'node:path';

/**
 * Entry point for the Claude Code hooks. Everything heavy is loaded only when an event needs it,
 * because this starts before every shell command.
 */

const DEADLINE_MS = 150_000;
const RELEVANT_COMMAND = /skill|plugin|dev-mods|\bmcp\b|claw(?:d)?hub|patient-zero|\bp0\b|managed-settings|disableAllHooks/i;
/**
 * Only looked for in the command, since a worktree can lie below .claude. The last part is a pattern such as
 * `.pat*` or `.cl*` that can stand for the folder of the approvals or the settings.
 */
const RELEVANT_HERE = /\.(?:claude|agents)(?![\w-])|CLAUDE_CONFIG_DIR|approvals\.json|(?:^|[\s\\/"'=:])\.(?:p?a?t?i?e?n?t?-?z?e?r?|c?l?a?u?d?)[*?[{]/i;

/** Copies, unpacks or deletes something, for example all of the home folder or into this one. `.claude` can be in it. */
const MOVES = /\b(?:cp|mv|ln|rm|rsync|scp|ditto|install|tar|bsdtar|unzip|7za?|clone|degit|tiged|copy|xcopy|robocopy|move|del|erase|rd|rmdir|ri|(?:copy|move|remove)-item|expand-archive|delete)\b/i;
const HOME_ITSELF = /(?:^|[\s"'=])(?:~|\$(?:env:)?\{?(?:HOME|USERPROFILE)\}?|%USERPROFILE%|(?:\/home|\/Users|(?:\/[a-z]|[a-z]:)[\\/]Users)[\\/][^\s\\/"';&|]+|\/root)["']?[\\/]?[.*]?["']?(?=$|[\s;&|)])/im;
/** `cp -r x/. .`, also with an option or `2>/dev/null` behind it. */
const TO_HERE = /\s["']?(?:\.\.?|\$\{?PWD\}?|\$\(pwd\)|`pwd`)["']?[\\/]?["']?[ \t]{0,9}(?:$|[\n;&|)]|[ \t]-|\d?>)/;
/** `claude -p "/deploy"` */
const CLAUDE = /\bclaude(?:-code)?(?:@[\w.-]+|\.exe|\.cmd)?["']?\s/i;
const PRINTS = /\s(?:-[a-z]*p[a-z]*|--print)(?=[\s=]|$)/;
const TYPED = /(?:^|["'\s=])\/[a-z]/i;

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
      return ['Bash', 'PowerShell', 'Monitor'].includes(event?.tool_name) && isRelevantCommand(String(event.tool_input?.command ?? ''), String(event.cwd ?? ''));
    default:
      return false;
  }
}

function isRelevantCommand(command, cwd) {
  // A shell reads `.cl"au"de` and `.cl\aude` as `.claude`.
  const plain = command.replace(/\\\r?\n|["'`\\]/g, '');
  if (RELEVANT_COMMAND.test(cwd) || [command, plain].some((text) => RELEVANT_COMMAND.test(text) || RELEVANT_HERE.test(text))) return true;
  // In the folder of the settings nothing has to name it.
  if (/[\\/]\.claude[\\/]?$/i.test(cwd) || (/[\\/]\.claude[\\/]/i.test(cwd) && /settings/i.test(command))) return true;
  if (MOVES.test(command) && (HOME_ITSELF.test(command) || TO_HERE.test(command))) return true;
  return CLAUDE.test(command) && PRINTS.test(command) && TYPED.test(command);
}

/** The account's real home folder. HOME can be changed by a project's settings; this cannot. */
export function realHome() {
  try {
    return userInfo().homedir || homedir();
  } catch {
    return homedir();
  }
}

/** Claude Code hook contract: exit 2 blocks and shows stderr; JSON on stdout with exit 0 can ask. */
export async function runGuard(args = []) {
  let event;
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    process.exit(0); // not a hook call
  }
  if (!isRelevant(event)) process.exit(0);

  const finish = (code, stream, text) => (text ? stream.write(text, () => process.exit(code)) : process.exit(code));
  // Decide before Claude Code gives up waiting: older versions let the call through on a timeout.
  const deadline = Date.now() + DEADLINE_MS;
  setTimeout(() => finish(2, process.stderr, 'patient-zero ran out of time checking this, so it was stopped. Tell the user.\n'), DEADLINE_MS);

  // These come from the hook's own command line in the user's settings, for tests.
  const home = args.includes('--home') ? args[args.indexOf('--home') + 1] : realHome();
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
