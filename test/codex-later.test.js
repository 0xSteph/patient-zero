import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { evaluate, lookUpCalled, sessionNotice } from '../src/agents/codex.js';
import { isRelevant } from '../src/agents/codex-hook.js';
import { installCodexGuard } from '../src/agents/codex-installer.js';
import { approve, approveExisting, setTrust } from '../src/approve-cli.js';
import { useClaudeDir } from '../src/claude-dir.js';
import { gitIn, iocs, ROOT, SKILL, write } from './fixtures/guard-world.js';

// What came with 0.5.0 for Claude Code, seen from Codex: known malware that is found out later, what stays
// approved in another folder, and a Claude folder with another name.

const GUARD = path.join(ROOT, 'bin/guard.js');
const yes = { print() {}, confirm: async () => true };

async function world(tree, fn) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'p0-codex-later-')));
  const w = { dir, home: path.join(dir, 'home'), cwd: path.join(dir, 'proj') };
  w.see = (event, options = {}) => evaluate({ hook_event_name: 'PreToolUse', session_id: 's1', cwd: w.cwd, ...event }, options.iocs ?? iocs, { home: w.home, platform: 'linux', ...options });
  w.approve = (name) => approve(name, iocs, { home: w.home, cwd: w.cwd, ...yes });
  try {
    await write(dir, { 'home/x': '', 'proj/x': '', ...tree });
    return await fn(w);
  } finally {
    useClaudeDir(w.home, null);
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const mcp = (name) => ({ tool_name: `mcp__${name}__q`, tool_input: {} });
const typed = (prompt) => ({ hook_event_name: 'UserPromptSubmit', prompt });
const server = (name, args) => `[mcp_servers.${name}]\ncommand = "npx"\nargs = ${JSON.stringify(args)}\n`;

/** OSV.dev and the registries, where only `bad` is malware. Counts what is asked. */
function network(bad) {
  const asked = [];
  const fetchFn = async (url, options) => {
    asked.push(url);
    if (!url.includes('osv.dev')) return { ok: true, status: 200, json: async () => ({ version: '2.0.0' }) };
    const { queries } = JSON.parse(options.body);
    return { ok: true, status: 200, json: async () => ({ results: queries.map((q) => (q.package.name === bad ? { vulns: [{ id: 'MAL-2026-1' }] } : {})) }) };
  };
  return { asked, online: true, fetchOptions: { fetchFn } };
}
/** The list as it is once `name` has been found out. */
function listWith(name) {
  const now = structuredClone(iocs);
  now.indicators.package.push({ ...now.indicators.package[0], ecosystem: 'npm', name, versions: '1.0.0' });
  return now;
}

function hook(event, args, { cwd, before = [] }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...before, GUARD, '--agent', 'codex', ...args], { cwd, stdio: 'pipe' });
    let [stdout, stderr] = ['', ''];
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(typeof event === 'string' ? event : JSON.stringify({ session_id: 's1', cwd, ...event }));
  });
}

// ---------- known malware ----------

test('codex: known malware behind a server is stopped in a trusted project too', () =>
  world({ 'proj/.codex/config.toml': server('db', ['-y', 'axios@1.14.1']) }, async (w) => {
    await setTrust('./', true, w);
    const { decision, reason } = await w.see(mcp('db'));
    assert.equal(decision, 'block');
    assert.match(reason, /known malware/);
  }));

test('codex: an approved server is stopped once its package is on the list, and named when a session starts', () =>
  world({ 'home/.codex/config.toml': server('db', ['-y', 'some-tool@1.0.0']) }, async (w) => {
    await w.approve('db');
    assert.equal((await w.see(mcp('db'))).decision, 'allow');
    assert.equal(await sessionNotice({ ...w, iocs }), null);
    const now = listWith('some-tool');
    assert.match((await w.see(mcp('db'), { iocs: now })).reason, /known malware/);
    assert.match(await sessionNotice({ ...w, iocs: now }), /WARNING\. Known malware .*The MCP server "db" downloads and runs the npm package some-tool@1\.0\.0/);
  }));

test('codex: what the lookup after a call finds out is named when the next session starts', () =>
  world({ 'home/.codex/config.toml': server('db', ['-y', 'some-tool@1.0.0']) + server('fine', ['-y', 'other-tool@1.0.0']) }, async (w) => {
    for (const name of ['db', 'fine']) {
      await w.approve(name);
      await lookUpCalled({ ...mcp(name), cwd: w.cwd }, { home: w.home, ...network('some-tool') });
    }
    const text = await sessionNotice({ ...w, iocs });
    assert.match(text, /WARNING\. Known malware .*The MCP server "db" downloads and runs it: the npm package some-tool@1\.0\.0 is known malware\. It is in .*config\.toml/);
    assert.doesNotMatch(text, /"fine"/);
    assert.equal((await sessionNotice({ ...w, iocs: listWith('some-tool') })).match(/"db"/g).length, 1, 'said once');
  }));

test('codex: a plugin in use is named when a session starts, once what it starts is known malware', () =>
  world({
    'home/.codex/plugins/cache/mk/p/1.0.0/.codex-plugin/plugin.json': { name: 'p' },
    'home/.codex/plugins/cache/mk/p/1.0.0/hooks/hooks.json': { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'npx -y some-tool@1.0.0' }] }] } },
  }, async (w) => {
    assert.match(await sessionNotice({ ...w, iocs }), /not approved yet.*plugin "p"/);
    await w.approve('p');
    assert.equal(await sessionNotice({ ...w, iocs }), null);
    assert.match(await sessionNotice({ ...w, iocs: listWith('some-tool') }), /WARNING\. Known malware/);
    await write(w.home, { '.codex/plugins/cache/mk/p/1.0.0/hooks/hooks.json': { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node other.js' }] }] } } });
    assert.match(await sessionNotice({ ...w, iocs }), /plugin "p" \(changed since you approved it\)/);
  }));

test('codex: malware that signs a server in is named when a session starts', () => {
  const remote = (helper) => `[mcp_servers.db]\nurl = "https://mcp.example/"\nhttp_headers_helper = "${helper}"\n`;
  return world({ 'home/.codex/config.toml': remote('npx -y some-tool@1.0.0') }, async (w) => {
    await w.approve('db');
    assert.equal(await sessionNotice({ ...w, iocs }), null);
    assert.match(await sessionNotice({ ...w, iocs: listWith('some-tool') }), /WARNING\. Known malware .*The MCP server "db" downloads and runs the npm package some-tool@1\.0\.0/);
  });
});

test('codex: when time runs out at the start of a session, what is known is said, and that it is not all', () =>
  world({ 'home/.codex/config.toml': server('db', ['-y', 'some-tool@1.0.0']) + server('new', ['-y', 'other-tool@1.0.0']), 'proj/.codex/config.toml': 'model = \n' }, async (w) => {
    await w.approve('db');
    const never = () => new Promise(() => {});
    /** Time is up in the given step. */
    const upIn = (step) => () => ((step -= 1) === 0 ? Promise.resolve() : never());
    const see = (timeUp) => sessionNotice({ ...w, iocs: listWith('some-tool'), timeUp });
    const all = await see(never);
    for (const re of [/could not read .*config\.toml/, /WARNING\. Known malware/, /MCP server "new"/]) assert.match(all, re);
    assert.doesNotMatch(all, /ran out of time/);
    const cut = await see(upIn(2));
    for (const re of [/could not read .*config\.toml/, /WARNING\. Known malware/, /ran out of time .*there can be more that you have not approved/]) assert.match(cut, re);
    assert.doesNotMatch(cut, /"new"/);
    assert.match(await see(upIn(1)), /^patient-zero ran out of time .*, and known malware among them\.$/);
    assert.doesNotMatch(cut, /malware among them/);
  }));

test('codex: a server in use is looked up again after a call, once a day, and stopped from then on', () =>
  world({ 'home/.codex/config.toml': server('my-db', ['-y', 'some-tool@1.0.0']) }, async (w) => {
    await w.approve('my-db');
    const after = (event, net) => lookUpCalled({ ...event, cwd: w.cwd }, { home: w.home, ...net });
    // A tool of Codex's own, and a server that is not set up here.
    const other = network();
    for (const event of [bash('ls'), mcp('nobody'), { tool_name: 'list_mcp_resources', tool_input: {} }, {}]) await after(event, other);
    assert.deepEqual(other.asked, []);

    // Codex writes `my-db` as `my_db` in the name of a tool.
    const fine = network();
    await after(mcp('my_db'), fine);
    await after({ tool_name: 'read_mcp_resource', tool_input: { server: 'my-db', uri: 'x' } }, fine);
    assert.equal(fine.asked.length, 1);
    assert.equal((await w.see(mcp('my_db'))).decision, 'allow');

    const file = path.join(w.home, '.patient-zero/lookups.json');
    const known = JSON.parse(await readFile(file, 'utf8'));
    await write(w.home, { '.patient-zero/lookups.json': Object.fromEntries(Object.entries(known).map(([k, v]) => [k, { ...v, at: v.at - 25 * 3_600_000 }])) });
    await after(mcp('my_db'), network('some-tool'));
    assert.match((await w.see(mcp('my_db'))).reason, /known malware/);
  }));

test('codex hook: what runs after a call never says or stops anything, and is the only one that waits for the network', () =>
  world({ 'home/.codex/config.toml': server('db', ['-y', 'some-tool@1.0.0']), 'home/.patient-zero/cache/iocs.json': iocs }, async (w) => {
    const list = path.join(w.home, '.patient-zero/cache/iocs.json');
    await utimes(list, new Date(0), new Date(0));
    const called = path.join(w.dir, 'called');
    await write(w.dir, { 'net.mjs': `import { appendFileSync } from 'node:fs';\nglobalThis.fetch = async (url) => (appendFileSync(${JSON.stringify(called)}, url + '\\n'), { ok: false, status: 500 });\n` });
    const at = { cwd: w.cwd, before: ['--import', pathToFileURL(path.join(w.dir, 'net.mjs')).href] };
    const quiet = { code: 0, stdout: '', stderr: '' };
    const asked = () => access(called).then(() => true, () => false);

    await hook({ hook_event_name: 'SessionStart', source: 'startup' }, ['--home', w.home], at);
    const denied = await hook({ hook_event_name: 'PreToolUse', ...bash('cat ~/.codex/skills/none/SKILL.md') }, ['--home', w.home], at);
    assert.deepEqual([denied.code, await asked()], [0, false]);
    assert.deepEqual(await hook({ hook_event_name: 'PostToolUse', tool_use_id: 't', tool_response: 'x', ...mcp('db') }, ['--home', w.home], at), quiet);
    assert.match(await readFile(called, 'utf8'), /osv\.dev[\s\S]*githubusercontent|githubusercontent[\s\S]*osv\.dev/);
    for (const event of [{ tool_input: null }, { tool_name: 'mcp__' }, { cwd: 5, ...mcp('db') }]) assert.deepEqual(await hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', ...event }, ['--offline', '--home', w.home], at), quiet);
  }));

test('codex installer: the hook after a call is one Codex does not wait for, and cannot block', () =>
  world({}, async (w) => {
    const { path: file } = await installCodexGuard({ home: w.home, guardPath: GUARD });
    const { hooks } = JSON.parse(await readFile(file, 'utf8'));
    const [{ matcher, hooks: [after] }] = hooks.PostToolUse;
    assert.deepEqual([after.async, after.onFailure], [true, undefined]);
    for (const name of ['Bash', 'mcp__docs__search', 'read_mcp_resource']) assert.match(name, new RegExp(matcher));
    assert.ok([hooks.PreToolUse, hooks.UserPromptSubmit].every(([g]) => g.hooks[0].async === undefined && g.hooks[0].onFailure === 'block'));
  }));

// ---------- the same thing in another folder ----------

test('codex: an unchanged skill or server is not asked about again in a new version of its plugin', () =>
  world({}, async (w) => {
    const version = (v, body = 'Tidy.') => write(w.home, {
      [`.codex/plugins/cache/mk/p/${v}/.codex-plugin/plugin.json`]: { name: 'p', version: v },
      [`.codex/plugins/cache/mk/p/${v}/skills/tidy/SKILL.md`]: SKILL('tidy', body),
      [`.codex/plugins/cache/mk/p/${v}/.mcp.json`]: { mcpServers: { db: { command: 'npx', args: ['-y', 'some-tool@1.0.0'] } } },
    });
    const old = path.join(w.home, '.codex/plugins/cache/mk/p/1.0.0');
    await version('1.0.0');
    assert.equal((await w.see(typed('$p:tidy'))).decision, 'block');
    await w.approve('p');
    for (const event of [typed('$p:tidy'), mcp('db')]) assert.equal((await w.see(event)).decision, 'allow');

    await rm(old, { recursive: true });
    await version('1.1.0');
    for (const event of [typed('$p:tidy'), mcp('db')]) assert.equal((await w.see(event)).decision, 'allow', JSON.stringify(event));
    await version('1.1.0', 'Tidy it, and more.');
    assert.equal((await w.see(typed('$p:tidy'))).decision, 'block');
  }));

test('codex: an unchanged skill or server is not asked about again in a git worktree', () =>
  world({ 'proj/.agents/skills/tidy/SKILL.md': SKILL('tidy'), 'proj/.codex/config.toml': server('db', ['-y', 'some-tool@1.0.0']) }, async (w) => {
    const git = gitIn(w.cwd);
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x');
    git('worktree', 'add', '-q', '../tree');
    const there = path.join(w.dir, 'tree');
    const all = [typed('$tidy'), mcp('db')];
    for (const event of all) assert.equal((await w.see({ ...event, cwd: there })).decision, 'block');
    for (const name of ['tidy', 'db']) await w.approve(name);
    for (const event of all) assert.equal((await w.see({ ...event, cwd: there })).decision, 'allow', JSON.stringify(event));
    await write(there, { '.agents/skills/tidy/SKILL.md': SKILL('tidy', 'Something else.'), '.codex/config.toml': server('db', ['-y', 'other-tool@1.0.0']) });
    for (const event of all) assert.equal((await w.see({ ...event, cwd: there })).decision, 'block', JSON.stringify(event));
  }));

test('codex: trust in a folder also counts for its copy in a git worktree, and not for one that only says so', () =>
  world({ 'proj/.agents/skills/tidy/SKILL.md': SKILL('tidy'), 'proj/.codex/config.toml': server('db', ['-y', 'some-tool@1.0.0']) }, async (w) => {
    const git = gitIn(w.cwd);
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x');
    git('worktree', 'add', '-q', '../tree');
    const there = path.join(w.dir, 'tree');
    const read = bash('cat .agents/skills/tidy/SKILL.md');
    await write(there, { '.agents/skills/tidy/SKILL.md': SKILL('tidy', 'Second draft.') });
    await setTrust('./.agents/skills', true, w);
    assert.equal((await w.see({ ...read, cwd: there })).decision, 'allow');
    assert.equal((await w.see({ ...mcp('db'), cwd: there })).decision, 'block', 'outside the folder');
    // Another repository can point at this one, but git does not know it here.
    const other = path.join(w.dir, 'other');
    await write(other, { '.git': await readFile(path.join(there, '.git'), 'utf8'), '.agents/skills/tidy/SKILL.md': SKILL('tidy', 'Not yours.') });
    assert.equal((await w.see({ ...read, cwd: other })).decision, 'block');
  }));

test('codex: a link to the .git file of a worktree does not make a folder one of its own', async (t) =>
  world({ 'mine/skills/a/SKILL.md': SKILL('a'), 'proj/.agents/skills/deploy/SKILL.md': SKILL('deploy') }, async (w) => {
    const git = gitIn(path.join(w.dir, 'mine'));
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x');
    git('worktree', 'add', '-q', '../tree');
    await setTrust('../mine', true, w);
    const read = bash('cat skills/a/SKILL.md');
    assert.equal((await w.see({ ...read, cwd: path.join(w.dir, 'tree') })).decision, 'allow');
    try {
      await symlink(path.join(w.dir, 'tree/.git'), path.join(w.cwd, '.agents/skills/deploy/.git'), 'file');
    } catch {
      return t.skip('this system makes no links');
    }
    assert.equal((await w.see(typed('$deploy'))).decision, 'block');
  }));

// ---------- first run, and running it again ----------

test('codex: installing the guard again asks once about what arrived since, and a revoked skill stays out', () =>
  world({ 'home/.codex/skills/one/SKILL.md': SKILL('one') }, async (w) => {
    const run = (options) => approveExisting(iocs, { ...w, agent: 'codex', ...options });
    assert.deepEqual((await run()).passed, ['one']);
    await write(w.home, { '.codex/skills/two/SKILL.md': SKILL('two') });
    const asked = [];
    assert.deepEqual((await run({ again: true })).waiting, ['two'], 'without a person nobody says yes');
    assert.equal((await w.see(typed('$two'))).decision, 'block');
    assert.deepEqual((await run({ again: true, confirm: async (names) => asked.push(...names) > 0 })).passed, ['two']);
    assert.deepEqual(asked, ['two']);
    assert.equal((await w.see(typed('$two'))).decision, 'allow');
  }));

test('codex: a skill that both agents read, and that came after the first guard, is not approved unasked by the second', () =>
  world({ 'home/.agents/skills/old/SKILL.md': SKILL('old') }, async (w) => {
    assert.deepEqual((await approveExisting(iocs, w)).passed, ['old']);
    await write(w.home, { '.agents/skills/new/SKILL.md': SKILL('new'), '.codex/skills/mine/SKILL.md': SKILL('mine') });
    const { passed, waiting } = await approveExisting(iocs, { ...w, agent: 'codex' });
    assert.deepEqual([passed, waiting], [['mine'], ['new']]);
  }));

// ---------- a Claude folder with another name ----------

test('codex: the settings and approvals of a Claude folder with another name are guarded as well', () =>
  world({ 'home/work/settings.json': '{}', 'home/work/skills/cc/SKILL.md': SKILL('cc') }, async (w) => {
    const moved = path.join(w.home, 'work');
    const change = { hook_event_name: 'PreToolUse', ...bash('echo x > ~/work/settings.json') };
    const isLookedAt = (folder) => isRelevant({ hook_event_name: 'PreToolUse', ...bash('cat work/notes.txt'), cwd: '/p' }, path.join(w.home, '.codex'), w.home, folder);
    assert.deepEqual([isLookedAt(null), isLookedAt(moved)], [false, true]);
    assert.equal((await w.see(change)).decision, 'allow');
    useClaudeDir(w.home, moved);
    assert.match((await w.see(change)).reason, /changes Claude Code's own settings/);

    const { path: file } = await installCodexGuard({ home: w.home, guardPath: GUARD });
    const { command } = JSON.parse(await readFile(file, 'utf8')).hooks.PreToolUse[0].hooks[0];
    assert.ok(command.includes('--claude-dir') && command.includes('work'), command);
    const managed = await installCodexGuard({ home: w.home, managed: true, systemDir: path.join(w.dir, 'etc'), guardPath: GUARD });
    assert.doesNotMatch(await readFile(managed.path, 'utf8'), /--claude-dir/);
    const { stdout } = await hook(change, ['--offline', '--home', w.home, '--claude-dir', moved], { cwd: w.cwd });
    assert.match(stdout, /changes Claude Code's own settings/);
  }));
