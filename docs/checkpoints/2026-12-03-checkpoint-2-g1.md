# Checkpoint 2 — G1 Gate Decision Record (2026-12-03)

Gate G1 (Architecture Finalization) decision record based on PoC 1–3 evidence. Summarizes the three formal gate decisions, accepted brief/runbook exceptions, unverified post-run fixes and residual risks, post-G1 hardening backlog, and handoff into M2/G2.

- **Gate Verdict:** **`APPROVED WITH EXCEPTIONS`** (Human approval: 2026-12-03)
- **Locked Architecture:** **Lean Basin + Weekly TTL/GDPR Job** (`hapsu-ingest` → Cloudflare Pipelines 2 sets → R2 Iceberg → Basin SQL via `hapsu-mcp`, plus weekly `hapsu-cleanup` Workflows + Containers)
- **Fallback Branches:** All rejected for v0 (`Container DuckDB` query engine, `olup/porcupine` ingest reversion, v3 `landing`/`curated` two-table split, and deferring GDPR to v1)
- **PoC 3 Scaled Rerun:** **Waived** (human decision 2026-12-03; the 2026-12-02 cost approval remains unused). A lightweight post-fix **`rehearsal` run** (`2b233d3`, `hapsu-p4-d5jw20`, `main 119157c`, torn down with 0 leftovers) subsequently verified `6ec9ddf`, `c6598aa`, and PR #7 telemetry end-to-end on a live account at small scale (`PASS 8 / WARN 1 / PENDING 2`, where WARN/PENDING are same-day-unreachable Follow-ups A & B).

---

## 1. Formal G1 Decisions (Completed 2026-12-03)

1. **Architecture & Fallback Branch (Lock in Lean Basin + Weekly TTL/GDPR):** **Approved with documented exceptions.**
   - No fallback-branch cue fired across PoC 1–3.
   - PoC 1 (`PASS`) confirmed Basin SQL meets performance, accuracy, and cost criteria at 600M rows (with the two-scan funnel shape standardized).
   - PoC 2 (`PASS` per runbook §4.4) confirmed 0 lost events and 0 lost edges over 24.5 hours across 5.12M events and 8 zero-loss deploys.
   - PoC 3's concurrent commit (`snap_changed=True`, 151 Pipelines commits inside a 12,561.5 s prepare window), 365-day deletion (incl. PostHog `user_id IS NULL`), shared-device protection, fault-injection orphan cleanup, compaction restoration, and both Follow-ups A and B all passed.
   - PoC 3's single failure — TTL `exec` duration `39.286 s` vs. the brief's `< 30 s` same-day criterion — is formally recorded as a **brief exception** (see Section 3), not treated as a clean pass. The post-fix `rehearsal` run (`2b233d3`) live-verified `6ec9ddf`, `c6598aa`, and PR #7 end-to-end at small scale; the remaining unmeasured scale/Cron/Pipelines-file gaps are accepted as explicit residual risks (see Section 4).

2. **Cleanup-Job Container Command Dispatch (`work-plan.md` §8 #7 — Keep `exec`?):** **Confirmed: keep `ctx.container.exec()`.**
   - In PoC 3's scaled main run, 731 job steps completed with **0 retries**, container reuse on `726/727` observed steps (`3` unobserved due to pre-`c6598aa` output truncation), and longest step `commit events` finishing in `526.0 s` wall (`516.7 s` internal) — crossing the 5-minute (`INACTIVITY_TIMEOUT_MS`) boundary without idle termination.
   - External precedent review (`c7e4dfd`) confirmed `ctx.container.exec()` aligns with Sandbox SDK 1.0, avoids HTTP proxy `SIGTERM`/`inflightRequests` bugs, and avoids ~730 cold starts from per-step `start()`/`monitor()`.
   - **Caveat:** Survival of a ≥15-minute `exec` remains unproven (not reachable at 1,443 files).
   - **Post-G1 hardening backlog registered:** Restore `setInactivityTimeout` inside `apps/cleanup/src/container.ts` `constructor` (so Durable Object restarts preserve the configured idle timeout). Switching `stderr` from `process.output()` to a streaming tail remains an optional future hardening item if log sizes approach the 128 MB DO limit.

3. **365-Day Cleanup Job Structure (Keep 1 Workflow Step per Partition?):** **Confirmed: keep current structure for v0.**
   - Measured commit time scaled from `131 s` (292 files, rehearsal) to `516.7 s` internal / `526.0 s` wall (1,443 files, scaled main run), leaving ~21 minutes of headroom under the 30-minute `COMMIT_POLICY` cap.
   - Compaction-off duration reached `13,292 s` upper bound (~3.7 h including `2,464.8 s` manual pause; ~3.0 h active wall) on the mixed `scaled` profile, extrapolating to `~6.96 h` at full 100M events/month density across all 365 days.
   - Structural optimizations (partition batching, candidate-file pruning, or isolating long commit steps to R2 reports) are deferred to v1 or revisited if real workloads approach the 30-minute commit cap or unacceptable compaction-pause durations.

---

## 2. PoC 1–3 Evidence Summary

| PoC | Source Report | Verdict | Key Measurements |
|---|---|---|---|
| **PoC 1** (Basin SQL) | [poc/1/report.md](../../poc/1/report.md) | **`PASS`** | 600M-row 6-month merged funnel (two-scan): `5.809 s`, `47.51 GB` = `$0.119` (≤ `$0.15`), `0%` error under 1% duplicates; 7d timeline p95 `3.65 s` (< `10 s`); 30d timeline p95 `6.16 s` (< `30 s`); `QUALIFY` revenue dedup `0%` error; concurrent 3/5 queries max `4.10 s` / `3.04 s` |
| **PoC 2** (24h Ingest Soak) | [poc/2/report.md](../../poc/2/report.md) | **`PASS`** *(runbook §4.4; harness raw `FIX_AND_RERUN_POC2` on C8 only)* | 24.5 h, `5,122,506` acked events / **0** lost, `102,443` expected edges / **0** lost; visibility latency p95 `86.9 s` (< `150 s`, worst hour `141.8 s`); `7,782` malformed / **0** ingested & **0** Pipelines drops; `8` deploys / **0** lost; duplicate rate `0.018%` (`0` platform); CPU p50 median `3.43 ms` & **0** Worker errors |
| **PoC 3** (Weekly TTL/GDPR — scaled + post-fix rehearsal) | [poc/3/report.md](../../poc/3/report.md)<br>[rehearsal/report.md](../../poc/3/rehearsal/report.md) | **Scaled:** `NO_GO_POC3` *(PASS 8 / WARN 2 / FAIL 1 on TTL only; Follow-ups A & B `PASS`)*<br>**Post-fix rehearsal (`2b233d3`):** `PASS_PENDING_FOLLOWUP` *(same-day 8/8 `PASS`, non-gating)* | **Scaled (`34b3b45` + `c08ea4e`):** `snap_changed=True` concurrent commit (`151` Pipelines commits in `12,561.5 s`, 2 internal conflicts resolved by retry, `events` commit `516.7 s` / wall `526.0 s`, `identity_edges` `23.4 s` / wall `32.8 s`); 365d user delete (`2,551` rows incl. `1,745` PostHog `user_id IS NULL`) → **0** remaining; shared device intact (`60/60`, `93/93`, 1 tombstone); fault injection **0** orphans; compaction OFF → ON; Follow-up A `PASS` (`1,601` removed files gone from R2 at `38.4 h`, 0 drift); Follow-up B `PASS` (Pipelines compacted day-S `2,230 → 2,210` exact; 2 `WorkflowInternalError` steps recovered in 1 retry). **FAIL:** TTL `exec` `39.286 s` (≥ `30 s`, functionally dropped 36 partitions/table). **WARN ×2:** Peak RSS `4,083.9 / 4,096 MiB` (`99.7%`).<br>**Post-fix rehearsal (`119157c`, 75 sparse days / 292 `events` files):** TTL `exec` `14.87 s` (concurrent tables `11.84 s` & `5.24 s`, Avro cache hits `3`/`2`); streaming GDPR `0` target left (`544` incl. `362` `user_id IS NULL`), `75/75` days exact, `0` orphans on fault injection, `152/152` container reuse, `0` retries, peak RSS `199.1 MiB`, `workflow` `1,411.5 s`; `events` commit `47.3 s` (`data_file_ms` `43.6 s` = `92.3%`, wall `54.3 s`, `exec_s` `54.0 s` preserved). |

---

## 3. Explicitly Accepted Exceptions (Not Treated as Clean Passes)

1. **PoC 3 TTL `< 30 s` brief criterion (`brief` §6.8):**
   - Measured `39.286 s` container `exec` (`36.680 s` job internal, `41.248 s` step wall incl. cold start) on checkout `34b3b45` before the TTL optimization (`6ec9ddf`).
   - Functionally correct: metadata-only drop removed 36 expired partitions from both `events` (`8,794,751` rows) and `identity_edges` (`227,107` rows) with exit 0, 0 retries, and 0 partitions older than the cutoff remaining.
   - Accepted as a formal brief exception because TTL runs once per week asynchronously with zero correctness impact, and the parallel/cached optimization (`6ec9ddf`) is merged.
2. **PoC 2 C8 & C11 exceptions (`poc-runbook.md` §4.4):**
   - Automated harness verdict `FIX_AND_RERUN_POC2` came solely from C8: `byte_rate_limit` and `ip_rate_limit` (known Workers Rate Limiting overshoot behavior), `send_failure` (not executed), and 1 of 7 `oversize_gzip` injections timing out (`10.1 s`) during the runner machine's network outage (the other 6 returned the expected `413 body_too_large`).
   - C11 (Worker log counter reconciliation) was unmeasured in the main run because `tail.jsonl` grew to `1.37 GB` and exceeded Node's `readFileSync` limit (rehearsal matched 19/19; quarantine behavior independently confirmed by C6 & C7).
3. **PoC 1 funnel SQL shape requirement:**
   - The `≤ $0.15` cost threshold at 600M rows holds only for the **two-scan** funnel shape (`$0.119`, `47.51 GB`). The 3-reference CTE shape (`$0.356`) exceeds the cap because Basin SQL re-scans CTEs on every reference. All funnel guidance (`get_schema`, SQL guide, future `funnel` tool, golden tests) standardizes on the two-scan shape.

---

## 4. Post-Fix Verification & Residual Risks Accepted at G1

The post-fix `rehearsal` run (`2b233d3`, `main 119157c`, `hapsu-p4-d5jw20`) closed the "never run live" gap for `6ec9ddf`, `c6598aa`, and PR #7 telemetry on sparse data (`75` days / `292` `events` files). Because the 365-day `scaled` rerun was waived, the following scale and operational regimes still enter M2/v0 without live-scale measurements:

| Item | Evidence Available | What Remains Unverified Live | Risk / Mitigation |
|---|---|---|---|
| **`6ec9ddf`** — TTL parallel manifest reads (`8` workers), 64 MiB Avro read cache, concurrent table drops | Unit tests + **live rehearsal (`2b233d3`)**: `14.87 s` `exec` (`12.20 s` internal: `events` `11.84 s`, `identity_edges` `5.24 s` running concurrently; Avro cache hits `3`/`2`, `3` expired days/table). **Key finding:** inside `events`' `11.84 s`, `commit_ms` took **`10.12 s`** while `plan_ms` (which `6ec9ddf` parallelized) took only **`1.03 s`** | Live TTL duration at **365-day scale** (`36` expired partitions, full manifest count) — whether `6ec9ddf` alone brings scaled `39.3 s` under `30 s` is not established | Falls back sequentially if a secondary catalog handshake fails; Nightly E2E (`D4`) runs the TTL Workflow daily but only to a `noop`: its data is minutes old, so no partition is dropped and the drop path of `6ec9ddf` is not exercised there *(corrected 2026-12-04; this cell first said the nightly exercises TTL at small scale)*. The `< 30 s` exception is kept as is with no TTL work scheduled (human decision 2026-12-03); if it is ever revisited, target the TTL **commit** phase first |
| **`c6598aa`** — Streaming GDPR Parquet rewrite (`iter_batches`, 2-pass filter, row-group buffering, telemetry-first step result) | Unit tests (`195/195`) + local 800K-row 31-col benchmark (`1,867.6 → 381.1 MiB`, `4.9×`) + **live rehearsal (`2b233d3`)**: `75` days / `292` files, `0` target left (`544` incl. `362` `user_id IS NULL`), `75/75` kept exact, `0` orphans across 3 fault rounds, peak RSS `199.1 MiB`, `commit events` telemetry (`exec_s: 54.0`) preserved | Live **dense-file (`128 MB`) memory peak** at 100M/mo scale and rewriting **Pipelines-authored files** on the new reader/writer (rehearsal ran on loader files; Follow-up B was measured pre-`c6598aa`) | Monitor the first real multi-partition production run: it is the only live check of this code on Pipelines-written files. Nightly E2E (`D4`) does not reach the rewrite: its data is minutes old, both partitions are deferred, and GDPR finalizes with `units=0` *(corrected 2026-12-04; this cell first said the nightly runs the new code end-to-end every night)* |
| **`c08ea4e`** — Cron-safe deterministic GDPR child Workflow IDs | Unit tests + live manual execution (`wrangler workflows trigger`) | Live Sunday Cron pass through `TtlWorkflow`'s `start gdpr` step | Deterministic alphanumeric-plus-hyphen hash matches Cloudflare Workflow ID rules |
| **PR #7 (`bef5982`)** — GDPR commit phase split & TTL per-table timing telemetry | **Live rehearsal (`2b233d3`) confirmed the commit-time hypothesis**: in `events` commit (`47.3 s`, `292` files), `data_file_ms` took **`43.6 s` (`92.3%`, ~149 ms/file)** — one serial Parquet footer read per replacement file (`parquet_file_to_data_file` loop) — vs. `stage` `0.02 s`, `producer_commit` `1.53 s`, `transaction_commit` `2.11 s` | Exact phase breakdown at `1,443`-file scale (expected to remain `data_file_ms`-dominated) | Concrete optimization candidate (`parquet_file_to_data_file` parallelization in `gdpr_iceberg.py`) — not promoted into v0 (human decision 2026-12-03); stays deferred to v1 under G1 Decision 3 |
| **`exec` ≥ 15-minute survival** (§8 #7) | `526.0 s` wall (`commit events`, scaled) survived 5-minute idle boundary with 0 retries; rehearsal `152/152` container reuse | Survival past 15 minutes (unreached at 1,443 files) | Post-G1 hardening restores `setInactivityTimeout` in DO `constructor`; Workflows retries cleanly if a commit step fails |
| **Full 100M/mo density compaction-off window** | Measured `~3.7 h` upper bound incl. `41 min` pause on `scaled` profile (`14.5 GB` rewritten) | Full-density `~187.9 GB` / `~6.96 h` is a linear extrapolation from 11 dense days | Compaction auto-restores in `finalize` and self-heals on next `plan`; optimize in v1 if needed |

---

## 5. Confirmed vs. Unconfirmed After G1

| Area | Confirmed | Unconfirmed / Deferred |
|---|---|---|
| Basin SQL at 600M rows (PoC 1) | Two-scan funnel `$0.119` / `5.81 s`, 7d/30d timelines, `0%` dedup error, JSON getters, concurrent queries | Real production query mix & monthly scan volume (tracked post-launch) |
| Pipelines 2-set ingest & freshness (PoC 2) | 24.5 h soak, `5.12M` events & `102k` edges with `0` lost, p95 visibility `86.9 s`, `0` drops, `8` zero-loss deploys | `send()` error behavior on a deleted stream (`send_failure` optional one-off check); live server latency p50 ~370 ms root cause |
| Weekly TTL & GDPR semantics (PoC 3) | Scaled: concurrent `snap_changed=True` commit, PostHog `user_id IS NULL` erasure, shared-device tombstones, 0 orphans on fault injection, compaction OFF/ON, Follow-up A (`1,601` R2 files gone after `1d` expiry, 0 drift), Follow-up B (Pipelines compacted day-S rewrite). Post-fix rehearsal (`2b233d3`): live end-to-end pass of `6ec9ddf`, `c6598aa`, and PR #7 (`data_file_ms` confirmed at `92.3%` of `events` commit) | Live **365-day scaled** TTL timing (`6ec9ddf`), dense-day peak RSS & Pipelines-file rewrite on `c6598aa`, live Cron path for `c08ea4e`, and ≥15-min `exec` survival |
| CLI & MCP integration (PoC 4, M2) | `cf init` `71.22 s`, `teardown` `31.23 s` (0 leftovers), custom-domain warm cache lookup p50 `4 ms` / p95 `34 ms`, `cf upgrade` domain & `workers.dev` preservation | Missing `"preview_urls": false` in `apps/ingest/wrangler.jsonc` on initial `cf init` |
| Live SDKs, schema & billing (M2 / G2) | Android 13/13 & iOS 12/12 RN retry recordings (`I8`) | **PoC 5 (`P6`) in progress**: 4-SDK live fill rates, leaked-key DO quota attack, 1-week CF invoice reconciliation |

---

## 6. Post-G1 Backlog & Immediate Next Steps

1. **Active M2 critical path — PoC 5 (`P6`) → G2 Gate:**
   - Complete PoC 5 live run (`hapsu-p6-q1upzm`) and 1-week billing reconciliation (`poc/5/report.md`, `poc/5/report.json`), excluding the overlapping post-fix rehearsal window (`hapsu-p4-d5jw20`, `2026-12-03 01:56–02:50 UTC`).
   - Hold **G2 Gate** to freeze production stream schemas (`events` 30 cols + `__ingest_ts`, `identity_edges` 9 cols), error-response policy (`401` §8 #8, `429` `Retry-After ≤ 60 s` §8 #13), monthly cost table, default DO spend cap, and production resource naming policy.
2. **Post-G1 engineering & operational items (can proceed in parallel with PoC 5):**
   - Restore `setInactivityTimeout` in `apps/cleanup/src/container.ts` `constructor` (G1 Decision 2 hardening).
   - Add `"preview_urls": false` to `apps/ingest/wrangler.jsonc` so initial `cf init` disables preview URLs on all three Workers consistently.
   - Investigate Ingest Worker server latency p50 ~370 ms (`timings_ms` instrumentation already merged).
   - Verify first scheduled GitHub Actions Nightly E2E (`D4`, 19:17 UTC) passes on `main`. *(Corrected 2026-12-04: three scheduled runs passed by 2026-12-02, but the nightly does not exercise `6ec9ddf`'s drop path or `c6598aa`'s rewrite, as this item first said; see Section 4.)*
   - *(Optional)* One-off PoC 2 `send_failure` check and `gh workflow run release.yml` dry-run rehearsal.
3. **M3 v0 Release (after G2):**
   - Complete `D3` (`examples/terraform-edge/`), finalize `D5` docs (`TODO(G2)` / `TODO(M3)`), update production naming policy and `packages/cli/package.json`, complete one-time GitHub/Docker Hub/npm OIDC setup, publish `hapsu-cleanup` + `hapsu`, and run the fresh-account end-to-end release check.
