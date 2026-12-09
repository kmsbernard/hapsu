# Mac Recording Run Report — PostHog Capture v1 React Native (`#128`)

- **status:** `PASS`
- **run_id:** `20261209-posthog-v1-rn-128`
- **issue:** `#128` (H14: Record PostHog Capture v1 React Native payloads and faults on Mac)
- **branch:** `rec/posthog-capture-v1-rn-128`
- **senders:** `posthog/rn-ios-v1` (`posthog-react-native@5.1.0`, `@posthog/core@1.72.0`), `posthog/rn-android-v1` (`posthog-react-native@5.1.0`, `@posthog/core@1.72.0`)
- **upstream:** `stub` (local manifest-driven stub proxy, `--unattended`, `--fail-closed-keys`, synthetic fixture keys only, zero live vendor or Cloudflare calls)
- **reencoded-wire.json:** no matching lines (brand-new Capture v1 fixtures; file untouched)

## Environment Summary (`poc/5/rn-recorder/agent/env-check.sh`)

- `required_ok: true` (14/14 required checks passed)
- Host: macOS `27.2.1` (`arm64`, Apple M1 Pro), `console_user: kimminsik`
- Toolchain: Node `v24.23.0`, pnpm `10.33.0`, Xcode `27.2`, CocoaPods `1.16.2`, JDK `17.0.12`, Android Emulator `36.1.9.0`
- Ephemeral build: copied `poc/5/rn-recorder/app/` with `poc/5/rn-recorder/app/variants/posthog-v1/package{,-lock}.json` outside the worktree (`/tmp/hapsu-rn-posthog-v1-128`), built with `npm ci && npx tsc --noEmit && CI=1 npx expo prebuild` and `EXPO_PUBLIC_HAPSU_DRIVE=1`.
- Devices used (shut down cleanly after recording):
  - iOS Simulator: `iPhone 18 Pro` (`iOS 27.2`, UDID `A5C031D0-3C52-4D57-9461-81A784B1DB8F`)
  - Android Emulator: `PatchE2E_API36` (`Android 16`, API 36, `arm64-v8a`, headless `-no-window -no-snapshot`)

## Recorded Scenarios (11/11 per platform)

Every scenario was recorded unattended via `HAPSU_NO_STORED_AUTH=1 pnpm harness record posthog <sender> --upstream stub --unattended --mode <payloads|faults> --scenario <id>`:

- **Payload / identity / lifecycle (`--mode payloads`, `fixtures: true`):**
  - `startup` (fresh app install / cleared storage)
  - `baseline-posthog`
  - `identity-journey` (including force-stop & relaunch)
  - `lifecycle` (including two background/foreground cycles — 10 s and 60 s)
- **Fault / retry (`--mode faults`, `fixtures: false`):**
  - `err-400`, `err-401`, `err-413`, `err-429-retry-after` (`Retry-After: 10`), `err-429`, `err-503`, `err-network` (socket drop)

### Backgrounding Verification (`timeline.jsonl` `appstate`)

- **iOS Simulator:** `xcrun simctl launch <udid> com.apple.mobilesafari` followed by `xcrun simctl launch <udid> dev.hapsu.rnrecorder` produced `inactive` → `background` → `active` `appstate` lines in `timeline.jsonl` on both cycles.
- **Android Emulator (API 36):** `adb shell input keyevent KEYCODE_HOME` produced `background`. Note for runbook follow-up: `adb shell monkey -p dev.hapsu.rnrecorder -c android.intent.category.LAUNCHER 1` exited non-zero on Android 16 (`SYS_KEYS has no physical keys`); bringing the activity back with `adb shell am start -n dev.hapsu.rnrecorder/.MainActivity` resumed the existing task cleanly and produced `background` → `active` `appstate` lines on both cycles.

## Observed Capture v1 Wire & Fault/Retry Findings (`posthog-react-native@5.1.0`)

- **Wire format (both iOS and Android):**
  - Endpoint: `POST /i/v1/analytics/events` (plus aux `GET /array/phc_FAKE...00/config` and `POST /flags/`)
  - Headers: `authorization: Bearer phc_FAKE...00`, `content-type: application/json`, `posthog-sdk-info: posthog-react-native/5.1.0`, `posthog-attempt`, `posthog-request-id` (UUIDv7), `posthog-request-timestamp`, `user-agent: posthog-react-native/5.1.0`
  - Compression: uncompressed JSON (`content-encoding` absent) by default on both iOS and Android.
  - Session ID: promoted to top-level `event.session_id` (not inside `properties`).

- **Per-status fault/retry behavior (`requests.jsonl` counts, SDK defaults):**

| Scenario | iOS ingest reqs (failed / 200) | iOS probes (survived restart / delivered 200) | Android ingest reqs (failed / 200) | Android probes (survived restart / delivered 200) | Observed SDK behavior |
|---|---|---|---|---|---|
| `err-400` | 2 (2 / 0) | 0/3 / 0/3 | 2 (2 / 0) | 0/3 / 0/3 | Dropped on 1st attempt |
| `err-401` | 2 (2 / 0) | 0/3 / 0/3 | 2 (2 / 0) | 0/3 / 0/3 | Dropped on 1st attempt |
| `err-413` | 13 (13 / 0) | 0/8 / 0/8 | 13 (13 / 0) | 0/8 / 0/8 | Batch halved `9→4→2→1`, then each 1-event batch dropped on 413 (new `PostHog-Request-Id`, `PostHog-Attempt: 1` per split) |
| `err-429-retry-after` (`10s`) | 22 (21 / 1) | 3/3 / 3/3 | 23 (22 / 1) | 3/3 / 3/3 | Honors `Retry-After: 10` as minimum wait, then exponential backoff capped at 30 s; survives restart; 3/3 delivered on recovery |
| `err-429` | 24 (23 / 1) | 3/3 / 3/3 | 23 (22 / 1) | 3/3 / 3/3 | Exponential backoff (`~1s→2s→4s→8s→16s→30s` with jitter); stable `PostHog-Request-Id` and incrementing `PostHog-Attempt` per process lifetime; survives restart; 3/3 delivered on recovery |
| `err-503` | 23 (22 / 1) | 3/3 / 3/3 | 24 (23 / 1) | 3/3 / 3/3 | Same exponential backoff (`1s→30s`), survives restart; 3/3 delivered on recovery |
| `err-network` | 24 (23 / 1) | 3/3 / 3/3 | 43 (42 / 1) | 3/3 / 3/3 | Same exponential backoff (`1s→30s`), survives restart; 3/3 delivered on recovery (Android OkHttp performs an immediate transport retry per dropped socket, doubling wire requests with repeated `PostHog-Attempt` values) |

- **Notes on `postprocess.ts` output (code untouched per recording-only scope):**
  1. Because recordings ran against `--upstream stub` (before I15 / `#64` adapts Capture v1 in `hapsu-ingest`), `postprocess.ts` reports `not delivered` / `retried_then_dropped` in the generated `.md`/`.json` retry tables (which inspect `answered_by === "worker"` / `worker.rows`), whereas the raw `requests.jsonl` counts above confirm `3/3` probes arrived with HTTP `200 {"results": {}}` on recovery for `429`, `429+Retry-After`, `503`, and `network error`.
  2. `postprocess.ts` checks `properties.$session_id` rather than Capture v1's top-level `session_id`, so its identity table reports `session_id.distinct_values = 0` even though every Capture v1 event includes top-level `session_id`.

## Artifacts Committed

- `fixtures/posthog/rn-ios-v1/5.1.0/recorded-ios/` — 27 Format 2 fixtures, 4 `.calls.json` files (`startup`, `baseline-posthog`, `identity-journey`, `lifecycle`), `README.md`
- `fixtures/posthog/rn-android-v1/5.1.0/recorded-android/` — 26 Format 2 fixtures, 4 `.calls.json` files (`startup`, `baseline-posthog`, `identity-journey`, `lifecycle`), `README.md`
- `poc/5/rn-recorder/results/posthog-react-native-5.1.0-ios.json` and `poc/5/rn-recorder/results/posthog-react-native-5.1.0-ios.md`
- `poc/5/rn-recorder/results/posthog-react-native-5.1.0-android.json` and `poc/5/rn-recorder/results/posthog-react-native-5.1.0-android.md`
- `poc/5/rn-recorder/results/runs/20261209-posthog-v1-rn-128/report.md`

## Secret Scan & Verification

- Secret/PII/LAN-IP scan across all 67 recording artifact files: **0 hits** (synthetic key `phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00` only).
- `HAPSU_NO_STORED_AUTH=1 pnpm harness check --protocol posthog`: PASS (3 test files, 8/8 tests)
- `pnpm lint`: PASS
- `pnpm typecheck`: PASS
- `pnpm --filter @hapsu/checks test`: PASS (20 test files, 220/220 tests)
- `git diff --check origin/main...HEAD`: PASS (0 whitespace/conflict issues)
