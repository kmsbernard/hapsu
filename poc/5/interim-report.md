# Hapsu PoC 5 Interim Report (134-Hour / ~80% Checkpoint)

> **Status: `IN_PROGRESS` (Day 5.6 / 7 — 79.8% complete)**
> **Checkpoint time**: 2026-12-08 00:48 KST (2026-12-07 15:48 UTC) · **Active instance**: `hapsu-p6-q1upzm`
> **Target completion**: 2026-12-09 10:45 KST (01:45 UTC, 168 h)
> **Scope**: Real 4-SDK (+ 2 Web SDK) contracts, 10 promoted columns, Python no-Geo isolation, empirical §6.8 cost table, leaked-key DO byte-quota defense, and 1-week billing reconciliation (`P6`). Final machine-readable `poc/5/report.json` and `poc/5/report.md` will be generated upon completion, invoice reconciliation, and clean teardown.

---

## 1. Executive Summary & Criteria Scorecard

All **non-duration criteria (C1, C2, C3, C4, C6)** are empirically **PASS** on live Cloudflare infrastructure (`hapsu-p6-q1upzm`), **C7 (clean teardown)** was verified in the preceding live rehearsal (`hapsu-p6-cjl7kb`), and **C5 (7-day soak & billing reconciliation)** has reached **134.05 h / 168 h (79.8% · 1.12M events)** with **0.000% duplicates**, **0 Pipelines drops**, **`0` Workers errors across 94,954 requests**, and a live read-only `reconcile` dry-run already passing within tolerance (**`pipelines_bytes_ratio = 0.944`**, **`workers_requests_ratio = 1.030`**).

| # | Criterion | Status | Evidence Summary |
|---|---|---|---|
| **C1** | 4-SDK per-status retry matrix (`400`/`401`/`413`/`429`/`429+Retry-After`/`503`) | **PASS** | All 4 required SDKs (6 platform profiles: Segment RN `2.24.2` Android/iOS, PostHog RN `4.87.3` Android/iOS, Segment Python `2.4.0`, PostHog Python `7.91.4`) verified with **0** duplicate deliveries |
| **C2** | PostHog RN & Python contract details | **PASS** | RN `$is_identified`, `$screen_name` persistence/reset, re-identify `$anon_distinct_id` (original anon ID, Android & iOS), and Python top-level `sent_at` key confirmed |
| **C3** | 10 promoted columns (7 core + 3 web) & live `request.cf` Geo | **PASS** | Local v2 replay across 8 SDK profiles (0 rejected) + live `hapsu-p6-q1upzm` Basin SQL: **153/153** rows in **40.14 s**, **26** identity edges, real `request.cf` Geo **144/144 (`KR`)** |
| **C4** | No Geo on Python server events | **PASS** | Live `segment-analytics-python 2.4.0` (5 rows) + `posthog 7.91.4` (4 rows) = **9/9** `platform='server'`, `country_code=NULL`, no `context.hapsu.geo`, `os_*`/`app_version` `NULL` |
| **C5** | Empirical §6.8 cost table & 1-week billing reconciliation | **IN PROGRESS (79.8%)** | §6.8 monthly cost table computed (**10M `$5.54` · 50M `$8.25–$14.89` · 100M `$18.21–$33.00`**); 7-day soak at **1,117,220 / 1,400,000** ledger (**1,116,961** Basin SQL distinct rows, **0%** dupes, **0** Pipelines drops); live dry-run `reconcile` **`within_tolerance: true`** (`bytes_ratio: 0.944`); R2 storage **155.46 MB** (**~7.5×** empirical compression) |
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

Projected monthly pay-as-you-go cost (**750–3,214.3 B/event**, 7× Parquet compression — empirically confirmed at **~7.5×** on live R2 at 1.12M rows — batch=10, aux ratio 0.15):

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

## 6. 7-Day Soak 134-Hour Checkpoint & Day 7 Projection (`hapsu-p6-q1upzm`)

### Observed Through 2026-12-08 00:48 KST (134.05 h / 168 h — 79.8%)

- **Ledger (`soak-state.json`)**: **1,117,220 / 1,400,000** events (**79.80%**, exact match to `134.05 / 168 h = 79.79%`), `event_requests: 83,792`, `aux_requests: 8,378`.
  - Failures: `2,459` cumulative (`2,456` during the Day 1 `2 GB/day` quota-exhaustion window; only **3** transient client-side retries across **122.4 consecutive hours / 80,850+ requests** since raising quota to production defaults — 99.996% first-attempt success).
- **Basin SQL ground truth (`__ingest_ts >= 2026-12-02 01:45:10 UTC`, `project_id = 'p6'`)**:
  - `hapsu.events`: **`1,116,961` total rows / `1,116,961` distinct `event_id`** (**0.000% duplicates**; delta of 259 events is strictly the in-flight 2-minute Pipelines flush tail, `last_ts = 2026-12-07T15:46:19Z`).
  - `hapsu.identity_edges`: **`244,890` rows** (matches the deterministic adapter expectation of `0.2231 edges/event` including implicit `track` edges).
- **Live R2 Storage, Parquet Compression & Catalog Compaction**:
  - R2 bucket usage (`2026-12-07T15:00Z`): **`155.46 MB`** payload (`6,570` objects) vs **`~1.17 GB`** cumulative Pipelines `bytes_in` (soak + Day 1 `p6_attack` 61,988 rows + `identity_edges`) → **~7.5× empirical R2 storage ratio** (including Iceberg metadata and 1-day unexpired snapshots, validating the brief's `7×` modeling assumption).
  - R2 Data Catalog automatic compaction (`128 MB` target + 1-day snapshot expiration) actively verified: scanning all `1,116,961` rows reads only **`123` active files (`15.71 MB` scanned)**, down from `201` files (`16.29 MB`) two hours earlier even as 21,000 new events arrived.
- **Bonus Verification — Weekly TTL Cleanup Cron (`hapsu-cleanup`)**:
  - `hapsu-p6-q1upzm-cleanup-ttl` triggered automatically on schedule (`37 18 * * SUN`, `2026-12-06T18:37Z` = `12/07 03:37 KST`) and exited **`complete`** in **16 seconds**.
- **Live Read-Only `reconcile` Dry-Run (`134.05 h`)**:
  - Combined normalized Worker output (`computeSyntheticSoakOutputBytes` + Day 1 attack): **`1,247.08 MB`** vs Cloudflare GraphQL `pipelines_bytes_in`: **`1,176.91 MB`** → **`pipelines_bytes_ratio = 0.944`** (centered in `[0.85, 1.25]`), **`workers_requests_ratio = 1.030`**, **`pipelines_drops = 0`**, **`within_tolerance = true`**.

### Collected UTC Daily GraphQL Analytics Snapshots (Days 1–6)

| UTC Date | Workers Reqs | Workers Errors | DO Reqs | `events` Records / Bytes In | `identity_edges` Records / Bytes In | Pipelines Drops / Decode Errs | Notes |
|---|---:|---:|---:|---:|---:|---:|---|
| `2026-12-02` | 18,171 | **0** | 1,294 | 228,225 / 368.60 MB | 36,839 / 9.87 MB | **0 / 0** | Partial day (22.25 h); includes `309.3 MB` attack flood + `live-sdk` |
| `2026-12-03` | 16,526 | **0** | 1,229 | 208,950 / 164.90 MB | 42,588 / 11.44 MB | **0 / 0** | Full 24 h soak (`~789 B/ev`, `~269 B/edge`) |
| `2026-12-04` | 16,424 | **0** | 1,108 | 202,020 / 159.09 MB | 47,095 / 12.65 MB | **0 / 0** | Full 24 h soak |
| `2026-12-05` | 16,526 | **0** | 1,067 | 204,085 / 160.79 MB | 46,701 / 12.54 MB | **0 / 0** | Full 24 h soak |
| `2026-12-06` | 16,467 | **0** | 1,083 | 197,545 / 155.60 MB | 46,614 / 12.52 MB | **0 / 0** | Full 24 h soak (Workers/DO backfilled cleanly via `reconcile`) + Sunday TTL Cron |
| `2026-12-07` | 10,840 | **0** | 741 | 127,550 / 100.58 MB | 30,860 / 8.32 MB | **0 / 0** | Partial day through `15:48 UTC` (15.8 h) |
| **Total (134 h)** | **94,954** | **0** | **6,522** | **1,168,375 / 1,109.56 MB** | **250,697 / 67.34 MB** | **0 / 0** | **4-day steady-state avg: `16,486` Workers · `1,122` DO · `172.4 MB/day`** |

### Projected Day 7 Completion Totals (`2026-12-09 10:45 KST`)

| Resource | Projected 7-Day Total | Free Tier Allowance | Projected Incremental Cost |
|---|---:|---:|---:|
| Events ingested (`p6`) | **1,400,000** (0% loss, 0% dupes) | — | — |
| Workers requests | **~118,000** (**0** errors) | 10,000,000 / mo | **$0.00** |
| `WriteKeyQuota` DO requests | **~8,100** (~1,122 / steady day) | 1,000,000 / mo | **$0.00** |
| Pipelines `bytes_in` (events + edges) | **~1.42 GB** (Day 1 attack + 7d soak) | 50 GB / mo (`$0.06/GB`) | **$0.00** *(~$0.09 if paid)* |
| R2 storage (Parquet, post-compaction) | **~0.19–0.21 GB** (`~7.5×` ratio) | 10 GB / mo | **$0.00** |
| Basin Catalog / SQL | ~20k ops / < 0.2 GB scanned | 1M ops / 10 GB | **$0.00** |
| Weekly TTL cleanup (`hapsu-cleanup`) | 1 Cron run (16 s) | Included | **$0.00** |
| **Projected 1-week incremental bill** | — | — | **$0.00** *(well under $1 cap)* |

---

## 7. Operational Findings & Completed Pre-Reconcile Hardening

1. **G2 Finding — `8 MB` DO Chunk Amplification on Low-Volume Traffic (Confirmed Across 5 Full Days)**:
   - On `2026-12-02`, `2 GB/day` (`250` × `8 MB` chunks) was exhausted in **4.57 hours** on only **46.8 MB** of actual payload (~55 isolates/hr ≈ **~43× chunk amplification**).
   - Across the 4 steady-state full days (`12-03` through `12-06`), `do_requests` averaged **1,122/day** (**46.7 isolates/hr** ≈ **~8.98 GB/day** reserved for **172.4 MB/day** real bytes, **~52×** reservation-to-payload ratio).
   - **Recommendation for G2**: Production defaults (`100 GB/day · 12 GB/hr` = 12,500 isolates/day headroom) are safe for single-region/moderate workloads, but when operators configure lower budgets (e.g., `20 GB/day · 3 GB/hr` in `docs/guides/costs-and-quotas.md`), `QUOTA_CHUNK_BYTES` should scale down proportionally (or default lower, e.g. `1–2 MB`) to avoid false `429`s on multi-colo low-volume traffic.
2. **CLI Note — `cf init` `verify` Transient `404`**:
   - Observed two transient `verify` failures on newly deployed `workers.dev` routes before edge propagation completed; retrying `404` inside `cf init`'s `verify` step is recommended.
3. **Day-7 `reconcile` Harness Hardening — Completed (`674c85e`)**:
   - Switched Basin SQL soak reconciliation in `poc/5/lib/soak.ts` to `project_id + __ingest_ts` so Segment `identify` events without a `properties` object are counted accurately.
   - Added deterministic `computeSyntheticSoakOutputBytes` (measuring the exact normalized adapter output of `DEFAULT_SOAK_TRAFFIC_MIX`: `839.3 B/event` vs live Pipelines `849.0 B/event` = `+1.2%` envelope) plus same-instance Day 1 attack bytes.
   - Added non-destructive GraphQL backfill for `null` fields in previously captured daily snapshots (e.g. `2026-12-06`) and automatic inclusion of the final partial UTC day (`12-09 00:00–01:45 UTC`), verified by unit test #10 (`10/10 PASS`) and live read-only dry-run (`within_tolerance: true`).
