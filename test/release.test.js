import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (file) => readFile(new URL(`../${file}`, import.meta.url), 'utf8');

test('release: package.json, the lockfile and the example in the README name the same version', async () => {
  const { version } = JSON.parse(await read('package.json'));
  const lock = JSON.parse(await read('package-lock.json'));
  assert.deepEqual([lock.version, lock.packages[''].version], [version, version]);
  const examples = [...(await read('README.md')).matchAll(/0xSteph\/patient-zero@v([\w.-]+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(examples)], [version]);
});
