# Migrating from Mixpanel

Move historical events and user profiles from Mixpanel (US, EU, or India) into Hapsu using `hapsu import mixpanel`, then cut your SDKs over without losing or double-counting events.

Read [Migrating to Hapsu](./migrating.md) first for the shared cutover sequence, why not to dual-send, the closed-partition window (`eligible_through(now)`), and GDPR ordering (delete in Mixpanel first).

> [!NOTE]
> **Verification limits:** Seeded-day live checks confirmed specific subsets of the Mixpanel event and profile rules in spec 6.9. Several details remain unconfirmed live: whether Mixpanel's read-only `Consumer` role can read `/engage` profiles, `--verify` profile reconciliation, the same-day profile deduplication fix, whether incremental `$last_seen` profile filtering is reliable on all projects (use `--no-watermark` for a guaranteed full snapshot), and volumes above 162,551 distinct events/day or 185,891 profiles.

## What is and is not migrated

| Category | Migrated? | Notes |
|---|---|---|
| Raw events (`/export`) | Yes | Every event Mixpanel's Raw Data Export returns within your retention window (365 days by default, through `eligible_through(now)`). |
| Device-to-user links (`identity_edges`) | Yes (`observed`) | Mixpanel exports omit `$identify`; Hapsu adds the earliest `$device:<$device_id>` → `$user_id` edge per pair per UTC day from events carrying both IDs. |
| User profiles (`/engage`) | Yes (default) | Current profile properties imported as `$identify` rows in `traits`. Pass `--no-profiles` to skip. |
| Profile history (`$set_once`/`$add`/`$append`), group profiles, cohorts, lookup tables, reports, replay | No | Mixpanel's API returns current profile values only; group profiles and cohorts are out of scope in v0. |
| Live `POST /import` replays or local files | No | `hapsu-ingest` refuses `POST /import`; v0 imports only via Mixpanel's API. |

## Step 1: Create a Mixpanel service account

Legacy project-secret auth is not supported.

1. In Mixpanel, open **Organization Settings > Service Accounts** and create a service account.
2. Grant access to the target project with the **Consumer** role (also enable classified-data access if your project uses it).
3. Copy the numeric **project ID** from **Project Settings**.

Preview your plan with a dry run (never pass credentials as CLI flags):

```bash
export CLOUDFLARE_API_TOKEN="<cf-token-with-workers-scripts-edit>"
export MIXPANEL_SERVICE_ACCOUNT_USERNAME="<username>"
export MIXPANEL_SERVICE_ACCOUNT_SECRET="<secret>"

npx @hapsu/cli@next import mixpanel \
  --name "<instance>" \
  --project "<project-id>" \
  --mixpanel-project "<mixpanel-project-id>" \
  --dry-run
```

After you confirm a real run, Hapsu stores the pair once as the `MIXPANEL_SERVICE_ACCOUNT` secret on `<instance>-jobs` (accessible only to the Mixpanel stager). Later incremental runs need only `CLOUDFLARE_API_TOKEN`. Rotate stored credentials with `--update-mixpanel-credentials`.

## Step 2: Check region and project timezone

- **Residency:** pass `--mixpanel-region us|eu|in` (default `us`). The importer talks only to that region's Mixpanel hosts (no custom-host flag).
- **Timezone:** Mixpanel projects created before 2023 may store event times in the project's timezone instead of UTC. Pass an IANA timezone name for those projects:
  ```bash
  npx @hapsu/cli@next import mixpanel \
    --name "<instance>" \
    --project "<project-id>" \
    --mixpanel-project "<mixpanel-project-id>" \
    --mixpanel-timezone America/Los_Angeles
  ```
- **Timezone guards:**
  - On first runs (whenever the service account is in the environment or pasted at the prompt), the CLI probes recent exports and refuses if the median gap between event time and Mixpanel receive time exceeds 30 minutes.
  - During import, a batch fails with `timezone_mismatch` if more than 1% of kept events appear > 5 minutes ahead of receive time.
  - Repeat runs using only the stored Worker secret reuse the previous run's timezone (from the last 5 Workflow runs, or R2 profile if R2 creds are set) and skip the probe. Pass `--mixpanel-timezone` explicitly on long-gap runs, or export the service account variables to re-run the check.

<details>
<summary>Timezone probe download behavior</summary>

The pre-run check downloads the 2 UTC dates ending yesterday and samples up to 1,000 events evenly across the stream. If fewer than 1,000 events are returned, it also downloads a 7-date window (at most 2 export requests before 1 transient retry each, counting toward Mixpanel's 60/hour export quota). On high-volume projects with quiet weekends checked on a Monday, the 7-date download can be several gigabytes and take ~1–2 minutes.

</details>

## Step 3: Import, switch SDKs, and finish cutover

1. **Run the initial import:** run `hapsu import mixpanel` without `--dry-run`.
2. **Switch your SDKs:** point Mixpanel SDKs at `<INGEST_URL>` (see [Mixpanel SDKs](./sdks.md#mixpanel-sdks)).
3. **Repeat incremental imports** while old app versions still send to Mixpanel. When nothing is new, profiles are not re-fetched.
   - **Events-only runs (`--no-profiles`):** repeat `--no-profiles` on **every** rerun, including automated `--yes` runs (omitting it with `--yes` imports user profiles without prompting).
   - **Important when live traffic already exists:** pass `--to <cutover-day>` if your app started sending to Hapsu before the days being imported. A profile snapshot taken after cutover could otherwise override newer live traits for users last seen earlier (set `HAPSU_SQL_TOKEN` so the CLI can warn when older live rows exist).
4. **Verify and clean up** once old app traffic stops:
   ```bash
   npx @hapsu/cli@next import mixpanel --name "<instance>" --verify
   npx @hapsu/cli@next import mixpanel --name "<instance>" --cleanup-secret
   ```
   Then revoke the service account in Mixpanel.

`--verify` needs no Mixpanel credentials and works after `--cleanup-secret`. For events, it compares distinct counts recorded during staging (after counted rejections/discards) against `COUNT(DISTINCT event_id)` in Hapsu with zero tolerance for missing distinct counts — this checks that staged distinct counts reached Hapsu, not that every raw exported row landed or that Mixpanel exported everything. It fails if any imported `event_id` is stored more than once on a day (for events or profiles); extra distinct `event_id`s from older profile versions are reported without failing. Note that `--verify` profile reconciliation has not yet been confirmed live.

## User profiles

By default, each run imports a current snapshot of Mixpanel user profiles onto **snapshot day `S`** — the run's last closed UTC day:

- Each profile becomes one `$identify` row with all profile properties in `traits` (`$email`, `$name`, `$created`, `$last_seen`, custom keys).
- `$ip`, `ip`, push tokens (`$ios_devices`, `$android_devices`), and server-added `$user_id`/`$device_id` are always stripped.
- **PII opt-out (`--no-profiles`):** profiles usually contain names and emails. Pass `--no-profiles` on **every** events-only run, including automated `--yes` reruns. If an earlier run used `--no-profiles` and a later run omits it, the CLI only prints a warning in the plan — with `--yes` (non-interactive), there is no confirmation prompt and the run imports profiles.
- **Timestamps:** `received_at` and `__ingest_ts` are `S 00:00 UTC`; `occurred_at` is `$last_seen`, clamped to `[S - 30 days, S]`. Because `/engage` returns `$last_seen` in project time without an offset (even on post-2023 UTC projects), `occurred_at` can be off from UTC by up to your project's UTC offset (±14 hours) when using the default `UTC` timezone; the raw value stays in `traits.$last_seen`.
- **Changed profiles & reading traits:** unchanged profiles keep the same `event_id` and are skipped on same-day reruns (this deduplication fix has not yet been rerun live); changed profiles get a new `event_id`, so both versions can exist on day `S`. Duplicate profile copies already stored by earlier prereleases are not removed — they stay until weekly TTL drops day `S` (~1 year later) and fail `--verify` on that day. Read traits by taking the latest row per person over the full 365-day retention window (not 30 days, so profiles clamped to `S - 30 days` stay visible; see [Latest user traits](./sql-guide.md#latest-user-traits-per-user)).
- **Incremental profile runs:** subsequent runs filter for profiles with `$last_seen` within 2 days of the previous snapshot (profiles updated server-side without changing `$last_seen` are skipped). Because `$last_seen` filtering has not been fully verified live on all projects, pass `--no-watermark` or explicit `--from` whenever you need a guaranteed full snapshot.

## How imported rows compare to live rows

| Column | Imported event | Imported profile |
|---|---|---|
| `source_protocol` | `mixpanel` | `mixpanel` |
| `event_id` | `$insert_id`, else live `h1:` hash | `h1:` hash of profile + raw `$last_seen` |
| `received_at`, `__ingest_ts` | Mixpanel receive time if within 5 days of event time, else event time | Snapshot day `S`, `00:00` UTC |
| `traits` | `NULL` | Profile properties |
| `context.ip` | `NULL` | Not set |
| `country_code` | From Mixpanel geo keys (client senders only) | `NULL` (`$country_code` stays in `traits`) |

Server-added Mixpanel keys (`$import`, `$mp_api_*`, `mp_processing_time_ms`, `mp_country_code`, `$region`, `$city`) are used and then dropped from `properties`.

Two Mixpanel export behaviors are preserved as exported:

- **Date strings become datetimes:** `"2026-12-12"` exports as `"2026-12-12T00:00:00"` (and `/engage` shifts it to project time).
- **`$user_id` is filled in:** Mixpanel adds `$user_id = distinct_id` to exported events sent without one, so imported rows get `distinct_id_kind = 'user'` (where live rows would be `'unknown'`) and emit an `observed` edge when `$device_id` is also present.

## Volume, profile, and rate limits

| Dimension | Supported target (v0) | Notes |
|---|---|---|
| Event volume | Up to **50M/month** (~1.6M/day) | Use `--batch-days 1` near 1.6M/day; default `--batch-days 5` fits up to ~620k/day. Not yet run live at 1.6M distinct events/day. |
| Stage step time limit | 30 minutes per batch | Not retried on `step_timeout`. Re-run with the smaller `--batch-days` printed in the error (earlier batches stay saved via watermark). If a smaller batch size exceeds the 6,000-step cap, split the range with `--from` and `--to`. If a step times out at `--batch-days 1`, no smaller batch setting can fix it. |
| User profiles | Up to **1,000,000** per run | Not a hard cutoff; CLI warns above 100k. Fetched in steps of at most 5 pages (~5 min each). When profiles are enabled, the pre-run step estimate reserves a fixed **653-step** allowance against the 6,000-step Workflow cap regardless of snapshot size — so a long `--batch-days 1` window that fits events-only can be refused with profiles on (split the range with `--from`/`--to` or pass `--no-profiles`). ~1 h 45 min and ~$0.10 per 100k profiles (~17–18 h and ~$1 for 1M, paced at 1 page/61 s above 50k). |
| Mixpanel API rate limit | 60 export requests / hour | On HTTP `429`, the Workflow waits 15 minutes and retries up to 8 times. `401`/`403` stop immediately (`mixpanel_auth`). |

<details>
<summary>Batch download filtering, repeated export rows, and profile retry behavior</summary>

- **Batch download filter:** each batch requests dates from 6 days before to 1 day after the batch and asks Mixpanel to filter on `$mp_api_timestamp_ms` (keeping events received from 1 day before the batch to its end, backfills received >= 5 days after batch start, and rows missing a receive timestamp). An event whose device clock ran more than 1 day ahead of Mixpanel's receive time may be skipped. When the pre-run probe sees more rows/day than your `--batch-days` target, the plan warns and recommends a smaller `--batch-days` (or splitting the range).
- **Repeated rows in Mixpanel exports:** some Mixpanel projects return duplicate source rows per event ID (download time is unchanged). The stager drops identical normalized duplicates (reported in `repeated_rows`). Rows with the same `event_id` and *different* content are kept on first load and flagged by `--verify`.
- **Profile fetch retries:** pages failing with network error, `408`, or `5xx` retry up to twice in-step (after ~1 min and ~2 min) while time remains; otherwise progress saves and the next step resumes at the failed page. Whole-step failures retry up to 4 times (configured 2/4/8/16-minute backoff, though Cloudflare Workflows internal errors may retry sooner); worst case ~3 hours per step before failing. `401`, `403`, and `429` are not retried this way.

</details>
