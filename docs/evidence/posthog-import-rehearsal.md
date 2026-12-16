# PostHog short import rehearsal

The short PostHog import rehearsal of [#73](https://github.com/kmsbernard/hapsu/issues/73) (task X5), which replaced the planned 365-day run by owner decision on 2026-12-16. `hapsu import posthog` imported 5 consecutive closed UTC days including the busiest (2026-11-05..2026-11-09) of the harness `posthog/sample` project into one disposable Cloudflare instance, verified them, and imported the same window a second time. Synthetic live traffic reached the same instance during both runs. Run on 2026-12-16 from 09:22Z (instance created) to 10:06Z (teardown). The instance was torn down afterwards, and nothing it created is left.

The Mixpanel rehearsals (#244, [report](./mixpanel-import-rehearsal.md)) showed that the defects came from rows per batch and from the number of profiles, not from the number of days. So this run takes the busiest real days of the project instead of a year. What that leaves unconfirmed is listed at the end.

This report holds counts and shapes only: no credentials, project IDs, user identifiers, property keys or property values.

## Setup

| Item | Value |
|---|---|
| Code | `main` at `ef970c1` (CLI built in a worktree; `hapsu init --disposable --teardown-on-failure --source repo`, so the Workers, the jobs image and the import CLI are all that commit) |
| Instance | `hapsu-ph73ih34z2` (two earlier instances of this session were torn down before any import loaded; see below) |
| Source | `posthog/sample`, PostHog Cloud US. The harness project with the highest real daily volume; `posthog/seeded` and `posthog/scratch` hold under 20 events a year. Writes: only the file-download batch-export runs the importer creates (owner, 2026-12-16); no event, person or setting changed |
| Window | `--from 2026-11-05 --to 2026-11-09 --no-watermark`, default `--batch-days 5` (one batch) and `--export-lookback-days 1`, so one PostHog export of 2026-11-04..2026-11-10 by event timestamp |
| Live traffic | one synthetic PostHog `/capture/` event every 15 s to the instance's ingest Worker, 09:22:51Z to 10:00:16Z (both runs and both verifies) |
| Cost ceiling | 0.50 USD all inclusive for the whole task (owner, #73, 2026-12-08); stop-and-ask point 0.40 USD measured |

### Choosing the window

Read first with free HogQL queries. The project's timezone is `Asia/Seoul`, so every count below uses explicit UTC bounds (a first pass without them was off by 9 hours; see "Notes").

- Busiest day of the last 365: **2026-11-07** (185,977 events by event timestamp; 186,440 by PostHog receive day). Its neighbors 2026-11-06 and 2026-11-08 are the next busiest.
- Rows in the window by PostHog receive day (`created_at`, the import's `received_at`), raw / distinct `uuid`:

| Day | Rows | Distinct `uuid` | `$identify` |
|---|---|---|---|
| 2026-11-05 | 177,210 | 177,022 | 513 |
| 2026-11-06 | 178,649 | 178,442 | 607 |
| 2026-11-07 | 186,440 | 186,247 | 543 |
| 2026-11-08 | 184,889 | 184,762 | 614 |
| 2026-11-09 | 161,558 | 161,361 | 464 |
| **Total** | **888,746** | **887,834** (sum per day; 887,361 once over the window) | **2,741** |

- Persons: 6,257 distinct `person_id` and 8,690 distinct `distinct_id` in the window; 231,713 persons in the project. The PostHog import brings events only (person profiles are not imported, spec 6.9), so "persons" here means the people the imported events and edges belong to.
- 175 event names.

### Cost estimate (before starting)

About 0.10 to 0.20 USD for two runs plus verify, from the Mixpanel stage rates: the `standard-2` import container (6 GiB, 1 vCPU) allocated for about 20 to 40 minutes per run. Measured: 0.043 USD (below).

## Run 1

`2026-12-16T09:22:58Z` to `09:37:57Z`: **15 min 0 s**. Workflow `complete`, 1/1 batch, 5 days loaded.

| Step | Time |
|---|---|
| `prepare-run` | 3 s |
| `export-start` (PostHog file-download batch export, 7 days) | 1 s |
| Waiting for PostHog to build the export (7 `export-status` polls with 15 to 60 s sleeps) | 4 min 57 s |
| `stage` (13 export parts, 1,217,601 rows streamed, 71 chunks, 120.7 MB uploaded) | **433 s** (24% of the 30-minute step limit), attempt 1 |
| `load`, one step per day | 27, 26, 26, 26, 24 s |
| `finalize` | 7 s |
| Step retries | 0 |

The stage step streamed 1,217,601 rows in 433 s: about 2,810 rows/s (356 µs per row), with 1.87 GB received by the import container. PostHog rows are larger than Mixpanel's, so the per-row rate is about 2.4x slower than the Mixpanel stage step (150 µs per line). The container stays allocated while PostHog builds the export.

Peak import container memory: **1,113 MiB** (minute peak at 09:34Z, during the stage step) of 6 GiB; peak disk 809 MB.

### Rows and `--verify`

| Measure | Value |
|---|---|
| Rows streamed (7-day export) | 1,217,601 |
| Accepted events / edges | 883,945 / 2,635 |
| Discarded / rejected | 0 / 0 |
| `events` physical / distinct `event_id` | 883,945 / 883,945 (per day 176,032, 177,213, 185,597, 184,394, 160,709) |
| `identity_edges` | 2,635, all `identify` |
| `--verify` (09:39:55Z to 09:40:29Z, 34 s) | **verified**: 798 (day, event name) pairs, 887,834 source events in PostHog, 883,945 exported = 883,945 in Hapsu, **0 mismatches**, 0 surplus, 3,889 export omissions (0.44%), 0 explained loss. The verifier counts omissions separately from discards and passes while they stay at or under 2% |

The 3,889 omissions are events PostHog received in the window but did not put in the export (887,834 − 883,945, summed by day and event name as the verifier counts them). They were not broken down by cause. Separately, a HogQL count keyed differently (distinct `uuid` once over the window, 887,361) found 3,209 events received in the window with an event timestamp before 2026-11-04, outside the requested export range (see the look-back section). The two counts are not on the same keys, so the 3,209 are not a subset of the 3,889 by construction, and the remainder is not attributed to a specific cause.

## Run 2: same window again

Started after run 1 completed. `2026-12-16T09:42:04Z` to `09:56:30Z`: **14 min 26 s**, Workflow `complete`. Same command as run 1.

| Step | Time |
|---|---|
| `prepare-run` / `export-start` | 3 s / 1 s |
| Waiting for the export | 4 min 59 s |
| `stage` (1,217,607 rows streamed, 71 chunks) | **422 s** (23%), attempt 1 |
| `load`, one step per day | 27, 22, 22, 25, 17 s |
| `finalize` | 7 s |
| Step retries | 0 |

Peak import container memory: **1,258 MiB** (about 1.23 GiB; 09:53Z, stage step); peak disk 809 MB.

### Duplicates check

| Table | After run 1 | After run 2 | Added by run 2 |
|---|---|---|---|
| `events` physical rows | 883,945 | 1,740,222 | **+856,277** |
| `events` distinct `event_id` | 883,945 | 884,076 | +131 |
| `identity_edges` physical rows | 2,635 | 3,746 | **+1,111** |
| `identity_edges` distinct `event_id` / (from, to) pairs / anonymous IDs | 2,635 / 2,444 / 2,444 | 2,635 / 2,445 / 2,444 | 0 / +1 / 0 |
| Distinct `user_id` / `distinct_id` / `anonymous_id` in `events` | 5,796 / 8,670 / 2,895 | 5,796 / 8,670 / 2,895 | 0 |

**The "second run adds 0 rows" check fails.** Run 2 skipped only 5 of its 71 chunks as already loaded and loaded the other 66 again. The cause is the PostHog export, which was not the same twice:

- Run 2 streamed 6 more rows and accepted 883,958 events (13 more) and 2,632 edges (3 fewer).
- 118 events were only in run 1's export and 131 only in run 2's (883,945 + 883,958 − 884,076).
- 153 `event_id`s now hold two rows on the same day that differ only in `received_at` (same properties and event name). PostHog stores some events more than once under one `uuid` with different server receive times, and its export picks one copy per request.
- The stager closes a chunk at 50,000 rows or 32 MiB, whichever comes first, from each day's sorted rows, and hashes each chunk independently (`packages/cli/src/import/stage.ts`). A changed value changes only its own chunk unless it moves a boundary; an added or removed row, or a change in row size that moves the 32 MiB cut, can shift every later chunk of that day. Which of these happened per chunk was not broken down; measured: 66 of 71 chunks had new IDs and were loaded again.

Counts stay correct, because queries deduplicate by `event_id`: `--verify` after run 2 (34 s) passed with 0 mismatches, 3 surplus pairs (event IDs held from both exports) and 3,758 export omissions (0.42%). Filed as [#310](https://github.com/kmsbernard/hapsu/issues/310) with a decision needed. No fix was made: every option either changes the spec's rule or the stager's chunking and ledger contents.

Identity after run 2: 0 new edge event IDs, +1 distinct (from, to) link pair (2,444 to 2,445), and +1,111 physical edge rows; distinct users, distinct IDs and anonymous IDs in `events` are unchanged. The new pair belongs to an anonymous ID whose `$identify` copy changed between exports. These counts do not show that identity is unchanged after the rerun: the identity check below is from run 1.

The rehearsal repeated an explicit window. Weekly incremental runs skip every receive day through the watermark, even when the export look-back includes those days (the run starts at the day after the watermark and the stager drops rows received outside its batch days: `apps/jobs/container/src/stage/cli.ts`, `packages/cli/src/import/stage.ts`; #310 comment).

## Spec 6.9 checks (`6.9.checks`)

| Check | Result on this window | Confirmed |
|---|---|---|
| Completeness | 887,834 source events in PostHog; 883,945 exported and all 883,945 loaded (`--verify`: 798 (day, event name) pairs, 0 mismatches); 3,889 export omissions (0.44%), 0 discards, 0 rejections. The verifier counts omissions separately and passes while they stay at or under 2%. The criterion as written then (every difference a counted discard) was not met literally; #319 amended spec 6.9 so that export omissions are a reported, counted difference and only rows Hapsu drops must be counted discards | **yes** under the amended criterion (#319): 0 loss of exported rows, 0 discards, 3,889 omissions reported |
| Identity | Run 1: 2,741 `$identify` rows in PostHog, all with a usable `$anon_distinct_id`; 2,635 were in the export, and each has exactly one `identify` edge (2,635 edges, matched by `event_id`, 0 extra). For all 2,444 anonymous IDs with an edge, the first link in Hapsu (earliest `received_at`) points to the same user as the earliest `$identify` PostHog received. For 14 anonymous IDs PostHog's earliest `$identify` was one of the export omissions | **yes** for run 1, within the window. After run 2: 0 new edge event IDs, +1 distinct link pair, +1,111 physical edge rows. Not shown: that the first link is the first across the project's whole history |
| Time and pruning | 0 rows with `__ingest_ts <> received_at`; 0 rows outside `received_at - 30 days <= occurred_at <= received_at + 5 minutes`; `time_basis` 883,933 `client` and 12 `reset_future`. A count over `occurred_at` in [2026-11-06, 2026-11-08) bounded by the standard pruning rule returned 362,859 rows, the same as the count bounded only by the import window | **yes** |
| Jobs (TTL plan, GDPR deletion, compaction) | Not run live. The CLI has no command to start the TTL or GDPR Workflow on demand, and the weekly schedule did not fall inside the run. Settled in #319 by a non-live test (`apps/jobs/container/tests/test_jobs_import_origin.py`): TTL drops imported and live rows of a day alike, and GDPR deletes both for a person; neither job selects rows by import origin. Catalog compaction is outside the amended check and was not exercised | TTL and GDPR **yes** by the non-live test (#319), not run live; compaction not checked (outside the amended check) |
| Repeatability and coexistence | Repeatability: the second run added 856,277 physical event rows, 1,111 physical edge rows, +131 distinct event IDs, 0 new edge event IDs and +1 distinct link pair, from the export changing between runs — **fails** (#310). The rehearsal repeated an explicit window. Weekly incremental runs skip every receive day through the watermark, even when the export look-back includes those days. Coexistence: 140 synthetic live events sent from 09:22:51Z to 10:00:16Z, all answered 200, all 140 in Hapsu | coexistence **yes**; repeatability **no** |

## Export look-back default

The export of a batch covers event timestamps from `batchFrom - lookback` to `batchTo + 1 day`. An event received in the batch with an older timestamp is not requested. A PostHog export request spans at most 7 days, so `--batch-days 5` with one export per batch allows a look-back of 1 (5 + 1 + 1 = 7); a longer range is split into several export requests (`apps/jobs/container/src/stage/cli.ts`), which the model below does not cover.

HogQL count for the window: 3,209 of 887,361 distinct events (0.36%) were received in the window with a timestamp before 2026-11-04, outside the requested range. Separately, the verifier observed 3,889 export omissions (3,889 / 887,834 = 0.44%, summed by day and event name); the two are on different keys and are not compared directly.

For the whole year, the receive lag (receive day minus timestamp day, UTC) of every event PostHog received from 2025-12-16 to 2026-12-13 (15,333,242 rows, a free HogQL aggregate) gives an **estimate** of the share each setting would leave outside the requested timestamps, assuming one export per batch (rows received on day position `k` of a batch fall outside when their lag exceeds `k + lookback`). These are estimates from HogQL, not measured export losses; actual omissions also include what PostHog's export leaves out on its own:

| `--export-lookback-days` | `--batch-days` (batch size modeled) | Estimated share of the year outside the requested range |
|---|---|---|
| 0 | 5 | 1.27% |
| **1 (default)** | **5** | **1.00%** |
| 2 | 4 | 0.93% |
| 3 | 3 | 0.88% |
| 5 | 1 | 0.80% |

0.70% of the year's rows arrive more than 7 days late, which no setting modeled here can recover because of PostHog's export cutoff. **The result supports keeping the default `--export-lookback-days 1`** with `--batch-days 5` as a trade-off: the longest look-back modeled within one 7-day export is estimated to recover about 0.2 percentage points more while needing about 5 times as many batches. The estimates are not directly comparable to the verifier's 2% omission limit, which is measured on what the export actually returned. The verifier sums omissions by day and event name, divides by the total source count across the window, and applies the 2% threshold once. Run 1 had 3,889 / 887,834 = 0.44%.

## Cost

Measured from Cloudflare's container metrics and R2 analytics for this session's instances. Prices as in the Mixpanel report: container memory USD 0.0000025 per GiB-s, CPU USD 0.000020 per vCPU-s, disk USD 0.00000007 per GB-s; no free allowance applied.

| Item | Usage | Cost |
|---|---|---|
| Run 1 + verify: import container | 5,340 GiB-s memory, 346 vCPU-s, 10,679 GB-s disk | 0.021 USD |
| Run 2 + verify: import container | 5,099 GiB-s memory, 348 vCPU-s, 10,199 GB-s disk | 0.020 USD |
| Failed first attempt (`hapsu-ph73pniav7`, below) | 540 GiB-s, 0.2 vCPU-s | 0.001 USD |
| GDPR and jobs containers | not started | 0 |
| R2 operations | about 670 Class A, about 1,470 Class B | under 0.01 USD at list price |
| Workers, Pipelines, R2 SQL, storage | 140 live events, about 20 queries, under 300 MB stored for under 1 h | about 0 USD |
| **Total** | | **about 0.05 USD** (0.043 USD containers) of the 0.50 USD ceiling |

## Instances and teardown

| Instance | Created | Torn down | Why |
|---|---|---|---|
| `hapsu-ph7392jphr` | 09:08Z | 09:11Z (`leftovers: []`) | My script lost the new write key needed for the live traffic before redacting the output; nothing was imported |
| `hapsu-ph73pniav7` | 09:11Z | 09:21Z (`leftovers: []`) | Built under `umask 077`; run attempt failed in `prepare-run` with `EACCES` on the stager ([#309](https://github.com/kmsbernard/hapsu/issues/309)); nothing was loaded |
| `hapsu-ph73ih34z2` | 09:22Z | 10:06Z (`leftovers: []`, 47 s) | The rehearsal |

One instance existed at a time; each was created only after the previous one was gone. `hapsu teardown --name hapsu-ph73ih34z2 --yes` deleted 3 container applications, 3 Workers, 3 Workflows, the registry images, 2 pipelines, 2 sinks, 2 streams and the bucket with its data.

An independent read-only listing through the Cloudflare API afterwards showed no Worker, bucket, container application, Workflow, pipeline, stream, sink or Durable Object namespace of any of the three instances, no D1 database and no queue, and `wrangler containers images list` listed no image. The account held only what it held before (`hapsu-docs`, `hapsu-seg-rx-f62435` and resources outside Hapsu). The deploy token cannot list KV, and the instance creates no KV namespace. The temporary files with identifiers used for the identity comparison were deleted from the harness state directory.

## Issues filed

| Issue | Kind | What |
|---|---|---|
| [#309](https://github.com/kmsbernard/hapsu/issues/309) | defect, fixed in this PR | `hapsu init --source repo` under `umask 077` builds a jobs image whose stager the non-root container user cannot read. `build-stage.mjs` now sets the file mode to `0644` |
| [#310](https://github.com/kmsbernard/hapsu/issues/310) | defect; decided 2026-12-16, fix in [PR #312](https://github.com/kmsbernard/hapsu/pull/312) (merged), rerun live on 2026-12-16 (see the follow-up section) | A second run of the same window reloads most rows when the PostHog export returns another copy of a repeated `uuid`. The owner chose to drop staged rows whose `event_id` is already stored for the day (spec 6.9 Repeatable); the counts above were measured before that change |
| [#316](https://github.com/kmsbernard/hapsu/issues/316) | defect, found in the #310 follow-up | The first PostHog import right after storing `POSTHOG_API_KEY` can fail the Workflow preflight; the #280 wait after storing the secret applies only to Mixpanel |

## Not covered

- **Volume per batch beyond this project.** The densest batch here streamed 1.22 million rows (887,834 events in 5 days, at most 186,440 a day) and used 24% of the stage step limit and about 1.23 GiB of memory. From the measured rate, a 5-day batch reaches the 30-minute limit at about 5 million streamed rows, about 740,000 events a day, and `--batch-days 1` (3-day export) at about 1.7 million events a day. These are estimates; nothing larger than this window ran, and no synthetic load was generated to test it.
- **Person counts beyond this project.** Untested above 6,257 persons in the window (231,713 in the project). The PostHog import has no profile step, so profile size does not apply, but identity edges per batch beyond 2,635 were not exercised.
- **Jobs check live** (TTL plan on imported files, GDPR deletion of an imported user): not run on the instance; [#319](https://github.com/kmsbernard/hapsu/issues/319) settled TTL and GDPR with a non-live test instead, and amended the completeness criterion for export omissions. Catalog compaction is outside the amended check and was not exercised.
- **Days outside the window**, and the first link across the project's whole history.
- **Repeatability** when the export does not change: not separable here, because the export changed.

## Notes

- PostHog HogQL compares and groups timestamps in the project's timezone unless the query says otherwise. A first pass of the window queries without explicit UTC bounds was shifted by 9 hours (`Asia/Seoul`); every number above uses UTC. The importer's verifier already uses UTC: its 887,834 source events equal the UTC per-day distinct counts.
- The CLI's JSON output is preceded by progress lines on the same stream, so a script that reads it must start at the first `{` line.

Independent review: pending

## Follow-up: repeat import after the load filter (#310)

Run on 2026-12-16 after [PR #312](https://github.com/kmsbernard/hapsu/pull/312) merged. That change makes the load drop staged rows whose `event_id` is already stored for that day and table, and `--verify` now fails when imported `events` rows outnumber distinct `event_id`s on a day (the copies check reads the `events` table only). Owner decision (relayed 2026-12-16): the same 5-day window imported twice on one temporary instance, about 0.05 USD, stop at 0.10 USD, and no Mixpanel run. Same source (`posthog/sample`), the same window and the same command as runs 1 and 2 above (`--from 2026-11-05 --to 2026-11-09 --no-watermark`, default batching and look-back), each followed by `--verify`. CLI, Workers and jobs image from `main` at `cde0185` (`hapsu init --disposable --teardown-on-failure --source repo`). No live traffic was sent, apart from the two `hapsu init` check events, which are on 2026-12-16, outside the window.

### Preflight failure on the first instance

On `hapsu-ph310e31npc` (created 13:37:48Z), the first import stopped at 13:40:20Z in the Workflow preflight with `[config_error] POSTHOG_API_KEY secret is not configured on hapsu-jobs`. 0 steps ran and no container started. The CLI had stored the key seconds earlier, and the key was listed on the Worker right after. The Workflow instance ran on the jobs version from before the key was stored. This is the race of #279, whose fix (#280) waits after storing the secret only for Mixpanel (`packages/cli/src/commands/import.ts:2400`). Filed as [#316](https://github.com/kmsbernard/hapsu/issues/316), not fixed here. The instance was torn down (`leftovers: []`), and run 2 was not started on it.

Workaround, approved by the owner: one retry on a fresh instance, `hapsu-ph310txbfsm` (13:43:32Z to 13:45:13Z). The first import call there was meant to fail the same way in order to store the key, but it passed preflight and became run 1. It was started with `--detach` and then followed with `--attach --wait`; otherwise it was the same command.

### Runs

| | Run 1 | Run 2 |
|---|---|---|
| CLI start / Workflow end | 13:45:18Z / 14:01:49Z (**16 min 31 s**) | 14:04:58Z / 14:21:17Z (**16 min 19 s**) |
| Completed | yes, 1/1 batch, 5 days, 0 step retries | yes, 1/1 batch, 5 days, 0 step retries |
| Waiting for the PostHog export | 5 min (7 polls) | 6 min (8 polls) |
| `stage` | 517 s (13 parts) | 495 s |
| Rows streamed / chunks | 1,217,607 / 71 | 1,217,607 / 71 |
| Accepted events / edges (discarded, rejected) | 883,952 / 2,632 (0, 0) | 883,960 / 2,634 (0, 0) |
| Chunks skipped by the ledger | 0 | 3 (one each on 11-05, 11-06, 11-07) |
| Rows written (events + edges) | 886,584 | **195** (193 events, 2 edges) |
| Rows dropped by the new filter | 0 (nothing stored yet) | 886,399 dropped or in ledger-skipped chunks, together (see below) |
| `load` per day, 11-05..11-09 | 27.5, 27.8, 29.0, 28.2, 27.4 s | 16.4, 15.7, 17.1, 21.5, 18.3 s |
| Peak import container memory | 1,275 MiB (13:58Z, `stage`); disk 893 MB | 1,272 MiB (14:17Z, `stage`); disk 894 MB |

The Workflow keeps only `rows` and `skipped_chunks` from each day's load report (`summarizeDayReport`, `apps/jobs/src/import-workflow.ts`), so the per-table `dropped_rows` the loader returns was not visible, and it was not found in Workers logs either. Rows dropped by the filter and rows in the 3 ledger-skipped chunks are therefore given together: 883,960 + 2,634 accepted − 195 written = 886,399.

Compared with the #73 runs: the stage step took 495 to 517 s against 422 to 433 s for the same 1.22 million rows. Run 1's loads took 27 to 29 s against 17 to 27 s. Run 2's filtered loads took 16 to 22 s, the fast end of the #73 range, while appending almost nothing. Peak memory is about 1.24 GiB in both runs, the same as #73 (1,113 and 1,258 MiB). Reading the stored IDs did not raise the peak, which comes from the stage step.

### Counts after each run

| | After run 1 | After run 2 | Added by run 2 |
|---|---|---|---|
| `events` physical / distinct `event_id`, window | 883,952 / 883,952 | 884,145 / 883,988 | +193 / +36 |
| `events` per day, physical = distinct | 176,042, 177,237, 185,582, 184,389, 160,702 | 176,067, 177,338, 185,627, 184,396, 160,717 | +25, +101, +45, +7, +15 |
| `identity_edges` physical / distinct `event_id` | 2,632 / 2,632 (per day 502, 543, 539, 609, 439) | 2,634 / 2,634 (502, 543, 539, 611, 439) | +2 / +2 |

- **Already-stored IDs on the same day:** run 2 added **0** physical rows in both tables. Physical equals distinct on every day in both tables after each run.
- **IDs moved to another receive day:** 157 `event_id`s now have exactly two rows each, on two different days. Run 1 had none (physical = distinct over the window), so run 2 added all 157 second copies. PostHog's second export put these events on another receive day (`created_at`), and the filter checks per receive day: that is the limit stated in spec 6.9 Repeatable. The new `--verify` copies check also works per day and reads imported `events` only, so it does not count them. 0 edges moved (from the per-table counts above).
- **New IDs from run 2 (export differences, as in #310):** 36 new event IDs (883,988 − 883,952) and 2 new edge rows (2,634 − 2,632) came only from run 2's export. 28 event IDs were only in run 1's export (883,988 − 883,960), and 883,924 were in both (883,952 + 883,960 − 883,988). 883,988 is Hapsu's `COUNT(DISTINCT event_id)` over the whole window after run 2. 883,952 and 883,960 are the events each run accepted, which equal the verifier's exported-distinct totals; the verifier sums distinct counts by day and event name, so these two are window-wide distinct only if an export holds each `uuid` once, which is inferred from PostHog returning one copy per `uuid`, not measured. The 193 event rows run 2 added are those 36 new IDs plus the 157 moved IDs. Before the filter, run 2 of #73 added 856,277 event rows and 1,111 edge rows.

### `--verify`

| | After run 1 (14:03:09Z, 49 s) | After run 2 (14:21:47Z, 49 s) |
|---|---|---|
| Result | **verified** | **verified** |
| (day, event name) pairs / source events in PostHog | 798 / 887,834 | 798 / 887,834 |
| Exported distinct / in Hapsu | 883,952 / 883,952 | 883,960 / 884,145 |
| Mismatches / surplus / explained loss | 0 / 0 / 0 | 0 / 7 / 0 |
| Copies (new check: days whose imported `events` rows outnumber their IDs) | **0** | **0** |
| Export omissions | 3,882 (0.44%) | 3,689 (0.42%) |

This is the first live run of the new copies query against Basin SQL. It ran on both verifies and found 0 days with copies in imported `events`, matching the per-day counts above. It does not read `identity_edges`; the edge result comes from the per-table counts.

### Result against spec 6.9 and the owner's criteria

| Criterion | Result |
|---|---|
| Run 2 adds 0 physical `events` and 0 `identity_edges` rows for event IDs already stored | **Met per day and table**, the key the filter uses: 0 in both tables. Across days, 157 event rows were added whose ID was already stored on another receive day (the stated cross-day limit); 0 such edge rows |
| Physical = distinct for both tables after each run | **Met per day** for both tables after both runs, and over the window for `identity_edges`. Over the window, `events` after run 2 has 884,145 rows for 883,988 IDs: the same 157 |
| `--verify` passes on both runs | **Met**, with 0 copies in imported `events` on both |
| Spec 6.9 Repeatable, changed export (after #312): only `event_id`s not yet stored for each day and table are added | **Met**: all 195 added rows are IDs not yet stored for their day and table, the 157 cross-day copies included |
| Spec 6.9 Repeatable, unchanged export: a second run adds 0 rows | **Not tested**: PostHog's export changed between the two runs |

So the fix works as decided and specified, and the changed-export run meets the current spec 6.9 rule: physical growth on an explicit-window rerun fell from 856,277 to 193 event rows and from 1,111 to 2 edge rows. The rows added are 36 new event IDs, 2 new edge rows, and 157 copies on another receive day, which the per-day rule allows. The unconditional target "a second run adds 0 rows", from #73 and from the owner's criteria for this run, is not met because of those 157 copies. The owner accepted the cross-day copies as the documented limit for v0 (2026-12-16, #310); no code change follows. A repeat import of an explicit window can leave a second row of an event when PostHog returns a copy of the same `uuid` with a different receive day: in the rehearsal that was 157 of 883,988 events (0.018%). Counting distinct `event_id`s once across the full window counts each copied event once; daily distinct counts include it on both receive days. [#319](https://github.com/kmsbernard/hapsu/issues/319) later settled Completeness (export omissions are a reported difference under a 2% ceiling) and the TTL and GDPR parts of the Jobs check (a non-live test); see the checks table above.

### PostHog-side copies (read-only HogQL, 2026-12-16)

After the run, three read-only HogQL queries on `posthog/sample` (no export) grouped events received from 2026-11-03 to 2026-11-11 by `uuid`, keeping each `uuid` with more than one copy and at least one copy received in the window (UTC).

Measured:
- 1,634 `uuid`s have more than one stored copy: 1,598 have 2 and 36 have 3.
- Gap between the earliest and latest `created_at` of a `uuid`: never under 1 min. 191 are from 1 min to 1 h, 1,202 from 1 h to 1 day and 241 over 1 day.
- By UTC receive day: 885 have all copies on the same day, and 749 have copies on different days (574 one UTC calendar day apart, 102 two, 40 three, 18 four, 12 five and 3 six; counted in calendar days between receive dates, not elapsed time). Gaps of several days may be undercounted at the scan bounds.
- Event name, `distinct_id` and ten standard PostHog SDK properties (session, library and version, URL, screen, insert and device IDs, app version, OS, anonymous ID) are identical across copies for all 1,634. HogQL refuses to compare the whole `properties` column, so other keys were not compared.
- `timestamp` differs between copies for all 1,634. The gap is under 1 s for 454, 1 s to 1 min for 837, 1 min to 1 h for 152 and 1 h to 1 day for 191. The timestamps fall on the same UTC day for 1,590. For 1,467 the `timestamp` gap is smaller than the `created_at` gap. The later-received copy has the earlier `timestamp` for 690.

Inferred, not measured: the copies are the same client event received again hours or days later, with PostHog computing `timestamp` anew at each receive. PostHog keeps them as separate rows, and the file export returns one copy per `uuid`. The 157 cross-day IDs of this rerun fit as a subset of the 749, and the 153 same-day pairs of #73 as a subset of the 885. IDs were not matched, because the instance was torn down.

### Cost

Container prices as above. Run 1 includes verify 1 (13:44Z to 14:04:30Z), and run 2 includes verify 2 (14:04:30Z to 14:30Z).

| Item | Usage | Cost |
|---|---|---|
| Failed first instance (`hapsu-ph310e31npc`) | no container started; 23 Class A and 18 Class B R2 operations | about 0 USD |
| Run 1 + verify: import container | 5,940 GiB-s memory, 429 vCPU-s, 11,879 GB-s disk | 0.024 USD |
| Run 2 + verify: import container | 5,940 GiB-s memory, 381 vCPU-s, 11,879 GB-s disk | 0.023 USD |
| R2 operations (`hapsu-ph310txbfsm`) | 465 Class A, 1,121 Class B | about 0.002 USD at list price |
| Workers, Pipelines, R2 SQL, storage | 2 init events, about 20 queries, under 300 MB for under 1 h | about 0 USD |
| **Total** | | **about 0.05 USD** (0.047 USD containers). The #73 ceiling of 0.50 USD now has about 0.10 USD used |

### Teardown

| Instance | Created | Torn down |
|---|---|---|
| `hapsu-ph310e31npc` | 13:37:48Z | 13:41:26Z to 13:42:16Z (`leftovers: []`) |
| `hapsu-ph310txbfsm` | 13:43:32Z | 14:23:47Z to 14:24:36Z (`leftovers: []`, 24 resources deleted) |

`hapsu teardown --name <instance> --yes` removed, for each instance: 3 Workers with their secrets, 5 Durable Object namespaces, 3 Workflows, 3 container applications and their registry images, 2 pipelines, 2 sinks, 2 streams, and the bucket with its catalog. An independent read-only Cloudflare API listing afterwards showed:

- **Workers:** `hapsu-docs-*` (3) and `hapsu-seg-rx-f62435`, with only their own secrets, plus one non-Hapsu Worker.
- **R2 buckets:** `hapsu-docs` plus two non-Hapsu buckets.
- **Workflows, container applications, pipelines, streams and sinks:** only `hapsu-docs`'s.
- **Durable Object namespaces:** only those of `hapsu-docs` and `hapsu-seg-rx-f62435`.
- **Queues, D1 databases and container images:** none.

This is the same as before the run.

Independent review: pending
