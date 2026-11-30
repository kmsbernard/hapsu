# Recorded results

Written by `postprocess/postprocess.ts`, one pair per SDK and platform:
`<sdk>-<version>-<platform>.json` (every measurement) and `.md` (the tables). Same shape as
`apps/ingest/contract/results/`: the observed retry table with the `responses.ts` row and a
verdict per status, the Segment 401 long run, the PostHog identity answers (PoC 5 ②), the
promoted-column fill rates (PoC 5 ③), Worker findings, the diff against the constructed
fixtures, and the side calls.

## 2026-11-30 iOS retry completion

The [iOS continuation report](ios-retry-20261129/README.md) completes all seven required retry scenarios (123 requests). Combined with the five baseline scenarios below, iOS is **12/12 required**, and Android remains **13/13**. The optional iOS long 401 run was not performed. Existing baseline reports and all 84 CI replay fixtures are preserved; the new retry-only reports and per-event verification are in `ios-retry-20261129/`.

## 2026-11-29 recording checkpoint (historical)

| Device | Completed scenarios | Requests in completed runs | Request fixtures | SDK reports |
|---|---:|---:|---:|---|
| Android 16 emulator, API 36 (Google Play arm64, 36.1 image) | 13/13 | 197 | 17 Segment + 24 PostHog | [Segment](segment-analytics-react-native-2.24.2-android.md) · [PostHog](posthog-react-native-4.87.3-android.md) |
| iPhone 17 simulator, iOS 27.2 | 5/12 required | 50 | 18 Segment + 25 PostHog | [Segment](segment-analytics-react-native-2.24.2-ios.md) · [PostHog](posthog-react-native-4.87.3-ios.md) |

iOS completed startup, both SDK baselines, identity journey and lifecycle. The recorder answered the first upload from each SDK with HTTP 400 before recording paused during the five-minute wait. The original iOS reports use only the five finished runs. All seven retry outcomes were unmeasured at this checkpoint; they are now covered by the continuation linked above. The iOS long 401 run is optional.

### Reading the Android retry tables

- **Segment 401.** One request carried all three initial probe events during 608 seconds of idle observation. Their IDs never reappeared during subsequent traffic, restart or recovery. The single initial request provides no observed daily retry rate.
- **PostHog 413.** The first eight-event batch shrank to four, two and one. Six of the eight original probe IDs reached the Worker exactly once after recovery. Two never arrived.
- **PostHog 429 with `Retry-After: 10`.** The report counts eight HTTP attempts across two batches. One probe ID appeared in four attempts before restart. The two remaining IDs first appeared after restart, together in four attempts. Each batch retried at roughly three-second intervals. The aggregate `MISMATCH` cannot establish eight attempts for an individual event.

Raw sessions are archived separately as described in [checklist §9](../CHECKLIST.md#9-what-to-send). The session names are `android-I8-20261129` and `ios-I8-20261129`. The latter retains the interrupted `06-err-400` directory. To reproduce the iOS checkpoint, copy `session.json` and directories `01-startup` through `05-lifecycle` into a temporary session directory, then run the postprocessor on that copy. The postprocessor includes every run directory it finds, including unfinished ones.
