// What the command line answers, and what it leaves for the person to decide.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import { loadApprovals, updateApprovals } from '../src/approvals.js';
import { approve, approveExisting, revoke } from '../src/approve-cli.js';
import { useClaudeDir } from '../src/claude-dir.js';
import { iocs, ROOT, skill, SKILL, world, write } from './fixtures/guard-world.js';

/** Starts the program with a home folder of its own, and without a PATH: there is no Claude Code and no git to start. */
const NO_PATH = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:path|claude_config_dir)$/i.test(k)));
function run(w, ...args) {
  return new Promise((resolve) => {
    const env = { ...NO_PATH, HOME: w.home, USERPROFILE: w.home, P0_SAFE_HOME: w.home, NO_COLOR: '1', PATIENT_ZERO_IOCS_PATH: path.join(ROOT, 'test/fixtures/iocs-test.json') };
    const child = spawn(process.execPath, [path.join(ROOT, 'bin/cli.js'), ...args], { cwd: w.cwd, env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.end();
  });
}
const existing = (w, options) => approveExisting(iocs, { home: w.home, cwd: w.cwd, ...options });
const again = (name, w) => approve(name, iocs, { home: w.home, cwd: w.cwd, print: () => {}, confirm: async () => true });
const decision = async (w, name) => (await w.see(skill(name))).decision;

// ---------- install-guard, run again ----------

test('install-guard: what was taken back stays back when it runs again, until it is approved', () =>
  world({ 'home/.claude/skills/tidy/SKILL.md': SKILL('tidy'), 'home/.claude/skills/other/SKILL.md': SKILL('other') }, async (w) => {
    assert.deepEqual((await existing(w)).passed.sort(), ['other', 'tidy']);
    await revoke('tidy', w);
    const asked = [];
    const r = await existing(w, { confirm: async (names) => asked.push(...names) > 0 });
    assert.deepEqual([r.passed, r.waiting, r.revoked, asked], [[], [], ['tidy'], []]);
    assert.deepEqual([await decision(w, 'tidy'), await decision(w, 'other')], ['ask', 'allow']);
    await again('tidy', w);
    assert.deepEqual([(await existing(w)).revoked, await decision(w, 'tidy')], [[], 'allow']);
  }));

test('install-guard: a plugin that was taken back stays back in a new version, with what is inside it', () => {
  const at = 'home/.claude/plugins/cache/shop/tools';
  return world({ [`${at}/1.0.0/.claude-plugin/plugin.json`]: { name: 'tools' }, [`${at}/1.0.0/skills/one/SKILL.md`]: SKILL('one'), [`${at}/1.0.0/skills/two/SKILL.md`]: SKILL('two') }, async (w) => {
    await existing(w);
    await revoke('tools', w);
    await cp(path.join(w.dir, at, '1.0.0'), path.join(w.dir, at, '1.0.1'), { recursive: true });
    await rm(path.join(w.dir, at, '1.0.0'), { recursive: true });
    // Also when it runs for the first time in another way, such as after an old version.
    await updateApprovals(w.home, (doc) => void (doc.guarded = []));
    assert.deepEqual((await existing(w)).revoked, ['tools']);
    assert.equal(await decision(w, 'tools:one'), 'ask');
    await again('tools', w);
    await cp(path.join(w.dir, at, '1.0.1'), path.join(w.dir, at, '1.0.2'), { recursive: true });
    await rm(path.join(w.dir, at, '1.0.1'), { recursive: true });
    assert.deepEqual((await existing(w)).revoked, []);
  });
});

test('install-guard: a skill that arrived later is listed, and approved only by a yes', () =>
  world({ 'home/.claude/skills/tidy/SKILL.md': SKILL('tidy') }, async (w) => {
    assert.deepEqual((await existing(w)).passed, ['tidy']);
    await write(w.home, { '.claude/skills/late/SKILL.md': SKILL('late') });
    for (const options of [{}, { confirm: async () => false }]) {
      const r = await existing(w, options);
      assert.deepEqual([r.passed, r.waiting, await decision(w, 'late')], [[], ['late'], 'ask']);
    }
    const r = await existing(w, { confirm: async (names) => names.includes('late') });
    assert.deepEqual([r.passed, r.waiting, await decision(w, 'late')], [['late'], [], 'allow']);
  }));

test('install-guard: another settings folder gets a first run of its own', () =>
  world({ 'home/.claude/skills/tidy/SKILL.md': SKILL('tidy'), 'home/.claude-work/skills/ship/SKILL.md': SKILL('ship') }, async (w) => {
    await existing(w);
    useClaudeDir(w.home, path.join(w.home, '.claude-work'));
    try {
      assert.deepEqual((await existing(w)).passed, ['ship']);
    } finally {
      useClaudeDir(w.home, null);
    }
  }));

test('install-guard: the program says what it left out, also when an older version added the guard', () =>
  world({ 'home/.claude/skills/tidy/SKILL.md': SKILL('tidy') }, async (w) => {
    const first = await run(w, 'install-guard', '--home', w.home);
    assert.match(first.out, /Checked and approved what you already have:\s+tidy/);
    await write(w.home, { '.claude/skills/late/SKILL.md': SKILL('late') });
    await revoke('tidy', w);
    // Up to 0.4.1 nothing was kept about earlier runs. The guard in the settings shows that there was one.
    await updateApprovals(w.home, (doc) => void (doc.guarded = []));
    const second = await run(w, 'install-guard', '--home', w.home);
    assert.equal(second.code, 0, second.out);
    assert.match(second.out, /Not approved, because you took this back:\s+tidy/);
    assert.match(second.out, /Not approved yet[^\n]*:\s+late\s+You will be asked[^\n]*patient-zero approve <name>/);
    assert.deepEqual(Object.keys((await loadApprovals(w.home)).approved), []);
  }));
