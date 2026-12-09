# Drift candidate

Record a candidate only when the weekly drift job reports a new SDK version for a React Native sender (Q6). The prompt must quote that verdict, the package, the pinned version, and the reported version. If the prompt does not include the weekly job's report, stop `BLOCKED_ENV`. Do not query the registry to decide that a version is new. Do not run this on a timer of your own.

Today that weekly result for a React Native sender is `NATIVE_UPDATE_DUE`, because those senders are not automated and the job stops before a comparison. Whether that verdict opens an issue is not this agent's decision.

The candidate is a scratch recording. It does not replace the committed fixtures. A version bump is a separate change, and this agent does not make it.

## What is not in the repo yet

Two pieces land later:

- `--unattended` on `pnpm harness record` (same rule as [rn-ios-android.md](./rn-ios-android.md))
- a candidate script that copies the sample app to a scratch directory, installs the published SDK version named in the weekly report, records with `--unattended`, and runs drift with `--candidate-dir`

Until both are present, stop `BLOCKED_ENV` before copying the app or installing an SDK. Do not invent that install in the main checkout or in the worktree. Do not bump a pin in [poc/5/rn-recorder/app](../../../poc/5/rn-recorder/app).

## When those pieces exist

Use the same worktree, environment check, and headless rules as [rn-ios-android.md](./rn-ios-android.md). The branch is still `rec/<protocol>-<sender>-<YYYYMMDD>`.

The scratch directory is outside the worktree. The record command writes there (`--out`), not into `fixtures/`. Then:

```bash
HAPSU_NO_STORED_AUTH=1 pnpm harness drift \
  --protocol <protocol> --sender <sender> --candidate-dir <scratch>
```

If the verdict is still `NATIVE_UPDATE_DUE` while `--candidate-dir` was passed, the comparison change has not landed. Stop `BLOCKED_ENV`. Do not copy the scratch tree into `fixtures/`. Do not commit a pin change.

Commit nothing under `fixtures/`. Commit the run report only: the weekly verdict you were given, the candidate version, the drift verdict, and the scratch path. Scan and push as in [rn-ios-android.md](./rn-ios-android.md). Mul opens the pull request. The agent does not.

## Backgrounding and waivers

A candidate session follows the same unverified backgrounding check, the same Q2 constructed fields, and the same Q3 replay waiver as a normal session. A legacy 2.20.5 candidate is not a reason to build the old SDK by hand. Q4 still ends in a waiver request to the PM (brief amendment 15), status `BLOCKED_NEEDS_HUMAN`.
