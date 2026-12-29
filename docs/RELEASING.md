# Releasing

A release that breaks a command is worse for a security tool than a late one. Version 0.4.1 was published with an `install` command that did not work on Windows, because the only test that ran it with the real npm ran on Linux. This list exists so that does not happen again.

## Before the tag

1. **Keep it small.** One theme per release. Something experimental gets a release of its own.
2. **Set the version** in `package.json`, `npm-shrinkwrap.json`, `.claude-plugin/plugin.json` and the GitHub Action examples in `README.md` and `docs/CI.md`. A test fails when they differ.
3. **Every check on the pull request is green** on Windows, macOS and Linux. That includes `package`, which installs the packed tool and runs its commands. Open the pull request as soon as the branch works on your own machine, as a draft if it is not finished: a program that was never stopped on Linux went unnoticed because only Windows had run the tests.
4. **Try the package on your own machine:** `node scripts/try-package.mjs`.
5. **No new false alarms.** Run `node scripts/measure.mjs` on a few large collections of real skills. Nothing may be blocked, and every finding should have an explanation. Bring the numbers in [SKILLS.md](SKILLS.md#how-well-the-rules-do) up to date.
6. **The documents are true.** Try each new sentence that promises something. If it is not true in every case, write down when it is not.
7. **Someone else has attacked the change.** A person or an agent that did not write it, one area at a time, before the merge and not after it. When branches were attacked one by one, somebody attacks them once more together.
8. **Nothing got weaker.** Give the same commands and skills to the last release and to this one, and explain every case where the old one blocks or asks and the new one does not. Twice, a well-meant repair let through what the release before had stopped, and only this showed it.
9. **The tests also pass with a temporary folder that is a link.** A Mac always has one, and home folders can be links too.
10. **The pictures still say what the program says.** When a message of the guard changed, run `node scripts/render-assets.mjs`.
11. **Nothing personal is in the package:** look at the list of files that `npm pack --dry-run` prints.
12. **The plugin is up to date.** `hooks/hooks.json` is made from `pluginHooks()` in `src/guard-installer.js`. When a test says that it differs, write it again:

    ```sh
    node -e "import('./src/guard-installer.js').then(({ pluginHooks }) => require('fs').writeFileSync('hooks/hooks.json', JSON.stringify({ description: 'Checks skills, plugins and MCP servers before Claude Code uses them', hooks: pluginHooks() }, null, 2) + '\n'))"
    ```

    `.claude-plugin/marketplace.json` on `main` tells Claude Code to get the plugin from npm. A new version can be installed as soon as it is there, so nothing in that file has to change. People who have the plugin get it when they update.

`npm-shrinkwrap.json` is a `package-lock.json` that goes into the package. Everybody who installs with npm gets exactly these versions, and so does Claude Code when it installs the plugin.

## The tag

Merge first, then push the tag `vX.Y.Z` on `main`. Do that right after the merge when README names something new, because people read it on `main`. The first version with the plugin has to be 0.8.0 or later: `.claude-plugin/marketplace.json` asks for that.

If work on a later release has already started, choose "Create a merge commit" and not "Squash". After a squash, git cannot tell that the later branch already has these changes, and reports a conflict in every file that both touched.

`publish.yml` tries the package on all three systems again, and publishes only when that works.

## After the tag

npm needs a few minutes to show a new version. Then try what people now get:

```sh
node scripts/try-package.mjs patient-zero@X.Y.Z
```

If a command is broken, publish a fixed version. Do not remove the old one: that breaks everybody who has it in a lockfile. Tell people with `npm deprecate` instead.
