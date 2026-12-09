# Hapsu PoC 5 Report — Real SDK Contracts, Empirical Cost & Leaked-Key Defense

> **Verdict: `PASS`** · Mode: `live` · Generated: 2026-12-09T01:53:46.562Z

## 1. Acceptance Criteria Summary

| Criterion | Status | Code | Summary |
|---|---|---|---|
| `retry_matrix` | **PASS** | `RETRY_MATRIX_COMPLETE` | All 4 SDKs (6 platform profiles) verified across 400, 401, 413, 429, 429+Retry-After, 503 with 0 duplicate deliveries. |
| `posthog_sdk_details` | **PASS** | `POSTHOG_DETAILS_VERIFIED` | PostHog RN $is_identified, $screen_name persistence, re-identify $anon_distinct_id (Android & iOS), and Python sent_at key verified. |
| `promoted_columns` | **PASS** | `PROMOTED_COLUMNS_VERIFIED` | Observed 153/153 live rows (40.14 s visibility); client Geo 144/144 (KR); all 10 promoted columns verified. |
| `python_no_geo` | **PASS** | `PYTHON_NO_GEO_VERIFIED` | All 9 live Python server rows had platform='server', country_code=NULL, no context.hapsu.geo, and NULL device columns (while 144 client rows received real CF Geo). |
| `empirical_cost_and_reconciliation` | **PASS** | `BILLING_RECONCILED` | 1-week run (168 h, 1,400,020 events) reconciled within tolerance against CF GraphQL & invoice. |
| `leaked_key_attack` | **PASS** | `DO_QUOTA_CAPPED_ATTACK` | Leaked key capped at 309,336,776 / 400,000,000 B effective budget (0 B overshoot, 55 quota_exceeded 429s, Retry-After <= 60 s); healthy key 2 20/20 HTTP 200. |
| `teardown` | **PASS** | `TEARDOWN_CLEAN` | Instance hapsu-p6-q1upzm torn down in 63.91 s with 0 leftovers and 0 remaining DO namespaces. |

## 2. Four-SDK Per-Status Retry Matrix (G2 Policy Basis)

| SDK Profile | Version | 400 | 401 | 413 | 429 | 429+Retry-After | 503 |
|---|---|---|---|---|---|---|---|
| `segment-rn-android` | 2.24.2 | 1x dropped_first_attempt · dropped | 1x dropped_first_attempt · dropped | 1x dropped_first_attempt · dropped | 7x kept_until_recovery · recov✓ | 15x kept_until_recovery · recov✓ | 12x kept_until_recovery · recov✓ |
| `segment-rn-ios` | 2.24.2 | 1x dropped_first_attempt · dropped | 1x dropped_first_attempt · dropped | 1x dropped_first_attempt · dropped | 8x kept_until_recovery · recov✓ | 15x kept_until_recovery · recov✓ | 12x kept_until_recovery · recov✓ |
| `posthog-rn-android` | 4.87.3 | 1x dropped_first_attempt · dropped | 1x dropped_first_attempt · dropped | 8x batch_halved_then_dropped · recov✓ | 4x retried_then_dropped · dropped | 4x retried_then_dropped · dropped | 4x retried_then_dropped · dropped |
| `posthog-rn-ios` | 4.87.3 | 1x dropped_first_attempt · dropped | 1x dropped_first_attempt · dropped | 8x batch_halved_then_dropped · recov✓ | 4x retried_then_dropped · dropped | 4x retried_then_dropped · dropped | 4x retried_then_dropped · dropped |
| `segment-python` | 2.4.0 | 1x dropped · dropped | 1x dropped · dropped | 1x dropped · dropped | 11x dropped · recov✓ | 6x dropped · recov✓ | 11x dropped · recov✓ |
| `posthog-python` | 7.91.4 | 1x dropped · dropped | 1x dropped · dropped | 1x dropped · dropped | 4x dropped · recov✓ | 4x dropped · recov✓ | 4x dropped · recov✓ |

- **Decision #8 (Keep 401)**: All 4 pinned SDKs discard HTTP 401 on attempt 1 (Android 608 s long-401 confirmed 0 retries; supports keeping 401).
- **Decision #13 (429 Retry-After ≤ 60 s)**: Segment RN/Python retry with Retry-After and recover with 0 duplicates; PostHog RN/Python drop after 4 attempts (RN ignores Retry-After, ~3 s spacing). Supports documenting 60 s Retry-After cap.

## 3. PostHog SDK Contract Details

| Check | Android (`4.87.3`) | iOS (`4.87.3`) |
|---|---|---|
| `$is_identified` on `capture()` (absent on `$identify`, survives restart, false after reset) | Confirmed | Confirmed |
| `$screen_name` persists to track/`$identify`, clears on restart & reset | Confirmed | Confirmed |
| Re-identify without `reset()` sends previous user as `$anon_distinct_id` | No (original anon ID) | No (original anon ID) |

- **PostHog Python `sent_at` key**: `sent_at` (verified=true, fixture `fixtures/posthog/python/7.91.4-contract/batch-all-call-types-plain.json`).

## 4. Promoted Column Eligible-Row Fill Rates (7 Core + 3 Web)

Local v2 adapter replay across all recorded fixtures (plus live Cloudflare Basin SQL verification below):

| Column | Scope | segment-rn-android | segment-rn-ios | posthog-rn-android | posthog-rn-ios | segment-python | posthog-python | segment-web | posthog-web |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `session_id` | core | 0% (0/24) | 0% (0/24) | 100% (27/27) | 100% (27/27) | 0% (0/23) | 7.4% (2/27) | 0% (0/60) | 100% (63/63) |
| `view_name` | core | 100% (2/2) | 100% (2/2) | 100% (3/3) | 100% (3/3) | 66.7% (4/6) | 100% (1/1) | 20% (6/30) | 0% (0/33) |
| `platform` | core | 100% (24/24) | 100% (24/24) | 100% (27/27) | 100% (27/27) | 100% (23/23) | 100% (27/27) | 100% (60/60) | 100% (63/63) |
| `os_name` | core | 100% (24/24) | 100% (24/24) | 100% (27/27) | 100% (27/27) | 0% (0/23) | 0% (0/27) | 0% (0/60) | 100% (63/63) |
| `os_version` | core | 100% (24/24) | 100% (24/24) | 100% (27/27) | 100% (27/27) | 0% (0/23) | 0% (0/27) | 0% (0/60) | 66.7% (42/63) |
| `app_version` | core | 100% (24/24) | 100% (24/24) | 100% (27/27) | 100% (27/27) | 0% (0/23) | 0% (0/27) | 0% (0/60) | 0% (0/63) |
| `country_code` | core | 100% (24/24) | 100% (24/24) | 100% (27/27) | 100% (27/27) | 0% (0/23) | 0% (0/27) | 100% (60/60) | 100% (63/63) |
| `page_host` | web | — | — | — | — | — | — | 100% (60/60) | 100% (63/63) |
| `page_path` | web | — | — | — | — | — | — | 100% (60/60) | 100% (63/63) |
| `referrer_host` | web | — | — | — | — | — | — | 70% (42/60) | 66.7% (42/63) |

### Live Cloudflare Edge & Basin SQL Verification

- Instance: `hapsu-p6-q1upzm` · Observed rows: **153** · Edges: **26** · Visibility wait: **40.14 s**
- Client SDK real `request.cf` Geo: **144/144** (`KR`)
- Python Server SDK isolation: **9** rows · Geo non-null: **0** · `context.hapsu.geo`: **0** · device cols non-null: **0**
- Observed Parquet compression ratio: **1.31×**

## 5. Empirical Payload Sizing & §6.8 Monthly Cost Table

| SDK | Events | Event Reqs | Aux Reqs (Ratio) | Mean Batch | Wire B/ev | Output JSON B/ev (p50 / p95) | Incl. Edges B/ev |
|---|---:|---:|---:|---:|---:|---:|---:|
| `segment-rn-android` | 24 | 15 | 2 (0.133) | 1.6 | 862.8 | 1277.5 (1268/1312) | 1331 |
| `segment-rn-ios` | 24 | 16 | 2 (0.125) | 1.5 | 872 | 1273.5 (1264/1308) | 1326.3 |
| `posthog-rn-android` | 27 | 20 | 4 (0.2) | 1.35 | 872.3 | 1400.1 (1406/1467) | 1447.5 |
| `posthog-rn-ios` | 27 | 21 | 4 (0.19) | 1.29 | 839.2 | 1353.1 (1359/1420) | 1399.9 |
| `segment-python` | 23 | 4 | 0 (0) | 5.75 | 299.8 | 651.6 (650/695) | 750 |
| `posthog-python` | 27 | 15 | 5 (0.333) | 1.8 | 687.4 | 970.1 (784/3064) | 1013.6 |
| `segment-web` | 60 | 60 | 24 (0.4) | 1 | 1111.4 | 1462.1 (1381/2074) | 1531.9 |
| `posthog-web` | 63 | 63 | 40 (0.635) | 1 | 1808.8 | 3152.2 (2655/5208) | 3214.3 |

Projected Monthly Cost (Pay-as-You-Go, measured range **750–3214.3 B/event**, Parquet **8.56×**):

| Scale | Uncompressed GB/mo | Workers Base+Extra | Pipelines Sink | R2 Storage | Catalog | Basin SQL | Projected Total |
|---|---:|---:|---:|---:|---:|---:|---:|
| 10M events/mo | 7.5–32.14 GB | $5.00 | $0.00–$0.00 | $0.01 | $0.00 | $0.50 | **$5.51–$5.51** |
| 50M events/mo | 37.5–160.72 GB | $5.00 | $0.00–$6.64 | $0.64 | $0.45 | $1.98 | **$8.07–$14.71** |
| 100M events/mo | 75–321.43 GB | $5.45 | $1.50–$16.29 | $1.43 | $4.50 | $4.98 | **$17.86–$32.65** |

### 1-Week Billing Reconciliation

- Window: 2026-12-02T01:45:10.093Z → 2026-12-09T01:44:52.136Z (**168 h**)
- Ledger: **1,400,020** events · **1,484,442,362** est. output bytes · **105,002** event reqs + **10,499** aux reqs
- GraphQL Analytics: Workers reqs **118251** · DO reqs **8298** · Pipelines bytesIn **1421409009** · Drops **0**
- Modeled incremental cost: **$0.00** · Invoice actual: **$0.00** · Within tolerance: **true**

## 6. Leaked-Key Attack Simulation (`WriteKeyQuota` DO + Rate Limiting)

- Instance: `hapsu-p6-q1upzm` · Configured budget: **2,000,000,000 B/day** (chunk 8,000,000 B)
- Flood: **194** requests in **19.78 s** → `quota_exceeded` 429: **55**, `byte_limited` 429: **77**
- Accepted output bytes: **309,336,776 B** · Overshoot: **0 B** · Max `Retry-After`: **60 s**
- Post-window refusal (+21 s): HTTP **429** (`quota_exceeded`, `Retry-After: 60`)
- Healthy key 2 unaffected: **20/20** HTTP 200 · DO invocations (GraphQL): **0**
- Production default extrapolation: **100 GB/day · 12 GB/hr** → worst case **$6.00/day** (≥ 8.33 h sustained flood).

