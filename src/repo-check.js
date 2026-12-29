import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { addCommand, addFile, DOWNLOAD_AND_RUN, emptyCapabilities } from './capabilities.js';
import { collect, holdsKeys } from './components.js';
import { followImports, IN_PACKAGES, placesOf, pluginOf, startedFiles } from './follow.js';
import { writtenByClaude } from './mods.js';
import { copiesIn, fromHome, ownerOf, pluginAround } from './owner.js';
import { CODE_NAME, describeAll, follow, markLink, relativeTo, submodulesOf, within } from './paths.js';
import { checkContents, compile, scan, scanFiles } from './scanners/skills.js';
import { clean, frontmatter, maskKeys } from './text.js';

/** Instruction files that can pull in others with `@path`. In the first kind, a path only counts from the file itself. */
const MEMORY = /(?:^|\/)(?:CLAUDE(?:\.local)?|AGENTS(?:\.override)?|GEMINI)\.md$|(?:^|\/)\.claude\/rules\/.+\.md$/i;
const TASKS = /(?:^|\/)SKILL\.md$|(?:^|\/)(?:commands|agents)\/.+\.md$/i;
/** Files an agent reads as instructions, which can tell it to run something. */
const PROSE = /\.(?:mdx?|mdc|txt)$|(?:^|\/)\.(?:cursor|windsurf|cline)rules$/i;
/** How a start command says that a file is its own. In a skill, whatever else it names is in the project. */
const OWN_PLUGIN = /["']?\$\{?(?:CLAUDE_)?PLUGIN_ROOT\}?["']?[\\/][^\s"'`;|&<>()]*/g;
const OWN_SKILL = /(["']?)\$\{?CLAUDE_SKILL_DIR\}?(["']?)[\\/]([^\s"'`;|&<>()]*)/g;

/**
 * Check everything in a folder that a coding agent would read or run: skills, commands, agents, rules,
 * hooks, mods, MCP servers, settings and instruction files. Nothing from it is run.
 *
 * @param {Object} iocs
 * @param {string} folder
 * @param {{ depth?: number, strict?: boolean, shipped?: boolean, installScripts?: boolean, own?: RegExp }} [options]
 *   `own` matches files that are the user's own settings and instructions, not those of a project. The scan of
 *   the home folder judges them, more mildly.
 *   `strict` is for something that is not installed yet, so that nothing in it was put there by npm. `shipped` is
 *   the part of that which follows code in its node_modules, without a word about it being there.
 * @returns {Promise<{ findings: Array, errors: string[], scanned: Object, capabilities: Object,
 *   root: string, files: Map<string, string>, skillDirs: string[], mcp: Array, autoruns: Array, derived: Array, launches: Array, mods: string[], unread: Array }>}
 *   `files` maps each file's full path to its SHA-256, `texts` its relative path to its contents. All paths are real ones, below the returned `root`.
 *   For a link, that is the path of the link. When `folder` is an installed skill, scripts elsewhere in its project
 *   that it starts are in `files` as well, below a folder "(project)" that does not exist. `mods` lists the modules that would run inside Claude Code, relative to `root`.
 *   `unread` has links that were not followed and files that are named but could not be opened. `derived` has the commands
 *   behind `npm run` and the like, and `launches` lines of shell scripts. The packages that all these commands download are not looked up here, see judge.js.
 *   A finding with an `agent` means nothing to other agents, and `codexErrors` are those of the `errors` that only matter to Codex.
 */
export async function checkTree(iocs, folder, { depth = 12, strict = false, shipped = strict, installScripts = false, own } = {}) {
  // The scanner reports real paths. Compare against anything else and every file seems to be outside.
  const root = await realpath(folder);
  const capabilities = emptyCapabilities();
  const files = new Map();
  const texts = new Map();
  const asCode = new Set();
  let linked = 0;
  const parts = await collect(root, { depth, installScripts });
  if (own) for (const kind of ['settings', 'autoruns', 'instructions', 'inline', 'marketplaces', 'enabled']) parts[kind] = parts[kind].filter((p) => !own.test(p.rel ?? p));
  const inMods = new Set(parts.mods.flatMap((m) => m.files));
  const generated = [];
  const visit = ({ full, sha256, text, code, again, link, secret, itself }) => {
    if (files.has(full) && !again) return;
    const rel = relativeTo(root, full);
    if (writtenByClaude(rel) && !inMods.has(rel)) return void generated.push([full, sha256]);
    files.set(full, sha256);
    if (link) return void (linked += 1);
    if (code) asCode.add(full);
    if (text !== null) texts.set(rel, secret ? '' : text);
    addFile(capabilities, { rel, text, code, itself });
  };
  const at = (rel) => path.join(root, rel);
  const skills = await scan(iocs, { root, home: null, depth, strict, also: parts.skillFolders, visit });
  const fresh = (rels) => [...new Set(rels)].filter((rel) => !files.has(at(rel)));
  const others = [await scanFiles(iocs, root, fresh([...parts.instructions, ...inMods]), { strict, visit })];

  const readImport = async (rel) => {
    if (fresh([rel]).length > 0) others.push(await scanFiles(iocs, root, [rel], { strict, visit, text: true }));
    return texts.get(rel) ?? null;
  };
  const imports = new Map([...texts].filter(([rel]) => MEMORY.test(rel) || TASKS.test(rel)));
  const imported = await followImports(root, imports, readImport, { parts, places: (rel) => (MEMORY.test(rel) ? [] : placesOf(rel, pluginOf(rel, parts.plugins))) });

  // Everything in a skill is judged, with what it loads, so being told to run it adds nothing.
  const judged = (rel) => asCode.has(at(rel)) || skills.dirs.some((dir) => within(dir, at(rel)));
  const orders = new Map([...texts].filter(([rel]) => PROSE.test(rel) && !IN_PACKAGES.test(rel)));
  const started = await startedFiles(root, parts, { shipped, texts: orders, judged });
  others.push(await judgeStarted(iocs, root, started, { strict, visit, was: (rel) => (asCode.has(at(rel)) ? 'code' : files.has(at(rel)) ? 'text' : null) }));

  // A skill or plugin that is looked at by itself, where it is installed, can start files that are not in it.
  const alone = !strict && (skills.dirs.includes(root) || parts.plugins.includes('.'));
  const outside = alone ? await readOutside(iocs, root, { parts, texts, files, capabilities }) : null;
  if (outside) others.push(outside);
  const lost = started.lost.filter((name) => !outside?.met.has(name)).map((rel) => ({ rel, why: lostWhy(outside?.personal) }));

  // Nobody could look at these, so an approval has to notice any change of them.
  for (const rel of new Set(parts.unreadServers.map((u) => u.rel).filter((rel) => !files.has(at(rel))))) {
    const found = await follow(root, rel);
    const marks = found.why ? (await markLink(root, rel, found)).marks : [[rel, await hashOf(found.target)]];
    for (const [mark, sha256] of marks) files.set(at(mark), sha256), (linked += 1);
  }

  // Something here sends Claude or a program to those files, so what is in them matters after all.
  if ([...texts].some(([rel, text]) => !rel.endsWith('tsconfig.json') && /claude-plugin[\\/]+types/.test(text))) for (const [full, sha256] of generated) files.set(full, sha256);

  const findings = [...skills.findings, ...others.flatMap((o) => o.findings)];
  const flag = flagInto(findings, iocs, root);
  for (const { rel, text } of parts.inline) {
    // The header of a skill is part of its text, and was judged with it.
    const known = new Set(findings.map((f) => `${f.indicator.id} ${f.artifact.path}`));
    findings.push(...scanText(iocs, { root, rel, text, strict }).filter((f) => !known.has(`${f.indicator.id} ${f.artifact.path}`)));
    addFile(capabilities, { rel, text, code: false });
  }
  for (const { rel, rule, evidence, severity, agent } of parts.settings) flag(rule, rel, evidence, severity, agent);
  const mods = [...new Set(parts.mods.map((m) => m.module))];
  capabilities.mods.push(...mods);
  judgeCommands({ ...parts, autoruns: [...parts.autoruns, ...started.derived, ...(outside?.derived ?? [])] }, capabilities, flag);

  const submodules = submodulesOf(root).map((rel) => ({ rel, why: 'a submodule, which is in another repository' }));
  const unread = [...skills.unread.map(({ path: full, why }) => ({ rel: relativeTo(root, full), why })), ...parts.unread, ...submodules, ...lost, ...started.unread, ...imported, ...(outside?.unread ?? [])];
  for (const label of describeAll(unread)) if (!capabilities.not_read.includes(label)) capabilities.not_read.push(label);
  capabilities.marketplaces.push(...new Set(parts.marketplaces.map((m) => `${m.from}${m.updates ? ' (updates itself)' : ''}`)));
  capabilities.turns_on.push(...new Set(parts.enabled.map((p) => p.name)));
  capabilities.not_opened.push(...new Set(parts.marketplaces.map((m) => `the marketplace ${m.from}`)), ...notOpened(parts, started, (rel) => files.has(at(rel))));
  // A model gets the commands of such a file and not the file, which can hold the user's keys.
  for (const rel of texts.keys()) if (holdsKeys(rel)) texts.set(rel, 'What this file starts, as listed by the scanner: nothing.');
  for (const [rel, text] of commandList(parts)) {
    const told = texts.get(rel);
    const hasServers = parts.mcp.some((m) => m.rel === rel);
    // In an agent file, the instructions matter as much as its servers.
    if (told && hasServers && /\.md$/i.test(rel)) texts.set(rel, `${text}\n\n${await withoutServers(told)}`);
    else if (told === undefined || holdsKeys(rel) || hasServers) texts.set(rel, text);
  }

  return {
    findings,
    errors: [...skills.errors, ...parts.errors, ...others.flatMap((o) => o.errors)],
    codexErrors: parts.codexErrors,
    scanned: {
      ...skills.scanned,
      skill_files_checked: files.size - linked,
      agent_parts_found: skills.scanned.agent_files_found + parts.instructions.length + parts.inline.length + parts.autoruns.filter((a) => !a.prompt).length + parts.mcp.length + parts.mods.length + parts.settings.length + parts.marketplaces.length + parts.enabled.length,
    },
    capabilities,
    root,
    files,
    texts,
    skillDirs: skills.dirs,
    mcp: parts.mcp,
    autoruns: parts.autoruns,
    derived: [...started.derived, ...(outside?.derived ?? [])],
    // Without `when` it does not start by itself: Claude is told to run it.
    launches: [...started.launches.filter((l) => l.when), ...(outside?.launches ?? [])],
    mods,
    submodules: submodules.map(({ rel }) => rel),
    unread: unread.map((u) => ({ ...u, path: at(u.rel) })),
  };
}

/** For a file of any size. One that cannot be opened has none. */
async function hashOf(file) {
  const hash = createHash('sha256');
  return pipeline(createReadStream(file), hash).then(() => hash.digest('hex'), () => '');
}

/** An agent file without the servers in its header, whose settings can hold the user's keys. Its description stays, as Claude always reads that. */
async function withoutServers(text) {
  const header = frontmatter(text);
  const { parse, stringify } = await import('yaml');
  try {
    const { mcpServers, ...rest } = parse(header, { merge: true });
    return text.replace(header, () => stringify(rest).trimEnd());
  } catch {
    return text.replace(header, '');
  }
}

/**
 * Judge the files that start commands lead to. Whether npm put a file in node_modules says something about a
 * skill, and nothing about a program that a project uses.
 * @param {{ visit: Function, strict?: boolean, was?: (rel: string) => 'code'|'text'|null }} options `was` is how a
 *   file was judged before
 */
export async function judgeStarted(iocs, root, { files, run }, { strict, visit, was = () => null }) {
  const results = [
    await scanFiles(iocs, root, files.filter((rel) => was(rel) === null), { strict, visit, run }),
    await scanFiles(iocs, root, files.filter((rel) => was(rel) === 'text' && run.has(rel)), { strict, visit, run, again: true }),
  ];
  return { findings: results.flatMap((r) => r.findings).filter((f) => f.indicator.rule !== 'bundled-deps'), errors: results.flatMap((r) => r.errors) };
}

/**
 * What an installed skill or plugin starts or pulls in from the project, plugin or home folder it belongs to.
 * The scripts it starts become part of its approval. Files it pulls in with `@path` are only judged: those are
 * often what the user is working on, and a question after every edit would teach people to say yes.
 */
async function readOutside(iocs, root, { parts, texts, ...given }) {
  const main = [...texts].filter(([rel, text]) => /^SKILL\.md$/i.test(rel) && text.includes('@'));
  if (parts.autoruns.length + parts.mcp.length + main.length === 0) return null;
  const owner = await ownerOf(root, 'skill');
  if (!owner) return null;
  const found = await readFrom(owner, iocs, root, { ...given, parts, texts, main });
  const plugin = await pluginAround(root);
  if (!plugin || plugin.root === owner.root) return found;
  // A plugin in a folder that CLAUDE_CONFIG_DIR names is not below the home folder.
  const names = within(owner.root, plugin.root) ? /PLUGIN_ROOT/ : /PLUGIN_ROOT|CLAUDE_SKILL_DIR\}?["']?[\\/]\.\./;
  const [autoruns, mcp] = [parts.autoruns, parts.mcp].map((list) => list.filter(({ command }) => names.test(command ?? '')));
  if (autoruns.length + mcp.length === 0) return found;
  const more = await readFrom(plugin, iocs, root, { ...given, parts: { autoruns, mcp }, texts, main: [] });
  const joined = Object.fromEntries(['findings', 'errors', 'unread', 'derived', 'launches'].map((key) => [key, [...found[key], ...more[key]]]));
  return { ...joined, met: new Set([...found.met, ...more.met]), personal: found.personal };
}

async function readFrom(owner, iocs, root, { parts, texts, files, capabilities, main }) {
  const label = owner.personal ? '~' : owner.plugin ? '(plugin)' : '(project)';
  const inner = (rel) => within(root, path.join(owner.root, rel));
  // `${CLAUDE_SKILL_DIR}/../../x.sh` is not in the skill, so say it from the folder of the owner.
  const leaving = new Map();
  const own = (command) => {
    const text = command.replace(OWN_SKILL, (_, quote, closed, rest) => {
      const full = path.join(root, rest.replace(/\\/g, '/'));
      if (within(root, full) || !within(owner.root, full)) return ' ';
      const rel = relativeTo(owner.root, full);
      leaving.set(rest.replace(/\\/g, '/'), owner.personal ? `~/${rel}` : rel);
      return `${closed ? '' : quote}${owner.personal ? '~' : '${CLAUDE_PROJECT_DIR}'}/${rel}`;
    });
    return owner.plugin ? text : text.replace(OWN_PLUGIN, ' ');
  };
  const [autoruns, mcp] = await Promise.all([parts.autoruns, parts.mcp].map((list) => {
    const named = list.map((c) => ({ ...c, command: own(c.command) }));
    return owner.personal ? fromHome(named, owner.root) : named;
  }));
  const started = await startedFiles(owner.root, { autoruns, mcp }, { personal: owner.personal, places: owner.places });
  for (const [name, rel] of leaving) if (started.met.has(rel)) started.met.add(name);
  const isCopy = copiesIn(owner.places);
  const visit = ({ rel, sha256, text, code, secret, itself }) => {
    if (isCopy(rel, sha256)) return;
    let full = path.join(root, label, rel);
    // A real file can have that name too, and both have to count.
    while (files.has(full)) full += "'";
    files.set(full, sha256);
    if (text !== null) texts.set(relativeTo(root, full), secret ? '' : text);
    addFile(capabilities, { rel: `${label}/${rel}`, text, code, itself });
  };
  const results = [await judgeStarted(iocs, owner.root, { ...started, files: started.files.filter((rel) => !inner(rel)) }, { visit })];

  const readImport = async (rel) => {
    if (inner(rel)) return null;
    let body = null;
    results.push(await scanFiles(iocs, owner.root, [rel], { visit: ({ text }) => void (body = text), text: true }));
    return body;
  };
  const above = relativeTo(owner.root, root);
  const imported = owner.personal ? [] : await followImports(owner.root, new Map(main.map(([rel, text]) => [`${above}/${rel}`, text])), readImport, { places: () => owner.places });
  return {
    findings: results.flatMap((r) => r.findings),
    errors: results.flatMap((r) => r.errors),
    unread: [...started.unread.map((u) => ({ ...u, rel: `${label}/${u.rel}` })), ...imported],
    derived: started.derived.map((d) => ({ ...d, rel: `${label}/${d.rel}` })),
    launches: started.launches.map((l) => ({ ...l, rel: `${label}/${l.rel}` })),
    met: started.met,
    personal: owner.personal,
  };
}

/** Why a script that is started was not read. For something `personal`, which script it is depends on where the user is. */
export const lostWhy = (personal) => (personal ? 'started from the project you are in' : 'started by itself, but not found in this folder');

/** Adds findings for rules about settings and commands, which look at more than the text of one file. */
export function flagInto(findings, iocs, root) {
  const rules = new Map((iocs?.indicators?.skill ?? []).filter((i) => i.rule).map((i) => [i.rule, i]));
  return (rule, rel, evidence, severity, agent) => {
    const indicator = rules.get(rule) && { ...rules.get(rule), ...(severity ? { severity } : {}) };
    if (indicator) findings.push({ indicator, artifact: { part: rel, path: path.join(root, rel), file: rel, line: null, evidence: clean(evidence, 120) }, ...(agent ? { agent } : {}) });
  };
}

/** Everything that starts by itself or is allowed beforehand, for the summary and for the one rule about it. */
export function judgeCommands({ autoruns, mcp, preapproved }, capabilities, flag) {
  for (const { rel, when, command } of autoruns) {
    addCommand(capabilities, when, command);
    if (DOWNLOAD_AND_RUN.test(command)) flag('autorun-download', rel, command);
  }
  for (const { rel, name, command, url } of mcp) {
    addCommand(capabilities, `MCP server '${name}'`, url ? `curl ${url}` : command);
    if (DOWNLOAD_AND_RUN.test(command)) flag('autorun-download', rel, command);
  }
  for (const p of preapproved) if (!capabilities.preapproved.includes(p)) capabilities.preapproved.push(p);
}

/** Findings in instructions that are written into a manifest or a hook instead of a file of their own. */
export function scanText(iocs, { root, rel, text, strict, rules }) {
  const { matches } = checkContents(Buffer.from(text), 'command.md', compile(iocs, strict, undefined, rules));
  return matches.map(({ indicator, evidence }) => ({ indicator, artifact: { part: rel, path: path.join(root, rel), file: rel, line: null, evidence } }));
}

/**
 * What a person should know was left alone. Only files that something starts are followed, so a plugin can
 * have code that nobody looked at. That is not an error: in a plugin at the top of a repo, it is the whole repo.
 */
function notOpened({ autoruns, mcp, plugins, elsewhere, listed, closed }, { cut, packages }, wasRead) {
  const folders = new Set(plugins.map((p) => (p === '.' ? '' : p)));
  for (const { rel } of [...autoruns, ...mcp]) {
    const settings = /^(.*?(?:^|\/)\.(?:claude|codex|cursor|gemini))\//.exec(rel)?.[1];
    if (settings) folders.add(settings);
  }
  const left = listed.filter((rel) => CODE_NAME.test(rel) && (folders.has('') || folders.has(pluginOf(rel, [...folders]))) && !wasRead(rel)).length;
  const shipped = plugins.some((p) => closed.has(path.posix.join(p, 'node_modules')));
  return [
    left > 0 && `${left} other code file${left === 1 ? '' : 's'}`,
    (packages || shipped) && 'installed packages',
    cut && 'some of the files that are loaded in turn',
    elsewhere > 0 && `${elsewhere} plugin${elsewhere === 1 ? '' : 's'} from other repositories`,
  ].filter(Boolean);
}

/**
 * The commands in configuration files as text, for a model. Never the files themselves: environment
 * settings and headers can hold the user's keys, and so can arguments, which are masked.
 */
export function commandList({ autoruns, mcp }) {
  const lines = new Map();
  const add = (rel, line) => {
    if (!lines.has(rel)) lines.set(rel, ['What this file starts, as listed by the scanner:']);
    lines.get(rel).push(line);
  };
  for (const { rel, when, command, prompt } of autoruns) add(rel, `- ${when}: ${maskKeys(prompt ?? command)}`);
  for (const { rel, name, command, url } of mcp) add(rel, `- as MCP server ${clean(name, 60)}: ${maskKeys(url ? `connects to ${url}` : command)}`);
  return new Map([...lines].map(([rel, list]) => [rel, list.join('\n')]));
}

/** The files below `dir`, relative to it, in the form approvals store. */
export function filesUnder(files, dir) {
  // No prototype, or a file called __proto__ would vanish from the approval.
  const out = Object.create(null);
  for (const [full, sha] of files) if (full !== dir && within(dir, full)) out[relativeTo(dir, full)] = sha;
  return out;
}

/** What starts by itself, named like a file wherever one is expected. The settings it is in are read for that only, and not listed. */
export const STARTS = 'what it starts by itself';
export function startsPrint({ autoruns, mcp }) {
  const lines = [...autoruns.map(({ when, command, prompt }) => [when, command, prompt]), ...mcp.map(({ name, command, url }) => [name, command, url])].map((l) => JSON.stringify(l));
  return createHash('sha256').update(lines.sort().join('\n')).digest('hex');
}

/** One hash for a set of files, whatever folder they are in. */
export function fingerprint(files) {
  const lines = Object.keys(files).sort().map((rel) => `${rel}\0${files[rel]}\n`);
  return createHash('sha256').update(lines.join('')).digest('hex');
}
