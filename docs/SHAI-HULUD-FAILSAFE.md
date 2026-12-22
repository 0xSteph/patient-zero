# Before you revoke any token

Two npm attacks can delete your home folder, and they are triggered by **opposite** things. Find out which one you have first.

| Attack | What triggers the wipe | First step |
|---|---|---|
| **Mini Shai-Hulud** (May 2026: TanStack, Mistral AI, UiPath, AntV and others) | **Revoking the stolen GitHub token** | Remove `gh-token-monitor`, then revoke |
| **Shai-Hulud 2.0** (November 2025) | The malware **failing** to find credentials or reach GitHub while it runs | If it may still be running, power off |

The original Shai-Hulud (September 2025) has no reported wiper. SANDWORM_MODE (February 2026) is [reported to contain a dead switch](https://socket.dev/blog/sandworm-mode-npm-worm-ai-toolchain-poisoning), so treat it with the same care.

> **Correction:** versions before 0.3.0 blamed `gh-token-monitor` on the 2025 attacks and said the TanStack one had no failsafe. That was wrong.

## Mini Shai-Hulud: remove `gh-token-monitor` first

It asks GitHub every 60 seconds whether the stolen token still works. If GitHub answers with an error in the 400 range, which is what revoking causes, it runs `rm -rf ~/`. It is reported to stop by itself after 24 hours, but don't rely on that.

1. **Disconnect from the network.** No connection is not the same as a rejected token, so this doesn't trigger it.
2. **Look for it.**

   ```sh
   ls ~/Library/LaunchAgents/com.user.gh-token-monitor.plist   # macOS
   ls ~/.config/systemd/user/gh-token-monitor.service          # Linux
   ls ~/.local/bin/gh-token-monitor.sh ~/.config/gh-token-monitor
   ps aux | grep gh-token-monitor
   ```

3. **Stop it and remove it.**

   ```sh
   # macOS
   launchctl unload ~/Library/LaunchAgents/com.user.gh-token-monitor.plist
   rm ~/Library/LaunchAgents/com.user.gh-token-monitor.plist

   # Linux
   systemctl --user disable --now gh-token-monitor.service
   rm ~/.config/systemd/user/gh-token-monitor.service

   # Both
   pkill -f gh-token-monitor
   rm -rf ~/.local/bin/gh-token-monitor.sh ~/.config/gh-token-monitor
   ```

4. **Check that it's gone:** run the `ps` command again.
5. **Back up your home folder.**
6. **Now revoke and replace credentials, from a different, clean machine:** GitHub, npm, cloud, SSH, and anything else stored on this one.
7. **Before you open the affected repository again,** remove `.claude/setup.mjs`, `.claude/router_runtime.js`, `.vscode/setup.mjs`, and the entries in `.claude/settings.json` and `.vscode/tasks.json` that call them. They restart the malware when you open the folder.

A later variant is reported to have a Windows version that deletes your user folder. The files above don't cover it, so on Windows, disconnect and back up before revoking anything.

## Shai-Hulud 2.0: power off if it may still be running

It runs during `npm install`. If it can't find credentials or a way to send them, it tries to destroy your home folder. Pulling the network while it runs could cause exactly that.

1. If the install is running or only just finished, **hold the power button**.
2. Start from a recovery disk or USB stick and back up your files.
3. Replace all credentials from a clean machine.
4. Look on GitHub for repositories described as "Sha1-Hulud: The Second Coming" and self-hosted runners you didn't add.

If the install was days ago and your files are still there, that moment has most likely passed. Go straight to step 3.

## Sources

- [StepSecurity: Mini Shai-Hulud](https://www.stepsecurity.io/blog/mini-shai-hulud-is-back-a-self-spreading-supply-chain-attack-hits-the-npm-ecosystem)
- [Wiz: Mini Shai-Hulud](https://www.wiz.io/blog/mini-shai-hulud-strikes-again-tanstack-more-npm-packages-compromised)
- [Checkmarx: the token monitor, including Windows](https://checkmarx.com/zero-post/mini-shai-hulud-in-tensorlake-a-token-monitor-that-can-wipe-your-home-directory/)
- [Unit 42: Shai-Hulud and Shai-Hulud 2.0](https://unit42.paloaltonetworks.com/npm-supply-chain-attack/)

Seen something different? Please [report it](../SECURITY.md).
