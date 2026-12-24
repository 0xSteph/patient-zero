#!/usr/bin/env node
import '../src/safe-start.js';
import { runGuard } from '../src/guard-run.js';

await runGuard(process.argv.slice(2));
