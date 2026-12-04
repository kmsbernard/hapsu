# Design: Remote-Only PostHog History Import on Cloudflare (`hapsu-jobs`)

- **Status:** Design finalized and aligned with merged `main` DX infrastructure (`6ccd8b3`: flattened top-level CLI commands, RevenueCat webhook, D8–D10 guided setup, and Stages 1–3 resilient `hapsu init` DX) and **Brief Amendment 6** (`docs/hapsu-project-brief.md` §6.9).
- **Pre-Implementation Measurement Gate:** Run the container throughput benchmark (§7) before locking `ImportContainer` `instance_type`, `stage` step timeout, and default `--batch-days`.

---

## 1. Motivation & Product Direction

In the initial X0–X4 implementation, `hapsu import posthog` runs PostHog File Download Batch Exports, `.jsonl.gz` downloads, TypeScript normalization, local disk spooling/external merge-sort, and R2 chunk uploads **on the operator's local machine**, and only delegates Iceberg Parquet commits to Cloudflare (`ImportWorkflow`).

A real 365-day rehearsal (PoC 6: 53 export windows, 177 `.jsonl.gz` files, ~19 GB compressed) showed that local export + staging alone takes **90+ minutes**, forcing developers to keep a laptop/terminal awake and repeat manual runs during mobile cutover.

**Confirmed Decisions (Brief Amendment 6):**
1. **Remote-only in v0:** Move PostHog export, TypeScript normalization, R2 staging, Iceberg loading, and watermark advancement **entirely onto Cloudflare (`hapsu-jobs`)**. Remove all local export/staging paths (`--from-files`, `--stage-only`, `--load-staged`, `--work-dir`, `--keep-downloads`, `--local`) from v0 to maximize simplicity.
2. **Reuse existing Cloudflare primitives:** Zero new Cloudflare services — reuse `ImportWorkflow` (Cloudflare Workflows), `ImportContainer` (Cloudflare Containers), and the existing R2 data bucket / `HAPSU_CATALOG_TOKEN`.
3. **One canonical normalizer:** Bundle the existing `@hapsu/ingest` TypeScript normalizer (`stored.ts`) + stager into the `hapsu-jobs` container image rather than porting/maintaining a Python copy.
4. **Temporary migration secret:** Store `POSTHOG_API_KEY` as a single optional Worker Secret on `hapsu-jobs` during migration (never in Workflow `params`), injected only into Node stager `exec()` calls, redacted from all output, and deleted via `--cleanup-secret` when PostHog is retired.
5. **First-class resilient DX:** Reuse the exact CLI DX primitives merged from `main` (`ui.ts`, `tokens-guide.ts`, `blockers.ts`, `remediate.ts`, `wait-controller.ts`, `api.putWorkerSecret`, `RemediationJson`, and flattened top-level commands) so `npx hapsu import posthog` has the same guided, self-healing UX as `npx hapsu init`.

---

## 2. Target Architecture

### End-to-End Flow

```text
Developer CLI (`npx hapsu import posthog ...`) — thin, resilient client; exits in ~2s with `--detach` or tails safely
  │ 1. Guided auth & target discovery (TTY) / strict flag+env resolution (CI/`--yes`/`--json`):
  │      - Resolve CF token & account (reusing `tokens-guide.ts` + auto-account / picker)
  │      - Auto-discover Hapsu instances (`hapsu-*-jobs`) when `--instance` omitted in TTY
  │      - Resolve target [fromDay, toDay] from closed window + R2 watermark (up-to-date short-circuit)
  │ 2. Concurrency guard: if any non-terminal ImportWorkflow exists ->
  │      TTY: offer `[Attach & watch progress (Recommended) / Cancel]`;
  │      non-TTY/`--json`: fail with `remediation` (`import_already_running` + `--attach` command)
  │ 3. Secret sync (`POSTHOG_API_KEY` on `<instance>-jobs`):
  │      - Check `api.workerSecretNames(jobsWorker)`
  │      - If absent or `--update-posthog-key`:
  │          a. If missing from env in TTY -> browser-guided hidden paste (`ui.link` + `ui.password`)
  │             + lightweight PostHog key/project validation BEFORE writing the secret
  │          b. Guard: if ANY TTL/GDPR/import Workflow is non-terminal ->
  │             TTY: `ui.waitForCondition()` auto-poll until idle (Enter/m/Ctrl+C);
  │             non-TTY/`--json`: refuse with `remediation` (`jobs_workflow_busy_for_secret`)
  │          c. Write via existing `api.putWorkerSecret(jobsWorker, "POSTHOG_API_KEY", key, [key])`
  │             (on HTTP 403 -> blocker note with `wrangler secret put` or inline CF token swap)
  │ 4. Show boxed Plan + reproducible non-interactive CLI command, confirm (TTY), trigger `ImportWorkflow`
  │    with explicit [fromDay, toDay] (NO secrets in params)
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

### 3.1 Empty Batches & Watermark Contiguity
- **Invariant:** A batch with `0` accepted chunks emits no `manifest.json`; `ImportWorkflow` **must** check `stage.chunks === 0` and skip `plan`/`load`/`finalize` (otherwise `plan` fails terminally with `"import manifest not found"`, breaking any PostHog project younger than 365 days).
- **Invariant:** `advance-watermark` runs after every batch with `coveredFromDay = runFromDay` (not `batchFrom`), and is skipped **only while cumulative input rows across the entire run are `0`**. This prevents a mid-range empty batch from stranding the watermark and turning all subsequent batches into `non_contiguous_gap` rejections.

### 3.2 Single Guard Saga Rollback (Never Per-Batch)
- **Invariant:** Cloudflare Workflows runs all registered saga rollbacks in reverse step-start order on failure. Registering a rollback on every batch's `plan` would trigger N sequential destroy/cold-start/exec cycles on failure.
- **Rule:** Register **one** guard rollback on Step 0 (`releaseOnRollback` for `event.instanceId`).
- **Rule:** Do **not** add an explicit `release` step inside a `catch` block that rethrows. Because `release` uses `continue` mode (accepting the owner's lease in any state), a `catch` release followed by the guard rollback would re-acquire and re-release the lease with an extra fresh-container start. Success releases via `finalize`; failure/termination releases once via the Step 0 guard rollback.

### 3.3 Concurrency Across `step.sleep`
- **Invariant:** Cloudflare Workflows' `concurrency: { limit: 1 }` releases a running instance's slot whenever it enters `step.sleep()` or a retry delay. Because remote import sleeps during PostHog export polling, `concurrency.limit: 1` alone does not prevent two imports from interleaving.
- **Rule:** CLI preflight queries non-terminal `ImportWorkflow` instances (`api.listWorkflowInstances`) and never triggers a second run while one is active (offering inline attach in TTY or emitting `import_already_running` remediation in non-TTY/`--json`).

### 3.4 Per-Day Verification Baselines in R2 (`--verify`)
- **Invariant:** `--verify` relies on `explainedLossByDayEvent` and `expectedDistinctByDayEvent` to distinguish legitimate discards/rejections and PostHog >7d batch-export omissions (`<= 2%`) from true `missing_in_hapsu`. Passing these maps through Workflow step output is unsafe (reports >256 KiB are truncated to summary fields), and storing per-batch files double-counts days if `--batch-days` changes or a subset is re-run.
- **Rule:** `stage` writes one small JSON object **per UTC day** outside `<runId>/` (so `finalize` does not delete it):
  `import/verify/<scope-hash>/<YYYY-MM-DD>.json`
  containing `{ day, run_id, staged_at, normalizer_version, source_counts, explained_loss, expected_distinct }`.
- **Three strict rules:**
  1. Write day files **last** in `stage` (after `manifest.json`), and **never** in `--dry-run`.
  2. Write a file for **every day in `[batchFrom, batchTo]`**, including empty days.
  3. CLI `--verify` checks that **every day in `[from, to]`** has a file before reconciling; if any day is missing, refuse loudly (`verify_baseline_missing`) rather than falling back to an empty baseline.
- `--verify` remains a fast, read-only CLI operation (no `BASIN_SQL_TOKEN` needed in `hapsu-jobs`).

### 3.5 `POSTHOG_API_KEY` Secret Lifecycle & Deploy Safety
- **Single optional secret:** `POSTHOG_API_KEY` on `hapsu-jobs` (not in `wrangler.jsonc` `secrets.required`). Never passed in Workflow `params`.
- **Immediate-deploy guard:** Cloudflare `PUT`/`DELETE` on Worker secrets immediately creates and deploys a new Worker version, which can restart Durable Objects and cut an in-flight `runJob` RPC. Therefore:
  - Skip `PUT` if `POSTHOG_API_KEY` already exists on `hapsu-jobs`, unless `--update-posthog-key` is explicitly passed.
  - Refuse `PUT` and `DELETE` (`--cleanup-secret`) while **any** `hapsu-jobs` Workflow instance (TTL, GDPR, or import) is non-terminal (with interactive `ui.waitForCondition()` auto-poll in TTY), and warn if within ~15 minutes of Sunday `18:37 UTC`.
  - Reuse `CloudflareApi.putWorkerSecret()` (already shipped in `packages/cli/src/cf/api.ts:506` with `extraSecrets` redaction); add `deleteWorkerSecret()`.
  - On `HTTP 403` (token lacks Workers Scripts Edit), surface the `cf_token_missing_workers_edit` blocker with copy-pasteable `wrangler secret put POSTHOG_API_KEY --name <jobs-worker>` fallback.
- **Least privilege & redaction:** `ImportContainer.jobEnv()` injects `POSTHOG_API_KEY` **only** into `node-stage` `exec()` calls (never `start()`, never TTL/GDPR/PyIceberg jobs). `redactions(env)` in `apps/jobs/src/jobs.ts` scrubs `POSTHOG_API_KEY` from all stdout/stderr.
- **Upfront PostHog validation (when pasting/updating key):** When the CLI is about to write a new `POSTHOG_API_KEY` (first run or `--update-posthog-key`), run one cheap read-only `GET /api/projects/{project_id}/` check first so typos or wrong hosts fail before deploying a Worker secret. When reusing an already-stored secret, skip the probe and let batch 1's `export-start` fail fast on `401`/`403` (`posthog_auth`).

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
  - CLI detects `"unknown params"` when targeting an older `hapsu-jobs` Worker and emits `jobs_worker_outdated` remediation pointing to `npx hapsu upgrade --name <instance> --only jobs`.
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

## 5. Developer Experience (Aligned with `main` Resilient `init` DX)

`main` (`c1aefd2`, `a3b4f8d`, `9885459`, `23260aa`, `99a25b3`) established a cohesive CLI DX architecture across `ui.ts`, `tokens-guide.ts`, `blockers.ts`, `remediate.ts`, `wait-controller.ts`, `session.ts`, and `webhook.ts`. `hapsu import posthog` must reuse these exact primitives rather than inventing parallel UX.

### 5.1 CLI Command Surface (Flattened Top-Level Style)

```bash
# 1. Guided interactive start (zero flags required — discovers account & instance, guides missing keys)
npx hapsu import posthog

# 2. Scripted / fire-and-forget initial 365-day backfill
npx hapsu import posthog \
  --posthog-project "12345" \
  --project "my-app" \
  --instance "hapsu-prod-abc123" \
  --detach

# 3. Re-attach / watch progress later (Enter = refresh, d or Ctrl+C = cleanly detach without stopping)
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

### 5.2 Guided Interactive Flow (Mirroring `init-wizard.ts` & `tokens-guide.ts`)

When run in an interactive terminal (`io.interactive && !flags.yes && !flags.json && !isCiEnv(io.env)`), using `createClackUi(io, { scrub: (s) => redactor.scrub(s) })`:

1. **Phase A — Cloudflare token & account resolution (reuse `tokens-guide.ts`):**
   - If `CLOUDFLARE_API_TOKEN` is missing, guide creation/paste via unwrapped `ui.link()` + SSH-aware `openBrowser()` + masked `ui.password()` + immediate verification (registering every attempt in `Redactor`).
   - Auto-resolve `accountId` when the token sees 1 account; present the existing account picker (`formatAccountOption`) when multiple accounts exist.
   - Auto-discover Hapsu instances in the account (`api.listWorkers()` matching `hapsu-*-jobs`): if `--instance` was omitted, select automatically when 1 instance exists or present an interactive instance picker when multiple exist.
2. **Phase B — Target & PostHog key resolution:**
   - Check `api.workerSecretNames(jobsWorker)` for `POSTHOG_API_KEY`.
   - Prompt only for omitted fields (`--posthog-host`, `--posthog-project`, `--project`).
   - If `POSTHOG_API_KEY` is **already stored** on `<instance>-jobs` (and `--update-posthog-key` is not set): **do not prompt for it** (zero-friction weekly incremental runs).
   - If `POSTHOG_API_KEY` is **missing** (or `--update-posthog-key` / `--verify-only`) and not in env:
     - Show a brief note explaining required PostHog Personal API Key scopes (`batch_export:read`, `batch_export:write`, `query:read`), print unwrapped `ui.link("${posthogHost}/settings/user-api-keys")`, offer SSH-aware `openBrowser()`, read masked input via `ui.password()` (registered in `Redactor` immediately), and verify read-only (`GET /api/projects/{project_id}/`) before mutating Worker secrets (retry loop like `pasteAndVerify()` in `tokens-guide.ts:206`).
3. **Phase C — Preflight, plan box & reproducible command (mirroring `init-wizard.ts:481-525`):**
   - Check watermark & closed window (short-circuit cleanly if already up to date).
   - Check non-terminal `ImportWorkflow` and (when updating secret) non-terminal TTL/GDPR Workflows.
   - Render a boxed **Import plan** showing:
     - `Source` (PostHog host + project), `Target` (instance + Hapsu project), `Window` (`from..to`, batch count), `PostHog key` (`already stored on <instance>-jobs` vs `will store on <instance>-jobs`), and the exact **equivalent non-interactive `CLI command`** (with `--yes --detach`, never containing tokens or raw account IDs) plus stale-env reminders if an env token was replaced inline.
   - Ask to confirm (`Start PostHog history import on Cloudflare?`) and whether to **watch progress or detach immediately** (unless `--detach` was already passed).
4. **Phase D — Detach-safe progress tailing (reusing `wait-controller.ts`):**
   - Print `run_id`, `instance_id`, and exact `--attach` command **before** starting to poll.
   - Explicitly reassure the operator: *"Running on Cloudflare. Closing this terminal or pressing `d` / `Ctrl+C` leaves the import running safely."*
   - Use `wait-controller` raw-key handling (ignoring pasted bursts and ANSI escape sequences): `Enter` = refresh now, `d` / `Ctrl+C` = cleanly detach (exit `0`) and print the `--attach` command.
   - Render live batch progress (`Batch 12/73 · 2026-01-25..2026-01-29 · stage / load 3/5`) from `getWorkflowInstance().steps`.

### 5.3 Structured Blocker Catalog & `--json` `RemediationJson` Contract

Extend `packages/cli/src/cf/blockers.ts` (or a sibling `import/blockers.ts` sharing the exact `Blocker` / `RemediationJson` types `{ code, title, fix, url? }`) so interactive mode uses `renderBlockerNote()` + inline recovery while non-interactive / `--json` mode emits machine-readable `remediation` (never containing raw account IDs — `:account` URLs only):

| Blocker code | Trigger | Interactive (TTY) recovery | Non-interactive / `--json` `remediation` |
|---|---|---|---|
| `import_already_running` | Non-terminal `ImportWorkflow` exists | Offer `[Attach & watch (Recommended) / Cancel]` | Print exact `hapsu import posthog --attach <id> --instance <name>` |
| `jobs_workflow_busy_for_secret` | Non-terminal TTL/GDPR/import blocks secret `PUT`/`DELETE` | `ui.waitForCondition()` auto-poll until idle (`Enter`/`m`/`Ctrl+C`) | Explain immediate-deploy safety guard; retry once active Workflow finishes |
| `cf_token_missing_workers_edit` | `HTTP 403` on secret `PUT`/`DELETE` | `renderBlockerNote` with unwrapped `:account/api-tokens` link + offer `[Paste updated CF token / Print wrangler command / Cancel]` | Print exact `wrangler secret put POSTHOG_API_KEY --name <jobs-worker>` |
| `posthog_auth_failed` | `401`/`403` during upfront check or batch 1 `export-start` (`posthog_auth`) | `renderBlockerNote` + unwrapped `${posthogHost}/settings/user-api-keys` link + inline `pasteAndVerify` retry | Point to `--update-posthog-key` and required PostHog scopes |
| `jobs_worker_outdated` | Old `hapsu-jobs` rejects remote params (`unknown params`) | `renderBlockerNote` pointing to `npx hapsu upgrade --name <instance> --only jobs` | `fix: "Run: npx hapsu upgrade --name <instance> --only jobs"` |
| `verify_baseline_missing` | `--verify-only` finds days in `[from, to]` missing `import/verify/<scope>/<day>.json` | List exact missing day ranges and print re-import command | `fix` with exact missing days and `hapsu import posthog --from ... --to ...` |

### 5.4 Cutover Guide Alignment (RevenueCat Webhook in v0)
- `main` added `npx hapsu webhook add revenuecat --name <instance> --project <id>` (`99a25b3`).
- Update `docs/guides/migrating-from-posthog.md` Step 2 (Cutover) so apps that previously pushed RevenueCat into PostHog connect RevenueCat directly to Hapsu via `npx hapsu webhook add revenuecat` at cutover time, while historical RevenueCat events stored in PostHog come over through `hapsu import posthog`.

---

## 6. File Change Map

| Area | Files | Summary |
|---|---|---|
| Container stager | `apps/jobs/container/src/stage/` (consolidated from `packages/cli/src/import/{stage,posthog-client,watermark}.ts`), `apps/jobs/container/build-stage.mjs`, `apps/jobs/container/Dockerfile` | Standalone `stage.mjs` with `export-start`, `export-status`, `stage` (part-by-part + per-day verify files), `advance-watermark`; Node binary in image |
| Jobs Worker & Container DO | `apps/jobs/src/env.ts`, `apps/jobs/src/jobs.ts`, `apps/jobs/src/container.ts`, `apps/jobs/src/import-workflow.ts`, `apps/jobs/wrangler.jsonc` | Optional `POSTHOG_API_KEY` + redaction; `node-stage` exec runner; single-mode remote `ImportWorkflow` (Step 0 guard rollback, stateless batch loop, empty-batch branch, `lease_busy` backoff); explicit `limits.subrequests` |
| CLI API & guards | `packages/cli/src/cf/api.ts`, `packages/cli/src/cf/upgrade.ts` | Add `deleteWorkerSecret()` and `listWorkflowInstances()` (reuse existing `putWorkerSecret()`); refuse `hapsu upgrade` while any `ImportWorkflow` is non-terminal |
| CLI import & DX | `packages/cli/src/commands/import.ts`, `packages/cli/src/import/{wizard,blockers,verify,workflow,window,watermark}.ts` | Remove local export/staging/`--from-files`/`--load-staged`/`--stage-only`/`--work-dir`; add `--detach`, `--verify-only`, `--update-posthog-key`, `--cleanup-secret`; reuse `tokens-guide.ts`, `ui.ts`, `wait-controller.ts`, `RemediationJson` |
| Minor post-merge copy cleanup | `packages/cli/src/cf/{blockers,init-wizard,remediate,tokens-guide}.ts` (with matching test updates) | Update remaining `"cleanup Worker"` / `"cleanup container image"` copy strings merged from `main` to `"jobs Worker"` / `"jobs container image"` |
| CI, Release, PoC & Docs | `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `poc/6/poc6.mjs`, `docs/guides/migrating-from-posthog.md`, `docs/work-plan.md` | Build `stage.mjs` once in release + smoke test `node`/`stage.mjs`; update PoC 6 harness for remote import rehearsal; update user migration guide (incl. RevenueCat webhook cutover & flattened CLI commands) |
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

## 8. Implementation Order

1. **Container throughput benchmark (§7):** Lock `standard-1` vs `standard-2`, stage timeout, and default `batchDays`.
2. **Container stager (`stage.mjs`) + Docker/CI/Release plumbing:** Implement `export-start`, `export-status`, `stage` (part-by-part + per-day verify files), `advance-watermark`, unit tests, and image smoke tests.
3. **`hapsu-jobs` Worker & `ImportWorkflow`:** Add `node-stage` exec runner, least-privilege `POSTHOG_API_KEY` env + redaction, single-mode remote `ImportWorkflow` with Step 0 rollback, empty-batch handling, and `lease_busy` backoff + unit tests.
4. **Thin, resilient CLI (`hapsu import posthog`) + `upgrade` guard:** Remove local processing paths; add remote trigger / `--detach` / `--attach` / `--verify-only` / `--update-posthog-key` / `--cleanup-secret`, guided token/instance/key discovery, inline blocker recovery + `RemediationJson`, detach-safe `wait-controller` tailing, and `upgrade` guard + unit tests.
5. **Live remote rehearsal (PoC 6 / X5):** Run full 365-day remote import against a real PostHog project + live ingest coexistence, verify all 5 Section 6.9 acceptance criteria, and update `docs/guides/migrating-from-posthog.md`.
6. **Follow-up PR:** Add `GdprWorkflow` bounded wait when `lease.kind === "import"` (`1m × 30`).

---

## 9. Deferred Hardening (P2 / Post-v0)

- **Fixed epoch-grid batch alignment:** Anchoring batch boundaries to a fixed epoch grid prevents chunk-ID churn when re-running overlapping dates under different `--from` values.
- **Lookback scaling/capping in remote mode:** Cap or scale `batchDays` with `--export-lookback-days` so large lookbacks (e.g., 30 days) do not multiply PostHog export volume across every 5-day batch.
- **Optional scheduled incremental import (v0.1):** Allow opting into a weekly Workflows schedule during mobile cutover instead of running a weekly 2-second `--detach` command.
