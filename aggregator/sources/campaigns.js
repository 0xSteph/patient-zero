import { readFile } from 'node:fs/promises';
import path from 'node:path';

const FILE = path.resolve(process.cwd(), 'data/campaign-packages.json');

/**
 * Package indicators for named campaigns, from data/campaign-packages.json.
 * Remediation is not repeated per package: it comes from the attack family.
 */
export async function fetchCampaigns() {
  const base = { name: 'campaign-packages', fetched_at: new Date().toISOString(), attack_families: {} };
  try {
    const data = JSON.parse(await readFile(FILE, 'utf8'));
    const indicators = [];
    for (const [family, entries] of Object.entries(data.families)) {
      for (const e of entries) {
        indicators.push({
          id: e.id,
          type: 'package',
          attack_family: family,
          severity: 'critical',
          first_seen: e.published,
          source: 'ossf',
          description: `${e.name} was published with malicious code.`,
          references: [`https://osv.dev/vulnerability/${e.id}`],
          ecosystem: e.ecosystem,
          name: e.name,
          versions: e.versions.join(' || '),
          version_range: 'semver',
        });
      }
    }
    return { ...base, status: 'ok', indicators };
  } catch (err) {
    return { ...base, status: 'error', indicators: [], error: err.message };
  }
}
