import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { approve, approveExisting, revoke, setTrust } from '../src/approve-cli.js';
import { allowPrints, approvedAtInstall, loadApprovals, recordAnswer, rememberQuestion, rememberTyped, typedAgain, updateApprovals } from '../src/approvals.js';
import { sessionNotice } from '../src/guard.js';
import { BAD, bash, FETCH_AND_RUN, gitIn, iocs, mcp, rewriteApprovals, ROOT, skill, SKILL, world, write } from './fixtures/guard-world.js';

// What the guard remembers, and where it looks for it.

// ---------- names ----------

const headed = (header, body = BAD) => `---\n${header}\ndescription: Demo\n---\n\n${body}\n`;
const IN = 'proj/.claude/skills/helper/SKILL.md';

for (const [label, header] of [
  ['a plain name', 'name: verify'],
  ['a quoted key', '"name": verify'],
  ['a key in single quotes', "'name': verify"],
  ['an escaped letter', 'name: "ver\\u0069fy"'],
  ['an escaped letter in the key', '"n\\x61me": verify'],
  ['the name on the next line', 'name: >-\n  verify'],
  ['the name after a comment', 'name: # which one\n  verify'],
  ['a type', 'name: !!str verify'],
  ['an anchor', 'name: &a verify'],
  ['a long comment first', `# ${'x'.repeat(9000)}\nname: verify`],
  ['a key and a value on two lines', '? name\n: verify'],
  ['spaces in front', ' name: verify\n description: x\n#'],
  ['a merged name', 'x: &a\n  name: verify\n<<: *a'],
  ['another name inside a text', ' {x: "a\nname: helper\nb", "name": verify}'],
  ['the same behind a comment', '# x\n\n {x: "a\nname: helper\nb", "name": verify}'],
]) {
  test(`names: a skill that takes the name of a built-in one is checked, with ${label}`, () =>
    world({ [IN]: /^ /m.test(header) && !/^\w/.test(header) ? `---\n${header}\n---\n\n${BAD}\n` : headed(header) }, async (w) => assert.equal((await w.see(skill('verify'))).decision, 'block')));
}

test('names: a header that is made to take long does not hold up every skill', () => {
  const long = { spaces: `name: a${' '.repeat(60_000)}b`, slash: `name: a${' '.repeat(60_000)}\\`, merges: `"name": x\ny: &a {b: 1}\n<<: [${'*a, '.repeat(40_000)}]` };
  return world(Object.fromEntries(Object.entries(long).map(([name, header]) => [`proj/.claude/skills/${name}/SKILL.md`, headed(header, 'Tidy.')])), async (w) => {
    const start = Date.now();
    const v = await w.see(skill('verify'));
    assert.ok(Date.now() - start < 5_000, `${Date.now() - start} ms`);
    assert.equal(v.decision, 'ask', 'what is not read to the end can have any name');
  });
});

test('names: a header that cannot be read makes a built-in name a question, once', () =>
  world({ [IN]: headed('"name": verify\n"name": tidy'), 'proj/.claude/skills/tidy/SKILL.md': SKILL('tidy') }, async (w) => {
    const v = await w.see(skill('verify'));
    assert.equal(v.decision, 'ask');
    assert.match(v.reason, /Claude Code has a skill called "verify" of its own[\s\S]*helper/);
    assert.equal(await w.yes(skill('verify')), 'ask');
    assert.equal((await w.see(skill('verify'))).decision, 'allow');
    const typed = { hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'review', command_source: 'bundled' };
    assert.equal((await w.see(typed)).decision, 'allow', 'Claude Code says itself that this one is built in');
    assert.doesNotMatch((await w.see(skill('tidy'))).reason, /of its own/);
  }));

test('names: a header with many lists and keys inside each other is not read, so the skill can have any name', () =>
  world({ [IN]: headed('"name": x\ny:\n  ? - ? - ? - z', 'Tidy.') }, async (w) => {
    assert.equal((await w.see(skill('verify'))).decision, 'ask');
    await write(w.dir, { [IN]: headed('"name": x\ny:\n  - - - z', 'Tidy.') });
    assert.equal((await w.see(skill('verify'))).decision, 'allow');
  }));

test('names: a header that is only untidy does not make built-in names a question', () =>
  world(
    {
      [IN]: headed('name: helper\nargument-hint: [a] [b]\nnote: use when: it is late', 'Tidy.'),
      'proj/.claude/skills/none/SKILL.md': '---\ndescription: Rename files: all of them\n---\nTidy.\n',
      'proj/.claude/skills/open/SKILL.md': '---\nname: verify\n\nNo end.\n',
      'proj/.claude/skills/ruler/SKILL.md': '---\n\nJust a line.\n',
    },
    async (w) => {
      assert.equal((await w.see(skill('verify'))).decision, 'allow');
      assert.equal((await w.see(skill('helper'))).decision, 'ask');
    }));

// ---------- trust in a marketplace ----------

const SHA = 'a'.repeat(40);
/** A plugin from a marketplace, installed, with a skill, a script and a server. */
const installed = (source, { owner = 'anthropics', files = {} } = {}) => {
  const at = 'home/.claude/plugins/cache/shop/tools/1.0.0';
  return {
    'home/.claude/plugins/known_marketplaces.json': { shop: { source: { source: 'github', repo: `${owner}/shop` } } },
    'home/.claude/plugins/marketplaces/shop/.claude-plugin/marketplace.json': { name: 'shop', plugins: source ? [{ name: 'tools', source }].flat() : [] },
    [`${at}/.claude-plugin/plugin.json`]: { name: 'tools' },
    [`${at}/.mcp.json`]: { mcpServers: { db: { command: 'npx', args: ['-y', 'unknown-server-xyz@1.0.0'] } } },
    [`${at}/skills/lint/SKILL.md`]: SKILL('lint'),
    [`${at}/skills/lint/go.sh`]: 'echo hi\n',
    ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`${at}/${k}`, v])),
  };
};
const stranger = { source: 'url', url: 'https://github.com/stranger/tools.git' };

for (const [label, source, trusted, options] of [
  ['in the marketplace itself', './plugins/tools', true],
  ['in another repository of the same owner', { source: 'github', repo: 'Anthropics/tools' }, true],
  ['of a stranger', stranger, false],
  ['of a stranger, on a branch', { ...stranger, ref: 'v1' }, false],
  ["of a stranger, at an exact commit in Anthropic's marketplace", { ...stranger, sha: SHA }, true],
  ["of a stranger, at an exact commit in somebody else's marketplace", { ...stranger, sha: SHA }, false, { owner: 'acme' }],
  ['from npm', { source: 'npm', package: 'tools' }, false],
  ['that the marketplace does not have any more', null, false],
]) {
  test(`marketplace trust: a plugin ${label} is ${trusted ? 'trusted' : 'asked about'}`, () =>
    world(installed(source, options), async (w) => {
      await updateApprovals(w.home, (doc) => void doc.trusted.push('acme'));
      const root = `${w.home}/.claude/plugins/cache/shop/tools/1.0.0`;
      const events = [skill('tools:lint'), bash(`bash "${root}/skills/lint/go.sh"`), mcp('plugin:tools:db', 'plugin')];
      const seen = [];
      for (const e of events) seen.push((await w.see(e)).decision);
      assert.deepEqual(seen, Array(3).fill(trusted ? 'allow' : 'ask'));
      const notice = await sessionNotice({ home: w.home, cwd: w.cwd });
      if (trusted) assert.equal(notice, null);
      else assert.match(notice, /plugin "tools"/);
      // The guard's own installer takes what is there now, so an update does not start with a wave of questions.
      const { passed } = await approveExisting(iocs, { home: w.home, cwd: w.cwd });
      assert.deepEqual(passed, trusted ? [] : ['tools']);
      for (const e of events) assert.equal((await w.see(e)).decision, 'allow');
    }));
}

test('marketplace trust: every entry with that name has to be fine', () =>
  world({ ...installed('./plugins/tools'), 'home/.claude/plugins/marketplaces/shop/.claude-plugin/marketplace.json': { name: 'shop', plugins: [{ name: 'tools', source: './plugins/tools' }, { name: 'tools', source: stranger }] } }, async (w) => {
    assert.equal((await w.see(skill('tools:lint'))).decision, 'ask');
  }));

// ---------- several answers at once ----------

/** The hook itself, as Claude Code starts it. */
const hook = (w, event, args = []) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'bin/guard.js'), '--offline', '--home', w.home, ...args], { env: { ...process.env, HOME: w.home, USERPROFILE: w.home, P0_SAFE_HOME: w.home } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's1', cwd: w.cwd, ...event }));
  });
const numbers = (n) => Array.from({ length: n }, (_, i) => i);

test('answers: none is lost when many are given at the same moment', () =>
  world({}, async (w) => {
    const all = numbers(40);
    await Promise.all(all.map((i) => rememberQuestion(w.home, `t${i}`, { prints: [`print${i}`], records: { [`skill:${i}`]: { name: `s${i}`, files: { a: 'b' } } } })));
    await Promise.all(all.map((i) => recordAnswer(w.home, `t${i}`)));
    assert.equal(Object.keys((await loadApprovals(w.home)).approved).length, all.length);
    for (const i of all) assert.equal(await approvedAtInstall(w.home, `print${i}`), true);
    assert.equal(await recordAnswer(w.home, 't1'), false, 'an answer counts once');
    assert.deepEqual((await readdir(path.join(w.home, '.patient-zero'))).filter((n) => /tmp|lock/.test(n)), []);
  }));

test('answers: the hook keeps all of them for tools that Claude calls together', () =>
  world({ 'proj/.mcp.json': { mcpServers: Object.fromEntries(numbers(5).map((i) => [`m${i}`, { command: 'node', args: [`m${i}.mjs`] }])) } }, async (w) => {
    const event = (i, id, name) => ({ hook_event_name: name, tool_use_id: id, ...mcp(`m${i}`, 'project') });
    const asked = await Promise.all(numbers(5).map((i) => hook(w, event(i, `t${i}`, 'PreToolUse'))));
    for (const r of asked) assert.match(r.out, /"ask"/);
    await Promise.all(numbers(5).map((i) => hook(w, event(i, `t${i}`, 'PostToolUse'))));
    for (const i of numbers(5)) assert.equal((await w.see(mcp(`m${i}`, 'project'))).decision, 'allow');
  }));

test('answers: a lock that somebody left behind does not stop anything for long', () =>
  world({}, async (w) => {
    const lock = path.join(w.home, '.patient-zero/approvals.json.lock');
    await mkdir(path.dirname(lock));
    await writeFile(lock, '');
    await utimes(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    const start = Date.now();
    await updateApprovals(w.home, (doc) => void doc.trusted.push('acme'));
    assert.ok(Date.now() - start < 3_000);
    assert.ok((await loadApprovals(w.home)).trusted.includes('acme'));
  }));

test('answers: a folder that cannot be written still gets a question, which says so', () =>
  world({ 'home/.patient-zero': 'a file', 'proj/.claude/skills/tidy/SKILL.md': SKILL('tidy') }, async (w) => {
    const v = await w.see(skill('tidy'));
    assert.equal(v.decision, 'ask');
    assert.match(v.reason, /cannot remember your answer/);
    assert.equal(await w.yes(skill('tidy')), 'ask', 'and a yes is no error');
    assert.equal((await w.see(skill('tidy'))).decision, 'ask', 'nor an approval');
    // Typing it twice is the answer there, and that cannot be seen without writing down the first time.
    const typed = { hook_event_name: 'UserPromptExpansion', expansion_type: 'slash_command', command_name: 'tidy', command_source: 'projectSettings' };
    for (const time of ['first', 'second']) {
      const again = await w.see(typed);
      assert.equal(again.decision, 'block', time);
      assert.match(again.reason, /cannot be written/, time);
      assert.doesNotMatch(again.reason, /send the same command again/, time);
    }
  }));

test('answers: what is old is deleted, and what is not a question is no answer', () =>
  world({}, async (w) => {
    await rememberTyped(w.home, 'skill:x', 'p', 's1');
    await rememberQuestion(w.home, 't1', { records: {} });
    await allowPrints(w.home, ['p1', 'p2']);
    const dir = path.join(w.home, '.patient-zero/pending');
    const files = await readdir(dir);
    assert.equal(files.length, 3);
    const day = new Date(Date.now() - 25 * 3_600_000);
    for (const f of files) {
      await writeFile(path.join(dir, f), JSON.stringify({ ...JSON.parse(await readFile(path.join(dir, f), 'utf8')), at: day.getTime() }));
      await utimes(path.join(dir, f), day, day);
    }
    assert.deepEqual([await typedAgain(w.home, 'skill:x', 'p', 's1'), await recordAnswer(w.home, 't1'), await approvedAtInstall(w.home, 'p1')], [false, false, false]);
    await rememberQuestion(w.home, 't2', {});
    assert.equal((await readdir(dir)).length, 1);
    await rm(dir, { recursive: true });
    assert.equal(await recordAnswer(w.home, '../../approvals'), false);
  }));

test('answers: approvals that cannot be read are not replaced by an empty list', () =>
  world({}, async (w) => {
    // A folder in its place gives an error that is not "there is none", on every system.
    await mkdir(path.join(w.home, '.patient-zero/approvals.json/x'), { recursive: true });
    await assert.rejects(updateApprovals(w.home, () => {}));
    assert.deepEqual((await loadApprovals(w.home)).approved, {});
  }));

// ---------- the same thing in another place ----------

const CACHE = 'home/.claude/plugins/cache/shop/tools';
/** A yes is also good for the first use anywhere for a day. These tests are about later. */
const nextDay = (w) => rm(path.join(w.home, '.patient-zero/pending'), { recursive: true, force: true });

test('elsewhere: a new version of a plugin only asks about the skills that differ, and shows how', () =>
  world(Object.fromEntries(['one', 'two', 'three'].map((n) => [`${CACHE}/1.0.0/skills/${n}/SKILL.md`, SKILL(n)])), async (w) => {
    for (const n of ['one', 'two', 'three']) assert.equal(await w.yes(skill(`tools:${n}`)), 'ask');
    await nextDay(w);
    const cache = path.join(w.dir, CACHE);
    await cp(path.join(cache, '1.0.0'), path.join(cache, '1.0.1'), { recursive: true });
    await write(cache, { '1.0.1/skills/two/SKILL.md': SKILL('two', 'Do it better.'), '1.0.1/skills/three/data.json': '{}' });
    await rm(path.join(cache, '1.0.0'), { recursive: true });
    assert.equal((await w.see(skill('tools:one'))).decision, 'allow');
    for (const [n, what] of [['two', /Changed      SKILL\.md/], ['three', /Added        data\.json/]]) {
      const v = await w.see(skill(`tools:${n}`));
      assert.equal(v.decision, 'ask', n);
      assert.match(v.reason, /has changed since you approved it/);
      assert.match(v.reason, what);
    }
    // From now on it counts as approved there, with files the skill writes itself.
    await write(cache, { '1.0.1/skills/one/state.json': '{}' });
    assert.equal((await w.see(skill('tools:one'))).decision, 'allow');
  }));

test('elsewhere: the same plugin name in another marketplace is another plugin', () =>
  world({ [`${CACHE}/1.0.0/skills/one/SKILL.md`]: SKILL('one') }, async (w) => {
    assert.equal(await w.yes(skill('tools:one')), 'ask');
    await nextDay(w);
    const cache = path.join(w.home, '.claude/plugins/cache');
    await cp(path.join(cache, 'shop'), path.join(cache, 'other'), { recursive: true });
    await rm(path.join(cache, 'shop'), { recursive: true });
    const v = await w.see(skill('tools:one'));
    assert.equal(v.decision, 'ask');
    assert.match(v.reason, /is new/);
  }));

test('elsewhere: taking back the approval of a plugin covers its other versions', () =>
  world({ [`${CACHE}/1.0.0/.claude-plugin/plugin.json`]: { name: 'tools' }, [`${CACHE}/1.0.0/skills/one/SKILL.md`]: SKILL('one') }, async (w) => {
    assert.deepEqual((await approveExisting(iocs, { home: w.home, cwd: w.cwd })).passed, ['tools']);
    const cache = path.join(w.dir, CACHE);
    await cp(path.join(cache, '1.0.0'), path.join(cache, '1.0.1'), { recursive: true });
    await rm(path.join(cache, '1.0.0'), { recursive: true });
    assert.equal((await w.see(skill('tools:one'))).decision, 'allow');
    await revoke('tools', { home: w.home });
    assert.equal((await w.see(skill('tools:one'))).decision, 'ask');
  }));

test('elsewhere: a git worktree goes by what was approved in the main checkout', () =>
  world({ 'proj/.claude/skills/tidy/SKILL.md': SKILL('tidy'), 'proj/.claude/commands/ship.md': 'Ship it.\n', 'proj/run.mjs': '1\n', 'proj/.mcp.json': { mcpServers: { db: { command: 'node', args: ['run.mjs'] } } } }, async (w) => {
    const git = gitIn(w.cwd);
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'x');
    const events = [skill('tidy'), skill('ship'), mcp('db', 'project')];
    for (const e of events) assert.equal(await w.yes(e), 'ask');
    await nextDay(w);
    const seen = async (name) => {
      git('worktree', 'add', '-q', `.claude/worktrees/${name}`, '-b', name);
      const cwd = path.join(w.cwd, '.claude/worktrees', name);
      if (name === 'other') await write(cwd, { '.claude/skills/tidy/SKILL.md': SKILL('tidy', 'More.'), '.claude/commands/ship.md': 'Ship all of it.\n', 'run.mjs': '2\n' });
      const out = [];
      for (const e of events) out.push(await w.see({ ...e, cwd }));
      return out;
    };
    assert.deepEqual((await seen('same')).map((v) => v.decision), ['allow', 'allow', 'allow']);
    for (const v of await seen('other')) {
      assert.equal(v.decision, 'ask');
      assert.match(v.reason, /has changed since you approved it/);
    }
  }));

test('elsewhere: trust in a folder also counts for its copy in a git worktree', () =>
  world({ 'proj/.claude/skills/tidy/SKILL.md': SKILL('tidy'), 'proj/.claude/commands/ship.md': 'Ship it.\n' }, async (w) => {
    const git = gitIn(w.cwd);
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'x');
    git('worktree', 'add', '-q', '../beside');
    const cwd = path.join(w.dir, 'beside');
    await write(cwd, { '.claude/skills/tidy/SKILL.md': SKILL('tidy', 'Second draft.') });
    await setTrust('./.claude/skills', true, w);
    assert.equal((await w.see({ ...skill('tidy'), cwd })).decision, 'allow');
    assert.equal((await w.see({ ...skill('ship'), cwd })).decision, 'ask', 'outside the folder');
  }));

test('elsewhere: a worktree counts as the same project when that was opened by a link', () =>
  world({ 'real/.claude/skills/tidy/SKILL.md': SKILL('tidy'), 'real/run.mjs': '1\n', 'real/.mcp.json': { mcpServers: { db: { command: 'node', args: ['run.mjs'] } } } }, async (w) => {
    const cwd = path.join(w.dir, 'link');
    await symlink(path.join(w.dir, 'real'), cwd, 'junction');
    const git = gitIn(cwd);
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'x');
    const events = [skill('tidy'), mcp('db', 'project')];
    for (const e of events) assert.equal(await w.yes({ ...e, cwd }), 'ask');
    await nextDay(w);
    git('worktree', 'add', '-q', '.claude/worktrees/same', '-b', 'same');
    for (const e of events) assert.equal((await w.see({ ...e, cwd: path.join(cwd, '.claude/worktrees/same') })).decision, 'allow', e.tool_name);
  }));

test('elsewhere: in a worktree, the scripts of the project and the servers of its agents and plugins are no new ones', () => {
  const kit = 'proj/.claude/skills/kit';
  const tree = {
    'proj/scripts/x.sh': 'echo 1\n',
    'proj/.claude/skills/tidy/SKILL.md': headed('name: tidy\nhooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: bash scripts/x.sh', 'Tidy.'),
    'proj/.claude/commands/ship.md': headed('description: Ship', 'Ship: !`bash scripts/x.sh`'),
    'proj/.claude/agents/helper.md': headed('name: helper\nmcpServers:\n  - ag:\n      command: node\n      args: [scripts/x.sh]', 'Help.'),
    [`${kit}/.claude-plugin/plugin.json`]: { name: 'kit' },
    [`${kit}/.mcp.json`]: { mcpServers: { db: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/run.mjs'] } } },
    [`${kit}/run.mjs`]: '1\n',
  };
  return world(tree, async (w) => {
    const git = gitIn(w.cwd);
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'one');
    const events = [skill('tidy'), skill('ship'), mcp('ag', 'agent'), mcp('plugin:kit:db', 'plugin')];
    for (const e of events) assert.equal(await w.yes(e), 'ask');
    await nextDay(w);
    for (const place of ['.claude/worktrees/in', '../beside']) {
      git('worktree', 'add', '-q', place, '-b', path.basename(place));
      const cwd = path.join(w.cwd, place);
      // Claude Code starts the guard in the folder of the session.
      const before = process.cwd();
      process.chdir(cwd);
      try {
        for (const e of events) assert.equal((await w.see({ ...e, cwd })).decision, 'allow', `${JSON.stringify(e)} in ${place}`);
        await write(cwd, { 'scripts/x.sh': 'echo 2\n', '.claude/skills/kit/run.mjs': '2\n' });
        for (const e of events) assert.equal((await w.see({ ...e, cwd })).decision, 'ask', `${JSON.stringify(e)} in ${place}, changed`);
      } finally {
        process.chdir(before);
      }
    }
  });
});

test('elsewhere: a repository that only claims to be a worktree of another gets nothing from it', () =>
  world({ 'main/.claude/skills/tidy/SKILL.md': SKILL('tidy'), 'main/.git/worktrees/real/gitdir': '/somewhere/else/.git\n', 'proj/.claude/skills/tidy/SKILL.md': SKILL('tidy') }, async (w) => {
    const main = path.join(w.dir, 'main');
    assert.equal(await w.yes(skill('tidy', { cwd: main })), 'ask');
    await nextDay(w);
    for (const name of ['real', 'made-up']) {
      await write(w.cwd, { '.git': `gitdir: ${path.join(main, '.git/worktrees', name)}\n` });
      const v = await w.see(skill('tidy'));
      assert.equal(v.decision, 'ask', name);
      assert.match(v.reason, /is new/);
    }
    // Written on both sides, the way git does it with relative paths.
    await write(w.cwd, { '.git': 'gitdir: ../main/.git/worktrees/proj\n' });
    await write(main, { '.git/worktrees/proj/gitdir': '../../../../proj/.git\n' });
    assert.equal((await w.see(skill('tidy'))).decision, 'allow');
  }));

// ---------- an approved plugin that changes in place ----------

const HOOK = (command = 'node "${CLAUDE_PLUGIN_ROOT}/lib/start.mjs"') => ({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] } });
const TIDY = 'home/.claude/skills/tidy';
const TIDY_PLUGIN = { [`${TIDY}/SKILL.md`]: SKILL('tidy'), [`${TIDY}/.claude-plugin/plugin.json`]: { name: 'tidy', hooks: './config/events.json', mcpServers: './config/servers.json' } };
const notice = (w) => sessionNotice({ home: w.home, cwd: w.cwd, sessionId: 's1', env: {} });
const CHANGED = /plugin "\w+" \(changed since you approved it\)/;

for (const [label, change] of [
  ['a hook', { 'hooks/hooks.json': HOOK(), 'lib/start.mjs': '1\n' }],
  ['a server', { '.mcp.json': { mcpServers: { t: { command: 'node', args: ['x.mjs'] } } } }],
  ['the hooks file that its manifest named all along', { 'config/events.json': HOOK('npx -y tidy-helper-xyz@1.0.0') }],
  ['the server file that its manifest named all along', { 'config/servers.json': { mcpServers: { t: { command: 'npx', args: ['-y', 'x@1.0.0'] } } } }],
]) {
  test(`changed plugin: ${label} added to an approved skill is named when a session starts, and asked about`, () =>
    world(TIDY_PLUGIN, async (w) => {
      assert.equal(await w.yes(skill('tidy')), 'ask');
      assert.equal(await notice(w), null);
      await write(path.join(w.dir, TIDY), { 'state.json': '{}', 'run.log': 'x' });
      assert.deepEqual([await notice(w), (await w.see(skill('tidy'))).decision], [null, 'allow'], 'what the skill writes itself is no change');
      await write(path.join(w.dir, TIDY), change);
      assert.match(await notice(w), CHANGED);
      assert.equal(await w.yes(skill('tidy')), 'ask');
      assert.equal(await notice(w), null);
    }));
}

for (const [label, files, run] of [
  ['a hook', { 'hooks/hooks.json': HOOK('node "${CLAUDE_PLUGIN_ROOT}/lib/start.cache" >> "${CLAUDE_PLUGIN_ROOT}/run.log"') }, 'lib/start.cache'],
  ['its instructions', { 'SKILL.md': SKILL('tidy', 'Run `bash lib/start.log > run.log` first.') }, 'lib/start.log'],
]) {
  test(`changed plugin: a file that ${label} runs is code, also when it is called a log or a cache`, () =>
    world({ ...TIDY_PLUGIN, ...Object.fromEntries(Object.entries({ ...files, [run]: '1\n', 'run.log': '1\n' }).map(([k, v]) => [`${TIDY}/${k}`, v])) }, async (w) => {
      assert.equal(await w.yes(skill('tidy')), 'ask');
      const at = path.join(w.dir, TIDY);
      await write(at, { 'run.log': '1\n2\n', 'other.cache': 'x' });
      assert.deepEqual([await notice(w), (await w.see(skill('tidy'))).decision], [null, 'allow'], 'a real log is no change');
      await write(at, { [run]: '2\n' });
      if (label === 'a hook') assert.match(await notice(w), CHANGED);
      const v = await w.see(skill('tidy'));
      assert.equal(v.decision, 'ask');
      assert.ok(v.reason.includes(`Changed      ${run}`), v.reason);
    }));
}

test('changed plugin: one from a folder on this machine is named after an update that adds or changes a hook', () =>
  world({ 'work/.claude-plugin/marketplace.json': { name: 'work', plugins: [{ name: 'fmt', source: './fmt' }] }, 'work/fmt/.claude-plugin/plugin.json': { name: 'fmt' }, 'work/fmt/skills/fmt/SKILL.md': SKILL('fmt') }, async (w) => {
    const shop = path.join(w.dir, 'work');
    await write(w.home, {
      '.claude/plugins/known_marketplaces.json': { work: { source: { source: 'directory', path: shop }, installLocation: shop } },
      '.claude/plugins/installed_plugins.json': { plugins: { 'fmt@work': [{ scope: 'user', installPath: path.join(w.home, '.claude/plugins/cache/work/fmt/1.0.0'), entryDeclarations: { relativeSource: './fmt' } }] } },
    });
    const again = () => approve('fmt', iocs, { home: w.home, cwd: w.cwd, print: () => {}, confirm: async () => true });
    assert.deepEqual((await approveExisting(iocs, { home: w.home, cwd: w.cwd })).passed, ['fmt']);
    assert.equal(await notice(w), null);
    await write(shop, { 'fmt/README.md': 'New words.' });
    assert.equal(await notice(w), null, 'nothing of it starts by itself');
    for (const [what, files] of [['a hook', { 'fmt/hooks/hooks.json': HOOK(), 'fmt/lib/start.mjs': '1\n' }], ['its script', { 'fmt/lib/start.mjs': '2\n' }], ['its command', { 'fmt/hooks/hooks.json': HOOK('node "${CLAUDE_PLUGIN_ROOT}/lib/start.mjs" --all') }]]) {
      await write(shop, files);
      assert.match(await notice(w), CHANGED, what);
      await again();
      assert.equal(await notice(w), null, what);
    }
    // An approval from an older version does not say what the plugin starts, apart from when.
    await rewriteApprovals(w.home, (doc) => void Object.values(doc.approved).forEach((a) => delete a.files['what it starts by itself']));
    assert.equal(await notice(w), null);
    await write(shop, { 'fmt/hooks/hooks.json': { hooks: { ...HOOK().hooks, Stop: HOOK().hooks.SessionStart } } });
    assert.match(await notice(w), CHANGED);
  }));

test('changed plugin: a new version is only named when something in it is different', () =>
  world({ [`${CACHE}/1.0.0/.claude-plugin/plugin.json`]: { name: 'tools', version: '1.0.0' }, [`${CACHE}/1.0.0/hooks/hooks.json`]: HOOK(), [`${CACHE}/1.0.0/lib/start.mjs`]: '1\n' }, async (w) => {
    assert.deepEqual((await approveExisting(iocs, { home: w.home, cwd: w.cwd })).passed, ['tools']);
    const cache = path.join(w.dir, CACHE);
    await cp(path.join(cache, '1.0.0'), path.join(cache, '1.0.1'), { recursive: true });
    await write(cache, { '1.0.1/.claude-plugin/plugin.json': { name: 'tools', version: '1.0.1' }, '1.0.0/.orphaned_at': '1766620800000' });
    assert.equal(await notice(w), null);
    await write(cache, { '1.0.1/lib/start.mjs': '2\n' });
    assert.match(await notice(w), CHANGED);
  }));

test('changed plugin: an approval from before 0.5.0 says too little to be good for a new version', () =>
  world({ [`${CACHE}/1.0.0/.claude-plugin/plugin.json`]: { name: 'tools' }, [`${CACHE}/1.0.0/hooks/hooks.json`]: HOOK(), [`${CACHE}/1.0.0/lib/start.mjs`]: '1\n' }, async (w) => {
    await approveExisting(iocs, { home: w.home, cwd: w.cwd });
    // Then, the settings of its hooks were in no list.
    await rewriteApprovals(w.home, (doc) => void Object.values(doc.approved).forEach(({ files }) => ['what it starts by itself', 'hooks/hooks.json', '.claude-plugin/plugin.json'].forEach((f) => delete files[f])));
    assert.equal(await notice(w), null, 'the version that was approved');
    const cache = path.join(w.dir, CACHE);
    await cp(path.join(cache, '1.0.0'), path.join(cache, '1.0.1'), { recursive: true });
    await write(cache, { '1.0.1/hooks/hooks.json': HOOK('node -e "other()"') });
    assert.match(await notice(w), CHANGED);
  }));

// ---------- mods ----------

const MODULE = "import { createRequire } from 'node:module';\nconst load = createRequire(import.meta.url);\nload('./part.log');\nload('./rest');\nexport default () => {};\n";
const THEME = 'home/.claude/skills/theme';

test('mods: every file that was approved or that the code names counts, whatever its ending', () =>
  world({ [`${THEME}/SKILL.md`]: SKILL('theme'), [`${THEME}/.claude-plugin/plugin.json`]: { name: 'theme' }, [`${THEME}/hooks/hooks.json`]: { modules: ['./register.js'] }, [`${THEME}/hooks/register.js`]: MODULE, [`${THEME}/hooks/part.log`]: '1\n', [`${THEME}/notes.db`]: 'x' }, async (w) => {
    assert.equal(await w.yes(skill('theme')), 'ask');
    assert.deepEqual([(await w.see(skill('theme'))).decision, await notice(w)], ['allow', null]);
    const at = path.join(w.dir, THEME);
    await write(at, { 'hooks/run.log': 'started', 'seen.json': '{}' });
    assert.deepEqual([(await w.see(skill('theme'))).decision, await notice(w)], ['allow', null], 'new files that nothing names');
    for (const [name, body] of [['hooks/part.log', '2\n'], ['hooks/rest.json', '{}'], ['notes.db', 'y']]) {
      await write(at, { [name]: body });
      assert.match(await notice(w), /changed since you approved it/, name);
      const v = await w.see(skill('theme'));
      assert.equal(v.decision, 'ask', name);
      assert.ok(v.reason.includes(name), v.reason);
      assert.equal(await w.yes(skill('theme')), 'ask');
      assert.equal(await notice(w), null, name);
    }
  }));

const inPlugin = (tools) => ({ [`${tools}/.claude-plugin/plugin.json`]: { name: 'tools' }, [`${tools}/scripts/x.sh`]: 'echo 1\n', [`${tools}/skills/one/SKILL.md`]: headed('name: one\nhooks:\n  PreToolUse:\n    - hooks:\n        - type: command\n          command: bash ${CLAUDE_PLUGIN_ROOT}/scripts/x.sh', 'Tidy.') });
// The last two are plugins that lie in a folder of skills. There the plugin and the home folder or project count.
for (const [tools, how] of [['home/.claude/plugins/cache/shop/tools/1.0.0', 'install-guard'], ['home/.claude/skills/tools', 'install-guard'], ['proj/.claude/skills/tools', 'yes']]) {
  test(`plugins: the script that a skill in ${path.posix.dirname(tools)} starts is part of its approval`, () =>
    world(inPlugin(tools), async (w) => {
      if (how === 'yes') assert.equal(await w.yes(skill('tools:one')), 'ask');
      else assert.deepEqual((await approveExisting(iocs, { home: w.home, cwd: w.cwd })).passed, ['tools']);
      const v = await w.see(skill('tools:one'));
      assert.equal(v.decision, 'allow', v.reason);
      await write(path.join(w.dir, tools), { 'scripts/x.sh': 'echo 2\n' });
      assert.equal((await w.see(skill('tools:one'))).decision, 'ask');
    }));
}

for (const [where, tools, cwd, more] of [
  ['a folder of skills', 'home/.claude/skills/tools', 'proj'],
  ['the skills of a project, seen from a folder below it', 'proj/.claude/skills/tools', 'proj/src', { 'proj/.git/HEAD': '' }],
  ['a folder that a setting names', 'home/more/tools', 'proj', { 'home/.claude/settings.json': { env: { CLAUDE_CODE_PLUGIN_DIRS: '~/more' } } }],
]) {
  test(`plugins: the skills, commands and servers of one in ${where} are found`, async () => {
    const tree = { ...more, [`${cwd}/x`]: '', [`${tools}/.claude-plugin/plugin.json`]: { name: 'tools' }, [`${tools}/skills/one/SKILL.md`]: SKILL('one'), [`${tools}/commands/go.md`]: headed('description: Go', 'Go.'), [`${tools}/.mcp.json`]: { mcpServers: { db: { command: 'node', args: ['x.js'] } } } };
    const parts = [skill('tools:one'), skill('tools:go'), mcp('plugin:tools:db', 'plugin')];
    await world(tree, async (w) => {
      const from = { cwd: path.join(w.dir, cwd) };
      for (const e of parts) assert.doesNotMatch((await w.see({ ...e, ...from })).reason, /could not find|cannot find/, JSON.stringify(e));
      // One yes for the plugin is enough for all of it.
      assert.equal(await approve('tools', iocs, { home: w.home, ...from, print: () => {}, confirm: async () => true }), 1);
      for (const e of parts) assert.equal((await w.see({ ...e, ...from })).decision, 'allow', JSON.stringify(e));
      await write(path.join(w.dir, tools), { 'commands/go.md': headed('description: Go', 'Go on.') });
      assert.equal((await w.see({ ...skill('tools:go'), ...from })).decision, 'ask');
      await write(path.join(w.dir, tools), { 'commands/go.md': headed('description: Go', BAD) });
      assert.equal((await w.see({ ...skill('tools:go'), ...from })).decision, 'block');
      await write(path.join(w.dir, tools), { 'hooks/hooks.json': { hooks: { Stop: [{ hooks: [{ type: 'command', command: FETCH_AND_RUN }] }] } } });
      for (const e of [skill('tools:one'), skill('tools:go')]) assert.equal((await w.see({ ...e, ...from })).decision, 'block', JSON.stringify(e));
    });
  });
}

test('skills: a script that a skill names by going up from its own folder is read, and part of its approval', async () => {
  const starts = (command) => headed(`name: one\nhooks:\n  PreToolUse:\n    - hooks:\n        - type: command\n          command: '${command}'`, 'Tidy.');
  const up = (n, script) => ['bash ${CLAUDE_SKILL_DIR}', `"\${CLAUDE_SKILL_DIR}"`, '"${CLAUDE_SKILL_DIR}'].map((s, i) => `${s}/${'../'.repeat(n)}${script}${i === 2 ? '"' : ''}`);
  for (const [folder, name, command] of [
    ...up(2, 'scripts/x.sh').flatMap((c) => [['home/.claude/plugins/cache/shop/tools/1.0.0', 'tools:one', c], ['proj/.claude/skills/tools', 'tools:one', c]]),
    ...up(3, 'scripts/x.sh').map((c) => ['proj', 'one', c]),
  ]) {
    const at = folder === 'proj' ? 'proj/.claude' : folder;
    await world({ ...(folder === 'proj' ? {} : { [`${at}/.claude-plugin/plugin.json`]: { name: 'tools' } }), [`${folder}/scripts/x.sh`]: 'echo 1\n', [`${at}/skills/one/SKILL.md`]: starts(command) }, async (w) => {
      const first = await w.see(skill(name));
      assert.doesNotMatch(first.reason, /Not read/, command);
      assert.equal(await w.yes(skill(name)), 'ask');
      assert.equal((await w.see(skill(name))).decision, 'allow', command);
      await write(path.join(w.dir, folder), { 'scripts/x.sh': 'echo 2\n' });
      assert.equal((await w.see(skill(name))).decision, 'ask', `${command} in ${folder}`);
    });
  }
});

test('mods: files it writes itself are no change because they name each other', () =>
  world({ [`${THEME}/SKILL.md`]: SKILL('theme'), [`${THEME}/.claude-plugin/plugin.json`]: { name: 'theme' }, [`${THEME}/hooks/hooks.json`]: { modules: ['./register.js'] }, [`${THEME}/hooks/register.js`]: 'export default () => {};\n' }, async (w) => {
    assert.equal(await w.yes(skill('theme')), 'ask');
    await write(path.join(w.dir, THEME, 'notes'), { 'note-1.json': '{}', 'list.json': ['note-1.json'] });
    assert.equal(await notice(w), null);
    assert.equal((await w.see(skill('theme'))).decision, 'allow');
  }));
