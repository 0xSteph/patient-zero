import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { approveExisting } from '../src/approve-cli.js';
import { allowPrints, approvedAtInstall, loadApprovals, recordAnswer, rememberQuestion, rememberTyped, typedAgain, updateApprovals } from '../src/approvals.js';
import { sessionNotice } from '../src/guard.js';
import { BAD, bash, iocs, mcp, ROOT, skill, SKILL, world } from './fixtures/guard-world.js';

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
]) {
  test(`names: a skill that takes the name of a built-in one is checked, with ${label}`, () =>
    world({ [IN]: label === 'spaces in front' ? `---\n${header}\n---\n\n${BAD}\n` : headed(header) }, async (w) => assert.equal((await w.see(skill('verify'))).decision, 'block')));
}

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
