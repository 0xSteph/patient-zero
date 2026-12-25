import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdtemp, writeFile, mkdir, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadIocs, refreshIocs } from '../src/ioc-loader.js';

const MIN_VALID = {
  schema_version: '1.0',
  generated_at: '2099-01-01T00:00:00Z',
  coverage_window: { start: '2025-09-01', end: 'present' },
  attack_family_count: 0,
  indicator_count: 0,
  sources: [],
  attack_families: {},
  indicators: { package: [], file: [], process: [], github: [], network: [], mcp: [] },
  indexes: { packages_by_ecosystem_name: {} },
};

test('loadIocs: --offline returns bundled snapshot', async () => {
  const result = await loadIocs({ offline: true });
  assert.equal(result.source, 'bundled');
  assert.equal(result.iocs.schema_version, '1.0');
  assert.ok(typeof result.iocs.attack_family_count === 'number');
});

test('loadIocs: fetch path writes a fresh cache and returns source=fetched', async () => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'p0-cache-'));
  try {
    const result = await loadIocs({
      fetchUrl: 'https://example.test/iocs.json',
      cacheDir,
      fetchFn: async () => ({ ok: true, json: async () => MIN_VALID }),
    });
    assert.equal(result.source, 'fetched');
    assert.deepEqual(result.iocs.coverage_window, MIN_VALID.coverage_window);

    // Cache file should now exist
    const { readFile } = await import('node:fs/promises');
    const cached = JSON.parse(await readFile(path.join(cacheDir, 'iocs.json'), 'utf8'));
    assert.equal(cached.schema_version, '1.0');
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('loadIocs: fresh cache (<1h) is used without fetching', async () => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'p0-cache-'));
  try {
    await mkdir(cacheDir, { recursive: true });
    await writeFile(path.join(cacheDir, 'iocs.json'), JSON.stringify(MIN_VALID), 'utf8');
    let fetchCalled = false;
    const result = await loadIocs({
      cacheDir,
      fetchFn: async () => {
        fetchCalled = true;
        return { ok: true, json: async () => MIN_VALID };
      },
    });
    assert.equal(result.source, 'cache-fresh');
    assert.equal(fetchCalled, false, 'fresh cache should not trigger fetch');
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('loadIocs: fetch failure falls back to stale cache', async () => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'p0-cache-'));
  try {
    await mkdir(cacheDir, { recursive: true });
    const cachePath = path.join(cacheDir, 'iocs.json');
    await writeFile(cachePath, JSON.stringify(MIN_VALID), 'utf8');
    // Make the cache "stale" by setting mtime > 1h ago
    const { utimes } = await import('node:fs/promises');
    const oldDate = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(cachePath, oldDate, oldDate);

    const result = await loadIocs({
      cacheDir,
      fetchFn: async () => {
        throw new Error('network unreachable');
      },
    });
    assert.equal(result.source, 'cache-stale');
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('loadIocs: fetch failure with no cache falls back to bundled', async () => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'p0-cache-'));
  try {
    const result = await loadIocs({
      cacheDir,
      fetchFn: async () => {
        throw new Error('network unreachable');
      },
    });
    assert.equal(result.source, 'bundled');
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('loadIocs: fetched doc with unsupported schema_version major triggers bundled fallback', async () => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'p0-cache-'));
  try {
    const result = await loadIocs({
      fetchFn: async () => ({ ok: true, json: async () => ({ ...MIN_VALID, schema_version: '2.0' }) }),
      cacheDir,
    });
    // Loader is resilient: bad remote data should NOT crash the CLI; it falls back to bundled.
    assert.equal(result.source, 'bundled', `expected bundled fallback, got ${result.source}`);
    assert.equal(result.iocs.schema_version, '1.0');
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('loadIocs: PATIENT_ZERO_IOCS_PATH env override loads the specified file', async () => {
  const tmpFile = path.join(await mkdtemp(path.join(tmpdir(), 'p0-')), 'iocs.json');
  await writeFile(tmpFile, JSON.stringify(MIN_VALID), 'utf8');
  const prev = process.env.PATIENT_ZERO_IOCS_PATH;
  process.env.PATIENT_ZERO_IOCS_PATH = tmpFile;
  try {
    const result = await loadIocs({});
    assert.equal(result.source, 'env-override');
    assert.equal(result.iocs.schema_version, '1.0');
  } finally {
    if (prev === undefined) delete process.env.PATIENT_ZERO_IOCS_PATH;
    else process.env.PATIENT_ZERO_IOCS_PATH = prev;
  }
});

// ---------- for the guard, which must not make anyone wait ----------

const HOUR = 60 * 60 * 1000;
/** A network that takes every connection and never answers, like a company firewall or a broken VPN. */
function silence() {
  const calls = [];
  return {
    calls,
    fetchFn: (url, { signal }) =>
      new Promise((_, reject) => {
        calls.push(url);
        // The timer behind the signal does not keep Node running.
        const alive = setInterval(() => {}, 1000);
        signal.addEventListener('abort', () => (clearInterval(alive), reject(signal.reason)));
      }),
  };
}
async function inCache(fn) {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'p0-cache-'));
  try {
    await fn({
      cacheDir,
      put: async (doc, ageMs) => {
        const at = new Date(Date.now() - ageMs);
        await writeFile(path.join(cacheDir, 'iocs.json'), typeof doc === 'string' ? doc : JSON.stringify(doc));
        await utimes(path.join(cacheDir, 'iocs.json'), at, at);
      },
      age: async (name, ageMs) => utimes(path.join(cacheDir, name), new Date(Date.now() - ageMs), new Date(Date.now() - ageMs)),
    });
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}
const timed = async (work) => {
  const start = Date.now();
  const result = await work();
  return { ...result, ms: Date.now() - start };
};

test('loadIocs: the guard uses the list it has at once, however old', () =>
  inCache(async ({ cacheDir, put }) => {
    const net = silence();
    await put(MIN_VALID, 30 * 24 * HOUR);
    const r = await timed(() => loadIocs({ cacheDir, atOnce: true, ...net }));
    assert.deepEqual([r.source, net.calls.length], ['cache-stale', 0]);
    assert.ok(r.ageMs > 29 * 24 * HOUR);
  }));

test('loadIocs: without a list from the internet the guard waits a moment for one, and not again within the hour', () =>
  inCache(async ({ cacheDir, put, age }) => {
    const net = silence();
    const first = await timed(() => loadIocs({ cacheDir, atOnce: true, ...net }));
    assert.deepEqual([first.source, net.calls.length], ['bundled', 1]);
    assert.ok(first.ms < 5_000, `${first.ms} ms`);
    for (const broken of [null, '{ oops', { ...MIN_VALID, generated_at: '2020-01-01T00:00:00Z' }]) {
      if (broken) await put(broken, 0);
      assert.equal((await loadIocs({ cacheDir, atOnce: true, ...net })).source, 'bundled');
    }
    assert.equal(net.calls.length, 1);
    await age('first-try', 2 * HOUR);
    const good = await loadIocs({ cacheDir, atOnce: true, fetchFn: async () => ({ ok: true, json: async () => MIN_VALID }) });
    assert.equal(good.source, 'fetched');
  }));

test('refreshIocs: gets a new list when nobody waits, at most once an hour, also when that fails', () =>
  inCache(async ({ cacheDir, put, age }) => {
    let calls = 0;
    const answer = (doc) => async () => ((calls += 1), { ok: doc !== null, status: 500, json: async () => doc });
    await put(MIN_VALID, 10_000);
    await refreshIocs({ cacheDir, fetchFn: answer(MIN_VALID) });
    assert.equal(calls, 0, 'the list is new enough');
    await put(MIN_VALID, 2 * HOUR);
    for (let i = 0; i < 3; i += 1) await refreshIocs({ cacheDir, fetchFn: answer(null) });
    assert.equal(calls, 1, 'a failure is remembered');
    await age('last-try', 2 * HOUR);
    await refreshIocs({ cacheDir, fetchFn: answer({ ...MIN_VALID, coverage_window: { start: 'x' } }) });
    assert.equal(calls, 2);
    const r = await loadIocs({ cacheDir, atOnce: true, ...silence() });
    assert.deepEqual([r.source, r.iocs.coverage_window], ['cache-fresh', { start: 'x' }]);
  }));

test('refreshIocs: a list that was saved while the clock was ahead is not new forever', () =>
  inCache(async ({ cacheDir, put }) => {
    let calls = 0;
    const net = { fetchFn: async () => ((calls += 1), { ok: true, json: async () => MIN_VALID }) };
    await put(MIN_VALID, -300 * 24 * HOUR);
    assert.equal((await loadIocs({ cacheDir, atOnce: true, ...net })).source, 'cache-stale');
    assert.equal(calls, 0);
    await refreshIocs({ cacheDir, ...net });
    assert.equal(calls, 1);
    assert.equal((await loadIocs({ cacheDir, atOnce: true, ...net })).source, 'cache-fresh');
  }));

test('guard: only the event that nobody waits for uses the network when there is an old list', () =>
  inCache(async ({ cacheDir: home }) => {
    const cache = path.join(home, '.patient-zero/cache');
    const [list, net] = [path.join(cache, 'iocs.json'), path.join(home, 'net.mjs')];
    await mkdir(cache, { recursive: true });
    await writeFile(list, JSON.stringify(MIN_VALID));
    await utimes(list, new Date(0), new Date(0));
    await writeFile(net, `import { writeFileSync } from 'node:fs';\nglobalThis.fetch = async () => (writeFileSync(${JSON.stringify(path.join(home, 'called'))}, ''), { ok: false });\n`);
    const hook = (event) => new Promise((resolve) => {
      const child = spawn(process.execPath, ['--import', pathToFileURL(net).href, fileURLToPath(new URL('../bin/guard.js', import.meta.url)), '--home', home], { cwd: home });
      child.on('close', async () => resolve(await access(path.join(home, 'called')).then(() => true, () => false)));
      child.stdin.end(JSON.stringify({ cwd: home, tool_name: 'Skill', tool_input: { skill: 'nosuch' }, ...event }));
    });
    assert.equal(await hook({ hook_event_name: 'PreToolUse' }), false);
    assert.equal(await hook({ hook_event_name: 'PostToolUse', tool_use_id: 't' }), true);
  }));
