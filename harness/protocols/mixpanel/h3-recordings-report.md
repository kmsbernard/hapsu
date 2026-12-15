# H3 · Mixpanel SDK recordings

Recorded on December 5–6, 2026, with all non-verbose requests re-recorded on December 9, 2026 (issue #59 / I11) against the request-aware stub answering `1` without `verbose=1` (and `{"status": 1, "error": null}` when `verbose=1`). All SDKs used synthetic credentials and a local stub. The corpus contains 139 Format 2 requests across five senders and eleven scenario call files (81 non-verbose answering `1`, 58 verbose answering `{"status": 1, "error": null}`). Level 1 verifies that the captured bytes decode and contain only fixture keys. The harness reports these requests as `unadapted` until the Mixpanel Worker adapter exists.

| Sender | Environment | Requests | Evidence |
|---|---|---:|---|
| Python 5.6.0 | Consumer and BufferedConsumer over localhost TLS | 10 | [Fixtures](../../../fixtures/mixpanel/python/5.6.0/recorded) |
| Web 2.87.0 | Desktop Chromium, iPhone 15 WebKit and Pixel 7 Chromium profiles, each with batching on (48 verbose) and off (57 non-verbose re-recorded against `1`) | 105 | [Fixtures](../../../fixtures/mixpanel/web/2.87.0/recorded) |
| RN 4.1.0, iOS native | Xcode 27.2, iOS 27.2 simulator, Mixpanel-swift 7.1.0 (re-recorded against `1`; `$create_alias` and `after_reset` flushed separately, 8 vs 7) | 8 | [Fixtures](../../../fixtures/mixpanel/rn-ios/4.1.0/recorded-ios) |
| RN 4.1.0, Android native | Gradle debug APK, Android 16 arm64 emulator, Mixpanel Android 8.12.0 (re-recorded against `1`) | 8 | [Fixtures](../../../fixtures/mixpanel/rn-android/4.1.0/recorded-android) |
| RN 4.1.0, JS mode | Same Android app with the JS implementation and AsyncStorage (re-recorded against `1`) | 8 | [Fixtures](../../../fixtures/mixpanel/rn-js/4.1.0/recorded-js) |

All three RN runs sent requests to `/track/`, `/engage/` and `/groups/`. The iOS body was a JSON array. Android native encoded Base64 JSON in a form field. JS mode URL-encoded JSON in that field. Each journey covered anonymous track, screen, identify, profile, group, alias and a new anonymous ID after reset. The sidecars name the original distinct ID on each alias row and preserve the alias argument. I13 must define the alias edge direction before replay can assert it. Identify calls already declare their expected edge target. The three original call files use the 14 executed steps and their arguments from the scenario file at commit `0624387`. New sessions snapshot arguments in the recorder timeline. The web driver exercised alias in all six journeys. In the three batched journeys it observed the browser accept a beacon on navigation and captured the marked event as `text/plain`. Python alias remains waived because the pinned SDK bypasses its configured host.

## Fault observations

Each sender saw 400, 401, 413, 429 with and without Retry-After, 503, and a socket drop. Each condition was measured twice, first with one planned failure followed by a healthy stub and then with a persistent failure.

- Python completed 19 cases including response-body variants. Omitting the JSON `status` field raised `KeyError` for the tested 400 and 401 responses. A 429 with `Retry-After: 1` recovered on attempt two in the transient case and reached five attempts in the persistent case. [Python results](../../../apps/ingest/contract/results/mixpanel-5.6.0.md)
- The web fault runs used Desktop Chromium and a five-second observation. Unbatched calls made one attempt per case (including HTTP `200` with `{"status": 0, "error": "invalid token"}`). Batched calls dropped `200` with `{"status": 0, "error": "invalid token"}` on attempt one (zero retries), halved a two-record `413` batch into two one-record requests (`event_counts: [2, 1, 1]`, recovering `[413, 200, 200]` on first-only and dropping `[413, 413, 413]` on persistent), and recovered from a single 429 or 503 on attempt two (four attempts during persistent cases; with `Retry-After: 2`, the first retry still occurred after about half a second). [Web results](results/web-2.87.0.json)

### React Native

Each case started with a fresh recorder app data container. The driver issued one marked-by-name track call and one flush, then left the app in the foreground. Counts include every HTTP attempt carrying that probe. The window ends 66 seconds after the first attempt, or at the first HTTP 200 in a transient trial. For the `200` with `status: 0` (`mixpanel-status-0`, issue #59) measurement, the recorder answered `200` with `{"status": 0, "error": "invalid token"}` until recovery, waited 65 s (past the 60 s default flush interval), recovered to the request-aware stub (`1`), flushed, and sent a follow-up event (`status_0_after_recover`); all three RN senders made exactly 1 attempt for the probe, never resent it during the 65 s window or after recovery, and delivered the follow-up event cleanly with `200` (`1`). A single attempt describes only that window. The JSON results preserve the planned HTTP status, exact body string, application headers and measured timing of each attempt. A socket drop has no HTTP response.

First and persistent columns give request counts. A check mark means the transient case received a subsequent HTTP 200 inside the window.

| Fault | iOS first / persistent | Android native first / persistent | RN JS first / persistent |
|---|---:|---:|---:|
| 200 (`status: 0`) | — / 1 (dropped; follow-up ✓) | — / 1 (dropped; follow-up ✓) | — / 1 (dropped; follow-up ✓) |
| 400 | 2 ✓ / 2 | 2 ✓ / 2 | 1 / 1 |
| 401 | 2 ✓ / 2 | 2 ✓ / 2 | 2 ✓ / 32 |
| 413 | 2 ✓ / 2 | 2 ✓ / 2 | 2 ✓ / 32 |
| 429 | 2 ✓ / 2 | 2 ✓ / 2 | 2 ✓ / 32 |
| 429 with Retry-After: 2 | 2 ✓ / 2 | 2 ✓ / 2 | 2 ✓ / 32 |
| 503 | 2 ✓ / 2 | 2 ✓ / 6 | 2 ✓ / 32 |
| Socket drop | 2 ✓ / 2 | 2 ✓ / 6 | 2 ✓ / 57 |

The JSON files include per-request timing and response bodies. [iOS native](results/rn-ios-4.1.0.json) · [Android native](results/rn-android-4.1.0.json) · [RN JS](results/rn-js-4.1.0.json)

### React Native 4.1.1 re-measurement (#276)

After the pin moved to `mixpanel-react-native` 4.1.1, the same 14-case fault matrix (`h3-faults.py`, 66 s window) ran on 2026-12-16 for iOS native (iOS 27.2 simulator), Android native and RN JS (Android 16 emulator), each against its 4.1.1 baseline run. Every per-case attempt count equals the 4.1.0 table above, except the persistent RN JS socket drop: 58 attempts in the window against 57. The `mixpanel-status-0` scenario also ran on all three senders: each made 1 attempt for the probe, did not resend it during the 65 s wait or after recovery, and delivered the follow-up event with `200` (`1`). The 4.1.1 JSON files come straight from `rn-results.py faults` and so have no `200-status-0` row; the 4.1.0 files keep theirs. [iOS native](results/rn-ios-4.1.1.json) · [Android native](results/rn-android-4.1.1.json) · [RN JS](results/rn-js-4.1.1.json)

## Resent-record verification (I13 / #124)

Two real SDK resent-record captures were recorded against the local stub (`results/resent-verification.json`) to verify whether resent records arrive unchanged (spec §6.2 "Duplicates", brief amendment 15 §5):

- **RN JS mode (`mixpanel-react-native` 4.1.0, `EXPO_PUBLIC_MIXPANEL_JS_MODE=1`, `mixpanel-resent` on iOS 27.2 simulator):** With the first flush delayed 4000 ms then answered `503` and an overlapping flush triggered 1 s later (answered `200` `1`), both attempts carried the exact same decoded JSON record (`event: "resent_probe"`, `properties.time: 1796822989826`, `$mp_metadata.$mp_event_id: "1630ac3d308334f5"`, and identical properties). Because the record is unchanged, Hapsu's `h1:` hash produces the identical `event_id` across both attempts.
- **Web SDK (`mixpanel-browser` 2.87.0, Desktop Chromium):** Tested both (1) `sendBeacon` on `pagehide` (`text/plain;charset=UTF-8`) followed by an orphaned `localStorage` resend on the next page load (`application/x-www-form-urlencoded`), and (2) a batched transient `503` followed by XHR backoff retry (`200`). In both cases, the decoded JSON record (`$insert_id`, `time`, properties) was canonically equivalent across both attempts; only HTTP transport headers (`Content-Type`) and the cache-buster `&_=` query parameter changed.
- **Resent-record detection (`harness/protocols/mixpanel/resent.ts`):** Correlate records across requests by `(normalizedEndpoint, key)` where `key` prefers `properties.$insert_id` (Web/Python), falls back to `$mp_metadata.$mp_event_id` (RN iOS/Android/JS), and falls back to canonical record JSON (profile/group updates without either ID). Compare canonical JSON of decoded records across attempts to confirm `unchanged: true` independent of transport framing or batch membership.

## Reproduction

Run `pnpm harness record mixpanel python --mode faults --upstream stub --out <scratch>` and the equivalent command with `web`. For virtual devices, build the pinned recorder app, run one sender at a time, and use the unattended baseline and fault commands in the recorder checklist. Commit the baseline fixtures and generated call facts from a completed run. [RN recorder checklist](../../../harness/recorders/rn/CHECKLIST.md#unattended-mixpanel-recording-on-a-disposable-simulator)
