# React Native SDK Recording Checklist (Task I8)

This document is self-contained—you can complete the entire recording without reading the project brief.

**What are we doing?** We run a small sample app embedding both real React Native SDKs (`@segment/analytics-react-native` 2.24.2 and `posthog-react-native` 4.87.3) on an emulator/simulator and tap the on-screen buttons in order. A **recorder** running on your Mac logs every request sent by the app to disk and intentionally replies with errors (400, 401, 413, 429, 503) at designated steps to capture how each SDK retries. Afterward, a single script generates repo-format fixtures and result tables.

**No Cloudflare account or real API keys are required.** The app contains fake keys only, and the recorder replaces any other key with a fake key before writing to disk.

## 0. Time Budget

| Group | Android Emulator | iOS Simulator |
|---|---|---|
| Setup (install, initial build) | 30–40 min | 30–40 min (incl. CocoaPods) |
| 5 baseline payload, identity & lifecycle scenarios | ~25 min | ~25 min |
| 7 error-retry scenarios (11 min each) | ~80 min | ~80 min |
| 1 Segment 401 sustained observation | ~25 min | Optional (25 min if run) |
| Post-processing & packaging | 10 min | 10 min |
| **Total** | **~2 h 50 min** | **~2 h 30 min** |

Run one platform at a time. Never attach two devices to the recorder simultaneously (requests from both devices would interleave).

## 1. Prerequisites and Versions

| Item | Version | Check Command |
|---|---|---|
| macOS | Required for iOS recording (Linux works for Android-only) | |
| Node.js | 22.12+ (repo `.nvmrc` is 24) | `node -v` |
| pnpm | 10 | `pnpm -v` |
| JDK | 17 | `java -version` |
| Android Studio | Android SDK Platform 37 (`compileSdk 37`, Build-Tools `37.0.0`, `targetSdk 36`), Emulator, system image **API 35 or 36 (Google APIs, arm64 or x86_64)** | Android Studio → Device Manager |
| Xcode | 16.1+ (Expo SDK 58 simulator build verified on 27.2), iOS Simulator runtime | `xcodebuild -version` |
| CocoaPods | 1.15+ | `pod --version` |
| Env vars | `ANDROID_HOME=$HOME/Library/Android/sdk`, `$ANDROID_HOME/platform-tools` on `PATH` | `adb version` |

The sample app is an **Expo SDK 58 (React Native 0.88.1) development build**. It cannot run in Expo Go because the Segment SDK uses its own native module. The commands below generate and build the native projects.

## 2. One-Time Setup (~10 min + Initial Build)

From the repository root:

```bash
pnpm install                                   # Local hapsu-ingest Worker used by the recorder
cd harness/recorders/rn/app && npm ci && cd -     # Sample app (version-locked lockfile)
node --experimental-strip-types harness/recorders/rn/selftest/selftest.ts
```

If the final line reads `selftest: NN passed, 0 failed`, the recorder and post-processor are healthy. If anything fails, stop and send the full output.

## 3. Start the Recorder (Fresh Session per Platform)

Keep Terminal 1 open. Include the platform in the session name:

```bash
node --experimental-strip-types harness/recorders/rn/recorder/recorder.ts --session android-$(date +%Y%m%d)
```

The startup banner prints per-device URLs:

| Device | Recorder URL Used by App | Extra Setup |
|---|---|---|
| Android emulator | `http://10.0.2.2:8787` (automatic) | None |
| iOS simulator | `http://127.0.0.1:8787` (automatic) | None |
| Physical Android (USB) | `http://localhost:8787` | Recorder automatically runs `adb reverse tcp:8787 tcp:8787` on start; run manually if plugged in later |
| Physical Android / iPhone (same Wi-Fi) | `http://<Mac Wi-Fi IP>:8787` (`device on Wi-Fi` in startup banner) | Enter in the app's bottom "Recorder URL" field → Save → restart app. macOS firewall must allow incoming Node connections |

Cleartext HTTP is already permitted in the app: Android uses `usesCleartextTraffic=true` (`expo-build-properties`), iOS uses `NSAllowsArbitraryLoads` + `NSAllowsLocalNetworking`. On a physical iPhone, tap **Allow** when prompted for **Local Network** access on first launch.

To inspect recorder status from another terminal (optional):

```bash
node --experimental-strip-types harness/recorders/rn/recorder/ctl.ts status
```

## 4. Install and Launch the App

In Terminal 2 (Metro must keep running in this terminal—do not close it until recording finishes):

**Android Emulator**

1. Start an API 35 emulator from Android Studio → Device Manager.
2. Keep the screen awake: `adb shell svc power stayon true`
3. `cd harness/recorders/rn/app && npx expo run:android` (initial build 10–15 min)

**iOS Simulator**

1. `cd harness/recorders/rn/app && npx expo run:ios` (initial build 15–20 min incl. CocoaPods; simulator launches automatically)

**Verify:** The top of the app displays a green connected status (`http://…:8787`), and the recorder terminal logs `app started on android …` (or `ios`). If it shows red / disconnected, see Section 10.

## 5. How to Run a Scenario (Common Flow)

1. Tap the scenario button under the app's Scenarios list (e.g., `baseline-segment (4m)`). The recorder terminal logs `started 0N-<scenario>`.
2. Tap the blue **Run Next Step** button to execute what is shown in the "Next step" box. Repeat until all steps finish.
   - **Wait** steps disable the next button until the countdown ends. Keep the app in the foreground with the screen awake during waits.
   - **Manual** steps (backgrounding, force-quitting and relaunching) require tapping the button first, then performing the instruction in the box. Relaunching resumes at the next step of the same scenario.
3. When all steps are complete, tap **Save & Finish**. Once the recorder terminal logs `stopped 0N-<scenario> (… requests) → …/sessions/<session>/0N-<scenario>`, that folder contains `requests.jsonl`, `timeline.jsonl`, and `run.json`.
4. To redo a scenario, simply tap its scenario button again. Post-processing uses the latest run.

App controls:

| Action | Android Emulator | iOS Simulator |
|---|---|---|
| Send to background | Emulator toolbar Home (○) button | `Cmd+Shift+H` |
| Reopen | `Hapsu RN Recorder` icon in app drawer | Home screen icon |
| Force-quit | Recents (□) → swipe up, or `adb shell am force-stop dev.hapsu.rnrecorder` | `Cmd+Shift+H` twice → swipe up, or `xcrun simctl terminate booted dev.hapsu.rnrecorder` |
| Clear app data (reinstall) | `adb uninstall dev.hapsu.rnrecorder`, then `npx expo run:android` | `xcrun simctl uninstall booted dev.hapsu.rnrecorder`, then `npx expo run:ios` |

The "Requests received by recorder (recent)" list shows **what the app actually sent**. Red lines indicate non-2xx responses (or dropped connections).

## 6. Scenario List and Recommended Order

| Order | ID | Duration | What It Checks |
|---|---|---|---|
| 1 | `startup` | 3 min | Settings call, remote config, first-launch events |
| 2 | `baseline-segment` | 4 min | Segment payload per call type |
| 3 | `baseline-posthog` | 4 min | PostHog payload per call type |
| 4 | `identity-journey` | 8 min | `$is_identified`, `$screen_name` persistence, re-identify `$anon_distinct_id` |
| 5 | `lifecycle` | 4 min | Background/foreground events and flush |
| 6–12 | `err-400`, `err-401`, `err-413`, `err-429-retry-after`, `err-429`, `err-503`, `err-network` | 11 min each | Per-status retry, backoff, and 4xx discard behavior |
| 13 | `segment-401-long` | 25 min | Confirms Segment 2.24.x keeps single-attempt discard on 401 and queue does not grow under steady traffic |

### 6.1 `startup` (3 min)

Start this scenario **before** opening the app:

1. In Terminal 3: `node --experimental-strip-types harness/recorders/rn/recorder/ctl.ts start startup`
2. Clear app data and reinstall/launch (see "Clear app data" in Section 5) so the first-launch event (`Application Installed`) is recorded.
3. Once the app opens, tap **Run Next Step** 3 times: wait 40 s → flush both SDKs → wait 10 s.
4. Tap **Save & Finish**.

Expected screen: `GET /v1/projects/…/settings`, `GET /array/…/config`, `POST /v1/b`, and `POST /batch/` all return 200.
Output file: `sessions/<session>/01-startup/requests.jsonl`

### 6.2 `baseline-segment` (4 min)

Tap **Run Next Step** 15 times. The app sends Segment track → screen → identify → (post-identify) track → group → alias → post-reset track one by one, flushing each time.

Expected screen: Seven `POST /v1/b` requests returning 200, in order: `Order Completed`, `(screen)`, `(identify)`, `After Identify`, `(group)`, `(alias)`, `After Reset`.
Output file: `sessions/<session>/0N-baseline-segment/requests.jsonl`

### 6.3 `baseline-posthog` (4 min)

Tap **Run Next Step** 20 times: capture, screen, identify (`$set`/`$set_once`), capture with `$set`, setPersonProperties, group, alias, capture after register, capture after reset.

Expected screen: Nine `POST /batch/` requests returning 200, showing `$identify`, `$set`, `$groupidentify`, and `$create_alias`.
Output file: `sessions/<session>/0N-baseline-posthog/requests.jsonl`

### 6.4 `identity-journey` (8 min)

Tap **Run Next Step** 22 times. Midway (step 17), **force-quit and reopen** the app; it resumes at step 18.

Expected screen: Roughly seven 200 responses each for `/v1/b` and `/batch/`, with `$identify` in `/batch/` right before user B's event.
Output file: `sessions/<session>/0N-identity-journey/requests.jsonl`

### 6.5 `lifecycle` (4 min)

Tap **Run Next Step** 5 times. Background the app for 10 s after step 2, reopen, then background again for 60 s after step 3 and reopen.

Expected screen: PostHog sends `POST /batch/` on each transition (`Application Backgrounded` / `Became Active`); Segment sends `Application Backgrounded` / `Application Opened`.
Output file: `sessions/<session>/0N-lifecycle/requests.jsonl`

### 6.6 Seven Error-Retry Scenarios (11 min each)

`err-400`, `err-401`, `err-413`, `err-429-retry-after`, `err-429`, `err-503`, and `err-network` share the same 8 steps. The recorder injects errors **only on event uploads**, leaving settings/config calls healthy.

| Step | Action | What You See on Screen |
|---|---|---|
| 1 | Run Next Step (enable proxy error) | Red proxy-error banner (e.g., 503) |
| 2 | Run Next Step (send probe events via both SDKs & flush) | Red lines: `POST /v1/b … → 503`, `POST /batch/ … → 503` |
| 3 | Wait 5 min with app in foreground & screen awake | On 400/401/413, both SDKs normally discard and stop after 1 attempt (PostHog 413 halves batch size before discarding). On 429/503/network, red lines accumulate per backoff / `Retry-After` |
| 4 | Run Next Step → **force-quit and reopen** the app | Resumes at step 5 |
| 5 | Wait 2 min | On 429/503/network, Segment may re-send the same events after restart (400/401/413 were already discarded so no resends) |
| 6 | Run Next Step (recover) | Red banner disappears |
| 7 | Run Next Step (flush) | Remaining events return 200 (400/401/413 may produce no 200 since events were discarded) |
| 8 | Wait 90 s → **Save & Finish** | |

Injected error per scenario: `err-400` 400, `err-401` 401, `err-413` 413 (8 probe events in one batch), `err-429-retry-after` 429 + `Retry-After: 10`, `err-429` 429 (no header; Segment 2.24.x defaults to 60 s wait), `err-503` 503 (Segment 2.24.x exponential backoff), `err-network` closes connection without response (network error).

Output files: `sessions/<session>/0N-err-…/requests.jsonl`, `timeline.jsonl` (restart & recovery timestamps)

### 6.7 `segment-401-long` (25 min)

Verifies work-plan §8 decision #8 ("Does Segment RN discard batches without retrying when given 401 for a revoked key?") across idle, steady-traffic, background, and restart phases. **Mandatory on Android emulator**; optional on iOS if time permits.

1. Keep the screen awake (Android: `adb shell svc power stayon true`; physical device: Auto-Lock Never) and plug in power.
2. **Run Next Step** (enable 401 on Segment uploads only; PostHog stays healthy).
3. **Run Next Step** (send 3 probes).
4. Wait 10 min without creating new events. Watch whether the Segment failure counter stays at 1.
5. **Run Next Step** (start traffic generating 1 event every 10 s) → wait 5 min → **Run Next Step** (stop traffic).
6. **Run Next Step** → send app to background for 5 min, then reopen (using other apps meanwhile is fine).
7. **Run Next Step** → force-quit and reopen the app → wait 2 min.
8. **Run Next Step** (recover) → flush → wait 90 s → **Save & Finish**.

Expected screen (predicted from 2.24.2 source): failure count stays at 1 during the 10-min idle window; during the 5-min traffic window each flush sends only ~3 new events without queue growth; original probe events do not arrive after recovery. If behavior differs, leave it as-is and take notes—that is the measurement.
Output file: `sessions/<session>/0N-segment-401-long/requests.jsonl`

**Battery (optional, meaningful only on physical Android devices):** Run `adb shell dumpsys batterystats --reset` before starting, then `adb shell dumpsys batterystats dev.hapsu.rnrecorder > battery.txt` afterward. Skip on emulators/simulators.

## 7. Stop the Recorder

After all scenarios finish, press `Ctrl+C` in the recorder terminal. It logs `saving and shutting down` and exits.

## 8. Post-Processing (5 min)

From the repository root, for each session:

```bash
node --experimental-strip-types harness/recorders/rn/postprocess/postprocess.ts harness/recorders/rn/sessions/android-20261130
```

Outputs:

- `fixtures/segment/rn-android/2.24.2/recorded-android/` and `fixtures/posthog/rn-android/4.87.3/recorded-android/`: one Format 2 JSON per request + `README.md` (device, OS version, SDK version, date)
- `<scenario>.calls.json` in that folder, one file per scenario and protocol, from the run timeline and `hapsu_step`. A run that did not execute every step does not get a calls file. Mixpanel is written the same way when the session contains `baseline-mixpanel`.
- `results/segment-analytics-react-native-2.24.2-android.{json,md}` and `posthog-react-native-4.87.3-android.{json,md}`: observed retry table, diff against `responses.ts` (`MISMATCH` on Segment 400/401/413 is expected when `responses.ts` still reflects 2.20.5), identity answers, promoted-column fill rates, and diffs against hand-built fixtures

Re-running post-processing for the same platform requires `--force` (deletes and rewrites only the existing `recorded-<platform>` folder).

## 9. What to Send

1. The full `harness/recorders/rn/sessions/<session>` folder (one per platform, compressed is fine—contains fake keys only).
2. The `fixtures/*/rn-*/*/recorded-*` folders and `results/` files generated in Section 8.
3. Short notes: device details (emulator image name, iOS runtime), anything unexpected during steps, any skipped scenarios and why, and optional `battery.txt`.

## 10. Troubleshooting

### Scenario `baseline-mixpanel` (H3 / Mixpanel RN 4.1.0)

Start the recorder with `--upstream stub --protocol mixpanel --sender rn-<ios|android|js> --format2-out fixtures` (or pass a scratch directory and move into `fixtures/`; `--format2-out` appends `mixpanel/<sender>/4.1.0/recorded-<ios|android|js>/` automatically and `--protocol mixpanel` avoids emitting Segment/PostHog fixtures during the session). Android must use `10.0.2.2` or LAN IP, never loopback; set `EXPO_PUBLIC_MIXPANEL_JS_MODE=1` when recording `rn-js`. Run the `baseline-mixpanel` scenario button in the app to capture `/track/`, `/engage/`, and `/groups/` payloads against the request-aware stub (bare `1` when `verbose=1` is absent, `{"status": 1, "error": null}` when `verbose=1` is present).

### Mixpanel H19 scenarios (`mixpanel-status-0`, `mixpanel-verbose`, `mixpanel-resent`)

Run each scenario across iOS native (`rn-ios`), Android native (`rn-android`), and JS mode (`rn-js` with `EXPO_PUBLIC_MIXPANEL_JS_MODE=1`) against `--upstream stub` using `EXPO_PUBLIC_HAPSU_DRIVE=1` (after `ctl.ts start <scenario>`) or the on-screen step runner:

- `mixpanel-status-0` (2 min): plans HTTP `200` with `{"status": 0, "error": "invalid token"}` on Mixpanel ingest, sends `status_0_probe` + flush, waits 65 s to confirm no retry, recovers, and sends `status_0_after_recover` to confirm the SDK stays healthy.
- `mixpanel-verbose` (2 min): enables Mixpanel logging (`setLoggingEnabled(true)`), sends `verbose_logging_on` + flush, disables logging (`setLoggingEnabled(false)`), and sends `verbose_logging_off` + flush against the request-aware stub (`{"status": 1, "error": null}` when `verbose=1` is sent in query or form body, `1` otherwise; on the pinned 4.1.0 SDK, Android logging adds `verbose=1` to the form body while iOS and JS mode stay non-verbose).
- `mixpanel-resent` (2 min): plans a 4000 ms delayed `503` for the first Mixpanel ingest request (`times: 1`, `delay_ms: 4000`), sends `resent_probe` + flush, triggers an overlapping flush 1 s later while the first request is still delayed (causing JS mode to resend immediately), and waits 68 s so Android and iOS native also resend after the transient `503` and receive `200` (`1`).

| Symptom | Fix |
|---|---|
| App shows disconnected from recorder | Verify the recorder is running. Emulator uses `10.0.2.2`, simulator uses `127.0.0.1`. On physical devices, enter your Mac's Wi-Fi IP in the app's Recorder URL, save, and restart the app. Allow incoming Node connections in macOS Firewall |
| Zero requests arriving from Android | Check `adb reverse --list` for 8787; if missing, run `adb reverse tcp:8787 tcp:8787` |
| Red screen in app (Metro connection failed) | Metro in Terminal 2 stopped. Restart with `cd harness/recorders/rn/app && npx expo start` and relaunch the app |
| Signing error on `npx expo run:ios` | Simulators need no signing. For physical devices, open `ios/HapsuRNRecorder.xcworkspace` in Xcode and set a Team |
| Tapped the wrong step | Tap that scenario button again to restart from step 1. Prior runs stay in the folder, and post-processing uses the last run |
| Recorder logs `upstream failed` | Confirm `pnpm install` was run at the repo root, and send the full console output |

### Unattended Mixpanel recording on a disposable simulator

Use a fresh recorder session for each sender and mode. Start Metro in the recorder app directory
with `EXPO_PUBLIC_HAPSU_DRIVE_H3=1`. Set `EXPO_PUBLIC_MIXPANEL_JS_MODE=1` only for `rn-js`.
Set `EXPO_PUBLIC_HAPSU_RECORDER` to the emulator or simulator URL in section 3.
The driver runs in a debug bundle and awaits SDK initialization before invoking the app actions.

- **Payloads.** Stop the recorder app, start a fresh stub recorder with the sender and a scratch
  `--format2-out` directory, then run `ctl.ts start baseline-mixpanel` before launching the app.
  The driver runs the 14 checklist actions. Wait for the `h3-driver-finished` timeline mark and
  the `after_reset` upload, terminate the app and run `ctl.ts stop`. Generate
  `baseline-mixpanel.calls.json` with
  `uv run --script harness/protocols/mixpanel/rn-results.py calls <baseline-run-dir>`.
  That command runs `harness/recorders/rn/postprocess/calls.ts`, the same generator postprocess
  uses for Segment, PostHog and Mixpanel. It is not limited to `baseline-mixpanel`.
  Use the same scenario revision used to record the run when generating call facts.
  Package only the completed baseline's numbered fixtures and its calls file.
- **Faults.** Use a fresh stub recorder session without a fixture output directory. The host
  driver clears only the recorder app's data between cases. Use a disposable virtual device
  with the recorder app installed. From the repository root run one of the commands below.
  `HAPSU_RECORDER` selects the host-side control URL (default `http://127.0.0.1:8787`).

```sh
uv run --script harness/recorders/rn/h3-faults.py android <emulator-serial>
uv run --script harness/recorders/rn/h3-faults.py ios <simulator-udid> --ios-app <built-simulator.app>
uv run --script harness/protocols/mixpanel/rn-results.py faults <fault-session-dir> --baseline <baseline-run-dir>
```

Each trial submits one named track call and flushes once. The driver follows that event across
requests for 66 seconds from first receipt, ending earlier when a first-only fault recovers
with HTTP 200. A dropped connection has recorder status 0. The output includes the exact
planned response bodies, application headers and attempt timings.

### Unattended Segment and PostHog recording

Start the scenario with `ctl.ts start <id>` before launching the app. Start Metro with
`EXPO_PUBLIC_HAPSU_DRIVE=1`. Leave `EXPO_PUBLIC_HAPSU_DRIVE_H3` unset. When that variable is
`1`, only the Mixpanel driver runs.

The driver runs every remaining step of the started scenario. It performs `seg.*`, `ph.*`,
`both.*`, `probe`, and `traffic` actions, waits out `wait_s`, and lets the recorder apply proxy
steps. On a background step it records the step and waits until the app has left the foreground
and become active again. The host backgrounds it; the driver does not tap. On
`kill_and_relaunch` it records the step, writes `driver-awaiting-manual`, and returns.
Relaunching the app continues at the next step. A finished run writes `driver-finished`.

Each event-emitting Segment or PostHog step that can carry a property sends `hapsu_step` from
its `marker`. Alias calls cannot carry one. `ph.register` does not emit an event. `probe` and
`traffic.start` emit many events from one step, so they have no marker. The static self-test
does not prove the marker is on the vendor wire. The first simulator or emulator run does.
