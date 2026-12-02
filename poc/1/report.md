# Hapsu PoC 1 — Basin SQL Standalone Performance, Cost & Accuracy Report

> Generated: `2026-11-29T03:22:44.292169+00:00` · Stack prefix `hapsu-p2-wejnc9` · Raw measurements [`report.json`](./report.json), per-query logs [`results/measurements.json`](./results/measurements.json)

## Verdict: `PASS`

Keep Basin SQL as the single query engine; PoC 1 passes (subject to G1 human verdict). However, the cost criterion is met only when funnels run in the "two-scan" SQL shape: the 3-reference CTE shape currently used in the generator README and ground truth costs $0.356/query at 600M rows, exceeding the $0.15 threshold. Funnel SQL (future `funnel` tool, `get_schema` funnel guidance, and golden tests) must standardize on the two-scan shape.

| Criterion | Source | Threshold | Measured | Verdict |
|---|---|---|---|---|
| 6-month 3-step funnel (`properties` filter, identity-merge `LEFT JOIN`) < 30 s, no 400/resource errors | brief 6.8 PoC 1 | < 30 s, HTTP 200 | Two-scan (step 1 / steps 2+3, no windows/DISTINCT): 101M 200 3.559s, 600M 200 5.809s; 3-reference CTE (README/ground-truth shape): 101M 200 5.035s, 600M 200 8.843s; Single-scan + windows: 101M 422 upstream 40015 1.745s, 600M 422 upstream 40015 1.059s; CTE chain (each CTE used once, no windows/DISTINCT): 101M 200 4.422s, 600M - -s | **PASS** |
| Unsorted 7-day user timeline p95 (`resolve_identity` + timeline 2-step, cold) | brief 6.8 PoC 1 | < 10 s | 2-step p95 3.65s (timeline-only p95 2.26s, max 2.40s), 30 users, ID & row count exact True | **PASS** |
| Unsorted 30-day user timeline p95 (2-step, cold) | brief 6.8 PoC 1 | < 30 s | 2-step p95 6.16s (timeline-only p95 4.48s, max 4.67s), 30 users, ID & row count exact True | **PASS** |
| Single 6-month funnel (merged) cost at target 600M rows (measured on `events_x6`, or linear extrapolation from 101M) | brief 6.8 PoC 1 | <= $0.15 | Two-scan (step 1 / steps 2+3, no windows/DISTINCT): 47.51 GB (measured) = $0.119 (PASS); 3-reference CTE (README/ground-truth shape): 142.53 GB (measured) = $0.356 (FAIL); Single-scan + windows: rejected; CTE chain (each CTE used once, no windows/DISTINCT): 60.99 GB (extrapolated) = $0.152 (FAIL) | **PASS** |
| 0% error on unique-user funnel with 1% injected duplicates (both raw and merged) | brief 6.8 PoC 1 | 0% | `F1` match, `F2` match, `F11` match, `F12` match, `F13` match, `F14` match, `Z1` match, `Z11` match, `Z12` match | **PASS** |
| 0% error on revenue sum with equal-amount retries (`QUALIFY` 1-row collapse) | brief 6.8 PoC 1 | 0% | QUALIFY [9622536140, 982043] (expected [9622536140, 982043]), match True | **PASS** |
| Measure `EXPLAIN` estimate vs. `result.metrics.bytes_scanned` ratio | brief 6.8 PoC 1 | Measure & record (no pass/fail threshold) | Estimate/actual ratio 2.3x ~ 1228x (178 queries) | Measured |
| Count all 400, 502, timeout (+ other 4xx) as failures; record per-query status & error code | work plan 4, PoC 1 ext 1 | 0 errors on mandatory brief queries (funnel, revenue, timeline, merge CTE, JSON) | 7 total failures, 0 mandatory query failures | **PASS** |
| Run count & funnel queries in both `COUNT(DISTINCT)` and `approx_distinct` forms | work plan 4, PoC 1 ext 2 | Measure both; record regimes where exact aggregation is rejected | 3 exact aggregations rejected: C7_persons_merged_exact, F5_raw_step_users_exact, F7_merged_step_users_exact | Measured |
| Sequential monthly `__ingest_ts` splits + client-side sum (used if 6-month funnel is rejected or >30 s) | work plan 4, PoC 1 ext 3 | Record total latency, total cost, and unique-user sum accuracy | Merged 6 sequential runs 37.975s, 26.88 GB; naive sum relative error 42.91%, 5.56%, -29.96% | Not needed |
| Accuracy and error rate of `json_get_str/int/float/bool` and nested paths over 100M `properties` rows | work plan 4, PoC 1 ext 4 | Exact match with local DuckDB expectations, 0 errors | 6-month `properties` all exact, nested `context` match True | **PASS** |
| Concurrent queries: 3 (2 funnels + revenue) and 5 (funnel + revenue + 3 × 7d timeline) | brief 6.8 PoC 1 | All succeed, each < 30 s | Max latency Q3 4.101s / Q5 3.041s, all succeeded True | **PASS** |
| `properties` scan bytes before vs. after moving PostHog device keys to `context` (2 × 10M-row 1-month tables) | brief 6.8 PoC 1 ④ | Measure & record | `properties` filter scan reduced 18.0%, `properties` column reduced 20.0% | Measured |

## Spend (Actual Usage)

| Item | Volume | Cost |
|---|---|---|
| Basin SQL scans (220 successful queries) | 917.12 GB | $2.293 (before subtracting 10 GB/mo free tier) |
| Basin SQL failed / timed-out queries (14) | No metrics | Billing unconfirmed |
| R2 storage (data files across 4 tables) | 18.10 GB | $0.27/mo (stack retained) |
| R2 upload requests, catalog commits, 2 Pipelines rows | A few thousand | ~$0.01 |

## Differences Between Loaded Data and Live Pipelines Layout

| Aspect | Pipelines-Created Table (1 bootstrap row) | PoC 1 Loaded Data |
|---|---|---|
| Schema & field IDs | `__ingest_ts`=1 … `normalization_version`=28 | Identical (Parquet written with table schema field IDs) |
| Partition spec / sort order | `[ 1000: __ingest_ts_day: day(1) ]` / `[]` | Identical (committed to the same table) |
| Parquet writer | `parquet-rs version 58.4.0`, ZSTD, dictionary, stats | pyarrow 22, ZSTD, dictionary, column stats, max 1,048,576 rows/row group |
| File path | `<table>/data/<uuid>.parquet` | Identical |
| File count & size | Small per-partition files every 60 s roll → compaction merges toward 128 MB target | 184 files (1/day), median 81.3 MB, max 109.8 MB (approximates post-compaction state) |
| Snapshots & manifests | 1 snapshot per commit (~2 min cadence), compaction rewrites | 6 monthly commits → 7 manifests |

## Measurements

### Load Verification & Partition Pruning

| Query | Description | HTTP | Cold s | Warm s | Scanned | Files | EXPLAIN Est. | Est/Actual | $/query | Accuracy |
|---|---|---|---|---|---|---|---|---|---|---|
| `V1_rows_per_day` | COUNT(*) per day(__ingest_ts) vs ground_truth.events.rows_by_ingest_day | 200 | 4.645 | - | 370.4 MB | 199 | 15.02 GB | 40.6x | $0.0009 | Match (every day matches) |
| `V2_prune_one_day` | partition pruning: one day(__ingest_ts) partition | 200 | 0.921 | - | 102.9 KB | 6 | 94.9 MB | 921.8x | $0.0000 | Match |
| `V3_prune_whole_table` | no effective pruning: whole table (includes the bootstrap row) | 200 | 1.777 | - | 12.3 MB | 202 | 15.02 GB | 1222.7x | $0.0000 | Match (+1 for the Pipelines bootstrap row) |
| `V4_prune_one_day_column` | one day, reads event_name | 200 | 0.828 | - | 601.3 KB | 6 | 94.9 MB | 157.7x | $0.0000 | - |
| `V5_whole_table_column` | six months, reads event_name | 200 | 1.746 | - | 90.9 MB | 199 | 15.02 GB | 165.2x | $0.0002 | - |
| `V6_edges_by_type` | identity_edges rows by edge_type | 200 | 2.208 | - | 12.4 MB | 201 | 117.2 MB | 9.4x | $0.0000 | Match |

### 6-Month 3-Step Funnel (`properties` Filter, Identity Merge)

| Query | Description | HTTP | Cold s | Warm s | Scanned | Files | EXPLAIN Est. | Est/Actual | $/query | Accuracy |
|---|---|---|---|---|---|---|---|---|---|---|
| `F1_raw_ordered_exact` | 6-month 3-step ordered funnel, distinct_id actor (no merge), exact | 200 | 2.322 | 4.1 | 23.67 GB | 1156 | 0 B | - | $0.0592 | Match (relative error 0.000%, 0.000%, 0.000%) |
| `F2_merged_ordered_exact` | 6-month 3-step ordered funnel with identity-merge LEFT JOIN (standard CTE), exact | 200 | 5.035 | 4.0 | 24.20 GB | 3458 | 0 B | - | $0.0605 | Match (relative error 0.000%, 0.000%, 0.000%) |
| `F3_merged_ordered_count_distinct` | same as F2, final counts as COUNT(DISTINCT actor) | 200 | 3.199 | - | 24.20 GB | 3458 | 0 B | - | $0.0605 | Match (relative error 0.000%, 0.000%, 0.000%) |
| `F4_merged_ordered_approx` | same as F2, final counts as approx_distinct(actor) | 200 | 4.947 | - | 24.20 GB | 3458 | 0 B | - | $0.0605 | Match (relative error -0.535%, -0.302%, 0.392%) |
| `F5_raw_step_users_exact` | 6-month users per step (unordered), COUNT(DISTINCT), no merge | 422 upstream 40015 → extended 422 40015 1.1s | 1.251 | - | - | - | 15.02 GB | - | - | - |
| `F6_raw_step_users_approx` | 6-month users per step (unordered), approx_distinct, no merge | 200 | 1.822 | - | 5.78 GB | 201 | 15.02 GB | 2.6x | $0.0144 | - |
| `F7_merged_step_users_exact` | 6-month persons per step (unordered), COUNT(DISTINCT), merged | 422 upstream 40015 → extended 422 40015 1.0s | 0.835 | - | - | - | 15.26 GB | - | - | - |
| `F8_merged_step_users_approx` | 6-month persons per step (unordered), approx_distinct, merged | 200 | 2.067 | - | 5.87 GB | 593 | 15.26 GB | 2.6x | $0.0147 | - |
| `F9_raw_ordered_single_scan` | 6-month ordered funnel, one scan + per-actor windows, no merge, exact | 422 upstream 40015 → extended 422 40015 1.0s | 1.164 | - | - | - | 15.02 GB | - | - | - |
| `F10_merged_ordered_single_scan` | 6-month ordered funnel, one scan + per-actor windows, identity merge, exact | 422 upstream 40015 → extended 422 40015 1.8s | 1.745 | - | - | - | 15.26 GB | - | - | - |
| `F11_raw_ordered_chain` | 6-month ordered funnel, CTE chain (each CTE used once, no windows/DISTINCT), no merge, exact | 200 | 2.587 | 2.5 | 10.00 GB | 583 | 45.07 GB | 4.5x | $0.0250 | Match (relative error 0.000%, 0.000%, 0.000%) |
| `F12_merged_ordered_chain` | 6-month ordered funnel, CTE chain, identity merge, exact | 200 | 4.422 | 2.4 | 10.27 GB | 1739 | 45.77 GB | 4.5x | $0.0257 | Match (relative error 0.000%, 0.000%, 0.000%) |
| `F13_raw_ordered_two_scan` | 6-month ordered funnel, two scans (step 1 / steps 2+3), no merge, exact | 200 | 1.828 | 2.5 | 7.89 GB | 392 | 30.05 GB | 3.8x | $0.0197 | Match (relative error 0.000%, 0.000%, 0.000%) |
| `F14_merged_ordered_two_scan` | 6-month ordered funnel, two scans, identity merge, exact | 200 | 3.559 | 2.4 | 8.07 GB | 1166 | 30.52 GB | 3.8x | $0.0202 | Match (relative error 0.000%, 0.000%, 0.000%) |

### Comparison of Funnel SQL Shapes (Merged Funnel)

| Shape | Exact | 101M Status | 101M Cold s | 101M Scanned | 600M Status | 600M Cold s | 600M Scanned | 600M $/query | ≤ $0.15 |
|---|---|---|---|---|---|---|---|---|---|
| Two-scan (step 1 / steps 2+3, no windows/DISTINCT) | True | 200 | 3.559 | 8.07 GB | 200 | 5.809 | 47.51 GB | $0.119 | True |
| 3-reference CTE (README/ground-truth shape) | True | 200 | 5.035 | 24.20 GB | 200 | 8.843 | 142.53 GB | $0.356 | False |
| Single-scan + windows | False | 422 upstream 40015 | 1.745 | - | 422 upstream 40015 | 1.059 | - (extrapolated) | - | False |
| CTE chain (each CTE used once, no windows/DISTINCT) | False | 200 | 4.422 | 10.27 GB | - | - | 60.99 GB (extrapolated) | $0.152 | False |

### Target Scale 600M-Row Measurements (`events_x6`: Each Data File Referenced 6×)

| Query | Description | HTTP | Cold s | Warm s | Scanned | Files | EXPLAIN Est. | Est/Actual | $/query | Accuracy |
|---|---|---|---|---|---|---|---|---|---|---|
| `Z0_x6_rows` | 600M: row count | 200 | 0.788 | - | 73.4 MB | 1119 | 90.14 GB | 1227.6x | $0.0002 | Match |
| `Z1_x6_funnel_cte_merged` | 600M: ordered funnel, CTE form (get_schema/README shape), merged | 200 | 8.843 | - | 142.53 GB | 8971 | 0 B | - | $0.3563 | Match (relative error 0.000%, 0.000%, 0.000%) |
| `Z2_x6_funnel_single_scan_merged` | 600M: ordered funnel, single scan, merged | 422 upstream 40015 → extended 422 40015 1.3s | 1.059 | - | - | - | 90.37 GB | - | - | - |
| `Z3_x6_funnel_single_scan_raw` | 600M: ordered funnel, single scan, no merge | 422 upstream 40015 → extended 422 40015 1.1s | 1.496 | - | - | - | 90.14 GB | - | - | - |
| `Z4_x6_revenue_qualify` | 600M: revenue, QUALIFY dedup (6 copies per event_id here) | 200 | 3.283 | - | 38.97 GB | 1119 | 90.14 GB | 2.3x | $0.0974 | Match |
| `Z5_x6_revenue_group_by` | 600M: revenue, GROUP BY event_id dedup | 200 | 2.323 | - | 36.16 GB | 1119 | 90.14 GB | 2.5x | $0.0904 | Match |
| `Z6_x6_events_exact` | 600M: COUNT(DISTINCT event_id) (cardinality of 100M) | 200 | 2.864 | - | 11.53 GB | 1119 | 90.14 GB | 7.8x | $0.0288 | Match |
| `Z7_x6_events_approx` | 600M: approx_distinct(event_id) | 200 | 1.372 | - | 11.53 GB | 1119 | 90.14 GB | 7.8x | $0.0288 | - |
| `Z8_x6_users_exact` | 600M: COUNT(DISTINCT distinct_id) | 200 | 2.228 | - | 6.85 GB | 1119 | 90.14 GB | 13.2x | $0.0171 | Match |
| `Z9_x6_funnel_chain_merged` | 600M: ordered funnel, CTE chain, merged | - | - | - | - | - | 271.12 GB | - | - | - |
| `Z10_x6_funnel_chain_raw` | 600M: ordered funnel, CTE chain, no merge | - | - | - | - | - | 270.42 GB | - | - | - |
| `Z11_x6_funnel_two_scan_merged` | 600M: ordered funnel, two scans, merged | 200 | 5.809 | 5.7 | 47.51 GB | 3003 | 180.75 GB | 3.8x | $0.1188 | Match (relative error 0.000%, 0.000%, 0.000%) |
| `Z12_x6_funnel_two_scan_raw` | 600M: ordered funnel, two scans, no merge | 200 | 4.147 | - | 47.33 GB | 2229 | 180.28 GB | 3.8x | $0.1183 | Match (relative error 0.000%, 0.000%, 0.000%) |

600M timelines (guard bypassed, identical SQL):

| Window | Sample | Cold p95 | Max | Avg Scanned | Row Count Exact |
|---|---|---|---|---|---|
| 7d | 6 (6 heavy users) | 8.41s | 8.41s | 1.65 GB | True |
| 30d | 6 (6 heavy users) | 14.62s | 14.62s | 5.14 GB | True |

### Revenue Sum (Duplicate Collapse)

| Query | Description | HTTP | Cold s | Warm s | Scanned | Files | EXPLAIN Est. | Est/Actual | $/query | Accuracy |
|---|---|---|---|---|---|---|---|---|---|---|
| `R1_dedup_qualify` | revenue with duplicates collapsed by QUALIFY ROW_NUMBER() (get_schema pattern) | 200 | 3.957 | 3.4 | 6.50 GB | 199 | 15.02 GB | 2.3x | $0.0162 | Match |
| `R2_dedup_group_by` | revenue with duplicates collapsed by GROUP BY event_id (get_schema alternative) | 200 | 1.541 | 1.7 | 6.03 GB | 199 | 15.02 GB | 2.5x | $0.0151 | Match |
| `R3_naive` | revenue without dedup (shows the at-least-once over-count) | 200 | 1.243 | - | 4.12 GB | 199 | 15.02 GB | 3.6x | $0.0103 | Match |
| `R4_purchases_count_distinct` | purchases, COUNT(DISTINCT event_id) | 200 | 1.002 | - | 2.36 GB | 199 | 15.02 GB | 6.4x | $0.0059 | Match |
| `R5_purchases_approx` | purchases, approx_distinct(event_id) | 200 | 1.118 | - | 2.36 GB | 199 | 15.02 GB | 6.4x | $0.0059 | Match (relative error 0.595%) |

### Counts — `COUNT(DISTINCT)` vs. `approx_distinct`

| Query | Description | HTTP | Cold s | Warm s | Scanned | Files | EXPLAIN Est. | Est/Actual | $/query | Accuracy |
|---|---|---|---|---|---|---|---|---|---|---|
| `C1_total_distinct_exact` | six-month event count, COUNT(DISTINCT event_id) | 200 | 10.062 | 1.6 | 1.92 GB | 199 | 15.02 GB | 7.8x | $0.0048 | Match |
| `C2_total_distinct_approx` | six-month event count, approx_distinct(event_id) | 200 | 0.642 | 2.1 | 1.92 GB | 199 | 15.02 GB | 7.8x | $0.0048 | Match (relative error 0.309%) |
| `C3_month_distinct_exact` | per-month COUNT(DISTINCT event_id) | 200 | 1.507 | - | 2.28 GB | 199 | 15.02 GB | 6.6x | $0.0057 | Match (max relative error 0.000%) |
| `C4_month_distinct_approx` | per-month approx_distinct(event_id) | 200 | 1.096 | - | 2.28 GB | 199 | 15.02 GB | 6.6x | $0.0057 | Match (max relative error 0.903%) |
| `C5_users_exact` | six-month unique distinct_id, exact | 200 | 5.621 | - | 1.14 GB | 199 | 15.02 GB | 13.2x | $0.0029 | Match |
| `C6_users_approx` | six-month unique distinct_id, approx | 200 | 2.072 | - | 1.14 GB | 199 | 15.02 GB | 13.2x | $0.0029 | Match (relative error -0.302%) |
| `C7_persons_merged_exact` | six-month unique persons after identity merge, exact | 422 upstream 40015 → extended 422 40015 1.2s | 0.846 | - | - | - | 15.26 GB | - | - | - |
| `C8_persons_merged_approx` | six-month unique persons after identity merge, approx | 200 | 1.419 | - | 1.23 GB | 591 | 15.26 GB | 12.4x | $0.0031 | Match (relative error -0.968%) |

### JSON Getter Verification at Scale

| Query | Description | HTTP | Cold s | Warm s | Scanned | Files | EXPLAIN Est. | Est/Actual | $/query | Accuracy |
|---|---|---|---|---|---|---|---|---|---|---|
| `J1_properties_getters_6m` | json_get_str/int/float/bool and nested path over six months of properties | 200 | 11.329 | 1.5 | 4.12 GB | 199 | 15.02 GB | 3.6x | $0.0103 | Match (all exact) |
| `J2_context_nested_1m` | nested json_get_str(context, 'os', 'name') over one month | 200 | 4.369 | - | 688.3 MB | 36 | 3.05 GB | 4.4x | $0.0017 | Match |

### Identity Merge CTE

| Query | Description | HTTP | Cold s | Warm s | Scanned | Files | EXPLAIN Est. | Est/Actual | $/query | Accuracy |
|---|---|---|---|---|---|---|---|---|---|---|
| `E1_resolution_counts` | standard merge CTE over all edges | 200 | 0.986 | 1.5 | 157.4 MB | 583 | 0 B | - | $0.0004 | Match |
| `E2_hard_cases` | standard merge on hard cases: 200 shared devices (100 with same-received_at ties), 100 cycles, 100 alias decoys | 200 | 0.83 | - | 89.1 MB | 392 | 234.4 MB | 2.6x | $0.0002 | Match (all resolve as ground truth) |

### User Timelines (Unsorted, `__ingest_ts` Pruning, Two-Step)

Sample: 30 users per window (7d = 2026-10-25 to 11-01, 30d = 10-02 to 11-01) — top 6 by event count (heavy users), 20 random linked accounts, and 4 random unlinked `distinct_id`s (fixed seed, `local_truth.py`). Step 1 runs the exact SQL of `resolve_identity`; Step 2 runs the tool's `timeline_sql` shape (with `LIMIT 10,000`).

| Window | Sample | 2-Step p50 | 2-Step p95 | Timeline p50 | Timeline p95 | Timeline Max | Heavy Max | Avg Scanned | Max Scanned | ID & Row Count Exact | Failures |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 7d | 30 | 2.59s | 3.65s | 1.16s | 2.26s | 2.40s | 2.40s | 217.9 MB | 287.3 MB | True | 0 |
| 30d | 30 | 2.85s | 6.16s | 1.45s | 4.48s | 4.67s | 4.67s | 906.8 MB | 1.15 GB | True | 0 |

Warm reruns (first 3 users): 7d 2.3s, 1.5s, 1.4s / 30d 4.2s, 4.1s, 4.3s

### PostHog Device Keys: Moved to `context` vs. Legacy (Duplicated in `properties`)

Method: Generated 10M rows / 100k users / 1 month twice with the same seed, toggling only `--posthog-legacy-properties`, and loaded them into `events_ctx_after` and `events_ctx_before` (same schema & spec, created via PyIceberg). Both tables have identical rows and `context`, differing only in `properties` on PostHog client rows. These two tables bypassed the product guard's fixed table allowlist.

| Table | `properties` Column (Manifest) | `properties` Filter Scan | Filter Cold s | Full `properties` Scan | Results Match |
|---|---|---|---|---|---|
| `events_ctx_after` | 363.5 MB | 414.2 MB | 7.007 | 365.6 MB | True |
| `events_ctx_before` | 454.1 MB | 504.8 MB | 6.446 | 456.2 MB | True |

Moving device keys to `context` cut `properties` filter scan bytes by 18.0% and `properties` column size by 20.0%.

### Concurrent Queries

| Query | Description | HTTP | Cold s | Warm s | Scanned | Files | EXPLAIN Est. | Est/Actual | $/query | Accuracy |
|---|---|---|---|---|---|---|---|---|---|---|
| `Q3_funnel_raw` | concurrent (3) funnel_raw | 200 | 3.749 | - | 23.67 GB | 1156 | 0 B | - | $0.0592 | - |
| `Q3_funnel_merged` | concurrent (3) funnel_merged | 200 | 4.101 | - | 24.20 GB | 3458 | 0 B | - | $0.0605 | - |
| `Q3_wall` | wall time of 3 concurrent queries | None | 9.104 | - | - | - | - | - | - | - |
| `Q3_revenue` | concurrent (3) revenue | 200 | 1.662 | - | 6.50 GB | 199 | 15.02 GB | 2.3x | $0.0162 | - |
| `Q5_funnel_merged` | concurrent (5) funnel_merged | 200 | 3.041 | - | 24.20 GB | 3458 | 0 B | - | $0.0605 | - |
| `Q5_revenue` | concurrent (5) revenue | 200 | 1.29 | - | 6.50 GB | 199 | 15.02 GB | 2.3x | $0.0162 | - |
| `Q5_timeline7d_0` | concurrent (5) timeline7d_0 | 200 | 1.62 | - | 287.3 MB | 22 | 814.7 MB | 2.8x | $0.0007 | - |
| `Q5_timeline7d_1` | concurrent (5) timeline7d_1 | 200 | 1.633 | - | 287.3 MB | 22 | 814.7 MB | 2.8x | $0.0007 | - |
| `Q5_timeline7d_2` | concurrent (5) timeline7d_2 | 200 | 1.959 | - | 287.3 MB | 22 | 814.7 MB | 2.8x | $0.0007 | - |
| `Q5_wall` | wall time of 5 concurrent queries | None | 7.38 | - | - | - | - | - | - | - |

Wall time: Q3 9.1s, Q5 7.4s

### Monthly `__ingest_ts` Split Execution (Extension 3)

| Query | Description | HTTP | Cold s | Warm s | Scanned | Files | EXPLAIN Est. | Est/Actual | $/query | Accuracy |
|---|---|---|---|---|---|---|---|---|---|---|
| `S_merged_2026-05` | funnel (merged) over __ingest_ts month 2026-05 | 200 | 2.703 | - | 3.77 GB | 2505 | 0 B | - | $0.0094 | - |
| `S_merged_2026-06` | funnel (merged) over __ingest_ts month 2026-06 | 200 | 4.05 | - | 3.91 GB | 2499 | 0 B | - | $0.0098 | - |
| `S_merged_2026-07` | funnel (merged) over __ingest_ts month 2026-07 | 200 | 3.002 | - | 4.34 GB | 2505 | 0 B | - | $0.0109 | - |
| `S_merged_2026-08` | funnel (merged) over __ingest_ts month 2026-08 | 200 | 2.831 | - | 4.70 GB | 2505 | 0 B | - | $0.0117 | - |
| `S_merged_2026-09` | funnel (merged) over __ingest_ts month 2026-09 | 200 | 2.864 | - | 4.85 GB | 2499 | 0 B | - | $0.0121 | - |
| `S_merged_2026-10` | funnel (merged) over __ingest_ts month 2026-10 | 200 | 3.713 | - | 5.31 GB | 2498 | 0 B | - | $0.0133 | - |
| `S_merged_total` | month-split funnel (merged): sequential total, naive client-side sum | None | 37.975 | - | 26.88 GB | - | - | - | $0.0672 | Mismatch (relative error 42.91%, 5.56%, -29.96%) |
| `S_raw_2026-05` | funnel (raw) over __ingest_ts month 2026-05 | 200 | 1.639 | - | 3.23 GB | 203 | 0 B | - | $0.0081 | - |
| `S_raw_2026-06` | funnel (raw) over __ingest_ts month 2026-06 | 200 | 2.136 | - | 3.37 GB | 197 | 0 B | - | $0.0084 | - |
| `S_raw_2026-07` | funnel (raw) over __ingest_ts month 2026-07 | 200 | 2.098 | - | 3.81 GB | 203 | 0 B | - | $0.0095 | - |
| `S_raw_2026-08` | funnel (raw) over __ingest_ts month 2026-08 | 200 | 1.869 | - | 4.16 GB | 203 | 0 B | - | $0.0104 | - |
| `S_raw_2026-09` | funnel (raw) over __ingest_ts month 2026-09 | 200 | 2.67 | - | 4.31 GB | 197 | 0 B | - | $0.0108 | - |
| `S_raw_2026-10` | funnel (raw) over __ingest_ts month 2026-10 | 200 | 2.125 | - | 4.78 GB | 196 | 0 B | - | $0.0120 | - |
| `S_raw_total` | month-split funnel (raw): sequential total, naive client-side sum | None | 24.611 | - | 23.67 GB | - | - | - | $0.0592 | Mismatch (relative error 40.78%, 5.32%, -30.05%) |

### Context Comparison Queries

| Query | Description | HTTP | Cold s | Warm s | Scanned | Files | EXPLAIN Est. | Est/Actual | $/query | Accuracy |
|---|---|---|---|---|---|---|---|---|---|---|
| `X1_events_ctx_after_category_filter` | events_ctx_after: properties filter (one month, 10M rows) | 200 | 7.007 | 2.2 | 414.2 MB | 36 | 1.44 GB | 3.5x | $0.0010 | Match |
| `X2_events_ctx_after_properties_scan` | events_ctx_after: read the whole properties column (one month) | 200 | 1.128 | - | 365.6 MB | 36 | 1.44 GB | 3.9x | $0.0009 | - |
| `X3_events_ctx_after_device_from_context` | events_ctx_after: device breakdown from context (the product path for device keys) | 200 | 3.278 | - | 457.9 MB | 36 | 1.44 GB | 3.1x | $0.0011 | - |
| `X1_events_ctx_before_category_filter` | events_ctx_before: properties filter (one month, 10M rows) | 200 | 6.446 | 2.7 | 504.8 MB | 36 | 1.53 GB | 3.0x | $0.0013 | Match |
| `X2_events_ctx_before_properties_scan` | events_ctx_before: read the whole properties column (one month) | 200 | 0.981 | - | 456.2 MB | 36 | 1.53 GB | 3.3x | $0.0011 | - |
| `X3_events_ctx_before_device_from_context` | events_ctx_before: device breakdown from context (the product path for device keys) | 200 | 3.481 | - | 457.9 MB | 36 | 1.53 GB | 3.3x | $0.0011 | - |

### Raw Rejection / Failure Responses

- `C7_persons_merged_exact` (cold): HTTP 422, `BasinSqlClient` classification `upstream`

  ```json
  {"result":null,"success":false,"errors":[{"code":40015,"message":"scan budget exceeded: scanning too much data for count(DISTINCT) without GROUP BY. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."}],"messages":["[40015] scan budget exceeded: scanning too much data for count(DISTINCT) without GROUP BY. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."]}
  ```

- `C7_persons_merged_exact` (cold_extended): HTTP 422, `BasinSqlClient` classification `None`

  ```json
  {"result":null,"success":false,"errors":[{"code":40015,"message":"scan budget exceeded: scanning too much data for count(DISTINCT) without GROUP BY. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."}],"messages":["[40015] scan budget exceeded: scanning too much data for count(DISTINCT) without GROUP BY. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."]}
  ```

- `F5_raw_step_users_exact` (cold_extended): HTTP 422, `BasinSqlClient` classification `None`

  ```json
  {"result":null,"success":false,"errors":[{"code":40015,"message":"scan budget exceeded: scanning too much data for count(DISTINCT), count(DISTINCT), count(DISTINCT) without GROUP BY. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."}],"messages":["[40015] scan budget exceeded: scanning too much data for count(DISTINCT), count(DISTINCT), count(DISTINCT) without GROUP BY. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."]}
  ```

- `F9_raw_ordered_single_scan` (cold): HTTP 422, `BasinSqlClient` classification `upstream`

  ```json
  {"result":null,"success":false,"errors":[{"code":40015,"message":"scan budget exceeded: scanning too much data for 2 unbounded window operators. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."}],"messages":["[40015] scan budget exceeded: scanning too much data for 2 unbounded window operators. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."]}
  ```

- `F9_raw_ordered_single_scan` (cold_extended): HTTP 422, `BasinSqlClient` classification `None`

  ```json
  {"result":null,"success":false,"errors":[{"code":40015,"message":"scan budget exceeded: scanning too much data for 2 unbounded window operators. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."}],"messages":["[40015] scan budget exceeded: scanning too much data for 2 unbounded window operators. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."]}
  ```


## Analysis (Hand-Written — Numbers Sourced from Tables Above and `report.json`)

### Verdict Summary

Every PoC 1 acceptance criterion in the brief was empirically satisfied. However, **the 6-month funnel cost criterion passes only when the funnel SQL uses the "two-scan" shape.** The 3-reference CTE shape from the generator README and ground truth (where `s1`, `s2`, and `s3` all reference `a`) returns exact results, but reads 142.5 GB at 600M rows—costing **$0.356** per query (2.4× the $0.15 cap). The two-scan shape produces the exact same answer while scanning 47.5 GB for **$0.119** in 5.8 s cold. This difference comes from SQL shape rather than engine capability, so standardizing every product funnel query (future `funnel` tool, `get_schema` guidance, M6 golden tests) on the two-scan shape is a condition of passing. Whether to classify this as "conditional" is up to G1 review.

No evidence emerged to trigger the `Container DuckDB` fallback (brief §6.8 decision rules). All mandatory queries finished within 15 s even at 600M rows, and every query with ground truth had 0% error.

### 600M-Row Measurement Methodology and Limits

To measure the brief's target scale (600M rows over 6 months) directly instead of extrapolating, we created `events_x6` (`scale6.py`) by committing a manifest that references each of `events`'s 184 data files six times. This incurs no extra storage cost while forcing the engine to scan and bill all 606M rows (6 files per partition). Because unique users, persons, and `event_id`s remain identical to `events`, funnel and revenue ground truths still hold verbatim while total row counts scale 6×.

- **Scanned bytes and billing are real.** Latency may be slightly optimistic compared to 600M distinct rows because the engine can cache the same files referenced six times within a single query.
- **Distinct key cardinality is at the 100M-row level.** Real 600M rows would carry 6× as many distinct `event_id`s, so memory-budget checks for `COUNT(DISTINCT event_id)` and `QUALIFY ROW_NUMBER()` may have been more lenient than at real 600M cardinality. `Z4` (QUALIFY revenue) and `Z6` (exact event count) should be re-checked at production scale.
- Because `events_x6` shares data files with `events`, compaction + snapshot expiration on `events_x6` would break `events`. We disabled both per-table compaction and snapshot expiration on `events_x6` prior to commit and confirmed success. **Never purge-drop `events_x6`.** `provision.py down` deletes the whole bucket safely.
- The CTE chain shape (`Z9`/`Z10`) estimated 271 GB in EXPLAIN and was skipped at 600M by our 200 GB single-query cost guard. Linear extrapolation from 101M yields $0.152, slightly above the $0.15 cap.

### Surprises vs. Expectations

1. **Budget rejections return `HTTP 422`, error code `40015` — not `400`.** Raw responses are quoted above. The message explains which operator exceeded budget (e.g., `scan budget exceeded: scanning too much data for count(DISTINCT) without GROUP BY. ...`). Rejections return in ~1 s before execution with no `metrics` (apparently unbilled, though not invoice-verified). Rejected queries:
   - 6-month `COUNT(DISTINCT person)` on top of the identity-merge JOIN (`C7`)
   - 3 `COUNT(DISTINCT CASE ...)` expressions in one `SELECT` (`F5`, `F7`)
   - Single-scan funnel using 2 unbounded windows `MIN(...) OVER (PARTITION BY actor)` (`F9`, `F10`, `Z2`, `Z3`)

   Conversely, single `COUNT(DISTINCT event_id)` (100M & 600M rows), `COUNT(DISTINCT distinct_id)`, monthly `GROUP BY` + `COUNT(DISTINCT)`, `QUALIFY ROW_NUMBER()` revenue (600M rows), and `QUALIFY` inside the merge CTE all succeeded. Documentation correctly warns that DISTINCT aggregates and window functions face budget checks, but actual enforcement depends on aggregate count, joins, and window count.
2. **CTEs are re-scanned on every reference.** Basin SQL inlines CTEs, so the README funnel scans `events` 6 times (`s1` 1× + `s2` 2× + `s3` 3×), reading 24.2 GB on a 15.0 GB table. The two-scan shape performs one scan for step 1 (the only scan reading `properties`) and one narrow shared scan for steps 2 & 3, rewriting "step 3 occurred after step 2" as "max step-3 timestamp ≥ t2" to get exact answers with no windows or `DISTINCT`.
3. **EXPLAIN estimates cannot be used directly as a naive cost guard.**
   - Estimates report **total post-pruning file bytes** without accounting for column projection—overestimating by 2.3× (revenue) up to 1,228× (`COUNT(*)`, answered from manifest stats).
   - **Scans inside scalar subqueries in the `SELECT` list estimate as 0 B.** All `SELECT (SELECT COUNT(*) FROM s1) ...` funnels (`F1`–`F4`, split runs `S_*`, and `Z1` which scanned 142.5 GB at 600M rows) and `E1` estimated **0 B**. Because `estimatePlanBytes` treats 0 as "reads no tables," product `run_sql` would let them through unchecked (fail-open).
   - Conversely, the default 10 GiB `MAX_SCAN_BYTES` blocks all 6-month queries even at 100M rows (15.0 GB estimate for 1–8 GB actual; 90 GB estimate at 600M) and even blocks 30-day timelines at 600M rows (17.8 GB estimate vs. 5 GB actual).
4. **Timelines have comfortable headroom.** At 100M rows, 7d two-step p95 was 3.65 s and 30d was 6.16 s. At 600M rows, heavy-user 7d timelines peaked at 8.4 s (query only) and 30d at 14.6 s. Adding `resolve_identity` (~1.4 s) puts 600M 7d p95 near the 10 s mark—worth watching before the brief's v1+ trigger (7d p95 > 30 s), though the 600M sample is skewed pessimistic (6 heaviest users, each duplicated 6×).
5. **`resolve_identity` scans `identity_edges` three times.** Each call scans 326 MB / 1,416 files on a 117 MB / 184-file table because `first_edge` is referenced in both `UNION` branches and again in `NOT EXISTS`. Cost is tiny ($0.0008/call), but this drives most of the 1.4 s latency.
6. **JSON getters are exact at 100M rows.** `json_get_str`/`int`/`float`/`bool`, nested paths (`properties.experiment.variant`, `context.os.name`), and `json_get_str` returning `NULL` on numeric keys all matched local DuckDB exactly despite troubleshooting docs claiming JSON functions are unimplemented.
7. **Monthly splits were unnecessary and cannot sum unique users.** Naively summing monthly funnels miscounts step 1 by +43% and step 3 by −30% (double-counting multi-month users and missing cross-month transitions), and `run_sql`'s 10,000-row cap prevents exact client-side user deduplication.
8. **Warm runs are faster but bill identically.** `J1` dropped from 11.3 s to 1.5 s and `C1` from 10.1 s to 1.6 s on warm runs, while `bytes_scanned` stayed unchanged.
9. **Moving PostHog device keys to `context`** cut `properties` filter scans by 18% and `properties` column size by 20% (at 50% PostHog share).
10. `approx_distinct` stayed within 0.3–1.0% error and ran across all 6-month scopes without rejection.

### Product Action Items

1. **`apps/mcp/src/sql/basin.ts` error classification**: Do not match budget rejections only on HTTP `400`; classify **`422` or error code `40015`** as non-retryable `budget_rejected`. Currently `422` falls through to `upstream` (`retryable: false`). Apply the `/budget/` message regex regardless of status code and add raw responses as contract-test fixtures.
2. **EXPLAIN guard (`guarded.ts`, `estimatePlanBytes`)**:
   - Treat a 0-byte estimate on a query referencing `events` as "unknown" and block it (closing the fail-open hole). Since scalar subqueries cause this, the static guard can also reject scalar subqueries in `SELECT` lists or advise rewriting as a `FROM` `CROSS JOIN`.
   - Recalibrate the threshold knowing estimates reflect full file bytes (10 GiB blocks every 6-month query even at 100M rows). Either set the estimate cap near full 6-month table size (~90 GB at 600M) and control real cost via `bytes_scanned` logging + tool SQL shapes, or compute column-projected estimates from catalog `column_sizes` (requires a catalog read token).
3. **`get_schema` guidance**:
   - Add: "CTEs are re-scanned on every reference—reference large CTEs only once," plus the two-scan funnel example.
   - Note that multiple `COUNT(DISTINCT)`s, `COUNT(DISTINCT)` over joins, or unbounded windows over 6 months can be rejected with `422`/`40015`, advising `approx_distinct` or `GROUP BY` instead (single `COUNT(DISTINCT event_id)` works, but exact merged person count `C7` was rejected).
4. **Future `funnel` tool & M6 golden tests**: Use the two-scan SQL (`funnelTwoScanSql` in `measure.ts`) as the template, pinned against `ground_truth.json` `funnel.*`.
5. **`resolve_identity` SQL**: Refactor to reference `first_edge` once, cutting edge scans from 3 to 1–2 and trimming two-step timeline latency.
6. (Lead scope) Note in the generator README that its funnel SQL is the correctness specification, but costs 3× to run as written. Update P2 status in `docs/work-plan.md` and change "`400`" in extension item 1 to observed `422`.

### Layout Caveats (Impact on Scan Cost)

- Data was loaded at 1 file/day (median 81 MB, max 110 MB). Live Pipelines writes small per-partition files every 60 s and compaction merges toward 128 MB. Post-compaction layout is similar, but **today's and yesterday's partitions may hold many small files**, increasing planning overhead and R2 request counts on 7-day timelines.
- Only 7 snapshots/manifests existed. Live tables commit every ~2 min (>100k commits in 6 months); planning overhead depends on how well `1d` snapshot expiration and manifest rewrites bound metadata growth, which was not exercised here.
- Parquet was written with pyarrow (max 1,048,576 rows/row group, ZSTD, dictionary, column stats) vs. Pipelines' `parquet-rs`. Because rows are unsorted and row-group stats prune very little, scan-byte differences should be small.
- `events` contains 1 Pipelines bootstrap row (project `hapsu-p2-bootstrap`, partition 2026-11-29). All ground-truth queries exclude it via `project_id = 'hapsu-poc'` and the 6-month `__ingest_ts` window.

### Re-Running

See `poc/1/README.md`. To re-run measurements only against the loaded stack, run `poc/1/run.sh measure`.
