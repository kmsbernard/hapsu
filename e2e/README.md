# Hapsu Nightly Staging E2E (`e2e/`)

> **Maintainer & CI staging suite:** Provisions and tears down disposable Cloudflare instances against a real staging account. Self-hosters and offline contributors do not need to run this.

Per Project Brief §6.6 ("Local development & CI"), this suite provisions an ephemeral Cloudflare instance (`hapsu-e2e<6-random-chars>`) and validates **Ingest (Segment + PostHog) → Pipelines delivery → Remote MCP / Basin SQL queries & guardrails → `hapsu-jobs` (TTL & GDPR workflows) → full teardown (`hapsu teardown`)** in a single command.

## How to Run

Prerequisites: Node 24 (`.nvmrc`), `pnpm` 10, and a running Docker daemon (`hapsu init` builds `apps/jobs/container/Dockerfile` from the checkout).

```bash
nvm use
pnpm install
set -a; . ./.env; set +a    # CF_API_TOKEN, CF_ACCOUNT_ID (or CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID)
pnpm --filter @hapsu/e2e e2e
```

If the CLI is already built, you can invoke the runner directly with flags:

```bash
node e2e/src/run.ts \
  --report .state/hapsu-e2e-report.json \
  --state-file .state/hapsu-e2e-state.json \
  --visibility-timeout 240 \
  --workflow-timeout 600
```

- Instance names and temporary credentials are written only to `$RUNNER_TEMP` (CI) or `.state/` (local, gitignored) and removed on clean teardown.
- The JSON report never records `CF_API_TOKEN`, `CF_ACCOUNT_ID`, write keys (`hk_…`), MCP tokens, or authorization headers (recursive redaction applied before serialization).
- Local unit tests (no Cloudflare account required):

```bash
pnpm --filter @hapsu/e2e test
```

## Required Token Permissions

Because the runner invokes `hapsu init --disposable --label e2e --single-token` for the ephemeral staging instance, a single `CF_API_TOKEN` needs the following Account permissions (matching preflight checks in `packages/cli/src/cf/context.ts` and Workflows/R2 calls):

| Permission | Purpose |
|---|---|
| **Workers Scripts: Edit** | Deploy, trigger, inspect, and delete all 3 Workers (`ingest`, `mcp`, `jobs`), Durable Objects, and **Workflows** |
| **Workers R2 Storage: Edit** | Create, empty, and delete R2 buckets; read/write the GDPR deletion queue via S3-compatible API |
| **Workers R2 Data Catalog (Basin Catalog): Edit** | Enable catalog, configure compaction/snapshot expiration, drop tables, and perform PyIceberg metadata reads/commits |
| **Basin SQL: Read** (or included via R2 Admin Read & Write) | Basin SQL REST queries and `EXPLAIN` from the `hapsu-mcp` Worker |
| **Pipelines: Edit** | Create and delete `events` / `identity_edges` streams, sinks, and pipelines |
| **Containers: Edit** | Push `hapsu-jobs` container images; create, run, and delete container applications |

> The account must have a `workers.dev` subdomain registered (checked during `hapsu init` preflight).

## Stage-by-Stage Checks and Pass Criteria

| Stage | Action | Pass Criteria |
|---|---|---|
| `cf_init` | `hapsu init --disposable --label e2e --single-token --json` | Exit code 0, `ok: true`, instance name matching `hapsu-e2e[a-z0-9]{6}`, URLs and credentials returned |
| `mcp_token_rotate` | `hapsu mcp-token rotate --name <instance> --yes --json` on the run's own disposable instance | Exit code 0, `ok`, `replaced` and `verified` true, a new token returned; `tools/list` with the new token answers 200 and with the old token 401 (each polled for up to 120 s). Every later stage uses the new token |
| `ingest` | Send Segment `/v1/batch` (2 tracks + 1 identify) and PostHog `/batch/` (2 tracks + 1 `$identify`) | Segment `200 {"success":true}`, PostHog `200 {"status":1}` |
| `wait_visibility` | Poll via uncached MCP `run_sql` (default max 240 s) | All 6 `event_id`s and 2 `identity_edges` rows become visible in Basin SQL |
| `mcp_checks` | Call deployed `hapsu-mcp` Worker over Bearer-authenticated Streamable HTTP | (1) `get_schema` succeeds (includes `__ingest_ts`, `partition_pruning`); (2) `get_status` returns valid row counts & freshness for both tables, and `list_projects` lists the run's project with at least the sent events; (3) `run_sql` verifies all 6 mapped rows + `json_get_str`/`json_get_int` + `result.metrics.bytes_scanned`; (4) `resolve_identity` returns linked anonymous/account IDs for both Segment and PostHog; (5) an `events` query without `__ingest_ts` is blocked with `guard_rejected` / `missing_ingest_ts_range` (stage `guard`) |
| `quota_keys` | On this run's own instance only: `hapsu quota show`, then `hapsu quota set --hourly <current + 1 GB>`, `hapsu keys list`, and one Segment track event | `quota set` exits 0 with `after.hourly_bytes` = the new value; `keys list` still lists the run's write key; the event gets `200 {"success":true}` (issue #332: the settings PATCH keeps the write keys) |
| `cf_upgrade` | On this run's own instance only: `hapsu upgrade --name <instance> --json` (all three Workers, same checkout, with its own deployment and `/healthz` checks), then one MCP `tools/list` and one Segment track event | Exit code 0 with `ok: true`; `deployed` and `verified` are `ingest`, `mcp`, `jobs`; `tools/list` with the run's MCP token answers 200 and the event gets `200 {"success":true}` (issue #372: the upgrade keeps the secrets and write keys). `cleanup_ttl` and `cleanup_gdpr` then run on the upgraded jobs Worker |
| `cleanup_ttl` | Trigger and poll `${instance}-jobs-ttl` via REST API | Status `complete`, `exitCode: 0`, `report.ok: true`, both `hapsu.events` and `hapsu.identity_edges` report `noop` |
| `cleanup_gdpr` | Enqueue 1 Segment user via `queue-delete-user add`, then trigger and poll `${instance}-jobs-gdpr` | Enqueue succeeds → workflow `complete` → `plan` claims 1 request (`requests: 1`) → 0 closed partitions (`units: 0`, `status: finalized`) → compaction restored on both tables (`restored: true`) → `queue-delete-user list` shows 0 queued requests and no open batch |
| `cf_teardown` | Always run `hapsu teardown --name <instance> --yes --json` in `finally` regardless of pass/fail | Exit code 0, `ok: true`, 0 `leftovers` |

## What Is (and Is Not) Covered

- **Covered**:
  - Full lifecycle from `hapsu init` → live deployment of 3 Workers, 2 Pipelines sets, Basin Catalog, Workflows, and Containers → `hapsu teardown` with guaranteed 0 leftovers
  - Segment/PostHog ingest adapters, ~2-minute Pipelines visibility, Remote MCP Streamable HTTP (Bearer), Basin SQL queries, JSON getters, `result.metrics`, and static SQL guardrails (mandatory `__ingest_ts`)
  - Cold-start end-to-end execution of `hapsu-jobs` TTL/GDPR Workflows and PyIceberg containers on a live account, including GDPR `plan` reading and claiming a queue entry written by `queue-delete-user add`, toggling/restoring compaction, and finalizing
- **Not covered**:
  - **Actual TTL partition drops, GDPR row rewrites, concurrent commit conflicts (`snap_changed=True`), and post-expiration R2 object disappearance**: A newly provisioned instance has neither >365-day partitions nor >48-hour closed partitions, so Nightly E2E verifies clean completion with no eligible closed partitions (`noop` / `units: 0`). Actual deletion, non-resurrection, and orphan cleanup are verified by **PoC 3**.
  - **Workers Cache API hit verification**: Requires a custom domain rather than `workers.dev`; covered by `apps/mcp/scripts/staging-cache-check.mjs` and PoC 4.
  - **Long soaks, large-scale cost, and real-device RN contracts**: Covered by PoCs 1, 2, and 5.

## Expected Runtime and Cost (Per Run)

Live staging account verification (2026-11-29): **PASS**, total **523 s (~8.7 min)**, **0** `leftovers`.

| Stage | Measured (2026-11-29) | Expected Range | Notes |
|---|---:|---:|---|
| `cf_init` (incl. Docker build & push) | 244 s | ~4 – 6 min | Includes building `apps/jobs/container/Dockerfile` (~527 MB, Python 3.12 + PyIceberg/PyArrow) and pushing to CF registry |
| `mcp_token_rotate` | not yet measured | A few seconds to ~2 min | 1 CLI call (Workers secrets API) + `tools/list` polls until the new token gets 200 and the old one 401 |
| `ingest` | 4 s | A few seconds | 1 call each to Segment `/v1/batch` and PostHog `/batch/` |
| `wait_visibility` | 138 s | ~2 – 2.5 min | 60 s roll + ~60 s commit propagation (Day 0 measured 110–135 s) |
| `mcp_checks` | 14 s | ~10 – 20 s | Small-table Basin SQL queries & guardrail checks |
| `quota_keys` | not yet measured | A few seconds | 3 CLI calls (Workers settings API) + 1 ingest request |
| `cf_upgrade` | not yet measured | ~1 – 4 min | 3 `wrangler deploy --keep-vars` (jobs rebuilds its image from the runner's Docker cache) + health checks, 1 `tools/list` + 1 ingest request |
| `cleanup_ttl` | 13 s | ~15 – 60 s | `basic` container startup + metadata `noop` check |
| `cleanup_gdpr` | 49 s | ~1 – 2 min | `queue-delete-user add` + `standard-1` container startup + `plan`/`pause`/`commit(0)`/`finalize` + empty-queue verification |
| `cf_teardown` | 61 s | ~1 – 1.5 min | Delete container apps, Workers, registry images, Pipelines, R2 bucket + post-delete listing |
| **Total** | **523 s (~8.7 min)** | **~9 min (8 – 13 min w/ margin)** | Workflow step timeout 24 min, job timeout 30 min |

- **Estimated Cloudflare cost**: On an existing Workers Paid ($5/mo) staging account, **effectively `$0.00` per run (< `$0.05`/mo for 30 runs)**.
  - Pipelines: 8 events (~10 KB) — `$0` within 50 GB/mo free tier.
  - Basin SQL: ~10 queries × 10 MB minimum = ~100 MB — `$0` within 10 GB/mo free tier (`$0.000025`/query beyond).
  - R2 Storage & Basin Catalog: a few KB deleted immediately — `$0` within free tier.
  - Containers: 1 `basic` + 1 `standard-1` run for ~1–2 min — `$0` within monthly free allowance (25 GiB-hr · 375 vCPU-min).

## Human Setup (Enabling GitHub Actions)

The workflow file is `.github/workflows/nightly-e2e.yml`. It fails when `CF_API_TOKEN` or `CF_ACCOUNT_ID` is empty: an empty secret is not a green skip.

1. Issue an API token with the permissions above on a staging Cloudflare account (separate from production recommended).
2. Add two secrets in GitHub under **Settings → Secrets and variables → Actions → Repository secrets**:
   - `CF_API_TOKEN`
   - `CF_ACCOUNT_ID`
3. Trigger one manual run via **Actions → Nightly Staging E2E → Run workflow** and confirm PASS with 0 leftovers.
4. Thereafter it runs automatically every day at `19:17 UTC` (`04:17 KST`), with a fallback teardown step on failure and a redacted report artifact (`nightly-e2e-report`, retained 14 days).
