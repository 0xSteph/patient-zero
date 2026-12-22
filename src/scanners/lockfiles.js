import path from 'node:path';
import { findFiles } from '../walk.js';
import { createPackageMatcher } from '../package-match.js';
import { osvFindings } from '../osv.js';
import { LOCKFILE_PARSERS } from './lockfile-parsers.js';

const LOCKFILE_NAMES = Object.keys(LOCKFILE_PARSERS);

/**
 * Lockfile scanner. Finds supported lockfiles under `root`, checks every package
 * against the bundled IoC database and, unless `osv` is false, against OSV.dev.
 *
 * @param {Object} iocs — the full iocs.json document
 * @param {{ root?: string, depth?: number, ecosystem?: 'npm'|'pypi', osv?: boolean, fetchFn?: typeof fetch }} [options]
 */
export async function scan(iocs, options = {}) {
  const root = options.root ?? process.cwd();
  const lockfiles = await findFiles(root, { targets: LOCKFILE_NAMES, depth: options.depth ?? 5 });
  const match = createPackageMatcher(iocs);
  const findings = [];
  const errors = [];
  const packages = [];

  for (const lockfile of lockfiles) {
    let entries;
    try {
      entries = await LOCKFILE_PARSERS[path.basename(lockfile)](lockfile);
    } catch (err) {
      errors.push(`failed to parse ${lockfile}: ${err.message}`);
      continue;
    }
    const rel = path.relative(root, lockfile);
    for (const entry of entries) {
      if (options.ecosystem && entry.ecosystem !== options.ecosystem) continue;
      const artifact = { lockfile: rel, name: entry.name, version: entry.version };
      packages.push({ ...entry, artifact });
      for (const indicator of match(entry)) findings.push({ indicator, artifact });
    }
  }

  let osvChecked = 0;
  if (options.osv && packages.length > 0) {
    try {
      findings.push(...(await osvFindings(packages, findings, { fetchFn: options.fetchFn })));
      osvChecked = packages.length;
    } catch (err) {
      errors.push(`live OSV.dev lookup failed (${err.message}); only named campaigns were checked. Use --offline to accept that.`);
    }
  }

  return {
    findings,
    scanned: { lockfiles_found: lockfiles.length, packages_checked: packages.length, packages_checked_osv: osvChecked },
    errors,
  };
}
