# Hapsu PoC 5 Interim Report (48-Hour Checkpoint)

> **Status: `IN_PROGRESS` (Day 2 / 7 — 28.5% complete)**
> **Checkpoint time**: 2026-12-04 10:40 KST (01:40 UTC) · **Active instance**: `hapsu-p6-q1upzm`
> **Target completion**: 2026-12-09 10:45 KST (01:45 UTC, 168 h)
> **Scope**: Real 4-SDK (+ 2 Web SDK) contracts, 10 promoted columns, Python no-Geo isolation, empirical §6.8 cost table, leaked-key DO byte-quota defense, and 1-week billing reconciliation (`P6`). Final machine-readable `poc/5/report.json` and `poc/5/report.md` will be generated upon completion, invoice reconciliation, and clean teardown.

---

## 1. Executive Summary & Criteria Scorecard

All **non-duration criteria (C1, C2, C3, C4, C6)** are already empirically **PASS** on live Cloudflare infrastructure (`hapsu-p6-q1upzm`), and **C7 (clean teardown)** was verified in the preceding live rehearsal (`hapsu-p6-cjl7kb`). The 7-day soak (**C5**) is running smoothly on schedule at **47.9 h / 168 h (28.5%)** with **0 lost events**, **0.000% duplicates**, and **0 Pipelines drops**.

| # | Criterion | Status | Evidence Summary |
|---|---|---|---|
| **C1** | 4-SDK per-status retry matrix (`400`/`401`/`413`/`429`/`429+Retry-After`/`503`) | **PASS** | All 4 required SDKs (6 platform profiles: Segment RN `2.24.2` Android/iOS, PostHog RN `4.87.3` Android/iOS, Segment Python `2.4.0`, PostHog Python `7.91.4`) verified with **0** duplicate deliveries |
| **C2** | PostHog RN & Python contract details | **PASS** | RN `$is_identified`, `$screen_name` persistence/reset, re-identify `$anon_distinct_id` (original anon ID, Android & iOS), and Python top-level `sent_at` key confirmed |
| **C3** | 10 promoted columns (7 core + 3 web) & live `request.cf` Geo | **PASS** | Local v2 replay across 8 SDK profiles (0 rejected) + live `hapsu-p6-q1upzm` Basin SQL: **153/153** rows in **40.14 s**, **26** identity edges, real `request.cf` Geo **144/144 (`KR`)** |
| **C4** | No Geo on Python server events | **PASS** | Live `segment-analytics-python 2.4.0` (5 rows) + `posthog 7.91.4` (4 rows) = **9/9** `platform='server'`, `country_code=NULL`, no `context.hapsu.geo`, `os_*`/`app_version` `NULL` |
| **C5** | Empirical §6.8 cost table & 1-week billing reconciliation | **IN PROGRESS** | Empirical payload sizing & monthly cost table computed (**10M `$5.54` · 50M `$8.25–$14.89` · 100M `$18.21–$33.00`**); 7-day soak at **399,050 / 1,400,000** ledger (**399,336** Basin SQL distinct rows, **0%** dupes/loss), 2 UTC daily GraphQL snapshots collected |
| **C6** | Leaked-key abuse attack simulation (`WriteKeyQuota` DO + Rate Limiting) | **PASS** | Live `hapsu-p6-q1upzm`: **194 req / 19.78 s** flood → **55** `quota_exceeded` 429s + **77** `byte_limited` 429s · `wrangler tail` accepted **309,336,776 / 400,000,000 B** (**0 B overshoot**, max `Retry-After` **60 s**) · +21 s post-window check **429 `quota_exceeded` (`Retry-After: 60`)** · healthy key 2 **20/20 HTTP 200** |
| **C7** | Clean teardown (0 leftovers, 0 DO namespaces) | **PASS (rehearsal)** | Verified on `hapsu-p6-cjl7kb` (**36.52 s**, **0** leftovers, **0** DO namespaces); final `hapsu-p6-q1upzm` teardown scheduled after Day 7 reconciliation |

---

## 2. Four-SDK Retry Matrix & PostHog Contract Details (G2 Policy Basis)

### Per-Status Retry Summary

| SDK Profile | Version | 400 | 401 | 413 | 429 | 429 + `Retry-After` | 503 |
|---|---|---|---|---|---|---|---|
| `segment-rn-android` | 2.24.2 | 1x drop | 1x drop (608 s long-401: 0 retries) | 1x drop | 7x kept · recov✓ | 15x kept · recov✓ | 12x kept · recov✓ |
| `segment-rn-ios` | 2.24.2 | 1x drop | 1x drop | 1x drop | 8x kept · recov✓ | 15x kept · recov✓ | 12x kept · recov✓ |
| `posthog-rn-android` | 4.87.3 | 1x drop | 1x drop | 8x split `8→4→2→1` · 6/8 recov | 4x (~3 s) · drop | 4x (~3 s, ignores header) · drop | 4x (~3 s) · drop |
| `posthog-rn-ios` | 4.87.3 | 1x drop | 1x drop | 8x split `8→4→2→1` · 6/8 recov | 4x (~3 s) · drop | 4x (~3 s, ignores header) · drop | 4x (~3 s) · drop |
| `segment-python` | 2.4.0 | 1x drop | 1x drop | 1x drop | 11x exp backoff · recov✓ | re-queue (`Retry-After`) · recov✓ | 11x exp backoff · recov✓ |
| `posthog-python` | 7.91.4 | 1x drop | 1x drop | 1x drop | 4x (`1/2/4 s`) · recov✓ | 4x (`10 s`) · recov✓ | 4x (`1/2/4 s`) · recov✓ |

- **G2 Decision #8 (Keep `401`)**: Strongly supported. All 4 pinned SDKs discard `401` on attempt 1 (Android 608 s long-401 confirmed 0 retries).
- **G2 Decision #13 (`429 quota_exceeded`, `Retry-After ≤ 60 s`)**: Strongly supported. Segment RN/Python recover with 0 duplicates; PostHog RN/Python drop after 4 attempts regardless of longer `Retry-After` values (document SDK behavior as contract).
- **PostHog Details (C2)**: Confirmed on both Android and iOS that `$is_identified` is present on `capture()` (absent on `$identify`, survives restart, resets to `false` on `reset()`), `$screen_name` persists through subsequent tracks/`$identify` and clears on restart/reset, and re-identifying without `reset()` sends the **original anonymous ID** as `$anon_distinct_id` (safe against user→user merges). PostHog Python `7.91.4` confirmed top-level batch key `sent_at`.

---

## 3. Promoted Columns (7 Core + 3 Web) & Live Geo Isolation

### Local v2 Adapter Replay Fill Rates (All Recorded Fixtures, 0 Rejected)

| Column | Scope | Seg RN (And/iOS) | PH RN (And/iOS) | Seg Py | PH Py | Seg Web | PH Web |
|---|---|---:|---:|---:|---:|---:|---:|
| `session_id` | core | 0% | 100% | 0% | 7.4% | 0% | 100% |
| `view_name` | core | 100% (2/2) | 100% (3/3) | 66.7% (4/6) | 100% (1/1) | 20% (6/30) | 0% (0/33) |
| `platform` | core | 100% | 100% | 100% (`server`) | 100% (`server`) | 100% (`web`) | 100% (`web`) |
| `os_name` | core | 100% | 100% | 0% | 0% | 0% | 100% |
| `os_version` | core | 100% | 100% | 0% | 0% | 0% | 66.7% |
| `app_version` | core | 100% | 100% | 0% | 0% | 0% | 0% |
| `country_code` | core | 100% | 100% | 0% | 0% | 100% | 100% |
| `page_host` | web | — | — | — | — | 100% | 100% |
| `page_path` | web | — | — | — | — | 100% | 100% |
| `referrer_host` | web | — | — | — | — | 70.0% | 66.7% |

### Live Cloudflare Verification (`hapsu-p6-q1upzm`)

- **Sent / Observed**: **153 / 153** events across all 8 SDK profiles (visibility **40.14 s**) + **26** `identity_edges` rows.
- **Client SDK real `request.cf` Geo**: **144 / 144 (100%)** populated with `country_code = "KR"`.
- **Python Server SDK isolation**: **9 / 9 (100%)** had `platform = "server"`, `country_code = NULL`, zero `context.hapsu.geo`, and `os_name` / `os_version` / `app_version` all `NULL`.
- **G2 Schema Freeze Assessment**: Ready to freeze `events` (30 user columns + `__ingest_ts`) and `identity_edges` (9 columns).

---

## 4. Empirical Payload Sizing & Projected §6.8 Monthly Cost Table

Measured by replaying recorded fixtures through the production `normalization_version = 2` adapters (`eventsRowSchema` + `identityEdgesRowSchema` UTF-8 JSON bytes, matching Pipelines sink billing):

| SDK Profile | Events | Mean Batch | Aux/Event Req Ratio | Wire B/ev | Output JSON B/ev (p50 / p95) | Incl. Edges B/ev |
|---|---:|---:|---:|---:|---:|---:|
| `segment-python` | 23 | 5.75 | 0.000 | 299.8 | 651.6 (650 / 695) | **750.0** |
| `posthog-python` | 27 | 1.80 | 0.333 | 687.4 | 970.1 (784 / 3064) | **1,013.6** |
| `segment-rn` (And/iOS) | 48 | 1.55 | 0.129 | 867.4 | 1,275.5 (1,266 / 1,310) | **1,328.7** |
| `posthog-rn` (And/iOS) | 54 | 1.32 | 0.195 | 855.8 | 1,376.6 (1,383 / 1,444) | **1,423.7** |
| `segment-web` | 60 | 1.00 | 0.400 | 1,111.4 | 1,462.1 (1,381 / 2,074) | **1,531.9** |
| `posthog-web` | 63 | 1.00 | 0.635 | 1,808.8 | 3,152.2 (2,655 / 5,208) | **3,214.3** |

Projected monthly pay-as-you-go cost (**750–3,214.3 B/event**, 7× Parquet compression, batch=10, aux ratio 0.15):

| Scale | Uncompressed GB/mo | Workers | Pipelines Sink | R2 Storage | Catalog | Basin SQL | Projected Total | Brief §6.8 Estimate |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **10M events/mo** | 7.5–32.1 GB | $5.00 | $0.00 | $0.04 | $0.00 | $0.50 | **$5.54** | ~$6 / mo |
| **50M events/mo** | 37.5–160.7 GB | $5.00 | $0.00–$6.64 | $0.82 | $0.45 | $1.98 | **$8.25–$14.89** | ~$7–$18 / mo |
| **100M events/mo** | 75.0–321.4 GB | $5.45 | $1.50–$16.29 | $1.78 | $4.50 | $4.98 | **$18.21–$33.00** | ~$15–$44 / mo |

---

## 5. Leaked-Key Attack Simulation (`WriteKeyQuota` DO + Rate Limiting)

Verified twice on independent live Cloudflare instances (rehearsal `hapsu-p6-cjl7kb` + main instance `hapsu-p6-q1upzm`):

| Metric | Main Instance (`hapsu-p6-q1upzm`) | Rehearsal (`hapsu-p6-cjl7kb`) | Pass Criterion |
|---|---:|---:|---|
| Effective cap tested | `400,000,000 B/hr` (8 MB chunk) | `400,000,000 B/hr` (8 MB chunk) | Budget enforced |
| Flood requests / duration | 194 req / 19.78 s | 175 req / 25.58 s | — |
| `429 quota_exceeded` / `byte_limited` | **55** / **77** | **42** / **67** | `quota_exceeded > 0` |
| Accepted output bytes (`wrangler tail`) | **309,336,776 B** | **329,293,068 B** | `≤ 400,000,000 B` |
| Budget overshoot | **0 B** | **0 B** | `0 B` |
| Max `Retry-After` observed | **60 s** | **60 s** | `1..60 s` |
| Post-window (+21 s) refusal | **429 `quota_exceeded` (`Retry-After: 60`)** | **429 `quota_exceeded` (`Retry-After: 60`)** | Persistent `429` |
| Healthy key 2 unaffected | **20 / 20 HTTP 200** | **20 / 20 HTTP 200** | 100% HTTP 200 |
| Default production extrapolation | `100 GB/day · 12 GB/hr` → **$6.00/day** worst case (≥ 8.33 h flood) | Same | Confirmed |

---

## 6. 7-Day Soak 48-Hour Checkpoint & Day 7 Projection (`hapsu-p6-q1upzm`)

### Observed Through 2026-12-04 10:40 KST (47.9 h / 168 h)

- **Ledger (`soak-state.json`)**: **399,050 / 1,400,000** events (**28.5%**, matching 47.9/168 h wall-clock pace), `event_requests: 29,929`, `aux_requests: 2,991`.
  - Failures: `2,456` total, **all** during the Day 1 `2 GB/day` quota-exhaustion window (`06:19–13:24 UTC`); **0 failures across the last 36.2 consecutive hours** since raising `hapsu-p6-q1upzm-ingest` to production defaults (`100 GB/day · 12 GB/hr`).
- **Basin SQL ground truth (since soak start `2026-12-02 01:45:10 UTC`, `project_id='p6'`)**:
  - `total_rows`: **399,336** · `distinct_events`: **399,336** → **0.000% duplicates, 0 lost events**.
- **24-hour `cf status` Pipelines drop check**: `events` **205,520**, `identity_edges` **42,292**, **`dropped: 0`**, **`decode_errors: 0`**.

### Collected UTC Daily GraphQL Analytics Snapshots

| UTC Date | Workers Reqs | Workers Errors | DO Reqs | `events` Records / Bytes In | `identity_edges` Records / Bytes In | Pipelines Drops / Decode Errs | Notes |
|---|---:|---:|---:|---:|---:|---:|---|
| `2026-12-02` | 18,171 | **0** | 1,294 | 228,225 / 368.60 MB | 36,839 / 9.87 MB | **0 / 0** | Partial day (22.25 h); includes `309.3 MB` attack flood + `live-sdk` |
| `2026-12-03` | 16,526 | **0** | 1,229 | 208,950 / 164.90 MB | 42,588 / 11.44 MB | **0 / 0** | Clean full 24 h soak (~789 B/event, ~269 B/edge, ~51.2 DO calls/hr) |

### Projected Day 7 Completion Totals (`2026-12-09 10:45 KST`)

| Resource | Projected 7-Day Total | Free Tier Allowance | Projected Incremental Cost |
|---|---:|---:|---:|
| Events ingested | **1,400,000** (0% loss, 0% dupes) | — | — |
| Workers requests | **~117,000** (0 errors) | 10,000,000 / mo | **$0.00** |
| `WriteKeyQuota` DO requests | **~8,700** (~1,230 / day) | 1,000,000 / mo | **$0.00** |
| Pipelines `bytes_in` (both sets) | **~1.45 GB** (309 MB attack + ~1.14 GB soak) | 50 GB / mo (`$0.06/GB`) | **$0.00** *(~$0.09 if paid)* |
| R2 storage (Parquet) | **~0.25–0.35 GB** | 10 GB / mo | **$0.00** |
| Basin Catalog / SQL | ~15k ops / < 1 GB scanned | 1M ops / 10 GB | **$0.00** |
| **Projected 1-week incremental bill** | — | — | **$0.00** *(well under $1 cap)* |

---

## 7. Operational Findings & Pre-Reconcile Action Items

1. **G2 Finding — `8 MB` DO Chunk Amplification on Low-Volume Traffic (Confirmed Across 2 Days)**:
   - On `2026-12-02`, `2 GB/day` (`250` × `8 MB` chunks) was exhausted in **4.57 hours** on only **46.8 MB** of actual payload (~55 isolates/hr ≈ **~43× chunk amplification**).
   - On clean full day `2026-12-03`, `do_requests` was **1,229/day** (**51.2 isolates/hr** ≈ **~9.83 GB/day** reserved for **176.3 MB/day** real bytes), confirming the exact same turnover rate.
   - **Recommendation for G2**: Production defaults (`100 GB/day · 12 GB/hr` = 12,500 isolates/day headroom) are safe for single-region/moderate workloads, but when operators configure lower budgets (e.g., `20 GB/day · 3 GB/hr` in `docs/guides/costs-and-quotas.md`), `QUOTA_CHUNK_BYTES` should scale down proportionally (or default lower, e.g. `1–2 MB`) to avoid false `429`s on multi-colo low-volume traffic.
2. **CLI Note — `cf init` `verify` Transient `404`**:
   - Observed two transient `verify` failures on newly deployed `workers.dev` routes before edge propagation completed; retrying `404` inside `cf init`'s `verify` step is recommended.
3. **Pre-Day-7 `reconcile` Harness Improvements (Non-Disruptive, Before 12/09)**:
   - Update `buildSoakReconciliation` in `poc/5/lib/soak.ts` to scope Basin SQL counts by `project_id` + `__ingest_ts` instead of `json_get_str(properties, 'poc5_run_tag')` (which misses ~2% Segment `identify` rows that have empty `properties`).
   - Record both actual synthetic soak bytes/event (~844 B/ev incl. edges) and fixture-based bytes/event (750–3,214 B/ev) clearly during Day 7 reconciliation so `pipelines_bytes_ratio` reflects an exact apples-to-apples comparison alongside Day 1's 309 MB attack traffic.
