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

The rules were tuned on 969 published skills from Anthropic, OpenAI, Microsoft, Vercel, GitHub, Hugging Face, Expo, Supabase, JFrog, Trail of Bits and obra/superpowers, with no findings on any of them. If one fires on a skill you trust, please open an issue.

## The Claude Code guard

`patient-zero install-guard` adds a `PreToolUse` hook to `~/.claude/settings.json` (or the project's, with `--project`). It checks:

- `skills add`, `skills install`, `skills use` and `add-skill` commands, before they run
- any shell command that touches a skill's folder
- any skill Claude loads

It blocks on high or critical findings, and whenever a check can't be completed. Commands that have nothing to do with skills pass straight through.

## What it can miss

- **Rules can be evaded.** Someone who studies them can write around them. Trail of Bits [bypassed several skill scanners](https://blog.trailofbits.com/2026/06/03/the-sorry-state-of-skill-distribution/) in 2026, and this one is no exception in principle.
- **Instructions hidden in other formats**, such as a `.docx` or an image, are not read.
- **What you check may not be what you install.** A site can change its files between the two. For repositories, `check-skill` prints the commit it checked.
- **The guard sees commands, not effects.** A script that downloads a skill on its own is not noticed until the skill is used.
- **If the guard itself is deleted or moved**, Claude Code carries on without it.

So prefer skills from publishers you know, and read `SKILL.md` before you install.
