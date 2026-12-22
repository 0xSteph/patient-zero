import { spawn } from 'node:child_process';
import { createPackageMatcher } from './package-match.js';
import { osvFindings } from './osv.js';
import { detectPackageManager, packageManagerCommand, resolveInstallTree } from './scanners/install-tree.js';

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

function defaultPassThrough(pm, pkgs, cwd) {
  return new Promise((resolve) => {
    const args = pm === 'yarn' ? ['add', ...pkgs] : ['install', ...pkgs];
    const cmd = packageManagerCommand(pm, args);
    const child = spawn(cmd.file, cmd.args, { cwd, stdio: 'inherit', ...cmd.options });
    child.on('error', () => resolve({ code: 2 }));
    child.on('close', (code) => resolve({ code: code ?? 1 })); // null = killed by a signal
  });
}
