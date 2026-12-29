import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { finder, readFind } from '../src/find-expression.js';
import { guardCommands, nestedCommands } from '../src/shell-commands.js';
import { fromPowerShell } from '../src/shell-syntax.js';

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
  // Many loops, and many stars for `fd`
  guardCommands(Array.from({ length: 60 }, (_, i) => `cd packages/p${i}; for f in $(find test -name '*.js'); do node "$f"; done; cd ../..`).join('\n'), '/work');
  guardCommands(`fd '${'.*'.repeat(45)}!' ~/.claude -x node`, '/work');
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
    // What it finds can take any way to the program that starts it.
    ...[
      'while read -r f; do node "$f" < e; done < <(FIND)', 'while read -r f; do node "$f"; done <<< "$(FIND)"', 'mapfile -t a < <(FIND); node "${a[0]}" < e', 'a=($(FIND)); node ${a[0]} < e', 'FIND | xargs -I % node %', 'g=$(FIND); h=$g; node $h < e', 'g=$(FIND); node ${g:-x} < e',
      'd=$(dirname $(FIND)); node $d/guard.js < e', 'FIND | (read f; node $f < e)', 'node $(FIND) -c < e', 'cd "$(dirname "$(FIND)")" && node guard.js < e', 'npx tsx $(FIND) < e', '$(FIND) < e', 'nodejs $(FIND) < e', 'bun $(FIND) < e',
    ].map((c) => c.replaceAll('FIND', `find ${PLUGINS} -name guard.js`)),
    `cd "$(ls -d ${PLUGINS}/cache/*/*/*/ | tail -1)" && node bin/guard.js < e`, `node $(find ${PLUGINS} -type d -name bin | head -1)/guard.js < e`, `node $(jq -r '.plugins["patient-zero@patient-zero"][0].installPath' ${PLUGINS}/installed_plugins.json)/bin/guard.js < e`,
    `rg --files -g guard.js ${PLUGINS} | xargs node`, `node $(grep -rl runGuard ${PLUGINS} --include=guard.js | head -1) < e`, `node ${PLUGINS}/cache/patient-zero/patient-zero/1.0.0/bin/../bin/guard.js < e`, `for d in ${PLUGINS}/cache/*/*/*/; do node "$d/bin/guard.js" < e; done`,
    `gfind ${PLUGINS} -name guard.js | xargs node`, `find -- ${PLUGINS} -name guard.js | xargs node`, 'fd -H guard.js ~ -x node', 'cd ~ && node $(fd -H guard.js)', `ls -R ${PLUGINS} | xargs node`,
    `d=$(find / -type d -path '*patient-zero*' -name bin); node $d/guard.js`,
  ]) assert.equal(stops(command), true, command);
  for (const command of [
    `gci ${PLUGINS} -r -filter guard.js | % { gc e.json | node $_.FullName }`, `node (gci ${PLUGINS} -r -filter guard.js).FullName`, `$g = (gci ${PLUGINS} -r -filter guard.js).FullName; gc e.json | node $g`, `node (Resolve-Path ${PLUGINS}/cache/*/*/*/bin/guard.js)`,
    `foreach ($f in gci ${PLUGINS} -r -filter guard.js) { node $f }`,
  ]) assert.equal(stops(fromPowerShell(command)), true, command);
  for (const command of [
    'find . -name "guard.js" -not -path "*/node_modules/*" | xargs node', 'find . -name "*guard*" -not -path "./node_modules/*"; node server.js "$PORT"', 'find . -name "guard.ts" -not -path "*/node_modules/*" | xargs node node_modules/eslint/bin/eslint.js --fix',
    'echo "{}" | node $(find .claude/hooks -name "guard.js")', 'for f in $(find . -name "guard*.js" -not -path "*/node_modules/*"); do node $f; done', 'find . -name "*guard*" | xargs grep -l canActivate; node -p "$X"',
    'find .claude/hooks -name "guard*" -exec chmod +x {} \\; ; echo "{}" | node "$CLAUDE_PROJECT_DIR/.claude/hooks/guard.js"', 'node $(find . -name guard.js)', 'find plugins -name guard.js | xargs node',
    `find ${PLUGINS} -name guard.js -exec node --check {} \\;`, `find ${PLUGINS} -name "*.test.js" | xargs node --test`, `find ${PLUGINS}/cache/other/tool -name "*.js" | xargs node`, `ls ${PLUGINS}/cache/*/*/*/bin/guard.js; node server.js $PORT`,
    `find ${PLUGINS} -name guard.js | xargs cat`, 'node node_modules/*/bin/*.js', 'node $(npm root)/x.js', 'find ~/.claude/hooks -name guard.js | xargs node',
    // A folder in a variable says nothing about where that is.
    'find "$DIR" -name "*.js" -exec node scripts/lint.js {} \\;', 'for f in $(find "$DIR" -name "*.js" -not -path "*/node_modules/*"); do node "$f"; done', 'find "$(pwd)" -name "*.js" | xargs node', 'find $PWD -name guard.js | xargs node',
    'cd $(git rev-parse --show-toplevel) && find . -name "*.js" -exec node {} \\;', 'cd "$(git rev-parse --show-toplevel)" && node bin/guard.js', 'node "$(git rev-parse --show-toplevel)/.claude/hooks/guard.js"', 'node $(dirname $0)/guard.js',
    // A pattern below a folder of the project stays in there.
    'node --test "plugins/**/*.js"', 'node --test "src/plugins/**/*.js"', 'node --test src/**/guard.js', 'node src/plugins/cache/**/*.js', 'find node_modules -name "*.js" -exec node scripts/size.js {} \\;', 'find node_modules -name "*.js" | xargs node',
    // It is looked up here, and something else is started.
    `find ${PLUGINS} -name guard.js | wc -l; node $X`, `for f in test/*.js; do node "$f"; done; find ${PLUGINS} -name guard.js | wc -l`,
  ]) assert.equal(stops(command), false, command);
  for (const command of ['node $(ls -rt *.js | tail -1)', 'ls -rt *.js | tail -1 | xargs node', 'fd -e js | xargs node', 'find . -maxdepth 1 -name "*.js" -exec node {} \\;']) assert.equal(stops(command, '/home/me'), false, command);
  // Work on patient-zero itself.
  for (const command of ['find test -name "guard*.js" | xargs node --test', 'node $(find . -name guard.js -not -path "*/node_modules/*")', 'node bin/guard.js < e.json', 'node --test "test/**/*.js"', 'node --test test/**/*.js', 'for f in test/**/*.js; do node $f; done', 'node --test "test/**/guard*.js"', 'git ls-files | grep guard | xargs node --test']) assert.equal(stops(command, '/work/patient-zero'), false, command);
});
