# patient-zero

Finds malicious packages, AI agent skills and MCP servers on your machine or in your repo, and stops new ones before they run.

[![npm](https://img.shields.io/npm/v/patient-zero?style=flat-square)](https://www.npmjs.com/package/patient-zero)
[![ci](https://img.shields.io/github/actions/workflow/status/0xSteph/patient-zero/ci.yml?branch=main&style=flat-square&label=ci)](https://github.com/0xSteph/patient-zero/actions)
[![license](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

```sh
npx patient-zero@latest
```

No signup, no config, no telemetry.

**Checking a repo you don't trust?** Run it from outside that repo, for example in your home folder: `npx patient-zero@latest check ./the-repo`. Inside it, npm follows the repo's own `.npmrc`, which can make it download something else under this name.

## Fake AI agent skills (December 2026)

Thousands of fake skills on skills.sh tell Claude Code, Cursor and Codex to run a script that installs a Windows password stealer ([SafeDep's analysis](https://safedep.io/blog/malicious-agent-skills-skills-sh-infostealer)). The agent isn't hacked. It just follows the skill's instructions.

**Already installed some skills?** Run `npx patient-zero@latest`. It checks the skills of every agent on your machine and looks for the stealer itself, including from WSL.

**About to install or open something?** Check it first. Nothing from it is run:

```sh
npx patient-zero@latest check owner/repo
npx patient-zero@latest check https://some-site.example
```

A name such as `skills/pdf` is taken for a GitHub repository. If there is also a folder with that name where you are, you are asked to say which: `./skills/pdf` or `github:skills/pdf`. The report starts with what was checked.

It reads what Claude Code would act on: skills, rules, hooks, plugins, mods, MCP servers, commands, agents and project settings, and the scripts those start or tell Claude to run. It also looks up the packages in its lockfiles. Then it tells you what the thing can do:

```text
Checked      https://github.com/owner/repo

⚠️   No known threats found, but read the warnings below. 1 file could not be read.

What it can do
  New source   the repository is 3 days old
  Runs         2 scripts (PowerShell, Node)
  Starts       by itself: when a session opens
  Reads        your AWS keys, .env files
  Contacts     api.example.com
  Not read     1 file (skills/deploy/helper.so)
  Not opened   12 other code files
  Warning: It can read credentials and also reach the internet.
  Warning: It contains compiled code that cannot be read.
```

"Not read" is what could not be read, such as compiled code, a submodule or a link that leads out of the folder. "Not opened" is code that nothing seems to start. [What is read, and what is not](docs/SKILLS.md#what-is-read).

**Want a second opinion?** Rules only catch what someone thought of. Add `--ai` and Claude Code reads the files as well:

```sh
npx patient-zero@latest check owner/repo --ai
npx patient-zero@latest check owner/repo --ai-command "ollama run qwen3"   # your own model instead
```

It can add a concern but never clear one, and it is off unless you ask for it. It also works with `approve` and with [the guard](#a-gatekeeper-for-claude-code). [How it is kept in check](docs/SKILLS.md#the-ai-second-opinion).

## A gatekeeper for Claude Code

```sh
npm install -g patient-zero
patient-zero install-guard
```

The first `install-guard` approves what you already have, if it passes the check, and lists it. When you run it again, for example after an update, it asks before it approves what arrived since, and leaves out what you took back.

Before Claude Code loads a skill, runs one, installs one or calls an MCP server's tools, patient-zero checks it:

| | |
|---|---|
| **Looks malicious, or can't be checked** | Blocked |
| **New to you** | You are asked, with a summary of what it can do |
| **Changed since you approved it** | You are asked again, and shown what is new |
| **Approved and unchanged** | Nothing happens |
| **Has no files to check**, such as a skill from an MCP server | You are asked once per session |

For an MCP server, "changed" covers how it starts and signs in, its environment settings, the script it runs, and the registry that its project takes the package from. When that script can't be found from the command, the question says so. If the server comes from npm or PyPI, that package is looked up in the malware lists too, and again once a day while you use it. You are told when the project gets it from another registry. Servers that come with your claude.ai account, the app or your administrator are left alone.

If you type a new skill's command yourself, it is stopped once with the summary. Send it again in the same session to approve it.

```sh
patient-zero approvals              # what you have approved
patient-zero approve <name>         # review something and approve it
patient-zero revoke <name>          # take an approval back
patient-zero trust github:<owner>   # stop asking about a publisher
patient-zero trust ./my-skills      # stop asking about a folder where you write skills
```

Skills from your own claude.ai account and plugins from Anthropic's marketplace are trusted from the start, but not [every plugin of somebody else](docs/SKILLS.md#the-claude-code-guard) that is listed there. Trusted things are still checked for threats. For an MCP server that means how it starts and the package it comes from, not a script behind it.

**Mods get a warning of their own.** A plugin, or a skill folder that is also a plugin, can bring a [mod](docs/SKILLS.md#mods): code that runs inside Claude Code itself. A mod can approve actions for you and switch this guard off. So it is never approved automatically, not even from someone you trust. You are asked again when a file it came with changes, whatever its name, and when a new one arrives that its code names.

**A second opinion in the question.** Off unless you turn it on:

```sh
patient-zero install-guard --ai     # run it again without --ai to turn it off
```

Before you are asked about something new or changed, Claude Code reads its files and adds any concerns to the question. It cannot answer the question for you. It sends the contents of the files to Anthropic through your own login and counts towards your plan. A question can take up to a minute longer. `--ai-command` asks your own model instead. [Details and limits](docs/SKILLS.md#the-second-opinion-in-the-guard).

**Five limits to know about:**

- **A plugin or MCP server you install yourself can start before patient-zero sees it**, because Claude Code has no event for that. Run `check` first. You are told about unapproved and changed ones when a session starts.
- **A project can switch off all hooks in its own settings**, this guard included. `check` reports that setting. To prevent that, run `patient-zero install-guard --managed` as administrator.
- **A script that Claude writes and runs can change your files, the guard's included.** An approval it adds does not count, and when it takes the guard out, the open session keeps it and tells you. A program written against patient-zero can get around both. [Details](docs/SKILLS.md#when-a-script-changes-the-guard-or-the-approvals).
- **Once a malicious mod is running, the guard cannot be relied on.** It can overrule the guard and hide its warnings. With `--managed` it can do neither, but it still runs with your rights and can change any of your files, its own approval included. So check first. [Details](docs/SKILLS.md#mods).
- **Without anyone to ask**, such as in `claude -p` scripts, anything you have not approved is refused.

Needs Claude Code 2.1.332 or later. If you move its settings with `CLAUDE_CONFIG_DIR`, add and remove the guard [in a terminal where that is set](docs/SKILLS.md#the-claude-code-guard). Before you uninstall patient-zero, run `patient-zero install-guard --remove`, or Claude Code will block actions because the check is missing.

How detection works, and what it can miss: [docs/SKILLS.md](docs/SKILLS.md).

### For Codex (experimental)

```sh
patient-zero install-guard --agent codex
```

Then open Codex. It says that hooks need review: look at them and trust the four from patient-zero. You can also type `/hooks`. **Codex skips them until you do,** and `codex exec` does not mention that.

The checks and the approvals are the same as for Claude Code. One thing is different: a Codex hook can stop something but cannot ask you about it. So anything new or changed is stopped, with the summary and the command that allows it:

```text
patient-zero: the skill "tidy" is new and you have not approved it yet.
No known threats were found.
  Runs         1 script (Node)
It was stopped, because only the user can allow it. Tell them to run this in a terminal, in /home/me/project, and wait for them:
  patient-zero approve tidy
```

It is experimental because it has only been tested with Codex 0.180.0 on Windows, with a stand-in for the model. It needs Codex 0.173.0 or later. Older versions carry on when a check fails. To take it out, run `patient-zero install-guard --agent codex --remove`, with `--managed` too if you added it with that. [What it covers and what it does not](docs/SKILLS.md#the-codex-guard-experimental).

## Install packages safely

```sh
npm install -g patient-zero
patient-zero install <package>
```

Works out everything the install would pull in, checks all of it, and only then installs. That covers the rest of the project too: its lockfile, workspaces and registry settings. If something is malicious, or can't be checked, nothing is installed and no install script runs. Supports npm and pnpm.

It also stops, and says why, when a package comes from a place the malware lists don't cover:

- **A web address or repository**, even when a normal package asks for it. One that is already installed in the project, with the same contents, is named but does not stop the install.
- **A registry that only the project names.** If you trust it, add `--allow-registry <url>` or put it in your own npm settings. Its packages are then checked by name only, and you are told so.

For packages you ask for from a GitHub repository (`github:owner/repo`), the install scripts and agent files are read first. The rest of the package's code is not reviewed.

`npx patient-zero@latest install` works as well, but not in a project you don't trust: npx follows the project's registry before patient-zero starts. [Details and limits](docs/SKILLS.md#packages-and-lockfiles).

## In CI

```yaml
- uses: 0xSteph/patient-zero@v0.6.0
  with:
    fail-on: medium   # critical | high | medium | low | info

- uses: github/codeql-action/upload-sarif@v4   # optional: show results in the Security tab
  if: always()
  with:
    sarif_file: patient-zero.sarif
```

The job also fails if the scan could not finish.

For a pre-commit hook, run `npx patient-zero install-hook` (husky, lefthook, pre-commit or plain git). Before every commit it runs `npx --yes patient-zero@latest scan --no-user`: the npm and Python lockfiles, agent files and MCP servers of the project, with a live lookup. It needs the network, and stops the commit when it can't finish. `git commit --no-verify` skips it. With `install-hook --offline` it sends no package names, but only finds the packages in named attacks.

## What it checks

| | |
|---|---|
| **Packages** | `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `requirements.txt` (pinned versions, also in files it includes), `poetry.lock`, `uv.lock` |
| **Agent skills** | Skills in your project and in `~/.<agent>/skills`, plus `CLAUDE.md`, `AGENTS.md`, `.claude/rules`, `.cursorrules`, commands, agents, output styles and the files they import |
| **Your own instruction files** | `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` and `~/.gemini/GEMINI.md`, which apply to every project |
| **Things that start by themselves** | Hooks, plugins, mods, background monitors, VS Code tasks and risky project settings, with the scripts they start. Also your installed plugins and the hooks in your own settings |
| **MCP servers** | Claude, Cursor, VS Code, Cline, Windsurf, Codex and Gemini configs, servers in Claude Code agent files, and the npm or PyPI packages that servers and hooks start |
| **Your machine** | Known malware processes and files left behind |
| **GitHub account** | Repositories created with stolen credentials. Off unless you add `--github`, which needs GitHub's own `gh` program, signed in |

Package versions are checked against two sources:

- **[OSV.dev](https://osv.dev), live.** Every malicious npm and PyPI package reported to the OpenSSF database.
- **A bundled list** of the packages in [named attacks](docs/ATTACKS.md), which also works offline.

A lockfile entry is judged by the address it downloads from, not by the name it gives itself. What no list can answer for is listed under "Not checked" and not counted, such as Python packages without an exact version, packages from a web address, or an MCP server whose command does not say what it downloads.

### What leaves your machine

Package names and versions from your lockfiles, and from those of a project you `check`, go to `api.osv.dev`. If you have private package names you don't want to send, use `--offline`: only named attacks are checked then. The threat list is downloaded from this repo. When you check something from GitHub, or the guard sees one being installed, GitHub is asked how old the repository and its account are. If `GITHUB_TOKEN` is set, it is used for that question. For an MCP server or hook that runs an npm or PyPI package, the package's name goes to OSV.dev and to that registry. With the guard, that happens again once a day for the MCP servers you use. `install` asks your package manager to work out the packages, which contacts the registries in your settings. Nothing else is sent.

With `--ai`, the contents of the files being checked go to Anthropic through your own Claude Code login, and count towards your plan. Files that usually hold secrets, such as `.env`, `secrets.json` and private keys, are left out, going by their names. From settings and MCP files only the commands are sent, with anything that looks like a key masked. With `--ai-command`, they go to the program you name instead. If you turned this on for the guard, it happens whenever you are asked about something new or changed.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Finished, nothing at medium severity or above |
| `1` | Something was found at medium or above. For `install`, nothing was installed |
| `2` | It could not finish, or the command was not understood. Don't read this as clean |

Once `install` has found nothing and starts your package manager, it exits with that program's own code. A `1` can then also mean that npm itself failed.

## If it finds something

Read [docs/RESPONSE.md](docs/RESPONSE.md) before you act. **Don't revoke tokens first:** one attack deletes your home folder when you do. See [docs/SHAI-HULUD-FAILSAFE.md](docs/SHAI-HULUD-FAILSAFE.md).

## What it is not

It's not antivirus or a sandbox, and it doesn't look for ordinary vulnerabilities (CVEs). It recognises known malware and suspicious patterns in skills. "No known threats" means exactly that, not that something is safe.

## Contributing

New indicators are the most useful contribution: see [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md). To report a problem in patient-zero itself, see [SECURITY.md](SECURITY.md).

MIT licensed. Maintained by [@0xSteph](https://github.com/0xSteph).
