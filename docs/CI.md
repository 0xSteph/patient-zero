# Use patient-zero in CI and before every commit

## GitHub Action

```yaml
name: patient-zero
on: [push, pull_request]
permissions:
  contents: read
  security-events: write   # only for the Security tab

jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: 0xSteph/patient-zero@v0.7.1
        with:
          fail-on: medium   # critical | high | medium | low | info

      - uses: github/codeql-action/upload-sarif@v4   # optional: show results in the Security tab
        if: always()
        with:
          sarif_file: patient-zero.sarif
```

The job also fails if the scan could not finish.

| Input | What it does | Default |
|---|---|---|
| `fail-on` | Fail at this severity or above | `medium` |
| `depth` | How many folders deep to look for lockfiles | `5` |
| `ecosystem` | Only `npm` or only `pypi` packages | both |
| `offline` | Never use the network. Then only packages in named attacks are found | `false` |
| `sarif` | Where to write the SARIF file | `patient-zero.sarif` |
| `json` | Where to write the JSON file | `patient-zero.json` |
| `version` | Run another published version | the one you pinned |

The outputs are `findings`, `exit-code`, `sarif-path` and `json-path`.

## Pre-commit hook

```sh
npx patient-zero install-hook
```

It works with husky, lefthook, pre-commit and plain git. Before every commit it runs `npx --yes patient-zero@latest scan --no-user`: the npm and Python lockfiles, agent files and MCP servers of the project, with a live lookup. It needs the network, and stops the commit when it can't finish. `git commit --no-verify` skips it.

With `install-hook --offline` it sends no package names, but only finds the packages in named attacks. `install-hook --remove` takes it out.

## Other CI systems

Run `npx patient-zero@latest scan --no-user` and use the [exit code](SCANNING.md#exit-codes). `--json` and `--sarif <file>` give you the results as data.
