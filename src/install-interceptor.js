import { spawn } from 'node:child_process';
import path from 'node:path';
import { createPackageMatcher } from './package-match.js';
import { osvFindings } from './osv.js';
import { judgeFolder } from './judge.js';
import { fetchSource } from './skill-source.js';
import { githubRepo } from './source-age.js';
import { detectPackageManager, packageManagerCommand, resolveInstallTree } from './scanners/install-tree.js';
import { canAsk, describeSources, isOutside, mismatch } from './scanners/lockfiles.js';
import { CannotCheck } from './scanners/project-copy.js';

/**
 * Cross-reference resolved install tree against IoC package indicators.
 *
 * @param {Array<{name: string, version: string, ecosystem: 'npm'}>} resolved
 * @param {Object} iocs
 * @returns {Array<{indicator: Object, artifact: {name: string, version: string, source: 'install-tree'}}>}
 */
export function matchTreeAgainstIocs(resolved, iocs) {
  const match = createPackageMatcher(iocs);
  return resolved.flatMap((entry) => [
    ...(entry.claimed ? [mismatch(entry, installArtifact(entry))] : []),
    ...match(entry).map((indicator) => ({ indicator, artifact: installArtifact(entry) })),
  ]);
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
    // npm takes anything that looks like a path or an archive from this machine.
    else if ((/^[a-z+]+:/i.test(spec) && !/^npm:/i.test(spec)) || /^(?:\.|~?[\\/])|\.(?:tgz|tar\.gz|tar)$/i.test(spec)) other.push(pkg);
  }
  return { git, other };
}

/** Read repositories before a package manager runs anything from them. */
async function checkRepositories(sources, iocs, cwd, fetchSourceFn, { osv, fetchFn }) {
  const findings = [];
  const checked = [];
  const notChecked = [];
  for (const source of sources) {
    const fetched = await fetchSourceFn(source, { cwd });
    try {
      // Nothing in it was put there by npm yet, so code in its node_modules counts like the rest.
      const result = await judgeFolder(iocs, fetched.dir, { installScripts: true, shipped: true, online: Boolean(osv), fetchFn });
      const [open] = [...result.errors, ...result.doubts];
      if (open) throw new Error(open);
      for (const f of result.findings) findings.push({ indicator: f.indicator, artifact: { name: source, version: f.artifact.file ?? path.basename(f.artifact.config), source: 'repository' } });
      notChecked.push(...result.notChecked);
      checked.push({ source, revision: fetched.revision, capabilities: result.capabilities });
    } finally {
      await fetched.cleanup();
    }
  }
  return { findings, checked, notChecked };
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
 *   allowRegistries?: string[],
 *   resolveFn?: typeof resolveInstallTree,
 *   passThroughFn?: (pm: string, pkgs: string[], cwd: string) => Promise<{code: number}>,
 *   onProgress?: (event: string, data: Object) => void
 * }} args
 * @returns {Promise<{
 *   pm: string,
 *   resolvedCount: number,
 *   findings: Array,
 *   notChecked: string[],
 *   passedThrough: boolean,
 *   exitCode: number
 * }>} `notChecked` says in words which packages were accepted without the lists covering them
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
  const stop = (error, resolvedCount = 0) => ({ pm, resolvedCount, findings: [], notChecked: [], passedThrough: false, exitCode: 2, error });
  // cmd.exe, which has to start npm there, would go to C:\Windows instead and npm would install into that.
  if (process.platform === 'win32' && cwd.startsWith('\\\\')) return stop('Windows cannot start npm in a network folder. Give the folder a drive letter (net use) and try again. Nothing was installed.');
  if (other.length > 0) return stop(`${other[0]} is not from the npm registry or a GitHub repository, so it cannot be checked. Nothing was installed.`);
  let repositories = { findings: [], checked: [], notChecked: [] };
  try {
    repositories = await checkRepositories(git, args.iocs, cwd, args.fetchSourceFn ?? fetchSource, args);
  } catch (err) {
    return stop(`could not check the repository: ${err.message}. Nothing was installed.`);
  }
  const serious = repositories.findings.filter((f) => ['critical', 'high', 'medium'].includes(f.indicator.severity));
  if (serious.length > 0) return { pm, resolvedCount: 0, findings: serious, notChecked: [], passedThrough: false, exitCode: 1 };
  if (repositories.checked.length > 0) onProgress('repositories', { checked: repositories.checked });

  let resolved;
  try {
    resolved = await resolveFn({ pm, pkgs: args.pkgs, cwd, allowRegistries: args.allowRegistries });
  } catch (err) {
    return stop(err instanceof CannotCheck ? `${err.message}. Nothing was installed.` : `failed to resolve install tree: ${err.message}`);
  }
  onProgress('resolved', { count: resolved.length });

  const findings = matchTreeAgainstIocs(resolved, args.iocs);
  // A dependency of a dependency can come from anywhere: a repository, a web address, another registry.
  const wasRead = (entry) => {
    const gh = entry.git ? githubRepo(entry.git.replace(/^github:/, 'https://github.com/')) : null;
    const commit = /[#=]([0-9a-f]{40})$/i.exec(entry.git ?? '')?.[1];
    // The same repository at another commit is other code.
    return gh !== null && repositories.checked.some(({ source, revision }) => source.split('#')[0].toLowerCase() === `${gh.owner}/${gh.repo}`.toLowerCase() && (!commit || !revision || commit === revision));
  };
  const unknown = resolved.find((entry) => (isOutside(entry) || entry.registry) && !entry.known && !wasRead(entry));
  if (unknown && findings.length === 0) return stop(whyUnknown(unknown), resolved.length);

  const notChecked = [
    ...repositories.notChecked,
    ...describeSources(resolved.filter((entry) => entry.known === 'installed')).map((line) => `${line}. Already installed in this project`),
    ...describeSources(resolved.filter((entry) => entry.known === 'registry')),
  ];
  if (args.osv) {
    const packages = resolved.filter(canAsk).map((entry) => ({ ...entry, artifact: installArtifact(entry) }));
    try {
      findings.push(...(await osvFindings(packages, findings, { fetchFn: args.fetchFn })));
    } catch (err) {
      // A blocker that waves installs through when it cannot check them is not a blocker.
      if (findings.length === 0) {
        return stop(`could not check packages on OSV.dev: ${err.message}. Nothing was installed. Retry, or use --offline to check named campaigns only.`, resolved.length);
      }
    }
  }
  onProgress('scanned', { findings: findings.length, notChecked });

  if (findings.length > 0) {
    return { pm, resolvedCount: resolved.length, findings, notChecked, passedThrough: false, exitCode: 1 };
  }

  onProgress('passthrough', {});
  const { code } = await passThroughFn(pm, args.pkgs, cwd);
  return { pm, resolvedCount: resolved.length, findings: [], notChecked, passedThrough: true, exitCode: code };
}

function whyUnknown({ name, git, address, registry }) {
  if (registry) return `${name} comes from ${registry}, which is not the public npm registry and not in your own npm settings. The malware lists do not know what is served there, so nothing was installed. If you trust it, --allow-registry ${registry} accepts it.`;
  return `${name} comes from ${git ?? address}, not the npm registry, so it cannot be checked. Nothing was installed. If you know it and want it anyway, install it with your package manager first. After that it no longer stops this check.`;
}

function defaultPassThrough(pm, pkgs, cwd) {
  return new Promise((resolve) => {
    const args = pm === 'yarn' ? ['add', ...pkgs] : ['install', ...pkgs];
    const cmd = packageManagerCommand(pm, args);
    const child = spawn(cmd.file, cmd.args, { cwd, stdio: 'inherit', ...cmd.options });
    child.on('error', () => resolve({ code: 2 }));
    child.on('close', (code) => resolve({ code: code ?? 1 })); // null = killed by a signal
  });
}
