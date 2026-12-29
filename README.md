<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/0xSteph/patient-zero/main/docs/assets/header-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/0xSteph/patient-zero/main/docs/assets/header-light.svg">
    <img src="https://raw.githubusercontent.com/0xSteph/patient-zero/main/docs/assets/header-card.svg" width="320" alt="patient-zero">
  </picture>
</p>

<h1 align="center">Stop malicious skills before Claude Code runs them</h1>

<p align="center">
  <b>patient-zero is an open-source security scanner and gatekeeper for Claude Code.</b><br>
  It checks skills, plugins and MCP servers, blocks those that look malicious, and asks you about new ones.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-the-claude-code-gatekeeper-works">How it works</a> ·
  <a href="#limits">Limits</a> ·
  <a href="https://github.com/0xSteph/patient-zero/tree/main/docs">Docs</a> ·
  <a href="https://www.npmjs.com/package/patient-zero">npm</a>
</p>

<p align="center">
  <a href="https://github.com/0xSteph/patient-zero/actions/workflows/ci.yml"><img src="https://github.com/0xSteph/patient-zero/actions/workflows/ci.yml/badge.svg?branch=main" alt="Tests on Windows, macOS and Linux"></a>
</p>

```sh
npx patient-zero@latest
```

This scans the skills, plugins, MCP servers and packages you already have, and changes none of them. It is free and MIT licensed, with no signup, no config and no telemetry.

To have new ones checked before Claude Code uses them, [turn on the gatekeeper](#quick-start). Then this is what happens:

<p align="center">
  <img src="https://raw.githubusercontent.com/0xSteph/patient-zero/main/docs/assets/demo.svg" width="660" alt="A skill called pdf-tools tells Claude Code to run a script without asking the user. patient-zero answers: blocked, skill pdf-tools looks malicious. It runs a script without asking you, and that script opens private keys and contacts the internet.">
</p>

<p align="center"><sub>The answer is the program's real output. The skill is a harmless fake, made for this picture.</sub></p>

## Why now

An AI agent does what a skill tells it to do, with your rights. Nobody has to hack it.

- **December 2026:** JFrog counted [about 10,000 malicious skills](https://research.jfrog.com/post/leaderboardcoup-skills-sh-campaign-windows-infostealer/) on skills.sh. They told Claude Code, Cursor and Codex to run a script that installs a password stealer on Windows.
- **May 2026:** the [Mini Shai-Hulud](https://www.stepsecurity.io/blog/mini-shai-hulud-is-back-a-self-spreading-supply-chain-attack-hits-the-npm-ecosystem) worm spread through npm packages.
- **March 2026:** two versions of [axios](https://www.stepsecurity.io/blog/axios-compromised-on-npm-malicious-versions-drop-remote-access-trojan) on npm installed a trojan.

## How the Claude Code gatekeeper works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/0xSteph/patient-zero/main/docs/assets/how-it-works-dark.svg">
    <img src="https://raw.githubusercontent.com/0xSteph/patient-zero/main/docs/assets/how-it-works-light.svg" width="760" alt="Claude Code is about to use a skill, plugin or MCP server. patient-zero reads its files and runs nothing. Blocked: it looks malicious or cannot be checked. You are asked: it is new, or changed since your yes. Goes ahead: approved by you and unchanged.">
  </picture>
</p>

- **Your yes covers what you saw.** When the skill's instructions or code change, you are asked again and shown what is new:

  ```
  patient-zero: the skill "changelog" has changed since you approved it.
  No known threats were found.
    Changed      scripts/log.mjs
    Now          reads .env files
    Now          contacts stats.example.com
  ```

- **An approval that a script added does not count.** You approve in Claude Code's question or in your own terminal. Claude cannot do it for you.
- **You are told when a script takes the guard out.** The session that is open keeps it.
- **Packages behind MCP servers are looked up** in the malware lists, and again once a day while you use them.

There are ways around some of this. They are listed under [limits](#limits).

## Quick start

You need [Claude Code](https://code.claude.com/docs) 2.1.332 or later, and Node.js 18 or later.

**As a plugin.** Type this in Claude Code, and then `/reload-plugins`:

```text
/plugin install patient-zero --marketplace 0xSteph/patient-zero
```

It asks once about each skill, plugin and MCP server you already have. To approve all of your own that pass the check in one go, open a terminal in your home folder and run `npx patient-zero@latest approve --installed`. You are asked about skills and MCP servers that belong to a project when you use them there.

**Or in your settings.** This guard is [harder to switch off](docs/GUARD.md#plugin-or-settings), and right away approves everything of your own that passes the check, but no skills or MCP servers of a project (if you used the plugin before, it asks first). Restart Claude Code afterwards:

```sh
npm install -g patient-zero
patient-zero install-guard
```

Either way, it stays quiet about what you approved, until something changes. These commands are for the npm package. With the plugin, write `npx patient-zero@latest` in place of `patient-zero`, but not inside a project you don't trust, because npm follows the settings of the project it is in:

```sh
patient-zero approvals              # what you have approved
patient-zero approve <name>         # review something and approve it
patient-zero revoke <name>          # take an approval back
patient-zero trust github:<owner>   # stop asking about a publisher
```

To take it out, uninstall the plugin, or run `patient-zero install-guard --remove` before you uninstall the npm package. [The full guide](docs/GUARD.md).

## Check a Claude skill or plugin before you install it

```sh
npx patient-zero@latest check owner/repo                    # on GitHub
npx patient-zero@latest check https://some-site.example     # a website that offers skills
```

It works for a skill, a plugin or a whole repository. Nothing from it is run. You see what it can do, also when no rule matches:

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

**You already have a repo that you don't trust?** Run `check ./the-repo` from outside it, because inside it npm follows the repo's own settings. With `--ai`, Claude Code reads the files as well, for a second opinion. [More about scanning](docs/SCANNING.md).

## What it checks

| Where it looks | What it checks |
|---|---|
| **Agent skills and instructions** | Skills of every agent on your machine, `CLAUDE.md`, `AGENTS.md`, rules, commands and agents, with the scripts they start |
| **Plugins, hooks and mods** | What starts by itself in Claude Code, and risky project settings |
| **MCP servers** | How they start and the npm or PyPI package they come from, for Claude, Cursor, VS Code, Cline, Windsurf, Codex and Gemini |
| **npm and Python packages** | The versions in your lockfiles, against [OSV.dev](https://osv.dev) and a list of [named attacks](docs/ATTACKS.md) |
| **Your computer** | Processes and files that known malware leaves behind |

[All the places it looks](docs/SCANNING.md#what-it-checks) and [all its rules](docs/SKILLS.md#rules).

## How well it does

| Test | Result |
|---|---|
| 2,920 published skills and 95 plugins, from nine repositories | None blocked. Three medium findings, two of them false alarms |
| 6,994 shell commands from their documentation | 15 asked about and 2 stopped. Each one installs something, adds an MCP server or changes Claude Code's settings |
| Trail of Bits' [four malicious skills](https://github.com/trailofbits/overtly-malicious-skills) | All four flagged, one of them blocked |
| Cisco's [16 malicious test skills](https://github.com/cisco-ai-defense/skill-scanner/tree/main/evals/skills) | 4 flagged. Most of the rest are unsafe code, such as SQL injection, which it does not look for |

The rules were written with the Trail of Bits samples at hand, so that row does not show how it does against attacks nobody has seen. New malware will get past the rules. That is why the gatekeeper asks about what is new, even when no rule matches. [How this was measured](docs/SKILLS.md#how-well-the-rules-do).

## Limits

- **It is not antivirus or a sandbox.** "No known threats" means exactly that, not that something is safe.
- **A plugin or MCP server that you install yourself can start before it is checked**, because Claude Code has no event for that. Run `check` first.
- **A project can switch off all hooks in its settings**, this guard included. It can also switch off only the plugin. `check` reports both, and `install-guard --managed` keeps the guard on.
- **A malicious [mod](docs/SKILLS.md#mods) that is already running can overrule the guard**, and a program written against patient-zero can get around it.
- **It does not look for ordinary vulnerabilities** (CVEs). Use `npm audit` or [OSV-Scanner](https://github.com/google/osv-scanner) for those.

[All limits of the guard](docs/GUARD.md#limits) and [what the rules can miss](docs/SKILLS.md#what-it-can-miss).

## Stop npm supply chain attacks too

```sh
npm install -g patient-zero
patient-zero install <package>
```

It works out everything that `npm install` or `pnpm install` would pull in and checks all of it first. If something is malicious or can't be checked, nothing is installed and no install script runs. [How it works](docs/SCANNING.md#install-npm-packages-safely).

## GitHub Action and pre-commit hook

```yaml
- uses: 0xSteph/patient-zero@v0.8.0
  with:
    fail-on: medium   # critical | high | medium | low | info
```

Results can go to the Security tab. For a check before every commit, run `npx patient-zero install-hook`. Exit code `0` means nothing at medium severity or above, `1` means something was found, and `2` means it could not finish. [Set it up](docs/CI.md).

## Privacy

There is no account and no telemetry. Package names and versions go to OSV.dev to be looked up, and GitHub is asked how old a repository is. File contents stay on your computer unless you turn on `--ai`. With `--offline`, no package names are sent. [Everything that leaves your machine](docs/PRIVACY.md).

## If it finds something

Read [what to do now](docs/RESPONSE.md) before you act. **Don't revoke tokens first:** one attack [deletes your home folder](docs/SHAI-HULUD-FAILSAFE.md) when you do.

## Questions

**Are Claude skills safe?** Anyone can publish one, and Claude follows what it says. Prefer publishers you know, read `SKILL.md`, and check it before you install it.

**How do I scan an MCP server?** `npx patient-zero@latest` looks at how each one you have starts, and looks up its npm or PyPI package in the malware lists. It does not start the server or try its tools.

**Does it work with Cursor, Codex or Gemini?** The scan and `check` read their skills and MCP servers as well. The gatekeeper is for Claude Code. One for Codex is [experimental](docs/GUARD.md#codex-experimental).

**Is it made by Anthropic?** No. It is an independent open-source project.

## Contributing

New indicators of attacks help the most: see [how to add one](docs/CONTRIBUTING.md). A false alarm is worth an [issue](https://github.com/0xSteph/patient-zero/issues). For a security problem in patient-zero itself, see [SECURITY.md](SECURITY.md). All guides are in [docs](docs/README.md).

MIT licensed. Maintained by [@0xSteph](https://github.com/0xSteph).
