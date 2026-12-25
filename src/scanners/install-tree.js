import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import '../safe-start.js'; // cmd.exe looks in the current folder first unless told otherwise
import { realPath } from '../skill-finder.js';
import { parsePackageLock, parsePnpmLock } from './lockfile-parsers.js';
import { CannotCheck, chosenRegistries, copyProject, LOCKFILES, projectFolders, PUBLIC_REGISTRY, registriesIn } from './project-copy.js';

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
    if (pm === 'npm') {
      // npm's own answer, because the setting can be in four files or the environment, under two names.
      const settings = await projectSettings(start, places[0]);
      project.registries = registriesIn(settings);
      // Below, npm is told to read and write the lockfile. The real install would not.
      if ('package-lock' in settings && !settings['package-lock']) await Promise.all(places.flatMap((dir) => LOCKFILES.npm.map((name) => rm(path.join(dir, name), { force: true }))));
    }
    const lockfiles = () => Promise.all(places.flatMap((dir) => LOCKFILES[pm].map((name) => path.join(dir, name))).map(async (file) => [file, await readFile(file, 'utf8').catch(() => null)]));

    const before = new Map(await lockfiles());
    // With `save=false` in the settings npm would write nothing, and the old lockfile would pass for the answer.
    if (pm === 'npm') await start(['install', '--package-lock-only', '--save', '--lockfile-version=3', '--ignore-scripts', '--no-audit', '--no-fund', ...pkgs], places[0]);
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
    const isInstalled = await installedPackages(pm, project.folders);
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
  if (entry.registry) {
    if (await chosen.serves(entry, project.registries)) return { ...entry, known: 'registry' };
    return isInstalled(entry) ? { ...entry, known: 'installed' } : entry;
  }
  if (entry.git || entry.address) {
    if (isInstalled(entry)) return { ...entry, known: 'installed' };
    // Registries such as JSR keep their files at addresses of a form of their own.
    if (!/^https?:/.test(entry.address ?? '') || chosen.isPublic(entry.address) || !(await chosen.isAllowed(entry.address))) return entry;
    return { ...entry, ...(namesPackage(entry) ? { registry: hostOf(entry.address) } : {}), known: 'registry' };
  }
  // npm asks the registry in the settings for what the lockfile has from the public one, whatever the
  // scope. pnpm does not write down which registry a package is from. Both follow from the settings.
  const from = pm === 'npm' && entry.public ? project.registries.get('') ?? PUBLIC_REGISTRY : await chosen.registryFor(entry.name, project.registries);
  return chosen.isPublic(from) ? entry : { ...entry, registry: hostOf(from), address: from, known: 'registry' };
}

/** Does the address say which package is behind it, in whatever way? */
function namesPackage({ name, version, address }) {
  let where;
  try {
    where = decodeURIComponent(new URL(address).pathname);
  } catch {
    return false;
  }
  return where.includes(`/${name}/`) && Boolean(version) && where.split('/').at(-1).includes(version);
}

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/**
 * Tells whether a package from outside a registry is in node_modules already, with the same contents.
 * Then this install does not bring it in, and refusing would make a project that has one unusable.
 */
async function installedPackages(pm, folders) {
  const found = new Set();
  const key = (e) => JSON.stringify([e.name, e.version, e.git ?? e.address, e.integrity]);
  // npm fetches a package again when anything about it differs, such as the list of its programs. Only the hash of
  // the contents makes sure that it gets the same thing then. A commit is a hash as well.
  // pnpm keeps what is at the same address, and older versions write down no hash for it.
  const isFixed = (e) => pm === 'pnpm' || e.integrity || /[#=][0-9a-f]{40}$/i.test(e.git ?? '');
  for (const dir of folders) {
    const modules = path.join(dir, 'node_modules');
    const list = pm === 'pnpm' ? await parsePnpmLock(path.join(modules, '.pnpm/lock.yaml')).catch(() => []) : await parsePackageLock(path.join(modules, '.package-lock.json')).catch(() => []);
    const outside = list.filter((e) => (e.git || e.address) && isFixed(e));
    const store = pm === 'pnpm' && outside.length > 0 ? await readdir(path.join(modules, '.pnpm')).catch(() => []) : [];
    // The list alone proves nothing: the package manager fetches again what is not there. npm names the folder
    // itself, because it can have another name than the package. pnpm keeps all of them in one place.
    const places = (e) => (pm === 'npm' ? (e.paths ?? []).map((p) => path.join(dir, p)) : [path.join(modules, e.name), ...store.map((name) => path.join(modules, '.pnpm', name, 'node_modules', e.name))]);
    for (const e of outside) if (places(e).some((place) => existsSync(path.join(place, 'package.json')))) found.add(key(e));
  }
  return (entry) => found.has(key(entry));
}

/** The settings that apply in a folder, as the package manager itself sees them. */
async function listSettings(pm, start, dir, env) {
  const { stdout } = await start(['config', 'list', ...(pm === 'npm' ? ['-l'] : []), '--json'], dir, env);
  return JSON.parse(stdout);
}

/** npm refuses to list its settings in a workspace, where those of the folder around it apply. */
async function projectSettings(start, dir) {
  try {
    return await listSettings('npm', start, dir);
  } catch (err) {
    const root = (await start(['prefix'], dir)).stdout.trim();
    if (path.relative(root, dir) === '') throw err;
    return listSettings('npm', start, root);
  }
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
    return await listSettings(pm, start, empty, env);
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
  // Backslashes at the end are doubled, or the last one would take the closing quote with it.
  return { file: [pm, ...args.map((a) => `"${a.replace(/\\+$/, '$&$&')}"`)].join(' '), args: [], options: { shell: true } };
}
