# PoC 6 — PostHog History Import Rehearsal (Work Plan X5)

Verification gate for Brief Section 6.9 (`hapsu import posthog` + `hapsu-jobs` `ImportWorkflow`).

## Acceptance Criteria (Brief 6.9)

| Check | Pass criterion |
|---|---|
| **Completeness** | Per-day, per-event-name Hapsu counts match PostHog export with 0 Hapsu loss (`missing_in_hapsu = 0`), ≤ 2% PostHog server-side >7d offline-lag export omissions reported transparently, and 0 truncated slices. |
| **Identity** | 100% of PostHog-exported `$identify` edges with a usable `$anon_distinct_id` land in Hapsu (≤ 10% PostHog >7d offline-lag omission vs HogQL); earliest `(received_at, to_id)` per sampled anonymous ID matches PostHog for all exportable rows. |
| **Time and pruning** | 0 rows outside `received_at - 30d <= occurred_at <= received_at + 5m`; 0 rows with `__ingest_ts <> received_at`; standard pruning query on a mid-window day matches full-window sliced query. |
| **Jobs (TTL, GDPR, Compaction)** | Real TTL drop of the oldest imported day succeeds metadata-only (0 rewrites_needed for missing stats); GDPR delete of 1 small-footprint imported user leaves 0 user, sole-anonymous, and edge rows; a new Iceberg `replace` compaction snapshot strictly after the post-GDPR baseline leaves distinct event counts unchanged. |
| **Repeatability and coexistence** | Second `--no-watermark` run adds 0 physical rows to `events` and `identity_edges` and leaves 0 non-watermark staged objects under `import/` (verified via S3 `ListObjectsV2`); all live events trickled during import are present. |

## Commands

```bash
# 1. Offline self-test (zero Cloudflare or PostHog calls)
node --experimental-transform-types poc/6/poc6.mjs selftest

# 2. Sample 1 real PostHog day (zero Cloudflare resources; closes X1 real-row check & measures lag + RN 3.x/4.x + Python 7.x)
export POSTHOG_API_KEY="phx_..."
node --experimental-transform-types poc/6/poc6.mjs sample \
  --posthog-project "<project-id>" \
  --posthog-host "https://us.posthog.com"

# 3. Full 365-day disposable remote rehearsal (requires human approval via --approve-cost)
export POSTHOG_API_KEY="phx_..."
export CLOUDFLARE_ACCOUNT_ID="<account-id>"
export CLOUDFLARE_API_TOKEN="<cf-token>"
pnpm --filter @hapsu/jobs build:stage
pnpm --filter @hapsu/cli build
node --experimental-transform-types poc/6/poc6.mjs run \
  --approve-cost \
  --posthog-project "<project-id>" \
  --posthog-host "https://us.posthog.com" \
  --batch-days 5 \
  --single-token
```

## Estimated Cost (365-Day Rehearsal, ~10M–30M Events)

Per `AGENTS.md`, document and approve estimated cost before running `poc6.mjs run` live (`--approve-cost` is required):

| Resource | Estimated usage | Estimated cost |
|---|---|---|
| PostHog File Download Batch Exports | ~53 windows (7 days each) | Included in PostHog plan ($0 incremental) |
| R2 Class A/B ops + temporary storage | ~1,000–3,000 PUTs, ~5–15 GB stored for < 4 h (torn down in `finally`) | < $0.05 |
| `ImportContainer` (`standard-1`) + `GdprContainer` + `TtlWorkflow` | ~15–60 min total container active time (GDPR selects a small-footprint user with 1–50 events to bound rewrite work; real TTL drop is metadata-only) | < $0.30 |
| Live trickle + priming `$identify` | ~1 priming `$identify` + ~720 live capture requests/hour during import | < $0.01 |
| Basin SQL (`--verify` + 5 sliced checks) | ~30–60 sliced queries over 5–15 GB | < $0.10 |
| **Total estimated rehearsal cost** | Disposable `hapsu-p6-<6chars>` torn down immediately | **< $0.50** |

## Notes

- **Table readiness**: `hapsu cf init` sends both a verification `track` event and a verification `$identify` event so Pipelines creates both `hapsu.events` and `hapsu.identity_edges` automatically on first flush. The harness waits for both tables to answer Basin SQL before starting the first import.
- **Compaction wait (`--compaction-wait-minutes`, default 120)**: Cloudflare R2 Data Catalog's observed automatic compaction cadence is ~78–100 minutes between `replace` snapshots (`interval: "1h"` plus scheduler queueing). Check 4 records a baseline distinct count and timestamp right after GDPR, starts a gentle secondary live trickle so small live files continue arriving for automatic compaction, and polls every 15 s (exiting immediately once observed, up to 120 minutes) for a **new** Iceberg `replace` snapshot strictly after that baseline (`compaction_snapshot_id` and `compaction_snapshot_ms` are written to `report.json`). Note that Basin automatic compaction may compact small live-partition files while single-file imported partitions remain untouched.
- **Partial-failure preservation**: Each of the 5 checks runs in isolation so a failure in a later check never discards measurements already collected.

## Safety

- Refuses to provision Cloudflare resources unless `--approve-cost` is explicitly passed.
- Provisions only a disposable `hapsu-p6-<6chars>` instance via `hapsu cf init --teardown-on-failure` and always tears it down in `finally` (and on `SIGINT`/`SIGTERM`), verifying 0 leftovers via `hapsu cf teardown --json`.
- Always writes redacted `poc/6/report.json` and `poc/6/report.md` (even on failure) and never writes tokens or Cloudflare account IDs to disk or stderr.
- You can double-check zero account leftovers after any live run with `uv run --script poc/lib/provision/provision.py list`.
