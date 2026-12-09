# React Native SDK recording kit (task I8)

Everything needed to record what the real `@segment/analytics-react-native` 2.24.2 and
`posthog-react-native` 4.87.3 send from an Android emulator, an iOS simulator or a device, and
how each one retries when the server answers 400, 401, 413, 429 (with and without
`Retry-After`), 503 or drops the connection. Brief 6.2 common rule 6 and PoC 5 (1) to (3);
work plan decisions 8 and 12.

The person doing the recording follows **[CHECKLIST.md](./CHECKLIST.md)** (Korean). This file
is for whoever maintains the kit.

```
sample app (Expo dev build) ──▶ recorder :8787 ──▶ hapsu-ingest (local, createTestHarness)
  Segment RN 2.24.2               │ records every request      │ stream bindings → capture worker
  PostHog RN 4.87.3               │ or answers a planned status│   (rows observable)
  scenario runner ◀── /_rec/* ────┘ sessions/<session>/NN-<scenario>/requests.jsonl
                                          │
                          postprocess.ts ─┴─▶ fixtures/<protocol>/react-native/<version>/recorded-<platform>/
                                              results/<sdk>-<version>-<platform>.{json,md}
```

## Layout

| Path | What |
|---|---|
| `recorder/recorder.ts` | The recording proxy (Node, run with `--experimental-strip-types`) |
| `recorder/upstream.ts` | Starts `hapsu-ingest` locally like `apps/ingest/contract/run.ts` and reuses its `capture/worker.ts`, so the rows the Worker produced are recorded next to each request |
| `recorder/ctl.ts` | CLI for the control API: `status`, `list`, `start <id>`, `next`, `fail <status\|drop> [n\|forever] [--retry-after s] [--delay-ms ms] [--body json] [--sdk …]`, `recover`, `mark`, `stop` |
| `recorder/lib.ts` | Key replacement, body inspection, scripted answers, attempt counting |
| `scenarios/scenarios.json` | The scenarios as data: steps, retry spec, expected screen, what gets recorded |
| `app/` | Sample app: one screen, both SDKs, a step runner for the scenarios |
| `postprocess/postprocess.ts` | Session → fixtures, `*.calls.json`, results, diffs |
| `postprocess/calls.ts` | Timeline + `hapsu_step` → one calls file per scenario and protocol |
| `selftest/selftest.ts` | Device-free test of recorder, scenario switching, key replacement, post-processing |
| `results/` | Post-processing output (empty until a recording is processed) |
| `sessions/` | Raw recordings (git-ignored) |

## Commands

From the repository root, after `pnpm install` and `(cd poc/5/rn-recorder/app && npm ci)`:

```bash
node --experimental-strip-types poc/5/rn-recorder/selftest/selftest.ts       # ~15 s, no device
# Segment/PostHog steps, no taps: Metro with EXPO_PUBLIC_HAPSU_DRIVE=1 after `ctl start <id>`.
# EXPO_PUBLIC_HAPSU_DRIVE_H3=1 stays the Mixpanel-only driver.
node --experimental-strip-types poc/5/rn-recorder/recorder/recorder.ts --session android-20261130
(cd poc/5/rn-recorder/app && npx expo run:android)                            # or run:ios
node --experimental-strip-types poc/5/rn-recorder/postprocess/postprocess.ts poc/5/rn-recorder/sessions/android-20261130
```

Typecheck and lint. `pnpm check` lints these files with Biome and typechecks `recorder/`,
`postprocess/`, and `selftest/` (`tsc -p poc/5/rn-recorder/tsconfig.json` in the root `typecheck`
script). Node types come from the workspace `@types/node` already installed by `pnpm install`
(the same pnpm path `poc/2/tsconfig.json` uses). The sample app under `app/` is not a workspace
package; its `tsc` stays a separate command.

```bash
pnpm typecheck                                                  # includes the recorder kit
(cd poc/5/rn-recorder/app && npx tsc --noEmit && npx expo install --check)
(cd poc/5/rn-recorder/app && npm run bundle:android && npm run bundle:ios)   # Metro bundles into app/dist
```

## Why Expo SDK 58 (React Native 0.88.1)

- **Not Expo Go**: Segment RN ships its own native module (`AnalyticsReactNative`) and needs
  `@segment/sovran-react-native`; neither is in Expo Go (brief 6.2). PostHog RN would run in
  Expo Go, but one app with both SDKs needs a development build either way.
- **Expo dev build rather than a bare app**: with Continuous Native Generation the repository
  holds only `package.json`, `app.json` and three source files; `npx expo run:android|ios`
  generates the native projects, builds, installs and starts Metro in one command on both
  platforms. Cleartext HTTP and iOS ATS are set in `app.json`, not in hand-edited native files.
  PostHog's Expo install (`expo-application`, `expo-device`, `expo-file-system`,
  `expo-localization`) is its documented path for Expo apps.
- **Expo SDK 58 (React Native 0.88.1)**: Segment fixed its RN 0.81+ Android Kotlin build
  issues (`ActivityEventListener`, `ReactContextBaseJavaModule`) in 2.21.2/2.21.3 and widened
  `react-native-get-random-values` to `1.x || 2.x` in 2.24.0, so `@segment/analytics-react-native`
  2.24.2 no longer needs to stay on Expo SDK 53 (RN 0.79.6). Expo SDK 58 (`58.1.0`, `latest`)
  bundles `@react-native-async-storage/async-storage` 2.2.0 (matching Segment's `2.x` peer
  dependency) and opts out of AGP 9 built-in Kotlin (`android.builtInKotlin=false`), matching
  Segment and Sovran's Gradle files. `app/src/sdks.ts` passes `allowInsecureProxy: true` for
  `http://` recorder URLs because Segment 2.24.1+ rejects cleartext HTTP proxies by default.
- `plugins/with-pods-deployment-target.js`: Xcode 27 rejects pod targets below iOS 15, while
  `@react-native-async-storage/async-storage` 2.2.0 declares 13.4, Segment 2.24.2 / Sovran
  1.1.5 declare 11.0, and `react-native-get-random-values` 2.1.0 declares 9.0. The plugin
  raises pod deployment targets to the app's 16.4 in the generated Podfile (build settings only).

Every dependency is an exact version and `package-lock.json` is committed; `@posthog/core` is
held at 1.69.2 with `overrides`.

## Control API

All under `/_rec/` on the recorder's port (so a phone reaches it the same way the SDKs do);
never recorded as SDK traffic.

| Route | Does |
|---|---|
| `GET /_rec/status` | Current run, step, phase, counts per SDK, last 30 requests, plan |
| `GET /_rec/scenarios` | `scenarios.json` with templates expanded |
| `POST /_rec/start {scenario}` | Saves the current run, starts a new one (`NN-<scenario>/`), clears the plan |
| `POST /_rec/step {index}` | Records the step on the timeline; applies `proxy` steps (`fail` from the scenario's retry spec, `recover`) |
| `POST /_rec/fail {status \| drop, times, retry_after, delay_ms, body, sdk, routes}` | Answers the next `times` (−1 = until recovered) matching uploads with a status (optional `body` and `delay_ms`), or closes the connection |
| `POST /_rec/recover` | Forward everything again |
| `POST /_rec/device {event, device}` | The app reports itself at start (`app_start` on the timeline) |
| `POST /_rec/appstate {state}`, `POST /_rec/mark {label}` | Timeline entries |
| `POST /_rec/stop` | Saves the current run |

## What a recording holds

`requests.jsonl`, one line per request: `seq`, `received_at`, `t_ms` (since run start),
`latency_ms`, `platform` (+ how it was attributed), `sdk`, `route_kind`, `method`, `path`,
`query`, `headers`, `key_rewrite`, `gzip`, `wire_bytes`, `body_bytes`, `body_text`,
`raw_body_base64` (gzip only), `events`, `event_ids`, `event_names`, `probe_ids`, `attempt`
(1 = first send of these events, n = n-th), `answered_by` (`worker`, `plan`, `drop`),
`plan`, `status`, `response_headers`, `response_body`, and `worker` (the Worker's
`ingest.request` / `ingest.send` lines and the `events` / `identity_edges` rows it sent).
`timeline.jsonl` holds steps, phases, plan changes, recoveries, app starts and app state
changes; `run.json` the run and its device.

Keys: the app is built with the fixture keys (`FAKE_WRITE_KEY_rn`, `phc_FAKE…00`). Any other key
in a body field, Basic or Bearer header, settings or config path, or query is replaced by the
fake one before anything is written or forwarded; gzip bodies are re-compressed after the
replacement.

## Bumping an SDK version

Change the pin in `app/package.json` and `app/src/config.ts` (`SDK_VERSIONS`) and the `version`
in `scenarios/scenarios.json`, `npm install`, then run the self-test (it checks the three agree)
and record again. Segment 2.23.0+ uses `RetryManager` (exponential backoff, 4xx dropped by
default, settings `httpConfig`) and 2.24.0+ honors `Retry-After` on any retryable code, so its
retry columns must be recorded again rather than carried over from 2.20.x.

## Verified here, and not

Verified without a device on Segment 2.24.2 / Expo SDK 58 (RN 0.88.1): dependency install,
`tsc` for app and tools, `expo install --check`, Metro bundles for Android and iOS, a native
Android debug build (`expo prebuild` + `./gradlew assembleDebug`, JDK 17.0.12, AGP 9.2.1 /
Gradle 9.4.1, `compileSdk 37` / `targetSdk 36`), a native iOS simulator build (`pod install` +
`xcodebuild -sdk iphonesimulator`, Xcode 27.2, with the Podfile plugin above), and the
self-test. Not verified until someone runs the checklist on an emulator, simulator or device:
that the app starts and both SDKs reach the recorder on a device (native modules under the New
Architecture interop layer, `allowInsecureProxy` with the recorder address), the on-screen step
runner across an app kill, and every SDK behaviour the scenarios measure.
