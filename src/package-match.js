import semver from 'semver';

/** Registry-specific name normalisation, so lookups survive case and separator differences. */
export function packageKey(ecosystem, name) {
  const lower = name.toLowerCase();
  return `${ecosystem}:${ecosystem === 'pypi' ? lower.replace(/[-_.]+/g, '-') : lower}`;
}

export function matchesVersion(installed, indicator) {
  const spec = indicator.versions;
  if (!spec || spec === '*') return true;
  if (installed === spec) return true;
  if (indicator.version_range === 'exact') return false;
  if (spec.split('||').some((v) => v.trim() === installed)) return true;
  if (indicator.ecosystem !== 'npm') return false;
  try {
    return semver.satisfies(installed, spec, { includePrerelease: true });
  } catch {
    return false;
  }
}

/** Build a matcher over the IoC database's package indicators. */
export function createPackageMatcher(iocs) {
  const byKey = new Map();
  for (const ind of iocs?.indicators?.package ?? []) {
    if (!ind.ecosystem || !ind.name) continue;
    const key = packageKey(ind.ecosystem, ind.name);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(ind);
  }
  return ({ ecosystem, name, version }) =>
    (byKey.get(packageKey(ecosystem, name)) ?? []).filter((ind) => matchesVersion(version, ind));
}
