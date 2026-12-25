import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BAD, skill, SKILL, world } from './fixtures/guard-world.js';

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
