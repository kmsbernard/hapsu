# Drift candidate

Record a candidate only when the weekly drift job reports a new SDK version for a React Native sender (Q6). The prompt must quote that verdict, the package, the pinned version, and the reported version. If the prompt does not include the weekly job's report, stop `BLOCKED_ENV`. Do not query the registry to decide that a version is new. Do not run this on a timer of your own.

The weekly drift job reports `NATIVE_UPDATE_DUE` for React Native senders because they run on macOS simulators and emulators rather than Linux CI. Whether that verdict opens an issue is not this agent's decision.

The candidate is a scratch recording. It does not replace the committed fixtures. A version bump is a separate change, and this agent does not make it.

## Script

The Mac scratch runner is [harness/recorders/rn/agent/rn-drift-candidate.ts](../../../harness/recorders/rn/agent/rn-drift-candidate.ts). It:

1. Copies [harness/recorders/rn/app](../../../harness/recorders/rn/app) into an isolated scratch directory outside the git repository/worktree (skipping `node_modules`, `ios`, `android`, `.expo`, `dist`, and `variants`).
2. Rewrites only the scratch copy's `package.json` to pin the target RN SDK version (dropping stale `@posthog/core` overrides when changing `posthog-react-native` away from `4.87.3`, or using [harness/recorders/rn/app/variants/posthog-v1](../../../harness/recorders/rn/app/variants/posthog-v1) for exact `5.1.0` `--same-pin` runs) and installs it with `npm install --no-audit --no-fund` (or `npm ci --no-audit --no-fund` when an exact lockfile matches), then verifies the installed `node_modules/<package>/package.json` matches the target version.
3. Runs `npx expo prebuild --platform <ios|android>` inside the scratch copy.
4. Starts the unattended recorder against the local stub proxy (no live Cloudflare required):
   ```bash
   HAPSU_NO_STORED_AUTH=1 pnpm harness record <protocol> <sender> \
     --mode <payloads|faults> --upstream stub --unattended \
     --port <port> --timeout <sec> [--scenario <id>] --out <scratch>/out
   ```
5. Launches the Expo dev build from `<scratch>/app` with `EXPO_PUBLIC_HAPSU_DRIVE=1`, `EXPO_PUBLIC_HAPSU_RECORDER=http://<127.0.0.1|10.0.2.2>:<port>`, `EXPO_PUBLIC_HAPSU_RECORDER_PORT=<port>`, and `EXPO_PUBLIC_HAPSU_RECORDER_FORCE=1` (plus `REACT_NATIVE_PACKAGER_HOSTNAME=127.0.0.1` on iOS and `EXPO_PUBLIC_MIXPANEL_JS_MODE=1` for `mixpanel/rn-js`), waits for the unattended recorder to receive `driver-finished` and exit `0`, and tears down the Expo/Metro process group cleanly. Because `EXPO_PUBLIC_HAPSU_RECORDER_FORCE=1` is set, [harness/recorders/rn/app/src/config.ts](../../../harness/recorders/rn/app/src/config.ts) ignores and clears any stale saved AsyncStorage `hapsu.recorderUrl` override before SDK clients initialize, making the local stub URL strictly authoritative.
6. Runs candidate drift comparison against the recorded scratch fixtures with the resolved version forwarded explicitly via `--candidate-version` (zero redundant npm registry lookups during drift, while still enforcing strict Format 2 provenance for protocol, sender, package, and version):
   ```bash
   HAPSU_NO_STORED_AUTH=1 pnpm harness drift \
     --protocol <protocol> --sender <sender> \
     --candidate-dir <scratch>/out/<protocol>/<sender>/<target-version> \
     --candidate-version <target-version> \
     [--same-pin] [--no-worker-replay] --out-json <scratch>/drift-report.json --markdown
   ```

## Prerequisites

Use the same worktree, environment check, and headless rules as [rn-ios-android.md](./rn-ios-android.md):

1. Work in a git worktree on `rec/<protocol>-<sender>-<YYYYMMDD>` cut from `origin/main` outside the main checkout.
2. Run [env-check.sh](../../../harness/recorders/rn/agent/env-check.sh) with no flags. Do not start a simulator while `required_ok` is false. Follow [environment.md](./environment.md) and [approvals.md](./approvals.md) if a required tool is missing.
3. Hold `caffeinate -dimsu` for the length of the session and stop it when done (including on failure).
4. Boot one iOS Simulator (`xcrun simctl boot <udid>`) or one headless Android Emulator (`emulator -avd <name> -no-window -no-snapshot`, `adb wait-for-device`, `adb reverse tcp:8787 tcp:8787`).
5. Run `HAPSU_NO_STORED_AUTH=1 pnpm harness preflight`.

## Usage

Preview the exact plan without writing to disk (works on any OS, including Linux CI). `--dry-run` is a plan and validation check (validating flags, target/legacy guards, scratch-dir isolation and non-empty check, `--out-json` path protection, and version resolution); live preflight (`env-check.sh`), `npm install`, `expo prebuild`, simulator launch, and pre/post SHA-256 hashing run only during live execution:

```bash
HAPSU_NO_STORED_AUTH=1 node --experimental-strip-types \
  harness/recorders/rn/agent/rn-drift-candidate.ts \
  --protocol <protocol> --sender <sender> --sdk-version <reported-version> --dry-run
```

Run the unattended drift candidate comparison on macOS using the reported version from the weekly drift job (does not query the npm registry during version resolution or drift comparison):

```bash
HAPSU_NO_STORED_AUTH=1 node --experimental-strip-types \
  harness/recorders/rn/agent/rn-drift-candidate.ts \
  --protocol <protocol> --sender <sender> --sdk-version <reported-version>
```

For an ad-hoc developer check resolving the latest published version directly from npm (not used by the Mac agent when following Q6 weekly-report prompts), pass `--latest` (or omit `--sdk-version`):

```bash
HAPSU_NO_STORED_AUTH=1 node --experimental-strip-types \
  harness/recorders/rn/agent/rn-drift-candidate.ts \
  --protocol <protocol> --sender <sender> --latest
```

To smoke-test the pipeline against the currently pinned version without a newer release on npm, pass `--same-pin`:

```bash
HAPSU_NO_STORED_AUTH=1 node --experimental-strip-types \
  harness/recorders/rn/agent/rn-drift-candidate.ts \
  --protocol <protocol> --sender <sender> --same-pin
```

### Flags

| Flag | Required | Default | Purpose |
|---|---|---|---|
| `--protocol <id>` | yes | — | Protocol manifest id (`segment`, `posthog`, `mixpanel`) |
| `--sender <id>` | yes | — | `rn-expo` sender id (`rn-ios`, `rn-android`, `rn-js`, `rn-ios-v1`, `rn-android-v1`) |
| `--sdk-version <ver>` | no | `latest` (or pinned with `--same-pin`) | Exact semver from the weekly drift report, or `latest` |
| `--latest` | no | false | Resolve the latest published npm version via registry lookup |
| `--platform <ios\|android>` | no | inferred from sender (`ios` for `rn-js`) | Target simulator/emulator platform; rejects mismatches with sender |
| `--device <name-or-udid>` | no | Expo default booted target | Forwarded as `--device` to `npx expo run:ios` or `npx expo run:android` |
| `--mode <payloads\|faults>` | no | `payloads` | Recorder mode forwarded to `pnpm harness record` |
| `--scenario <id>` | no | protocol default | Optional scenario id forwarded to `pnpm harness record` |
| `--port <1..65535>` | no | `8787` | Local recorder proxy port (`--port`, `EXPO_PUBLIC_HAPSU_RECORDER`, and `EXPO_PUBLIC_HAPSU_RECORDER_PORT`) |
| `--timeout <sec>` | no | `600` | Unattended recording timeout in seconds |
| `--same-pin` | no | false | Compare a fresh scratch recording of the pinned version (`drift --same-pin --candidate-version <pinned>`) |
| `--no-worker-replay` | no | false | Forward `--no-worker-replay` to `pnpm harness drift` |
| `--scratch-dir <dir>` | no | ephemeral `mkdtemp` in OS tmpdir | Custom scratch directory; must be strictly outside the repo and empty/non-existent |
| `--keep-scratch` | no | false | Keep the scratch directory on disk after completion (otherwise cleaned up in `finally`) |
| `--out-json <file>` | no | none | Copy the drift report JSON to `<file>`; refuses protected repo paths |
| `--dry-run` | no | false | Plan & validation check (flags, paths, version resolution); writes nothing to disk |
| `--json` | no | false | Emit structured JSON output |
| `-h`, `--help` | no | false | Print usage and exit `0` |

## Safety guarantees

The script enforces these invariants programmatically on every run:

- **Scratch isolation:** The scratch directory must sit strictly outside the git repository/worktree (checked using symlink-resolved canonical paths and path-component boundaries, so `..`-prefixed names like `<repo>/..scratch` are also rejected) and cannot be a filesystem root, `$HOME`, the OS temp root itself, or an existing non-empty directory.
- **Protected `--out-json` guard (pre-write prevention):** Refuses writing `--out-json` inside `fixtures/`, `harness/recorders/rn/app/`, frozen contract paths (`packages/schema/`, `packages/core/src/`, `harness/core/`), or governance files (`harness/reencoded-wire.json`, `fixtures/rows-changelog.json`, `docs/spec-waivers.json`, `packages/checks/known-defects.json`), including `..`-prefixed filenames such as `<repo>/fixtures/..report.json`, before any step runs.
- **No `fixtures/` or pin mutations (post-run detection backstop):** Recording always writes under `<scratch>/out`. Before any step runs, the script computes a SHA-256 snapshot of every file under `fixtures/`, plus [harness/reencoded-wire.json](../../../harness/reencoded-wire.json), [fixtures/rows-changelog.json](../../../fixtures/rows-changelog.json), [harness/recorders/rn/app/package.json](../../../harness/recorders/rn/app/package.json), and [harness/recorders/rn/app/package-lock.json](../../../harness/recorders/rn/app/package-lock.json). In `finally` (even on failure or cancellation), it re-hashes those paths and fails closed with `SAFETY_VIOLATION` (exit `1`) if anything was added, removed, or modified.
- **Authoritative local stub endpoint & no live Cloudflare:** Every child command sets `HAPSU_NO_STORED_AUTH=1`, records strictly against `--upstream stub`, and launches the scratch app with `EXPO_PUBLIC_HAPSU_RECORDER_FORCE=1` so `resolveRecorderUrl()` ignores and clears any stale saved AsyncStorage `hapsu.recorderUrl` override before SDK clients initialize.
- **Signal cancellation & clean teardown:** Every active subprocess across all phases (`npm install`, `expo prebuild`, recorder readiness/execution, Expo/Metro launch, and `harness drift`) is tracked. On `SIGINT` (exit `130`) or `SIGTERM` (exit `143`), the script terminates every active child process group, halts all remaining phases, removes `<scratch>` unless `--keep-scratch` is passed, and verifies protected paths remained unchanged.
- **Explicit target version alignment:** Passes `--candidate-version <target-version>` to `pnpm harness drift` alongside `--candidate-dir` so explicit weekly-report versions are compared without redundant npm lookups while strict Format 2 provenance validation still rejects mismatched capture versions.
- **Legacy sender guard (Q4):** Passing a pinned legacy sender such as `segment/rn-legacy` stops immediately with exit `2` (`BLOCKED_NEEDS_HUMAN`) without copying the app or installing packages.

## Commit scope

Do not copy the scratch tree into `fixtures/`. Do not commit a pin change, a lockfile, or any edit under `fixtures/`, [harness/reencoded-wire.json](../../../harness/reencoded-wire.json), or [fixtures/rows-changelog.json](../../../fixtures/rows-changelog.json).

Commit the run report only (`harness/recorders/rn/results/runs/<run-id>/report.md`): the weekly verdict you were given, the candidate version, the drift verdict, and the scratch path. Scan and push as in [rn-ios-android.md](./rn-ios-android.md). Mul opens the pull request. The agent does not.

## Backgrounding and waivers

A candidate session follows the same unverified backgrounding check, the same Q2 constructed fields, and the same Q3 replay waiver as a normal session. A legacy 2.20.5 candidate is not a reason to build the old SDK by hand. Q4 still ends in a waiver request to the PM (brief amendment 15), status `BLOCKED_NEEDS_HUMAN`.

## Troubleshooting

| Exit / Symptom | Meaning & Action |
|---|---|
| Exit `0` (completed drift report) | Under the `pnpm harness drift` CLI convention, exit `0` means the comparison completed without `CHECK_ERROR` — it covers **both** `COMPATIBLE` and completed drift verdicts (`COMPATIBLE_WITH_ADDITIONS`, `NEEDS_REVIEW`, `BROKEN`, `NO_NEW_VERSION`). Always inspect the drift report's `verdict` and `needsIssue` fields rather than assuming exit `0` means no drift. |
| Exit `2` with `BLOCKED_ENV` (non-macOS host) | Live recording requires macOS (`darwin`). Use `--dry-run` on Linux, or run on the Mac recording host. |
| Exit `2` with `BLOCKED_ENV` from `env-check.sh` | If fixing the missing/mismatched required tool requires installing software or running `bootstrap.sh --apply`, escalate as `BLOCKED_APPROVAL` per [approvals.md](./approvals.md) and [environment.md](./environment.md). Otherwise stop `BLOCKED_ENV` and quote the error line. |
| Exit `2` with `BLOCKED_ENV` (session timeout) | Follow the simulator/emulator repair procedure in [environment.md](./environment.md) (at most two repairs), then stop `BLOCKED_ENV`. |
| Exit `2` with `BLOCKED_ENV` (`NATIVE_UPDATE_DUE`) | `pnpm harness drift` still returned `NATIVE_UPDATE_DUE` despite `--candidate-dir`. Stop `BLOCKED_ENV`; do not copy scratch files into `fixtures/`. |
| Exit `2` with `BLOCKED_NEEDS_HUMAN` | Script-enforced refusal for pinned legacy senders (`segment/rn-legacy`, Q4). Request a PM waiver per [approvals.md](./approvals.md). (If an Expo build fails due to an Apple signing prompt, the script exits `1` with Expo's error output; the operator still escalates as `BLOCKED_NEEDS_HUMAN` per [environment.md](./environment.md).) |
| Exit `1` with `Installed <pkg> version mismatch` | npm resolved a different version than `--sdk-version` in `<scratch>/app`. Re-run with `--keep-scratch` and inspect `<scratch>/app/package.json` and `npm` logs. |
| Exit `1` with `CHECK_ERROR` in drift report | Drift comparison could not complete (e.g., missing/malformed candidate fixtures, provenance mismatch against `--candidate-version`, offline Worker replay failure, or registry error). Inspect stderr/stdout and fix the underlying error; never treat `CHECK_ERROR` as green. |
| Exit `1` with `SAFETY_VIOLATION` | A protected path under `fixtures/`, `harness/reencoded-wire.json`, or `harness/recorders/rn/app/` changed during the run. Inspect `git status` and stop immediately without committing. |
| Exit `130` / `143` (`Cancelled by SIGINT/SIGTERM`) | Run was interrupted by `SIGINT` (`130`) or `SIGTERM` (`143`). Active subprocesses were terminated, remaining phases were halted, and scratch cleanup + immutability checks ran. |
