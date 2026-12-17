# Costs, Spend Bounds & Scaling

**Guides (in order):** [1. Getting Started](./getting-started.md) · [2. Connecting SDKs & Webhooks](./sdks.md) · [3. Agent & Analyst SQL Guide](./sql-guide.md) · [4. Production Operations](./operations.md) · **5. Costs & Spend Bounds** · [6. Privacy, Security & GDPR](./privacy-security-gdpr.md) · [7. Migrating from PostHog](./migrating-from-posthog.md) · [8. Migrating from Mixpanel](./migrating-from-mixpanel.md)

Hapsu costs about **$5 to $35 a month** to run, depending on how many events you send. The $5 is the Cloudflare Workers Paid plan. There is no server to keep running.

---

## 1. What you will pay

| Events per month | Rough monthly bill |
|---|---|
| 10M | **`$5.51 / mo`** |
| 50M | **`$8.07 – $14.71 / mo`** |
| 100M | **`$17.86 – $32.65 / mo`** |

- The range comes mostly from event size, which varies by SDK. Web events are the largest.
- Not included: R2 Data Catalog compaction and large GDPR deletes. Leave some margin for them at high volume.
- These are estimates from Cloudflare prices as of December 2026 and measured event sizes. A one-week live test stayed inside the free allowances and was billed `$0`.

### Where the money goes

| Item | Price | Free each month |
|---|---|---|
| Workers Paid plan | `$5 / mo` | 10M requests, then `$0.30 / 1M` |
| Pipelines (the biggest cost) | `$0.06 / GB` of uncompressed events | 50 GB |
| R2 storage | `$0.015 / GB-month` (`$0.0185` from 2027), $0 egress | 10 GB |
| Data Catalog operations | `$9 / 1M` operations | 1M operations |
| Data Catalog compaction | `$0.005 / GB` + `$2 / 1M` objects processed | 10 GB, 1M objects |
| Basin SQL queries | `$0.0025 / GB` scanned | 10 GB |
| Weekly TTL job | about `$0` | Containers free allowance |
| GDPR deletes | varies (a big user at 100M/mo rewrites ~190 GB) | Containers free allowance |

---

## 2. Built-in spend caps

Cloudflare has **no account-wide spending cap**, so Hapsu caps spend itself.

| Cap | Default | Worst case |
|---|---|---|
| Ingest per write key, per UTC day | `100 GB` | about **`$6 / day`** (`~$180 / mo`) per key |
| Ingest per write key, per UTC hour | `12 GB` | at least 8.3 hours of abuse to reach the daily cap |
| Data scanned by one query | `200 GB` | **`$0.50`** per query |

- A key over its budget gets HTTP `429` (`quota_exceeded`) until the hour or day resets. How each SDK retries is in [Connecting SDKs & Webhooks](./sdks.md).
- If the quota store is briefly unreachable, each Worker isolate lets at most one reservation (8 MB with the default budgets) per hour through for a key, then returns `503`.
- The query cap applies to one query at a time. There is no daily total per agent.
- Also turn on usage alerts in **Cloudflare Dashboard > Notifications**.

### How to tune write-key budgets

Set smaller budgets when you create the instance:

```bash
# Each key: at most 20 GB/day (about $1.20/day) and 3 GB/hour
hapsu init --label prod --quota-daily 20GB --quota-hourly 3GB
```

To see or change them later for all keys, use `hapsu quota`:

```bash
# Print the daily and hourly budget per write key, and where per-key usage lives
hapsu quota show --name hapsu-prod

# Change one or both with --daily / --hourly (same sizes as hapsu init); --dry-run shows the change first
hapsu quota set --daily 50GB --name hapsu-prod
```

`hapsu quota set` sets the plain-text variables `QUOTA_DAILY_BYTES` and `QUOTA_HOURLY_BYTES` on `<instance>-ingest` in one Workers settings call. That call keeps every other binding, including the write keys, the secrets and the `HAPSU_INSTANCE` marker. It then reads the values back. Nothing is redeployed, and new Worker isolates use the new budget within seconds. Lowering it asks no confirmation: traffic over the new budget gets `429`, and setting a higher value undoes it. It refuses, before writing, when it cannot see the write keys in the settings it read or a quota name is a secret or another kind of binding, and it fails if the read-back no longer shows the write keys. `hapsu init --name <instance>` keeps the budgets of an existing ingest Worker it does not redeploy (for example a complete instance) and points you to `hapsu quota set`; the flags apply only when init redeploys an incomplete ingest Worker. `hapsu upgrade` keeps your values. Do not run `hapsu quota set`, `hapsu keys` or `hapsu init` against one instance from two places at once.

Per-key overrides and per-key usage stay in the quota Durable Object, which `hapsu quota` does not change. To see one key's usage, or to change or block one key without redeploying, open **Cloudflare Dashboard > Durable Objects > `<instance>-ingest_WriteKeyQuota` > Data Studio**. Pick the object named after the key's `key_id` (from `hapsu keys list`), and run:

```sql
-- This key's usage in the current UTC day and hour (bytes)
SELECT period, bytes FROM usage
WHERE period IN ('day:' || strftime('%Y-%m-%d', 'now'), 'hour:' || strftime('%Y-%m-%dT%H', 'now'));

-- See recent usage
SELECT * FROM usage ORDER BY period DESC;

-- Raise this key's daily budget (bytes)
INSERT OR REPLACE INTO budget VALUES ('day', 300000000000);

-- Block this key now (returns 429 quota_exceeded)
INSERT OR REPLACE INTO budget VALUES ('day', 0);

-- Go back to the deployment defaults
DELETE FROM budget;

-- Reset one period after a spike
UPDATE usage SET bytes = 0 WHERE period = 'day:2026-11-29';
```

Changes take effect within 10 seconds. If you set one key far below the deployment budget, also lower `QUOTA_CHUNK_BYTES`.

---

## 3. When to scale beyond v0

v0 comfortably handles millions to tens of millions of events per month.

**Scale-up triggers for a v1+ curated/sorted module** (any one is enough):

1. 7-day user timeline p95 over 30 seconds.
2. SDK duplicate rate over 1%, and you need exact counts without `COUNT(DISTINCT)`.
3. Basin SQL scan bill over $20 a month.
4. Basin SQL `HTTP 422` (`40015`) budget errors on multi-month funnels you need.

The fix is a daily job that sorts and deduplicates into a curated table, with zero changes to `hapsu-ingest` or your SDKs.

Your data is standard **Apache Iceberg v2 (Parquet)** in R2 with **$0 egress**, so you can also query it from [DuckDB](./sql-guide.md#8-querying-directly-with-external-engines-duckdb), ClickHouse, Trino or Spark, or move it out of Cloudflare at no cost.

<details>
<summary>How these numbers were measured</summary>

- **Cost model:** Cloudflare list prices as of December 2026 applied to measured inputs in [`docs/evidence/poc-5.json`](../../docs/evidence/poc-5.json): `750` to `3,214` bytes per event depending on SDK (`1,502` blended), 10 events per request, `8.56×` Parquet compression, and 365-day retention at the 6-month midpoint.
- **One-week live run:** `1,400,020` events sent, `0` dropped, `$0` billed (inside free tiers).
- **Leaked-key flood test** (`2 GB/day`, `400 MB/hour` budget): accepted output stopped at `309,336,776 B`, inside the hourly budget (`0 B` overshoot). The flood got `55` HTTP `429` (`quota_exceeded`) responses, and a second key kept working (`20/20` HTTP `200`).
- **Why not Workers Rate Limiting alone:** it counts per Cloudflare location and let 10 to 14 times its limit through in live tests, so the real cap is the `WriteKeyQuota` Durable Object, which counts bytes per key.
- **Query cap:** 200 GB fits a 6-month single-scan query and a two-scan 6-month funnel, and refuses three or more full-range scans.

</details>

---

**Next:** Review [Privacy, Security, TTL & GDPR](./privacy-security-gdpr.md) for IP/Geo defaults, PII hygiene, 365-day retention, and the GDPR user deletion runbook.
