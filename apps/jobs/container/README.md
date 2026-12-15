# hapsu-jobs container

PyIceberg jobs that the `hapsu-jobs` Worker runs in a Cloudflare Container (brief 6.4):
the weekly TTL (`ttl`), weekly GDPR batch delete (`gdpr`), and PostHog and Mixpanel history import (`import`). All share `config`,
`catalog`, `retry`, and `report`, and are wired into Cloudflare Cron, Workflows, and Containers by `apps/jobs/`.

```bash
cd apps/jobs/container
uv run --frozen pytest                      # local tests, no Cloudflare account (~8 s)
uv run --frozen hapsu-jobs ttl --help
uv run --frozen hapsu-jobs gdpr --help
pnpm --filter @hapsu/jobs test:container    # same tests from the repo root
```

The Python tests are run separately from `pnpm --filter @hapsu/jobs test` via `pnpm --filter @hapsu/jobs test:container` (which also runs in `.github/workflows/ci.yml` via `uv`).

## TTL

`hapsu-jobs ttl [--dry-run] [--as-of YYYY-MM-DD] [--retention-days N] [--table NAME]`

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
  `differences_from_plan`. The snapshot carries `hapsu.jobs.job=ttl` and
  `hapsu.jobs.ttl-cutoff-day`.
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

`hapsu-jobs gdpr <action>` deletes every queued user from `events` and `identity_edges`
in one weekly copy-on-write batch (brief 6.4 "[Weekly Batch] GDPR User Deletion").

### Implementation map

`hapsu_jobs.gdpr` remains the import facade for the CLI, tests and live/PoC
harnesses. It explicitly re-exports the existing helpers and owns the lifecycle
(`plan`, `rewrite`, `commit`, `finalize`, `abort`, `release`, `run`).

| Module | Responsibility |
|---|---|
| `gdpr_state.py` | Errors, context, lease fencing, `Batch` views, R2 persistence, queue recovery and identifier scrubbing |
| `gdpr_iceberg.py` | Partition/manifest reads, predicates, replacement files, fenced catalog commits and commit reconciliation |
| `gdpr_compaction.py` | Pause, restoration, abandoned-batch healing and compaction status |
| `gdpr_reports.py` | Shared read-only planning inputs, report construction, preview, status and estimates |
| `gdpr.py` | Lifecycle ordering, write-ahead save points, failure cleanup and public re-exports |

Dependencies flow from state to Iceberg, then compaction, then reports; the facade
imports these modules and none imports it. `Batch` accessors return the existing
state dictionaries without inserting defaults or saving them. Persisted JSON and
the placement of conditional writes are unchanged. The catalog RPC helper keeps
both outer retries and PyIceberg's internal retry telemetry together.

Tests patch helpers where they are called: scrubbing in `gdpr_state`, live-file
checks in `gdpr_iceberg`, and lifecycle calls in `gdpr`. Manifest-read counters
patch both the facade and Iceberg call sites so their original exact I/O-count
assertions still cover the full operation. Fault injection through `Hooks` is
unchanged.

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

Under `hapsu-jobs/gdpr/` in the data bucket (`HAPSU_GDPR_STORE` overrides; `file:///dir`
uses the same layout on disk):

| Key | Written by | Content |
|---|---|---|
| `queue.json` | `queue-delete-user` and the job | pending requests (format above) |
| `index.json` | the job | the open batch, and every batch's request IDs, status, carry-over flag |
| `batches/<batch_id>/state.json` | the job | plan, resolved identifiers, unit progress |
| `batches/<batch_id>/report.json` | the job | final report, no identifiers in clear |
| `lease.json` | the job | who may change anything now (see "Lease"); owner and batch IDs only |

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
state and the requests still queued; the next `plan` drops that entry and claims the
requests again. That plan holds the lease, so the plan that wrote the entry is either its
own earlier attempt or has lost the lease (its fenced writes fail). Requests leave the queue only after their batch's state exists,
and a request listed in `index.json` is never claimed again. Only one batch is open at a
time; `plan` returns the open batch until it is finalized. When resuming an open batch, `plan`
reconciles any uncommitted tables' closed-day units (`day <= eligible_through_day`, keeping
`eligible_through_day` fixed) and, while no table in the batch has committed yet, re-resolves
targets against current `identity_edges` (preserving claimed/carried targets, retaining already-claimed
fresh anonymous candidates if their supporting edge expired via TTL while still honoring new conflict
and cycle-defense evidence, keeping carried anonymous IDs sticky, and preserving prior conflict
tombstones). Unaffected prepared units stay intact; only
stale or target-invalidated uncommitted units are discarded and reset to `pending`. Once any
table in the batch has committed, targets and committed tables stay frozen so `events` and
`identity_edges` always commit under the same target resolution. `plan --queue-file PATH` reads a
local file in the same format instead and does not modify it.

The R2 store uses the S3 API (`https://<account>.r2.cloudflarestorage.com`, SigV4). Its
credentials are `HAPSU_R2_ACCESS_KEY_ID` / `HAPSU_R2_SECRET_ACCESS_KEY`, or, by default,
derived from the catalog token (R2's rule: key ID = token ID from `/user/tokens/verify`,
secret = SHA-256 of the token).

### Units

Each action is one idempotent unit, with all progress in `state.json`, so the Worker can run
each as its own durable Workflows step and a killed container loses at most the unit it was
running. Every action prints one JSON object (exit 0 ok, 1 failed, 2 configuration).
Every action that changes anything takes `--owner O` (the Workflow instance ID; default: a
one-off ID for that process) and runs under O's lease (see "Lease"); all units of one run
pass the same owner.

| Action | Lease | Output (besides `ok`, `batch_id`) | Re-run |
|---|---|---|---|
| `plan [--queue-file F] [--now T]` | takes | `status` (`planned`, `resumed`, `empty`), `units` still to run (`<table>/<YYYY-MM-DD>`), `tables`, counts, `compaction_healed`, `plan_refreshed` | returns the open batch (`resumed`) or `empty`; releases the lease when `empty` or failed |
| `plan --dry-run [--queue-file F] [--now T]` | none, writes nothing | `status` (`would_plan`, `would_resume`, `would_be_empty`), `requests_to_claim` (request IDs), counts of requests, targets, anonymous IDs and conflicts, `units`, `bytes_to_read`, `bytes_to_rewrite_at_most`, `deferred_partitions`, `refused_by_lease`, `lease` | always the same answer for the same state |
| `pause --batch B` | continues | `compaction` per table: `before`, `paused` | re-disables; keeps the first `before` |
| `rewrite --batch B --unit U` | continues | `status` (`prepared`, `skipped` = no match, `noop`), rows, bytes | `noop` while the partition still holds the files it read; otherwise rewrites again |
| `commit --batch B --table T` | continues | `status` (`committed`, `nothing_to_delete`, `noop`), `snapshot_id`, `commit_ms`, `attempts`, `snap_changed`; on StalePrepare `ok: false`, `status: "stale"`, `stale_units` | `noop` once the batch's snapshot is in the table |
| `finalize --batch B` | continues, releases | `report` (below) | `noop`, returns the stored report |
| `abort --batch B` | takes, releases | `orphans_removed`, `compaction` | always safe; the batch stays open and the next `plan` resumes it |
| `abort --batch B --rollback` | continues, releases | as `abort`, or `status: "not_owner"` (touched nothing) when another owner has the lease | |
| `restore-compaction` | takes, releases | `status` (`restored`, `noop`), `compaction` per table: `before`, `after`, `action` | `noop` |
| `release` | continues | `status` (`released`, `noop`, `not_owner`) | |
| `status [--now T]` | none, writes nothing | `open_batch` (phase, units by status), `lease`, `compaction` (now, saved, `assessment`), `queue` length, `carry_over` | |
| `run [--queue-file F] [--now T]` | takes, releases | all of the above in one process | |

Order: `plan` → `pause` → every `rewrite` (any order, one at a time) → `commit events` →
`commit identity_edges` → `finalize`. On any failure call `abort --rollback` (`run` does,
also on SIGTERM/SIGINT). `rewrite` and `commit` refuse unless the batch is paused.
`commit identity_edges` refuses before `events` is committed, so the edges that justified a
deletion outlive it. If `commit` reports `status: "stale"` (a partition changed since it was
rewritten), run `rewrite` for the units in `stale_units` and `commit` again; the `error`
text says the same for people. A unit refused by the lease prints `status`
`lease_refused` (another run holds it) or `lease_lost` (this owner's lease was taken), with
`lease` (holder, generation, age); both are terminal for that run.

### Lease

The Workflow's concurrency limit is not a lock (an instance waiting on a retry delay gives up
its slot; an operator can trigger a second instance), so the job has its own:
`lease.json`, written only with conditional PUTs (the same compare-and-swap as `queue.json`).

- **Identity.** `owner` is the Workflow instance ID (`--owner`). A retried step of the same
  instance, in a new container, continues the lease; another instance is refused at once,
  never waits. Each process also writes a random `session` and bumps `generation`, so an
  older process of the same owner (a stray attempt the retry replaced) is fenced out too.
  One unit at a time per owner.
- **Take / continue.** `plan`, an operator's `abort`, `restore-compaction` and `run` take it:
  free, released or expired, they take it (recording `previous`); live and someone else's,
  they refuse (`LeaseHeld`). Every other unit only continues the owner's own lease, in any
  state, and refuses (`LeaseLost`) once another owner has written it: a run that lost the
  lease never gets it back. Continuing units must name the batch the lease is bound to.
- **Expiry and clock skew.** Expired means: `Date - Last-Modified` of the GET (both R2's
  clock) exceeds the holder's `ttl_seconds` (`HAPSU_GDPR_LEASE_SECONDS`, default 900 s) plus
  30 s. No container's wall clock is read, so skew between containers does not matter. The
  holder trusts its lease only until `start of its last successful write + ttl - 60 s` on its
  own monotonic clock, at least 90 s before anyone may take it.
- **Renewal.** A heartbeat thread renews every ttl/3 (300 s) while a unit runs, so no unit
  length matters. Between units nobody renews: 900 s covers a step retry delay (1-2 min) and
  a fresh container start. A gap longer than that (a rollback retry hours later) loses
  nothing unless another run actually took the lease meanwhile.
- **Fence.** Right before each destructive moment the process renews (a conditional write)
  and checks the deadline: before every catalog commit request, PyIceberg's own internal
  retries included (the table's catalog is wrapped for the attempt), before every deletion
  of replacement files (with a cheap check per file), before every compaction change, and
  before plan's index, state and queue writes. A cheap local check runs before each
  replacement write. After a failed fence the process sends nothing more and deletes nothing.
- **Replacement paths carry the generation** (`.../hapsu-gdpr-<batch>/<day>/g<gen>-NNNNN.parquet`),
  so a holder that stalled in the middle of a write can never overwrite a file of the run
  that took over; a late write lands at a path that run never references (and has listed in
  `intended_paths`, so its cleanup removes it).
- **Release.** `finalize` and a successful `abort` release (state `released`, the next run
  takes it at once); `plan` releases when it finds nothing to do or fails; `release` is for
  runs that end after plan otherwise. A run that dies keeps it until it expires.

**Unknown commits.** Before every catalog RPC (including PyIceberg's internal retries),
the batch durably records `status: "commit_unknown"`, the intended snapshot ID, and that
RPC's `expected_head_snapshot_id`. A timeout, unknown response, or process death leaves
replacement files and compaction quarantined. `abort --rollback` returns `quarantined`;
it neither deletes/reuses the files nor restores compaction. `plan`, `commit`, and the
lease-aware `restore-compaction` reconcile the catalog first. A visible batch snapshot
marks the units committed. Otherwise only a descendant head that invalidates the old
`AssertRefSnapshotId` allows cleanup or rewriting; unavailable/expired history stays
quarantined. This can delay recovery until catalog evidence is available.

CLI failures include `error_code`: `transient`, `commit_unknown`, `lease_busy`,
`lease_lost`, `stale_prepare`, or `terminal`. Workflows retries the first two; stale
preparations use the bounded rewrite rounds, while lease failures stop that instance.

### Self-healing compaction

When `plan` takes the lease, no other run is in progress (the lease decides, not time), so
it puts back compaction that the open batch paused and never restored: the instance was
terminated without rollback, or its abort ran out of retries. The batch's `state.json`
holds each table's setting from *before* the first pause; healing restores exactly that,
so a table that was disabled before the batch paused it stays disabled (`left_disabled`),
and a disabled table without an open batch is not the job's and is never touched. The
batch then leaves `paused` (rewrite and commit refuse until `pause` runs again) and the
resumed run pauses again. `restore-compaction` does the same on its own, for operators.
A table an operator disables *after* a batch was abandoned, while that batch stays open, is
indistinguishable from the batch's own pause and is re-enabled by the next `plan`.

**TTL during a GDPR run.** The scheduled TTL instance finishes (container stopped) before it
starts GDPR, so the two never overlap on schedule; nothing else commits to closed partitions
(Pipelines appends to today, compaction is paused and waited for). An operator-triggered
TTL does not take the lease and may commit in the middle of a GDPR run. A TTL drops a prefix
of days, so if it lands between `rewrite` and `commit` the earliest prepared partitions are
gone: `commit` reports them in `stale_units`, the rewrite finds nothing left there
(`skipped`), and the next commit lands. A dropped skipped day inside the commit's range is a
conflict the next attempt resolves. If GDPR commits first, the TTL's own retry handles it.
Nothing is lost or resurrected either way; it costs one stale round.

### Which rows are deleted

Per request (project `P`, user `U`), with the identifiers resolved once at `plan` from all
of `identity_edges` (every partition, open or closed):

```sql
-- anonymous IDs the target solely owns (brief 6.3 standard interpretation; sticky across carry-over)
sole(P, U) = SELECT e.from_id FROM identity_edges e
             WHERE e.project_id = P AND e.to_id = U AND e.edge_type IN ('identify', 'observed')
               AND e.from_id NOT IN (SELECT to_id FROM identity_edges WHERE project_id = P
                                   AND edge_type IN ('identify', 'observed'))             -- cycle defence
               AND NOT EXISTS (SELECT 1 FROM identity_edges e2                          -- no other owner,
                               WHERE e2.project_id = P AND e2.from_id = e.from_id      -- any edge type
                                 AND e2.to_id <> U)
               AND NOT EXISTS (SELECT 1 FROM identity_edges e3                          -- nor an alias from
                               WHERE e3.project_id = P AND e3.to_id = e.from_id        -- anyone else
                                 AND e3.edge_type = 'alias' AND e3.from_id <> U)
conflicts(P, U) = shared anonymous IDs linked to U and at least one other owner/tombstone,
                  or a conflict tombstone carried from an earlier batch

DELETE FROM events WHERE project_id = P AND (
     distinct_id = U OR user_id = U
  OR (distinct_id IN sole(P, U) AND user_id IS NULL))

DELETE FROM identity_edges WHERE project_id = P AND (from_id = U OR to_id = U)
  AND NOT (to_id = U AND from_id IN conflicts(P, U) AND from_id NOT IN <targets of P>)
  AND NOT (from_id = U AND to_id IN conflicts(P, U) AND to_id NOT IN <targets of P>
           AND edge_type NOT IN ('identify', 'observed'))
UPDATE identity_edges SET to_id = <tombstone>, event_id = <tombstone>
  WHERE project_id = P AND to_id = U AND from_id IN conflicts(P, U) AND from_id NOT IN <targets of P>
UPDATE identity_edges SET from_id = <tombstone>, event_id = <tombstone>
  WHERE project_id = P AND from_id = U AND to_id IN conflicts(P, U) AND to_id NOT IN <targets of P>
    AND edge_type NOT IN ('identify', 'observed')
```

**Shared devices.** An anonymous ID linked to multiple owners (any edge type, including
`alias` in either direction, or an existing tombstone) keeps its `user_id IS NULL` rows.
Erasing **any** owner of a shared anonymous ID rewrites that owner's edge to
`hapsu:erased:<16 hex>` (`to_id` and `event_id` on `anon -> U` rows; `from_id` and
`event_id` on reverse `U -> anon` `alias` rows), never silently deleting it, making
shared-device erasure order-independent (`A->B`, `B->A`, and same-batch erasures all
preserve shared `user_id IS NULL` rows and leave tombstones so a remaining owner is never
reinterpreted as sole owner).
The shared MCP/cleanup ordering is `(received_at, tombstone-first, to_id)`, where the middle
key is 0 for `hapsu:erased:` and 1 otherwise. MCP removes tombstone winners only after
ranking, leaving the anonymous ID unattributed when the first owner is erased while keeping
an earlier surviving owner's attribution when a strictly later owner is erased. Operators who
explicitly want to erase a shared anonymous ID's `user_id IS NULL` rows and tombstones can
queue the anonymous ID itself as a deletion target.

**Closed partitions only.** A partition is rewritten when its `day(__ingest_ts)` ended at
least 48 hours before `plan` (plan at 2026-11-29 10:00 UTC: up to 2026-11-26). Matching
rows in newer partitions are listed in the report as `deferred` (table, day, rows), found
by scanning those partitions at `finalize`. The batch is then marked `carry_over` in
`index.json`, keeps the resolved identifiers of those users only, and they are planned
again (keeping carried `anonymous_ids` and `conflicts` sticky even if another account links
a carried anonymous ID before the open partition closes) by the first `plan`
after one of those partitions has closed, also when the queue is empty. That happens once
per user; see "Identifiers at rest". Rows ingested after the request are the app's
responsibility (brief: "Preventing re-ingestion after deletion").

**Two-phase copy-on-write.** `rewrite` reads every live file of the partition, and for each
file with a match writes one replacement Parquet file under
`<table location>/data/hapsu-gdpr-<batch>/<day>/NNNNN.parquet` without the deleted rows
(and with tombstones). Nothing is committed. `commit` reloads the table, checks every
rewritten partition still holds exactly the files that were read, and makes one atomic
`overwrite` snapshot (PyIceberg public API: `update_snapshot().overwrite()`,
`delete_data_file`, `append_data_file`) tagged `hapsu.jobs.job=gdpr` and
`hapsu.jobs.gdpr-batch=<batch>`. Concurrency validation is scoped to the rewritten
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
commit (`snapshot_id`, `commit_ms`, `attempts`, `catalog_commit_attempts`, `internal_retries`,
`internal_conflicts`, `catalog_commit_ms` per RPC, `snap_changed` = the table head moved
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
| `batches/<id>/state.json` of an open batch | `finalize` of that batch (including `carried_targets` on a carry-over batch). An aborted or failed batch stays open and keeps them until a later run finalizes it. |
| `batches/<id>/state.json` of a batch with carry-over | the first `plan` after one of its deferred partitions has closed, which is the next weekly run (a deferred partition is at most 2 days newer than the 48-hour line). That plan copies them into the new batch and scrubs the old state; the new batch scrubs at its own `finalize`. Only users with rows in open partitions are kept. |

A carried user is never carried a second time: rows of theirs found in open partitions by
the carry batch arrived after the deletion. They are reported as `reingested_after_deletion`
(stopping them is the app's job, brief "Preventing re-ingestion after deletion"), and the identifiers are scrubbed
anyway. So a user's identifiers leave the prefix at the latest at the `finalize` of the
second weekly run after the request. `report.json`, `index.json` and the unit records never
hold identifiers. Scrubbing overwrites `state.json`, keeping request IDs, counts and
tombstones (this assumes the bucket keeps no earlier copies of an overwritten object; I
did not re-check R2 versioning or lock rules for this). The job does not
touch the Iceberg tables' own old files and snapshots, which keep the deleted rows until
snapshot expiration (`1d`, brief 6.4).

Finalization persists `phase: "cleanup_pending"` and keeps `index.open_batch` until queue
removal and identifier scrubbing succeed. A later plan finishes interrupted cleanup before
closing the batch. Carry-over's durable `carried_from` list similarly makes prior-batch
scrubbing resumable. Live queue claims publish a provisional `claiming` index entry before
re-reading the queue; requests cancelled before that publication never enter resolution.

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
| `HAPSU_GDPR_STORE` | `r2://<catalog bucket>/hapsu-jobs/gdpr/` | or `file:///dir`; required for `sql` |
| `HAPSU_IMPORT_STORE` | `r2://<catalog bucket>/import/` | or `file:///dir`; required for `sql` (`import` job) |
| `HAPSU_R2_ACCESS_KEY_ID`, `HAPSU_R2_SECRET_ACCESS_KEY` | derived from the token | both or neither |
| `HAPSU_MAINTENANCE_TOKEN` | `HAPSU_CATALOG_TOKEN` | needs Workers R2 Data Catalog Write |
| `HAPSU_JOB_TIME_LEFT_MS` | set by `JobsContainer` | what is left of the step attempt when the job starts; the Node stager's `fetch-profiles` ends its last request 60 s before it (#292) |
| `HAPSU_COMPACTION_WAIT_SECONDS` | `900` | wait for a running compaction after disabling |
| `HAPSU_COMPACTION_POLL_SECONDS` | `15` | |
| `HAPSU_GDPR_LEASE_SECONDS` | `900` | lease duration, at least 180; renewed every third of it |

The bundled Node stager (`stage.mjs`) also reads the credential of the source it imports from:
`POSTHOG_API_KEY`, or `MIXPANEL_SERVICE_ACCOUNT` (`username:secret`). The Worker passes it only to
stager processes of that source, never to a Python job.

## History import (`hapsu-jobs import`)

`hapsu-jobs import <plan|load|finalize|release>` reads normalized NDJSON chunks (plain `.jsonl`
or gzipped `.jsonl.gz`, max 256 MiB per object) staged under `HAPSU_IMPORT_STORE`
(`r2://<bucket>/import/` by default), writes ZSTD Parquet with the tables' Iceberg field IDs and
column statistics, and fast-appends to closed day partitions of `events` and `identity_edges`
(brief 6.9).

### Manifest contract (`<run_id>/manifest.json`)

```json
{
  "format": "hapsu-import-manifest",
  "version": 1,
  "run_id": "20261204T120000Z-a1b2c3",
  "source": "posthog",
  "project_id": "my-app",
  "days": {
    "2026-06-10": {
      "events": [{ "chunk_id": "20260610-0", "key": "20261204T120000Z-a1b2c3/chunks/20260610-0.jsonl.gz", "rows": 1200 }],
      "identity_edges": [{ "chunk_id": "20260610-0", "key": "20261204T120000Z-a1b2c3/chunks/20260610-0.jsonl.gz", "rows": 15 }]
    }
  }
}
```

- `source` is `posthog` or `mixpanel`; the loader treats both the same.
- `source` and `project_id` must match `^[A-Za-z0-9_.-]{1,64}$`; every row's `project_id` must
  equal the manifest's `project_id`.
- Every chunk `key` must start with `<run_id>/`.
- `rows: 0` means unspecified (skip expected-count check); `rows > 0` verifies exact row count. A
  day with 0 total rows fails the load.
- Every row must carry `__ingest_ts == received_at` inside the target UTC day; unknown columns and
  non-string values in non-JSON string columns are rejected.
- Closed retention window: `[today(UTC) - retention_days, eligible_through(now)]`, where
  `eligible_through(now) = (now - 48h).date() - 1 day`. `now` cannot be in the future.
- **Idempotency & lease**: chunks are scoped as `<source>:<project_id>:<chunk_id>` and recorded in
  both the Iceberg snapshot summary (`hapsu.jobs.import-chunks`) and the durable ledger under
  `HAPSU_GDPR_STORE` (`import-ledger/<table>/<YYYY-MM-DD>.json`), so repeat runs add 0 rows even
  after 1-day snapshot expiration. `plan` backfills any snapshot-only chunk IDs into the ledger.
  `finalize` deletes every staged chunk listed in the manifest before deleting the manifest itself,
  failing transiently if a chunk delete fails so the Workflow can retry cleanly. Mutating actions
  hold the shared lease (`lease.json`, `kind="import"`) and fence every catalog commit RPC. While an
  active GDPR run holds a live lease, `import plan` returns `error_code: "lease_busy"` (so
  `ImportWorkflow` waits with bounded backoff). If an open GDPR deletion batch exists in
  `index.json` without a live lease (e.g. after `gdpr claim`, `gdpr abort`, or lease expiry),
  `import plan` and `import load` refuse non-destructively with `error_code: "gdpr_batch_open"`
  (`open_batch`, `open_batch_phase`) without overwriting `lease.json`; `import plan --dry-run`
  reports `refused_by_open_batch` and `open_gdpr_batch` without taking the lease.

## Image

```bash
docker build --platform linux/amd64 -t hapsu-jobs apps/jobs/container
docker run --rm hapsu-jobs --help
docker run --rm hapsu-jobs gdpr --help
```

## Live check

Against a disposable stack only (creates and always deletes `hapsu-c1-*` / `hapsu-c2-*`
resources):

```bash
uv run --env-file .env --script harness/tools/provision/provision.py run --task c1 --http-ingest -- \
  uv run --project apps/jobs/container --frozen python apps/jobs/container/live/verify_ttl.py
uv run --env-file .env --script harness/tools/provision/provision.py run --task c2 --http-ingest -- \
  uv run --project apps/jobs/container --frozen python apps/jobs/container/live/verify_gdpr.py
```

The lease, self-healing compaction and the dry run (`hapsu-c5-*`, about 8 minutes, most of
it waiting for the 180 s test lease to expire on R2's clock):

```bash
uv run --env-file .env --script harness/tools/provision/provision.py run --task c5 --http-ingest -- \
  uv run --project apps/jobs/container --frozen python apps/jobs/container/live/verify_lease.py
```

`verify_gdpr.py` seeds the test dataset into closed and open partitions while Pipelines
keeps committing, queues one request in R2, runs every unit as a subprocess with phase 1
held open for 170 s, checks rows and the compaction setting on the service, re-runs for a
no-op, then rewrites and aborts a second batch to check the failure path.
