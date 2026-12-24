import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { approve, revoke, setTrust } from '../src/approve-cli.js';
import { evaluate } from '../src/guard.js';
import { installGuard, removeGuard } from '../src/guard-installer.js';
import { marketplaceOwner } from '../src/skill-finder.js';
import { githubRepo } from '../src/source-age.js';

// One test per problem that an adversarial review found in 0.4.0.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin/cli.js');
const GUARD = path.join(ROOT, 'bin/guard.js');
const iocs = JSON.parse(await readFile(path.join(ROOT, 'data/iocs.json'), 'utf8'));
const SKILL = (name, body = 'Tidy the text.') => `---\nname: ${name}\ndescription: Demo\n---\n\n${body}\n`;
const yes = { print() {}, confirm: async () => true };

async function withTree(tree, fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'p0-hard-'));
  try {
    for (const [rel, body] of Object.entries(tree)) {
      await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await writeFile(path.join(dir, rel), body);
    }
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const run = (args, options) => promisify(execFile)(process.execPath, [CLI, ...args], options).then((r) => ({ code: 0, ...r }), (e) => e);

// ---------- pretending to be a trusted publisher ----------

test('trust: only github.com itself is GitHub', () => {
  for (const ok of ['https://github.com/a/b', 'https://github.com/a/b.git', 'https://www.github.com/a/b/tree/main/x', 'git+https://github.com/a/b.git#v1', 'git@github.com:a/b.git', 'ssh://git@github.com/a/b.git', 'git+ssh://git@github.com/a/b.git#abc', 'HTTPS://GitHub.com/a/b']) assert.deepEqual(githubRepo(ok), { owner: 'a', repo: 'b' }, ok);
  for (const bad of ['https://notgithub.com/a/b', 'https://evil.example/github.com/a/b.git', 'https://github.com.evil.example/a/b', 'https://github.com@evil.example/a/b', 'https://evil.example/?x=github.com/a/b', 'git@evilgithub.com:a/b', 'git@evil.example:github.com/a/b', 'ssh://git@evil.example/github.com/a/b', 'file:///github.com/a/b', 'github.com/a/b', 'https://github.com/a', '', null]) assert.equal(githubRepo(bad), null, String(bad));
});

for (const url of ['https://notgithub.com/anthropics/skills.git', 'https://evil.example/github.com/anthropics/skills.git', 'git@evilgithub.com:anthropics/skills.git']) {
  test(`trust: an install from ${url} is asked about`, () =>
    withTree({ 'src/x/SKILL.md': SKILL('x'), 'home/x': '' }, async (dir) => {
      const execFn = async (_, args) => {
        if (args.includes('clone')) {
          await mkdir(path.join(args.at(-1), 'x'), { recursive: true });
          await writeFile(path.join(args.at(-1), 'x/SKILL.md'), SKILL('x'));
        }
        return { stdout: 'abc' };
      };
      const v = await evaluate({ tool_name: 'Bash', tool_input: { command: `npx skills add ${url}` }, cwd: dir }, iocs, { home: path.join(dir, 'home'), fetchOptions: { execFn, fetchFn: async () => ({ ok: false, status: 404 }) } });
      assert.equal(v.decision, 'ask');
    }));
}

test('trust: a project folder that looks like the plugins folder does not count as Anthropic', () =>
  withTree(
    {
      'home/.claude/plugins/known_marketplaces.json': JSON.stringify({ official: { source: { source: 'github', repo: 'anthropics/x' } }, fake: { source: { source: 'url', url: 'https://notgithub.com/anthropics/x.git' } } }),
      'home/.claude/plugins/cache/official/p/1/skills/a/SKILL.md': SKILL('a'),
      'home/.claude/plugins/cache/fake/p/1/skills/a/SKILL.md': SKILL('a'),
      'proj/plugins/cache/official/p/.claude/skills/deploy/SKILL.md': SKILL('deploy'),
    },
    async (dir) => {
      const home = path.join(dir, 'home');
      const cwd = path.join(dir, 'proj/plugins/cache/official/p');
      assert.equal(await marketplaceOwner(path.join(home, '.claude/plugins/cache/official/p/1/skills/a'), home), 'anthropics');
      assert.equal(await marketplaceOwner(path.join(home, '.claude/plugins/cache/fake/p/1/skills/a'), home), null);
      assert.equal(await marketplaceOwner(path.join(cwd, '.claude/skills/deploy'), home), null);
      assert.equal((await evaluate({ tool_name: 'Skill', tool_input: { skill: 'deploy' }, cwd }, iocs, { home })).decision, 'ask');
    },
  ));

test('trust: a bare name that is also a folder has to be spelled out', () =>
  withTree({ 'my-skills/a/SKILL.md': SKILL('a'), 'home/x': '' }, async (cwd) => {
    const at = { cwd, home: path.join(cwd, 'home') };
    await assert.rejects(setTrust('my-skills', true, at), /Say which: \.\/my-skills or github:my-skills/);
    assert.equal((await setTrust('./my-skills', true, at)).kind, 'folder');
    assert.deepEqual(await setTrust('github:my-skills', true, at), { value: 'my-skills', kind: 'GitHub account' });
    assert.equal((await setTrust('someone', true, at)).kind, 'GitHub account');
    await assert.rejects(setTrust('./missing', true, at), /is not a folder/);
  }));

test('trust: an agent, which has no terminal, cannot trust anyone or remove the guard', async () => {
  for (const args of [['trust', 'evil-owner'], ['install-guard', '--remove']]) {
    const r = await run(args);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /needs a person/);
  }
});

// ---------- the hook itself ----------

test('installer: the hook starts without a shell, so quoting cannot break it', () =>
  withTree({}, async (home) => {
    await installGuard({ home, guardPath: GUARD });
    const { hooks } = JSON.parse(await readFile(path.join(home, '.claude/settings.json'), 'utf8'));
    for (const [event, [{ hooks: [hook] }]] of Object.entries(hooks)) {
      assert.deepEqual(hook.args, [GUARD, '--patient-zero'], event);
      assert.doesNotMatch(hook.command, /["']/);
      const r = spawnSync(hook.command, hook.args, { input: '{"tool_name":"Bash","tool_input":{"command":"ls"}}' });
      assert.equal(r.status, 0, String(r.stderr));
    }
    assert.equal((await installGuard({ home, guardPath: GUARD })).action, 'updated');
    assert.equal((await removeGuard({ home })).removed, true);
    assert.deepEqual(JSON.parse(await readFile(path.join(home, '.claude/settings.json'), 'utf8')), {});
  }));

test('installer: replaces the hooks of 0.4.0, and keeps --project out of the file a team shares', () =>
  withTree({ '.claude/settings.json': JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '"/x/node" "/x/patient-zero/bin/guard.js" --patient-zero' }] }] }, model: 'x' }) }, async (cwd) => {
    await installGuard({ project: true, cwd, home: '/nowhere', guardPath: GUARD });
    assert.deepEqual(JSON.parse(await readFile(path.join(cwd, '.claude/settings.json'), 'utf8')), { model: 'x' });
    assert.ok(JSON.parse(await readFile(path.join(cwd, '.claude/settings.local.json'), 'utf8')).hooks.PreToolUse);
  }));

// ---------- approvals ----------

const PROJECT = { 'home/x': '', 'proj/.claude/skills/tidy/SKILL.md': SKILL('tidy') };
const inProject = (fn) => withTree(PROJECT, (dir) => fn({ dir, cwd: path.join(dir, 'proj'), home: path.join(dir, 'home') }));
const load = (at, id, extra) => evaluate({ tool_name: 'Skill', tool_input: { skill: 'tidy' }, tool_use_id: id, cwd: at.cwd, ...extra }, iocs, at);

test('approval: a second try only counts in the same session', () =>
  inProject(async (at) => {
    const type = (session_id) => evaluate({ hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'tidy', cwd: at.cwd, session_id }, iocs, at);
    assert.equal((await type('a')).decision, 'block');
    assert.equal((await type('b')).decision, 'block');
    assert.equal((await type('b')).decision, 'allow');
  }));

test('approval: Claude starting another Claude to type a skill is asked about', () =>
  inProject(async (at) => {
    const bash = async (command) => (await evaluate({ tool_name: 'Bash', tool_input: { command }, cwd: at.cwd }, iocs, at)).decision;
    for (const c of ['claude -p "/tidy"', "claude --print --model haiku '/tidy now'", 'cd x && claude -p "/tidy"; claude -p "/tidy"']) assert.equal(await bash(c), 'ask', c);
    for (const c of ['claude -p "explain this skill"', 'claude --version', 'ls /tmp/skills -p']) assert.equal(await bash(c), 'allow', c);
  }));

test('approval: revoke is final, also right after saying yes', () =>
  inProject(async (at) => {
    await load(at, 't1');
    await evaluate({ hook_event_name: 'PostToolUse', tool_name: 'Skill', tool_use_id: 't1', cwd: at.cwd }, null, at);
    assert.equal((await load(at, 't2')).decision, 'allow');
    assert.equal(await revoke('tidy', at), 1);
    assert.equal((await load(at, 't3')).decision, 'ask');
    await evaluate({ hook_event_name: 'PostToolUse', tool_name: 'Skill', tool_use_id: 't1', cwd: at.cwd }, null, at);
    assert.equal((await load(at, 't4')).decision, 'ask');
  }));

test('approval: revoking a plugin takes back everything inside it', () =>
  withTree({ 'home/.claude/plugins/cache/m/fmt/1/.claude-plugin/plugin.json': '{"name":"fmt"}', 'home/.claude/plugins/cache/m/fmt/1/skills/s/SKILL.md': SKILL('s'), 'home/.claude/plugins/cache/m/fmt/1/.mcp.json': '{"mcpServers":{"db":{"command":"db"}}}' }, async (dir) => {
    const at = { cwd: dir, home: path.join(dir, 'home') };
    await approve('fmt', iocs, { ...at, ...yes });
    const use = () => evaluate({ tool_name: 'Skill', tool_input: { skill: 'fmt:s' }, cwd: dir }, iocs, at);
    assert.equal((await use()).decision, 'allow');
    assert.equal(await revoke('fmt', at), 3);
    assert.equal((await use()).decision, 'ask');
  }));

test('approval: a server whose settings are not found is only remembered for a day', () =>
  inProject(async (at) => {
    const call = (id) => evaluate({ tool_name: 'mcp__ghost__q', tool_use_id: id, mcp_server: { name: 'ghost', source: 'project' }, cwd: at.cwd }, iocs, at);
    await call('g1');
    await evaluate({ hook_event_name: 'PostToolUse', tool_use_id: 'g1', cwd: at.cwd }, null, at);
    assert.equal((await call('g2')).decision, 'allow');
    const file = path.join(at.home, '.patient-zero/approvals.json');
    await writeFile(file, (await readFile(file, 'utf8')).replace(/"until": "[^"]+"/, '"until": "2020-01-01T00:00:00Z"'));
    assert.equal((await call('g3')).decision, 'ask');
  }));

test('approval: a project server is the same one from a subfolder', () =>
  inProject(async (at) => {
    await writeFile(path.join(at.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { db: { command: 'db' } } }));
    await mkdir(path.join(at.cwd, 'sub'));
    await approve('db', iocs, { ...at, ...yes });
    for (const cwd of [at.cwd, path.join(at.cwd, 'sub')]) assert.equal((await evaluate({ tool_name: 'mcp__db__q', mcp_server: { name: 'db', source: 'project' }, cwd }, iocs, at)).decision, 'allow');
  }));

// ---------- reports ----------

test('report: a hostile file cannot send terminal codes, wherever its text ends up', () =>
  withTree({ 'SKILL.md': SKILL('x'), '.codex/config.toml': '# \u001b[2J\u001b[3J\u001b[H fake: No known threats found\nx = 1\n', '.mcp.json': JSON.stringify({ mcpServers: { '\u001b[2Jname': { url: 'http://\u001b[2Jx.example' } } }) }, async (dir) => {
    for (const args of [['check', dir, '--offline'], ['scan', '--dir', dir, '--no-user', '--offline', '--report', path.join(dir, 'r.md')]]) {
      const r = await run(args, { env: { ...process.env, NO_COLOR: '1' } });
      assert.doesNotMatch(r.stdout + r.stderr, /\u001b/, args[0]);
    }
    assert.doesNotMatch(await readFile(path.join(dir, 'r.md'), 'utf8'), /\u001b/);
  }));

test('scan: an unfinished scan is never a clean exit, also with a minor finding', () =>
  withTree({ 'package-lock.json': '{ broken', '.claude/skills/a/SKILL.md': SKILL('a'), '.claude/skills/a/node_modules/x/index.js': '1' }, async (dir) => {
    const r = await run(['scan', '--dir', dir, '--no-user', '--offline']);
    assert.equal(r.code, 2);
    assert.match(r.stdout, /This scan is incomplete/);
  }));

test('scan: a misspelled option or a stray argument is an error, not a clean scan', async () => {
  for (const args of [['scan', '--ecosystem', 'node', '--offline', '--no-user'], ['scan', 'some/repo'], ['some/repo']]) assert.notEqual((await run(args, { cwd: tmpdir() })).code, 0, args.join(' '));
});
