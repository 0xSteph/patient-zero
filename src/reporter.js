import pc from 'picocolors';
import { describeAi } from './ai-lines.js';
import { describe, warnings } from './capabilities.js';
import { clean } from './text.js';

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const SEVERITY_STYLES = {
  critical: { glyph: '❌', color: pc.red, label: 'CRITICAL' },
  high: { glyph: '❌', color: pc.red, label: 'HIGH' },
  medium: { glyph: '⚠️ ', color: pc.yellow, label: 'MEDIUM' },
  low: { glyph: '⚠️ ', color: pc.yellow, label: 'LOW' },
  info: { glyph: 'ℹ️ ', color: pc.dim, label: 'INFO' },
};

/**
 * Render scan results to the terminal.
 *
 * @param {{
 *   iocs: Object,
 *   findings: Array<{indicator: Object, artifact: Object, scannerName: string}>,
 *   scanned: Object,
 *   errors: string[],
 *   skipped: string[],
 *   durationMs: number,
 *   iocSource: string,
 *   iocAgeMs: number,
 *   mods?: Array<{ name: string|null, path: string }>,
 *   notChecked?: string[],
 *   source?: string,
 * }} args `source` is the folder or address that was checked
 * @returns {string} the rendered text (write to stdout via the caller)
 */
export function renderTerminal(args) {
  const { iocs, findings, scanned, errors, skipped, durationMs, iocSource, iocAgeMs } = args;
  const lines = [];
  const header = pc.bold(`patient-zero v${packageVersion()}`);
  lines.push('');
  lines.push(header);
  if (args.source) lines.push(`Checked      ${printable(args.source)}`);
  lines.push('');

  // 1. Destructive-failsafe banner FIRST if any finding is in a destructive-failsafe family.
  const failsafeFindings = findings.filter((f) => {
    const fam = iocs.attack_families?.[f.indicator.attack_family];
    // Low is for an example in a test, which nobody installed.
    return fam?.destructive_failsafe === true && f.indicator.severity !== 'low';
  });
  if (failsafeFindings.length > 0) {
    const families = new Set(failsafeFindings.map((f) => iocs.attack_families[f.indicator.attack_family].display_name));
    lines.push(pc.bgRed(pc.white(pc.bold('  ❌  DESTRUCTIVE FAILSAFE DETECTED  '))));
    lines.push('');
    lines.push(pc.red(`  ${[...families].join(', ')} has a known destructive failsafe.`));
    for (const w of new Set(failsafeFindings.map((f) => iocs.attack_families[f.indicator.attack_family].failsafe_warning).filter(Boolean))) {
      lines.push(pc.red(`  ${w}`));
    }
    lines.push(pc.red(`  Read: ${pc.bold('https://github.com/0xSteph/patient-zero/blob/main/docs/SHAI-HULUD-FAILSAFE.md')} before any defensive action.`));
    lines.push('');
  }

  if (findings.length === 0) {
    // Never print a green tick over a scan that did not finish.
    const unread = args.capabilities?.not_read.length ?? 0;
    // A green tick above a warning is what people would remember.
    const worries = args.sourceAge?.hold || args.mods?.length > 0 || (args.capabilities && warnings(args.capabilities).length > 0);
    lines.push(
      errors.length > 0
        ? `${pc.yellow('⚠️ ')} Nothing found, but the scan is incomplete. See the errors below.`
        : `${worries ? pc.yellow('⚠️ ') : pc.green('✅')}  No known threats found${worries ? ', but read the warnings below' : ''}.${unread > 0 ? pc.yellow(` ${unread} file${unread === 1 ? '' : 's'} could not be read.`) : ''}`,
    );
    lines.push('');
  } else {
    lines.push(pc.bold('Findings'));
    lines.push(pc.dim('────────'));
    lines.push('');

    const byFamily = groupByFamily(findings);
    for (const [familyKey, group] of byFamily) {
      const fam = iocs.attack_families?.[familyKey];
      const famName = fam?.display_name ?? group[0].indicator.attack_family_display ?? familyKey;
      lines.push(pc.bold(famName));
      group.sort((a, b) => (SEVERITY_ORDER[a.indicator.severity] ?? 99) - (SEVERITY_ORDER[b.indicator.severity] ?? 99));
      // The same advice under fifty packages buries it: print each indicator's steps once.
      const shown = new Set();
      for (const finding of group) {
        const key = JSON.stringify(finding.indicator.remediation ?? null);
        lines.push(...renderFinding(finding, shown.has(key)));
        shown.add(key);
      }
      lines.push('');
    }
  }

  if (args.mods?.length > 0) {
    lines.push(pc.bold('Changes Claude Code itself'));
    lines.push(pc.dim('──────────────────────────'));
    for (const mod of args.mods) lines.push(`  ${mod.name ? `Plugin "${clean(mod.name)}"  ` : ''}${printable(mod.path)}`);
    lines.push(pc.yellow('  These are mods: code that runs inside Claude Code with all your rights. A mod is not proof of malware,'));
    lines.push(pc.yellow('  but it can approve actions for you and switch off protection. Remove any you do not recognise.'));
    lines.push('');
  }

  if (args.capabilities) {
    lines.push(pc.bold('What it can do'));
    lines.push(pc.dim('──────────────'));
    for (const fact of args.sourceAge?.facts ?? []) lines.push(pc.yellow(`  New source   ${clean(fact)}`));
    for (const line of describe(args.capabilities)) lines.push(`  ${line.startsWith('Warning:') ? pc.yellow(line) : line}`);
    lines.push('');
  }

  if (args.ai) {
    lines.push(pc.bold('AI second opinion'));
    lines.push(pc.dim('─────────────────'));
    for (const line of describeAi(args.ai)) lines.push(`  ${line}`);
    lines.push('');
  }

  if (args.notChecked?.length > 0) {
    lines.push(pc.bold('Not checked'));
    lines.push(pc.dim('───────────'));
    for (const what of args.notChecked) lines.push(pc.yellow(`  ${printable(what)}`));
    lines.push('');
  }

  // Findings say something was found, not that everything was looked at.
  if (findings.length > 0 && errors.length > 0) lines.push(pc.yellow('⚠️  This scan is incomplete. See the errors below.'), '');

  // Summary line
  lines.push(pc.dim(renderScanLine(scanned, skipped)));
  lines.push(pc.dim(renderMetaLine(iocs, durationMs, iocSource, iocAgeMs)));

  if (errors.length > 0) {
    lines.push('');
    lines.push(pc.yellow(`Scanner errors (${errors.length}):`));
    for (const e of errors) lines.push(pc.yellow(`  - ${printable(e)}`));
  }

  lines.push('');
  return lines.join('\n');
}

function renderFinding(finding, repeated) {
  const lines = [];
  const ind = finding.indicator;
  const style = SEVERITY_STYLES[ind.severity] ?? SEVERITY_STYLES.info;
  lines.push(`  ${style.glyph} ${style.color(style.label)} · ${pc.dim(ind.id)}`);

  // Artifact line — varies by indicator type
  lines.push(`     ${renderArtifact(finding)}`);

  // Remediation
  if (ind.type !== 'package') lines.push(`     ${pc.dim(ind.description)}`);
  const rem = repeated ? null : ind.remediation;
  if (rem?.what_to_do?.length) {
    lines.push(`     ${pc.bold('What to do:')}`);
    for (const step of rem.what_to_do) lines.push(`       • ${step}`);
  }
  if (rem?.commands?.length) {
    lines.push(`     ${pc.bold('Commands:')}`);
    for (const cmd of rem.commands) lines.push(`       ${pc.cyan('$')} ${pc.cyan(cmd)}`);
  }

  // Source link
  const src = ind.references?.[0];
  if (src) lines.push(`     ${pc.dim('Source:')} ${pc.dim(src)}`);

  return lines;
}

function renderArtifact(finding) {
  const { indicator: ind, artifact: art } = finding;
  switch (ind.type) {
    case 'package':
      return `${pc.bold('Package:')} ${printable(art.name)}@${printable(art.version)} in ${printable(art.lockfile)}${art.claimed ? `, where the entry says ${printable(art.claimed)}` : ''}`;
    case 'file':
      return `${pc.bold('File:')} ${printable(art.path)}`;
    case 'process':
      return `${pc.bold('Process:')} ${printable(art.process)}`;
    case 'github':
      return `${pc.bold('Repo:')} ${printable(art.repo)}${art.reasons ? ` (${printable(art.reasons.join(', '))})` : ''}`;
    case 'network':
      return `${pc.bold('Network:')} ${printable(art.value ?? JSON.stringify(art))}`;
    case 'mcp':
      return `${pc.bold('MCP server:')} ${printable(art.server)} in ${printable(art.config)}${art.url ? ` (url: ${printable(art.url)})` : ''}`;
    case 'skill':
      return `${art.part ? pc.bold('File:') : `${pc.bold('Skill:')} ${printable(art.skill)} ·`} ${printable(art.path)}${art.line ? `:${art.line}` : ''}${art.evidence ? `\n     ${pc.bold('Matched:')} ${printable(art.evidence)}` : ''}`;
    default:
      return printable(JSON.stringify(art));
  }
}

/**
 * Names, values and error messages can come from a hostile file. Terminal codes in them could wipe
 * the report and draw another one.
 */
export function printable(s) {
  return String(s).replace(/[\x00-\x1f\x7f-\x9f]/g, '?');
}

function groupByFamily(findings) {
  const map = new Map();
  for (const f of findings) {
    const key = f.indicator.attack_family;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(f);
  }
  return map;
}

function renderScanLine(scanned, skipped) {
  const parts = [];
  if (scanned.lockfiles_found != null) parts.push(`${scanned.lockfiles_found} lockfiles`);
  if (scanned.packages_checked != null) {
    parts.push(`${scanned.packages_checked} packages${scanned.packages_checked_osv ? ' (live OSV.dev)' : ''}`);
  }
  if (scanned.skills_found != null) parts.push(`${scanned.skills_found} agent skills`);
  if (scanned.agent_parts_found) parts.push(`${scanned.agent_parts_found} other agent parts`);
  if (scanned.installed_plugins != null) parts.push(`${scanned.installed_plugins} installed plugins`);
  if (scanned.own_hooks != null) parts.push(`${scanned.own_hooks} hooks of your own`);
  if (scanned.processes_checked != null) parts.push(`${scanned.processes_checked} processes`);
  if (scanned.configs_found != null) parts.push(`${scanned.configs_found} MCP configs`);
  if (scanned.repos_checked != null) parts.push(`${scanned.repos_checked} repos`);
  if (scanned.paths_checked != null) parts.push(`${scanned.paths_checked} paths checked`);
  let line = parts.length > 0 ? `Scanned ${parts.join(' · ')}` : 'Nothing scanned.';
  if (skipped?.length) line += `  (skipped: ${skipped.join(', ')})`;
  return line;
}

function renderMetaLine(iocs, durationMs, iocSource, iocAgeMs) {
  const seconds = (durationMs / 1000).toFixed(2);
  const window = `${iocs.coverage_window?.start ?? '—'} → ${iocs.coverage_window?.end ?? '—'}`;
  const sourceLabels = {
    fetched: 'fresh',
    'cache-fresh': 'cache (fresh)',
    'cache-stale': pc.yellow('cache (stale, network failed)'),
    bundled: pc.yellow('bundled (offline)'),
  };
  const sourceLabel = sourceLabels[iocSource] ?? iocSource;
  const ageNote = iocSource === 'cache-stale' || iocSource === 'bundled' ? '' : ` · ${formatAge(iocAgeMs)}`;
  return `${seconds}s · coverage ${window} · ${iocs.attack_family_count ?? '?'} families · ${iocs.indicator_count ?? '?'} indicators · IoC: ${sourceLabel}${ageNote}`;
}

function formatAge(ms) {
  if (ms < 60_000) return 'just now';
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(ms / 3_600_000);
  return `${hr}h ago`;
}

function packageVersion() {
  return process.env.PATIENT_ZERO_VERSION ?? 'dev';
}

/**
 * Render scan results as JSON for CI consumption.
 */
export function renderJson(args) {
  return JSON.stringify(
    {
      schema_version: '1.0',
      patient_zero_version: packageVersion(),
      scanned_at: new Date().toISOString(),
      duration_ms: args.durationMs,
      ioc: {
        source: args.iocSource,
        age_ms: args.iocAgeMs,
        coverage_window: args.iocs.coverage_window,
        attack_family_count: args.iocs.attack_family_count,
        indicator_count: args.iocs.indicator_count,
      },
      ...(args.source ? { source: args.source } : {}),
      scanned: args.scanned,
      skipped: args.skipped,
      errors: args.errors,
      not_checked: args.notChecked ?? [],
      ...(args.capabilities ? { capabilities: args.capabilities } : {}),
      ...(args.mods ? { mods: args.mods } : {}),
      ...(args.ai ? { ai: { read: args.ai.sent, total: args.ai.total, held_back: args.ai.held.length, error: args.ai.error ?? null, concerns: args.ai.findings.length } } : {}),
      ...(args.sourceAge ? { source_age: args.sourceAge } : {}),
      findings: args.findings.map((f) => ({
        id: f.indicator.id,
        type: f.indicator.type,
        attack_family: f.indicator.attack_family,
        attack_family_display: args.iocs.attack_families?.[f.indicator.attack_family]?.display_name ?? f.indicator.attack_family_display ?? null,
        destructive_failsafe: args.iocs.attack_families?.[f.indicator.attack_family]?.destructive_failsafe ?? false,
        severity: f.indicator.severity,
        description: f.indicator.description,
        artifact: f.artifact,
        remediation: f.indicator.remediation,
        references: f.indicator.references ?? [],
      })),
    },
    null,
    2,
  );
}
