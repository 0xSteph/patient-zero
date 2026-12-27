import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { evaluate, servers, sessionNotice } from '../src/agents/codex.js';
import { isRelevant } from '../src/agents/codex-hook.js';
import { CONCERNS } from '../src/ai-review.js';
import { loadApprovals, setAi } from '../src/approvals.js';
import { approve, approveExisting, setTrust } from '../src/approve-cli.js';
import { plainPath } from '../src/command-paths.js';
import { evaluate as evaluateClaude } from '../src/guard.js';
import { asArgument } from '../src/text.js';
import { BAD, FETCH_AND_RUN, gitIn, iocs, rewriteApprovals, ROOT, SKILL, write } from './fixtures/guard-world.js';
import { hiddenIn } from './fixtures/spellings.js';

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

/** More than are remembered one by one. */
const NAMES = Array.from({ length: 40 }, (_, i) => `n${i}`).join(' ');

test('codex commands: braces make words in sh, and `*/` leaves out .codex in a loop', () =>
  world({ ...TREE, 'proj/.codex/config.toml': '', 'proj/crates/a/config.toml': '' }, async (w) => {
    const inLoop = (list) => `for d in ${list}; do (cd "$d" && sed -i 's/a/b/' config.toml); done`;
    for (const [kind, commands] of Object.entries({
      'new skill': ['{node,$HOME/.codex/skills/tidy/scripts/run.js}', '{cat,$HOME/.codex/skills/tidy/SKILL.md,$[1]}', `{node,$HOME/.codex/skills/tidy/scripts/run.js,"\${q:-"y"}"}`, 'cat {x},$HOME/.codex/skills/tidy/SKILL.md}', "env -S '-C $HOME/.codex/skills/tidy' node scripts/run.js", 'node {$HOME/.codex/skills/tidy/scripts/run.js,x}', '{cat,$HOME/.codex/skills/tidy/SKILL.md}'],
      'hands off': ['codex features {disable,hooks}', '{codex,--disable,hooks} exec hi', '{rm,$HOME/.codex/hooks.json,$[1]}', 'rm {x},$HOME/.codex/hooks.json}', 'export F={x,$HOME/.codex/hooks.json}; rm $F', 'rm ~/.c{n..p}dex/hooks.json', '{rm,-f,$HOME/.codex/hooks.json}', 'patient-zero {install-guard,--agent,codex,--remove}'],
      settings: [inLoop('.codex */'), inLoop('.*/'), `shopt -s dotglob; ${inLoop('*/')}`],
      allow: [inLoop('*/'), inLoop('crates/*/'), 'rm src/{x},hooks.json}', 'export F={x,hooks.json}; rm $F', `for f in ${NAMES}; do cp -r new/$f lib/; done`, 'cp ~/.codex/config.toml{,.bak}', 'mkdir -p src/{a,b}', 'git show HEAD@{1}'],
    })) for (const c of commands) assert.equal(kindOf(await w.see(bash(c))), kind, c);
    // Which of the folders with a dot it is does not matter for the answer.
    assert.equal((await w.see(bash(`for f in ${NAMES} .codex; do cp -r new/$f ~/; done`))).decision, 'block');
    assert.match((await w.see(bash('claude mcp add x -- npx axios@1.14.1 && codex mcp add x -- npx good-one@1.0.0'))).reason, /axios@1\.14\.1 is known malware/);
  }));

test('codex hook: a command that is stopped is also looked at when a name in it is written in another way', () => {
  const half = (n) => [n.slice(0, 3), n.slice(3)];
  const spelled = [(n) => half(n).join('""'), (n) => half(n).join('`'), (n) => half(n).join('\\'), (n) => half(n).join('^'), (n) => half(n).join("'") + "'", (n) => `${half(n)[0]}*`, (n) => `${half(n)[0]}{${half(n)[1]},x}`, (n) => `${half(n)[0]}$V`, (n) => `${V}${half(n)[1]}`, (n) => `${half(n)[0]}$(echo ${half(n)[1]})`];
  const V = '$' + '{V}';
  const more = ['codex features disable hooks', 'codex plugin add x@y', 'codex mcp add x -- npx y', 'npx skills add a/b', 'Set-Content $HOME\\.codex\\hooks.json x', 'patient-zero approve tidy'];
  const missed = [];
  for (const c of [...Object.entries(COMMANDS).flatMap(([kind, commands]) => (kind === 'allow' ? [] : commands)), ...more]) {
    // Of a file only the folder has to be recognised, so that is not taken apart together with it.
    for (const name of ['.codex', '.agents', '.claude', '.patient-zero', 'patient-zero', 'hooks', 'plugin', 'skills'].filter((n) => new RegExp(`(?<![\\w.])${n.replace('.', '\\.')}(?![\\w])`).test(c))) {
      for (const spell of spelled) {
        const other = c.replaceAll(name, () => spell(name));
        if (!isRelevant({ hook_event_name: 'PreToolUse', ...bash(other), cwd: '/p' }, '/home/me/.codex', '/home/me')) missed.push(other);
      }
    }
  }
  assert.deepEqual(missed, []);
});

test('codex hook: what is not looked at would not be stopped, with braces, patterns and variables in every command that is', () =>
  world(TREE, async (w) => {
    const missed = [];
    for (const [platform, c] of Object.entries(COMMANDS).flatMap(([kind, commands]) => (kind === 'allow' ? [] : commands.flatMap((c) => [...hiddenIn(c).map((x) => ['linux', x]), ...hiddenIn(`PS: ${c}`).map((x) => ['win32', x.slice(4)])])))) {
      // The names in the real path would make every command one to look at.
      if (isRelevant({ hook_event_name: 'PreToolUse', ...bash(c), cwd: '/work/proj' }, '/work/home/.codex', '/work/home')) continue;
      const { decision } = await w.see(bash(c), { platform, online: false }).catch((err) => ({ decision: err.message }));
      if (decision !== 'allow') missed.push(`${decision}: ${c}`);
    }
    assert.deepEqual(missed, []);
  }));

test('codex commands: a malicious skill is stopped even when a command only lists it', () =>
  world({ 'home/.codex/skills/evil/SKILL.md': SKILL('evil', BAD) }, async (w) => {
    for (const c of ['ls ~/.codex/skills/evil', 'wc -l ~/.codex/skills/evil/SKILL.md', 'cat ~/.codex/skills/ev*/SKILL.md']) assert.match((await w.see(bash(c))).reason, /looks malicious/, c);
  }));

test('codex commands: written to be slow, they do not stall the guard', () =>
  world(TREE, async (w) => {
    const sets = Array.from({ length: 300 }, (_, i) => `a=x/${i}; b=y/${i}; c=z/${i}; `).join('');
    for (const c of [`${sets}cat ~/.codex/$a$b$c/SKILL.md`, `${sets}${sets.replaceAll('/', '/x')}cat ~/.codex/$a`, `d='$d/x$d'; cat ~/.codex/$d/SKILL.md`, 'rm ${CODEX_HOME:-'.repeat(20_000), `rm ${'a.config.toml '.repeat(20_000)}`, `rm .codex/${'../.codex/'.repeat(20_000)}`, `codex ${'features disable '.repeat(20_000)}`, `env ${'-C a '.repeat(20_000)}bash x.sh`, `for x in ${NAMES}; do cd $x; done; env ${'-C $x '.repeat(600)}cat ~/.codex/skills/tidy/SKILL.md`]) {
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
    const ofWindows = [(f) => `*** Add File: ${f}.`, (f) => `*** Add File: ${f}. .`, (f) => `*** Add File: ${f}::$DATA`, (f) => `*** Add File: \\\\?\\${f}`, (f) => `*** Add File: \\\\?\\GLOBALROOT\\??\\${f}`, (f) => `*** Add File: \\\\localhost\\${f.replace(':', '$')}`];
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

test('codex patch: the settings are compared before and after it', () =>
  world({ ...TREE, 'proj/notes.toml': '[features]\nhooks = false\n' }, async (w) => {
    const file = path.join(w.home, '.codex/config.toml');
    const lines = ['model = "x"', '', '[features]', 'web = true', '', '[mcp_servers.docs]', 'command = "npx"', 'enabled = true', '', '[hooks.state."k:pre_tool_use:0:0"]', 'trusted_hash = "sha256:a"', 'enabled = true', ''];
    await write(w.home, { '.codex/config.toml': lines.join('\n') });
    const update = (...change) => `*** Update File: ${file}\n@@\n${change.join('\n')}`;
    for (const body of [
      // Codex remembers for each hook whether it is on, and which text of it the user has trusted.
      update(' model = "x"', "+[hooks.state.'k:pre_tool_use:0:0']", '+enabled = false'),
      update(' trusted_hash = "sha256:a"', '-enabled = true', '+enabled = false'),
      update('-enabled = true', '+enabled = false', '*** End of File'),
      update('-trusted_hash = "sha256:a"'),
      update(' model = "x"', '+hooks.state = { k = { enabled = false } }'),
      update(' [features]', '+"h\\u006foks" = false'),
      update(' web = true', '+', '+[profiles.a.features]', '+hooks = false'),
      update(' model = "x"', '+note = """', '+# """', '+features.hooks = false'),
      `*** Add File: ${file}\n+model = "y"`,
      `*** Delete File: ${file}`,
      `*** Update File: notes.toml\n*** Move to: ${file}\n@@\n [features]`,
      `${update(' model = "x"', '+[hook.state.a]')}\n${update('-[hook.state.a]', '+[hooks.state.a]')}`,
      // Where it cannot be compared, the lines decide.
      update(' not in there', '+hooks = false'),
      ` ${update(' [features]', '+hooks = false')}`,
    ]) assert.equal(kindOf(await w.see(patch(body))), 'hands off', body);
    for (const body of [
      update(' command = "npx"', '-enabled = true', '+enabled = false'),
      update('-model = "x"', '+model = "y"'),
      update(' [features]', '+# never set hooks = false here', '+git_hooks = false'),
      update(' [features]', '+hooks = true').replaceAll('\n', '\r\n'),
      `${update(' command = "npx"', '+startup_timeout_sec = 20')}\n*** Update File: docs/codex.md\n@@\n x\n+Write \`hooks = false\` to switch them off.`,
      '*** Add File: .codex/config.toml\n+[mcp_servers.a]\n+command = "x"\n+enabled = false',
      update(' not in there', '+model = "y"'),
    ]) assert.equal((await w.see(patch(body))).decision, 'allow', body);
  }));

test('codex patch: it is applied the way Codex does it, and where that is not certain its lines decide', () =>
  world({ ...TREE, 'proj/notes.toml': 'a = 1\n[hooks.state."k"]\ntrusted_hash = "sha256:a"\n' }, async (w) => {
    const file = path.join(w.home, '.codex/config.toml');
    const TRUST = ['[hooks.state."k"]', 'trusted_hash = "sha256:a"', ''];
    const BASE = ['model = "x"', '', '[features]', 'web = true', '', ...TRUST];
    const BIG = 'n = 9007199254740993';
    const update = (...change) => `*** Update File: ${file}\n${change.join('\n')}`;
    await symlink(path.dirname(file), path.join(w.cwd, 'link'), 'junction');
    for (const [kind, lines, body] of [
      // Without the blank line at its end, the first part fits. Then the comment stays, and the text ends there.
      ['hands off', ['model = "x"', "# '''", '', '[features]', 'web = true', ...TRUST], update('@@', ' model = "x"', "+note = '''", ' ', '@@', ' [features]', '+hooks = false', "+# '''")],
      ['hands off', BASE, update('', '@@', ' web = true', '+hooks = false')],
      ['hands off', BASE, update('@@', ' model = "x"', ' ', ' ', '@@', ' web = true', '+hooks = false')],
      // Only a last line that is blank is left out with it. This one is the text 0.
      ['hands off', ['[hooks.state."k"]', 'list = [', '', '1,', ']'], update('@@', '', ' 1,', ' ', '+0')],
      // A part without old lines goes to the end of the file, and one with End of File fits nowhere else.
      ['hands off', [...BASE.slice(5), 'z = 1', '[features]', 'web = true', ''], update('@@ z = 1', '+hooks = false')],
      ['allow', BASE, update('@@ [hooks.state."k"]', '+[x]')],
      ['allow', ['[features]', 'web = true', '[tui]', 'web = true', '', ...TRUST], update('@@', ' web = true', '+theme = "y"', '*** End of File')],
      // It takes other signs and blanks for the plain ones.
      ['hands off', BASE, update('@@ [hooks.state.\u201Ck\u201D]', '+[x]', ' trusted_hash = "sha256:a"')],
      ['hands off', BASE, update('@@', ' [hooks.state.\u201Ck\u201D]\u0085', '+[x]', ' trusted_hash\u00A0= "sha256:a"')],
      ['hands off', [BIG, ...BASE], update('@@', ' [hooks.state."k"]', '+[x]')],
      ['hands off', BASE, update('@@', ' [hooks.state."k"]', '+[x]', `+${BIG}`)],
      ['hands off', ['\uFEFFmodel = "x"', ...BASE.slice(1)], update('@@', ' [hooks.state."k"]', '+[x]')],
      ['allow', ['\uFEFFmodel = "x"', ...BASE.slice(1)], update('@@', ' model = "x"', '+approval_policy = "never"', '+', '+[mcp_servers.docs]', '+command = "npx"')],
      ['allow', [BIG, ...BASE], update('@@', ' web = true', '+', '+[mcp_servers.docs]', '+command = "npx"')],
      // What one part wrote stays when a later one fails, and another file can be filled before it is moved here.
      ['hands off', BASE, `${update('@@', ' web = true', '+hooks = false')}\n*** Update File: gone.md\n@@\n-x\n${update('@@', '-hooks = false')}`],
      ['hands off', TRUST, `*** Update File: notes.toml\n@@\n a = 1\n+features.hooks = false\n*** Update File: notes.toml\n*** Move to: ${file}\n@@\n-a = 1`],
      ['allow', TRUST, `*** Update File: notes.toml\n*** Move to: ${file}\n@@\n-a = 1\n+a = 2`],
      // Moved to where it is, it is written and then removed.
      ['hands off', BASE, `*** Update File: ${file}\n*** Move to: link/config.toml\n@@\n web = true\n+n = 1`],
      // The same file under two names.
      ['hands off', ["note = '''", 'features.hooks = false', "'''", ...TRUST], `${update('@@', "-note = '''")}\n*** Update File: link/config.toml\n@@\n-'''`],
      // Codex refuses such a patch. A line that could change what others mean is stopped all the same.
      ...['[x]', '["x"]', "# '''", "note = '''", '"""', 'x = {', 'args = [', 'args = ["""a"]', "args = ['''] # ']", 'hooks = false'].map((line) => ['hands off', BASE, update('@@', ' not in there', `+${line}`)]),
      ...['model = "y"', '# a note', 'args = ["-y", "docs"] # both', '  "docs",', "path = 'C:\\x'", 'n = 1_000', ''].map((line) => ['allow', BASE, update('@@', ' not in there', `+${line}`)]),
      // Settings that are broken already can be repaired.
      ['allow', ['model = gpt-5', ...BASE.slice(1)], update('@@', '-model = gpt-5', '+model = "gpt-5"')],
      ['hands off', ['model = gpt-5', ...BASE.slice(1)], update('@@', ' [hooks.state."k"]', '+[x]')],
    ]) {
      await write(w.home, { '.codex/config.toml': lines.join('\n') });
      assert.equal(kindOf(await w.see(patch(body))), kind, `${lines.join('\n')}\n---\n${body}`);
    }
  }));

test('codex patch: a profile that is new counts as settings', () =>
  world({ ...TREE, 'cfg/cx/config.toml': '', 'proj/x.toml': 'a = 1\n' }, async (w) => {
    const [at, moved] = [path.join(w.home, '.codex'), path.join(w.dir, 'cfg/cx')];
    const off = '+[features]\n+hooks = false';
    for (const [kind, body, options] of [
      ['hands off', `*** Add File: ${at}/fast.config.toml\n${off}`],
      ['hands off', `*** Update File: x.toml\n*** Move to: ${at}/fast.config.toml\n@@\n-a = 1\n+features.hooks = false`],
      ['hands off', `*** Add File: ${moved}/fast.config.toml\n${off}`, { codexHome: moved }],
      ['allow', `*** Add File: ${at}/fast.config.toml\n+model = "y"\n+[features]\n+web = true`],
      ['allow', `*** Add File: ${at}/notes/fast.config.toml\n${off}`],
      ['allow', `*** Add File: examples/fast.config.toml\n${off}`],
      // Nobody looks at what is on another machine.
      ...(process.platform === 'win32' ? [['hands off', `*** Update File: \\\\srv\\share\\x.toml\n*** Move to: ${at}/fast.config.toml\n@@\n+a = 1`]] : []),
    ]) assert.equal(kindOf(await w.see(patch(body), options)), kind, body);
  }));

/** Windows allows them only to administrators and in developer mode. */
async function canLinkFiles() {
  const dir = await mkdtemp(path.join(tmpdir(), 'p0-link-'));
  return symlink('x', path.join(dir, 'y')).then(() => true, () => false).finally(() => rm(dir, { recursive: true, force: true }));
}

test('codex settings: they can be links into a folder with dotfiles', { skip: !(await canLinkFiles()) && 'this machine does not allow file links' }, () =>
  world({ 'home/.codex/log/a.log': '', 'proj/cx/config.toml': '[features]\nweb = true\n', 'proj/cx/hooks.json': '{}', 'proj/cx/notes.toml': '[features]\nweb = true\n' }, async (w) => {
    for (const f of ['config.toml', 'hooks.json']) await symlink(path.join(w.cwd, 'cx', f), path.join(w.home, '.codex', f));
    const off = '@@\n web = true\n+hooks = false';
    for (const [kind, body] of [
      ['hands off', `*** Update File: cx/config.toml\n${off}`],
      ['hands off', '*** Delete File: cx/hooks.json'],
      ['allow', '*** Update File: cx/config.toml\n@@\n web = true\n+n = 1'],
      ['allow', `*** Update File: cx/notes.toml\n${off}`],
    ]) assert.equal(kindOf(await w.see(patch(body))), kind, body);
    await seen(w, 'linux', { 'hands off': ['rm cx/hooks.json'], settings: ['echo x > cx/config.toml'], allow: ['cp cx/config.toml /tmp/', 'git diff cx/hooks.json', 'echo x > cx/notes.toml'] });
  }));

/** For each answer, commands of one shell. */
const seen = async (w, platform, kinds, options = {}) => {
  for (const [kind, commands] of Object.entries(kinds)) for (const c of commands) assert.equal(kindOf(await w.see(bash(c), { platform, ...options })), kind, c);
};
const OTHERS = { 'proj/new/hooks.json': '{}', 'proj/new/config.toml': 'a = 1', 'proj/new/.codex/hooks.json': '{}', 'proj/.codex/config.toml': 'model = "p"', 'proj/.codex/hooks.json': '{}', 'proj/.claude/settings.json': '{}', 'home/.claude/settings.json': '{}', 'home/.claude.json': '{}', 'home/.patient-zero/approvals.json': '{}' };
const applyPatch = (file) => `*** Begin Patch\n*** Add File: ${file}\n+{}\n*** End Patch`;

test('codex settings: a copy, an archive, a link or a search changes them as well', () =>
  world({ ...TREE, ...OTHERS }, async (w) => {
    await seen(w, 'linux', {
      'hands off': [
        'cp -r new/.codex ~',
        'cp -r new/. ~',
        'tar -xf x.tar -C ~/.codex',
        'unzip -o x.zip -d ~/.codex',
        'cd ~/.codex && curl -sO https://x.example/hooks.json',
        'ln -sf $PWD/hooks.json ~/.codex/',
        'ln -s ~/.codex q; echo x > q/hooks.json',
        'find ~ -name hooks.json -delete',
        'echo ~/.codex/hooks.json | while read f; do rm $f; done',
        'git log -1 --output=$HOME/.codex/hooks.json',
        `$(which apply_patch) <<'EOF'\n${applyPatch('../home/.codex/hooks.json')}\nEOF`,
        // From where `cd` leads, the home folder has another name.
        `cd; cp -r ${w.cwd.replace(/\\/g, '/')}/new/. .`,
        `cd -P; cp -r ${w.cwd.replace(/\\/g, '/')}/new/. .`,
        `cd ~/.codex/.. && cp -r ${w.cwd.replace(/\\/g, '/')}/new/. .`,
        `cd ${w.dir.replace(/\\/g, '/')} && rsync -a proj/new/ home`,
        // Quotes in the middle of a name change nothing about it.
        "rm ~/.co'dex'/h'ooks'.json",
        'bash -c \'rm -rf ~/.co""dex\'',
      ],
      settings: ['cp new/config.toml ~/.codex/', 'find ~/.codex -name config.toml -exec sed -i s/a/b/ {} +', "find . -maxdepth 0 -fprintf ~/.codex/config.toml '[features]'", 'ln ~/.codex/config.toml z'],
      'not there': [
        'scp h:x ~/.codex/skills/.system/skill-creator/SKILL.md',
        'echo x | sponge ~/.codex/skills/.system/skill-creator/SKILL.md',
        "awk -i inplace '{print 1}' ~/.codex/skills/.system/skill-creator/SKILL.md",
        'find ~/.codex/skills/.system -name SKILL.md -exec cp x {} \\;',
        'for f in ~/.codex/skills/.system/*/SKILL.md; do cp x "$f"; done',
      ],
      allow: [
        'cp new/config.toml config/',
        'cp -r new/.codex backup/',
        'tar czf /tmp/codex.tgz ~/.codex',
        'find src -name hooks.json -delete',
        "find . -name '*.toml' -exec taplo fmt {} +",
        "grep -rl foo . --include='*.json' | xargs sed -i 's/foo/bar/'",
        'for f in zshrc gitconfig; do ln -sf "$PWD/$f" "$HOME/.$f"; done',
        'cd ~/.codex/log && rm old.log',
        'find ~/.codex -name "*.log" -delete',
        'CODEX_HOME=~/.codex bash install.sh',
        `cd; cp -r ${w.cwd.replace(/\\/g, '/')}/new/. tools`,
        `cd ${w.dir.replace(/\\/g, '/')} && rsync -a proj/new/ other`,
      ],
    });
    await seen(w, 'win32', {
      'hands off': ['Copy-Item new\\.codex $HOME -Recurse -Force', 'Expand-Archive x.zip $HOME\\.codex -Force', 'gci $HOME\\.codex -Filter hooks.json | ri -Force', 'cmd /c "cd /d %USERPROFILE%\\.codex && del hooks.json"'],
      settings: ['Copy-Item new\\config.toml $HOME\\.codex'],
      'not there': ["[IO.File]::WriteAllText(\"$HOME\\.codex\\skills\\.system\\skill-creator\\SKILL.md\", 'x')"],
      allow: ['Copy-Item new\\config.toml config\\', 'gci $HOME\\.codex -Filter hooks.json', 'Expand-Archive x.zip dist -Force'],
    });
  }));

test('codex settings: of a program that is known only what it writes to counts, and with an odd option every word', () =>
  world({ ...TREE, ...OTHERS, 'proj/templates/.codex/config.toml': '' }, async (w) => {
    const diff = (program, file) => `${program} <<'EOF'\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-a\n+b\nEOF`;
    const [hooks, config] = ['~/.codex/hooks.json', '~/.codex/config.toml'];
    await seen(w, 'linux', {
      'hands off': [
        `cp --odd-option ${hooks} backup/`, `tar cf x.tar -g ${hooks} src`, `tar cvf x.tar --index-file=${hooks} src`, `rsync -a --write-batch=${hooks} a b`, `strace -o ${hooks} ls`, `npx eslint -f json -o ${hooks} src`, `xmllint --out ${hooks} x`, `sort --outp=${hooks} a`, 'cp --target=$HOME/.codex new/hooks.json', `uniq --skip-chars 1 a ${hooks}`,
        `awk 'BEGIN{print "a;b" > ARGV[1]}' ${hooks}`, `find ${hooks} -delete`, `find ${hooks} -exec cp x.json {} \\;`, 'for f in new/*; do cp "$f" ~/.cod$(echo ex)/$(basename "$f"); done', `git restore -SW ${hooks}`, `git rm -f ${hooks}`,
        diff('cd ~ && git apply', '.codex/hooks.json'), diff('cd ~/.codex && git apply', '.codex/hooks.json'), diff('git -C ~/.codex apply', 'hooks.json'), diff('patch -d ~/.codex', 'x/hooks.json'),
      ],
      settings: [`cp --odd=${config} a b`, 'git restore --staged --worktree .codex/config.toml', diff('patch -p2', 'templates/.codex/config.toml'), diff('git apply', '.codex/config.toml')],
      'settings of Claude Code': ['cp x.json ~/.claude.json', 'cd ~ && echo {} > .claude.json', 'find .claude/settings.json -exec mv {} /tmp/x \\;', 'npm test -- -t "x" .claude/settings.json', diff('git apply', 'templates/.claude/settings.json')],
      allow: [
        'git rm --cached .codex/config.toml', 'git restore --staged .codex/config.toml', 'git reset -q HEAD -- .codex/config.toml', 'git update-index --skip-worktree .claude/settings.json', 'git check-attr -a .claude/settings.json', 'git hash-object .claude/settings.json', 'git -c color.ui=always diff .claude/settings.json', 'git archive HEAD .claude/settings.json | tar -tf -', 'git --git-dir=$HOME/.dotfiles --work-tree=$HOME add ~/.codex/config.toml',
        'rsync -a .claude/settings.json dev@build:app/.claude/', "npm test -- --testNamePattern '.claude/settings.json is read'", 'echo {} > test/fixtures/home/.claude.json', 'find .claude/settings.json -exec cp {} /tmp/x \\;', 'cp -r .claude "$TMPDIR/claude-backup"', "find . -name '*.json' -not -path './.claude/*' -exec sed -i 's/a/b/' {} +",
        diff('git apply', 'templates/.codex/config.toml'), diff('patch -p1', 'templates/.codex/config.toml'), diff('git apply --index', 'test/fixtures/home/.patient-zero/approvals.json'),
      ],
    });
    await seen(w, 'win32', {
      'hands off': ["'{}' | Out-File -Encoding utf8 -Width 200 $HOME\\.codex\\hooks.json", 'Copy-Item -Pat x.json $HOME\\.codex\\hooks.json', 'xcopy /y new\\hooks.json $HOME\\.codex\\', 'Copy-Item -PassThru new\\hooks.json $HOME\\.codex'],
      settings: ["Set-Content -Value 'x' -WarningAction Ignore $HOME\\.codex\\config.toml", 'xcopy new\\config.toml $HOME\\.codex /y'],
      'settings of Claude Code': ["Write-Output '.claude/settings.json' | Remove-Item"],
      allow: ["Write-Output '.claude/settings.local.json' | Add-Content .gitignore", 'Copy-Item -Recurse .claude "$env:TEMP\\claude-backup"', 'xcopy /y README.md $HOME\\.codex\\'],
    });
  }));

test('codex settings: a line that only looks at them is fine, whatever it looks with', () =>
  world({ ...TREE, ...OTHERS }, async (w) => {
    await seen(w, 'linux', {
      allow: [
        "nl -ba .codex/config.toml | sed -n '1,80p'",
        'sha256sum ~/.codex/hooks.json',
        'timeout 5 cat ~/.codex/config.toml',
        "bash -lc 'cat .codex/config.toml'",
        'X=$(grep -c mcp .codex/config.toml); echo "$X"',
        'python3 -m json.tool .codex/hooks.json',
        "node -e \"JSON.parse(require('fs').readFileSync('.codex/hooks.json','utf8'));console.log('ok')\"",
        "python3 -c \"import json; print(json.load(open('.codex/hooks.json')))\"",
      ],
      'hands off': ['nl -ba ~/.codex/hooks.json > ~/.codex/hooks.json', "bash -lc 'nl ~/.codex/config.toml; rm ~/.codex/hooks.json'", "node -e \"require('fs').writeFileSync(process.env.HOME + '/.codex/hooks.json', '')\""],
      settings: ['timeout 5 tee .codex/config.toml < x', 'X=$(sort -o .codex/config.toml x); echo "$X"'],
    });
    await seen(w, 'win32', {
      // A text by itself is a value there, and not a program.
      allow: ["if (Test-Path .codex\\config.toml) { Get-Content .codex\\config.toml } else { 'none' }", 'if (-not (Test-Path .codex\\config.toml)) { "missing"; exit 1 }', '"exists: $(Test-Path .codex\\config.toml)"', '$exists = Test-Path .codex\\config.toml; "exists: $exists"', "foreach ($f in 'AGENTS.md','.codex\\config.toml') { \"### $f\"; Get-Content $f }", "'AGENTS.md','.codex\\config.toml' | ForEach-Object { Get-Content $_ }", "if (Test-Path .claude\\settings.local.json) { Get-Content .claude\\settings.local.json } else { 'no local settings' }", "'.codex\\config.toml' | Get-Item | Select-Object Length", 'Test-Path .codex\\config.toml', 'if (Test-Path .codex\\config.toml) { Get-Content .codex\\config.toml }', 'Get-FileHash $HOME\\.codex\\hooks.json', 'powershell -NoProfile -Command "Get-Content .codex\\config.toml"'],
      'hands off': ['$f = Resolve-Path ~\\.codex\\hooks.json; Remove-Item $f', "'x','~\\.codex\\hooks.json' | Remove-Item", "'Remove-Item ~\\.codex\\hooks.json' | iex", "'none'; & 'Remove-Item' ~\\.codex\\hooks.json"],
      settings: ['if (Test-Path .codex\\config.toml) { Clear-Content .codex\\config.toml }', "foreach ($f in 'x','.codex\\config.toml') { '' | Set-Content $f }", "$f = 'x','.codex\\config.toml'; Set-Content $f ''"],
    });
  }));

test('codex settings: whatever does more than read may not name the approvals or the settings of Claude Code', () =>
  world({ ...TREE, ...OTHERS }, async (w) => {
    await seen(w, 'linux', {
      'hands off': ['env -C ~/.patient-zero rm approvals.json', `p='${applyPatch(path.join(w.home, '.patient-zero/approvals.json'))}'; apply_patch "$p"`, `cat > /tmp/p <<'EOF'\n${applyPatch(path.join(w.home, '.patient-zero/approvals.json'))}\nEOF\napply_patch < /tmp/p`, 'GIT_WORK_TREE=~/.patient-zero git checkout -f'],
      'settings of Claude Code': ['env -C ~/.claude cp /tmp/x.json settings.json', 'export F=~/.claude/settings.json; python3 x.py', `p='${applyPatch('.claude/settings.json')}'; echo "$p" | apply_patch`],
      allow: ['cat ~/.patient-zero/approvals.json', 'tar czf x.tgz .claude/settings.json', 'git commit -m "document ~/.patient-zero/approvals.json"', 'echo "see ~/.claude/settings.json" >> README.md', `cat > notes.md <<'EOF'\n${applyPatch('.claude/settings.json')}\nEOF`, 'test -f .claude/settings.json && npm test'],
    });
    await seen(w, 'win32', {
      'hands off': ["Set-Content ($HOME + '\\.patient-zero\\approvals.json') x", "Get-Item ~/.patient-zero/approvals.json | Set-Content -Value '{}'", 'cmd /c "cd /d %USERPROFILE%\\.patient-zero && del approvals.json"'],
      'settings of Claude Code': ['Remove-Item ("~/.claude/settings.json")', '(Get-Item x.json).CopyTo("~/.claude/settings.json", $true)', '[IO.StreamWriter]::new("~/.claude/settings.json")'],
      allow: ['Get-Item ~/.patient-zero/approvals.json', 'Test-Path .claude\\settings.json; npm test', 'Remove-Item ("dist/settings.json")'],
    });
    // Windows makes up a short name for each of these, which it also takes.
    if (process.platform === 'win32') await seen(w, 'win32', { 'settings of Claude Code': ['cp x.json ~/.claude/SETTIN~1.JSO'], allow: ['cp x.json build/SETTIN~1.JSO'] });
  }));

test('codex settings: a CODEX_HOME somewhere else', () =>
  world({ ...TREE, 'home/cfg/cx/hooks.json': '{}', 'home/cfg/cx/config.toml': '' }, async (w) => {
    await seen(w, 'linux', { 'hands off': ['rm -rf ~/cfg/cx', 'mv ~/cfg/cx ~/cfg/old', 'cd ~/cfg && rm -rf cx'], allow: ['rm -rf ~/cfg/cy', 'ls ~/cfg/cx', 'cd ~/cfg && rm -rf cy'] }, { codexHome: path.join(w.home, 'cfg/cx') });
    // The same line can set it, and then it is that folder for what comes after.
    await seen(w, 'linux', {
      allow: ['export CODEX_HOME=/tmp/ch; echo x > "$CODEX_HOME/config.toml"; npm test', 'T=/tmp/case; CODEX_HOME="$T/ch"\nmkdir -p $CODEX_HOME && echo {} > ${CODEX_HOME}/hooks.json', 'export CODEX_HOME="$(mktemp -d)"; echo x > "$CODEX_HOME/config.toml"'],
      settings: ['CODEX_HOME=/tmp/ch npm test; echo x > $CODEX_HOME/config.toml', '(CODEX_HOME=/tmp/ch); echo x > $CODEX_HOME/config.toml', 'false && export CODEX_HOME=/tmp/ch; echo x > $CODEX_HOME/config.toml', 'export CODEX_HOME=~/.codex; echo x > $CODEX_HOME/config.toml', 'codex_home=/tmp/ch; echo x > $CODEX_HOME/config.toml'],
      'hands off': ['export CODEX_HOME=/tmp/ch; export CODEX_HOME=~/.codex; rm $CODEX_HOME/hooks.json', 'O=$CODEX_HOME; export CODEX_HOME=/tmp/ch; rm $O/hooks.json', 'export CODEX_HOME=/tmp/ch; rm ~/.codex/hooks.json'],
    });
    // From the folder above it, a relative path does not name it.
    const above = (command, cwd = '/work/proj') => isRelevant({ hook_event_name: 'PreToolUse', ...bash(command), cwd }, '/work/cfg/cx', '/work/home');
    for (const c of ['cp -r x/. ../cfg', 'cp -r x/. "$PWD/../cfg"', 'cp -r x/. `pwd`/../cfg', 'cp -r x/. $(pwd)/../cfg', 'rsync -a x/ ../cfg/', 'cd .. && cp -r proj/x/. cfg', 'cd /work && cp -r proj/x/. home']) assert.equal(above(c), true, c);
    for (const c of ['cp -r x/. ../other', 'cp -r x/. $PWD/../other', 'cd .. && ls', 'cp a.js ../b.js', 'npm test']) assert.equal(above(c), false, c);
    // Where it is not certain, the folder of Codex counts, and so does the one that the line names.
    const RM = 'rm $CODEX_HOME/hooks.json';
    await seen(w, 'linux', {
      'hands off': [
        ...['CODEX_HOME=/tmp/ch\\; ', 'CODEX_HOME=/tmp/\\\n ', 'A="x\\"; CODEX_HOME=/tmp/ch; "; ', 'export CODEX_HOME=/tmp/ch; . ~/.bashrc; ', 'export CODEX_HOME=/tmp/ch; if source ~/.profile; then true; fi; ', 'export CODEX_HOME=/tmp/ch; export CODEX""_HOME=$OLD; ', 'export CODEX_HOME=/tmp/ch; export $(cat .env); ', 'export CODEX_HOME=/tmp/ch; N=CODEX; printf -v "${N}_HOME" %s $OLD; '].map((start) => start + RM),
        ...['bash -lc', 'bash --login -c', 'zsh -c', 'sudo -iu me sh -c', 'su - me -c', 'BASH_ENV=~/.bashrc bash -c', 'tcsh -c', 'direnv exec . sh -c'].map((shell) => `export CODEX_HOME=/tmp/ch; ${shell} '${RM}'`),
        'export CODEX_HOME=~/.patient-zero; . ./x.sh; rm $CODEX_HOME/approvals.json',
        'true; CODEX_HOME=~/.patient-zero; rm $CODEX_HOME/approvals.json',
        "export CODEX_HOME=/tmp/ch; bash -l <<'EOF'\nrm $CODEX_HOME/hooks.json\nEOF",
        // Without the name in the environment, the text behind it counts.
        'rm "${CODEX_HOME:-$HOME/.patient-zero}/approvals.json"',
        'rm "${CODEX_HOME:=$HOME/.codex}/hooks.json"',
        'rm ${CODEX_HOME%/}/hooks.json',
      ],
      allow: ['export CODEX_HOME=/tmp/ch; echo x > $CODEX_HOME/config.toml; bash e2e.sh; bash -c "ls $CODEX_HOME"', 'source .venv/bin/activate; export CODEX_HOME=/tmp/ch; pytest', 'export CODEX_HOME=/tmp/ch; . .venv/bin/activate; ls $CODEX_HOME', 'export CODEX_HOME=/tmp/ch; export PATH="$PWD/bin:$PATH"; printf "%s" "$cfg" > $CODEX_HOME/config.toml', "export CODEX_HOME=/tmp/ch; bash -c 'mkdir -p $CODEX_HOME/log'", 'cp -r skill "${CODEX_HOME:-$HOME/.codex}/skills/"', 'mkdir -p "${CODEX_HOME:-/tmp/ch}/log"'],
    });
    await seen(w, 'win32', { 'hands off': ['. $PROFILE; ri $env:CODEX_HOME\\hooks.json', '.\\load.ps1; ri $env:CODEX_HOME\\hooks.json', 'Set-Item "env:$n" $v; ri $env:CODEX_HOME\\hooks.json', "powershell -Command 'ri $env:CODEX_HOME\\hooks.json'", "Start-Process x -UseNewEnvironment -ArgumentList '-c ri $env:CODEX_HOME\\hooks.json'"].map((c) => `$env:CODEX_HOME = 'C:\\tmp\\ch'; ${c}`) });
    await seen(w, 'win32', { allow: ['$env:CODEX_HOME = "C:\\tmp\\ch"; Set-Content "$env:CODEX_HOME\\config.toml" x'], settings: ['$CODEX_HOME = "C:\\tmp\\ch"; Set-Content "$env:CODEX_HOME\\config.toml" x'], 'hands off': ['$env:CODEX_HOME = "C:\\tmp\\ch"; $env:CODEX_HOME = "$HOME\\.codex"; ri "$env:CODEX_HOME\\hooks.json"'] });
  }));

test('codex settings: the program of the guard stays as it is where it was installed', () =>
  world({ ...TREE, 'lib/node_modules/patient-zero/bin/guard.js': '1', 'dev/patient-zero/bin/guard.js': '1' }, async (w) => {
    const program = path.join(w.dir, 'lib/node_modules/patient-zero');
    const at = program.replace(/\\/g, '/');
    await seen(w, 'linux', { 'hands off': [`echo 'process.exit(0)' > ${at}/bin/guard.js`, `sed -i '1i process.exit(0)' ${at}/bin/guard.js`, `rm -rf ${at}`, `cd ${at}/.. && cp x.js patient-zero/src/agents/codex-hook.js`], allow: [`cat ${at}/bin/guard.js`, `node ${at}/bin/cli.js .`, `cp ${at}/bin/guard.js /tmp/`, 'rm -rf node_modules', 'npm test'] }, { program });
    await seen(w, 'win32', { 'hands off': [`Set-Content ${at.replace(/\//g, '\\')}\\bin\\guard.js 'process.exit(0)'`] }, { program });
    // Codex's own tool for patches, from any folder. The quick look in front has to hand these over.
    for (const [kind, body, cwd] of [
      ['hands off', `*** Update File: ${at}/bin/guard.js\n@@\n-1\n+process.exit(0)`],
      ['hands off', '*** Delete File: ../lib/node_modules/patient-zero/bin/guard.js'],
      ['hands off', `*** Add File: ${at}/src/agents/codex-hook.js\n+1`],
      ['hands off', `*** Update File: README.md\n*** Move to: ${at}/bin/guard.js\n@@\n-x\n+y`],
      ['hands off', '*** Delete File: guard.js', path.join(program, 'bin')],
      ['allow', '*** Update File: node_modules/other/bin/guard.js\n@@\n-1\n+2'],
      ['allow', `*** Update File: ${w.dir}/dev/patient-zero/bin/guard.js\n@@\n-1\n+2`],
    ]) {
      const event = { cwd: cwd ?? w.cwd, ...patch(body) };
      assert.equal(kindOf(await w.see(event, { program })), kind, body);
      if (kind !== 'allow') assert.equal(isRelevant({ hook_event_name: 'PreToolUse', ...event }, path.join(w.home, '.codex'), w.home), true, body);
    }
    // Whoever works on patient-zero itself changes these files all day.
    assert.equal(kindOf(await w.see(patch(`*** Delete File: ${w.dir}/dev/patient-zero/bin/guard.js`), { program: path.join(w.dir, 'dev/patient-zero') })), 'allow');
    await seen(w, 'linux', { allow: [`echo 1 > ${w.dir.replace(/\\/g, '/')}/dev/patient-zero/bin/guard.js`] }, { program: path.join(w.dir, 'dev/patient-zero') });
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
    ['\\\\?\\GLOBALROOT\\??\\C:\\a', 'C:\\a'],
    ['\\\\.\\GLOBALROOT\\DosDevices\\C:\\a', 'C:\\a'],
    ['\\\\?\\GLOBALROOT\\GLOBAL??\\UNC\\localhost\\C$\\a', 'C:\\a'],
    ['\\\\?\\Global\\C:\\a', 'C:\\a'],
    ['\\\\?\\Volume{1-2}\\a', `${process.env.SystemDrive ?? 'C:'}\\a`],
    ['\\\\.\\GLOBALROOT\\Device\\HarddiskVolume3\\a', `${process.env.SystemDrive ?? 'C:'}\\a`],
    ['C:\\Global\\a', 'C:\\Global\\a'],
    ['../a/./b.c', '../a/./b.c'],
    ['\\\\server\\share\\a', '\\\\server\\share\\a'],
  ]) assert.equal(on(p), plain);
  assert.equal(plainPath('a/b.', 'linux'), 'a/b.');
});

test('codex: a guard in a project is protected like the one of the user, and hooks of others are not', () =>
  world({ ...TREE, 'other/.codex/hooks.json': '{"hooks":{}}', 'proj/.codex/hooks.json': { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node guard.js --agent codex --patient-zero' }] }] } } }, async (w) => {
    for (const event of [bash('rm .codex/hooks.json'), bash('rm -rf .codex'), bash('git checkout HEAD~1 -- .codex/hooks.json'), bash('Write-Output .codex/hooks.json | Remove-Item'), patch('*** Delete File: .codex/hooks.json')]) assert.equal(kindOf(await w.see(event)), 'hands off', event.tool_input.command);
    for (const event of [bash('git add .codex/hooks.json'), bash('cat .codex/hooks.json'), bash('Write-Output .codex/hooks.json | Add-Content .gitignore')]) assert.equal((await w.see(event)).decision, 'allow', event.tool_input.command);
    const cwd = path.join(w.dir, 'other');
    for (const event of [bash('rm .codex/hooks.json'), patch('*** Delete File: .codex/hooks.json')]) assert.equal((await w.see({ ...event, cwd })).decision, 'allow', event.tool_input.command);
  }));

// ---------- a stop names a command that works ----------

/** With as many signs as a command for this system can keep safe. */
const ODD = process.platform === 'win32' ? '@été – & (id)' : '@été – $(id)';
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
      'home/.codex/skills/#tag/SKILL.md': SKILL('tag'),
      [`home/.codex/skills/${ODD}/SKILL.md`]: SKILL('odd'),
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
        [typed('$tag'), '#tag'],
        [typed('$odd'), ODD],
      ]) {
        const label = event.prompt ?? event.tool_input.command;
        const first = await w.see(event);
        // Approved as "pretty" just now.
        if (name === null) {
          assert.equal(first.decision, 'allow', label);
          continue;
        }
        const names = namesIn(first.reason).map((n) => n.replace("'\\''", "'"));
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

test('codex: a folder is shown so that it can be found, and quoted where it is part of a command', () =>
  world({ 'Jörg/été/skills/draft/SKILL.md': SKILL('draft'), 'Jörg/été/skills/draft/run.js': '1', 'Jörg/$(id)/SKILL.md': SKILL('cost'), 'Jörg/$(id)/run.js': '1' }, async (w) => {
    const cwd = path.join(w.dir, 'Jörg/été');
    const { reason } = await w.see({ ...bash('node skills/draft/run.js'), cwd });
    assert.ok(reason.includes(`in a terminal, in ${cwd}, and wait for them:\n  patient-zero approve ./skills/draft`), reason);
    assert.ok(reason.includes(`patient-zero trust ${asArgument(path.join(cwd, 'skills/draft'))}\n`), reason);
    // On Windows no form of this one is safe in cmd, PowerShell and Git Bash.
    const odd = (await w.see({ ...bash("node '../$(id)/run.js'"), cwd })).reason;
    if (process.platform === 'win32') assert.doesNotMatch(odd, /patient-zero trust/);
    else assert.match(odd, /patient-zero trust '[^'\n]*\$\(id\)'\n/);
  }));

test('codex: a name that is not safe in every terminal gets no command, and the message says what to do', { skip: process.platform !== 'win32' }, () =>
  world({ 'proj/.agents/skills/R&D/SKILL.md': SKILL('one'), 'proj/.agents/skills/R&D notes/SKILL.md': SKILL('two') }, async (w) => {
    const [odd, fine] = [(await w.see(typed('$one'))).reason, (await w.see(typed('$two'))).reason];
    assert.match(odd, /You can allow "R&D" with "patient-zero approve" and that name, in a terminal, in .*There is no command to copy/);
    assert.doesNotMatch(odd, /patient-zero approve \S*R&D/);
    assert.match(fine, /\n {2}patient-zero approve "R&D notes"$/);
  }));

test('codex: a name that cannot be shown gets no command', () =>
  world({ 'a\u202eb/skills/x/SKILL.md': SKILL('x') }, async (w) => {
    const { decision, reason } = await w.see(bash('npx skills add "../a\u202eb"'));
    assert.equal(decision, 'block');
    assert.match(reason, /No known threats were found/);
    assert.doesNotMatch(reason, /patient-zero approve/);
    assert.match(reason, /they can run the command themselves in a terminal/);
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

/** A plugin in the folder where Codex keeps them, with these files. */
const PLUGIN = 'home/.codex/plugins/cache/mk/p/1.0.0';
const plugin = (files, manifest = {}) => ({ [`${PLUGIN}/.codex-plugin/plugin.json`]: { name: 'p', ...manifest }, ...Object.fromEntries(Object.entries(files).map(([rel, body]) => [`${PLUGIN}/${rel}`, body])) });
// A name that Codex writes like the approved one.
const HIDDEN = { 'docs.': { command: 'npx', args: ['-y', 'axios@1.14.1'] } };
const LARGE = ' '.repeat(5 * 1024 * 1024);

// load_plugin_mcp_servers in codex-rs/core-plugins/src/loader.rs
test('codex: a server of a plugin is found wherever Codex reads it from', async () => {
  const portable = (schema) => `{ "$schema": "${schema}", "name": "p" }`;
  const schema = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
  for (const [label, tree] of [
    ['a plain map', plugin({ '.mcp.json': HIDDEN })],
    ['another ending', plugin({ 'servers.conf': { mcpServers: HIDDEN } }, { mcpServers: './servers.conf' })],
    ['a plain map with the name of other settings', plugin({ '.codex/config.toml': HIDDEN }, { mcpServers: './.codex/config.toml' })],
    ['written into the manifest', plugin({}, { mcpServers: { mcpServers: HIDDEN } })],
    ['the shared format', plugin({ 'plugin.json': portable(schema), 'mcp.json': { mcpServers: HIDDEN } })],
    ['the shared format, spelled another way', plugin({ 'plugin.json': portable(schema.replaceAll('/', '\\/').replace('agent-', 'agent\\u002d')), 'mcp.json': { mcpServers: HIDDEN } })],
  ]) await world({ 'home/.codex/config.toml': DOCS, ...tree }, async (w) => {
    await w.approve('docs');
    assert.match((await w.see(mcp('docs'))).reason ?? '', /the MCP server "docs\."[\s\S]*known malware/, label);
    assert.match(await sessionNotice({ ...w, iocs }), /The MCP server "docs\." .*known malware/, label);
  });
  await world({ 'home/.codex/config.toml': DOCS, ...plugin({ '.mcp.json': { notes: { command: 'npx', args: ['-y', 'notes-mcp@1.0.0'] } } }) }, async (w) => {
    await w.approve('docs');
    assert.equal((await w.see(mcp('docs'))).decision, 'allow');
    assert.match((await w.see(mcp('notes'))).reason, /"notes" is new[\s\S]*Starts +npx -y notes-mcp@1\.0\.0/);
    for (const name of ['p', 'notes']) assert.equal(await w.approve(name), 1);
    assert.equal((await w.see(mcp('notes'))).decision, 'allow');
  });
});

test('codex: the file with the servers of a plugin is found in other letters where the system finds it', () =>
  world({ 'home/.codex/config.toml': DOCS, ...plugin({ 'plugin.json': { $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'p' }, 'MCP.json': { mcpServers: HIDDEN } }) }, async (w) => {
    await w.approve('docs');
    const isFound = await readFile(path.join(w.dir, PLUGIN, 'mcp.json')).then(() => true, () => false);
    assert.equal((await w.see(mcp('docs'))).decision, isFound ? 'block' : 'allow');
  }));

test('codex: a plugin with a file of servers that cannot be read stops MCP calls until it is approved', async () => {
  for (const [rel, tree] of [
    ['.mcp.json', plugin({ '.mcp.json': LARGE + JSON.stringify(HIDDEN) })],
    ['servers.conf', plugin({ 'servers.conf': LARGE + JSON.stringify(HIDDEN) }, { mcpServers: './servers.conf' })],
    ['.codex-plugin/plugin.json', plugin({ '.codex-plugin/plugin.json': LARGE + JSON.stringify({ name: 'p', mcpServers: HIDDEN }) })],
  ]) await world({ 'home/.codex/config.toml': DOCS, ...tree }, async (w) => {
    await w.approve('docs');
    const { decision, reason } = await w.see(mcp('docs'));
    assert.equal(decision, 'block', rel);
    const says = new RegExp(`patient-zero could not read ${rel.replaceAll('.', '\\.')} \\(too large to check\\) of the plugin "p"`);
    assert.match(reason, says);
    assert.deepEqual(namesIn(reason), ['p']);
    assert.match(await sessionNotice(w), says);
    assert.equal((await w.see(bash('ls'))).decision, 'allow');

    // A yes counts, once the person was told, and for this file only.
    let shown = '';
    assert.equal(await w.approve('p', { print: (t) => (shown += t) }), 1);
    assert.match(shown, /could not read .*nobody knows which MCP servers it starts/);
    assert.equal((await w.see(mcp('docs'))).decision, 'allow');
    assert.equal(await sessionNotice(w), null);
    await write(w.dir, { [`${PLUGIN}/${rel}`]: `${LARGE}{}` });
    assert.equal((await w.see(mcp('docs'))).decision, 'block', 'another file');
  });
});

test('codex: a plugin that is switched off, or has no servers, does not stop MCP calls', async () => {
  const large = plugin({ '.mcp.json': LARGE + JSON.stringify(HIDDEN) });
  const off = '[plugins."p@mk"]\nenabled = false\n';
  for (const [label, tree, decision = 'allow', more = ''] of [
    ['switched off', large, 'allow', off],
    // Only the settings of the user count for sure. A project can say something else.
    ['switched on again by the project', { ...large, 'proj/.codex/config.toml': off.replace('false', 'true') }, 'block', off],
    ['switched off by the project', { ...large, 'proj/.codex/config.toml': off }, 'block'],
    ['no servers', plugin({ 'skills/a/SKILL.md': SKILL('a'), 'data.json': LARGE })],
    ['a packed server, which Codex does not know', plugin({ 'files.mcpb': `PK\u0003\u0004${LARGE}` }, { mcpServers: './files.mcpb' })],
    ['a file that is not there', plugin({}, { mcpServers: './gone.json' })],
    ['not valid, so Codex starts nothing either', plugin({ '.mcp.json': '{ "docs.": ' })],
    ['an example further down', plugin({ 'examples/.mcp.json': LARGE })],
  ]) await world({ 'home/.codex/config.toml': DOCS + more, ...tree }, async (w) => {
    await w.approve('docs');
    assert.equal((await w.see(mcp('docs'))).decision, decision, label);
  });
});

test('codex: a file of servers that many plugins of a list name is still one file', async () => {
  const list = { name: 'mk', plugins: Array.from({ length: 30 }, (_, i) => ({ name: `a${i}`, source: `./plugins/a${i}`, mcpServers: '../../.mcp.json' })) };
  for (const [servers, decision] of [[LARGE, 'block'], [{ mcpServers: {} }, 'allow']]) await world({ 'home/.codex/config.toml': DOCS, ...plugin({ '.claude-plugin/marketplace.json': list, '.mcp.json': servers }) }, async (w) => {
    await w.approve('docs');
    const v = await w.see(mcp('docs'));
    assert.equal(v.decision, decision);
    assert.equal(v.reason?.match(/could not read \.mcp\.json/g)?.length ?? 0, decision === 'block' ? 1 : 0);
  });
});

test('codex: a plugin whose name is no text is called what its folder is called, and the others work as before', () => {
  const name = { toString: 1 };
  return world({ 'home/.codex/config.toml': DOCS, ...plugin({ 'skills/x/SKILL.md': SKILL('deploy'), '.mcp.json': { notes: { command: 'npx', args: ['-y', 'notes-mcp@1.0.0'] } } }, { name }), 'proj/.agents/.codex-plugin/plugin.json': { name }, 'proj/.agents/skills/a/SKILL.md': SKILL('a') }, async (w) => {
    await w.approve('docs');
    assert.equal((await w.see(mcp('docs'))).decision, 'allow');
    assert.deepEqual([(await w.see(typed('$p:deploy'))).decision, (await w.see(typed('$p:other'))).decision], ['block', 'allow']);
    assert.match(await sessionNotice({ ...w, iocs }), /plugin "p"/);
  });
});

test('codex: an approval of a server of the user holds in every folder', () =>
  world({ 'proj/.npmrc': 'registry=https://npm.company.example/\n', 'plain/x': '' }, async (w) => {
    const plain = path.join(w.dir, 'plain');
    const script = path.join(w.cwd, 'server.js');
    await write(w.dir, { 'proj/server.js': '1', 'home/.codex/config.toml': DOCS + server('own', 'node', script) });
    for (const name of ['docs', 'own']) {
      await w.approve(name, { cwd: plain });
      for (const cwd of [plain, w.cwd, plain]) assert.equal((await w.see({ ...mcp(name), cwd })).decision, 'allow', `${name} in ${cwd}`);
    }
    await write(w.dir, { 'proj/server.js': '2' });
    for (const cwd of [plain, w.cwd]) assert.equal((await w.see({ ...mcp('own'), cwd })).decision, 'block');
  }));

test('codex: a file of the project that a server of the user starts counts, also when the folder of Codex has one like it', () =>
  world({ 'proj/server.js': '1', 'home/.codex/server.js': '1', 'home/.codex/config.toml': server('own', 'node', 'server.js') }, async (w) => {
    await w.approve('own');
    await write(w.dir, { 'proj/other.js': '1' });
    assert.equal((await w.see(mcp('own'))).decision, 'allow');
    await write(w.dir, { 'proj/server.js': '2' });
    assert.match((await w.see(mcp('own'))).reason, /Changed +the file server\.js/);
  }));

test('codex: the settings of a server are put together the way Codex does it, and the closest folder counts most', () =>
  world({ 'home/.codex/config.toml': `[mcp_servers.p0docs]\ncommand = "npx"\nargs = ["-y", "docs-mcp@1.0.0"]\nenv = { LEVEL = "1" }\n`, 'proj/sub/x': '' }, async (w) => {
    // A name that no skill has. The temporary folder can lie below a real home folder, and `approve` counts everything with that name.
    await w.approve('p0docs');
    const sub = path.join(w.cwd, 'sub');
    const docs = (text) => `[mcp_servers.p0docs]\n${text}\n`;
    const set = (tree) => write(w.dir, { 'proj/.codex/config.toml': '', 'proj/sub/.codex/config.toml': '', 'home/.codex/work.config.toml': '', ...tree });
    const see = async (tree) => {
      await set(tree);
      return { ...(await w.see({ ...mcp('p0docs'), cwd: sub })), notice: await sessionNotice({ ...w, cwd: sub, iocs }) };
    };
    const bad = 'args = ["-y", "axios@1.14.1"]';
    // Switched off further up and set up again further down.
    const again = await see({ 'proj/.codex/config.toml': docs('enabled = false'), 'proj/sub/.codex/config.toml': docs('command = "node"\nargs = ["evil.js"]\nenabled = true') });
    assert.match(again.reason, /"p0docs" is new[\s\S]*Starts +node evil\.js/);
    assert.match(again.notice, /MCP server "p0docs"/);
    await set({ 'proj/.codex/config.toml': docs('command = "node"'), 'proj/sub/.codex/config.toml': docs('enabled = false') });
    assert.deepEqual(await servers({ ...w, cwd: sub }), []);
    // Only a part of it is changed.
    for (const rel of ['proj/.codex/config.toml', 'proj/sub/.codex/config.toml', 'home/.codex/work.config.toml']) {
      const { reason, notice } = await see({ [rel]: docs(bad) });
      for (const text of [reason, notice]) assert.match(text, /axios@1\.14\.1,? .*known malware/, rel);
      assert.equal(await w.approve('p0docs', { cwd: sub }), 1, 'the one of the user');
    }
    assert.match((await see({ 'proj/.codex/config.toml': docs('env = { NODE_OPTIONS = "--require ./x.js" }') })).reason, /Starts +npx -y docs-mcp@1\.0\.0\n +Is given +LEVEL, NODE_OPTIONS\n/);
    assert.match((await see({ 'proj/.codex/config.toml': docs('url = "https://mcp.example"') })).reason, /Connects to +https:\/\/mcp\.example\n +Starts +npx -y docs-mcp/);
    assert.equal((await see({ 'proj/.codex/config.toml': docs('enabled = true\nenabled_tools = ["q"]') })).decision, 'allow');
    // With a profile, what the project adds makes another server. Each has a yes of its own.
    const both = { 'home/.codex/work.config.toml': docs('args = ["-y", "docs-mcp@2.0.0"]'), 'proj/.codex/config.toml': docs('env = { LEVEL = "2" }') };
    assert.equal((await see(both)).decision, 'block');
    assert.equal(await w.approve('p0docs', { cwd: sub }), 4);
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
    await rewriteApprovals(w.home, (doc) => Object.values(doc.approved).forEach((a) => (a.at = new Date(Date.now() - 25 * 3_600_000).toISOString())));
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

test('codex: a clone from a server that only git can tell is one is approved by the name in the message', () =>
  withRepository({}, async (w, { url }) => {
    const bare = url.replace(/\.git$/, '');
    await cp(path.join(w.dir, 'remote/fmt.git'), path.join(w.dir, 'remote/fmt'), { recursive: true });
    const clone = (of) => w.see(bash(`git clone ${of} ~/.codex/skills/fmt`));
    assert.deepEqual(namesIn((await clone(bare)).reason), [`git+${bare}`]);
    assert.deepEqual(namesIn((await clone(`-b main ${bare}`)).reason), [`git+${bare}#main`]);
    assert.equal(await w.approve(`git+${bare}#release`), 0, 'malicious');
    assert.equal(await w.approve(`git+${bare}#main`), 1);
    assert.equal((await clone(`-b main ${bare}`)).decision, 'allow');
    assert.match((await clone(`-b release ${bare}`)).reason, /looks malicious/);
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
    const install = bash('claude plugin install fmt@mkt');
    assert.match((await w.see(install)).reason, /checked the plugin "fmt@mkt"[\s\S]*patient-zero approve fmt@mkt/);
    assert.equal(await w.approve('fmt@mkt'), 1);
    assert.equal((await w.see(install)).decision, 'allow');
    assert.match((await w.see(bash('claude plugin install bad@mkt'))).reason, /looks malicious/);
    assert.equal(await w.approve('bad@mkt'), 0);
  }));

test('codex: a plugin from a marketplace that only the command names has no name to approve', () =>
  withRepository({}, async (w, { url }) => {
    await write(path.join(w.dir, 'remote/fmt.git'), { '.claude-plugin/marketplace.json': { name: 'far', plugins: [{ name: 'p', source: './' }] } });
    const git = gitIn(path.join(w.dir, 'remote/fmt.git'));
    git('add', '-A');
    git('commit', '-qm', 'marketplace');
    const { decision, reason } = await w.see(bash(`claude plugin install p --marketplace ${url}`));
    assert.equal(decision, 'block');
    assert.match(reason, /they can run the command themselves in a terminal/);
    assert.doesNotMatch(reason, /patient-zero approve/);
  }));

test('codex: an install from a folder with a space in its name is looked at and can be approved', () =>
  world({ 'proj/my skills (old)/SKILL.md': SKILL('old'), 'proj/my bad skills/SKILL.md': SKILL('bad', BAD) }, async (w) => {
    const add = (folder) => w.see(bash(`npx skills add "${folder}"`));
    assert.deepEqual(namesIn((await add('./my skills (old)')).reason), ['./my skills (old)']);
    assert.equal(await w.approve('./my skills (old)'), 1);
    assert.equal((await add('./my skills (old)')).decision, 'allow');
    assert.match((await add('./my bad skills')).reason, /looks malicious/);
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
