# If patient-zero found something

Find the attack it named and follow those steps. "Clean machine" means a different device that never had the malware on it.

**Shai-Hulud, any version, or SANDWORM_MODE? Read [SHAI-HULUD-FAILSAFE.md](SHAI-HULUD-FAILSAFE.md) before revoking any token.**

## Fake agent skill (LeaderboardCoup)

If only the skill was found, and no agent has used it, delete its folder and you're done.

If an agent may have run it, or `dxgibudget.exe` was found:

1. Disconnect the Windows machine. From WSL, the malware targets the Windows side.
2. From a clean machine: change every password saved in your browser, sign out all sessions, and replace API tokens and SSH keys.
3. Move cryptocurrency to a new wallet made on the clean machine.
4. Sign out all Steam and Roblox sessions.
5. Reinstall Windows.

On macOS or Linux the stealer isn't installed. SafeDep reports that some versions still send your IP address, hostname and username.

## Suspicious agent skill

This is a pattern, not proof. Open the file and line it names. If you can't tell why the skill needs that, remove it.

## Known malicious package (OSV.dev)

1. Open the linked report to see what it does and which versions are affected.
2. Remove it, delete `node_modules` or the virtual environment, and reinstall from a clean lockfile.
3. If it was ever installed, not just listed, replace the credentials that machine could reach, from a clean one.

## chalk / debug (September 2025)

This one ran in **browsers**, not at install time. It swapped cryptocurrency addresses on web pages.

1. Move to a clean version and reinstall.
2. Rebuild and redeploy any website built with the bad version, and clear build and CDN caches.
3. If you used a crypto wallet on an affected site, check recent transactions and approvals.

## axios (31 March 2026)

Versions 1.14.1 and 0.30.4 installed a remote access trojan through a hidden package, `plain-crypto-js`.

1. Move to axios 1.14.0 or 0.30.3, or a later clean version.
2. If it was installed, rebuild the machine. Removing the package doesn't remove the trojan.
3. Replace all credentials from a clean machine.

## MCP server warnings

These flag risky setups, not confirmed malware. See [MCP-IOC-GUIDE.md](MCP-IOC-GUIDE.md).

## Think it's a false alarm?

Open an [issue](https://github.com/0xSteph/patient-zero/issues) with the ID it printed and what it matched.
