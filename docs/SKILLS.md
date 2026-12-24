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
| `hidden-text` | high | Invisible characters in the instructions |
| `pipe-to-shell` | high | Pipes a download from a throwaway or unencrypted address into a shell |
| `bundled-deps` | low, or medium before install | Ships its own `node_modules` |

These look at the files around a skill: hooks, plugins, MCP servers, tasks and project settings.

| Rule | Severity | Meaning |
|---|---|---|
| `autorun-download` | high | Something that starts by itself downloads code and runs it |
| `hooks-disabled` | high | Project settings switch off every hook, security checks included |
| `env-hijack` | high | Project settings load extra code into other programs, or point patient-zero at other rules |
| `api-redirect` | medium | Project settings send Claude traffic to a different server |
| `mcp-auto-approve` | medium | Project settings start every MCP server without asking |

The first table was tuned on 969 published skills from Anthropic, OpenAI, Microsoft, Vercel, GitHub, Hugging Face, Expo, Supabase, JFrog, Trail of Bits and obra/superpowers. Version 0.4.0 was checked against nine repositories holding 2,920 skills and about 1,600 other parts, most of them not used for tuning, with no findings of medium severity or above. If a rule fires on something you trust, please open an issue.

## The summary

"What it can do" is a list of facts, not a verdict. It is there because rules miss things: all four of Trail of Bits' [published malicious samples](https://github.com/trailofbits/overtly-malicious-skills) pass every rule above, but the summary shows that one reads all your environment variables, one redirects your package downloads, and two hold files that cannot be read.

It comes from matching text, so it can be wrong in both directions. It never repeats the skill's own description, which its author controls.

## New sources

`check` and the guard point out a GitHub repository under 14 days old, an account under 30 days old, and any site that does not show its age. This only leads to a question, never a block, since every good project was new once. An older account that was stolen or bought gets past it.

## The Claude Code guard

`patient-zero install-guard` adds hooks to `~/.claude/settings.json` (or the project's, with `--project`, or the machine's, with `--managed`):

| Hook | What it covers |
|---|---|
| `PreToolUse` | Skills Claude loads, commands that install or run them, and MCP tool calls |
| `UserPromptExpansion` | Skills and commands you type yourself |
| `PreSkillShellCommand` | Commands inside a skill that run while it loads |
| `PostToolUse` | Records what you said yes to |
| `SessionStart` | Lists plugins and MCP servers you have not approved |

Install commands it reads: `skills`, `openskills`, `add-skill`, `gh skill`, `clawhub`, `claude plugin`, `claude mcp add` and `git clone` into a skills folder, including inside `bash -c "..."`.

It stops the action if it fails, times out or is missing. It ignores environment variables that a project could set.

**Approvals** live in `~/.patient-zero/approvals.json`. Each is tied to a location and to the hash of every file, never to a name. New logs and data files a skill writes don't count as a change. Python cache files are ignored only when they match the source on this machine. Approving an install also covers the first use of exactly those files for a day.

Claude cannot approve anything itself: `patient-zero approve` needs a terminal, and the guard stops Claude from running it or editing the approvals.

## What it can miss

- **Rules can be evaded.** Someone who studies them can write around them. Trail of Bits [bypassed several skill scanners](https://blog.trailofbits.com/2026/06/03/the-sorry-state-of-skill-distribution/) in 2026, and this one is no exception in principle.
- **Instructions hidden in other formats**, such as a `.docx` or an image, are not read. The summary lists them as "Not read".
- **What you check may not be what you install.** A site can change its files between the two. For repositories, `check-skill` prints the commit it checked.
- **The guard sees commands, not effects.** A script that downloads a skill on its own is not noticed until the skill is used.
- **Plugins and MCP servers you add yourself** can start before the guard gets a say.
- **A project that sets `disableAllHooks`** switches the guard off, unless it was installed with `--managed`.
- **Malware already running as you** can edit the approvals file. The guard protects the door, not a house that has been broken into.

So prefer skills from publishers you know, and read `SKILL.md` before you install.
