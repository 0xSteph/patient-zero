#!/usr/bin/env node
/** The quick tests, for while you are working: everything except what starts npm many times (test/install-*). */
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

const files = readdirSync('test').filter((f) => f.endsWith('.test.js') && !f.startsWith('install-')).map((f) => `test/${f}`);
process.exitCode = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], { stdio: 'inherit' }).status ?? 1;
