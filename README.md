# patient-zero

Finds malicious packages, AI agent skills and MCP servers on your machine or in your repo, and stops new ones before they run.

[![npm](https://img.shields.io/npm/v/patient-zero?style=flat-square)](https://www.npmjs.com/package/patient-zero)
[![ci](https://img.shields.io/github/actions/workflow/status/0xSteph/patient-zero/ci.yml?branch=main&style=flat-square&label=ci)](https://github.com/0xSteph/patient-zero/actions)
[![license](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

```sh
npx patient-zero@latest
```

No signup, no config, no telemetry.

## Fake AI agent skills (December 2026)

Thousands of fake skills on skills.sh tell Claude Code, Cursor and Codex to run a script that installs a Windows password stealer ([SafeDep's analysis](https://safedep.io/blog/malicious-agent-skills-skills-sh-infostealer)). The agent isn't hacked. It just follows the skill's instructions.

**Already installed some skills?** Run `npx patient-zero@latest`. It checks the skills of every agent on your machine and looks for the stealer itself, including from WSL.

**About to install one?** Check it first. Nothing from it is run:

```sh
npx patient-zero@latest check-skill owner/repo
npx patient-zero@latest check-skill https://some-site.example
```

**Want your agent stopped automatically?** Add the guard to Claude Code:

```sh
npm install -g patient-zero
patient-zero install-guard
```

Claude Code then checks every skill before it installs, loads or runs it, and blocks anything that looks malicious or can't be checked. Remove it with `patient-zero install-guard --remove`. The guard supports Claude Code only for now; `check-skill` and the scan work for every agent.

How detection works, and what it can miss: [docs/SKILLS.md](docs/SKILLS.md).

## Install packages safely

```sh
npx patient-zero@latest install <package>
```

Works out everything the install would pull in, checks all of it, and only then installs. If something is malicious, or can't be checked, nothing is installed and no install script runs. Supports npm and pnpm.

## In CI

```yaml
- uses: 0xSteph/patient-zero@v0.3.0
  with:
    fail-on: medium   # critical | high | medium | low | info

- uses: github/codeql-action/upload-sarif@v4   # optional: show results in the Security tab
  if: always()
  with:
    sarif_file: patient-zero.sarif
```

The job also fails if the scan could not finish. For a pre-commit hook, run `npx patient-zero install-hook` (husky, lefthook, pre-commit or plain git).

## What it checks

| | |
|---|---|
| **Packages** | `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `requirements.txt` (pinned versions), `poetry.lock`, `uv.lock` |
| **Agent skills** | Skills in your project and in `~/.<agent>/skills`, plus `CLAUDE.md`, `AGENTS.md`, `.cursorrules` and similar files |
| **MCP servers** | Claude, Cursor, VS Code, Cline, Windsurf, Codex and Gemini configs |
| **Your machine** | Known malware processes and files left behind |
| **GitHub account** | Repositories created with stolen credentials. Off unless you add `--github` |

Package versions are checked against two sources:

- **[OSV.dev](https://osv.dev), live.** Every malicious npm and PyPI package reported to the OpenSSF database.
- **A bundled list** of the packages in [named attacks](docs/ATTACKS.md), which also works offline.

### What leaves your machine

Package names and versions from your lockfiles go to `api.osv.dev`. If you have private package names you don't want to send, use `--offline`: only named attacks are checked then. The threat list is downloaded from this repo. Nothing else is sent.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Finished, nothing at medium severity or above |
| `1` | Something was found at medium or above. For `install`, nothing was installed |
| `2` | The scan could not finish. Don't read this as clean |

## If it finds something

Read [docs/RESPONSE.md](docs/RESPONSE.md) before you act. **Don't revoke tokens first:** one attack deletes your home folder when you do. See [docs/SHAI-HULUD-FAILSAFE.md](docs/SHAI-HULUD-FAILSAFE.md).

## What it is not

It's not antivirus or a sandbox, and it doesn't look for ordinary vulnerabilities (CVEs). It recognises known malware and suspicious patterns in skills. A clean result means nothing known was found, not that something is safe.

## Contributing

New indicators are the most useful contribution: see [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md). To report a problem in patient-zero itself, see [SECURITY.md](SECURITY.md).

MIT licensed. Maintained by [@0xSteph](https://github.com/0xSteph).
