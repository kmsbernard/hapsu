# Mixpanel 365-day import rehearsal

The Mixpanel counterpart of the PostHog rehearsal (#73), tracked in [#244](https://github.com/kmsbernard/hapsu/issues/244). `hapsu import mixpanel` imported 363 closed days (2025-12-13..2026-12-10) of the harness `mixpanel/sample` project (a read-only project with real app history) into one disposable Cloudflare instance. That is the whole part of the 365-day retention window that spec 6.9 lets an import load: the window starts at today minus 365 days, and the newest importable day is today (UTC) minus 3 days, so 363 days, not 365, were closed and imported. Synthetic live traffic reached the same instance during the import. Run on 2026-12-13 and 2026-12-14. The rehearsal took 20 h 8 min, from instance creation to teardown. The instance was torn down afterwards, and nothing it created is left.

This report holds counts and shapes only: no credentials, project IDs, user identifiers, property keys or property values.

## Setup

| Item | Value |
|---|---|
| CLI | published `@hapsu/cli@0.1.0-rc.4` (`npx`, run from an empty folder, `--source package`) |
| Instance | `hapsu-mx244koczis`, created with `hapsu init --disposable --teardown-on-failure` |
| Source | `mixpanel/sample`, US region, service account loaded from the harness state directory. Read only: no request wrote to it |
| Window | `--from 2025-12-13 --to 2026-12-10` (363 closed days), 5-day batches (73), profiles on |
| Timezone | `UTC`; the probe matched 1,000 recent events (median receive lag 35 s) |
| Live traffic | one synthetic `/track` event every 15 s to the instance's ingest Worker for the whole rehearsal |
| Cost ceiling | 1 USD approved on 2026-12-13, raised by the owner to 2 USD on 2026-12-13 for the second run |

Run 1 imported events and profiles. Run 2 imported the same window again with `--no-profiles`, as the maintainer decided to keep within the ceiling. Run 2 needed `--now 2026-12-13T15:07:12Z`: by the time it started the UTC date had moved on, and without a fixed clock the CLI refused `--from 2025-12-13` as older than the retention cutoff.

## Phase 1 estimate (before deploying)

Read-only probes of `mixpanel/sample` on 2026-12-13, 3 requests:

| Probe | Result |
|---|---|
| Profiles (`/engage` page 0) | 185,279, page size 1,000: 186 pages, paced at 61 s, about 3 h 10 min |
| Export, 2025-12-07..2026-12-11 in one request | 22,674,318 lines, 26.8 GB decompressed, 249 event names, every line with `$insert_id`, 0 unparsable, downloaded in 251 s |
| Receive lag `s - t` | p50 35 s, p95 2.0 h, p99 33.9 h, max 5.0 days; 0 rows with event time more than 5 minutes ahead of the receive stamp |
| Timezone probe | `UTC` ok; `Asia/Seoul` and `America/Los_Angeles` refused |

From these numbers, run 1 plus the second run were estimated at 12 to 16 h and 0.70 to 1.25 USD. Measured: 20 h 8 min including teardown, and about 1.60 USD. Both came out higher because the import container stayed allocated for the whole run, and because the export repeats made staging and loading slower.

The export line count turned out to include repeated copies of each event (see the export repeats section below), so the estimate overstated the number of distinct events by about 1.6x.

## Run 1: events and profiles

`2026-12-13T15:07:25Z` to `2026-12-14T03:49:19Z`: **12 h 42 min**. Workflow status `complete`, 73/73 batches, 363 days loaded, watermark `2026-12-10`.

| Phase | Time |
|---|---|
| Stage steps (73) | 5 h 15 min in total; shortest 106 s, longest 1,292 s (72% of the 30-minute step limit, 8.0M rows streamed) |
| Load steps (363 event days + 1 profile day) | 3 h 40 min in total; mean 36 s, longest 92 s, largest day 853,346 rows |
| Profile fetch (8 steps of up to 25 pages) | 3 h 12 min, 0 restarts |
| 429 waits | **0** (no `rate_limited` result; about 262 Mixpanel requests over 12.7 h) |
| Step retries | 1: batch 32 stage, `no data for 300s` (export idle timeout), succeeded on attempt 2 |

### Row counts

| Table | Exported / staged | Loaded (physical) | Distinct in Hapsu | `--verify` |
|---|---|---|---|---|
| `events` (imported events) | 165,431,880 lines streamed; 70,202,745 accepted inside the window | 70,202,745 | 14,197,726 distinct `event_id`s over the whole window; 14,197,792 as the verifier's grouped sum | **pass**: grouped sum 14,197,792 staged = 14,197,792 in Hapsu, over 34,809 day × event-name pairs, 0 mismatches, 0 surplus, 0 truncated slices |
| `identity_edges` (import-only `observed`) | 382,917 after 56,450,560 repeats were deduplicated in the stager | 382,917 | 382,917 per (from, to, day) | not covered by `--verify` |
| `events` profile snapshot rows (`$identify` on day `S` = 2026-12-10) | 185,373 fetched (page-0 `total` was 185,280 when the dry run ran) | 185,373 | 185,373 | **pass**: 185,373 expected = 185,373 in Hapsu |

`--verify` counts distinct `event_id`s per (UTC day, event name) and adds the counts up, on both sides. That grouped sum is 14,197,792. Counted once over the whole window, the imported events hold 14,197,726 distinct `event_id`s; the 66 more in the grouped sum are `event_id`s that fall in more than one (day, event name) group.

Lines streamed but not accepted were outside the batch: 94,221,987 `outside_range` (the 6 + 1 extra request days of each batch), 764,956 `too_old` (before the retention cutoff) and 242,192 `open_partition`.

### Discards and quarantine

| Reason | Events | Profiles |
|---|---|---|
| discarded (any reason) | 0 | 0 |
| rejected (any reason) | 0 | 0 |
| `insert_id_missing` | 0 | n/a |
| dropped edges | 0 | n/a |
| duplicate profiles across pages | n/a | 0 |

### Memory and the 100,000-profile warning

- The 100,000-profile warning **fired** in both the dry run and the real run: "This project has 185,280 profiles. Imports of more than 100,000 have not been measured yet and may run out of memory."
- The import container (`standard-2`, 6 GiB) peaked at **2,328 MiB**, in the 22:00 UTC hour of 2026-12-13, while the densest November batches were staged. During the profile fetch it stayed at about 366 MiB. The profile stage and load hour (03:00 UTC) peaked at 1,040 MiB. Peak disk use was 1.69 GB of 12 GB.
- No step failed for memory.

## Run 2: same window again, events only

`2026-12-14T04:05:03Z` to `2026-12-14T10:49:54Z`: **6 h 45 min**, ending `errored`. Command: the run 1 command plus `--no-profiles --now 2026-12-13T15:07:12Z`.

Run 2 completed batches 1 to 65 (2025-12-13..2026-11-02, 325 of 363 days). Batch 66 (2026-11-03..07; 8,008,402 lines streamed in run 1) is the only batch that failed: its stage step timed out at the 30-minute limit on all 3 attempts. In run 1 the same step had taken 1,292 s. The Workflow rolled back batch 66 and stopped, so batches 67 to 73 were never attempted in run 2. I did not retry: each attempt costs 30 minutes of container time, and the cause is filed as [#268](https://github.com/kmsbernard/hapsu/issues/268).

The row totals below cover every `mixpanel` row in `events` with `__ingest_ts` from 2025-12-01, without the live traffic and the `hapsu init` check event. So they include the 185,373 profile snapshot rows from run 1: 14,383,099 distinct = 14,197,726 imported events + 185,373 profiles. The `identity_edges` total covers every row from 2025-12-01, so it includes one live edge: 382,918 = 382,917 import-only `observed` edges + 1 `identify` edge written by the `$identify` event that `hapsu init` sends to check the instance.

| Check, over batches 1 to 65 | Result |
|---|---|
| Batches whose stage output matched run 1 exactly (same rows, same chunks, all skipped by the ledger) | 60 of 65 |
| Batches whose export returned a different number of lines (for example 1,975,974 instead of 1,979,300) | 5 (batches 12, 38, 42, 59, 65); almost every event chunk hashed differently and was loaded again |
| `events` physical rows | 70,388,118 before, 75,970,996 after: **+5,582,878** |
| `events` distinct `event_id`s | 14,383,099 before and after: **+0** |
| `identity_edges` rows | 382,918 before and after: **+0** (every edge chunk was skipped) |
| Profile snapshot rows | not run (`--no-profiles`) |
| 429 waits | 0 |

**The "second run adds no rows" check fails for `events`:** the second run added 5.6M physical rows but no distinct event. The likely cause, as [#267](https://github.com/kmsbernard/hapsu/issues/267) says, is the export repeat described below: the export of the 5 batches returned a different number of lines than in run 1, and a chunk's hash covers every copy. That the extra lines were extra copies of the same events was not checked line by line. Filed as [#267](https://github.com/kmsbernard/hapsu/issues/267). The `identity_edges` part of the check passes. The profile part was not run, so **profile rerun idempotency at this size is unverified**.

## Spec checks on real data (`6.9.mixpanel`, `6.9.mixpanel-profiles`)

| Rule | Measured | Matches spec |
|---|---|---|
| `__ingest_ts = received_at` | 0 rows differ (events and profiles) | yes |
| `received_at - 30 days <= occurred_at <= received_at + 5 minutes` | 0 rows outside | yes |
| `time_basis`, `original_at`, `sent_at` | every imported row `client`, `original_at` set; `sent_at` NULL on all | yes |
| `traits` on event rows | NULL on all imported event rows | yes |
| Server-added `$user_id` | 99.5% of export lines carry `$user_id`. Imported events, distinct `event_id`s over the window (sum 14,197,726): 11,489,792 `user` with `anonymous_id`, 2,638,605 `user` without, 69,329 `anonymous` (no `$user_id`, `$device:` ID), 0 `unknown` | yes: rows with the filled `$user_id` are `user`, as spec decision B says |
| Import-only `observed` edges | 382,917, all from `$device:` IDs, one per (from, to, UTC day), `__ingest_ts = received_at` on all | yes |
| Date-string coercion, events | Only one day was examined: an export of 2026-03-01 (36,137 lines). It held 0 bare `YYYY-MM-DD` values and 0 `YYYY-MM-DDT00:00:00` values, and 89 other datetime strings under 3 top-level keys. Hapsu holds those 89 unchanged, in 391 physical rows because of the export repeat | yes, but the examined day has no date-only strings, so the rewrite itself was not observable. The other 362 days were not examined |
| Date-string coercion, profiles | 185,373 of 185,373 `$last_seen` values are offset-free `YYYY-MM-DDTHH:MM:SS`; no `$created` trait; stored as returned | yes |
| `$last_seen` in project time | Read as UTC, 175 profiles have a `$last_seen` later than the moment the fetch ended (03:48Z), the latest by several hours. So the clock `/engage` reports in runs ahead of UTC, while the event times are UTC. The size of that offset was not established independently: it is consistent with about UTC+9, but no project setting was read to confirm it | yes: spec says `/engage` returns project time and, under the default `UTC`, `L` can be off by the project offset |
| Profile `occurred_at` clamp to `[S - 30 days, S]` | 171,502 at the floor (2026-11-10), 2,246 at `S`, 11,625 between | yes. The 2,246 at `S` include profiles whose project-time `$last_seen` lies after `S` |
| Profile removed keys | 0 profiles with `$user_id`, `$device_id`, `$ip`, `$ios_devices` or `$android_devices` in `traits` | yes |
| Profile identity | 184,897 `unknown`, 476 `anonymous`; 0 with `user_id` or `anonymous_id` | yes |
| Live rows during the import | 4,439 synthetic `/track` events sent from 15:06Z on 12-13 to 11:00Z on 12-14. 4,438 were answered 200 and all 4,438 are in Hapsu (4,438 distinct). One send failed on the client with a network error and is absent | yes |

## Mixpanel export repeats events (#265)

The rehearsal stored about 5x more physical rows than distinct events. The repeats come from Mixpanel's raw export, not from the importer. They are byte-identical lines. In the short requests below, a 1-day request returned almost every event once and a 5-day request returned most events 5 times. The 12-day request returned 4.3 lines per event on average; how many copies most events had there was not measured, so "about N copies for N days" is shown only up to 5 days.

| Project | Request range | Lines | Distinct `$insert_id` | Most common copies | Ids with non-identical copies |
|---|---|---|---|---|---|
| `mixpanel/sample` | 2026-03-01 only, request A (importer client, about 04:00Z on 12-14) | 35,859 | 35,682 | 1 | not measured |
| `mixpanel/sample` | 2026-03-01 only, request B (`curl`, about 05:00Z on 12-14, sent twice with the same result; the same count as San's probe in [#265](https://github.com/kmsbernard/hapsu/issues/265)) | 36,137 | 35,682 | 1 | not measured |
| `mixpanel/sample` | 2026-03-01..05 | 703,825 | 161,907 | 5 | 0 |
| `mixpanel/sample` | 2026-03-01..12 (as one import batch) | 1,608,098 | 369,711 | not measured (4.3 lines per event on average) | 0 differing full keys |
| `mixpanel/seeded` (#246 project) | 2026-12-12 only | 5 | 5 | 1 | 0 |
| `mixpanel/seeded` (#246 project) | 2026-12-10..14 | 5 | 5 | 1 | 0 |

- Requests A and B asked for the same day about an hour apart and returned 278 more lines in B, with the same 35,682 distinct events. The number of repeated lines changes between requests (see #267).
- A plain `curl` download of the 12-day range gave the same counts as the importer's client, so the client does not cause the repeats.
- The seeded project does not repeat. What separates the two projects (age, plan, `/track` versus `/import`, volume) was not measured, and the seeded day holds only 5 events.
- Effect here: 70,202,745 physical rows for 14,197,726 distinct events (4.9x). Counts stay correct because queries deduplicate by `event_id`, and `--verify` passes. Storage, load time and stage time grow, and the stage step of the densest batch used 72% of its 30-minute limit in run 1 and timed out on its first attempt in run 2.
- The fix (the stage step drops identical repeated rows inside a batch) is tracked in [#265](https://github.com/kmsbernard/hapsu/issues/265) and merged on `main` in #266, after rc.4. To prove it on real data, I upgraded only the jobs Worker of the same instance to `main` at `399fe2c` and imported 2026-03-01..05 once (`--no-profiles --no-watermark`). This proof is a single import, run once and not repeated with the fix, so it shows that the stager drops the repeats, not that a second run with the fix adds no rows:

| Measure | Result |
|---|---|
| Lines streamed (12-day request window) | 1,528,915 |
| Outside the 5 target days | 859,157 |
| `repeated_rows` (identical repeats dropped in the stager) | 507,924 |
| Stored rows | **161,834** = 35,657 + 32,461 + 32,402 + 29,690 + 31,624 per day |
| Distinct `event_id`s | 161,834. Each day's count equals the distinct count run 1 loaded for that day |
| Edge chunks | 5, all skipped (same as run 1) |
| Stage time | 168 s (attempt 2: attempt 1 ended with exit 143 seconds after the upgrade, likely the old container being replaced) |
| Wall clock | 6 min 18 s |

San's expected 161,907 is the number of distinct `$insert_id`s in an export requested for 2026-03-01..05. The import keeps the events whose receive day falls in those 5 days, out of a 12-day request. That leaves out events that happened in the window but were received later, and adds events received in the window that happened earlier. The difference is 73 rows (0.05%).

Starting this import, the timezone probe once refused `UTC` with a median offset of 52 minutes. An identical probe seconds later passed. Filed as [#269](https://github.com/kmsbernard/hapsu/issues/269).

## Cost

Measured from Cloudflare's container metrics and R2 analytics for this instance's resources only. Prices: container memory USD 0.0000025 per GiB-s, CPU USD 0.000020 per vCPU-s, disk USD 0.00000007 per GB-s. The account's December container memory allowance was already used up before the run; the remaining CPU allowance was about 4.8 vCPU-h and the remaining disk allowance about 142 GB-h.

| Item | Usage | Cost |
|---|---|---|
| Import container memory | 117.1 GiB-h | 1.054 USD |
| Import container CPU | 11.95 vCPU-h (about 7.2 after the free allowance) | 0.52 USD (0.86 USD with no allowance) |
| Import container disk | 234 GB-h | 0.02 USD (0.06 USD with no allowance) |
| GDPR and jobs containers | 0.14 GiB-h | 0.001 USD |
| **Containers, billable** | | **1.594 USD** (1.974 USD with no free allowance) |
| R2 storage | 3.3 GB for about 1 day | 0.002 USD |
| R2 operations | 30,505 Class A, 383,666 Class B | 0 USD inside the monthly free tier; 0.27 USD at list price |
| Basin SQL, Data Catalog, Workers, Pipelines (live traffic) | under 10 GB scanned by about 20 queries, a few thousand Worker requests, 4,439 live events | about 0 USD (inside free allowances) |
| **Total** | | **about 1.60 USD**; at most 2.25 USD if no free allowance applied |

The approved ceiling was 2 USD measured. The watchdog would have stopped the run at 1.90 USD billable.

## Teardown

`hapsu teardown --name hapsu-mx244koczis --yes` (rc.4) at 2026-12-14T11:11Z finished in 78 s. It deleted 3 Workers, 3 Workflows, 3 container applications, 5 Durable Object namespaces, 2 pipelines, 2 sinks, 2 streams, the bucket with its catalog and both tables, and 3 registry images, and reported `leftovers: []`.

An independent check through the Cloudflare API afterwards found no Worker, bucket, container application, Workflow, pipeline, stream or sink of the instance. The account held only the resources it had before the run (`hapsu-docs`, `hapsu-seg-rx-f62435` and resources outside Hapsu), and no D1 databases or queues. The deploy token cannot list KV, and the instance creates no KV namespace.

## Mismatches and issues filed

| Issue | Kind | What differs from spec 6.9 or the design |
|---|---|---|
| [#265](https://github.com/kmsbernard/hapsu/issues/265) | defect, fixed on `main` (#266) | Mixpanel's export repeats events on this project (about once per day of the request range in the 1- and 5-day requests measured), so the import stored 4.9x physical rows. Proved fixed above |
| [#267](https://github.com/kmsbernard/hapsu/issues/267) | defect, decision needed | A second run of the same window added 5,582,878 physical `events` rows (0 distinct). The repeatability check expects 0 |
| [#268](https://github.com/kmsbernard/hapsu/issues/268) | defect, decision needed | A dense 5-day batch does not reliably fit the 30-minute stage step (design §3.8 item 5); run 2 failed on it |
| [#269](https://github.com/kmsbernard/hapsu/issues/269) | defect, decision needed | The timezone probe guard refused a UTC project once, from a non-representative first 1,000 events |

Everything else measured matches the `6.9.mixpanel` and `6.9.mixpanel-profiles` rows (table above). No fix was made in this rehearsal.

## Not covered

- Profile rerun idempotency at this size is **unverified**: run 2 used `--no-profiles` to stay within the ceiling, so the "second run adds no rows" check covers `events` and `identity_edges` only.
- The rerun check covers batches 1 to 65. In run 2, batch 66 (2026-11-03..07) failed to stage on all 3 attempts (#268), and batches 67 to 73 (2026-11-08..2026-12-10) were never attempted.
- A rerun with the #265 fix was not run, so whether the fix also closes #267 is not verified.
- Pre-2023 project timezones: the sample project's events are UTC.
- `$merge` and `$create_alias` export, Original ID Merge, and the `Consumer` role on `/engage` (design §3.8.2 open items) were not measured here.
- TTL, GDPR and compaction on the imported rows were not run.

## rc.5 follow-up (2026-12-15)

One more short measurement on rc.5 for [#268](https://github.com/kmsbernard/hapsu/issues/268), [#267](https://github.com/kmsbernard/hapsu/issues/267) and the open rerun box of #244. It ran on one disposable instance, `hapsu-mx268ewg438`, which was created with rc.5 (`hapsu init --disposable --teardown-on-failure --source package`) at 08:33Z and torn down at 09:18Z. There was no live traffic. Every import used `--no-profiles --no-watermark`. The source was again the read-only `mixpanel/sample` project, US region. The owner approved 0.40 USD for this measurement, out of what was left of the 2 USD rehearsal ceiling.

**CLI.** The Workers, the jobs image and teardown are published `@hapsu/cli@0.1.0-rc.5`. The import commands ran from `main` at `9299b11`, built in a worktree. Between rc.5 and `main`, only the CLI-side timezone probe differs (#272). The rc.5 probe refused `UTC` twice in a row, with medians of 0 h 59 min and 0 h 57 min, although an rc.5 dry run seconds before had matched 1,000 events. This is the [#269](https://github.com/kmsbernard/hapsu/issues/269) behavior. The `main` probe passed.

**First-run secret race.** On the first real run, the CLI stored `MIXPANEL_SERVICE_ACCOUNT` on the jobs Worker and started the Workflow in the same second. The Workflow's preflight failed with `config_error` (secret not configured). An immediate rerun found the secret. Nothing was staged by the failed run. This is not filed yet.

### #268: stage step of the densest batch (2026-11-03..07)

| Measure | rc.4 run 1 (above) | rc.5 |
|---|---|---|
| Lines streamed (12-day export request) | 8,008,402 | 8,008,402 |
| `outside_range` | not split out per batch | 4,019,077 |
| Rows inside the batch | 3,989,325 | 3,989,325 |
| `repeated_rows` | n/a (no stage dedup) | 3,223,315 |
| Accepted events / stored event rows | 3,989,325 | **766,010** (= 766,010 distinct `event_id`s in Hapsu) |
| Accepted edges | not split out per batch | 15,241 (3,810,560 repeat edges deduplicated) |
| Chunks / uploaded bytes | not recorded | 60 (55 event, 5 edge) / 174.0 MB |
| Stage step time | 1,292 s (72% of 30 min) | **1,594 s (89%)**, attempt 1, inside the limit |
| Peak container memory | 2,328 MiB (hour peak, densest November batches) | 2,117 MiB (minute peak, during the sort); peak disk 1.69 GB |
| Import wall clock (CLI start to `loaded`) | not recorded per batch | 31 min 0 s; 5 load steps of 39 to 48 s |

Time breakdown of the rc.5 stage step. The stager does not log phases, so the split comes from the R2 upload time of each chunk, the step start and end, and per-minute container metrics. Sorting and chunk upload alternate day by day.

| Phase | Time | Share | How it was derived |
|---|---|---|---|
| Download and parse (stream, normalize, spool) | about 1,240 s | 78% | Step start to the end of network receive, about 33 s before the first chunk. CPU at 99.4 to 99.6% of the one vCPU in every minute; 1,096 MB received, about 0.9 MB/s; about 6,450 lines/s |
| Sort (5 event days) | about 167 s | 10% | Gap before each day's first event chunk: about 33, 32.5, 33.0, 33.7 and 34.7 s (the first day estimated like the others) |
| Chunk build and upload | about 184 s | 12% | 130 s for the 55 event chunks (23 to 27 s per day), 51 s for the 5 edge days including their sort, 4 s for the manifest, verify baselines and exit |

The download-and-parse phase is bound by the container's single vCPU, not by the network. The #265 fix drops repeats after parsing, so it removes 81% of the stored rows but does not shorten this phase. Why the same 8,008,402 lines took 302 s longer than in rc.4 run 1 was not measured; rc.4 has no breakdown.

### #267: same window twice (2026-03-01..05)

| Measure | Run A | Run B |
|---|---|---|
| Time | 4 min 5 s | 3 min 36 s |
| Lines streamed | 1,528,915 | 1,528,915 |
| `repeated_rows` | 507,924 | 507,924 |
| Rows loaded | 165,581 (161,834 events + 3,747 edges) | **0** |
| Chunks loaded / skipped | 15 / 0 | 0 / 15 |

After both runs, `events` holds 161,834 physical rows and 161,834 distinct `event_id`s for these days (35,657, 32,461, 32,402, 29,690 and 31,624 per day, the same as rc.4 run 1 and the #266 proof above), and `identity_edges` holds 3,747 rows. **The second run added 0 physical rows.** Both exports returned the same number of lines, so this rerun did not itself exercise a changed copy count; that case is covered by the #266 fixture test "stages the same chunk_ids whatever the number of repeats".

### #244: profile rerun

Not run. A profile import has no date window: each run fetches every profile (about 185,000, 186 pages paced at 61 s). Two runs need about 6 h 20 min of container time, about 0.34 USD, which does not fit what was left after the two event measurements. **Profile rerun idempotency stays unverified.**

### Cost and teardown

| Item | Usage | Cost (no free allowance) |
|---|---|---|
| Import container memory | 13,499 GiB-s | 0.034 USD |
| Import container CPU | 1,908 vCPU-s | 0.038 USD |
| Import container disk | 27,000 GB-s | 0.002 USD |
| R2 operations | 573 Class A, 676 Class B | 0.003 USD at list price |
| Workers, R2 SQL, storage | a few queries, under 200 MB stored for under 1 h | about 0 USD |
| **Total** | | **about 0.08 USD** of the 0.40 USD approved |

`hapsu teardown --name hapsu-mx268ewg438 --yes` (rc.5) finished in 28 s and reported `leftovers: []`. It deleted 3 Workers, 3 Workflows, 3 container applications, 5 Durable Object namespaces, 2 pipelines, 2 sinks, 2 streams and the bucket with its catalog and both tables. An independent check through the Cloudflare API afterwards found no Worker, bucket, container application, Workflow, pipeline, stream, sink or Durable Object namespace of the instance, and no registry entry. The account held only what it held before (`hapsu-docs`, `hapsu-seg-rx-f62435` and resources outside Hapsu).

## Filtered stage step (2026-12-15)

A second short measurement for [#268](https://github.com/kmsbernard/hapsu/issues/268) and the profile part of the #244 rerun box, after the receive-stamp `where` filter (#287) merged. One disposable instance, `hapsu-mx268fku0wk3`, was created with `hapsu init --disposable --teardown-on-failure --source repo` from `main` at `e84922d` at 13:17Z, so the Workers, the jobs image and the import CLI all carry the filter (#280, #281, #287 and #289 included). No live traffic. Source: the read-only `mixpanel/sample` project, US region, `UTC` (the timezone probe matched 700 recent events). The owner approved 0.32 USD for the stage measurement and, separately, the profile check (first 0.35 USD, raised to 0.42 USD before the second profile run), with at most 0.50 USD for both together. Tags: **[m]** measured, **[e]** estimated.

### Stage step of 2026-11-03..07, default `--batch-days` (5)

`--no-profiles --no-watermark`, the same batch as the rc.5 follow-up above.

| Measure | rc.5, no filter | `main`, filter |
|---|---|---|
| Lines streamed | 8,008,402 | **5,592,636** (70%) |
| Bytes received by the import container | 1,096 MB | 801 MB |
| Rows inside the batch | 3,989,325 | 3,989,325 |
| `outside_range` | 4,019,077 | 1,603,311 |
| `repeated_rows` | 3,223,315 | 3,223,315 |
| Stored events | 766,010 | **766,010** |
| Stored edges / repeat edges deduplicated | 15,241 / 3,810,560 | 15,241 / 3,810,560 |
| Chunks | 60 | 60 |
| Stage step time | 1,594 s (89%) | **1,124 s (62%)**, attempt 1, inside the 30-minute limit |
| Peak container memory / disk | 2,117 MiB / 1.69 GB | 2,124 MiB / 1.69 GB (minute peak, during the sort) |

The stored count matches the unfiltered run: `--verify` over the 5 days found 766,010 distinct exported events and 766,010 in Hapsu, over 729 (day, event name) pairs, with 0 mismatches and 0 surplus. Per day: 144,219, 149,806, 152,867, 156,567 and 162,551.

Time breakdown, derived as in the rc.5 follow-up (R2 chunk upload times and per-minute container metrics):

| Phase | rc.5 | `main`, filter |
|---|---|---|
| Download and parse | about 1,240 s (78%) | **about 840 s (75%)**. CPU at 99.7% of the one vCPU in every full minute, about 0.95 MB/s, about 6,660 lines/s (150 µs per line) |
| Sort (5 event days) | about 167 s (10%) | about 124 s (11%): 24.0, 24.9, 24.9 and 25.4 s before days 2 to 5, the first day estimated like them |
| Chunk build and upload | about 184 s (12%) | about 160 s (14%): 122 s for the 55 event chunks, 35 s for the 5 edge days, 4 s for the manifest, verify baselines and exit |

### Stage step of one day, `--batch-days 1`

The day is 2026-11-07: 2026-11-03..07 streamed the most lines of the 73 rehearsal batches, and 2026-11-07 has the most distinct events of its 5 days. This report has no complete daily series of distinct counts across all 363 days (only a few days, such as 2026-03-01..05 above, have them), so 2026-11-07 is the busiest known day of the densest batch, not proven the busiest of the year.

| Measure | 2026-11-07, `--batch-days 1` |
|---|---|
| Lines streamed / bytes received | 1,471,200 / about 189 MB |
| Rows inside the batch / `outside_range` | 748,310 / 722,890 |
| `repeated_rows` | 585,759 |
| Events / edges | 162,551 / 3,146. All 13 chunks were identical to the 5-day run's chunks for that day and were skipped at load, so the stage step did its full work and no rows were loaded |
| Stage step time | **235 s (13%)**, attempt 1 |
| Breakdown | download and parse about 176 s (8,360 lines/s, 120 µs per line); sort about 25 s; event chunks 25 s; edge chunk 8 s; manifest and exit 1 s |
| Peak container memory | 1,325 MiB |

### What the supported volume rests on

Owner decision (2026-12-15): v0 supports Mixpanel imports up to 50 million events a month, about 1.6 million a day.

Model, for a project whose export does not repeat rows: a batch of `b` days streams about `(b + 2.1) × N` lines for `N` events a day (1 look-back day from the filter's `F - 1 day` bound, plus the 1.1 look-ahead share measured in the #268 b2 check) and keeps `b × N` rows. The two steps above measured 120 to 150 µs per streamed line and 71 to 78 µs per row inside the batch for sort, chunking and upload [m]. The 2.1 is cautious: in the sample's filtered requests the extra lines were 0.97 per in-batch line for the 1-day batch and 2.0 batch-days' worth for the 5-day batch [m]. Step times use the rate pairs 120/78 µs and 150/78 µs (per streamed line / per kept row). The volume columns use the slower pair, 150/78 µs, except where a range is given.

| `--batch-days` | Step time at 1.6M events a day [e] | Largest daily volume inside 900 s [e] | Largest inside 1,800 s [e] |
|---|---|---|---|
| 1 | about 720 to 870 s | about 1.66M to 2.0M | about 3.3M to 4.0M |
| 2 | about 1,040 to 1,230 s | about 1.17M | about 2.3M |
| 5 | about 1,990 to 2,330 s, over the 1,800 s limit | about 620k | about 1.2M |

- **1.6 million events a day fits one stage step at `--batch-days 1`** [e]: 3 to 20% under the 900-second target and 2.1x to 2.5x under the 30-minute limit. A 1.4x run-to-run spread, as seen on rc.4, would still leave the step at about 1,220 s.
- Memory: a 1-day batch of 1.6 million rows keeps fewer rows than the 5-day batch above (3.99 million, peak 2,124 MiB of 6 GiB) [e].
- Not measured: a project without repeats, any day with more than 162,551 distinct events, and any step with more than 5.6 million streamed lines.

### #244: profile rerun, attempted

The plan was two full profile snapshots on the same instance, each with `--from 2026-11-07 --to 2026-11-07 --batch-days 1 --no-watermark` and profiles on, so the snapshot day `S` was 2026-11-07 both times. Run 1 **errored** and loaded no profiles:

| Step | Time | Result |
|---|---|---|
| Stage of the event day 2026-11-07 | 290 s | ok (235 s an hour earlier for the same day, above) |
| Plan, load and finalize of that day | 8 s | ok, every chunk skipped |
| Fetch profile pages 0 to 99 (4 steps of 25 pages, paced at 61 s) | 25 to 26 min each, 1 h 43 min in total | ok |
| Fetch profile pages 100 to 124 | 39 min, 3 attempts | failed: `Network connection lost.` after 20 min, then `Connection closed: this Durable Object instance is no longer active` after 10 s, then `WorkflowInternalError` after 16 min |

The errors came from the Cloudflare platform, not from Mixpanel (no 401, 403 or 429). The fetch step allows 2 retries, so the Workflow failed and discarded the 100 pages fetched before. Run 1 cost 0.145 USD. Two complete runs after it would have taken the profile check to about 0.52 USD, over its 0.42 USD limit, so run 2 was not started. **Profile rerun idempotency stays unverified.**

### Cost and teardown

| Item | Usage | Cost (no free allowance) |
|---|---|---|
| Stage measurement: import container | 10,199 GiB-s memory, 1,369 vCPU-s, 20,399 GB-s disk | 0.054 USD |
| Profile attempt: import container | 52,317 GiB-s memory, 321 vCPU-s, 104,635 GB-s disk | 0.145 USD |
| R2 operations, whole session | about 840 Class A, about 390 Class B | under 0.01 USD at list price |
| Workers, R2 SQL, storage | a few queries, under 1 GB stored for 3 h | about 0 USD |
| **Total** | | **about 0.20 USD** (stage measurement 0.054 of 0.32 approved; profile attempt 0.145 of 0.42) |

`hapsu teardown --name hapsu-mx268fku0wk3 --yes` (from the same checkout) finished in 56 s at 16:19Z and reported `leftovers: []`. It deleted 3 Workers, 3 Workflows, 3 container applications, 5 Durable Object namespaces, 2 pipelines, 2 sinks, 2 streams, 3 registry images and the bucket with its catalog. An independent listing through the Cloudflare API afterwards showed no Worker, bucket, container application, Workflow, pipeline, stream, sink, Durable Object namespace or registry image of the instance. The account held only what it held before (`hapsu-docs`, `hapsu-seg-rx-f62435` and resources outside Hapsu).

## Profile rerun check (2026-12-15, second attempt)

A second try at the profile part of the #244 rerun box, after the profile fetch retry (#292) and the import step reporting (#295) merged. One disposable instance, `hapsu-mx244pc17ml4`, was created at 18:47Z with `hapsu init --disposable --teardown-on-failure --source repo` from `main` at `d9a5201`, so the Workers, the jobs image and the import CLI all carry both changes. No live traffic. Source: the read-only `mixpanel/sample` project, US region, `UTC` (the probe matched 702 recent events; 185,813 profiles). The owner approved 0.50 USD measured for two complete runs.

The plan was two full profile snapshots with the same command, `--from 2026-03-01 --to 2026-03-01 --batch-days 1 --no-watermark` with profiles on (snapshot day `S` = 2026-03-01), then a comparison of physical with distinct profile rows after each run. The CLI has no profiles-only mode, so one small event day came along.

### Run 1

The first start at 18:50Z stopped in the CLI probe before any Workflow existed (`Mixpanel export 2026-12-13..2026-12-14: no data for 120s`, reported as step `probe`, cause `source`). An immediate restart passed. Run 1 then ran from 18:54Z to 21:36Z (2 h 42 min) and **errored**:

| Step | Attempts | Time | Result |
|---|---|---|---|
| Stage, plan, load and finalize of 2026-03-01 | 1 each | 18:55 to 18:57 | ok |
| `fetch-profiles` p0 (pages 0 to 24) | 1 | 24 min 56 s | ok |
| `fetch-profiles` p25 (pages 25 to 49) | 1 | 26 min 0 s | ok |
| `fetch-profiles` p50 (pages 50 to 74) | 5 | 1 h 48 min | failed, the Workflow rolled back |

| p50 attempt | Duration | Error | Wait before the next attempt |
|---|---|---|---|
| 1 | 30 min 0 s | `Attempt failed due to internal workflows error` | 0 |
| 2 | 26 min 1 s | `Attempt failed due to internal workflows error` | 0 |
| 3 | 7 min 2 s | `Network connection lost.` | 8 min 3 s |
| 4 | 25 min 58 s | `Attempt failed due to internal workflows error` | 0 |
| 5 | 10 min 59 s | `Network connection lost.` | none, last attempt |

- **The fetch itself worked.** Attempt 2 wrote its page file (3.29 MB) to R2 2 s before the step failed. In attempt 1 the container received about 100 KB a minute until about 20:14, then idled until the 30-minute step limit. The two steps that succeeded took as long as the attempts that failed at completion.
- **Backoff:** the policy's waits are 2, 4, 8 and 16 minutes. Only the 8-minute wait was seen; after each `internal workflows error` the next attempt started at once.
- **Platform log:** a `wrangler tail` of the jobs Worker, started at 20:46Z, logged `jobs.container.stop_failed` with `Durable Object reset because its code was updated.` at 20:59:09Z. Nothing was deployed after `hapsu init`.
- No 401, 403 or 429. Page retries inside a failed attempt are not in its step output, so they were not counted; the two steps that succeeded reported none.
- **Step reporting:** the CLI's failure line named the wrong step, `last step "prepare-run-1" succeeded`, because the last entry of the instance's steps is the rollback of `prepare-run-1` (#300).
- **Rows after run 1:** the event day holds 35,657 physical = 35,657 distinct rows. 0 profile rows were loaded, and the rollback removed the staged profile files.

Run 2 was not started. Two complete runs after the failed one would have needed about 0.38 USD more, over the 0.50 USD approval. Filed as [#299](https://github.com/kmsbernard/hapsu/issues/299): the fetch step fails at completion on container calls of about 26 minutes, and the step retries from #292 do not recover it. **Profile rerun idempotency stays unverified at this scale.**

### Cost and teardown

| Item | Usage | Cost (no free allowance) |
|---|---|---|
| Import container | 56,517 GiB-s memory, 63.5 vCPU-s, 113,034 GB-s disk | 0.151 USD |
| R2 operations | about 95 Class A, about 82 Class B | under 0.001 USD at list price |
| Workers, R2 SQL, storage | a few queries, one event day and staged profile files stored for under 3 h | about 0 USD |
| **Total** | | **about 0.15 USD** of the 0.50 USD approved |

`hapsu teardown --name hapsu-mx244pc17ml4 --yes` (from the same checkout) finished in 48 s at 21:38Z and reported `leftovers: []`. It deleted 3 Workers with their secrets, 3 Workflows, 3 container applications, 5 Durable Object namespaces, 2 pipelines, 2 sinks, 2 streams, 3 registry images and the bucket. An independent read-only listing through the Cloudflare API afterwards showed no Worker, bucket, container application, Workflow, pipeline, stream, sink, Durable Object namespace or registry image of the instance, and no D1 database or queue. The account held only what it held before (`hapsu-docs`, `hapsu-seg-rx-f62435` and resources outside Hapsu). The deploy token cannot list KV, and the instance creates no KV namespace.

Independent review: pending

## Profile rerun check (2026-12-16, third attempt)

The third try at the profile part of the #244 rerun box, after 5-page fetch steps (#299) and the failed-step naming (#300) merged. One disposable instance, `hapsu-mx244qr9aej0`, was created at 02:03Z with `hapsu init --disposable --teardown-on-failure --source repo` from `main` at `56687d9`, so the Workers, the jobs image and the import CLI all carry both changes. No live traffic. Source: the read-only `mixpanel/sample` project, US region, `UTC` (the probe matched 697 and 703 recent events). The owner approved 0.45 USD measured for two complete runs, all inclusive.

Both runs used the same command as the second attempt: `--from 2026-03-01 --to 2026-03-01 --batch-days 1 --no-watermark` with profiles on, so the snapshot day `S` was 2026-03-01 both times. The sample project is live, so it changed a little between the runs.

### Runs

| Measure | Run 1 | Run 2 |
|---|---|---|
| CLI start to end | 02:05:22Z to 05:21:41Z (3 h 16 min), **complete** | 05:23:24Z to 08:46:32Z (3 h 23 min), **complete** |
| Profiles fetched (`accepted_events`, 0 rejected, 0 `duplicate_profiles`) | 185,871 | 185,891 |
| `fetch-profiles` steps (186 pages) | 38: 37 full five-page steps and 1 single-page step | 38: 37 full five-page steps and 1 single-page step |
| Fetch time, all steps | 3 h 13 min | 3 h 19 min |
| Longest single fetch attempt (full five-page attempts took 251 to 325 s) | 316 s | 325 s (the retried step took 633 s over 2 attempts) |
| Step retries | none | 1: `fetch-profiles` p125, attempt 1 `WorkflowInternalError: Attempt failed due to internal workflows error` after 5 min 12 s; attempt 2 started with no wait and succeeded in 5 min 21 s |
| Page retries | none seen | none seen |
| Profile chunks staged / loaded / skipped | 10 / 10 / 0 | 10 / 10 / **0** |
| Profile rows loaded | 185,871 | **185,891** |
| Event day 2026-03-01 | 35,657 rows loaded | 0 rows, all chunks skipped |
| Measured cost (import container, from `init` to `teardown`) | 0.188 USD | 0.196 USD |

- Page retries are not in the step output, so "none seen" means none was visible. The step times cannot prove there were none: page 0 of the first fetch step starts without a pacing wait, so four 61-second waits plus one page retry can fit in 325 s, and the single-page final step is outside that range too. The one Workflow step retry above was observed in the Workflow's step attempts.
- No 401, 403 or 429.

### Rows at `S` after each run

| | After run 1 | After run 2 |
|---|---|---|
| Physical profile rows (`$identify`, `__ingest_ts = S`) | 185,871 | **371,762** (185,891 added) |
| Distinct `event_id` | 185,871 | 185,982 |
| Distinct `distinct_id` | 185,871 | 185,896 |
| Event day, physical = distinct | 35,657 = 35,657 | 35,657 = 35,657 |

After run 2, 185,780 `event_id`s appear twice: those profiles did not change, and both runs gave them the same `event_id`, as `6.9.mixpanel-profiles` requires. 202 appear once (91 only from run 1, 111 only from run 2): profiles that changed, appeared or went away between the runs. 86 `distinct_id`s have two rows with different `event_id`s.

**The second run added 185,891 physical rows, not 0.** Load skips chunk IDs already recorded as committed, from both the Iceberg snapshot summaries and the durable import ledger (spec 6.9). The about 110 changed profiles were spread over all 10 profile chunks, so every chunk's contents changed and the whole snapshot was loaded again. This follows the spec's chunk rule: a chunk whose sorted contents change gets a new ID. In this full same-day rerun, all ten chunks changed and another snapshot was appended. Other reruns can append all, some or none of the chunks: a change confined to one chunk leaves the others skippable, and default incremental runs can fetch a subset of profiles or none. The changed or new versions added 111 distinct `event_id`s. These numbers describe the stored rows, not a result from any MCP tool. How reads would see such copies, from the code on `main`:

- For rows within each tool's time window and filters, repeated copies do not raise the approximate distinct event counts in `list_events` or `metric_timeseries` (events). A funnel counts each qualifying person once per project. The March snapshot was outside the lookback windows for the time series, funnel, timeline and property sample during this rehearsal.
- `get_user_timeline` removes repeats only within its page, and both versions of a changed profile can appear.
- The `get_schema` `user_traits` recipe cannot guarantee that the newer of two same-time versions wins.
- `get_status` `approx_rows`, `list_property_keys`, and raw `COUNT(*)`, `SUM` or joins through `run_sql` or `render_chart` include the copies.
- `--verify` counts distinct `event_id`s and fails only on a shortfall, so it does not see the copies.

Compaction keeps row counts (spec 6.4). Retention runs weekly (Sundays 18:37 UTC) and drops whole days older than 365 days, so day `S`, originals and copies together, goes at the first run 366 to 372 days after `S`.

Filed as the decision issue [#306](https://github.com/kmsbernard/hapsu/issues/306). **At this scale, the 185,780 unchanged profiles kept their `event_id`s, but the rerun was not idempotent in either sense: it added 185,891 physical rows and 111 distinct `event_id`s** (the changed or new profile versions). A criterion of "adds no distinct rows" would also fail here; one that holds would have to be scoped to unchanged profiles. Decided 2026-12-16: the load now drops staged rows whose `event_id` is already stored for the day, so unchanged profiles add 0 rows and changed ones add their new version (spec 6.9 Repeatable); not yet rerun live.

Two complete runs of 38 fetch steps each (37 full five-page steps and 1 single-page step), 76 fetch steps in all, had one Workflow step retry and no failed run. In the second attempt, 25-page steps failed (#299).

### Cost and teardown

| Item | Usage | Cost (no free allowance) |
|---|---|---|
| Import container, run 1 (with `init`) | 70,256 GiB-s memory, 122 vCPU-s, 140,513 GB-s disk | 0.188 USD |
| Import container, run 2 (with `teardown`) | 72,836 GiB-s memory, 203 vCPU-s, 145,673 GB-s disk | 0.196 USD |
| R2 operations | about 315 Class A, about 370 Class B | about 0.002 USD at list price |
| Workers, R2 SQL, storage | a few queries, under 100 MB stored for under 7 h | about 0 USD |
| **Total** | | **about 0.39 USD** of the 0.45 USD approved |

`hapsu teardown --name hapsu-mx244qr9aej0 --yes` (from the same checkout) finished at 08:49Z and reported `leftovers: []`. It deleted 3 Workers with their secrets, 3 Workflows, 3 container applications, 5 Durable Object namespaces, 2 pipelines, 2 sinks, 2 streams, 3 registry images and the bucket. An independent read-only listing through the Cloudflare API afterwards showed no Worker, bucket, container application, Workflow, pipeline, stream, sink, Durable Object namespace or registry image of the instance, and no D1 database or queue. The account held only what it held before (`hapsu-docs`, `hapsu-seg-rx-f62435` and resources outside Hapsu). The deploy token cannot list KV or the Secrets Store, and the instance creates neither.
