// Programmatic entry point for embedders. The CLI lives in bin/cli.js.

export { loadIocs } from './ioc-loader.js';
export { renderTerminal, renderJson } from './reporter.js';
export { renderMarkdown } from './markdown-reporter.js';
export { scan as scanLockfiles } from './scanners/lockfiles.js';
export { scan as scanMcp } from './scanners/mcp.js';
export { scan as scanLocalFiles } from './scanners/local-files.js';
export { scan as scanProcesses } from './scanners/processes.js';
export { scan as scanGithub } from './scanners/github.js';
export { scan as scanSkills } from './scanners/skills.js';
export { scan as scanHome } from './scanners/home.js';
export { fetchSource } from './skill-source.js';
export { evaluate as evaluateToolCall } from './guard.js';
export { lookupMalicious } from './osv.js';
