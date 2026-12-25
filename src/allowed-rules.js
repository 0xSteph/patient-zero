/**
 * What `allowed-tools` in a header and `permissions.allow` in the settings let the agent do without asking.
 * Every rule is shown as it is written, so nobody has to keep a list of what is dangerous. The list here only
 * decides which rules also get the plain words "any shell command".
 */

const ANY_COMMAND = 'any shell command';
const EVERYTHING = `every tool, and with it ${ANY_COMMAND}`;
/** A name, and what is between its brackets. One that is never closed runs to the end. */
const RULE = /[^\s,()]+(?:\([^()]*(?:\([^()]*\)[^()]*)*\)|\([\s\S]*)?/g;
const SHELL_RULE = /^(?:Bash|PowerShell|Monitor)(?:\(([\s\S]*?)\)?)?$/;
/** Shells, interpreters and programs that start the one they are given. */
const STARTS_ANYTHING = /^(?:(?:ba|z|da|k|fi)?sh|pwsh|powershell|cmd|iex|Invoke-Expression|node|nodejs|deno|bun|tsx|ts-node|python[\d.]*|py|perl|ruby|php|lua|osascript|env|xargs|sudo|doas|nohup|timeout|time|nice|exec|eval|command|npx|pnpx|bunx|uvx|uv|pipx)(?:\.exe)?$/i;
/** Words that can follow such a program and leave open what it starts. */
const STILL_OPEN = /^(?:\w+=.*|-(?:[a-z]{0,2}[ceilmpsuy]|Command|NoProfile)|--(?:yes|eval|print|login)|\d+[smh]?|run|tool|\/c)$/i;
/** These only check how a file is written. */
const LOOKS_ONLY = /^(?:\S*[\\/])?(?:php -l|(?:node|ruby|perl) -c)\s/;

/** @param {unknown} value a text such as `Read, Bash(git *)`, or a list */
export function allowedRules(value) {
  const rules = [value].flat().filter((v) => typeof v === 'string').flatMap((text) => text.match(RULE) ?? []);
  const out = new Set();
  for (const rule of rules) {
    const command = SHELL_RULE.exec(rule);
    const isWhole = command && /^(?::?\*)?$/.test((command[1] ?? '').trim());
    if (rule === '*') out.add(EVERYTHING);
    else if (command && (isWhole || isOpen(command[1]))) out.add(ANY_COMMAND);
    if (rule !== '*' && !isWhole) out.add(rule);
  }
  return [...out];
}

/** Can this pattern stand for any command? `python3 *` can, and `python3 fill.py *` cannot. */
function isOpen(pattern) {
  const plain = pattern.replace(/:\*$/, ' *').replace(/["']/g, '').trim();
  if (LOOKS_ONLY.test(plain)) return false;
  for (const word of plain.split(/\s+/)) {
    const name = word.replace(/^.*[\\/]/, '');
    const start = /^(.*?)=?\*$/.exec(name)?.[1];
    if (word.startsWith('*') || STARTS_ANYTHING.test(start) || STILL_OPEN.test(start)) return true;
    if (!STARTS_ANYTHING.test(name) && !STILL_OPEN.test(word)) return false;
  }
  return false;
}

function strength(rule) {
  if (/^(?:any|every)/.test(rule)) return 4;
  const command = SHELL_RULE.exec(rule)?.[1];
  if (command === undefined) return 0;
  return isOpen(command) ? 3 : command.includes('*') ? 2 : 1;
}
/** A line has room for a few. What allows most comes first. */
export const strongestFirst = (rules) => [...rules].sort((a, b) => strength(b) - strength(a));
