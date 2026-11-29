# PoC 2 — Pipelines soak harness (task P3)

Brief 6.8, PoC 2: at least 24 hours of 50 events/s with 1,000 events/s bursts into both streams
through the real `hapsu-ingest` Worker, with schema violations, gzip bombs, bodies over 5 MB and
`send()` failures injected and Worker deploys during traffic. Pass criteria: no acknowledged
event lost, query visibility p95 < 150 s, no schema-violating record reaching Pipelines (the
Worker isolates them first), stable CPU ms per request.

The harness has been built and rehearsed against `wrangler dev` only. **No Cloudflare resource
was created and the 24-hour run has not happened.** "Before the real run" below lists what the
lead provides.

## Commands

```bash
N="node --experimental-transform-types --no-warnings"     # Node 22.12+, after pnpm install
$N poc/2/soak.ts start  [--short] [--set key=value ...]   # new run; prints its run directory
$N poc/2/soak.ts resume --run-dir poc/.state/p2/<run>     # continue an interrupted run
$N poc/2/soak.ts verify --run-dir poc/.state/p2/<run> [--out poc/2] [--no-sql]
$N poc/2/soak.ts all    [--short]                         # start, wait out the late margin, verify
```

- `start` creates `poc/.state/p2/<run-id>/` (`run.json`, `ledger.jsonl`, `tail.jsonl`) and runs
  in the foreground until the schedule is done and every request is final. Ctrl-C (or SIGTERM)
  finishes in-flight requests, writes a `stop` record and exits; `resume` continues the same run
  (same run ID and seq counters, unanswered attempts resent, no catch-up for the downtime, which
  the report states). Use `nohup`/`tmux` for the 24-hour run.
- `verify` reconciles against the tables and writes `report.json` and `report.md` (Korean,
  verdict first) to `poc/2/` for a full run, or to the run directory for `--short`. Run it at
  least `lateMarginS` (30 min) after the last request; `all` waits for that itself.
- Exit code: 0 for `GO_POC2*` / `REHEARSAL_OK`, 1 otherwise.
- `--short`: 10 minutes, 10 events/s steady, one 30 s burst at 300 events/s, every fault once
  (one every 40 s), one deploy. A rehearsal, never a gate verdict (`REHEARSAL_OK` /
  `REHEARSAL_ISSUES`).
- `--set` overrides any `RunConfig` field (lib/config.ts), JSON-parsed:
  `--set steadyRate=50 --set burstRate=1000 --set durationS=90000 --set 'faultKinds=["gzip_bomb"]'`.

The harness creates no Cloudflare resources and cleans up after itself on any exit: child
processes (deploy, tail, send-failure commands) are stopped, the ledger is flushed. The only
optional resource-creating piece is `sendfail/sendfail.sh`, which uses `provision.py` (below).

## Inputs (environment only)

| Variable | Needed for | Notes |
|---|---|---|
| `P2_INGEST_URL` | start | Staging ingest base URL, e.g. `https://hapsu-ingest-staging.<sub>.workers.dev` |
| `P2_WRITE_KEY` | start | A write key in the staging `INGEST_WRITE_KEYS`, mapped to `P2_PROJECT_ID` |
| `P2_FLOOD_WRITE_KEY` | byte-limit fault | A **second** key mapped to the same project, so the byte flood never limits the main key. Without it the fault is skipped |
| `P2_PROJECT_ID` | start, verify | Project of both keys; dedicate one to the soak (e.g. `p2soak`) |
| `P2_DEPLOY_CMD` | deploys | Shell command that redeploys the staging Worker, e.g. `pnpm --filter @hapsu/ingest exec wrangler deploy --env staging`. Without it deploys are recorded as skipped |
| `P2_TAIL_CMD` | log counters, CPU fallback | e.g. `pnpm --filter @hapsu/ingest exec wrangler tail --env staging --format json --ip self` |
| `P2_SENDFAIL_URL`, `P2_SENDFAIL_BREAK_CMD`, `P2_SENDFAIL_RESTORE_CMD` | send-failure fault | See "send() failure" |
| `CF_ACCOUNT_ID` | verify, probes | Never written to any file or report |
| `P2_SQL_TOKEN` (or `CF_API_TOKEN`) | verify, probes | Basin SQL token (R2 Admin Read is enough for queries) |
| `P2_BUCKET` (or `HAPSU_STACK_BUCKET`), `P2_NAMESPACE` (default `hapsu`) | verify, probes | Catalog bucket and namespace of the staging tables |
| `CF_API_TOKEN` | CPU and drop metrics | Needs **Account Analytics: Read** (GraphQL) |
| `P2_WORKER_SCRIPT` | CPU metrics | Script name, e.g. `hapsu-ingest-staging` |
| `P2_PIPELINE_IDS` | drop metrics | Comma-separated pipeline IDs; empty = all pipelines in the account |

Secrets are only read from the environment. Every line the harness logs and every file it writes
passes through a redactor holding the write keys, tokens and account ID.

## Design

### Load generator (lib/generator.ts, lib/payloads.ts)

- Node's fetch (undici, keep-alive) in one process. At the target load it sends about
  2 requests/s steady and 15 requests/s in a burst (mean batch 23 events steady, 50–100 in
  bursts), so no worker pool is needed. Measured against `wrangler dev` on an Apple Silicon
  laptop, ledger fsync included:

  | Rate held for 60 s | Requests | Statuses | Generator CPU | RSS |
  |---|---|---|---|---|
  | 1,000 events/s (backend batches 50–100) | 821 | all 200 | 4.4 s (7% of one core) | 150 MB |
  | 4,000 events/s (batches 90–100) | 2,531 | all 200 | 5.3 s (9%) | 160 MB |

  The ceiling was not reached; the local Worker, not the generator, is the slower side.
- Request shapes are the four pinned SDKs' as recorded in `fixtures/`: Segment RN `POST /v1/b`
  (body `writeKey`, full device context, `_metadata`), segment-analytics-python `POST /v1/batch`
  (Basic auth + body key, always gzip), posthog-react-native `POST /batch/` (`api_key`, device
  `$` keys in every event), posthog-python `POST /batch/` (half gzip). Steady traffic: 35/15/35/15%
  of requests; RN batches 1–20 events, Python 5–100; bursts are backend traffic (Python, 50–100).
  Over a full run about a quarter of requests, carrying about half of the events, are gzip. Event names, property keys and devices come from
  `poc/lib/generate/generate.py`'s catalog (lib/catalog.ts). 2% of events are identify events
  with both IDs, each of which must produce exactly one `identity_edges` row. Python events carry
  only `userId`, because a non-identify event with both IDs produces an `observed` edge whose
  suppression depends on the isolate's LRU, which the ledger cannot predict.
- `test/harness.test.ts` runs bodies of every profile, plain and gzip, through the real Worker
  adapters and the send-layer validator: IDs kept, edges as expected, broken events quarantined,
  every row valid for the stream schema.
- Probes: one event every 20 s (every third is a PostHog `$identify`, so `identity_edges`
  freshness is measured too), sent ahead of queued traffic.
- The schedule (rate, bursts every hour for 30 s from minute 15, faults every 20 minutes cycling
  through all kinds, deploys every 3 hours from 2 h 7.5 min) is a pure function of the config and
  wall time since start, so a restarted generator lands at the same place.

### Ledger and loss accounting (lib/ledger.ts, lib/state.ts, lib/reconcile.ts)

- Every event carries `messageId`/`uuid` = `<run>-<lane>-<seq, 10 digits>` (e.g.
  `p2k3x9qa-e-0000123456`), kept as `event_id` by the Worker. Lanes: `e` traffic, `p` probes,
  `x` broken on purpose, `f` byte flood. Zero padding makes ID order equal seq order, so seq
  ranges are `event_id` ranges and a block of 10,000 seqs is a fixed-length prefix.
- `ledger.jsonl` is append-only. A request's `req` record (its seq ranges, profile, identify
  offsets, creation time) and `att` record are fsynced before any byte is sent; the answer's
  `res` record (status, error code) is fsynced before the generator acts on it. Bodies are not
  stored: they are a deterministic function of the run seed and the `req` record, so a retry
  resends the same events (new `sentAt`), as an SDK does. A torn last line is ignored.
- **Acknowledged** = at least one attempt answered 2xx. 429 (limited as designed), 503, other
  5xx, timeouts and connection errors are not acknowledged; traffic is retried like an SDK
  (Retry-After for 429, exponential backoff up to 30 s, at most 15 attempts within 1 hour, then
  `abandoned`). Non-429 4xx on valid traffic is a failure of its own (C13).
- Categories per event: `acked_present`, **`acked_missing` (loss, must be 0)**, `acked_late`
  (present only after the late margin), `not_acked_present` (allowed by at-least-once),
  `not_acked_absent`, `unexpected_ids` (in the run's ID space but never sent). Duplicates =
  rows − distinct IDs, split into IDs the harness itself sent more than once and IDs sent once
  (duplicated after the Worker), reported against the brief's 1% threshold (above it is WARN,
  not FAIL: it triggers the v1+ scale module, not a PoC failure). Fault lanes: every `x` event
  absent and every good event in the same acknowledged batch present; `f` events present only
  for 2xx requests.
- Reconciliation queries (all through the product's `guardSql`; tested):
  1. Blocks are grouped into at most 1 hour of send time (≤ 50 blocks). One query per group:
     `COUNT(*)` and `COUNT(DISTINCT event_id)` per `substr(event_id, 1, 17)`, bounded by
     `__ingest_ts` (first send − 10 min, last send + 30 min), `project_id` and the group's ID range.
  2. A block whose distinct count equals the seqs sent is settled (the ID range admits nothing
     else). Others are listed per ID (≤ 10,000 rows, one page), and IDs still missing are searched
     again with no upper time bound to separate late rows from losses.
  3. Groups with duplicate rows list them (`HAVING COUNT(*) > 1`, paged); `identity_edges` is
     listed per group; lanes `x`, `f`, `p` and IDs beyond the ledger once over the run.
  At 5 M events that is about 26 count queries, 26 edge listings and a handful of drill-downs:
  **~60–80 queries, each reading only `event_id`, `project_id` and `__ingest_ts` of about one
  hour of files — under 1 GB scanned in total, under $0.01.** Exactness is tested with a fake
  engine (`test/reconcile.test.ts`): loss, late rows, harness retries, platform duplicates,
  abandoned and unacknowledged-but-stored batches, leaked `x`/`f` rows, a missing edge, rows of
  another project and IDs beyond the ledger.

### Freshness (C5)

The generator polls every 15 s for its unseen probes, both tables in one `UNION ALL` statement
(one billed query). Lag = first poll that sees the row − start of the acknowledged attempt (upper
bound; the previous poll gives the lower bound, so the resolution is 15 s). The report gives p50,
p95 and max overall, per hour and per phase (steady, burst, deploy, fault). Criterion: overall
p95 of the upper bound < 150 s and every probe seen; an hour with p95 ≥ 150 s is a WARN.

### Faults (lib/faults.ts), each asserted

| Fault | How | Expected | Checked at verify |
|---|---|---|---|
| schema_violation | 20 traffic requests carry 1–3 broken events each (missing name, missing/over-long/conflicting distinct_id, properties 40 deep, bad type) | 200 | broken absent, batch-mates present, `ingest.request.rejected` total = ledger (tail) |
| gzip_bomb | 60 MB of JSON whitespace gzipped to ~60 KB | 413 `body_too_large` | its events absent |
| oversize_plain | 5.4 MB plain body | 413 `wire_too_large` | absent |
| oversize_gzip | 5.4 MB of events gzipped | 413 `body_too_large` | absent |
| too_many_events | 1,001 events | 413 `too_many_events` | absent |
| malformed_json | truncated body | 400 `malformed_body` | absent |
| bad_gzip | `Content-Encoding: gzip` on plain bytes | 400 `bad_gzip` | absent |
| unknown_key | valid batch, unknown key | 401 | absent |
| byte_rate_limit | 80 × ~1 MB (decompressed) on `P2_FLOOD_WRITE_KEY` | some 429 `byte_limited` | 2xx ones present, 429 ones absent |
| send_failure | traffic routed to the fault Worker while broken | 503 `send_failed`, then 200 after restore | every routed request acknowledged and present |
| ip_rate_limit | rounds of 700 empty requests with an unknown key until 429 | 401 / 429 `rate_limited` | main traffic limited meanwhile is retried and present |

The IP flood also limits the main traffic from this machine for up to 10 s: those requests are
"limited as designed", retried, and must end up acknowledged and present. A fault request that
was itself limited by a previous flood is resent after Retry-After before it is judged.

### send() failure

Least invasive option, **no product-code change** (`sendfail/`): a second Worker
`hapsu-p3-sendfail` built from the same `apps/ingest/src`, with its own rate-limit namespaces.
`sendfail.sh break` creates a disposable stack with `provision.py up --task p3f`, deploys the
fault Worker with `EVENTS_STREAM` bound to that stack's stream, then deletes the stack
(`provision.py down`), so the binding points at a stream that no longer exists.
`sendfail.sh restore` redeploys it bound to the real staging stream. During the 5-minute window
the harness routes 20% of new traffic to `P2_SENDFAIL_URL`; failed requests are retried against
the same URL until restore, then must land. Traffic goes to the fault Worker only after `break`
has returned, so no acknowledged event can be accepted into the stream that is deleted.

```bash
export P2_STAGING_EVENTS_STREAM_ID=... P2_STAGING_EDGES_STREAM_ID=... P2_INGEST_WRITE_KEYS_JSON='{...}'
poc/2/sendfail/sendfail.sh setup
export P2_SENDFAIL_URL=https://hapsu-p3-sendfail.<sub>.workers.dev
export P2_SENDFAIL_BREAK_CMD="poc/2/sendfail/sendfail.sh break" P2_SENDFAIL_RESTORE_CMD="poc/2/sendfail/sendfail.sh restore"
```

Unverified and to check in the rehearsal: that `send()` to a deleted stream throws rather than
resolving. If it resolves, the Worker answers 200 for events that go nowhere. The harness reports
that as acknowledged loss on the send_failure window, which is itself a finding to raise. The
fallback is a product hook, which this task did not add:

- `apps/ingest/src/env.ts`: optional `HAPSU_FAULT_SEND_FAIL?: string`.
- `apps/ingest/src/pipeline/send.ts`, `streamsFromEnv`: when `env.HAPSU_FAULT_SEND_FAIL === "1"`,
  return `events` as `{ send: () => Promise.reject(new Error("injected send failure")) }`
  (edges unchanged), so `sendRows` reports `events_failed` and the shell answers 503.
- `apps/ingest/wrangler.jsonc`: a separate `env.staging-faults` (its own Worker name and
  rate-limit namespaces) that is the only place the var is set, toggled with
  `wrangler deploy --env staging-faults --var HAPSU_FAULT_SEND_FAIL:1` / `:0`. Staging and
  production never set it, so the branch is dead there.

Pausing the pipeline is not an option: wrangler 4.169 has no pause, and deleting the pipeline
(not the stream) leaves `send()` succeeding while records go nowhere, which tests nothing.

### Deploys (C9)

At each scheduled time the harness runs `P2_DEPLOY_CMD` while traffic keeps flowing, records
start, end and exit code, and the verifier counts acknowledged events whose request overlapped
`[start, end + 60 s]`; their loss must be 0. Statuses seen during the window (connection resets,
5xx) are in the report's status table; they are not loss because they are retried.

### CPU time, log counters and drop metrics (lib/metrics.ts)

- **CPU ms per request**: GraphQL Analytics `workersInvocationsAdaptive`
  (`quantiles { cpuTimeP50 cpuTimeP99 }`, microseconds), one query per hour of the run, filtered
  by `scriptName`. Token permission: **Account Analytics: Read**. Fallback: `cpuTime` of each
  request in the `wrangler tail --format json` capture (**Workers Tail: Read**). Stable =
  max hourly p99 ≤ 2 × median hourly p99 and max hourly p50 ≤ 1.5 × median.
- **Worker counters**: the tail capture is parsed for `ingest.request` (status, outcome,
  `rejected` by reason) and `ingest.send` (`sent_rows`, `quarantined`, outcome) of the soak
  project, and compared with the ledger. Tail samples under heavy load, so the report states its
  coverage (logged requests / attempts) and only passes C11 at ≥ 99%. Workers Logs (enabled in
  wrangler.jsonc) keeps the same lines for 7 days and can be queried in the dashboard as a check.
- **Pipelines drops**: `pipelinesUserErrorsAdaptiveGroups` (count by `errorFamily`/`errorType`:
  `deserialization` / `missing_field`, `type_mismatch`, `parse_failure`, `null_value`),
  `pipelinesOperatorAdaptiveGroups` (`decodeErrors`, `recordsIn`) and
  `pipelinesSinkAdaptiveGroups` (`recordsWritten`), per hour. Same permission, Account
  Analytics: Read; Day 0's empty answer is consistent with a token without it. An answer with
  `recordsIn = 0` is treated as "not measured", never as "zero drops".

## Cost of the 24-hour run (estimate, prices from brief 6.8 and the Workers pricing page)

Assumptions: 24.5 h of traffic, 50 events/s plus 25 bursts of 30 s at 1,000 events/s
(**5.1 M events**); mean 23 events per request in steady traffic and 75 in bursts
(**~0.2 M ingest requests**, plus ~0.02 M fault requests, 4,400 probes and their retries); about
1 KB per stored row as JSON (generate.py measures 855–1,014 B) plus ~0.3 GB of byte-flood
payload; Parquet ~150 B per row; probe polling every 15 s (5,900 queries) billed at the 10 MB
minimum each; ~80 verification queries.

| Item | Usage | Price | Cost |
|---|---|---|---|
| Workers Paid base | already paid | $5/month | $0 marginal |
| Workers requests | ~0.25 M | 10 M/month included, then $0.30/M | $0 (≤ $0.08 if the allowance is used up) |
| Workers CPU | ~0.25 M × 2–10 ms ≈ 0.5–2.5 M ms | 30 M ms/month included, then $0.02/M | $0 (≤ $0.05) |
| Pipelines sink (uncompressed) | ~5.5 GB | 50 GB/month free, then $0.06/GB (+ $0.04/GB if the `INSERT … SELECT` counts as a SQL transform) | $0 (≤ $0.55) |
| R2 storage | ~0.8 GB Parquet, ~1.5 GB with snapshots | 10 GB-month free, $0.015/GB-month | $0 (≤ $0.03 for a month) |
| R2 / Catalog operations | ~3 k files, commits, compaction | free tiers (1 M Class A, 1 M catalog ops) | $0 (≤ $0.10) |
| Basin SQL | ~60 GB billed (polling minimums) + < 1 GB verify | 10 GB free, $0.0025/GB | ~$0.13 |
| GraphQL Analytics, wrangler tail | | free | $0 |
| Upload from this machine | ~6 GB | | — |
| **Total** | | | **~$0.15, at most ~$1** |

The rehearsal (`--short`, 10 minutes) costs well under a cent. The dominant uncertainty is the
Pipelines price for this account's month: if the 50 GB free tier is already consumed, add
$0.06–0.10 per GB, about $0.55 for the run.

## Before the real run (lead)

1. A staging stack: `uv run --script poc/lib/provision/provision.py up --task p3` (bucket,
   catalog, two streams with the generated schemas, sinks, pipelines). Note the prefix; tear it
   down with `down --prefix` after `verify`.
2. `apps/ingest/wrangler.jsonc` `env.staging`: the two stream IDs instead of the placeholders
   (lead-owned product config), then `wrangler secret put INGEST_WRITE_KEYS --env staging` with
   two keys mapped to `p2soak`, and `pnpm --filter @hapsu/ingest exec wrangler deploy --env staging`.
3. Optional but needed for C7/C10: an API token with Account Analytics: Read; for C11 a token
   that can tail the Worker.
4. Optional, for the send-failure fault: `poc/2/sendfail/sendfail.sh setup` (above).
5. Rehearse: `$N poc/2/soak.ts all --short` with all variables set, and read the report.
   Approval: AGENTS.md requires a human OK with the cost estimate before the 24-hour run.
6. Run: `nohup $N poc/2/soak.ts all > poc/.state/p2/run.log 2>&1 &` (or `start` now and
   `verify --out poc/2` after 24.5 h + 30 min). If the machine or process stops, `resume`.

## Local rehearsal

```bash
# Worker: secrets from a git-ignored env file (the recommended `wrangler dev` local mode).
mkdir -p poc/.state/p2-local
printf 'INGEST_WRITE_KEYS={"p2-local-key":"p2soak","p2-local-flood":"p2soak"}\n' > poc/.state/p2-local/dev.env
(cd apps/ingest && npx wrangler dev --port 8799 --env-file ../../poc/.state/p2-local/dev.env)

# Send-failure stand-in (503 send_failed until /__restore, then forwards):
$N poc/2/local/sendfail-stub.ts 8798 http://localhost:8799

# Generator and faults against the local Worker (no tables, so C3-C7 and C12 are unmeasured):
P2_INGEST_URL=http://localhost:8799 P2_WRITE_KEY=p2-local-key P2_FLOOD_WRITE_KEY=p2-local-flood \
P2_PROJECT_ID=p2soak P2_DEPLOY_CMD='sleep 3' P2_SENDFAIL_URL=http://localhost:8798 \
P2_SENDFAIL_BREAK_CMD='curl -s -X POST localhost:8798/__break' \
P2_SENDFAIL_RESTORE_CMD='curl -s -X POST localhost:8798/__restore' \
$N poc/2/soak.ts all --short

# Whole harness including probes, reconciliation and report, with an in-memory table fed by the
# same adapters behind a proxy (restart the stub with upstream http://localhost:8797 for --sendfail):
$N poc/2/local/e2e.ts --seconds 120 [--drop 3] [--sendfail]

# Tests and checks
$N --test 'poc/2/test/*.test.ts'
npx tsc -p poc/2/tsconfig.json
npx biome check poc/2
```
