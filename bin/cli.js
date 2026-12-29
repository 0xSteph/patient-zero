#!/usr/bin/env node
import '../src/safe-start.js';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Command, Option } from 'commander';
import ora from 'ora';
import pc from 'picocolors';
import semver from 'semver';

import { loadIocs } from '../src/ioc-loader.js';
import { printable, renderTerminal, renderJson } from '../src/reporter.js';
import { renderMarkdown } from '../src/markdown-reporter.js';
import { renderSarif } from '../src/sarif-reporter.js';
import { scan as scanLockfiles } from '../src/scanners/lockfiles.js';
import { scan as scanMcp } from '../src/scanners/mcp.js';
import { scan as scanLocalFiles } from '../src/scanners/local-files.js';
import { scan as scanProcesses } from '../src/scanners/processes.js';
import { scan as scanGithub } from '../src/scanners/github.js';
import { ownFiles, scan as scanHome } from '../src/scanners/home.js';
import { scan as scanSkills } from '../src/scanners/skills.js';
import { aiReview, isModelName } from '../src/ai-review.js';
import { MIN_CODEX } from '../src/agents/codex.js';
import { hasCodexGuard, installCodexGuard, removeCodexGuard } from '../src/agents/codex-installer.js';
import { loadApprovals, loadConfig, setAi, stillCounts } from '../src/approvals.js';
import { approve, approveExisting, askInTerminal, needPerson, revoke, sealExisting, setTrust } from '../src/approve-cli.js';
import { describe } from '../src/capabilities.js';
import { claudeDirFrom, otherClaudeDir, useClaudeDir } from '../src/claude-dir.js';
import { assertPermanent, hasGuard, installGuard, MIN_CLAUDE_CODE, removeGuard } from '../src/guard-installer.js';
import { startedAs, withCommand } from '../src/guard-plugin.js';
import { realHome, runGuard } from '../src/guard-run.js';
import { forgetRemoval, rememberRemoval } from '../src/guard-watch.js';
import { checkStarted, judgeFolder } from '../src/judge.js';
import { within } from '../src/paths.js';
import { execProgram } from '../src/programs.js';
import { checkTree } from '../src/repo-check.js';
import { fetchSource, shownAddress, typedSource } from '../src/skill-source.js';
import { realPath } from '../src/skill-finder.js';
import { sourceAge } from '../src/source-age.js';
import { clean, shown } from '../src/text.js';
import { runInterceptor } from '../src/install-interceptor.js';
import { installHook, removeHook } from '../src/hook-installer.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_PATH = path.resolve(HERE, '../package.json');
const VERSION = JSON.parse(await readFile(PKG_PATH, 'utf8')).version;
process.env.PATIENT_ZERO_VERSION = VERSION;

// Exit code contract — see README. Do not change without bumping major.
const EXIT_CLEAN = 0;
const EXIT_FINDING = 1;
const EXIT_ERROR = 2;

const PROJECT_MCP_CONFIGS = ['.mcp.json', '.cursor/mcp.json', '.vscode/mcp.json', '.codex/config.toml'];

const program = new Command();
program
  .name('patient-zero')
  .description('Finds malicious packages, AI agent skills and MCP servers, and blocks them before they run.')
  .version(VERSION, '-v, --version')
  // Commander uses 1 for wrong usage, which would read as a finding. Set before the commands, which take it over.
  .exitOverride((err) => process.exit(err.exitCode === 0 ? EXIT_CLEAN : EXIT_ERROR));

// Default "scan" command — invoked when no subcommand specified.
program
  .command('scan', { isDefault: true })
  .description('Scan the current machine for known IoCs')
  .option('--dir <path>', 'directory to scan (default: cwd)', process.cwd())
  .option('--depth <n>', 'max directory depth for lockfile search', '5')
  .option('--ecosystem <name>', 'restrict to one ecosystem: npm|pypi')
  .option('--no-github', 'do not look at your GitHub account, which is the default')
  .option('--github', 'also look for repositories created with stolen credentials in your GitHub account (needs the gh program, signed in)')
  .option('--offline', 'never reach the network: named campaigns only, no live OSV.dev lookup')
  .option('--no-user', 'check only --dir, not this machine\'s processes, home folder or user-level skills')
  .option('--json', 'emit JSON output instead of pretty terminal')
  .option('--report <file>', 'also write a markdown report to <file>')
  .option('--sarif <file>', 'also write a SARIF v2.1.0 file (for GitHub Security tab)')
  .option('--debug', 'verbose error output')
  .action(runScan);

// New v0.2 subcommand: install interceptor.
program
  .command('install <pkg...>')
  .description('Resolve a proposed install, scan it against IoCs, block on hit')
  .option('--pm <name>', 'force package manager: npm|pnpm (default: detect from lockfile)')
  .option('--offline', 'never reach OSV.dev: check named campaigns only')
  .option('--allow-registry <url>', 'also accept packages from this registry, which the malware lists do not cover (can be repeated)', (url, all) => [...all, url], [])
  .option('--json', 'emit JSON output')
  .option('--debug', 'verbose error output')
  .action(runInstall);

program
  .command('check <source>')
  .alias('check-skill')
  .description('Check a repo, plugin or skill before you install or open it (owner/repo, URL or folder)')
  .option('--offline', 'use the bundled IoC database')
  .option('--ai', 'also ask Claude Code for a second opinion (sends the files to Anthropic and uses your plan)')
  .option('--ai-model <name>', 'which Claude model to ask (default: opus)')
  .option('--ai-command <command>', 'ask your own program instead, such as "ollama run qwen3"')
  .option('--json', 'emit JSON output')
  .action(runCheck);

program
  .command('install-guard')
  .description('Make Claude Code, or Codex (experimental), check skills, plugins and MCP servers before using them')
  .option('--agent <name>', 'claude, or codex (experimental)', 'claude')
  .option('--project', 'add to this project\'s .claude/settings.local.json, which is for you alone, instead of your user settings (not for codex)')
  .option('--managed', 'add to the machine-wide settings, which a project cannot switch off (needs administrator rights)')
  .option('--ai', 'also ask Claude Code for a second opinion on anything new or changed (sends the files to Anthropic and uses your plan)')
  .option('--ai-model <name>', 'which Claude model to ask (default: opus)')
  .option('--ai-command <command>', 'ask your own program instead, such as "ollama run qwen3"')
  .option('--no-ai', 'switch the second opinion off again')
  .option('--remove', 'remove the guard')
  .addOption(new Option('--home <dir>', 'use another home folder, for tests').hideHelp())
  .action(runInstallGuard);

program
  .command('approve [name]')
  .description('Review a skill, plugin or MCP server on this machine and approve it')
  .option('--installed', 'approve everything that passes the check in your own Claude Code settings, and every installed plugin, but nothing else that belongs to a project')
  .option('--offline', 'use the bundled IoC database')
  .option('--ai', 'also ask Claude Code for a second opinion (sends the files to Anthropic and uses your plan)')
  .option('--ai-model <name>', 'which Claude model to ask (default: opus)')
  .option('--ai-command <command>', 'ask your own program instead, such as "ollama run qwen3"')
  .action(approvalCommand(runApprove));
program.command('revoke <name>').description('Take back an approval').action(approvalCommand(runRevoke));
program.command('approvals').description('List what you have approved').action(approvalCommand(runApprovals));
program.command('trust <owner-or-folder>').description('Stop asking about a GitHub owner (github:name), or a folder where you write skills (./folder)').action(approvalCommand(runTrust(true)));
program.command('untrust <owner-or-folder>').description('Undo trust').action(approvalCommand(runTrust(false)));

// The hook installed by 0.3.0 still calls this. Newer ones start bin/guard.js, which loads faster.
program.command('guard', { hidden: true }).option('--offline').option('--home <dir>').action((opts) => runGuard([...(opts.offline ? ['--offline'] : []), ...(opts.home ? ['--home', opts.home] : [])]));

// install-hook subcommand: wire patient-zero into the project's pre-commit pipeline.
program
  .command('install-hook')
  .description('Install patient-zero as a pre-commit hook (husky / lefthook / pre-commit / native)')
  .option('--system <name>', 'force a specific system: husky|lefthook|pre-commit|native')
  .option('--offline', 'let the hook check named campaigns only, so that it sends no package names to OSV.dev')
  .option('--remove', 'remove the patient-zero hook instead of installing it')
  .option('--json', 'emit JSON output')
  .action(runInstallHook);

program.parseAsync(process.argv).catch((err) => {
  process.stderr.write(pc.red(`patient-zero: fatal: ${printable(err.message)}\n`));
  process.exit(EXIT_ERROR);
});

/**
 * Use the folder that CLAUDE_CONFIG_DIR names in this terminal. Only for commands a person types: the guard is
 * told the folder on its own command line.
 */
function findClaudeDir(homes = [homedir(), realHome()]) {
  const dir = claudeDirFrom();
  for (const home of homes) useClaudeDir(home, dir);
  return dir;
}

// ---------- scan (default) ----------

async function runScan(opts, command) {
  try {
    // `patient-zero some/repo` would otherwise scan this folder and look clean.
    if (command.args.length > 0) throw new Error(notACommand(command.args));
    await runScanImpl(opts);
  } catch (err) {
    process.stderr.write(pc.red(toType(`patient-zero: fatal: ${printable(err.message)}\n`)));
    if (opts.debug) process.stderr.write(err.stack + '\n');
    process.exit(EXIT_ERROR);
  }
}

/** What to say about words after `scan`, or in the place of a command. */
function notACommand([word]) {
  if (process.argv[2] === 'scan') return `scan does not take "${word}". To scan another folder: patient-zero scan --dir ${word}`;
  const names = program.commands.flatMap((c) => [c.name(), ...c.aliases()]).filter((n) => n !== 'guard');
  if (names.includes(word)) return `Put the command first: patient-zero ${word}`;
  const [closest] = names.map((n) => [n, typos(word, n)]).filter(([n, d]) => d <= 2 && d < n.length / 2).sort((a, b) => a[1] - b[1]);
  const hint = closest ? `Did you mean "${closest[0]}"?` : /[\\/:.]/.test(word) ? `To check a repository or a folder: patient-zero check ${word}` : 'For all commands: patient-zero --help';
  return `unknown command "${word}". ${hint}`;
}

/** How many letters are missing, wrong, too many or swapped in `a`, compared with `b`. */
function typos(a, b) {
  const d = [Array.from({ length: b.length + 1 }, (_, j) => j)];
  for (let i = 1; i <= a.length; i++) {
    d[i] = [i];
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

async function runScanImpl(opts) {
  const start = process.hrtime.bigint();
  const useSpinners = !opts.json && process.stdout.isTTY;
  const spinner = useSpinners ? ora({ text: 'Loading IoC database…', color: 'cyan' }).start() : null;

  let iocsResult;
  try {
    iocsResult = await loadIocs({ offline: Boolean(opts.offline) });
  } catch (err) {
    spinner?.fail('Failed to load IoC database');
    process.stderr.write(pc.red(`patient-zero: cannot load IoCs: ${printable(err.message)}\n`));
    process.exit(EXIT_ERROR);
  }
  const { iocs, source: iocSource, ageMs: iocAgeMs } = iocsResult;
  spinner?.succeed(`IoC database loaded (${iocSource}, ${iocs.attack_family_count} families · ${iocs.indicator_count} indicators)`);

  // Decide whether to run the GitHub scanner
  const githubExplicit = process.argv.includes('--github');
  const githubExplicitOff = process.argv.includes('--no-github');
  let runGithub;
  if (githubExplicit) runGithub = true;
  else if (githubExplicitOff) runGithub = false;
  else runGithub = false; // default off

  const scanSpinner = useSpinners ? ora({ text: 'Scanning…', color: 'cyan' }).start() : null;
  const root = await realPath(path.resolve(opts.dir)); // some scanners report real paths, and one file must have one name
  const depth = Number.parseInt(opts.depth, 10);
  if (opts.ecosystem !== undefined && !['npm', 'pypi'].includes(opts.ecosystem)) throw new Error(`--ecosystem must be npm or pypi, got "${opts.ecosystem}"`);
  if (!Number.isInteger(depth) || depth < 0) throw new Error(`--depth must be a whole number, got "${opts.depth}"`);
  if (!(await stat(root).catch(() => null))?.isDirectory()) throw new Error(`${root} is not a folder`);
  const nothing = { findings: [], scanned: {}, errors: [], mods: [], parts: 0, trees: [], unread: [] };
  const unclear = [];
  try {
    if (opts.user) findClaudeDir();
  } catch (err) {
    unclear.push(`your skills, plugins and settings, if they are not in ~/.claude: ${err.message}`);
  }
  // Started in the home folder, the user's own settings are not those of a project from somebody else.
  const own = opts.user && root === (await realPath(homedir())) ? ownFiles(homedir()) : undefined;
  const results = await Promise.all([
    scanLockfiles(iocs, { root, depth, ecosystem: opts.ecosystem, osv: !opts.offline }),
    opts.user ? scanSkills(iocs, { depth }) : { ...nothing, dirs: [] },
    scanMcp(iocs, opts.user ? { root } : { configPaths: PROJECT_MCP_CONFIGS.map((p) => path.join(root, p)) }),
    scanLocalFiles(iocs, opts.user ? { root } : { root, home: root, localAppData: [] }),
    opts.user ? scanProcesses(iocs) : nothing,
    scanGithub(iocs, { enabled: runGithub }),
    checkTree(iocs, root, { depth, own }),
    opts.user ? scanHome(iocs) : nothing,
  ]);
  const rGithub = results[5];
  const trees = [results[6], ...results[7].trees];
  results.push(await checkStarted(trees, iocs, { online: !opts.offline, servers: results[2].servers }));
  scanSpinner?.succeed('Scan complete');

  // A file can be reached from the home folder and from the scanned one, under different names. Report it once.
  const once = new Map(results.flatMap((r) => r.findings).map((f) => [JSON.stringify([f.indicator.id, f.artifact.path ? [f.artifact.path, f.artifact.line, f.artifact.evidence] : f.artifact]), f]));
  const allFindings = [...once.values()].map((f) => withFamilyRemediation(f, iocs));
  const allErrors = results.flatMap((r) => r.errors);
  const scanned = Object.assign({}, ...results.map((r) => r.scanned));
  scanned.skills_found = new Set([...results[1].dirs, ...results[6].skillDirs]).size;
  scanned.skill_files_checked = (results[1].scanned.skill_files_checked ?? 0) + results[6].scanned.skill_files_checked;
  scanned.agent_parts_found = results[6].scanned.agent_parts_found + results[7].parts;
  const mods = new Map([...results[6].mods.map((m) => ({ name: null, path: path.join(results[6].root, m) })), ...results[7].mods].map((m) => [m.path, m]));
  const skipped = [];
  if (rGithub.skipped) skipped.push('GitHub account, add --github');
  if (opts.offline) skipped.push('live OSV.dev lookup, offline');
  const links = new Set(results.flatMap((r) => r.unread ?? []).map((u) => u.path ?? u.rel)).size;
  if (links > 0) skipped.push(`${links} link${links === 1 ? '' : 's'} or path${links === 1 ? '' : 's'} that could not be followed`);

  const durationMs = Number(process.hrtime.bigint() - start) / 1_000_000;
  const notChecked = [...unclear, ...results.flatMap((r) => r.notChecked ?? [])];
  const reportArgs = { iocs, findings: allFindings, notChecked, mods: [...mods.values()], scanned, errors: allErrors, skipped, durationMs, iocSource, iocAgeMs };

  if (opts.json) process.stdout.write(renderJson(reportArgs) + '\n');
  else process.stdout.write(renderTerminal(reportArgs));

  if (opts.report) {
    try {
      await writeFile(opts.report, renderMarkdown(reportArgs), 'utf8');
      if (!opts.json) process.stdout.write(pc.dim(`Markdown report written: ${opts.report}\n\n`));
    } catch (err) {
      process.stderr.write(pc.red(`patient-zero: failed to write report: ${printable(err.message)}\n`));
    }
  }

  if (opts.sarif) {
    try {
      await writeFile(opts.sarif, JSON.stringify(renderSarif(reportArgs), null, 2) + '\n', 'utf8');
      if (!opts.json) process.stdout.write(pc.dim(`SARIF report written: ${opts.sarif}\n\n`));
    } catch (err) {
      process.stderr.write(pc.red(`patient-zero: failed to write SARIF: ${printable(err.message)}\n`));
    }
  }

  if (allFindings.some((f) => severityRank(f.indicator.severity) <= severityRank('medium'))) process.exit(EXIT_FINDING);
  process.exit(allErrors.length > 0 ? EXIT_ERROR : EXIT_CLEAN);
}

// ---------- install (new v0.2) ----------

async function runInstall(pkgs, opts) {
  try {
    await runInstallImpl(pkgs, opts);
  } catch (err) {
    process.stderr.write(pc.red(`patient-zero install: fatal: ${printable(err.message)}\n`));
    if (opts.debug) process.stderr.write(err.stack + '\n');
    process.exit(EXIT_ERROR);
  }
}

async function runInstallImpl(pkgs, opts) {
  const useSpinners = !opts.json && process.stdout.isTTY;
  const spinner = useSpinners ? ora({ text: 'Loading IoC database…', color: 'cyan' }).start() : null;

  const { iocs, source: iocSource } = await loadIocs({ offline: Boolean(opts.offline) });
  spinner?.succeed(`IoC database loaded (${iocSource}, ${iocs.attack_family_count} families · ${iocs.indicator_count} indicators)`);

  const resolveSpinner = useSpinners ? ora({ text: `Resolving install tree for ${pkgs.join(', ')}…`, color: 'cyan' }).start() : null;

  const result = await runInterceptor({
    pkgs,
    iocs,
    pm: opts.pm,
    osv: !opts.offline,
    allowRegistries: opts.allowRegistry,
    onProgress: (event, data) => {
      if (event === 'detect') resolveSpinner && (resolveSpinner.text = `Resolving install (${data.pm})…`);
      if (event === 'repositories' && !opts.json) {
        for (const r of data.checked) process.stdout.write(`\n${pc.bold(clean(r.source))}: no known threats in its install scripts or agent files. The rest of its code was not reviewed.\n${describe(r.capabilities).map((l) => `  ${l}`).join('\n')}\n\n`);
      }
      if (event === 'resolved') resolveSpinner?.succeed(`Resolved ${data.count} packages`);
      if (event === 'scanned' && data.findings === 0) {
        // On stderr, so that a script that reads the package manager's output is not disturbed.
        for (const what of data.notChecked) process.stderr.write(pc.yellow(`Not checked: ${printable(what)}\n`));
        if (useSpinners) process.stdout.write(pc.green(`✅  No known IoCs in proposed install. Passing through.\n\n`));
      }
    },
  });

  result.findings = result.findings.map((f) => withFamilyRemediation(f, iocs));
  if (result.error) {
    resolveSpinner?.fail(result.error);
    process.stderr.write(pc.red(`patient-zero install: ${result.error.split('\n').map(printable).join('\n')}\n`));
    if (opts.debug) process.stderr.write(`hint: try running the dry-run manually:\n  npm install --package-lock-only --dry-run --json ${pkgs.join(' ')}\n`);
    process.exit(EXIT_ERROR);
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify({
      mode: 'install-interceptor',
      pm: result.pm,
      resolvedCount: result.resolvedCount,
      findings: result.findings.map((f) => ({
        id: f.indicator.id,
        severity: f.indicator.severity,
        attack_family: f.indicator.attack_family,
        name: f.artifact.name,
        version: f.artifact.version,
        description: f.indicator.description,
        remediation: f.indicator.remediation,
      })),
      not_checked: result.notChecked,
      passedThrough: result.passedThrough,
      exitCode: result.exitCode,
    }, null, 2) + '\n');
  } else if (result.findings.length > 0) {
    process.stdout.write('\n');
    process.stdout.write(pc.bgRed(pc.white(pc.bold(`  ❌  patient-zero blocked the install  `))) + '\n\n');
    process.stdout.write(pc.red(`Found ${result.findings.length} indicator${result.findings.length === 1 ? '' : 's'} of compromise in the proposed install tree.\n`));
    process.stdout.write(pc.red(`Postinstall scripts have NOT run.\n\n`));
    for (const f of result.findings) {
      process.stdout.write(`  ${pc.bold(f.indicator.severity.toUpperCase())} · ${f.indicator.id}\n`);
      process.stdout.write(`     ${f.artifact.name}@${f.artifact.version}\n`);
      process.stdout.write(`     ${pc.dim(f.indicator.description)}\n`);
      if (f.indicator.remediation?.what_to_do?.length) {
        process.stdout.write(`     ${pc.bold('What to do:')}\n`);
        for (const step of f.indicator.remediation.what_to_do) process.stdout.write(`       • ${step}\n`);
      }
      process.stdout.write('\n');
    }
    process.stdout.write(pc.dim(`To force install anyway (NOT recommended): use the underlying package manager directly.\n\n`));
  }

  process.exit(result.exitCode);
}

/** Campaign packages share one set of steps, kept on the attack family. */
function withFamilyRemediation(finding, iocs) {
  if (finding.indicator.remediation) return finding;
  const remediation = iocs.attack_families?.[finding.indicator.attack_family]?.remediation;
  return remediation ? { ...finding, indicator: { ...finding.indicator, remediation } } : finding;
}

// ---------- check ----------

/** Lockfiles in here are examples for a test. The install of the project does not read them. */
const TEST_FOLDERS = /(?:^|[\\/])(?:tests?|specs?|__tests__|testdata|(?:__)?fixtures?(?:__)?)[\\/]/i;

async function runCheck(source, opts) {
  let fetched;
  let code = EXIT_ERROR;
  try {
    const start = Date.now();
    const { iocs, source: iocSource, ageMs: iocAgeMs } = await loadIocs({ offline: Boolean(opts.offline) });
    const parsed = await typedSource(source);
    const [age] = await Promise.all([
      opts.offline || parsed.type === 'local' ? null : sourceAge(parsed),
      fetchSource(parsed).then((f) => (fetched = f)),
    ]);
    const [result, locks] = await Promise.all([
      judgeFolder(iocs, fetched.dir, { strict: true, installScripts: true, online: !opts.offline }),
      scanLockfiles(iocs, { root: fetched.dir, depth: 12, osv: !opts.offline, aside: TEST_FOLDERS }),
    ]);
    if (result.scanned.skills_found + result.scanned.agent_parts_found + locks.scanned.lockfiles_found === 0) throw new Error(`found nothing in ${source} that an AI agent would read or run, and no lockfile`);
    result.errors.push(...result.doubts, ...locks.errors.map((e) => e.replaceAll(path.resolve(fetched.dir) + path.sep, '')));
    const ai = await secondOpinion(result.texts, opts);
    // Report paths inside the source, not the temporary download folder.
    const inside = ({ path: full, config, ...artifact }) => ({ ...artifact, ...(config ? { config: path.relative(result.root, config) } : { path: path.relative(result.root, full) || artifact.file }) });
    const findings = [...result.findings.map((f) => ({ ...f, artifact: inside(f.artifact) })), ...locks.findings.map((f) => withFamilyRemediation(f, iocs)), ...(ai?.findings ?? [])];
    const report = { iocs, source: shownAddress(parsed) ?? result.root, findings, scanned: { ...result.scanned, ...locks.scanned }, errors: result.errors, notChecked: [...result.notChecked, ...locks.notChecked], capabilities: result.capabilities, sourceAge: age, ai, skipped: [], durationMs: Date.now() - start, iocSource, iocAgeMs };
    if (opts.json) {
      process.stdout.write(renderJson(report) + '\n');
    } else {
      process.stdout.write(renderTerminal(report));
      if (fetched.revision) process.stdout.write(pc.dim(`Checked commit ${fetched.revision}. Later commits are not covered.\n\n`));
    }
    if (findings.some((f) => severityRank(f.indicator.severity) <= severityRank('medium'))) code = EXIT_FINDING;
    else code = result.errors.length > 0 ? EXIT_ERROR : EXIT_CLEAN;
  } catch (err) {
    process.stderr.write(pc.red(`patient-zero check: ${printable(err.message)}\n`));
  } finally {
    await fetched?.cleanup();
  }
  process.exitCode = code;
}

/** Only when asked for: it sends file contents to a model. */
function wantsAi(opts) {
  return Boolean(opts.ai || opts.aiCommand || opts.aiModel);
}

async function secondOpinion(texts, opts) {
  if (!wantsAi(opts)) return null;
  const spinner = !opts.json && process.stdout.isTTY ? ora({ text: 'Asking for a second opinion…', color: 'cyan' }).start() : null;
  const ai = await aiReview(texts, { command: opts.aiCommand, model: opts.aiModel });
  spinner?.stop();
  return ai;
}

// ---------- approvals ----------

/** Someone who started this with npx, or out of the plugin, has no `patient-zero` to type. */
function toType(text) {
  return withCommand(text, startedAs(fileURLToPath(import.meta.url)));
}

function print(text) {
  process.stdout.write(toType(text));
}

/** Run a command that changes or shows approvals, with one place for errors. */
function approvalCommand(fn) {
  return async (...args) => {
    try {
      findClaudeDir();
      await fn(...args);
    } catch (err) {
      process.stderr.write(pc.red(toType(`patient-zero: ${printable(err.message)}\n`)));
      process.exitCode = EXIT_ERROR;
    }
  };
}

async function runApprove(name, opts) {
  if (Boolean(name) === Boolean(opts.installed)) throw new Error('name what you want to approve, or use --installed for everything that is already here');
  if (opts.installed && wantsAi(opts)) throw new Error('--ai is for one name at a time, and not for --installed');
  if (opts.installed) return runApproveInstalled(opts);
  const { iocs } = await loadIocs({ offline: Boolean(opts.offline) });
  const count = await approve(name, iocs, { home: realHome(), cwd: process.cwd(), codexHome: codexHome(), print, review: (texts) => secondOpinion(texts, opts), online: !opts.offline });
  print(count > 0 ? pc.green('✅  Approved. You will be asked again if it changes.\n') : 'Nothing was approved.\n');
}

/** What install-guard does on the first day, for someone who has the guard as a plugin. */
async function runApproveInstalled(opts) {
  needPerson('approving');
  const home = realHome();
  const { iocs } = await loadIocs({ offline: Boolean(opts.offline) });
  await settleSeals(home, false);
  const found = await approveWhatIsThere(iocs, { home, cwd: process.cwd(), again: true, online: !opts.offline, all: true });
  if (found === 0) print('There is nothing of your own that you have not approved yet. What belongs to a project is not included: you are asked about it there.\n');
}

async function runRevoke(name) {
  const count = await revoke(name, { home: realHome(), cwd: process.cwd(), codexHome: codexHome() });
  print(count > 0 ? pc.green(`✅  Approval removed for ${shown(name)}. You will be asked the next time it is used.\n`) : `There was no saved approval for ${shown(name)}, so none was taken back. What you allowed to be installed in the last day has been forgotten. To see what is approved: patient-zero approvals\n`);
}

async function runApprovals() {
  const { approved, trusted, unsealed, unsealedTrust } = await loadApprovals(realHome());
  const rows = Object.entries(approved).map(([key, v]) => `  ${key.split(':')[0].padEnd(8)}${clean(v.name).padEnd(32)}${String(v.at).slice(0, 10)}${stillCounts(v) ? '' : '  expired'}`);
  print(`${rows.length > 0 ? `Approved\n${rows.sort().join('\n')}` : 'Nothing approved yet.'}\n\nTrusted: ${trusted.map(shown).join(', ') || 'nobody'}\n`);
  const others = [...Object.values(unsealed).map((v) => String(v.name)), ...unsealedTrust.map((t) => `trust in ${t}`)];
  if (others.length > 0) print(pc.yellow(`\nAlso in the file, but not written by patient-zero, so it does not count:\n  ${others.map(shown).join(', ')}\nTo keep or remove them, run "patient-zero install-guard" again, with the options you used before.\n`));
}

function runTrust(on) {
  return async (what) => {
    if (on) needPerson('trusting someone');
    const { value, kind, changed } = await setTrust(what, on, { home: realHome(), cwd: process.cwd(), codexHome: codexHome() });
    if (!on && !changed) return print(`The ${kind} ${shown(value)} was not trusted, so nothing changed. To see who is: patient-zero approvals\n`);
    print(pc.green(`✅  The ${kind} ${value} is ${on ? 'trusted: still checked for threats, but you will not be asked about it' : 'no longer trusted'}\n`));
  };
}

// ---------- guard ----------

/** Where Codex keeps its settings, when that is not ~/.codex. It belongs to this account, not to another `home` that it is not in. */
function codexHome(home) {
  const dir = process.env.CODEX_HOME && path.resolve(process.env.CODEX_HOME);
  return dir && (!home || within(path.resolve(home), dir)) ? dir : undefined;
}

/** What to run before patient-zero is gone. The options and the variable say which file the guard is in. */
function howToRemove({ agent, managed, project }, variable) {
  const place = project ? ' in this folder' : variable && !managed ? ` in a terminal where ${variable} is set` : '';
  return pc.dim(`Before you uninstall patient-zero, run${place}: patient-zero install-guard${agent === 'codex' ? ' --agent codex' : ''}${managed ? ' --managed' : ''}${project ? ' --project' : ''} --remove\n`);
}

async function runInstallGuard(opts) {
  const where = { project: opts.project, managed: opts.managed, ...(opts.home ? { home: opts.home } : {}) };
  const home = opts.home ?? realHome();
  try {
    if (!['claude', 'codex'].includes(opts.agent)) throw new Error(`unknown agent "${opts.agent}". Use claude or codex.`);
    let own = claudeDirFrom();
    // A home folder made up for a test must not lead to somebody's real settings.
    if (opts.home && own && !within(path.resolve(opts.home), own)) own = null;
    // The settings are found through HOME and the approvals through the account, and those can differ.
    for (const h of [home, opts.home ?? homedir()]) useClaudeDir(h, own);
    if (opts.remove) {
      needPerson('removing the guard');
      if (opts.agent === 'codex') return await runRemoveCodexGuard({ ...where, codexHome: codexHome(opts.home) });
      rememberRemoval(home);
      const { removed, path: file } = await removeGuard(where);
      print(removed ? pc.green(`✅  Guard removed from ${file}\n`) : pc.dim(`No guard found in ${file}\n`));
      return;
    }
    // Found out now, not by every question saying there is no opinion.
    if (opts.aiModel !== undefined && !isModelName(opts.aiModel)) throw new Error(`"${opts.aiModel}" is not a model name`);
    if (opts.aiCommand !== undefined && !opts.aiCommand.trim()) throw new Error('--ai-command needs a command');
    if (opts.agent === 'codex') return await runInstallCodexGuard({ ...where, codexHome: codexHome(opts.home) }, home, opts);
    const version = await installedVersion('claude');
    if (version && semver.lt(version, MIN_CLAUDE_CODE)) {
      print(pc.yellow(`⚠️  You have Claude Code ${version}. Some checks need ${MIN_CLAUDE_CODE} or later. Run "claude update".\n`));
    }
    // Put where the guard looks, so that its first question does not have to wait for it.
    const { iocs } = await loadIocs({ cacheDir: path.join(home, '.patient-zero/cache') });
    await sealFirst(home, where);
    const { action, path: file } = await installGuard({ ...where, guardPath: path.join(HERE, 'guard.js') });
    print(pc.green(`✅  Guard ${action} in ${file}\n`));
    if (own) print(`CLAUDE_CONFIG_DIR is set, so this guard looks for your skills, plugins and MCP servers in ${own}. If you also use Claude Code with another folder, run this again in a terminal where that one is set.\n`);
    const config = await setAi(home, wantsAi(opts) ? { command: opts.aiCommand, model: opts.aiCommand ? undefined : opts.aiModel } : null);

    await approveWhatIsThere(iocs, { home, cwd: process.cwd(), again: action === 'updated' });

    print(pc.dim('\nClaude Code now checks skills, plugins and MCP servers before it uses them. Restart open sessions.\n'));
    print(aboutAi(opts, config));
    if (!opts.managed) print(pc.dim('A project can switch off all hooks in its own settings, and a mod can overrule this guard. To prevent both, run "patient-zero install-guard --managed" as administrator.\n'));
    print(howToRemove(opts, own && 'CLAUDE_CONFIG_DIR'));
  } catch (err) {
    const hint = opts.managed && ['EACCES', 'EPERM'].includes(err.code) ? ' Run this from an administrator terminal.' : '';
    process.stderr.write(pc.red(`patient-zero install-guard: ${printable(err.message)}${hint}\n`));
    process.exitCode = EXIT_ERROR;
  }
}

async function runInstallCodexGuard(where, home, opts) {
  const version = await installedVersion('codex');
  if (version && semver.lt(version, MIN_CODEX)) print(pc.yellow(`⚠️  You have Codex ${version}. Before ${MIN_CODEX}, Codex carries on when a check fails. Update it.\n`));
  // Put where the guard looks, so that its first check does not have to wait for it.
  const { iocs } = await loadIocs({ cacheDir: path.join(home, '.patient-zero/cache') });
  await sealFirst(home, where, 'codex');
  const { action, path: file, notes } = await installCodexGuard({ ...where, guardPath: path.join(HERE, 'guard.js') });
  print(pc.green(`✅  Guard ${action} in ${file}\n`));
  for (const note of notes) print(pc.yellow(`\n${note}\n`));
  const missed = where.managed ? notCovered(home, where.codexHome) : null;
  if (missed) print(pc.yellow(missed));

  // What a machine-wide guard does not look at must not be listed as covered.
  await approveWhatIsThere(iocs, { home, cwd: process.cwd(), codexHome: where.managed ? undefined : where.codexHome, agent: 'codex', again: action === 'updated' });

  // One setting for both agents. Leaving out --ai here says nothing about what was chosen for Claude Code.
  if (wantsAi(opts)) print(aboutAi(opts, await setAi(home, { command: opts.aiCommand, model: opts.aiCommand ? undefined : opts.aiModel })));
  else if (opts.ai !== false && (await loadConfig(home)).ai) print('\nAI second opinion: on, as you chose earlier. It is one setting for Claude Code and Codex. Add --no-ai to switch it off.\n');
  else {
    if (opts.ai === false) await setAi(home, null);
    print(aboutAi(opts));
  }
  if (!where.managed) print(pc.bold('\nOne more step: open Codex, type /hooks, and trust the patient-zero hooks. Codex skips them until you do.\n'));
  else print(`\nCodex trusts this file without a review. To stop projects from switching hooks off, also put this in ${path.join(path.dirname(file), 'requirements.toml')}:\n  [features]\n  hooks = true\n`);
  print(pc.dim('\nCodex support is experimental. It has only been tested with Codex 0.180.0 on Windows.\n'));
  if (!where.managed) print(pc.dim('A project you trust in Codex can switch hooks off in its own settings.\n'));
  print(howToRemove(opts, where.codexHome && 'CODEX_HOME'));
}

/** See `sealExisting`. Before the hooks, because the new ones expect it. */
async function sealFirst(home, where, agent = 'claude') {
  // These two also find what would stop the installation, before anything is changed.
  assertPermanent(HERE, `patient-zero install-guard${agent === 'codex' ? ' --agent codex' : ''}`);
  const here = await (agent === 'codex' ? hasCodexGuard(where) : hasGuard(where));
  forgetRemoval(home);
  // The approvals are for every guard of this account, so an older one somewhere else counts as well.
  const { home: own } = where;
  const others = [{}, { project: true }, { managed: true }].flatMap((place) => [() => hasGuard({ home: own, ...place }), ...(place.project ? [] : [() => hasCodexGuard({ home: own, codexHome: codexHome(own), ...place })])]);
  const guards = [here, ...(await Promise.all(others.map((look) => look().catch(() => null))))];
  // One from before the seals can also be in another project, or be gone since. It wrote down that it was there.
  await settleSeals(home, !guards.includes('sealed') && (guards.some(Boolean) || (await loadApprovals(home)).guarded.length > 0));
}

async function settleSeals(home, update) {
  const list = (names) => `\n${names.length > 1 ? 'These approvals do' : 'This approval does'} not have the mark of this version. An older copy of patient-zero wrote ${names.length > 1 ? 'them' : 'it'}, or something else did:\n  ${names.map(shown).join(', ')}\n`;
  const inTerminal = process.stdin.isTTY && process.stdout.isTTY;
  const left = await sealExisting(home, { update, confirm: inTerminal ? (names) => askInTerminal(`${list(names)}Keep ${names.length > 1 ? 'them? With no, you are asked again when you use them.' : 'it? With no, you are asked again when you use it.'} [y/N] `) : undefined });
  if (left.length > 0) print(pc.yellow(`${list(left)}${left.length > 1 ? 'They do not count. You are asked when you use them.' : 'It does not count. You are asked when you use it.'}\n`));
}

/** A machine-wide guard is for every account, so it is not told about the folders that this one has moved. */
function notCovered(home, codexHome) {
  const moved = [['CODEX_HOME', '.codex', codexHome], ['CLAUDE_CONFIG_DIR', '.claude', otherClaudeDir(home)]].filter(([, usual, dir]) => dir && path.relative(path.join(home, usual), dir) !== '');
  if (moved.length === 0) return null;
  const areSet = `${moved.map(([name]) => name).join(' and ')} ${moved.length > 1 ? 'are' : 'is'} set`;
  return [
    `\n${areSet}, but a machine-wide guard is for every account. It looks in .codex and .claude in each home folder, and not in ${moved.map(([, , dir]) => dir).join(' or ')}.`,
    `To cover that as well, also run this in your own terminal, where ${areSet}: patient-zero install-guard --agent codex`,
    ...(moved[0][0] === 'CODEX_HOME' ? ['The machine-wide guard still stops the MCP servers that are set up there, because it cannot find them. Approving one by its name counts for one session.'] : []),
    '',
  ].join('\n');
}

async function runRemoveCodexGuard(where) {
  const { removed, moved, path: file } = await removeCodexGuard(where);
  print(removed ? pc.green(`✅  Guard removed from ${file}\n`) : pc.dim(`No guard found in ${file}\n`));
  if (moved) print(pc.yellow('Your other hooks changed position, so Codex will skip them until you trust them again. Type /hooks in Codex.\n'));
}

/** Approve what is installed already, and say what came of it. `agent` is `codex` for that one, and `all` for someone who asked for just this. */
async function approveWhatIsThere(iocs, { all = false, ...options }) {
  const question = all || !options.again ? 'This passes the check' : 'This arrived since you added the guard, and passes the check';
  const listed = (names) => `  ${names.map(shown).join(', ')}\n`;
  const inTerminal = process.stdin.isTTY && process.stdout.isTTY;
  let asked = false;
  const confirm = inTerminal ? (names) => (asked = true) && askInTerminal(`\n${question}:\n${listed(names)}Approve all of it? [y/N] `) : undefined;
  const { passed, waiting, revoked, review, failed } = await approveExisting(iocs, { online: true, ...options, confirm });
  if (passed.length > 0) print(`\nChecked and approved ${asked && !all && options.again ? 'what arrived since' : 'what you already have'}:\n${listed(passed)}`);
  if (waiting.length > 0) print(`\nNot approved yet, although it passes the check:\n${listed(waiting)}${options.agent === 'codex' ? 'Using it is stopped until you approve it. To review one, run' : 'You will be asked when it is used. To review one now, run'} "patient-zero approve <name>".\n`);
  if (revoked.length > 0) print(`\nNot approved, because you took this back:\n${listed(revoked)}To approve one again, run "patient-zero approve <name>".\n`);
  for (const r of review) print(pc.yellow(`\nLeft for you to decide: ${shown(r.name)}\n  ${r.reason}${r.how ? `\n${r.how}` : ''}\n`));
  for (const f of failed) print(pc.red(`\nNot approved: ${shown(f.name)}\n${f.reason}\n`));
  return passed.length + waiting.length + revoked.length + review.length + failed.length;
}

/** Says where file contents go, since that is what the person agrees to. */
function aboutAi(opts, config) {
  if (!wantsAi(opts)) return pc.dim('\nAI second opinion: off. Add --ai to get one with each question. It sends the contents of the files to Anthropic through your own Claude Code login, and counts towards your plan.\n\n');
  return [
    '\nAI second opinion: on.',
    `  Before you are asked about something new or changed, the contents of its files are sent to ${opts.aiCommand ? `this program: ${opts.aiCommand}` : 'Anthropic through your own Claude Code login. This counts towards your plan'}.`,
    '  Files that usually hold secrets, such as .env and private keys, are left out.',
    ...(opts.aiCommand ? ['  It is started in an empty folder, so name any files in the command by their full path.'] : []),
    '  A question can take up to a minute longer. The opinion never decides anything.',
    `  This is saved for your account only, in ${config}`,
    opts.agent === 'codex' ? '  To turn it off, run "patient-zero install-guard --agent codex --no-ai". It is one setting for Claude Code and Codex.\n\n' : '  To turn it off, run "patient-zero install-guard" again without --ai.\n\n',
  ].join('\n');
}

/** The version of an agent on this machine, or null when it cannot be found. */
async function installedVersion(program) {
  try {
    const { stdout } = await execProgram(program, ['--version'], { timeout: 10_000 });
    return semver.coerce(stdout)?.version ?? null;
  } catch {
    return null;
  }
}

function severityRank(s) {
  return { critical: 0, high: 1, medium: 2, low: 3, info: 4 }[s] ?? 99;
}

// ---------- install-hook (new v0.2) ----------

async function runInstallHook(opts) {
  try {
    if (opts.remove) {
      const result = await removeHook({});
      if (opts.json) {
        process.stdout.write(JSON.stringify({ mode: 'install-hook', action: 'remove', ...result }, null, 2) + '\n');
      } else if (result.removed.length === 0) {
        process.stdout.write(pc.dim('No patient-zero hook found to remove.\n'));
      } else {
        process.stdout.write(pc.green('✅  Removed patient-zero hook:\n'));
        for (const p of result.removed) process.stdout.write(`     ${p}\n`);
      }
      process.exit(EXIT_CLEAN);
    }

    const result = await installHook({ system: opts.system, offline: opts.offline });
    if (opts.json) {
      process.stdout.write(JSON.stringify({ mode: 'install-hook', action: 'install', ...result }, null, 2) + '\n');
    } else {
      process.stdout.write(pc.green(`✅  Hook ${result.action}: ${result.path} (${result.system})\n`));
      process.stdout.write(pc.dim(`     Before every commit it runs: ${pc.bold(result.command)}\n`));
      process.stdout.write(pc.dim(`     It checks the lockfiles and agent files of this project. ${opts.offline ? 'It only knows the packages in named attacks. Leave out --offline to look up all of them on OSV.dev' : 'Package names go to OSV.dev. Use --offline to prevent that, which only finds the packages in named attacks'}.\n`));
      process.stdout.write(pc.dim(`     It also stops a commit when it cannot finish, for example without a network. To commit then: ${pc.bold('git commit --no-verify')}\n`));
      process.stdout.write(pc.dim(`     To remove: ${pc.bold('npx patient-zero install-hook --remove')}\n`));
    }
    process.exit(EXIT_CLEAN);
  } catch (err) {
    process.stderr.write(pc.red(`patient-zero install-hook: ${err.message.split('\n').map(printable).join('\n')}\n`));
    process.exit(EXIT_ERROR);
  }
}
