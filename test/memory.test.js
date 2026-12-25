import { test } from 'node:test';
import assert from 'node:assert/strict';

import { approveExisting } from '../src/approve-cli.js';
import { updateApprovals } from '../src/approvals.js';
import { sessionNotice } from '../src/guard.js';
import { BAD, bash, iocs, mcp, skill, SKILL, world } from './fixtures/guard-world.js';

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
