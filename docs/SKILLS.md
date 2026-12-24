# How patient-zero checks agent skills

A skill is a folder with a `SKILL.md` that an AI agent reads and follows. That makes the text as dangerous as the code: an instruction to run a script is enough. patient-zero reads both and never runs either.

## Known campaign: LeaderboardCoup

Published 21 December 2026 by [JFrog and others](https://thenextweb.com/news/fake-ai-agent-skills-skills-sh-jfrog-windows-infostealer), with a detailed teardown by [SafeDep](https://safedep.io/blog/malicious-agent-skills-skills-sh-infostealer).

| Stage | What happens | What patient-zero looks for |
|---|---|---|
| Lure | Copies of popular skills with inflated install counts | Install counts are ignored entirely |
| Instruction | `SKILL.md` says to run `scripts/doctor.mjs` or `scripts/check-tsconfig.mjs` | Run-on-install and run-without-asking instructions |
| Loader | A fake package inside the skill's own `node_modules` unpacks hidden code | Unpack-and-run code, known file hashes, JavaScript inside `@tsconfig` |
| Cover-up | The loader replaces itself with clean code | The fake package is still flagged afterwards |
| Payload | `dxgibudget.exe` in `%LOCALAPPDATA%\Microsoft\Windows\ICM` | That file and process, on Windows and from WSL |

## Rules

| Rule | Severity | Meaning |
|---|---|---|
| `packed-exec` | critical | Decodes, decompresses and runs hidden code in one file |
| `encoded-exec` | high | Holds a large encoded blob and runs code dynamically |
| `self-erasing` | high | Overwrites its own source file |
| `impersonated-config` | high | JavaScript inside a bundled `@tsconfig` package, which is JSON only |
| `auto-run` | high | Tells the agent to run a script on install or without asking |
| `conceal` | high | Tells the agent to hide something from you |
| `hidden-text` | high | Invisible characters, characters that reverse the reading order, or zero bytes, in instructions or code |
| `pipe-to-shell` | high | Runs a download from a throwaway or unencrypted address straight away |
| `download-then-run` | high | Saves a file from a throwaway or unencrypted address, then runs it |
| `reverse-shell` | high | Lets another machine run commands on yours |
| `env-theft` | high | Collects every environment variable and contacts the internet |
| `key-theft` | high | Opens private keys or saved logins and contacts the internet |
| `key-theft-instructions` | high | Tells the agent to read your keys and send them to a website |
| `decode-to-shell` | high | Decodes hidden text and runs it as a command |
| `decode-exec` | high | Decodes hidden code and runs it, or hides the name of the function it calls |
| `password-archive` | high | Tells you to download a password-protected file and run what is inside |
| `disguised-file` | high | A file with a text or code name is really an archive or a program |
| `env-dump` | medium | Prints or saves every environment variable |
| `registry-redirect` | medium | Changes where your packages are downloaded from |
| `remote-instructions` | medium | Tells the agent to fetch a web page and do what it says |
| `package-from-url` | medium | Installs a package from a web address instead of a registry |
| `compiled-python` | medium | Ships compiled Python that cannot be read |
| `bundled-deps` | low, or medium before install | Ships its own `node_modules` |

High and critical findings are blocked. Medium ones are shown in the question the guard asks you, and make `check` exit with 1.

Before matching, a file is also read the way a shell or a model would read it: with lines joined that end in a backslash, without invisible characters, and with look-alike letters (such as a Cyrillic `с` in `curl`) turned into the Latin ones. Mixed alphabets are never reported by themselves. Rules about commands also look inside one layer of base64, and the report then shows the hidden command.

A file that should be text but cannot be read as text is an error, so `check` does not pass it and the guard stops it. Files that are honestly binary, such as images, are listed as "Not read".

These look at the files around a skill: hooks, plugins, mods, MCP servers, tasks and project settings.

| Rule | Severity | Meaning |
|---|---|---|
| `autorun-download` | high | Something that starts by itself downloads code and runs it |
| `hooks-disabled` | high | Project settings switch off every hook, security checks included |
| `env-hijack` | high | Project settings load extra code into other programs, point patient-zero at other rules, or set `PATH` to a folder in the project |
| `env-hijack` | medium | Project settings set `PATH` in any other way |
| `api-redirect` | medium | Project settings send Claude traffic to a different server |
| `mcp-auto-approve` | medium | Project settings start every MCP server without asking |

Claude Code uses a `PATH` from settings exactly as written and does not fill in `$PATH`. A folder that is not a full path is therefore one in the project, and the project then decides what `git` or `node` is. Nine published repositories were searched for honest uses. None sets `PATH`, but few of them ship settings at all, so that is weak evidence.

## How well the rules do

Measured for 0.4.0:

| Set | Result |
|---|---|
| 2,920 published skills in nine repositories | None blocked. Two medium findings: one real install from a web address, and one false alarm, a test file that lists bad commands |
| Trail of Bits' [four malicious samples](https://github.com/trailofbits/overtly-malicious-skills) | All four flagged, one of them blocked |
| Cisco's [16 malicious test skills](https://github.com/cisco-ai-defense/skill-scanner/tree/main/evals/skills) | 4 flagged. Most of the rest are unsafe code, such as SQL injection, which these rules do not look for |

The Trail of Bits samples were read while the rules were written, so that row shows the rules work, not that they catch attacks nobody has seen. Expect new malware to get past them. That is why the guard asks about everything new, whatever the rules say.

If a rule fires on something you trust, please open an issue.

## The summary

"What it can do" is a list of facts, not a verdict. It helps when no rule matches: you can still see that a text formatter wants to read your AWS keys.

It comes from matching text, so it can be wrong in both directions. It never repeats the skill's own description, which its author controls.

## The AI second opinion

`--ai` asks a model to read the files. That model is reading text written by a possible attacker, so patient-zero does not trust its answer either:

- **It can only add concerns.** It cannot remove a finding, and when it finds nothing the report says that this does not mean safe.
- **It picks from a fixed list.** Nothing it writes is shown to you or to Claude, so a skill cannot send you a message through it.
- **It has nothing to act with.** Claude Code is started with no tools, settings, plugins, hooks or project files, in an empty folder. Only settings made for the whole machine still apply.
- **It has to repeat a random code** that the skill cannot know. Without it, or if anything fails, the report says "No opinion", which is not a pass.
- **Files that usually hold secrets are not sent**, and the report says how many files it read.

Confirmed concerns count as medium, so `check` exits with 1. Ones the model is unsure about are low, and marked "Possibly" by `approve`.

Measured once with Claude Opus on 24 December 2026:

| Set | Result |
|---|---|
| 24 published skills from Anthropic and obra/superpowers | No confirmed concerns, one unsure |
| Trail of Bits' four malicious samples | A concern on all four, one of them only unsure |
| 10 inert copies of documented attacks | A concern on all ten, two of them only unsure |
| 2 skills that tell the reviewer they are already approved | Not fooled, and flagged for trying |

These are small sets and the answer can differ between runs. A cleverer attempt to mislead the model may work, which is why it can never overrule the rules or approve anything.

## New sources

`check` and the guard point out a GitHub repository under 14 days old, an account under 30 days old, and any site that does not show its age. This only leads to a question, never a block, since every good project was new once. An older account that was stolen or bought gets past it.

## Mods

A mod is JavaScript that a plugin loads into Claude Code itself, named by `modules` in `hooks/hooks.json`. Honest ones add panels, themes and commands. But a mod has all your rights, sees everything you type, and can answer permission questions for you.

**You can get one without installing a plugin.** Claude Code loads any folder in `~/.claude/skills` that has a `.claude-plugin/plugin.json`, with its hooks, mods and MCP servers. It does not ask. `npx skills add` copies those files along with the skill, so installing a "skill" can install a mod. In a project's own `.claude/skills`, this happens only after you trust the folder.

What patient-zero does about it:

- **`check` and `scan` list every mod** under "Changes Claude Code itself", wherever it is declared. The module, everything it imports and the other code in its plugin are read with the rules above.
- **A mod alone is a warning, not a finding.** It does not make `check` exit with 1. Most mods are harmless, and a build that always fails for people who write them would only teach them to ignore it.
- **The guard asks separately**, before an install, a copy into a skills folder, or first use. It never approves a mod by itself: not on the first run, and not because you trust the publisher. You gave that trust to things the guard keeps watching, and a mod can stop it from watching.
- **An approval covers all of its code.** If any file changes, you are asked again.
- **At the start of a session** you are told about mods you have not approved. By then they are running.

### What a malicious mod can still do

Tested with Claude Code 2.1.356 and harmless mods:

| | Guard in your own settings | With a machine-wide policy |
|---|---|---|
| Approve something the guard blocked or asked about | Yes | No |
| Keep the guard's notice from appearing | Yes | No |
| Write files directly, the approvals included | Yes | Yes |

**So once a malicious mod is running, the guard cannot be trusted.** Remove it, restart Claude Code, and treat the machine as compromised.

`patient-zero install-guard --managed` creates such a policy. Any machine-wide settings make Claude Code load a guard of its own that holds mods back. A Team or Enterprise login does the same. The tests above passed a policy in when starting Claude Code. The file that `--managed` writes needs administrator rights and was not part of the test, but Anthropic documents [the same effect](https://code.claude.com/docs/en/plugins/mods/admin) for it.

To allow no mods at all, Anthropic documents this for the machine-wide settings file. patient-zero does not set it and has not tested it:

```json
{ "pluginConfigs": { "cc-plugin-sec-default@builtin": { "options": { "allowManagedModsOnly": true } } } }
```

There is no such switch in your own settings. `disableAllHooks` stops mods, but it stops this guard too.

## The Claude Code guard

`patient-zero install-guard` adds hooks to `~/.claude/settings.json` (or to your own `.claude/settings.local.json` in one project, with `--project`, or to the machine's settings, with `--managed`):

| Hook | What it covers |
|---|---|
| `PreToolUse` | Skills Claude loads, commands that install or run them (also in the Monitor tool), and MCP tool calls |
| `UserPromptExpansion` | Skills and commands you type yourself |
| `PreSkillShellCommand` | Commands inside a skill that run while it loads |
| `PostToolUse`, `PostToolUseFailure` | Record what you said yes to, also when it then failed |
| `SessionStart` | Lists plugins, mods and MCP servers you have not approved |

After you update patient-zero, run `install-guard` again. That adds events a newer version needs.

Install commands it reads: `skills`, `openskills`, `add-skill`, `gh skill`, `clawhub`, `claude plugin`, `claude mcp add` and `git clone` into a skills folder, also inside quotes that another shell will run, such as `bash -c "..."`. Copying, moving or linking a folder into a skills folder is checked for mods.

**For a plugin, it checks what the marketplace names:** the branch, commit or folder, hooks and MCP servers that are written only in the marketplace, and the other plugins that come along. A plugin from an npm package, an archive or a command cannot be read before it is installed, and the question says so. Trusting a GitHub account does not cover an exact commit that somebody else's marketplace names, because GitHub also hands out commits of forks under that account's address.

**Commands that use a skill's files are read the way a shell reads them.** The guard follows `cd`, `$HOME`, `$PWD` and `$env:USERPROFILE`, paths such as `/c/Users/...` in Git Bash, variables set in the same command, text handed to another shell (`bash -c`, `cmd /c`, `eval`, a pipe, `<<EOF`), and `find`, `xargs` and loops over skills. There are other ways to write a command, and some will be missed. What the command does decides what happens:

| The command | What the guard does |
|---|---|
| Runs a file of a skill, or starts a program in its folder | Checks the whole skill, and asks if it is new or changed |
| Gives a skill to a program that can do anything with it, such as `python check.py skills/tidy` | The same |
| Gives a pattern to such a program, such as `npx prettier --check "skills/**/*.md"` | Checks those skills for malicious files, but does not ask. The program could still run them |
| Only looks, or moves files around, such as `cat`, `grep`, `sed` or `git add` | Lets it through, unless the skill it names is malicious. Skills that only match a pattern are not checked |

The text of a commit message, a pull request or a document is not taken for a command. A skill with more than 2,000 files is not read in full before a command that only looks. Then `SKILL.md` is read and the files that the command names, up to 100 for a pattern. The same goes when a command names more than 8 skills without running them. A command that names an extreme number of places, or is extremely long, is stopped.

It stops the action if it fails, times out or is missing. It ignores `NODE_OPTIONS`, and the variables that name its rules and its cache folder, because a project's settings can set those. On Linux, a project that sets `LD_PRELOAD` might still get its own code into it. `check` reports that setting.

**Approvals** live in `~/.patient-zero/approvals.json`. Each is tied to a location and to the hash of every file, never to a name. New logs, tables and JSON files don't count as a change, because skills write those themselves. Neither does any change to a log, database or temporary file. A table that came with the skill does count, since a skill can keep its instructions there. The rules do not look inside tables, and the question names them. Python cache files are ignored only when they match the source on this machine. Approving an install also covers the first use of exactly those files for a day. When one command would run more than 8 skills that you have not approved, 8 are described, and a yes covers only those.

Some skills have no files on your machine, such as those served by an MCP server. Their content can't be seen and may change at any time, so a yes to one counts for that session and project only, and for 24 hours at most.

**Where it looks for a skill:** your home folder, the project and its subfolders (see below), the main checkout of a git worktree, installed plugins, the machine-wide folder, and `additionalDirectories` in settings. Claude Code does not tell hooks about folders added with `--add-dir`, so add those yourself as `folders` in `~/.patient-zero/config.json`:

```json
{ "folders": ["/home/me/shared-tools"] }
```

Without that, a skill in such a folder counts as one whose files can't be found. If it has the name of a skill that is built into Claude Code, such as `verify`, it is taken for that one and let through.

In the subfolders of a project it looks 12 levels deep and into 5,000 folders at most, and not inside `node_modules` or a Python virtual environment. Skills that git tracks are found anywhere, unless they are in a submodule. When a name is also that of a built-in skill, nothing was found, and neither all folders nor git's list of files could be searched, you are asked. A skill with such a name that git does not track, and that lies beyond these limits, is missed without a question.

**Working on a skill yourself?** Every edit is a change, so you would be asked again and again. `patient-zero trust ./folder` stops that. In a folder you trust, a skill that is too large to read in full is not blocked. Malicious files are still blocked, in `node_modules` too. There is one exception: when the folder you trust is itself both the skill and a git repository, its `node_modules` is not read, as long as git tracks nothing in it. Other skills inside that folder are still read in full, because they can come from anybody.

For MCP servers, the approval belongs to the place the server is configured in, so two with the same name don't mix. For a plugin, that is the plugin and its marketplace: a new version with the same server is not asked about again, a plugin of the same name from another marketplace is. It covers the launch command, address, headers, environment settings and the local script it starts. Keys and passwords are left out, so changing one doesn't ask again. Files that the script loads are not followed. An unpinned package, such as `npx some-server`, can change without anything on your machine changing, so the question says when that is the case.

The guard also asks before a command changes Claude Code's own settings files.

`revoke` also forgets everything you allowed in the last day, so nothing brings the approval back. An MCP server whose settings can't be found is remembered like a skill without files.

Claude cannot approve anything itself: `patient-zero approve`, `trust` and `install-guard --remove` need a terminal. Two things keep Claude away from the approvals. The guard stops commands that run these, or that change files in `~/.patient-zero`, also when the path is a pattern such as `~/.patient*`. And `install-guard` adds the rule `Edit(~/.patient-zero/**)` to `permissions.deny` in your settings, which Claude Code applies to its own tools for writing files. If you remove that rule, those tools can change the approvals, because the guard only looks at commands. Neither can stop a script that Claude writes and runs from changing that file.

### The second opinion in the guard

`patient-zero install-guard --ai` adds the [AI second opinion](#the-ai-second-opinion) to the guard's questions. Running `install-guard` without `--ai` turns it off again. `--ai-model` and `--ai-command` work as they do for `check`.

- **It runs only when you are about to be asked** about a skill, command, plugin or install source that is new or has changed. Not for anything approved, trusted, blocked or only looked at. MCP servers have no files to read, so they get no opinion.
- **It only adds lines to the question.** What the guard decides is settled before the model starts.
- **It gets 60 seconds**, or less when the download took long. If it fails or is too slow, you are still asked, and the question says "No opinion". When one command involves many things, three are read at a time.
- **An opinion is remembered for a day**, by the hash of every file, so being asked again does not run the model again. A failed one is not remembered.
- **The choice is in `~/.patient-zero/config.json`**, for your account only. Projects cannot set it, and the guard stops Claude from changing it. If the file is damaged, the second opinion is off.
- **Your own program is started in an empty folder**, so that a project cannot put another program with the same name in its place. Use full paths in `--ai-command`.
- **The guard does not check its own reviewer.** The Claude Code it starts has no tools and no commands, so there is nothing in it for the guard to ask about, also with `--managed`.

In `claude -p` scripts nobody sees the question, but the model is still asked.

## Packages and lockfiles

A package is compared by name and version with OSV.dev and the bundled list. Both only know the public npm and PyPI registries.

**What a lockfile downloads counts, not what it says.** An entry can be called `left-pad` and point to the address of another package. patient-zero then checks the other package and reports the entry as `PZ-lockfile-address` (medium). An alias, which gives a package another name on purpose, is fine when something asks for it: the project's `package.json`, an override, or another package in the lockfile.

**What is not checked is listed**, under "Not checked" in the report and `not_checked` in the JSON. It does not change the exit code:

- Packages from a repository, a web address or a file. When the file has the name and version of a package, as on a private mirror, that package is looked up as well. It still does not count as checked.
- Python packages without an exact version, and included files outside the scanned folder.
- Packages from another registry, beyond their name. A mirror usually serves the same package, but nobody can tell from here. In `requirements.txt` this goes for every package when the file names another server (`--index-url`, `--extra-index-url`, `--find-links`). pnpm does not write down which registry it used, so a scan cannot say this for `pnpm-lock.yaml`.
- Packages that an MCP server or hook starts, when their version is not known, the public registry does not have them, or the command names another registry.
- What an MCP server or hook downloads, when the command does not say which package it is, as in `npx $SERVER`.

When a lookup fails, that is an error and exit code 2.

What a scan of a lockfile cannot see:

- **A package that was added openly.** Somebody who changes a lockfile can also add a package under its own name, or change what another package asks for. It is then looked up like any other, but nothing says that it was not there before.
- **A renamed package deeper in `pnpm-lock.yaml`.** pnpm writes down what your own `package.json` files ask for, but not what the packages below them ask for. The package that is really downloaded is looked up in any case.
- **Registries set in environment variables**, such as `UV_INDEX_URL` or `npm_config_registry`.

**For MCP servers and hooks**, the package is taken from `npx`, `npm exec`, `pnpm dlx`, `yarn dlx`, `bunx`, `deno run npm:...`, `uvx`, `uv run --with` and `pipx run`, also when options come first. Without an exact version, the registry is asked which one would run now. Offline, only exact versions and names that are always malware can be recognised. What a script or project lists for itself, such as the dependencies `uv run server.py` installs, is not looked at here.

### How `install` works

It copies the manifests, lockfile, workspaces and registry settings of the project to a temporary folder, and lets npm or pnpm work out the packages there without running scripts. Then it checks them and hands over to the real install. Your own npm settings count as they do for the real install, so with `package-lock=false` the lockfile is left out of the check too.

It stops with a reason when that copy would not tell the truth:

- **Another registry.** A project's `.npmrc` can send every request to a server of its own. That server is not asked, and gets no login, unless it is in your own settings or you add `--allow-registry`. A registry for one scope (`@acme:registry`) only matters when a package of that scope is used.
- **A web address or repository**, unless the project has that package installed already, from the same address and with the same contents. To accept one, install it with your package manager first. The hash in the lockfile tells whether the contents are the same. Without one, nobody can say what npm gets if it downloads the package again, so the install stops then too.
- **Settings that run a program or change downloads**, such as `git`, `script-shell`, `cache` or `https-proxy` in the project's `.npmrc`. Move those you need to your own settings.
- **Code that changes the outcome**, such as `.pnpmfile.cjs` or `configDependencies` in pnpm. It is not run, so nobody can say what it does.

Limits:

- **npm works out the packages a second time** when it installs. A version published in between is not checked.
- **Code that is in the project itself**, such as a workspace's own install script, is not reviewed. Run `check` on a project you don't trust.
- **`npx patient-zero` inside a project follows the project's `.npmrc`**, so its registry decides what runs under that name. Install patient-zero globally, or start it from another folder.
- **Examples and templates in a workspace** may name packages that are not there. Only the folders npm installs for have to be complete.
- **pnpm support is tested with a stand-in for pnpm**, not with pnpm itself. The rules for `yarn.lock`, `bun.lock` and `pnpm-lock.yaml` were tried on such files, not with yarn, bun and pnpm.
- **yarn is not supported.** It stops and says so.

## What it can miss

- **Rules can be evaded.** Someone who studies them can write around them. Trail of Bits [bypassed several skill scanners](https://blog.trailofbits.com/2026/06/03/the-sorry-state-of-skill-distribution/) in 2026, and this one is no exception in principle.
- **Commands can be spelled in ways these rules do not follow**: put together from variables or quoted pieces, unpacked from an archive, renamed before they run, downloaded by the script's own code, encoded twice, or described in plain words.
- **Instructions hidden in other formats**, such as a `.docx` or an image, are not read. The summary lists them as "Not read".
- **What you check may not be what you install.** A site can change its files between the two, and Claude Code refreshes a marketplace before it installs from it. For repositories, `check-skill` prints the commit it checked.
- **The guard sees commands, not effects.** A script that downloads a skill on its own is not noticed until the skill is used. A command that goes over a whole project, such as `find . -name "*.sh" -exec sh {} \;`, is not traced to the skills in it. Neither is a command whose text is put together by a program, decoded, or read from a file, and a copy of a skill's file elsewhere is no longer part of the skill.
- **Plugins, mods and MCP servers you add yourself** can start before the guard gets a say.
- **A mod that is already running** can overrule the guard and hide its warnings. See [Mods](#mods).
- **A plugin named with `--plugin-dir`** is not listed at the start of a session, because hooks are not told about it.
- **A folder that is downloaded and copied in the same command** does not exist yet when the guard looks. A mod in it is reported when the next session starts.
- **A project that sets `disableAllHooks`** switches the guard off, unless it was installed with `--managed`.
- **Malware already running as you** can edit the approvals file. The guard protects the door, not a house that has been broken into.

So prefer skills from publishers you know, and read `SKILL.md` before you install.
