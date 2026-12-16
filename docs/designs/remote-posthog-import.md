# Design: Remote-Only PostHog History Import on Cloudflare (`hapsu-jobs`)

> **Architecture design record (implemented):** For current operator instructions, see [Migrating from PostHog](../guides/migrating-from-posthog.md).

- **Status:** Design finalized (v4, 2026-12-05) after 3 rounds of review with Claude Fable (`claude-fable-5-2`), aligned with merged `main` DX infrastructure (`6ccd8b3`) and **Brief Amendment 6** (`docs/hapsu-project-brief.md` §6.9).
- **North Star:** Give existing PostHog users a **seamless, low-friction developer experience** — one Cloudflare token across every mode, zero memorization of IDs or privacy flags, safe detach/re-attach, and clear cutover guidance from `npx @hapsu/cli init` to PostHog retirement.
- **Container Sizing Locked (§8.1 measured 2026-12-05):** `ImportContainer` = **`standard-2`** (`1 vCPU`, `6 GiB RAM`, `12 GB disk`), `IMPORT_STAGE_POLICY.timeoutMs` = **`30 min`**, default `--batch-days` = **`5`**. Remaining live checks (§8.2) run during implementation / X5 rehearsal.

---

## 1. Motivation & Confirmed Decisions

A real 365-day PostHog rehearsal (PoC 6: 53 export windows, 177 `.jsonl.gz` files, ~19 GB compressed) showed local export + staging alone takes **90+ minutes**, forcing developers to keep a laptop awake and repeat manual runs during mobile rollout.

**Confirmed Decisions (Brief Amendment 6 + DX Review):**
1. **Remote-only in v0:** Export, TypeScript normalization, R2 staging, Iceberg loading, watermark advancement, and verification all run **on Cloudflare (`hapsu-jobs`)**. Drop all local export/staging paths (`--from-files`, `--stage-only`, `--load-staged`, `--work-dir`, `--keep-downloads`, `--local`) from v0.
2. **One Cloudflare token for every mode after initial PostHog key paste:** Move range resolution (`resolve-range`) and verification (`verify`) into `hapsu-jobs` (`stage.mjs`) so users never need `HAPSU_DATA_TOKEN`, `BASIN_SQL_TOKEN`, or a second PostHog key paste for weekly incremental runs, `--attach`, `--verify`, `--cancel`, or `--cleanup-secret`.
3. **Zero-memorization UX:** Auto-discover account, Hapsu instance (`--name` primary, `--instance` alias), `<instance>-ingest` `PRIVACY_*` settings, and saved R2 import profiles; make `--attach` ID optional; detect US vs EU PostHog host on 401; guide cutover next steps on completion; surface import status & stored-key reminder in `hapsu status`.
4. **Reuse existing Cloudflare primitives & `main` DX building blocks:** Reuse `ImportWorkflow`, `ImportContainer`, existing R2 data bucket / `HAPSU_CATALOG_TOKEN`, `api.putWorkerSecret`, `ui.ts`, `tokens-guide.ts`, `blockers.ts`, `remediate.ts`, and `wait-controller.ts` (with the explicit extensions documented in §5.5).
5. **One canonical normalizer:** Bundle `@hapsu/ingest`'s `stored.ts` + stager into the `hapsu-jobs` container image (`stage.mjs`) — never port to Python.

---

## 2. Target Architecture

### End-to-End Flow

```text
Developer CLI (`npx @hapsu/cli import posthog ...`) — thin, resilient client; needs ONLY CLOUDFLARE_API_TOKEN (+ POSTHOG_API_KEY once)
  │ 1. Guided auth & discovery (TTY) / strict flag+env resolution (CI/`--yes`/`--json`):
  │      - Resolve CF token & account (purpose-scoped `tokens-guide` helper: Workers Scripts Edit only)
  │      - Auto-discover Hapsu instances (`hapsu-*-jobs`): auto-select if 1 exists (TTY AND `--yes`/`--json`),
  │        picker in TTY if >1, remediation listing candidates in non-TTY if >1
  │      - Inspect `<instance>-ingest` `PRIVACY_*` vars via `api.workerSettingsBindings` (fail closed in non-TTY if unreadable)
  │      - Inspect `<instance>-jobs` secrets (`POSTHOG_API_KEY` present?) and recent `ImportWorkflow` instances:
  │          * If active run exists -> TTY offers `[Attach & watch (Recommended) / Cancel active run / Exit]`;
  │            non-TTY/`--json` emits `import_already_running` remediation with `--attach`
  │          * If no active run -> display "Last run" summary (status, failed batch, `error_code`, resume point)
  │      - Best-effort R2 read of saved import profile(s) & watermark (if token has R2 read; else "resolved on Cloudflare")
  │ 2. Prompt only for omitted fields (TTY):
  │      - If saved import profile exists: confirm "Continue importing PostHog <id> (<region>) → `<project>`?"
  │      - Otherwise: PostHog host select (US Cloud / EU Cloud / self-hosted URL, or paste project URL to derive both),
  │        PostHog project ID, Hapsu `--project` (default `"default"` matching `hapsu init`, with clear hint)
  │      - If `POSTHOG_API_KEY` is NOT yet on `<instance>-jobs` (or `--update-posthog-key`):
  │        guide key creation/paste (`ui.link` + `openBrowser` + masked `ui.password`) and validate read-only
  │        using real export/query scopes (auto-probing EU/US on 401!) BEFORE mutating anything
  │ 3. Plan box & confirmation (NO mutations before this point!):
  │      - Show Source, Target, Privacy (matched from `<instance>-ingest`), Window (or "resolved on Cloudflare"),
  │        PostHog key state (`already stored` vs `will store on <instance>-jobs`), equivalent non-interactive CLI command
  │      - `--dry-run` stops here and exits 0 without storing any secret or triggering any Workflow
  │      - TTY confirms before proceeding (cancelling leaves Cloudflare untouched!)
  │ 4. Mutate & trigger (only AFTER confirm):
  │      - If storing/updating `POSTHOG_API_KEY`:
  │          * Guard: if ANY TTL/GDPR/import Workflow is non-terminal ->
  │            TTY: `ui.waitForCondition()` auto-poll until idle; non-TTY/`--json`: `jobs_workflow_busy_for_secret`
  │          * `api.putWorkerSecret(jobsWorker, "POSTHOG_API_KEY", key, [key])` (403 -> `cf_token_missing_workers_edit`)
  │      - Trigger `ImportWorkflow` (NO secrets in params!)
  │      - Default behavior:
  │          * TTY without `--detach`: tail progress cleanly (Enter = refresh, `d` or `Ctrl+C` = detach exit 0)
  │          * Non-TTY without `--detach` (CI/agents): detach immediately by default (pass `--wait` to block)
  ▼
Cloudflare `ImportWorkflow` (pure orchestrator — NO PostHog/R2 code, NO `nodejs_compat`, NO R2 binding)
  │ Step 0: Register ONE guard rollback (releases `event.instanceId` lease + sweeps `import/staging/<runId>-*`)
  │ Step 1 [Container: node-stage] `prepare-run`:
  │   - Acquires conditional-PUT server-side run lock (`import/locks/active-run.json`)
  │   - Sweeps any orphaned `import/staging/*` from prior crashed runs
  │   - Persists/updates non-secret import profile (`import/profiles/<scope-hash>.json`)
  │   - Resolves effective `[fromDay, toDay]` from closed retention window + R2 watermark (returns `up_to_date` if empty)
  │   - Validates worst-case step budget (rejects > ~6,000 worst-case steps, instructing operator to split `--from/--to`)
  │
  │ --- If `action === "verify"`: ---
  │   [Container: node-stage] `verify`:
  │     Reads per-day baselines `import/verify/<scope-hash>/<YYYY-MM-DD>.json` (clamped to current retention window),
  │     queries PostHog HogQL (stored `POSTHOG_API_KEY`) & Basin SQL (`HAPSU_CATALOG_TOKEN`),
  │     writes full report to R2 (`import/reports/<runId>-verify.json`), returns concise summary in step output.
  │
  │ --- If `action === "import"` (default): ---
  │   For each stateless batch `[batchFrom, batchTo]` (sub-run ID `<runId>-b<NN>`):
  │     1. [Container: node-stage] `export-start`
  │          POST PostHog `file_download_batch_exports` for `[batchFrom - lookback, batchTo + 1]`
  │          Returns `{ exportRunIds }`. (401/403 -> terminal `posthog_auth`; missing secret -> exit 2.)
  │     2. [Container: node-stage + step.sleep] `export-status`
  │          Polls until all `exportRunIds` reach `Completed` (exit 0 `ok: true` while pending so warm container survives).
  │          Backoff: 15s -> 30s -> 60s (capped poll count per batch).
  │     3. [Container: node-stage] `stage`
  │          Takes `exportRunIds` from Step 1 output (retries re-download without re-exporting).
  │          Streams part-by-part: download 1 part -> `stager.addFile(part)` -> delete raw part.
  │          Normalizes with exact `privacy` params from `<instance>-ingest`, sorts per day,
  │          uploads gzipped chunks + `manifest.json` under `import/staging/<batchRunId>/` (only if `chunks > 0`).
  │          Writes per-day verify baselines LAST: `import/verify/<scope-hash>/<YYYY-MM-DD>.json` (incl. empty days).
  │          Wipes `/tmp` spool dir; returns single-line JSON report (incl. discard/reject counts for progress display).
  │     4. If `stage.chunks > 0`:
  │          a. [Container: PyIceberg] `plan <batch> #n`
  │               Acquires shared GDPR/import lease (`acceptFailure` on `lease_busy` -> `step.sleep("5m")` retry, cap 90m).
  │          b. [Container: PyIceberg] `load <day>` (1 step/day; existing PyIceberg code)
  │          c. [Container: PyIceberg] `finalize <batch>` (deletes `import/staging/<batchRunId>/manifest.json`, releases lease)
  │        (If `stage.chunks === 0`: skip `plan`/`load`/`finalize` cleanly.)
  │     5. [Container: node-stage] `advance-watermark`
  │          Advances R2 watermark through `batchTo` (`coveredFromDay = runFromDay`), skipped only while cumulative run rows === 0.
  │
  └─ finally: release run lock + `stopContainerStep`
```

---

## 3. Correctness, Privacy & Safety Invariants

### 3.1 R2 Prefix Layout & Scope Hash
All import objects in the instance bucket live under clearly separated prefixes so `finalize` and orphan sweeps never collide with durable metadata:

| Prefix | Purpose | Lifecycle |
|---|---|---|
| `import/staging/<batchRunId>/chunks/...` & `manifest.json` | Ephemeral staged NDJSON chunks & manifest (raw user events outside Iceberg) | Deleted on `load`/`finalize`; orphans from crashed runs swept by next run's `prepare-run` AND guard rollback |
| `import/watermarks/posthog-<ph>-<hapsu>-<scope-hash>.json` | Contiguous monotonic watermark | Durable across runs |
| `import/verify/<scope-hash>/<YYYY-MM-DD>.json` | Per-day verification baseline (`source_counts`, `explained_loss`, `expected_distinct`, `privacy`, `normalizer_version`, `run_id`, `staged_at`) | Durable; overwritten atomically per day |
| `import/profiles/<scope-hash>.json` | Non-secret import profile (`posthog_host`, `posthog_project_id`, `project_id`, `privacy`, `batch_days`, `export_lookback_days`, `last_run_id`) | Durable; enables zero-flag weekly re-runs & future scheduled imports |
| `import/locks/active-run.json` | Server-side conditional-PUT concurrency lock (`owner`, `started_at`, TTL) | Acquired in `prepare-run`, released in `finally` / rollback |
| `import/reports/<runId>-verify.json` | Full `--verify` JSON report (when too large for Workflow step output) | Written by `verify` subcommand |

- **`<scope-hash>` definition (single shared module):** `sha256("${posthogHost}\0${posthogProjectId}\0${hapsuProjectId}").slice(0, 20)` — identical to existing `watermarkKey()` (`packages/cli/src/import/watermark.ts:46-49`). Both CLI and container bundle import this **one shared module** so keys can never diverge.

### 3.2 Privacy Parity with `<instance>-ingest` (Auto-Read, Fail Closed)
- `ImportParams` explicitly carries `privacy: { collectIp: boolean; collectUserAgent: boolean; stripUrlQuery: boolean }`.
- CLI reads `PRIVACY_COLLECT_IP`, `PRIVACY_COLLECT_USER_AGENT`, and `PRIVACY_STRIP_URL_QUERY` from `<instance>-ingest` via `api.workerSettingsBindings(names.worker.ingest)` (requires only Workers Scripts Read — same pattern as `instance.ts:127-130` reading `ACCESS_AUD`), parsed with the exact strict `booleanVar` rule (`apps/ingest/src/shell/config.ts:63-71`).
- Plan box displays `Privacy: matches <instance>-ingest (IP off, UA on, query kept)`.
- Keep `--collect-ip`, `--no-user-agent`, `--strip-query-string` as explicit overrides only.
- **Fail closed:** In non-interactive mode, if `<instance>-ingest` settings cannot be read and explicit privacy flags were not passed, fail with remediation rather than silently importing with defaults.
- Record the applied `privacy` snapshot inside each `import/verify/<scope-hash>/<YYYY-MM-DD>.json` and `import/profiles/<scope-hash>.json` so mid-migration privacy changes are visible.

### 3.3 Empty Batches, Quiet PostHog & Watermark Contiguity
- Skip `plan`/`load`/`finalize` when `stage.chunks === 0` (empty batches emit no `manifest.json`).
- Call `advance-watermark` after every batch with `coveredFromDay = runFromDay`, skipping advance **only while cumulative input rows across the entire run are `0`**.
- When an entire incremental run returns `0` input rows (PostHog has gone quiet after mobile cutover), report an explicit **"PostHog returned 0 events in this window — old app traffic appears finished; run `--verify` and retire PostHog"** message instead of silently skipping.

### 3.4 Single Guard Saga Rollback (Never Per-Batch)
- Register **one** guard rollback on Step 0 (`releaseOnRollback` for `event.instanceId` + release `import/locks/active-run.json` + sweep `import/staging/<runId>-*`).
- **Never** register a rollback inside the batch loop (Workflows runs all registered rollbacks in reverse order on failure, causing N sequential container cold starts).
- **Never** add an explicit `release` step inside a `catch` block that rethrows (`release` uses `continue` mode, so calling it before the guard rollback re-takes and re-releases the lease).

### 3.5 Server-Side + CLI Concurrency Guard
- Because `concurrency: { limit: 1 }` releases its slot during `step.sleep`, enforce serialization at **two** layers:
  1. **CLI preflight:** Check non-terminal `ImportWorkflow` instances (`api.listWorkflowInstances`) and offer inline attach / cancel (TTY) or emit `import_already_running` (non-TTY).
  2. **Server-side lock:** `prepare-run` acquires `import/locks/active-run.json` via conditional PUT (`If-None-Match: *`, with stale-owner expiry check) so even racing CLIs or `wrangler workflows trigger` cannot interleave.

### 3.6 Per-Day Verification Baselines & Remote `--verify`
- `stage` writes `import/verify/<scope-hash>/<YYYY-MM-DD>.json` for **every day in `[batchFrom, batchTo]`** (including empty days), **last** after `manifest.json`, never in `--dry-run`.
- Unified flag: **`--verify`** (drop `--verify-only` split; when passed with no import range mutation, `--verify` triggers a short `action: "verify"` run of `ImportWorkflow` inside `hapsu-jobs`).
  - Default range for `--verify`: `[max(retentionCutoff, firstImportedDay), watermark.last_completed_day]`, always clamped to the active retention window so TTL-dropped days never read as `missing_in_hapsu`.
  - Runs inside `ImportContainer` (`node-stage verify`) using the stored `POSTHOG_API_KEY` (HogQL) + `HAPSU_CATALOG_TOKEN` (Basin SQL + R2 baselines), writing full results to `import/reports/<runId>-verify.json` and returning a compact summary (`ok`, `checkedPairs`, `totalHapsuEvents`, `exportOmissions`, `surpluses`, top mismatches) in step output.
  - Refuses loudly (`verify_baseline_missing`) if any day in `[from, to]` lacks its baseline file.

### 3.7 `POSTHOG_API_KEY` Secret Lifecycle & Deploy Safety
- Single optional secret `POSTHOG_API_KEY` on `hapsu-jobs` (not in `wrangler.jsonc` `secrets.required`); never in Workflow `params`.
- **Confirm before mutate:** Secret `PUT` runs **only after** the operator confirms the plan box (never before).
- **Immediate-deploy guard:** `PUT` and `DELETE` (`--cleanup-secret`) immediately deploy a new Worker version and can interrupt an in-flight DO `runJob`. Refuse while **any** `hapsu-jobs` Workflow (TTL, GDPR, or import) is non-terminal (auto-polling in TTY via `ui.waitForCondition()`); warn near Sunday `18:37 UTC`.
- **Least privilege & redaction:** `ImportContainer.jobEnv()` injects `POSTHOG_API_KEY` **only** into `node-stage` `exec()` calls (never `start()`, never TTL/GDPR/PyIceberg). `redactions(env)` (`apps/jobs/src/jobs.ts`) scrubs it from all stdout/stderr.
- **Key validation with real scopes & region auto-detection:**
  - Reject local/private PostHog hosts (`localhost`, `127.0.0.1`, RFC 1918) up front — container cannot reach them (`posthog_host_unreachable`).
  - When validating a newly pasted key before `putWorkerSecret`, probe using endpoints covered by the actually required scopes (`GET /api/projects/{id}/file_download_batch_exports/?limit=1` or batch-export list + trivial `SELECT 1` HogQL query — NOT `GET /api/projects/{id}/`, which requires `project:read`).
  - Distinguish: `401` (bad key or wrong US/EU region → automatically probe the opposite Cloud region and tell the user if the key belongs to EU/US!), `403` (missing scope → list exact missing scope), `404` (wrong project ID).
- **Version-skew check before secret PUT:** Check `<instance>-jobs` Worker metadata/settings before calling `putWorkerSecret` (or check a deployed capability marker set on `<instance>-jobs`, e.g., `limits.subrequests` / `version_metadata` binding) so an outdated pre-remote Worker fails fast with `jobs_worker_outdated` (`npx @hapsu/cli upgrade --name <instance> --only jobs`) before storing the secret.

### 3.8 Container Disk, Memory, Timeouts & Step Budget
- **Part-by-part streaming in `stage`:** Download 1 part → `stager.addFile(part)` → delete raw part immediately (accumulating `windowRowsRead` for `recordsCompleted`). Peak disk: `1 raw part (<= 128 MB) + 5d compressed spool + single-day merge-sort runs`.
- **DO stdout buffer:** Silence per-part/per-chunk progress logs in container mode (`container.exec().output()` buffers full stdout/stderr in DO RAM); emit a single-line JSON report on stdout. Set `TMPDIR` and `HOME` explicitly for non-home `hapsu` user (`uid 10001`).
- **Timeouts & poll budget:** Short container steps (`prepare-run`, `export-start`, `export-status`, `advance-watermark`) get `timeoutMs >= 5 min` (absorbs 120 s cold start). Cap polls per batch (e.g., max 45 polls at 15s→30s→60s backoff) and validate **worst-case** step count (including poll steps!) against ~6,000 before starting; if exceeded (e.g., 365 days at `--batch-days 1`), reject with guidance to split via `--from`/`--to`.
- **Subrequest limit & retention:** Set `limits.subrequests` explicitly on `hapsu-jobs` in `wrangler.jsonc`. Note 7-day default completed-instance retention on Workers Paid (set `default_retention` if longer `--attach` history is needed).
- **Orphaned chunks:** Dedicated `import/staging/` prefix swept on next `prepare-run` and on Step 0 guard rollback.
- **Lease coexistence:** Import `plan <batch> #n` uses `acceptFailure` on `lease_busy` → `step.sleep("5m")` retry (cap 90m). `GdprWorkflow` bounded wait on `lease_busy && lease.kind === "import"` (`1m × 30`) lands as a separate small follow-up PR.
- **`hapsu upgrade` guard:** Refuse `hapsu upgrade` while any `ImportWorkflow` is non-terminal.

---

## 4. Container Build & Release Pipeline

All three container classes (`JobsContainer`, `GdprContainer`, `ImportContainer`) share `apps/jobs/container/Dockerfile` (`kmsbernard/hapsu-jobs:<version>`):

1. **Bundle script:** `apps/jobs/container/build-stage.mjs` (esbuild, **zero externals**) writes gitignored `apps/jobs/container/stage/stage.mjs`, importing the single shared `scope-hash` / `watermark` / `window` / `stored.ts` modules.
2. **Dockerfile (`apps/jobs/container/Dockerfile`):**
   - Keep build context strictly `apps/jobs/container` (never repo root — protects `.state/`).
   - `COPY --from=node:24-bookworm-slim /usr/local/bin/node /usr/local/bin/node` (~100 MB; no npm/headers).
   - `COPY stage/stage.mjs /app/stage/stage.mjs` (missing artifact fails Docker build loudly).
3. **CI & Release (`ci.yml`, `release.yml`, `deploy.ts`):**
   - Build `stage.mjs` once in `release.yml` `package` job and pass to both Docker build jobs.
   - Smoke-test `node --version` and `node /app/stage/stage.mjs --help` inside the built image (verifies `libstdc++` and runtime libs on `python:3.12-slim-bookworm`).
   - Dispatch `node-stage` jobs in `apps/jobs/src/container.ts` to `["/usr/local/bin/node", "/app/stage/stage.mjs", ...argv]` with scoped `jobEnv()` (injecting `POSTHOG_API_KEY` only for `node-stage`).

---

## 5. Developer Experience (End-to-End PostHog Adoption Journey)

### 5.1 Credential Matrix (Per Mode)

Because `prepare-run` (watermark/profile read) and `verify` run inside `hapsu-jobs`, **every mode requires only `CLOUDFLARE_API_TOKEN` after the one-time PostHog key setup**:

| Mode | Required Cloudflare Token Permissions | Other Credentials |
|---|---|---|
| Initial backfill (`hapsu import posthog`) | **Workers Scripts Edit** (list scripts, read ingest bindings, list/PUT secrets, list/trigger/read Workflows) | `POSTHOG_API_KEY` once (env or guided paste → stored on `<instance>-jobs`) |
| Weekly incremental (`hapsu import posthog`) | **Workers Scripts Edit** (or Read+Trigger once secret exists) | **None** (uses saved R2 profile, watermark & stored `POSTHOG_API_KEY`) |
| Watch / re-attach (`--attach [latest \| <id>]`) | **Workers Scripts Read** | **None** |
| Verify (`--verify`) | **Workers Scripts Edit** (trigger short `verify` Workflow) | **None** (container uses stored `POSTHOG_API_KEY` + `HAPSU_CATALOG_TOKEN`) |
| Cancel (`--cancel`) | **Workers Scripts Edit** (terminate active Workflow) | **None** |
| Cleanup secret (`--cleanup-secret`) | **Workers Scripts Edit** (DELETE secret) | **None** |
| Dry run (`--dry-run`) | **Workers Scripts Read** (+ best-effort R2 read for preview) | **None** |

### 5.2 CLI Command Surface (Standardized on `--name`, Flattened Top-Level Style)

Primary flag is `--name <instance>` (matching `init`, `upgrade`, `status`, `webhook`, `teardown`); `--instance` stays as a silent alias.

```bash
# 1. Guided interactive start (zero flags — discovers account, instance, privacy, saved profile)
npx @hapsu/cli import posthog

# 2. Scripted / CI initial 365-day backfill (non-TTY detaches by default; add --wait to block)
npx @hapsu/cli import posthog \
  --name "hapsu-prod-abc123" \
  --posthog-project "12345" \
  --project "default" \
  --yes

# 3. Re-attach / watch progress (ID optional: defaults to active or most recent run)
npx @hapsu/cli import posthog --name "hapsu-prod-abc123" --attach
npx @hapsu/cli import posthog --name "hapsu-prod-abc123" --attach "<instance-id>"

# 4. Dry run (preflight + plan only; zero secret writes, zero Workflow triggers)
npx @hapsu/cli import posthog --name "hapsu-prod-abc123" --dry-run

# 5. Weekly incremental import (reads saved R2 profile & watermark; no POSTHOG_API_KEY needed)
npx @hapsu/cli import posthog --name "hapsu-prod-abc123" --yes

# 6. Verify counts (short Workflow inside hapsu-jobs; no local PostHog/SQL keys needed)
npx @hapsu/cli import posthog --name "hapsu-prod-abc123" --verify

# 7. Cancel an active import cleanly (Workflow terminate -> triggers Step 0 rollback)
npx @hapsu/cli import posthog --name "hapsu-prod-abc123" --cancel

# 8. Delete temporary POSTHOG_API_KEY secret after retiring PostHog
npx @hapsu/cli import posthog --name "hapsu-prod-abc123" --cleanup-secret
```

### 5.3 Five-Phase Interactive Journey (Phases A–E)

1. **Phase A — Auth, Account & Instance Discovery:**
   - Resolve CF token via purpose-scoped `tokens-guide.ts` helper (Workers Scripts Edit only — never demands Pipelines/Containers/Access/Billing/Zone permissions!).
   - Auto-select account (if 1) or show picker (`formatAccountOption`).
   - Auto-discover `hapsu-*-jobs` instances: auto-select if 1 exists (in BOTH TTY and `--yes`/`--json`, echoing chosen instance); picker in TTY if >1; remediation listing candidates in non-TTY if >1.
   - Read `<instance>-ingest` `PRIVACY_*` settings via `api.workerSettingsBindings()`.
   - Inspect active & most recent `ImportWorkflow` instances: if active, offer `[Attach & watch (Recommended) / Cancel active run / Exit]`; if none active and a prior run exists, show a crisp **"Last run"** line (`status`, failed batch, `error_code`, and resume point).
2. **Phase B — Source, Target & Key Setup:**
   - If a saved R2 import profile exists, offer one-click confirmation: *"Continue importing PostHog 12345 (EU Cloud) → `default`?"*.
   - Otherwise: PostHog host select (`US Cloud (us.posthog.com)`, `EU Cloud (eu.posthog.com)`, `Self-hosted URL` — or paste a PostHog project URL to auto-extract host + project ID), PostHog project ID, and Hapsu `--project` (defaulting to `"default"` with a hint that this must match your write key's project).
   - If `POSTHOG_API_KEY` is absent on `<instance>-jobs` (or `--update-posthog-key`): show required scopes, print unwrapped `ui.link("${posthogHost}/settings/user-api-keys")`, offer SSH-aware `openBrowser()` (allowlisted for validated PostHog host), read masked `ui.password()`, and validate with real export/query scope probes (auto-detecting EU vs US on `401`).
3. **Phase C — Plan Box & Confirmation (Zero Mutations Before Confirm):**
   - Boxed plan: `Source`, `Target`, `Privacy` (matched from `<instance>-ingest`), `Window` (or `resolved on Cloudflare`), `PostHog key` (`already stored` vs `will store on <instance>-jobs`), equivalent non-interactive CLI command (`--yes`), and any stale-env notice.
   - `--dry-run` exits `0` here.
   - Confirm → only **then** run version-skew check, secret-busy guard, `putWorkerSecret`, and `triggerWorkflow`.
4. **Phase D — Live Progress Tailing & Clean Detach:**
   - Print `run_id`, `instance_id`, and `npx @hapsu/cli import posthog --name <instance> --attach` upfront, reassuring the user that Cloudflare continues running if they detach or close the terminal.
   - Live progress line (`Batch 12/73 · 2026-01-25..2026-01-29 · stage: 42k rows, 180 discarded · load 3/5`) updated on every poll.
   - Keyboard controls: `Enter` = refresh now, `d` or `Ctrl+C` = **clean detach (exit `0`)** printing the `--attach` command, `m` = menu (`Refresh now / Detach / Cancel import on Cloudflare`).
5. **Phase E — Completion & Cutover Guidance (Also Shown on "Up to Date"):**
   - Prints a concise **Next steps** box tailored to the instance:
     1. Switch SDK `host` / `api_host` to the instance's actual ingest URL (derived via `workerIngressUrl`, same helper as `snippets.ts`).
     2. If stage reports observed RevenueCat event names, print `npx @hapsu/cli webhook add revenuecat --name <instance> --project <id>`.
     3. Exact weekly incremental command (`npx @hapsu/cli import posthog --name <instance> --yes`).
     4. Verification command (`npx @hapsu/cli import posthog --name <instance> --verify`).
     5. Post-cutover cleanup (`npx @hapsu/cli import posthog --name <instance> --cleanup-secret`) **plus** an explicit reminder to revoke the Personal API Key in PostHog (deleting the Worker secret does not revoke the key at PostHog).
   - **`hapsu status` integration:** Add an `import` row in `hapsu status --name <instance>` showing the last import run status, watermark day, and a gentle reminder whenever temporary `POSTHOG_API_KEY` is still stored on `<instance>-jobs`.

### 5.4 Structured Blocker Catalog & `RemediationJson`

Extend `BlockerCode` in `packages/cli/src/cf/blockers.ts` (keeping full `Blocker` objects for `renderBlockerNote()` and `toRemediationJson()` for `--json`):

| `BlockerCode` | Trigger | Interactive (TTY) recovery | Non-interactive / `--json` `remediation` |
|---|---|---|---|
| `import_already_running` | Non-terminal `ImportWorkflow` exists | `[Attach & watch (Recommended) / Cancel active run / Exit]` | Exact `npx @hapsu/cli import posthog --name <instance> --attach` |
| `jobs_workflow_busy_for_secret` | Non-terminal TTL/GDPR/import blocks secret `PUT`/`DELETE` | `ui.waitForCondition()` auto-poll until idle (`Enter`/`m`/`Ctrl+C`) | Explain immediate-deploy guard; retry once active Workflow ends |
| `cf_token_missing_workers_edit` | `HTTP 403` on secret `PUT`/`DELETE` | `renderBlockerNote` (`:account/api-tokens`) + `[Paste updated CF token / Print wrangler cmd / Cancel]` | Exact `wrangler secret put POSTHOG_API_KEY --name <jobs-worker>` |
| `posthog_auth_failed` | `401`/`403`/`404` on key validation or `export-start` (`posthog_auth`) | Auto-probe US/EU on `401`; show missing scope on `403`; inline `pasteAndVerify` retry | Point to `--update-posthog-key` and required PostHog scopes |
| `posthog_host_unreachable` | Local/private host rejected or container cannot reach self-hosted URL | Explain Cloudflare container requires public HTTPS PostHog host | `fix` naming public HTTPS requirement |
| `jobs_worker_outdated` | Pre-remote `hapsu-jobs` detected before secret PUT or on trigger | `renderBlockerNote` pointing to upgrade | `fix: "Run: npx @hapsu/cli upgrade --name <instance> --only jobs"` |
| `verify_baseline_missing` | `--verify` finds days in `[from, to]` missing `import/verify/<scope>/<day>.json` | List missing day ranges + re-import command | `fix` with missing days and `hapsu import posthog --from ... --to ...` |

### 5.5 Required Refactors to Shared `main` DX Primitives

Explicit prerequisites before building the new import CLI (all small, clean generalizations):
1. **`packages/cli/src/cf/wait-controller.ts` & `ui.ts`:**
   - Add optional `detach` key (`d`/`D` → `WaitKeyAction = "detach"`, `WaitOutcome = { kind: "detached" }`) and customizable hint line (instead of hardcoded `"Enter: check now · m: menu · Ctrl+C: stop"`).
   - Allow clean-exit interrupt mode (`onInterrupt` returning `{ kind: "detached" }` → exit `0`, not `CancelledError` exit `1`).
   - Add `message(text: string)` on `SpinnerHandle` and wire `onStatus` inside `createClackUi` so live batch progress updates in place.
   - Pass explicit `timeoutMs` clamped under `2^31 - 1 ms` (~24.8 days) instead of the 15-minute default.
2. **`packages/cli/src/cf/tokens-guide.ts` & `context.ts`:**
   - Parameterize `resolveDeployTokenAndAccount` by purpose (`"init"` vs `"import"`): custom template URL, copy, and minimal probe set (Workers Scripts Edit only for `import`).
   - Export & parameterize `pasteAndVerify` and `offerBrowserOpen` (custom token validator copy & optional save reminder; add `hapsu import` to `SAVE_TOKEN_REMINDER`).
   - Extend `openBrowser` allowlist (`context.ts:178-188`) beyond `dash.cloudflare.com` to permit validated `https://` PostHog host URLs.
3. **`packages/cli/src/cf/blockers.ts`:** Add the 7 new `BlockerCode` entries above.
4. **`packages/cli/src/cf/api.ts`:** Add `deleteWorkerSecret()`, `listWorkflowInstances()`, and `terminateWorkflowInstance()` (reuse existing `putWorkerSecret()`).

---

## 6. File Change Map

| Area | Files | Summary |
|---|---|---|
| Shared import core (single source) | `packages/cli/src/import/{scope,window,watermark,verify}.ts` (or `packages/core` / shared import dir imported by both CLI & container build) | Single canonical `<scope-hash>`, watermark key/read/write, window/batch math, and verify reconciliation — never duplicated |
| Container stager | `apps/jobs/container/src/stage/` + `apps/jobs/container/build-stage.mjs` + `apps/jobs/container/Dockerfile` | Standalone `stage.mjs` with `prepare-run`, `export-start`, `export-status`, `stage` (part-by-part + per-day verify files + `import/staging/`), `advance-watermark`, `verify`; Node binary copy |
| Jobs Worker & Container DO | `apps/jobs/src/{env,jobs,container,import-workflow}.ts`, `apps/jobs/wrangler.jsonc` | Optional `POSTHOG_API_KEY` + redaction; `node-stage` exec runner with least-privilege env; single-mode remote `ImportWorkflow` (`import` + `verify` actions, Step 0 guard rollback, run lock, orphan sweep, empty-batch branch, `lease_busy` backoff); explicit `limits.subrequests` |
| Shared CLI DX primitives | `packages/cli/src/cf/{wait-controller,ui,tokens-guide,context,blockers,api,upgrade,status}.ts` | Extensions in §5.5; `deleteWorkerSecret`/`listWorkflowInstances`/`terminateWorkflowInstance`; refuse `hapsu upgrade` while import active; add `import` row to `hapsu status` |
| Import CLI | `packages/cli/src/commands/import.ts`, `packages/cli/src/import/{wizard,workflow}.ts` | Remove local export/staging/`--from-files`/`--load-staged`/`--stage-only`/`--work-dir`; implement Phases A–E, `--name` primary (`--instance` alias), auto-read `PRIVACY_*`, `--attach [latest|<id>]`, `--verify`, `--cancel`, `--dry-run`, `--wait`/`--detach`, `--update-posthog-key`, `--cleanup-secret`; clean stale `--load-staged`/`--workflow` copy in `workflow.ts` |
| Minor post-merge copy polish | `packages/cli/src/cf/{blockers,init-wizard,remediate,tokens-guide}.ts` | Update remaining `"cleanup Worker"` / `"cleanup container image"` strings from `main` to `"jobs Worker"` / `"jobs container image"` |
| CI, Release, PoC & Docs | `.github/workflows/{ci,release}.yml`, PoC 6 harness (removed), `docs/guides/migrating-from-posthog.md`, `docs/issue-tracking.md` | Build `stage.mjs` once in release + `node`/`stage.mjs` smoke test; update PoC 6 harness for remote rehearsal; update migration guide (RevenueCat webhook cutover + flattened CLI) |
| Follow-up PR (separate) | `apps/jobs/src/gdpr-workflow.ts`, `apps/jobs/test/gdpr-workflow.test.ts` | Bounded wait (`1m × 30`) on `error_code === "lease_busy" && lease.kind === "import"` |

---

## 7. Implementation Order

1. **Container throughput benchmark & 3 live checks (§8):** Lock `standard-1` vs `standard-2`, stage timeout, default `batchDays`, and confirm live unknowns.
2. **Container stager (`stage.mjs`) + Docker/CI/Release plumbing:** Implement `prepare-run`, `export-start`, `export-status`, `stage`, `advance-watermark`, `verify` + unit tests + image smoke tests.
3. **`hapsu-jobs` Worker & `ImportWorkflow`:** Add `node-stage` exec runner, least-privilege `POSTHOG_API_KEY` env + redaction, remote `ImportWorkflow` (`import` & `verify`), Step 0 rollback, run lock, orphan sweep, empty-batch handling, `lease_busy` backoff + unit tests.
4. **Shared DX primitive extensions (§5.5):** Update `wait-controller`, `ui`, `tokens-guide`, `context`, `blockers`, `api`, `upgrade`, `status` + unit tests.
5. **Thin, resilient Import CLI (§5):** Implement Phases A–E, auto-read `PRIVACY_*`, region auto-detection, `--attach`/`--verify`/`--cancel`/`--dry-run`/`--cleanup-secret`, `RemediationJson` + unit tests.
6. **Live remote rehearsal (X5, #73):** Replaced by a short run on the busiest days of a real project (owner, 2026-12-16; PoC 6 was removed in #219). Run on 2026-12-16: remote import + live ingest coexistence + `--verify` + a second run; results per §6.9 check in `docs/evidence/posthog-import-rehearsal.md`.
7. **Follow-up PR:** Add `GdprWorkflow` bounded wait when `lease.kind === "import"` (`1m × 30`).

---

## 8. Pre-Implementation Gate: Benchmark & Live Verification

### 8.1 Container Throughput Benchmark (Completed 2026-12-05)

Measured using a standalone esbuild bundle (`854 KB`, 0 externals) of the real `ImportStager` + `@hapsu/ingest/src/adapters/posthog/stored.ts` inside `python:3.12.13-slim-bookworm` + `COPY --from=node:24-bookworm-slim /usr/local/bin/node` against real PoC 6 PostHog `.jsonl.gz` export windows (365d total = 19 GB / 53 windows):

- **`linux/amd64` binary & shared-lib verification:** **PASS** — `/usr/local/bin/node` (`v24.23.0`) is **122 MB**; `ldd` confirms all 6 shared libraries (`libstdc++.so.6`, `libgcc_s.so.1`, `libc.so.6`, `libm.so.6`, `libdl.so.2`, `libpthread.so.0`) are already present in `python:3.12.13-slim-bookworm` (zero extra `apt-get` packages; total image ~650 MB).
- **Throughput, RAM & disk measurements** (native Linux container under Docker CPU/memory limits; allow ~1.5–2× wall-clock margin on Cloudflare x86_64 vCPU + network I/O):

| Real PoC 6 5-day batch | Container tier | Total time (`addFile` + `finalize`) | Throughput (input / accepted) | Peak RSS | Peak `/tmp` spool | Est. peak disk (+128 MB part) |
|---|---|---:|---:|---:|---:|---:|
| **Typical 5d** (`2026-07-02..06`, 341.8 MB / 3 parts / 313k rows → 222k events, 15 chunks) | `standard-1` (`0.5 vCPU`, 4 GiB, 8 GB) | **72.4 s** (`61.3 + 11.1`) | 4,323 / 3,072 /s | 902 MB | 40.6 MB | **168.6 MB** |
| **Typical 5d** (same) | `standard-2` (`1.0 vCPU`, 6 GiB, 12 GB) | **29.5 s** (`26.0 + 3.5`) | 10,591 / 7,526 /s | 1,123 MB | 40.6 MB | **168.6 MB** |
| **Peak 5d** (`2026-11-05..09`, **1,869.1 MB** / 15 parts / 1.22M rows → 886k events, 71 chunks) | `standard-1` (`0.5 vCPU`, 4 GiB, 8 GB) | **489.1 s (8.2 min)** (`398.3 + 90.7`) | 2,488 / 1,811 /s | 1,053 MB | 348.7 MB | **476.7 MB** |
| **Peak 5d** (same) | `standard-2` (`1.0 vCPU`, 6 GiB, 12 GB) | **207.7 s (3.5 min)** (`169.1 + 38.6`) | 5,857 / 4,264 /s | 1,006 MB | 348.7 MB | **476.7 MB** |

- **Locked specifications:**
  1. **`ImportContainer` `instance_type`: `standard-2`** (`1 vCPU`, `6 GiB RAM`, `12 GB disk`). Because Node's V8 main thread and libuv gzip/gunzip worker thread overlap cleanly on 1 full vCPU, `standard-2` is **2.35–2.45× faster** than `standard-1` while costing ~1.6–2× per second — **net cheaper or equal total billable compute**, >2× faster backfill wall-clock, and generous headroom (`12 GB` disk vs ~1.13 GB peak image+spool+part). `JobsContainer` (`basic`) and `GdprContainer` (`standard-1`) remain unchanged.
  2. **`IMPORT_STAGE_POLICY.timeoutMs`: `30 * 60_000` (30 minutes)** — gives a 3–4× safety margin even for a 1.87 GB peak 5-day batch under 2× x86_64 vCPU variance + PostHog download / R2 upload time.
  3. **Default `--batch-days`: `5`** (1 PostHog export of 7 days when `exportLookbackDays <= 1`; peak RSS ~1.0–1.1 GB, peak `/tmp` + active part < 500 MB even on a 1.87 GB peak week). `--batch-days 1` remains available for 5×+ larger projects.

### 8.2 Three Live Checks Before Freezing Implementation
1. **Basin SQL with `HAPSU_CATALOG_TOKEN`:** Confirm `HAPSU_CATALOG_TOKEN` (R2 Admin Read & Write token already stored in `hapsu-jobs`) is accepted by Basin SQL inside the remote `verify` subcommand (already the default `HAPSU_SQL_TOKEN` in `hapsu init`, confirm live in container).
2. **Exact PostHog Personal API Key scopes:** Confirm the exact PostHog scope names required for `file_download_batch_exports` (`batch_export:read`, `batch_export:write`) and HogQL (`query:read`), and confirm the read-only validation probe works without `project:read`.
3. **`wrangler deploy --secrets-file` secret preservation:** Confirm re-running `hapsu init` resume (`deploy.ts:63`) preserves an existing `POSTHOG_API_KEY` secret not listed in `jobs.secrets.json`.

---

## 9. Deferred Hardening (P2 / Post-v0)

- **Fixed epoch-grid batch alignment:** Anchoring batch boundaries to a fixed epoch grid prevents chunk-ID churn across different `--from` alignments.
- **Lookback scaling/capping in remote mode:** Cap or scale `batchDays` with `--export-lookback-days` so large lookbacks (e.g., 30 days) do not multiply PostHog export volume across every 5-day batch.
- **Optional scheduled weekly incremental import (v0.1):** Leverage the saved R2 import profile (`import/profiles/<scope-hash>.json`) so scheduled Workflows instances (which carry no params) can run weekly catch-up automatically during mobile rollout.
