# Migrating from PostHog

> [!NOTE]
> **Verification status:** The remote import pipeline (`hapsu import posthog` and `hapsu-jobs` `ImportWorkflow` + `ImportContainer`) is implemented and verified by unit tests, contract tests, container throughput tests, local PyIceberg parity tests, and seeded end-to-end tests. A short live rehearsal on 2026-12-16, over five consecutive days including the busiest of a real PostHog project, loaded all 883,945 exported events from a window with 887,834 source events and passed `--verify` with 0 mismatches; the difference is 3,889 events PostHog left out of its export (0.44%) ([report](../evidence/posthog-import-rehearsal.md)). In that rehearsal, before the fix, a second run over the same explicit window stored extra physical copies of most rows because PostHog's export changed between runs; counts by `event_id` stayed correct ([#310](https://github.com/kmsbernard/hapsu/issues/310)). The load now drops event IDs already stored for the day ([PR #312](https://github.com/kmsbernard/hapsu/pull/312)). In a live rerun of the same window after that change, the second run added 193 event rows and 2 edge rows instead of 856,277 and 1,111, and 0 rows for IDs already stored on the same day. Those rows were 36 new event IDs, 2 new edge rows, and 157 events PostHog's export moved to another receive day, which the per-day filter keeps on both days; `--verify` passed on both runs ([report](../evidence/posthog-import-rehearsal.md#follow-up-repeat-import-after-the-load-filter-310)). The rehearsal repeated an explicit window. Weekly incremental runs skip every receive day through the watermark, even when the export look-back includes those days. Batches larger than about 1.2 million exported rows and windows with more than 6,257 persons have not run.

If your app already sends events to PostHog (PostHog Cloud US/EU or self-hosted over public HTTPS), you can move to Hapsu without rewriting tracking calls: run `hapsu import posthog` (which executes end-to-end on Cloudflare inside `hapsu-jobs`), point your SDK's `host` / `api_host` at `hapsu-ingest`, and run incremental imports until old app versions stop sending to PostHog.

Imported rows run through the live PostHog adapter's normalization code, carry their original receive times in `received_at` and `__ingest_ts`, populate `identity_edges` with original link timestamps, and obey every SQL pruning, TTL, and GDPR rule unchanged.

**Guides (in order):** [1. Getting Started](./getting-started.md) · [2. Connecting SDKs & Webhooks](./sdks.md) · [3. Agent & Analyst SQL Guide](./sql-guide.md) · [4. Production Operations](./operations.md) · [5. Costs & Spend Bounds](./costs-and-quotas.md) · [6. Privacy, Security & GDPR](./privacy-security-gdpr.md) · **7. Migrating from PostHog** · [8. Migrating from Mixpanel](./migrating-from-mixpanel.md)

**On this page:** [1. What Is Migrated](#1-what-is-and-is-not-migrated) · [2. Cutover Sequence](#2-recommended-cutover-sequence) · [3. Why Not Dual-Send](#3-why-you-must-not-send-to-both-posthog-and-hapsu-at-the-same-time) · [4. Credentials & Safety](#4-credentials-permissions--safety-rules) · [5. Live vs Imported Rows](#5-how-imported-rows-compare-to-live-rows) · [6. GDPR During Migration](#6-gdpr-deletions-during-migration-delete-in-posthog-first) · [7. Verification & Recovery](#7-verification-recovery--troubleshooting)

---

## 1. What Is and Is Not Migrated

| Category | Migrated? | Details |
|---|---|---|
| **Stored PostHog events** | **Yes** | Every event in one PostHog project within your Hapsu retention window (365 days by default, up through the latest closed UTC day), including historical events PostHog received from third-party integrations (such as RevenueCat). |
| **Identity links (`identity_edges`)** | **Yes** | Derived from imported `$identify` events with usable `$anon_distinct_id`, keeping the original `received_at` so `first_edge` attribution preserves the original first link. |
| **Session replay (`$snapshot`)** | **No** | Discarded and counted in the import report (same as live `hapsu-ingest`). |
| **Persons, person properties snapshots, cohorts** | **No** | Hapsu stores raw events (and per-event `$set` in `traits`), not materialized person profiles or cohorts. |
| **Groups & group analytics** | **No** | `$group_0..4` server-enrichment keys are stripped, and group analytics are out of scope for v0. |
| **Dashboards, insights, funnels, actions** | **No** | Query `events` and `identity_edges` directly via MCP (`run_sql`) or SQL. |
| **Feature flags, experiments, surveys** | **No** | `hapsu-ingest` returns empty/disabled stubs for SDK flag/survey endpoints so apps keep working; keep a dedicated provider if you need those features. |
| **Live forwarding of third-party integrations** | **Manual cutover** | Events already stored in PostHog are imported. For live RevenueCat deliveries after cutover, connect Hapsu's native webhook (`hapsu webhook add revenuecat --name <instance> --project <id>`); `hapsu import posthog` detects RevenueCat event names during import and prints the exact command when complete. |
| **Local / private-network PostHog & non-PostHog sources** | **No** | Because v0 imports run inside Cloudflare Containers, self-hosted PostHog must be reachable over public `https://` (no `localhost` or RFC 1918 addresses). Segment replays, local file dumps, and other analytics tools are out of scope for v0. Mixpanel has its own importer: see [Migrating from Mixpanel](./migrating-from-mixpanel.md). |

---

## 2. Recommended Cutover Sequence

Follow these four steps in order so no events are lost and no user actions are double-counted:

```text
1. Initial import      hapsu import posthog (runs remotely on Cloudflare; safe to detach)
         │
         ▼
2. Switch SDK host     Ship web / backend / mobile updates pointing at hapsu-ingest
         │             (+ connect RevenueCat webhook if applicable)
         ▼
3. Repeat imports      Re-run hapsu import posthog --name <instance> --yes while old
         │             mobile builds still send to PostHog (watermark picks up new days)
         ▼
4. Final verify &      Wait >= 48 h after cutoff UTC day, run final import + --verify,
   retire PostHog      run --cleanup-secret, and revoke the Personal API Key in PostHog
```

### Step 1: Run the Initial Historical Import

Provision your Hapsu instance (`hapsu init`) if you have not already.

In an interactive terminal, run with **zero flags** — the wizard auto-discovers your Cloudflare account, Hapsu instance, and `<instance>-ingest` privacy settings, helps you create or paste your PostHog Personal API Key once (auto-detecting US vs EU Cloud on `401`), shows the full plan before touching anything, and streams live batch progress:

```bash
hapsu import posthog
```

<details>
<summary>Non-interactive / CI invocation</summary>

Non-interactive runs detach with exit `0` after starting the Workflow (pass `--wait` to block until completion):

```bash
export CLOUDFLARE_API_TOKEN="<cf-token-with-workers-scripts-edit>"
export POSTHOG_API_KEY="phx_..."

hapsu import posthog \
  --name "<hapsu-instance-name>" \
  --posthog-project "<posthog-project-id>" \
  --posthog-host "https://us.posthog.com" \
  --project "<hapsu-project-id>" \
  --yes
```

</details>

- **Safe to detach or close your laptop:** Once `ImportWorkflow` starts, Cloudflare runs every export, normalization, R2 staging, Iceberg load, and per-batch watermark advancement remotely. Press `d` or `Ctrl+C` anytime to detach cleanly (exit `0`). Check batch progress anytime with `hapsu status --name <instance>` or re-attach live with `hapsu import posthog --name <instance> --attach`.
- **Single-key setup:** `POSTHOG_API_KEY` is validated against PostHog and stored once as an optional Worker secret on `<instance>-jobs` (only after you confirm the plan, and only when no `hapsu-jobs` Workflow is running). Subsequent weekly incremental imports and `--verify` require **only `CLOUDFLARE_API_TOKEN`**.
- **Privacy settings matched automatically:** The CLI reads `PRIVACY_COLLECT_IP`, `PRIVACY_COLLECT_USER_AGENT`, and `PRIVACY_STRIP_URL_QUERY` directly from `<instance>-ingest` so imported rows match live ingest automatically.

### Step 2: Point Your SDKs (and RevenueCat) at Hapsu

Update `host` (`posthog-react-native`, `posthog` Python, `posthog-node`) or `api_host` (`posthog-js`) to your Hapsu ingest URL (ideally a Custom Domain such as `https://events.example.com`; printed in the import completion box). See [Connecting SDKs & Webhooks](./sdks.md) for pinned versions and snippets.

- **Reusing your existing PostHog project key vs issuing a new write key:** `hapsu keys add --key` accepts a key of 8 to 128 characters from `A-Z a-z 0-9 . _ ~ + / = -` (PostHog project tokens such as `phc_...` qualify), so you can register your existing PostHog project token mapped to `<hapsu-project-id>` with `hapsu keys add <hapsu-project-id> --key phc_... --name <instance>` and change **only** `host` / `api_host`. For `posthog-js` (web), reusing the token keeps local persistence keys intact so returning anonymous visitors keep the same `distinct_id` across cutover; switching to a brand-new write key gives returning web visitors a new anonymous ID on first load (logged-in users still stitch once `identify()` runs). For `posthog-react-native`, local storage does not depend on the API key.
- **RevenueCat webhooks:** If your app sends RevenueCat events to PostHog, connect Hapsu's RevenueCat webhook (`hapsu webhook add revenuecat --name <instance> --project <hapsu-project-id>`) and disable the PostHog RevenueCat integration at the same time so revenue events are never double-counted.

Verify live traffic reaches Hapsu with `hapsu tool call list_events '{"days": 1}' --pretty`.

### Step 3: Repeat Incremental Imports During Mobile Rollout

Old mobile app versions continue sending events to PostHog until users update. Re-run `hapsu import posthog` periodically (for example once a week, outside the Sunday `18:37 UTC` weekly TTL/GDPR schedule — if a long import overlaps `18:37 UTC`, the shared lease keeps both safe):

```bash
export CLOUDFLARE_API_TOKEN="<cf-token>"
hapsu import posthog --name "<hapsu-instance-name>" --yes
```

- **Zero extra flags or PostHog key needed:** Hapsu recovers your saved `(PostHog host, PostHog project, Hapsu project)` profile from recent `ImportWorkflow` history (retained for 30 days on `<instance>-jobs-import`) or R2 profiles, reuses the `POSTHOG_API_KEY` stored on `<instance>-jobs`, reads the R2 watermark (`import/watermarks/...`), and imports only newly closed UTC days. For automated cron jobs or gaps longer than 30 days, pass `--posthog-project` and `--project` explicitly (as shown in the CLI's plan box).
- If your mobile app queues events offline for more than a day, pass `--export-lookback-days <n>` (up to `30`) so late-delivered events whose client `timestamp` predates the watermark boundary are still included in PostHog's export before Hapsu selects rows by `created_at` UTC day. *(The default of `1` day is a trade-off checked on 2026-12-16 against a year of a real project. Estimated from HogQL and assuming one export per batch, it leaves about 1.00% of events outside the requested timestamps, against about 0.80% for the longest look-back modeled within one 7-day export, which needs `--batch-days 1`. These are estimates, not measured omissions; [report](../evidence/posthog-import-rehearsal.md#export-look-back-default).)*
- Live events sent directly to Hapsu and historical events imported for closed partitions coexist safely in the same tables.

### Step 4: Verify, Clean Up Credentials & Retire PostHog

Old mobile app versions may never drop completely to zero traffic; pick a cutoff date once the tail is negligible (when an incremental import completes with `empty` / 0 input rows, the CLI notes that PostHog traffic appears finished):

1. Wait until at least **48 hours after the end of your cutoff UTC day** (so that day is on or before `eligible_through(now)`).
2. Run a final incremental import: `hapsu import posthog --name <instance> --yes --wait`.
3. Run remote count verification across your retention window (executes inside `hapsu-jobs` using stored credentials; no local PostHog or Basin SQL token required):
   ```bash
   hapsu import posthog --name "<hapsu-instance-name>" --verify --wait
   ```
   Confirm human output reports `Verify (posthog-hogql) [<from>..<to>]: PASS` (or `"ok": true` in `--json` mode).
4. Confirm in `hapsu tool call get_status '{}' --pretty` that `events` and `identity_edges` span your full history through live traffic.
5. Delete the temporary `POSTHOG_API_KEY` secret from `<instance>-jobs` **and** revoke the Personal API Key in PostHog (deleting the Cloudflare Worker secret does not revoke the key at PostHog):
   ```bash
   hapsu import posthog --name "<hapsu-instance-name>" --cleanup-secret
   ```
   Then revoke the key in PostHog under **Settings → Personal API Keys**, and archive or decommission your PostHog project.

---

## 3. Why You Must NOT Send to Both PostHog and Hapsu at the Same Time

> [!WARNING]
> Do **not** initialize two PostHog SDK instances in the same app (one pointing at PostHog, one pointing at Hapsu) during cutover.

- Each SDK instance generates its own **distinct `uuid`** (`event_id`) for the same user action.
- Hapsu deduplicates at query time using `COUNT(DISTINCT event_id)` / `(project_id, event_id)` (see [Agent & Analyst SQL Guide](./sql-guide.md)). Two copies with different `event_id`s **cannot be collapsed** and will double-count every action, funnel step, and revenue event during the dual-send window.
- Sending each app release to **one** destination at a time (old releases → PostHog → imported with PostHog's original `uuid`; new releases → Hapsu) keeps every user action under a single `event_id`.
- Unchanged chunks are skipped by `hapsu-jobs`'s durable import ledger so an unchanged re-run adds 0 rows. When a day is re-exported with changes (late-arriving rows, or PostHog returning another copy of a repeated `uuid` with a different `created_at`), its changed chunks load again, but the load drops every row whose `event_id` the project already stores on that day, so only new event IDs are appended ([#310](https://github.com/kmsbernard/hapsu/issues/310)). The first stored copy of an event is kept; a later copy is never stored beside it on the same day, even when its content differs. A repeat import of an explicit window can leave a second row of an event when PostHog returns a copy of the same `uuid` with a different receive day: in the rehearsal that was 157 of 883,988 events (0.018%). Counting distinct `event_id`s once across the full window counts each copied event once; daily distinct counts include it on both receive days. Live at-least-once ingest can still store a repeat, so queries keep following `COUNT(DISTINCT event_id)`.
- Limits: the check is per receive day, so an event whose receive day differs between two exports is stored once on each day. `--verify` does not catch that case, because each day holds the ID only once. Imports from prereleases before this fix may already hold same-day copies; they are not removed, and `--verify` reports those days (see below).

---

## 4. Credentials, Permissions & Safety Rules

All tokens are read from environment variables or hidden TTY prompts — never passed as CLI flags and never written into Workflow params, manifests, logs, or JSON reports.

| Mode | Required Cloudflare Token Permissions (`CLOUDFLARE_API_TOKEN`) | Other Credentials |
|---|---|---|
| Initial backfill (`hapsu import posthog`) | **Account > Workers Scripts > Edit** | `POSTHOG_API_KEY` once (scopes: `batch_export:read`, `batch_export:write`, `query:read`; stored on `<instance>-jobs` after confirm) |
| Weekly incremental (`hapsu import posthog`) | **Account > Workers Scripts > Edit** | **None** (reuses saved profile, watermark, and stored `POSTHOG_API_KEY`) |
| Watch / re-attach (`--attach [id]`) | **Account > Workers Scripts > Read** | **None** |
| Verify (`--verify`) | **Account > Workers Scripts > Edit** | **None** (runs inside `hapsu-jobs` using stored `POSTHOG_API_KEY` + `HAPSU_CATALOG_TOKEN`) |
| Cancel (`--cancel [id]`) | **Account > Workers Scripts > Edit** | **None** |
| Cleanup secret (`--cleanup-secret`) | **Account > Workers Scripts > Edit** | **None** |
| Dry run (`--dry-run`) | **Account > Workers Scripts > Read** | **None** |

- `POSTHOG_API_KEY` is injected by `ImportContainer` **only** into `node-stage` `exec()` calls (never into TTL, GDPR, or PyIceberg jobs) and is never forwarded on cross-origin presigned download redirects.
- Updating or deleting `POSTHOG_API_KEY` deploys a new Worker version immediately, so the CLI refuses while any `hapsu-jobs` Workflow (TTL, GDPR, or import) is non-terminal (auto-polling until idle in interactive mode). Similarly, `hapsu upgrade` refuses to deploy `jobs` while an `ImportWorkflow` is active.

### Closed Partitions Only

`hapsu import posthog` and `hapsu-jobs` enforce the exact closed retention window:

```text
today(UTC) - retention_days  <=  day(__ingest_ts)  <=  eligible_through(now)
```

where `eligible_through(now) = (now - 48 hours).date() - 1 day` (`today(UTC) - 3 days`).

- Days older than `today(UTC) - retention_days` (365 days by default) are refused because the weekly TTL job would immediately drop them.
- Days after `eligible_through(now)` are refused because Basin Pipelines may still be committing live files to those partitions. They wait for the next import run.
- `--from` and `--to` outside this window are rejected immediately (exit code `2`).

### Matching Your Live Privacy Settings

`hapsu import posthog` automatically reads `PRIVACY_COLLECT_IP`, `PRIVACY_COLLECT_USER_AGENT`, and `PRIVACY_STRIP_URL_QUERY` from `<instance>-ingest` before starting. In non-interactive mode, if `<instance>-ingest` settings cannot be read (or contain an invalid value), the CLI always fails closed instead of silently applying defaults. Explicit overrides remain available when needed:

- `PRIVACY_COLLECT_IP=true` → `--collect-ip`
- `PRIVACY_COLLECT_USER_AGENT=false` → `--no-user-agent`
- `PRIVACY_STRIP_URL_QUERY=true` → `--strip-query-string`

---

## 5. How Imported Rows Compare to Live Rows

Imported rows are written directly as ZSTD Parquet with the tables' Iceberg field IDs and column statistics (bypassing `hapsu-ingest` and Pipelines so write-key quotas do not apply and no Pipelines sink bytes are billed).

<details>
<summary>Timestamp rules, stripped server keys &amp; known irreducible differences (live vs imported)</summary>

- **Timestamps:** `received_at` is PostHog's `created_at` when valid in `[2000, 2200)`, else PostHog's `timestamp` (rows where neither is valid are dropped and counted under `Rejected` as `posthog.import_timestamp_missing` / `posthog.import_timestamp_invalid`; wall-clock `now` is never substituted). `original_at = timestamp`, `sent_at = NULL`, and `occurred_at` is bounded to `[received_at - 30 days, received_at + 5 minutes]` (`client`, `reset_past`, or `reset_future`). `__ingest_ts = received_at` on both `events` and `identity_edges`, preserving standard `occurred_at` ↔ `__ingest_ts` query pruning bounds and TTL age.
- **Server-added keys stripped:** `$ip` is read into `context.ip` only on client SDK events when IP collection is enabled and is then always dropped. PostHog server-enrichment keys (`$sent_at`, `$geoip_*` except `$geoip_disable`, `$initial_geoip_*`, `$plugins_*`, `$plugin_time_*`, `$transformations_*`, `$group_0..4`, `$os` when duplicating `$os_name` on non-server events, and server-lifted `$set`/`$set_once` keys) are removed so imported `properties` and `traits` match live rows.
- **Geo:** Client SDK events populate `country_code` and `context.hapsu.geo` from `$geoip_country_code`, `$geoip_subdivision_1_name`, and `$geoip_city_name`; server SDK events stay `NULL` just like live ingest.

### Known Irreducible Differences (Live vs Imported)

Three shapes cannot be reconstructed unambiguously from a stored PostHog row:

1. **`$autocapture` elements:** PostHog deletes `properties.$elements` during ingestion and stores `elements_chain`; v0 import ignores `elements_chain` rather than reconstructing `$elements`.
2. **Server-SDK `$ip`:** A stored `properties.$ip` on a server or unknown-`$lib` event cannot distinguish a forwarded user IP from the server's datacenter IP, so server rows never populate `context.ip` even with `--collect-ip`.
3. **`posthog-js` landing-page `$set_once.$initial_*`:** When a browser SDK sends `$set_once.$initial_*` with a value identical to the event's own property (for example `$initial_current_url === $current_url`), it cannot be distinguished from PostHog's server-side `personInitialAndUTMProperties` lift and is stripped.

</details>

---

## 6. GDPR Deletions During Migration (Delete in PostHog First!)

> [!IMPORTANT]
> Deleting a user in Hapsu (`hapsu queue-delete-user`) does **not** delete that user from PostHog.

- `ImportWorkflow` acquires the same shared lease (`hapsu-jobs/gdpr/lease.json`, `kind="import"`) used by the weekly GDPR job, so an import and a GDPR rewrite never run simultaneously.
- Ephemeral staging chunks under `import/staging/` are deleted automatically after each batch loads and on rollback/failure — no local export copies remain on disk.
- Once imported, rows carry the exact same `project_id`, `user_id`, `distinct_id`, and `identity_edges` structure as live rows, so subsequent weekly GDPR runs delete imported history cleanly.
- **Operator responsibility:** If a user requests erasure while you are still migrating:
  1. **Delete that user in PostHog first** and wait for PostHog's deletion to complete (otherwise a later incremental import could re-import that user's events).
  2. Queue the deletion in Hapsu (`hapsu queue-delete-user add <user-id> --project <id>`; see [Privacy, Security & GDPR](./privacy-security-gdpr.md#5-gdpr-user-deletion-runbook)).

---

## 7. Verification, Recovery & Troubleshooting

### Verifying Counts (`--verify`)

`hapsu import posthog --name <instance> --verify` runs a short `ImportWorkflow` (`action: "verify"`) inside `hapsu-jobs` that compares per-day, per-event-name counts in PostHog (sliced UTC HogQL queries) against `COUNT(DISTINCT event_id)` in Hapsu via Basin SQL, using the per-day baseline files written under `import/verify/<scope>/` during remote staging:

- **Pass:** Human output prints `Verify (posthog-hogql) [<from>..<to>]: PASS` (JSON output has `"ok": true`, full report written to `import/reports/<run-id>-verify.json`). Every `(day, event_name)` in Hapsu meets or exceeds the exported distinct count (`missing_in_hapsu = 0`), every difference from PostHog is accounted for by counted discards/rejections or by PostHog's own File Download Batch Export omissions (`<= 2%`), neither PostHog nor Basin SQL hit a row truncation limit, and no day stores an imported `event_id` more than once (imported rows only, `__ingest_ts = received_at`; live rows may repeat under at-least-once delivery).
- **PostHog export omissions (`exportOmissions`):** On historical windows older than PostHog's recent-events window (~3 days), PostHog's `file_download_batch_exports` (`model: "events"`) enforces a server-side 7-day client-`timestamp` lookback cutoff and deduplicates cross-day retried UUIDs. Mobile events delivered > 7 days offline (~0.3% in typical mobile workloads) are omitted by PostHog's export itself even though HogQL still counts them. `--verify` reports the exact omission count and percentage transparently without failing as long as Hapsu lost 0 exported rows (`missing_in_hapsu = 0`) and the omission share stays `<= 2%`; larger gaps still fail hard.
- **Surpluses (`surpluses`):** If Hapsu has *more* events than the import for a day (for example, live traffic or an earlier import already wrote to that closed day), `--verify` reports them as surpluses without failing.
- **Mismatches (`missing_in_hapsu` / `source_export_mismatch`):** Exits with status `1` and prints a table of `(day, event_name)` differences. Re-run that date range with explicit `--from`/`--to` (and a larger `--export-lookback-days` if `source_export_mismatch`), then re-run `--verify`.

### Monitoring, Detaching, Cancelling & Resuming

- **Check status:** `hapsu status --name <instance>` shows an `import` row with live batch progress while running (e.g. `running · Batch 10/73 · loading 2026-01-18`) or the watermark day when complete, plus a reminder if temporary `POSTHOG_API_KEY` is still stored on `<instance>-jobs`.
- **Re-attach anytime:** `hapsu import posthog --name <instance> --attach` (no ID needed — attaches to the active or most recent run). Press `Enter` to refresh now, `d` or `Ctrl+C` to detach cleanly (exit `0`), or `m` to open the action menu (refresh / detach / cancel).
- **Cancel cleanly:** `hapsu import posthog --name <instance> --cancel` terminates the active Workflow with `rollback: true`, releasing locks/leases and cleaning up `import/staging/`.
- **Resuming after an error (e.g. rotated PostHog key or transient failure):** Fix the cause (for example `hapsu import posthog --name <instance> --update-posthog-key`) and simply re-run `hapsu import posthog --name <instance>`. Because the watermark advances after each completed batch and the durable R2 import ledger skips already-committed chunks, resuming continues right where the previous run stopped.
- **Outdated `hapsu-jobs` Worker:** If your instance predates remote import support, the CLI detects this before writing any secret and tells you to run `hapsu upgrade --name <instance> --only jobs`.
- **Very high-volume projects:** Default batch size is `--batch-days 5` (one 7-day PostHog export per batch on `standard-2`). For projects with >5M events/week, pass `--batch-days 1` or `--batch-days 2` (if 365 days at `--batch-days 1` exceeds the Workflow step budget, split into two ranges with `--from`/`--to`).
