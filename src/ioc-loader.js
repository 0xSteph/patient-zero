import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FETCH_URL = 'https://raw.githubusercontent.com/0xSteph/patient-zero/main/data/iocs.json';
const ONE_HOUR_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
const SUPPORTED_SCHEMA_MAJOR = 1;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_PATH = path.resolve(HERE, '../data/iocs.json');

/**
 * Load the IoC database. Strategy:
 *   1. If --offline, return the bundled snapshot.
 *   2. If a fresh (< 1h old) cached copy exists, return it.
 *   3. Otherwise fetch from raw.githubusercontent.com, cache, return.
 *   4. On fetch failure: fall back to stale cache, then to bundled snapshot.
 *
 * Downloaded data is only ever added to the bundled database. An emptied or tampered copy
 * online, or in the cache, cannot switch off a check this release shipped with.
 *
 * @param {{ offline?: boolean, ignoreEnv?: boolean, fetchUrl?: string, cacheDir?: string, fetchFn?: typeof fetch }} [options]
 * @returns {Promise<{ iocs: Object, source: 'bundled'|'cache-fresh'|'cache-stale'|'fetched', ageMs: number }>}
 */
export async function loadIocs(options = {}) {
  const fetchUrl = options.fetchUrl ?? FETCH_URL;
  const cacheDir = options.cacheDir ?? defaultCacheDir();
  const cachePath = path.join(cacheDir, 'iocs.json');
  const fetchFn = options.fetchFn ?? fetch;

  // Test-only override. The guard ignores it: a project's settings can set environment variables.
  const envPath = options.ignoreEnv ? undefined : process.env.PATIENT_ZERO_IOCS_PATH;
  if (envPath) {
    const raw = await readFile(envPath, 'utf8');
    const data = JSON.parse(raw);
    verifySchema(data);
    return { iocs: data, source: 'env-override', ageMs: 0 };
  }

  if (options.offline) {
    const iocs = await loadBundled();
    return { iocs, source: 'bundled', ageMs: 0 };
  }

  // Try cache first
  const cacheStat = await safeStat(cachePath);
  if (cacheStat) {
    const ageMs = Date.now() - cacheStat.mtimeMs;
    if (ageMs < ONE_HOUR_MS) {
      try {
        const cached = JSON.parse(await readFile(cachePath, 'utf8'));
        verifySchema(cached);
        if (!(await olderThanBundled(cached))) return { iocs: await withBundled(cached), source: 'cache-fresh', ageMs };
      } catch {
        // cache corrupt — fall through to fetch
      }
    }
  }

  // Try network
  try {
    const resp = await fetchFn(fetchUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    verifySchema(data);
    if (await olderThanBundled(data)) throw new Error('fetched database is older than the bundled one');
    try {
      await mkdir(cacheDir, { recursive: true });
      await writeFile(cachePath, JSON.stringify(data), 'utf8');
    } catch {
      // read-only home directory: carry on uncached
    }
    return { iocs: await withBundled(data), source: 'fetched', ageMs: 0 };
  } catch (fetchErr) {
    // Stale cache fallback
    if (cacheStat) {
      try {
        const cached = JSON.parse(await readFile(cachePath, 'utf8'));
        verifySchema(cached);
        if (!(await olderThanBundled(cached))) {
          return { iocs: await withBundled(cached), source: 'cache-stale', ageMs: Date.now() - cacheStat.mtimeMs };
        }
      } catch {
        // fall through
      }
    }
    // Bundled fallback
    const iocs = await loadBundled();
    return { iocs, source: 'bundled', ageMs: 0 };
  }
}

/** Right after an upgrade the cache can still hold the previous release's database, missing newer checks. */
async function olderThanBundled(doc) {
  return Date.parse(doc.generated_at ?? 0) < Date.parse((await loadBundled()).generated_at);
}

/** The bundled database plus whatever the downloaded one adds. */
async function withBundled(doc) {
  const bundled = await loadBundled();
  const indicators = {};
  for (const type of new Set([...Object.keys(bundled.indicators), ...Object.keys(doc.indicators ?? {})])) {
    const byId = new Map((bundled.indicators[type] ?? []).map((i) => [i.id, i]));
    for (const extra of doc.indicators?.[type] ?? []) if (extra?.id) byId.set(extra.id, byId.has(extra.id) ? widen(byId.get(extra.id), extra) : extra);
    indicators[type] = [...byId.values()];
  }
  const attack_families = { ...doc.attack_families, ...bundled.attack_families };
  return {
    ...bundled,
    ...doc,
    indicators,
    attack_families,
    attack_family_count: Object.keys(attack_families).length,
    indicator_count: Object.values(indicators).reduce((sum, list) => sum + list.length, 0),
  };
}

/** Lists of things to match on. Whatever else an entry says is decided by the release. */
const ADDABLE = /^(?:sha256|strings|project_files|mcp_server_names|mcp_server_urls|mcp_env_names|process_names|\w+_patterns)$/;

/** Same indicator in both: keep the bundled one and add the new hashes, names, patterns and versions. */
function widen(base, extra) {
  const out = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    // Only ever match more. A missing `platforms` or `versions` already means all of them.
    // A list in place of a single value would replace it with nonsense that matches nothing.
    if (Array.isArray(value) && (Array.isArray(base[key]) || (!(key in base) && ADDABLE.test(key)))) out[key] = [...new Map([...(base[key] ?? []), ...value].map((v) => [JSON.stringify(v), v])).values()];
    else if (key === 'versions' && typeof base.versions === 'string' && base.versions !== '*' && typeof value === 'string' && value !== base.versions) out.versions = value === '*' ? '*' : `${base.versions} || ${value}`;
  }
  return out;
}

async function loadBundled() {
  const raw = await readFile(BUNDLED_PATH, 'utf8');
  const data = JSON.parse(raw);
  verifySchema(data);
  return data;
}

function verifySchema(doc) {
  if (!doc?.schema_version) {
    throw new Error('iocs document missing schema_version');
  }
  const major = parseInt(String(doc.schema_version).split('.')[0], 10);
  if (major !== SUPPORTED_SCHEMA_MAJOR) {
    throw new Error(`unsupported schema_version: ${doc.schema_version} (this CLI supports v${SUPPORTED_SCHEMA_MAJOR}.x)`);
  }
}

function defaultCacheDir() {
  const home = homedir();
  if (platform() === 'win32') {
    return path.join(process.env.LOCALAPPDATA ?? path.join(home, 'AppData/Local'), 'patient-zero/cache');
  }
  if (platform() === 'darwin') {
    return path.join(home, 'Library/Caches/patient-zero');
  }
  return path.join(process.env.XDG_CACHE_HOME ?? path.join(home, '.cache'), 'patient-zero');
}

async function safeStat(p) {
  try {
    return await stat(p);
  } catch {
    return null;
  }
}
