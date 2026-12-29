import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';

const read = (file) => readFile(new URL(`../${file}`, import.meta.url), 'utf8');

test('release: package.json, the lockfile, the plugin and the examples in the README and docs/CI.md name the same version', async () => {
  const { version } = JSON.parse(await read('package.json'));
  const lock = JSON.parse(await read('npm-shrinkwrap.json'));
  const plugin = JSON.parse(await read('.claude-plugin/plugin.json'));
  assert.deepEqual([lock.version, lock.packages[''].version, plugin.version], [version, version, version]);
  for (const file of ['README.md', 'docs/CI.md']) {
    const examples = [...(await read(file)).matchAll(/0xSteph\/patient-zero@v([\w.-]+)/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(examples)], [version], file);
  }
});

test('release: only what the lockfile names runs where publishing is allowed, and only after the package was tried', async () => {
  const { permissions, jobs } = parse(await read('.github/workflows/publish.yml'));
  assert.deepEqual(permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(jobs).filter((name) => jobs[name].permissions?.['id-token']), ['publish']);
  assert.deepEqual([jobs.publish.needs, jobs.package.uses], ['package', './.github/workflows/try-package.yml']);
  const commands = jobs.publish.steps.map((step) => step.run ?? '').join('\n');
  assert.doesNotMatch(commands, /try-package|npm (?:i|install|exec)\b|npx/);
});
