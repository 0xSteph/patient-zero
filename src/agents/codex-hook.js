import path from 'node:path';
import { deadline, option, realHome } from '../guard-run.js';

/** The hook process for Codex. Everything heavy is loaded only when an event needs it. */

const RELEVANT_COMMAND = /skill|plugin|\bmcp\b|claw(?:d)?hub|patient-zero|\bp0\b/i;

/** Cheap test run on every event, so ordinary commands pay almost nothing. */
export function isRelevant({ hook_event_name: name, tool_name: tool = '', tool_input: input, prompt, cwd }) {
  if (name === 'SessionStart') return true;
  if (name === 'UserPromptSubmit') return /[$@]/.test(prompt ?? '');
  if (/^mcp__|_mcp_resource|^skills/.test(tool)) return true;
  if (tool !== 'Bash' && tool !== 'apply_patch') return false;
  // A command in a shape this does not know has to be looked at, not waved through.
  return typeof input?.command !== 'string' || RELEVANT_COMMAND.test(`${input.command}\n${cwd ?? ''}`) || /hooks/i.test(input.command);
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
    if (!['PreToolUse', 'UserPromptSubmit', 'SessionStart'].includes(event.hook_event_name)) throw new Error('unknown event');
  } catch {
    // Codex never sends this, so something changed. Its hooks.json entry says to block when a hook fails.
    return finish(2, process.stderr, 'patient-zero could not read what Codex sent, so this was stopped. Tell the user to update patient-zero.\n');
  }
  if (!isRelevant(event)) return finish(0);

  const name = event.hook_event_name;
  deadline(() => reply(stopped(name, 'patient-zero ran out of time checking this, so it was stopped. Tell the user.')));

  // These come from the hook's own command line, which the user trusted in Codex. The environment does not count.
  const home = option(args, '--home') ?? realHome();
  const codexHome = option(args, '--codex-home') ?? path.join(home, '.codex');
  try {
    const codex = await import('./codex.js');
    if (name === 'SessionStart') {
      const notice = await codex.sessionNotice({ home, codexHome, cwd: event.cwd }).catch(() => null);
      return notice ? reply({ systemMessage: notice }) : finish(0);
    }
    const { iocs } = await (await import('../ioc-loader.js')).loadIocs({ offline: args.includes('--offline'), ignoreEnv: true });
    const { decision, reason } = await codex.evaluate(event, iocs, { home, codexHome });
    return decision === 'allow' ? finish(0) : reply(stopped(name, reason));
  } catch (err) {
    // At session start there is nothing to stop.
    if (name === 'SessionStart') return finish(0);
    return reply(stopped(name, `patient-zero could not check this (${err.message}), so it was stopped. Tell the user.`));
  }
}
