import { createHash } from 'node:crypto';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { RULES, describeMatch } from '../skill-rules.js';

const CODE = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|ps1|psm1|bat|cmd|vbs|rb|pl|php|lua|json)$/i;
const TEXT = /\.(?:md|mdx|mdc|txt)$/i;
const AGENT_FILES = new Set(['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md', 'GEMINI.md', '.cursorrules', '.windsurfrules', '.clinerules']);
const COMPILED = /\.(?:py[co]|exe|dll|so|dylib|node|wasm|class|jar|zip|gz|tgz|7z|rar|docx|xlsx|pptx|pdf)$/i;
const SKIP_DIRS = new Set(['.git', '.svn', '.hg', '.venv', 'venv', '__pycache__', '.tox', '.next', '.nuxt', '.turbo']);
const MAX_FILES = 20_000;
const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_HASH_BYTES = 64 * 1024 * 1024;

/**
 * Scan installed AI agent skills. Reads files; never runs them.
 *
 * @param {Object} iocs
 * @param {{ root?: string, home?: string|null, depth?: number, strict?: boolean }} [options]
 *   `home: null` limits the scan to `root`. `strict` is for a skill that has not been
 *   installed yet, where a shipped node_modules cannot be the result of a local npm install.
 *   `visit` is called with every file read, as { full, rel, sha256, text, code }. `text` is null
 *   for files whose contents could not be read, such as archives and compiled code.
 */
export async function scan(iocs, options = {}) {
  const home = options.home === undefined ? homedir() : options.home;
  const errors = [];
  const dirs = new Set();
  const agentFiles = new Set();
  const depth = options.depth ?? 5;
  if (home) for (const dir of await userSkillRoots(home)) await discover(dir, /[\\/]plugins[\\/][^\\/]+$/.test(dir) ? 8 : 4, dirs, null, errors);
  if (options.root) await discover(path.resolve(options.root), depth, dirs, agentFiles, errors);

  const matcher = compile(iocs, options.strict, options.visit);
  const findings = [];
  let filesChecked = 0;
  for (const dir of [...dirs].sort()) {
    const result = await scanSkillDir(dir, matcher, dirs);
    findings.push(...result.findings);
    errors.push(...result.errors);
    filesChecked += result.files;
  }
  for (const file of agentFiles) {
    if ([...dirs].some((d) => file.startsWith(d + path.sep))) continue; // already covered
    const result = await scanFile(file, path.basename(file), matcher, { name: path.basename(file), text: true });
    findings.push(...result.findings);
    errors.push(...result.errors);
    filesChecked += 1;
  }
  return { findings, scanned: { skills_found: dirs.size, skill_files_checked: filesChecked, agent_files_found: agentFiles.size }, errors, dirs: [...dirs] };
}

/** Scan single files that belong to a repo or plugin but not to a skill: commands, agents, hook scripts. */
export async function scanFiles(iocs, root, rels, { strict, visit } = {}) {
  const matcher = compile(iocs, strict, visit);
  const results = [];
  for (const rel of rels) results.push(await scanFile(path.join(root, rel), rel, matcher, { name: rel, text: TEXT.test(rel) }));
  return { findings: results.flatMap((r) => r.findings), errors: results.flatMap((r) => r.errors) };
}

/** Scan exactly one skill directory. */
export async function scanOne(iocs, dir, { strict } = {}) {
  const { findings, errors, files } = await scanSkillDir(await realpath(dir), compile(iocs, strict));
  return { findings, errors, scanned: { skills_found: 1, skill_files_checked: files } };
}

/**
 * Agents keep user-level skills in ~/.<agent>/skills or ~/.<agent>/<sub>/skills, and there
 * are dozens of agents, so look for the shape instead of keeping a list of names.
 */
async function userSkillRoots(home) {
  // The marketplaces folder is a catalogue of plugins that are available, not installed.
  const roots = (await listDirs(path.join(home, '.claude/plugins'))).filter((d) => d !== 'marketplaces').map((d) => path.join(home, '.claude/plugins', d));
  for (const entry of await listDirs(home)) {
    if (!entry.startsWith('.') || entry === '.git') continue;
    roots.push(path.join(home, entry, 'skills'));
    const nested = entry === '.config' || entry === '.codeium' || entry === '.gemini' || entry === '.snowflake';
    if (nested) for (const sub of await listDirs(path.join(home, entry))) roots.push(path.join(home, entry, sub, 'skills'));
  }
  return roots;
}

async function listDirs(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => e.name);
}

/** Find directories holding a SKILL.md. Installers symlink skills between agents, so follow links once. */
async function discover(start, depth, dirs, agentFiles, errors) {
  const seen = new Set();
  async function walk(dir, level) {
    let real;
    let entries;
    try {
      real = await realpath(dir);
      if (seen.has(real)) return;
      seen.add(real);
      entries = await readdir(real, { withFileTypes: true });
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') errors.push(`could not read ${dir}: ${err.message}`);
      return;
    }
    if (entries.some((e) => e.name.toLowerCase() === 'skill.md')) {
      dirs.add(real);
      if (!agentFiles) return;
    }
    for (const e of entries) {
      if (agentFiles && AGENT_FILES.has(e.name) && e.isFile()) agentFiles.add(path.join(real, e.name));
      if (level >= depth || SKIP_DIRS.has(e.name) || e.name === 'node_modules') continue;
      // Links are only followed inside a skills folder, so a project link cannot lead the scan elsewhere.
      if (e.isDirectory() || (e.isSymbolicLink() && path.basename(real) === 'skills')) await walk(path.join(real, e.name), level + 1);
    }
  }
  await walk(start, 0);
}

function compile(iocs, strict, visit) {
  const hashes = new Map();
  const known = [];
  const rules = [];
  for (const indicator of iocs?.indicators?.skill ?? []) {
    for (const h of indicator.sha256 ?? []) hashes.set(h.toLowerCase(), indicator);
    if (indicator.strings?.length || indicator.instruction_patterns?.length) {
      known.push({
        indicator,
        strings: (indicator.strings ?? []).map((s) => s.toLowerCase()),
        patterns: (indicator.instruction_patterns ?? []).map((p) => new RegExp(p)),
      });
    }
    const rule = RULES[indicator.rule];
    if (rule) {
      const raise = strict && indicator.rule === 'bundled-deps';
      rules.push({ name: indicator.rule, rule, indicator: raise ? { ...indicator, severity: 'medium' } : indicator });
    }
  }
  return { hashes, known, rules, visit };
}

async function scanSkillDir(dir, matcher, others = new Set()) {
  const name = path.basename(dir);
  const findings = [];
  const errors = [];
  let files = 0;
  const once = new Set();

  const queue = [dir];
  while (queue.length > 0) {
    const current = queue.pop();
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (err) {
      errors.push(`could not read ${current}: ${err.message}`);
      continue;
    }
    for (const e of entries) {
      const full = path.join(current, e.name);
      if (e.isDirectory()) {
        // A skill nested in another (a repo with SKILL.md at its root) is reported on its own.
        if (e.name !== '.git' && !others.has(full)) queue.push(full);
        continue;
      }
      if (!e.isFile()) continue;
      if (files >= MAX_FILES) {
        errors.push(`skill ${name} has more than ${MAX_FILES} files; it was only partly checked`);
        return { findings, errors, files };
      }
      files += 1;
      const rel = path.relative(dir, full).split(path.sep).join('/');
      const result = await scanFile(full, rel, matcher, { name, once });
      findings.push(...result.findings);
      errors.push(...result.errors);
    }
  }
  return { findings, errors, files };
}

async function scanFile(full, rel, { hashes, known, rules, visit }, { name, once = new Set(), text: forceText = false }) {
  const findings = [];
  const add = (indicator, extra) => findings.push({ indicator, artifact: { skill: name, path: full, file: rel, ...extra } });

  for (const { name: ruleName, rule, indicator } of rules) {
    if (rule.on !== 'layout' || (rule.once && once.has(ruleName)) || !rule.find(rel)) continue;
    once.add(ruleName);
    add(indicator, { line: null, evidence: rel });
  }

  let raw;
  try {
    const { size } = await stat(full);
    const relevant = CODE.test(rel) || TEXT.test(rel) || forceText;
    if (size > MAX_HASH_BYTES || (relevant && size > MAX_TEXT_BYTES)) {
      return { findings, errors: [`${full} is too large to check (${Math.round(size / 1048576)} MB)`] };
    }
    raw = await readFile(full);
  } catch (err) {
    return { findings, errors: [`could not read ${full}: ${err.message}`] };
  }

  const sha256 = createHash('sha256').update(raw).digest('hex');
  const exact = hashes.get(sha256);
  if (exact) add(exact, { line: null, evidence: 'SHA-256 match' });

  const isText = forceText || TEXT.test(rel);
  // Scripts often have no extension; a shebang marks them.
  const isCode = !isText && (CODE.test(rel) || raw.subarray(0, 2).toString('latin1') === '#!');
  const text = COMPILED.test(rel) ? null : decode(raw);
  const ownCache = await isLocalPythonCache(full, raw);
  for (const { name: ruleName, rule, indicator } of rules) {
    if (rule.on !== 'bytes' || ownCache || (rule.once && once.has(ruleName))) continue;
    const hit = rule.find(rel, raw);
    if (!hit) continue;
    once.add(ruleName);
    add(indicator, { line: null, evidence: describeMatch(rule, { index: 0, ...hit }, '').evidence });
  }
  if (visit && !ownCache) visit({ full, rel, sha256, text, code: isCode });
  if ((!isText && !isCode) || text === null) return { findings, errors: [] };

  const lower = text.toLowerCase();
  for (const { indicator, strings, patterns } of known) {
    // Literal markers count in code only: a write-up about the malware may name them too.
    const at = isCode ? strings.map((s) => ({ index: lower.indexOf(s), 0: s })).find((m) => m.index !== -1) : null;
    const hit = at ?? (isText ? patterns.map((re) => re.exec(text)).find(Boolean) : null);
    if (hit) add(indicator, describeMatch({}, hit, text));
  }

  // Third-party READMEs and changelogs are not instructions to the agent.
  const vendored = /(?:^|\/)node_modules\//.test(rel);
  const matched = new Set();
  for (const { name: ruleName, rule, indicator } of rules) {
    const applies = (rule.on === 'code' && isCode) || (rule.on === 'text' && isText && !vendored) || (rule.on === 'any' && !vendored);
    if (!applies || matched.has(rule.unless)) continue;
    const hit = rule.find(text, isCode);
    if (!hit) continue;
    matched.add(ruleName);
    add(indicator, describeMatch(rule, hit, text));
  }
  return { findings, errors: [] };
}

/** Text, or null when the bytes are not text whatever the file is called. */
function decode(raw) {
  // PowerShell scripts are often UTF-16, which would otherwise slip past every rule.
  if (raw[0] === 0xff && raw[1] === 0xfe) return raw.subarray(2).toString('utf16le');
  return raw.subarray(0, 8192).includes(0) || raw.subarray(0, 4).toString('latin1') === 'PK\x03\x04' ? null : raw.toString('utf8');
}

/**
 * Running a Python skill leaves compiled copies in __pycache__. Python only uses one whose header
 * matches the source file's own timestamp and size, which a file shipped with the skill will not,
 * so that match separates a harmless cache from compiled code somebody put there.
 */
async function isLocalPythonCache(full, raw) {
  const m = /[\\/]__pycache__[\\/]([^\\/]+)\.[\w-]+\.pyc$/.exec(full);
  if (!m || raw.length < 16 || raw.readUInt32LE(4) !== 0) return false;
  const source = await stat(path.join(path.dirname(full), '..', `${m[1]}.py`)).catch(() => null);
  return source !== null && raw.readUInt32LE(8) === Math.floor(source.mtimeMs / 1000) % 2 ** 32 && raw.readUInt32LE(12) === source.size % 2 ** 32;
}
