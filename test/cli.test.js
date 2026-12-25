import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, '../bin/cli.js');
const FIXTURE_PROJECT = path.join(HERE, 'fixtures/sample-project');
const FIXTURE_IOCS = path.join(HERE, 'fixtures/iocs-test.json');

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env, NO_COLOR: '1' }, // disable colors for cleaner assertions
      stdio: 'pipe',
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('cli: an empty folder is clean and exits 0', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'p0-empty-'));
  try {
    const result = await runCli(['--offline', '--no-user', '--dir', dir]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /No known threats found/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cli: a folder that does not exist is an error, not a clean scan', async () => {
  const result = await runCli(['--offline', '--no-user', '--dir', path.join(HERE, 'no-such-folder')]);
  assert.equal(result.code, 2);
  assert.doesNotMatch(result.stdout, /No known threats found/);
});

test('cli: env-override + fixture project produces findings and exits 1', async () => {
  const result = await runCli(
    ['--offline', '--no-user', '--no-github', '--dir', FIXTURE_PROJECT],
    { PATIENT_ZERO_IOCS_PATH: FIXTURE_IOCS },
  );
  assert.equal(result.code, 1, `expected exit 1 (finding), got ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stdout, /Findings/);
  assert.match(result.stdout, /Test Attack/); // attack family display name from fixture
  assert.match(result.stdout, /CRITICAL/);
});

test('cli: --json mode produces parseable JSON and exits 1 with findings', async () => {
  const result = await runCli(
    ['--offline', '--no-user', '--no-github', '--json', '--dir', FIXTURE_PROJECT],
    { PATIENT_ZERO_IOCS_PATH: FIXTURE_IOCS },
  );
  assert.equal(result.code, 1);
  let parsed;
  assert.doesNotThrow(() => (parsed = JSON.parse(result.stdout)), `JSON parse failed:\n${result.stdout}`);
  assert.equal(parsed.schema_version, '1.0');
  assert.ok(Array.isArray(parsed.findings));
  assert.ok(parsed.findings.length >= 5, `expected ≥5 findings, got ${parsed.findings.length}`);
  // Spot-check one finding shape
  const f = parsed.findings[0];
  assert.ok(f.id);
  assert.ok(f.severity);
  assert.ok(f.attack_family);
  assert.ok(f.artifact);
});

test('cli: --report writes a markdown file with the findings', async () => {
  const reportPath = path.join(HERE, `cli-test-report-${Date.now()}.md`);
  try {
    const result = await runCli(
      ['--offline', '--no-user', '--no-github', '--report', reportPath, '--dir', FIXTURE_PROJECT],
      { PATIENT_ZERO_IOCS_PATH: FIXTURE_IOCS },
    );
    assert.equal(result.code, 1);
    const { readFile, unlink } = await import('node:fs/promises');
    const md = await readFile(reportPath, 'utf8');
    assert.match(md, /^# patient-zero scan report/);
    assert.match(md, /## Findings/);
    assert.match(md, /Test Attack/);
    await unlink(reportPath);
  } catch (err) {
    // Try to clean up even on failure
    try {
      const { unlink } = await import('node:fs/promises');
      await unlink(reportPath);
    } catch {}
    throw err;
  }
});

test('cli: --version prints version and exits 0', async () => {
  const result = await runCli(['--version']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /\d+\.\d+\.\d+/);
});

test('cli: --help shows usage and lists subcommands, exits 0', async () => {
  const result = await runCli(['--help']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /Usage: patient-zero/);
  assert.match(result.stdout, /scan/);
  assert.match(result.stdout, /install/);
});

test('cli: scan --help shows scan-specific options', async () => {
  const result = await runCli(['scan', '--help']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /--offline/);
  assert.match(result.stdout, /--json/);
  assert.match(result.stdout, /--no-github/);
});

test('cli: install --help shows install-specific options', async () => {
  const result = await runCli(['install', '--help']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /pkg/);
  assert.match(result.stdout, /--pm/);
});

test('cli: --ecosystem npm filters out pypi findings', async () => {
  const result = await runCli(
    ['--offline', '--no-user', '--no-github', '--json', '--ecosystem', 'npm', '--dir', FIXTURE_PROJECT],
    { PATIENT_ZERO_IOCS_PATH: FIXTURE_IOCS },
  );
  assert.equal(result.code, 1);
  const parsed = JSON.parse(result.stdout);
  for (const f of parsed.findings.filter((f) => f.type === 'package')) {
    assert.notEqual(f.artifact.name, 'evil-p0-fixture-pkg', 'pypi package should be filtered out');
  }
});

// ---------- packages that MCP servers and hooks start ----------

async function inTemp(files, fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'p0-cli-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await writeFile(path.join(dir, rel), typeof body === 'string' ? body : JSON.stringify(body));
    }
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const server = (...args) => ({ mcpServers: { memory: { command: 'npx', args } } });
for (const [label, files, id, severity, says] of [
  ['a server that starts known malware', { '.mcp.json': server('-y', 'fake-malicious-pkg@1.0.0') }, 'PZ-mcp-malicious-package', 'critical', /MCP server "memory" downloads and runs the npm package fake-malicious-pkg@1\.0\.0/],
  ['a hook that starts known malware', { '.claude/settings.json': { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'npx -y fake-malicious-pkg@1.0.0' }] }] } } }, 'PZ-mcp-malicious-package', 'critical', /A command that runs when a session opens downloads and runs/],
  ['a server with a lookalike name', { '.mcp.json': server('-y', '@modelcontextprotocl/server-memory@1.0.0') }, 'PZ-mcp-heur-typosquat-001', 'medium', /./],
]) {
  test(`cli: check and scan agree about ${label}`, () =>
    inTemp(files, async (dir) => {
      for (const args of [['check', dir], ['scan', '--no-user', '--dir', dir]]) {
        const env = id.includes('heur') ? {} : { PATIENT_ZERO_IOCS_PATH: FIXTURE_IOCS };
        const { code, stdout, stderr } = await runCli([...args, '--offline', '--json'], env);
        assert.equal(code, 1, stderr);
        const { findings } = JSON.parse(stdout);
        assert.deepEqual(findings.map((f) => [f.id, f.severity]), [[id, severity]]);
        assert.match(findings[0].description, says);
      }
    }));
}

test('cli: what was not checked is said below a clean result, and does not fail it', () =>
  inTemp({ '.mcp.json': server('-y', 'some-server'), 'requirements.txt': 'flask>=3\n', 'package-lock.json': { lockfileVersion: 3, packages: { 'node_modules/x': { version: '1.0.0', resolved: 'https://cdn.example/x.tgz' } } } }, async (dir) => {
    const { code, stdout } = await runCli(['--offline', '--no-user', '--dir', dir]);
    assert.equal(code, 0);
    assert.match(stdout, /No known threats found[\s\S]*Not checked\n[\s\S]*1 package from a repository, web address or file[\s\S]*1 package without an exact version in requirements\.txt: flask>=3[\s\S]*some-server[\s\S]*0 packages/);
  }));

test('cli: install names the registry it refuses and exits 2', () =>
  inTemp({ 'package.json': '{"name":"x","version":"1.0.0"}', '.npmrc': 'registry=https://npm.evil.example/\n' }, async (dir) => {
    const { code, stderr } = await new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, 'install', 'left-pad', '--offline'], { cwd: dir, env: { ...process.env, NO_COLOR: '1' } });
      let stderr = '';
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (code) => resolve({ code, stderr }));
    });
    assert.equal(code, 2);
    assert.match(stderr, /takes its packages from https:\/\/npm\.evil\.example\/.*--allow-registry https:\/\/npm\.evil\.example\/ accepts it\. Nothing was installed/);
  }));

test('cli: MCP settings with values of the wrong kind hide nothing', () => {
  const bad = { command: 'npx', args: ['-y', 'bad-mcp@1.2.1'] };
  const odd = [{ url: 5 }, { command: 7, args: 3 }, { command: 'node', args: [1, null, { a: 1 }], env: 4, headers: 'x' }, { command: { toString: 1 } }, { url: { toString: 1 } }, 5, null, []];
  const iocs = { schema_version: '1.0', indicators: { package: [{ id: 'MAL-1', type: 'package', severity: 'critical', ecosystem: 'npm', name: 'bad-mcp', versions: '1.2.1' }], mcp: [{ id: 'M-1', type: 'mcp', severity: 'high', mcp_server_names: ['evil'], config_content_patterns: ['evil-server'] }] } };
  return inTemp({
    'iocs.json': JSON.stringify(iocs),
    'named/.mcp.json': JSON.stringify({ mcpServers: { ...odd, bad } }),
    'list/.mcp.json': JSON.stringify({ mcpServers: [...odd, { name: 9, command: 'x' }, { name: { toString: 1 }, command: 'x' }, { command: 'x' }, { name: 1, ...bad }] }),
  }, async (dir) => {
    for (const folder of ['named', 'list']) {
      for (const command of [['check', path.join(dir, folder)], ['scan', '--no-user', '--dir', path.join(dir, folder)]]) {
        const r = await runCli([...command, '--offline', '--json'], { PATIENT_ZERO_IOCS_PATH: path.join(dir, 'iocs.json') });
        assert.equal(r.code, 1, `${folder} ${command[0]}: ${r.stderr}`);
        assert.match(r.stdout, /PZ-mcp-malicious-package/);
      }
    }
  });
});
