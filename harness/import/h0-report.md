# H0 Vendor Probe Report

- **Date:** 2026-12-05 (UTC)
- **Probe script:** `harness/import/h0-probe.ts`
- **Runs:** `h0-mxakt9bc` (initial + read-only `sample` probes), `h0-mxakv8lo` (PostHog Batch Export validation), `h0-mxalme87` (final PostHog `scratch` ingest + Batch Export download + concurrent exports + Mixpanel `scratch` lag), plus one read-only HogQL UUID check on `posthog/seeded` and one read-only `mixpanel/scratch` lag spot-check
- **State directory:** `~/.local/state/hapsu-harness/` (`projects.json` valid, `credentials.env` mode `0600`, 15 credentials loaded; no raw project IDs, account IDs, credentials, or sample user data appear in this report)
- **Safety verification:** `posthog/sample` has no write key (`write_key_absent: true`), `mixpanel/sample` has no ingest token (`ingest_token_absent: true`), raw bounded sample export lived only in `~/.local/state/hapsu-harness/samples/` and was deleted immediately (`raw_sample_file_deleted: true`), and `posthog/seeded`, `mixpanel/seeded`, `segment/seeded` received zero ad-hoc probe events.

---

## 1. Measured Answers vs. Unverified Items (Design §16 Vendor Questions)

| # | Design §16 Question | Status | Measured Facts & What Remains Unverified |
|---|---|---|---|
| 1 | Mixpanel free plan allows Raw Event Export API? | **Measured: API works (`200`)** *(plan tier asserted by human)* | `GET /api/2.0/export` returned HTTP `200` on both disposable projects (`mixpanel/scratch` and `mixpanel/seeded`) and returned synthetic `h0_probe_track` events. Plan tier is not exposed by the export API and was configured by the project owner. Note: Mixpanel rejects `to_date > today` (`HTTP 400`), and one poll observed a transient `HTTP 502` from Google LB (H5 should handle transient 5xx boundedly, never retry 429 in a loop). |
| 2 | Mixpanel ingest → export lag | **Measured (n=1, poll-bounded): ~20–53 s** | In `h0-mxalme87`, `h0_probe_track` (`POST /track?verbose=1` → `200 {"error":null,"status":1}`) was absent at polls 1–2 (~5 s / ~20 s) and present at poll 3 (**53 s**). Exported properties: `$insert_id`, `$mp_api_endpoint`, `$mp_api_timestamp_ms`, `$mp_event_size`, `$mp_raw_user_agent`, `$user_id`, `distinct_id`, `hapsu_harness_run_id`, `mp_lib`, `mp_processing_time_ms`, `time`. |
| 3 | PostHog free project can use File Download Batch Export? | **Measured: API works (`202` → `Completed`)** *(plan tier asserted by human)* | `POST /api/projects/{id}/file_download_batch_exports/` on `posthog/scratch` returned `202` and reached `Completed` in **70 s** (`records_completed: 4`, 1 gzipped JSONL part downloaded `200` with 4/4 probe events). Note: PostHog rejects future `data_interval_end` (`HTTP 400`). Plan tier is not read by API. |
| 4 | Free plans hold two written projects next to production/sample? | **Projects authenticated; plan/org tier human-asserted** | All 8 role entries (`posthog/{scratch,seeded,sample}`, `mixpanel/{scratch,seeded,sample}`, `segment/{scratch,seeded}`) were created by a human and authenticated live (`200` on all active endpoints). Whether the two new PostHog projects sit in the same org as production and the exact billing tier are human-confirmed, not API-queried. |
| 5 | Segment free plan: 2 sources & how to read back what a source kept? | **2 sources valid; read-back UNTESTED** | Both `segment/scratch` and `segment/seeded` write keys returned `200` on `cdn-settings.segment.com`. `segment/scratch` returned `200 {"success": true}` on `POST /v1/track` (note: Segment's tracking API accepts well-formed HTTP requests before downstream delivery). Segment Free Plan has no stored-event Export API (Replay is Business-only). **Untested candidate for H13:** a Webhook Destination on `segment/scratch` forwarding to a temporary `hapsu-` Worker receiver — awaits human decision before H13; Segment ingest L3 remains `unverified`. **Superseded 2026-12-08:** H13 built the read-back path; see `harness/services/segment/receiver/README.md`. The untested note above is the H0 measurement, not the current state. |
| 6 | What a Segment import reads | **Deferred** | Deferred to the future Segment import design; Segment import cells remain `no tool`. |
| 7 | Does PostHog enrichment of seeded events match real SDK traffic closely enough for Check B? | **Partially measured (enrichment observed; real-SDK diff NOT yet run)** | Downloaded JSONL from `posthog/scratch` contained the exact 10 top-level columns expected by `normalizeStoredPostHogEvent` (`_inserted_at`, `created_at`, `distinct_id`, `elements_chain`, `event`, `person_id`, `person_properties`, `properties`, `timestamp`, `uuid`) and server-side `$geoip_*`, `$ip`, `$sent_at`, `$set`, `$set_once`. **Not yet measured:** a side-by-side comparison against real SDK traffic (and note that v1 sends `$lib: "hapsu-seed"`, which hits the adapter's unknown-lib branch until H6a moves seeding onto `render`). |
| 8 | Does PostHog allow >1 concurrent File Download Batch Export? | **Measured: Yes** | Two simultaneous `POST /file_download_batch_exports/` calls on `posthog/scratch` both returned `202` and both completed concurrently (`70 s` and `66 s`, `records_completed: 4` each). Multiple Check D runs can overlap on `posthog/seeded`. |
| 9 | Mixpanel `sample` project: plan, export, history depth, ID-merge mode, export-only credential? | **Export measured (`200`); SA role & active-sample status confirmed by owner (B3)** | Bounded read-only probes (`limit=20` per window) confirmed Raw Event Export works (`200`). Events were found in 2024–2026 windows (oldest of 20 sampled: `2024-10-27`; events exist within the last 30 days), while 2019–2023 returned 0 events. Sampled events carried `distinct_id`, `$device_id`, `$user_id`, `$insert_id`, `mp_lib: ["react-native"]`, and 31 allowlisted `$`-keys. **Human confirmations (2026-12-06, B3):** (a) `mixpanel/sample` Service Account role was lowered to read-only (`Consumer`) and no Project Token is in `credentials.env`; (b) owner approved keeping this project as read-only `sample` even though occasional live events still arrive. Plan tier and exact ID-merge mode (Simplified vs Original) were not exposed by the export API alone. |

---

## 2. PostHog Seed Generator (`v1`) & Day 1 Status

Because PostHog File Download Batch Export works on `posthog/scratch`, the deterministic `v1` seed generator (`harness/import/seed-posthog.ts`, CLI `pnpm harness seed posthog`) was written and executed for Day 1:

- **First seeded UTC day:** `2026-12-05` (delivered at `2026-12-05T16:00Z`, well away from UTC midnight)
- **Generator version / seed:** `v1` / `hapsu-seed-v1`
- **Events delivered & UUID-verified in HogQL:** `10/10` exact deterministic UUID match (`missing: 0`, `extra: 0`, all 10 rows in `created_day = 2026-12-05`, `marker_present: true`)
- **Marker event ID:** `8e9617b7-359d-5cb7-9705-f2a1c63a9307`
- **Idempotency ledger:** `~/.local/state/hapsu-harness/ledger/seed-posthog.json`
- **Earliest readable date for Checks B/C/D:** `2026-12-08` UTC (`latestClosedDay = (now - 48h).date() - 1 day`, per `packages/cli/src/import/window.ts`)
- **Daily job decision (Human Decision 2026-12-06, B4):** **Reuse latest closed seeded day instead of daily cron.** Rather than installing a background `launchd` or GitHub Actions daily job, Checks B/C/D in H6a/H9 will select the most recent closed seeded day from `~/.local/state/hapsu-harness/ledger/seed-posthog.json` (starting with `2026-12-05`, readable from `2026-12-08` UTC onward for PostHog's retention window). `pnpm harness seed posthog` is run manually only when introducing a new generator version or adding fresh seeded days. *(Design §9.2 deviation recorded here with current Check D follow-up in [H9 #75](https://github.com/kmsbernard/hapsu/issues/75).)*

---

## 3. Impact on Phase 2 Tasks

- **H5 (Mixpanel acceptance probes — `observe` mode):** Unblocked (Mixpanel Raw Event Export works with ~20–53 s lag).
- **H6b (PostHog ingest level 3):** Unblocked after H5 (PostHog `scratch` ingest + HogQL + File Download Batch Export verified).
- **H11 (Mixpanel sample inventory):** Unblocked (B3 confirmed: `mixpanel/sample` Service Account lowered to read-only `Consumer` and approved as read-only `sample`).
- **H6a / H9 (PostHog import checks B/C/D):** Code can be built immediately; `readableDays` uses the latest closed seeded day from the seed ledger (B4 decision), so Day 1 (`2026-12-05`) becomes readable on **2026-12-08 UTC** without needing a daily cron.
- **H13 (Segment ingest level 3):** Awaits human decision on Segment read-back receiver (Webhook Destination vs Storage Destination).
