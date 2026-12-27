# What leaves your machine

patient-zero has no account, no server of its own and no telemetry. To look things up it contacts these:

| Where | What it gets | When |
|---|---|---|
| `api.osv.dev` | Package names and versions from your lockfiles, and from those of a project you `check` | A scan, `check` and `install` |
| `api.osv.dev` and the npm or PyPI registry | The name of a package that an MCP server or hook runs | When it is checked. With the guard, again once a day for the MCP servers you use |
| GitHub | A request for the threat list of this repo | At most once an hour, while you use it |
| GitHub | How old is this repository, and its account? | When you check something from GitHub, or the guard sees one being installed. If `GITHUB_TOKEN` is set, it is used for that question |
| The address you `check` | A download of what is there | `check`, and the guard when something is installed |
| GitHub | A request for the list of your own repositories, with your `gh` login | Only with `--github` |
| The registries in your settings | What your package manager asks to work out the packages | `patient-zero install` |

Nothing else is sent.

**Private package names?** Use `--offline`. Then no package names go to OSV.dev, and only packages in [named attacks](ATTACKS.md) are found.

## With `--ai`

The second opinion is off unless you turn it on. With it, the contents of the files being checked go to Anthropic through your own Claude Code login, and count towards your plan.

Files that usually hold secrets, such as `.env`, `secrets.json` and private keys, are left out, going by their names. From settings and MCP files only the commands are sent, with anything that looks like a key masked. [A key in an unusual place can slip through](SKILLS.md#the-ai-second-opinion).

With `--ai-command`, they go to the program you name instead. If you turned this on for the guard, it happens whenever you are asked about something new or changed.
