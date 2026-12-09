# Mac Recording Run Report — PostHog & Segment React Native Call-File Re-Recording (`#93`)

- **status:** `PASS`
- **run_id:** `20261209-rn-rerecord-calls-93`
- **issue:** `#93` (H24: Re-record PostHog and Segment RN scenarios with call files on Mac)
- **branch:** `feat/rerecord-rn-calls-93`
- **senders:**
  - `posthog/rn-ios` (`posthog-react-native@4.87.3`, `@posthog/core@1.69.2`)
  - `posthog/rn-android` (`posthog-react-native@4.87.3`, `@posthog/core@1.69.2`)
  - `segment/rn-ios` (`@segment/analytics-react-native@2.24.2`)
  - `segment/rn-android` (`@segment/analytics-react-native@2.24.2`)
- **upstream:** `stub` (local manifest-driven stub proxy, `--unattended`, `--fail-closed-keys`, synthetic fixture keys only, zero live vendor or Cloudflare calls)
- **reencoded-wire.json:** cleared all 76 replaced entries (`76 → 0`, now `[]`)

## Environment Summary (`poc/5/rn-recorder/agent/env-check.sh`)

- `required_ok: true` (all required checks passed)
- Host: macOS `27.2.1` (`arm64`, Apple M1 Pro), logged-in GUI console session verified (`required: true`, `status: ok`)
- Toolchain: Node `v24.23.0`, pnpm `10.33.0`, Xcode `27.2`, CocoaPods `1.16.2`, Android Emulator `36.1.9.0`
- Ephemeral build: copied `poc/5/rn-recorder/app/` outside the worktree (`/tmp/hapsu-rn-93`), built with `npm ci && npx tsc --noEmit && CI=1 npx expo prebuild --clean`, `xcodebuild` (iOS Simulator Debug), and `./gradlew assembleDebug` (Android Debug), driven by Metro with `EXPO_PUBLIC_HAPSU_DRIVE=1 EXPO_PUBLIC_HAPSU_UNATTENDED=1`.
- Devices used (shut down cleanly after recording):
  - iOS Simulator: `iPhone 18 Pro` (`iOS 27.2`, UDID `<redacted-sim-udid>`)
  - Android Emulator: `PatchE2E_API36` (`Android 16`, API 36, `arm64-v8a`, headless `-no-window -no-snapshot`)

## Recorded Scenarios (5/5 per platform)

Every scenario was recorded unattended via `HAPSU_NO_STORED_AUTH=1 pnpm harness record <protocol> <sender> --mode payloads --upstream stub --unattended --scenario <id>`:

- `startup` (fresh app install / cleared storage; both Segment and PostHog)
- `baseline-segment` (Segment RN 2.24.2)
- `baseline-posthog` (PostHog RN 4.87.3)
- `identity-journey` (both Segment and PostHog, including force-stop / `terminate` + relaunch)
- `lifecycle` (both Segment and PostHog, two background/foreground cycles with `10 s` and `60 s` waits after `appstate: background` observed in `timeline.jsonl`; iOS via Safari switch + app relaunch, Android via `KEYCODE_HOME` + `am start -n dev.hapsu.rnrecorder/.MainActivity`)

## Supporting Recorder / Test Fixes

- `poc/5/rn-recorder/app/src/actions.ts`: on `ph.identify`, move `hapsu_step` inside `$set` when `$set` is already present (because `@posthog/core` `identify()` uses `properties.$set || properties` and otherwise drops sibling top-level keys, ensuring `baseline-posthog#3` and `identity-journey#4` arrive on the wire and pass Layer 2).
- `poc/5/rn-recorder/postprocess/calls.ts` + `poc/5/rn-recorder/selftest/calls.test.ts`: track the active PostHog `distinctId` so `ph.alias` emits `user` = active identified user (`rn-ph-user-1`), matching PostHog `$create_alias` wire semantics and `identity_edges.to_id`.
- `poc/5/rn-recorder/postprocess/postprocess.ts`: scope `writeFixtures()` to runs where `run.scenario.sdks.includes(sdk)` so unattended single-SDK runs do not leak the other SDK's cold-start config/settings request into the wrong protocol folder.
- `harness/quality/renderers/{posthog,segment}.ts` & `harness/test/drift.test.ts`: update static RN baseline fixture references from `baseline-*-1.json` (now the cold-start `GET /config` or `GET /settings` aux request) to `baseline-*-2.json` (the first event batch), and skip `*.calls.json` companions in the RN drift test fixture loops.

## Artifacts Committed

- `fixtures/posthog/rn-ios/4.87.3/recorded-ios/` — 27 Format 2 fixtures, 21 `*.rows.json` (`21 → 21`: 4 added, 17 modified, 4 aux-shifted deleted), 4 `*.calls.json` (`startup`, `baseline-posthog`, `identity-journey`, `lifecycle`), `README.md`
- `fixtures/posthog/rn-android/4.87.3/recorded-android/` — 26 Format 2 fixtures, 20 `*.rows.json` (`20 → 20`: 4 added, 16 modified, 4 aux-shifted deleted), 4 `*.calls.json`, `README.md`
- `fixtures/segment/rn-ios/2.24.2/recorded-ios/` — 20 Format 2 fixtures, 16 `*.rows.json` (`16 → 16`: 3 added, 13 modified, 3 aux-shifted deleted), 4 `*.calls.json` (`startup`, `baseline-segment`, `identity-journey`, `lifecycle`), `README.md`
- `fixtures/segment/rn-android/2.24.2/recorded-android/` — 19 Format 2 fixtures, 15 `*.rows.json` (`15 → 15`: 3 added, 12 modified, 3 aux-shifted deleted), 4 `*.calls.json`, `README.md`
- `fixtures/rows-changelog.json` — owner-approved verbatim `--reason` entry
- `harness/reencoded-wire.json` — cleared all 76 replaced entries (`76 → 0`)
- `poc/5/rn-recorder/results/runs/20261209-rn-rerecord-calls-93/report.md`
