import path from 'node:path';
import { findFiles } from '../walk.js';
import { createPackageMatcher } from '../package-match.js';
import { osvFindings } from '../osv.js';
import { LOCKFILE_PARSERS, looksLikeCopy } from './lockfile-parsers.js';

const LOCKFILE_NAMES = Object.keys(LOCKFILE_PARSERS);
const MAX_HOSTS = 5;

/**
 * Lockfile scanner. Finds supported lockfiles under `root`, checks every package
 * against the bundled IoC database and, unless `osv` is false, against OSV.dev.
 *
 * @param {Object} iocs — the full iocs.json document
 * @param {{ root?: string, depth?: number, ecosystem?: 'npm'|'pypi', osv?: boolean, fetchFn?: typeof fetch, aside?: RegExp }} [options]
 *   `aside` matches lockfiles that are examples for a test. What is in them is mentioned and no more.
 * @returns {Promise<{ findings: Array, scanned: Object, errors: string[], notChecked: string[] }>}
 *   `notChecked` says in words what no list could be asked about. Those packages are not counted in `scanned`.
 */
export async function scan(iocs, options = {}) {
  const root = options.root ?? process.cwd();
  const lockfiles = await findFiles(root, { targets: LOCKFILE_NAMES, depth: options.depth ?? 5 });
  const match = createPackageMatcher(iocs);
  const findings = [];
  const errors = [];
  const packages = [];
  const outside = [];
  const unpinned = new Map(); // lockfile -> lines
  const unread = [];

  for (const lockfile of lockfiles) {
    const rel = path.relative(root, lockfile);
    const loose = [];
    let entries;
    try {
      entries = await LOCKFILE_PARSERS[path.basename(lockfile)](lockfile, { root, note: (kind, what) => (kind === 'unpinned' ? loose.push(what) : unread.push(`${what} (named in ${rel})`)) });
    } catch (err) {
      if (!options.aside?.test(rel)) errors.push(`failed to parse ${lockfile}: ${err.message}`);
      continue;
    }
    for (const entry of entries) {
      if (options.ecosystem && entry.ecosystem !== options.ecosystem) continue;
      const artifact = { lockfile: rel, name: entry.name, version: entry.version };
      (isOutside(entry) ? outside : packages).push({ ...entry, artifact });
      if (entry.claimed) findings.push(mismatch(entry, artifact));
      for (const indicator of match(entry)) findings.push({ indicator, artifact });
    }
    if (loose.length > 0) unpinned.set(rel, loose);
  }

  let osvChecked = 0;
  const asked = [...packages, ...outside].filter(canAsk);
  if (options.osv && asked.length > 0) {
    try {
      findings.push(...(await osvFindings(asked, findings, { fetchFn: options.fetchFn })));
      osvChecked = packages.length;
    } catch (err) {
      errors.push(`live OSV.dev lookup failed (${err.message}); only named campaigns were checked. Use --offline to accept that.`);
    }
  }

  return {
    findings: findings.map((f) => (options.aside?.test(f.artifact.lockfile) ? { ...f, indicator: { ...f.indicator, severity: 'low', remediation: JUST_A_TEST } } : f)),
    scanned: { lockfiles_found: lockfiles.length, packages_checked: packages.length, packages_checked_osv: osvChecked },
    errors,
    notChecked: [...describeSources([...outside, ...packages]), ...(options.ecosystem === 'npm' ? [] : describePython(unpinned, unread))],
  };
}

const JUST_A_TEST = { what_to_do: ['This lockfile is in a folder for tests, so installing the project does not use it. Do not install anything in that folder'], commands: [] };

/** What the Python files say to install without saying which version, and what they refer to that was not read. */
function describePython(unpinned, unread) {
  const lines = [...unpinned.values()].flat();
  const where = unpinned.size === 1 ? [...unpinned.keys()][0] : `${unpinned.size} requirements.txt files`;
  return [
    ...(lines.length > 0 ? [`${count(lines, 'package')} without an exact version in ${where}: ${some(lines)}`] : []),
    ...(unread.length > 0 ? [`${count(unread, 'more file')} with Python packages: ${some(unread)}`] : []),
  ];
}

/** True for a package from a repository, a web address or a file. A list can only be asked about names in a registry. */
export const isOutside = (entry) => Boolean(entry.git || (entry.address && !entry.registry));

/**
 * Is it worth asking a list about this package? A copy on another server counts too, although nobody
 * can tell whether it is the same: a hit is a reason to look, and no hit does not make it checked.
 */
export const canAsk = (entry) => !isOutside(entry) || (!entry.git && looksLikeCopy(entry));

/** What to say about packages that the lists do not cover, or cover by name only. */
export function describeSources(entries) {
  const out = [];
  const outside = entries.filter(isOutside);
  if (outside.length > 0) out.push(`${count(outside, 'package')} from a repository, web address or file instead of a registry: ${some(outside.map((e) => `${e.name} (${e.git ?? e.address})`))}`);
  const byHost = new Map();
  for (const e of entries) {
    if (!e.registry) continue;
    if (!byHost.has(e.registry)) byHost.set(e.registry, []);
    byHost.get(e.registry).push(e);
  }
  for (const [host, from] of [...byHost].slice(0, MAX_HOSTS)) {
    out.push(`${count(from, 'package')} from ${host}, beyond ${from.length === 1 ? 'the name' : 'the names'} (${some(from.map((e) => e.name))}). The malware lists only know the public registries`);
  }
  if (byHost.size > MAX_HOSTS) out.push(`packages from ${byHost.size - MAX_HOSTS} more registries, beyond their names`);
  return out;
}

function count(list, what) {
  const n = new Set(list.map((x) => (typeof x === 'string' ? x : JSON.stringify([x.name, x.version, x.git ?? x.address])))).size;
  return `${n} ${what}${n === 1 ? '' : 's'}`;
}

function some(list, max = 3) {
  const unique = [...new Set(list)];
  return unique.slice(0, max).join(', ') + (unique.length > max ? ` and ${unique.length - max} more` : '');
}

/** The finding for a lockfile entry that downloads another package than it names. */
export function mismatch(entry, artifact) {
  const { name, version, claimed, unasked } = entry;
  return {
    indicator: {
      id: 'PZ-lockfile-address',
      type: 'package',
      attack_family: 'lockfile-address',
      attack_family_display: 'Lockfile entry that downloads another package',
      severity: 'medium',
      source: 'patient-zero',
      ecosystem: entry.ecosystem,
      name,
      versions: version,
      description: `The lockfile entry for ${claimed} downloads ${name}@${version}${entry.registry ? ` from ${entry.registry}` : ''} instead. ${unasked ? 'Nothing in the project asks for that, so somebody changed the lockfile by hand, or it no longer belongs to this package.json.' : 'Package managers do not do this by themselves, so somebody changed the file by hand.'}`,
      references: [],
      remediation: {
        what_to_do: ['Do not install from this lockfile', 'Look up in the version history who changed this entry', 'Restore the entry, or delete the lockfile and make a new one'],
        commands: [],
      },
    },
    artifact: { ...artifact, claimed },
  };
}
