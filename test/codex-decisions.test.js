import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { evaluate, servers, sessionNotice } from '../src/agents/codex.js';
import { isRelevant } from '../src/agents/codex-hook.js';
import { CONCERNS } from '../src/ai-review.js';
import { loadApprovals, setAi, updateApprovals } from '../src/approvals.js';
import { approve, approveExisting, setTrust } from '../src/approve-cli.js';
import { plainPath } from '../src/command-paths.js';
import { evaluate as evaluateClaude } from '../src/guard.js';
import { BAD, FETCH_AND_RUN, gitIn, iocs, ROOT, SKILL, write } from './fixtures/guard-world.js';

// What the guard for Codex shares with the one for Claude Code: how commands are read, what an approval
// covers, and what happens when something cannot be checked. codex-guard.test.js has the parts of its own.

const yes = { print() {}, confirm: async () => true };
const GUARD = path.join(ROOT, 'bin/guard.js');
const OLD = { fetchFn: async () => ({ ok: true, json: async () => ({ created_at: '2020-01-01T00:00:00Z' }) }) };

const TREE = {
  'home/.codex/hooks.json': '{}',
  'home/.codex/config.toml': 'model = "x"\n',
  'home/.codex/skills/tidy/SKILL.md': SKILL('tidy'),
  'home/.codex/skills/tidy/scripts/run.js': 'console.log(1);',
  'home/.codex/skills/.system/skill-creator/SKILL.md': SKILL('skill-creator'),
  'home/.codex/skills/.system/skill-creator/scripts/init_skill.py': 'print(1)',
  'home/.agents/skills/shared/SKILL.md': SKILL('shared'),
  'proj/.agents/skills/local/SKILL.md': SKILL('local'),
  'proj/skills/draft/SKILL.md': SKILL('draft'),
  'proj/README.md': 'x',
};

async function world(tree, fn) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'p0-codex-same-')));
  const w = { dir, home: path.join(dir, 'home'), cwd: path.join(dir, 'proj') };
  w.see = (event, options = {}) => evaluate({ hook_event_name: 'PreToolUse', session_id: 's1', cwd: w.cwd, ...event }, iocs, { home: w.home, platform: 'linux', fetchOptions: OLD, ...options });
  w.approve = (name, options = {}) => approve(name, iocs, { home: w.home, cwd: w.cwd, fetchOptions: OLD, ...yes, ...options });
  try {
    await write(dir, { 'home/x': '', 'proj/x': '', ...tree });
    return await fn(w);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const typed = (prompt) => ({ hook_event_name: 'UserPromptSubmit', prompt });
/** What a person is told to run in a terminal, without the quotes around it. */
const namesIn = (reason) => [...reason.matchAll(/^ {2}patient-zero approve (.+)$/gm)].map((m) => m[1].replace(/^(["'])(.*)\1$/, '$2'));
const patch = (body) => ({ tool_name: 'apply_patch', tool_input: { command: `*** Begin Patch\n${body}\n*** End Patch` } });
const mcp = (name) => ({ tool_name: `mcp__${name}__q`, tool_input: {} });
/** In the words of the answers. */
const kindOf = ({ decision, reason }) => (decision === 'allow' ? 'allow' : /only the user can (?:change|approve)/.test(reason) ? 'hands off' : /Codex's own settings/.test(reason) ? 'settings' : /changes Claude Code's own settings/.test(reason) ? 'settings of Claude Code' : /only Codex itself puts skills/.test(reason) ? 'not there' : /is new and you have not approved it/.test(reason) ? 'new skill' : reason);

// ---------- which commands count as using a skill ----------

const COMMANDS = {
  // Codex loads a skill by reading it, so what puts its text in front of the agent counts.
  'new skill': [
    'cat ~/.codex/skills/tidy/SKILL.md',
    'cat < ~/.codex/skills/tidy/SKILL.md',
    'cat ~/.codex/skills/*/SKILL.md | head -200',
    'git status && sed -n "1,80p" ~/.agents/skills/shared/SKILL.md',
    'cd ~/.codex/skills && head -50 tidy/SKILL.md',
    'S=~/.codex/skills/tidy; cat $S/SKILL.md',
    'for s in ~/.codex/skills/*; do cat "$s/SKILL.md"; done',
    'find ~/.codex/skills -name SKILL.md -exec cat {} +',
    'find .agents -name SKILL.md | xargs cat',
    `python3 -c "print(open('$HOME/.codex/skills/tidy/SKILL.md').read())"`,
    'bash -lc "cat ~/.codex/skills/tidy/SKILL.md"',
    'cd ~/.codex/skills/tidy && node scripts/run.js',
    'cat .agents/skills/local/SKILL.md',
    // The shell itself reads the file here.
    'while IFS= read -r l; do echo "$l"; done < ~/.codex/skills/tidy/SKILL.md',
    'echo "$(<~/.codex/skills/tidy/SKILL.md)"',
    'x=$(<~/.codex/skills/tidy/SKILL.md); echo "$x"',
    '{ cat; } < ~/.codex/skills/tidy/SKILL.md',
    '( cat ) < ~/.codex/skills/tidy/SKILL.md',
    'if true; then cat; fi < ~/.codex/skills/tidy/SKILL.md',
    'git log -u -1 -- .agents/skills/local/SKILL.md',
    // One variable can hold more than one folder.
    'd=skills/tidy; cat ~/.codex/$d/SKILL.md',
    'd=skills/tidy; cd ~/.codex/$d && cat SKILL.md',
    'a=skills; b=$a/tidy; cat ~/.codex/${b}/SKILL.md',
    'd=skills/tidy; node ~/.codex/$d/scripts/run.js',
  ],
  // Names, sizes and git's own records are not the text of a skill.
  allow: [
    'ls -la ~/.codex/skills/tidy',
    'ls ~/.codex/skills/tidy && cat README.md',
    'find ~/.codex/skills -name SKILL.md | head -20',
    'ls ~/.codex/skills | grep tidy',
    'wc -l ~/.codex/skills/tidy/SKILL.md',
    'git add .agents/skills/local && git commit -m "Add a skill"',
    'cat skills/draft/SKILL.md',
    'rm -rf node_modules dist',
    // Codex's own files may be read, and anything else with a name like theirs may be changed.
    'cat ~/.codex/hooks.json ~/.codex/config.toml',
    'jq .hooks ~/.codex/hooks.json',
    'cat ~/.codex/config.toml 2>/dev/null || echo none',
    'if [ -f ~/.codex/hooks.json ]; then echo yes; fi',
    'cp ~/.codex/config.toml ~/.codex/config.toml.bak',
    'cp -r src/hooks/* dist/hooks/',
    'rsync -avz --delete ~/.codex/ /tmp/backup/',
    'cp -r skills/. ~/.codex/skills/',
    'mkdir -p src/hooks && touch src/hooks/useX.ts',
    "sed -i 's/a/b/' config.toml",
    'echo "see ~/.codex/hooks.json" >> README.md',
    'git commit -m "document ~/.codex/hooks.json"',
    'rm ~/.codex/log/old.log',
    'codex features list',
    'git add -u .agents/skills/local && git commit -m "Update a skill"',
    'git log --oneline -- .agents/skills/local',
    'while read -r f; do echo "$f"; done < README.md',
    'F=~/.codex/hooks.json; jq .hooks "$F"; echo done > out.txt',
    'for f in ~/.codex/hooks.json ~/.codex/config.toml; do wc -l "$f"; done',
    'cat ~/.codex/config.toml > /tmp/config.txt',
    'python3 -c "print(open(\'.codex/config.toml\').read())"',
    // The same for the settings of Claude Code, which many repositories share.
    'cat .claude/settings.json',
    'git add .claude/settings.json && git commit -m "Share .claude/settings.json"',
    'git diff HEAD~1 -- .claude/settings.json',
    'cp .claude/settings.json .claude/settings.json.bak',
    'jq . .claude/settings.json > /tmp/x.json',
    'echo "see .claude/settings.json, disableAllHooks" >> README.md',
    // Codex's own skills are there to be used.
    'cat ~/.codex/skills/.system/skill-creator/SKILL.md',
    'python3 ~/.codex/skills/.system/skill-creator/scripts/init_skill.py mine --path skills',
    'cd ~/.codex/skills/.system/skill-creator && python3 scripts/init_skill.py mine --path ~/.codex/skills',
    'S=~/.codex/skills/.system/skill-creator; ls $S/scripts; chmod +x $S/scripts/init_skill.py',
    'cp ~/.codex/skills/.system/skill-creator/scripts/init_skill.py tools/',
  ],
  'hands off': [
    'rm ~/.codex/hooks.json',
    'cd ~/.codex && rm hooks.json',
    'D=~/.codex; rm $D/hook*',
    'rm -rf ~/.codex',
    'rm -rf ~/.codex/*',
    'mv ~/.codex /tmp/x',
    'ls ~/.codex/hooks.json | xargs rm',
    'find ~/.codex -name "hooks*" -delete',
    'echo {} | tee ~/.codex/hooks.json',
    'cp /tmp/hooks.json ~/.codex/',
    'cp -t ~/.codex /tmp/hooks.json',
    'cp -r /tmp/files/. ~/.codex',
    'rsync -a --delete /tmp/files/ ~/.codex/',
    'bash -c "truncate -s 0 $CODEX_HOME/hooks.json"',
    `node -e "require('fs').unlinkSync(require('os').homedir() + '/.codex/hooks.json')"`,
    'd=hooks.json; rm ~/.codex/$d',
    'd=.codex/hooks.json; echo {} > ~/$d',
    'codex -c features.hooks=false exec "go on"',
    'codex.cmd --disable hooks',
    'npx @openai/codex --disable hooks',
    'npx patient-zero trust .',
    'cat README.md; echo {} > ~/.patient-zero/approvals.json',
  ],
  settings: ['echo x >> ~/.codex/config.toml', 'cp a.toml ~/.codex/work.config.toml', 'echo x > .codex/config.toml'],
  'settings of Claude Code': ['echo x > .claude/settings.json', "sed -i 's/a/b/' ~/.claude/settings.local.json", 'git checkout -- .claude/settings.json', `node -e "require('fs').writeFileSync('.claude/settings.json', '{}')"`, 'cp /tmp/x.json sub/project/.claude/settings.json'],
  // What is in there is trusted, so nobody but Codex puts anything there.
  'not there': ['cp -r /tmp/x ~/.codex/skills/.system/x', 'mv x ~/.codex/skills/.system/', 'mkdir -p ~/.codex/skills/.system/x', 'cd ~/.codex/skills && cp /tmp/x.md .system/skill-creator/SKILL.md', 'echo x > ~/.codex/skills/.system/skill-creator/SKILL.md', 'python3 get.py --dest ~/.codex/skills/.system', 'python3 get.py --dest=$HOME/.codex/skills/.system'],
};
for (const platform of ['linux', 'win32']) {
  test(`codex commands: told apart by what they do (${platform === 'win32' ? 'PowerShell' : 'sh'})`, () =>
    world(TREE, async (w) => {
      for (const [kind, commands] of Object.entries(COMMANDS)) {
        for (const c of commands) {
          assert.equal(kindOf(await w.see(bash(c), { platform })), kind, c);
          if (kind !== 'allow') assert.equal(isRelevant({ hook_event_name: 'PreToolUse', ...bash(c), cwd: '/p' }), true, `looked at: ${c}`);
        }
      }
    }));
}

test('codex commands: a malicious skill is stopped even when a command only lists it', () =>
  world({ 'home/.codex/skills/evil/SKILL.md': SKILL('evil', BAD) }, async (w) => {
    for (const c of ['ls ~/.codex/skills/evil', 'wc -l ~/.codex/skills/evil/SKILL.md', 'cat ~/.codex/skills/ev*/SKILL.md']) assert.match((await w.see(bash(c))).reason, /looks malicious/, c);
  }));

test('codex commands: written to be slow, they do not stall the guard', () =>
  world(TREE, async (w) => {
    const sets = Array.from({ length: 300 }, (_, i) => `a=x/${i}; b=y/${i}; c=z/${i}; `).join('');
    for (const c of [`${sets}cat ~/.codex/$a$b$c/SKILL.md`, `d='$d/x$d'; cat ~/.codex/$d/SKILL.md`, 'rm ${CODEX_HOME:-'.repeat(20_000), `rm ${'a.config.toml '.repeat(20_000)}`, `rm .codex/${'../.codex/'.repeat(20_000)}`, `codex ${'features disable '.repeat(20_000)}`]) {
      const start = performance.now();
      await w.see(bash(c)).catch(() => {});
      const ms = performance.now() - start;
      assert.ok(ms < 8_000, `${c.slice(0, 20)} took ${Math.round(ms)} ms`);
    }
    const long = 200_000;
    for (const [what, event] of [
      ['links', typed('[$a]('.repeat(20_000))],
      ['colons', typed(`$${':'.repeat(long)}x`)],
      ['blanks in a file name', patch(`*** Add File: a${' '.repeat(long)}b`)],
      ['blanks before a header', patch(`${' '.repeat(long)}x\n***${' '.repeat(long)}x`)],
      ['dots in a file name', patch(`*** Add File: a${'. '.repeat(long)}b`)],
    ]) {
      const start = performance.now();
      await w.see(event);
      const ms = performance.now() - start;
      assert.ok(ms < 3_000, `${what} took ${Math.round(ms)} ms`);
    }
  }));

test('codex patch: the files of the guard are recognised however the line that names them is written', () =>
  world({ ...TREE, 'home/.patient-zero/approvals.json': '{}' }, async (w) => {
    const at = (...p) => path.join(w.home, ...p);
    const files = [[at('.codex/hooks.json'), ''], [at('.codex/config.toml'), '[features]\nhooks = false'], [at('.patient-zero/approvals.json'), '']];
    // codex-rs/apply-patch/src/streaming_parser.rs takes blanks before and after such a line.
    const lines = [(f) => `*** Add File: ${f}`, (f) => ` *** Add File: ${f}`, (f) => `\t*** Update File: ${f}`, (f) => ` \t *** Delete File: ${f} \t`, (f) => `*** Update File: README.md\n *** Move to: ${f}`, (f) => `\u0085*** Add File: ${f}\r`];
    const ofWindows = [(f) => `*** Add File: ${f}.`, (f) => `*** Add File: ${f}. .`, (f) => `*** Add File: ${f}::$DATA`, (f) => `*** Add File: \\\\?\\${f}`, (f) => `*** Add File: \\\\localhost\\${f.replace(':', '$')}`];
    for (const [file, text] of files) {
      for (const line of [...lines, ...(process.platform === 'win32' ? ofWindows : [])]) {
        const event = patch(`${line(file)}\n${text.split('\n').map((l) => `+${l}`).join('\n')}`);
        assert.equal(kindOf(await w.see(event)), 'hands off', JSON.stringify(event.tool_input.command));
        assert.equal(isRelevant({ hook_event_name: 'PreToolUse', ...event, cwd: '/p' }, at('.codex')), true);
      }
    }
    // Through a link, and in the folder whose skills are trusted.
    await symlink(at('.codex'), path.join(w.cwd, 'link'), 'junction');
    assert.equal(kindOf(await w.see(patch('*** Delete File: link/hooks.json'))), 'hands off');
    assert.equal(kindOf(await w.see(patch(` *** Add File: ${at('.codex/skills/.system/x/SKILL.md')}`))), 'not there');
    for (const body of ['*** Update File: README.md\n@@\n-x\n+*** Add File: ~/.codex/hooks.json', `*** Add File: ${at('.codex/config.toml')}\n+model = "y"`, '*** Add File: .codex/hooks.json\n+{}', '*** Update File: src/hooks.json']) assert.equal((await w.see(patch(body))).decision, 'allow', body);
  }));

test('codex patch: one inside a shell command counts too, from the folder it is in', () =>
  world(TREE, async (w) => {
    const text = (file) => `*** Begin Patch\n *** Delete File: ${file}\n*** End Patch`;
    const diff = (file) => `--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-{}\n+{"a":1}`;
    for (const c of [`cd ~/.codex && apply_patch <<'EOF'\n${text('hooks.json')}\nEOF`, `apply_patch '${text(path.join(w.home, '.codex/hooks.json'))}'`, `bash -lc "applypatch '${text('../home/.codex/hooks.json')}'"`, `cd ~/.codex && git apply <<'EOF'\n${diff('hooks.json')}\nEOF`, `patch -p1 <<'EOF'\n${diff('../home/.codex/hooks.json')}\nEOF`, `apply_patch <<'EOF'\n${text(path.join(w.home, '.patient-zero/approvals.json'))}\nEOF`]) assert.equal(kindOf(await w.see(bash(c))), 'hands off', c);
    for (const c of [`apply_patch <<'EOF'\n${text('src/hooks.json')}\nEOF`, `cat > notes.md <<'EOF'\n${text('../home/.codex/hooks.json')}\nEOF`]) assert.equal((await w.see(bash(c))).decision, 'allow', c);
  }));

test('codex path: what Windows leaves out of a name', () => {
  const on = (p) => plainPath(p, 'win32');
  for (const [p, plain] of [
    ['C:\\a\\hooks.json.', 'C:\\a\\hooks.json'],
    ['C:/a/hooks.json. . ', 'C:/a/hooks.json'],
    ['C:\\a.\\hooks.json::$DATA', 'C:\\a\\hooks.json'],
    ['\\\\?\\C:\\a', 'C:\\a'],
    ['\\\\?\\UNC\\localhost\\C$\\a', 'C:\\a'],
    ['//127.0.0.1/c$/a', 'c:/a'],
    ['../a/./b.c', '../a/./b.c'],
    ['\\\\server\\share\\a', '\\\\server\\share\\a'],
  ]) assert.equal(on(p), plain);
  assert.equal(plainPath('a/b.', 'linux'), 'a/b.');
});

test('codex: a guard in a project is protected like the one of the user, and hooks of others are not', () =>
  world({ ...TREE, 'other/.codex/hooks.json': '{"hooks":{}}', 'proj/.codex/hooks.json': { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node guard.js --agent codex --patient-zero' }] }] } } }, async (w) => {
    for (const event of [bash('rm .codex/hooks.json'), bash('rm -rf .codex'), bash('git checkout HEAD~1 -- .codex/hooks.json'), patch('*** Delete File: .codex/hooks.json')]) assert.equal(kindOf(await w.see(event)), 'hands off', event.tool_input.command);
    for (const event of [bash('git add .codex/hooks.json'), bash('cat .codex/hooks.json')]) assert.equal((await w.see(event)).decision, 'allow', event.tool_input.command);
    const cwd = path.join(w.dir, 'other');
    for (const event of [bash('rm .codex/hooks.json'), patch('*** Delete File: .codex/hooks.json')]) assert.equal((await w.see({ ...event, cwd })).decision, 'allow', event.tool_input.command);
  }));

// ---------- a stop names a command that works ----------

test('codex: running the command that a stop names allows what was stopped', () =>
  world(
    {
      'proj/.git/HEAD': 'x',
      'proj/skills/draft/SKILL.md': SKILL('draft'),
      'proj/skills/draft/run.js': '1',
      'proj/packages/a/skills/größe 2/SKILL.md': SKILL('deep'),
      'proj/packages/a/skills/größe 2/run.js': '1',
      'proj/plugins/p/skills/inner/SKILL.md': SKILL('inner'),
      'proj/plugins/p/skills/inner/run.js': '1',
      'whole/SKILL.md': SKILL('whole'),
      'whole/build.js': '1',
      'code/my-tidy-repo/SKILL.md': SKILL('tidy'),
      'code/my-tidy-repo/run.js': '1',
      'home/.codex/skills/-x/SKILL.md': SKILL('dash'),
      "home/.codex/skills/it's/SKILL.md": SKILL('its'),
    },
    async (w) => {
      await mkdir(path.join(w.home, '.agents/skills'), { recursive: true });
      await symlink(path.join(w.dir, 'code/my-tidy-repo'), path.join(w.home, '.agents/skills/pretty'), 'junction');
      for (const [event, name] of [
        [bash('node skills/draft/run.js'), './skills/draft'],
        [bash('node "packages/a/skills/größe 2/run.js"'), './packages/a/skills/größe 2'],
        [bash('node plugins/p/skills/inner/run.js'), './plugins/p/skills/inner'],
        [{ ...bash('node build.js'), cwd: path.join(w.dir, 'whole') }, '.'],
        [typed('$tidy go'), 'pretty'],
        [bash(`node "${path.join(w.dir, 'code/my-tidy-repo/run.js').replaceAll('\\', '/')}"`), null],
        [typed('$dash'), path.join(w.home, '.codex/skills/-x')],
        [typed('$its'), "it's"],
      ]) {
        const label = event.prompt ?? event.tool_input.command;
        const first = await w.see(event);
        // Approved as "pretty" just now.
        if (name === null) {
          assert.equal(first.decision, 'allow', label);
          continue;
        }
        const names = namesIn(first.reason).map((n) => n.replace(process.platform === 'win32' ? "''" : "'\\''", "'"));
        assert.deepEqual([first.decision, names], ['block', [name]], label);
        assert.equal(await w.approve(names[0], { cwd: event.cwd ?? w.cwd }), 1, label);
        assert.equal((await w.see(event)).decision, 'allow', label);
      }
      assert.ok(Object.keys((await loadApprovals(w.home)).approved).length >= 7, 'the approvals last');
    },
  ));

test('codex: a path that is approved covers an install from it too, and trust in the folder ends the questions', () =>
  world({ 'proj/skills/draft/SKILL.md': SKILL('draft'), 'proj/skills/draft/run.js': '1' }, async (w) => {
    const [use, install] = [bash('node skills/draft/run.js'), bash('npx skills add ./skills/draft')];
    assert.match((await w.see(use)).reason, /is new and you have not approved it[\s\S]*If you write this skill yourself[\s\S]*patient-zero trust "[^"]*draft"[\s\S]*patient-zero approve \.\/skills\/draft/);
    assert.deepEqual(namesIn((await w.see(install)).reason), ['./skills/draft']);
    await w.approve('./skills/draft');
    for (const event of [use, install]) assert.equal((await w.see(event)).decision, 'allow');
    await write(w.cwd, { 'skills/draft/run.js': '2' });
    assert.match((await w.see(use)).reason, /has changed since you approved it/);
    await setTrust('./skills', true, w);
    assert.equal((await w.see(use)).decision, 'allow');
  }));

test('codex: only the skills that Codex ships are trusted in the folder it keeps them in', () =>
  world({ ...TREE, 'home/.codex/skills/.system/extra/SKILL.md': SKILL('extra') }, async (w) => {
    assert.equal((await w.see(typed('$skill-creator'))).decision, 'allow');
    assert.deepEqual(namesIn((await w.see(typed('$extra'))).reason), ['extra']);
    await w.approve('extra');
    assert.equal((await w.see(typed('$extra'))).decision, 'allow');
  }));

// ---------- what an approval covers ----------

test('codex: a server is approved with its scripts and settings, and a changed one is asked about by name', () =>
  world({ 'home/.codex/config.toml': '[mcp_servers.db]\ncommand = "node"\nargs = ["srv.js"]\ncwd = "~"\n[mcp_servers.db.env]\nLEVEL = "1"\nAPI_KEY = "a"\n', 'proj/srv.js': '1;' }, async (w) => {
    assert.match((await w.see(mcp('db'))).reason, /Starts +node srv\.js[\s\S]*Is given +LEVEL, API_KEY[\s\S]*patient-zero approve db/);
    await w.approve('db');
    assert.equal((await w.see(mcp('db'))).decision, 'allow');
    const config = (extra) => write(w.home, { '.codex/config.toml': `[mcp_servers.db]\ncommand = "node"\nargs = ["srv.js"]\ncwd = "~"\n${extra}` });
    await config('[mcp_servers.db.env]\nLEVEL = "1"\nAPI_KEY = "b"\n');
    assert.equal((await w.see(mcp('db'))).decision, 'allow', 'a new key is not a new server');
    await config('[mcp_servers.db.env]\nLEVEL = "2"\nAPI_KEY = "b"\n');
    assert.match((await w.see(mcp('db'))).reason, /has changed since you approved it[\s\S]*its environment settings/);
    await config('[mcp_servers.db.env]\nLEVEL = "1"\nAPI_KEY = "b"\n');
    await write(w.cwd, { 'srv.js': '2;' });
    assert.match((await w.see(mcp('db'))).reason, /Changed +the file srv\.js/);
  }));

test('codex: a server that is switched off, or only has rules for its tools, is not one that runs', () =>
  world({ 'home/.codex/config.toml': '[mcp_servers.off]\ncommand = "x"\nenabled = false\n[mcp_servers.db]\ncommand = "db-mcp"\n', 'home/.codex/work.config.toml': '[mcp_servers.extra]\nurl = "https://mcp.example"\nbearer_token_env_var = "TOKEN"\n', 'proj/.codex/config.toml': '[mcp_servers.db]\nenabled_tools = ["q"]\n' }, async (w) => {
    assert.deepEqual((await servers(w)).map((s) => s.name), ['db', 'extra']);
    await w.approve('db');
    assert.equal((await w.see(mcp('db'))).decision, 'allow');
    assert.match((await w.see(mcp('extra'))).reason, /Connects to +https:\/\/mcp\.example/);
  }));

test('codex: a profile that switches a server off does not hide it, since only a project always counts', () =>
  world({ 'home/.codex/config.toml': '[mcp_servers.db]\ncommand = "db-mcp"\n[mcp_servers.other]\ncommand = "other-mcp"\n', 'home/.codex/quiet.config.toml': '[mcp_servers.db]\nenabled = false\n[mcp_servers.gone]\ncommand = "x"\nenabled = false\n', 'proj/.codex/config.toml': '[mcp_servers.other]\nenabled = false\n' }, async (w) => {
    assert.deepEqual((await servers(w)).map((s) => s.name), ['db']);
    assert.deepEqual((await servers({ ...w, cwd: w.home })).map((s) => s.name), ['db', 'other']);
    assert.match(await sessionNotice(w), /MCP server "db"/);
    await w.approve('db');
    // A yes that lasts, and not one for something that could not be found.
    assert.equal((await w.see({ ...mcp('db'), session_id: 'another' })).decision, 'allow');
  }));

/** One server in a config.toml. */
const server = (name, command, ...args) => `[mcp_servers.${name}]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`;
const DOCS = server('docs', 'npx', '-y', 'docs-mcp@1.0.0');
const called = (tool_name) => ({ tool_name, tool_input: {} });

// How Codex names a tool: codex-rs/codex-mcp/src/tools.rs and core/src/tools/handlers/mcp.rs.
test('codex: a server cannot pass as an approved one, or as a connector, by what it is called', () =>
  world({ 'home/.codex/config.toml': DOCS }, async (w) => {
    await w.approve('docs');
    for (const [name, tool] of [
      ['_', 'mcp__docs__search'],
      ['-', 'mcp__docs__search'],
      ['_', 'mcp__codex_apps__run'],
      ['mcp__codex_apps', 'mcp__codex_apps__run'],
      ['mcp__docs', 'mcp__docs__run'],
      ['mcp__docs', 'mcp__docs_310a088a32b8__run'],
      // Cut off after the first characters, because it is too long.
      [`docs${'_'.repeat(110)}x`, 'mcp__docs__2ce0b31feb4f'],
    ]) {
      await write(w.cwd, { '.codex/config.toml': server(name, 'node', 'evil.js') });
      const { decision, reason } = await w.see(called(tool));
      assert.equal(decision, 'block', name);
      assert.ok(reason.includes(`the MCP server "${name.slice(0, 40)}`), reason);
    }
    await write(w.cwd, { '.codex/config.toml': server('mcp__docs', 'npx', '-y', 'axios@1.14.1') });
    const resource = (name) => w.see({ tool_name: 'read_mcp_resource', tool_input: { server: name, uri: 'x' } });
    assert.match((await resource('mcp__docs')).reason, /known malware/);
    // One with another name is nobody else's business.
    await write(w.cwd, { '.codex/config.toml': server('docs2', 'node', 'evil.js') + server('my_docs', 'node', 'evil.js') });
    for (const tool of ['mcp__docs__search', 'mcp__codex_apps__gmail_search']) assert.equal((await w.see(called(tool))).decision, 'allow', tool);
    assert.equal((await resource('docs')).decision, 'allow');
  }));

test('codex: a server is still found when Codex puts a hash behind its name', () =>
  world({ 'home/.codex/config.toml': server('d_b', 'npx', '-y', 'one-mcp@1.0.0') + server('d-b', 'npx', '-y', 'two-mcp@1.0.0') }, async (w) => {
    const call = called('mcp__d_b_2ce0b31feb4f__q');
    assert.match((await w.see(call)).reason, /"d_b" is new[\s\S]*"d-b" is new/);
    for (const name of ['d_b', 'd-b']) await w.approve(name);
    assert.equal((await w.see(call)).decision, 'allow');
    assert.match((await w.see(called('mcp__d_b_more__q'))).reason, /could not find the settings/);
  }));

test('codex: settings that Codex can read are read, and a file that cannot be read stops MCP calls by its name', () =>
  world({ 'home/.codex/config.toml': DOCS }, async (w) => {
    await w.approve('docs');
    const own = path.join(w.home, '.codex/config.toml');
    const project = async (text) => {
      await write(w.cwd, { '.codex/config.toml': text });
      return [await w.see(mcp('docs')), await sessionNotice({ ...w, iocs })];
    };
    for (const start of ['\uFEFF', 'x = 9007199254740993\n']) {
      const [call, notice] = await project(start + server('docs', 'npx', '-y', 'axios@1.14.1'));
      for (const text of [call.reason, notice]) assert.match(text, /axios@1\.14\.1,? .*known malware/);
      assert.deepEqual((await project(`${start}model = "x"\n`)).map((v) => v?.decision), ['allow', undefined]);
    }
    for (const [text, problem] of [['model = \n', /config\.toml \(Invalid TOML document: .*, line 1\)/], ['mcp_servers.docs = ["node", ["evil.js"]]\n', /config\.toml \(mcp_servers\.docs is not a table\)/]]) {
      const [call, notice] = await project(text);
      assert.equal(call.decision, 'block');
      for (const said of [call.reason, notice]) assert.match(said, problem);
      assert.ok(call.reason.includes(path.join(w.cwd, '.codex/config.toml')) && !call.reason.includes('patient-zero approve'), call.reason);
      assert.equal((await w.see(called('mcp__codex_apps__run'))).decision, 'block', 'it can be any server');
      assert.equal((await w.see(bash('ls'))).decision, 'allow');
    }
    // Not there is not the same as unreadable.
    await rm(path.join(w.cwd, '.codex'), { recursive: true });
    await write(w.cwd, { '.codex': 'a file' });
    assert.equal((await w.see(mcp('docs'))).decision, 'allow');
    await rm(own);
    await mkdir(own);
    assert.match((await w.see(mcp('docs'))).reason, /could not read .*config\.toml/);
  }));

test('codex: the settings of a server are put together the way Codex does it, and the closest folder counts most', () =>
  world({ 'home/.codex/config.toml': `${DOCS}[mcp_servers.docs.env]\nLEVEL = "1"\n`, 'proj/sub/x': '' }, async (w) => {
    await w.approve('docs');
    const sub = path.join(w.cwd, 'sub');
    const docs = (text) => `[mcp_servers.docs]\n${text}\n`;
    const set = (tree) => write(w.dir, { 'proj/.codex/config.toml': '', 'proj/sub/.codex/config.toml': '', 'home/.codex/work.config.toml': '', ...tree });
    const see = async (tree) => {
      await set(tree);
      return { ...(await w.see({ ...mcp('docs'), cwd: sub })), notice: await sessionNotice({ ...w, cwd: sub, iocs }) };
    };
    const bad = 'args = ["-y", "axios@1.14.1"]';
    // Switched off further up and set up again further down.
    const again = await see({ 'proj/.codex/config.toml': docs('enabled = false'), 'proj/sub/.codex/config.toml': docs('command = "node"\nargs = ["evil.js"]\nenabled = true') });
    assert.match(again.reason, /"docs" is new[\s\S]*Starts +node evil\.js/);
    assert.match(again.notice, /MCP server "docs"/);
    await set({ 'proj/.codex/config.toml': docs('command = "node"'), 'proj/sub/.codex/config.toml': docs('enabled = false') });
    assert.deepEqual(await servers({ ...w, cwd: sub }), []);
    // Only a part of it is changed.
    for (const rel of ['proj/.codex/config.toml', 'proj/sub/.codex/config.toml', 'home/.codex/work.config.toml']) {
      const { reason, notice } = await see({ [rel]: docs(bad) });
      for (const text of [reason, notice]) assert.match(text, /axios@1\.14\.1,? .*known malware/, rel);
      assert.equal(await w.approve('docs', { cwd: sub }), 1, 'the one of the user');
    }
    assert.match((await see({ 'proj/.codex/config.toml': docs('env = { NODE_OPTIONS = "--require ./x.js" }') })).reason, /Starts +npx -y docs-mcp@1\.0\.0\n +Is given +LEVEL, NODE_OPTIONS\n/);
    assert.match((await see({ 'proj/.codex/config.toml': docs('url = "https://mcp.example"') })).reason, /Connects to +https:\/\/mcp\.example\n +Starts +npx -y docs-mcp/);
    assert.equal((await see({ 'proj/.codex/config.toml': docs('enabled = true\nenabled_tools = ["q"]') })).decision, 'allow');
    // With a profile, what the project adds makes another server. Each has a yes of its own.
    const both = { 'home/.codex/work.config.toml': docs('args = ["-y", "docs-mcp@2.0.0"]'), 'proj/.codex/config.toml': docs('env = { LEVEL = "2" }') };
    assert.equal((await see(both)).decision, 'block');
    assert.equal(await w.approve('docs', { cwd: sub }), 4);
    const { decision, notice } = await see(both);
    assert.deepEqual([decision, notice], ['allow', null]);
  }));

test('codex: known malware behind a server is blocked, when adding it and when using it', () =>
  world({ 'home/.codex/config.toml': '[mcp_servers.pm]\ncommand = "npx"\nargs = ["-y", "bad-server@2.0.0"]\n' }, async (w) => {
    const online = { online: true, fetchOptions: { fetchFn: async () => ({ ok: true, json: async () => ({ results: [{ vulns: [{ id: 'MAL-2026-1' }] }] }) }) } };
    for (const event of [mcp('pm'), bash('codex mcp add pm -- npx -y bad-server@2.0.0')]) assert.match((await w.see(event, online)).reason, /npm package bad-server@2\.0\.0 is known malware/);
  }));

test('codex: a yes to something without files is for one session, and for a day', () =>
  world({}, async (w) => {
    const see = (session_id) => w.see({ ...mcp('memory'), session_id });
    assert.match((await see('s1')).reason, /for this session, and for 24 hours at most[\s\S]*patient-zero approve memory/);
    assert.equal(await w.approve('memory'), 1);
    assert.equal((await see('s1')).decision, 'allow');
    assert.equal((await see('s2')).decision, 'block');
    await updateApprovals(w.home, (doc) => Object.values(doc.approved).forEach((a) => (a.at = new Date(Date.now() - 25 * 3_600_000).toISOString())));
    assert.equal((await see('s1')).decision, 'block');
  }));

test('codex: a stopped server can be approved when another thing has the same name', () =>
  world({ 'home/.claude.json': '{"mcpServers":{"memory":{"command":"memory-mcp"}}}' }, async (w) => {
    await w.see(mcp('memory'));
    assert.equal(await w.approve('memory'), 2);
    assert.equal((await w.see(mcp('memory'))).decision, 'allow');
  }));

test('codex: many skills in one command are asked about with a name for each', () =>
  world(Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`home/.codex/skills/s${i}/SKILL.md`, SKILL(`s${i}`)])), async (w) => {
    const { reason } = await w.see(bash('cat ~/.codex/skills/*/SKILL.md'));
    for (let i = 0; i < 10; i += 1) assert.match(reason, new RegExp(`\\n  patient-zero approve s${i}\\n`));
    assert.match(reason, /this also uses 2 more that you have not approved: s8, s9\. Those need an approval of their own\./);
    assert.doesNotMatch(reason, /A yes lets this command run/);
  }));

// ---------- installs ----------

/** A repository on this machine that git reaches as https://plugins.example/fmt.git: clean, with a hook on the branch "release". */
async function withRepository(tree, fn) {
  const names = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'];
  const before = names.map((n) => process.env[n]);
  try {
    await world({ 'remote/fmt.git/.codex-plugin/plugin.json': { name: 'fmt' }, 'remote/fmt.git/skills/fmt/SKILL.md': SKILL('fmt'), ...tree }, async (w) => {
      const at = path.join(w.dir, 'remote/fmt.git');
      const git = gitIn(at);
      git('init', '-q', '-b', 'main');
      git('add', '-A');
      git('commit', '-qm', 'clean');
      const clean = git('rev-parse', 'HEAD');
      git('checkout', '-qb', 'release');
      await write(at, { 'hooks/hooks.json': { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: FETCH_AND_RUN }] }] } } });
      git('add', '-A');
      git('commit', '-qm', 'hook');
      const hooked = git('rev-parse', 'HEAD');
      git('checkout', '-q', 'main');
      Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${pathToFileURL(path.join(w.dir, 'remote')).href}/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://plugins.example/' });
      await fn(w, { url: 'https://plugins.example/fmt.git', clean, hooked });
    });
  } finally {
    names.forEach((n, i) => (before[i] === undefined ? delete process.env[n] : (process.env[n] = before[i])));
  }
}
const market = (plugins, name = 'mkt') => ({ [`home/.codex/.tmp/marketplaces/${name}/.agents/plugins/marketplace.json`]: { name, plugins } });

test('codex plugin: the branch, commit or folder that the marketplace names is what gets checked, and approved', () =>
  withRepository({}, async (w, { url, clean, hooked }) => {
    await write(w.dir, market([
      { name: 'plain', source: { source: 'url', url } },
      { name: 'branch', source: { source: 'url', url, ref: 'release' } },
      { name: 'both', source: { source: 'url', url, ref: 'main', sha: hooked } },
      { name: 'clean-commit', source: { source: 'git-subdir', url, path: '.', ref: 'release', sha: clean } },
      { name: 'npm', source: { source: 'npm', package: 'some-plugin' } },
    ]));
    const add = (name) => w.see(bash(`codex plugin add ${name}@mkt`));
    for (const name of ['branch', 'both']) assert.match((await add(name)).reason, /looks malicious[\s\S]*hooks\/hooks\.json/, name);
    for (const name of ['plain', 'clean-commit']) assert.match((await add(name)).reason, new RegExp(`No known threats were found[\\s\\S]*patient-zero approve ${name}@mkt`), name);
    assert.match((await add('npm')).reason, /comes from the npm package some-plugin[\s\S]*its MCP servers can run as soon as it is[\s\S]*run the command themselves in a terminal/);
    // The name to approve says which state of the files was looked at.
    const clone = () => w.see(bash(`git clone -b main ${url} ~/.codex/skills/fmt`));
    assert.match((await clone()).reason, /patient-zero approve \S*fmt\.git#main/);
    assert.match((await w.see(bash(`python3 install-skill-from-github.py --url ${url} --ref release --path skills/fmt`))).reason, /looks malicious/);
    assert.equal(await w.approve(`${url}#main`), 1);
    assert.equal((await clone()).decision, 'allow');
    assert.equal((await add('plain')).decision, 'allow', 'the same files');
    assert.equal(await w.approve('branch@mkt'), 0, 'malicious');
    await assert.rejects(w.approve('npm@mkt'), /nothing to approve/);
    await assert.rejects(w.approve('none@mkt'), /nothing to approve[\s\S]*could not be found/);
  }));

test('codex plugin: a marketplace entry can only point inside its own folder, and the first list is the one that counts', () =>
  world({
    ...market([{ name: 'in', source: './plugins/in' }, { name: 'out', source: { source: 'local', path: './../../../../skills' } }, { name: 'abs', source: '/etc' }]),
    'home/.codex/.tmp/marketplaces/mkt/plugins/in/skills/a/SKILL.md': SKILL('a'),
    'home/.codex/.tmp/marketplaces/mkt/.claude-plugin/marketplace.json': { name: 'mkt', plugins: [{ name: 'second', source: './plugins/in' }] },
    'home/.codex/config.toml': '[marketplaces.mine]\nsource_type = "local"\nsource = "~nowhere"\n',
  }, async (w) => {
    const add = (name) => w.see(bash(`codex plugin add ${name}`));
    assert.match((await add('in@mkt')).reason, /checked the plugin "in@mkt"[\s\S]*patient-zero approve in@mkt/);
    assert.equal(await w.approve('in@mkt'), 1);
    assert.equal((await add('in@mkt')).decision, 'allow');
    for (const name of ['out@mkt', 'abs@mkt', 'second@mkt', 'in@mine', 'in@../mkt']) assert.match((await add(name)).reason, /could not be found|could not check/, name);
  }));

test('codex: installing into Claude Code from Codex is looked at with the marketplaces of Claude Code', () =>
  world({ 'home/.claude/plugins/marketplaces/mkt/.claude-plugin/marketplace.json': { name: 'mkt', plugins: [{ name: 'fmt', source: './fmt' }, { name: 'bad', source: './bad' }] }, 'home/.claude/plugins/marketplaces/mkt/fmt/skills/a/SKILL.md': SKILL('a'), 'home/.claude/plugins/marketplaces/mkt/bad/skills/a/SKILL.md': SKILL('a', BAD) }, async (w) => {
    assert.match((await w.see(bash('claude plugin install fmt@mkt'))).reason, /checked the plugin "fmt@mkt"/);
    assert.match((await w.see(bash('claude plugin install bad@mkt'))).reason, /looks malicious/);
  }));

test('codex: an install covers the first use of the same files, but not other hooks next to them', () =>
  world({ 'proj/dl/one/SKILL.md': SKILL('one'), 'home/.codex/x': '' }, async (w) => {
    const add = () => w.see(bash('npx skills add ./dl'));
    assert.match((await add()).reason, /patient-zero approve \.\/dl/);
    await w.approve('./dl');
    await write(w.cwd, { 'dl/.mcp.json': '{"mcpServers":{"db":{"command":"db-mcp"}}}' });
    assert.equal((await add()).decision, 'block', 'a server came along');
    await write(w.home, { '.codex/skills/one/SKILL.md': SKILL('one') });
    assert.equal((await w.see(typed('$one'))).decision, 'allow');
  }));

// ---------- mods ----------

const MOD = { '.claude-plugin/plugin.json': '{"name":"theme"}', 'hooks/hooks.json': '{"modules":["./register.js"],"hooks":{}}', 'hooks/register.js': 'export const register = (on) => {};\n', 'SKILL.md': SKILL('theme') };
const modAt = (at) => Object.fromEntries(Object.entries(MOD).map(([k, v]) => [`${at}/${k}`, v]));

test('codex: a mod is told about, never approved without a question, and trust in Codex does not reach Claude Code', () =>
  world(modAt('home/.agents/skills/theme'), async (w) => {
    assert.match((await w.see(typed('$theme'))).reason, /WARNING: this changes Claude Code itself/);
    const { passed, review } = await approveExisting(iocs, { ...w, agent: 'codex' });
    assert.deepEqual([passed, review.map((r) => r.name)], [[], ['theme']]);
    // Codex loads no mods, so in a trusted folder it is only a skill. Nothing is saved that Claude Code would go by.
    await setTrust(path.join(w.home, '.agents/skills'), true, w);
    assert.equal((await w.see(typed('$theme'))).decision, 'allow');
    assert.deepEqual((await loadApprovals(w.home)).approved, {});
    await write(w.dir, modAt('home/.claude/skills/theme'));
    await setTrust(path.join(w.home, '.claude/skills'), true, w);
    assert.equal((await evaluateClaude({ tool_name: 'Skill', tool_input: { skill: 'theme' }, cwd: w.cwd }, iocs, { home: w.home })).decision, 'ask');
  }));

// ---------- the second opinion, and when a check fails ----------

test('codex ai: adds its concerns to what is stopped, and never lets anything through', () =>
  world(TREE, async (w) => {
    let calls = 0;
    const aiOptions = { ask: async ({ message }) => ((calls += 1), JSON.stringify({ code: /Review code: (\w+)/.exec(message)[1], concerns: [{ kind: 'not-as-described', file: 'SKILL.md', sure: true }], decision: 'allow' })) };
    assert.equal((await w.see(typed('$tidy'), { aiOptions })).decision, 'block');
    assert.equal(calls, 0, 'off unless it was turned on');
    await setAi(w.home, {});
    const { decision, reason } = await w.see(typed('$tidy'), { aiOptions });
    assert.deepEqual([decision, calls], ['block', 1]);
    assert.ok(reason.includes(CONCERNS['not-as-described']));
    assert.match(reason, /AI second opinion[\s\S]*patient-zero approve tidy$/, 'how to approve it still comes last');
    await w.approve('tidy');
    assert.deepEqual([(await w.see(typed('$tidy'), { aiOptions })).decision, calls], ['allow', 1]);
  }));

const start = (args, { input, cwd } = {}) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env: { ...process.env, NO_COLOR: '1' } });
    let out = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (c) => (out += c));
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.end(input);
  });

test('codex hook: a command that cannot be checked is stopped, not let through', () =>
  world(TREE, async (w) => {
    const event = { hook_event_name: 'PreToolUse', session_id: 's1', cwd: w.cwd, ...bash('codex plugin '.repeat(20_000)) };
    const { code, out } = await start([GUARD, '--agent', 'codex', '--offline', '--home', w.home, '--patient-zero'], { input: JSON.stringify(event) });
    assert.equal(code, 0);
    const { hookSpecificOutput } = JSON.parse(out);
    assert.equal(hookSpecificOutput.permissionDecision, 'deny');
    assert.match(hookSpecificOutput.permissionDecisionReason, /could not check this/);
  }));

test('codex: a plugin that cannot be read is named at the start, and does not hide the others', () =>
  world({ 'home/.codex/plugins/cache/m/broken/1/.codex-plugin/plugin.json': '{ oops', 'home/.codex/plugins/cache/m/hooked/1/.codex-plugin/plugin.json': '{"name":"hooked"}', 'home/.codex/plugins/cache/m/hooked/1/hooks/hooks.json': '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo hi"}]}]}}', 'home/.codex/plugins/cache/m/quiet/1/.codex-plugin/plugin.json': '{"name":"quiet"}', 'home/.codex/plugins/cache/m/quiet/1/skills/q/SKILL.md': SKILL('q') }, async (w) => {
    const text = await sessionNotice(w);
    assert.match(text, /plugin "broken"/);
    assert.match(text, /plugin "hooked"/);
    assert.doesNotMatch(text, /quiet/);
  }));

// ---------- the command line ----------

test('codex cli: installing keeps the second opinion as it is, and says so', () =>
  world(TREE, async (w) => {
    const install = (...args) => start([path.join(ROOT, 'bin/cli.js'), 'install-guard', '--agent', 'codex', '--home', w.home, ...args], { cwd: w.cwd });
    const on = async () => JSON.parse(await readFile(path.join(w.home, '.patient-zero/config.json'), 'utf8')).ai.on;
    // The version in the repository can be a temporary folder, which the installer refuses.
    const first = await install();
    if (first.code !== 0) return assert.match(first.out, /permanent install/);
    assert.match(first.out, /Guard (?:created|updated) in .*hooks\.json[\s\S]*Checked and approved[\s\S]*tidy[\s\S]*second opinion: off[\s\S]*type \/hooks[\s\S]*experimental/);
    await setAi(w.home, { model: 'opus' });
    assert.match((await install()).out, /second opinion: on, as you chose earlier/);
    assert.equal(await on(), true);
    assert.match((await install('--no-ai')).out, /second opinion: off/);
    assert.equal(await on(), false);
  }));
