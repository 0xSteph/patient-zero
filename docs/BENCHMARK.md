# Benchmark

How many malicious skills do the rules catch, and how many harmless ones do they flag by mistake? This measures both on a public dataset, the same one Cisco publishes numbers for.

## Results

**No run has happened yet, so patient-zero has no numbers here.** They will be added from a run of the workflow below, with a link to it.

For comparison, [Cisco's published numbers](https://github.com/cisco-ai-defense/skill-scanner/blob/8ca4e5a880ac2b284870ea0470a352650c274d2c/docs/reference/measured-results.md) for skill-scanner 2.2.0, on the same 839 malicious and 545 harmless skills:

| Scanner | Caught, high or above | False alarms, high or above | Caught, medium or above | False alarms, medium or above |
|---|---|---|---|---|
| patient-zero, rules only | not run yet | not run yet | not run yet | not run yet |
| Cisco, rules only (`balanced`) | 7.7% | 4.0% | 8.0% | 4.2% |
| Cisco, rules and an AI model (`balanced`) | 33.7% | 6.4% | 66.7% | 15.4% |

Compare patient-zero with the "rules only" row. The other row shows what an AI model adds, and what it costs in false alarms.

## What is measured

Each skill is written to an empty folder and checked with the same code and options as `patient-zero check --offline`, using the bundled database. `--ai` is not used, and neither is anything that needs the network.

| | |
|---|---|
| **Blocked** | A rule of high or critical severity fired. The guard would block it |
| **Flagged** | A rule of medium severity or above fired. `check` would exit with 1 |
| **Caught** | A malicious skill that was blocked or flagged |
| **False alarm** | A harmless skill that was blocked or flagged |

Every rate comes with a 95% Wilson interval, which shows how far chance alone could move it. Catch rates are also given per attack category.

**What could not be checked is counted, always to our disadvantage.** This covers skills that crash the scanner, take over 30 seconds, are too large, or cannot be read as text. Unless a rule fired anyway, a malicious one is a miss, and a harmless one is left out of the false-alarm rate. The guard would block most of these, but that is not the same as recognising them.

## The dataset

| | |
|---|---|
| **Name** | [MaliciousSkillBench](https://huggingface.co/datasets/ProtectSkills/MaliciousSkillBench), by Wang and others ([paper](https://arxiv.org/abs/2608.19901), [GitHub](https://github.com/protectskills/MaliciousSkillBench)) |
| **Contents** | 9,740 skills from 11 public sources: 7,505 malicious and 2,235 harmless |
| **Format** | Parquet tables. Each skill is the text of one `SKILL.md` |
| **Version** | Commit `d4b42ce5766a6e0359c987cf59c1007cb3795a90`, with SHA-256 checksums in [`dataset.json`](../benchmark/dataset.json) |
| **Split** | `source_disjoint`: 7,513 train, 835 validation, 1,384 test and 8 left out |
| **Licence** | CC BY 4.0 for the labels, categories and splits. Each skill keeps the licence of its own source |

Because of those licences, and because the skills are malware, this repository never holds or passes on any of them. Results contain ids, labels, categories, rule names and error types, and no text.

## Running it

The dataset holds real malicious skills, so **don't download it to your own computer.** Your antivirus may also delete some of it without telling you, which changes the numbers.

1. In this repository on GitHub, open Actions, then `benchmark`, then "Run workflow".
2. Leave the part on `test`.
3. The run's summary page shows the table. The `benchmark-test` download has the same table and one line per skill as JSON.

The workflow downloads the pinned version on a machine that GitHub deletes afterwards, and stops if a checksum is wrong. It reads the skills and never runs them. Only the results are uploaded.

You can also measure samples of your own, one folder each, in `malicious/<name>/` and `benign/<name>/`:

```sh
node benchmark/run.js --folder my-samples --out my-results
```

## The test part is only for reporting

A rule that was adjusted until it did well on the test part says nothing about skills it has not seen. So:

- **To improve rules**, run the workflow with `train` or `validation`. Those reports are marked as development numbers.
- **Run `test` only to report a release**, and publish what it says, including when it got worse.
- **Never pick or change a rule because of a skill in the test part.** The results list every skill's id, so this depends on us sticking to it. If it does happen, say so here.

## How far the comparison with Cisco goes

**The same:** the dataset version, the test part, the single `SKILL.md` per skill, the cleaned copies used where the dataset withholds the original, and "caught" meaning a finding at or above a severity.

**Different:**

- **Severities are each project's own judgement.** Our "high" and Cisco's "high" are not the same scale. Look at the catch rate and the false-alarm rate together, never at one alone.
- **Cisco tuned its rules on the train and validation parts,** and says that two earlier steps also used the test part. The repository has no record of patient-zero's rules being tuned on this dataset.
- **Samples that failed.** Cisco sets them aside. Here they count against us.
- **It is one configuration at one point in time.** The dataset's authors [measured Cisco's scanner themselves](https://github.com/protectskills/MaliciousSkillBench/blob/893afd609be22a2dfac5a2b94bbebb4eeb99515e/scanner_eval/README.md) on the same skills, in another configuration, and got 2.5% caught and 1.1% false alarms.

Cisco's page gives no interval for these rates. If its number falls inside ours, don't call either scanner better.

## What the dataset cannot show

- **Only `SKILL.md` is there, not the scripts next to it.** Ten of the 21 skill rules look at scripts or at the folder layout, so they can never fire. An attack that hides in a script is a miss for every scanner.
- **The test part comes from three sources:** SkillHarm, ATR Skill Security Benchmark and SkillFortifyBench. The authors warn against reading it as how a scanner does on unseen attacks in general.
- **Benchmark skills are not what people install.** The false-alarm rate here says little about ordinary published skills. For those, see [the numbers in SKILLS.md](SKILLS.md#how-well-the-rules-do).
- **Some harmless skills may be ones our rules were tuned on.** The rules were checked against thousands of published skills, and nobody has compared the two lists. That could make the false-alarm rate look better than it is.
- **Labels and categories come from many projects** with different standards of evidence. Only 4,983 of the 7,505 malicious skills have an attack category.
- **Five malicious skills are cleaned copies,** because the originals held real credentials. The report says how many of them were in the part it measured.
- **It is public.** Attackers can read it too, and newer attacks are not in it.
