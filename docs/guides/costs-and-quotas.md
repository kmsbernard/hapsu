# Costs, Spend Bounds & Scaling

> **G2 Confirmed (2026-12-09).** The monthly cost table uses the G2-confirmed model (adopted 2026-12-08): dollar amounts are Cloudflare list prices applied to measured inputs from `poc/5/report.json` (bytes per event, batch sizes, compression, and usage counts). The 1-week PoC 5 run stayed inside the free allowances and billed `$0`, so no invoice confirms the modeled amounts. Spend-bound formulas and defaults reflect the current implementation.

Hapsu runs on Cloudflare's pay-as-you-go serverless primitives with minimal idle cost, **but Cloudflare does not provide an account-wide hard spending cap**. This guide explains what drives your monthly bill, the exact spend-bound formulas built into Hapsu to prevent denial-of-wallet attacks, and when to scale beyond v0.

**Guides (in order):** [1. Getting started](./getting-started.md) · [2. Connecting SDKs](./sdks.md) · [3. Agent & analyst SQL guide](./sql-guide.md) · [4. Production operations](./operations.md) · **5. Costs & spend bounds** · [6. Privacy, security & GDPR](./privacy-security-gdpr.md) · [7. Migrating from PostHog](./migrating-from-posthog.md)

---

## 1. Monthly Cost Estimate (Pay-as-You-Go)

*Confirmed G2 model inputs (`poc/5/report.json`): `750–3,214.3 B` uncompressed per event incl. edges (Segment Python `750 B`, PostHog Python `1,013.6 B`, Segment RN `1,328.7 B`, PostHog RN `1,423.7 B`, Segment Web `1,531.9 B`, PostHog Web `3,214.3 B`; weighted blend `1,502.2 B/event`), modeled at `10 events/request` with `0.15` auxiliary call ratio (measured per-SDK short-session fixture means: `1–5.75` events/req and `0–0.635` aux ratio in `poc/5/report.md` §5), `8.56×` compacted R2 Parquet compression, and 365-day retention (evaluated at the 6-month midpoint). `WriteKeyQuota` DO (adaptive reservations up to `8 MB`), Workers Cron, KV, and weekly TTL add `~$0`.*

| Component | 10M events / mo | 50M events / mo | 100M events / mo | Unit pricing & sensitivity |
|---|---|---|---|---|
| Workers Paid plan | `$5.00` | `$5.00` | `$5.00` | Includes 10M requests/mo |
| Workers extra requests | `$0.00` | `$0.00` | `$0.45` | `$0.30 / 1M` beyond 10M requests (modeled at 10 events/batch + 15% aux calls such as PostHog `/flags` or Segment `/settings`; sensitive to small batches and SDK side calls) |
| Basin Pipelines (2 sets) | **`$0.00`** | `$0.00 – $6.64` | **`$1.50 – $16.29`** | Streams free; **50 GB/mo free**, then **`$0.06 / uncompressed GB`** for Iceberg sink (`7.5–32.14 GB` at 10M, `37.5–160.72 GB` at 50M, `75–321.43 GB` at 100M). **Largest cost driver.** |
| R2 storage (incl. `1d` snapshots) | `$0.01` | `$0.64` | `$1.43` | `$0.015 / GB-mo`, 10 GB free, **$0 egress** (6-month midpoint on blended `1,502.2 B/event` at `8.56×` Parquet compression) |
| Basin Catalog operations | `$0.00` | `$0.45` | `$4.50` | 1M ops/mo free, then `$9 / 1M ops` (modeled at `250k` / `1.05M` / `1.5M` ops/mo) |
| Basin SQL queries (w/ metadata cache) | `$0.50` | `$1.98` | `$4.98` | `$0.0025 / GB scanned` (10 GB free, 10 MB min; modeled at `210` / `800` / `2,000` GB scanned/mo). Proportional to agent query volume. |
| Weekly TTL (`hapsu-jobs`) | `$0.00` | `$0.00` | `$0.00` | Metadata-only drop (`basic` container; `16 s` measured in PoC 5; `39.3 s` measured at 365-day scale in PoC 3 pre-optimization) |
| Weekly GDPR delete (`hapsu-jobs`) | `~$0` | Minimal | Request-dependent | Uses CF Containers free allowance (`25 GiB-hr` & `375 vCPU-min/mo`). Deleting a 365-day user at 100M/mo extrapolates to `~188 GB` rewritten (`standard-1` container). |
| **Estimated total (confirmed G2 model)** | **`$5.51 / mo`** | **`$8.07 – $14.71 / mo`** | **`$17.86 – $32.65 / mo`** | *No platform spending cap; large GDPR rewrites billed separately.* |

> **PoC 3 365-day GDPR benchmark (`standard-1`, 1/2 vCPU · 4 GiB RAM):** On the mixed-density `scaled` profile (363 closed partitions, 1,443 `events` files + 3 `identity_edges` files, 11 full-density days + 352 light days), deleting a 365-day active user rewrote **`14.50 GB`** in **`7,809.8 s`** (~2.17 h) of active unit execution (`13,403.8 s` total Workflow elapsed including a `2,464.8 s` manual pause; `events` commit `516.7 s`). Extrapolating linearly to worst-case full 100M events/month density across all 365 days yields **`~187.9 GB` rewritten** and **`~6.96 h` total** (`~27.8 GiB-hr` memory and `~209 vCPU-min`, roughly near the monthly included Containers allowance for one worst-case weekly run). The PoC 5 week stayed inside the free allowances and billed `$0`, so it does not confirm this extrapolation against an invoice.
>
> **PoC 5 1-week billing reconciliation (`poc/5/report.json`, 168 h):** Sent **`1,400,020`** ledger events (`1,400,021` Basin SQL distinct rows, `0` Pipelines drops, `1,421,409,009 B` Pipelines `bytesIn` vs `1,484,442,362 B` estimated output — `0.958` ratio), `118,251` Workers requests, and `8,298` DO requests; R2 peaked at `165.84 MB` (`8.57×` vs `bytesIn`), Sunday TTL completed in `16 s`, and incremental invoice spend reconciled at `$0.00` (inside free tiers).

---

## 2. Ingest Spend Bound: Per-Write-Key Byte Quota (`WriteKeyQuota` DO)

Because mobile apps embed public write keys, a leaked key can flood `hapsu-ingest`. Basin Pipelines bills per **uncompressed GB** written to sinks (`$0.06/GB`), so bounding spend requires counting **output bytes**, not just request counts.

### Why Workers Rate Limiting alone is not a spend bound

`hapsu-ingest` includes three Cloudflare Workers Rate Limiting bindings (`IP_RATE_LIMITER`: 500 req/10 s, `KEY_RATE_LIMITER`: 3,000 req/10 s, `KEY_BYTES_LIMITER`: 50,000 KB/10 s = 5 MB/s). Cloudflare's Rate Limiting API is **per-colo and eventually consistent**:

- A key hit from `N` Cloudflare locations gets `N×` each allowance.
- Even from a single client in one location, live testing measured **10–14× overshoot** under sustained load (letting ~61 MB/s ≈ $315/day through a 5 MB/s limit).

Workers Rate Limiting therefore acts only as a **front-line flood damper** to protect the Worker. The actual spending cap is the **SQLite-backed Durable Object (`WriteKeyQuota`)** — one object per hashed write key.

### Exact spend-bound formulas

`WriteKeyQuota` counts **UTF-8 JSON output bytes** of validated `events` and `identity_edges` rows delivered to Pipelines across two fixed UTC windows:

```text
Worst-case daily Pipelines sink spend per key (USD):
  daily_spend_usd  = (QUOTA_DAILY_BYTES / 1,000,000,000) × $0.06

Worst-case monthly Pipelines sink spend per key (30 days):
  monthly_spend_usd = daily_spend_usd × 30

Minimum hours of sustained abuse to exhaust the daily budget:
  min_hours_to_cap = QUOTA_DAILY_BYTES / QUOTA_HOURLY_BYTES

Maximum burst across a UTC hour boundary (fixed windows):
  boundary_burst   = 2 × QUOTA_HOURLY_BYTES
```

#### Default budgets (per write key)

| Parameter | Default | Var name | Worst-case impact |
|---|---|---|---|
| Daily budget (UTC day) | **`100 GB`** (`100,000,000,000` B) | `QUOTA_DAILY_BYTES` | **`$6.00 / day`** (~`$180 / month`) per key at `$0.06/GB` |
| Hourly budget (UTC hour) | **`12 GB`** (`12,000,000,000` B) | `QUOTA_HOURLY_BYTES` | Takes ≥ **8.3 hours** of sustained abuse to hit daily cap; ≤ 24 GB across an hour boundary |
| Largest isolate reservation (chunk) | **`8 MB`** (`8,000,000` B) | `QUOTA_CHUNK_BYTES` | Worker isolates reserve from the budget and deduct locally, starting at 64 KB and growing to the chunk as they spend. Lowered budgets use a smaller chunk, see below |

#### How much an isolate reserves

Each Worker isolate reserves part of a key's budget from the quota Durable Object and spends it locally. What it reserves and does not spend before the UTC hour ends is lost to the key, so a key whose traffic is spread over many isolates could be refused before it has sent its budget. Two rules keep that loss small.

**1. An isolate reserves in proportion to what it spends.** Its reservation size starts at 64 KB (or at the chunk below, if that is smaller). When it comes back within the hour having spent at least half as much as its last reservation, the size doubles, up to the chunk. When an hour ends, the size becomes at most twice what it spent in that hour (never below the starting size). A single request larger than the size is reserved for exactly, without changing the size. A new isolate sending small requests therefore reserves less than twice what it sends, plus 64 KB, in its first hour.

**2. The largest reservation (the chunk) follows the budgets.**

```text
chunk = min(QUOTA_CHUNK_BYTES, QUOTA_HOURLY_BYTES / 1,500, QUOTA_DAILY_BYTES / 12,500)
```

How many isolates can each reserve once for a key before its budget is used up by reservations alone (budget / 64 KB):

| Daily / hourly budget | Chunk | Isolates in one hour | Isolates in one day |
|---|---|---|---|
| `100 GB` / `12 GB` (default) | `8 MB` | 187,500 | 1,562,500 |
| `20 GB` / `3 GB` | `1.6 MB` | 46,875 | 312,500 |
| `2 GB` / `400 MB` | `160 KB` | 6,250 | 31,250 |

- **A busy isolate** reaches the full chunk after seven more calls to the Durable Object and from then on calls it once per chunk (with 8 MB: ~1,600 5 KB requests per call; ~3,750 calls/day at 30 GB/day).
- **A burst on a new isolate** usually takes two calls instead of one: the first knows only its own request, the second reserves for what is waiting, up to one chunk per call.
- **What can still be lost**: an isolate whose traffic falls sharply loses the unspent part of its last large reservation and, in its next active hour, up to one more chunk; after that it is back to what it spends. So a key at its budget can be refused somewhat before the budget is fully sent. A legitimate key with the default headroom does not get there.
- `QUOTA_CHUNK_BYTES` only sets the largest chunk; raising it above the budgets' chunk has no effect. A deployment that had set it higher, or lowered its budgets while keeping 8 MB, gets the smaller chunk after `hapsu upgrade`.
- A per-key budget set in Data Studio (below) does not change the chunk. If you lower one key far below the deployment's budgets, also lower `QUOTA_CHUNK_BYTES`: busy isolates still grow to the deployment's chunk.
- Measured in PoC 5 with a fixed 8 MB reservation: a `2 GB/day` budget was used up in 4.57 hours by 46.8 MB of traffic (about 10 MB an hour) that arrived through about 55 isolates an hour from one location, which reserved 440 MB an hour. With the two rules above that pattern reserves at most about twice what it sends. This has been tested against the real quota object in the test suite, not yet on a live deployment, and traffic from many locations at once has not been measured.

#### Over-budget & DO outage behavior

- **Over budget:** `hapsu-ingest` rejects requests with **HTTP `429`** (`{"error":"quota_exceeded"}`) and `Retry-After` set to seconds until the exhausted UTC hour/day resets, capped at **60 seconds**. That cap was frozen on 2026-12-08, ahead of G2. PostHog React Native and PostHog Python discard after 4 attempts, so a reset later than that loses those events. Segment React Native `2.24.x` keeps retrying up to its own cap; Segment Python re-queues for up to 30 minutes. The per-status matrix is in the [SDK guide](./sdks.md).
- **DO unreachable (bounded fail-open):** If `WriteKeyQuota` is temporarily unreachable, an isolate allows at most **one chunk (8 MB with the default budgets, smaller with lowered ones; a request larger than the chunk is not let through) per UTC hour** **only for keys that previously completed a normal reservation in that isolate**, then returns **`503 quota_unavailable`** so SDKs retry.
  ```text
  Fail-open worst-case allowance during a DO outage:
    fail_open_bytes ≤ active_isolates_with_key × chunk  (per UTC hour)
  ```
- **Missing DO binding (fail closed):** If `WRITE_KEY_QUOTA` is missing from deployment bindings, `hapsu-ingest` refuses all ingestion with **`503 config_error`** rather than serving unbounded.

### How to tune write-key budgets

**At provisioning time:**

```bash
# Example: cap each key at 20 GB/day (~$1.20/day worst case) and 3 GB/hour
hapsu init --label prod --quota-daily 20GB --quota-hourly 3GB
```

**Deployment-wide after init:** Update `QUOTA_DAILY_BYTES`, `QUOTA_HOURLY_BYTES`, or `QUOTA_CHUNK_BYTES` (integer bytes) on `<instance>-ingest` in the Cloudflare Dashboard or via Wrangler (`hapsu upgrade` preserves your custom values).

**Per-key override & incident control (without redeploying):** Each write key's `WriteKeyQuota` Durable Object is addressed by its non-secret `key_id` (first 32 hex chars of `SHA-256(write_key)`, printed by `hapsu init` and logged in `ingest.request`). Open **Cloudflare Dashboard > Durable Objects > `<instance>-ingest_WriteKeyQuota` > Data Studio**, select that `key_id`, and run SQL directly (edits take effect within 10 seconds):

```sql
-- Inspect recent UTC day (kept 35 days) and hour (kept 2 days) usage
SELECT * FROM usage ORDER BY period DESC;

-- Raise this key's daily budget (bytes)
INSERT OR REPLACE INTO budget VALUES ('day', 300000000000);

-- Immediately block a leaked key without redeploying (returns 429 quota_exceeded)
INSERT OR REPLACE INTO budget VALUES ('day', 0);

-- Revert this key back to the Worker's QUOTA_DAILY_BYTES / QUOTA_HOURLY_BYTES vars
DELETE FROM budget;

-- Reset a single period after raising the budget or resolving a spike
UPDATE usage SET bytes = 0 WHERE period = 'day:2026-11-29';
```

> **Billing alerts:** Because Cloudflare has no account-wide hard spending cap, configure **Cloudflare Dashboard > Notifications** for monthly usage alerts in addition to `WriteKeyQuota` and `MAX_SCAN_BYTES`.

### PoC 5 leaked-key attack verification (`poc/5/report.json`)

Live flood testing against a deployed instance (`hapsu-p6-q1upzm`) configured with a `2,000,000,000 B/day` (`2 GB/day`), `400,000,000 B/hr` (`400 MB/hr`) budget and `8,000,000 B` chunk (pre-attack baseline: `50/50` HTTP `200`, `p50 891 ms`, `p95 1,098 ms`):

- **Flood outcome:** `194` requests in `19.78 s` → `62` HTTP `200`, **`55` HTTP `429` (`quota_exceeded`)**, and **`77` HTTP `429` (`byte_limited`)** (`0` `rate_limited`).
- **Strict cap:** Accepted output stopped at **`309,336,776 B`** inside the `400,000,000 B` effective hourly budget (**`0 B` overshoot**), with max observed `Retry-After` of **`60 s`**.
- **Post-window refusal (`+21 s`):** Continued returning HTTP `429` (`quota_exceeded`, `Retry-After: 60`) after the short rate-limit window elapsed.
- **Key isolation:** A second healthy write key remained completely unaffected (**`20/20` HTTP `200`**).
- **Production default extrapolation (`100 GB/day`, `12 GB/hr`):** Worst-case spend is **`$6.00/day`** (requiring `≥ 8.33 h` of sustained abuse; at most `24 GB` across a UTC hour boundary).

---

## 3. Query Spend Bound (`MAX_SCAN_BYTES` & Metadata Cache)

Basin SQL bills `$0.0025` per GB actually read from R2 Parquet files (10 MB minimum per query).

### Per-query `EXPLAIN` ceiling

Before executing any `run_sql` query, `hapsu-mcp` runs free `EXPLAIN FORMAT JSON` and sums the file sizes remaining after `__ingest_ts` partition pruning across **every table scan** (remembering that each reference to a CTE is its own scan):

```text
Worst-case cost of one accepted query (USD):
  max_query_usd = (MAX_SCAN_BYTES / 1,000,000,000) × $0.0025
```

- **Default `MAX_SCAN_BYTES`:** `200,000,000,000` (200 GB → **`$0.50` worst case** per query).
- **Why 200 GB:** Calibrated from PoC 1 at 600M rows over 6 months (~90 GB of Parquet files per full-range `events` scan). `EXPLAIN` reports the full post-pruning file sizes regardless of column selection, so it is an upper bound (2.3× to 1,228× larger than real `bytes_scanned`). At 200 GB:
  - **Passes:** 6-month single-scan revenue query (90 GB est / 39 GB read / `$0.10`), 30-day timelines (17.7 GB est), and the recommended two-scan 6-month funnel (181 GB est / 47.5 GB read / `$0.12`).
  - **Refuses:** 3+ full-range scans (e.g. a 3-reference CTE funnel at 271+ GB est).
- **Fail closed:** If `EXPLAIN` omits scan sizes or accounts for fewer scans than the static SQL guard counted, `hapsu-mcp` refuses the query (`scan_estimate_unavailable`).
- **Important caveat:** `MAX_SCAN_BYTES` caps **one query at a time** — v0 has no cumulative daily per-agent query budget. Every response logs and returns `query.estimated_bytes` and actual `query.bytes_scanned` so you can monitor spend.
- **Metadata cache:** Attach a custom domain to `<instance>-mcp` so `get_status`, `list_events`, `list_property_keys`, and `resolve_identity` hit the Workers Cache API (5–15 min TTL) instead of re-querying Basin SQL on every agent turn.

---

## 4. When to Scale Beyond v0 (Zero Ingest Changes)

Lean Basin (v0) comfortably serves **millions to tens of millions of events per month** with zero stateful servers or daily maintenance jobs. Because data lives in standard Iceberg on R2, you have two clean escape hatches whenever you outgrow v0:

### Scale-up triggers for a v1+ curated/sorted module

If live measurements cross any of these thresholds:

1. **7-day user timeline p95 > 30 seconds** (unsorted files become too slow to scan).
2. **Measured SDK duplicate rate > 1%** and exact event counts without `COUNT(DISTINCT)` become mandatory.
3. **Monthly Basin SQL scan bill > $20** (sorting or promoting additional hot columns pays for itself).
4. **Basin SQL `HTTP 422` (`40015`) budget rejections** on required multi-month JSON funnels.

When triggered, you can treat the existing `events` table as `events_landing` and add a separate daily sorting/deduplication job writing to a curated table — **with zero changes to `hapsu-ingest` or mobile/server SDKs**.

### Data portability (no vendor lock-in)

Your events are stored as standard **Apache Iceberg v2 (Parquet)** in R2 with **$0 egress fees**. You can query the same tables directly from DuckDB (see [Querying directly with DuckDB](./sql-guide.md#8-querying-directly-with-external-engines-duckdb)), ClickHouse, Trino, or Spark at any time, or migrate the Parquet files out of Cloudflare with no egress charges.

---

**Next:** Review [Privacy, security, TTL & GDPR](./privacy-security-gdpr.md) for IP/Geo defaults, PII hygiene, 365-day retention, and the GDPR user deletion runbook.
