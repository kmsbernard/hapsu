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
- Host: macOS `27.2.1` (`arm64`, Apple M1 Pro), logged-in GUI console session verified (`required: true`, `status: ok`)
- Toolchain: Node `v24.23.0`, pnpm `10.33.0`, Xcode `27.2`, CocoaPods `1.16.2`, JDK `17.0.12`, Android Emulator `36.1.9.0`
- Ephemeral build: copied `poc/5/rn-recorder/app/` with `poc/5/rn-recorder/app/variants/posthog-v1/package{,-lock}.json` outside the worktree (`/tmp/hapsu-rn-posthog-v1-128`), built with `npm ci && npx tsc --noEmit && CI=1 npx expo prebuild` and `EXPO_PUBLIC_HAPSU_DRIVE=1`.
- Devices used (shut down cleanly after recording):
  - iOS Simulator: `iPhone 18 Pro` (`iOS 27.2`, UDID `<redacted-sim-udid>`)
  - Android Emulator: `PatchE2E_API36` (`Android 16`, API 36, `arm64-v8a`, headless `-no-window -no-snapshot`)

## Recorded Scenarios (11/11 per platform)

Every scenario was recorded unattended via `HAPSU_NO_STORED_AUTH=1 pnpm harness record posthog <sender> --upstream stub --unattended --mode <payloads|faults> --scenario <id>`:

- **Payload / identity / lifecycle (`--mode payloads`, `fixtures: true`):**
  - `startup` (fresh app install / cleared storage)
  - `baseline-posthog`
  - `identity-journey` (including force-stop & relaunch)
  - `lifecycle` (two background/foreground cycles with **requested** host waits of `10 s` and `60 s`; observed `Application Backgrounded` → `Application Opened` SDK event intervals: iOS `5.686 s` and `60.104 s`; Android `10.090 s` and `60.072 s`)
- **Fault / retry (`--mode faults`, `fixtures: false`):**
  - `err-400`, `err-401`, `err-413`, `err-429-retry-after` (`Retry-After: 10`), `err-429`, `err-503`, `err-network` (socket drop)

### Backgrounding Verification (`timeline.jsonl` `appstate`)

- **iOS Simulator:** `xcrun simctl launch <redacted-sim-udid> com.apple.mobilesafari` followed by `xcrun simctl launch <redacted-sim-udid> dev.hapsu.rnrecorder` produced `inactive` → `background` → `active` `appstate` lines in `timeline.jsonl` on both cycles. During cycle 1 (requested 10 s host sleep), Simulator spent `5.120 s` cold-launching Safari in the `inactive` transition before entering `background`, yielding an observed `Application Backgrounded` (`09:59:18.691Z`) → `Application Opened` (`09:59:24.377Z`) interval of `5.686 s`. Cycle 2 (warm Safari) measured `60.104 s` (`09:59:28.037Z` → `10:00:28.141Z`).
- **Android Emulator (API 36):** `adb shell input keyevent KEYCODE_HOME` produced `background`. Note for runbook follow-up: `adb shell monkey -p dev.hapsu.rnrecorder -c android.intent.category.LAUNCHER 1` exited non-zero on Android 16 (`SYS_KEYS has no physical keys`); bringing the activity back with `adb shell am start -n dev.hapsu.rnrecorder/.MainActivity` resumed the existing task cleanly and produced `background` → `active` `appstate` lines on both cycles, with observed `Application Backgrounded` → `Application Opened` intervals of `10.090 s` (`11:17:50.235Z` → `11:18:00.325Z`) and `60.072 s` (`11:18:03.397Z` → `11:19:03.469Z`).

Sanitized `04-lifecycle/timeline.jsonl` `appstate` and completion-mark excerpts:

```jsonl
# iOS (04-lifecycle, session 20261209-1859)
{"at":"2026-12-09T09:59:13.600Z","t_ms":8165,"type":"appstate","state":"inactive"}
{"at":"2026-12-09T09:59:18.720Z","t_ms":13285,"type":"appstate","state":"background"}
{"at":"2026-12-09T09:59:24.381Z","t_ms":18946,"type":"appstate","state":"active"}
{"at":"2026-12-09T09:59:24.384Z","t_ms":18949,"type":"mark","label":"driver-manual-done","data":{"manual":"background","index":1}}
{"at":"2026-12-09T09:59:27.219Z","t_ms":21784,"type":"appstate","state":"inactive"}
{"at":"2026-12-09T09:59:28.056Z","t_ms":22621,"type":"appstate","state":"background"}
{"at":"2026-12-09T10:00:28.146Z","t_ms":82711,"type":"appstate","state":"active"}
{"at":"2026-12-09T10:00:28.147Z","t_ms":82712,"type":"mark","label":"driver-manual-done","data":{"manual":"background","index":2}}
{"at":"2026-12-09T10:01:03.789Z","t_ms":118354,"type":"mark","label":"driver-finished","data":null}
```

```jsonl
# Android (04-lifecycle, session 20261209-2017)
{"at":"2026-12-09T11:17:49.983Z","t_ms":5572,"type":"appstate","state":"background"}
{"at":"2026-12-09T11:18:00.091Z","t_ms":15680,"type":"mark","label":"driver-manual-done","data":{"manual":"background","index":1}}
{"at":"2026-12-09T11:18:00.091Z","t_ms":15680,"type":"appstate","state":"active"}
{"at":"2026-12-09T11:18:03.145Z","t_ms":18734,"type":"appstate","state":"background"}
{"at":"2026-12-09T11:19:03.240Z","t_ms":78829,"type":"mark","label":"driver-manual-done","data":{"manual":"background","index":2}}
{"at":"2026-12-09T11:19:03.243Z","t_ms":78832,"type":"appstate","state":"active"}
{"at":"2026-12-09T11:19:39.136Z","t_ms":114725,"type":"mark","label":"driver-finished","data":null}
```

## Observed Capture v1 Wire & Fault/Retry Findings (`posthog-react-native@5.1.0`)

> **Stub-mode Recovery Correction (authoritative for `#62`/`#64`):** Unchanged `poc/5/rn-recorder/postprocess/postprocess.ts:603` filters recovery deliveries strictly on `answered_by === "worker"`, so the generated platform JSON/Markdown files (`posthog-react-native-5.1.0-{ios,android}.{json,md}`) report `delivered_after_recovery: false` and `outcome: "retried_then_dropped"` on `--upstream stub` runs. [stub-recovery-evidence.json](./stub-recovery-evidence.json) is the authoritative, source-backed recovery record superseding those derived stub fields for `#62`/`#64`.

- **Wire format (both iOS and Android):**
  - Endpoint: `POST /i/v1/analytics/events` (plus aux `GET /array/phc_FAKE...00/config` and `POST /flags/`)
  - Headers: `authorization: Bearer phc_FAKE...00`, `content-type: application/json`, `posthog-sdk-info: posthog-react-native/5.1.0`, `posthog-attempt`, `posthog-request-id` (UUIDv7), `posthog-request-timestamp`, `user-agent: posthog-react-native/5.1.0`
  - Compression: uncompressed JSON (`content-encoding` absent) by default on both iOS and Android.
  - Session ID: promoted to top-level `event.session_id` (not inside `properties`).

- **Per-status fault/retry behavior (authoritative summary from [stub-recovery-evidence.json](./stub-recovery-evidence.json), SDK defaults):**

| Scenario | iOS ingest reqs (failed / 200) | iOS probes (survived restart / delivered 200) | Android ingest reqs (failed / 200) | Android probes (survived restart / delivered 200) | Authoritative outcome & observed SDK behavior |
|---|---|---|---|---|---|
| `err-400` | 2 (2 / 0) | 0/3 / 0/3 | 2 (2 / 0) | 0/3 / 0/3 | `dropped_permanent` — dropped on 1st attempt |
| `err-401` | 2 (2 / 0) | 0/3 / 0/3 | 2 (2 / 0) | 0/3 / 0/3 | `dropped_permanent` — dropped on 1st attempt |
| `err-413` | 13 (13 / 0) | 0/8 / 0/8 | 13 (13 / 0) | 0/8 / 0/8 | `dropped_permanent` — batch halved `9→4→2→1`, then each 1-event batch dropped on 413 (new `PostHog-Request-Id`, `PostHog-Attempt: 1` per split) |
| `err-429-retry-after` (`10s`) | 22 (21 / 1) | 3/3 / 3/3 | 23 (22 / 1) | 3/3 / 3/3 | `recovered_delivered_all_probes` — honors `Retry-After: 10` as minimum wait, then exponential backoff capped at 30 s; survives restart; 3/3 delivered on recovery |
| `err-429` | 24 (23 / 1) | 3/3 / 3/3 | 23 (22 / 1) | 3/3 / 3/3 | `recovered_delivered_all_probes` — exponential backoff (`~1s→2s→4s→8s→16s→30s` with jitter); stable `PostHog-Request-Id` and incrementing `PostHog-Attempt` per process lifetime; survives restart; 3/3 delivered on recovery |
| `err-503` | 23 (22 / 1) | 3/3 / 3/3 | 24 (23 / 1) | 3/3 / 3/3 | `recovered_delivered_all_probes` — same exponential backoff (`1s→30s`), survives restart; 3/3 delivered on recovery |
| `err-network` | 24 (23 / 1) | 3/3 / 3/3 | 43 (42 / 1) | 3/3 / 3/3 | `recovered_delivered_all_probes` — same exponential backoff (`1s→30s`), survives restart; 3/3 delivered on recovery (Android OkHttp performs an immediate transport retry per dropped socket, doubling wire requests with repeated `PostHog-Attempt` values) |

- **Notes on `postprocess.ts` output (code untouched per recording-only scope; tracked for follow-up):**
  1. `postprocess.ts:603` checks `answered_by === "worker"` / `worker.rows`, so against `--upstream stub` (before I15 / `#64` adapts Capture v1 in `hapsu-ingest`) its raw JSON/MD tables report `delivered_after_recovery: false` / `retried_then_dropped`. [stub-recovery-evidence.json](./stub-recovery-evidence.json) supersedes those derived stub fields.
  2. `postprocess.ts` checks `properties.$session_id` rather than Capture v1's top-level `session_id`, so its identity table reports `session_id.distinct_values = 0` even though every Capture v1 event includes top-level `session_id`.

## Artifacts Committed

- `fixtures/posthog/rn-ios-v1/5.1.0/recorded-ios/` — 27 Format 2 fixtures, 4 `.calls.json` files (`startup`, `baseline-posthog`, `identity-journey`, `lifecycle`), `README.md`
- `fixtures/posthog/rn-android-v1/5.1.0/recorded-android/` — 26 Format 2 fixtures, 4 `.calls.json` files (`startup`, `baseline-posthog`, `identity-journey`, `lifecycle`), `README.md`
- `poc/5/rn-recorder/results/posthog-react-native-5.1.0-ios.json` and `poc/5/rn-recorder/results/posthog-react-native-5.1.0-ios.md`
- `poc/5/rn-recorder/results/posthog-react-native-5.1.0-android.json` and `poc/5/rn-recorder/results/posthog-react-native-5.1.0-android.md`
- `poc/5/rn-recorder/results/runs/20261209-posthog-v1-rn-128/report.md`
- `poc/5/rn-recorder/results/runs/20261209-posthog-v1-rn-128/stub-recovery-evidence.json`

## Secret / PII Scan & Verification

- Secret / PII / host-username / LAN-IP scan across **all 69 committed files** in `git diff --name-only origin/main...HEAD` (including `report.md`, `stub-recovery-evidence.json`, and decoded `body_base64` payloads): **0 hits** (synthetic key `phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00` and synthetic `a@example.com` only).
- `HAPSU_NO_STORED_AUTH=1 pnpm harness check`: PASS (3 test files, 8/8 tests)
- `pnpm --filter @hapsu/harness test`: PASS (24 test files, 252/252 tests)
- `pnpm --filter @hapsu/checks test`: PASS (22 test files, 239/239 tests)
- `GITHUB_PR_NUMBER=155 node --experimental-strip-types packages/checks/src/issue-audit.ts`: PASS
- `pnpm lint`: PASS (`biome check .`, 0 errors)
- `pnpm typecheck`: PASS
- `git diff --check origin/main...HEAD`: PASS (0 whitespace/conflict issues)
