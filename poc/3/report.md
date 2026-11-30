# Hapsu PoC 3 Report — Weekly TTL/GDPR Cleanup Job

> **Execution Halted: BLOCKED_PRODUCT_DEFECT (2026-11-30 04:00 KST Check)**
> The scheduled TTL drop step succeeded, but launching the child GDPR workflow failed on all 6 attempts because the generated child ID was invalid. Missing `Z` on the local query timestamp was fixed and verified, while the product defect was preserved untouched and execution was **not resumed**. Per-criterion `PENDING` does not imply success or healthy progress. The `r3` batch is open/aborted, compaction is enabled on both tables, and the lease is released. No teardown will run before Follow-ups A & B. Full errors, verification, and constraints are recorded in the `check_at_0400_product_blocker` run history entry below.

- **Verdict**: **`PENDING`** — Run the remaining stages of the same-day main run (`setup` & `run`) to decide G1
- **G1 Gate Verdict**: **`PENDING`** — Same-day main run incomplete — decide G1 after `setup`/`run` complete
- **Run history**: {"at": "2026-11-29T14:36:24+00:00", "source_commit": "c9f269a", "kind": "harness_only_recovery", "prior_failure": {"status": "STOPPED", "phase": "setup/fault_injection", "source_commit": "c9f269a79691cda0f4769ae0c5e66db48dff546d", "error_code": "commit_unknown", "error_response": {"job": "gdpr", "action": "plan", "ok": false, "error": "CommitStateUnknownException: events commit unresolved; replacement files and compaction quarantined", "error_code": "commit_unknown", "started_at": "2026-11-29T13:25:45.271+00:00", "finished_at": "2026-11-29T13:25:52.734+00:00"}, "stopped_at_utc": "2026-11-29T13:26:22+00:00", "instance_preserved": true, "bulk_history_load_started": false, "main_run_started": false, "automatic_continuation_stopped": true, "product_code_modified": false, "harness_code_modified": false, "finding": "unknown abort returned exit 0 with status quarantined; the harness proceeded to lost plan, which refused an unresolved events commit. Product reconciliation retains quarantine until it can prove the commit landed or was rejected by a descendant head.", "evidence_limit": "Fault-injection rounds live in a local return value until all rounds finish. The exception prevented saving setup.inject; final orphan and marker counts are unavailable, not zero.", "compaction_backstop_attempted": true, "compaction_backstop_succeeded": false, "backstop_status": "commit_unknown", "source_locations": ["poc/3/harness/phases.py:409", "apps/cleanup/container/src/hapsu_cleanup/gdpr.py:548", "apps/cleanup/container/src/hapsu_cleanup/gdpr_iceberg.py:286"], "sanitized_log_evidence": ["[13:23:34]   gdpr commit [poc3-inject-d869381c-reject]: exit 1 in 143.27s  GdprError: commit of events failed, 3 replacement files removed: CommitRetriesExhausted: commit still conflicting after 2 attempts: CommitFailedException: Commi", "[13:23:59]   gdpr abort [poc3-inject-d869381c-reject]: exit 0 in 17.89s aborted ", "[13:25:25]   gdpr commit [poc3-inject-d869381c-unknown]: exit 1 in 16.0s  CommitStateUnknownException: ServiceFailure: poc3 fault injection (unknown)", "[13:25:42]   gdpr abort [poc3-inject-d869381c-unknown]: exit 0 in 8.04s quarantined ", "[13:25:52]   gdpr plan [poc3-inject-d869381c-lost]: exit 1 in 7.97s  CommitStateUnknownException: events commit unresolved; replacement files and compaction quarantined", "[13:25:52] live traffic stopped: 45/45 batches accepted", "[13:26:01]   gdpr restore-compaction [poc3-backstop-53963876]: exit 1 in 8.15s  CommitStateUnknownException: events commit unresolved; replacement files and compaction quarantined", "[13:26:10]   gdpr restore-compaction [poc3-backstop-1fc0cf7d]: exit 1 in 7.63s  CommitStateUnknownException: events commit unresolved; replacement files and compaction quarantined"]}, "summary": "Stopped because unknown abort's quarantined state was not waited out. Reconciled existing 17 event rows and 1 edge row against the original seed (excluding random event_id, normalizing UTC format) and confirmed exact match. Verified rejection was provable via subsequent Pipelines snapshot lineage and cleaned up cleanly with product abort. Re-verified all 3 rounds on the same instance without adding new seeds or queues. Product code unmodified.", "harness_change…
- **Run history**: {"at": "2026-11-29T14:59:25+00:00", "kind": "lost_injection_invalid", "verdict": "NO_GO_POC3", "summary": "The actual catalog response during lost injection was HTTP 409, which the proxy overwrote with injected 502. Because the condition of a landed commit with lost response did not hold, the harness rendered NO_GO_POC3. Stopped automated follow-ups, cleanly interrupted setup, and preserved the instance. Not a product/platform data-corruption verdict.", "evidence": {"commit_exit": 1, "commit_landed": false, "proxy_intercepted": [{"mode": "lost", "table": "events", "forwarded": true, "upstream_status": 409}], "referenced_replacements": 0, "referenced_replacements_missing": 0, "final_job_orphans_at_injection_end": 0, "final_job_marker_objects_at_injection_end": 0, "injection_rows_after": {"inject_target": 0, "inject_keep": 9}, "compaction_final": {"events": "enabled", "identity_edges": "enabled"}}, "evidence_limit": "Upstream 409 response body was not saved by the prior proxy and cannot be recovered. Injected 502 and original 409 are reported separately. Zero orphans reflects job files at injection end and excludes loader files from an interrupted bulk-load chunk.", "detection": "setup started bulk loading without evaluating pass criteria immediately after fault injection. Discovered the saved lost result during status inspection, confirmed NO_GO via report command, and halted.", "loaded_days_committed": 59, "load_stats_last_completed_chunk": {"files": 202, "bytes": 1463117968, "rows": 9549606, "upload_s": 1985.4}, "main_run_and_followups_started": false, "remaining_work": "lost proxy must drop only successful upstream responses and pass 409 through unchanged. setup must abort before bulk load if injection checks fail. No rerun, edits, or teardown before user instruction."}
- **Run history**: {"at": "2026-11-29T15:22:25+00:00", "kind": "lost_proxy_recovery", "detail": "User authorized repair and continuation after preserved NO_GO. Harness now passes upstream errors unchanged, loses only successful commit responses, evaluates all injection criteria before bulk load, preserves explicit named instances on failure, and checks TTL fixture coverage. Old failed injection evidence retained; new distinct synthetic cohort avoids existing tombstones. Product deployment remains c9f269a. Next interrupted loader chunk has no commit in either table. Additional data reload and small local injection remain within original under-$1 estimate, below $10 stop threshold."}
- **Run history**: {"at": "2026-11-29T15:32:21+00:00", "kind": "seed_guard_projection", "detail": "Interrupted the read-only pre-seed scan before any seed/queue/round checkpoint. The guard now projects only the ID column and stops after its first match, preserving the full-table predicate. No existing committed dataset was changed. Normal cleanup completed; remaining read threads were stopped. The same seed guard verifies absence again before any write."}
- **Run history**: {"at": "2026-11-29T15:32:21+00:00", "kind": "lost_proxy_recovery", "detail": "User authorized repair and continuation after preserved NO_GO. Harness now passes upstream errors unchanged, loses only successful commit responses, evaluates all injection criteria before bulk load, preserves explicit named instances on failure, and checks TTL fixture coverage. Old failed injection evidence retained; new distinct synthetic cohort avoids existing tombstones. Product deployment remains c9f269a. Next interrupted loader chunk has no commit in either table. Additional data reload and small local injection remain within original under-$1 estimate, below $10 stop threshold."}
- **Run history**: {"at": "2026-11-29T15:35:24+00:00", "kind": "seed_guard_projection", "detail": "Interrupted the read-only pre-seed scan before any seed/queue/round checkpoint. The guard now projects only the ID column and stops after its first match, preserving the full-table predicate. No existing committed dataset was changed. Normal cleanup completed; remaining read threads were stopped. The same seed guard verifies absence again before any write."}
- **Run history**: {"at": "2026-11-29T15:35:24+00:00", "kind": "lost_proxy_recovery", "detail": "User authorized repair and continuation after preserved NO_GO. Harness now passes upstream errors unchanged, loses only successful commit responses, evaluates all injection criteria before bulk load, preserves explicit named instances on failure, and checks TTL fixture coverage. Old failed injection evidence retained; new distinct synthetic cohort avoids existing tombstones. Product deployment remains c9f269a. Next interrupted loader chunk has no commit in either table. Additional data reload and small local injection remain within original under-$1 estimate, below $10 stop threshold."}
- **Run history**: {"at": "2026-11-29T15:48:55+00:00", "kind": "injection_deferred_for_cron", "detail": "Fresh r3 cohort absence check, seed and queue succeeded. Real plan expanded to 122 units because 59 history days were already loaded; local skipped rewrites took about 46-61 s each. Stopped before any injected commit to avoid Sunday Cron. Normal product abort restored both compactions and released lease; batch stays open for the scheduled GDPR Workflow to finalize. After scheduled TTL/GDPR completes and row-count audit passes, fresh r4 cohort repeats all three fault rounds before restoring missing TTL fixtures and continuing history loading. No injection PASS is claimed yet.", "abort_orphans_removed": {"events": 0, "identity_edges": 0}}
- **Run history**: {"at": "2026-11-29T15:48:55+00:00", "kind": "local_r2_read_recovery", "detail": "A pre-seed ID scan failed before writes: AWS Error NETWORK_CONNECTION during HeadObject, curlCode 28, connection timed out after 3102 ms. Original traceback preserved. ID-only projection with limit 1, parent harness FileIO connect/read timeouts 30/120 s, and local PYICEBERG_MAX_WORKERS=8 allowed the scan and seed to complete. Local cleanup subprocess catalog timeout defaults and deployed product/Workflow commit settings were not changed."}
- **Run history**: {"at": "2026-11-29T15:51:46+00:00", "kind": "cron_recovery_wait", "detail": "Supervisor resumes after 2026-11-29 18:50 UTC / 2026-11-30 03:50 KST and actual completion of scheduled TTL/GDPR, including the safely aborted synthetic batch. It verifies both-table row counts and drop evidence, releases only confirmed absent loaded days for reload, then repeats all three injection rounds using fresh r4 IDs before any bulk load. Only a passing injection gate permits fixture restoration, remaining scaled setup, and run --early. Existing STOPPED/exit/PID/log evidence archived before restarting. A load failure is not blindly retried; instance is preserved for a two-table commit audit. Independent Claude review completed; accepted marker/inventory findings addressed. Live injection PASS remains unverified."}
- **Run history**: {"at": "2026-11-29T15:51:46+00:00", "kind": "controlled_stop_backstop", "detail": "At 2026-11-29 15:48:02 UTC the harness invoked the product lease-aware restore-compaction after the controlled rewrite interruption; it returned restored in 7.51 s. Therefore compaction_backstop_used=true. Subsequent normal abort returned aborted in 14.44 s, removed events=0/identity_edges=0 orphan files, and confirmed both compactions enabled and lease released. This is recorded as harness-assisted recovery, not autonomous job-only recovery."}
- **Run history**: {"at": "2026-11-29T19:05:33+00:00", "kind": "check_at_0400_product_blocker", "execution_status": "BLOCKED_PRODUCT_DEFECT", "product_commit": "c9f269a", "harness_commit": "addb4d0", "detail": "2026-11-30 04:00 KST check: halted rather than normal wait. Local watcher exited with HTTP 400 at 03:50 KST due to missing UTC Z on date_start; only adding Z was fixed and the live GET succeeded. Separately, scheduled TTL errored at 03:53:07 KST because launching child GDPR failed. Following the product-defect stop rule, preserved the instance and existing STOPPED/exit/PID/log evidence without resuming.", "remote_error": "(instance.invalid_id) Instance has invalid id", "ttl_instance_id": "37 18 * * SUN-1795977420000", "failed_step": "start gdpr-1", "attempts_failed": 6, "ttl_step_seconds": 16.928, "ttl_job_success": true, "gdpr_instances": 0, "root_cause": "Product startGdprStep builds gdpr-${ttlInstanceId}.slice(0,100), retaining spaces and asterisks from the Cron ID. Matches the live invalid_id error and official user-supplied instance ID rules. Weekly GDPR launch is likely to fail repeatedly on Cron IDs of this format (inferred from one live observation).", "product_source": "apps/cleanup/src/gdpr-workflow.ts:706", "official_references": ["https://developers.cloudflare.com/workers/wrangler/commands/workflows/", "https://developers.cloudflare.com/workflows/examples/trigger-from-webhook/", "https://developers.cloudflare.com/api/typescript/resources/workflows/subresources/instances/subresources/events/methods/create/"], "batch": {"phase": "aborted", "open": true, "pending_units": 122, "committed_tables": [], "quarantined_tables": [], "finalized": false}, "lease": "released", "compaction": {"events": "enabled", "identity_edges": "enabled"}, "queue_requests": 0, "inventory": {"missing_days_per_table": 35, "missing_range": ["2025-10-25", "2025-11-28"], "retained_loaded_days_per_table": 24, "retained_metadata_row_count_drift_days": 0, "loaded_days_checkpoint_unchanged": true}, "evidence_limits": "Row counts come from current snapshot file metadata sums rather than full SQL scans. TTL step output was truncated by the API so the full drop report was not captured. Does not claim fixture-restoration approval conditions are met, and did not release checkpoints or reload. Queue 0 does not imply r3 completion. No new spend measured; only read-only queries and local tests ran with no extra load.", "validation": {"pnpm_check": "PASS", "poc3_selftest": "PASS", "local_cron_resume_checks": "PASS", "live_date_probe": "missing Z -> HTTP 400; Z -> success", "independent_review": "Claude sonnet: critical issues none, fix and preserve decision supported"}, "review_actions": "Applied independent review suggestions: preserved remote TTL response locally, distinguished 35 actually deleted days from stale checkpoints, distinguished queue 0 from an unfinished batch, and separated per-criterion PENDING from execution BLOCKED. Future product fixes should also review child ID matching and truncated TTL output handling.", "restarted": false, "r4_injection_pass_verified": false, "remote_mutations": false, "product_modified": false, "teardown": false, "g1_decision": false, "next": "Lead should fix the scheduled GDPR ID product defect and decide next steps under version-pin constraints. Remaining sequence: clean r3 reconciliation/finalization, complete TTL drop evidence and two-table audit, r4 injection PASS, restore 35 days and finish remaining load, run, then Follow-ups A & B."}
- **Compaction harness backstop used**: True (by phase: {"setup": {"compaction_backstop_used": true, "status": "restored"}})
- **Follow-up status**: Follow-up A (snapshot expiration & re-query) pending / Follow-up B (Pipelines file rewrite) pending
- **Verdict rule**: If all 8 same-day criteria (1–7, 10) pass, G1 can be decided as **`PASS_PENDING_FOLLOWUP`** while Follow-ups A & B are pending. If either Follow-up A or B fails, the overall verdict switches to **`NO_GO_POC3`**.
- Summary: Overall PASS 0 / WARN 0 / FAIL 0 / Pending 11 / Indeterminate 0 (Same-day: PASS 0 · WARN 0 · FAIL 0 · Pending 8 / Follow-up: PASS 0 · WARN 0 · FAIL 0 · Pending 3)
- Profile: `scaled` (100M events/month file layout; 12 days at full 100M/month byte density, the rest at ~5%), Setup day S = 2026-11-29, Generated 2026-11-29T19:05:33+00:00

| # | Scope | Acceptance Criterion | Verdict | Measured Summary | Threshold |
|---|---|---|---|---|---|
| 1 | Same-day | TTL: metadata drop of partitions >365d (`events` + `identity_edges`) < 30 s | Pending | - | < 30 s |
| 2 | Same-day | Two-phase commit succeeds with Pipelines snapshot changes (`snap_changed=True`) during ≥150 s prepare window | Pending | - | window ≥ 150 s, `snap_changed=True`, committed |
| 3 | Same-day | Delete 1 user active over 365 days (incl. PostHog identified `user_id IS NULL` rows) | Pending | - | 0 target rows (across all rewritten partitions), incl. PostHog `user_id IS NULL` rows |
| 4 | Same-day | Shared device (1 anonymous ID linked to 2 users): other user data intact | Pending | - | SH anon rows, B rows, neighbour N rows unchanged; SH→T tombstoned; SH→B kept |
| 5 | Same-day | Commit fault injection: 0 orphan files (self-cleanup) | Pending | - | 0 job files after reject/unknown cleanup, 0 referenced files lost on lost response, 0 final orphans |
| 6 | Same-day | GDPR 1-user deletion: measure total rewritten GB, duration, and peak memory | Pending | - | Measured; peak memory < 80% of instance memory (`standard-1` 4096 MiB) |
| 7 | Same-day | Compaction paused OFF → two-phase commit → ON (`events` + `identity_edges`) | Pending | - | `before=enabled`, `disabled` during job, `enabled` afterward (re-verified via API) |
| 8 | Follow-up A | Post-expiration re-query: 0 target rows & unchanged valid counts (no resurrection/duplication) | Pending | - | After snapshot expiration PASS (~26 h+), per-day row counts on rewritten partitions = right after commit, 0 target, `COUNT = COUNT(DISTINCT)` unchanged |
| 9 | Follow-up A | Physical R2 disappearance of old file objects after `1d` snapshot expiration | Pending | - | 0 files removed by jobs (GDPR originals + TTL drops) still in R2, 0 job orphans |
| 10 | Same-day | Workflows + Containers execution (work-plan §8 #7: long `exec` survival, cold start, memory) | Pending | - | Instance `complete`, 0 retries from lost containers, peak memory < 80% |
| 11 | Follow-up B | [Follow-up B] Rewrite day-S partition written by Pipelines (S+3 onward) | Pending | - | Day-S originals came via Pipelines (0 loader/gdpr), 0 Follow-up B target rows (incl. `user_id NULL`) & edges, other rows unchanged |

## TTL: metadata drop of partitions >365d (`events` + `identity_edges`) < 30 s

Pending.

## Two-phase commit succeeds with Pipelines snapshot changes (`snap_changed=True`) during ≥150 s prepare window

Pending.

## Delete 1 user active over 365 days (incl. PostHog identified `user_id IS NULL` rows)

Pending.

## Shared device (1 anonymous ID linked to 2 users): other user data intact

Pending.

## Commit fault injection: 0 orphan files (self-cleanup)

Pending.

## GDPR 1-user deletion: measure total rewritten GB, duration, and peak memory

Pending.

## Compaction paused OFF → two-phase commit → ON (`events` + `identity_edges`)

Pending.

## Post-expiration re-query: 0 target rows & unchanged valid counts (no resurrection/duplication)

Pending.

## Physical R2 disappearance of old file objects after `1d` snapshot expiration

Pending.

## Workflows + Containers execution (work-plan §8 #7: long `exec` survival, cold start, memory)

Pending.

## [Follow-up B] Rewrite day-S partition written by Pipelines (S+3 onward)

Pending. Run `poc3 followup-b` after S+3 (`2026-12-02T00:15:00+00:00`)

## Setup & Execution Log

```json
{
  "setup": {
    "cf_init": {
      "seconds": 234.5,
      "cli_total_seconds": 234.408,
      "steps": [
        {
          "id": "bucket",
          "status": "created",
          "seconds": 5.774
        },
        {
          "id": "catalog",
          "status": "created",
          "seconds": 6.103
        },
        {
          "id": "compaction",
          "status": "created",
          "seconds": 5.768
        },
        {
          "id": "snapshot_expiration",
          "status": "created",
          "seconds": 6.072
        },
        {
          "id": "stream_events",
          "status": "created",
          "seconds": 5.822
        },
        {
          "id": "sink_events",
          "status": "created",
          "seconds": 6.957
        },
        {
          "id": "pipeline_events",
          "status": "created",
          "seconds": 6.704
        },
        {
          "id": "stream_identity_edges",
          "status": "created",
          "seconds": 8.785
        },
        {
          "id": "sink_identity_edges",
          "status": "created",
          "seconds": 7.597
        },
        {
          "id": "pipeline_identity_edges",
          "status": "created",
          "seconds": 12.022
        },
        {
          "id": "deploy_ingest",
          "status": "deployed",
          "seconds": 8.956
        },
        {
          "id": "deploy_mcp",
          "status": "deployed",
          "seconds": 11.217
        },
        {
          "id": "deploy_cleanup",
          "status": "deployed",
          "seconds": 130.585
        },
        {
          "id": "verify",
          "status": "verified",
          "seconds": 7.044
        }
      ]
    },
    "load": {
      "stats": {
        "files": 202,
        "bytes": 1463117968,
        "rows": 9549606,
        "upload_s": 1985.4
      }
    },
    "baseline_tables": {
      "events": null,
      "identity_edges": null
    }
  },
  "run": {
    "early": false,
    "queued": null,
    "ttl_instance": null,
    "gdpr_instance": null,
    "batch": null,
    "tail": null,
    "traffic": null
  },
  "followup_b": null,
  "teardown": null
}
```

Account IDs and tokens are never included in reports. Raw measurements live in `poc/.state/poc3/<instance>/results/` (gitignored).
