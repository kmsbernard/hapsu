# Synthetic data generator (P1)

`generate.py` writes `events` and `identity_edges` rows in the canonical schema, in the shape
the ingest Worker and Basin Pipelines stored them under normalization version 1 (see
"Differences from the current mapping" at the end), for PoC 1–3 and M6. It is local-only:
it never talks to Cloudflare.

- Columns, Arrow types, required flags and enum values are read at runtime from
  `packages/schema/tables/*.json`. A column the generator does not know, or an enum value the
  schema does not allow, stops the run (`schema drift: ...`).
- Same flags and seed give byte-identical Parquet files and `ground_truth.json`, whatever
  `--workers` is.
- `ground_truth.json` is computed while rows are generated, from the generator's own integer
  state, not by querying the files. The tests recompute every number from the Parquet files with
  DuckDB using the SQL below.

## Commands

```bash
# 10k-row smoke run
uv run --script poc/lib/generate/generate.py --rows 10000 --users 1000 --months 1 \
  --out poc/.state/gen-smoke

# PoC 1 full run (300M distinct events, 1M users, six months from 2026-05-01)
uv run --script poc/lib/generate/generate.py --rows 300000000 --users 1000000 \
  --out /data/hapsu-poc1 --workers 8

uv run --script poc/lib/generate/generate.py --validate poc/.state/gen-smoke  # exit 1 on failure
uv run --script poc/lib/generate/generate.py --profile poc/.state/gen-smoke   # bytes per row
uv run --script poc/lib/generate/generate.py --hash poc/.state/gen-smoke      # content hash

# Tests (no network once uv has cached the pinned packages)
uv run --script poc/lib/generate/test_generate.py
```

`poc/.state/` and `*.parquet` are git-ignored.

## Flags

| Flag | Default | Meaning |
|---|---|---|
| `--rows` | 1,000,000 | Distinct events (distinct `event_id`). Duplicates are added on top. |
| `--users` | 20,000 | People. Each has 1–2 own devices (one anonymous ID per device). |
| `--start-date` | 2026-05-01 | First `day(__ingest_ts)`, UTC. |
| `--end-date` | start + `--months` | Exclusive last day. |
| `--months` | 6 | Used when `--end-date` is absent. |
| `--dup-rate` | 0.01 | Duplicate rows = `round(rows × dup-rate)`, exactly. |
| `--seed` | 1 | Seed for everything except the catalog (event names, property keys), which is fixed. |
| `--out` / `--overwrite` | `poc/.state/generate` | Output directory. `--overwrite` deletes it only if it holds a previous run. |
| `--workers` | min(8, CPUs) | Processes; one day is one unit of work. Does not change output. |
| `--project-id` | `hapsu-poc` | Single project for every row. |
| `--posthog-share` | 0.5 | Share of people whose app uses PostHog (the rest use Segment). |
| `--identify-rate` | 0.6 | Share of people who ever log in. |
| `--shared-devices` | max(5, users/500) | Shared-device pairs (Segment). |
| `--cycles` | max(5, users/2000) | PostHog user→user re-identification cycle pairs. |
| `--alias-cases` | max(5, users/2000) | Segment alias decoys; PostHog `$create_alias` gets half as many. |
| `--tie-share` | 0.25 | Share of shared-device pairs whose two identify edges have the same `received_at`. |
| `--posthog-legacy-properties` | off | Also keep PostHog device `$` keys in `properties` (the "before" side of PoC 1 item 4). |
| `--target-file-mb` | 128 | Roll to a new Parquet file once this many bytes are written. |
| `--row-group-rows` | 65,536 | Rows per row group. |
| `--compression` | zstd | Parquet codec. |
| `--schema-dir` | `packages/schema/tables` | Schema JSON location. |
| `--json-sample` | 200 | `--validate`: JSON values fully parsed per column per batch (all values get a cheap `{…}` check). |

The run fails early if `--rows` is too small to hold the identity events of `--users` on some
day. For small tests, use roughly 10+ rows per user.

## Output

```text
<out>/
  events/__ingest_ts_day=2026-05-01/part-00000.parquet
  events/__ingest_ts_day=2026-05-02/part-00000.parquet
  events/__ingest_ts_day=2026-05-02/carry-from-2026-05-01-00000.parquet   # late duplicates
  identity_edges/__ingest_ts_day=2026-05-01/part-00000.parquet
  ground_truth.json        # deterministic
  generation_stats.json    # timing and sizes (not deterministic)
```

- One directory per `day(__ingest_ts)` (UTC), named after the Iceberg partition field Day 0
  observed (`__ingest_ts_day`). Within a file, rows are sorted by `__ingest_ts`, as Pipelines
  writes them in arrival order.
- Arrow schema: system column `__ingest_ts` first, then the fields in schema-JSON order.
  `timestamp` → `timestamp[us]` with no zone and UTC values (Iceberg `timestamp`, which Day 0
  check 2 reported for all four time columns). `json` → `string`. `int32` → `int32`. Required
  columns are non-nullable.
- Days are written in a streaming way: 30-minute slices are generated, sorted and appended to
  row groups. Peak memory per process stays under 1 GB at 1.65M rows/day with 1M users.

## Data model

**People and devices.** Each person has a protocol (Segment or PostHog), an activity weight
(log-normal), a first and last active day, and 1–2 own devices (ios 47%, android 47%,
web 6%). Each device has one anonymous ID (UUID). Daily volume grows from 0.75× to 1.25× over
the range, with +12% on weekends and a diurnal curve peaking at 12:00 UTC (21:00 KST).

**Identity.** 60% of people log in. The first login on the primary device happens within an
hour (30%) or after an exponential delay (mean 3 days); a second device logs in about a week
later. Events with `occurred_at` before the device's login are anonymous; after it, they carry
the account ID. Segment RN re-sends `identify` about twice more per device later on, and each
re-send emits another edge (brief 6.3 send condition ①). Identity edges (`identify`, `observed`,
`alias`) total about 1.2–1.5 per person at the defaults.

**Row shapes, per the brief 6.3 mapping table.**

| | Segment | PostHog |
|---|---|---|
| client, before login | `distinct_id`=anon, kind `anonymous`, `anonymous_id`=anon | `distinct_id`=anon; kind `anonymous` with `anonymous_id` if `$is_identified` is sent (70% of PostHog people), otherwise `unknown` with both IDs NULL |
| client, after login | `distinct_id`=user, kind `user`, `user_id` and `anonymous_id` both set | `distinct_id`=user; kind `user` + `user_id` if `$is_identified` is sent, otherwise `unknown`, `user_id` NULL |
| server (Python SDK) | `platform='server'`, device columns and `country_code` NULL, kind `user`; 20% of backends also pass `anonymousId` → one `observed` edge per (anon, user) pair per day, standing in for the isolate LRU | `platform='server'`, device columns NULL, kind `unknown`, `user_id` NULL |
| direct HTTP (3% of server calls) | `sdk_name` NULL, `platform='unknown'`, `event_id` `h1:` when `original_at` exists, else `r1:` | same |
| identify | `$identify`, edge `identify` anon→user | `$identify` with `$anon_distinct_id`, edge `identify` |
| other | `screen` (18% of mobile), `page` (25% of web, 10% unnamed → `view_name` NULL), `group` (0.2%) with `context.groupId` | `$screen`, `$pageview` with `$current_url`…, `$groupidentify` |

`context` uses Segment paths for both protocols. PostHog `properties` carry the non-allowlisted
`$` keys a real RN payload has (`$session_id`, `$is_identified`, `$network_*`, feature flags,
`$process_person_profile`, sometimes `$groups` / `$set_once`). `session_id` is set on PostHog
client rows only, stable per device per 30 minutes. About 1% of client rows have
`country_code` NULL (the `T1`/`XX` case).

**Events and properties.** 200 track names (40 objects × 5 actions, Zipf popularity) plus the
five fixed names of the other kinds. Each track name has 3–9 keys from a pool of 40 (strings,
ints, floats, bools, nested objects; `coupon` is JSON `null` 70% of the time). The funnel and
revenue events have fixed keys. Server events come from the 40 names whose object is
order/payment/subscription/refund/delivery/plan/account/ticket.

**Time.** For each row the generator draws `__ingest_ts` within the day, then
`received_at = __ingest_ts − U(1 s, 150 s)` (log-uniform), then picks a `time_basis` outcome and
builds raw `original_at`/`sent_at` (millisecond precision, client clock skew) that produce that
outcome under the brief's decision table:

| time_basis | share (client rows) | how it is built |
|---|---|---|
| corrected | 96.5% | `occurred_at = received_at − (sent_at − original_at)`; delay 5 ms–30 s (75%), up to 2 h (20%), up to 3 d (4.5%), up to 29.9 d (0.5%) |
| client | 2% | no `sent_at`; `occurred_at = original_at`, 5% of them up to 4 min 50 s in the future |
| received / invalid | 0.4% each | `original_at` NULL, `occurred_at = received_at` |
| reset_future | 0.4% | `sent_at < original_at`, or no `sent_at` and `original_at > received_at + 5 min` |
| reset_past | 0.3% | corrected time older than `received_at − 30 d` |

PostHog Python rows are 64% `client` (no `sent_at`), since its key name is still unverified
(PoC 5). Invariants that `--validate` checks on every row:

- `received_at − 30 d ≤ occurred_at ≤ received_at + 5 min`;
- `0 ≤ __ingest_ts − received_at < 10 min`. The brief does not state this bound, but the
  pruning rule `__ingest_ts >= a − 5 min AND __ingest_ts < b + 30 d + 10 min` is only safe if
  it holds;
- `day(__ingest_ts)` equals the partition directory;
- `original_at` is NULL exactly when `time_basis` is `received` or `invalid`.

**Duplicates.** Exactly `round(rows × dup-rate)` distinct events get one extra row with the
same `event_id` and identical payload (`properties`, `occurred_at`, IDs). Each slice that has
purchases duplicates at least one of them, so duplicated purchases with identical amounts always
exist.

- 60% are *client retries*: `received_at` and `sent_at` move later by 1 s–6 h (log-uniform),
  so `occurred_at` is unchanged. Only `corrected`/`client` rows can retry, since for the other
  bases `occurred_at = received_at` would change.
- The rest are *pipeline replays*: same `received_at`, a later `__ingest_ts`, still under
  10 min.
- A copy that lands after midnight goes into the next day's partition
  (`carry-from-*.parquet`), so some duplicates cross day and month boundaries.
- A duplicated `identify` event duplicates its edge row as well.

`identity_edges.__ingest_ts` equals the source event's `__ingest_ts`.

## Ground truth definitions

All numbers in `ground_truth.json` are exact. Below, `{start}` and `{end}` are
`window.start` and `window.end` (the generated `__ingest_ts` day range, `[start, end)`), and
SQL is in the Basin SQL dialect. Every query on `events` must carry the `__ingest_ts`
guardrail. For whole-table numbers, use
`__ingest_ts >= TIMESTAMP '{start}' AND __ingest_ts < TIMESTAMP '{end}'`, which covers all
rows. It is omitted below for brevity. The test suite runs the same queries in DuckDB, with
`json_get_str(x, 'k')` replaced by `json_extract_string(x, '$.k')` and `json_get_float` by
`CAST(json_extract(x, '$.k') AS DOUBLE)`.

### Counts

| Key | Definition |
|---|---|
| `events.total_rows` | `SELECT COUNT(*) FROM events`. Always `rows + round(rows × dup_rate)`. |
| `events.distinct_event_ids` | `SELECT COUNT(DISTINCT event_id) FROM events`. Always `--rows`. One project, so this equals `COUNT(DISTINCT (project_id, event_id))`. |
| `events.duplicate_rows` | `total_rows − distinct_event_ids`. Every duplicated `event_id` has exactly 2 rows. |
| `…_client_retry` / `…_pipeline_replay` | Duplicated `event_id`s whose two rows have different / equal `received_at`. |
| `…_in_next_day_partition` | Copies whose `day(__ingest_ts)` is the day after the original's. |
| `events.rows_by_ingest_day` | `SELECT CAST(__ingest_ts AS DATE), COUNT(*) FROM events GROUP BY 1`. Same key in `identity_edges`. |
| `events.distinct_event_ids_by_ingest_day` | `COUNT(DISTINCT event_id)` per day. |
| `events.by_ingest_month` | `rows` and `COUNT(DISTINCT event_id)` per `date_trunc('month', __ingest_ts)`. The monthly distinct counts add up to more than the global count when a copy crosses a month boundary: this is the over-count to watch for in month-split execution (work plan, PoC 1 item 3). |
| `events.rows_by_source_protocol` / `_time_basis` / `_event_kind` | `COUNT(*) GROUP BY` that column. |
| `events.distinct_distinct_ids` | `SELECT COUNT(DISTINCT distinct_id) FROM events`. |
| `events.distinct_persons_merged` | `COUNT(DISTINCT COALESCE(r.to_id, e.distinct_id))` over all events, joined to `resolved` (below). |
| `identity_edges.total_rows`, `rows_by_edge_type` | `COUNT(*)`, `COUNT(*) GROUP BY edge_type`. |
| `identity_edges.from_ids_with_edges` | `SELECT COUNT(*) FROM first_edge`. |
| `identity_edges.resolved_from_ids` | `SELECT COUNT(*) FROM resolved`. |
| `identity_edges.excluded_by_not_in` | The difference: `from_id`s dropped because they also appear as a `to_id` (the cycle members). |

### Identity resolution (brief 6.3 standard CTE)

```sql
first_edge AS (
  SELECT project_id, from_id, to_id FROM identity_edges
  WHERE project_id = 'hapsu-poc' AND edge_type IN ('identify', 'observed')
  QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, from_id ORDER BY received_at, to_id) = 1
),
resolved AS (
  SELECT project_id, from_id, to_id FROM first_edge
  WHERE from_id NOT IN (SELECT to_id FROM identity_edges WHERE project_id = 'hapsu-poc')
)
```

- Ties on `received_at` are broken by `to_id` in byte order.
- The `NOT IN` subquery uses every edge type, including `alias`.
- Resolution is one hop, uses all edges regardless of time, and is not limited to the funnel
  window.

### Funnel (`funnel.raw_distinct_id`, `funnel.merged_person`)

The three steps are `product_viewed` with `json_get_str(properties, 'category') =
'electronics'`, then `product_added`, then `order_completed`. An actor reaches step *k* if
it has step events `e1, …, ek` with `occurred_at(e1) ≤ … ≤ occurred_at(ek)`, all with
`occurred_at ∈ [{start}, {end})`.

- There is no conversion window.
- Equal timestamps count as ordered. The generator injects same-`occurred_at`
  `product_viewed`/`product_added` pairs, so `>` instead of `>=` gives a different answer.
- Rows with `occurred_at` before `{start}` are excluded even though they were ingested in range.
- Duplicates need no special handling: copies have the same actor and `occurred_at`. The test
  suite also checks the numbers on one row per `event_id`.
- Raw: actor = `distinct_id`. Merged: actor = `COALESCE(resolved.to_id, distinct_id)`.

```sql
WITH first_edge AS (...), resolved AS (...),
a AS (
  SELECT COALESCE(r.to_id, e.distinct_id) AS actor,   -- raw: e.distinct_id, no join
         e.event_name, e.occurred_at, e.properties
  FROM events e
  LEFT JOIN resolved r ON r.project_id = e.project_id AND r.from_id = e.distinct_id
  WHERE e.project_id = 'hapsu-poc'
    AND e.occurred_at >= TIMESTAMP '{start}' AND e.occurred_at < TIMESTAMP '{end}'
    AND e.__ingest_ts >= TIMESTAMP '{start}' - INTERVAL '5 minutes'
    AND e.__ingest_ts <  TIMESTAMP '{end}' + INTERVAL '30 days' + INTERVAL '10 minutes'
    AND e.event_name IN ('product_viewed', 'product_added', 'order_completed')
),
s1 AS (SELECT actor, MIN(occurred_at) AS t1 FROM a
       WHERE event_name = 'product_viewed'
         AND json_get_str(properties, 'category') = 'electronics'
       GROUP BY actor),
s2 AS (SELECT a.actor, MIN(a.occurred_at) AS t2 FROM a JOIN s1 ON a.actor = s1.actor
       WHERE a.event_name = 'product_added' AND a.occurred_at >= s1.t1 GROUP BY a.actor),
s3 AS (SELECT DISTINCT a.actor FROM a JOIN s2 ON a.actor = s2.actor
       WHERE a.event_name = 'order_completed' AND a.occurred_at >= s2.t2)
SELECT (SELECT COUNT(*) FROM s1) AS step1, (SELECT COUNT(*) FROM s2) AS step2,
       (SELECT COUNT(*) FROM s3) AS step3
```

Taking the earliest step-1 time, then the earliest step-2 time after it, finds an ordered
sequence whenever one exists, so this query matches the definition. The `COUNT(DISTINCT …)`
form and `approx_distinct` give the same or approximate results on the same `a`.

### Revenue (`revenue.*`)

`revenue` in `order_completed` properties is a JSON number with two decimals, from a
12-amount catalog, so equal amounts repeat across real purchases. Its currency is ignored. The
exact comparison is in integer cents:

```sql
-- sum_cents_dedup, purchase_distinct_event_ids
SELECT SUM(CAST(ROUND(json_get_float(properties, 'revenue') * 100) AS BIGINT)), COUNT(*)
FROM (SELECT * FROM events WHERE event_name = 'order_completed'
      QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id ORDER BY received_at) = 1)
-- sum_cents_naive, purchase_rows: the same without QUALIFY (counts duplicates)
```

`sum_dedup` is the same number as a decimal string. `ROUND(SUM(json_get_float(...)), 2)`
should equal it at these magnitudes, but floating-point summation order is up to the engine,
so the cents form is the pass criterion. `duplicate_purchase_rows = purchase_rows −
purchase_distinct_event_ids`. There is no time filter: all purchase rows count.

### Hard identity cases (`hard_cases`)

All lists are complete and derived from the emitted edges.

- `shared_devices`: anonymous `from_id`s with at least two distinct `to_id`s among
  `identify`/`observed` edges. Each entry gives every linked `to_id` with its first
  `received_at`, `same_received_at_tie` (two or more `to_id`s share the earliest
  `received_at`), and `resolved_to_id` (what `resolved` returns). These come from user B
  logging in on user A's device without a reset: Segment keeps `anonymousId` across identify
  calls. In tie cases both identify calls arrive in one batch.
- `cycles`: unordered pairs `{a, b}` of account IDs with both `a→b` and `b→a` standard edges.
  These come from PostHog account switching without a reset (`$identify` B with
  `$anon_distinct_id` A, later the reverse). `a_resolves_to` and `b_resolves_to` are the IDs
  themselves, since `NOT IN` removes both.
- `alias_edges`: every distinct (`from_id`, `alias_to_id`) alias edge, with the standard
  resolution of `from_id`.
  - For Segment decoys, the alias edge (`anon → legacy_N`) is the earliest edge of that
    `from_id`, so a merge that forgot `edge_type IN ('identify', 'observed')` would map the
    anonymous ID to `legacy_N` instead of the real user.
  - PostHog `$create_alias` rows link `properties.alias` (`legacy_N`) → `distinct_id`.

## Measured throughput

Measured on a 10-core Apple Silicon laptop (24 GB RAM), zstd, pyarrow 22.

| Run | Workers | Generation time | Rows/s | Disk |
|---|---|---|---|---|
| 1.01M rows, 20k users, 184 days | 8 | 4.9 s | 205k (per-slice overhead dominates at 5.5k rows/day) | 158 MB, 156 B/row |
| 10.1M rows, 100k users, 184 days | 8 | 16.6 s | 610k | 1.52 GB, 150 B/row |
| 11.7M rows, 1M users, 7 days (300M-run density: 1.65M rows/day) | 7 | 17.2 s | 680k | 1.98 GB, 170 B/row; peak RSS 0.84 GB per process |

Bytes per row by protocol (`--profile`, 1M-row run). "Uncompressed" is the sum of value bytes:
string lengths plus 8 per timestamp and 4 per int.

| Group | Rows | Uncompressed B/row | of which properties | of which context | Parquet (zstd) B/row |
|---|---|---|---|---|---|
| segment / all | 501,850 | 855 | 113 | 501 | 110 |
| segment / client | 473,647 | 883 | 111 | 528 | 111 |
| segment / server | 28,203 | 372 | 138 | 55 | 91 |
| posthog / all | 508,150 | 974 | 333 | 398 | 135 |
| posthog / client | 476,523 | 1,014 | 344 | 421 | 138 |
| posthog / server | 31,627 | 372 | 160 | 54 | 82 |
| posthog / client, `--posthog-legacy-properties` | 476,523 | 1,397 | 726 | 421 | 155 |

Compression is about 7–8×, in line with the brief 6.8 assumption.

These are stored-row sizes after normalization. Brief 6.8 assumes about 1 KB per event for
Segment and 2–3 KB for PostHog RN, which describes the raw SDK payload, where PostHog repeats
its device `$` keys in every event. The legacy variant above puts those keys back into
`properties`.

Extrapolation, at 8 workers on this machine and 150–170 B/row:

| Target | Generation | Disk |
|---|---|---|
| 100M distinct events (101M rows) | about 3 min | 15–17 GB |
| 300M distinct events (303M rows) | about 8–9 min | 45–52 GB |

`--validate` is single-process. It took 7.8 s for the 10.1M-row run (about 1.3M rows/s, so about
4 minutes for 300M rows), with the default 200 fully parsed JSON values per column per batch.

## Differences from the current mapping

The generator reproduces the rows of normalization version 1, with the 30-column physical
schema. It was not rewritten for version 2, so that PoC 1-3 data, ground truth and the
recorded goldens stay comparable. A real version 2 Worker differs in these ways:

- `page_host`, `page_path` and `referrer_host` are NULL on every generated row. The Worker
  fills them for web events (and for server page calls that state a page).
- Generated `context` keeps `geo` and `current_view_name` at its root and PostHog's device
  class under `device.type`. The Worker writes `hapsu.geo`, `hapsu.current_view_name` and
  `hapsu.device_class`.
- Generated PostHog web rows keep `$current_url` and the UTM keys in `properties`. The Worker
  moves them to `context.page` and `context.campaign`.
- Generated PostHog group events keep `$group_type`, `$group_key` and `$group_set` in
  `properties`. The Worker moves them to `context` and `traits`.
- `normalization_version` is 1.

None of this changes row counts, identity edges or the queries PoC 1-3 measure. Row sizes
differ slightly (an estimate, not measured), and the web columns' fill rate and scan cost
cannot be measured from generated data. Use recorded SDK payloads (apps/ingest/test) for anything that
depends on the mapping itself.
