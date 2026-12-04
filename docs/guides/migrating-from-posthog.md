# Migrating from PostHog

> **Pre-v0 Draft.** The import pipeline (`hapsu import posthog` and `hapsu-jobs` `ImportWorkflow`) is implemented and verified against unit, contract, and local PyIceberg parity tests; a full live 365-day rehearsal against a real PostHog project is still pending to confirm real export columns, PostHog API scopes, and the default `--export-lookback-days` value.

If your app already sends events to PostHog (PostHog Cloud US/EU or self-hosted), you can move to Hapsu without rewriting tracking calls: import your historical events with `hapsu import posthog`, point your SDK's `host` / `api_host` at `hapsu-ingest`, and run incremental imports until old app versions stop sending to PostHog.

Imported rows run through the live PostHog adapter's normalization code, carry their original receive times in `received_at` and `__ingest_ts`, populate `identity_edges` with original link timestamps, and obey every SQL pruning, TTL, and GDPR rule unchanged.

**Guides (in order):** [1. Getting started](./getting-started.md) · [2. Connecting SDKs](./sdks.md) · [3. Agent & analyst SQL guide](./sql-guide.md) · [4. Production operations](./operations.md) · [5. Costs & spend bounds](./costs-and-quotas.md) · [6. Privacy, security & GDPR](./privacy-security-gdpr.md) · **7. Migrating from PostHog**

---

## 1. What Is and Is Not Migrated

| Category | Migrated? | Details |
|---|---|---|
| **Stored PostHog events** | **Yes** | Every event in one PostHog project within your Hapsu retention window (365 days by default, up through the latest closed UTC day), including events PostHog received from third-party integrations (such as RevenueCat). |
| **Identity links (`identity_edges`)** | **Yes** | Derived from imported `$identify` events with usable `$anon_distinct_id`, keeping the original `received_at` so `first_edge` attribution preserves the original first link. |
| **Session replay (`$snapshot`)** | **No** | Discarded and counted in the import report (same as live `hapsu-ingest`). |
| **Persons, person properties snapshots, cohorts** | **No** | Hapsu stores raw events (and per-event `$set` in `traits`), not materialized person profiles or cohorts. |
| **Groups & group analytics** | **No** | `$group_0..4` server-enrichment keys are stripped, and group analytics are out of scope for v0. |
| **Dashboards, insights, funnels, actions** | **No** | Query `events` and `identity_edges` directly via MCP (`run_sql`) or SQL. |
| **Feature flags, experiments, surveys** | **No** | `hapsu-ingest` returns empty/disabled stubs for SDK flag/survey endpoints so apps keep working; keep a dedicated provider if you need those features. |
| **Live forwarding of third-party integrations** | **No** | Integrations that push directly into PostHog (for example RevenueCat) are not automatically redirected to Hapsu; only events already stored in PostHog are imported. |
| **Non-PostHog historical sources** | **No** | Segment replays, warehouse dumps, and other analytics tools are out of scope for v0. |

---

## 2. Recommended Cutover Sequence

Follow these four steps in order so no events are lost and no user actions are double-counted:

```text
1. Initial import      hapsu import posthog (backfill up to 365 closed UTC days)
         │
         ▼
2. Switch SDK host     Ship web / backend / mobile updates pointing at hapsu-ingest
         │
         ▼
3. Repeat imports      Re-run hapsu import posthog while old mobile builds still send to PostHog
         │             (the R2 watermark picks up newly closed days automatically)
         ▼
4. Final import        Pick a cutoff date, wait >= 48 h after that UTC day ends,
                       run a final verified import, then retire PostHog
```

### Step 1: Run the initial historical import

Provision your Hapsu instance (`hapsu cf init`) if you have not already, then backfill your PostHog project's closed partitions into the same Hapsu `project_id` your write key maps to:

```bash
export POSTHOG_API_KEY="phx_..."
export POSTHOG_HOST="https://us.posthog.com"   # or https://eu.posthog.com / self-hosted https://...
export CLOUDFLARE_ACCOUNT_ID="<account-id>"
export CLOUDFLARE_API_TOKEN="<cf-token>"

hapsu import posthog \
  --posthog-project "<posthog-project-id>" \
  --project "<hapsu-project-id>" \
  --instance "<hapsu-instance-name>" \
  --run-id "initial-2026-06-15" \
  --work-dir ./posthog-import-work \
  --verify
```

- Exporting `POSTHOG_HOST` (or passing `--posthog-host` on every run) keeps the host identical across runs. The R2 watermark is scoped to `(PostHog host, PostHog project, Hapsu project)`, so changing any of the three starts a separate watermark.
- Pass `--work-dir` on large projects: it stores resume state (`state.json`, never containing `POSTHOG_API_KEY`) and compressed per-day sort spool files (~300 MB scratch space per 1M events) outside the system temp directory.
- Pass an explicit `--run-id` on large runs so recovery commands (`--load-staged <run-id>`) are easy to invoke if anything interrupts the run.
- If you run `hapsu import posthog` interactively in a terminal without `--yes` or `--json`, it guides you through any missing options and shows the import plan before writing anything.

### Step 2: Point your SDKs at Hapsu

Update `host` (`posthog-react-native`, `posthog` Python) or `api_host` (`posthog-js`) to your Hapsu ingest URL (ideally a Custom Domain such as `https://events.example.com`). See [Connecting SDKs](./sdks.md) for pinned versions and snippets.

- **Reusing your existing PostHog project key vs issuing a new write key:** `INGEST_WRITE_KEYS` accepts any non-empty key string, so you can register your existing PostHog project token (`phc_...`) in `INGEST_WRITE_KEYS` mapped to `<hapsu-project-id>` and change **only** `host` / `api_host`. For `posthog-js` (web), reusing the token keeps local persistence keys intact so returning anonymous visitors keep the same `distinct_id` across cutover; switching to a brand-new write key gives returning web visitors a new anonymous ID on first load (logged-in users still stitch once `identify()` runs). For `posthog-react-native`, local storage does not depend on the API key.

Verify live traffic reaches Hapsu with `hapsu tool call list_events '{"days": 1}' --pretty`.

### Step 3: Repeat incremental imports during mobile rollout

Old mobile app versions continue sending events to PostHog until users update. Re-run `hapsu import posthog` periodically (for example once a week, outside the Sunday `18:37 UTC` weekly TTL/GDPR schedule — if a long import still holds the shared lease at `18:37 UTC`, that week's GDPR run sees `refused_by_lease`, leaves all queued requests intact in `queue.json`, and skips until the next run):

```bash
hapsu import posthog \
  --posthog-project "<posthog-project-id>" \
  --posthog-host "$POSTHOG_HOST" \
  --project "<hapsu-project-id>" \
  --instance "<hapsu-instance-name>" \
  --work-dir ./posthog-import-work \
  --verify
```

- Because `--from` is omitted, Hapsu reads the R2 watermark (`import/watermarks/...`) for `(PostHog host, PostHog project, Hapsu project)` and starts automatically on the UTC day after the last completed closed day.
- If your mobile app queues events offline for more than a day, pass `--export-lookback-days <n>` (up to `30`) so late-delivered events whose client `timestamp` predates the watermark boundary are still included in PostHog's export before Hapsu selects rows by `created_at` UTC day. *(The default look-back of `1` day may be adjusted after live rehearsal measurements.)*
- Live events sent directly to Hapsu and historical events imported for closed partitions coexist safely in the same tables.

### Step 4: Run the final import and retire PostHog

Old mobile app versions may never drop completely to zero traffic; pick a cutoff date once the tail is negligible and accept any stragglers after it:

1. Wait until at least **48 hours after the end of your cutoff UTC day** (so that day is on or before `eligible_through(now)`).
2. Run a final incremental `hapsu import posthog --verify` (with the same `--posthog-host`, `--posthog-project`, and `--project`).
3. Because `--verify` checks only the current run's `[from, to]` range (and an "Already up to date" run exits before verifying), run one whole-retention check before retiring PostHog using `--no-watermark` (without `--from`, so the run always stays within the active retention window):
   ```bash
   hapsu import posthog \
     --posthog-project "<posthog-project-id>" \
     --posthog-host "$POSTHOG_HOST" \
     --project "<hapsu-project-id>" \
     --instance "<hapsu-instance-name>" \
     --no-watermark \
     --verify
   ```
   Confirm human output reports `Verify (posthog-hogql): PASS` (or `"ok": true` in `--json` mode).
4. Confirm in `hapsu tool call get_status '{}' --pretty` that `events` and `identity_edges` span your full history through live traffic.
5. Delete any local `--work-dir` export directory (it holds raw event exports), then decommission or archive your PostHog project.

---

## 3. Why You Must NOT Send to Both PostHog and Hapsu at the Same Time

Do **not** initialize two PostHog SDK instances in the same app (one pointing at PostHog, one pointing at Hapsu) during cutover:

- Each SDK instance generates its own **distinct `uuid`** (`event_id`) for the same user action.
- Hapsu deduplicates at query time using `COUNT(DISTINCT event_id)` / `(project_id, event_id)` (see [Agent & analyst SQL guide](./sql-guide.md)). Two copies with different `event_id`s **cannot be collapsed** and will double-count every action, funnel step, and revenue event during the dual-send window.
- Sending each app release to **one** destination at a time (old releases → PostHog → imported with PostHog's original `uuid`; new releases → Hapsu) keeps every user action under a single `event_id`.
- Unchanged chunks are skipped by `hapsu-jobs`'s durable import ledger so an unchanged re-run adds 0 rows; if a day is re-exported with late-arriving rows, any changed chunks are appended again physically, so queries following `COUNT(DISTINCT event_id)` stay exact (raw `COUNT(*)` includes physical duplicates, just like live at-least-once ingest).

---

## 4. Credentials, Permissions & Safety Rules

All tokens are read **from environment variables only** — never passed as CLI flags and never written into resume state, manifests, logs, or JSON reports.

| Environment variable | Needed for | Required permissions |
|---|---|---|
| `POSTHOG_API_KEY` | PostHog API export (not needed with `--from-files`) | PostHog Personal API Key with batch-export read/write access (and query read access for `--verify`; exact PostHog scope names — expected `batch_export:read`, `batch_export:write`, `query:read` — to be confirmed in the live rehearsal). Never forwarded on cross-origin presigned download redirects. |
| `CLOUDFLARE_ACCOUNT_ID` / `CF_ACCOUNT_ID` | R2 staging, Workflows, `--verify` | Target Cloudflare account ID (or `--account-id`). |
| `CLOUDFLARE_API_TOKEN` / `CF_API_TOKEN` | Triggering & polling `ImportWorkflow` (and fallback for R2 / Basin SQL) | Workflows Read & Write; R2 Object Read & Write; Basin SQL Read, Basin Catalog Read, and R2 Storage Read (if no separate tokens set). |
| `HAPSU_DATA_TOKEN` *(optional)* | Separate R2 staging / Basin SQL token | R2 Object Read & Write; Basin SQL Read, Basin Catalog Read, and R2 Storage Read. |
| `HAPSU_R2_ACCESS_KEY_ID` + `HAPSU_R2_SECRET_ACCESS_KEY` *(optional)* | Explicit R2 S3 keys instead of deriving from token | R2 Object Read & Write on `<instance>-data`. |
| `BASIN_SQL_TOKEN` / `HAPSU_SQL_TOKEN` *(optional)* | Separate `--verify` SQL token | Basin SQL Read, Basin Catalog Read, and R2 Storage Read on `<instance>-data`. |

### Closed partitions only

`hapsu import posthog` and `hapsu-jobs` enforce the exact closed retention window:

```text
today(UTC) - retention_days  <=  day(__ingest_ts)  <=  eligible_through(now)
```

where `eligible_through(now) = (now - 48 hours).date() - 1 day` (`today(UTC) - 3 days`).

- Days older than `today(UTC) - retention_days` (365 days by default) are refused because the weekly TTL job would immediately drop them.
- Days after `eligible_through(now)` are refused because Basin Pipelines may still be committing live files to those partitions. They wait for the next import run.
- `--from` and `--to` outside this window are rejected immediately (exit code `2`).

### Matching your live privacy settings

Imported rows default to Hapsu's standard privacy defaults (no IP collection, User-Agent kept, URL query strings kept). If your `hapsu-ingest` deployment overrides any `PRIVACY_*` setting, pass the matching CLI flags so imported rows match live rows:

- `PRIVACY_COLLECT_IP=true` → `--collect-ip`
- `PRIVACY_COLLECT_USER_AGENT=false` → `--no-user-agent`
- `PRIVACY_STRIP_URL_QUERY=true` → `--strip-query-string`

---

## 5. Importing from Local Files (`--from-files`)

If you already exported events from PostHog (for example via PostHog's S3 batch export in JSONLines format, plain `.jsonl` or gzipped `.jsonl.gz`), import directly from disk without a `POSTHOG_API_KEY`:

```bash
export CLOUDFLARE_ACCOUNT_ID="<account-id>"
export CLOUDFLARE_API_TOKEN="<cf-token>"

hapsu import posthog \
  --from-files ./exports/2026-06/ \
  --project "<hapsu-project-id>" \
  --instance "<hapsu-instance-name>" \
  --verify
```

- `--from-files` accepts one or more file or directory paths (repeatable). **Directories are read one level deep** (matching `.jsonl`, `.jsonl.gz`, `.ndjson`, `.ndjson.gz` only); pass each subdirectory explicitly or flatten nested export folders first so nested files are not skipped.
- Rows outside the closed retention window (or outside optional `--from`/`--to`) are skipped and counted under `Out-of-window` (`too_old`, `open_partition`, `outside_range`) rather than failing the run.
- `--dry-run` normalizes and prints exact counts, days, discards, and rejections without uploading anything to R2 or triggering `ImportWorkflow`.

---

## 6. How Imported Rows Compare to Live Rows

Imported rows are written directly as ZSTD Parquet with the tables' Iceberg field IDs and column statistics (bypassing `hapsu-ingest` and Pipelines so write-key quotas do not apply and no Pipelines sink bytes are billed):

- **Timestamps**: `received_at` is PostHog's `created_at` when valid in `[2000, 2200)`, else PostHog's `timestamp` (rows where neither is valid are dropped and counted under `Rejected` as `posthog.import_timestamp_missing` / `posthog.import_timestamp_invalid`; wall-clock `now` is never substituted). `original_at = timestamp`, `sent_at = NULL`, and `occurred_at` is bounded to `[received_at - 30 days, received_at + 5 minutes]` (`client`, `reset_past`, or `reset_future`). `__ingest_ts = received_at` on both `events` and `identity_edges`, preserving standard `occurred_at` ↔ `__ingest_ts` query pruning bounds and TTL age.
- **Server-added keys stripped**: `$ip` is read into `context.ip` only on client SDK events when `--collect-ip` is enabled and is then always dropped. PostHog server-enrichment keys (`$sent_at`, `$geoip_*` except `$geoip_disable`, `$initial_geoip_*`, `$plugins_*`, `$plugin_time_*`, `$transformations_*`, `$group_0..4`, `$os` when duplicating `$os_name` on non-server events, and server-lifted `$set`/`$set_once` keys) are removed so imported `properties` and `traits` match live rows.
- **Geo**: Client SDK events populate `country_code` and `context.hapsu.geo` from `$geoip_country_code`, `$geoip_subdivision_1_name`, and `$geoip_city_name`; server SDK events stay `NULL` just like live ingest.

### Known irreducible differences (live vs imported)

Three shapes cannot be reconstructed unambiguously from a stored PostHog row:

1. **`$autocapture` elements**: PostHog deletes `properties.$elements` during ingestion and stores `elements_chain`; v0 import ignores `elements_chain` rather than reconstructing `$elements`.
2. **Server-SDK `$ip`**: A stored `properties.$ip` on a server or unknown-`$lib` event cannot distinguish a forwarded user IP from the server's datacenter IP, so server rows never populate `context.ip` even with `--collect-ip`.
3. **`posthog-js` landing-page `$set_once.$initial_*`**: When a browser SDK sends `$set_once.$initial_*` with a value identical to the event's own property (for example `$initial_current_url === $current_url`), it cannot be distinguished from PostHog's server-side `personInitialAndUTMProperties` lift and is stripped.

---

## 7. GDPR Deletions During Migration (Delete in PostHog First!)

> **Important:** Deleting a user in Hapsu (`hapsu queue-delete-user`) does **not** delete that user from PostHog or from any local export files on disk.

- `ImportWorkflow` acquires the same shared lease (`hapsu-jobs/gdpr/lease.json`, `kind="import"`) used by the weekly GDPR job, so an import and a GDPR rewrite never run simultaneously.
- Once imported, rows carry the exact same `project_id`, `user_id`, `distinct_id`, and `identity_edges` structure as live rows, so subsequent weekly GDPR runs delete imported history cleanly.
- **Operator responsibility**: If a user requests erasure while you are still migrating:
  1. **Delete that user in PostHog first** and wait for PostHog's deletion to complete.
  2. **Remove or do not re-import any pre-deletion local export files** (including files saved under `--work-dir` or `--from-files` directories), because re-importing pre-deletion exports or resuming an earlier cached window brings the erased user back even after PostHog deleted them.
  3. Queue the deletion in Hapsu (`hapsu queue-delete-user`; see [Privacy, security & GDPR](./privacy-security-gdpr.md#5-gdpr-user-deletion-runbook)).
  4. Delete your local `--work-dir` directory once the migration finishes.

---

## 8. Verification, Recovery & Troubleshooting

### Verifying counts (`--verify`)

`--verify` compares per-day, per-event-name counts for the current run's `[from, to]` range in PostHog (via sliced UTC HogQL queries in API mode, or tallied from the files read in `--from-files` mode) against `COUNT(DISTINCT event_id)` in Hapsu via Basin SQL:

- **Pass**: Human output prints `Verify (<source>): PASS` (JSON output has `"ok": true`). Every `(day, event_name)` in Hapsu meets or exceeds the exported distinct count (`missing_in_hapsu = 0`), every difference from PostHog is accounted for by counted discards/rejections or by PostHog's own File Download Batch Export omissions (≤ 2%), and neither PostHog nor Basin SQL hit a row truncation limit.
- **PostHog export omissions (`exportOmissions`)**: On historical windows older than PostHog's recent-events window (~3 days), PostHog's `file_download_batch_exports` (`model: "events"`) enforces a server-side 7-day client-`timestamp` lookback cutoff and deduplicates cross-day retried UUIDs. Mobile events delivered > 7 days offline (~0.3% in typical mobile workloads) are omitted by PostHog's export itself even though HogQL still counts them. `--verify` reports the exact omission count and percentage transparently without failing as long as Hapsu lost 0 exported rows (`missing_in_hapsu = 0`) and the omission share stays ≤ 2%; larger gaps still fail hard.
- **Surpluses (`surpluses`)**: If Hapsu has *more* events than the import for a day (for example, live traffic or an earlier import already wrote to that closed day), `--verify` reports them as surpluses without failing. Note that because the comparison is count-based, live Hapsu rows with the same `(day, event_name)` can mask a missing imported row on that day.
- **Mismatches (`missing_in_hapsu` / `source_export_mismatch`)**: Exits with status `1` and prints a table of `(day, event_name)` differences. `missing_in_hapsu` means rows delivered by PostHog's export did not reach Hapsu; `source_export_mismatch` above 2% (or without a local staging baseline) indicates a wider export gap — re-run that date range with explicit `--from`/`--to` and a larger `--export-lookback-days`.

### Resuming or recovering a long import

Pass `--run-id <id>` on large runs so you always know the run ID ahead of time. Each load attempt creates a fresh Workflow instance ID formatted as `<run-id>-w<8-hex>` (with any `.` in `<run-id>` replaced by `-`), so if you only have a Workflow instance ID (from an error message or the Cloudflare Dashboard Workflows list), strip the trailing `-w<8-hex>` to recover the `<run-id>`.

- **Interrupted PostHog download**: Re-run with the same `--work-dir`. Already-downloaded parts are reused as long as the export window boundaries are identical; failed or expired PostHog exports (`HTTP 400` expired) automatically start fresh, and any staged chunks from a failed upload are cleaned up automatically.
  - **Crossing UTC midnight:** When `--from` is omitted on an initial full-retention run (no watermark yet), the window shifts by one day after `00:00 UTC`. To reuse `--work-dir` downloads or load a staged run on a later UTC day without shifting the retention cutoff, pass `--now <ISO-8601-UTC-timestamp-of-original-run>` (or give an explicit `--from` a few days inside the retention cutoff).
- **Lease conflict with the weekly GDPR run (or other transient Workflow failure)**: Once the blocking job finishes, load the already-staged run without re-exporting (passing `--now` if you crossed UTC midnight since staging):
  ```bash
  hapsu import posthog --load-staged <run-id> --instance <hapsu-instance-name> [--now <original-iso>]
  ```
- **Re-attaching to a long-running Workflow**: If your terminal disconnects or the wait times out (`--workflow-timeout-minutes`, default 24 h, `0` = unlimited), re-attach without triggering a second Workflow instance:
  ```bash
  hapsu import posthog --attach <instance-id> --instance <hapsu-instance-name>
  ```
- **Two-step staging**: Pass `--stage-only` to upload chunks and `manifest.json` without starting the Workflow, inspect the staged run, and trigger loading later with `--load-staged <run-id>`.
- **Important about `--load-staged` and `--attach`:** These two modes only run or follow the load Workflow — they do **not** advance the R2 watermark or run `--verify` (any `--verify` flag passed with them is ignored). After the Workflow completes, re-run your normal `hapsu import posthog … --verify` command for that range: unchanged chunks add 0 rows, the watermark advances cleanly, and `--verify` confirms counts.
