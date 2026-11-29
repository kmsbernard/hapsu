# hapsu-cleanup container

PyIceberg jobs that the `hapsu-cleanup` Worker runs in a Cloudflare Container (brief 6.4):
the weekly TTL (`ttl`) and the weekly GDPR batch delete (`gdpr`). Both share `config`,
`catalog`, `retry` and `report`. Wiring into Cron, Workflows and Containers is C3.

```bash
cd apps/cleanup/container
uv run --frozen pytest                      # local tests, no Cloudflare account (~8 s)
uv run --frozen hapsu-cleanup ttl --help
uv run --frozen hapsu-cleanup gdpr --help
pnpm --filter @hapsu/cleanup test:container # same tests from the repo root
```

The Python tests are not part of `pnpm --filter @hapsu/cleanup test` (CI has no `uv`).

## TTL

`hapsu-cleanup ttl [--dry-run] [--as-of YYYY-MM-DD] [--retention-days N] [--table NAME]`

- **Rule.** `cutoff_day = as_of - retention_days` (as_of defaults to today in UTC). A
  partition is dropped when its `day(__ingest_ts)` is strictly before `cutoff_day`; the
  partition on `cutoff_day` is kept. With 365 days and as_of 2026-11-29, 2025-11-28 goes
  and 2025-11-29 stays. Since `retention_days >= 1`, only closed partitions are touched.
- **Metadata only.** The job first plans from partition values (what the dry run reports),
  then commits with PyIceberg's public predicate delete (`__ingest_ts < cutoff 00:00 UTC`),
  which picks whole files from column statistics. It refuses before committing if
  PyIceberg says a rewrite would be needed (`Table.delete` would silently rewrite instead).
  After the commit: operation must be `delete`, `added-*` must be 0, and `deleted-records`
  must equal the plan; file count and size differences are reported as
  `differences_from_plan`. The snapshot carries `hapsu.cleanup.job=ttl` and
  `hapsu.cleanup.ttl-cutoff-day`.
- **Fails loudly, commits nothing,** when a file's `__ingest_ts` bounds cross the cutoff
  (not partition-aligned), a file is not under a `day(__ingest_ts)` spec, a delete file
  sits in a partition that would be dropped (v0 tables are copy-on-write), or an expired
  file lacks the `__ingest_ts` upper bound or null count that proves it fully expired.
- **Concurrency.** Pipelines appends to today's partition are not conflicts. A lost race or
  an invalidated plan (compaction rewrote a planned file) reloads, replans and retries, up
  to `HAPSU_COMMIT_MAX_ATTEMPTS` with doubling backoff.
- **Idempotent.** A second run finds nothing older than the cutoff and reports `noop`. A
  table that does not exist yet reports `missing` (not a failure); a missing namespace fails.

Output is one JSON object on stdout: per table `status` (`dropped`, `would_drop`, `noop`,
`missing`, `error`), the partitions with files, bytes and rows, attempts, conflicts, and
the committed snapshot summary. Exit 0 ok, 1 failed, 2 configuration error. The token,
catalog URI, warehouse and account ID are replaced before printing.

## GDPR batch delete

`hapsu-cleanup gdpr <action>` deletes every queued user from `events` and `identity_edges`
in one weekly copy-on-write batch (brief 6.4 "[주간 일괄 배치] GDPR 유저 삭제").

### Queue format v1 (contract for `queue-delete-user`, C4)

One JSON object, UTF-8:

```json
{
  "format": "hapsu-gdpr-queue",
  "version": 1,
  "requests": [
    {"request_id": "req_01J...", "project_id": "app-prod", "user_id": "12345",
     "requested_at": "2026-11-29T10:00:00Z"}
  ]
}
```

| Field | Rule |
|---|---|
| `request_id` | non-empty, at most 128 characters, unique in the file and never reused (a ULID or UUID). The job treats an ID it has seen in any batch as done. |
| `project_id` | the `project_id` the user's events carry. Deletion is scoped to this project. |
| `user_id` | the account ID as stored in `events.user_id` / `distinct_id` and `identity_edges.to_id`, at most 200 characters, no surrounding whitespace. |
| `requested_at` | ISO 8601 with a UTC offset (`Z` or `+00:00`). Informational (GDPR 30-day clock). |

The job refuses the whole file, claiming nothing, if `format` or `version` differ, a field
is missing or malformed, a `request_id` repeats, or any unknown field appears (top level or
per request): a field it does not understand might be meant to narrow or widen a deletion.
A newer writer must bump `version`.

### R2 layout

Under `hapsu-cleanup/gdpr/` in the data bucket (`HAPSU_GDPR_STORE` overrides; `file:///dir`
uses the same layout on disk):

| Key | Written by | Content |
|---|---|---|
| `queue.json` | `queue-delete-user` and the job | pending requests (format above) |
| `index.json` | the job | the open batch, and every batch's request IDs, status, carry-over flag |
| `batches/<batch_id>/state.json` | the job | plan, resolved identifiers, unit progress |
| `batches/<batch_id>/report.json` | the job | final report, no identifiers in clear |

Every write to `queue.json` is a conditional PUT (R2's documented compare-and-swap,
[conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/);
R2 is strongly consistent, so a read right after a write sees it), and the job and
`queue-delete-user` never overwrite each other: create with `If-None-Match: *`; update by
reading the object and its ETag, appending, and writing with `If-Match`; on HTTP 412
(`PreconditionFailed`) read again and retry. `queue-delete-user` should refuse a
`request_id` already present.

**ETag rule (S3 API).** R2 compares `If-Match` strongly, and a weak ETag never matches.
Read `queue.json` with `Accept-Encoding: identity` (and sign that header). The response
then carries the strong ETag, the object's MD5 in hex inside double quotes, for example
`ETag: "b94e40fe78191bc5eebfd647f7702012"`, which is also what the PUT response returns.
Send that value back unchanged, quotes included: `If-Match: "b94e40fe78191bc5eebfd647f7702012"`.
If the read sends `Accept-Encoding: gzip`, which is the default in Python `requests` and in
Node `fetch`, R2 returns the body gzip-encoded and both GET and HEAD carry a weak
`ETag: W/"<md5>"`. Sending that value, or a mangled `"W/"<md5>"`, always fails with 412.
Observed live on 2026-11-29 (GET and HEAD, 218-byte and 8 KB objects). The weak form under
compression is not in the R2 docs. This job refuses a weak ETag instead of converting it.

Claiming (`plan`): read `queue.json`, drop request IDs already in `index.json`, record the
new batch in `index.json` (conditional), then write its `state.json` (create-only), then
remove the claimed IDs from `queue.json` (conditional, re-read on 412, so requests
appended in between stay). A `state.json` therefore never exists without `index.json`
referencing it. A crash between the index and the state write leaves an index entry with no
state and the requests still queued; the next `plan` drops that entry (once it is older
than 15 minutes, so a plan still running is not disturbed; younger, `plan` refuses) and
claims the requests again. Requests leave the queue only after their batch's state exists,
and a request listed in `index.json` is never claimed again. Only one batch is open at a
time; `plan` returns the open batch until it is finalized. `plan --queue-file PATH` reads a
local file in the same format instead and does not modify it.

The R2 store uses the S3 API (`https://<account>.r2.cloudflarestorage.com`, SigV4). Its
credentials are `HAPSU_R2_ACCESS_KEY_ID` / `HAPSU_R2_SECRET_ACCESS_KEY`, or, by default,
derived from the catalog token (R2's rule: key ID = token ID from `/user/tokens/verify`,
secret = SHA-256 of the token).

### Units

Each action is one idempotent unit, with all progress in `state.json`, so the Worker can run
each as its own durable Workflows step and a killed container loses at most the unit it was
running. Every action prints one JSON object (exit 0 ok, 1 failed, 2 configuration).

| Action | Input | Output (besides `ok`, `batch_id`) | Re-run |
|---|---|---|---|
| `plan [--queue-file F] [--now T]` | queue | `status` (`planned`, `resumed`, `empty`), `units` still to run (`<table>/<YYYY-MM-DD>`), `tables`, counts | returns the open batch (`resumed`) or `empty` |
| `pause --batch B` | | `compaction` per table: `before`, `paused` | re-disables; keeps the first `before` |
| `rewrite --batch B --unit U` | one closed partition | `status` (`prepared`, `skipped` = no match, `noop`), rows, bytes | `noop` while the partition still holds the files it read; otherwise rewrites again |
| `commit --batch B --table T` | all units of T rewritten | `status` (`committed`, `nothing_to_delete`, `noop`), `snapshot_id`, `commit_ms`, `attempts`, `snap_changed` | `noop` once the batch's snapshot is in the table |
| `finalize --batch B` | all units committed | `report` (below) | `noop`, returns the stored report |
| `abort --batch B` | | `orphans_removed`, `compaction` | always safe; the batch stays open and the next `plan` resumes it |
| `run [--queue-file F] [--now T]` | | all of the above in one process | |

Order: `plan` → `pause` → every `rewrite` (any order, in parallel only across tables) →
`commit events` → `commit identity_edges` → `finalize`. On any failure call `abort`
(`run` does, also on SIGTERM/SIGINT). `rewrite` and `commit` refuse unless the batch is
paused. `commit identity_edges` refuses before `events` is committed, so the edges that
justified a deletion outlive it. If `commit` reports that a partition changed since it was
rewritten (`StalePrepare`), run `rewrite` for the listed units and `commit` again.

### Which rows are deleted

Per request (project `P`, user `U`), with the identifiers resolved once at `plan` from all
of `identity_edges` (every partition, open or closed):

```sql
-- anonymous IDs the target solely and first owns (brief 6.3 standard interpretation)
sole(P, U) = SELECT from_id FROM identity_edges
             WHERE project_id = P AND to_id = U AND edge_type IN ('identify', 'observed')
               AND from_id NOT IN (SELECT to_id FROM identity_edges WHERE project_id = P)  -- cycle defence
               AND NOT EXISTS (SELECT 1 FROM identity_edges e2                          -- no other owner,
                               WHERE e2.project_id = P AND e2.from_id = from_id        -- any edge type
                                 AND e2.to_id <> U)
conflicts(P, U) = same candidates, but linked to someone else as well

DELETE FROM events WHERE project_id = P AND (
     distinct_id = U OR user_id = U
  OR (distinct_id IN sole(P, U) AND user_id IS NULL))

DELETE FROM identity_edges WHERE project_id = P AND (from_id = U OR to_id = U)
  AND NOT (to_id = U AND from_id IN conflicts(P, U) AND from_id NOT IN <targets of P>)
UPDATE identity_edges SET to_id = <tombstone>, event_id = <tombstone>
  WHERE project_id = P AND to_id = U AND from_id IN conflicts(P, U) AND from_id NOT IN <targets of P>
```

**Shared devices.** An anonymous ID linked to the target and to anyone else (by any edge,
including `alias`) is a conflict: its `user_id IS NULL` rows stay, and it is listed in the
report. Its edges to the target are not deleted but rewritten to a tombstone
`hapsu:erased:<16 hex>` (one per anonymous ID, random). The target's identifier is gone,
and the anonymous ID stays linked to a non-person placeholder, so the standard first-edge
interpretation (`ROW_NUMBER() ... ORDER BY received_at, to_id`) cannot hand it to the other
user ("미귀속 처리"). A later deletion of the other user sees the tombstone as another
owner and keeps the rows too.

**Closed partitions only.** A partition is rewritten when its `day(__ingest_ts)` ended at
least 48 hours before `plan` (plan at 2026-11-29 10:00 UTC: up to 2026-11-26). Matching
rows in newer partitions are listed in the report as `deferred` (table, day, rows), found
by scanning those partitions at `finalize`. The batch is then marked `carry_over` in
`index.json`, keeps the resolved identifiers of those users only, and they are planned
again (with the stored resolution, re-checked against current edges) by the first `plan`
after one of those partitions has closed, also when the queue is empty. That happens once
per user; see "Identifiers at rest". Rows ingested after the request are the app's
responsibility (brief: 삭제 후 재수집 방지).

**Two-phase copy-on-write.** `rewrite` reads every live file of the partition, and for each
file with a match writes one replacement Parquet file under
`<table location>/data/hapsu-gdpr-<batch>/<day>/NNNNN.parquet` without the deleted rows
(and with tombstones). Nothing is committed. `commit` reloads the table, checks every
rewritten partition still holds exactly the files that were read, and makes one atomic
`overwrite` snapshot (PyIceberg public API: `update_snapshot().overwrite()`,
`delete_data_file`, `append_data_file`) tagged `hapsu.cleanup.job=gdpr` and
`hapsu.cleanup.gdpr-batch=<batch>`. Concurrency validation is scoped to the rewritten
partitions, so Pipelines appends to today's partition never conflict; a lost race is
retried by PyIceberg and then by `HAPSU_COMMIT_MAX_ATTEMPTS`. When a commit does not land,
the replacement files are deleted at once; files the table references are never deleted.
After a commit the snapshot summary must show `deleted-records` and `added-records` equal
to the plan.

### Compaction

`pause` reads each table's setting and saves it in `state.json` *before* disabling, then
disables and waits until the table no longer reports a compaction run in progress
(`HAPSU_COMPACTION_WAIT_SECONDS`). `finalize` and `abort` put back the saved setting (a
table that was disabled stays disabled), read it back, and record `after` and `restored`;
both are idempotent. The API is the one `wrangler basin catalog compaction` uses:

```
GET  https://api.cloudflare.com/client/v4/accounts/<account>/basin-catalog/<bucket>/namespaces/<ns>/tables/<table>/maintenance-configs
POST same URL  {"compaction": {"state": "disabled"}}  |  {"compaction": {"state": "enabled", "target_size_mb": "128"}}
```

Token permission: Workers R2 Data Catalog Write (GET alone also accepts Read). wrangler
4.169 calls the deprecated `r2-catalog/...` path; both were verified against the live API.
Without a maintenance API (`HAPSU_CATALOG_TYPE=sql`) `pause` refuses.

### Report and identifiers

`finalize` prints and stores: per table `rows_deleted`, `rows_tombstoned`, `files_rewritten`,
`files_removed`, `bytes_read`, `bytes_rewritten`, per-partition rows and bytes, and the
commit (`snapshot_id`, `commit_ms`, `attempts`, `snap_changed` = the table head moved
between phase 1 and phase 2); per request the counts of anonymous IDs deleted, the
conflict tombstones, and linked user IDs skipped by the cycle defence; `deferred`,
`carry_over`, `reingested_after_deletion`, `compaction` before/after, `duration_ms` (sum of unit times), and
`peak_memory_mb` (largest process peak of any unit).

Output never contains user or anonymous IDs: requests appear by `request_id`, conflicts by
their tombstone (an operator can find the anonymous ID in `identity_edges` by it), and the
CLI additionally replaces every identifier of the batch (6 characters or longer) with
`<id>` as a safety net.

**Identifiers at rest under the job's prefix.** The deleted user's ID, and the anonymous IDs
resolved for them, exist only in these places and only for this long:

| Where | Until |
|---|---|
| `queue.json` | the request is claimed (`plan`, after the batch's `state.json` exists; `finalize` removes any claimed request still there) |
| `batches/<id>/state.json` of an open batch | `finalize` of that batch. An aborted or failed batch stays open and keeps them until a later run finalizes it. |
| `batches/<id>/state.json` of a batch with carry-over | the first `plan` after one of its deferred partitions has closed, which is the next weekly run (a deferred partition is at most 2 days newer than the 48-hour line). That plan copies them into the new batch and scrubs the old state; the new batch scrubs at its own `finalize`. Only users with rows in open partitions are kept. |

A carried user is never carried a second time: rows of theirs found in open partitions by
the carry batch arrived after the deletion. They are reported as `reingested_after_deletion`
(stopping them is the app's job, brief "삭제 후 재수집 방지"), and the identifiers are scrubbed
anyway. So a user's identifiers leave the prefix at the latest at the `finalize` of the
second weekly run after the request. `report.json`, `index.json` and the unit records never
hold identifiers. Scrubbing overwrites `state.json`, keeping request IDs, counts and
tombstones (this assumes the bucket keeps no earlier copies of an overwritten object; I
did not re-check R2 versioning or lock rules for this). The job does not
touch the Iceberg tables' own old files and snapshots, which keep the deleted rows until
snapshot expiration (`1d`, brief 6.4).

## Environment

| Variable | Default | |
|---|---|---|
| `HAPSU_CATALOG_URI` | required | `https://catalog.cloudflarestorage.com/<account>/<bucket>` |
| `HAPSU_CATALOG_WAREHOUSE` | required | `<account>_<bucket>` |
| `HAPSU_CATALOG_TOKEN` | required for `rest` | Cloudflare API token with R2 Admin read/write |
| `HAPSU_CATALOG_TYPE` | `rest` | `sql` is for local tests only (needs dev dependencies) |
| `HAPSU_NAMESPACE` | `hapsu` | |
| `HAPSU_TABLES` | `events,identity_edges` | |
| `HAPSU_TTL_RETENTION_DAYS` | `365` | at least 1 |
| `HAPSU_COMMIT_MAX_ATTEMPTS` | `5` | |
| `HAPSU_COMMIT_RETRY_BACKOFF_SECONDS` | `2.0` | doubles after each conflict |
| `HAPSU_GDPR_STORE` | `r2://<catalog bucket>/hapsu-cleanup/gdpr/` | or `file:///dir`; required for `sql` |
| `HAPSU_R2_ACCESS_KEY_ID`, `HAPSU_R2_SECRET_ACCESS_KEY` | derived from the token | both or neither |
| `HAPSU_MAINTENANCE_TOKEN` | `HAPSU_CATALOG_TOKEN` | needs Workers R2 Data Catalog Write |
| `HAPSU_COMPACTION_WAIT_SECONDS` | `900` | wait for a running compaction after disabling |
| `HAPSU_COMPACTION_POLL_SECONDS` | `15` | |

## Image

```bash
docker build --platform linux/amd64 -t hapsu-cleanup apps/cleanup/container
docker run --rm hapsu-cleanup --help
docker run --rm hapsu-cleanup gdpr --help
```

## Live check

Against a disposable stack only (creates and always deletes `hapsu-c1-*` / `hapsu-c2-*`
resources):

```bash
uv run --env-file .env --script poc/lib/provision/provision.py run --task c1 --http-ingest -- \
  uv run --project apps/cleanup/container --frozen python apps/cleanup/container/live/verify_ttl.py
uv run --env-file .env --script poc/lib/provision/provision.py run --task c2 --http-ingest -- \
  uv run --project apps/cleanup/container --frozen python apps/cleanup/container/live/verify_gdpr.py
```

`verify_gdpr.py` seeds the test dataset into closed and open partitions while Pipelines
keeps committing, queues one request in R2, runs every unit as a subprocess with phase 1
held open for 170 s, checks rows and the compaction setting on the service, re-runs for a
no-op, then rewrites and aborts a second batch to check the failure path.
