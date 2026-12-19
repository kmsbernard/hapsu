# Migrating from Mixpanel

Import historical events and user profiles from Mixpanel (US, EU, or India) with `hapsu import mixpanel`. Read [Migrating to Hapsu](./migrating.md) first for cutover order, no dual-sending, the 48-hour closed-day rule (`eligible_through(now)`), and GDPR ordering.

> [!NOTE]
> **Verification limits:** Seeded-day live checks confirmed subsets of the event and profile rules in spec 6.9. Unconfirmed live: `Consumer` role reading `/engage` profiles, `--verify` profile reconciliation, same-day profile dedup fix, incremental `$last_seen` profile filtering (pass `--no-watermark` for a guaranteed full snapshot), and volumes above 162,551 distinct events/day or 185,891 profiles.

## What is and is not migrated

| Category | Migrated? | Notes |
|---|---|---|
| Raw events (`/export`) | Yes | Within retention (365 days default, through `eligible_through(now)`). |
| Device-to-user links (`identity_edges`) | Yes (`observed`) | Earliest `$device:<$device_id>` → `$user_id` per pair per UTC day from events with both IDs. |
| User profiles (`/engage`) | Yes (default) | Current profile properties as `$identify` rows in `traits` (`--no-profiles` to skip). |
| Profile history, group profiles, cohorts, lookup tables, reports, replay, `POST /import` | No | Mixpanel returns current profiles only; `hapsu-ingest` refuses `POST /import`. |

## Step 1: Create a Mixpanel service account

Legacy project-secret auth is not supported. In Mixpanel (**Organization Settings > Service Accounts**), create a service account with the **Consumer** role on your target project (plus classified-data access if used), and copy the numeric **project ID** from **Project Settings**.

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

On a real run, Hapsu saves `MIXPANEL_SERVICE_ACCOUNT` once on `<instance>-jobs` (stager only). Later runs need only `CLOUDFLARE_API_TOKEN`; rotate with `--update-mixpanel-credentials`.

## Step 2: Check region and project timezone

- **Residency:** `--mixpanel-region us|eu|in` (default `us`, no custom-host flag).
- **Pre-2023 project timezone:** pass an IANA timezone if your project stores event times in project time instead of UTC:
  ```bash
  npx @hapsu/cli@next import mixpanel \
    --name "<instance>" \
    --project "<project-id>" \
    --mixpanel-project "<mixpanel-project-id>" \
    --mixpanel-timezone America/Los_Angeles
  ```
- **Timezone guards:**
  - **First runs** (service account in env or prompt): probes recent exports and refuses if median gap between event time and receive time exceeds 30 minutes.
  - **During import:** fails with `timezone_mismatch` if > 1% of exported rows with both timestamps are > 5 minutes ahead of receive time.
  - **Repeat runs** using the stored secret reuse the previous timezone (last 5 Workflow runs, or R2 profile with R2 creds) and skip the probe; pass `--mixpanel-timezone` on long-gap runs or export service account vars to re-probe.

<details>
<summary>Timezone probe download behavior</summary>

Downloads the 2 UTC dates ending yesterday and samples up to 1,000 events evenly; if fewer return, downloads a 7-date window (at most 2 export requests before 1 transient retry each, counting toward Mixpanel's 60/hour export quota). On high-volume projects with quiet weekends checked on Monday, the 7-date download can be several gigabytes (~1–2 minutes).

</details>

## Step 3: Import, switch SDKs, and finish cutover

1. **Initial import:** run `hapsu import mixpanel` without `--dry-run`.
2. **Switch SDKs:** point Mixpanel SDKs at `<INGEST_URL>` ([Mixpanel SDKs](./sdks.md#mixpanel-sdks)).
3. **Incremental imports** while old releases still send to Mixpanel (with profiles enabled, reruns still fetch profiles if the snapshot marker is missing or unfinished):
   - **Events-only (`--no-profiles`):** profiles usually contain PII (names/emails); pass `--no-profiles` on **every** rerun, including `--yes` (omitting it with `--yes` prints only a plan warning and imports profiles without prompting).
   - **Existing live traffic:** pass `--to <cutover-day>` if live events arrived in Hapsu before the imported days, so a later profile snapshot does not override newer live traits (with `HAPSU_SQL_TOKEN`, the CLI makes a best-effort check for live rows before `S - 30 days`).
4. **Verify:** wait >= 48 h after your cutoff UTC day, run final import, then verify:
   ```bash
   npx @hapsu/cli@next import mixpanel --name "<instance>" --verify --wait
   ```
   Even with `--wait`, a timeout exits `0` with `"ok": true` and `"status": "detached"` — re-attach (`--attach`) on timeout, and in automation require `"status": "verified"` before cleanup.
5. **Clean up:** after `PASS` (`"status": "verified"`), remove the stored secret and revoke the service account in Mixpanel:
   ```bash
   npx @hapsu/cli@next import mixpanel --name "<instance>" --cleanup-secret
   ```

- **`--verify` and `verify_failed`:** needs no Mixpanel credentials (works after `--cleanup-secret`). Compares staged distinct counts (after counted rejections/discards) against `COUNT(DISTINCT event_id)` in Hapsu (checks staged counts landed, not that Mixpanel exported every raw row). With `--wait` (non-interactive runs without `--wait` detach exit `0`), fails with `verify_failed` (exit `1`) on missing distinct counts or same-day duplicate `event_id`s; older profile versions do not fail.
- **Repeated export rows:** the stager drops identical normalized duplicates from Mixpanel exports (`repeated_rows`); conflicting rows sharing an `event_id` are kept on first load and flagged by `--verify` (`verify_failed`).

## User profiles

By default, each run imports a current profile snapshot onto **snapshot day `S`** (the run's `--to` day, defaulting to the latest closed UTC day) as `$identify` rows in `traits` (stripping `$ip`, `ip`, `$ios_devices`, `$android_devices`, and server-added `$user_id`/`$device_id`; pass `--no-profiles` on every events-only run to skip PII).

- **Timestamps & querying traits:** `received_at`/`__ingest_ts` are `S 00:00 UTC`; `occurred_at` is `$last_seen` clamped to `[S - 30 days, S]`. Because `/engage` returns `$last_seen` in project time without an offset, `occurred_at` can differ from UTC by up to ±14 hours under default `UTC` (raw value stays in `traits.$last_seen`). Query traits over the full 365-day window so clamped profiles stay visible ([Latest user traits](./sql-guide.md#latest-user-traits-per-user)).
- **Changes & incremental runs:** unchanged profiles keep the same `event_id` and skip on same-day reruns; changed profiles get a new `event_id` (both can exist on day `S`). Later runs filter `$last_seen >= previous snapshot - 2 days` with no upper bound (skipping server-side updates that do not bump `$last_seen`); pass `--no-watermark` or explicit `--from` for a guaranteed full snapshot.

## Volume, profile, and rate limits

Historical imports bypass `hapsu-ingest` and Pipelines (direct ZSTD Parquet writes), so write-key ingest caps and Pipelines sink charges do not apply.

| Dimension | Supported target | Notes |
|---|---|---|
| Event volume | Up to **50M/month** (~1.6M/day) | Use `--batch-days 1` near 1.6M/day; default `--batch-days 5` fits ~620k/day. |
| Stage step limit | 30 minutes / batch | No retry on `step_timeout`; re-run with smaller `--batch-days` (earlier batches stay saved). Split with `--from`/`--to` if over the planner's 6,000-step ceiling (Workflow cap: 25,000); `--batch-days 1` timeouts cannot be reduced further. |
| User profiles | Up to **1,000,000** / run | Soft target; CLI warns above 100k. Enabling profiles reserves **653 steps** of the planner's 6,000-step ceiling regardless of size — split with `--from`/`--to` or pass `--no-profiles` if refused. |
| Mixpanel API limit | 60 exports / hour | HTTP `429` waits 15–60 min (honoring `Retry-After`), up to 8 retries; `401`/`403` stop immediately (`mixpanel_auth`). |

<details id="how-imported-rows-compare-to-live-rows">
<summary>Live vs imported row mapping, export quirks, profile pacing, retries, and earlier prereleases</summary>

| Column | Imported event | Imported profile |
|---|---|---|
| `source_protocol` | `mixpanel` | `mixpanel` |
| `event_id` | `$insert_id`, else live `h1:` hash | `h1:` hash of profile + raw `$last_seen` |
| `received_at`, `__ingest_ts` | Mixpanel receive time if between 5 min before and 5 days after event time, else event time | Snapshot day `S`, `00:00` UTC |
| `traits` | `NULL` | Profile properties |
| `context.ip` | `NULL` | Not set |
| `country_code` | From Mixpanel geo keys (client senders only) | `NULL` (`$country_code` stays in `traits`) |

- **Dropped keys & export quirks:** server-added keys (`$import`, `$mp_api_*`, `mp_processing_time_ms`, `mp_country_code`, `$region`, `$city`) are used then dropped from `properties`. Date strings export as datetimes (`"2026-12-12"` → `"2026-12-12T00:00:00"`; `/engage` shifts to project time). Mixpanel sets `$user_id = distinct_id` on exported events sent without one, giving `distinct_id_kind = 'user'` (vs `'unknown'` live) and emitting an `observed` edge when `$device_id` is present.
- **Profile pacing & cost:** ~1 h 45 min and ~$0.10 per 100k profiles (~17–18 h and ~$1 for 1M), paced at 1 page/61 s above 50k and `<= 5` pages per step.
- **Batch download filter:** each batch requests 6 days before through 1 day after the batch and filters on `$mp_api_timestamp_ms` (keeping events received from 1 day before the batch to its end, backfills received >= 5 days after batch start, and rows missing a receive timestamp). Events whose device clock ran > 1 day ahead of receive time may be skipped. When the pre-run probe sees more rows/day than your `--batch-days` target, the plan warns and suggests a smaller `--batch-days` or splitting the range.
- **Profile fetch retries:** network errors, `408`, and `5xx` retry up to twice in-step (~1 min, ~2 min) while time remains; otherwise progress saves and the next step resumes at the failed page. Whole-step failures retry up to 4 times (2/4/8/16-minute backoff, though Cloudflare Workflows internal errors may retry sooner; worst case ~3 hours/step). `401`, `403`, and `429` are not retried this way.
- **Earlier prerelease duplicates:** duplicate profile copies already stored by earlier prereleases are not removed — they fail `--verify` on day `S` until weekly TTL drops day `S` (~1 year).

</details>
