# H0 Vendor Probe Report

- **Date:** 2026-12-05 (UTC)
- **Probe script:** `harness/import/h0-probe.ts`
- **Runs:** `h0-mxakt9bc` (initial + read-only `sample` probes), `h0-mxakv8lo` (PostHog Batch Export validation), `h0-mxalme87` (final PostHog `scratch` ingest + Batch Export download + concurrent exports + Mixpanel `scratch` lag)
- **State directory:** `~/.local/state/hapsu-harness/` (`projects.json` valid, `credentials.env` mode `0600`, 15 credentials loaded; no raw project IDs, account IDs, credentials, or sample user data appear in this report)
- **Safety verification:** `posthog/sample` has no write key (`write_key_absent: true`), `mixpanel/sample` has no ingest token (`ingest_token_absent: true`), raw bounded sample export lived only in `~/.local/state/hapsu-harness/samples/` and was deleted immediately (`raw_sample_file_deleted: true`), and `posthog/seeded`, `mixpanel/seeded`, `segment/seeded` received zero ad-hoc probe events.

---

## 1. Measured Answers to Design §16 Vendor Questions

| # | Design §16 Question | Measured Answer | Evidence / Notes |
|---|---|---|---|
| 1 | Does Mixpanel's free plan allow the Raw Event Export API? | **Yes** | `GET /api/2.0/export` returned HTTP `200` on both disposable free-plan projects (`mixpanel/scratch` and `mixpanel/seeded`) and returned the synthetic `h0_probe_track` events. Note: Mixpanel rejects `to_date > today` with `HTTP 400`, and one poll observed a transient `HTTP 502` from Google LB (H5 should retry 5xx boundedly, never 429 in a loop). |
| 2 | How long after ingestion does an event appear in Mixpanel's export? | **~53 seconds** (under 2 minutes) | In `h0-mxalme87`, `h0_probe_track` sent via `POST /track?verbose=1` (`200 {"error":null,"status":1}`) appeared in `GET /api/2.0/export` on poll 3 at **53 s** (`$insert_id`, `$mp_api_endpoint`, `$mp_api_timestamp_ms`, `$mp_event_size`, `$mp_raw_user_agent`, `$user_id`, `distinct_id`, `mp_lib`, `mp_processing_time_ms`, `time`). |
| 3 | Can a free PostHog project use File Download Batch Export? | **Yes** | `POST /api/projects/{id}/file_download_batch_exports/` on `posthog/scratch` returned `202` and reached `Completed` in **70 s** (`records_completed: 4`, 1 gzipped JSONL part downloaded `200` with all 4/4 probe events). Note: PostHog rejects future `data_interval_end` with `HTTP 400`. |
| 4 | Do free plans allow two written projects next to existing production/sample projects? | **Yes** | All 8 role entries (`posthog/{scratch,seeded,sample}`, `mixpanel/{scratch,seeded,sample}`, `segment/{scratch,seeded}`) were created and authenticated live (`200` on all active endpoints). |
| 5 | Segment free plan: 2 sources & how to read back what a source kept? | **2 sources: Yes.** **Read-back: no Export API on free plan** | `segment/scratch` accepted `POST /v1/track` (`200 {"success": true}`) and both `scratch` and `seeded` served `cdn-settings.segment.com` (`200`). Segment has no stored-event Export API on Free Plan (Replay is Business-only). **H13 candidate:** attach a Segment Webhook Destination on `segment/scratch` pointing to a temporary `hapsu-` Worker receiver (requires human decision before H13 if anything beyond a temporary `hapsu-` resource is needed; cell remains `unverified` until then). |
| 6 | What will a Segment import read? | **Deferred to Segment import design** | Most likely raw logs from a storage destination; Segment import cells remain `no tool` until `hapsu import segment` is designed. |
| 7 | Does PostHog's enrichment of seeded events match real SDK traffic closely enough for Check B? | **Yes** | Downloaded JSONL from `posthog/scratch` contained the exact 10 top-level columns expected by `normalizeStoredPostHogEvent` (`_inserted_at`, `created_at`, `distinct_id`, `elements_chain`, `event`, `person_id`, `person_properties`, `properties`, `timestamp`, `uuid`) and full server-side `$geoip_*`, `$ip`, `$sent_at`, `$set`, `$set_once` enrichment. Note for H6a: because PostHog adds server-side GeoIP/`$ip` on `/batch/`, live-vs-import parity in Check B/C should account for server-enriched fields in its comparison table. |
| 8 | Does PostHog allow >1 concurrent File Download Batch Export on one project? | **Yes** | Two simultaneous `POST /file_download_batch_exports/` calls on `posthog/scratch` both returned `202` and both reached `Completed` concurrently (`70 s` and `66 s`, `records_completed: 4` each). Multiple Check D runs can overlap on `posthog/seeded`. |
| 9 | Mixpanel `sample` project: export allowed, history depth, ID-merge mode, export-only credential? | **Export: Yes (`200`). History: `2024-10-27` to `2026-11-05`. ID-merge: `$device_id` + `$user_id` present.** | Bounded read-only probes (`limit=20` per window) confirmed Raw Event Export works on the `sample` project's plan; 2024–2026 windows contained events (`2024-10-27` oldest sampled, `2026-11-05` newest sampled), while 2019–2023 returned 0 events. Sample events carried `distinct_id`, `$device_id`, `$user_id`, `$insert_id`, `mp_lib: ["react-native"]`, and 31 allowlisted `$`-prefixed keys. **Credential note:** `mixpanel/sample` has no Project Token in `credentials.env` (cannot call `/track`); Mixpanel's `/import` uses Service Account auth, so export-only safety combines assigning a read-only (`Consumer`) role to the sample Service Account in Mixpanel Org Settings with the harness's hard write refusal on role `"sample"`. |

---

## 2. PostHog Seed Generator (`v1`) & Day 1 Status

Because PostHog File Download Batch Export is confirmed available on the free plan, the deterministic `v1` seed generator (`harness/import/seed-posthog.ts`, invoked via `pnpm harness seed posthog`) was written and executed for Day 1:

- **First seeded UTC day:** `2026-12-05` (delivered at `2026-12-05T16:00Z`, well away from UTC midnight)
- **Generator version / seed:** `v1` / `hapsu-seed-v1`
- **Events delivered & verified in HogQL:** `10` events (`product_viewed`, `$identify`, `order_completed`, non-ASCII `결제_완료 🎉`, `$pageview`, `$screen`, `$groupidentify`, `$create_alias`, `$set`, `$hapsu_seed_marker`) — verified `SELECT count() FROM events` on `posthog/seeded` = `10`
- **Marker event ID:** `8e9617b7-359d-5cb7-9705-f2a1c63a9307`
- **Idempotency ledger:** `~/.local/state/hapsu-harness/ledger/seed-posthog.json`
- **Earliest readable date for Checks B/C/D:** `2026-12-08` UTC (`latestClosedDay = (now - 48h).date() - 1 day`, per `packages/cli/src/import/window.ts`)
- **Local daily execution (Decision 1-3):** run `pnpm harness seed posthog` daily (or install the macOS `launchd` plist printed by `pnpm harness seed posthog --print-launchd` to run daily at 21:00 KST / 12:00 UTC).

---

## 3. Impact on Phase 2 Tasks

- **H5 (Mixpanel acceptance probes — `observe` mode):** Unblocked immediately (Mixpanel free-plan Raw Event Export works with ~53 s lag).
- **H6b (PostHog ingest level 3):** Unblocked immediately after H5 (PostHog `scratch` ingest + HogQL + File Download Batch Export all verified).
- **H11 (Mixpanel sample inventory):** Unblocked immediately (`mixpanel/sample` Raw Event Export verified read-only).
- **H6a / H9 (PostHog import checks B/C/D):** Code can be built immediately; live check against `posthog/seeded` becomes readable on **2026-12-08 UTC** once Day 1 (`2026-12-05`) closes its 48 h + 1 day window.
- **H13 (Segment ingest level 3):** Awaits human decision on Segment read-back receiver (Webhook Destination vs Storage Destination).
