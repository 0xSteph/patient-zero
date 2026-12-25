# Releasing

A release that breaks a command is worse for a security tool than a late one. Version 0.4.1 was published with an `install` command that did not work on Windows, because the only test that ran it with the real npm ran on Linux. This list exists so that does not happen again.

## Before the tag

1. **Keep it small.** One theme per release. Something experimental gets a release of its own.
2. **Set the version** in `package.json`, `package-lock.json` and the GitHub Action example in `README.md`. A test fails when they differ.
3. **Every check on the pull request is green** on Windows, macOS and Linux. That includes `package`, which installs the packed tool and runs its commands.
4. **Try the package on your own machine:** `node scripts/try-package.mjs`.
5. **No new false alarms.** Run `node scripts/measure.mjs` on a few large collections of real skills. Nothing may be blocked, and every finding should have an explanation. Bring the numbers in [SKILLS.md](SKILLS.md#how-well-the-rules-do) up to date.
6. **The documents are true.** Try each new sentence that promises something. If it is not true in every case, write down when it is not.
7. **Someone else has attacked the change.** A person or an agent that did not write it, one area at a time, before the merge and not after it.
8. **Nothing personal is in the package:** look at the list of files that `npm pack --dry-run` prints.

## The tag

Merge first, then push the tag `vX.Y.Z` on `main`.

If work on a later release has already started, choose "Create a merge commit" and not "Squash". After a squash, git cannot tell that the later branch already has these changes, and reports a conflict in every file that both touched.

`publish.yml` tries the package on all three systems again, and publishes only when that works.

## After the tag

npm needs a few minutes to show a new version. Then try what people now get:

```sh
node scripts/try-package.mjs patient-zero@X.Y.Z
```

If a command is broken, publish a fixed version. Do not remove the old one: that breaks everybody who has it in a lockfile. Tell people with `npm deprecate` instead.
