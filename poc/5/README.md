# PoC 5 · Real SDK Contracts, Empirical Cost & Leaked-Key Defense (`P6`)

`poc/5/` consolidates all four-SDK + two-web-SDK verification artifacts (I7 Python contracts, I8 RN Android/iOS recordings, Web SDK recordings) and provides the single-command live harness for real Cloudflare Geo/promoted-column verification, leaked-key DO byte-quota attack simulation, and 1-week billing reconciliation.

## 1. Offline Verification ($0, Zero Cloudflare Account Calls)

Requires Node 24 (`.nvmrc`) and pnpm 10. Run from the repository root:

```sh
nvm use
# Offline self-test suite (exercises real v2 adapter replay, cost model, mocks, secret scrubbing)
node --experimental-transform-types --no-warnings --test poc/5/test/selftest.test.ts

# Generate offline evidence preview report (writes to poc/.state/p6-evidence/ by default)
node --experimental-transform-types --no-warnings poc/5/poc5.ts evidence
```

### What Offline Evidence Already Confirms

| Item | Coverage | Sources |
|---|---|---|
| ① 4-SDK per-status retries (`400`/`401`/`413`/`429`/`429+Retry-After`/`503`) | Segment RN `2.24.2` (Android 13/13, iOS 12/12), PostHog RN `4.87.3` (Android 13/13, iOS 12/12), Segment Python `2.4.0`, PostHog Python `7.91.4` | [contract/results](../../apps/ingest/contract/results/README.md), [rn-recorder/results](./rn-recorder/results/README.md), [ios-retry-20261129](./rn-recorder/results/ios-retry-20261129/README.md) |
| ② PostHog RN/Python contract details | `$is_identified`, `$screen_name` persistence, re-identify `$anon_distinct_id` (original anon ID on Android & iOS), Python `sent_at` top-level batch key | `rn-recorder/results/*-android.json`, `*-ios.json`, `fixtures/posthog/python/7.91.4-contract/` |
| ③ Local promoted-column fill rates (7 core + 3 web) | All 10 promoted columns replayed through current `normalization_version = 2` adapters across 8 SDK profiles (0 rejected events) | `fixtures/{segment,posthog}/`, `apps/ingest/test/fixtures/recorded-web/` |
| ⑤a Empirical uncompressed bytes/event | Segment Python ~750 B · PostHog Python ~1,014 B · Segment RN ~1,328 B · PostHog RN ~1,424 B · Segment Web ~1,532 B · PostHog Web ~3,214 B (incl. edges) | Computed directly from `eventsRowSchema` + `identityEdgesRowSchema` JSON output |

---

## 2. Live Execution Cost Estimate (Human Approval Required Before Running)

Per `AGENTS.md`, cost-incurring live runs require prior human approval based on the estimated spend below.

| Phase | Workload | Estimated Volume | Estimated Incremental Cost | Duration |
|---|---|---|---:|---|
| **Rehearsal** (`rehearsal`) | `cf init` → `live-sdk` (~200 real RN/Web/Python events) → `attack` (100 MB/hr DO cap flood) → `cf teardown` | ~100 MB Pipelines sink, ~100 DO calls, ~500 Worker reqs | **~$0.01** (within free tiers; worst-case $0.006 if paid) | ~10 min |
| **1-Week Billing Soak** (`all`, default) | `200,000 events/day` × 7 days = **1.4M events/week** across all 6 SDK profiles + aux `/settings` & `/flags/` calls | ~2.1 GB Pipelines sink (≪ 50 GB free tier), ~155k Worker reqs (≪ 10M free), ~300 DO calls, ~0.3 GB R2 | **< $0.20** (well under **$1.00** total cap) | 7 days (168 h) |
| **Optional Paid-Tier Soak** | `--events-per-day 7000000` (only if explicitly testing >50 GB paid Pipelines billing line) | ~65–70 GB Pipelines sink | **~$1.20–$2.00** | 7 days |

> **Quota Isolation & Isolate-Chunking Note (`--quota-daily-bytes 2GB --quota-hourly-bytes 400MB`)**:
> `WriteKeyQuota` reserves `8 MB` (`QUOTA_CHUNK_BYTES`) per active Worker isolate per UTC hour. Live rehearsal confirmed that with `100 MB/hr` (`12.5` chunks), ~31 small sequential requests fanned out across ~13 edge isolates and tripped `429 quota_exceeded`. Provisioning the PoC 5 instance with `400 MB/hr` (50-isolate headroom, ~$0.024 worst-case paid sink / $0 inside 50 GB free tier) and isolating `live-sdk`/`soak` on `writeKey2` from `attack` on `writeKey1` cleanly tests both normal traffic and DO quota enforcement. Production defaults (`12 GB/hr · 100 GB/day`) provide 1,500-isolate/hr headroom; operators setting tighter hourly budgets (e.g., `50–100 MB/hr`) should lower `QUOTA_CHUNK_BYTES` proportionally.

---

## 3. Live Execution Procedure (After Approval)

Ensure PoC 3 is not deploying concurrently, then load `.env` (`CF_API_TOKEN`, `CF_ACCOUNT_ID`) and build the CLI:

```sh
nvm use
pnpm install --frozen-lockfile
pnpm --filter @hapsu/cli build
set -a; . ./.env; set +a
```

### Option A — 10-Minute Live Rehearsal (`live-sdk` + `attack` + guaranteed `teardown`)

```sh
node --experimental-transform-types --no-warnings poc/5/poc5.ts rehearsal --single-token
```

Writes `poc/.state/p6-rehearsal/report.{json,md}` and tears down `hapsu-p6-<6chars>` automatically in `finally`.

### Option B — Full 1-Week Run + Billing Reconciliation

1. Launch with sleep prevention and `--keep-instance` so the instance remains available for final billing check before teardown:

```sh
nohup node --experimental-transform-types --no-warnings poc/5/poc5.ts all \
  --single-token --keep-instance --days 7 --events-per-day 200000 \
  > poc/.state/p6-run.log 2>&1 &
caffeinate -i -w $!
```

2. If interrupted mid-week, resume from the atomic checkpoint (`poc/.state/p6/soak-state.json`):

```sh
nohup node --experimental-transform-types --no-warnings poc/5/poc5.ts soak \
  --days 7 --events-per-day 200000 >> poc/.state/p6-run.log 2>&1 &
caffeinate -i -w $!
```

3. After 7 days, record the actual Cloudflare Dashboard Billing/Usage figures in `poc/.state/p6/invoice.json` (no account IDs or secrets):

```json
{
  "billing_period_start": "2026-12-02",
  "billing_period_end": "2026-12-09",
  "source": "cloudflare-dashboard-usage",
  "pipelines_gb_billed": 2.15,
  "pipelines_usd": 0.0,
  "workers_requests": 156000,
  "workers_extra_usd": 0.0,
  "total_incremental_usd": 0.0
}
```

4. Reconcile, emit `poc/5/report.json` + `poc/5/report.md`, and tear down the instance cleanly:

```sh
node --experimental-transform-types --no-warnings poc/5/poc5.ts reconcile \
  --invoice-file poc/.state/p6/invoice.json --teardown
uv run --script poc/lib/provision/provision.py list
```

## 4. Empirical Findings & G2 Input (Live Cloudflare Measurements)

### Finding 1 — `WriteKeyQuota` 8 MB Chunk Amplification Across Edge Isolates (2026-12-02)

- **Observation A (Live rehearsal, `hapsu-p6-x01lpa`)**: With `QUOTA_HOURLY_BYTES = 100 MB` and default `QUOTA_CHUNK_BYTES = 8 MB` (`12.5` chunks/hr), ~31 sequential small requests (< 50 KB actual payload) fanned out across ~13 Cloudflare edge isolates in one region (`KR`) and tripped `HTTP 429 quota_exceeded`.
- **Observation B (7-day soak, `hapsu-p6-q1upzm`)**: With `QUOTA_DAILY_BYTES = 2 GB`, `QUOTA_HOURLY_BYTES = 400 MB`, and `QUOTA_CHUNK_BYTES = 8 MB` (`250` chunks/day), steady low-volume traffic (~10 req/min from one client) sent **39,245 events / 2,944 requests / 46.8 MB** over **4.57 hours** (`01:45–06:19 UTC`) before exhausting the entire `2 GB/day` budget (`HTTP 429 quota_exceeded` for the remainder of the UTC day).
  - Measured isolate turnover/fan-out: **~250 isolate grants in 4.57 h ≈ 55 new isolates/hr ≈ ~440 MB/hr reserved for ~10 MB/hr actual payload (~43× chunk amplification at low volume)**.
  - Raising `hapsu-p6-q1upzm-ingest` to production defaults (`100 GB/day · 12 GB/hr`) via Cloudflare Workers Settings API immediately restored `HTTP 200` without losing data or redeploying.
- **G2 / Docs Impact**:
  - Default `100 GB/day · 12 GB/hr` with `8 MB` chunks gives **12,500 isolates/day · 1,500 isolates/hr** headroom (safe for single-region / moderate apps), but a global multi-colo low-volume app can burn tens of GB/day in unspent chunk reservations if an operator tightens `--quota-daily` (e.g., the `20 GB/day · 3 GB/hr` example in `docs/guides/costs-and-quotas.md`) without also reducing `QUOTA_CHUNK_BYTES`.
  - **Recommended G2 follow-up**: Either scale `QUOTA_CHUNK_BYTES` automatically when operators pass small `--quota-daily`/`--quota-hourly` (e.g., `chunk <= hourly / 200`, or lower default chunk from `8 MB` to `1–2 MB`), or document the `budget / chunk >= expected_isolates` formula prominently in `docs/guides/costs-and-quotas.md`.

### Finding 2 — `hapsu cf init` `verify` Step Transient `404` on `workers.dev` Propagation

- Observed 2 transient `verify` failures (`mcp answered HTTP 404 without a token (expected 401)`) right after deploying a brand-new Worker when `POST /mcp` hit an edge PoP before the new `workers.dev` route finished propagating (despite `/healthz` returning `200` on another PoP). Resuming with `--name <instance>` after 15 s passed cleanly. Suggest retrying `404` inside `cf init`'s `verify` step.

## 5. Verdict Codes

- `PASS`: All 7 criteria (`retry_matrix`, `posthog_sdk_details`, `promoted_columns`, `python_no_geo`, `empirical_cost_and_reconciliation`, `leaked_key_attack`, `teardown`) pass.
- `OFFLINE_EVIDENCE_ONLY`: Offline `evidence` run (local checks pass; live CF criteria remain `PENDING`).
- `PARTIAL_NO_INVOICE`: Live SDK, attack, and 7-day soak passed, awaiting final `--invoice-file`.
- `FAIL`: Any criterion failed.
