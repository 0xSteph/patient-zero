/**
 * Live malicious-package lookup against OSV.dev.
 *
 * The bundled database only covers named campaigns. OSV carries every reported
 * malicious npm and PyPI package (MAL-* records), so this is what makes a scan
 * useful against something published an hour ago. It sends package names and
 * versions to api.osv.dev and nothing else; `--offline` turns it off.
 */

const ENDPOINT = 'https://api.osv.dev/v1/querybatch';
const BATCH_SIZE = 1000;
const TIMEOUT_MS = 20_000;
const MAX_PAGES = 20;
const ECOSYSTEMS = { npm: 'npm', pypi: 'PyPI' };

/**
 * @param {Array<{ecosystem: string, name: string, version: string}>} packages
 * @returns {Promise<Map<string, string[]>>} "ecosystem:name@version" -> MAL ids. Throws if any
 *   batch fails: a partial answer must not be mistaken for a clean one.
 */
export async function lookupMalicious(packages, { fetchFn = fetch, endpoint = ENDPOINT } = {}) {
  const unique = new Map();
  for (const p of packages) {
    if (ECOSYSTEMS[p.ecosystem] && p.name && p.version) unique.set(osvKey(p), p);
  }
  const hits = new Map();
  let pending = [...unique.values()].map((pkg) => ({ pkg, token: undefined }));

  for (let page = 0; pending.length > 0; page += 1) {
    if (page >= MAX_PAGES) throw new Error('OSV returned too many result pages');
    const next = [];
    for (let i = 0; i < pending.length; i += BATCH_SIZE) {
      const batch = pending.slice(i, i + BATCH_SIZE);
      const resp = await fetchFn(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          queries: batch.map(({ pkg, token }) => ({
            package: { ecosystem: ECOSYSTEMS[pkg.ecosystem], name: pkg.name },
            version: pkg.version,
            ...(token ? { page_token: token } : {}),
          })),
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!resp.ok) throw new Error(`OSV HTTP ${resp.status}`);
      const { results } = await resp.json();
      if (!Array.isArray(results) || results.length !== batch.length) {
        throw new Error('OSV returned an unexpected response');
      }
      results.forEach((r, j) => {
        const key = osvKey(batch[j].pkg);
        const ids = (r?.vulns ?? []).map((v) => v.id).filter((id) => id?.startsWith('MAL-'));
        if (ids.length > 0) hits.set(key, [...(hits.get(key) ?? []), ...ids]);
        if (r?.next_page_token) next.push({ pkg: batch[j].pkg, token: r.next_page_token });
      });
    }
    pending = next;
  }
  return hits;
}

export function osvKey({ ecosystem, name, version }) {
  return `${ecosystem}:${name}@${version}`;
}

export function osvIndicator(id, pkg) {
  return {
    id,
    type: 'package',
    attack_family: 'osv-malicious',
    attack_family_display: 'Known malicious package (OSV.dev)',
    severity: 'critical',
    source: 'osv',
    ecosystem: pkg.ecosystem,
    name: pkg.name,
    versions: pkg.version,
    description: `${pkg.name}@${pkg.version} is reported as malicious in the OpenSSF malicious-packages database.`,
    references: [`https://osv.dev/vulnerability/${id}`],
    remediation: {
      what_to_do: [
        'Read the linked report to see what this package does',
        'Remove the package, delete the installed copy, and reinstall from a clean lockfile',
        'If it was ever installed, treat the machine as compromised and rotate its credentials from a clean one',
      ],
      commands: [],
    },
  };
}

/**
 * Add OSV hits to findings the bundled database already produced.
 * @param {Array} packages entries of { ecosystem, name, version, artifact }
 * @param {Array} known findings already made for these packages
 */
export async function osvFindings(packages, known, options) {
  const hits = await lookupMalicious(packages, options);
  const seen = new Set(known.map((f) => `${f.indicator.id}|${JSON.stringify(f.artifact)}`));
  const out = [];
  for (const pkg of packages) {
    for (const id of new Set(hits.get(osvKey(pkg)) ?? [])) {
      if (seen.has(`${id}|${JSON.stringify(pkg.artifact)}`)) continue;
      out.push({ indicator: osvIndicator(id, pkg), artifact: pkg.artifact });
    }
  }
  return out;
}
