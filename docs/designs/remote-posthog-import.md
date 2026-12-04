# Design: Remote-Only PostHog History Import on Cloudflare (`hapsu-jobs`)

- **Status:** Design finalized (2026-12-05), aligned with **Brief Amendment 4** (`docs/hapsu-project-brief.md` §6.9) and a 2-round architecture review.
- **Sequencing Prerequisite:** Implement **after** the `hapsu init` DX overhaul branch merges so `hapsu import posthog` reuses the exact same resilient CLI DX patterns (masked token prompts, actionable preflight/error recovery, flattened top-level command names such as `npx hapsu upgrade`).
- **Pre-Implementation Measurement Gate:** Run the container throughput benchmark (§7) before locking `ImportContainer` `instance_type`, `stage` step timeout, and default `--batch-days`.

---

## 1. Motivation & Product Direction

In the initial X0–X4 implementation, `hapsu import posthog` runs PostHog File Download Batch Exports, `.jsonl.gz` downloads, TypeScript normalization, local disk spooling/external merge-sort, and R2 chunk uploads **on the operator's local machine**, and only delegates Iceberg Parquet commits to Cloudflare (`ImportWorkflow`).

A real 365-day rehearsal (PoC 6: 53 export windows, 177 `.jsonl.gz` files, ~19 GB compressed) showed that local export + staging alone takes **90+ minutes**, forcing developers to keep a laptop/terminal awake and repeat manual runs during mobile cutover.

**Decision (Brief Amendment 4):**
1. **Remote-only in v0:** Move PostHog export, TypeScript normalization, R2 staging, Iceberg loading, and watermark advancement **entirely onto Cloudflare (`hapsu-jobs`)**. Remove all local export/staging paths (`--from-files`, `--stage-only`, `--load-staged`, `--work-dir`, `--keep-downloads`, `--local`) from v0 to maximize simplicity.
2. **Reuse existing Cloudflare primitives:** Zero new Cloudflare services — reuse `ImportWorkflow` (Cloudflare Workflows), `ImportContainer` (Cloudflare Containers), and the existing R2 data bucket / `HAPSU_CATALOG_TOKEN`.
3. **One canonical normalizer:** Bundle the existing `@hapsu/ingest` TypeScript normalizer (`stored.ts`) + stager into the `hapsu-jobs` container image rather than porting/maintaining a Python copy.
4. **Temporary migration secret:** Store `POSTHOG_API_KEY` as a single optional Worker Secret on `hapsu-jobs` during migration (never in Workflow `params`), injected only into Node stager `exec()` calls, redacted from all output, and deleted via `--cleanup-secret` when PostHog is retired.

---

## 2. Target Architecture

### End-to-End Flow

```text
Developer CLI (`npx hapsu import posthog ...`) — thin client; exits in ~2s with `--detach` (or tails safely)
  │ 1. Preflight: resolve target [fromDay, toDay] from closed window + R2 watermark
  │               (short-circuit with "up to date" if nothing to import)
  │ 2. Concurrency guard: refuse if any non-terminal ImportWorkflow exists (print `--attach`)
  │ 3. Secret sync: check if `POSTHOG_API_KEY` exists on `hapsu-jobs`;
  │                 PUT only if absent or `--update-posthog-key`
  │                 (refuse PUT/DELETE while ANY TTL/GDPR/import Workflow is non-terminal)
  │ 4. Trigger `ImportWorkflow` with explicit [fromDay, toDay] (NO secrets in params)
  ▼
Cloudflare `ImportWorkflow` (pure orchestrator — NO PostHog/R2 code, NO `nodejs_compat`, NO R2 binding)
  │ Step 0: Register ONE guard rollback to release `event.instanceId`'s lease on failure/termination
  │ Pure deterministic batch split of [fromDay, toDay] into `batchDays`
  │   (default: 5 days when `exportLookbackDays <= 1` -> 5 + 1 + 1 = 7d = 1 PostHog export/batch)
  │   (validation rejects runs whose estimated step count exceeds ~6,000)
  │
  └─ For each stateless batch [batchFrom, batchTo] (sub-run ID `<runId>-b<NN>`):
       1. [Container: node-stage] `export-start`
            POST PostHog `file_download_batch_exports` for `[batchFrom - lookback, batchTo + 1]`
            Returns `{ exportRunIds }` in step output.
            (401/403 -> terminal `error_code: "posthog_auth"` with `--update-posthog-key` hint;
             missing secret -> exit 2 config error.)
       2. [Container: node-stage + step.sleep] `export-status`
            Polls until all `exportRunIds` reach `Completed`.
            Returns exit 0 (`ok: true`, `status: "Running" | "Completed" | ...`) while pending
            so retries never destroy the warm container.
            Backoff: 15s -> 30s -> 60s (cap 60s, max ~60m).
       3. [Container: node-stage] `stage`
            Reads `exportRunIds` from Step 1 output (retries re-download without re-exporting).
            Streams part-by-part: download 1 part -> `stager.addFile(part)` -> delete raw part.
            Normalizes via `@hapsu/ingest` `stored.ts`, sorts per day, uploads gzipped chunks +
            `<batchRunId>/manifest.json` (when `chunks > 0`) to R2 `import/`.
            Writes per-day verification baseline files LAST:
            `import/verify/<scope-hash>/<YYYY-MM-DD>.json` (for EVERY day in batch, incl. empty).
            Wipes `/tmp` spool dir before returning compact single-line JSON report.
       4. If `stage.chunks > 0`:
            a. [Container: PyIceberg] `plan <batch> #n`
                 Acquires shared GDPR/import lease. Uses `acceptFailure` on `error_code === "lease_busy"`
                 -> `step.sleep("5 minutes")` -> re-plan under distinct step name (cap ~90 min).
            b. [Container: PyIceberg] `load <day>` (1 step per day in batch; existing PyIceberg code)
                 Writes ZSTD Parquet, fast-appends, records scoped chunk IDs in durable import ledger,
                 deletes staged chunks.
            c. [Container: PyIceberg] `finalize <batch>`
                 Deletes `<batchRunId>/manifest.json` and releases lease.
          (If `stage.chunks === 0`: skip `plan`/`load`/`finalize` cleanly.)
       5. [Container: node-stage] `advance-watermark`
            Contiguously advances R2 watermark through `batchTo` with `coveredFromDay = runFromDay`,
            skipped ONLY while cumulative run input rows === 0.
  │
  └─ finally: `stopContainerStep`
```

### Why This Architecture (and Not Alternatives)

- **vs. Worker-only (V8 isolate) streaming:** Workers have a 128 MB RAM cap and no local disk. `ImportStager` globally sorts each day by `event_id` (external merge-sort for large days) for deterministic `chunk_id`s, which would OOM on non-trivial days. `ImportContainer` already provides 4 GiB+ RAM and 8 GB+ ephemeral disk.
- **vs. Porting normalization to Python:** `apps/ingest/src/adapters/posthog/stored.ts` + `normalize.ts` + `@hapsu/core` + `@hapsu/schema` Zod validation evolves with live ingest; duplicating it in Python invites silent drift.
- **vs. Parent/Child Workflows per batch:** A single Workflow loop takes ~1,200–1,350 steps for 365 days at `batchDays = 5` (~4,000–5,000 at `batchDays = 1`), well within Cloudflare Workflows' 10,000-step default limit (configurable to 25,000; `step.sleep` does not count). Parent/child adds coordination and split-rollback complexity without solving the `step.sleep` concurrency gap.
- **vs. Native R2 binding on `hapsu-jobs`:** Containers cannot access Worker R2 bindings directly, and `r2CredentialsFromToken()` (deriving S3 keys from `HAPSU_CATALOG_TOKEN`) already exists in both TypeScript and Python with conditional `If-Match`/`If-None-Match` support. Keeping S3 `R2Store` avoids per-instance bucket bindings in `init`/`upgrade`.

---

## 3. Correctness & Safety Invariants

Every invariant below addresses a specific failure mode identified during design review:

### 3.1 Empty Batches & Watermark Contiguity
- **Invariant:** A batch with `0` accepted chunks emits no `manifest.json`; `ImportWorkflow` **must** check `stage.chunks === 0` and skip `plan`/`load`/`finalize` (otherwise `plan` fails terminally with `"import manifest not found"`, breaking any PostHog project younger than 365 days).
- **Invariant:** `advance-watermark` runs after every batch with `coveredFromDay = runFromDay` (not `batchFrom`), and is skipped **only while cumulative input rows across the entire run are `0`**. This prevents a mid-range empty batch from stranding the watermark and turning all subsequent batches into `non_contiguous_gap` rejections.

### 3.2 Single Guard Saga Rollback (Never Per-Batch)
- **Invariant:** Cloudflare Workflows runs all registered saga rollbacks in reverse step-start order on failure. Registering a rollback on every batch's `plan` would trigger N sequential destroy/cold-start/exec cycles on failure.
- **Rule:** Register **one** guard rollback on Step 0 (`releaseOnRollback` for `event.instanceId`).
- **Rule:** Do **not** add an explicit `release` step inside a `catch` block that rethrows. Because `release` uses `continue` mode (accepting the owner's lease in any state), a `catch` release followed by the guard rollback would re-acquire and re-release the lease with an extra fresh-container start. Success releases via `finalize`; failure/termination releases once via the Step 0 guard rollback.

### 3.3 Concurrency Across `step.sleep`
- **Invariant:** Cloudflare Workflows' `concurrency: { limit: 1 }` releases a running instance's slot whenever it enters `step.sleep()` or a retry delay. Because remote import sleeps during PostHog export polling, `concurrency.limit: 1` alone does not prevent two imports from interleaving.
- **Rule:** CLI preflight queries non-terminal `ImportWorkflow` instances and **refuses to start** a new run while one is active, printing the `--attach <instance-id>` command.

### 3.4 Per-Day Verification Baselines in R2 (`--verify`)
- **Invariant:** `--verify` relies on `explainedLossByDayEvent` and `expectedDistinctByDayEvent` to distinguish legitimate discards/rejections and PostHog >7d batch-export omissions (`<= 2%`) from true `missing_in_hapsu`. Passing these maps through Workflow step output is unsafe (reports >256 KiB are truncated to summary fields), and storing per-batch files double-counts days if `--batch-days` changes or a subset is re-run.
- **Rule:** `stage` writes one small JSON object **per UTC day** outside `<runId>/` (so `finalize` does not delete it):
  `import/verify/<scope-hash>/<YYYY-MM-DD>.json`
  containing `{ day, run_id, staged_at, normalizer_version, source_counts, explained_loss, expected_distinct }`.
- **Three strict rules:**
  1. Write day files **last** in `stage` (after `manifest.json`), and **never** in `--dry-run`.
  2. Write a file for **every day in `[batchFrom, batchTo]`**, including empty days.
  3. CLI `--verify` checks that **every day in `[from, to]`** has a file before reconciling; if any day is missing, refuse loudly rather than falling back to an empty baseline.
- `--verify` remains a fast, read-only CLI operation (no `BASIN_SQL_TOKEN` needed in `hapsu-jobs`).

### 3.5 `POSTHOG_API_KEY` Secret Lifecycle & Deploy Safety
- **Single optional secret:** `POSTHOG_API_KEY` on `hapsu-jobs` (not in `wrangler.jsonc` `secrets.required`). Never passed in Workflow `params`.
- **Immediate-deploy guard:** Cloudflare `PUT`/`DELETE` on Worker secrets immediately creates and deploys a new Worker version, which can restart Durable Objects and cut an in-flight `runJob` RPC. Therefore:
  - Skip `PUT` if `POSTHOG_API_KEY` already exists on `hapsu-jobs`, unless `--update-posthog-key` is explicitly passed.
  - Refuse `PUT` and `DELETE` (`--cleanup-secret`) while **any** `hapsu-jobs` Workflow instance (TTL, GDPR, or import) is non-terminal, and warn if within ~15 minutes of Sunday `18:37 UTC`.
  - On `HTTP 403` (token lacks Workers Scripts Edit), print the exact `wrangler secret put POSTHOG_API_KEY --name <jobs-worker>` fallback command.
- **No separate upfront auth probe:** Batch 1's `export-start` runs first, fails in seconds on `401`/`403` (mapped to terminal `error_code: "posthog_auth"` with `--update-posthog-key` hint), and validates the actual export scope.
- **Least privilege & redaction:** `ImportContainer.jobEnv()` injects `POSTHOG_API_KEY` **only** into `node-stage` `exec()` calls (never `start()`, never TTL/GDPR/PyIceberg jobs). `redactions(env)` in `apps/jobs/src/jobs.ts` scrubs `POSTHOG_API_KEY` from all stdout/stderr.

### 3.6 Container Ephemeral Disk, Memory, Timeouts & Subrequest Limits
- **Stateless batches:** Container local disk is ephemeral (`INACTIVITY_TIMEOUT_MS = 5 min`; retries pass `freshContainer: true`). Zero state may persist on container disk across Workflow steps.
- **Part-by-part streaming in `stage`:** Download 1 part → `stager.addFile(part)` → delete raw part immediately (tracking running `windowRowsRead` for the `recordsCompleted` check). Peak disk drops to `1 raw part (<= 128 MB) + 5d compressed spool + single-day merge-sort runs`.
- **DO stdout buffer:** `container.exec().output()` buffers all stdout and stderr in Durable Object memory. Disable per-part/per-chunk progress logs in container mode and emit a single-line JSON report on stdout.
- **Container env:** Set `TMPDIR` and `HOME` explicitly for the non-home `hapsu` user (`uid 10001`).
- **Step timeouts:** Give short container steps (`export-start`, `export-status`, `advance-watermark`) a `>= 5 min` timeout to absorb up to 120 s cold-start readiness waits.
- **Subrequest limit:** Set `limits.subrequests` explicitly on `hapsu-jobs` in `wrangler.jsonc` (Cloudflare Workflows docs describe the default 10,000 subrequest cap per instance; each `runJob` DO RPC counts as 1 subrequest).
- **Workflow retention:** Completed Workflow instances default to 7-day state retention on Workers Paid; configure `default_retention` if longer `--attach` history is desired.
- **Drop `export_expired` re-loop for v0:** `stage` runs immediately after `export-status` completes; if an export ever expires, re-running the same CLI command resumes cleanly from the watermark.

### 3.7 Lease Coexistence & Version Skew
- **Import side (`plan`):** Use `acceptFailure` on `error_code === "lease_busy"` → `step.sleep("5 minutes")` → re-plan with distinct deterministic step names (`plan <batch> #n`), capped at ~90 minutes.
- **GDPR side (separate follow-up PR, non-blocking for v0):** `gdpr_lease.py` already includes `lease.kind` in `lease_busy` reports (`gdpr_state.py:74-76`). `GdprWorkflow` only needs a TypeScript `acceptFailure` check for `error_code === "lease_busy" && lease.kind === "import"` with a bounded wait (`1 minute × 30`) so Sunday GDPR slips into the gap between import batches.
- **Version skew & upgrade guard:**
  - CLI detects `"unknown params"` when targeting an older `hapsu-jobs` Worker and instructs the operator to run `npx hapsu upgrade`.
  - `hapsu upgrade` refuses to run while any `ImportWorkflow` instance is non-terminal (prevents `--containers-rollout immediate` from disrupting an active run or replaying renamed steps).

---

## 4. Container Build & Release Pipeline

All three container classes (`JobsContainer`, `GdprContainer`, `ImportContainer`) share `apps/jobs/container/Dockerfile` (single published Docker Hub image `hapsu/hapsu-jobs:<version>`).

1. **Bundle script:** Add `apps/jobs/container/build-stage.mjs` using `esbuild` (**zero externals** — bundles `zod`, `aws4fetch`, `@hapsu/ingest`'s `stored.ts`, and stager/PostHog/R2/watermark modules into one standalone ESM file) writing to gitignored `apps/jobs/container/stage/stage.mjs`.
2. **Dockerfile (`apps/jobs/container/Dockerfile`):**
   - Keep build context strictly `apps/jobs/container` (**never** widen to repo root, which contains gitignored `poc/.state/` credentials).
   - Add multi-stage binary copy: `COPY --from=node:24-bookworm-slim /usr/local/bin/node /usr/local/bin/node` (~100 MB; no npm/headers).
   - `COPY stage/stage.mjs /app/stage/stage.mjs` (missing artifact fails Docker build loudly).
   - Total image size: ~630 MB (from ~527 MB).
3. **Build orchestration:** Run `build-stage.mjs` in three places:
   - `.github/workflows/release.yml`: build once in `package` job and pass artifact to both Docker image build jobs so smoke-tested and pushed images contain identical bytes.
   - Local checkout deploy path for `jobs` (`packages/cli/src/cf/deploy.ts` / `source.ts`).
   - PR CI (`ci.yml`) + container smoke test (`release.yml`): verify `node --version` and `node /app/stage/stage.mjs --help` inside the built image (confirms shared libs such as `libstdc++` exist in `python:3.12-slim-bookworm`).
4. **Container dispatch (`apps/jobs/src/container.ts`):**
   - Keep `CLI_PATH = "/app/.venv/bin/hapsu-jobs"` for `ttl`, `gdpr`, `import`.
   - Dispatch `node-stage` jobs to `["/usr/local/bin/node", "/app/stage/stage.mjs", ...argv]` using the exact same JSON-report-on-last-stdout-line contract, `classify()`, `fitReport()`, and `redactions()`.

---

## 5. Developer Experience (CLI UX & Alignment with `init` DX)

Because this work lands **after** the `init` DX overhaul, `hapsu import posthog` should feel like a first-class sibling of `npx hapsu init`:

### Core Commands

```bash
# 1. Interactive guided start (simplest path)
npx hapsu import posthog

# 2. Scripted / fire-and-forget initial 365-day backfill
npx hapsu import posthog \
  --posthog-project "12345" \
  --project "my-app" \
  --instance "hapsu-prod-abc123" \
  --detach

# 3. Re-attach / inspect progress later (safe to Ctrl+C anytime)
npx hapsu import posthog \
  --attach "<instance-id>" \
  --instance "hapsu-prod-abc123"

# 4. Weekly incremental import during mobile cutover (reads R2 watermark; no local POSTHOG_API_KEY needed)
npx hapsu import posthog \
  --posthog-project "12345" \
  --project "my-app" \
  --instance "hapsu-prod-abc123" \
  --detach

# 5. Fast read-only verification (PostHog HogQL vs Basin SQL using R2 per-day baselines)
npx hapsu import posthog \
  --verify-only \
  --posthog-project "12345" \
  --project "my-app" \
  --instance "hapsu-prod-abc123"

# 6. Cleanup temporary PostHog secret after retiring PostHog
npx hapsu import posthog \
  --cleanup-secret \
  --instance "hapsu-prod-abc123"
```

### DX Patterns to Inherit from the `init` Overhaul
- **Zero-friction interactive entry:** When run interactively in a TTY, prompt with masked input for missing `CLOUDFLARE_API_TOKEN` / `POSTHOG_API_KEY` (only when `POSTHOG_API_KEY` is not yet on `hapsu-jobs` or `--verify-only` is used), and auto-discover/confirm the target Hapsu instance where possible.
- **Clear non-blocking mental model:** After triggering, explicitly tell the user that Cloudflare is running the backfill remotely and closing the terminal or pressing `Ctrl+C` will **not** interrupt it, printing the exact `--attach` command upfront.
- **Actionable failure messages:**
  - Active import running → print exact `--attach` command.
  - Active TTL/GDPR blocking secret update → explain why and when to retry.
  - `403` on secret PUT → print exact copy-pasteable `wrangler secret put` command.
  - `401`/`403` from PostHog (`posthog_auth`) → print `--update-posthog-key` recovery command.
  - Older `hapsu-jobs` Worker → print `npx hapsu upgrade`.
- **Flattened CLI alignment:** Use the flattened command names introduced on `main` (`npx hapsu upgrade`, `npx hapsu status`, etc.) in all help text, errors, and docs.

---

## 6. File Change Map

| Area | Files | Summary |
|---|---|---|
| Container stager | `apps/jobs/container/src/stage/` (moved/consolidated from `packages/cli/src/import/{stage,posthog-client,watermark}.ts`), `apps/jobs/container/build-stage.mjs`, `apps/jobs/container/Dockerfile` | Standalone `stage.mjs` with `export-start`, `export-status`, `stage` (part-by-part + per-day verify files), `advance-watermark`; Node binary in image |
| Jobs Worker & Container DO | `apps/jobs/src/env.ts`, `apps/jobs/src/jobs.ts`, `apps/jobs/src/container.ts`, `apps/jobs/src/import-workflow.ts`, `apps/jobs/wrangler.jsonc` | Optional `POSTHOG_API_KEY` + redaction; `node-stage` exec runner; single-mode remote `ImportWorkflow` (Step 0 guard rollback, stateless batch loop, empty-batch branch, `lease_busy` backoff); explicit `limits.subrequests` |
| CLI | `packages/cli/src/cf/api.ts`, `packages/cli/src/commands/import.ts`, `packages/cli/src/cf/upgrade.ts` (or flattened equivalent) | `putWorkerSecret`, `deleteWorkerSecret`, `listWorkflowInstances`; remove local export/staging/`--from-files`/`--load-staged`/`--stage-only`/`--work-dir`; add `--detach`, `--verify-only`, `--update-posthog-key`, `--cleanup-secret`, non-terminal workflow guards, per-day verify baseline union, `init`-grade interactive DX |
| CI, Release, PoC & Docs | `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `poc/6/poc6.mjs`, `docs/guides/migrating-from-posthog.md`, `docs/work-plan.md` | Build `stage.mjs` once in release + smoke test `node`/`stage.mjs`; update PoC 6 harness for remote import rehearsal; update user migration guide |
| Follow-up PR (separate) | `apps/jobs/src/gdpr-workflow.ts`, `apps/jobs/test/gdpr-workflow.test.ts` | Bounded wait (`1m × 30`) on `error_code === "lease_busy" && lease.kind === "import"` |

---

## 7. Pre-Implementation Gate: Container Throughput Benchmark

Before locking `ImportContainer` sizing and timeouts:
1. Build a minimal `stage.mjs` bundle and run it inside the container image locally under Docker resource constraints matching Cloudflare Container tiers:
   - `standard-1`: `--cpus=0.5 --memory=4g` (8 GB disk)
   - `standard-2`: `--cpus=1 --memory=6g` (12 GB disk)
2. Feed a real 5-day slice of PostHog `.jsonl.gz` parts (~260 MB compressed, ~150–300K events/day typical from PoC 6's 19 GB / 365-day dataset) using part-by-part streaming.
3. Measure:
   - Wall-clock time per 5-day batch (and events/sec)
   - Peak RSS memory (MB)
   - Peak disk usage in `/tmp` (MB)
4. Use the measured numbers to finalize `instance_type`, `IMPORT_STAGE_POLICY.timeoutMs`, and default `batchDays`.

---

## 8. Implementation Order (After `init` DX Merges)

1. **Rebase / align with `main` (post-`init` DX):** Adopt flattened CLI commands and shared interactive UI/token-prompt helpers.
2. **Container throughput benchmark (§7):** Lock `standard-1` vs `standard-2`, stage timeout, and default `batchDays`.
3. **Container stager (`stage.mjs`) + Docker/CI/Release plumbing:** Implement `export-start`, `export-status`, `stage` (part-by-part + per-day verify files), `advance-watermark`, unit tests, and image smoke tests.
4. **`hapsu-jobs` Worker & `ImportWorkflow`:** Add `node-stage` exec runner, least-privilege `POSTHOG_API_KEY` env + redaction, single-mode remote `ImportWorkflow` with Step 0 rollback, empty-batch handling, and `lease_busy` backoff + unit tests.
5. **Thin CLI (`hapsu import posthog`) + `upgrade` guard:** Remove local processing paths, add remote trigger / `--detach` / `--attach` / `--verify-only` / `--update-posthog-key` / `--cleanup-secret`, non-terminal workflow guards, and `init`-grade interactive UX + unit tests.
6. **Live remote rehearsal (PoC 6 / X5):** Run full 365-day remote import against a real PostHog project + live ingest coexistence, verify all 5 Section 6.9 acceptance criteria, and update `docs/guides/migrating-from-posthog.md`.
7. **Follow-up PR:** Add `GdprWorkflow` bounded wait when `lease.kind === "import"` (`1m × 30`).

---

## 9. Deferred Hardening (P2 / Post-v0)

- **Fixed epoch-grid batch alignment:** Anchoring batch boundaries to a fixed epoch grid prevents chunk-ID churn when re-running overlapping dates under different `--from` values.
- **Lookback scaling/capping in remote mode:** Cap or scale `batchDays` with `--export-lookback-days` so large lookbacks (e.g., 30 days) do not multiply PostHog export volume across every 5-day batch.
- **Optional scheduled incremental import (v0.1):** Allow opting into a weekly Workflows schedule during mobile cutover instead of running a weekly 2-second `--detach` command.
