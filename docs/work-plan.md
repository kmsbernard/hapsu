# Hapsu v0 Work Plan — Agent Team

> Source document: [hapsu-project-brief.md](./hapsu-project-brief.md) Draft v4.6 (reflecting Day 0 `GO_POC1` and unified v0 `hapsu cf` deployment path)
> Updated: 2026-12-04 (PostHog history import added to v0: tasks X0–X5, brief 6.9; X0 renamed `hapsu-cleanup` to `hapsu-jobs`). The project brief is always the source of truth for requirements; this document covers only **who does what in what order**, **gate decision criteria**, and **current handoff state**. If the two conflict, the brief takes precedence.

---

## 1. Core Planning Principles

1. **Do not serialize PoCs and implementation.** Treat each PoC not as a throwaway prototype, but as **the first verification run of the real implementation**. Passing PoC 4–5 gates **production stream freeze and v0 release**, not implementation.
2. **Calendar time is the critical path.** PoC 2 requires ≥24 hours and PoC 5 requires 1-week billing reconciliation. PoC 3 finishes its main run on the same day as the 365-day data load to unlock G1, separating time-delayed follow-up checks A (~26 hours later) and B (S+3 onward) so they do not block G1.
3. **All stream schemas are disposable before G2.** Because streams cannot be modified after creation, every stream and table created before G2 (production stream freeze) is a temporary `hapsu-<label>-<6chars>` resource; production names may only be created after G2 with human approval.

---

## 2. Milestones and Gates

| Phase | Status | Scope | Exit Criteria | Approval |
|---|---|---|---|---|
| **Day 0 Smoke** | done | Live measurement of 9 Basin platform assumptions | `GO_POC1` (2026-11-28, PASS 7 / WARN 2 / FAIL 0) | — |
| **M0 Foundation** | done | Monorepo, schema single source of truth, CI, provisioning scripts | F1–F5 done | Lead |
| **M1 Parallel Impl + PoC 1–3** | done | Core Ingest, MCP, and Cleanup implementation (done); PoC 1 & 2 (`PASS`), PoC 3 (main run `NO_GO_POC3` on TTL only; Follow-ups A & B `PASS`; scaled rerun waived). **G1 approved with exceptions (2026-12-03)** — see [Checkpoint 2](./checkpoints/2026-12-03-checkpoint-2-g1.md) | PoC 1–3 report verdicts (`poc/N/report.json`) | **G1: Human** — Approved with exceptions (2026-12-03) |
| **M2 Integration + PoC 4–5** | in progress | CLI provisioning/upgrade (done), Remote MCP & cache (done), I8 iOS (done), PoC 4 (done), PoC 5 (in progress) | PoC 4–5 report verdicts (I8 done) | **G2: Human** — Freeze production stream schema & error-response policy |
| **M3 v0 Release** | pending | Guided `cf init` with token, custom-domain and Access steps (D7–D10), PostHog history import and the rename to `hapsu-jobs` (X0–X5, added 2026-12-04), official docs (D5), cleanup image & npm publish, final check | On a fresh account: `cf init` → 4 SDKs ingest → MCP queries → `cf upgrade` → `teardown` passes; import rehearsal (X5) passes the five checks of brief 6.9 | Human |

Status values are `pending`, `in progress`, `done`, `blocked`, and `dropped` (removed from scope by a human decision), used consistently here and in Section 4. The agent starting or finishing a task updates its own row directly; the lead updates milestone rows and `blocked` statuses.

### G1 Gate — Finalize Architecture (Checkpoint 2, Human Approval — Approved with Exceptions 2026-12-03)

> **Final Decision Record:** [docs/checkpoints/2026-12-03-checkpoint-2-g1.md](./checkpoints/2026-12-03-checkpoint-2-g1.md) — **APPROVED WITH EXCEPTIONS (2026-12-03)**.

**Decisions Finalized (2026-12-03)**
1. **Locked in Lean Basin + Weekly TTL/GDPR Job** (all fallback branches rejected). PoC 3's TTL `< 30 s` miss (`39.286 s`, functionally correct) is recorded as a formal brief exception, and unmeasured post-run fixes (`6ec9ddf`, `c6598aa`, `c08ea4e`) are accepted as explicit residual risks with no scaled rerun.
2. **Confirmed keeping `ctx.container.exec()`** for cleanup-job container command dispatch (§8 #7 resolved; ≥15-min survival noted as unproven). Registered post-G1 hardening backlog: restore `setInactivityTimeout` in `apps/cleanup/src/container.ts` `constructor`.
3. **Confirmed keeping the current 365-day cleanup job structure for v0** (1 Workflow step per partition). Partition batching, candidate pruning, and long-commit optimizations are deferred to v1 or revisited if workloads approach the 30-min commit cap.

**Evidence Cues**

| Artifact | Current Status | Pass Cues | Branch / Fail Cues |
|---|---|---|---|
| **PoC 1** (`poc/1/report.json`) | **done (`PASS`)** | 6-month funnel at 600M-row scale: 5.8 s & $0.119 (≤ $0.15); 7d timeline p95 3.65 s (< 10 s); 0% error under 1% duplicates | *(Passed — `Container DuckDB` fallback rejected)* |
| **PoC 2** (`poc/2/report.json`) | **done (`PASS`)** | 24.5 h, 5,122,506 events with **0** lost (102,443 edges, **0** lost); visibility latency p95 **86.9 s** (< 150 s); 7,782 malformed events with **0** ingested & **0** Pipelines drops; 8 zero-loss deploys; duplicate rate **0.018%** (0 platform); CPU p50 median 3.43 ms & 0 Worker errors | *(Passed — `olup/porcupine` reversion rejected. C8 exceptions: 3 runbook §4.4 cases + 1 `oversize_gzip` timeout during runner network outage; C11 `tail.jsonl` 1.37 GB unmeasured)* |
| **PoC 3 Same-Day Main Run** (`poc/3/report.json`) | **main run done: `NO_GO_POC3`** (2026-11-30, PASS 8 / WARN 2 / FAIL 1; PR #5). **FAIL**: TTL `exec` **39.3 s** (36 partitions dropped per table, functionally correct). **WARN ×2**: peak memory **4,083.9 / 4,096 MB (99.7%)** on dense partitions. **PASS**: `snap_changed=True` concurrent commit (151 Pipelines commits inside the 12,561 s prepare window; 2 internal catalog conflicts resolved by retry), `events` commit step **526 s** (1,443 files; 21 min inside the 30-min cap; crossed the 5-min boundary, 15-min not reached), shared device intact, **0** orphans, 731 job steps with **0** retries. **No scaled rerun planned** (human decision 2026-12-03; the 2026-12-02 cost approval is unused): a subsequent small-scale post-fix rehearsal (`2b233d3`, `main 119157c`, `poc/3/rehearsal/report.md`) verified `6ec9ddf`, `c6598aa`, and PR #7 live end-to-end (same-day 8/8 `PASS`), while 365-day scaled memory/timing and Pipelines-file rewrites on the new code remain unmeasured | TTL **< 30 s**; `snap_changed=True` (>150 s prepare window) concurrent commit succeeds; `events` commit step comfortably inside 30-min cap (within retry limit, under 25-min warning line, survives 5-min/15-min idle boundaries); shared-device other user intact; **0** orphan files on commit fault injection; healthy container reuse & peak memory | Only `snap_changed=True` concurrent commit fails due to platform limit → **decide between 2-table (`landing`/`curated`) split vs. deferring GDPR to v1** (keep TTL)<br>`exec` idle termination/loss or commit approaching 30 min → **consider moving that step to R2 reports or batching partitions** |

> PoC 3 **Follow-up Check A** (~26 h post-commit: physical R2 disappearance of old files after `1d` snapshot expiration + re-query) and **Follow-up Check B** (S+3+: rewriting a partition written directly by Pipelines) do not block G1; if either fails, reopen the item post-G1. **Both `PASS` on 2026-12-02** for the first main run (measured on the pre-`c6598aa` rewrite code).

### G2 Gate — Freeze Production Stream Schema & Error-Response Policy (Human Approval)

**Decisions Required**
1. **Final freeze of production stream schemas** (`events` 30 columns + `__ingest_ts`, `identity_edges` 9 columns — keep/adjust the 7 promoted columns; freeze the 3 web columns `page_host`, `page_path`, `referrer_host` after confirming value rules via real browser recordings of `posthog-js` and `analytics.js`)
2. **Final freeze of error-response policy**: keep `401` for revoked/unregistered write keys (§8 #8); prolonged `429 quota_exceeded` (`Retry-After ≤ 60 s`) policy (§8 #13)
3. **Finalize realistic monthly cost table, default DO spend cap (100 GB/day · 12 GB/hr ≈ ~$6/day worst case), and production resource naming policy**

**Evidence Cues**

| Artifact | Current Status | Verification / Pass Cues |
|---|---|---|
| **PoC 4** (`poc/4/report.json`) | **done (`PASS`)** (2026-12-01, incl. live `cf upgrade` regression) | • `hapsu cf init` **71.22 s** (< 300 s) + 5 prerequisite steps recorded + `teardown` 31.23 s · **0** leftovers · **0** remaining custom domains<br>• Bearer Remote MCP 6 tools, `get_schema` SQL examples **19/19**, and `result.metrics` verified<br>• Static guards (`__ingest_ts`, read-only, `user_id` warning, `LIMIT`) + `EXPLAIN` pre-blocking verified<br>• **Custom-domain** warm cache hit Worker lookup (`cache.lookup_ms`) **p50 4 ms · p95 34 ms** (< 50 ms vs. 2,165 ms miss; KR→SEA client RTT p50 299 ms · p95 788 ms recorded for reference; `verdict === "PASS"`)<br>• **Live `hapsu cf upgrade` regression PASS** (`hapsu-upg-7yd6ks`, 2026-12-01): `--dry-run`, full 3-Worker upgrade, and `--only mcp` preserved both custom domains (`200` `/healthz`, `200` `/v1/batch`, `401`/`200` MCP), kept `workers.dev` disabled (`404`) and `previews_enabled: false` on all 3 Workers including `ingest`, and tore down with 0 leftovers & 0 remaining domains *(note: initial `cf init` leaves `ingest` `previews_enabled: true` because `apps/ingest/wrangler.jsonc` omits `"preview_urls": false`)* |
| **I8 RN Error Retries** (`poc/5/rn-recorder/results/`) | **done** (Android 13/13 · iOS required 12/12) | • `400`/`401`: Both SDKs discard after 1 attempt on Android & iOS (iOS `0/3`; optional iOS `segment-401-long` not run — supports keeping `401`)<br>• `413`: Segment discards after 1 attempt (iOS `0/8`); PostHog splits `8→4→2→1` and delivers after recovery (iOS `6/8`)<br>• `429`/`503`/`429+Retry-After: 10`: Segment survives restart and delivers on recovery (iOS `3/3`, `~60 s`/`~30 s`, 0 duplicates); PostHog ignores `Retry-After` and discards after 4 attempts spaced ~3 s apart per event (iOS `0/3`) (evidence for §8 #13)<br>• Disconnect: Both SDKs survive restart and deliver on recovery (iOS `3/3`, distinct from HTTP 503) |
| **PoC 5** (`poc/5/report.json`) | in progress (includes **1-week bill reconciliation**) | • Verified per-status retry matrix across all 4 live SDKs<br>• **Eligible-row fill rates for the 7 promoted columns per SDK** (direct basis for schema freeze)<br>• No Geo on Python server events · bytes/event, batch sizes, auxiliary calls + **1-week actual CF invoice reconciliation** (basis for cost table)<br>• Leaked-key attack simulation proves **DO byte quota caps runaway billing within configured budget** |
| **PoC 3 Follow-up Checks A & B** | **done (`PASS`, 2026-12-02)** on the first main run: A — all 1,601 removed files gone from R2 at commit + 38.4 h, 0 target rows, 0 row-count drift; B — Pipelines-origin day-S partition rewritten (2,230 → 2,210 rows, exact). **Not repeated** (no rerun planned, human decision 2026-12-03): the `c6598aa` rewrite reader/writer has therefore not rewritten Pipelines-written files on a live account | • Physical disappearance of old R2 objects after `1d` snapshot expiration & re-query showing 0 target rows and unchanged valid rows (basis for "~3-day physical deletion" promise)<br>• Successful delete-rewrite on a Pipelines-written partition at S+3+ |

---

## 3. Repository Layout (Confirmed)

```text
packages/schema          Single source of truth for stream schemas (JSON) → generates TS types, Zod validators, get_schema docs
packages/core            Pure normalization logic (time decision table, event_id, hygiene rules, limits) — no Workers API deps
apps/ingest              hapsu-ingest Worker (Hono, adapters, pre-validation, WriteKeyQuota DO, Pipelines send)
apps/mcp                 hapsu-mcp Worker (McpHandler, ToolRegistry, BasinSqlClient, SQL guard, cache)
apps/jobs                hapsu-jobs (Cron + Workflows Worker, PyIceberg container image; import load step from X2)
packages/cli             npx hapsu (cf init / upgrade / status / teardown / queue-delete-user / tool call; import posthog from X3)
fixtures/                Recorded SDK fixtures (by sdk/version/scenario)
poc/                     PoC 1–5 harnesses, synthetic data generator, reports
e2e/                     Nightly staging E2E (ephemeral init → ingest → MCP query → TTL & GDPR → teardown)
docs/                    Project brief, work plan, runbooks, Day 0 smoke results, checkpoint records
```

The public interfaces of `packages/schema` and `packages/core` are the only contracts across tracks. Changes to either are merged only by the lead.

---

## 4. Task Breakdown

### M0 Foundation

| ID | Status | Task | Deliverables | Prereqs |
|---|---|---|---|---|
| F1 | done | pnpm workspace, TypeScript, lint, vitest (`@cloudflare/vitest-plugin`) scaffold, 3 empty Workers | Repo layout, `pnpm check` passing | — |
| F2 | done | Schema single source of truth (`packages/schema/tables/*.json`) → TS types, Zod validators, Pipelines schemas, docs | `packages/schema`, parity tests | F1 |
| F3 | done | `AGENTS.md`: working rules, directory ownership, definition of done | `AGENTS.md` | F1 |
| F4 | done | PR CI: typecheck, lint, unit, contract tests | `.github/workflows/ci.yml` | F1 |
| F5 | done | Staging provisioning script: prefix guard & guaranteed teardown | `poc/lib/provision` | F2 |

### M1 — Ingest Track (I)

| ID | Status | Task | Brief | Prereqs | Notes |
|---|---|---|---|---|---|
| I1 | done | Time decision table (`occurred_at`·`time_basis`, invariants), `event_id` (`h1:`/`r1:`, >128-char hash) | 6.3 | F2 | Locked by table-driven tests |
| I2 | done | Field & string hygiene: ID stringification/quarantine rules, UTF-8 replacement, enum normalization, JSON object wrapping, placeholder ID list | 6.2 Common 1 & 4 | F2 | |
| I3 | done | Segment adapter: `/v1/b`, `/v1/batch`, settings response, Basic/body `writeKey`, row-by-row mapping table | 6.2, 6.3 | I1, I2 | |
| I4 | done | PostHog adapter: `/batch/`, `/capture/`, static auxiliary responses, `$snapshot` drop, allowlisted `$` → `context`, `offset` & `$ignore_sent_at` | 6.2, 6.3 | I1, I2 | |
| I5 | done | Send layer: stream schema pre-validation, 5 MB chunking, per-event quarantine counters, `identity_edges` emission/drop filter/isolate LRU | 6.2 Common 3, 6.3 | F2 | |
| I6 | done | HTTP shell: routing, streaming gzip decompression & 5 MB cap, DO byte quota (`WriteKeyQuota`), Rate Limiting, error-response policy, `/healthz`, client-only Geo, body-key log scrubbing | 6.2 Common 1, 2, 5 | I3, I4, I5 | Write-key mapping in `INGEST_WRITE_KEYS` Secret |
| I7 | done | Live Python SDK contract tests (`segment-analytics-python` 2.4.0, `posthog` 7.91.4) and fixture recordings | 6.2 Common 6 | I6 | |
| I8 | done (Android 13/13 · iOS required 12/12) | Live error-retry measurements for both RN SDKs; 84 recorded CI fixtures preserved | 6.2 Common 6, PoC 5 | I6 | [Full summary](../poc/5/rn-recorder/results/README.md) · [iOS 7 error results](../poc/5/rn-recorder/results/ios-retry-20261129/README.md): 123 requests, wait/restart/recovery verified. Optional iOS long 401 not run. G2 policy freeze separate |

### M1 — Query Track (M)

| ID | Status | Task | Brief | Prereqs | Notes |
|---|---|---|---|---|---|
| M1 | done | `BasinSqlClient`: REST calls, `EXPLAIN FORMAT JSON` byte extraction, `result.metrics` pass-through, 30 s timeout | 6.4, 6.5 | F1 | Swappable engine interface |
| M2 | done | Static SQL guard: mandatory `__ingest_ts` range on `events`, standalone `user_id`/`anonymous_id` warning, read-only enforcement, `LIMIT` default 500 / max 10,000 | 6.4 | F1 | Includes adversarial bypass tests |
| M3 | done | `ToolRegistry` + 6 tools, `get_schema` guide (pruning, dedup, merge CTE, JSON getters, tombstones) | 6.5 | M1, M2, F2 | |
| M4 | done | `McpHandler`: Streamable HTTP, Bearer auth (optional Access JWT) | 6.5 | M3 | OAuth out of v0 scope |
| M5 | done | Workers Cache API metadata cache (5–15 min per tool) | 6.4 | M3 | Custom-domain latency verified in PoC 4 |
| M6 | done | Golden tests: lock expected outputs of all 6 tools against P1 synthetic data | 6.5 | M3, P1 | |

### M1 — Cleanup Track (C)

| ID | Status | Task | Brief | Prereqs | Notes |
|---|---|---|---|---|---|
| C1 | done | PyIceberg container image + TTL: metadata drop of closed partitions >365d (`events`, `identity_edges`) | 6.4 | F5 | |
| C2 | done | GDPR batch: deletion predicate (incl. PostHog `user_id IS NULL`), shared-device tombstones, CoW two-phase commit, orphan cleanup, compaction OFF/ON, internal retry instrumentation | 6.4 | C1 | Includes compaction restoration on failure |
| C3 | done | Cron (weekly Sunday 18:37 UTC) → Workflows (TTL→GDPR) → Containers (`exec`) orchestration with per-partition step resume | 6.4 | C1 | |
| C4 | done | R2 deletion queue file format + `hapsu queue-delete-user` | 6.6 | C2 | |

### PoC Track (P) — Testing the Real Implementation

| ID | Status | Task | Prereqs | Calendar Time | Notes |
|---|---|---|---|---|---|
| P1 | done | Synthetic data generator (200 event types, 30–50 keys, 1M users, 1% duplicates, realistic `identify` ratio) | F2 | — | |
| P2 | done | **PoC 1**: Load 100M–300M rows, run 5 measurement suites, write report (`poc/1/report.md`) | P1, F5 | done | Verdict `PASS` (see empirical takeaways below) |
| P3 | done | **PoC 2**: 24-hour soak + fault injection + live traffic across deploys (`poc/2/report.md`) | I5, I6 | done (24.5 h) | Runbook verdict `PASS` (see summary below). Instance `hapsu-soak-dd53ef` torn down |
| P4 | done (`NO_GO_POC3`; rerun waived & G1 approved with exceptions 2026-12-03) | **PoC 3**: 365-day same-day main run (TTL + GDPR `snap_changed=True`, 365-day user, shared device, commit fault injection) + Follow-up A (~26 h later) & B (S+3+) | C1, C2, P1 | Same day (G1) + follow-ups (non-blocking) | First `scaled` run (PR #5, instance `hapsu-p4-ej3p8o`, torn down 2026-12-02 with 0 leftovers): **PASS 8 / WARN 2 / FAIL 1**, Follow-ups A & B `PASS`. Only FAIL is TTL 39.3 s (≥ 30 s); both WARNs are the 99.7% memory peak. Fixes merged but unmeasured at scale (`6ec9ddf`, `c6598aa`; harness `b40f957`). Instrumentation for a rerun was added (PR #7) and rerun was waived; **G1 approved with documented exceptions on 2026-12-03** ([Checkpoint 2](./checkpoints/2026-12-03-checkpoint-2-g1.md)). **Post-fix rehearsal (2026-12-03, `main` `119157c`, `poc/3/rehearsal/report.md`)**: first live run of `6ec9ddf`, `c6598aa` and the PR #7 instrumentation — PASS 8 / WARN 1 / PENDING 2 / FAIL 0 (the WARN and PENDINGs are what a same-day rehearsal cannot reach: snapshot expiration, Follow-up B); small scale only, so memory and timing at 365-day scale and rewriting Pipelines-written files with the new code remain unmeasured |
| P5 | done (`PASS`) | **PoC 4**: `cf init` → `teardown` timing, Bearer MCP, guardrails & cache verification (`poc/4/report.md`) | D1, M4, M5 | done | Live run `PASS` on 2026-12-01 (`init` 71.22 s, visibility 87.17 s, custom-domain `cache.lookup_ms` p50 4 ms · p95 34 ms vs. 2,165 ms miss, `teardown` 31.23 s · 0 leftovers · 0 remaining custom domains; offline `selftest.mjs` 24/24 PASS) + live `cf upgrade` regression `PASS` (`hapsu-upg-7yd6ks`: custom domains & `workers.dev`/`previews_enabled` disablement preserved across all 3 Workers, 0 leftovers) |
| P6 | in progress | **PoC 5**: Live 4-SDK traffic, retries, promoted-column fill rates, leaked-key DO quota attack, 1-week bill reconciliation | I7, I8 | **1 week** (bill reconciliation) | Prereqs (`I7`, `I8`) done; PoC 5 execution underway (2026-12-03). Basis for §6.8 cost table & stream schema freeze at G2 |

Every PoC follows the contract: single command, guaranteed teardown on exit, `report.md` + machine-readable `report.json` (per-criterion measurements and verdict code, no secrets or account IDs).

**Basin SQL Facts Confirmed by PoC 1 (2026-11-29, `poc/1/report.md`, `PASS`)**:
- Budget rejections return **`HTTP 422`, code `40015`** ("scan budget exceeded"), not HTTP `400`.
- Basin SQL **re-scans CTEs on every reference** (two-scan $0.119 vs. 3-reference CTE $0.356).
- `EXPLAIN` estimates report full post-pruning file sizes (2.3x–1,228x actual scans), and scans inside scalar subqueries in the `SELECT` list estimate as 0 bytes.
- Naively summing monthly unique-user splits is wrong (step 1 +43%, step 3 −30%).

**PoC 2 Live Summary (2026-11-30, `poc/2/report.md`, Runbook Verdict `PASS`)**:
- 24.5 hours at 50 events/s steady + 25 bursts at 1,000 events/s (run ID `p2de6zu6`, code including DO byte quota): 5,122,506 acknowledged events with **0** lost; 102,443 edges with **0** lost; visibility latency p50 56.8 s, p95 **86.9 s** (worst hour 141.8 s); 7,782 malformed events with **0** ingested (3,125 valid batch siblings, 0 lost); Pipelines GraphQL `userErrors`/`decodeErrors` **0**; 8 deploys with **0** lost; **0** Worker errors across 221,917 requests (CPU p50 median 3.43 ms, p99 21.27 ms); duplicate rate **0.018%** (all 927 from runner-disconnect retries, 0 platform duplicates). Estimated spend ~$0.12–0.15.
- Exceptions & unmeasured: Automated harness verdict `FIX_AND_RERUN_POC2` was caused solely by C8 (3 runbook §4.4 exceptions: `byte_rate_limit`, `ip_rate_limit`, `send_failure`, plus 1 `oversize_gzip` connection timeout during the runner's second network outage), accepted as non-Worker defects. C11 went unmeasured because `tail.jsonl` (1.37 GB) exceeded Node's `readFileSync` string-length limit (rehearsal matched 19/19; indirectly confirmed by C6 & C7). Confirm whether `send()` rejects on a deleted stream (`send_failure`) in a one-off check if needed.

### M2–M3 — Deploy DX Track (D)

| ID | Status | Task | Brief | Prereqs | Notes |
|---|---|---|---|---|---|
| D1 | done | `npx hapsu cf init` / `upgrade` / `status` / `teardown`, npm `package` DeploySource (`build:package`/`prepack`) | 6.6 | F5, I6, M4 | `cf upgrade` preserves remote `workers_dev` and compares both live streams against the chosen repo/package schema before deploy, blocking on mismatch or fetch failure (incl. `--dry-run`, `--only`, `--skip-verify`). Verified against anonymized live read-only schema fixtures on 2026-11-30 and live `cf upgrade` regression PASS on 2026-12-01 (`hapsu-upg-7yd6ks`: custom domains, secrets, and `workers.dev`/`previews_enabled` disablement preserved). Remaining: post-G2 production naming policy |
| D2 | done | `hapsu tool call` (reusing `ToolRegistry`) | 6.5 | M3 | |
| D3 | dropped (human decision 2026-12-04) | ~~Edge-hardening Terraform example (`examples/terraform-edge/`: custom domain & Access, PR CI `terraform validate`)~~ | 6.6 | — | Not built. Replaced by the guided `cf init` tasks D7–D10. Until D9 and D10 exist, the manual procedure in `docs/guides/operations.md` applies. Full-stack TF revisited in v1 (§8 #14) |
| D4 | done | Nightly staging E2E (`e2e/`, `.github/workflows/nightly-e2e.yml`) | 6.6 | D1, C3 | Live run on latest `main` PASSED (14 min, 0 leftovers). GitHub secrets configured; scheduled runs `success` on 2026-11-30, 12-01 and 12-02 UTC (see Section 9 for what they do not cover) |
| D5 | in progress (drafts written, finalize post-G2) | Official docs: 4-SDK setup, install/upgrade/CI guide (`cf upgrade --source package`/`cf status`), edge-hardening procedure (domain → Access → `ACCESS_AUD` → disable `workers.dev`), manual credential rotation (TF token issuance documented only with `tfstate` warning), GDPR, token scopes (`Account Analytics Read`), IP/PII policy, cost & spend-cap formulas, agent SQL guide | 6.7 | G2 | Pre-release drafts written for 6 guides in `docs/guides/` + `README.md`. `TODO(G1)` markers resolved (2026-12-03); remaining `TODO(G2)`/`TODO(M3)` items to be finalized post-G2 |
| D6 | done | Observability: quarantine sample logs (`ingest.quarantine_sample`, 0.1), `cf status` Pipelines GraphQL drop metrics | 6.7, 8-7 | I5 | Verified live with current token |
| D7 | done | **Guided `cf init`**: run in a terminal without the needed flags, it shows the preflight result, then asks for label, project and quotas with defaults; every question keeps its flag, and a non-terminal or `--json` run behaves exactly as today. The command name stays `hapsu cf init` (human decision 2026-12-04) | 6.6 | D1 | Not gated on G2. Human direction 2026-12-04: the experience of a self-host installer (guided questions, does what it can itself, walks the operator through what it cannot); put every part that improves developer experience into v0. Implemented with `@clack/prompts` (`1.9.0`) + non-raw-mode rail spinner behind an injectable `WizardUi` adapter (`ui.ts`, `init-args.ts`, `init-wizard.ts`), shared mutable `Redactor`, `plan`/`apply`/`render` split in `init.ts`, interactive multi-account picker, preflight-first ordering, partial-flag skipping, quota presets with worst-case cost hints, and unified `nonInteractive` agent parity (`--yes`/`--json`/`CI`/`HAPSU_NON_INTERACTIVE`/non-TTY stdin or stderr). Cross-reviewed (`Approve`, Claude Fable) |
| D8 | pending | **Browser-guided token creation in `cf init`**: when a token is missing, open (or print) a Cloudflare dashboard token-creation link with the permissions pre-selected, read the pasted token without echo, and verify it before anything is created. Tokens from environment variables keep working | 6.6 | D7 | Relaxes "tokens are read only from the environment" (allowed, human decision 2026-12-04); update `packages/cli/src/cf/context.ts` and getting-started §2 with it. Cloudflare documents template links for user and account tokens (`permissionGroupKeys`); short keys exist for Workers Scripts, R2, Account Analytics, DNS, Access and Zero Trust but none are documented for Pipelines, R2 Data Catalog, Containers or Basin SQL, which need permission group IDs on an account-token link. **To verify live before building**: the IDs for the permissions `cf init` needs, and that a token made this way works as the data token (S3 credentials, catalog writes) and the SQL token |
| D9 | pending | **Custom domain step**: after the deploy verifies, optionally ask for hostnames for ingest and mcp, attach them as Worker Custom Domains (Cloudflare creates the DNS record and certificate), verify them, then turn off `workers.dev` and print the new URLs. Also reachable on an existing instance by re-running `cf init --name <instance>`; `cf status` shows the domains and `cf teardown` removes them | 6.6 | D7 | Replaces the manual Steps 1 and 3 in `docs/guides/operations.md`. Cloudflare: a Custom Domain needs an active zone and no existing CNAME on the hostname. **To verify live**: which zone-level permissions the attach needs (the API page lists only Workers Scripts Write) and what happens with an existing A/AAAA record |
| D10 | pending | **Cloudflare Access step**: optionally create a self-hosted Access application for the mcp hostname with an allow policy and a service-token policy, and set `ACCESS_AUD` on the MCP Worker | 6.6 | D9 | Replaces manual Step 2. Needs Zero Trust already enabled on the account and a token with Access: Apps and Policies Write. **To verify live**: the AUD field in the create response and the error when Zero Trust is not set up. Cloudflare also offers Worker-level Access (covers every hostname of the Worker, no WebSocket support); choose between it and a hostname application when building |

### M3 — Import Track (X): PostHog History Import

Added 2026-12-04 (human decision; brief 6.9). The track crosses the Ingest, Cleanup and CLI paths, so each task names the paths it may write and the lead merges. Human decisions on the same day: only the last 365 days need to be imported; RevenueCat and other integrations that send to PostHog are not redirected, and the goal is to bring over what PostHog already holds.

| ID | Status | Task | Brief | Prereqs | Notes |
|---|---|---|---|---|---|
| X0 | done | **Rename `hapsu-cleanup` to `hapsu-jobs`** (human decision 2026-12-04). Names only, no behavior change, in its own PR. See "X0 rename plan" below | 6.4, 6.9 | — | Crosses every track; the lead merges. Completed 2026-12-04 (`pnpm check`, container `pytest` 194, `poc3 selftest`, `poc4 selftest` 24/24, `provision` 12, `build:package` PASS; cross-reviewed `Approve`, Claude Fable). Live `cf init`→Workflows→`teardown` covered by nightly E2E after merge |
| X1 | in progress | **Stored-event normalization**: turn one stored PostHog event (`uuid`, `event`, `distinct_id`, `timestamp`, receive time if present, `properties`) into an `events` row and its edge through the live PostHog adapter's code, with the import row rules (time against PostHog's receive time with quarantine when neither timestamp is valid, `__ingest_ts = received_at` on both tables, geo from `$geoip_*`, PostHog's server-added keys dropped). Row-by-row tests for every line of the 6.9 rule table | 6.9, 6.3 | — | Writes `apps/ingest/src/adapters/posthog/` (and `packages/core` only through the lead). Must not change what the live routes produce: the recorded-fixture tests stay byte-identical. Core time/`__ingest_ts` rules confirmed 2026-12-04. Implemented against PostHog's ingestion source & cross-reviewed (`Approve`, Claude Fable); stays `in progress` until one real export file is cross-checked (X5 / when PostHog API key is supplied) |
| X2 | done | **Load step in `hapsu-jobs`**: add a dedicated `ImportContainer` class (`standard-1`, same PyIceberg image; decided 2026-12-04) and `ImportWorkflow`; read normalized chunk objects from the bucket's `import/` prefix, write Parquet with the tables' field IDs, fast-append to closed day partitions (`cutoff_day <= day <= eligible_through(now)`, i.e. UTC day ended ≥ 48 h ago) of `events` and `identity_edges`; scoped deterministic chunk IDs recorded in both snapshot summaries (`hapsu.jobs.import-chunks`) and durable R2 ledgers (`import-ledger/<table>/<day>.json`) so re-runs skip committed chunks even after 1-day snapshot expiration; takes the shared lease (`kind="import"`) and fences every commit RPC; one Workflow step per day partition | 6.9, 6.4 | X0, X1 (row format) | Writes `apps/jobs/` (+ CLI `naming.ts`/`source.ts` wiring). Completed 2026-12-04 (`pnpm check`, container `pytest` 211 passed, `@hapsu/jobs` 159 passed; cross-reviewed `Approve`, Claude Fable; follow-ups 1–3 & nits fixed). Measure per-day manifest scan overhead during X5 |
| X3 | done | **`hapsu import posthog`**: export client (file download export, windows of at most 7 days, resumable, PostHog key from the environment only), `--from-files`, normalization, compressed spool-and-sort chunk upload, start and follow the load Workflow (`--load-staged` / `--attach`), `--verify` count comparison, contiguous watermark so repeat runs import only what is new, refusal of days outside `[today(UTC) - retention_days, eligible_through(now)]` | 6.9, 6.6 | X1, X2 | Writes `packages/cli/`. Completed 2026-12-04 (`pnpm check`, CLI 373 passed including TS→Python PyIceberg parity & `U+2028`/`U+2029` / external merge-sort tests, `hapsu build` PASS; cross-reviewed `Approve`, Claude Fable). Default `--export-lookback-days` to be finalized with X5 real-project data |
| X4 | done | **Migration guide**: cutover sequence (import → switch `host` → repeat while old versions send to PostHog → final import), why not to send to both, what is not migrated, deletion in PostHog before deletion in Hapsu; replace the "Migrating from PostHog Cloud" notes in `docs/guides/sdks.md` | 6.9 | X3 | Writes `docs/guides/` (`migrating-from-posthog.md`, updated `sdks.md`, GDPR runbook cross-link, guide nav bars, `README.md`, plus CLI help/ID visibility polish). Completed 2026-12-04 (cross-reviewed `Approve`, Claude Fable; 95 links verified, 0 broken). Tracked follow-up before X5: clean up staged `import/<run-id>/` chunks when `ImportWorkflow` finishes `noop` |
| X5 | in progress | **Import rehearsal** (brief 6.9 gate): the last 365 days of a real PostHog project into a temporary instance that also receives live traffic; `poc/6/report.md` + `report.json` with the five checks | 6.9, 8-8 | X3 | Harness `poc/6/` (`poc6.mjs`, `checks.mjs`, `sample.mjs`, `report.mjs`, offline `selftest` 16/16) + `ImportWorkflow` `noop` staging cleanup (`--keep-lease-on-noop` → `finalize`) + `R2Store.list()` built, verified (`pnpm check`, container `pytest` 212 passed), and cross-reviewed (`Approve`, Claude Fable; S1–S4 pre-live fixes applied). Awaiting human `POSTHOG_API_KEY` & live run approval (est. cost < $0.50). Will also close X1's real-export check & record RN 3.x/4.x + Python 7.x normalization and `created_at - timestamp` lag distribution. Open X2 lead question: whether `import_load` / `cf init` should handle fresh instances that have no `identity_edges` table yet |

**X0 rename plan** (completed 2026-12-04). `hapsu-cleanup` / `hapsu_cleanup` appeared 285 times in about 120 tracked files, mostly `apps/cleanup` (47 files) and `packages/cli` (26).

| What | From | To |
|---|---|---|
| Worker, and the CLI's app name (`APPS` in `packages/cli/src/cf/naming.ts`, `--only`) | `hapsu-cleanup`, `<instance>-cleanup`, `cleanup` | `hapsu-jobs`, `<instance>-jobs`, `jobs` |
| Workflows | `hapsu-cleanup-ttl`, `hapsu-cleanup-gdpr` | `hapsu-jobs-ttl`, `hapsu-jobs-gdpr` |
| Directory and packages | `apps/cleanup`, `@hapsu/cleanup`, Python `hapsu_cleanup`, console script `hapsu-cleanup` | `apps/jobs`, `@hapsu/jobs`, `hapsu_jobs`, `hapsu-jobs` |
| Container class and binding | `CleanupContainer`, `CLEANUP_CONTAINER` (`GdprContainer` keeps its name; X2 adds a separate `ImportContainer`, decided 2026-12-04) | `JobsContainer`, `JOBS_CONTAINER` |
| Image | `HAPSU_CLEANUP_IMAGE`, manifest key `cleanupImage`, `docker.io/hapsu/hapsu-cleanup` | the `jobs` equivalents |
| Log event keys | `cleanup.workflow.*`, `cleanup.step.*`, `cleanup.gdpr.*`, `cleanup.container.*` | `jobs.*` |
| Names stored in an instance | R2 prefix `hapsu-cleanup/gdpr/` (queue, lease, index, batches); snapshot summary keys `hapsu.cleanup.job`, `hapsu.cleanup.gdpr-batch`, `hapsu.cleanup.ttl-cutoff-day` | `hapsu-jobs/gdpr/`, `hapsu.jobs.*` |
| Docs | brief (all sections), `AGENTS.md` directory table, the six guides, runbooks, `README.md`, `e2e/README.md` | new name |

- **Leave alone**: the ordinary word "cleanup" (orphan cleanup, `commit_cleanup`, `fail_on_cleanup`, test names, PoC 4's `cleanup.measured.*` report keys, the verdict code `GO_LEAN_BASIN_CLEANUP`); PoC reports and checkpoint records, which are history; the track letter C in task IDs.
- **No legacy `-cleanup` compatibility branch (human decision 2026-12-04)**: nothing is released yet and every pre-G2 instance (including PoC 5's `hapsu-p6-q1upzm`) is ignored for X0. Do a clean rename with no old-name fallback in `cf upgrade`, `cf status`, `cf teardown`, or `provision.py`. (Any pre-rename instance still in the account can be torn down from a pre-X0 checkout if needed.)
- **Also touched**: `.github/workflows` (3 files: CI paths, nightly E2E, the release job that names the image), `e2e/`, `poc/3` and `poc/4` harnesses and `poc/lib/provision`, `uv.lock` and `pnpm-lock.yaml` (regenerated, not edited).
- **Done when**: `pnpm check`, the container `pytest`, `poc/3/poc3 selftest`, `poc/4/test/selftest.mjs` and the `provision` tests pass; a search for `hapsu-cleanup`, `hapsu_cleanup`, `CleanupContainer` and `CLEANUP_` finds only the history files; one live `cf init` → both Workflows complete → `cf teardown` with 0 leftovers (the nightly E2E after merge counts).

---

## 5. Execution Order

```text
M0   F1 → F2 → F3 · F4 · F5 (done)
      │
M1   ├─ Impl    I1–I8 · M1–M6 · C1–C4 (done)
      └─ PoC     P1 · P2 (PoC 1 PASS) · P3 (PoC 2 PASS) · P4 (PoC 3 NO_GO on TTL; rerun waived)
      ══ G1: PoC 1–3 Verdict (Human — Approved w/ Exceptions 2026-12-03) ══
M2   D1 · D2 · D4 · D6 (done) ─→ P5 (PoC 4 PASS)    I7 · I8 (done) ─→ P6 (PoC 5, in progress, 1 wk)
      ══ G2: Production Stream Schema & Error-Response Freeze (Human) ══
M3   D7 → D8 · D9 → D10 (guided cf init; may start before G2) · D5 (docs) · cleanup image/npm publish ─→ Fresh-account final release check
     X0 (rename to hapsu-jobs) · X1 ─→ X2 → X3 → X4 · X5 (PostHog history import; not gated on G2, changes no stream schema)
```

---

## 6. Agent Team Operating Conventions

- **Roles**: Lead (task assignment, merging `packages/schema` & `packages/core`, review/integration, gate synthesis) / Implementation workers (execute task IDs in isolated child worktrees, report uncommitted) / cross-model review preserved.
- **Definition of Done**: `pnpm check` passes, tests covering each brief rule, record deviations or unspecified decisions, update task status in `docs/work-plan.md`.
- **Cloudflare Account Safety Rules**: Only create/delete temporary resources under `hapsu-<taskID>-<6chars>`. Production names (`events`, `identity_edges`) require post-G2 human approval. Inject tokens strictly via environment variables; never leave them in repos, logs, or reports; never give R2 Admin tokens to the Ingest track. Cost-incurring runs and instance deletions require prior human approval.

---

## 7. Human Action Items (Remaining)

| Timing | Action |
|---|---|
| G2 | Approve freeze of 7 promoted columns, production stream schemas, error-response policy (`401`, `429` 60 s), and cost table |
| M3 | Approve publishing `hapsu-jobs` container image, npm `hapsu` package, and v0 release |
| X1 / X5 | Provide a PostHog personal API key (environment variable only) for one sample export file (X1) and the rehearsal (X5); approve the rehearsal run on the Cloudflare account, and exclude its usage from PoC 5's bill reconciliation if the two overlap |

---

## 8. Open Decisions (Remaining)

Resolved decisions already reflected in code and the brief are omitted (v0 Bearer-only, `INGEST_WRITE_KEYS` Secret, quarantine counters + sample logs, shared-device first-owner tombstone, weekly Sunday 18:37 UTC TTL→GDPR schedule, `WriteKeyQuota` DO output byte quota, Segment RN bump to `2.24.x` + 84 recorded CI fixtures, PoC 3 same-day main run + Follow-up A/B split, PyIceberg internal retry instrumentation `4f0f459`, and **G1 Decision #7**: keeping `ctx.container.exec()` for cleanup container dispatch + keeping v0 1-step-per-partition cleanup structure — see [Checkpoint 2](./checkpoints/2026-12-03-checkpoint-2-g1.md)).

| # | Topic | Gate | Current Stance & Verification Points |
|---|---|---|---|
| 8 | Revoked / unregistered write-key response code (keep `401`?) | **G2** | **Confirmed at Checkpoint 1 · Empirical evidence complete**: Keep `401` (Android 13/13 & iOS required 12/12 recordings confirmed both Segment RN `2.24.2` and PostHog RN `4.87.3` discard 400 and 401 after 1 attempt; Android observed 0 retries across 608 s long 401; optional iOS `segment-401-long` not run). **Awaiting final human freeze at G2** (older Segment ≤2.22.x keeps retrying) |
| 13 | Prolonged quota-exceeded (`429 quota_exceeded`) policy | **G2** | **Confirmed at Checkpoint 1 · Empirical evidence complete**: Keep current behavior (`Retry-After` capped at 60 s). On both Android and iOS, Segment RN `2.24.2` survives restarts on 429 (~60 s) and 429+`Retry-After: 10` (~30 s) and delivers on recovery with 0 duplicates (up to 100 attempts / 12 h before discard per SDK source); PostHog RN `4.87.3` ignores `Retry-After` and discards after 4 attempts spaced ~3 s apart per event (iOS 429+`Retry-After` total of 8 attempts was 4 attempts each on two separate batches caused by prior 413 batch shrinking; unlike HTTP 429/503, network disconnects survived restart and delivered on both SDKs). **Awaiting final G2 choice** (document current behavior / extend `Retry-After` / drop overflow with 200) |
| 14 | Full-stack Terraform revisit in v1 | **v1** | **Confirmed (2026-11-29, cross-reviewed & human-approved)**: Because Cloudflare Provider `v5.29.0` lacks a Containers Application resource and `cloudflare_r2_data_catalog.maintenance_config` is read-only, v0 uses `hapsu cf` exclusively (reflected in brief §§4, 5, 6.6). The edge-hardening TF example first planned alongside it was dropped on 2026-12-04 (human decision) in favor of guided `cf init` steps (D7–D10). **Re-evaluation triggers**: (1) Provider adds a Container Application resource (or `worker_version.containers` image/`instance_type`/`max_instances`) **AND** (2) `cloudflare_r2_data_catalog.maintenance_config` supports writes/`Update()` (bonus: write-only/ephemeral secrets), **OR** (3) accumulated external requests blocked by mandatory TF policies (e.g., 3 distinct organizations). Track Provider changelogs in the release checklist |

---

## 9. Current Status and Handoff (as of 2026-12-03)

Keep only essential state here so a new session can pick up by reading this section alone. Procedures for long-running PoCs (PoC 2 & 3) live in [poc-runbook.md](./poc-runbook.md).

**Codebase State (`main`, latest integration `bef5982`)**
- Recent integrations: pre-Checkpoint-1 code review & simplification (`5270883`..`c9f269a`), PR #1 (`1a54225`, 84 real recordings: Android 13/13 & iOS 5/12), 3 parallel merges (`5b2ce30` wiring 84 recordings into CI & updating `responses.ts`, `52bf94a` CLI `cf upgrade` & npm `package` DeploySource, `832d45b` PoC 4 harness & offline 17/17), `c7e4dfd` (container `exec` external precedent review), `e35324a` (D5 5 official guide drafts & README), `e26ba3b` (v0 edge-hardening TF scope & `cf upgrade` `workers.dev` preservation), PR #2 (`1cd33a1`, I8 iOS 7 error measurements complete & `responses.ts` comments updated), PR #3 (`87160bf`, 30-column schema, web SDKs, privacy env vars), PR #4 (`34b3b45`, scheduled GDPR ID fix & PoC 3 harness recovery), `25a6acd`..`c32eaf7` (CLI schema compatibility guard, parallel cleanup TTL, PoC 4 custom-domain wait, docs/README overhaul), PR #6 (`c6b2a7c`, PoC 2 24.5-hour soak report `PASS`), PoC 3 post-run fixes (`6ec9ddf` parallel TTL manifest reads & Avro cache, `c6598aa` streaming GDPR Parquet rewrite, `b40f957` harness SQL-timeout & truncated-step handling), `aefc7d6`/`2679966` (PoC 4 live `PASS` & `cf upgrade` regression `PASS`), PR #5 (`f338a0a`, PoC 3 first scaled run report `NO_GO_POC3`), PR #7 (`bef5982`, GDPR commit phase split & TTL per-table timings in the PoC 3 report).
- Integrated verification passing (Node `v24.15.0`): `pnpm check` 60 files / 2,192 tests PASS + `poc/4/test/selftest.mjs` 17/17 + `poc/5/rn-recorder/selftest/selftest.ts` 54/54 + cleanup `pytest` 173 + `poc/3/poc3 selftest` 83 + `provision` `pytest` 12.
- PoC 3 rehearsal baseline (`poc/3/rehearsal/report.md`, 75 days / 295 files): `events` commit 139 s (`head_moved_during_commit: true`, 0 conflicts), `identity_edges` commit 15 s, per-partition rewrite 15.1 s (~3 h simple extrapolation for 365 days), peak memory 234 MB, container reuse 148/148, 0 orphans/markers.
- PoC 3 post-fix rehearsal (`poc/3/rehearsal/report.md`, 2026-12-03, `main` `119157c`, 292 `events` files; replaces the report behind the baseline above, which stays in git history): 512 target rows + 2 edges deleted with 0 left in rewritten partitions, shared-device rows unchanged, 0 orphans after fault injection, GDPR Workflow 1,411.5 s, 153 job steps with 0 retries, container reuse 152/152, peak memory 199.1 MB, `snap_changed=True` with 19 Pipelines commits inside a 1,275.7 s prepare window. **Two findings from the new instrumentation (rehearsal scale only)**: (1) `events` commit 47.3 s, of which **43.6 s (92%) is `data_file_ms`** — one serial Parquet footer read per replacement file, ~149 ms/file — confirming the hypothesis from PR #7 for the scaled run's undecomposed 516.7 s; (2) TTL `exec` 14.9 s for 3 partitions per table, and inside the `events` table's 11.8 s the **commit phase is 10.1 s while the plan phase that `6ec9ddf` parallelized is 1.0 s**, so whether that fix alone brings the scaled 39.3 s under 30 s is not established.
- PoC 3 scaled baseline (`poc/3/report.md`, first main run on checkout `34b3b45` + cleanup `c08ea4e`, 363 partitions / 1,443 files / 14.5 GB rewritten): TTL `exec` 39.3 s (**FAIL**), `events` commit 516.7 s inside the job (catalog RPCs ~2.9 s of that; the rest is **not decomposed**), `identity_edges` commit 23.4 s, rewrite `exec` 57.3 s per dense partition / 17.7 s per light partition, peak memory 4,083.9 MB (**WARN**), GDPR Workflow 13,403.8 s including a 2,464.8 s manual pause, load 7,141.6 s. The ~187.9 GB / 6.96 h figure for full 100M/month density is an extrapolation, not a measurement.

**Remaining Account Resources (Do Not Delete Casually)**
- **PoC 1 stack** `hapsu-p2-wejnc9` (`poc/1/STACK`): Bucket & tables retained (100M rows, ~18 GB). Do not purge-drop `events_x6` because it shares `events` data files.
- **PoC 5 live instance** `hapsu-p6-q1upzm`: running and receiving traffic (seen in the account on 2026-12-03; owned by the PoC 5 run). Do not modify or delete.
- PoC 3 first main-run instance (`hapsu-p4-ej3p8o`): torn down 2026-12-02 (independent `provision.py list` check: 0 leftovers).
- PoC 3 post-fix rehearsal instance (`hapsu-p4-d5jw20`): created and torn down on 2026-12-03, **01:56–02:50 UTC** (`provision.py list` afterwards: 0 leftovers). It ran on the same account while PoC 5 was live, so **exclude this window's `hapsu-p4-d5jw20` usage** (three Workers, Pipelines, R2, and about 24 minutes of `standard-1` container time for the GDPR Workflow) when reconciling PoC 5's 1-week bill.
- PoC 2 soak instance (`hapsu-soak-dd53ef`) and temporary/staging instances: cleaned up (`provision.py list` confirmed empty). Check command: `uv run --script poc/lib/provision/provision.py list`

**Next Steps (In Order)**
1. ~~**G1 (Checkpoint 2) verdict**~~ **done (`APPROVED WITH EXCEPTIONS`, 2026-12-03)** — recorded in [docs/checkpoints/2026-12-03-checkpoint-2-g1.md](./checkpoints/2026-12-03-checkpoint-2-g1.md): Lean Basin + Weekly TTL/GDPR locked in (PoC 3 TTL `39.29 s` recorded as brief exception; post-run fixes `6ec9ddf`, `c6598aa`, `c08ea4e` accepted with documented live-unverified risks), `ctx.container.exec()` confirmed (≥15-min unproven; `setInactivityTimeout` hardening queued), v0 1-step-per-partition cleanup structure kept.
2. **Post-G1 engineering & operational batch (can run in parallel with PoC 5)**:
   - ~~**PoC 4 (`P5`) live run**~~ **done (`PASS`, 2026-12-01)** (`poc/4/report.md`)
   - ~~**One live `hapsu cf upgrade` check**~~ **done (`PASS`, 2026-12-01)** (`hapsu-upg-7yd6ks`: custom domains & `workers.dev`/`previews_enabled` disablement preserved across all 3 Workers)
   - ~~**Cleanup DO hardening (G1 Decision 2)**: Restore `setInactivityTimeout` inside `apps/cleanup/src/container.ts` `constructor` (for DO restarts)~~ **done (2026-12-03, unit-tested; not yet run on a live instance)** — follows the constructor pattern in Cloudflare's container API reference (set again inside `blockConcurrencyWhile` when the container is already running); a failure there is logged as `cleanup.container.inactivity_timeout_failed` rather than thrown, since `runJob()` sets the timeout again
   - **(Deferred — human decision 2026-12-03) Parallelize the Parquet footer reads in the GDPR commit** (`parquet_file_to_data_file` loop in `apps/jobs/container/src/hapsu_jobs/gdpr_iceberg.py`): the post-fix rehearsal attributes 92% of the `events` commit to it. Not promoted into v0; it stays deferred under G1 Decision 3 and is revisited only if real workloads approach the 30-minute commit cap.
   - **(Kept as is — human decision 2026-12-03) TTL `< 30 s` brief exception**: the exception stays open and no TTL work is scheduled. For whoever revisits it: the rehearsal shows the TTL job's time is mostly in its commit phase, not the plan phase `6ec9ddf` parallelized, and no scaled measurement exists.
   - ~~**Ingest preview URLs**: Add `"preview_urls": false` to `apps/ingest/wrangler.jsonc` so initial `cf init` disables preview URLs consistently across all 3 Workers~~ **done (2026-12-04, config and CLI tests; not yet deployed to a live instance)** — existing instances pick it up on their next `cf upgrade`
   - ~~**Investigate Ingest Worker server latency p50 ~370 ms** (`timings_ms` instrumentation already merged)~~ **cause found (2026-12-04): the time is the awaited Pipelines `send()`. Accepted as is (human decision 2026-12-04); no change to the ingest path.** Measured read-only from the PoC 5 instance's Workers Logs (`hapsu-p6-q1upzm-ingest`, 2026-12-01 16:35 → 12-03 16:35 UTC, ~24,000 sampled `200` request lines at 1-in-10 sampling, almost all served from one location):
     - Every stage before the sends (rate limits, body, parse, key, normalize, validate) is **0 ms at p99**; the quota object call is 57 ms p50 on the ~6% of requests that make one. CPU was 3 ms p50 in the PoC 2 rehearsal tail.
     - `events_send`: **p50 681 ms**, p01 268 ms, p90 868 ms, p99 1,153 ms. It does not depend on batch size (p50 684 / 687 / 676 ms for 2–5 / 6–15 / 16+ events, 5 KB to 22 KB).
     - `edges_send`, on the 37% of requests that send edges: **p50 811 ms**, and it runs after the events send, so those requests take **p50 1,453 ms** against 668 ms without edges. Overall request p50 806 ms, p90 1,697 ms, p99 2,357 ms.
     - The same shape appears in the 2026-11-29 PoC 2 rehearsal tail (one send 516 ms, two sends 953 ms) and the quota check's 368 ms, so the level differs by instance and day but the cause does not.
     - Not established: why `send()` takes this long. Cloudflare's docs say only that the promise "resolves when records are confirmed as ingested" and give no latency or location. No client-side impact was observed (PoC 2: 0 abandoned requests); SDK request timeouts were not checked against the p99.
     - Options considered: (a) accept it — Workers bill CPU, not wall time — **chosen**; (b) send events and edges concurrently, which would cut the two-send case to roughly one send but drops the current rule that edges are skipped when the events send fails (`apps/ingest/src/pipeline/send.ts`); (c) answer before `send()` resolves, which gives up "acknowledged means ingested", the PoC 2 zero-loss guarantee, and is not what Cloudflare's example does.
   - ~~**Verify first scheduled GitHub Actions Nightly E2E (D4) run** (19:17 UTC)~~ **done: three scheduled runs, all `success`** (2026-11-30, 12-01, 12-02 UTC). The latest (run `46917319091`, `main` `119157c`, started 2026-12-02 15:39 UTC) reported `PASS` on all 7 stages in 293 s: `cf init` 90.3 s, 6/6 events and 2/2 edges visible after 86.5 s, 7 MCP checks, TTL and GDPR Workflows `complete`, teardown 29.2 s with 0 leftovers. Two things to know:
     - **It does not run the TTL drop or the GDPR rewrite.** By design the data is minutes old, so TTL reports `noop` on both tables and GDPR finalizes with `units=0` (both partitions deferred). The nightly therefore checks that both Workflows and the container start and finish, not `6ec9ddf`'s drop path or `c6598aa`'s streaming rewrite; Checkpoint 2 (Section 4 and Section 6) cited it as covering both and was corrected on 2026-12-04.
     - **The schedule does not fire at 19:17 UTC.** The three runs started at 01:24, 08:59 and 15:39 UTC, 6 to 20 hours after the cron time and later each day. No run has yet covered `15a5291` (inactivity timeout) or `3cfb59a` (ingest `preview_urls`).
   - **(Optional) One-off PoC 2 `send_failure` check** (confirm `send()` on a deleted stream throws and returns 503) & `release.yml` dry-run rehearsal
3. **PoC 5 (`P6`, in progress) → G2 freeze**: Complete live PoC 5 run (4-SDK fill rates, attack simulation, 1-week bill reconciliation) → evaluate Section 2 G2 cues and freeze production stream schemas, error-response policy (`401`, `429` 60 s), cost table, and production naming policy.
4. **M3 v0 Release**: guided `cf init` D7–D10 (not gated on G2, can start now), D5 (external self-hoster docs — remaining `TODO(G2)`/`TODO(M3)`), post-G2 production naming policy, publish cleanup container image & npm `hapsu` package, final fresh-account verification.
5. **PostHog history import X0–X5** (added 2026-12-04, brief 6.9; not gated on G2): X0 (`hapsu-jobs` rename) **done**, X1 (stored-event normalization) **implemented & cross-reviewed** (`in progress` pending real export row check in X5), X2 (`hapsu-jobs` load step & `ImportWorkflow`) **done**, X3 (`hapsu import posthog` CLI) **done**, X4 (migration guide) **done**; X5 (rehearsal) next. Decisions locked on 2026-12-04: X0 is a clean rename with no legacy `-cleanup` compatibility branch (PoC 5's instance ignored); X2 adds a separate `ImportContainer` (`standard-1`) class in `hapsu-jobs` (X0 keeps `GdprContainer` as is); brief 6.9's core rules are confirmed (`received_at = created_at ?? timestamp` with quarantine if neither is valid, `__ingest_ts = received_at` on both tables, closed partitions only via `cutoff_day <= day <= eligible_through(now)` where UTC day ended ≥ 48 h ago, durable chunk ledger surviving 1-day snapshot expiry). Known before X1/X5: loading backdated rows into Pipelines-created tables with PyIceberg is already proven by PoC 1 and PoC 3; the columns of PostHog's file download export are **not** yet read from a real file (PostHog's query table has `timestamp` and `created_at`; whether the export carries a receive time is unconfirmed).

**Operational & Working Notes**
- **Commit/push vs. approval**: After review and tests pass, the lead commits and pushes at their discretion and notifies afterward (user instruction, 2026-11-29). Deleting Cloudflare instances and running cost-incurring executions still require prior approval.
- **Avoid concurrent deploys**: Do not run multiple instance deployments concurrently to avoid account collisions and this machine's Node IPv6 `fetch failed` issue (CLI now retries with a 2 s per-address timeout).
- **Environment**: Node 24 (`.nvmrc`, currently `v24.15.0`; shell default is Node 20, so use `nvm use` or `$HOME/.nvm/versions/node/v24.*/bin`). Load tokens from root `.env` and never print them.
- **Tool caveats**: Calling the Cloudflare API via Python `urllib` hits bot blocking (403/1010)—use `curl` or Node `fetch`. `gh run view --log` truncates lines over 64 KiB—fetch raw logs via `gh api repos/<owner>/<repo>/actions/jobs/<id>/logs`.
