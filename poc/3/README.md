# PoC 3 harness: weekly TTL and GDPR jobs at scale (task P4)

Verifies brief 6.8 PoC 3 on a real Hapsu instance: the TTL drop, the GDPR two-phase
copy-on-write commit while Pipelines commits (`snap_changed=True`, prepare window of 150 s or
more), deleting one user active for a year (PostHog rows with `user_id IS NULL` included), the
shared-device case, commit failures leaving no orphan files, rewrite GB, duration and peak
memory, and, days later, that nothing came back and old file objects left R2. Both jobs run
**through the deployed Workflows and Containers** (work plan section 8, decision 7). The fault
injection runs the same job code as a local process, because it needs the proxy described
below.

Results: `report.md` (Korean, verdict first) and `report.json` in this directory after the
real run; the rehearsal's are in [`rehearsal/`](./rehearsal/).

## What the lead runs

PoC 3 splits the **same-day main run (for G1)** from two **non-blocking follow-up checks (A and B)** that require waiting for 1-day snapshot expiration and the 48-hour closed-partition rule. The instance stays up until both follow-ups finish (~3.5-4 days) and is torn down afterwards.

```bash
set -a; . ./.env; set +a                      # CF_API_TOKEN, CF_ACCOUNT_ID (R2 Admin + deploy rights)
nvm use                                       # Node 24 (.nvmrc; minimum 22.12; Docker running)
pnpm install && pnpm --filter hapsu build

# --- Day S (same-day main run -> G1 verdict) ---
poc/3/poc3 setup --profile scaled             # day S: cf init, day-S cohort (T + Follow-up B user F), fault injection, ~15 GB history load, baseline
poc/3/poc3 run --early                        # day S (right after setup): TTL + GDPR Workflow for T; writes poc/3/report.{json,md}
                                              #   all 8 same-day criteria PASS -> PASS_PENDING_FOLLOWUP (ready for G1)
poc/3/poc3 status                             # prints earliest UTC timestamps for Follow-up A and Follow-up B

# --- Follow-up A (snapshot expiration + post-expiry recheck, >= commit + 26 h) ---
poc/3/poc3 expire                             # re-run every ~12 h until PASS; once PASS, runs post-expiry recheck automatically in the same command
                                              #   (`poc/3/poc3 recheck` is also available standalone if needed)

# --- Follow-up B (Pipelines-written day-S partition rewrite, >= S+3 00:15 UTC) ---
poc/3/poc3 followup-b                         # queues dedicated day-S user F, runs GDPR Workflow, checks Pipelines origin, target=0, kept rows exact

# --- Finish (after both Follow-up A and Follow-up B finish) ---
poc/3/poc3 report                             # any time; refreshes poc/3/report.{json,md}
poc/3/poc3 teardown                           # last: hapsu cf teardown, then lists anything left of the instance
```

Every phase writes `poc/3/report.json` and `poc/3/report.md` as it ends (`--profile scaled` with `run --early` is a **real run**, not a rehearsal; only `--profile rehearsal` writes to `poc/3/rehearsal/`). Deferred partitions (`S-2`, `S-1`, `S`) from `run --early` are listed explicitly in the report as Follow-up B targets. Each phase is resumable from `poc/.state/poc3/<instance>/state.json`: if a command dies (laptop asleep, network), run it again and it continues without double-triggering an already running Workflow instance.

Other commands: `poc/3/poc3 selftest` (offline: verdict rules including `PASS_PENDING_FOLLOWUP`, schedule calculations, Follow-up B file-origin provenance, expiration arithmetic, ground truth against the job's own predicate, local SQLite GDPR CLI), `poc/3/poc3 all --profile rehearsal` (every day-S phase back to back on a fresh instance, always torn down).

## Calendar and duration

Durations for `scaled` (365-day scale) have **not been measured** yet. The table below separates measured post-fix rehearsal numbers (`rehearsal` profile, 78 sparse days, ~150k rows) from unmeasured `scaled` expectations.

| Stage | When (UTC) | Command | Duration (rehearsal vs `scaled`) | Why then |
|---|---|---|---|---|
| Same-day setup | Day S, any time | `poc3 setup --profile scaled` | Rehearsal (earlier baseline): `cf init` 92 s, 78-day load 123 s, fault injection ~2 min. `scaled`: **not measured** (rough ~1-2 h: ~15 GB generation + upload + baseline) | Creates instance, sends day-S cohort (`T` + Follow-up B user `F`) through `hapsu-ingest` (Pipelines), runs fault injection, loads `S-400..S-1` |
| Same-day main run (G1) | Day S, right after `setup` | `poc3 run --early` | Rehearsal (post-fix): GDPR Workflow 2,054 s (~15.1 s/partition wall, `identity_edges` commit step 15 s, `events` commit step 139 s, finalize 69 s; down from 3,385 s pre-fix). `scaled`: **not measured** (~3 h estimated by simple multiplication at ~15 s/step for ~730 steps; keep laptop awake: `caffeinate -i`) | Evaluates all 8 same-day G1 criteria immediately (`TTL`, `snap_changed=True` concurrent commit, 363 closed days of `T` incl. `user_id IS NULL`, shared device, fault injection, GB/time/memory, compaction OFF/ON, Workflows+Containers). Days `S-2`, `S-1`, `S` stay open (48 h rule) and are deferred to Follow-up B |
| Follow-up A (expiry + recheck) | `run` GDPR commit + 26 h, then every 12 h until PASS | `poc3 expire` | `scaled`: **not measured** (~2 min while PENDING; ~5-10 min when PASS and automatic post-expiry recheck runs) | Snapshot expiration keeps snapshots for 1 day and the last 5 (`run` tails 6 newer snapshots); schedule is undocumented. Once 0 old files remain in R2, `expire` immediately runs the SQL recheck (replaces the old 48 h / 72 h wait) |
| Follow-up B (Pipelines rewrite) | `S+3` from 00:15 UTC | `poc3 followup-b` | `scaled`: **not measured** (GDPR Workflow scans closed partitions to rewrite day S; no rehearsal measurement because rehearsal finishes on day S) | Day S closes for GDPR at `S+3 00:00 UTC` (48 h after day S ends; +15 min buffer). Queues `F`, rewrites day-S Pipelines-written files through the deployed GDPR Workflow, checks Pipelines origin, target=0, kept rows exact |
| Teardown | After Follow-up A and B finish (~day S+3..S+4) | `poc3 report`, `poc3 teardown` | ~2-5 min (rehearsal teardown: < 1 min) | Tears down instance and verifies `provision.py list` has no leftovers |

### Instance retention period, Sunday weekly schedule, and cost

- **How long the instance stays up**: about **3.5 to 4 days** (from day S `setup` until both Follow-up A at `commit + 26 h` and Follow-up B at `>= S+3 00:15 UTC` finish), down from ~6 days in the previous calendar.
- **Sunday 18:37 UTC weekly schedule**: the deployed `hapsu-cleanup` Worker keeps its weekly Cron trigger (Sunday 18:37 UTC) active until `teardown`.
  - Avoid starting `run --early` or `followup-b` right before Sunday 18:00 UTC so the scheduled run does not contend for the GDPR lease.
  - If the 3.5-4 day window crosses Sunday 18:37 UTC while the instance is idle, the scheduled TTL drops at most 0-3 partitions (~20 s on `basic`, ~$0), and the scheduled GDPR may pick up `T`'s carry-over from `run --early` (for `S-2`/`S-1`, or `S` if Sunday is already `S+3`). **This does not break Follow-up B**: Follow-up B targets a dedicated day-S user `F` that is not queued until `poc3 followup-b` runs, so neither `run --early` nor the Sunday cron touches `F`.
- **Cost while kept alive (`scaled`)**: R2 storage (~15 GB + ~15 GB rewritten copies until 1d expiry, then ~15 GB for ~3-4 days) is ~$0.05-0.08; Follow-up A SQL recheck is ~$0.01; Follow-up B runs one more GDPR Workflow pass (mostly skipped partitions, 1 day rewritten) plus 1-day SQL checks. Even if one Sunday cron fires during the wait, total cost for the entire PoC 3 stays **under $1** (budget ~$10; most container time sits inside the monthly 25 GiB-h / 375 vCPU-min free tier).

### Tradeoffs vs the 6-day schedule, and how Follow-up B covers them

| Aspect | Old 6-day schedule (`setup` S -> `run` S+3 -> `expire` S+4 -> `recheck` S+6) | New same-day + Follow-up A/B schedule | What is lost and how it is covered |
|---|---|---|---|
| Time to G1 decision | ~6 days | **Same day (day S)** (`PASS_PENDING_FOLLOWUP`) | G1 is no longer blocked by 48 h + 26 h + 72 h calendar waits; Follow-up A/B still flip the overall verdict to `NO_GO_POC3` if either fails |
| Rewriting Pipelines-written files (day S) | Day S was closed on S+3, so `run` rewrote day S (Pipelines `parquet-rs` files) in the same batch as `S-362..S-1` (loader files) | `run --early` on day S defers `S-2`, `S-1`, `S` (`eligible_through = S-3`), so day-S `run --early` only rewrites PyIceberg-loader files (`S-365..S-3`, 363 days — same count as `S-362..S` and keeps all 12 dense days) | **Covered by Follow-up B (`poc3 followup-b` at >= S+3)**: deletes dedicated day-S user `F` (PostHog RN + Python `user_id IS NULL` + `$identify` edge, written through `hapsu-ingest` and Pipelines), verifying that day-S source files are Pipelines-origin (0 loader / 0 prior GDPR files; handles both raw Pipelines files and Basin-compacted day-S files), target rows & edges become 0, and non-target rows on day S are exact |
| Post-commit recheck window | 72 h after commit (`recheck`) | At snapshot expiration confirmation (~26 h+ after commit, inside `poc3 expire`) | Verifies no resurrection/duplication right after old R2 files actually vanish. The only thing shortened is the extra ~46 h of post-expiry compaction observation between 26 h and 72 h |

## Rehearsal (2026-11-29, profile `rehearsal`, instance `hapsu-p4-p9pzf8`, torn down)

`poc/3/poc3 all --profile rehearsal` (sixth attempt, run on the pre-restructuring `all` harness with the cleanup-job fixes `807ec97`, harness lease fix `79892b6`, and CLI retries `7fdc9fe`): 78 sparse days, ~150k rows, every phase at once (`run --early`, so day S and S-2/S-1 were still open and deferred), torn down with 0 leftover resources. Report: [`rehearsal/report.md`](./rehearsal/report.md) (replaced in `95e3bb3`; the earlier pre-fix baseline report is in git history at `81d5e12`). Verdicts: **PASS 8 / WARN 1 / PENDING 1 / FAIL 0** (WARN: recheck ran 0.2 h after commit with the wait skipped; PENDING: before 1-day snapshot expiration).

Measured on the real service (compared with the earlier pre-fix rehearsal from the same morning):

- **GDPR Workflow**: **2,054 s** total (down from 3,385 s), **148/148** steps reused the container (previously 148/150), peak memory **234 MB** (previously 217 MB).
- **Per-partition rewrite step**: **15.1 s** wall clock (down from 16.6 s), of which **9.0 s** was inside the job (down from 12.9 s) and **5.7 s** was step overhead outside the job (up from 3.3 s; process startup, catalog connection, etc.). Longest reported step: `rewrite events/2026-03-01` at **16.8 s** (previously `commit identity_edges` at 660 s).
- **Commits and finalize**: `identity_edges` commit step fell from **660 s to 15 s**. `events` commit took **130.6 s** inside the job (`commit_ms`, up from 68.6 s) and **139 s** for the commit step (75 days, 295 files; not recorded earlier); the finalize step took **69 s** (not recorded earlier).
- **Concurrent Pipelines commits**: prepare window **1,790 s** with **26** Pipelines commits inside it (previously 2,496 s and 37 commits); committed on the 1st attempt with **0 conflicts**.
- **Commit fault injection**: moved from WARN to **PASS** — final orphans **0**, remaining directory-marker objects **0** (down from 3+ pre-fix).
- **Not rehearsable**: snapshot expiration (needs a day: PENDING), post-expiry recheck (ran 0.2 h after commit: WARN), 365-day scale (memory, throughput, and commit duration at 365 days are not measured), and the restructured same-day/follow-up stages integrated in `95e3bb3` (`selftest` only; not yet run on a real account).

Harness issues fixed during the earlier rehearsal: Basin SQL needs `hapsu.events` (unqualified names resolve to `default`); the Workflows API returns step output as a string, truncated at about 1 kB, and suffixes step names with a counter (`ttl-1`). The harness parses around both and reads the TTL report from the instance output.

## Findings for the job owners (status after the 2026-11-29 fixes)

1. **Directory-marker objects left behind — fixed and confirmed at rehearsal scale.** Remaining directory-marker objects dropped from 3+ to **0**, and commit fault injection moved from WARN to PASS (0 final orphans, 0 directory-marker objects).
2. **Slow post-commit cleanup — fixed and confirmed at rehearsal scale.** The `identity_edges` commit step dropped from **660 s to 15 s**.
3. **Per-unit overhead — only slightly reduced.** Per-partition rewrite steps still take about **15 s** wall clock (16.6 s -> 15.1 s), of which about **9 s** is inside the job (12.9 s -> 9.0 s) and **5.7 s** is step overhead outside the job (process startup, catalog connection, etc.), falling short of the earlier 3-5 s estimate. At a year of partitions (~730 steps), total time is still about **3 hours** by simple multiplication (not measured), which stays within the brief's "수 시간" ("several hours") for a weekly job.

**How to read the `events` commit step in the scaled run:** Unlike `rewrite` (one Workflow step per partition), the commit step applies all old-file removals and new-file additions for a table in a single transaction, so it cannot be split and grows with the number of replaced files. It does not need to finish between two Pipelines commits: Pipelines writes only to today's partition while the cleanup job touches only partitions closed for >48 h and scopes conflict checks to its modified partitions, retrying on top of the latest state when the head moves. In the rehearsal rerun, the `events` commit replaced 292 files across 73 partitions in **130.6 s** inside the job (**139 s** for the step) with `head_moved_during_commit: true` (Pipelines committed 26 times in 1,790 s, ~69 s on average) and still succeeded in one job attempt (`attempts: 1`, 0 conflicts). That overlap is a likely reason it was slower than the earlier **68.6 s** run (the 2026-11-29 fixes did not change the code inside `commit_ms`), but the cause is **not confirmed** (the earlier report did not record `head_moved_during_commit` and there is only one measurement of each). The 30-minute limit is the Workflow step timeout set by this project in `apps/cleanup/src/gdpr-workflow.ts` (`COMMIT_POLICY`), not a platform limit; exceeding it restarts the step without corrupting data. From the scaled run, read three things: (1) whether the commit finishes within its retry limit (exhausting retries pushes that week's deletion to the next week; if one retry takes longer than the Pipelines commit interval it could be preempted repeatedly, and how per-retry cost scales with file count is not confirmed because PyIceberg's retry internals have not been checked in code), (2) whether commit duration grows roughly linearly with file count from the rehearsal's 292 files in ~2 minutes (landing close to the 30-minute limit, e.g. 25 minutes, is a warning even if it passes), and (3) total job time while automatic compaction is paused (~3 hours estimated for a year, not measured). Measurement gap: the report records commit duration and `head_moved_during_commit`, not how many times the commit was retried internally (whether job logs record it is not confirmed), so without that count a retry-free 10-minute commit cannot be distinguished from one delayed by three retries. Structural changes (such as grouping partitions per step) remain deferred unless the scaled run approaches the limit or runs too long overall.

The checkpoint fixes now instrument every `Catalog.commit_table` call. New batch reports
include `catalog_commit_attempts`, `internal_retries`, `internal_conflicts`, and
`catalog_commit_ms` (one duration per RPC), separately from outer `attempts`/`conflicts`.
The pinned PyIceberg 0.12.0 transaction retries `CommitFailedException` internally and
rebuilds against the refreshed head; an injected internal 409 is covered by offline tests.
The historical rehearsal numbers above cannot recover these missing measurements.

## Design

### 1. Data and stack: a fresh `hapsu cf init` instance with a history loaded for this PoC

PoC 1's stack `hapsu-p2-wejnc9` is not reused. It has no pipelines left (no live commits, no
compaction activity), its history covers six months, not a year, and `events_x6` references
the same data files as `events`: after a GDPR commit on `events`, the 1-day snapshot expiration
of `events` would delete files that `events_x6` still uses.

Instead `setup` runs `hapsu cf init --label p4 --single-token --project poc3`, which creates
exactly what an operator gets: bucket, catalog with compaction (128 MB) and snapshot
expiration (1 day, retain 5), both streams, sinks and pipelines, and the ingest, MCP and
cleanup Workers with Workflows and containers. Then:

- **Day S through the product.** The cohort's day-S activity goes through the ingest Worker's
  PostHog adapter (`/batch/`, RN and Python payloads as in `fixtures/posthog`): an anonymous
  device, `$identify`, rows without `$is_identified` (so `user_id IS NULL`), server events —
  for both the main target `T` (`A3`) and a dedicated Follow-up B user `F` (`FA`). So the
  PostHog `user_id IS NULL` case is produced by the real adapter, and Pipelines writes it.
- **History S-400 .. S-1 with PyIceberg**, the PoC 1 method (`poc/1/load.py`): Parquet files
  with the table's field IDs uploaded under `<table>/data/`, fast-append commits. Filler rows
  come from `poc/lib/generate` (same project, real row shapes, 1% duplicates). The scenario
  cohort is added by `harness/data.py` with exact ground truth:
  `T` (PostHog, active every day for 400 days: anonymous device until S-200, then identified,
  mostly `user_id IS NULL`, plus server rows), a second device, a shared device `SH`
  (T at S-100, then user `B` at S-90), `B`, and a neighbour whose ID starts with T's.
  **T has a row in every data file**: the brief's worst case, every file is rewritten.
- **Old partitions** S-400 .. S-370 for the TTL in both tables (on day S, the TTL drops
  S-400 .. S-366, keeping all 12 dense days `S-365 .. S-35`).
- **Live traffic** (`harness/traffic.py`): during every phase, one Segment batch every 10 s
  through the ingest Worker (8 tracks plus 1 identify, so both tables get Pipelines commits).

**Scale (profile `scaled`, the default).** The day partitions have the *file count* of
100M events/month everywhere: 4 files per day (about 3.3M rows/day, about 490 MB, at the
128 MB compaction target). On 12 days (one per month) they also have its *bytes*: about 3.3M
rows in 4 files of about 120 MB. The other days hold about 160k rows. In total about 100M rows,
about 15 GB. Why this is a trustworthy extrapolation to the brief's 90-280 GB:

- `rewrite` handles one partition per Workflow step and one file at a time, so per-step time
  and memory depend on the files of one day, not on the table. A dense day *is* a production
  day, so its step is measured directly, 12 times.
- The number of steps (365 per year for events) and the number of files the commit swaps
  (about 1,460) are production values, so plan, commit and finalize are measured at
  production metadata size, not extrapolated.
- Estimate at 100M events/month = 365 x (mean dense-day bytes written, read, step time) plus
  the measured other steps; peak memory = the largest dense-day unit. `report.json` prints
  this as `rewrite_gb_duration_memory.measured.extrapolation`. The light days give the fixed
  per-step overhead and show that time is linear in bytes.
- Limits: one target user (several users in one batch rewrite the same files once); the worst
  case of one hit in every file (a less active user touches fewer files); throughput of one
  standard-1 container.

`--profile full100m` loads every day at full density (about 180 GB, 1.2B rows) and measures
the brief's case directly. Costs are still small (below), but the upload takes about an hour
and the Workflow runs for many hours. Use it only if the extrapolation lands near a limit.

### 2. Live Pipelines commits, and a prepare window of 150 s or more

Traffic flows through the ingest Worker for the whole `run` (Pipelines rolls every 60 s, so
it commits to today's partition of both tables about every 1-2 minutes). The prepare window
needs no hook: the GDPR Workflow runs one step per closed partition (about 370 rewrite steps
for events plus those for identity_edges), so the time from the first `rewrite events/...`
step to `commit events` is tens of minutes (rehearsal: see its report). The verdict uses
measured values, not assumptions: the window from the Workflow's step times, the number of
Pipelines snapshots inside it (snapshots with no job or loader tag), and the job's own
`snap_changed`. A window under 150 s or without a Pipelines commit gives `INCONCLUSIVE`, which
means re-running, not a platform failure.

### 3. Commit failure after the replacement files are written, on the real service

No product code change and no test hook. `harness/faultproxy.py` is a local TLS proxy in front
of `catalog.cloudflarestorage.com`. The job accepts any `https://<host>/<account>/<bucket>`
catalog URI, and `REQUESTS_CA_BUNDLE` points to certifi plus a throwaway certificate. The
proxy forwards everything and changes only the POST that commits a table update carrying the
job's `hapsu.cleanup.gdpr-batch` snapshot property, that is phase 2. Three rounds on one batch
for user `I` in three closed partitions (setup step `inject`, before the bulk load so it stays
cheap):

| Round | Proxy | PyIceberg sees | Must hold |
|---|---|---|---|
| reject | 409, not forwarded | CommitFailedException (retried, then exhausted) | not landed; the job deletes its events replacements at once; `abort` leaves 0 |
| unknown | 502, not forwarded | CommitStateUnknownException | not landed; the job keeps the files (state unknown); `abort` leaves 0 |
| lost | forwarded, lands, then 502 | CommitStateUnknownException | landed; **no referenced file deleted** by the job or by `abort`; the batch then finishes |

In `lost` mode, real upstream errors (including 409 conflicts) are returned unchanged,
so PyIceberg can retry normally. Only an upstream 2xx response is replaced with 502.
The evidence distinguishes upstream errors from an actually lost successful response.
`setup` checks the full injection criterion before loading history, also on resume;
a failed criterion writes a report and preserves the instance without starting the load.
A deliberate rerun after a finalized failed test can use a separate synthetic cohort in
`inject_progress.cohort` (`user`, `anonymous`, `keep`); previous attempts stay in
`inject_history` and the report. This avoids reusing a deleted user's tombstones.

An `abort` response with exit 0 and `status=quarantined` is not completed cleanup.
The harness keeps live Pipelines traffic running and retries the normal job `abort`
for up to 10 minutes, allowing a descendant snapshot to prove that an unknown commit
was rejected. It never overrides quarantine or directly enables compaction. Abort
responses and completed rounds are checkpointed in `setup.inject_progress`; unresolved
quarantine stops the phase with the instance preserved. A legacy run with existing seed
rows but no seed checkpoint must have those rows verified before resuming, to avoid
duplicating the injection cohort. An interrupted round is preserved for inspection and
is not replayed automatically, because its commit may already have landed.

Then the batch is finished without the proxy (`commit` reports noop for events), and the
harness checks: I's rows gone, K's rows intact, no object under `data/hapsu-gdpr-<batch>/`
that no snapshot references, compaction back on.

### 4. Object-level and row-level verification

- **Objects.** At each snapshot point the harness stores the R2 listing of both table prefixes
  and the current snapshot's file set (`results/<label>-<table>-{listing,live}.json`).
  "Removed by the jobs" = files live before `run` and not live after it: the GDPR sources and
  the TTL-dropped files. `expire` passes when none of them is still in R2 and no object
  written by the job (`data/hapsu-gdpr-*`) is unreferenced by every snapshot in the metadata.
  Other unreferenced objects are counted by origin (Pipelines in flight, compaction, loader)
  for information. `run` keeps traffic going after the commit until each table has 6 newer
  snapshots, because expiration always keeps the last 5 (`cf init` sets `--retain-last 5`).
- **Rows**, through the product's own query path: `hapsu tool call run_sql`, the MCP
  ToolRegistry with its guard (`__ingest_ts` range required, read-only, LIMIT) and EXPLAIN
  ceiling, in 14-day windows (100-day scans timed out after the scaled rewrite) so queries
  are smaller relative to the 30 s timeout and 10 GiB default scan ceiling. Per day: `COUNT(*)`, and
  one pass with `SUM(CASE ...)` per cohort category (target, its `user_id IS NULL` share,
  shared-device anonymous rows, B, neighbour, injection users), plus the cohort's edges.
  Each query reads 3-4 narrow columns: about 2 GB scanned per pass at `scaled`. Pass rules:
  0 target rows in rewritten partitions; post = pre - target on every rewritten day (the
  deletion removed exactly the target's rows); shared-device rows and B unchanged; `SH->B`
  kept, exactly one tombstone for `SH`; after snapshot expiration passes (Follow-up A, ~26 h+),
  the per-day counts equal the post-commit counts and `COUNT(*) = COUNT(DISTINCT event_id)` is
  unchanged on three dense days (a resurrected or duplicated file would change both).
- **Follow-up B (day-S Pipelines rewrite).** At `>= S+3 00:15 UTC`, `poc3 followup-b` checks
  day S's live files and snapshot metadata (merged with day-S baseline snapshots so provenance
  survives 1-day expiration), queues `F`, runs the deployed GDPR Workflow, and checks: all
  rewritten source files in `events/S` and `identity_edges/S` are Pipelines-origin (0
  `poc3-load-*`, 0 `hapsu-gdpr-*`; handles both raw Pipelines files and Basin-compacted
  day-S files), `F`/`FA` rows (incl. `user_id IS NULL`) and `FA->F` edges drop to 0, `B`/`N`
  are unchanged, and total day-S rows equal `before - F (- carried-over T if applicable)`.
- The ground truth is checked offline against the job's own `events_match`
  (`poc3 selftest`).

### 5. Phases and state

Each phase is a separate command that reads and extends
`poc/.state/poc3/<instance>/state.json`. No secrets are in it: the write key and MCP token
that `cf init` prints once are in `secrets.json` (0600) next to it. Raw measurements are in
`results/`. Every sub-step records its completion, so a re-run resumes. When a phase stops on
an error it stops traffic and shuts the proxy down. Its compaction backstop checks remote
Workflow status and defers while a run is active or its status is unknown. Recovery uses
the lease-aware `restore-compaction` job, which also refuses unresolved catalog commits;
it never directly enables compaction under a running job. Phase state and JSON/Markdown
reports record `compaction_backstop_used` so job recovery and harness intervention are
distinguishable. It keeps the instance, because the next
phases need it; `teardown` removes everything. `setup` tears down a half-built instance
unless `--keep-on-failure` is given. Resuming an explicit `--name` always preserves the
instance on failure. `all` always tears down.

## Cost estimate (profile `scaled`)

Prices from the Cloudflare pricing pages (2026-11): R2 $0.015/GB-month (10 GB free), Class A
$4.50/M (1M free); Basin SQL $0.0025/GB (10 GB free); Basin Catalog compaction $0.005/GB (10 GB
free); Containers $0.000020/vCPU-s and $0.0000025/GiB-s beyond 375 vCPU-min and 25 GiB-h free,
egress 1 TB free in NA/EU ($0.025/GB beyond, $0.05/GB in Korea beyond 500 GB); Workflows
500k steps free.

| Item | Assumption | Cost |
|---|---|---|
| R2 storage | ~15 GB loaded + ~15 GB rewritten copies until 1d expiry, ~3.5-4 days total | ~$0.05-0.08 |
| R2 operations | ~2k uploads + parts, ~1.5k rewritten files, listings | $0 (free tier) |
| Containers | `run --early` + Follow-up B on standard-1 (4 GiB, 1/2 vCPU; 365-day duration not measured — ~3 h estimated by simple multiplication at ~15 s/step); TTL < 1 min on basic | $0-0.30 (mostly within the free 25 GiB-h / 375 vCPU-min) |
| Container egress | ~15 GB of replacement files to R2 | $0 (within 1 TB) |
| Basin SQL | ~2 GB per check pass x ~4 passes + small queries | $0-0.05 |
| Compaction | if Basin compacts the loaded files once: ~15 GB | ~$0.03 |
| Pipelines, Workers, Workflows | ~60k live events over the phases, ~1k steps | $0 |
| **Total** | | **under $1** (budget: ~$10) |

`full100m`: ~180 GB loaded and rewritten, so R2 storage ~$1.30, Basin SQL ~$0.50, Containers
~$1-2 for a run of many hours, egress still within 1 TB: about $3-5.

## What each phase leaves in the account

| After | Left in the account |
|---|---|
| `setup` | instance `hapsu-p4-<6>`: bucket (~15 GB, both tables, GDPR queue prefix with one finished batch), catalog, 2 streams/sinks/pipelines, Workers `-ingest`, `-mcp`, `-cleanup`, 2 Workflows, 2 container applications and their image. No traffic. |
| `run` | the same, plus the deletion request (claimed), one TTL and one GDPR Workflow instance, the batch's state and report under `hapsu-cleanup/gdpr/`, the rewritten files (old ones until expiry) |
| `expire`, `recheck` | nothing new apart from Pipelines rows from the live traffic |
| `followup-b` | one GDPR deletion request for `F`, one GDPR Workflow instance, batch state/report under `hapsu-cleanup/gdpr/`, rewritten day-S files |
| `teardown` | nothing of the instance (the command lists what is left, expected: empty) |

The instance's weekly schedule (Sunday 18:37 UTC) stays active until teardown.
If it runs between history loading and the main run, it removes the TTL fixtures. Waiting
until 18:50 alone does not restore them: verify both scheduled Workflows have finished,
audit both tables, and restore only confirmed missing loader partitions before resuming.
The main run refuses to queue GDPR if the profile's TTL fixture days are missing; the TTL
criterion also requires those days in both the pre-run inventory and the actual drop report.
After an interrupted bulk-load chunk, compare both tables' loader snapshots and live
per-day row counts with `loaded_days` before retrying: the two table commits and the local
checkpoint are not atomic. A missing checkpoint alone does not prove the append failed.
The harness process's own catalog uses 30 s connect / 120 s read timeouts for Arrow R2
FileIO, avoiding the short AWS SDK defaults on macOS. Local cleanup subprocesses construct
their own product catalog and retain its timeout defaults; injection evidence still requires
actual intercepted commits and a landed successful lost response. The seed guard projects only the ID column and
needs at most one matching row. Local concurrency can be limited with
`PYICEBERG_MAX_WORKERS=8` ([PyIceberg configuration](https://py.iceberg.apache.org/configuration/));
these settings do not alter the deployed Workflow or its commit policy.

## Files

| File | |
|---|---|
| `poc3` | entry point (runs in the cleanup container's Python project, plus boto3) |
| `poc3.py` | command line |
| `harness/phases.py` | setup, run, expire (Follow-up A), recheck, followup-b (Follow-up B), teardown, fault-injection rounds |
| `harness/data.py` | profiles, scenario cohort (`T`, `SH`, `B`, `N`, `I`/`K`, Follow-up B user `F`/`FA`) and ground truth, generator driver, loader |
| `harness/traffic.py` | live Segment traffic and the day-S PostHog cohort (`T` + `F`) through the ingest Worker |
| `harness/faultproxy.py` | catalog proxy that fails the job's commit |
| `harness/checks.py` | `run_sql` through the hapsu CLI; object set arithmetic and file-origin provenance |
| `harness/cloud.py` | Cloudflare API (Workflows instances), R2 listings, Iceberg metadata (incl. per-file `snapshot_id`) |
| `harness/report.py` | 11 criteria (8 same-day + Follow-up A + Follow-up B), schedule helpers, verdict codes, report.md |
| `harness/selftest.py` | offline checks (verdicts, schedule, provenance, predicate, local SQLite GDPR CLI) |

Verdict codes:
- `GO_LEAN_BASIN_CLEANUP`: all 11 criteria pass (same-day + Follow-up A + Follow-up B complete).
- `PASS_PENDING_FOLLOWUP`: all 8 same-day criteria pass (ready for G1 decision); Follow-up A and/or Follow-up B still pending. Any follow-up failure flips the overall verdict to `NO_GO_POC3`.
- `DECIDE_GDPR_FALLBACK`: only the concurrent commit (`snap_changed=True`) failed (brief 6.8 rule: a person decides between the v3 landing/curated tables and moving GDPR to v1; TTL stays).
- `NO_GO_POC3`: another same-day criterion failed, or any follow-up criterion (Follow-up A or B) failed.
- `RERUN_POC3`: the concurrent-commit condition was not created (`< 150 s` or no Pipelines commit).
- `PENDING`: same-day `setup`/`run` phases not yet complete.
