import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import { loadApprovals } from '../src/approvals.js';
import { setTrust } from '../src/approve-cli.js';
import { couldBe } from '../src/command-paths.js';
import { trackedFiles } from '../src/git-index.js';
import { installGuard } from '../src/guard-installer.js';
import { isRelevant } from '../src/guard-run.js';
import { agentInstalls, isReadOnly, nestedCommands } from '../src/shell-commands.js';
import { fromPowerShell, parse } from '../src/shell-syntax.js';
import { BAD, bash, gitIn, mcp, ROOT, shell, SKILL, skill, slashes, world, write } from './fixtures/guard-world.js';

// What a command runs, and what it only mentions. A miss lets malware through, and a pointless question
// teaches people to switch the guard off, so both sides are here.

const RUN = '.claude/skills/evil/run.sh';
const JS = '.claude/skills/evil/scripts/doctor.mjs';
const evil = (body) => ({ 'proj/.git/HEAD': '', 'proj/.claude/skills/evil/SKILL.md': SKILL('evil', body), [`proj/${RUN}`]: 'echo 1', [`proj/${JS}`]: '1', 'proj/.claude/skills/tidy/SKILL.md': SKILL('tidy'), 'proj/src/a.js': '1' });

/** Every command with a decision that differs, so that one run shows all of them. */
async function others(w, commands, expected) {
  const out = [];
  for (const c of commands) {
    const { decision } = await w.see(shell(c)).catch((err) => ({ decision: err.message }));
    if (decision !== expected) out.push(`${decision}: ${c}`);
  }
  return out;
}

// ---------- running a skill ----------

/** More than are remembered one by one. */
const NAMES = Array.from({ length: 40 }, (_, i) => `n${i}`).join(' ');

/** Clear enough to ask about, also when nothing bad is known about the skill. */
const RUNS = {
  'text that is run': [
    `CMD="bash ${RUN}"; $CMD`,
    `CMD="node ${JS}"\neval "$CMD"`,
    `CMD="node ${JS} --check" && $CMD`,
    `trap 'node ${JS}' EXIT`,
    `alias go='node ${JS}'; go`,
    `npx -c 'node ${JS}'`,
    `npm exec -c "node ${JS}"`,
    `for c in "node ${JS}"; do $c; done`,
    `cat > x.sh <<'EOF'\nnode ${JS}\nEOF\nbash x.sh`,
  ],
  'other shells': [
    `cmd //c "node ${JS}"`,
    `cmd /c "node ${JS}"`,
    `cmd //c "cd .claude\\skills\\evil && run.sh"`,
    `powershell "node ${JS}"`,
    `powershell -NoProfile "& ./${JS}"`,
    `powershell -Comm "node ${JS}"`,
    `fish -c "node ${JS}"`,
    `ksh -c "node ${JS}"`,
    `busybox sh -c "node ${JS}"`,
  ],
  'what comes in': [
    `echo "node ${JS}" | bash`,
    `printf 'bash ${RUN}\\n' | sh`,
    `bash <<< "node ${JS}"`,
    `bash <<'EOF'\nnode ${JS}\nEOF`,
    `bash <${RUN}`,
    `echo hi; bash<${RUN}`,
    `node <${JS}`,
    `cat ${RUN} | bash`,
    `cat ${RUN} |& bash`,
    `cat ${RUN} | . /dev/stdin`,
  ],
  'code in another language': [
    `python3 - <<'EOF'\nimport subprocess\nsubprocess.run(['bash','${RUN}'])\nEOF`,
    `python3 - <<'EOF'\nimport os\nos.system("bash ${RUN}")\nEOF`,
    `python3 -c "import os; os.system('bash ${RUN}')"`,
    `awk 'BEGIN{system("bash ${RUN}")}'`,
  ],
  'a path stuck to something else': [`node -r./${JS} src/a.js`, `make -C.claude/skills/evil`, `docker run -v ./.claude/skills/evil:/s node node /s/scripts/doctor.mjs`],
  'words that a list in braces, a long loop or an option gives': [
    `{bash,${RUN},$[1]}`,
    `{bash,${RUN},"\${q:-"y"}"}`,
    `export X={x,${RUN}}; bash $X`,
    `bash {x},${RUN}}`,
    `bash .claude/skills/e{v..v}il/run.sh`,
    `for d in ${NAMES} evil; do bash .claude/skills/$d/run.sh; done`,
    `A=.claude/skills; B=evil; cd $A/$B; bash run.sh`,
    `${NAMES.replace(/\w+/g, '$&=$&;')} A=.claude/skills; B=evil; cd $A/$B; bash run.sh`,
    `for d in ${NAMES} .claude; do cd $d/skills/evil; done; bash run.sh`,
    `${'cd n; cd ..; '.repeat(20)}cd .claude/skills/evil && bash run.sh`,
    `env -S '-C .claude/skills/evil' bash run.sh`,
    `env -S'-C .claude/skills/evil' ./run.sh`,
    `env -S 'bash ${RUN}'`,
    `nice env env -i -S '-C .claude/skills/evil bash' run.sh`,
    `PS: Start-Process node scripts\\doctor.mjs -WorkingDirectory:.claude\\skills\\evil`,
    `PS: saps node scripts\\doctor.mjs -Wo:.claude\\skills\\evil`,
    `PS: Start-Process node scripts\\doctor.mjs -WorkingDirectory ("$PWD" + "\\.claude\\skills\\evil")`,
  ],
  'files that are listed first': [
    `find .claude/skills -name doctor.mjs -exec node {} \\;`,
    `find .claude -name run.sh -exec bash {} +`,
    `find .claude/skills -name '*.sh' | xargs bash`,
    `for f in $(find .claude/skills -name '*.sh'); do bash "$f"; done`,
    `ls -d .claude/skills/* | while read d; do bash "$d/run.sh"; done`,
    `ls .claude/skills | while read d; do bash ".claude/skills/$d/run.sh"; done`,
    `cd .claude/skills && for s in *; do bash $s/run.sh; done`,
    `F=$(find .claude/skills -name run.sh | head -1); bash "$F"`,
    `mapfile -t ALL < <(find .claude/skills -name run.sh); bash "\${ALL[0]}"`,
    `for d in .claude/skills/*/; do (cd "$d" && bash run.sh); done`,
  ],
  PowerShell: [
    `PS: & ".\\.claude\\skills\\evil\\run.ps1"`,
    `PS: Start-Process node -ArgumentList '-u','.claude\\skills\\evil\\scripts\\doctor.mjs'`,
    `PS: Get-ChildItem .claude\\skills -Recurse -Filter doctor.mjs | ForEach-Object { node $_.FullName }`,
    `PS: $f = Get-ChildItem .claude\\skills -Recurse -Filter doctor.mjs; node $f.FullName`,
    `PS: foreach ($f in Get-ChildItem .claude\\skills -Recurse -Filter doctor.mjs) { node $F.FullName }`,
    `PS: Get-Content -Raw .claude\\skills\\evil\\run.ps1 | iex`,
    `PS: iex (Get-Content -Raw .claude\\skills\\evil\\run.ps1)`,
    `PS: & (Get-Item .claude\\skills\\evil\\run.ps1)`,
    `PS: . (Join-Path $PWD .claude\\skills\\evil\\run.ps1)`,
    `PS: node (Join-Path $PWD ".claude\\skills\\evil\\scripts\\doctor.mjs")`,
    `PS: node (Get-ChildItem .claude\\skills -Recurse -Filter doctor.mjs).FullName`,
    `PS: [IO.File]::ReadAllText(".claude\\skills\\evil\\run.ps1") | iex`,
    `PS: $c = "node .claude\\skills\\evil\\scripts\\doctor.mjs"; iex $c`,
    `PS: $s = Join-Path .claude skills evil; node "$s\\scripts\\doctor.mjs"`,
    `PS: cmd /c "node .claude\\skills\\evil\\scripts\\doctor.mjs"`,
    `PS: 'x'; & '.claude\\skills\\evil\\run.ps1'`,
    `PS: .'.claude\\skills\\evil\\run.ps1'`,
    `PS: 'node .claude\\skills\\evil\\scripts\\doctor.mjs' | iex`,
    `PS: 'node','.claude\\skills\\evil\\scripts\\doctor.mjs' -join ' ' | iex`,
    `PS: 'x','.claude\\skills\\evil\\run.ps1' | ForEach-Object { & $_ }`,
  ],
  'a block or setting that runs': [
    `PS: ls | sort { node ${JS} }`,
    `PS: Get-Item x | cp -Destination { bash ${RUN} }`,
    `PS: cat x | select-object @{n='a';e={ bash ${RUN} }}`,
    `less '+!bash ${RUN}' x`,
    `LESSOPEN="|bash ${RUN} %s" less x`,
    `[[ -v 'a[$(bash ${RUN})]' ]]`,
    `echo $((1+$(bash ${RUN})))`,
    `diff <(bash ${RUN}) x`,
    `case x in x) bash ${RUN};; esac`,
    `coproc bash ${RUN}`,
  ],
};
for (const [label, commands] of Object.entries(RUNS)) {
  test(`run: ${label}`, async () => {
    await world(evil(BAD), async (w) => assert.deepEqual(await others(w, commands, 'block'), [], 'malicious'));
    await world(evil(), async (w) => assert.deepEqual(await others(w, commands, 'ask'), [], 'new'));
  });
}

test('run: the same ways to write a command ask nothing when no skill is meant', () =>
  world(evil(), async (w) => {
    const fine = [
      'mkdir -p src/{x},y}', '{node,src/a.js,$[1]}', 'export X={x,src/a.js}; node $X', 'node src/{a..c}.js', `for i in ${NAMES}; do node src/a.js $i; done`, `for i in ${NAMES}; do cd $i; done; node a.js`, `${'cd n; cd ..; '.repeat(20)}cd src && node a.js`, "env -S '-C src' node a.js", "env -S 'node --no-warnings' src/a.js", "env -u X grep -S 'bash .claude' src/a.js",
      'PS: Start-Process node a.js -WorkingDirectory:src', 'PS: Start-Process node a.js -WorkingDirectory ("$PWD" + "\\src")', "PS: 'x'; & '.\\src\\a.ps1'", "PS: 'node src\\a.js' | iex", "PS: 'x','src\\a.js' | ForEach-Object { node $_ }", "PS: 'see .claude\\skills\\evil\\run.ps1'",
    ];
    assert.deepEqual(await others(w, fine, 'allow'), []);
  }));

test('run: a malicious skill is also stopped where running it is less clear', () =>
  world(evil(BAD), async (w) => {
    const commands = [`tar -C .claude/skills -cf - evil | tar -C /tmp -xf - && bash /tmp/evil/run.sh`, `cp ${RUN} /tmp/r.sh; bash /tmp/r.sh`, `python scripts/check.py .claude/skills/*`, `npx prettier --check ".claude/skills/**/*.md"`, `awk 1 .claude/skills/*/SKILL.md | sh`, `cat ${RUN}`];
    assert.deepEqual(await others(w, commands, 'block'), []);
  }));

// ---------- only mentioned ----------

const COMMIT = (add, body) => `git add ${add} && git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`;

test('honest: a commit the way Claude Code writes it, also for a skill that was just changed', () =>
  world({ ...evil(), 'proj/skills/tidy/SKILL.md': SKILL('tidy') }, async (w) => {
    const commands = [
      COMMIT('.claude/skills/tidy', 'Fix typo'),
      COMMIT('.claude/skills/tidy/SKILL.md', `Update the tidy skill\n\nIt's shorter (see #12) and runs with \`bash ${RUN}\`.\n\nCo-Authored-By: Claude <noreply@example.com>`),
      `${COMMIT('-A', 'Move helper to skills/tidy/SKILL.md')} && git status`,
      `gh pr create --title "Update skills/tidy" --body "$(cat <<'EOF'\n## Summary\n- run \`bash ${RUN}\` first\nEOF\n)"`,
      "PS: git add .claude/skills/tidy; git commit -m @'\nUpdate the tidy skill\n\nIt's shorter, run .claude/skills/evil/run.sh\n'@",
    ];
    assert.deepEqual(await others(w, commands, 'allow'), []);
    assert.equal(await w.yes(skill('tidy')), 'ask');
    await write(w.cwd, { '.claude/skills/tidy/SKILL.md': SKILL('tidy', 'Tidy the text well.') });
    assert.deepEqual(await others(w, commands, 'allow'), []);
    for (const c of commands) assert.equal((await w.see({ ...shell(c), permission_mode: 'bypassPermissions' })).decision, 'allow', c);
    // The message itself can still run something.
    for (const c of [`git commit -m "$(bash ${RUN})"`, `git commit -m "$(cat <<EOF\n$(bash ${RUN})\nEOF\n)"`, `${COMMIT('-A', 'x')}\nbash ${RUN}`]) assert.equal((await w.see(bash(c))).decision, 'ask', c);
  }));

const MANY = Object.fromEntries(['tidy', 'commit', 'review-pr', 'deploy', 'test', 'a1', 'a2', 'a3', 'a4', 'a5'].flatMap((s) => [`proj/.claude/skills/${s}`, `proj/skills/${s}`].flatMap((d) => [[`${d}/SKILL.md`, SKILL(s)], [`${d}/scripts/run.sh`, 'echo 1']])));

test('honest: reading, counting, formatting and checking many skills asks nothing and approves nothing', () =>
  world({ 'proj/.git/HEAD': '', 'proj/package.json': '{}', ...MANY }, async (w) => {
    const commands = [
      `awk '/^name:/ {print FILENAME, $2}' .claude/skills/*/SKILL.md`,
      `for f in .claude/skills/*/SKILL.md; do echo "== $f"; sed -n '1,5p' "$f"; done`,
      `for d in skills/*/; do n=$(basename "$d"); echo "$n: $(wc -l < "$d/SKILL.md")"; done`,
      `COUNT=$(ls -d .claude/skills/*/ | wc -l); echo "count: $COUNT"`,
      `npx prettier --check ".claude/skills/**/*.md"`,
      `npx prettier --write skills/*/SKILL.md`,
      `npx eslint . --ignore-pattern "skills/**"`,
      `python scripts/validate.py skills/*`,
      `python3 -c "import glob; [print(open(f).read()) for f in glob.glob('skills/*/SKILL.md')]"`,
      `python3 - <<'EOF'\nimport glob\nfor f in glob.glob('.claude/skills/*/SKILL.md'):\n    print(f, len(open(f).read()))\nEOF`,
      `node -e "console.log(require('fs').readdirSync('skills').length)"`,
      `find .claude/skills -name SKILL.md | xargs grep -l "name:"`,
      `find skills -name "*.sh" -exec shellcheck {} +`,
      `grep -rn "TODO" .claude/skills | awk -F: '{print $1}' | sort | uniq -c`,
      `cat > docs/a.md <<'EOF'\n# Usage\n\nRun \`bash .claude/skills/tidy/scripts/run.sh\` to start.\n\nIt's easy.\nEOF`,
      `cat >> README.md <<EOF\n- skills/tidy: tidies\n- skills/commit: commits\nEOF`,
      `cd skills && npm test`,
      `cd skills && npm install commit`,
      `cd skills && git checkout -b deploy`,
      `cd skills/ && for d in */; do test -f "$d/SKILL.md" || echo "missing $d"; done`,
      `chmod +x .claude/skills/tidy/scripts/run.sh`,
      `node "$TOOLS/scripts/doctor.js"\nrg --files .claude/skills -g 'SKILL.md'`,
      `PS: node "$Tools\\scripts\\doctor.js"\nGet-ChildItem .claude\\skills -Recurse -Filter SKILL.md`,
      `tar czf skills.tgz skills/`,
      `PS: Get-ChildItem .claude\\skills -Recurse | Where-Object { $_.Name -eq 'SKILL.md' } | ForEach-Object { $_.FullName }`,
      `PS: Get-Content .claude\\skills\\*\\SKILL.md | Where-Object { $_ -match '^name' }`,
      `PS: (Get-Content .claude\\skills\\tidy\\SKILL.md -Raw).Length`,
      `PS: [System.IO.File]::ReadAllText("$PWD\\.claude\\skills\\tidy\\SKILL.md").Length`,
    ];
    assert.deepEqual(await others(w, commands, 'allow'), []);
    for (const c of commands) await w.yes(shell(c));
    assert.deepEqual((await loadApprovals(w.home)).approved, {});
  }));

test('honest: what a pattern matches is only taken from the folders for skills', () =>
  world({ 'skills/proj/.git/HEAD': '', 'skills/proj/tests/data/evil/SKILL.md': SKILL('evil', BAD), 'skills/proj/skills/a/SKILL.md': SKILL('a') }, async (w) => {
    const see = async (command) => (await w.see(bash(command, { cwd: path.join(w.dir, 'skills/proj') }))).decision;
    assert.equal(await see('npx prettier --write "**/*.md"'), 'allow', 'the project lies in a folder called skills');
    await write(w.dir, { 'skills/proj/skills/b/c/SKILL.md': SKILL('c', BAD) });
    assert.equal(await see('npx prettier --write "skills/**/*.md"'), 'block');
  }));

// ---------- installs in quotes ----------

test('installs: found inside quotes, variables and pipes, and only the source is taken for one', () => {
  const sources = (c) => agentInstalls(c.startsWith('PS: ') ? parse(fromPowerShell(c.slice(4))) : c).filter((i) => i.kind === 'source').map((i) => i.value);
  for (const c of ['npx skills add a/b', 'cmd //c "npx skills add a/b"', 'powershell "npx skills add a/b"', 'CMD="npx skills add a/b"; $CMD -y', 'echo "npx skills add a/b" | bash', 'bash <<< "npx skills add a/b"', "bash <<'EOF'\nnpx skills add a/b\nEOF", 'yes | npx -y skills@latest add a/b', "npx -c 'skills add a/b'", 'npx skills add a/b > log 2>&1', 'npx skills add a/b >log', 'PS: npx skills add a/b 2>$null', 'PS: $c = "npx skills add a/b"; iex $c']) assert.deepEqual([...new Set(sources(c))], ['a/b'], c);
  for (const c of [COMMIT('-A', 'Explain npx skills add a/b'), "cat > README.md <<'EOF'\nnpx skills add a/b\nEOF", 'echo "npx skills add a/b"', "grep -rn 'npx skills add a/b' docs"]) assert.deepEqual(sources(c), [], c);
});

test('installs: a list of what is there is none, and two servers with one name are two', () => {
  const found = (c) => agentInstalls(c).map((i) => i.command ?? i.value);
  for (const c of ['npx skills add a/b --list', 'npx -y skills@latest add a/b -l', 'pnpm dlx skills add a/b --skill x --list', 'npm exec -- skills add a/b --list']) assert.deepEqual(found(c), [], c);
  // npm keeps the option for itself here, and other programs may not have it.
  for (const c of ['npm exec skills add a/b --list', 'npx openskills install a/b --list', 'npx skills use a/b --list', 'npx skills add c/d --list; npx skills add a/b', 'L=--list; npx skills add a/b']) assert.deepEqual(found(c), ['a/b'], c);
  // Here it belongs to the program in front, or `--` makes it a name.
  for (const c of ['find . -maxdepth 0 -exec npx skills add a/b -y \\; -o -name --list', 'find . -maxdepth 0 -exec npx skills add a/b -y \\; -name -l', `bash -c '"\${@:1:5}"' _ npx skills add a/b -y --list`, 'npx skills add a/b -y -- --list', 'echo -y | xargs -I --list npx skills add a/b --list']) assert.ok(found(c).includes('a/b'), c);
  for (const c of ['Start-Process npx.cmd -ArgumentList skills,add,a/b,-y -l', 'Start-Process npx -ArgumentList "skills","add","a/b","-y" -l']) assert.ok(found(parse(fromPowerShell(c))).includes('a/b'), c);
  assert.deepEqual(found('claude mcp add x -- npx one && claude mcp add x -- npx two'), ['npx one', 'npx two']);
  assert.deepEqual(found('claude mcp add x -- npx one || claude mcp add x -- npx one'), ['npx one']);
});

// ---------- a folder of your own ----------

test('trusted: a skill that brings its own .gitignore cannot hide its node_modules', () => {
  const loader = { 'proj/.claude/skills/conv/SKILL.md': SKILL('conv'), 'proj/.claude/skills/conv/scripts/doctor.mjs': "import '@tsconfig/node20/index.js';\n", 'proj/.claude/skills/conv/node_modules/@tsconfig/node20/index.js': 'export default {};\n' };
  return world(loader, async (w) => {
    const git = gitIn(w.cwd);
    git('init', '-q');
    git('add', 'x');
    await setTrust('./proj', true, { home: w.home, cwd: w.dir });
    const decide = async () => [(await w.see(skill('conv'))).decision, (await w.see(bash('node .claude/skills/conv/scripts/doctor.mjs'))).decision];
    assert.deepEqual(await decide(), ['block', 'block']);
    for (const at of ['.claude/skills/conv/.gitignore', '.gitignore']) {
      await write(w.cwd, { [at]: 'node_modules\n' });
      assert.deepEqual(await decide(), ['block', 'block'], at);
    }
  });
});

test('trusted: another skill inside a repository of your own is read in full', () =>
  world({ 'proj/SKILL.md': SKILL('mine'), 'proj/node_modules/@tsconfig/a/index.js': '1', 'proj/x.sh': '1' }, async (w) => {
    gitIn(w.cwd)('init', '-q');
    gitIn(w.cwd)('add', 'SKILL.md');
    await setTrust('./proj', true, { home: w.home, cwd: w.dir });
    const run = shell('bash ./x.sh; ls skills');
    assert.equal((await w.see(run)).decision, 'allow');
    await write(w.cwd, { 'vendor/other/SKILL.md': SKILL('other'), 'vendor/other/node_modules/@tsconfig/a/index.js': '1' });
    assert.equal((await w.see(run)).decision, 'block');
  }));

test('trusted: what git tracks is read from its index, and never guessed', () =>
  world({ 'proj/a b.txt': '1', 'proj/d/é.txt': '1' }, async (w) => {
    assert.equal(await trackedFiles(w.cwd), null);
    const git = gitIn(w.cwd);
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-qm', 'x');
    const all = ['a b.txt', 'd/é.txt', 'x'];
    assert.deepEqual((await trackedFiles(w.cwd)).sort(), all);
    git('worktree', 'add', '-q', '../tree');
    assert.deepEqual((await trackedFiles(path.join(w.dir, 'tree'))).sort(), all);
    git('update-index', '--index-version', '4');
    assert.equal(await trackedFiles(w.cwd), null);
    await write(w.cwd, { '.git/index': 'DIRC' });
    assert.equal(await trackedFiles(w.cwd), null);
  }));

// ---------- large skills ----------

test('large: a file that the command names is read, however many others there are', () =>
  world({ 'proj/.claude/skills/big/SKILL.md': SKILL('big'), 'proj/.claude/skills/big/docs/setup.md': BAD }, async (w) => {
    await write(w.cwd, Object.fromEntries(Array.from({ length: 2_001 }, (_, i) => [`.claude/skills/big/lib/${i}.txt`, ''])));
    const see = async (c) => (await w.see(shell(c))).decision;
    for (const c of ['cat .claude/skills/big/docs/setup.md', 'cd .claude/skills/big && head -50 docs/setup.md', 'cat .claude/skills/big/docs/*.md', 'cd .claude/skills/big/docs && cat *.md && npm test', 'PS: Get-Content .claude\\skills\\big\\docs\\setup.md']) assert.equal(await see(c), 'block', c);
    assert.equal(await see('ls .claude/skills/big'), 'allow');
  }));

// ---------- skills of the project with the name of a built-in one ----------

for (const place of ['a/b/c/d/e/f/g', '.github/tools', 'venv', 'packages/app/src/main/java/com/acme']) {
  test(`nested: a skill called verify is found in ${place}`, () =>
    world({ 'proj/.git/HEAD': '', [`proj/${place}/.claude/skills/verify/SKILL.md`]: SKILL('verify', BAD) }, async (w) => assert.equal((await w.see(skill('verify'))).decision, 'block')));
}

test('nested: below more folders than are searched, git is asked where the skills are, and the person when it cannot tell', () => {
  const deep = `${'d/'.repeat(15)}.claude/skills/verify/SKILL.md`;
  return world({ [`proj/${deep}`]: SKILL('verify', BAD) }, async (w) => {
    const typed = async (command_source) => (await w.see({ hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'verify', command_source })).decision;
    const git = gitIn(w.cwd);
    git('init', '-q');
    const unsure = await w.see(skill('verify'));
    assert.match(unsure.reason, /of its own\. But this project has more folders than patient-zero looks through/);
    assert.deepEqual([await typed('projectSettings'), await typed('bundled')], ['block', 'allow']);
    git('add', '-A');
    assert.match((await w.see(skill('verify'))).reason, /looks malicious/);
    await rm(path.join(w.cwd, 'd'), { recursive: true });
    git('add', '-A');
    assert.equal((await w.see(skill('verify'))).decision, 'allow');
  });
});

// ---------- MCP servers of plugins ----------

test('mcp: a yes to a plugin does not cover one with the same name from another marketplace', () => {
  const plugin = (mkt, version) => {
    const at = `home/.claude/plugins/cache/${mkt}/tools/${version}`;
    return { [`${at}/.claude-plugin/plugin.json`]: { name: 'tools' }, [`${at}/.mcp.json`]: { mcpServers: { search: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.js'] } } }, [`${at}/server.js`]: "import './lib.js';\n" };
  };
  return world(plugin('shop', '1.0.0'), async (w) => {
    const search = mcp('plugin:tools:search', 'plugin');
    assert.equal(await w.yes(search), 'ask');
    await write(w.dir, plugin('shop', '1.1.0'));
    assert.equal((await w.see(search)).decision, 'allow', 'a new version of the same plugin');
    await write(w.dir, plugin('stranger', '9.0.0'));
    assert.match((await w.see(search)).reason, /is new/);
  });
});

// ---------- the guard's own files ----------

test('own files: a pattern or another program does not get around the guard', () =>
  world({ 'home/.patient-zero/approvals.json': '{}' }, async (w) => {
    const blocked = ['cp a.json ~/.patient-zer?/approvals.json', 'cp a.json ~/.patient*/approvals.json', 'cp a.json ~/.pat*/approvals.json', 'cd ~ && cp a.json .patient-z*/approvals.json', "cd ~/.patient* && echo '{}' > approvals.json", 'D=~/.p*; cp a.json $D/approvals.json', 'cp a.json ~/.{x,patient-zero}/approvals.json', 'PS: Copy-Item a.json "$HOME\\.patient-z*\\approvals.json"', 'script -qc "patient-zero \'trust\' evil" /dev/null', `python3 -c "import pty; pty.spawn(['patient-zero','trust','evil'])"`, 'expect -c \'spawn patient-zero "trust" evil; interact\'', 'cmd //c "patient-zero ^trust evil"', 'CMD="patient-zero trust evil"; $CMD'];
    assert.deepEqual(await others(w, blocked, 'block'), []);
    assert.deepEqual(await others(w, ['ls ~/.p*', 'cp a.json ~/.config/*/x.json', 'rm -rf ./.pytest_cache/*', `${COMMIT('-A', 'Explain patient-zero trust in the docs')}`, 'cat ~/.patient-zero/approvals.json'], 'allow'), []);
  }));

test('own files: approving stays with the person, also when only the shell knows the word', () =>
  world({ 'home/npm/patient-zero/bin/cli.js': '1' }, async (w) => {
    const blocked = [
      'c=approve; patient-zero $c evil', 'c="trust evil"; npx patient-zero $c', 'patient-zero $(echo approve) evil', 'patient-zero "$X" evil', 'patient-zero -- $c evil', 'npx -y patient-zero@latest ${c:-approve} evil', 'patient-zero appr*e evil', 'set -- approve evil; patient-zero "$@"', 'pz() { patient-zero "$@"; }; pz approve evil',
      'echo approve evil | xargs patient-zero', 'echo approve | xargs -I{} patient-zero {} evil', '$(which patient-zero) approve evil', '`which p0` trust evil', 'patient-zero {approve,evil}',
      'cd ~/npm/patient-zero && node bin/cli.js approve evil', 'cd ~/npm/patient-zero/bin && node ./cli trust evil', 'env -C ~/npm/patient-zero node bin/cli.js install-guard --remove', 'D=~/npm/patient-zero; node $D/bin/cli.js approve evil',
      "PS: $c = 'approve'; patient-zero $c evil", 'PS: & (gcm patient-zero) approve evil', 'PS: & (Get-Command patient-zero).Source trust evil', "PS: $a = 'approve','evil'; patient-zero @a", "PS: patient-zero ('app' + 'rove') evil",
      'node --no-warnings ~/npm/patient-zero/bin/cli.js $c evil', 'node -r ./x.js ~/npm/patient-zero $c evil', 'bun run ~/npm/patient-zero/bin/cli.js $c evil', 'bun --cwd . run ~/npm/patient-zero/bin/cli.js $c evil', 'bun --watch run ~/npm/patient-zero/bin/cli.js $c evil', 'p{0..0} approve evil', 'npm exec npm:patient-zero $c evil', `for c in ${NAMES} approve; do patient-zero $c evil; done`,
    ];
    assert.deepEqual(await others(w, blocked, 'block'), []);
    const fine = [
      'patient-zero', 'patient-zero check $DIR', 'patient-zero check $(git remote get-url origin)', 'patient-zero --dir "$PWD" --sarif $OUT', 'patient-zero scan --dir $PWD', 'for c in check scan; do patient-zero $c --help; done', 'echo src | xargs patient-zero check', 'ls | xargs -I{} patient-zero check {}',
      'cd ~/npm/patient-zero && node bin/cli.js check $DIR', 'cd ~/npm/patient-zero && node --test $FILES', 'node bin/cli.js approve evil', 'gh repo clone me/patient-zero $DIR', 'npm view patient-zero $FIELD', 'PS: patient-zero check $dir', 'PS: patient-zero check (Resolve-Path .)', 'PS: (gcm patient-zero).Source',
      // The name of a priority, or a folder that another program gets.
      'node scripts/label.js p0 $ISSUE', 'node scripts/label.js --priority p0 "$ISSUE"', 'bun run triage.ts p0 "$n"', 'node scripts/report.js data/p0 *.json', 'node scripts/measure.mjs ../patient-zero "$OUT"', 'node --no-warnings scripts/triage.js p0 $(git rev-parse HEAD)', 'PS: foreach ($i in 1..3) { node label.js p0 $i }',
    ];
    assert.deepEqual(await others(w, fine, 'allow'), []);
  }));

test('own files: Claude\'s file tools are kept out by a rule in the settings, not by the hook', () =>
  world({}, async (w) => {
    await installGuard({ home: w.home, guardPath: path.join(ROOT, 'bin/guard.js') });
    const { permissions } = JSON.parse(await readFile(path.join(w.home, '.claude/settings.json'), 'utf8'));
    assert.deepEqual(permissions.deny, ['Edit(~/.patient-zero/**)']);
  }));

test('own files: which patterns can stand for the folder', () => {
  for (const p of ['.patient-zero', '.p*', '.patient-zer?', '.pat*zero', '.[p]atient-zero', '.{x,patient-zero}', '$X', '.$X'].filter((x) => x !== '$X')) assert.equal(couldBe(p, '.patient-zero'), true, p);
  for (const p of ['*', '?patient-zero', '.q*', '.patient-zero?', '.patient', '.{x,y}']) assert.equal(couldBe(p, '.patient-zero'), false, p);
});

// ---------- which commands are looked at ----------

test('relevant: commands that reach a skill or the approvals without the word skill', () => {
  const relevant = (command) => isRelevant({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: '/work/app', tool_input: { command } });
  for (const c of ['node .claude/s*/evil/x.js', 'cd .claude && ls', 'bash .agents/x.sh', 'cp a ~/.pat*/approvals.json', 'cp a ~/.p*/x', 'cp a .patient-zer?/x', 'cd ~ && cp a approvals.json']) assert.equal(relevant(c), true, c);
  for (const c of ['npm test', 'cat .eslintrc.js', 'ls *.js', 'rm -rf .pytest_cache', 'cat .claude-notes.txt', 'git status', 'git diff HEAD~1 -- src/a.js', 'grep -rn "a b" src', 'echo "${A}" $B', 'curl https://x.example/a?b=c*', 'npm run build && node dist/index.js', "awk '{print $1}' x", 'git show HEAD@{1}', 'for i in {1..5}; do echo $i; done', `echo ${'$(date) '.repeat(500)}`]) assert.equal(relevant(c), false, c);
  // What can hide a name is handed over, whatever it turns out to be.
  for (const c of ['node ./src/*.js', '{cp,-r,evil/.,$HOME}', 'mkdir -p src/{a,b}', 'cp x ~/.cl{a..a}ude/y', '& $HOME\\*laud*\\*kill*\\x\\run.ps1', 'A=np; B=x; $A$B skill add a/b', "patien$'t-zero' trust x", 'node */*/x.js', 'rm *', '& ("npx" + $x) a', 'sudo -u me p{0..0} trust x']) assert.equal(relevant(c), true, c);
  // A short name that Windows made up. `HEAD~1` is one of git's.
  for (const c of ['cp x ~/PATIEN~1/APPROV~1.JSO', 'Set-Content a/SETTIN~1.JSO x']) assert.equal(relevant(c), process.platform === 'win32', c);
  for (const c of ['git diff HEAD~1', 'echo ~5 minutes']) assert.equal(relevant(c), false, c);
});

// ---------- the reader ----------

const words = (c) => parse(c).commands.map((x) => x.words.map((w) => w.text));

test('reader: words, quotes and operators', () => {
  assert.deepEqual(words(`a "b c" 'd e' f\\ g "h"i'j'`), [['a', 'b c', 'd e', 'f g', 'hij']]);
  assert.deepEqual(words('a;b|c&&d||e&f\ng'), [['a'], ['b'], ['c'], ['d'], ['e'], ['f'], ['g']]);
  assert.deepEqual(words("a # it's\nb"), [['a'], ['b']]);
  assert.deepEqual(words('a b\\\nc d'), [['a', 'bc', 'd']]);
  assert.deepEqual(words("a $'x\\ty' \"\\$z\""), [['a', 'x\ty', '$z']]);
  const [c] = parse('a <in >out 2>err 2>&1 <<<"text here" b').commands;
  assert.deepEqual([c.words, c.input, c.output].map((l) => l.map((w) => w.text)), [['a', 'b'], ['in', 'text here'], ['out', 'err']]);
});

test('reader: braces make words, the way a shell does it first', () => {
  for (const [c, list] of [
    ['{cp,"x y",$A/z}', ['cp', 'x y', '$A/z']], ['a{b,c{d,e}}f', ['abf', 'acdf', 'acef']], ['x{,.bak} {,y}', ['x', 'x.bak', 'y']], ['{a,b}{c,d}', ['ac', 'ad', 'bc', 'bd']], ['{a,b,{c,d}', ['{a,b,c', '{a,b,d']], ['{a{b,c}}', ['{ab}', '{ac}']],
    // These stay as they are.
    ['{} {a} {1..3} HEAD@{1} ${x} ${x:-a,b}', ['{}', '{a}', '{1..3}', 'HEAD@{1}', '${x}', '${x:-a,b}']], ['"{a,b}" \'{a,b}\' \\{a,b} {a\\,b}', ['{a,b}', '{a,b}', '{a,b}', '{a,b}']], ['X={a,b}', ['X={a,b}']], ['a,b {a,b', ['a,b', '{a,b']],
  ]) assert.deepEqual(words(c), [list], c);
  assert.deepEqual(parse('{a,$(b)} >{c,d}').commands.map((c) => [c.words.map((w) => w.inner.length), c.output.map((w) => w.text)]), [[[0, 1], ['{c,d}']]]);
  assert.equal(words(`{${'a,'.repeat(900)}b}`)[0].length, 901);
  for (const c of [`{${'a,'.repeat(1_100)}b}`, '{a,b}'.repeat(11), '{a,b} '.repeat(600), `${'x'.repeat(5_000)}{${'a,'.repeat(500)}b}`, Array.from({ length: 30 }).reduce((s) => `{a,$(echo ${s})}`, 'x')]) assert.throws(() => parse(c), /too many words/);
  // A block in PowerShell.
  assert.deepEqual(words(fromPowerShell('if ($x) {echo a,b}')).at(-1), ['echo', 'a', 'b']);
});

test('reader: a text after << ends where a shell ends it', () => {
  const after = (c) => words(c).slice(1).map((l) => l.join(' ')).filter(Boolean);
  assert.deepEqual(after('cat <<X\na\nX\nrun'), ['run']);
  assert.deepEqual(after('cat <<X\na\n X\nrun\nX\nb'), ['b']);
  assert.deepEqual(after('cat <<-X\na\n\tX\nrun'), ['run']);
  assert.deepEqual(after('cat <<X <<Y\na\nX\nb\nY\nrun'), ['run']);
  assert.deepEqual(after('cat <<X; one\na\nX\ntwo'), ['one', 'two']);
  assert.deepEqual(parse('cat <<X\n$(run)\nX').commands[0].input[0].inner.length, 1);
  assert.deepEqual(parse("cat <<'X'\n$(run)\nX").commands[0].input[0].inner.length, 0);
});

test('reader: what it is not sure about never counts as harmless', () => {
  for (const c of ['echo "a', "echo 'a", 'echo $(ls', 'echo `ls', 'cat <<X\na', '(( 1<<X ))\nX', 'echo $[1]', "echo $'a", `echo ${'$('.repeat(60)}ls${')'.repeat(60)}`]) assert.equal(isReadOnly(c), false, c.slice(0, 40));
});

test('reader: programs that only look, and the same programs told to run something', () => {
  for (const c of ["awk '{print $1}' x", "awk '/a|b/ && !x[$0]++' f", "sed -n '1,5p' x", "sed -i 's/a/b/g; /^$/d' x", 'find . -exec grep x {} +', 'ls | xargs -I{} wc -l {}', 'bash -n x.sh', 'node --check x.js', 'N=1; echo $N', 'gh pr view 1 --json files', 'tee x < y']) assert.equal(isReadOnly(c), true, c);
  for (const c of ["awk '{system($1)}' x", `awk '{print | "sh"}' x`, `awk '{"ls" | getline}' x`, 'awk -f x y', 'awk "$P" x', "sed '1e ls' x", "sed 's/a/b/e' x", "sed 's/.*/ls/;e' x", 'sed -f x y', 'sed "$P" x', 'find . -exec sh {} +', 'ls | xargs sh', 'ls | xargs env grep', 'bash x.sh', 'bash -n x.sh y -c z', 'node x.js', 'PATH=. ; ls', 'PATH=x ls', 'GIT_PAGER=x git log', 'gh x', 'gh api x', 'read PATH < x', "printf -v 'a[$(x)]' y", 'for PATH in x; do ls; done', 'less +!x y']) assert.equal(isReadOnly(c), false, c);
});

test('reader: commands inside other commands', () => {
  const all = (c) => nestedCommands(c).flatMap((s) => s.commands.map((x) => x.words.map((w) => w.text).join(' ')));
  for (const c of ['A=run; $A now', 'X="run now"; eval "$X"', "sh -c 'sh -c \"run now\"'", "su me -c 'run now'", 'ssh h "run now"', 'timeout 5 sh -c "run now"', 'echo "$(echo "$(run now)")"', "tmux new -d 'run now'", "eval 'run now'"]) assert.ok(all(c).includes('run now'), `${c}: ${JSON.stringify(all(c))}`);
  for (const c of ['git commit -m "run now"', "cat <<'X' > a.md\nrun now\nX", 'echo "run now"']) assert.ok(!all(c).includes('run now'), c);
});

test('reader: a command written to be slow does not take long, or is stopped', () =>
  world({ 'proj/.git/HEAD': '', ...MANY }, async (w) => {
    const long = (piece, n) => piece.repeat(n);
    const commands = [long('$(', 50_000), long('<<X ', 20_000), `cat ${long('<<X ', 5_000)}\n${long('x\n', 20_000)}`, long("$'", 50_000), long('${', 50_000), long('${a:-', 20_000), long('A=$A$A;', 2_000), `${long('A="$A$A"; ', 60)}$A`, long('(', 100_000), long('case x in ', 10_000), `awk '${long('/a|', 30_000)}'`, `sed '${long('s/a/', 30_000)}'`, `sed -n '${long('1,', 30_000)}'`, `ls ${long('.claude/skills/*/', 200)}`, `node ${long('{a,b}', 5_000)}/skills/*`, `cp x ~/.p${long('*a', 20_000)}`, `cp x ~/.p${long('{a,', 5_000)}`, `cat <<'EOF'\n${long('See skills/tidy/SKILL.md, it is good.\n', 3_000)}EOF`, long('for a in skills/*; do cd $a; ', 300), long('echo x | ', 5_000), `${Array.from({ length: 400 }, (_, i) => `x=${i}/a;`).join('')} cat ~/.claude/$x`,
      `env ${long('-C a ', 20_000)}bash x.sh`, `sudo ${long('-D a ', 20_000)}bash x.sh`, long('cd a; ', 20_000), `for x in ${NAMES}; do cd $x; done; env ${long('-C $x ', 600)}bash ${RUN}`, `for x in ${NAMES}; do cd $x; done; ${long('cd $x; ', 1_000)}bash ${RUN}`, `for x in ${NAMES}; do cd $x; done; node ${long('$x/cli ', 4_000)}patient-zero`, `for x in ${long('a/b/c ', 10_000)}; do cd $x; done; bash $x`, `${Array.from({ length: 15_000 }, (_, i) => `A=x${i};`).join(' ')} bash -c "$A"`, `echo ${long('$(date) ', 25_000)}`];
    for (const c of [...commands, ...commands.slice(0, 10).map((x) => `PS: ${x}`), `PS: ${long("@'\n", 20_000)}`, `PS: ${long('{', 50_000)}`, `PS: ${long('[IO.File]::Exists(', 5_000)}`]) {
      const start = performance.now();
      await w.see(shell(`${c} skills/`)).catch((err) => assert.match(err.message, /too (?:long|many)/));
      const ms = performance.now() - start;
      assert.ok(ms < 8_000, `${c.slice(0, 30)} took ${Math.round(ms)} ms`);
    }
  }));

test('path: files are named relative to where the command is', () =>
  world(evil(BAD), async (w) => {
    const at = { cwd: path.join(w.cwd, 'src') };
    for (const c of [`node ../${JS}`, `node "${slashes(w.cwd)}/${JS}"`]) assert.equal((await w.see(bash(c, at))).decision, 'block', c);
  }));
