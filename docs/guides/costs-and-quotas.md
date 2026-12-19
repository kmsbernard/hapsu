# Costs and quotas

Hapsu costs about **$5 to $45 a month**, starting with the $5 Cloudflare Workers Paid plan and no always-on server.

---

## 1. What you will pay

| Events per month | Rough monthly bill |
|---|---|
| 10M | **`$5.52 / mo`** |
| 50M | **`$8.23 – $19.30 / mo`** |
| 100M | **`$19.21 – $43.86 / mo`** |

- Ranges reflect event size by SDK (web events are largest).
- Excludes R2 Data Catalog compaction and large GDPR deletes; leave margin at high volume.
- Modeled from Cloudflare list prices (including Pipelines SQL transforms and the 2027 R2 storage rate) and measured event sizes. A one-week live test stayed inside free tiers (`$0` billed), so no invoice confirms these estimates.

### Where the money goes

| Item | Price | Free each month |
|---|---|---|
| Workers Paid plan | `$5 / mo` | 10M requests, then `$0.30 / 1M` |
| Pipelines Iceberg sink (biggest cost with transform) | `$0.06 / GB` of uncompressed events | 50 GB |
| Pipelines SQL transform | `$0.04 / GB` of uncompressed events (all queries currently count as transforms) | 50 GB |
| R2 storage | `$0.0185 / GB-month` (2027 rate, whole GB-months rounded up), $0 egress | 10 GB |
| Data Catalog operations | `$9 / 1M` operations | 1M operations |
| Data Catalog compaction | `$0.005 / GB` + `$2 / 1M` objects processed | 10 GB, 1M objects |
| Basin SQL queries | `$0.0025 / GB` scanned | 10 GB |
| Weekly TTL job | about `$0` | Containers free allowance |
| GDPR deletes | varies (a big user at 100M/mo rewrites ~190 GB) | Containers free allowance |

---

## 2. Built-in ingest cap and query cap

Cloudflare has **no account-wide spending cap**, so Hapsu caps ingest per write key and bytes scanned per query. Worst-case numbers below assume sustained traffic at the cap; typical bills are in [What you will pay](#1-what-you-will-pay).

| Cap | Default | Worst case |
|---|---|---|
| Ingest per write key, per UTC day | `100 GB` | **`$10 / day`** (`~$300 / 30 days`) per key at `$0.10 / GB` combined Pipelines sink + transform |
| Ingest per write key, per UTC hour | `12 GB` | **`$1.20 / hour`** (~8.3 hours of sustained traffic to hit the daily cap; bursts across UTC hour boundaries can reach it faster) |
| Data scanned by one query | `200 GB` | **`$0.50`** per query |

- Over-cap ingest requests return HTTP `429` (`quota_exceeded`) until the UTC hour or day resets ([SDK retry behavior](./sdks.md)); over-cap queries fail immediately with `scan_limit_exceeded`.
- If the quota store is unreachable, each Worker isolate allows at most one reservation (`8 MB` at default caps) per hour per key, then returns `503`.
- The query cap is per query, with no daily total per agent. Turn on usage alerts in **Cloudflare Dashboard > Notifications**.

### How to tune write-key budgets

Set a smaller ingest cap when creating the instance:

```bash
# Each key: at most 20 GB/day ($2.00/day) and 3 GB/hour ($0.30/hour)
hapsu init --label prod --quota-daily 20GB --quota-hourly 3GB
```

Inspect or change deployment-wide caps later with `hapsu quota`:

```bash
# Print the daily and hourly ingest cap per write key, and where per-key usage lives
hapsu quota show --name hapsu-prod

# Change one or both with --daily / --hourly (same sizes as hapsu init); --dry-run shows the change first
hapsu quota set --daily 50GB --name hapsu-prod
```

- `hapsu quota set` updates plain-text `QUOTA_DAILY_BYTES` and `QUOTA_HOURLY_BYTES` on `<instance>-ingest` without redeploying, keeping write keys, secrets, and `HAPSU_INSTANCE` (verifying write keys before and after writing, and refusing non-plain quota bindings).
- New isolates pick up changes within seconds. Lowering does not prompt; traffic over the new cap gets `429`, and raising it reverses that.
- `hapsu init --name <instance>` keeps the existing cap when it does not redeploy ingest; `hapsu upgrade` preserves it too.
- Do not run `hapsu quota set`, `hapsu keys`, or `hapsu init` concurrently on the same instance.

Per-key usage and overrides live in the quota Durable Object (unchanged by `hapsu quota`). To inspect, override, or block one key, open **Cloudflare Dashboard > Durable Objects > `<instance>-ingest_WriteKeyQuota` > Data Studio**, pick the key's `key_id` (from `hapsu keys list`), and run:

```sql
-- This key's usage in the current UTC day and hour (bytes)
SELECT period, bytes FROM usage
WHERE period IN ('day:' || strftime('%Y-%m-%d', 'now'), 'hour:' || strftime('%Y-%m-%dT%H', 'now'));

-- See recent usage
SELECT * FROM usage ORDER BY period DESC;

-- Raise this key's daily budget (bytes)
INSERT OR REPLACE INTO budget VALUES ('day', 300000000000);

-- Stop new budget grants for this key (returns 429 quota_exceeded once granted chunks run out)
INSERT OR REPLACE INTO budget VALUES ('day', 0);

-- Go back to the deployment defaults
DELETE FROM budget;

-- Reset one period after a spike
UPDATE usage SET bytes = 0 WHERE period = 'day:2026-11-29';
```

A zero budget stops new grants, though isolates can still spend already-granted bytes until they run out or the UTC hour ends; after a refusal, isolates recheck within 10 seconds. If you set one key far below the deployment budget, also lower `QUOTA_CHUNK_BYTES`.

---

## 3. Scaling limits and external engines

Hapsu handles millions to tens of millions of events per month on unsorted Iceberg tables via Basin SQL.

**Signs your workload has outgrown direct Basin SQL queries** (any one is enough):

1. 7-day user timeline p95 over 30 seconds.
2. SDK duplicate rate over 1%, and you need exact counts without `COUNT(DISTINCT)`.
3. Basin SQL scan bill over $20 a month.
4. Basin SQL `HTTP 422` (`40015`) budget errors on multi-month funnels you need.

Hapsu does not maintain sorted or deduplicated tables. When you hit any of these, query the standard **Apache Iceberg v2 (Parquet)** tables in R2 directly (**$0 egress**) from [DuckDB](./sql-guide.md#querying-directly-with-external-engines-duckdb), ClickHouse, Trino, or Spark — or load them into your own warehouse — with zero changes to `hapsu-ingest` or your SDKs.

<details>
<summary>How these numbers were measured</summary>

- **Cost model:** Cloudflare list prices (Pipelines SQL transform at `$0.04/GB` after 50 GB/mo — Cloudflare's Pipelines pricing page: "Any query currently counts as a transform" — and the 2027 R2 Standard storage rate of `$0.0185/GB-month` effective 2027-01-01 for new subscriptions and 2027-03-15 for existing pay-as-you-go, billed in whole GB-months rounded up after 10 GB free) applied to benchmark inputs (PoC 5): `750` to `3,214` bytes/event by SDK (`1,502` blended), 10 events/request, `8.56×` Parquet compression, 365-day retention at the 6-month midpoint.
- **One-week live run:** `1,400,020` events sent, `0` dropped, `$0` billed (inside free tiers).
- **Leaked-key flood test** (`2 GB/day`, `400 MB/hour` budget): accepted output stopped at `309,336,776 B`, inside the hourly budget (`0 B` overshoot). The flood got `55` HTTP `429` (`quota_exceeded`) responses, and a second key kept working (`20/20` HTTP `200`).
- **Why not Workers Rate Limiting alone:** it counts per Cloudflare location and let 10 to 14 times its limit through in live tests, so the real cap is the `WriteKeyQuota` Durable Object, which counts bytes per key.
- **Query cap:** 200 GB fits a 6-month single-scan query and a two-scan 6-month funnel, and refuses three or more full-range scans.

</details>

---

**Next:** [Privacy, security & retention](./privacy-security-gdpr.md) and the [GDPR user deletion runbook](./privacy-security-gdpr.md#gdpr-user-deletion-runbook).
