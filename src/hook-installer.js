import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, chmod, unlink } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isMap, isSeq, parse, parseDocument } from 'yaml';
import { execProgram } from './programs.js';

const HUSKY_DIR = '.husky';
const HUSKY_HOOK_PATH = '.husky/pre-commit';
const NATIVE_HOOK_PATH = '.git/hooks/pre-commit';
const LEFTHOOK_FILES = ['lefthook.yml', '.lefthook.yml', 'lefthook.yaml', '.lefthook.yaml'];
const PRE_COMMIT_CONFIG = '.pre-commit-config.yaml';

const PATIENT_ZERO_MARKER_START = '# >>> patient-zero hook (managed by `npx patient-zero install-hook`) >>>';
const PATIENT_ZERO_MARKER_END = '# <<< patient-zero hook <<<';
const ADDED_BY = '# Added by `npx patient-zero install-hook`';
const SHELL_SCRIPT = /^#!\s*(?:\S*\/)?(?:env\s+(?:-S\s+)?)?(?:ba|da|k|z|a)?sh\b/;

/** What the hook runs: this project only, because every commit waits for it. */
export const hookCommand = ({ offline = false } = {}) => `npx --yes patient-zero@latest scan --no-user${offline ? ' --offline' : ''}`;

/** Up to 0.4.1 these were pasted below the file, which could leave it with two `pre-commit` sections. */
const OLD_COMMAND = 'npx patient-zero@latest scan --no-github --ecosystem npm --offline';
const OLD_BLOCKS = [
  `\n${ADDED_BY}\npre-commit:\n  commands:\n    patient-zero:\n      run: ${OLD_COMMAND}\n`,
  `\n${ADDED_BY}\n- repo: local\n  hooks:\n    - id: patient-zero\n      name: patient-zero supply-chain scan\n      language: system\n      entry: ${OLD_COMMAND}\n      pass_filenames: false\n`,
];
const withoutOldBlock = (raw) => OLD_BLOCKS.reduce((text, block) => text.replace(block, ''), raw);

/**
 * Detect which pre-commit ecosystem is in use in `cwd`. Picks the highest-leverage
 * existing system; falls back to a native git hook if none is present.
 *
 * @param {string} cwd
 * @returns {'husky'|'lefthook'|'pre-commit'|'native'}
 */
export function detectHookSystem(cwd) {
  if (existsSync(path.join(cwd, HUSKY_DIR))) return 'husky';
  if (LEFTHOOK_FILES.some((name) => existsSync(path.join(cwd, name)))) return 'lefthook';
  if (existsSync(path.join(cwd, PRE_COMMIT_CONFIG))) return 'pre-commit';
  return 'native';
}

/**
 * Install the patient-zero hook into the detected (or specified) hook system.
 * Idempotent: installing again replaces our own part and nothing else. When it cannot be added
 * without risk to what is there, nothing is changed and the error says what to add by hand.
 *
 * @param {{ cwd?: string, system?: 'husky'|'lefthook'|'pre-commit'|'native', offline?: boolean }} [options]
 *   `offline` leaves out the lookup on OSV.dev, for people who do not want to send package names
 * @returns {Promise<{ system: string, path: string, action: 'created'|'updated', existedAlready: boolean, command: string }>}
 */
export async function installHook(options = {}) {
  const cwd = options.cwd ?? process.cwd();

  if (!existsSync(path.join(cwd, '.git'))) {
    throw new Error('not a git repository — run `git init` first');
  }

  const system = options.system ?? detectHookSystem(cwd);
  const command = hookCommand(options);
  const install = { husky: installHusky, lefthook: installLefthook, 'pre-commit': installPreCommit, native: installNative }[system];
  if (!install) throw new Error(`unknown hook system: ${system}`);
  return { system, ...(await install(cwd, command)), command };
}

/**
 * Remove the patient-zero part from whichever system has it. Leaves
 * other hook content intact.
 *
 * @param {{ cwd?: string }} [options]
 * @returns {Promise<{ removed: string[] }>}
 */
export async function removeHook(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const removed = [];

  for (const p of new Set([HUSKY_HOOK_PATH, NATIVE_HOOK_PATH, (await nativeHook(cwd)).path])) {
    const full = path.resolve(cwd, p);
    if (!existsSync(full)) continue;
    const raw = await readFile(full, 'utf8');
    const rest = withoutScriptBlock(raw);
    if (rest === raw) continue;
    // Nothing but the first line left means the file was ours.
    if (/^(?:#!.*)?\s*$/.test(rest)) {
      await unlink(full);
      removed.push(p);
    } else {
      await writeFile(full, rest, 'utf8');
      removed.push(`${p} (block stripped)`);
    }
  }

  for (const [name, strip] of [...LEFTHOOK_FILES.map((f) => [f, withoutLefthookEntry]), [PRE_COMMIT_CONFIG, withoutPreCommitEntry]]) {
    const full = path.join(cwd, name);
    if (!existsSync(full)) continue;
    const raw = await readFile(full, 'utf8');
    const rest = strip(raw, name);
    if (rest === raw) continue;
    await writeFile(full, rest, 'utf8');
    removed.push(`${name} (entry stripped)`);
  }

  return { removed };
}

/** Nothing was changed: say what to do by hand. */
const byHand = (name, why, lines) => new Error(`${name} ${why}, so it was left as it is. To add patient-zero yourself:\n${lines.map((l) => `  ${l}`).join('\n')}`);

// ---------- shell scripts: husky and plain git ----------

async function installHusky(cwd, command) {
  // Husky 8 starts with a line that runs the whole file a second time, so anything above it runs twice.
  return installScript(cwd, HUSKY_HOOK_PATH, command, (text) => text.search(/\bhusky\.sh\b/));
}

async function installNative(cwd, command) {
  const hook = await nativeHook(cwd);
  if (hook.shared) throw byHand(hook.path, 'is where git looks for the hooks of all your repositories', [command]);
  return installScript(cwd, hook.path, command, () => -1);
}

/** Where git looks for the hook. Not in .git/hooks for a linked worktree, or when core.hooksPath is set. */
async function nativeHook(cwd) {
  try {
    const { stdout } = await execProgram('git', ['rev-parse', '--show-cdup', '--git-common-dir', '--git-path', 'hooks/pre-commit'], { cwd });
    const [up, common, hook] = stdout.split(/\r?\n/);
    if (up !== '' || !hook) return { path: NATIVE_HOOK_PATH };
    const outside = (dir) => path.relative(dir, path.resolve(cwd, hook)).startsWith('..') || path.isAbsolute(path.relative(dir, path.resolve(cwd, hook)));
    return { path: hook, shared: outside(cwd) && outside(path.resolve(cwd, common)) };
  } catch {
    return { path: NATIVE_HOOK_PATH };
  }
}

/** `setupAt` finds something in the last line that has to stay above ours, or -1. */
async function installScript(cwd, rel, command, setupAt) {
  const full = path.resolve(cwd, rel);
  const existed = existsSync(full);
  const raw = existed ? await readFile(full, 'utf8') : '';
  if (raw.includes('\0') || (raw.startsWith('#!') && !SHELL_SCRIPT.test(raw))) throw byHand(rel, 'is not a shell script', [command]);

  let text = withoutScriptBlock(raw);
  if (rel !== HUSKY_HOOK_PATH && !text.startsWith('#!')) text = `#!/bin/sh\n${text}`;
  // First, and with its own exit: at the end, the script would forget that a check before it failed,
  // and a script that ends in `exit 0` would never get there.
  const setup = Math.max(setupAt(text), text.startsWith('#!') ? 0 : -1);
  if (setup !== -1 && !text.includes('\n', setup)) text += '\n';
  // Behind the line feed, because with Windows line endings the line goes on for one more character.
  const at = setup === -1 ? 0 : text.indexOf('\n', setup) + 1;
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, `${text.slice(0, at)}${scriptBlock(command)}\n${text.slice(at)}`, 'utf8');
  await chmod(full, 0o755);
  return { path: rel, action: existed ? 'updated' : 'created', existedAlready: existed };
}

function scriptBlock(command) {
  return [
    PATIENT_ZERO_MARKER_START,
    `${command} || {`,
    '  code=$?',
    '  echo "patient-zero stopped this commit: it found something, or could not finish its check. See above." >&2',
    '  echo "To commit without the check: git commit --no-verify" >&2',
    '  exit $code',
    '}',
    PATIENT_ZERO_MARKER_END,
  ].join('\n');
}

function withoutScriptBlock(text) {
  const start = text.indexOf(PATIENT_ZERO_MARKER_START);
  const end = text.indexOf(PATIENT_ZERO_MARKER_END, start);
  if (start === -1 || end === -1) return text;
  return join(text.slice(0, start), text.slice(end + PATIENT_ZERO_MARKER_END.length).replace(/^\r?\n/, ''));
}

/** At the end of a file, also drops the empty line that was above the part that is gone. */
const join = (before, after) => (after === '' ? before.replace(/\n+$/, '\n') : before + after);

// ---------- lefthook ----------

const lefthookLines = (command) => ['pre-commit:', '  commands:', '    patient-zero:', `      run: ${command}`];

async function installLefthook(cwd, command) {
  const name = LEFTHOOK_FILES.find((f) => existsSync(path.join(cwd, f))) ?? LEFTHOOK_FILES[0];
  return editYaml(cwd, name, lefthookLines(command), (yaml) => {
    const run = yaml.doc.getIn(['pre-commit', 'commands', 'patient-zero', 'run'], true);
    const expected = structuredClone(yaml.data);
    ((expected['pre-commit'] ??= {}).commands ??= {})['patient-zero'] = { ...yaml.data['pre-commit']?.commands?.['patient-zero'], run: command };
    if (run?.range) return [replaceScalar(yaml.raw, run, command), expected];

    // Below the deepest section that is there already.
    const lines = lefthookLines(command);
    let map = yaml.doc.contents;
    let above = null;
    while (lines.length > 2) {
      const pair = isMap(map) ? map.items.find((p) => p.key?.value === lines[0].trim().slice(0, -1)) : null;
      if (!pair) break;
      above = pair;
      map = pair.value;
      lines.shift();
    }
    const shift = lines[0].length - lines[0].trimStart().length;
    const own = lines.map((l) => l.slice(shift));
    if (!above) return [append(yaml.raw, [ADDED_BY, ...own]), expected];
    return [insertBelow(yaml.raw, above.key, isMap(map) ? map.items[0]?.key : null, own), expected];
  });
}

function withoutLefthookEntry(raw, name) {
  const text = withoutOldBlock(raw);
  const at = ['pre-commit', 'commands', 'patient-zero'];
  const doc = readYaml(text, name, 'patient-zero from "commands"');
  if (!doc?.hasIn(at)) return text;
  const expected = doc.toJS();
  // Sections that held nothing else go as well.
  while (at.length > 1 && doc.getIn(at.slice(0, -1)).items.length === 1) at.pop();
  delete at.slice(0, -1).reduce((o, k) => o[k], expected)[at.at(-1)];
  const pair = doc.getIn(at.slice(0, -1), true)?.items ?? doc.contents.items;
  return checked(cutBlock(text, pair.find((p) => p.key?.value === at.at(-1)).key), expected, name, 'patient-zero from "commands"');
}

// ---------- pre-commit (the python tool) ----------

const preCommitLines = (command) => ['- repo: local', '  hooks:', '    - id: patient-zero', '      name: patient-zero supply-chain scan', '      language: system', `      entry: ${command}`, '      pass_filenames: false'];

const ownRepo = (data) => (Array.isArray(data?.repos) ? data.repos : []).findIndex((r) => r?.repo === 'local' && Array.isArray(r.hooks) && r.hooks.some((h) => h?.id === 'patient-zero'));

async function installPreCommit(cwd, command) {
  const lines = preCommitLines(command);
  return editYaml(cwd, PRE_COMMIT_CONFIG, lines, ({ raw, doc, data }) => {
    const expected = structuredClone(data);
    const at = ownRepo(data);
    if (at !== -1) {
      const hook = data.repos[at].hooks.findIndex((h) => h?.id === 'patient-zero');
      expected.repos[at].hooks[hook].entry = command;
      return [replaceScalar(raw, doc.getIn(['repos', at, 'hooks', hook, 'entry'], true), command), expected];
    }
    expected.repos = [parse(lines.join('\n'))[0], ...(data.repos ?? [])];
    const repos = isMap(doc.contents) ? doc.contents.items.find((p) => p.key?.value === 'repos') : null;
    const own = [ADDED_BY, ...lines];
    if (!repos) return [append(raw, ['repos:', ...own]), expected];
    if (isSeq(repos.value) && repos.value.items.length === 0) return [`${raw.slice(0, repos.value.range[0]).trimEnd()}\n${own.join('\n')}${raw.slice(repos.value.range[1])}`, expected];
    return [insertBelow(raw, repos.key, isSeq(repos.value) ? repos.value.items[0] : null, own, { dash: true }), expected];
  });
}

function withoutPreCommitEntry(raw, name) {
  const text = withoutOldBlock(raw);
  const doc = readYaml(text, name, 'the hook with "id: patient-zero"');
  const expected = doc?.toJS();
  const at = ownRepo(expected);
  if (at === -1) return text;
  const hook = expected.repos[at].hooks.findIndex((h) => h?.id === 'patient-zero');
  const alone = expected.repos[at].hooks.length === 1;
  const node = doc.getIn(alone ? ['repos', at] : ['repos', at, 'hooks', hook], true);
  if (alone) expected.repos.splice(at, 1);
  else expected.repos[at].hooks.splice(hook, 1);
  let next = cutBlock(text, node);
  // An empty list has to be written as one.
  if (expected.repos.length === 0) next = next.replace(/^repos:[ \t]*$/m, 'repos: []');
  return checked(next, expected, name, 'the hook with "id: patient-zero"');
}

// ---------- editing YAML in place ----------

/**
 * Changes a file as text, so that comments and layout stay as they are, and reads the result back:
 * unless it says what it said before plus our part, nothing is saved.
 *
 * @param {(yaml: { raw: string, doc: Object, data: Object }) => [string, Object]} change gives the new text and what it has to mean
 */
async function editYaml(cwd, name, lines, change) {
  const full = path.join(cwd, name);
  const existed = existsSync(full);
  const original = existed ? await readFile(full, 'utf8') : '';
  const raw = withoutOldBlock(original);
  const doc = parseDocument(raw);
  if (doc.errors.length > 0) throw byHand(name, 'is not valid YAML', lines);
  let next;
  try {
    const [text, expected] = change({ raw, doc, data: doc.toJS() ?? {} });
    if (isDeepStrictEqual(parse(text), expected)) next = text;
  } catch {
    // Handled below: whatever the reason, there is no safe way to write it.
  }
  if (next === undefined) throw byHand(name, 'is written in a way that patient-zero cannot add to', lines);
  if (next !== original) await writeFile(full, next, 'utf8');
  return { path: name, action: existed ? 'updated' : 'created', existedAlready: original.includes('patient-zero') };
}

const notRemoved = (name, why, what) => new Error(`${name} ${why}, so it was left as it is. To finish, delete ${what} yourself`);

/** Null for a file that cannot be read and does not mention us either. */
function readYaml(text, name, what) {
  const doc = parseDocument(text);
  if (doc.errors.length === 0) return doc;
  if (text.includes('patient-zero')) throw notRemoved(name, 'is not valid YAML', what);
  return null;
}

function checked(text, expected, name, what) {
  let data;
  try {
    data = parse(text) ?? {};
  } catch {
    data = undefined;
  }
  if (!isDeepStrictEqual(data, expected)) throw notRemoved(name, 'is written in a way that patient-zero cannot change safely', what);
  return text;
}

const lineStart = (raw, offset) => raw.lastIndexOf('\n', offset - 1) + 1;
const indentAt = (raw, offset) => /^[ \t]*/.exec(raw.slice(lineStart(raw, offset)))[0];

/** Right below the line of `key`, indented like `first`, the first thing that is there now. */
function insertBelow(raw, key, first, lines, { dash = false } = {}) {
  const end = raw.indexOf('\n', key.range[1]);
  const indent = first?.range ? indentAt(raw, first.range[0]) : `${indentAt(raw, key.range[0])}${dash ? '' : '  '}`;
  const own = lines.map((l) => `${indent}${l}\n`).join('');
  return end === -1 ? `${raw}\n${own}` : raw.slice(0, end + 1) + own + raw.slice(end + 1);
}

const append = (raw, lines) => `${raw}${raw === '' ? '' : raw.endsWith('\n') ? '\n' : '\n\n'}${lines.join('\n')}\n`;

const replaceScalar = (raw, node, text) => raw.slice(0, node.range[0]) + text + raw.slice(node.range[1]);

/** Cuts out the line where a node starts, those below that belong to it, and our own comment above. */
function cutBlock(raw, node) {
  let start = lineStart(raw, node.range[0]);
  const indent = indentAt(raw, start).length;
  const lines = raw.slice(start).split('\n');
  let count = 1;
  while (count < lines.length && /^\s*\S/.test(lines[count]) && indentAt(lines[count], 0).length > indent) count += 1;
  const after = lines.slice(count).join('\n');
  const above = lineStart(raw, start - 1);
  if (start > 0 && raw.slice(above, start).trim() === ADDED_BY) start = above;
  return join(raw.slice(0, start), after);
}
