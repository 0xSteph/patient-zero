const SUPPORTED_SCHEMA_MAJOR = 1;
const REQUIRED_TOP_LEVEL = [
  'schema_version',
  'generated_at',
  'coverage_window',
  'attack_families',
  'indicators',
  'indexes',
  'sources',
];
const INDICATOR_TYPES = ['package', 'file', 'process', 'github', 'network', 'mcp', 'skill'];
/** Types that no scanner reads yet. Listing one would tell users they are safe when nobody looked. */
const NOT_USED = ['network'];
const MATCHERS = {
  package: ['name'],
  file: ['path_patterns', 'project_files'],
  process: ['process_names'],
  github: ['repo_name_patterns', 'repo_description_patterns'],
  mcp: ['mcp_server_names', 'mcp_server_urls', 'mcp_server_url_patterns', 'mcp_env_names', 'config_content_patterns'],
  skill: ['sha256', 'strings', 'instruction_patterns', 'rule'],
};
const VALID_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];

/**
 * Validate a normalized iocs.json document. Returns { ok: true } or { ok: false, errors: [...] }.
 * Lightweight; not a full JSON Schema validator. Catches the schema contract violations
 * that would actually break downstream consumers.
 *
 * @param {Object} doc
 * @returns {{ok: true} | {ok: false, errors: string[]}}
 */
export function validate(doc) {
  const errors = [];

  for (const field of REQUIRED_TOP_LEVEL) {
    if (!(field in doc)) errors.push(`missing top-level field: ${field}`);
  }

  if (doc.schema_version) {
    const major = parseInt(String(doc.schema_version).split('.')[0], 10);
    if (major !== SUPPORTED_SCHEMA_MAJOR) {
      errors.push(`unsupported schema_version major: ${doc.schema_version}`);
    }
  }

  if (doc.indicators && typeof doc.indicators === 'object') {
    for (const type of INDICATOR_TYPES) {
      if (!Array.isArray(doc.indicators[type])) {
        errors.push(`indicators.${type} must be an array`);
      }
    }

    for (const type of INDICATOR_TYPES) {
      for (const ind of doc.indicators[type] ?? []) {
        errors.push(...validateIndicator(ind, type, doc.attack_families ?? {}));
        if (NOT_USED.includes(type)) errors.push(`[${ind?.id ?? '(missing id)'}] type ${type} is not used yet: no scanner reads it, so it would never be found`);
      }
    }
  }

  if (doc.attack_families && typeof doc.attack_families === 'object') {
    const covered = new Set(INDICATOR_TYPES.filter((t) => !NOT_USED.includes(t)).flatMap((t) => (doc.indicators?.[t] ?? []).map((i) => i.attack_family)));
    for (const [key, fam] of Object.entries(doc.attack_families)) {
      // Listing an attack we cannot detect tells users they are safe when nobody looked.
      if (!covered.has(key)) errors.push(`attack_family[${key}] has no indicators, so it can never be detected`);
      errors.push(...validateAttackFamily(key, fam));
    }
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

function validateIndicator(ind, expectedType, attackFamilies) {
  const errors = [];
  const id = ind?.id ?? '(missing id)';

  if (!ind.id) errors.push(`indicator missing id`);
  if (ind.type !== expectedType) errors.push(`[${id}] type mismatch: got ${ind.type}, expected ${expectedType}`);
  if (!VALID_SEVERITIES.includes(ind.severity)) {
    errors.push(`[${id}] invalid severity: ${ind.severity}`);
  }
  if (!ind.attack_family) {
    errors.push(`[${id}] missing attack_family`);
  } else if (!attackFamilies[ind.attack_family]) {
    errors.push(`[${id}] references unknown attack_family: ${ind.attack_family}`);
  }
  if (!ind.first_seen) errors.push(`[${id}] missing first_seen`);
  if (!ind.source) errors.push(`[${id}] missing source`);
  if (!ind.description) errors.push(`[${id}] missing description`);

  // Required-fields rule: critical/high need remediation with at least one what_to_do step
  if (ind.severity === 'critical' || ind.severity === 'high') {
    const steps = (ind.remediation ?? attackFamilies[ind.attack_family]?.remediation)?.what_to_do;
    if (!Array.isArray(steps) || steps.length === 0) {
      errors.push(`[${id}] severity=${ind.severity} requires remediation.what_to_do with at least one step`);
    }
  }

  // An indicator with nothing to match on, or a broken pattern, is silently dead.
  const matchers = MATCHERS[expectedType];
  if (matchers && !matchers.some((k) => (Array.isArray(ind[k]) ? ind[k].length > 0 : Boolean(ind[k])))) {
    errors.push(`[${id}] has nothing to match on (needs one of: ${matchers.join(', ')})`);
  }
  for (const [field, value] of Object.entries(ind)) {
    if (!field.endsWith('_patterns') || !Array.isArray(value)) continue;
    for (const p of value) {
      try {
        new RegExp(p);
      } catch (err) {
        errors.push(`[${id}] invalid regex in ${field}: ${err.message}`);
      }
    }
  }

  return errors;
}

function validateAttackFamily(key, fam) {
  const errors = [];
  if (!fam.display_name) errors.push(`attack_family[${key}] missing display_name`);
  if (!fam.first_observed) errors.push(`attack_family[${key}] missing first_observed`);
  if (!fam.primary_external_source?.url) {
    errors.push(`attack_family[${key}] missing primary_external_source.url — required`);
  }
  if (fam.destructive_failsafe === true && !fam.failsafe_warning) {
    errors.push(`attack_family[${key}] destructive_failsafe=true requires failsafe_warning`);
  }
  return errors;
}
