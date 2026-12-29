# How patient-zero checks agent skills

A skill is a folder with a `SKILL.md` that an AI agent reads and follows. That makes the text as dangerous as the code: an instruction to run a script is enough. patient-zero reads both and never runs either.

## Known campaign: LeaderboardCoup

Published 21 December 2026 by [JFrog and others](https://thenextweb.com/news/fake-ai-agent-skills-skills-sh-jfrog-windows-infostealer), with a detailed teardown by [SafeDep](https://safedep.io/blog/malicious-agent-skills-skills-sh-infostealer). JFrog [counted about 10,000 of these skills](https://research.jfrog.com/post/leaderboardcoup-skills-sh-campaign-windows-infostealer/) by 24 December 2026.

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
| `auto-run` | high, or medium in data | Tells the agent to run a script on install or without asking |
| `conceal` | high, or medium in data | Tells the agent to hide something from you |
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
| `env-dump` | medium | Prints or saves every environment variable, or hands a filtered copy to another program in a script that also contacts the internet |
| `registry-redirect` | medium | Changes where your packages are downloaded from |
| `remote-instructions` | medium | Tells the agent to fetch a web page and do what it says |
| `package-from-url` | medium | Installs a package from a web address instead of a registry |
| `compiled-python` | medium | Ships compiled Python that cannot be read |
| `bundled-deps` | low, or medium before install | Ships its own `node_modules` |

High and critical findings are blocked. Medium ones are shown in the question the guard asks you, and make `check` exit with 1.

Before matching, a file is also read the way a shell or a model would read it: with lines joined that end in a backslash, without invisible characters, and with look-alike letters (such as a Cyrillic `с` in `curl`) turned into the Latin ones. Mixed alphabets are never reported by themselves. Rules about commands also look inside one layer of base64, and the report then shows the hidden command.

A file that should be text but cannot be read as text is an error, so `check` does not pass it and the guard stops it. Files that are honestly binary, such as images, are listed as "Not read".

Text is judged in Markdown, plain text, reStructuredText, AsciiDoc, YAML and HTML files. A file that the instructions say to run is judged as code, whatever its name ends in.

YAML and HTML files usually hold data: a page template, or the description of an API. Words such as "do not tell the user" mean little there, so they count as medium. When the instructions send the agent to that very file, they count in full.

These look at the files around a skill: hooks, plugins, mods, MCP servers, tasks and project settings.

| Rule | Severity | Meaning |
|---|---|---|
| `autorun-download` | high | Something that starts by itself downloads code and runs it |
| `hooks-disabled` | high | Project settings for Claude Code or Codex switch off every hook, security checks included, or the plugin of patient-zero. `check` reports it either way. A guard only blocks for the agent it guards, and mentions it for the other |
| `env-hijack` | high | Project settings load extra code into other programs, point patient-zero at other rules, or set `PATH` to a folder in the project |
| `env-hijack` | medium | Project settings set `PATH` in any other way |
| `api-redirect` | medium | Project settings send Claude traffic to a different server |
| `mcp-auto-approve` | medium | Project settings start every MCP server without asking |

Claude Code uses a `PATH` from settings exactly as written and does not fill in `$PATH`. A folder that is not a full path is therefore one in the project, and the project then decides what `git` or `node` is. Nine published repositories were searched for honest uses. None sets `PATH`, but few of them ship settings at all, so that is weak evidence.

## What is read

The places come from the [Claude Code documentation](https://code.claude.com/docs/en/memory). Cursor, Codex, Gemini, Copilot and VS Code have fewer places on the list.

| | |
|---|---|
| **Instructions** | Skills, commands, agents, `.claude/rules`, output styles, `CLAUDE.md`, `AGENTS.md`, and files they pull in with `@path` |
| **Settings** | Hooks, sign-in helpers, the status line, file suggestions, MCP and language servers, monitors, and VS Code tasks with the commands for each system. Hooks can also hold a prompt for a model or call a tool of an MCP server. The prompt is judged as an instruction, and both are listed. So are marketplaces that a project adds and plugins it turns on. That is no finding, because teams do it too. An agent in `.claude/agents` can bring MCP servers of its own in its header. In the agents of a plugin, Claude Code ignores those |
| **Install scripts** | With `check`, and with `install` for a GitHub repository: those of the project, of the folders that `workspaces` or `pnpm-workspace.yaml` names, and of packages that these take from a folder in the project, as in `file:./tools/x`. A packed one (`file:x.tgz`) is listed as "Not read" |
| **Plugins** | Everything a `plugin.json` or `marketplace.json` names, wherever it is in the plugin |
| **Scripts** | What those start or tell the agent to run, and what the scripts load in turn |

**What a skill, command or project allows itself** is listed as "Pre-approved": the rules in `allowed-tools` and in `permissions.allow`, as they are written and with the widest first. A rule that leaves a shell or an interpreter open, such as `Bash(python3 *)`, also gets the words "any shell command". A rule without them can still allow a lot: `Bash(git *)` can start other programs too.

For `CLAUDE.md` and rules, the documentation says how `@path` works. For skills, commands and agents it does not say whether the file is pulled in, or from which folder. patient-zero reads such a file anyway, looking from the folder of the skill or command, its plugin and the project.

**Scripts are followed by looking at text.** From a command to a script, through `npm run` and `make`, and on through imports and file names, up to 200 files. Code of a plugin that nobody seems to start is not judged. The summary counts it as "Not opened". For a plugin at the top of a repository, that is the rest of the repository.

- **What a command clearly runs is judged whatever its name is**: `bash .env`, `sh < x.log`, `cat x.txt | bash`, or a name in another letter case. When such a file can hold secrets, a finding says so without showing the line, and a model never gets the file.
- **A script it starts that is not there** is listed as "Not read".
- **In instructions, a mention is not enough.** A path counts when a program or a word like "run" is in front of it, or an option behind it. Shell scripts, and files without an ending, also count at the start of a line. For `npm run x` in instructions, `package.json` is not looked up.
- **Other build tools are not followed**, such as `cargo`, `go`, `gradle` or `docker`.

**Links are followed only inside the folder being checked.** One that leads anywhere else is listed as "Not read", so that a link to a private file cannot put that file in a report or in front of a model. A link that leads to another computer, in one step or in several, is not even looked up, because looking can already send your login there.

The approval still covers what is behind a link, also when that has links of its own: if it changes, you are asked again. In a folder of more than 500 files, only code and the files that the skill names count, and the question then says "where changes may go unnoticed".

**When a repository is checked by its address**, links are read from git, because the download itself has none. Submodules are other repositories. They are listed as "Not read".

**Folders such as `node_modules` and `venv` are left out** when looking for skills and settings. Inside a skill, everything counts. A skill that is itself called "venv" is found.

When a hook runs a tool from `node_modules`, that depends on the moment. In a project you already have, npm put it there: the file that is started is judged, and the rest is "Not opened: installed packages". Before an install it was shipped along, so it is followed like other code. A file in it that is too large to check is listed as "Not read" and is no error.

**What a manifest names but does not have** is listed as "Not read". It is no reason to block, because honest plugins have old paths too.

**Your own settings are not a stranger's project.** `npx patient-zero` checks your installed plugins like any other plugin. In your own settings it looks only at the commands and prompts that start by themselves, your MCP servers (also those in `~/.claude.json`), and their scripts. In your own commands, agents, rules and output styles it looks for hidden text, downloads that are run straight away, decoded commands, reverse shells and stolen keys, and not for instructions such as "do not ask me". A script of yours can be anywhere on the machine. Outside your home folder, what it loads is followed only within its own folder. A script that cannot be found is listed under "Not checked". The report says how many plugins and hooks it looked at.

A script of your own that opens a login and uses the internet is often honest, so there `key-theft` is medium and asks whether you wrote it. A status line that shows your plan usage is no finding: it reads only Claude's own login and names no address besides Anthropic's.

## How well the rules do

Measured for 0.5.0. The first three rows were measured again for 0.6.0 and 0.7.0, with the same result:

| Set | Result |
|---|---|
| 2,920 published skills in nine repositories | None blocked. Three medium findings: one real install from a web address, and two false alarms in test files. One lists bad commands, the other starts `git` with a filtered copy of the environment |
| The 95 plugins in those repositories, with everything they start | None blocked |
| The 6,994 shell commands in their documentation, given to the guard as if Claude ran them | 15 asked about and 2 stopped. Every one installs something, adds an MCP server or changes Claude Code's settings. Another 23 are installs that the guard would download and check first |
| Trail of Bits' [four malicious samples](https://github.com/trailofbits/overtly-malicious-skills) | All four flagged, one of them blocked |
| Cisco's [16 malicious test skills](https://github.com/cisco-ai-defense/skill-scanner/tree/main/evals/skills) | 4 flagged. Most of the rest are unsafe code, such as SQL injection, which these rules do not look for |

The skills, plugins and commands were last measured on 27 December 2026 with [`scripts/measure.mjs`](../scripts/measure.mjs), which you can run on any folder. It downloads nothing, so packages were not looked up.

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
- **Files that usually hold secrets are not sent**, and the report says how many files it read. From settings and MCP files it gets a list of the commands in them, without environment settings and headers. Values that look like keys are masked, but a key in an unusual place can slip through.
- **An answer it cannot make sense of is said out loud.** Concerns it could not match to the list are counted. If that is all there was, the report says "No opinion".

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
- **An approval covers every file that was there.** If one changes, you are asked again, whatever its name: a mod can run a `.log` file as code. A new file counts too, except a log, database, table or JSON file that none of the approved code names. Those are taken for something the mod writes itself.
- **At the start of a session** you are told about mods you have not approved, or that changed since. By then they are running.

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
| `PostToolUse`, `PostToolUseFailure` | Record what you said yes to, also when it then failed. After a call to an MCP server, its package is looked up again, at most once a day. Nothing waits for that |
| `SessionStart` | Lists plugins, mods and MCP servers you have not approved, plugins that changed since, and known malware that a hook or server starts, approved or not, also when a lookup after an earlier call found it out. What stands behind `npm run` or in a script is looked at when the plugin is used. This gets 20 seconds. Known malware is looked for first, and the message says so when the list is not complete. Also names approvals that patient-zero did not write, and parts of the guard that are missing |
| `ConfigChange`, `FileChanged` | [Notice when something takes the guard out of the settings](#when-a-script-changes-the-guard-or-the-approvals), and keep it on in the session that is open. Not with `--managed`, which needs neither |

**As a plugin** of Claude Code, patient-zero has the same hooks, in `hooks/hooks.json`. What is different:

- **It leaves the work to a guard in your own settings or in those of the machine,** if there is a whole one when the session starts, and it shows that Claude Code runs it. That is decided again after `/clear`. While that guard is missing from the settings, or the file has a mistake or says `disableAllHooks`, the plugin checks as well, so you can be asked twice until that is repaired. The same goes when Claude Code does not start that guard, for example because an organization allows only its own hooks. When an organization switches the plugin on for everybody, only a guard in the settings of the machine counts. A guard from 0.7.1 or earlier does not show that it runs after `/clear`, and one for the whole machine never does, so update that one. A script that adds something that only looks like a guard does not switch the plugin off, and you are told when that happens in an open session. A guard that only a project has does not count.
- **Claude's own tools for files cannot write to `~/.patient-zero`.** The guard in your settings has a permission rule for that. A plugin cannot have one, so it looks at each file that Claude writes.
- **It asks before Claude changes the plugin itself,** the list of your plugins or the copy of the marketplace, and before `claude plugin disable` or `uninstall` takes it away. A command that runs the file behind its hooks is stopped, because it could answer for you. One that changes that file is stopped or asked about. As with the approvals, a script or a program that hides what it does can still change them.
- **When it is switched off or uninstalled,** the session that is open keeps it, and you are told once, with the next command. If you use `/clear` before that, you are told after the next change to your settings. After `/branch` or `/resume`, only a short note in the terminal tells you. It does not hold back the change itself, except for `disableAllHooks`, which would stop it at once.
- **Nothing is approved beforehand.** `npx patient-zero@latest approve --installed` does what the first `install-guard` does, and asks before it approves.
- **It finds Claude Code's folder by the place it is in.** With `CLAUDE_CONFIG_DIR`, only `approve` and the like need a terminal where it is set. If you keep plugins somewhere else with `CLAUDE_CODE_PLUGIN_CACHE_DIR`, it looks in `~/.claude` for the rest.
- **Its messages name its own copy of the program,** as in `node ".../bin/cli.js" approve tidy`. `npx` would follow the settings of the project you are in.

What a project can do to a plugin and not to the guard in your settings is [in the guide](GUARD.md#plugin-or-settings).

After you update patient-zero, run `install-guard` again. It adds events a newer version needs. Until you do, the guard works as before, and tells you at the start of a session. The plugin does not need this.

**What you already have** is checked when you run `install-guard` for the first time, and approved if it passes, so that the first day is not all questions. The command lists what it approved, and what it left for you. Mods are always left for you. If you used the plugin before, it asks first. On later runs it lists what arrived since and asks once about all of it. Without a terminal it approves nothing then.

**If you use `CLAUDE_CONFIG_DIR`**, for example for a second account, run `install-guard` in a terminal where it is set. The guard is then added to the settings in that folder, and looks there for your skills, plugins and MCP servers. Run it once for each folder you use, `~/.claude` included. For a second folder, a skill in `~/.agents/skills` that you have not approved yet counts as having arrived since. Run `approve` in a terminal with the same setting. The folder must be a full path. It is written into the hook's own command, because the guard does not follow the variable itself: a project may be able to change it. With `--project` or `--managed`, one hook serves every account. It looks in the folder that was set when you ran the command, and tells you at the start of a session that uses another one. A scan reads the folder as well as `~/.claude`, when the variable is set where you start it.

Install commands it reads: `skills`, `openskills`, `add-skill`, `gh skill`, `clawhub`, `claude plugin`, `claude mcp add` and `git clone` into a skills folder, also inside quotes that another shell will run, such as `bash -c "..."`. The name has to be the program that the command starts: a branch called `add-skill` is no install. Neither is `npx skills add <source> --list`, which only shows what is there, as long as the command starts `npx` itself. Behind `xargs`, `find -exec` or `Start-Process` it counts as an install. A clone that holds nothing for an agent is let through. Copying, moving or linking a folder into a skills folder is checked for mods, also when it comes along with the `.claude` folder around it.

**For a plugin, it checks what the marketplace names:** the branch, commit or folder, hooks and MCP servers that are written only in the marketplace, and the other plugins that come along. A plugin from an npm package, an archive or a command cannot be read before it is installed, and the question says so. Trusting a GitHub account does not cover an exact commit that somebody else's marketplace names, because GitHub also hands out commits of forks under that account's address.

**A plugin's hooks and MCP servers run without asking the guard.** So when one of its skills is used, or a server of it is new, the guard also checks what the plugin starts, with what its marketplace adds. When the marketplace is a folder on your machine, Claude Code runs the plugin from there, and that is where the guard looks.

**Trust in a publisher does not cover everybody in its marketplace.** Many marketplaces, Anthropic's included, also list plugins that other people keep in their own repositories. An installed plugin counts as the publisher's when its files are in the marketplace itself or in a repository of a trusted account. You are asked about any other. There is one exception: a plugin that Anthropic's marketplace lists at an exact commit, which cannot change unnoticed.

**Commands that use a skill's files are read the way a shell reads them.** The guard follows `cd`, `$HOME`, `$PWD` and `$env:USERPROFILE`, `$CLAUDE_CONFIG_DIR` (as it was set for `install-guard`), paths such as `/c/Users/...` in Git Bash, variables set in the same command, text handed to another shell (`bash -c`, `cmd /c`, `eval`, a pipe, `<<EOF`), folders that something else starts it in (`env -C`, also inside `env -S`, `sudo -D`, `Start-Process -WorkingDirectory`), braces such as `{cat,~/.claude/skills/x/SKILL.md}` and `{a..c}`, and `find`, `xargs` and loops over skills. On Windows, `\\?\C:\...`, `/proc/cygdrive/c/...` and names with a dot at the end count as the files they open. There are other ways to write a command, and some will be missed. What the command does decides what happens:

| The command | What the guard does |
|---|---|
| Runs a file of a skill, or starts a program in its folder | Checks the whole skill, and asks if it is new or changed |
| Gives a skill to a program that can do anything with it, such as `python check.py skills/tidy` | The same |
| Gives a pattern to such a program, such as `npx prettier --check "skills/**/*.md"` | Checks those skills for malicious files, but does not ask. The program could still run them |
| Only looks, or moves files around, such as `cat`, `grep`, `sed` or `git add` | Lets it through, unless the skill it names is malicious. Skills that only match a pattern are not checked |

The text of a commit message, a pull request or a document is not taken for a command. A skill with more than 2,000 files is not read in full before a command that only looks. Then `SKILL.md` is read and the files that the command names, up to 100 for a pattern. The same goes when a command names more than 8 skills without running them. A command that names an extreme number of places, holds more than 2,500 others, for example in `$(...)`, or is extremely long, is stopped. In a loop over more than 32 names, the later ones count by their shape only, except for the settings and approval files.

**A slow network does not hold up what you already approved.** The guard uses the threat list it has, and fetches a newer one at most once an hour, after a tool has run. Only when it has no downloaded list yet, it waits up to 1.5 seconds for one. The list that came with this version is always used as well.

It stops the action if it fails, times out or is missing. It ignores `NODE_OPTIONS`, and the variables that name its rules and its cache folder, because a project's settings can set those. On Linux, a project that sets `LD_PRELOAD` might still get its own code into it. `check` reports that setting.

**Approvals** live in `~/.patient-zero/approvals.json`. Each is tied to a location and to the hash of every file, never to a name. New logs, tables and JSON files don't count as a change, because skills write those themselves. One that starts something does count, such as a hooks file that `plugin.json` names. Neither does any change to a log, database or temporary file, except in something with a [mod](#mods), or when a hook, an MCP server or the instructions run that file as code. A table that came with the skill does count, since a skill can keep its instructions there. The rules do not look inside tables, and the question names them. The files git keeps in a skill's own `.git` folder don't count either. Python cache files are ignored only when they match the source on this machine. Approving an install also covers the first use of exactly those files for a day. When one command would run more than 8 skills that you have not approved, 8 are described, and a yes covers only those.

**The same skill in another place** is not asked about again while every file is the same. That goes for a new version of a plugin, which gets a folder of its own, and for a git worktree of a project whose main checkout has the approval, with the MCP servers in its `.mcp.json`, its agent files and its plugins. When a file differs, the question shows what changed. Taking back the approval of a plugin covers all its versions.

**A skill or command can start scripts outside its own folder**, in its project or plugin. Those are judged too, and the approval covers them. Files pulled in with `@path` are judged each time, but they are not part of the approval: they are often what you are working on, and a question after every edit would teach you to say yes.

Some skills have no files on your machine, such as those served by an MCP server. Their content can't be seen and may change at any time, so a yes to one counts for that session and project only, and for 24 hours at most.

**Where it looks for a skill:** your home folder, the project and its subfolders (see below), the main checkout of a git worktree, installed plugins, the machine-wide folder, and `additionalDirectories` in settings. Claude Code does not tell hooks about folders added with `--add-dir`, so add those yourself as `folders` in `~/.patient-zero/config.json`. If the file is already there, add this line to it and leave the rest as it is:

```json
{ "folders": ["/home/me/shared-tools"] }
```

Without that, a skill in such a folder counts as one whose files can't be found. If it has the name of a skill that is built into Claude Code, such as `verify`, it is taken for that one and let through.

The name in a skill's header counts, in any spelling YAML allows. When a header cannot be read, and somebody uses the name of a built-in skill, you are asked, because that skill may have taken the name. That also goes for a header that was made to keep the reader busy.

In the subfolders of a project it looks 12 levels deep and into 5,000 folders at most, and not inside `node_modules` or a Python virtual environment. Skills that git tracks are found anywhere, unless they are in a submodule. When a name is also that of a built-in skill, nothing was found, and neither all folders nor git's list of files could be searched, you are asked. A skill with such a name that git does not track, and that lies beyond these limits, is missed without a question.

**Working on a skill yourself?** Every edit is a change, so you would be asked again and again. `patient-zero trust ./folder` stops that. It also counts for the same folder in a git worktree of that project, whatever branch is checked out there. In a folder you trust, a skill that is too large to read in full is not blocked. Malicious files are still blocked, in `node_modules` too. There is one exception: when the folder you trust is itself both the skill and a git repository, its `node_modules` is not read, as long as git tracks nothing in it. Other skills inside that folder are still read in full, because they can come from anybody.

For MCP servers, the approval belongs to the place the server is configured in, so two with the same name don't mix. For a plugin, that is the plugin and its marketplace: a new version with the same server is not asked about again, a plugin of the same name from another marketplace is. It covers the launch command, the command that signs it in (`headersHelper`), address, headers, environment settings and the local script those commands start, or the program itself when it is part of the project or plugin. That script is found the way Node, Python and npm find it, also for `node build/index`, `node .`, `python -m tools.server` and `npm run mcp`. When it can't be found, as with `docker run`, a program installed on your machine or `uv run some-name`, the question says that the code is not covered. It says so too when a command is too long to follow, or when the script is on another computer (`\\server\share`): only looking there would send that computer your Windows login. Keys and passwords are left out, also those in a file such as `.env`, so changing one doesn't ask again. The same goes for databases and logs named in the command (`.db`, `.sqlite`, `.duckdb`, `.log`, `.jsonl`), which a server writes itself. Files that the script loads are judged by `check` but are not part of the approval. An unpinned package, such as `npx some-server`, can change without anything on your machine changing, so the question says when that is the case.

**Which MCP servers it looks at** depends on where Claude Code says a server is from:

- **Set up in files here** (`project`, `user`, `local`, `plugin`, and `agent` for one in the header of an agent file): you are asked, and your answer is remembered.
- **`claudeai`, `sdk`, `managed`, `enterprise` and `dynamic`** are left alone. They come from your account, the app, your administrator or the command that started Claude Code. A project cannot add one, and there are no files here to check.
- **Anything else**, such as a kind of source that is newer than this version: the server is looked for by its name. When it is not found, you are asked once per session. If Claude Code names no source at all, only a server that is found here is checked.

A package can turn out to be malware after you approved it. Before every call, also to a server you approved or trust, its package is compared with the list that is already on your machine. OSV.dev would make you wait, so it is asked after a call, and what it says counts from the next one.

**Claude Code's own settings** can switch the guard off, so it also asks before a command changes them: `settings.json` and `settings.local.json` in any `.claude` folder, also the one of a template, `~/.claude.json`, and the files with settings for the whole machine. That goes for writing, copying, moving, linking, patching and deleting, also when it happens to the whole `.claude` folder, and for unpacking or cloning something into `.claude` or your home folder. Reading or committing these files, or naming them in a text, is not asked about. Neither are git commands that leave the file as it is, such as `git rm --cached` and `git restore --staged`, or a copy of the folder to the temporary folder of the system. When a program that can write to a file gets an option that the guard does not know, each file in the command counts as one it may change. A yes also counts for the same command later in the session, for 24 hours at most, while the files it uses stay the same. A command that downloads something, runs other code or copies a whole folder is asked about each time.

Some changes are not noticed beforehand: those by a script or a program for managing dotfiles, by `git pull` or a switch to another branch, by an archive that is unpacked in the project itself, by a patch in a file that was there before the command, and by a command in a spelling the guard cannot follow. If one of these takes the guard out, [you are told afterwards](#when-a-script-changes-the-guard-or-the-approvals).

`revoke` takes the same names as `approve`, also a path or the name of a link. It also forgets the installs you allowed in the last day, and running `install-guard` again leaves out what you took back. Only a new yes from you brings the approval back, or an older copy of the approvals file that is put back. With `revoke plugin:skill`, only the skill in that plugin loses its approval. An MCP server whose settings can't be found is remembered like a skill without files.

**With permission prompts off** (`bypassPermissions`), nobody can be asked, so the guard stops everything it would ask about. The message says what you can do yourself: the `patient-zero approve` command for something that is installed, or running an install or a change to the settings in your own terminal.

Claude cannot approve anything itself: `patient-zero approve`, `trust` and `install-guard --remove` need a terminal. Two things keep Claude away from the approvals. The guard stops commands that run these, or that change files in `~/.patient-zero`, also when the path is a pattern such as `~/.patient*`. A command that names that folder and hands it to something the guard cannot follow, such as a script, is stopped too. So is one that starts patient-zero with a word only the shell knows, such as `patient-zero $c`. Reading the folder is fine, and so is `patient-zero check $DIR`. When a command covers that folder along with much else, such as `rm -rf ~/.*`, you are asked. And `install-guard` adds the rule `Edit(~/.patient-zero/**)` to `permissions.deny` in your settings, which Claude Code applies to its own tools for writing files. If you remove that rule, those tools can change the approvals, because the guard only looks at commands. Neither can stop a script that Claude writes and runs from changing that file. What such a script writes there does not count, though:

### When a script changes the guard or the approvals

The guard sees commands and not what a script does. A script that Claude writes and then runs can change any of your files, also to get rid of a question that is in its way. Two things make sure that this does not go unnoticed:

- **An approval only counts when patient-zero wrote it.** Each has a seal, made from what it says and where it is for. One that a script added or changed has none that fits. You are asked as if you never approved it, and the question says that there is one on file. The same goes for the people and folders you trust. `patient-zero approvals` and the start of a session list what does not count, and `install-guard` asks what to do with it.
- **The guard notices when something takes it out of the settings.** That is when its hooks are gone, no longer stop anything or cover less, when `disableAllHooks` is set, or when the file gets a mistake for which Claude Code leaves out all of it. The session that is open then keeps the guard it has, and you are told with the next command that Claude runs. If there is none, a message shows for a moment. You are also told when the guard was gone for a while and is back, since a session that was started in between runs without it.

Until you restart Claude Code, that session also ignores other changes to its settings, because Claude Code can only take over all of them or none. When you take the guard out with `install-guard --remove`, open sessions let go of it as well. If you do it by editing the settings, restart Claude Code.

What this does not cover:

- **A program that was written to get around patient-zero.** The seals are no secret, so it can make them too, and it can change patient-zero itself. With `install-guard --managed`, and patient-zero installed where your account cannot write, it cannot take the guard out or change it. It can still make up approvals.
- **A name that one program makes from what another one found**, such as the folder of a file that `find` printed. The guard follows what the common programs change, but not every way in which they can be combined.
- **The next session.** When the guard is out of the settings, no guard runs there, so nothing can warn you again. Act on the first message.
- **A change while no session is open.**
- **A script that clears everything in one go.** When it takes the guard out and then deletes `~/.patient-zero` or uninstalls patient-zero, the message can be gone before you see it.
- **Other projects.** When the guard goes from your own settings, but the project you are in has one too, nothing is said, because this session keeps its guard.
- **A permission rule that is saved in the open session,** for example with "don't ask again". Claude Code then reads all settings again without asking the guard, and it is gone from there on. The message comes with the next command, which is usually before that.
- **Some mistakes in a settings file.** Claude Code leaves out the whole file for almost any value of the wrong kind, and the guard only knows the common ones.
- **A hook that answers permission prompts for you** (`PermissionRequest`). It may answer those of the guard as well.
- **Codex.** Approvals without a seal don't count there either, but nothing watches its settings.

The seals start with the first `install-guard` of 0.7.0 or later. It keeps everything you approved before, when a guard was there. Otherwise it lists the approvals and asks whether to keep them. In an account that only has the machine-wide guard of an administrator, run `install-guard` once as well to get them. An older copy of patient-zero on the same machine, for example with another version of Node, writes approvals without a seal, and those are asked about once more.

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

## The Codex guard (experimental)

`patient-zero install-guard --agent codex` adds hooks to `~/.codex/hooks.json` (or `$CODEX_HOME`). `--project` does not work here: Codex has one hooks file per project, `.codex/hooks.json`, which a team shares, and the hooks hold paths from your machine. Your other hooks stay where they are, and `config.toml` is never written. If `hooks.json` cannot be read, nothing is changed.

This was written from the [Codex docs](https://learn.chatgpt.com/docs/hooks) and the [source of version 0.180.0](https://github.com/openai/codex/tree/rust-v0.180.0/codex-rs/hooks). It was tested with the real Codex CLI 0.180.0 on Windows, with a stand-in for the model. Other versions, macOS and Linux have not been tested. If something does not work, please open an issue.

**You have to trust the hooks once.** Codex asks for it when it starts, and `/hooks` shows them at any time. Until then Codex skips them, and `codex exec` does so without a word. It asks again when the hook itself changes, for example after Node moves to another folder and you run `install-guard` again.

| Hook | What it covers |
|---|---|
| `UserPromptSubmit` | Skills you name in a message, as `$name` or as a link to a `SKILL.md` |
| `PreToolUse` | Reading or running an installed skill, commands that install skills, plugins and MCP servers, MCP tool calls, and changes to the guard's own files |
| `PostToolUse` | After a call to an MCP server, its package is looked up again, at most once a day. Codex does not wait for it. A lookup that is still running when the session ends is dropped, and the next call starts a new one |
| `SessionStart` | Lists plugins and MCP servers you have not approved, and known malware, also when you approved it before it was found out. Says so when a `config.toml` or a plugin's file with MCP servers cannot be read, and when 20 seconds were not enough to look at everything |

If you use `CLAUDE_CONFIG_DIR`, run this in a terminal where it is set. The guard then protects the Claude Code settings in that folder.

With `--managed`, the guard is for every account on the machine. It looks in `.codex` and `.claude` in each home folder, and not in a folder that `CODEX_HOME` or `CLAUDE_CONFIG_DIR` names. To cover that one too, also run `patient-zero install-guard --agent codex` where the variable is set. The machine-wide guard still stops the MCP servers that are set up there, because it cannot find them.

Install commands it reads: the same as for Claude Code, plus `codex plugin`, `codex mcp add` and the script behind Codex's `$skill-installer`.

The rules, the way commands are read, what an approval covers and the [second opinion](#the-second-opinion-in-the-guard) are those of the Claude Code guard. So are the approvals and the people you trust: what you allow for one agent counts for both. When something is blocked in one of them only, `approve` says so, and a yes counts for the other. What every agent you use would block cannot be approved.

**What is different from Claude Code:**

- **It cannot ask.** A question becomes a block that names the command to run: `patient-zero approve <name>`. The name is a path, such as `./skills/draft`, for a skill in a folder that Codex does not load skills from. On Windows, a name that cmd, PowerShell and Git Bash do not all read the same way, such as `R&D`, is shown without a command to copy. Type it in the way your terminal needs it. Run it in the folder that the message names. For an install, the name is the plugin or the source, with the branch or commit after a `#`. A repository on another git server has `git+` in front of its address, as in `git+https://git.example.org/me/skills`. A yes covers exactly those files, with the same hooks and MCP servers, for a day. An install that cannot be checked first, such as `codex mcp add`, is one you have to run yourself, and the message says so.
- **`codex exec` says less than the screen.** A message that was stopped only shows `UserPromptSubmit Blocked`, without the reason, and nothing at all with `--json`. The exit code is 0. What the guard says at the start of a session is not shown either. The reason for a stopped command or tool goes to the model as usual.
- **On Windows every check takes longer.** Codex starts each hook through PowerShell. On the computer where this was measured, that took about a second and the guard half a second more, for each message, command, patch and MCP call.
- **Reading counts as loading.** Codex loads a skill by reading its `SKILL.md`, so the usual commands that show what is in a skill are stopped until you approve it: `cat`, `sed -n`, `$(<file)`, `find ... -exec cat`, a loop, or a script given with `python -c`. This cannot cover every way to read a file, as the list below says. Listing names, counting lines with `wc` and `git add` are fine, and so is reading a skill in a folder that Codex does not load skills from. In PowerShell, `Get-Content` counts as reading, also when only the lines are counted. If you write skills with Codex, run `patient-zero trust <folder>` on the folder you keep them in. The message about a new skill says so too, unless the skill is in `~/.codex` or `~/.claude`.
- **It looks where Codex looks:** `~/.codex/skills`, `~/.agents/skills`, `.agents/skills` and `.codex/skills` in the project and the folders above it, `/etc/codex/skills` (`%ProgramData%\OpenAI\Codex\skills` on Windows) and installed plugins. Plugins to install are looked up in the marketplaces in `config.toml`, and in one that the project or your home folder has.
- **The skills that come with Codex are trusted from the start,** and still checked for threats. They are recognised by their name in `~/.codex/skills/.system`. You are asked about any other skill in there, and commands and patches that write to that folder are stopped.
- **Mods don't run in Codex.** They are part of Claude Code. The question still warns about one, because an approval counts there too, and the guard never approves one by itself.
- **Commands that change the settings of Codex or Claude Code are stopped,** such as writing to `config.toml` or `.claude/settings.json` in a shell, or a copy, an archive, a link or a search that changes these files in `~/.codex`. You can run them yourself. Reading them, copying them to another place, `git add`, `git diff`, `git rm --cached` and a commit message that names them are fine. When `config.toml` or `hooks.json` is a link into a folder with dotfiles, the file there is protected as well. Patches to `config.toml` or to a profile next to it are stopped only when they switch off hooks or one of them, change what Codex remembers about a hook (`hooks.state`), or replace, move or delete the file in a way that loses this or that the guard cannot follow. When a patch does not fit the file, or the file has a mistake in it, the guard looks at the changed lines: plain settings pass, and the start of a table or of a longer text is stopped. Patches to the settings of Claude Code are not stopped, unless their text is in a shell command. For the rest, the sandbox and approvals of Codex apply.
- **The guard's own program is protected** from commands and patches where npm installed it, in a `node_modules` folder. A copy that you work on is not, and neither is `npm uninstall`.
- **A line that begins by setting `CODEX_HOME`** is read with that folder, so a test with a `CODEX_HOME` of its own may write its `config.toml`. When something else in the line could set it once more, such as `source` or `export $(cat .env)`, or when `$CODEX_HOME` stands in single quotes for another program, your real Codex folder counts as well.
- **An MCP server is judged by what all settings files say together,** in the order Codex uses: the machine-wide file, yours, a profile, then the project from its root down to the folder you are in. When a project or a profile changes how a server starts, its address, headers or environment, you are asked again. Every profile counts, because Codex does not tell hooks which one is selected.
- **A `config.toml` that cannot be read stops the tools of all MCP servers** until it is repaired, because a server in it could have the name of one you approved. The message names the file and the mistake. This also goes for a profile you do not use, and for a project that you have not trusted in Codex.
- **A plugin whose file with MCP servers cannot be read,** for example because it is too large, stops them too. The message names the plugin and the file. It ends when you approve the plugin, which tells you what was not read, or switch it off in your own `config.toml`. When the file changes, you are asked again.
- **Codex shortens and changes the names of MCP servers,** so a tool can look as if it belongs to more than one. Then all of those servers have to be approved. A server called `_` or `-` counts for every call.
- **The second opinion is one setting for both agents.** Installing for Codex leaves it as it is, unless you add `--ai` or `--no-ai`. It still runs through Claude Code, unless you name a program of your own with `--ai-command`.

**What it does not cover:**

- **A project you trust in Codex can switch hooks off** with `hooks = false` under `[features]` in its `.codex/config.toml`. `check` reports that. To prevent it, run `patient-zero install-guard --agent codex --managed` as administrator and put `hooks = true` under `[features]` in the `requirements.toml` next to it. Codex also trusts that machine-wide file without `/hooks`.
- **Before 0.173.0, Codex carries on when a hook fails or takes too long.** Later versions are told to stop instead. That setting is in the source but not in the docs.
- **MCP servers can start before you have approved them.** Their tools are stopped, not the program itself. The same goes for plugins, although Codex asks before it runs a plugin's hooks.
- **Some things never reach a hook:** what is typed into a shell that is already running, buttons in MCP apps, web search, and Codex tasks that run in the cloud.
- **A skill picked in an app** may not show in the text of the message. The guard then sees it only when its files are read or run.
- **A path that a program puts together itself.** The guard fills in variables that the same command sets, such as `d=skills/tidy; cat ~/.codex/$d/SKILL.md`. It does not run code, so it misses `node -e "require(process.env.HOME + ...)"`.
- **Changes that a command does not show,** such as `git pull` inside `~/.codex`, a makefile, a patch in a file that was there before, or a word from the history of the shell such as `!$`.
- **Some harmless commands are stopped too:** a script that gets `.codex/config.toml` as an argument, code that writes a text naming that file, a test that writes to `$T/.codex/config.toml` in a temporary folder, a line that sets `CODEX_HOME`, reads a file with `source` and then writes to `$CODEX_HOME/config.toml`, and a line that looks at the settings and changes something else as well. Run those yourself, or put the reading in a command of its own.
- **A second Codex that a command starts without your settings,** for example with another `CODEX_HOME`, or with `--ignore-user-config`, which also ignores that you trust the hooks. The guard does not run there. A command that switches hooks off with `--disable hooks` or `features.hooks=false` is stopped.
- **Changes to a skill that comes with Codex,** when a program outside Codex makes them, or when a whole folder that has a `.system` in it is copied over `~/.codex/skills`. Its name stays the same, so it stays trusted. Known threats in it are still found.
- **Text of a skill that arrives in another way.** Copying a `SKILL.md` somewhere else and reading the copy is not noticed, and neither is a search through a whole folder of skills, such as `grep -r word ~/.codex/skills`. It shows the lines that match.
- **Plugins that Codex itself suggests** are not checked before you accept them. What is inside is checked when it is used.
- **A `$name` it cannot find** is let through, because it could be a variable. The header of a skill is read the way Codex reads it, with its repair of values that contain a colon. When even that fails, a message with any `$name` is stopped until you approve that skill. A header of more than 8 KB, or one with many lists and keys inside each other on one line, counts as one that cannot be read. An MCP server it cannot find is stopped. A yes to such a server counts for that session, and for 24 hours at most.

## Packages and lockfiles

A package is compared by name and version with OSV.dev and the bundled list. Both only know the public npm and PyPI registries.

**What a lockfile downloads counts, not what it says.** An entry can be called `left-pad` and point to the address of another package. patient-zero then checks the other package and reports the entry as `PZ-lockfile-address` (medium). An alias, which gives a package another name on purpose, is fine when something asks for it: the project's `package.json`, an override, or another package in the lockfile.

**What is not checked is listed**, under "Not checked" in the report and `not_checked` in the JSON. It does not change the exit code:

- Packages from a repository, a web address or a file. When the file has the name and version of a package, as on a private mirror, that package is looked up as well. It still does not count as checked.
- Python packages without an exact version, and included files outside the scanned folder.
- Packages from another registry, beyond their name. A mirror usually serves the same package, but nobody can tell from here. In `requirements.txt` this goes for every package when the file names another server (`--index-url`, `--extra-index-url`, `--find-links`). pnpm does not write down which registry it used, so a scan cannot say this for `pnpm-lock.yaml`.
- Packages that an MCP server or hook starts, when their version is not known, the public registry does not have them, or they come from another registry. That registry can be named in the command, in the environment of the server, in the project's `.npmrc` or in a settings file that the command names. For `uv run`, `uv.toml` and `pyproject.toml` count as well. `uvx` does not read those of a project.
- What an MCP server or hook downloads, when the command does not say which package it is, as in `npx $SERVER`.

When a lookup fails, that is an error and exit code 2.

`check` reads the lockfiles of a project as well. A folder for tests, such as `test/fixtures`, can hold one as an example. What is in there is reported as low and does not change the exit code. Folders such as `node_modules` and `vendor` are left out.

What a scan of a lockfile cannot see:

- **A package that was added openly.** Somebody who changes a lockfile can also add a package under its own name, or change what another package asks for. It is then looked up like any other, but nothing says that it was not there before.
- **A renamed package deeper in `pnpm-lock.yaml`.** pnpm writes down what your own `package.json` files ask for, but not what the packages below them ask for. The package that is really downloaded is looked up in any case.
- **Registries set in environment variables**, such as `UV_INDEX_URL` or `npm_config_registry`.

**For MCP servers and hooks**, the package is taken from `npx`, `npm exec`, `pnpm dlx`, `yarn dlx`, `bunx`, `deno run npm:...`, `uvx`, `uv run --with` and `pipx run`, also when options come first. Without an exact version, the registry is asked which one would run now. Offline, only exact versions and names that are always malware can be recognised. What a script or project lists for itself, such as the dependencies `uv run server.py` installs, is not looked at here.

Shell scripts that a hook or server starts are searched for the same commands. Programs in other languages are not: a package that JavaScript starts with `spawn('npx', ...)` is not looked up.

This goes for `check`, `scan`, `install`, `approve`, `install-guard` and the guard. When nobody answers, `install` stops, the guard says so in its question, and `install-guard` leaves it to you to approve.

When such a package comes from another registry, the guard's question names that registry instead of saying that the package is not on the malware lists. It is no reason to block, because many companies have their own. Your own `~/.npmrc` is not mentioned. Neither is a registry in `bunfig.toml`, `.yarnrc.yml`, `pnpm-workspace.yaml`, the settings of pip (`PIP_CONFIG_FILE`, `--pip-args`), `tool.uv.sources` or the `env` of Claude Code's settings, because those are not read for this. When a project or plugin that sets up a server names another registry after you approved it, you are asked again. A server you approved for all projects is not asked about again in a project that has a registry of its own.

### How `install` works

It copies the manifests, lockfile, workspaces and registry settings of the project to a temporary folder, and lets npm or pnpm work out the packages there without running scripts. Then it checks them and hands over to the real install. Your own npm settings count as they do for the real install, so with `package-lock=false` the lockfile is left out of the check too.

It stops with a reason when that copy would not tell the truth:

- **Another registry.** A project's `.npmrc` can send every request to a server of its own. That server is not asked, and gets no login, unless it is in your own settings or you add `--allow-registry`. A registry for one scope (`@acme:registry`) only matters when a package of that scope is used.
- **A web address or repository**, unless the project has that package installed already, from the same address and with the same contents. To accept one, install it with your package manager first. The hash in the lockfile tells whether the contents are the same. Without one, nobody can say what npm gets if it downloads the package again, so the install stops then too.
- **Settings that run a program or change downloads**, such as `git`, `script-shell`, `cache` or `https-proxy` in the project's `.npmrc`. Move those you need to your own settings.
- **Code that changes the outcome**, such as `.pnpmfile.cjs` or `configDependencies` in pnpm. It is not run, so nobody can say what it does.

Limits:

- **npm works out the packages a second time** when it installs. A version published in between is not checked.
- **Code that is in the project itself**, such as a workspace's own install script, is not reviewed. Run `check` on a project you don't trust. It reads the install scripts of the project, its workspaces and packages in its folders.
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
- **Scripts can be started in ways that text does not show**: a name put together while the program runs, or a package that npm fetches. A package in `node_modules` is followed only before an install, when npm cannot have put it there.
- **The guard follows only what a skill starts by itself.** When its text tells Claude to run a script elsewhere in the project, the guard does not look at that script. When it links to a file elsewhere in the project, the guard lists the link as "Not read" and asks. `check` on the whole project reads both.
- **A personal skill or command can start a script of whatever project you are in.** Which script that is depends on where you are, so it is listed as "Not read" and not judged. `check` on that project judges a script only when something in the project starts it too.
- **Git's own files are not read**, unless the skill names them. A script hidden under the name of a git object, and started through a name put together while it runs, is missed.
- **A Python cache file can be made to look like it came from the source next to it**, with the file times an archive restores. Before an install it is listed as "Not read". Once a skill is installed, such a file is not noticed.
- **A marketplace can offer plugins from other repositories.** Those are counted as "Not opened", and so is a marketplace that a project's settings add. Check each repository by itself. The same goes for submodules, which are listed as "Not read".
- **A copy of the environment for another program** looks the same whether that program is `git` or a thief's own function. In a script that also contacts the internet it is therefore a medium finding, and not one that blocks.
- **The scan recognises patient-zero's own hook by its path** and does not follow what it loads. Malware in your settings can use a folder with that name. The file it starts is still judged.
- **Plugins, mods and MCP servers you add yourself** can start before the guard gets a say.
- **A mod that is already running** can overrule the guard and hide its warnings. See [Mods](#mods).
- **A plugin named with `--plugin-dir`** is not listed at the start of a session, because hooks are not told about it.
- **A folder that is downloaded and copied in the same command** does not exist yet when the guard looks. A mod in it is reported when the next session starts.
- **A project that sets `disableAllHooks`** switches the guard off, unless it was installed with `--managed`. With `enabledPlugins` it can do that to the plugin. When that happens during a session, [you are told](#when-a-script-changes-the-guard-or-the-approvals).
- **Malware already running as you** can make up approvals and change the guard. The guard protects the door, not a house that has been broken into.

So prefer skills from publishers you know, and read `SKILL.md` before you install.
