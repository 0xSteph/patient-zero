import { spawn } from 'node:child_process';
import { createPackageMatcher } from './package-match.js';
import { osvFindings } from './osv.js';
import { checkTree } from './repo-check.js';
import { fetchSource } from './skill-source.js';
import { githubRepo } from './source-age.js';
import { detectPackageManager, ownNpm, packageManagerCommand, resolveInstallTree } from './scanners/install-tree.js';

/**
 * Cross-reference resolved install tree against IoC package indicators.
 *
 * @param {Array<{name: string, version: string, ecosystem: 'npm'}>} resolved
 * @param {Object} iocs
 * @returns {Array<{indicator: Object, artifact: {name: string, version: string, source: 'install-tree'}}>}
 */
export function matchTreeAgainstIocs(resolved, iocs) {
  const match = createPackageMatcher(iocs);
  return resolved.flatMap((entry) =>
    match(entry).map((indicator) => ({ indicator, artifact: installArtifact(entry) })),
  );
}

/**
 * Packages named by a repository or address instead of a registry name. OSV.dev only knows
 * registry packages, so looking these up by name would check somebody else's code.
 * @returns {{ git: string[], other: string[] }} `git` can be fetched and read; `other` cannot
 */
export function outsideRegistry(pkgs) {
  const git = [];
  const other = [];
  for (const pkg of pkgs) {
    const spec = pkg.replace(/^(?:@[\w.-]+\/)?[\w.-]+@(?=[a-z+]+:|[\w-]+\/)/i, '');
    const short = /^(?:github:)?([\w-][\w.-]*\/[\w.-]+?)(?:\.git)?(?:#([\w./-]+))?$/.exec(spec);
    const gh = githubRepo(spec);
    if (short) git.push(`${short[1]}${short[2] ? `#${short[2]}` : ''}`);
    else if (gh && !/\.t(?:ar\.)?gz\b/.test(spec)) git.push(`${gh.owner}/${gh.repo}${/#([\w./-]+)$/.exec(spec)?.[0] ?? ''}`);
    else if (/^[a-z+]+:/i.test(spec) && !/^npm:/i.test(spec)) other.push(pkg);
  }
  return { git, other };
}

/** Read repositories before a package manager runs anything from them. */
async function checkRepositories(sources, iocs, cwd, fetchSourceFn) {
  const findings = [];
  const checked = [];
  for (const source of sources) {
    const fetched = await fetchSourceFn(source, { cwd });
    try {
      const result = await checkTree(iocs, fetched.dir, { installScripts: true });
      if (result.errors.length > 0) throw new Error(result.errors[0]);
      for (const f of result.findings) findings.push({ indicator: f.indicator, artifact: { name: source, version: f.artifact.file, source: 'repository' } });
      checked.push({ source, capabilities: result.capabilities });
    } finally {
      await fetched.cleanup();
    }
  }
  return { findings, checked };
}

const installArtifact = (entry) => ({ name: entry.name, version: entry.version, source: 'install-tree' });

/**
 * Run the install-interception flow:
 *   1. Detect package manager
 *   2. Resolve the proposed install tree (without running scripts)
 *   3. Match against IoC package indicators
 *   4. If clean: pass through to the real install
 *   5. If finding: refuse, print findings, exit non-zero
 *
 * @param {{
 *   pkgs: string[],
 *   iocs: Object,
 *   cwd?: string,
 *   pm?: 'npm'|'pnpm'|'yarn',
 *   osv?: boolean,
 *   resolveFn?: typeof resolveInstallTree,
 *   passThroughFn?: (pm: string, pkgs: string[], cwd: string) => Promise<{code: number}>,
 *   onProgress?: (event: string, data: Object) => void
 * }} args
 * @returns {Promise<{
 *   pm: string,
 *   resolvedCount: number,
 *   findings: Array,
 *   passedThrough: boolean,
 *   exitCode: number
 * }>}
 */
export async function runInterceptor(args) {
  const cwd = args.cwd ?? process.cwd();
  const pm = args.pm ?? detectPackageManager(cwd);
  const resolveFn = args.resolveFn ?? resolveInstallTree;
  const passThroughFn = args.passThroughFn ?? defaultPassThrough;
  const onProgress = args.onProgress ?? (() => {});

  onProgress('detect', { pm });

  // Before resolving: working out the tree already makes npm download the repository.
  const { git, other } = outsideRegistry(args.pkgs);
  const stop = (error) => ({ pm, resolvedCount: 0, findings: [], passedThrough: false, exitCode: 2, error });
  // cmd.exe, which has to start npm there, would go to C:\Windows instead and npm would install into that.
  if (process.platform === 'win32' && cwd.startsWith('\\\\')) return stop('Windows cannot start npm in a network folder. Give the folder a drive letter (net use) and try again. Nothing was installed.');
  if (other.length > 0) return stop(`${other[0]} is not from the npm registry or a GitHub repository, so it cannot be checked. Nothing was installed.`);
  let repositories = { findings: [], checked: [] };
  try {
    repositories = await checkRepositories(git, args.iocs, cwd, args.fetchSourceFn ?? fetchSource);
  } catch (err) {
    return stop(`could not check the repository: ${err.message}. Nothing was installed.`);
  }
  const serious = repositories.findings.filter((f) => ['critical', 'high', 'medium'].includes(f.indicator.severity));
  if (serious.length > 0) return { pm, resolvedCount: 0, findings: serious, passedThrough: false, exitCode: 1 };
  if (repositories.checked.length > 0) onProgress('repositories', { checked: repositories.checked });

  let resolved;
  try {
    resolved = await resolveFn({ pm, pkgs: args.pkgs, cwd });
  } catch (err) {
    return {
      pm,
      resolvedCount: 0,
      findings: [],
      passedThrough: false,
      exitCode: 2,
      error: `failed to resolve install tree: ${err.message}`,
    };
  }
  onProgress('resolved', { count: resolved.length });

  // A dependency of a dependency can also come straight from a repository.
  const unknown = resolved.find((entry) => entry.git && !git.some((g) => githubRepo(entry.git)?.repo.toLowerCase() === g.split('/')[1].split('#')[0].toLowerCase()));
  if (unknown) return stop(`${unknown.name} comes from ${unknown.git}, not the npm registry, so it cannot be checked. Nothing was installed.`);

  const findings = matchTreeAgainstIocs(resolved, args.iocs);
  if (args.osv) {
    const packages = resolved.map((entry) => ({ ...entry, artifact: installArtifact(entry) }));
    try {
      findings.push(...(await osvFindings(packages, findings, { fetchFn: args.fetchFn })));
    } catch (err) {
      // A blocker that waves installs through when it cannot check them is not a blocker.
      if (findings.length === 0) {
        return {
          pm,
          resolvedCount: resolved.length,
          findings: [],
          passedThrough: false,
          exitCode: 2,
          error: `could not check packages on OSV.dev: ${err.message}. Nothing was installed. Retry, or use --offline to check named campaigns only.`,
        };
      }
    }
  }
  onProgress('scanned', { findings: findings.length });

  if (findings.length > 0) {
    return { pm, resolvedCount: resolved.length, findings, passedThrough: false, exitCode: 1 };
  }

  onProgress('passthrough', {});
  const { code } = await passThroughFn(pm, args.pkgs, cwd);
  return { pm, resolvedCount: resolved.length, findings: [], passedThrough: true, exitCode: code };
}

async function defaultPassThrough(pm, pkgs, cwd) {
  const env = { ...process.env, ...(await ownNpm(pm)) };
  return new Promise((resolve) => {
    const args = pm === 'yarn' ? ['add', ...pkgs] : ['install', ...pkgs];
    const cmd = packageManagerCommand(pm, args);
    const child = spawn(cmd.file, cmd.args, { cwd, env, stdio: 'inherit', ...cmd.options });
    child.on('error', () => resolve({ code: 2 }));
    child.on('close', (code) => resolve({ code: code ?? 1 })); // null = killed by a signal
  });
}
