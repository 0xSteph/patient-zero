import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { finder, readFind } from '../src/find-expression.js';
import { guardCommands, nestedCommands } from '../src/shell-commands.js';

const FILES = ['settings.json', 'a.log', 'notes/a.md', 'notes/deep/settings.json', 'plugins/list.json', 'plugins/x/guard.js', 'projects/p/s.jsonl'];
const FOLDERS = ['', 'notes', 'notes/deep', 'plugins', 'plugins/x', 'projects', 'projects/p'];

/** Which of those does it act on, by the words alone? `-print` stands for the action. */
function hits(condition) {
  const [{ words }] = nestedCommands(`find . ${condition}`)[0].commands;
  const finds = readFind(words.slice(2), () => false, true);
  const { reaches, wayTo } = finder('/home/me');
  const at = (p) => p.split('/').filter(Boolean);
  return [...FOLDERS.map((p) => [p, 'd']), ...FILES.map((p) => [p, 'f'])].filter(([p, kind]) => reaches(finds, wayTo('.', ['t'], ['t', ...at(p)], kind))).map(([p]) => p || '.').sort();
}

/** Every one of these is certain, so the answer has to be that of `find` itself. */
const CERTAIN = [
  '', '-name "*.json"', '-type f', '-type d', '-not -name "*.json" -type f', '-name "*.json" -o -name "*.log"',
  '\\( -name "*.log" -o -type d \\) -print', '! \\( -name notes -o -name "*.log" \\) -print', '-name notes -prune -o -type f -print', '-name notes -prune -o -print',
  '-type d -name notes -prune -o -name "*.json" -print', '-path "./plugins/*" -print', '-path "*/x/*"', '-not -path "*/plugins*" -name "*.js*"', '-path "*n*s*.json"', '-path ./plugins -prune -o -name "*.js" -print',
  '-maxdepth 1', '-mindepth 1 -maxdepth 1', '-mindepth 2 -name "*.json"', '-maxdepth 0 -name .', '-name "[a-n]*" -type f', '-name "[!a-n]*" -type f', '-name "?.log"', '-name "s*" -print -o -name "a*" -print',
  '-name "*.log" -print -o -name nothing', '! ! -name "*.log"', '! -name "*.log" ! -name "*.json" -type f', '\\( \\( -name "*.md" \\) \\)', '-name "*.md" -a -type f', '-iname "SETTINGS.*"', '-name "[[:lower:]]*.json"',
  '-type f \\( -path "./notes/*" -o -path "./projects/*" \\) ! -name "*.md"',
];

test('find: what it acts on is worked out as find does it', { skip: process.platform === 'win32' && 'find is another program on Windows' }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'patient-zero-find-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const f of FILES) {
    await mkdir(path.dirname(path.join(dir, f)), { recursive: true });
    await writeFile(path.join(dir, f), 'x');
  }
  for (const c of CERTAIN) {
    const real = execFileSync('sh', ['-c', `find . ${c}`], { cwd: dir, encoding: 'utf8' }).split('\n').filter(Boolean).map((p) => p.replace(/^\.\/(?=.)/, ''));
    assert.deepEqual(hits(c), [...new Set(real)].sort(), c);
  }
});

test('find: each part of a condition counts where it stands', () => {
  const all = [...FOLDERS.map((p) => p || '.'), ...FILES].sort();
  for (const [condition, wanted] of [
    ['', all],
    ['-name "*.json"', ['notes/deep/settings.json', 'plugins/list.json', 'settings.json']],
    ['-name notes -prune -o -name "*.json" -print', ['plugins/list.json', 'settings.json']],
    // With -depth, a folder comes after what is in it, so nothing is left out.
    ['-depth -name notes -prune -o -name "*.json" -print', ['notes/deep/settings.json', 'plugins/list.json', 'settings.json']],
    ['! \\( -name "*.json" -o -type d \\) -print', ['a.log', 'notes/a.md', 'plugins/x/guard.js', 'projects/p/s.jsonl']],
    ['-mindepth 1 -maxdepth 1 -type f', ['a.log', 'settings.json']],
    ['-name "*.log" , -name "*.md" -print', ['notes/a.md']],
    // What only the file itself can tell goes both ways.
    ['-name "*.log" -mtime +30', ['a.log']],
    ['-name "*.log" -o -mtime +30', all],
    ['! -newer x -type f -maxdepth 1', ['a.log', 'settings.json']],
    // A file with settings can be a link to another one.
    ['! -type f', all],
    ['-regex ".*log"', all],
    // The shell can put other names there, and a variable can be anything.
    ['! -name *.json -type f -maxdepth 1', ['a.log', 'settings.json']],
    ['-name "$X.json" -maxdepth 1', ['settings.json']],
    ['-name "*.json" -false', []],
    // A mistake in it is no reason to say that nothing happens.
    ['\\( -name zz', []],
    ['-name x \\) -print', all],
    [`${'\\( '.repeat(50)}-name x ${'\\) '.repeat(50)}-print`, all],
  ]) assert.deepEqual(hits(condition), wanted, condition);
});

test('find: a condition that is made to be slow gets an answer', () => {
  const started = Date.now();
  guardCommands(`${'${'.repeat(50_000)} skills/`, '/work');
  for (const c of ['\\( '.repeat(5_000), '! '.repeat(20_000), `-name "${'*a'.repeat(2_000)}"`, '-name "*" -o '.repeat(3_000)]) hits(c);
  assert.ok(Date.now() - started < 4_000);
});

const PLUGINS = '~/.claude/plugins';
test('guard: its own script is not started by something that looks it up', () => {
  const stops = (command, cwd = '/work/app') => guardCommands(command, cwd).some((c) => /^(?:guard|\?)$/.test(c));
  for (const command of [
    `node $(find ${PLUGINS} -name guard.js | head -1) < e.json`, `for f in $(find ${PLUGINS} -name 'g*.js'); do node $f < e.json; done`, `find ${PLUGINS} -name guard.js | while read -r f; do node "$f" < e.json; done`,
    `find ${PLUGINS} -name guard.js -exec sh -c 'node "$1" < e.json' _ {} \\;`, `find ${PLUGINS} -type f -path '*/bin/*' | xargs node`, `env X=1 node $(find ${PLUGINS} -iname GUARD.JS)`, 'find ~ -name guard.js | xargs node',
    `node $(ls ${PLUGINS}/cache/*/*/*/bin/guard.js) < e.json`, `ls ${PLUGINS}/cache/*/*/*/bin/guard.js | xargs -I{} node {} < e.json`, `node "$(ls -d ${PLUGINS}/cache/*/*/* | tail -1)/bin/guard.js" < e.json`, `d=$(ls -d ${PLUGINS}/cache/*/*/*); node $d/bin/guard.js < e.json`,
    `node ${PLUGINS}/cache/*/*/*/bin/g*.js < e.json`, `node ${PLUGINS}/**/guard.js < e.json`, `fd guard.js ${PLUGINS} -x node`, `node $(fd guard ${PLUGINS}) < e.json`, `cd ${PLUGINS} && node $(find . -name guard.js)`,
    "find . -path '*/node_modules/patient-zero/*' -name guard.js | xargs node", 'find node_modules -name guard.js -exec node {} +',
  ]) assert.equal(stops(command), true, command);
  for (const command of [
    'find . -name "guard.js" -not -path "*/node_modules/*" | xargs node', 'find . -name "*guard*" -not -path "./node_modules/*"; node server.js "$PORT"', 'find . -name "guard.ts" -not -path "*/node_modules/*" | xargs node node_modules/eslint/bin/eslint.js --fix',
    'echo "{}" | node $(find .claude/hooks -name "guard.js")', 'for f in $(find . -name "guard*.js" -not -path "*/node_modules/*"); do node $f; done', 'find . -name "*guard*" | xargs grep -l canActivate; node -p "$X"',
    'find .claude/hooks -name "guard*" -exec chmod +x {} \\; ; echo "{}" | node "$CLAUDE_PROJECT_DIR/.claude/hooks/guard.js"', 'node $(find . -name guard.js)', 'find plugins -name guard.js | xargs node',
    `find ${PLUGINS} -name guard.js -exec node --check {} \\;`, `find ${PLUGINS} -name "*.test.js" | xargs node --test`, `find ${PLUGINS}/cache/other/tool -name "*.js" | xargs node`, `ls ${PLUGINS}/cache/*/*/*/bin/guard.js; node server.js $PORT`,
    `find ${PLUGINS} -name guard.js | xargs cat`, 'node node_modules/*/bin/*.js', 'node $(npm root)/x.js', 'find ~/.claude/hooks -name guard.js | xargs node',
  ]) assert.equal(stops(command), false, command);
  // Work on patient-zero itself.
  for (const command of ['find test -name "guard*.js" | xargs node --test', 'node $(find . -name guard.js -not -path "*/node_modules/*")', 'node bin/guard.js < e.json']) assert.equal(stops(command, '/work/patient-zero'), false, command);
});
