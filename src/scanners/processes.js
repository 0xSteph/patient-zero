import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { platform } from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);
const INTERPRETERS = /^(?:ba|z|da|k)?sh$|^(?:node|bun|deno|python[\d.]*|osascript)$/;
const LINUX_COMM_MAX = 15; // the kernel truncates process names to this many characters

/**
 * Process scanner. Matches running processes against IoC `process_names`.
 *
 * A daemon that is a shell script shows up as "/bin/bash /path/gh-token-monitor.sh",
 * so this looks at the command line as well as the (possibly truncated) name.
 *
 * @param {Object} iocs
 * @param {{ processList?: () => Promise<Array<string|{comm: string, args: string}>>, platform?: string }} [options]
 */
export async function scan(iocs, options = {}) {
  const plat = options.platform ?? platform();
  const platformKey = plat === 'darwin' || plat === 'win32' ? plat : 'linux';
  const findings = [];

  let processes;
  try {
    const listed = await (options.processList ?? (() => listProcesses(plat)))();
    processes = listed.map((p) => (typeof p === 'string' ? { comm: p, args: '' } : p));
  } catch (err) {
    return { findings, scanned: { processes_checked: 0 }, errors: [`failed to list processes: ${err.message}`] };
  }

  for (const indicator of iocs?.indicators?.process ?? []) {
    const platforms = indicator.platforms ?? ['all'];
    if (!platforms.includes('all') && !platforms.includes(platformKey)) continue;
    const targets = (indicator.process_names ?? []).map((s) => s.toLowerCase());
    for (const proc of processes) {
      if (targets.some((t) => matches(proc, t))) {
        findings.push({ indicator, artifact: { process: proc.args || proc.comm } });
      }
    }
  }

  return { findings, scanned: { processes_checked: processes.length }, errors: [] };
}

function matches({ comm, args }, target) {
  const name = basename(comm);
  if (name === target) return true;
  if (name.length === LINUX_COMM_MAX && target.startsWith(name)) return true;

  // Only the program itself, or the script an interpreter is running. Checking every
  // argument would flag `grep gh-token-monitor` and an editor with the file open.
  const argv = args.trim().split(/\s+/);
  const program = basename(argv[0] ?? '');
  const candidates = [program];
  if (INTERPRETERS.test(program)) candidates.push(basename(argv.slice(1).find((a) => !a.startsWith('-')) ?? ''));
  return candidates.some((c) => c === target || c.replace(/\.(?:sh|js|mjs|cjs|py)$/, '') === target);
}

const basename = (p) => p.replace(/\\/g, '/').split('/').pop().toLowerCase();

async function listProcesses(plat) {
  const opts = { maxBuffer: 32 * 1024 * 1024 };
  if (plat === 'win32') {
    const { stdout } = await execFileAsync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tasklist.exe'), ['/FO', 'CSV', '/NH'], opts);
    return stdout
      .split('\n')
      .map((l) => l.split(',')[0]?.replace(/^"|"$/g, '').trim())
      .filter(Boolean);
  }
  const [comm, args] = await Promise.all(
    ['comm', 'args'].map(async (field) => {
      const { stdout } = await execFileAsync('ps', ['-A', '-ww', '-o', `pid=,${field}=`], opts);
      return new Map([...stdout.matchAll(/^\s*(\d+)\s+(.*)$/gm)].map((m) => [m[1], m[2].trim()]));
    }),
  );
  return [...comm].map(([pid, name]) => ({ comm: name, args: args.get(pid) ?? '' }));
}
