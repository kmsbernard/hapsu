# Checkpoint 1 (2026-11-29)

Midpoint checkpoint document immediately prior to the PoC 3 main run. Summarizes decisions to make, changed decisions, autonomous worker choices, and verification status.

## 1. Decisions to Make at This Checkpoint (Completed 2026-11-29)

1. **PoC 3 main run approval and runner machine assignment**: **Deferred → Prerequisite E2E passed; awaiting main-run approval & machine assignment**. First completed 1 live-account run of Nightly E2E (D4) on the post-review, simplified code (`24b8db3`) (see Section 4 below: `hapsu-e2e-qqlq1r` all stages PASS, 14m 0s, 0 leftovers). Next step is approving the PoC 3 main run and choosing the machine.
   - What to watch in the main run: (1) whether the `events` commit finishes within its retry limit (exhausting it pushes that week's deletion to the next week); (2) whether runtime scales linearly with file count relative to rehearsal (292 files, ~2 min)—30 minutes is our own `COMMIT_POLICY` step cap (exceeding it restarts cleanly without corruption, though approaching it warrants a warning); and (3) total wall-clock time while automatic compaction is paused (~3 h estimated, unmeasured).
2. **Whether to instrument internal commit retries and verify PyIceberg retry behavior before the main run (work-plan §8 #15)**: **Done (`4f0f459`, applied during pre-checkpoint code review)**. Inspecting installed PyIceberg 0.12.0 source confirmed default 1 + 4 internal retries; retries do not rewrite Parquet rows, but perform `table.refresh` and re-read/regenerate affected manifests in proportion to file count. Added `catalog_commit_attempts`, `internal_retries`, `internal_conflicts`, and `catalog_commit_ms` instrumentation to `_FencedCatalog.commit_table` so they appear in reports and Workflow summaries (unit tests passing).
3. **Confirm G1 decision basis**: **Confirmed (2026-11-29)** — G1 will be decided on the **"PoC 3 same-day main run report."** The two time-delayed follow-ups (~26 h post-commit snapshot expiration object disappearance & re-query, and day S+3 rewrite of a Pipelines-written partition) do not block G1 and will be reopened post-G1 if either fails.
4. **Cleanup-job container command dispatch (work-plan §8 #7)**: **Confirmed (2026-11-29)** — **Confirm keeping `exec` after reviewing PoC 3 same-day main run results.**
5. **Revoked/unregistered write-key response code (work-plan §8 #8)**: **Confirmed (2026-11-29)** — **Keep `401`**, finalizing after checking live behavior in the RN SDK fixture recordings (I8).
6. **Segment RN 2.24.x event loss under prolonged quota-exceeded `429` (work-plan §8 #13)**: **Confirmed (2026-11-29)** — **Keep current behavior (`Retry-After` capped at 60 s)**, making the final call after observing live behavior in RN recordings (I8).
7. **Staging instance (`hapsu-staging-…`) cleanup**: **Done (2026-11-29)** — Immediately deleted the older staging instance `hapsu-staging-pgoizn` (`cf teardown` 31.8 s, 0 leftovers, `verificationErrors: []`). Recreate on latest code when needed.
8. **Timing for two human tasks**: **Confirmed (2026-11-29)** — Register **GitHub secrets (`CF_API_TOKEN`, `CF_ACCOUNT_ID`) for Nightly Staging E2E (D4) immediately**, and run **RN SDK fixture recordings (I8) after G1**.

## 2. Decisions Changed Today

- **Pre-Checkpoint-1 full code review, fixes & simplification merged (`5270883`..`24b8db3`)**: Parallel Codex Astra review/fix pass merged all 13 must-fix items, key recommendations (including PyIceberg internal retry instrumentation), and 2 structural simplifications (splitting `gdpr.py` into 5 modules `99c1ea8`, unifying CLI/E2E CF APIs and flattening `runner.ts` `24b8db3`), followed by a live-account Nightly E2E (D4) pass on latest `main` (`hapsu-e2e-qqlq1r`, PASS).
- **PoC 3 schedule restructured**: Changed from a 6-day sequence to a same-day main run + non-blocking follow-ups so G1 can be decided the same day (reflected in brief §6.8, work-plan §8 #14, and runbook — `1c02c79`, `95e3bb3`).
- **Commit/push delegation**: Lead commits and pushes reviewed/tested changes at their discretion and notifies afterward. Instance deletions and cost-incurring runs still require prior confirmation (work-plan §9 notes).
- **Implementation vs. review role split**: Implementation and doc edits handled by implementation workers (Gemini 4 Neon), reviewed and integrated by the lead (Claude) (work-plan §9).
- **Segment RN SDK pinned to 2.24.x**: Recording kit updated to 2.24.2 · Expo SDK 58 · RN 0.88.1 (brief §§6.2, 6.3, 6.8, 8; work-plan §8 #12).
- **Ingest Worker quota documented**: Reflected the Durable Object (DO) byte quota in the brief (§§6.1, 6.2, 6.7, 6.8).
- **`Analytics Read` token**: Current token already succeeds on queries; no separate token issuance needed (work-plan §7).

## 3. Autonomous Worker Choices

- **Observability (D6)**: Defaulted quarantine sample log rate to 0.1 while always logging the first occurrence of each reason.
- **Observability (D6)**: `hapsu cf status` falls back to the deploy token for drop metrics when no analytics token is provided, displaying `"unavailable"` instead of `0` if permissions are missing.
- **RN SDK fixture recording (I8)**: Instruction was to bump the Segment SDK version; the worker also upgraded the recording kit from Expo SDK 53 to 58 (verified Android debug and iOS simulator builds).
- **CLI retry policy**: GET/PUT/DELETE retry up to 4 times within a 30 s budget; POST retries only on pre-connection failure or 429; per-address connect timeout 2 s.
- **Cleanup job**: Because `pyarrow` deletes left directory-marker objects behind, added a direct S3 `HEAD`/`DELETE` deleter and capped parallel manifest reads at 16 threads.
- **Nightly Staging E2E (D4)**: Runs daily at 19:17 UTC, provisioning and tearing down a fresh disposable instance each run, and skips cleanly when secrets are absent.
- **PoC 3 harness**: Uses a fresh lease owner per fault-injection round and releases the lease at the end of each round.

## 4. What Is Confirmed vs. Unconfirmed

| Area | Confirmed | Unconfirmed |
|---|---|---|
| Intermittent CI failures | Root cause was `apps/ingest` test timeouts; passed 7 consecutive times after fix | Long-term recurrence |
| Three cleanup-job fixes | 16 checks passed on disposable stack; rehearsal passed (commit step 660→15 s, workflow 3,385→2,054 s, per-partition 16.6→15.1 s, 0 marker objects, `events` commit 139 s) | 365-day scale runtime (~3 h estimated), root cause of slower `events` commit (overlap with Pipelines commit likely, unconfirmed) |
| PoC 3 harness lease fix | Rehearsal passed all stages with fixed harness; restructured schedule (same-day + follow-ups) integrated (`95e3bb3`) & self-tests passing | Live-account execution of restructured stages |
| Nightly Staging E2E (D4) | Live-account rerun on latest `main` (`24b8db3`) passed (`hapsu-e2e-qqlq1r`, 14m 0s: `cf_init`, `ingest`, `wait_visibility` 95.6 s, `mcp_checks`, `cleanup_ttl`, `cleanup_gdpr`, `cf_teardown` 19 deleted, 0 leftovers, `verificationErrors: []`) | Scheduled GitHub Actions nightly run (after secrets are registered) |
| Observability (D6) | Live-account drop metrics queried successfully (staging 24 h: 150k received, 0 drops) | Rendering when actual drops occur |
| RN SDK fixture recording (I8) prep | Native builds passed; 54 kit self-tests passed | All runtime behavior on real devices/emulators |
| CLI network retries | 12 `cf status` runs with 0 network failures; subsequent rehearsal `cf init` & `cf teardown` passed | Live retry trigger observation; root cause of 1 failure even after config |
| Quota check script (`quota-live.sh`) cleanup fix | Passed 7 fake-process scenarios (worker report) | Live-account execution |
| PoC 2 soak | Appears running in long-run worktree (`Long-run-PoC`) (6 h: 80k received, 0 drops) | Exact start time and progress (not yet checked by lead) |

## 5. Immediate Next Steps After Checkpoint

- **Approve PoC 3 same-day main run & assign machine** → Same-day main run → ~26 h later Follow-up Check A (object disappearance & re-query) → Day S+3 Follow-up Check B (Pipelines partition rewrite) → teardown.
- **Register GitHub secrets (`CF_API_TOKEN`, `CF_ACCOUNT_ID`)** (human) to enable automated Nightly Staging E2E (D4).
- Once PoC 2 and PoC 3 same-day reports land, hold **G1 (Checkpoint 2)**, followed by RN fixture recordings (I8).
- In parallel, investigate Ingest Worker server latency p50 ~370 ms (per-stage `timings_ms` instrumentation already merged, awaiting live measurements).
