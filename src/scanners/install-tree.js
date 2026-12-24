import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import '../safe-start.js'; // cmd.exe looks in the current folder first unless told otherwise
import { realPath } from '../skill-finder.js';
import { parsePackageLock, parsePnpmLock } from './lockfile-parsers.js';
import { CannotCheck, chosenRegistries, copyProject, LOCKFILES, projectFolders, PUBLIC_REGISTRY } from './project-copy.js';

const run = promisify(execFile);

/**
 * Detect which package manager to use for an install command.
 * Priority: explicit override > nearest lockfile, up to the root of the repository or workspace > "npm" default.
 *
 * @param {string} cwd
 * @param {{ pm?: 'npm'|'pnpm'|'yarn' }} options
 * @returns {'npm'|'pnpm'|'yarn'}
 */
export function detectPackageManager(cwd, options = {}) {
  if (options.pm) return options.pm;
  const has = (name, dir) => existsSync(path.join(dir, name));
  const folders = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    // A stray lockfile in the home folder says nothing about the projects below it.
    if (folders.length > 0 && dir === homedir()) break;
    folders.push(dir);
    if (has('.git', dir) || dir === path.dirname(dir)) break;
  }
  for (const dir of new Set([...folders, ...projectFolders(cwd)])) {
    if (has('pnpm-lock.yaml', dir) || has('pnpm-workspace.yaml', dir)) return 'pnpm';
    if (has('yarn.lock', dir)) return 'yarn';
    if (LOCKFILES.npm.some((name) => has(name, dir))) return 'npm';
  }
  return 'npm';
}

/**
 * Resolve the dependency tree for a proposed install without running scripts.
 *
 * Strategy: copy everything in the project that decides what an install brings in (manifests,
 * workspaces, lockfile, registry settings) to a temp directory, run a real
 * `--package-lock-only --ignore-scripts` install there, then parse the resulting lockfile. This
 * gives the full transitive tree the proposed install would produce, without touching the user's
 * node_modules and without ever executing postinstall scripts.
 *
 * @param {{ pm: 'npm'|'pnpm'|'yarn', pkgs: string[], cwd: string, allowRegistries?: string[], execFn?: typeof run }} args
 * @returns {Promise<Array<{ name: string, version: string, ecosystem: 'npm', git?: string, address?: string, registry?: string, known?: 'installed'|'registry' }>>}
 *   Entries as in lockfile-parsers.js. For one that is not from the public registry, `known` says why
 *   it is acceptable: it is in the project's node_modules already, or the person chose its registry.
 */
export async function resolveInstallTree({ pm, pkgs, cwd, allowRegistries = [], execFn = run }) {
  if (pm === 'yarn') {
    throw new CannotCheck('patient-zero can check an install for npm and pnpm, not for yarn. You can run `yarn add --mode=skip-build ...` (or `yarn add --ignore-scripts ...` with Yarn 1), which runs no install scripts, then `patient-zero` to check what it added');
  }
  if (pm !== 'npm' && pm !== 'pnpm') throw new CannotCheck(`unsupported package manager: ${pm}`);

  const start = (args, dir, env) => {
    const cmd = packageManagerCommand(pm, args);
    return execFn(cmd.file, cmd.args, { cwd: dir, maxBuffer: 32 * 1024 * 1024, ...cmd.options, ...(env ? { env } : {}) });
  };
  // The real path, because npm finds no workspaces below a link, and the temp folder of macOS is one.
  const temp = await realPath(await mkdtemp(path.join(tmpdir(), 'p0-resolve-')));
  try {
    const chosen = chosenRegistries({ allowed: allowRegistries, listSettings: () => ownSettings(pm, start, cwd) });
    const project = await copyProject(temp, { pm, cwd, pkgs, chosen });
    const places = project.folders.map((dir) => project.copyOf(dir));
    const lockfiles = () => Promise.all(places.flatMap((dir) => LOCKFILES[pm].map((name) => path.join(dir, name))).map(async (file) => [file, await readFile(file, 'utf8').catch(() => null)]));

    const before = new Map(await lockfiles());
    if (pm === 'npm') await start(['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', ...pkgs], places[0]);
    else await start(['add', '--lockfile-only', '--ignore-scripts', '--reporter=silent', ...pkgs], places[0]);

    // The one that was written is the one that counts. Nothing is written when it is all there already.
    const after = (await lockfiles()).filter(([, text]) => text !== null);
    const written = after.filter(([file, text]) => before.get(file) !== text);
    const answer = written.length > 0 ? written : after;
    checkAnswered(pm, pkgs, answer.map(([, text]) => text).join('\n'));
    const entries = [];
    for (const [file, text] of answer) {
      if (pm === 'npm') checkLinks(JSON.parse(text), path.dirname(file));
      entries.push(...(await (pm === 'npm' ? parsePackageLock : parsePnpmLock)(file)));
    }
    const isInstalled = await installedPackages(project.folders);
    return await Promise.all(entries.map((entry) => withOrigin(entry, { pm, project, chosen, isInstalled })));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

/** A package manager can also do nothing and call that a success. */
function checkAnswered(pm, pkgs, text) {
  for (const pkg of pkgs) {
    const name = /^((?:@[\w.-]+\/)?[\w-][\w.-]*)(?:@|$)/.exec(pkg)?.[1];
    if (name && !text.includes(pm === 'npm' ? `node_modules/${name}"` : name)) throw new CannotCheck(`${pm} did not tell what installing ${name} brings in`);
  }
}

/** npm says nothing about a linked folder it cannot find, and then leaves out what that one needs. */
function checkLinks({ packages = {} }, dir) {
  for (const [name, entry] of Object.entries(packages)) {
    if (entry?.link && !existsSync(path.join(dir, String(entry.resolved), 'package.json'))) throw new CannotCheck(`This project links ${name.replace(/^.*node_modules\//, '')} to the folder ${entry.resolved}, which the check could not read, so it would miss what that one needs`);
  }
}

async function withOrigin(entry, { pm, project, chosen, isInstalled }) {
  const refusedScope = [...project.refused.keys()].find((scope) => entry.name.startsWith(`${scope}/`));
  if (refusedScope) return { ...entry, registry: project.refused.get(refusedScope), address: project.refused.get(refusedScope) };
  if (entry.registry || entry.git || entry.address) {
    if (entry.registry && (await chosen.serves(entry, project.registries))) return { ...entry, known: 'registry' };
    return isInstalled(entry) ? { ...entry, known: 'installed' } : entry;
  }
  // pnpm does not write down which registry a package is from, so work it out from the settings.
  const from = pm === 'pnpm' ? await chosen.registryFor(entry.name, project.registries) : PUBLIC_REGISTRY;
  return chosen.isPublic(from) ? entry : { ...entry, registry: hostOf(from), address: from, known: 'registry' };
}

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/**
 * Tells whether a package from outside a registry is in node_modules already, at the same address.
 * Then this install does not bring it in, and refusing would make a project that has one unusable.
 */
async function installedPackages(folders) {
  const found = new Set();
  const key = (e) => JSON.stringify([e.name, e.version, e.git ?? e.address]);
  for (const dir of folders) {
    const modules = path.join(dir, 'node_modules');
    for (const [file, parse] of [['.package-lock.json', parsePackageLock], ['.pnpm/lock.yaml', parsePnpmLock]]) {
      const entries = await parse(path.join(modules, file)).catch(() => []);
      // The list alone proves nothing: the package manager fetches again what is not there.
      for (const e of entries) if (existsSync(path.join(modules, e.name, 'package.json'))) found.add(key(e));
    }
  }
  return (entry) => found.has(key(entry));
}

/** The settings of the person, from outside any project. */
async function ownSettings(pm, start, cwd) {
  const env = { ...process.env };
  // npx passes the registry of the project it runs in on to us as if the person had set it.
  const name = Object.keys(env).find((k) => /^npm_config_registry$/i.test(k));
  if (name && env.npm_command) {
    for (const dir of projectFolders(cwd)) {
      const text = await readFile(path.join(dir, '.npmrc'), 'utf8').catch(() => '');
      if (text.includes(env[name]?.replace(/\/$/, ''))) delete env[name];
    }
  }
  const empty = await mkdtemp(path.join(tmpdir(), 'p0-settings-'));
  try {
    const { stdout } = await start(['config', 'list', ...(pm === 'npm' ? ['-l'] : []), '--json'], empty, env);
    return JSON.parse(stdout);
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
}

/**
 * npm and pnpm are .cmd shims on Windows, which Node only runs through a shell.
 * Quote each argument and refuse the characters cmd.exe would still interpret.
 */
export function packageManagerCommand(pm, args, plat = process.platform) {
  if (plat !== 'win32') return { file: pm, args, options: {} };
  const bad = args.find((a) => /["%\r\n]/.test(a));
  if (bad !== undefined) throw new Error(`unsupported character in argument: ${bad}`);
  // As one line, because Node warns the person about a list of arguments together with a shell.
  return { file: [pm, ...args.map((a) => `"${a}"`)].join(' '), args: [], options: { shell: true } };
}
