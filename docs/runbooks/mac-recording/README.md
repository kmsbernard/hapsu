# Recording SDK traffic on a Mac

> **Contributor runbook:** Recording the React Native SDKs on an iOS Simulator or Android Emulator, and RevenueCat webhook deliveries. Self-hosters do not need this directory.

These procedures run on a Mac with a logged-in desktop session, by a person or by an unattended coding agent. They use simulators and emulators, not physical devices.

The work itself is `pnpm harness`. `pnpm harness record` accepts `--unattended` (and optional `--scenario <id>`, `--timeout SEC`) for `rn-expo` senders. It runs `harness/recorders/rn/agent/env-check.sh` first, starts the recorder with `--unattended --fail-closed-keys`, and exits `0` once the in-app driver (an Expo dev build launched with `EXPO_PUBLIC_HAPSU_DRIVE=1`) posts `driver-finished`. It exits `2` with `BLOCKED_ENV` on a host that is not macOS, a missing or mismatched required tool, or a session timeout. Do not assemble a manual recorder session around a `BLOCKED_ENV` stop.

## Runbooks

| File | Job |
|---|---|
| [environment.md](./environment.md) | Read-only checks, repair, headless notes |
| [rn-ios-android.md](./rn-ios-android.md) | One recording session for one sender |
| [rn-drift-candidate.md](./rn-drift-candidate.md) | Candidate recording of a new SDK version |
| [revenuecat-l2.md](./revenuecat-l2.md) | RevenueCat live delivery on a throwaway project |

The scripts are described in [harness/recorders/rn/agent/README.md](../../../harness/recorders/rn/agent/README.md). [harness/recorders/rn/CHECKLIST.md](../../../harness/recorders/rn/CHECKLIST.md) is the manual tap procedure and is not used here: Segment, PostHog, and Mixpanel journeys are driven inside the app.

## Rules

- **What counts as a device recording.** A simulator or emulator recording does. Keep only the latest recording for a sender.
- **What stays constructed.** IDFA and other ad IDs, push tokens, StoreKit and Play Billing purchases, real network-type changes, and OS-level background timing stay constructed, with a waiver. Do not invent those fields.
- **Session replay is waived.** Do not record PostHog session replay or a `$snapshot` payload, and do not install a replay plugin.
- **Pinned legacy senders.** If Segment 2.20.5 does not build, it needs a waiver. Do not drop the pin and do not delete its fixtures.
- **Fixtures are never edited by hand.** A recording session does not pass `--reason` to `pnpm harness rows update` and does not edit [harness/core](../../../harness/core). Golden-row reasons and waiver texts need maintainer approval.
- **Approvals.** Installing a tool, opening a tunnel, creating a vendor project or key, and anything that costs money need maintainer approval first, with the expected cost stated. An approval covers only the action it names.

## Branch and commit scope

Work in a git worktree on a branch named `rec/<protocol>-<sender>-<YYYYMMDD>`, cut from current `origin/main`, outside the main checkout. Commit only:

- fixture files for that protocol and sender
- the matching calls and rows files
- deletions of lines in [harness/reencoded-wire.json](../../../harness/reencoded-wire.json) that name fixtures this session replaced
- the run report under `harness/recorders/rn/results/runs/<run-id>/report.md`

## Run loop

One sender per session. One session per machine.

1. Create the worktree and the `rec/` branch from `origin/main`.
2. Run the read-only environment check. A required failure stops the session.
3. Boot the simulator or the headless emulator, keep the Mac awake, and build the Expo dev build. Not Expo Go.
4. Run `pnpm harness preflight`, then the record command with `--unattended`.
5. Run `pnpm harness verify <protocol> ingest --level 2` and `pnpm test`. A failure stops the session.
6. Scan the diff for secrets. Commit only the allowed paths, push, and open a pull request for review.

A hung simulator or a failed emulator boot may be repaired from [environment.md](./environment.md) and retried twice (three attempts total). Do not retry any other stop, or a verify or test failure.

## Headless session

Simulators need a logged-in GUI session. For the length of the run hold `caffeinate -dimsu`, and stop that process at the end. The Android emulator starts with `-no-window`. The sample app is an Expo dev build: `npx expo prebuild`, then `npx expo run:ios` or `npx expo run:android` from [harness/recorders/rn/app](../../../harness/recorders/rn/app).

## Stopping and reporting

Stop before the command that needs an approval or a person, not after it. Every run writes `harness/recorders/rn/results/runs/<run-id>/report.md`, including a run that passes, with one of these statuses:

| Status | When |
|---|---|
| `PASS` | Verify and tests passed. |
| `FAIL` | Verify or a test failed. Do not edit fixtures and do not push them. |
| `BLOCKED_APPROVAL` | The next action needs maintainer approval: a tool install, bootstrap `--apply`, a vendor project or key, a tunnel, any cost. |
| `BLOCKED_ENV` | The environment failed and the fix is not an install: the host is not macOS, `--unattended` is rejected, a simulator is still hung after two repairs, or the backgrounding check failed. |
| `BLOCKED_NEEDS_HUMAN` | A person must act: write a golden-row reason or a waiver, click a dashboard control with no written path, or answer a signing prompt. |
| `BLOCKED_CREDENTIALS` | The diff has a secret or a non-synthetic identifier. Do not push the offending files. |
| `BLOCKED_RATE_LIMIT` | A vendor answered 429. Do not retry in a loop. |

A blocked report names the one action that was not run, its expected cost in USD per month (`unknown` when a price cannot be read, never assumed to be 0), and the evidence: counts, paths, statuses, and the environment-check summary. No report contains a raw request body, a vendor payload, a token, or a signing secret.

## Notes on the tools

- The read-only check compares the Node major (and any minor and patch the `.nvmrc` pin includes) with `.nvmrc`, and also requires `engines.node`. It accepts a single bound (`>=`, `>`, or an exact version). `pnpm -v` must print exactly the `packageManager` version. A non-zero exit, including a corepack cache miss, is `missing`.
- The check sets `COREPACK_ENABLE_NETWORK=0` for its own process so a pnpm probe cannot download a package. It records git remote names, not URLs, and redacts token-shaped text before writing JSON.
- Java is required to be present. The check does not require a major version. The version is in the report.
- Bootstrap refuses to install nvm or fnm. If neither is already installed, `--apply` stops. Dry-run still prints the commands.
- Backgrounding commands in [rn-ios-android.md](./rn-ios-android.md) are unverified proposals. The first session that needs them checks them.
