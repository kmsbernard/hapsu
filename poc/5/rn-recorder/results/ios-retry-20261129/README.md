# I8 iOS Error-Retry Live Measurement Complete

All **7/7 required error scenarios are complete**. Combined with the 5 prior iOS baseline scenarios, I8's iOS coverage is **12/12 required**. This verdict signifies measurement completion, not that every SDK preserves events across every error. Freezing server error-response policy at G2 remains a separate human decision.

- Device: iPhone 17 simulator, iOS 27.2, Xcode 27.2.
- SDKs: Segment RN `2.24.2`, PostHog RN `4.87.3` (`@posthog/core 1.69.2`), React Native `0.88.1`, Expo package `58.1.0`.
- Valid measurement window: 2026-11-29 **14:51:16–15:57:15 UTC** (23:51 Nov 29 – 00:57 Nov 30 KST), **123 HTTP requests** (including settings fetches and lifecycle events).
- Setup: Real native SDKs → local recorder → local `hapsu-ingest` / capture Worker. Used fake keys only and created zero Cloudflare resources.
- SDK flush and retry settings matched the sample app defaults, run sequentially per the checklist against the same app data. The app process was fully terminated and relaunched between scenarios.

## Measurement Results

Counts below show **failed upload requests containing probes**, and deliveries show distinct original probe events that reached the local Worker after recovery. Across all deliveries, duplicate requests and duplicate output rows were **0**.

| Scenario | Segment Failed Requests | Segment Delivered | PostHog Failed Requests | PostHog Delivered |
|---|---:|---:|---:|---:|
| 400 | 1 | 0/3 | 1 | 0/3 |
| 401 | 1 | 0/3 | 1 | 0/3 |
| 413 | 1 | 0/8 | 8 | 6/8 |
| 429 + `Retry-After: 10` | 15 | 3/3 | 8 (two distinct batches) | 0/3 |
| 429 (no header) | 8 | 3/3 | 4 | 0/3 |
| 503 | 12 | 3/3 | 4 | 0/3 |
| Network disconnect | 12 | 3/3 | 8 (4 before & 4 after restart) | 3/3 |

- **400 & 401:** Both SDKs discarded after the initial batch attempt. Original probes never reappeared after restart, recovery, or in later scenarios. The optional iOS `segment-401-long` scenario was not run, and Android's 608 s long-401 observation is not counted as an iOS measurement.
- **413:** Segment discarded all 8 probes at once. PostHog split `8 → 4 → 2 → 1` both before and after restart. The second 8-event batch contained 7 original probes plus 1 new app-launch event. After recovery, 6 original probes arrived once each and 2 never arrived.
- **429:** Segment retried roughly every **60 s** without a header and every **30 s** with `Retry-After: 10`. In both cases it preserved probes across restart and delivered them after recovery. The first post-recovery delivery for headerless 429 arrived after ~33.55 s.
- **PostHog 429 & 503:** Initial attempt + 3 retries per event spaced ~**3 s** apart, then discarded. `Retry-After: 10` did not extend this interval.
- **Network disconnect:** Both SDKs resent original probes after restart and delivered all of them upon recovery—unlike PostHog's handling of HTTP 429/503.

### Caveats Reading the Auto-Generated Table

In the [PostHog auto-report](./posthog-react-native-4.87.3-ios.md), the `429+Retry-After` row shows `MISMATCH` and `Survived restart: yes` because that table aggregates across the whole scenario. A reduced batch size left over from the preceding 413 caused only the first probe to be sent 4 times before restart, while the remaining two probes—created before restart—sat unsent in the queue, were uploaded for the first time after restart, attempted 4 times together, and were then discarded. **No single probe was attempted 8 times, nor did an initially failed probe survive restart.**

The [per-event verification JSON](./verification.json) records per-event failure timestamps, request numbers, pre/post-restart presence, and delivered row counts (`seen_before_restart` and `resent_across_restart` make this distinction explicit). Long gaps spanning the restart boundary in the auto-generated table mix foreground wait and app relaunch times and must not be read as SDK backoff intervals. `not_in_table` on network errors simply means `responses.ts` has no row for network disconnects.

## Evidence and Scope

- [Segment auto-report](./segment-analytics-react-native-2.24.2-ios.md) · [JSON](./segment-analytics-react-native-2.24.2-ios.json)
- [PostHog auto-report](./posthog-react-native-4.87.3-ios.md) · [JSON](./posthog-react-native-4.87.3-ios.json)
- [Verification results](./verification.json): All 7 marked `VALID_MEASUREMENT`; probe counts match, injected errors/headers match, zero upstream errors, zero cross-scenario probe leakage. Foreground waits were **305.36–305.63 s**, post-restart waits **125.14–125.83 s**, and final waits **93.56–93.59 s**.
- Prior 5 baseline scenarios: [Segment](../segment-analytics-react-native-2.24.2-ios.md), [PostHog](../posthog-react-native-4.87.3-ios.md). Because the original baseline archive was unavailable, those reports and the 43 existing iOS request fixtures were preserved intact. `Missing scenarios` in the new reports refers solely to baseline scenarios absent from **this error-only session**.

By design, error scenarios do not emit request replay fixtures in the existing post-processor. Consequently, the **84 existing Android+iOS CI fixtures were untouched**, and this commit adds only the retry evidence and reports. Deliveries were verified through the local capture Worker output; Cloudflare ingestion, real Geo, and billing reconciliation belong separately to P6. Long-duration 429 limits (100 attempts / 12 h) were also outside this measurement window.

## Archiving and Reproduction

The raw session lives in gitignored `poc/5/rn-recorder/sessions/ios-I8-20261129-retry/`. The [raw archive](../../sessions/ios-I8-20261129-retry.tar.gz) includes setup requests, the interrupted run, completed runs, logs, and reproduction scripts.

This archive is a **local copy** and is not included in fresh clones. To survive worktree deletion, it was also copied to `~/.local/share/hapsu/recordings/ios-I8-20261129-retry.tar.gz` with verified matching SHA-256. To reproduce, extract the archive into `poc/5/rn-recorder/sessions/`. It is not backed up to external storage.

SHA-256: `f4de671554f6b1cfe72890a8b4131bd1eb77cacbbf9c46a3d43e091dc2f4df3e`

The initial `01-err-400` run aborted when a macOS window-control error in `expo run:ios` terminated Metro, leaving the relaunched app unable to load its bundle. It was preserved as incomplete. After launching Metro independently via `npx expo start --localhost` and confirming clean relaunches, all 7 scenarios were recorded cleanly starting from `02-err-400` with no SDK code or config changes.

The post-processing input `ios-I8-20261129-retry-completed/` contains only the completed `02`–`08` runs plus setup requests; SHA-256 hashes of every raw file appear in `verification.json`. Because the default post-processor reads incomplete directories as well, select completed runs first (from repo root on Node 24; output paths must not yet exist):

```bash
node poc/5/rn-recorder/sessions/ios-I8-20261129-retry/reproduction/select.mjs poc/5/rn-recorder/sessions/ios-I8-20261129-retry poc/5/rn-recorder/sessions/ios-I8-replay
node poc/5/rn-recorder/sessions/ios-I8-20261129-retry/reproduction/audit.mjs poc/5/rn-recorder/sessions/ios-I8-replay /tmp/hapsu-i8-verification.json
node --experimental-strip-types poc/5/rn-recorder/postprocess/postprocess.ts poc/5/rn-recorder/sessions/ios-I8-replay --results-out /tmp/hapsu-i8-replay-results --fixtures-out /tmp/hapsu-i8-replay-fixtures
```

Aborted runs were kept strictly separate from the measurement session, and measurement start was explicitly directed by the user in this conversation. Neither G1/G2 approval status nor server error-response policy was modified.

## Verification

- `pnpm check`: lint & typecheck passed; 60 test files / **2,192 tests passed**, including existing RN request replay tests.
- Recorder self-test: **54 passed, 0 failed**; recorder and app TypeScript checks passed.
- Re-running select → audit → existing post-processor from the archived raw session reproduced both SDK JSON/Markdown reports and per-event verification identically (trailing blank line in Markdown trimmed on commit). All **21 raw-file SHA-256 hashes** from the completed runs matched.
- Independent read-only review by Claude Sonnet found no critical or high issues. Expanded documentation on local archival, live-measurement scope in comments, and unsent-queue survival across restarts. [Review & response log](./review.md).
- The audit's foreground-stay check relies on the execution procedure rather than an external OS watcher; restarts were verified via runner `simctl terminate`/`launch` calls and new app-launch events. Absence of `Retry-After` on headerless 429 and zero leakage of probes from aborted run `01` into completed runs were additionally verified by the independent reviewer against raw files.
- Recorder, Metro, automation processes, and screen-awake hooks were shut down, and Orca simulator control connections were released.
