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

```bash
set -a; . ./.env; set +a                      # CF_API_TOKEN, CF_ACCOUNT_ID (R2 Admin + deploy rights)
export PATH="$HOME/.nvm/versions/node/v22.20.0/bin:$PATH"   # Node 22.12+, Docker running
pnpm install && pnpm --filter hapsu build

poc/3/poc3 setup                 # day S, any time: ~1.5-2.5 h (see below)
poc/3/poc3 status                # prints the earliest time for each next phase
poc/3/poc3 run                   # day S+3, after 00:15 UTC: ~4-6 h; keep the laptop awake (caffeinate -i)
poc/3/poc3 expire                # from ~26 h after the run; re-run every 12 h until PASS (~2 min each)
poc/3/poc3 recheck               # from 72 h after the run (~5 min)
poc/3/poc3 report                # any time; writes poc/3/report.{json,md}
poc/3/poc3 teardown              # last: hapsu cf teardown, then lists anything left of the instance
```

Every phase writes `report.json`/`report.md` as it ends, with not-yet-run criteria as
`PENDING`, so the lead can look at the state between phases. Each phase is resumable: if a
command dies (laptop asleep, network), run it again and it continues from the state file
(`poc/.state/poc3/<instance>/state.json`). A Workflow instance that is already running is
polled, not triggered twice.

Other commands: `poc/3/poc3 selftest` (offline: verdict rules, the expiration check on synthetic
listings, ground truth against the job's own predicate), `poc/3/poc3 all --profile rehearsal`
(every phase back to back on a fresh instance, always torn down; this is the rehearsal).

## Calendar

| When (UTC) | Command | Takes | Why then |
|---|---|---|---|
| Day S, any time | `setup` | 1.5-2.5 h | `cf init` ~10 min, tables ~3 min, fault injection ~10 min, load of ~15 GB at ~50 MB/s ~10-20 min plus generation, baseline |
| S+3 from 00:15 | `run` | 4-6 h | the GDPR job rewrites only partitions whose day ended 48 h before the plan; day S (the cohort rows sent through the ingest Worker) is eligible from S+3 00:00 |
| run + 26 h, then every 12 h | `expire` | 2 min | snapshot expiration keeps snapshots for 1 day and the last 5; its schedule is not documented |
| run + 72 h ("며칠 뒤") | `recheck` | 5 min | rows still gone, kept counts unchanged, no duplicates, with compaction back on and Pipelines writing |
| after the last PASS/FAIL | `report`, `teardown` | 10 min | |

About six days end to end. If `run` falls on a Sunday, start it before 18:00 UTC: the
instance's own weekly schedule (Sunday 18:37 UTC) also starts a TTL and a GDPR run. The harness
reads only the instances it triggered, and the scheduled ones find nothing to do, but they add
snapshots.

## Rehearsal (2026-11-29, profile `rehearsal`, instance `hapsu-p4-41dd73`, torn down)

`poc/3/poc3 all --profile rehearsal`: 78 sparse days, ~150k rows, every phase at once (`run
--early`, so day S and S-2/S-1 were still open and correctly deferred). Report:
[`rehearsal/report.md`](./rehearsal/report.md). Measured on the real service:

- `cf init` 92 s. TTL Workflow: job 19.5 s in the container (17.4 s inside the job), 21.6 s with
  the basic container's cold start; both tables `dropped`, 3 partitions each.
- GDPR Workflow 56 min for 151 job steps, all in one container (148 of 150 later steps reused
  it, no retries; cold start about 5 s). **Every rewrite step took ~17 s even for a 300 kB
  partition**: plain per-unit overhead (process start, catalog load, state writes). At a year
  of partitions (~730 steps over both tables) that is ~3.5 h before any data is moved.
- Prepare window 2,496 s (events) with 37 Pipelines commits inside it; `commit events`:
  `snap_changed=true`, `head_moved_during_commit=true`, 1 attempt, 292 files swapped,
  `commit_ms` 68.6 s. identity_edges: 1,363 s, 19 Pipelines commits, `snap_changed=true`,
  `commit_ms` 4.3 s.
- 544 target rows (362 with `user_id IS NULL`, 8 of them from day S through the real PostHog
  adapter) over 401 days: 0 left in rewritten partitions; the 29 in open partitions equal the
  job's `deferred`; kept rows exact on 75 days; shared device intact (1 tombstone); compaction
  disabled during the job and enabled after; peak memory 217 MB (small files).
- Fault injection: all three rounds behaved (no Parquet orphan; lost response: referenced files
  kept and the batch finished), but see findings.
- Not rehearsable: snapshot expiration (needs a day: `expire` reported PENDING with 301 removed
  files still in R2; the check itself is exercised on synthetic listings by `selftest`), the
  "days later" recheck (ran 0.3 h after the commit: WARN), and scale (memory and throughput of
  128 MB files).

Harness issues fixed during the rehearsal: Basin SQL needs `hapsu.events` (unqualified names
resolve to `default`); the Workflows API returns step output as a string, truncated at about
1 kB, and suffixes step names with a counter (`ttl-1`). The harness parses around both and reads
the TTL report from the instance output.

## Findings for the job owners (not fixed here: outside `poc/3/`)

1. **Directory-marker objects left behind.** After deleting uncommitted replacement files, 0-byte
   objects `.../data/hapsu-gdpr-<batch>/<day>/` remain, one per rewritten day (pyarrow's S3
   filesystem recreates the parent "directory" after `delete_file`). No data, but never removed
   and not covered by snapshot expiration. Reported as WARN, not counted as orphans.
2. **Slow post-commit cleanup.** `gdpr.commit()` calls `_delete_paths` once per unit for intended
   paths it never wrote, and each call refreshes the table and reads every manifest. In the
   rehearsal the identity_edges commit itself took 4.3 s but the step took 660 s. At a year of
   partitions this grows with units x manifests and may approach the 30 min `COMMIT_POLICY`
   timeout (safe on retry, since the commit is detected as landed, but slow).
3. **Per-unit overhead** (~17 s per Workflow step) dominates small partitions; the brief's "수 시간"
   holds, but most of it is overhead, not rewriting.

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
  device, `$identify`, rows without `$is_identified` (so `user_id IS NULL`), server events. So
  the PostHog `user_id IS NULL` case is produced by the real adapter, and Pipelines writes it.
- **History S-400 .. S-1 with PyIceberg**, the PoC 1 method (`poc/1/load.py`): Parquet files
  with the table's field IDs uploaded under `<table>/data/`, fast-append commits. Filler rows
  come from `poc/lib/generate` (same project, real row shapes, 1% duplicates). The scenario
  cohort is added by `harness/data.py` with exact ground truth:
  `T` (PostHog, active every day for 400 days: anonymous device until S-200, then identified,
  mostly `user_id IS NULL`, plus server rows), a second device, a shared device `SH`
  (T at S-100, then user `B` at S-90), `B`, and a neighbour whose ID starts with T's.
  **T has a row in every data file**: the brief's worst case, every file is rewritten.
- **Old partitions** S-400 .. S-370 for the TTL in both tables (the TTL also drops S-369 ..
  S-363 at a run on S+3).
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
  ceiling, in 100-day windows so no query nears the 10 GiB default. Per day: `COUNT(*)`, and
  one pass with `SUM(CASE ...)` per cohort category (target, its `user_id IS NULL` share,
  shared-device anonymous rows, B, neighbour, injection users), plus the cohort's edges.
  Each query reads 3-4 narrow columns: about 2 GB scanned per pass at `scaled`. Pass rules:
  0 target rows in rewritten partitions; post = pre - target on every rewritten day (the
  deletion removed exactly the target's rows); shared-device rows and B unchanged; `SH->B`
  kept, exactly one tombstone for `SH`; days later, the per-day counts equal the post-commit
  counts and `COUNT(*) = COUNT(DISTINCT event_id)` is unchanged on three dense days (a
  resurrected or duplicated file would change both).
- The ground truth is checked offline against the job's own `events_match`
  (`poc3 selftest`).

### 5. Phases and state

Each phase is a separate command that reads and extends
`poc/.state/poc3/<instance>/state.json`. No secrets are in it: the write key and MCP token
that `cf init` prints once are in `secrets.json` (0600) next to it. Raw measurements are in
`results/`. Every sub-step records its completion, so a re-run resumes. When a phase stops on
an error it stops traffic, re-enables compaction on both tables if needed (a backstop; the
job restores it itself) and shuts the proxy down. It keeps the instance, because the next
phases need it; `teardown` removes everything. `setup` tears down a half-built instance
unless `--keep-on-failure` is given. `all` always tears down.

## Cost estimate (profile `scaled`)

Prices from the Cloudflare pricing pages (2026-11): R2 $0.015/GB-month (10 GB free), Class A
$4.50/M (1M free); Basin SQL $0.0025/GB (10 GB free); Basin Catalog compaction $0.005/GB (10 GB
free); Containers $0.000020/vCPU-s and $0.0000025/GiB-s beyond 375 vCPU-min and 25 GiB-h free,
egress 1 TB free in NA/EU ($0.025/GB beyond, $0.05/GB in Korea beyond 500 GB); Workflows
500k steps free.

| Item | Assumption | Cost |
|---|---|---|
| R2 storage | ~15 GB loaded + ~15 GB rewritten copies until expiry, ~6 days | ~$0.10 |
| R2 operations | ~2k uploads + parts, ~1.5k rewritten files, listings | $0 (free tier) |
| Containers | GDPR ~4-6 h on standard-1 (4 GiB, 1/2 vCPU) = ~20 GiB-h, ~150 vCPU-min; TTL < 1 min on basic | $0-0.30 (mostly within the free 25 GiB-h / 375 vCPU-min) |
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
| `teardown` | nothing of the instance (the command lists what is left, expected: empty) |

The instance's weekly schedule (Sunday 18:37 UTC) stays active until teardown.

## Files

| File | |
|---|---|
| `poc3` | entry point (runs in the cleanup container's Python project, plus boto3) |
| `poc3.py` | command line |
| `harness/phases.py` | setup, run, expire, recheck, teardown, fault-injection rounds |
| `harness/data.py` | profiles, scenario cohort and ground truth, generator driver, loader |
| `harness/traffic.py` | live Segment traffic and the day-S PostHog cohort through the ingest Worker |
| `harness/faultproxy.py` | catalog proxy that fails the job's commit |
| `harness/checks.py` | `run_sql` through the hapsu CLI; object set arithmetic |
| `harness/cloud.py` | Cloudflare API (Workflows instances), R2 listings, Iceberg metadata |
| `harness/report.py` | criteria, verdict codes, report.md |
| `harness/selftest.py` | offline checks |

Verdict codes: `GO_LEAN_BASIN_CLEANUP` (all pass), `DECIDE_GDPR_FALLBACK` (only the concurrent
commit failed: brief 6.8 rule, a person decides between the v3 landing/curated tables and
moving GDPR to v1; TTL stays), `NO_GO_POC3` (another criterion failed), `RERUN_POC3` (the
concurrent-commit condition was not created), `PENDING` (phases left).
