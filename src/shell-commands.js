/** Reads shell commands well enough to spot installs. It never runs anything. */

const SHELL = /^(?:.*[\\/])?(?:ba|z|da)?sh(?:\.exe)?$|^(?:.*[\\/])?(?:pwsh|powershell|cmd)(?:\.exe)?$/i;
const SHELL_FLAG = /^(?:-\w*c|-Command|\/c)$/i;
const READ_ONLY = new Set(['ls', 'dir', 'cat', 'type', 'head', 'tail', 'less', 'more', 'grep', 'rg', 'find', 'stat', 'wc', 'file', 'diff', 'cd', 'pwd', 'echo', 'test', '[', 'tree', 'du', 'git', 'cp', 'mv', 'rm', 'mkdir', 'get-content', 'get-childitem', 'set-location', 'copy-item', 'remove-item']);
/** The ones above that show what is inside a file. */
const SHOWS_CONTENTS = new Set(['cat', 'type', 'head', 'tail', 'less', 'more', 'grep', 'rg', 'diff', 'get-content']);
const CODEX_VALUE_FLAGS = /^(?:-c|--config|-p|--profile|-C|--cd|-m|--model|--enable|--disable)$/;
const VALUE_FLAGS = /^(?:-a|--agent|-s|--skill|--scope|--pin|--dir|-d|-t|--transport|-e|--env|-H|--header|--ref|-b|--branch|--depth)$/;

/** Split into words, honouring quotes. Shell operators become separate words. */
export function shellWords(command) {
  const words = [];
  for (const m of command.replace(/\\\r?\n/g, ' ').matchAll(/(&&|\|\||[;|&\n()`])|((?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s;|&()`"'\\])+)/g)) {
    words.push(m[1] ? { op: m[1] } : { text: m[2].replace(/"((?:\\.|[^"\\])*)"|'([^']*)'|\\(.)/g, (_, d, s, e) => d ?? s ?? e) });
  }
  return words;
}

/** The command plus anything it hands to another shell, such as `bash -c "..."`. */
export function nestedCommands(command, level = 0) {
  const out = [command];
  if (level >= 3) return out;
  const words = shellWords(command);
  words.forEach((w, i) => {
    if (w.text === undefined) return;
    if (w.text === 'eval' && words[i + 1]?.text) out.push(...nestedCommands(words[i + 1].text, level + 1));
    if (!SHELL.test(w.text)) return;
    for (let j = i + 1; words[j]?.text !== undefined; j += 1) {
      if (!SHELL_FLAG.test(words[j].text)) continue;
      if (words[j + 1]?.text) out.push(...nestedCommands(words[j + 1].text, level + 1));
      break;
    }
  });
  return out;
}

/** True when every part of the command only looks at files or moves them, and runs nothing. */
export const isReadOnly = (command) => everyProgram(command, (name) => READ_ONLY.has(name));

/** Narrower: file names may be shown, but nothing puts a file's contents in front of the agent. */
export const onlyLists = (command) => !/\$\(|[`<]|\s-(?:exec|ok)/.test(command) && everyProgram(command, (name) => READ_ONLY.has(name) && !SHOWS_CONTENTS.has(name));

function everyProgram(command, allowed) {
  let start = true;
  for (const w of shellWords(command)) {
    if (w.op) start = true;
    else if (start) {
      if (!allowed(w.text.toLowerCase())) return false;
      start = false;
    }
  }
  return true;
}

/** Arguments after position `at`, without options, up to the next shell operator. */
function positionals(words, at) {
  const out = [];
  for (; words[at]?.text !== undefined; at += 1) {
    const word = words[at].text;
    if (word === '--') continue;
    if (VALUE_FLAGS.test(word)) at += 1;
    else if (!word.startsWith('-')) out.push(word);
  }
  return out;
}

/** Sources named in `skills add|install|use <source>` commands, whatever runner starts them. */
export function skillInstallSources(command) {
  const words = shellWords(command);
  const sources = [];
  words.forEach((w, i) => {
    // `skills`, `skills@latest`, `/usr/bin/skills`, `add-skill`, `openskills`
    const m = /^(?:.*\/)?(skills|openskills|add-skill)(?:@[\w.^~-]+)?$/.exec(w.text ?? '');
    if (!m || words[i - 1]?.text === 'gh') return;
    let at = i + 1;
    if (m[1] !== 'add-skill') {
      while (words[at]?.text?.startsWith('-')) at += 1;
      if (!/^(?:add|a|install|i|use)$/.test(words[at]?.text ?? '')) return;
      at += 1;
    }
    for (; words[at]?.text !== undefined; at += 1) {
      const word = words[at].text;
      if (/^(?:-s|--skill|-a|--agent)$/.test(word)) {
        while (words[at + 1]?.text !== undefined && !words[at + 1].text.startsWith('-')) at += 1;
      } else if (!word.startsWith('-')) {
        sources.push(word);
      }
    }
  });
  return sources;
}

/**
 * Everything a command would install into an AI agent.
 * @param {string[]} [clis] agents whose own command line counts: `claude`, `codex`
 * @returns {Array<{ kind: 'source'|'plugin'|'mcp'|'opaque', value: string, command?: string, cli?: string }>}
 */
export function agentInstalls(command, cwd = '', clis = ['claude']) {
  const found = [];
  for (const part of nestedCommands(command)) {
    for (const value of skillInstallSources(part)) found.push({ kind: 'source', value });
    const words = shellWords(part);
    const at = (i) => words[i]?.text ?? '';
    words.forEach((w, i) => {
      if (w.text === undefined) return;
      const name = w.text.replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd)$/i, '').replace(/@[\w.^~-]+$/, '');
      if (name === 'gh' && /^skills?$/.test(at(i + 1)) && /^(?:install|add)$/.test(at(i + 2))) {
        const [value] = positionals(words, i + 3);
        if (value) found.push({ kind: 'source', value });
      } else if (/^claw(?:d)?hub$/.test(name) && /^(?:install|add)$/.test(at(i + 1))) {
        for (const value of positionals(words, i + 2)) found.push({ kind: 'opaque', value });
      } else if (clis.includes(name)) {
        found.push(...cliInstalls(words, i, name));
      } else if (name === 'install-skill-from-github.py' && clis.includes('codex')) {
        found.push(...skillInstaller(words, i + 1));
      } else if (name === 'git' && at(i + 1) === 'clone') {
        const [value, dest = ''] = positionals(words, i + 2);
        if (value && /[\\/]skills?(?:[\\/]|$)/i.test(`${dest}\n${cwd}`)) found.push({ kind: 'source', value });
      }
    });
  }
  return found.filter((f, i) => found.findIndex((g) => g.kind === f.kind && g.value === f.value) === i);
}

/** `claude` or `codex` at position `i`, adding a plugin, a marketplace or an MCP server to itself. */
function cliInstalls(words, i, cli) {
  const at = (n) => words[n]?.text ?? '';
  let sub = i + 1;
  // Codex takes its global options before the subcommand.
  if (cli === 'codex') while (at(sub).startsWith('-')) sub += CODEX_VALUE_FLAGS.test(at(sub)) ? 2 : 1;
  if (/^plugins?$/.test(at(sub))) {
    if (at(sub + 1) === 'marketplace' && at(sub + 2) === 'add') {
      const [value] = positionals(words, sub + 3);
      return value ? [{ kind: 'source', value }] : [];
    }
    if (cli === 'codex' && at(sub + 1) === 'add') {
      const marketplace = flagValues(words, sub + 2, /^(?:-m|--marketplace)$/)[0];
      const [value] = positionals(words, sub + 2).filter((v) => v !== marketplace);
      return value ? [{ kind: 'plugin', value: marketplace && !value.includes('@') ? `${value}@${marketplace}` : value, cli }] : [];
    }
    if (cli === 'claude' && /^(?:install|i)$/.test(at(sub + 1))) return positionals(words, sub + 2).map((value) => ({ kind: 'plugin', value, cli }));
  } else if (at(sub) === 'mcp' && /^add(?:-json)?$/.test(at(sub + 1))) {
    const [value, ...rest] = positionals(words, sub + 2);
    // Everything after the name, options included: `-y some-package` matters here.
    const end = words.findIndex((x, j) => j > i && x.op);
    const all = words.slice(sub + 2, end === -1 ? undefined : end).map((x) => x.text);
    const launch = all.includes('--') ? all.slice(all.indexOf('--') + 1) : rest;
    if (value) return [{ kind: 'mcp', value, command: launch.join(' '), cli }];
  }
  return [];
}

/**
 * The script behind Codex's own $skill-installer. It takes the source as an option, not an argument:
 * https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/skills/src/assets/samples/skill-installer/scripts/install-skill-from-github.py
 */
function skillInstaller(words, at) {
  const urls = flagValues(words, at, /^--url$/);
  const [ref] = flagValues(words, at, /^--ref$/);
  const repos = flagValues(words, at, /^--repo$/).map((repo) => (ref ? `${repo}#${ref}` : repo));
  const sources = [...urls, ...repos].map((value) => ({ kind: 'source', value }));
  return sources.length > 0 ? sources : [{ kind: 'opaque', value: 'install-skill-from-github.py' }];
}

/** Values given to an option, as `--name value` or `--name=value`. */
function flagValues(words, at, flag) {
  const out = [];
  for (; words[at]?.text !== undefined; at += 1) {
    const [, name, value] = /^([^=]*)(?:=([\s\S]*))?$/.exec(words[at].text);
    if (!flag.test(name)) continue;
    if (value !== undefined) out.push(value);
    else if (words[at + 1]?.text) out.push(words[at + 1].text);
  }
  return out;
}
