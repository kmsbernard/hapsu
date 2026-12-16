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
| Completeness | 887,834 source events in PostHog; 883,945 exported and all 883,945 loaded (`--verify`: 798 (day, event name) pairs, 0 mismatches); 3,889 export omissions (0.44%), 0 discards, 0 rejections. The verifier tolerates omissions up to 2%, but the spec criterion (counts match PostHog, every difference a counted discard) is not met literally: the 3,889 are export omissions, not discards | **partly**: 0 loss of exported rows; the literal source-count criterion is **not met** |
| Identity | Run 1: 2,741 `$identify` rows in PostHog, all with a usable `$anon_distinct_id`; 2,635 were in the export, and each has exactly one `identify` edge (2,635 edges, matched by `event_id`, 0 extra). For all 2,444 anonymous IDs with an edge, the first link in Hapsu (earliest `received_at`) points to the same user as the earliest `$identify` PostHog received. For 14 anonymous IDs PostHog's earliest `$identify` was one of the export omissions | **yes** for run 1, within the window. After run 2: 0 new edge event IDs, +1 distinct link pair, +1,111 physical edge rows. Not shown: that the first link is the first across the project's whole history |
| Time and pruning | 0 rows with `__ingest_ts <> received_at`; 0 rows outside `received_at - 30 days <= occurred_at <= received_at + 5 minutes`; `time_basis` 883,933 `client` and 12 `reset_future`. A count over `occurred_at` in [2026-11-06, 2026-11-08) bounded by the standard pruning rule returned 362,859 rows, the same as the count bounded only by the import window | **yes** |
| Jobs (TTL plan, GDPR deletion, compaction) | Not run. The CLI has no command to start the TTL or GDPR Workflow on demand, and the weekly schedule did not fall inside the run | **no** |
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
| [#310](https://github.com/kmsbernard/hapsu/issues/310) | defect; decided 2026-12-16, fix in [PR #312](https://github.com/kmsbernard/hapsu/pull/312) (open), live rerun pending | A second run of the same window reloads most rows when the PostHog export returns another copy of a repeated `uuid`. The owner chose to drop staged rows whose `event_id` is already stored for the day (spec 6.9 Repeatable); the counts above were measured before that change |

## Not covered

- **Volume per batch beyond this project.** The densest batch here streamed 1.22 million rows (887,834 events in 5 days, at most 186,440 a day) and used 24% of the stage step limit and about 1.23 GiB of memory. From the measured rate, a 5-day batch reaches the 30-minute limit at about 5 million streamed rows, about 740,000 events a day, and `--batch-days 1` (3-day export) at about 1.7 million events a day. These are estimates; nothing larger than this window ran, and no synthetic load was generated to test it.
- **Person counts beyond this project.** Untested above 6,257 persons in the window (231,713 in the project). The PostHog import has no profile step, so profile size does not apply, but identity edges per batch beyond 2,635 were not exercised.
- **Jobs check** (TTL plan on imported files, GDPR deletion of an imported user, compaction): not run.
- **Days outside the window**, and the first link across the project's whole history.
- **Repeatability** when the export does not change: not separable here, because the export changed.

## Notes

- PostHog HogQL compares and groups timestamps in the project's timezone unless the query says otherwise. A first pass of the window queries without explicit UTC bounds was shifted by 9 hours (`Asia/Seoul`); every number above uses UTC. The importer's verifier already uses UTC: its 887,834 source events equal the UTC per-day distinct counts.
- The CLI's JSON output is preceded by progress lines on the same stream, so a script that reads it must start at the first `{` line.

Independent review: pending
