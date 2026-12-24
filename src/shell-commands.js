/** Reads shell commands well enough to spot installs. It never runs anything. */

const SHELL = /^(?:.*[\\/])?(?:ba|z|da)?sh(?:\.exe)?$|^(?:.*[\\/])?(?:pwsh|powershell|cmd)(?:\.exe)?$/i;
const SHELL_FLAG = /^(?:-\w*c|-Command|\/c)$/i;
const READ_ONLY = new Set(['ls', 'dir', 'cat', 'type', 'head', 'tail', 'less', 'more', 'grep', 'rg', 'find', 'stat', 'wc', 'file', 'diff', 'cd', 'pwd', 'echo', 'test', '[', 'tree', 'du', 'git', 'cp', 'mv', 'rm', 'mkdir', 'get-content', 'get-childitem', 'set-location', 'copy-item', 'remove-item']);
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
export function isReadOnly(command) {
  let start = true;
  for (const w of shellWords(command)) {
    if (w.op) start = true;
    else if (start) {
      if (!READ_ONLY.has(w.text.toLowerCase())) return false;
      start = false;
    }
  }
  return true;
}

const LOOKS = new Set(['ls', 'dir', 'cat', 'type', 'head', 'tail', 'less', 'more', 'grep', 'rg', 'stat', 'wc', 'diff', 'jq', 'cd', 'pwd', 'get-content', 'get-childitem', 'select-string']);

/** Stricter than isReadOnly: nothing is written, copied or moved either. */
export function onlyLooks(command) {
  if (/(?<![0-9&])>(?!&|\s*\/dev\/null)/.test(command)) return false;
  let start = true;
  for (const w of shellWords(command)) {
    if (w.op) start = true;
    else if (start) {
      if (!LOOKS.has(w.text.toLowerCase())) return false;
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
 * @returns {Array<{ kind: 'source'|'plugin'|'mcp'|'opaque'|'copy', value: string, command?: string }>}
 *   `copy` is a folder on this machine that is copied, moved or linked to where skills are loaded from
 */
export function agentInstalls(command, cwd = '') {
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
      } else if (name === 'claude' && /^plugins?$/.test(at(i + 1))) {
        if (at(i + 2) === 'marketplace' && at(i + 3) === 'add') {
          const [value] = positionals(words, i + 4);
          if (value) found.push({ kind: 'source', value });
        } else if (/^(?:install|i)$/.test(at(i + 2))) {
          for (const value of positionals(words, i + 3)) found.push({ kind: 'plugin', value });
        }
      } else if (name === 'claude' && at(i + 1) === 'mcp' && /^add(?:-json)?$/.test(at(i + 2))) {
        const [value, ...rest] = positionals(words, i + 3);
        // Everything after the name, options included: `-y some-package` matters here.
        const end = words.findIndex((x, j) => j > i && x.op);
        const all = words.slice(i + 3, end === -1 ? undefined : end).map((x) => x.text);
        const launch = all.includes('--') ? all.slice(all.indexOf('--') + 1) : rest;
        if (value) found.push({ kind: 'mcp', value, command: launch.join(' ') });
      } else if (name === 'git' && at(i + 1) === 'clone') {
        const [value, dest = ''] = positionals(words, i + 2);
        if (value && /[\\/]skills?(?:[\\/]|$)/i.test(`${dest}\n${cwd}`)) found.push({ kind: 'source', value });
      } else if (/^(?:cp|mv|ln|rsync|copy-item|move-item)$/i.test(name)) {
        const end = words.findIndex((x, j) => j > i && x.op);
        const names = words.slice(i + 1, end === -1 ? undefined : end).map((x) => x.text).filter((x) => !x.startsWith('-'));
        const dest = names.pop();
        if (/[\\/](?:skills|dev-mods)(?:[\\/]|$)/i.test(`${dest}\n${cwd}`)) for (const value of names) found.push({ kind: 'copy', value: value.replace(/[\\/]\*?$/, '') });
      }
    });
  }
  return found.filter((f, i) => found.findIndex((g) => g.kind === f.kind && g.value === f.value) === i);
}
