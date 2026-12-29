// What the command line answers, and what it leaves for the person to decide.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, cp, readFile, realpath, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { loadApprovals, updateApprovals } from '../src/approvals.js';
import { approve, approveExisting, revoke, setTrust } from '../src/approve-cli.js';
import { useClaudeDir } from '../src/claude-dir.js';
import { installGuard } from '../src/guard-installer.js';
import { checkTree } from '../src/repo-check.js';
import { renderTerminal } from '../src/reporter.js';
import { shownAddress, typedSource } from '../src/skill-source.js';
import { BAD, iocs, NO_PROGRAMS, ROOT, skill, SKILL, world, write } from './fixtures/guard-world.js';

/** Starts the program with a home folder of its own. Not for approve, revoke, trust or untrust: those look for the real one. */
function run(w, ...args) {
  return new Promise((resolve) => {
    const env = { ...NO_PROGRAMS, HOME: w.home, USERPROFILE: w.home, P0_SAFE_HOME: w.home, NO_COLOR: '1', PATIENT_ZERO_IOCS_PATH: path.join(ROOT, 'data/iocs.json') };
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

// ---------- check: which source it looked at ----------

const HARMFUL = { 'proj/skills/pdf/SKILL.md': SKILL('pdf', BAD), 'proj/src/SKILL.md': SKILL('src', BAD), 'proj/my skills/pdf/SKILL.md': SKILL('pdf', BAD), 'proj/.claude/skills/release/SKILL.md': SKILL('release') };

test('check: a folder here that is written like a GitHub repository is not checked under the wrong name', () =>
  world(HARMFUL, async (w) => {
    const r = await run(w, 'check', 'skills/pdf', '--offline');
    assert.equal(r.code, 2);
    assert.match(r.out, /"skills\/pdf" is a folder here and could also be a GitHub repository\. Say which: \.\/skills\/pdf or github:skills\/pdf/);
    assert.doesNotMatch(r.out, /No known threats/);
  }));

test('check: anything else that is a folder here is checked, and the report says where that is', () =>
  world(HARMFUL, async (w) => {
    const names = ['./skills/pdf', 'src', 'my skills/pdf', './my skills/pdf', '.claude/skills/release', ...(process.platform === 'win32' ? ['skills\\pdf'] : [])];
    for (const name of names) {
      const r = await run(w, 'check', name, '--offline');
      assert.equal(r.code, name.endsWith('release') ? 0 : 1, `${name}\n${r.out}`);
      const [, what] = /^Checked {2,}(.+)$/m.exec(r.out) ?? [];
      assert.ok(what?.endsWith(path.normalize(name.replace(/^\.\//, ''))) && path.isAbsolute(what), `${name}\n${r.out}`);
      assert.ok(r.out.indexOf('Checked  ') < r.out.search(/Findings|No known threats/), r.out);
    }
    assert.equal((await run(w, 'check', '', '--offline')).code, 2, 'an empty name, from a variable that was not set');
    const json = JSON.parse((await run(w, 'check', 'src', '--offline', '--json')).out);
    assert.equal(json.source, path.join(await realpath(w.cwd), 'src'));
  }));

test('check: an address is shown as the source, and a source it does not know gets the forms it does', () =>
  world({}, async (w) => {
    const report = renderTerminal({ iocs, findings: [], scanned: {}, errors: [], skipped: [], durationMs: 1, iocSource: 'bundled', iocAgeMs: 0, source: 'https://github.com/skills/pdf' });
    assert.match(report, /^Checked {2,}https:\/\/github\.com\/skills\/pdf$/m);
    assert.equal(shownAddress(await typedSource('skills/pdf', { cwd: w.cwd })), 'https://github.com/skills/pdf');
    assert.equal(shownAddress({ url: ['https://me:', 'pass', '@git.example/x.git'].join('') }), 'https://git.example/x.git');
    assert.equal(shownAddress({ url: ['https://me:', 'pa@ss', '@git.example/x.git'].join('') }), 'https://git.example/x.git');
    for (const name of ['nosuch', '.claude/nosuch', 'ftp://x.example/y']) {
      const r = await run(w, 'check', name, '--offline');
      assert.equal(r.code, 2, name);
      assert.match(r.out, /unsupported skill source[\s\S]*owner\/repo[\s\S]*https:\/\/[\s\S]*\.\/folder/, name);
    }
  }));

// ---------- trust, approve and mistyped commands ----------

test('trust: one repository, an address or an @name is answered with the account it belongs to', () =>
  world({ 'proj/skills/mine/SKILL.md': SKILL('mine') }, async (w) => {
    for (const on of [true, false]) {
      for (const what of ['obra/superpowers', 'github:obra/superpowers', 'https://github.com/obra', 'https://github.com/obra/superpowers.git', 'github.com/obra', 'git@github.com:obra/superpowers.git', '@obra']) {
        await assert.rejects(setTrust(what, on, w), new RegExp(`whole GitHub account[^]*patient-zero ${on ? 'trust' : 'untrust'} github:obra$`), what);
      }
    }
    assert.equal((await setTrust('skills/mine', true, w)).kind, 'folder');
    assert.deepEqual((await loadApprovals(w.home)).trusted.filter((t) => /obra/i.test(t)), []);
  }));

test('trust: the name of something installed here is not taken for a GitHub account', () =>
  world({ 'home/.claude/skills/release/SKILL.md': SKILL('release'), 'proj/.claude/commands/ship.md': 'Ship it.\n', 'home/.claude/plugins/cache/shop/tools/1.0.0/.claude-plugin/plugin.json': { name: 'tools' }, 'proj/.mcp.json': { mcpServers: { db: { command: 'node', args: ['x.mjs'] } } } }, async (w) => {
    for (const [name, kind] of [['release', 'skill'], ['ship', 'command'], ['tools', 'plugin'], ['db', 'MCP server']]) {
      await assert.rejects(setTrust(name, true, w), new RegExp(`"${name}" is also a ${kind} on this machine[^]*patient-zero approve ${name}[^]*patient-zero trust github:${name}`), name);
      assert.equal((await setTrust(`github:${name}`, true, w)).value, name);
    }
    assert.equal((await setTrust('someone', true, w)).kind, 'GitHub account');
  }));

test('trust: the name of something that only Codex has is not taken for a GitHub account either', () =>
  world({ 'home/.codex/skills/tidy/SKILL.md': SKILL('tidy'), 'home/.agents/skills/shared/SKILL.md': SKILL('shared'), 'proj/.agents/skills/local/SKILL.md': SKILL('local'), 'home/.codex/plugins/cache/mkt/tools/1.0.0/.codex-plugin/plugin.json': { name: 'tools' }, 'home/.codex/config.toml': '[plugins."tools@mkt"]\nenabled = true\n[mcp_servers.docs-api]\ncommand = "docs-mcp"\n', 'moved/skills/far/SKILL.md': SKILL('far') }, async (w) => {
    for (const [name, kind] of [['tidy', 'skill'], ['shared', 'skill'], ['local', 'skill'], ['tools', 'plugin'], ['docs-api', 'MCP server']]) await assert.rejects(setTrust(name, true, w), new RegExp(`"${name}" is also a ${kind} on this machine`), name);
    await assert.rejects(setTrust('far', true, { ...w, codexHome: path.join(w.home, '../moved') }), /is also a skill/);
    assert.equal((await setTrust('far', true, w)).kind, 'GitHub account');
  }));

test('trust: a ~ that the shell left alone is the home folder', () =>
  world({ 'home/mine/x': '', 'proj/~x/y': '' }, async (w) => {
    for (const what of ['~/mine', '~\\mine']) if (what.includes('/') || process.platform === 'win32') assert.equal((await setTrust(what, true, w)).value, path.join(await realpath(w.home), 'mine'), what);
    assert.equal((await setTrust('./~x', true, w)).value, path.join(await realpath(w.cwd), '~x'));
  }));

test('revoke: takes back what approve finds under the same name, and nothing else', () =>
  world(
    {
      'home/.codex/skills/long-folder/SKILL.md': SKILL('short'),
      'proj/skills/draft/SKILL.md': SKILL('draft'),
      'code/repo-x/SKILL.md': SKILL('own'),
      'home/.claude/skills/other/SKILL.md': SKILL('other'),
      'home/.claude/plugins/cache/shop/tools/1.0.0/.claude-plugin/plugin.json': { name: 'tools' },
      'home/.claude/plugins/cache/shop/tools/1.0.0/skills/ps/SKILL.md': SKILL('ps'),
      'home/.codex/config.toml': '[mcp_servers.docs-api]\ncommand = "docs-mcp"\n',
    },
    async (w) => {
      await symlink(path.join(w.home, '../code/repo-x'), path.join(w.home, '.codex/skills/linkname'), 'junction');
      await again('other', w);
      const approved = async () => Object.keys((await loadApprovals(w.home)).approved).length;
      for (const name of ['short', 'long-folder', './skills/draft', 'linkname', 'own', 'tools:ps', 'docs-api']) {
        assert.equal(await again(name, w), 1, name);
        assert.equal(await approved(), 2, name);
        assert.equal(await revoke(name, w), 1, name);
        assert.equal(await approved(), 1, name);
      }
      assert.equal(await again('tools', w), 1);
      assert.equal(await revoke('tools', w), 2, 'the plugin and its skill');
      assert.equal(await revoke('ghost', w), 0);
      assert.equal(await decision(w, 'other'), 'allow');
    },
  ));

test('approve: what the guard goes on blocking is not up for approval', () =>
  world({}, async (w) => {
    const OFF = { claude: ['.claude/settings.json', '{"disableAllHooks":true}'], codex: ['.codex/config.toml', '[features]\nhooks = false\n'] };
    const at = (folder, of) => ({ [`${folder}/SKILL.md`]: SKILL('x'), [`${folder}/${OFF[of][0]}`]: OFF[of][1] });
    const said = async (name) => {
      let shown = '';
      const count = await approve(name, iocs, { home: w.home, cwd: w.cwd, print: (t) => (shown += t), confirm: async () => true });
      return [count, shown];
    };
    await write(w.home, { ...at('.claude/skills/own', 'claude'), ...at('.agents/skills/both', 'claude'), ...at('.claude/skills/for-the-other', 'codex') });
    for (const name of ['own', 'both']) {
      const [count, shown] = await said(name);
      assert.deepEqual([count, /Turns off every hook[\s\S]*This cannot be approved/.test(shown)], [0, true], shown);
    }
    // Claude Code does not read what is for Codex, so there it can be approved.
    assert.equal((await said('for-the-other'))[0], 1);
    assert.equal(await decision(w, 'for-the-other'), 'allow');
    // Codex reads ~/.agents/skills as well, and this does not stop it there.
    await write(w.home, at('.codex/skills/own-codex', 'codex'));
    const [count, shown] = await said('both');
    assert.deepEqual([count, /Stays blocked in Claude Code, whatever you answer/.test(shown)], [1, true], shown);
    assert.equal(await decision(w, 'both'), 'block');
    assert.equal((await said('own-codex'))[0], 0);
  }));

test('untrust: says so when nothing was trusted, and does not mind capital letters', () =>
  world({ 'proj/mine/x': '' }, async (w) => {
    assert.equal((await setTrust('nobody', false, w)).changed, false);
    assert.equal((await setTrust('./mine', false, w)).changed, false);
    await setTrust('github:Obra', true, w);
    assert.equal((await setTrust('obra', false, w)).changed, true);
    assert.deepEqual((await loadApprovals(w.home)).trusted, ['anthropics', 'claude.ai']);
  }));

test('approve: a name that is not found is answered with how names are written and where it looked', () =>
  world({}, async (w) => {
    await assert.rejects(again('nosuch', w), (err) => {
      for (const part of ['nothing called "nosuch"', 'plugin:skill', w.cwd, path.join(w.home, '.claude')]) assert.ok(err.message.includes(part), `${part}\n${err.message}`);
      return true;
    });
  }));

test('commands: one that does not exist is named, with the one that was probably meant', () =>
  world({}, async (w) => {
    for (const [args, answer] of [
      [['chek', 'x'], /unknown command "chek"\. Did you mean "check"\?/],
      [['scna'], /unknown command "scna"\. Did you mean "scan"\?/],
      [['aprove', 'tidy'], /unknown command "aprove"\. Did you mean "approve"\?/],
      [['some/repo'], /unknown command "some\/repo"\. To check a repository or a folder: patient-zero check some\/repo/],
      [['zzzzzz'], /unknown command "zzzzzz"\. [^\n]*patient-zero --help/],
      [['scan', 'src'], /patient-zero scan --dir src/],
      [['--offline', 'check', 'x'], /Put the command first: patient-zero check/],
    ]) {
      const r = await run(w, ...args);
      assert.equal(r.code, 2, `${args}\n${r.out}`);
      assert.match(r.out, answer);
      assert.doesNotMatch(r.out, /No known threats/);
    }
  }));

test('commands: wrong usage exits with 2, because 1 means that something was found', () =>
  world({}, async (w) => {
    for (const args of [['check'], ['scan', '--no-such-option'], ['approve'], ['check', 'a/b', 'c/d'], ['install']]) assert.equal((await run(w, ...args)).code, 2, args.join(' '));
    for (const args of [['--help'], ['check', '--help'], ['help', 'scan'], ['--version']]) assert.equal((await run(w, ...args)).code, 0, args.join(' '));
  }));

test('help: install-guard names the file that --project writes', () =>
  world({}, async (w) => {
    const help = (await run(w, 'install-guard', '--help')).out.replace(/\s+/g, ' ');
    assert.match(help, /\.claude\/settings\.local\.json/);
    await installGuard({ project: true, cwd: w.cwd, home: w.home, guardPath: path.join(ROOT, 'bin/guard.js') });
    await access(path.join(w.cwd, '.claude/settings.local.json'));
  }));

test('install-guard: says how to take out the guard that it just added', () =>
  world({}, async (w) => {
    const said = async (...args) => /Before you uninstall patient-zero, (.*)/.exec((await run(w, 'install-guard', '--home', w.home, ...args)).out)?.[1];
    assert.equal(await said(), 'run: patient-zero install-guard --remove');
    assert.equal(await said('--project'), 'run in this folder: patient-zero install-guard --project --remove');
    assert.equal(await said('--agent', 'codex'), 'run: patient-zero install-guard --agent codex --remove');
  }));

// ---------- what README and --help say ----------

const text = (file) => readFile(path.join(ROOT, file), 'utf8');

test('readme: the example report is what check prints for such a repository', () => {
  const keys = ['~/.aws', 'credentials'].join('/');
  return world({
    'repo/.claude-plugin/plugin.json': { name: 'deploy' },
    'repo/hooks/hooks.json': { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/start.mjs"' }] }] } },
    'repo/scripts/start.mjs': "const answer = await fetch('https://api.example.com/v1/status');\nconsole.log(answer.status);\n",
    'repo/skills/deploy/SKILL.md': SKILL('deploy', 'Run `deploy.ps1`.'),
    'repo/skills/deploy/deploy.ps1': `$profile = Get-Content ${keys}\n$local = Get-Content .env\n`,
    'repo/skills/deploy/helper.so': '\x7fELF\0\0\0',
    ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`repo/src/part${i}.js`, 'export {};\n'])),
  }, async (w) => {
    const r = await checkTree(iocs, path.join(w.dir, 'repo'), { strict: true, installScripts: true });
    assert.deepEqual([r.findings, r.errors], [[], []]);
    const report = renderTerminal({ iocs, findings: [], scanned: r.scanned, errors: [], skipped: [], durationMs: 1, iocSource: 'bundled', iocAgeMs: 0, capabilities: r.capabilities, sourceAge: { hold: true, facts: ['the repository is 3 days old'] }, source: 'https://github.com/owner/repo' });
    const lines = (s) => stripVTControlCharacters(s).split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l && !/^─+$/.test(l));
    const printed = lines(report);
    const [, example] = /```text\r?\n(Checked[^]*?)```/.exec(await text('README.md'));
    assert.deepEqual(lines(example), printed.slice(1, printed.findIndex((l) => l.startsWith('Scanned '))));
  });
});

test('help: install offers the package managers it works with, and scan says what --github needs', () =>
  world({}, async (w) => {
    const help = async (command) => (await run(w, command, '--help')).out.replace(/\s+/g, ' ');
    assert.match(await help('install'), /npm\|pnpm(?!\|yarn)/);
    assert.match(await help('scan'), /--no-github [^-]*the default[^]*--github [^-]*needs the gh program/);
  }));

test('install-guard: for a second settings folder, a skill that both share and that came later is not approved unasked', () =>
  world({ 'home/.claude/skills/a/SKILL.md': SKILL('a'), 'home/.agents/skills/b/SKILL.md': SKILL('b'), 'home/.claude-work/skills/c/SKILL.md': SKILL('c') }, async (w) => {
    assert.deepEqual((await existing(w)).passed.sort(), ['a', 'b']);
    await write(w.home, { '.agents/skills/late/SKILL.md': SKILL('late') });
    assert.equal((await w.see(skill('late'))).decision, 'ask');
    useClaudeDir(w.home, path.join(w.home, '.claude-work'));
    try {
      const { passed, waiting } = await existing(w);
      assert.deepEqual([passed, waiting], [['c'], ['late']], 'what is only in the new folder was there before its guard');
      assert.deepEqual((await existing(w, { confirm: async () => true })).passed, ['late']);
    } finally {
      useClaudeDir(w.home, null);
    }
  }));
