# Tracked attacks

Auto-generated from [`data/iocs.json`](../data/iocs.json) by the [aggregator](../aggregator/). To add an attack family, see [docs/CONTRIBUTING.md](CONTRIBUTING.md). Every row must cite a `primary_external_source`.

**Coverage window:** 2025-09-08 → present  · **Families tracked:** 9  · **Indicators:** 1397  · **Last updated:** 2026-12-22T12:24:37.170Z

| Attack family | First observed | Ecosystem | IoC class | Active threat | Source |
|---|---|---|---|---|---|
| LeaderboardCoup (fake skills.sh skills) | 2026-12-21 | agent-skills | file + process + skill | yes | [SafeDep](https://safedep.io/blog/malicious-agent-skills-skills-sh-infostealer) |
| Suspicious agent skill | 2026-12-21 | agent-skills | skill | yes | [patient-zero skill guide](https://github.com/0xSteph/patient-zero/blob/main/docs/SKILLS.md) |
| Mini Shai-Hulud (TanStack and others, May 2026) | 2026-05-11 | npm | package + file + process | yes | [StepSecurity](https://www.stepsecurity.io/blog/mini-shai-hulud-is-back-a-self-spreading-supply-chain-attack-hits-the-npm-ecosystem) |
| axios compromise (March 2026) | 2026-03-31 | npm | package | no | [StepSecurity](https://www.stepsecurity.io/blog/axios-compromised-on-npm-malicious-versions-drop-remote-access-trojan) |
| SANDWORM_MODE | 2026-02-20 | npm | package | no | [Socket](https://socket.dev/blog/sandworm-mode-npm-worm-ai-toolchain-poisoning) |
| MCP server heuristics | 2025-12-01 | npm, pypi | mcp | yes | [patient-zero MCP IoC contributor guide](https://github.com/0xSteph/patient-zero/blob/main/docs/MCP-IOC-GUIDE.md) |
| Shai-Hulud 2.0 | 2025-11-24 | npm | package + github | no | [Unit 42](https://unit42.paloaltonetworks.com/npm-supply-chain-attack/) |
| Shai-Hulud | 2025-09-15 | npm | package + github | no | [StepSecurity](https://www.stepsecurity.io/blog/ctrl-tinycolor-and-40-npm-packages-compromised) |
| chalk / debug maintainer phish | 2025-09-08 | npm | package | no | [Aikido](https://www.aikido.dev/blog/npm-debug-and-chalk-packages-compromised) |

---

> If `Active threat: yes` shows for a family, IoCs in that family represent campaigns still seen in the wild. `Active threat: no` families are tracked for forensic completeness; finding one of those on your machine still means you were affected and credentials may be exposed.
