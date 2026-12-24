#!/usr/bin/env node
import { runGuard } from '../src/guard-run.js';

await runGuard(process.argv.slice(2));
