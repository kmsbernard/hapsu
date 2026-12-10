# Analysis Quality Check

> **Contributor & maintainer guide:** Validates whether stored rows answer product analytics questions correctly using the documented SQL. Self-hosters do not need this directory — see [`docs/guides/sql-guide.md`](../../docs/guides/sql-guide.md).

`pnpm harness quality` asks whether the rows Hapsu stores can answer product questions correctly.

The rest of the harness checks that the Worker stores what the spec says. That passes even when the spec's mapping is a poor one. This check takes its expectation from outside the spec: it simulates an app, so it knows who did what and when, and holds the stored rows to that.

## How it works

1. **Simulate** (`scenario.ts`). One fictional notes app with a marketing site, a web app, iOS and Android apps and a backend, over 21 days. The result is a list of SDK calls, each with the person who really made it and the true time.
2. **Render** (`renderers/`). Each protocol turns those calls into the requests its SDKs would send. Event shapes are taken from the recorded fixtures, and only what the scenario decides (IDs, times, names, properties) is overwritten.
3. **Replay** (`apps/ingest/test/quality-scenario.test.ts`). The requests go through the real Worker, each at its own send time.
4. **Check the rows** (`row-checks.ts`), with no SQL engine: every call stored once, on the right person after the documented identity merge, within 5 s of the true time, with the right kind, name, platform, country and app version; exactly one `observed` edge per (anonymous ID, account) pair a backend event carried (`r12`); and every row on the person the identity prediction names (`r13`).
5. **Ask the questions** (`questions.ts`, `evaluate.py`). Product questions (21 today) are answered with the SQL that `docs/guides/sql-guide.md` teaches, and each answer is compared with the simulation.

The scenario contains what makes these questions hard:

- people who browse anonymously and sign up days later
- a second device with anonymous use before login
- phones handed to another account after a logout that reset the SDK
- phones handed to another account after a logout that did **not** reset the SDK: until the next person logs in, the SDK sends their calls under the previous account (recorded in the Segment and PostHog RN identity journeys), and their login identifies the previous owner's anonymous ID again
- phone sessions made offline and delivered 2 to 40 hours late
- phones whose clock is hours or a day off
- retried requests (duplicates)
- purchases (whole and fractional amounts) and plan changes reported by the backend, which knows only the account ID
- backend events that also carry the device's anonymous ID (35% of accounts' signups and checkouts), the only source of `observed` edges; for half of those signed up in a browser, the web app never calls `identify`, so the backend event is the browser's only link to the account
- company membership

## Running it

```bash
pnpm harness quality                      # every protocol, 400 persons, about 15 s
pnpm harness quality --protocol posthog   # one protocol
pnpm harness quality --persons 1000 --seed 7 --out /tmp/q   # another population, rows kept in /tmp/q
```

Exit code: `0` every row check and answer is right; `1` a row check or an answer is wrong, a query or the replay failed, or a known gap has closed; `2` the SQL questions could not run because `uv` is missing (reported as not run, never as passed).

Steps 1 to 4 also run in `pnpm test` on every commit, with 120 persons. Step 5 needs `uv` and runs through the command; CI runs it after the tests.

`--out DIR` keeps, per protocol, the stored rows (`events.jsonl`, `edges.jsonl`), the SQL of every question (`queries.json`) and its result (`results.json`). To try a query of your own on those rows:

```bash
uv run --script harness/quality/evaluate.py /tmp/q/posthog --sql "SELECT event_name, COUNT(*) FROM hapsu.events GROUP BY 1"
```

## Reading the result

| Outcome | Meaning |
|---|---|
| `PASS` | The answer equals the simulation's |
| `FAIL` | It does not. Either the mapping lost or changed something, or the documented SQL is wrong |
| `KNOWN_GAP` | The check or question is known to disagree with simulation truth today, for all protocols or for the ones named — either because of an open GitHub issue (which fails with `GAP_CLOSED` once fixed) or an inherent wire-protocol limitation such as Mixpanel lacking `sent_at` and omitting `$time`/`$insert_id` on Web `/engage` & `/groups` (§6.3). A query that does not run is a `FAIL` even then |
| `GAP_CLOSED` | A fixable known gap now answers correctly. The run fails until the `knownGap` marker is removed |
| `NOT_RUN` | No SQL engine. Not a pass |

A failing row check (`r01`–`r13`) points at the adapter.

### Identity situations no protocol can show

Two situations make the rows disagree with who really acted, whatever the adapter does. `identity-limitation.ts` predicts exactly where each row lands, and a disagreement counts as `KNOWN_GAP` only when the rows or the answer equal that prediction; anything else is `FAIL`. `r12` and `r13` are never known gaps.

| Situation | Protocols | Where the rows land |
|---|---|---|
| Phone handed over without `reset()` | all | The next person's calls before their login land on the previous account. Their login's identify edge loses to the owner's earlier one (Segment, PostHog). On Mixpanel, `identify(B)` sends account A as `$anon_distinct_id` and links nothing ([sdks.md](../../docs/guides/sdks.md), "Always call `reset()` on logout") |
| Browser linked by the backend alone | PostHog, PostHog v1 | posthog-python `capture()` has no anonymous-ID field and PostHog has no `observed` edge, so the browser stays a separate anonymous person. Segment (`anonymousId`) and Mixpanel (`$device_id` + `$user_id`) merge it through the `observed` edge |

One more consequence is modelled per question: on Mixpanel, an account-switching `$identify` row has no `anonymous_id`, so the guide's session fallback (`q13`) counts one extra session per such login. A failing question whose row checks pass points at the SQL guide, or at something the row checks do not look at (`context`, `traits`, the promoted web columns).

## Extending it

**A protocol, or a new generation of an SDK** (Mixpanel; PostHog Capture v1). Add `renderers/<name>.ts` exporting a `QualityRenderer` and list it in `renderers/index.ts`. Nothing else changes: the scenario, the row checks and the questions are shared. A renderer states:

- `writeKey` and `projectId`: a key from `harness/credentials.json`. All senders of the scenario must land in one project.
- `delivery`: how each kind of device batches calls.
- `render(batch)`: the request. Start from a recorded event (`recordedEvent(fixture, pick)`) so the shape stays the real SDK's. Each event's ID must end with the call's `mid`; if the adapter does not keep the client's ID, set `midOf(row)`.
- `traits`: what the protocol does not send (today: a session ID), so a question can choose its SQL.

Two renderers may share a protocol and a project, for example `posthog` (legacy `/batch/`) and a Capture v1 one: each is replayed and evaluated on its own.

**A question.** Append to `QUESTIONS` in `questions.ts`: the SQL as the guide would have it written, and `expected`, computed from the scenario. If the question cannot be answered correctly yet, give it a `knownGap` referencing the tracking issue, so the gap stays visible and the marker cannot outlive the fix.

**A situation** (say, a logout without an SDK reset). Add it to `buildScenario`. Every renderer then has to say what its SDK sends in that situation, and every expectation is recomputed from the new truth.

When you change a renderer, check that the check still bites: break something on purpose and see it fail. Replacing the corrected time with the client's own (`packages/core/src/time.ts`) fails `r09`, `r10` and the daily counts; this was tried on 2026-12-09.

## The same SQL on live Basin SQL

`pnpm harness quality-basin` runs every question and every ```sql block of `docs/guides/sql-guide.md` on a live instance's Basin SQL and on DuckDB over the same rows, and reports where the engines disagree (`basin.ts`). It sends live traffic and reads a live bucket, so it runs only by hand, on a disposable instance, with the cost approval and the one-deployment-at-a-time rule of AGENTS.md. It never runs in CI.

```bash
pnpm harness quality-basin replay --ingest-url https://<ingest worker> --out DIR --confirm-live [--persons 120]
# wait for the Pipelines flush
BASIN_ACCOUNT_ID=... BASIN_BUCKET=... BASIN_SQL_TOKEN=... pnpm harness quality-basin query --out DIR
```

`replay` moves the scenario so its 21 days end before today and sends it through the Worker. It cannot keep the timeline: requests go out in minutes, so `sent_at` correction moves times, and the country is the sender's. So `query` compares engine against engine, not against the simulation: it reads the stored rows back with Basin SQL into `DIR/<protocol>/events.jsonl` and `edges.jsonl`, runs the SQL on both engines, and writes `basin-report.json`. Both engines get the same `now()`: it is replaced by one UTC timestamp literal per protocol (`pinNow`), and DuckDB runs with `TimeZone = 'UTC'`, so a rolling window cannot move between the two calls or by the local offset. Each query is `same`; `same_up_to_ties` (an `ORDER BY ... LIMIT n` query that returned `n` rows out of more, where only rows at the last row's sort key differ; DuckDB also runs the query without its `LIMIT`, and every such row must be in that result); `approx` (only output columns that are an `approx_distinct(...)` call differ, each within `max(1, ceil(3%))` of the exact count, since Basin SQL estimates it; grouping keys and every other number must be equal); `basin_error` (SQL that Basin SQL refuses); `duckdb_error`; `both_error`; or `value_mismatch`. Only the last four count as discrepancies. `sql-shape.ts` reads the output columns and sort keys; where it cannot, the comparison is exact. Guide blocks that are not a single statement (`INSTALL iceberg;`, templates) are listed as skipped. Exit: `0` the engines agree, `1` a discrepancy or a failed step, `2` credentials or `uv` missing (not run). An unknown `--protocol`, or one without a completed replay, is also `1`.

A protocol counts as replayed only when every request was answered `200`. Otherwise `replay` exits `1`, and the next `replay` into the same `DIR` sends that protocol again as a whole. Rows stored the first time are then stored twice, which both engines see alike. DuckDB uses the stored `__ingest_ts` of the dump; only the offline check's rows, which have none, get `received_at` plus 2 seconds.

### Live run, 2026-12-10 (issue #67)

One disposable instance (`hapsu init --disposable --label q67`), 120 persons, default seed, all four protocols.

- **Replay:** 10,028 requests, every one `200` (segment 2,509; posthog 2,440; posthog-v1 2,440; mixpanel 2,639). The resumable replay with `--concurrency` came out of this run: the first, sequential attempt hit the 1-hour limit after Segment.
- **Stored rows read back:** 13,918 events and 668 identity edges across the four projects.
- **Comparison:** 45 queries per protocol (21 questions and 24 runnable guide blocks; the one skipped block is a fragment), 180 in all. 0 discrepancies: 137 `same`, 4 `same_up_to_ties` (`guide-L738`), and 39 `approx`. Every `approx` comes from `approx_distinct`: Basin SQL returned 2,903 for an exact 2,889, and 96 for 97.
- **Empty results:** 8 guide blocks per protocol (32 of the 137 `same`) returned no rows on either engine, because they filter on example dates, events, IDs, traits or a protocol (RevenueCat) that the scenario does not have. For `guide-L146`, `L176`, `L251`, `L276`, `L314`, `L334`, `L406` and `L429` the run shows only that Basin SQL accepts the SQL.
- **Rechecked offline after review:** the comparison rules were tightened after the instance was deleted (ties proven against the result without the `LIMIT`, the tolerance limited to `approx_distinct` columns, the stored `__ingest_ts` in DuckDB). The saved Basin SQL results were compared again with DuckDB over the saved rows: none of the 180 verdicts changed.
- **Fixes the live run found:**
  - **Mixpanel `q12` failed on Basin SQL** with `400 40004 Invalid function 'regexp_extract'`. It now reads the company with `split_part`, which both engines run.
  - **The guide said `approx_distinct` was exact**, which the live counts contradict. It now says the result is an estimate, and to use `COUNT(DISTINCT)` where an exact number matters.
  - **The DuckDB side ran `now()` in local time,** 9 hours off on the run machine. It is now pinned (see above).
- **Teardown:** `hapsu teardown` returned `ok: true` and `leftovers: []`, deleting 24 resources. Afterwards the account's workers, R2 buckets, pipelines, streams, sinks and Access apps matched the pre-run inventory exactly.

## The same questions, asked of an agent

Hapsu's users are agents, so the documented SQL passing is half the answer: an agent must also arrive at that SQL from the docs alone. To test that:

1. `pnpm harness quality --protocol <p> --out <dir>`.
2. Give a fresh agent only `docs/guides/sql-guide.md`, the `--sql` command above, the project ID and the data period (2026-11-09 to 2026-11-30 UTC). It must not see this directory.
3. Ask it the questions in `questions.ts` by their titles, and ask what in the guide was missing or misleading.
4. Compare its answers with `want` in `<dir>/report.json`.

On 2026-12-09 two agents (one per protocol) answered 12 questions each and got all 24 right; both found the "Latest user traits" gap on their own.

## What it does not show

- **Basin SQL**, unless the live run above is made (last made on 2026-12-10). The SQL runs on DuckDB with the guide's functions emulated. DuckDB accepts more than Basin SQL, and nothing here measures scan cost. `json_get_float` is emulated as reading whole numbers too, matching the guide's guidance (verified on live Basin SQL in the 2026-12-10 run).
- **SDK behaviour the recordings lack.** Events are shaped from the fixtures and from what `scenario.ts` assumes the SDKs do. A wrong assumption there is a wrong test.
- **Requests the Worker does not accept at all.** An SDK version that posts to another endpoint has no renderer until someone writes one; `pnpm harness drift` is the check that notices new SDK versions.
- **Other SDKs and hand-written clients** of the same protocols.
