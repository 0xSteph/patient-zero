# The gatekeeper for Claude Code

The gatekeeper is a set of hooks in Claude Code that check skills, plugins and MCP servers before they are used. This page is about using it. How it judges things, and every detail of what it follows, is in [How patient-zero checks agent skills](SKILLS.md).

- [Install it](#install-it)
- [Plugin or settings](#plugin-or-settings)
- [What it does](#what-it-does)
- [Manage your approvals](#manage-your-approvals)
- [MCP servers](#mcp-servers)
- [Mods](#mods)
- [A second opinion in the question](#a-second-opinion-in-the-question)
- [Limits](#limits)
- [Codex (experimental)](#codex-experimental)

## Install it

You need Claude Code 2.1.332 or later, and Node.js 18 or later with npm. There are two ways, and one is enough.

### As a plugin

In Claude Code:

```text
/plugin install patient-zero --marketplace 0xSteph/patient-zero
/reload-plugins
```

Claude Code gets the plugin from npm. It is the same package that `npm install patient-zero` gives you, with the exact versions of what it needs.

It asks once about each skill, plugin and MCP server you already have. To approve all of your own that pass the check in one go, run this in your own terminal, in your home folder. What belongs to a project is not included, except plugins that you installed for one:

```sh
npx patient-zero@latest approve --installed
```

`approvals`, `approve`, `revoke`, `trust` and `check` work the same way: write `npx patient-zero@latest` in place of `patient-zero`. Everything with `install-guard` needs `npm install -g patient-zero` first.

**Don't use npx inside a project you don't trust.** There npm follows the project's own settings, which can make it run something else under this name. When the plugin tells you to approve something, it names its own copy on your disk instead, and that command is safe to run there. On Windows, use PowerShell or Git Bash for it: `cmd.exe` first looks for `node` in the folder you are in, so a project could put its own there.

If you use `CLAUDE_CONFIG_DIR`, run these commands in a terminal where it is set.

**Updates:** Claude Code does not update plugins from other people's marketplaces by itself. Run `claude plugin update patient-zero@patient-zero` now and then, or switch on automatic updates for this marketplace under `/plugin`.

**To take it out:** `claude plugin uninstall patient-zero`.

### In your settings

```sh
npm install -g patient-zero
patient-zero install-guard
```

Then restart open Claude Code sessions.

The first `install-guard` approves what you already have, if it passes the check, and lists it. It leaves out what belongs to a project, except plugins that you installed for one. If you used the plugin before, it asks first, and without a terminal it approves nothing. When you run it again, for example after an update, it asks before it approves what arrived since, and leaves out what you took back.

If you move Claude Code's settings with `CLAUDE_CONFIG_DIR`, add and remove the guard [in a terminal where that is set](SKILLS.md#the-claude-code-guard).

**To take it out**, run this before you uninstall patient-zero. Otherwise Claude Code will block actions, because the check is missing:

```sh
patient-zero install-guard --remove
```

## Plugin or settings

Both check the same things. The guard in your settings is harder to switch off:

| | Plugin | `install-guard` | `install-guard --managed` |
|---|---|---|---|
| **A script takes it out of your settings** | The open session keeps it, and you are told. The next one is without it | The same | Needs an administrator |
| **A script writes `disableAllHooks` into your settings** | Refused in the open session, and you are told | The same | Has no effect |
| **A project switches it off** | With `disableAllHooks` or `enabledPlugins`. You are told only when it happens in an open session | With `disableAllHooks`. The same | Not possible |
| **A project you trust changes how Node.js starts** (`NODE_OPTIONS`) | Reaches the plugin | Kept out | Kept out |
| **Node.js is not on the `PATH`** | Claude cannot run commands, edit files or use skills until it is | Works | Works |

When your settings have a guard as well, the plugin leaves the work to that one, as soon as it has shown that it runs. A guard that only a project has does not count, so then both check, and you can be asked twice.

If Claude Code could not install the packages that the plugin needs, the plugin stops what it cannot check, and says how to repair it.

## What it does

Before Claude Code loads a skill, runs one, installs one or calls an MCP server's tools, patient-zero checks it:

| | |
|---|---|
| **Looks malicious, or can't be checked** | Blocked |
| **New to you** | You are asked, with a summary of what it can do |
| **Changed since you approved it** | You are asked again, and shown what is new |
| **Approved and unchanged** | Nothing happens |
| **Has no files to check**, such as a skill from an MCP server | You are asked once per session |

If you type a new skill's command yourself, it is stopped once with the summary. Send it again in the same session to approve it.

Nobody can be asked in `claude -p` scripts. There, anything you have not approved is refused.

## Manage your approvals

```sh
patient-zero approvals              # what you have approved
patient-zero approve <name>         # review something and approve it
patient-zero revoke <name>          # take an approval back
patient-zero trust github:<owner>   # stop asking about a publisher
patient-zero trust ./my-skills      # stop asking about a folder where you write skills
```

Skills from your own claude.ai account and plugins from Anthropic's marketplace are trusted from the start, but not [every plugin of somebody else](SKILLS.md#the-claude-code-guard) that is listed there. Trusted things are still checked for threats. For an MCP server that means how it starts and the package it comes from, not a script behind it.

## MCP servers

For an MCP server, "changed" covers how it starts and signs in, its environment settings, the script it runs, and the registry that its project takes the package from. When that script can't be found from the command, the question says so.

If the server comes from npm or PyPI, that package is looked up in the malware lists too, and again once a day while you use it. You are told when the project gets it from another registry.

Servers that come with your claude.ai account, the app or your administrator are left alone.

## Mods

A plugin, or a skill folder that is also a plugin, can bring a [mod](SKILLS.md#mods): code that runs inside Claude Code itself. A mod can approve actions for you and switch this guard off. So it is never approved automatically, not even from someone you trust. You are asked again when a file it came with changes, whatever its name, and when a new one arrives that its code names.

## A second opinion in the question

Off unless you turn it on:

```sh
patient-zero install-guard --ai     # run it again without --ai to turn it off
```

Before you are asked about something new or changed, Claude Code reads its files and adds any concerns to the question. It cannot answer the question for you. It sends the contents of the files to Anthropic through your own login and counts towards your plan. A question can take up to a minute longer. `--ai-command` asks your own model instead. [Details and limits](SKILLS.md#the-second-opinion-in-the-guard).

The plugin has no switch for this, but goes by the last choice you made with `install-guard`. To change it, install patient-zero with npm and run the command above. The plugin then leaves the work to that guard. If you take that guard out again, the plugin keeps to the choice, so run `install-guard` without `--ai` first to turn it off.

## Limits

- **A plugin or MCP server you install yourself can start before patient-zero sees it**, because Claude Code has no event for that. Run `patient-zero check` first. You are told about unapproved and changed ones when a session starts.
- **A project can switch off all hooks in its own settings**, this guard included, or only the plugin. `check` reports both. To prevent that, run `patient-zero install-guard --managed` as administrator.
- **A script that Claude writes and runs can change your files, the guard's included.** An approval it adds does not count, and when it takes the guard out, the open session keeps it and tells you. A program written against patient-zero can get around both. [Details](SKILLS.md#when-a-script-changes-the-guard-or-the-approvals).
- **Once a malicious mod is running, the guard cannot be relied on.** It can overrule the guard and hide its warnings. With `--managed` it can do neither, but it still runs with your rights and can change any of your files, its own approval included. So check first. [Details](SKILLS.md#mods).
- **Without anyone to ask**, such as in `claude -p` scripts, anything you have not approved is refused.
- **Rules can be evaded.** See [what it can miss](SKILLS.md#what-it-can-miss).

## Codex (experimental)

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

It is experimental because it has only been tested with Codex 0.180.0 on Windows, with a stand-in for the model. It needs Codex 0.173.0 or later. Older versions carry on when a check fails. To take it out, run `patient-zero install-guard --agent codex --remove`, with `--managed` too if you added it with that. [What it covers and what it does not](SKILLS.md#the-codex-guard-experimental).
