# Mac recording agent

> **Internal maintainer runbook:** Procedure for the headless coding agent running iOS Simulator / Android Emulator recordings on the maintainer's dev Mac. Self-hosters and external contributors do not need this directory.

This directory is the procedure for the local coding agent on Minsik's always-on dev Mac. The agent is a Claude Code-style process run headless as `claude -p`. It is not a Grok bot. It runs iOS Simulator and Android Emulator recordings. It does not use a physical device.

Amendment 15 puts those recordings, drift candidates, and RevenueCat live-delivery recording in scope for this Mac. That brief row is on main. Where this directory disagrees with it, the brief wins and this directory is updated.

The deterministic work is `pnpm harness`. `pnpm harness record` accepts `--unattended` (and optional `--scenario <id>`, `--timeout SEC`) for `rn-expo` senders: it runs `harness/recorders/rn/agent/env-check.sh` first, starts the recorder with `--unattended --fail-closed-keys` (auto-starting the scenario and exiting `0` once the Expo in-app driver launched with `EXPO_PUBLIC_HAPSU_DRIVE=1` posts `driver-finished`), and exits `2` with `BLOCKED_ENV` on non-macOS hosts, missing/mismatched required tools, or session timeout. If the CLI reports a missing tool that requires installing software, the agent escalates as `BLOCKED_APPROVAL` (see [approvals.md](./approvals.md)) rather than installing anything. Do not pass `--interactive` and do not assemble a manual recorder session around a `BLOCKED_ENV` stop.

## What the agent is allowed to do

The agent works in a git worktree on a branch named `rec/<protocol>-<sender>-<YYYYMMDD>`, cut from current `origin/main`, outside the main checkout. It pushes that branch with the Mac's existing `gh` login.

It commits only:

- fixture files for that protocol and sender
- the matching calls and rows files
- deletions of lines in [harness/reencoded-wire.json](../../../harness/reencoded-wire.json) that name fixtures this session replaced
- the run report under `harness/recorders/rn/results/runs/<run-id>/report.md`

It does not open a pull request. The implementer agent opens it. It does not merge. The PM merges when CI is green and the diff stays inside that commit scope (brief amendment 15).

It does not edit fixtures by hand. It does not pass `--reason` to `pnpm harness rows update`. It does not edit [harness/core](../../../harness/core) or any other harness file besides the reencoded-wire deletions above.

It does not message the PM or Minsik. When it needs a person or an approval, it stops and writes the request in the run report. The implementer agent relays the report and brings the answer back in a later prompt. The way to stop is in [approvals.md](./approvals.md).

## Decisions the agent follows

| Topic | Decision |
|---|---|
| Q1 retention | A simulator or emulator recording is a device recording. Keep only the latest recording for that sender. |
| Q2 simulator fields | IDFA and other ad IDs, push tokens, StoreKit purchases, Play Billing purchases, real network-type changes, and OS-level background timing stay constructed, with a waiver. The agent does not invent those fields. |
| Q3 session replay | Waived. Do not record PostHog session replay or a `$snapshot` payload, and do not install a replay plugin. |
| Q4 Segment 2.20.5 | If the legacy sender will not build, waive it. Do not drop the pin and do not delete the fixtures. A maintainer approves the waiver text (brief amendment 15). |
| Q6 drift candidates | Record a candidate when the weekly drift job reports a new SDK version. Do not keep a private weekly schedule and do not decide that a version is new by querying the registry yourself. |
| Q7 git | Worktree, branch name above, commit scope above, secret scan, push with existing `gh`. The implementer agent opens the PR. The agent never merges. |
| Q8 and Q9 RevenueCat | Throwaway project. Start from the dashboard "send test event". Confirm the account is on Pro before relying on webhooks. Project creation, API keys, the tunnel, and anything that costs money wait for approval. |
| Cost approval | The PM, while the hapsu total stays at or under $100/month. Above $100/month, Minsik Kim first (brief amendment 15). The request states the expected cost. |
| Tool installs and the `claude -p` allowlist | The PM, including the first real run of Node and pnpm bootstrap (brief amendment 15). |
| Golden-row reasons and waiver reasons | A maintainer approves them (brief amendment 15). A harness/core change stays a PM review and merge. |
| Merges | The PM, when CI is green and the scope matches (brief amendment 15). |

Q5 (whether `NATIVE_UPDATE_DUE` opens an issue) and Q10 (a `host` field on senders) are not this agent's decision.

## Runbooks and prompts

| File | Job |
|---|---|
| [environment.md](./environment.md) | Read-only checks, repair, headless notes |
| [rn-ios-android.md](./rn-ios-android.md) | One recording session for one sender |
| [rn-drift-candidate.md](./rn-drift-candidate.md) | Candidate recording after the weekly drift job |
| [revenuecat-l2.md](./revenuecat-l2.md) | RevenueCat live delivery on a throwaway project |
| [approvals.md](./approvals.md) | Who may approve what, and how the agent stops |
| [prompts/env-check.md](./prompts/env-check.md) | Prompt for `claude -p`: environment check |
| [prompts/rn-recording.md](./prompts/rn-recording.md) | Prompt for `claude -p`: one sender |
| [prompts/drift-candidate.md](./prompts/drift-candidate.md) | Prompt for `claude -p`: drift candidate |
| [prompts/revenuecat-l2.md](./prompts/revenuecat-l2.md) | Prompt for `claude -p`: RevenueCat L2 |

The scripts live in [harness/recorders/rn/agent/README.md](../../../harness/recorders/rn/agent/README.md). [harness/recorders/rn/CHECKLIST.md](../../../harness/recorders/rn/CHECKLIST.md) is the human tap procedure. The Mac agent does not follow it. Segment, PostHog, and Mixpanel journeys are driven inside the app.

## Run loop

One sender per session. One session per machine.

1. Create the worktree and the `rec/` branch from `origin/main`.
2. Run the read-only environment check. A required failure stops the session. Do not install anything that [approvals.md](./approvals.md) has not already approved in this prompt.
3. Boot the simulator or the headless emulator, keep the Mac awake, and build the Expo dev build. Not Expo Go.
4. Run `pnpm harness preflight`, then the record command with `--unattended`. If that flag is rejected, stop `BLOCKED_ENV`.
5. Run `pnpm harness verify <protocol> ingest --level 2` and `pnpm test`. A failure stops the session. Do not edit fixtures and do not pass `--reason`.
6. Scan the diff. Commit only the allowed paths. Push. Do not open a PR.

A hung simulator or a failed emulator boot may be repaired from [environment.md](./environment.md) and retried twice (three attempts total). Do not retry `BLOCKED_APPROVAL`, `BLOCKED_NEEDS_HUMAN`, `BLOCKED_CREDENTIALS`, or a verify or test failure.

Every run writes a report, including a run that passes. The report has no raw request bodies and no vendor payload.

## Headless session

The Mac already has a logged-in GUI session. Simulators need one. The agent does not log a user in. For the length of the run it holds `caffeinate -dimsu` and stops that process at the end. The Android emulator starts with `-no-window`. The sample app is an Expo dev build: `npx expo prebuild`, then `npx expo run:ios` or `npx expo run:android` from [harness/recorders/rn/app](../../../harness/recorders/rn/app).

`claude -p` is limited to `xcrun simctl`, `adb`, `emulator`, `npx expo`, `pnpm`, `git`, and read-only shell. Widening that allowlist is an approval, asked for in [approvals.md](./approvals.md).

## Decisions this kit records

These are the choices the procedure needed that amendment 15 did not spell out.

- A missing required tool that is fixed by installing software stops as `BLOCKED_APPROVAL` (the PM, brief amendment 15), with the env-check JSON attached. `BLOCKED_ENV` is for a failure that is not an install request: the host is not macOS, `--unattended` is rejected, a simulator is still hung after two repairs, or the backgrounding check failed.
- "At or under $100/month" is the brief's line (brief amendment 15). The PM approves at that total. Above $100/month, Minsik Kim approves first. An unknown total is not treated as at or under $100.
- An approval counts only when the prompt contains the approval block from [approvals.md](./approvals.md). The block includes a numeric running total. The agent does not treat an unknown total as at or under $100.
- Environment repair without an install may be retried twice. That bound is the whole retry budget for one session.
- The read-only check compares the Node major (and any minor and patch the `.nvmrc` pin includes) with `.nvmrc`, and also requires `engines.node`. It accepts a single bound (`>=`, `>`, or an exact version). `pnpm -v` must print exactly the `packageManager` version. A non-zero exit, including a corepack cache miss, is `missing`.
- The check sets `COREPACK_ENABLE_NETWORK=0` for its own process so a pnpm probe cannot download a package. It records git remote names, not URLs, and redacts token-shaped text before writing JSON.
- Java is required to be present. The check does not require major 17. The version is in the report. The observed Mac has JDK 17; the first build confirms whether that is what the Expo build needs.
- Bootstrap refuses to install nvm or fnm. If neither is already installed, `--apply` stops. Dry-run still prints the commands.
- Backgrounding commands in [rn-ios-android.md](./rn-ios-android.md) are unverified proposals. The first session checks them. Maestro is not the fallback when that check fails.
