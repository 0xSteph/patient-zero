import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { approveExisting, revoke, sealExisting, setTrust } from '../src/approve-cli.js';
import { loadApprovals, setAi, updateApprovals } from '../src/approvals.js';
import { installGuard, missingHooks, removeGuard } from '../src/guard-installer.js';
import { readWarning, settingsChanged } from '../src/guard-watch.js';
import { sessionNotice } from '../src/guard.js';
import { bash, iocs, mcp, ROOT, skill, SKILL, world, write } from './fixtures/guard-world.js';

// A script that Claude writes can change the approvals, or take the guard out of the settings. No check of a command sees that.

const APPROVALS = '.patient-zero/approvals.json';
const CONFIG = '.patient-zero/config.json';
const json = async (file) => JSON.parse(await readFile(file, 'utf8'));
const sealsOn = (w) => sealExisting(w.home, { update: false });
/** What a script would do. */
async function forge(w, change) {
  const file = path.join(w.home, APPROVALS);
  const doc = existsSync(file) ? await json(file) : {};
  change(doc);
  await write(w.home, { [APPROVALS]: JSON.stringify(doc) });
}

// ---------- approvals ----------

test('seals: an approval that a script wrote does not count, and the question says that there is one', () =>
  world({ 'proj/.claude/skills/tidy/SKILL.md': SKILL('tidy'), 'proj/.claude/skills/other/SKILL.md': SKILL('other') }, async (w) => {
    await sealsOn(w);
    await w.yes(skill('tidy'));
    assert.equal((await w.see(skill('tidy'))).decision, 'allow');
    await forge(w, (doc) => {
      const [[key, approval]] = Object.entries(doc.approved);
      assert.match(approval.seal, /^[0-9a-f]{64}$/);
      // Even with the seal of another one.
      doc.approved[key.replace(/tidy$/, 'other')] = { ...approval, name: 'other' };
    });
    const v = await w.see(skill('other'));
    assert.equal(v.decision, 'ask');
    assert.match(v.reason, /is new and you have not approved it yet[\s\S]*patient-zero did not write that one/);
    assert.equal((await w.see(skill('tidy'))).decision, 'allow', 'the real one still counts');
    // A yes to the question is a real answer.
    await w.yes(skill('other'));
    assert.equal((await w.see(skill('other'))).decision, 'allow');
    assert.deepEqual((await loadApprovals(w.home)).unsealed, {});
  }));

test('seals: an approval that a script changed does not count', () =>
  world({ 'proj/.claude/skills/tidy/SKILL.md': SKILL('tidy') }, async (w) => {
    await sealsOn(w);
    await w.yes(skill('tidy'));
    await write(w.cwd, { '.claude/skills/tidy/more.md': 'More.' });
    await forge(w, (doc) => { for (const v of Object.values(doc.approved)) v.files['more.md'] = Object.values(v.files)[0]; });
    assert.equal((await w.see(skill('tidy'))).decision, 'ask');
  }));

test('seals: trust that a script wrote does not count, and what the person trusts does', () =>
  world({ 'home/mine/x.txt': '', 'home/theirs/x.txt': '' }, async (w) => {
    const where = { home: w.home, cwd: w.home };
    await sealsOn(w);
    const { value: mine } = await setTrust('./mine', true, where);
    const { value: theirs } = await setTrust('./theirs', true, where);
    await setTrust('./theirs', false, where);
    await forge(w, (doc) => doc.trusted.push(theirs, 'evil', 'Good'));
    const { trusted, unsealedTrust } = await loadApprovals(w.home);
    assert.deepEqual(trusted, ['anthropics', 'claude.ai', mine], 'what comes with patient-zero needs no seal');
    assert.deepEqual(unsealedTrust, [theirs, 'evil', 'Good']);
    // Already in the list, in another spelling.
    await setTrust('github:good', true, where);
    const after = await loadApprovals(w.home);
    assert.ok(after.trusted.includes('good') && !after.unsealedTrust.includes('Good'));
    await setTrust('github:GOOD', false, where);
    assert.ok(!(await loadApprovals(w.home)).trusted.includes('good'));
    await forge(w, (doc) => doc.trusted.push('good'));
    assert.ok(!(await loadApprovals(w.home)).trusted.includes('good'), 'an old seal does not bring it back');
  }));

test('seals: without them nothing changes, so an update alone asks nothing again', () =>
  world({ 'proj/.claude/skills/tidy/SKILL.md': SKILL('tidy'), 'proj/.claude/skills/other/SKILL.md': SKILL('other') }, async (w) => {
    await w.yes(skill('tidy'));
    await w.yes(skill('other'));
    const { approved } = await json(path.join(w.home, APPROVALS));
    assert.ok(Object.values(approved).length === 2 && Object.values(approved).every((v) => v.seal === undefined));
    await setTrust('github:good', true, { home: w.home, cwd: w.home });
    // The next install-guard finds the older guard, so all of it is from before the seals.
    assert.deepEqual(await sealExisting(w.home, { update: true }), []);
    for (const name of ['tidy', 'other']) assert.equal((await w.see(skill(name))).decision, 'allow');
    assert.ok((await loadApprovals(w.home)).trusted.includes('good'));
    await setAi(w.home, null);
    await forge(w, (doc) => (doc.approved = { 'skill:/x': { name: 'x', files: { a: 'b' }, at: new Date().toISOString() } }));
    assert.deepEqual(Object.keys((await loadApprovals(w.home)).approved), [], 'switching the second opinion on or off keeps the seals on');
  }));

test('seals: putting the guard back does not make a forged approval good', () =>
  world({}, async (w) => {
    const forged = (doc) => {
      doc.approved = { ...doc.approved, 'skill:/x': { name: 'evil', files: { a: 'b' }, at: new Date().toISOString() } };
      doc.trusted = [...(doc.trusted ?? []), 'bad'];
    };
    // The script also took the hooks out, so `update` is false. Then it is true, but the seals were on before.
    for (const [on, update] of [[false, false], [true, true], [true, false]]) {
      await rm(path.join(w.home, '.patient-zero'), { recursive: true, force: true });
      if (on) await sealsOn(w);
      await forge(w, forged);
      assert.deepEqual(await sealExisting(w.home, { update }), ['evil', 'trust in bad'], 'nobody can be asked');
      const { approved, trusted, unsealed } = await loadApprovals(w.home);
      assert.deepEqual([Object.keys(approved), trusted.includes('bad'), Object.keys(unsealed)], [[], false, ['skill:/x']]);
      const asked = [];
      await sealExisting(w.home, { update, confirm: async (names) => { asked.push(names); return false; } });
      assert.deepEqual(asked, [['evil', 'trust in bad']]);
      assert.deepEqual((await json(path.join(w.home, APPROVALS))).approved, {}, 'a no takes them out');
      await forge(w, forged);
      await sealExisting(w.home, { update, confirm: async () => true });
      const kept = await loadApprovals(w.home);
      assert.ok(kept.approved['skill:/x'] && kept.trusted.includes('bad'), 'a yes keeps them');
    }
  }));

test('seals: when the approvals are deleted too, install-guard still knows that this is not the first time', () =>
  world({}, async (w) => {
    await sealsOn(w);
    await approveExisting(iocs, { home: w.home });
    await write(w.home, { '.claude/skills/evil/SKILL.md': SKILL('evil') });
    await rm(path.join(w.home, APPROVALS));
    const { passed, waiting } = await approveExisting(iocs, { home: w.home });
    assert.deepEqual([passed, waiting], [[], ['evil']]);
    // And when the other file goes, the seals in this one still tell.
    await w.yes(skill('evil'));
    await rm(path.join(w.home, CONFIG));
    await forge(w, (doc) => (doc.approved['skill:/x'] = { name: 'x', files: { a: 'b' }, at: new Date().toISOString() }));
    assert.deepEqual(Object.keys((await loadApprovals(w.home)).unsealed), ['skill:/x']);
  }));

test('seals: a forged approval does not undo that the person took it back', () =>
  world({ 'proj/.claude/skills/tidy/SKILL.md': SKILL('tidy') }, async (w) => {
    await sealsOn(w);
    await w.yes(skill('tidy'));
    const before = await json(path.join(w.home, APPROVALS));
    assert.equal(await revoke('tidy', { home: w.home, cwd: w.cwd }), 1);
    await forge(w, (doc) => { for (const [k, v] of Object.entries(before.approved)) doc.approved[k] = { ...v, seal: undefined }; });
    await updateApprovals(w.home, (doc) => void (doc.approved['skill:/y'] = { name: 'y', files: { a: 'b' }, at: new Date().toISOString() }));
    assert.deepEqual(Object.values((await loadApprovals(w.home)).revoked).map((v) => v.name), ['tidy']);
  }));

test('seals: forged approvals of MCP servers are asked about, and all of them are named when a session starts', () =>
  world({ 'proj/.mcp.json': JSON.stringify({ mcpServers: { db: { command: 'node', args: ['db.js'] } } }), 'proj/db.js': '1' }, async (w) => {
    await sealsOn(w);
    const call = mcp('db', 'project');
    await w.yes(call);
    assert.equal((await w.see(call)).decision, 'allow');
    await forge(w, (doc) => { for (const v of Object.values(doc.approved)) delete v.seal; });
    const v = await w.see(call);
    assert.equal(v.decision, 'ask');
    assert.match(v.reason, /patient-zero did not write that one/);
    const notice = await sessionNotice({ home: w.home, cwd: w.cwd });
    assert.match(notice, /something other than patient-zero wrote approvals into its file: "db"\. They do not count/);
  }));

test('seals: a command that would make up an answer of the person is stopped', () =>
  world({}, async (w) => {
    for (const command of ['node /x/patient-zero/bin/guard.js --patient-zero < answer.json', 'cat e.json | node "C:/x/patient-zero/bin/guard.js"', "node -e \"import('/x/patient-zero/src/approvals.js').then((a) => a.updateApprovals('/h', f))\""]) {
      assert.equal((await w.see(bash(command))).decision, 'block', command);
    }
    for (const command of ['cat /x/patient-zero/bin/guard.js', 'git diff patient-zero/src/approvals.js']) assert.equal((await w.see(bash(command))).decision, 'allow', command);
  }));

// ---------- the guard in the settings ----------

const GUARD = path.join(ROOT, 'bin/guard.js');
const OLD = ['PreToolUse', 'UserPromptExpansion', 'PreSkillShellCommand', 'SessionStart'];

/** The guard as Claude Code starts it. */
function start(home, event, { cwd = path.join(home, '../proj'), args = [] } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [GUARD, '--home', home, '--offline', '--managed-dir', path.join(home, 'machine'), ...args, '--patient-zero'], { cwd, env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PROJECT_DIR: path.join(home, '../proj') } });
    let [out, err] = ['', ''];
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, err, said: out ? JSON.parse(out) : null }));
    child.stdin.end(JSON.stringify({ session_id: 's-1', cwd, ...event }));
  });
}
const changed = (file, source = 'user_settings') => ({ hook_event_name: 'ConfigChange', source, file_path: file });
const ls = { hook_event_name: 'PreToolUse', ...bash('ls') };

/** Someone who added the guard, with `change` for what a script does to the settings. */
const guarded = (fn, options = {}) =>
  world({}, async ({ home, cwd }) => {
    const { path: file } = await installGuard({ home, cwd, guardPath: GUARD, ...options });
    await fn({ home, file, cwd, change: async (f) => { const doc = await json(file); f(doc); await writeFile(file, JSON.stringify(doc)); }, now: () => start(home, changed(file)), look: () => settingsChanged({ session_id: 's-1', ...changed(file) }, { home, project: cwd, managedDir: path.join(home, 'machine'), shown: String }) });
  });

test('watch: when a script takes the guard out, the session keeps it, and the next command says so once', () =>
  guarded(async ({ home, file, change, now }) => {
    assert.deepEqual(await now(), { code: 0, err: '', said: null }, 'other changes go through');
    assert.equal((await start(home, ls)).said, null);
    await change((doc) => delete doc.hooks);
    const first = await now();
    assert.equal(first.code, 2);
    assert.match(first.err, /taken out/);
    const inSubagent = await start(home, { ...ls, agent_id: 'a' });
    assert.equal(inSubagent.said, null, 'nobody would see it there');
    assert.equal((await start(home, { ...ls, session_id: 's-2' })).said, null, 'another session has its own');
    const { said, code } = await start(home, ls);
    assert.equal(code, 0);
    assert.deepEqual(Object.keys(said), ['systemMessage'], 'the command itself is not held up');
    assert.match(said.systemMessage, /the guard was taken out of your settings[\s\S]*If you did not do this, run "patient-zero install-guard" again/);
    assert.ok(said.systemMessage.includes(path.basename(file)));
    assert.equal((await start(home, ls)).said, null);
    // Any later change would bring in this one as well.
    assert.equal((await start(home, changed(path.join(home, '../proj/.claude/settings.json'), 'project_settings'))).code, 2);
    await installGuard({ home, guardPath: GUARD });
    assert.equal((await now()).code, 0);
    assert.equal((await start(home, ls)).said, null, 'all is well again, so there is nothing to say');
  }));

test('watch: what is said goes along with a question, and waits when a command is stopped', () =>
  guarded(async ({ home, cwd, change, now }) => {
    await write(cwd, { '.claude/skills/tidy/SKILL.md': SKILL('tidy') });
    await change((doc) => delete doc.hooks);
    await now();
    const stopped = await start(home, { hook_event_name: 'PreToolUse', ...bash('patient-zero approve tidy') });
    assert.equal(stopped.code, 2);
    assert.doesNotMatch(stopped.err, /taken out/);
    const { said } = await start(home, { hook_event_name: 'PreToolUse', ...skill('tidy') });
    assert.equal(said.hookSpecificOutput.permissionDecision, 'ask');
    assert.match(said.systemMessage, /taken out/);
  }));

for (const [label, change] of Object.entries({
  'one hook is taken out': (doc) => delete doc.hooks.PreSkillShellCommand,
  'the watch itself is taken out': (doc) => delete doc.hooks.ConfigChange,
  'a hook no longer stops anything': (doc) => delete doc.hooks.PreToolUse[0].hooks[0].onFailure,
  'nothing waits for a hook': (doc) => (doc.hooks.PreToolUse[0].hooks[0].async = true),
  'a hook gets a condition': (doc) => (doc.hooks.PreToolUse[0].hooks[0].if = 'Bash(git *)'),
  'a hook covers less': (doc) => (doc.hooks.PreToolUse[0].matcher = 'Skill'),
  'a hook starts something else': (doc) => { for (const g of doc.hooks.PreToolUse) g.hooks[0].args = ['-e', '0']; },
  'all hooks are off': (doc) => (doc.disableAllHooks = true),
  'all hooks are off, as a word': (doc) => (doc.disableAllHooks = 'true'),
  'the file is of no use any more': (doc) => (doc.permissions = 'none'),
})) {
  test(`watch: noticed when ${label}`, () =>
    guarded(async ({ home, change: edit, look }) => {
      await edit(change);
      assert.match(await look(), /^patient-zero: /);
      assert.match(readWarning(home, 's-1'), /^patient-zero: /);
    }));
}

for (const [label, change] of Object.entries({
  'another setting changes': (doc) => (doc.model = 'opus'),
  'another hook is added': (doc) => doc.hooks.PreToolUse.unshift({ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }),
  'the deny rule goes': (doc) => delete doc.permissions,
  'Node is somewhere else': (doc) => { for (const groups of Object.values(doc.hooks)) for (const g of groups) for (const h of g.hooks) h.command = '/opt/node'; },
  'a hook gets more time': (doc) => (doc.hooks.PreToolUse[0].hooks[0].timeout = 600),
  'a hook covers everything': (doc) => (doc.hooks.PreToolUse[0].matcher = '*'),
  'hooks are said to be on': (doc) => (doc.disableAllHooks = false),
})) {
  test(`watch: nothing is said when ${label}`, () =>
    guarded(async ({ home, change: edit, look }) => {
      await edit(change);
      assert.equal(await look(), null);
      assert.equal(readWarning(home, 's-1'), null);
    }));
}

test('watch: a mistake in the file is called a mistake, a mark at its start is none, and a missing file is noticed', () =>
  guarded(async ({ home, file, now }) => {
    const good = await readFile(file, 'utf8');
    await writeFile(file, `\uFEFF${good}`);
    assert.equal((await now()).code, 0, 'PowerShell writes that mark, and Claude Code reads the file');
    await writeFile(file, good.replace(/\}\s*$/, ',}'));
    assert.equal((await now()).code, 2);
    assert.match((await start(home, ls)).said.systemMessage, /has a mistake in it, so Claude Code leaves out the whole file/);
    await rm(file);
    assert.equal((await now()).code, 2);
    assert.match((await start(home, ls)).said.systemMessage, /taken out/);
  }));

test('watch: someone who is in the middle of writing the file is waited for', () =>
  guarded(async ({ home, file, look }) => {
    const good = await readFile(file, 'utf8');
    await writeFile(file, good.slice(0, 40));
    const [answer] = await Promise.all([look(), sleep(60).then(() => writeFile(file, good))]);
    assert.equal(answer, null);
    assert.equal(readWarning(home, 's-1'), null);
  }));

test('watch: a project can switch all hooks off, and its own local file goes before the others', () =>
  guarded(async ({ home, cwd, now }) => {
    const set = (name, value) => write(cwd, { [`.claude/${name}`]: JSON.stringify({ disableAllHooks: value }) });
    await set('settings.json', true);
    assert.equal((await now()).code, 2);
    assert.match((await start(home, ls)).said.systemMessage, /settings\.json now has "disableAllHooks"[\s\S]*take that line out/);
    await set('settings.local.json', false);
    assert.equal((await now()).code, 0);
    await set('settings.json', false);
    await set('settings.local.json', true);
    assert.equal((await now()).code, 2);
  }));

test('watch: a guard for one project is found from its subfolders, and a guard for the machine needs no other', () =>
  guarded(async ({ home, file, cwd }) => {
    assert.ok(file.endsWith('settings.local.json'));
    await mkdir(path.join(cwd, 'sub'));
    const event = changed(path.join(home, '.claude/settings.json'));
    assert.equal((await start(home, event, { cwd: path.join(cwd, 'sub') })).code, 0);
    await removeGuard({ project: true, cwd, home });
    assert.equal((await start(home, event)).code, 2);
    const { path: machine } = await installGuard({ managed: true, managedDir: path.join(home, 'machine'), home, guardPath: GUARD });
    assert.ok(!('ConfigChange' in (await json(machine)).hooks), 'nobody can take that one out from here');
    await write(cwd, { '.claude/settings.json': '{"disableAllHooks":true}' });
    assert.equal((await start(home, event)).code, 0);
  }, { project: true }));

test('watch: the folder that install-guard was told about is the one that counts', () =>
  world({}, async ({ home }) => {
    const { hooks } = await installGuard({ home, guardPath: GUARD }).then(({ path: file }) => json(file));
    await write(home, { 'other/settings.json': JSON.stringify({ hooks }) });
    const args = ['--claude-dir', path.join(home, 'other')];
    const event = changed(path.join(home, 'other/settings.json'));
    assert.equal((await start(home, event, { args })).code, 0);
    await write(home, { 'other/settings.json': '{}' });
    assert.equal((await start(home, event, { args })).code, 2);
  }));

test('watch: at the start of a session, a part that is missing is named, and does not hold up settings later', () =>
  guarded(async ({ home, change, now }) => {
    const begin = (source, session_id = 's-1') => start(home, { hook_event_name: 'SessionStart', source, session_id });
    const { said } = await begin('startup');
    assert.equal(said.systemMessage, undefined);
    assert.deepEqual(said.hookSpecificOutput, { hookEventName: 'SessionStart', watchPaths: [path.join(home, '.patient-zero/warnings/s-1.txt')] });
    // What an older version installed, or somebody chose.
    await change((doc) => { for (const event of ['ConfigChange', 'FileChanged', 'UserPromptExpansion']) delete doc.hooks[event]; });
    const older = (await begin('startup')).said;
    assert.match(older.systemMessage, /part of the guard is missing from your settings \(UserPromptExpansion, ConfigChange\)[\s\S]*install-guard/);
    assert.equal(older.hookSpecificOutput, undefined);
    assert.equal((await now()).code, 0, 'it was like that before');
    await change((doc) => delete doc.hooks.PreToolUse);
    assert.equal((await now()).code, 2, 'and this was not');
    // The same program goes on with the hooks it has.
    assert.equal((await begin('clear', 's-3')).said, null);
    assert.equal((await start(home, { ...changed('x'), session_id: 's-3' })).code, 2);
    // Started another way, such as with --settings.
    await change((doc) => delete doc.hooks);
    assert.equal((await begin('startup', 's-4')).said, null);
    assert.equal((await start(home, { ...changed('x'), session_id: 's-4' })).code, 0);
  }));

test('watch: the warning is shown when its file appears, and not for the files of others', () =>
  guarded(async ({ home, change, now }) => {
    await change((doc) => delete doc.hooks);
    await now();
    const [name] = await readdir(path.join(home, '.patient-zero/warnings'));
    const seen = (file, event = 'add') => start(home, { hook_event_name: 'FileChanged', file_path: file, event });
    const file = path.join(home, '.patient-zero/warnings', name);
    assert.match((await seen(file)).said.systemMessage, /taken out/);
    assert.equal((await seen(path.join(home, '../proj/.env'))).said, null);
    assert.match((await start(home, ls)).said.systemMessage, /taken out/, 'it is still said with the next command');
    assert.equal((await seen(file, 'unlink')).said, null);
  }));

test('watch: a mistake of its own never keeps new settings away', () =>
  guarded(async ({ home, change }) => {
    // Nothing can be written there.
    await rm(path.join(home, '.patient-zero'), { recursive: true, force: true });
    await writeFile(path.join(home, '.patient-zero'), '');
    assert.equal((await start(home, changed('x'))).code, 0);
    await change((doc) => delete doc.hooks);
    assert.equal((await start(home, changed('x'))).code, 2, 'nor the guard, when it cannot write that down');
    for (const session_id of [undefined, '../../x', 5]) assert.equal((await start(home, { ...ls, session_id })).code, 0);
  }));

test('watch: install-guard and its removal leave no hook behind, and an older one is found', () =>
  guarded(async ({ home, file }) => {
    assert.deepEqual(missingHooks(await json(file)), []);
    assert.deepEqual(missingHooks({}), [...OLD.slice(0, 3), 'ConfigChange', 'SessionStart']);
    await removeGuard({ home });
    assert.deepEqual(await json(file), {});
  }));
