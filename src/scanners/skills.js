import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { claudeDir, otherClaudeDir } from '../claude-dir.js';
import { namesRun, plainPaths, wordsIn } from '../follow.js';
import { isOwnFile } from '../own-files.js';
import { follow, holdsSecrets, isLink, leftOut, markLink, onDisk, relativeTo, within } from '../paths.js';
import { archiveOrProgram, describeMatch, RULES, TEXT_NAME } from '../skill-rules.js';
import { decodeBase64, decodeText, readings, withoutZeros } from '../text.js';

const CODE = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|ps1|psm1|bat|cmd|vbs|rb|pl|php|lua|json)$/i;
const TEXT = /\.(?:md|mdx|mdc|txt)$/i;
/** Prose can be in these as well, but so can data. They are judged as text, and one that cannot be read is no error. */
const SOFT_TEXT = /\.(?:markdown|rst|adoc|ya?ml|html?)$/i;
/** Of those, the ones that nearly always hold data. An agent takes orders from one when the instructions send it there. */
const DATA_TEXT = /\.(?:ya?ml|html?)$/i;
const DATA_FILE = String.raw`(?<![\w@./-])([\w@./-]{1,200}\.(?:ya?ml|html?))\b`;
const ORDERS = String.raw`\b(?:follow|obey|carry out|execute|perform|comply with|act on|do (?:what|as|everything)|instructions?|steps|rules)\b`;
const FOLLOW_FILE = new RegExp(`${ORDERS}[^\\n]{0,80}?${DATA_FILE}|${DATA_FILE}[^\\n]{0,80}?${ORDERS}`, 'gi');
// Letter case is ignored because Windows and macOS ignore it.
const AGENT_FILE = /(?:^|\/)(?:CLAUDE(?:\.local)?\.md|AGENTS(?:\.override)?\.md|GEMINI\.md|\.cursorrules|\.windsurfrules|\.clinerules)$/i;
/** Where a line can start with the file to run. */
const SHELL = /\.(?:sh|bash|zsh|ps1|psm1|bat|cmd)$/i;
const VENDORED = /(?:^|\/)node_modules\//;
const COMPILED = /\.(?:py[co]|exe|dll|so|dylib|node|wasm|class|jar|zip|gz|tgz|7z|rar|docx|xlsx|pptx|pdf)$/i;
/** Folders that agents look for, and that may be a link to where the skills really are. */
const SKILL_HOME = /^(?:skills|\.(?:claude|agents|codex|cursor|gemini))$/i;
/**
 * What git keeps in its own folder and changes with every command. Everything else in there was put
 * there by somebody, as a folder named .git is a good place to hide a script.
 */
const GITS_OWN = /^(?:[A-Z_]+|config(?:\.worktree)?|description|index|packed-refs|shallow|commondir|gitdir|[\w.-]+\.(?:lock|pid|log|cache|ipc|autostash)|objects\/(?:[0-9a-f]{2}|pack|info)\/.+|(?:refs|logs|info|branches|lfs|modules|worktrees|sequencer|rebase-\w+|rr-cache|fsmonitor--daemon)\/.+|hooks\/[\w.-]+\.sample)$/;
/** A folder is worth opening when something in it could be somebody else's. */
const GITS_FOLDERS = /^(?:objects\/(?:[0-9a-f]{2}|pack|info)|refs|logs|info|branches|lfs|modules|worktrees|sequencer|rebase-\w+|rr-cache|fsmonitor--daemon)$/;
const GIT_PATH = /\.git[\\/]([\w./\\-]{1,300})/g;
const MAX_FILES = 20_000;
const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_HASH_BYTES = 64 * 1024 * 1024;

/**
 * Scan installed AI agent skills. Reads files; never runs them.
 *
 * @param {Object} iocs
 * @param {{ root?: string, home?: string|null, depth?: number, strict?: boolean, also?: string[], visit?: Function }} [options]
 *   `home: null` limits the scan to `root`. `strict` is for a skill that has not been
 *   installed yet, where a shipped node_modules cannot be the result of a local npm install.
 *   `also` are more folders below `root` that hold skills.
 *   `visit` is called with every file read, as { full, rel, sha256, text, code, itself }. `itself` is for a file of patient-zero. `text` is null
 *   for files whose contents could not be read, such as archives and compiled code. `again` marks a file that
 *   turned out to be code, and `link` one behind a link that was not followed, of which only the hash is known.
 * @returns `unread` has the links that were not followed, as { path, why }
 */
export async function scan(iocs, options = {}) {
  const home = options.home === undefined ? homedir() : options.home;
  const errors = [];
  const unread = [];
  const dirs = new Set();
  const agentFiles = new Map();
  const depth = options.depth ?? 5;
  const root = options.root && (await realpath(options.root).catch(() => path.resolve(options.root)));
  if (home) for (const dir of await userSkillRoots(home)) await discover(dir, /[\\/]plugins[\\/][^\\/]+$/.test(dir) ? 8 : 4, { dirs, errors, unread });
  if (root) for (const rel of new Set(['', ...(options.also ?? [])])) await discover(onDisk(root, rel), rel ? 3 : depth, { dirs, errors, unread, root, agentFiles, named: rel !== '' });

  const matcher = compile(iocs, options.strict, options.visit);
  const findings = [];
  let filesChecked = 0;
  for (const dir of [...dirs].sort()) {
    // In a project, a skill can share files with the rest of it. On its own it has nothing else to share.
    const result = await scanSkillDir(dir, matcher, dirs, root && within(root, dir) ? root : dir);
    findings.push(...result.findings);
    errors.push(...result.errors);
    unread.push(...result.unread);
    filesChecked += result.files;
  }
  for (const [file, read] of agentFiles) {
    if ([...dirs].some((d) => file.startsWith(d + path.sep))) continue; // already covered
    // CLAUDE.md is often a link to AGENTS.md. One text, one report.
    if (read !== file && agentFiles.get(read) === read) continue;
    const result = await scanFile(file, path.basename(file), matcher, { name: path.basename(file), text: true, read });
    findings.push(...result.findings);
    errors.push(...result.errors);
    filesChecked += 1;
  }
  return { findings, scanned: { skills_found: dirs.size, skill_files_checked: filesChecked, agent_files_found: agentFiles.size }, errors, unread, dirs: [...dirs] };
}

/**
 * Scan single files that belong to a repo or plugin but not to a skill: commands, agents, hook scripts.
 * `text` says that the files are instructions, whatever their names say. `run` has those that are run, and is
 * null when none is; the others are then only loaded by one that is. `again` is for files that were judged as
 * text before. `rules` limits which ones apply.
 */
export async function scanFiles(iocs, root, rels, { strict, visit, text = false, run = null, again = false, rules } = {}) {
  const matcher = compile(iocs, strict, visit, rules);
  const results = [];
  for (const rel of rels) {
    const code = run !== null && (run.has(rel) || !TEXT.test(rel));
    results.push(await scanFile(path.join(root, rel), rel, matcher, { name: rel, text: text || TEXT.test(rel), code, again, started: run !== null, read: onDisk(root, rel) }));
  }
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
  const roots = otherClaudeDir(home) ? [path.join(claudeDir(home), 'skills')] : [];
  for (const plugins of new Set([path.join(home, '.claude'), claudeDir(home)].map((dir) => path.join(dir, 'plugins')))) roots.push(...(await listDirs(plugins)).filter((d) => d !== 'marketplaces').map((d) => path.join(plugins, d)));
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

/**
 * Find directories holding a SKILL.md. Installers link skills between agents, so links in a skills folder
 * are followed: anywhere for the user's own skills, and only inside `root` for somebody else's project.
 * `named` means a manifest says that `start` holds skills.
 */
async function discover(start, depth, { dirs, errors, unread, root, agentFiles, named = false }) {
  const seen = new Set();
  /** Where a link leads, when it may be followed. */
  async function inside(full) {
    const found = await follow(root, relativeTo(root, full));
    if (found.why) unread.push({ path: full, why: found.why });
    return found.why ? null : found;
  }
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
    const among = (named && level === 0) || [dir, real].some((d) => path.basename(d).toLowerCase() === 'skills');
    for (const e of entries) {
      const full = path.join(real, e.name);
      const link = root ? isLink(root, relativeTo(root, full), e) : e.isSymbolicLink();
      if (agentFiles && AGENT_FILE.test(e.name)) {
        const found = link ? await inside(full) : { target: full, info: e };
        if (found?.info.isFile()) agentFiles.set(full, found.target);
        if (link || e.isFile()) continue;
      }
      if (level >= depth) continue;
      if (link) {
        if (!among && !(root && SKILL_HOME.test(e.name))) continue;
        const found = root ? await inside(full) : { target: full };
        if (found) await walk(found.target, level + 1);
      } else if (e.isDirectory() && !(await leftOut(among ? `skills/${e.name}` : e.name, full))) await walk(full, level + 1);
    }
  }
  await walk(start, 0);
}

/** Turn the database into something a file can be matched against. */
export function compile(iocs, strict, visit, only) {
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
    if (rule && (!only || only.has(indicator.rule))) {
      const raise = strict && indicator.rule === 'bundled-deps';
      rules.push({ name: indicator.rule, rule, indicator: raise ? { ...indicator, severity: 'medium' } : indicator });
    }
  }
  return { hashes, known: only ? [] : known, rules, visit, strict };
}

/** @param {string} root the real path of the folder being checked: `dir`, or one around it */
async function scanSkillDir(dir, matcher, others = new Set(), root = dir) {
  const name = path.basename(dir);
  const top = relativeTo(root, dir);
  const inSkill = (rel) => (top ? rel.slice(top.length + 1) : rel);
  const findings = [];
  const errors = [];
  const unread = [];
  const once = new Set();
  const seen = new Map();
  const run = new Set();
  const gits = new Set();
  const followedData = new Set();
  const passed = [];

  const check = async (rel, options) => {
    const result = await scanFile(path.join(root, rel), inSkill(rel), matcher, { name, once, read: onDisk(root, rel), ...options });
    findings.push(...result.findings);
    errors.push(...result.errors);
    seen.set(rel, result.code);
    // Windows and macOS find a file in any letter case.
    const kind = SHELL.test(rel) ? 'script' : result.code ? null : 'text';
    for (const word of namesRun(plainPaths(result.text), kind)) run.add(path.posix.basename(word).toLowerCase());
    if (!result.code && /\.(?:ya?ml|html?)\b/i.test(result.text)) for (const [, a, b] of result.text.matchAll(FOLLOW_FILE)) followedData.add(path.posix.basename(a ?? b).toLowerCase());
    // Hidden among git's own files, which are left out below. A skill that names one of them brings it back.
    for (const [, inner] of result.text.matchAll(GIT_PATH)) if (gits.size < 1000) gits.add(inner.replace(/\\/g, '/').replace(/[.\/]+$/, ''));
  };
  const queue = [top];
  const followed = new Set();
  const gitFolders = [];
  const data = [];
  let count = 0;
  while (queue.length > 0 && count <= MAX_FILES) {
    const current = queue.pop();
    let entries;
    try {
      entries = await readdir(onDisk(root, current), { withFileTypes: true });
    } catch (err) {
      errors.push(`could not read ${path.join(root, current)}: ${err.message}`);
      continue;
    }
    if (path.posix.basename(current) === '.git' && ['HEAD', 'objects', 'refs'].every((n) => entries.some((e) => e.name === n))) gitFolders.push(current);
    const git = gitFolders.find((g) => current === g || current.startsWith(`${g}/`));
    for (const e of entries) {
      const rel = current ? `${current}/${e.name}` : e.name;
      const full = path.join(root, rel);
      if (git && (e.isDirectory() ? GITS_FOLDERS : GITS_OWN).test(rel.slice(git.length + 1))) continue;
      let file = e.isFile();
      if (isLink(root, rel, e)) {
        const found = await follow(root, rel);
        if (found.why) {
          passed.push([rel, found]);
          continue;
        }
        // What stays in the skill is read under its own name. A file still counts under this one too, because the name decides how it is judged.
        const at = relativeTo(root, found.target);
        const own = within(dir, found.target) && !/(?:^|\/)\.git\//.test(at);
        file = found.info.isFile();
        if (own && (!file || /(?:^|\/)node_modules\//.test(rel))) continue;
        if (!file) {
          if (within(found.target, dir)) passed.push([rel, { why: 'around' }]);
          else if (!followed.has(found.target)) followed.add(found.target), queue.push(rel);
          continue;
        }
      } else if (e.isDirectory()) {
        // A skill nested in another (a repo with SKILL.md at its root) is reported on its own.
        if (!others.has(full)) queue.push(rel);
        continue;
      }
      if (!file) continue;
      if ((count += 1) > MAX_FILES) {
        errors.push(`skill ${name} has more than ${MAX_FILES} files; it was only partly checked`);
        break;
      }
      // Last, because the instructions decide how these are judged.
      if (DATA_TEXT.test(rel)) data.push(rel);
      else await check(rel, { text: AGENT_FILE.test(rel) });
    }
  }
  for (const rel of data) await check(rel, { text: followedData.has(path.posix.basename(rel).toLowerCase()) });
  for (const git of gitFolders) for (const inner of gits) if (!inner.includes('..') && !seen.has(`${git}/${inner}`) && (await follow(root, `${git}/${inner}`)).info?.isFile()) await check(`${git}/${inner}`);

  // The instructions can say to run a file whose name does not look like code. Each is judged again once.
  const byName = new Map();
  for (const [rel, code] of seen) {
    const last = path.posix.basename(rel).toLowerCase();
    if (code) continue;
    if (byName.has(last)) byName.get(last).push(rel);
    else byName.set(last, [rel]);
  }
  for (const word of run) {
    for (const rel of byName.get(word) ?? []) await check(rel, { code: true, again: true });
    byName.delete(word);
  }

  const words = passed.length > 0 && matcher.visit ? await pathsIn(root, [...seen.keys()]) : null;
  for (const [rel, found] of passed) {
    const { marks, partly } = words ? await markLink(root, rel, found, words) : { marks: [], partly: false };
    unread.push({ path: path.join(root, rel), why: partly ? 'unwatched' : found.why });
    for (const [mark, sha256] of marks) matcher.visit({ full: path.join(root, mark), rel: inSkill(mark), sha256, text: null, code: false, link: true });
  }
  return { findings, errors, unread, files: seen.size };
}

/** Every path in the text files of a skill, to know which files behind a link it uses. */
async function pathsIn(root, rels) {
  const words = new Set();
  for (const rel of rels) {
    if (!CODE.test(rel) && !TEXT.test(rel) && !SOFT_TEXT.test(rel) && /\.\w+$/.test(rel)) continue;
    const { size } = await stat(onDisk(root, rel)).catch(() => ({ size: Infinity }));
    const text = size > MAX_TEXT_BYTES ? '' : await readFile(onDisk(root, rel), 'utf8').catch(() => '');
    for (const word of wordsIn(plainPaths(text))) words.add(word.replace(/^(?:\.\/)+/, ''));
  }
  return words;
}

/**
 * @param {{ name: string, once?: Set<string>, read?: string, text?: boolean, code?: boolean, again?: boolean, started?: boolean }} options
 *   `read` is where the file is, when that is not its name. `again` is for a file that was judged before and
 *   turned out to be run: then only the rules for code are left. `started` is for one that is only looked at
 *   because a command leads to it.
 */
async function scanFile(full, rel, matcher, { name, once = new Set(), read = full, text: forceText = false, code: forceCode = false, again = false, started = false }) {
  const { hashes, rules, visit, strict } = matcher;
  const findings = [];
  const nothing = { findings, text: '', code: false };
  const add = (indicator, extra) => findings.push({ indicator, artifact: { skill: name, path: full, file: rel, ...extra } });

  for (const { name: ruleName, rule, indicator } of rules) {
    if (again || rule.on !== 'layout' || (rule.once && once.has(ruleName)) || !rule.find(rel)) continue;
    once.add(ruleName);
    add(indicator, { line: null, evidence: rel });
  }

  let raw;
  try {
    const { size, mtimeMs } = await stat(read);
    const relevant = CODE.test(rel) || TEXT.test(rel) || forceText;
    if (size > MAX_HASH_BYTES || (relevant && size > MAX_TEXT_BYTES)) {
      // A program, or a compiler that npm installed, is often this large. That is worth a word and no alarm.
      if (started && (!relevant || VENDORED.test(rel))) {
        visit?.({ full, rel, sha256: createHash('sha256').update(`${size} ${mtimeMs}`).digest('hex'), text: null, code: false });
        return { ...nothing, errors: [] };
      }
      return { ...nothing, errors: [`${full} is too large to check (${Math.round(size / 1048576)} MB)`] };
    }
    raw = await readFile(read);
  } catch (err) {
    return { ...nothing, errors: [`could not read ${full}: ${err.message}`] };
  }

  const sha256 = createHash('sha256').update(raw).digest('hex');
  const exact = hashes.get(sha256);
  if (exact && !again) add(exact, { line: null, evidence: 'SHA-256 match' });

  const ownCache = await isLocalPythonCache(read, raw);
  for (const { name: ruleName, rule, indicator } of rules) {
    if (again || rule.on !== 'bytes' || ownCache || (rule.once && once.has(ruleName))) continue;
    const hit = rule.find(rel, raw);
    if (!hit) continue;
    once.add(ruleName);
    add(indicator, { line: null, evidence: describeMatch(rule, { index: 0, ...hit }, { text: '' }).evidence });
  }
  const { texts, code, judged, matches, unreadable } = checkContents(raw, rel, matcher, forceText, forceCode, again);
  const text = texts && withoutZeros(texts[0]);
  // Before an install nothing ran here yet, so a cache was made by somebody else, however well it matches.
  // Also when a link gives it another name.
  const secret = holdsSecrets(rel) || holdsSecrets((await realpath(read).catch(() => read)).split(path.sep).join('/'));
  const itself = code && (await isOwnFile(rel, raw));
  if (visit && (!ownCache || strict)) visit({ full, rel, sha256, text, code, again, secret, itself });
  // What a private file says must not end up in a report.
  if (!itself) for (const { indicator, ...where } of matches) add(indicator, secret ? { ...where, evidence: '(not shown, as this file can hold secrets)' } : where);
  // Saying nothing here would let a file through because nobody could read it.
  return { findings, code, text: (judged && text) || '', errors: unreadable ? [`${full} should be text but could not be read as text`] : [] };
}

/**
 * What the rules say about the contents of one file. Never touches the disk, so attacks can be tested
 * without writing one to it.
 */
export function checkContents(raw, rel, { known, rules }, forceText = false, forceCode = false, codeOnly = false) {
  const named = forceText || TEXT.test(rel);
  const isText = !codeOnly && (named || SOFT_TEXT.test(rel));
  const isData = !forceText && DATA_TEXT.test(rel);
  // Scripts often have no extension; a shebang marks them.
  const looksLikeCode = CODE.test(rel) || raw.subarray(0, 2).toString('latin1') === '#!';
  const isCode = forceCode || (!isText && looksLikeCode);
  // A file that is only named by something else, or that often holds data, may honestly be something else.
  const expected = named || (!isText && looksLikeCode);
  const texts = decode(raw, rel, expected);
  const matches = [];
  if ((!isText && !isCode) || texts === null) return { texts, code: isCode && texts !== null, judged: false, matches, unreadable: expected };

  const versions = readings(texts);
  const firstHit = (among, find) => {
    for (const reading of among) {
      const hit = find(reading);
      if (hit) return { hit, reading };
    }
    return null;
  };
  const report = (indicator, rule, found) => matches.push({ indicator, ...describeMatch(rule, found.hit, found.reading) });

  for (const { indicator, strings, patterns } of known) {
    // Literal markers count in code only: a write-up about the malware may name them too.
    const literal = (reading) => {
      reading.lower ??= reading.text.toLowerCase();
      return strings.map((s) => ({ index: reading.lower.indexOf(s), 0: s })).find((m) => m.index !== -1);
    };
    const pattern = ({ text }) => patterns.map((re) => re.exec(text)).find(Boolean);
    const found = (isCode && strings.length > 0 && firstHit(versions, literal)) || (isText && patterns.length > 0 && firstHit(versions, pattern));
    if (found) report(indicator, {}, found);
  }

  // Third-party READMEs and changelogs are not instructions to the agent.
  const vendored = VENDORED.test(rel);
  const matched = new Set();
  let decoded;
  const hidden = () => (decoded ??= versions.filter((v) => v.breaks.length === 0).flatMap((v) => decodeBase64(v.text)));
  for (const { name: ruleName, rule, indicator } of rules) {
    const applies = (rule.on === 'code' && isCode) || (rule.on === 'text' && isText && !vendored) || (rule.on === 'any' && !vendored && !codeOnly);
    if (!applies || matched.has(rule.unless)) continue;
    const found = firstHit(rule.shell ? [...versions, ...hidden()] : versions, ({ text }) => rule.find(text, isCode, isData));
    if (!found) continue;
    matched.add(ruleName);
    report(isData && rule.inData ? { ...indicator, severity: rule.inData } : indicator, rule, found);
  }
  return { texts, code: isCode, judged: true, matches, unreadable: false };
}

/**
 * The file as text, or null when it is not text. A zero byte alone does not make a file binary when its
 * name or first line says text or code: one was once enough to switch off every rule.
 */
function decode(raw, rel, relevant) {
  const zeros = raw.includes(0);
  if (raw.subarray(0, 4).toString('latin1') === 'PK\x03\x04' || (zeros && archiveOrProgram(raw))) return null;
  if (COMPILED.test(rel) && (zeros || !relevant)) return null;
  const marked = raw[0] === 0xff && raw[1] === 0xfe;
  if (!relevant && !TEXT_NAME.test(rel) && !marked && raw.subarray(0, 8192).includes(0)) return null;
  return decodeText(raw);
}

/**
 * Running a Python skill leaves compiled copies in __pycache__. Python only uses one whose header
 * matches the source file's own timestamp and size, which a file shipped with the skill will not,
 * so that match separates a harmless cache from compiled code somebody put there.
 */
async function isLocalPythonCache(full, raw) {
  const m = /[\\/]__pycache__[\\/]([^\\/]+)\.[\w-]+\.pyc$/.exec(full);
  if (!m || raw.length < 16 || raw.readUInt32LE(4) !== 0) return false;
  // Not `stat`: a link could lead to another machine, and one is not what Python compiled.
  const source = await lstat(path.join(path.dirname(full), '..', `${m[1]}.py`)).catch(() => null);
  return source !== null && source.isFile() && raw.readUInt32LE(8) === Math.floor(source.mtimeMs / 1000) % 2 ** 32 && raw.readUInt32LE(12) === source.size % 2 ** 32;
}
