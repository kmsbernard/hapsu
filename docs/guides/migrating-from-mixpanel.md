# Migrating from Mixpanel

Import historical events and user profiles from Mixpanel (US, EU, or India) with `hapsu import mixpanel`. Read [Migrating to Hapsu](./migrating.md) first for cutover order, no dual-sending, the 48-hour closed-day window (`eligible_through(now)`), and GDPR ordering (delete in Mixpanel first).

> [!NOTE]
> **Verification limits:** Seeded-day live checks confirmed subsets of the event and profile rules in spec 6.9. Unconfirmed live: whether Mixpanel's `Consumer` role can read `/engage` profiles, `--verify` profile reconciliation, the same-day profile dedup fix, incremental `$last_seen` profile filtering (use `--no-watermark` for a guaranteed full snapshot), and volumes above 162,551 distinct events/day or 185,891 profiles.

## What is and is not migrated

| Category | Migrated? | Notes |
|---|---|---|
| Raw events (`/export`) | Yes | Every event from Mixpanel Raw Data Export within your retention window (365 days default, through `eligible_through(now)`). |
| Device-to-user links (`identity_edges`) | Yes (`observed`) | Exports omit `$identify`; adds the earliest `$device:<$device_id>` → `$user_id` edge per pair per UTC day from events with both IDs. |
| User profiles (`/engage`) | Yes (default) | Current profile properties as `$identify` rows in `traits`. Pass `--no-profiles` to skip. |
| Profile history (`$set_once`/`$add`/`$append`), group profiles, cohorts, lookup tables, reports, replay | No | Mixpanel returns current profile values only; group profiles and cohorts are not imported. |
| Live `POST /import` replays or local files | No | `hapsu-ingest` refuses `POST /import`; imports read only from Mixpanel's API. |

## Step 1: Create a Mixpanel service account

Legacy project-secret auth is not supported.

1. In Mixpanel (**Organization Settings > Service Accounts**), create a service account.
2. Grant the **Consumer** role on the target project (plus classified-data access if used).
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

On a real run, Hapsu saves the pair once as `MIXPANEL_SERVICE_ACCOUNT` on `<instance>-jobs` (accessible only to the Mixpanel stager). Later runs need only `CLOUDFLARE_API_TOKEN`; rotate with `--update-mixpanel-credentials`.

## Step 2: Check region and project timezone

- **Residency:** pass `--mixpanel-region us|eu|in` (default `us`, no custom-host flag).
- **Timezone:** pre-2023 Mixpanel projects may store event times in project time instead of UTC. Pass an IANA timezone for those projects:
  ```bash
  npx @hapsu/cli@next import mixpanel \
    --name "<instance>" \
    --project "<project-id>" \
    --mixpanel-project "<mixpanel-project-id>" \
    --mixpanel-timezone America/Los_Angeles
  ```
- **Timezone guards:**
  - **First runs** (service account in env or prompt): CLI probes recent exports and refuses if the median gap between event time and receive time exceeds 30 minutes.
  - **During import:** batch fails with `timezone_mismatch` if > 1% of exported rows that have both timestamps are > 5 minutes ahead of receive time.
  - **Repeat runs** using only the stored Worker secret reuse the previous timezone (last 5 Workflow runs, or R2 profile if R2 creds are set) and skip the probe. Pass `--mixpanel-timezone` explicitly on long-gap runs, or export the service account vars to re-probe.

<details>
<summary>Timezone probe download behavior</summary>

The pre-run probe downloads the 2 UTC dates ending yesterday and samples up to 1,000 events evenly. If fewer than 1,000 events return, it downloads a 7-date window (at most 2 export requests before 1 transient retry each, counting toward Mixpanel's 60/hour export quota). On high-volume projects with quiet weekends checked on Monday, the 7-date download can be several gigabytes (~1–2 minutes).

</details>

## Step 3: Import, switch SDKs, and finish cutover

1. **Initial import:** run `hapsu import mixpanel` without `--dry-run`.
2. **Switch SDKs:** point Mixpanel SDKs at `<INGEST_URL>` ([Mixpanel SDKs](./sdks.md#mixpanel-sdks)).
3. **Incremental imports** while old releases still send to Mixpanel (with profiles enabled, a rerun still fetches profiles if the snapshot marker is missing or unfinished):
   - **Events-only (`--no-profiles`):** pass `--no-profiles` on **every** rerun, including `--yes` (omitting it with `--yes` imports profiles without prompting).
   - **Existing live traffic:** pass `--to <cutover-day>` if live events arrived in Hapsu before the days being imported, so a later profile snapshot does not override newer live traits for users last seen earlier (set `HAPSU_SQL_TOKEN` so the CLI can warn when older live rows exist).
4. **Verify and clean up:** wait >= 48 h after your cutoff UTC day, run final import, wait for `--verify --wait` to report `PASS`, then clean up and revoke the service account in Mixpanel:
   ```bash
   npx @hapsu/cli@next import mixpanel --name "<instance>" --verify --wait &&
   npx @hapsu/cli@next import mixpanel --name "<instance>" --cleanup-secret
   ```

- **`--verify` and `verify_failed`:** needs no Mixpanel credentials and works after `--cleanup-secret`. Compares staged distinct counts (after counted rejections/discards) against `COUNT(DISTINCT event_id)` in Hapsu with zero tolerance for missing distinct counts — verifying staged distinct counts landed, not that Mixpanel exported every raw row. With `--wait` (non-interactive runs without `--wait` detach with exit `0` at launch), fails with `verify_failed` (exit `1`) if any distinct count is missing or any imported `event_id` is stored more than once on a day (events or profiles); extra distinct `event_id`s from older profile versions are reported without failing (`--verify` profile reconciliation is unconfirmed live).
- **Repeated export rows:** some Mixpanel exports return duplicate source rows per event ID (download time is unchanged). The stager drops identical normalized duplicates (`repeated_rows`); rows with the same `event_id` and *different* content are kept on first load and flagged by `--verify` (`verify_failed`).

## User profiles

By default, each run imports a current profile snapshot onto **snapshot day `S`** (the run's last closed UTC day):

- Each profile becomes one `$identify` row with all profile properties in `traits` (`$email`, `$name`, `$created`, `$last_seen`, custom keys); `$ip`, `ip`, `$ios_devices`, `$android_devices`, and server-added `$user_id`/`$device_id` are stripped.
- **PII opt-out (`--no-profiles`):** profiles usually contain names and emails. Pass `--no-profiles` on **every** events-only run — omitting it on a `--yes` rerun prints only a plan warning and imports profiles without prompting.
- **Timestamps:** `received_at` and `__ingest_ts` are `S 00:00 UTC`; `occurred_at` is `$last_seen`, clamped to `[S - 30 days, S]`. Because `/engage` returns `$last_seen` in project time without an offset (even on post-2023 UTC projects), `occurred_at` can be off from UTC by up to your project's UTC offset (±14 hours) under default `UTC`; the raw value stays in `traits.$last_seen`.
- **Changed profiles & reading traits:** unchanged profiles keep the same `event_id` and are skipped on same-day reruns (dedup fix unconfirmed live); changed profiles get a new `event_id`, so both versions can exist on day `S`. Pre-existing prerelease duplicate profile copies are not removed — they fail `--verify` on day `S` until weekly TTL drops day `S` (~1 year). Query traits over the full 365-day window (not 30 days) so profiles clamped to `S - 30 days` stay visible ([Latest user traits](./sql-guide.md#latest-user-traits-per-user)).
- **Incremental profile runs:** later runs filter for `$last_seen >= previous snapshot - 2 days` with no upper bound (skipping server-side updates that do not change `$last_seen`). Because `$last_seen` filtering is unconfirmed live on all projects, pass `--no-watermark` or explicit `--from` for a guaranteed full snapshot.

## How imported rows compare to live rows

| Column | Imported event | Imported profile |
|---|---|---|
| `source_protocol` | `mixpanel` | `mixpanel` |
| `event_id` | `$insert_id`, else live `h1:` hash | `h1:` hash of profile + raw `$last_seen` |
| `received_at`, `__ingest_ts` | Mixpanel receive time if between 5 min before and 5 days after event time, else event time | Snapshot day `S`, `00:00` UTC |
| `traits` | `NULL` | Profile properties |
| `context.ip` | `NULL` | Not set |
| `country_code` | From Mixpanel geo keys (client senders only) | `NULL` (`$country_code` stays in `traits`) |

Server-added keys (`$import`, `$mp_api_*`, `mp_processing_time_ms`, `mp_country_code`, `$region`, `$city`) are used then dropped from `properties`. Two Mixpanel export quirks are preserved as exported:

- **Date strings become datetimes:** `"2026-12-12"` exports as `"2026-12-12T00:00:00"` (`/engage` shifts it to project time).
- **`$user_id` is filled in:** Mixpanel sets `$user_id = distinct_id` on exported events sent without one, so imported rows get `distinct_id_kind = 'user'` (vs `'unknown'` live) and emit an `observed` edge when `$device_id` is present.

## Volume, profile, and rate limits

Historical imports bypass `hapsu-ingest` and Pipelines (direct ZSTD Parquet writes), so write-key ingest caps and Pipelines sink charges do not apply.

| Dimension | Supported target | Notes |
|---|---|---|
| Event volume | Up to **50M/month** (~1.6M/day) | Use `--batch-days 1` near 1.6M/day; default `--batch-days 5` fits up to ~620k/day (untested live at 1.6M distinct events/day). |
| Stage step time limit | 30 minutes per batch | Not retried on `step_timeout`; re-run with the smaller `--batch-days` printed in the error (earlier batches stay saved). Split with `--from`/`--to` if that exceeds the planner's 6,000-step estimate ceiling (Workflow cap is 25,000); timeouts at `--batch-days 1` cannot be reduced further. |
| User profiles | Up to **1,000,000** per run | Soft target; CLI warns above 100k (~1 h 45 min / ~$0.10 per 100k; ~17–18 h / ~$1 for 1M, paced at 1 page/61 s above 50k, `<= 5` pages/step). Enabling profiles reserves a fixed **653 steps** of the planner's 6,000-step ceiling regardless of size — split with `--from`/`--to` or pass `--no-profiles` if refused. |
| Mixpanel API rate limit | 60 export requests / hour | HTTP `429` waits 15–60 min (honoring `Retry-After`) and retries up to 8 times; `401`/`403` stop immediately (`mixpanel_auth`). |

<details>
<summary>Batch download filtering and profile retry behavior</summary>

- **Batch download filter:** each batch requests dates from 6 days before to 1 day after the batch and filters on `$mp_api_timestamp_ms` (keeping events received from 1 day before the batch to its end, backfills received >= 5 days after batch start, and rows missing a receive timestamp). Events whose device clock ran > 1 day ahead of receive time may be skipped. When the pre-run probe sees more rows/day than your `--batch-days` target, the plan warns and suggests a smaller `--batch-days` or splitting the range.
- **Profile fetch retries:** network errors, `408`, and `5xx` retry up to twice in-step (~1 min, ~2 min) while time remains; otherwise progress saves and the next step resumes at the failed page. Whole-step failures retry up to 4 times (2/4/8/16-minute backoff, though Cloudflare Workflows internal errors may retry sooner; worst case ~3 hours/step). `401`, `403`, and `429` are not retried this way.

</details>
