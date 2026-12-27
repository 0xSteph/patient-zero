# Scan a computer, a repo or an install

patient-zero can look without being installed as a guard. Nothing it checks is run.

- [Scan this computer](#scan-this-computer)
- [Check something before you install or open it](#check-something-before-you-install-or-open-it)
- [Install npm packages safely](#install-npm-packages-safely)
- [What it checks](#what-it-checks)
- [Exit codes](#exit-codes)

## Scan this computer

```sh
npx patient-zero@latest
```

It checks the skills of every agent on your machine, your plugins, MCP servers and hooks, the lockfiles in the folder you are in, and looks for known malware itself, including from WSL. This is what a known bad package looks like:

<img src="assets/demo.gif" width="760" alt="patient-zero finds chalk 5.6.1, a malicious npm package from September 2025, in package-lock.json">

**Checking a repo you don't trust?** Run it from outside that repo, for example in your home folder: `npx patient-zero@latest check ./the-repo`. Inside it, npm follows the repo's own `.npmrc`, which can make it download something else under this name.

## Check something before you install or open it

```sh
npx patient-zero@latest check owner/repo                    # on GitHub
npx patient-zero@latest check https://some-site.example     # a website that offers skills
npx patient-zero@latest check ./a-folder
```

A name such as `skills/pdf` is taken for a GitHub repository. If there is also a folder with that name where you are, you are asked to say which: `./skills/pdf` or `github:skills/pdf`. The report starts with what was checked.

It reads what Claude Code would act on: skills, rules, hooks, plugins, mods, MCP servers, commands, agents and project settings, and the scripts those start or tell Claude to run. It also looks up the packages in its lockfiles. Then it tells you [what the thing can do](../README.md#check-a-claude-skill-or-plugin-before-you-install-it).

"Not read" is what could not be read, such as compiled code, a submodule or a link that leads out of the folder. "Not opened" is code that nothing seems to start. [What is read, and what is not](SKILLS.md#what-is-read).

**Want a second opinion?** Rules only catch what someone thought of. Add `--ai` and Claude Code reads the files as well:

```sh
npx patient-zero@latest check owner/repo --ai
npx patient-zero@latest check owner/repo --ai-command "ollama run qwen3"   # your own model instead
```

It can add a concern but never clear one, and it is off unless you ask for it. It also works with `approve` and with [the gatekeeper](GUARD.md#a-second-opinion-in-the-question). [How it is kept in check](SKILLS.md#the-ai-second-opinion).

## Install npm packages safely

```sh
npm install -g patient-zero
patient-zero install <package>
```

Works out everything the install would pull in, checks all of it, and only then installs. That covers the rest of the project too: its lockfile, workspaces and registry settings. If something is malicious, or can't be checked, nothing is installed and no install script runs. Supports npm and pnpm.

It also stops, and says why, when a package comes from a place the malware lists don't cover:

- **A web address or repository**, even when a normal package asks for it. One that is already installed in the project, with the same contents, is named but does not stop the install.
- **A registry that only the project names.** If you trust it, add `--allow-registry <url>` or put it in your own npm settings. Its packages are then checked by name only, and you are told so.

For packages you ask for from a GitHub repository (`github:owner/repo`), the install scripts and agent files are read first. The rest of the package's code is not reviewed.

`npx patient-zero@latest install` works as well, but not in a project you don't trust: npx follows the project's registry before patient-zero starts. [Details and limits](SKILLS.md#packages-and-lockfiles).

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
- **A bundled list** of the packages in [named attacks](ATTACKS.md), which also works offline.

A lockfile entry is judged by the address it downloads from, not by the name it gives itself. What no list can answer for is listed under "Not checked" and not counted, such as Python packages without an exact version, packages from a web address, or an MCP server whose command does not say what it downloads.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Finished, nothing at medium severity or above |
| `1` | Something was found at medium or above. For `install`, nothing was installed |
| `2` | It could not finish, or the command was not understood. Don't read this as clean |

Once `install` has found nothing and starts your package manager, it exits with that program's own code. A `1` can then also mean that npm itself failed.

If something was found, read [what to do now](RESPONSE.md) before you act.
