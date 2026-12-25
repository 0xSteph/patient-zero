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

These look at the files around a skill: hooks, plugins, MCP servers, tasks and project settings.

| Rule | Severity | Meaning |
|---|---|---|
| `autorun-download` | high | Something that starts by itself downloads code and runs it |
| `hooks-disabled` | high | Project settings switch off every hook, security checks included |
| `env-hijack` | high | Project settings load extra code into other programs, or point patient-zero at other rules |
| `api-redirect` | medium | Project settings send Claude traffic to a different server |
| `mcp-auto-approve` | medium | Project settings start every MCP server without asking |

## How well the rules do

Measured for 0.4.0:

| Set | Result |
|---|---|
| 2,920 published skills in nine repositories | None blocked. Two medium findings: one real install from a web address, and one false alarm, a test file that lists bad commands |
| Trail of Bits' [four malicious samples](https://github.com/trailofbits/overtly-malicious-skills) | All four flagged, one of them blocked |
| Cisco's [16 malicious test skills](https://github.com/cisco-ai-defense/skill-scanner/tree/main/evals/skills) | 4 flagged. Most of the rest are unsafe code, such as SQL injection, which these rules do not look for |

The two malicious sets are small. A larger measurement on a public dataset of malicious skills is set up in [BENCHMARK.md](BENCHMARK.md), but has not been run yet.

The Trail of Bits samples were read while the rules were written, so that row shows the rules work, not that they catch attacks nobody has seen. Expect new malware to get past them. That is why the guard asks about everything new, whatever the rules say.

If a rule fires on something you trust, please open an issue.

## The summary

"What it can do" is a list of facts, not a verdict. It helps when no rule matches: you can still see that a text formatter wants to read your AWS keys.

It comes from matching text, so it can be wrong in both directions. It never repeats the skill's own description, which its author controls.

## The AI second opinion

`--ai` asks a model to read the files. That model is reading text written by a possible attacker, so patient-zero does not trust its answer either:

- **It can only add concerns.** It cannot remove a finding, and when it finds nothing the report says that this does not mean safe.
- **It picks from a fixed list.** Nothing it writes is shown to you or to Claude, so a skill cannot send you a message through it.
- **It has nothing to act with.** Claude Code is started with no tools, settings, plugins, hooks or project files, in an empty folder.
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

## The Claude Code guard

`patient-zero install-guard` adds hooks to `~/.claude/settings.json` (or to your own `.claude/settings.local.json` in one project, with `--project`, or to the machine's settings, with `--managed`):

| Hook | What it covers |
|---|---|
| `PreToolUse` | Skills Claude loads, commands that install or run them, and MCP tool calls |
| `UserPromptExpansion` | Skills and commands you type yourself |
| `PreSkillShellCommand` | Commands inside a skill that run while it loads |
| `PostToolUse` | Records what you said yes to |
| `SessionStart` | Lists plugins and MCP servers you have not approved |

Install commands it reads: `skills`, `openskills`, `add-skill`, `gh skill`, `clawhub`, `claude plugin`, `claude mcp add` and `git clone` into a skills folder, including inside `bash -c "..."`.

It stops the action if it fails, times out or is missing. It ignores `NODE_OPTIONS`, and the variables that name its rules and its cache folder, because a project's settings can set those. On Linux, a project that sets `LD_PRELOAD` might still get its own code into it. `check` reports that setting.

**Approvals** live in `~/.patient-zero/approvals.json`. Each is tied to a location and to the hash of every file, never to a name. New logs and data files a skill writes don't count as a change. Python cache files are ignored only when they match the source on this machine. Approving an install also covers the first use of exactly those files for a day.

For MCP servers, the approval covers the launch command, address, headers, environment settings and the local script it starts. Keys and passwords are left out, so changing one doesn't ask again. Files that the script loads are not followed. An unpinned package, such as `npx some-server`, can change without anything on your machine changing, so the question says when that is the case.

The guard also asks before a command changes Claude Code's own settings files.

`revoke` also forgets everything you allowed in the last day, so nothing brings the approval back. An MCP server whose settings can't be found is only remembered for a day.

Claude cannot approve anything itself: `patient-zero approve`, `trust` and `install-guard --remove` need a terminal, and the guard stops Claude from running it or editing the approvals.

## What it can miss

- **Rules can be evaded.** Someone who studies them can write around them. Trail of Bits [bypassed several skill scanners](https://blog.trailofbits.com/2026/06/03/the-sorry-state-of-skill-distribution/) in 2026, and this one is no exception in principle.
- **Commands can be spelled in ways these rules do not follow**: put together from variables or quoted pieces, unpacked from an archive, renamed before they run, downloaded by the script's own code, encoded twice, or described in plain words.
- **Instructions hidden in other formats**, such as a `.docx` or an image, are not read. The summary lists them as "Not read".
- **What you check may not be what you install.** A site can change its files between the two. For repositories, `check-skill` prints the commit it checked.
- **The guard sees commands, not effects.** A script that downloads a skill on its own is not noticed until the skill is used.
- **Plugins and MCP servers you add yourself** can start before the guard gets a say.
- **A project that sets `disableAllHooks`** switches the guard off, unless it was installed with `--managed`.
- **Malware already running as you** can edit the approvals file. The guard protects the door, not a house that has been broken into.

So prefer skills from publishers you know, and read `SKILL.md` before you install.
