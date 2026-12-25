import { rmSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const ALL = { recursive: true, force: true };
const inUse = new Set();

function removeAll() {
  for (const dir of inUse) {
    try {
      rmSync(dir, ALL);
    } catch {
      // another program is still using it
    }
  }
}

/**
 * A folder for files that are only looked at. When the program stops in the middle of that, as the guard does when
 * it runs out of time, the folder goes with it.
 * @returns {Promise<{ tmp: string, remove: () => Promise<void> }>} `tmp` is a real path. That a folder cannot be
 *   removed says nothing about what was in it, so `remove` never fails
 */
export async function temporaryFolder(prefix) {
  const tmp = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  if (inUse.size === 0) process.once('exit', removeAll);
  inUse.add(tmp);
  const remove = async () => {
    // An antivirus program can hold a new file for a moment. With `maxRetries`, rm waits again for every folder above it.
    for (let wait = 100; !(await rm(tmp, ALL).then(() => true, () => false)); wait *= 2) {
      if (wait > 1000) return;
      await sleep(wait);
    }
    inUse.delete(tmp);
    if (inUse.size === 0) process.off('exit', removeAll);
  };
  return { tmp, remove };
}
