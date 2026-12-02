# Hapsu PoC 3 리포트 — 주간 TTL/GDPR 정리 잡

- **판정**: **`NO_GO_POC3`** — 동시 커밋 외 항목 탈락: 정리 잡 수정 후 재실행
- **G1 게이트 판정**: **`FAIL`** — 탈락 항목 존재 — 수정 후 재실행 필요
- **실행 이력**: {"at": "2026-11-29T14:36:24+00:00", "source_commit": "c9f269a", "kind": "harness_only_recovery", "prior_failure": {"status": "STOPPED", "phase": "setup/fault_injection", "source_commit": "c9f269a79691cda0f4769ae0c5e66db48dff546d", "error_code": "commit_unknown", "error_response": {"job": "gdpr", "action": "plan", "ok": false, "error": "CommitStateUnknownException: events commit unresolved; replacement files and compaction quarantined", "error_code": "commit_unknown", "started_at": "2026-11-29T13:25:45.271+00:00", "finished_at": "2026-11-29T13:25:52.734+00:00"}, "stopped_at_utc": "2026-11-29T13:26:22+00:00", "instance_preserved": true, "bulk_history_load_started": false, "main_run_started": false, "automatic_continuation_stopped": true, "product_code_modified": false, "harness_code_modified": false, "finding": "unknown abort returned exit 0 with status quarantined; the harness proceeded to lost plan, which refused an unresolved events commit. Product reconciliation retains quarantine until it can prove the commit landed or was rejected by a descendant head.", "evidence_limit": "Fault-injection rounds live in a local return value until all rounds finish. The exception prevented saving setup.inject; final orphan and marker counts are unavailable, not zero.", "compaction_backstop_attempted": true, "compaction_backstop_succeeded": false, "backstop_status": "commit_unknown", "source_locations": ["poc/3/harness/phases.py:409", "apps/cleanup/container/src/hapsu_cleanup/gdpr.py:548", "apps/cleanup/container/src/hapsu_cleanup/gdpr_iceberg.py:286"], "sanitized_log_evidence": ["[13:23:34]   gdpr commit [poc3-inject-d869381c-reject]: exit 1 in 143.27s  GdprError: commit of events failed, 3 replacement files removed: CommitRetriesExhausted: commit still conflicting after 2 attempts: CommitFailedException: Commi", "[13:23:59]   gdpr abort [poc3-inject-d869381c-reject]: exit 0 in 17.89s aborted ", "[13:25:25]   gdpr commit [poc3-inject-d869381c-unknown]: exit 1 in 16.0s  CommitStateUnknownException: ServiceFailure: poc3 fault injection (unknown)", "[13:25:42]   gdpr abort [poc3-inject-d869381c-unknown]: exit 0 in 8.04s quarantined ", "[13:25:52]   gdpr plan [poc3-inject-d869381c-lost]: exit 1 in 7.97s  CommitStateUnknownException: events commit unresolved; replacement files and compaction quarantined", "[13:25:52] live traffic stopped: 45/45 batches accepted", "[13:26:01]   gdpr restore-compaction [poc3-backstop-53963876]: exit 1 in 8.15s  CommitStateUnknownException: events commit unresolved; replacement files and compaction quarantined", "[13:26:10]   gdpr restore-compaction [poc3-backstop-1fc0cf7d]: exit 1 in 7.63s  CommitStateUnknownException: events commit unresolved; replacement files and compaction quarantined"]}, "summary": "unknown abort의 quarantined 상태를 기다리지 않아 중단. 기존 이벤트 17행·엣지 1행을 원래 시드와 대조(랜덤 event_id 제외, UTC 표기 정규화)해 일치 확인. 후속 Pipelines 스냅샷의 계보로 거절 증명 가능함을 확인하고 제품 abort로 정상 정리. 시드·큐를 추가하지 않고 동일 인스턴스에서 3라운드 전체 재검증. 제품 코드는 변경하지 않음.", "harness_change…
- **실행 이력**: {"at": "2026-11-29T14:59:25+00:00", "kind": "lost_injection_invalid", "verdict": "NO_GO_POC3", "summary": "lost 주입의 실제 카탈로그 응답이 HTTP 409였으나 프록시가 이를 주입용 502로 덮어썼다. 커밋 반영 후 응답 유실 조건이 성립하지 않아 하네스 판정 NO_GO_POC3. 자동 후속 프로세스 중지 및 setup 정상 인터럽트, 인스턴스 보존. 제품/플랫폼 데이터 손상 판정이 아님.", "evidence": {"commit_exit": 1, "commit_landed": false, "proxy_intercepted": [{"mode": "lost", "table": "events", "forwarded": true, "upstream_status": 409}], "referenced_replacements": 0, "referenced_replacements_missing": 0, "final_job_orphans_at_injection_end": 0, "final_job_marker_objects_at_injection_end": 0, "injection_rows_after": {"inject_target": 0, "inject_keep": 9}, "compaction_final": {"events": "enabled", "identity_edges": "enabled"}}, "evidence_limit": "상류 409 응답 본문은 기존 프록시가 저장하지 않아 복원할 수 없음. 주입용 502와 원래 409를 구분해 보고. 고아 0은 장애 주입 종료 시점의 job 파일 기준이며, 적재 중단 청크의 loader 파일은 포함하지 않음.", "detection": "setup은 장애 주입 직후 통과 기준을 평가하지 않고 적재를 시작했다. 상태 확인 중 saved lost 결과를 발견하여 report 명령으로 NO_GO를 확인하고 중지했다.", "loaded_days_committed": 59, "load_stats_last_completed_chunk": {"files": 202, "bytes": 1463117968, "rows": 9549606, "upload_s": 1985.4}, "main_run_and_followups_started": false, "remaining_work": "lost 프록시는 성공한 upstream 응답만 유실시켜야 하며 409는 원문 그대로 전달해야 한다. setup은 주입 판정 실패 시 bulk load 전에 중단해야 한다. 사용자 지시 전 재실행/수정/teardown 없음."}
- **실행 이력**: {"at": "2026-11-29T15:22:25+00:00", "kind": "lost_proxy_recovery", "detail": "User authorized repair and continuation after preserved NO_GO. Harness now passes upstream errors unchanged, loses only successful commit responses, evaluates all injection criteria before bulk load, preserves explicit named instances on failure, and checks TTL fixture coverage. Old failed injection evidence retained; new distinct synthetic cohort avoids existing tombstones. Product deployment remains c9f269a. Next interrupted loader chunk has no commit in either table. Additional data reload and small local injection remain within original under-$1 estimate, below $10 stop threshold."}
- **실행 이력**: {"at": "2026-11-29T15:32:21+00:00", "kind": "seed_guard_projection", "detail": "Interrupted the read-only pre-seed scan before any seed/queue/round checkpoint. The guard now projects only the ID column and stops after its first match, preserving the full-table predicate. No existing committed dataset was changed. Normal cleanup completed; remaining read threads were stopped. The same seed guard verifies absence again before any write."}
- **실행 이력**: {"at": "2026-11-29T15:32:21+00:00", "kind": "lost_proxy_recovery", "detail": "User authorized repair and continuation after preserved NO_GO. Harness now passes upstream errors unchanged, loses only successful commit responses, evaluates all injection criteria before bulk load, preserves explicit named instances on failure, and checks TTL fixture coverage. Old failed injection evidence retained; new distinct synthetic cohort avoids existing tombstones. Product deployment remains c9f269a. Next interrupted loader chunk has no commit in either table. Additional data reload and small local injection remain within original under-$1 estimate, below $10 stop threshold."}
- **실행 이력**: {"at": "2026-11-29T15:35:24+00:00", "kind": "seed_guard_projection", "detail": "Interrupted the read-only pre-seed scan before any seed/queue/round checkpoint. The guard now projects only the ID column and stops after its first match, preserving the full-table predicate. No existing committed dataset was changed. Normal cleanup completed; remaining read threads were stopped. The same seed guard verifies absence again before any write."}
- **실행 이력**: {"at": "2026-11-29T15:35:24+00:00", "kind": "lost_proxy_recovery", "detail": "User authorized repair and continuation after preserved NO_GO. Harness now passes upstream errors unchanged, loses only successful commit responses, evaluates all injection criteria before bulk load, preserves explicit named instances on failure, and checks TTL fixture coverage. Old failed injection evidence retained; new distinct synthetic cohort avoids existing tombstones. Product deployment remains c9f269a. Next interrupted loader chunk has no commit in either table. Additional data reload and small local injection remain within original under-$1 estimate, below $10 stop threshold."}
- **실행 이력**: {"at": "2026-11-29T15:48:55+00:00", "kind": "injection_deferred_for_cron", "detail": "Fresh r3 cohort absence check, seed and queue succeeded. Real plan expanded to 122 units because 59 history days were already loaded; local skipped rewrites took about 46-61 s each. Stopped before any injected commit to avoid Sunday Cron. Normal product abort restored both compactions and released lease; batch stays open for the scheduled GDPR Workflow to finalize. After scheduled TTL/GDPR completes and row-count audit passes, fresh r4 cohort repeats all three fault rounds before restoring missing TTL fixtures and continuing history loading. No injection PASS is claimed yet.", "abort_orphans_removed": {"events": 0, "identity_edges": 0}}
- **실행 이력**: {"at": "2026-11-29T15:48:55+00:00", "kind": "local_r2_read_recovery", "detail": "A pre-seed ID scan failed before writes: AWS Error NETWORK_CONNECTION during HeadObject, curlCode 28, connection timed out after 3102 ms. Original traceback preserved. ID-only projection with limit 1, parent harness FileIO connect/read timeouts 30/120 s, and local PYICEBERG_MAX_WORKERS=8 allowed the scan and seed to complete. Local cleanup subprocess catalog timeout defaults and deployed product/Workflow commit settings were not changed."}
- **실행 이력**: {"at": "2026-11-29T15:51:46+00:00", "kind": "cron_recovery_wait", "detail": "Supervisor resumes after 2026-11-29 18:50 UTC / 2026-11-30 03:50 KST and actual completion of scheduled TTL/GDPR, including the safely aborted synthetic batch. It verifies both-table row counts and drop evidence, releases only confirmed absent loaded days for reload, then repeats all three injection rounds using fresh r4 IDs before any bulk load. Only a passing injection gate permits fixture restoration, remaining scaled setup, and run --early. Existing STOPPED/exit/PID/log evidence archived before restarting. A load failure is not blindly retried; instance is preserved for a two-table commit audit. Independent Claude review completed; accepted marker/inventory findings addressed. Live injection PASS remains unverified."}
- **실행 이력**: {"at": "2026-11-29T15:51:46+00:00", "kind": "controlled_stop_backstop", "detail": "At 2026-11-29 15:48:02 UTC the harness invoked the product lease-aware restore-compaction after the controlled rewrite interruption; it returned restored in 7.51 s. Therefore compaction_backstop_used=true. Subsequent normal abort returned aborted in 14.44 s, removed events=0/identity_edges=0 orphan files, and confirmed both compactions enabled and lease released. This is recorded as harness-assisted recovery, not autonomous job-only recovery."}
- **실행 이력**: {"at": "2026-11-29T19:05:33+00:00", "kind": "check_at_0400_product_blocker", "execution_status": "BLOCKED_PRODUCT_DEFECT", "product_commit": "c9f269a", "harness_commit": "addb4d0", "detail": "2026-11-30 04:00 KST 점검: 정상 대기가 아닌 중단. 로컬 watcher date_start의 UTC Z 누락으로 03:50 KST HTTP 400 종료; Z 추가만 수정했고 실제 GET은 성공했다. 별도로 예약 TTL은 자식 GDPR 시작 실패로 03:53:07 KST errored. 제품 결함 중단 규칙에 따라 인스턴스와 기존 STOPPED/exit/PID/log를 보존하며 재개하지 않았다.", "remote_error": "(instance.invalid_id) Instance has invalid id", "ttl_instance_id": "37 18 * * SUN-1795977420000", "failed_step": "start gdpr-1", "attempts_failed": 6, "ttl_step_seconds": 16.928, "ttl_job_success": true, "gdpr_instances": 0, "root_cause": "제품 startGdprStep의 gdpr-${ttlInstanceId}.slice(0,100)가 Cron ID의 공백과 별표를 유지한다. 실제 invalid_id 오류 및 공식 사용자 생성 ID 규칙과 일치한다. 동일 형식의 Cron에서는 주간 GDPR 시작이 반복 실패할 가능성이 있다(한 번의 실측에서 추론).", "product_source": "apps/cleanup/src/gdpr-workflow.ts:706", "official_references": ["https://developers.cloudflare.com/workers/wrangler/commands/workflows/", "https://developers.cloudflare.com/workflows/examples/trigger-from-webhook/", "https://developers.cloudflare.com/api/typescript/resources/workflows/subresources/instances/subresources/events/methods/create/"], "batch": {"phase": "aborted", "open": true, "pending_units": 122, "committed_tables": [], "quarantined_tables": [], "finalized": false}, "lease": "released", "compaction": {"events": "enabled", "identity_edges": "enabled"}, "queue_requests": 0, "inventory": {"missing_days_per_table": 35, "missing_range": ["2025-10-25", "2025-11-28"], "retained_loaded_days_per_table": 24, "retained_metadata_row_count_drift_days": 0, "loaded_days_checkpoint_unchanged": true}, "evidence_limits": "행 수는 현재 스냅샷 파일 메타데이터 합계이며 전수 SQL 행 검증이 아니다. TTL step output은 API에서 truncated되어 전체 drop report는 확보되지 않았다. fixture 복원 승인 조건을 충족했다고 주장하지 않으며 체크포인트를 해제하거나 재적재하지 않았다. 큐 0은 r3 완료를 뜻하지 않는다. 새 비용 실측 없음; 추가 부하 없이 조회와 로컬 테스트만 수행했다.", "validation": {"pnpm_check": "PASS", "poc3_selftest": "PASS", "local_cron_resume_checks": "PASS", "live_date_probe": "missing Z -> HTTP 400; Z -> success", "independent_review": "Claude sonnet: critical issues none, fix and preserve decision supported"}, "review_actions": "독립 리뷰 제안 반영: TTL 원격 응답 로컬 보존, 실제 35일 삭제와 stale checkpoint 구분, queue 0과 미완료 batch 구분, 기준 PENDING과 실행 BLOCKED 구분. 향후 제품 수정 시 child ID 매칭 및 truncated TTL output 처리도 재검토해야 한다.", "restarted": false, "r4_injection_pass_verified": false, "remote_mutations": false, "product_modified": false, "teardown": false, "g1_decision": false, "next": "리드가 예약 GDPR ID 제품 결함을 처리하고 버전 고정 제약 아래 후속 방침을 정해야 한다. 이후 r3 정상 reconciliation/finalization, 완전한 TTL drop 증거와 두 테이블 audit, r4 injection PASS, 35일 복원/나머지 적재, run, A/B 순서가 남아 있다."}
- **실행 이력**: {"at": "2026-11-30T03:06:41+00:00", "kind": "upstream_fix_deployed_and_recovery_started", "execution_status": "RECOVERING_R3", "source_commit": "34b3b45", "fix_commit": "c08ea4e", "deployment": "cf upgrade --only cleanup --source repo", "deployment_verified": true, "workflow_version": "bccdb03c-8491-4200-9083-e5ed2c91c27a", "recovery_workflow": "gdpr-37-18-SUN-1795977420000-4d0d878923c1428d5360b85d811a8136", "batch": "20261129T153957Z-63a393", "status_observed": "running", "completed_steps_observed": 16, "detail": "최신 main의 Cron 자식 ID 수정본을 전용 인스턴스 cleanup에 배포하고 활성 배포를 확인했다. 실패한 예약 TTL 증거는 보존했다. 수정된 해시 ID 알고리즘과 정확한 r3 batch guard로 수동 GDPR 복구를 시작했고 plan/pause/rewrite 진행을 확인했다. 배치 완료와 행 검증 후 TTL 삭제된 35일 체크포인트만 복원하고 r4 장애 주입 PASS를 거쳐 적재·본 실행·A/B를 계속한다.", "verification_limit": "실제 Cron의 start gdpr 스텝 재실행은 하지 않았다. Cron 원본 ID 입력은 제품 테스트로, 새 ID 수락 및 GDPR 진행은 실계정 수동 실행으로 확인했다. 전체 PoC 통과나 G1 판정이 아니다.", "ttl_recovery_evidence": {"method": "TTL-tagged snapshot versus its parent: exact file set difference", "events_deleted_files": 47, "identity_edges_deleted_files": 35, "days_each": 35, "range": ["2025-10-25", "2025-11-28"], "retained_loaded_days": 24, "retained_metadata_row_count_drift": 0, "full_ttl_output": "still truncated; not fabricated"}, "validation": {"pnpm_check": "PASS", "poc3_selftest": "PASS", "cleanup_tests": "147/147 PASS"}, "schema_compatibility": "기존 events 27개 사용자 컬럼(+__ingest_ts) 유지. 새 생성기 추가 컬럼은 기존 _sorted_cast가 테이블 스키마로 투영한다. ingest/mcp/streams 변경 없음.", "compaction_backstop_used": true, "calendar": "S는 2026-11-29로 유지. 중단으로 본 실행은 S 이후이며 실제 cutoff/eligible-through와 dense-day 수를 보고한다.", "cost": "새 청구 실측 없음. 문서상 scaled 총예산 $10; 현재 복구는 122개 경량 unit, 이전 59일 약1.46GB 누적 업로드. 비용 상한 징후 발생 시 보존·중단.", "teardown": false, "g1_decision": false}
- **실행 이력**: {"at": "2026-11-30T03:20:53+00:00", "kind": "fixed_product_recovery_completed", "detail": "Scheduled TTL job succeeded; parent failed only at child creation. Exact TTL snapshot/parent file differences prove 35 removed days on both tables. Manual GDPR remediation finalized r3, targets zero and kept rows exact. Only absent completed days are released for reload; upload statistics include the reload. Full scheduled TTL output remains truncated; this is metadata evidence, not reconstructed job output.", "removed_days": 35, "retained_days": 24, "r3_rows": {"user": 0, "anonymous": 0, "keep": 9}, "scheduled_trigger_revalidated": false, "calendar_slip": "Original S=2026-11-29 retained. Main run now occurs after S; use actual TTL cutoff and eligible-through dates; do not describe it as completed on S."}
- **실행 이력**: {"at": "2026-11-30T06:17:09+00:00", "kind": "r4_pre_plan_timeout_retry", "detail": "r3 복구 128/128 완료, 대상 행/엣지0 및 keep9 확인 후 r4 plan에서 로컬 R2 HeadObject 3102ms 연결 시간 초과. 재점검: batch state 없음, 두 테이블 batch 커밋/교체 객체0, lease released, compaction enabled, 기존 요청1 유지. 실패 증거 보존 후 pre-plan 표시만 해제하여 동일 seed/요청으로 재시도한다. 제품 코드·연결 설정·판정 기준 변경 없음.", "remote_mutations_during_audit": false, "r3_completed": true, "r4_rounds_completed": 0, "teardown": false}
- **실행 이력**: {"at": "2026-11-30T11:45:32+00:00", "kind": "ttl_threshold_no_go_stop", "execution_status": "STOPPED_NO_GO_POC3", "verdict": "NO_GO_POC3", "reason": "TTL exec39.286秒 is not <30秒; job succeeded but performance criterion FAIL.", "ttl": {"job_exec_s": 39.286, "job_internal_s": 36.6803, "step_wall_s_incl_cold_start": 41.248, "instance_status": "complete", "cutoff_day": "2025-11-30", "statuses": ["dropped", "dropped"], "dropped": {"hapsu.events": {"partitions": 36, "rows": 8794751, "added_files": null}, "hapsu.identity_edges": {"partitions": 36, "rows": 227107, "added_files": null}}, "partitions_older_than_cutoff_left": {"events": 0, "identity_edges": 0}, "expected_fixture_days": 31, "fixture_missing_before": {"events": [], "identity_edges": []}, "fixture_missing_from_drop": {"events": [], "identity_edges": []}}, "gdpr_remote_status": "paused", "gdpr_completed_steps": 301, "partial_execution": {"exec_steps_observed": 300, "reused_after_first": 299, "reusable_steps_observed": 299, "longest_exec_name": "rewrite events/2026-07-27", "longest_exec_seconds": 60.484, "failed_attempts": 0, "commit_steps_observed": []}, "open_batch_status": {"batch_id": "20261130T100742Z-d05803", "has_state": true, "phase": "paused", "created_at": "2026-11-30T10:07:42+00:00", "eligible_through_day": "2026-11-27", "tables": ["events", "identity_edges"], "units": 726, "units_by_status": {"prepared": 299, "pending": 427}, "committed_tables": [], "quarantined_tables": [], "requests": 1, "carried_from": 0, "last_unit": "rewrite"}, "lease_state": "held", "compaction_now": {"events": "disabled", "identity_edges": "disabled"}, "detail": "사용자 즉시 중단 규칙에 따라 TTL 기준 초과 발견 즉시 로컬 감독/트래픽을 멈추고 원격 GDPR pause 확인. 인스턴스·배치·교체 파일을 보존하며 abort/teardown/재시도는 하지 않았다. 원격 실행 paused 때문에 workflow 기준 FAIL, 동시 커밋 INCONCLUSIVE는 중단에 따른 미완료이며 별도 제품 결함으로 단정하지 않는다.", "measurement_limits": "GDPR 총시간·최종 메모리·밀집/일반 비교·테이블별 commit_ms 및 catalog 내부 재시도는 미완료. 본 실행 대상0·공용기기 보호·스냅샷 만료·A/B는 아직 검증 전. TTL post 조회도 미실시이므로 보고서의 빈 post 집계0은 잔존0 실측이 아니다. 장애 주입3종 PASS와 고아/표시객체0은 완료된 별도 측정.", "diagnosis": "TTL 프로세스 자체36.6803초, exec39.286초, cold start 포함 스텝41.248초. 양 테이블36파티션씩 dropped, TTL job exit0 및 재시도0. 실패한 API 응답이 아니라 성능 임계 초과이며 병목 원인은 아직 미확정.", "backstop_used_earlier": true, "teardown": false, "g1_decision": false}
- **실행 이력**: {"at": "2026-11-30T12:19:34+00:00", "kind": "authorized_continue_after_ttl_failure", "authorization": "사용자 명시 요청: 라이브 트래픽과 동일 paused GDPR을 재개하여 나머지427유닛, 커밋, finalize/컴팩션 자동복구, 핵심 실측 및 후속A/B 확보. 수동 중단 콜드스타트 명시.", "ttl_verdict_preserved": "NO_GO_POC3; exec39.286s >=30s", "instance_id": "poc3-gdpr-20261130T100735", "batch_id": "20261130T100742Z-d05803", "remaining_units_at_authorization": 427, "prepared_units_at_authorization": 299, "exception_scope": "기존 TTL 성능 FAIL만 계속 실행 예외. 새 정확성 실패·동시 커밋 실패·파일 손상·예산초과 징후 시 중단. 판정 임계값 변경 없음.", "manual_pause_reason": "TTL 30초 미만 기준 실패를 발견하여 기존 즉시 중단 지시를 적용함.", "expected_interruption_cold_starts": 1, "post_resume_cold_start_count": 1, "cold_start_note": "수동 중단으로 인한 추가1회 콜드스타트 예상. 실제 resumed step의 reusedContainer 값을 읽어 확정하고 추가 발생분은 분리 기록.", "teardown_policy": "NO_GO 증거 보존 규칙에 따라 A/B 완료 후에도 인스턴스 보존; 이번 요청은 측정 완주 허용.", "g1_decision": false, "live_ingest_probe_status": 200, "resume_requested_at": "2026-11-30T12:23:54+00:00", "post_resume_cold_starts_observed": [{"step": "rewrite events/2026-09-25", "exec_s": 62.894, "wall_s": 64.05}], "first_post_resume_exec": {"name": "rewrite events/2026-09-25", "reused_container": false, "exec_ms": 62894, "wall_ms": 64050.0}, "manual_pause_cold_start_observed": true, "cold_start_attribution": "Only the first exec after resume can be attributed to the pause if reusedContainer=false. Additional cold starts are separate observations. Raw reuse denominator includes this pause-induced restart.", "workflow_final_status": "complete", "metrics_interpretation": "Full Workflow/compaction-OFF elapsed time includes the manual pause. Pause interval is reported separately; per-step exec and commit times remain raw observations. No automatic subtraction from the original report.", "traffic_interpretation": "run.traffic counts this resumed local process only; pre-pause counters were not saved when the process was stopped.", "resume_observed_at": "2026-11-30T12:25:03+00:00", "pause_last_completed_step_end": "2026-11-30T11:43:58.206Z", "manual_gap_seconds_approx": 2464.794, "post_resume_prepare_window": {"seconds": 4429.638, "pipelines_commits": 66, "qualifies_independently": true, "note": "Supplement original interrupted window; original snap_changed and commit metrics remain unchanged."}}
- **실행 이력**: {"at": "2026-11-30T12:23:56+00:00", "kind": "measurement_continuation_stopped", "error": "AssertionError: paused; remote=poc3-gdpr-20261130T100735:paused", "teardown": false}
- **실행 이력**: {"at": "2026-11-30T14:01:19+00:00", "kind": "measurement_continuation_stopped", "error": "HarnessError: run_sql refused or failed: {\"code\": \"timeout\", \"message\": \"Query failed (timeout): query timed out after 27701 ms\", \"hint\": \"The query ran past the 30 s limit. Narrow the __ingest_ts range, filter on more selective columns, or aggregate before returning rows.\", \"retryable\": true}; remote=poc3-gdpr-20261130T100735:complete", "teardown": false}
- **실행 이력**: {"at": "2026-11-30T15:01:31+00:00", "kind": "postcheck_sql_timeout_resume", "original_error": "HarnessError: run_sql refused or failed: {\"code\": \"timeout\", \"message\": \"Query failed (timeout): query timed out after 27701 ms\", \"hint\": \"The query ran past the 30 s limit. Narrow the __ingest_ts range, filter on more selective columns, or aggregate before returning rows.\", \"retryable\": true}", "authorized_by": "User: 계속 진행해줘", "harness_fix": "poc/3/harness/checks.py: 100-day -> 14-day disjoint SQL windows; same full coverage, predicates and thresholds; progress logging added.", "validation": "poc3 selftest and pnpm check passed; independent Claude review found no correctness defects.", "resume_scope": "Existing completed GDPR batch; post SQL, distinct checks and snapshot tail only, then Follow-up A/B. No queue, rewrite, commit or finalize replay.", "compaction_service_rechecked": {"events": "enabled", "identity_edges": "enabled"}, "prior_evidence_archive": "poc/.state/poc3-execution/postcheck-timeout-20261130T150131Z", "evidence_timing": "Post inventory is recaptured after timeout; compaction is enabled. Raw pre-timeout inventory and error preserved. Live traffic affects open days; exact before/after checks use closed rewritten days.", "verdict": "Original TTL 39.286 s failure remains NO_GO_POC3; new correctness failures still stop and preserve the instance."}
- **실행 이력**: {"at": "2026-11-30T15:01:31+00:00", "kind": "full_commit_measurement", "table": "events", "snapshot_id": 5710138199425313569, "commit_ms": 516749.1, "attempts": 1, "conflicts": [], "snap_changed": true, "head_moved_during_commit": true, "catalog_commit_attempts": 3, "internal_retries": 2, "internal_conflicts": 2, "catalog_commit_ms": [492.6, 470.0, 1961.2], "workflow_step_s": 526.018, "workflow_attempts": 1, "commit_policy_s": 1800, "commit_policy_margin_s": 1273.982, "source": "Untruncated R2 batch report + Workflow step timestamps; catalog internal retries are separate from outer attempts/conflicts."}
- **실행 이력**: {"at": "2026-11-30T15:01:31+00:00", "kind": "full_commit_measurement", "table": "identity_edges", "snapshot_id": 6355426824712313156, "commit_ms": 23394.4, "attempts": 1, "conflicts": [], "snap_changed": true, "head_moved_during_commit": true, "catalog_commit_attempts": 2, "internal_retries": 1, "internal_conflicts": 1, "catalog_commit_ms": [428.6, 1494.6], "workflow_step_s": 32.77, "workflow_attempts": 1, "commit_policy_s": 1800, "commit_policy_margin_s": 1767.23, "source": "Untruncated R2 batch report + Workflow step timestamps; catalog internal retries are separate from outer attempts/conflicts."}
- **실행 이력**: {"at": "2026-11-30T15:01:31+00:00", "kind": "truncated_workflow_output_measurement_caveat", "workflow_steps_total": 732, "longest_step_including_truncated_output": "commit events", "longest_step_wall_s": 526.018, "commit_job_internal_s": 516.7491, "note": "Legacy workflow_container_exec.longest_step considers only steps with durationMs visible in API output and omits truncated commit/finalize/plan outputs. The actual longest completed step is commit events; its exact container exec duration/reuse flag is unavailable from truncated API output. Wall time and job commit_ms above are separate direct measurements; no container exec duration is invented."}
- **실행 이력**: {"at": "2026-11-30T15:16:05+00:00", "kind": "postcheck_sql_timeout_resolved", "result": "All 14-day windows, scenario edges and three dense-day distinct checks completed. No completed GDPR work replayed.", "queries": 59, "bytes_scanned": 2441476323, "source": "run-batch-state history per-rewrite peak_memory_mb; dense event units >100 MB read (11), light units <=100 MB (352), matching profile dense/light counts.", "per_unit_peak_memory": {"dense_events": {"units": 11, "peak_memory_mb": 4083.9}, "light_events": {"units": 352, "peak_memory_mb": 719.6}, "identity_edges": {"units": 363, "peak_memory_mb": 195.6}}, "followup_a_from_utc": "2026-12-01T15:48:04.292000+00:00", "followup_b_from_utc": "2026-12-02T00:15:00+00:00", "preservation": "TTL NO_GO retained. Instance preserved; no teardown while NO_GO. A retries every 12 h if PENDING; B proceeds at its due time."}
- **실행 이력**: {"at": "2026-12-02T13:24:59+00:00", "kind": "explicit_user_teardown_authorization", "instruction": "이제 인스턴스 정리하고 잔여 리소스 없는지 확인해줘.", "scope": "hapsu-p4-ej3p8o", "note": "All measurements complete; explicit user cleanup instruction supersedes earlier NO_GO preservation hold. Original TTL failure and all local evidence remain unchanged."}
- **실행 이력**: {"at": "2026-12-02T14:00:12+00:00", "kind": "compaction_pause_elapsed_evidence", "source": "run-batch-state.json: compaction.paused_at and finished_at", "finalized_at": "2026-11-30T13:50:56.235+00:00", "per_table": {"events": {"paused_at": "2026-11-30T10:09:24.354+00:00", "restored": true, "pause_to_finalized_upper_bound_s": 13291.881}, "identity_edges": {"paused_at": "2026-11-30T10:09:30.165+00:00", "restored": true, "pause_to_finalized_upper_bound_s": 13286.07}}, "note": "Upper bound, including manual pause; actual restoration completed inside finalize, not necessarily at finished_at."}
- **실행 이력**: {"at": "2026-12-02T14:00:12+00:00", "kind": "followup_b_workflow_retry_evidence", "source": "followup-b-gdpr-instance.json", "status": "complete", "start": "2026-12-02T00:18:47.145Z", "end": "2026-12-02T02:55:55.540Z", "total_steps": 736, "retried_steps": [{"name": "rewrite events/2026-11-01-1", "success": true, "attempts": 2, "errors": [{"name": "WorkflowInternalError", "message": "Attempt failed due to internal workflows error"}]}, {"name": "rewrite identity_edges/2026-08-31-1", "success": true, "attempts": 2, "errors": [{"name": "WorkflowInternalError", "message": "Attempt failed due to internal workflows error"}]}]}
- **실행 이력**: {"at": "2026-12-02T14:00:12+00:00", "kind": "followup_a_expiry_history", "source": "phase expire.checks", "checks": [{"at": "2026-12-01T15:48:05+00:00", "removed_by_jobs": 1601, "still_in_r2": 1601, "job_orphans": 0}, {"at": "2026-12-02T04:08:53+00:00", "removed_by_jobs": 1601, "still_in_r2": 0, "job_orphans": 0}], "note": "Loader-origin unreferenced objects at the final expiry check were events=48 and identity_edges=12; these were not job orphans. Subsequent whole-instance teardown removed all storage."}
- **실행 이력**: {"at": "2026-12-02T14:00:12+00:00", "kind": "carried_over_target_post_expiry_evidence", "source": "post-sql.json (before Follow-up B) vs recheck1-sql.json (after B and snapshot expiry)", "per_day": {"2026-11-28": {"target_before_b": 9, "target_after_expiry": 0, "target_user_id_null_after_expiry": 0}, "2026-11-29": {"target_before_b": 11, "target_after_expiry": 0, "target_user_id_null_after_expiry": 0}}}
- **실행 이력**: {"at": "2026-12-02T14:00:12+00:00", "kind": "final_pr_evidence_rendering", "measurement_checkout": "34b3b45", "cleanup_cron_fix_deployed": "c08ea4e", "later_main_fixes_not_live_measured": ["6ec9ddf", "c6598aa", "b40f957"], "rendering": "Final reports regenerated with the b40f957 renderer from saved measurements only; no remote execution after teardown. Current longest-step and reuse coverage fields supersede the old summary limitation described in historical notes.", "ttl_inventory": "Final post inventory confirms zero partitions older than the actual cutoff. Required 31-day fixture is a subset of the 36 actual expired days.", "ownership": "Work-plan P4 is PoC 3. Its dedicated p4-labeled instance was created by this execution; no PoC 4 or pre-existing instance was removed."}
- **컴팩션 하네스 복구 개입**: True (단계별: {"setup": {"compaction_backstop_used": true, "status": "not_needed"}, "run": {"compaction_backstop_used": false, "status": "not_needed"}, "expire": {"compaction_backstop_used": false, "status": null}, "followup_b": {"compaction_backstop_used": false, "status": "not_needed"}, "recheck": {"compaction_backstop_used": false, "status": "not_needed"}})
- **후속 확인 상태**: 후속 A(스냅샷 만료·재조회) **PASS** / 후속 B(Pipelines 파일 재작성) **PASS**
- **판정 규칙**: 당일 기준 8항목(1~7, 10)이 모두 통과이면 후속 A·B 대기 중에도 **`PASS_PENDING_FOLLOWUP`**으로 G1 판정 가능. 후속 A·B 중 하나라도 실패하면 전체 판정이 **`NO_GO_POC3`**로 전환됨.
- 항목: 전체 PASS 8 / WARN 2 / FAIL 1 / 대기 0 / 판정 불가 0 (당일: PASS 5·WARN 2·FAIL 1·대기 0 / 후속: PASS 3·WARN 0·FAIL 0·대기 0)
- **당일 본 실행** (`run --early`): 48시간 닫힘 규칙으로 미뤄진 파티션(`2026-11-28, 2026-11-29`)은 **후속 확인 B 대상**입니다(인스턴스는 후속 A·B 완료 후 정리).
- 프로파일: `scaled` (100M events/month file layout; 12 days at full 100M/month byte density, the rest at ~5%), 설정일 S = 2026-11-29, 생성 2026-12-02T14:00:12+00:00

| # | 구분 | 통과 기준 | 판정 | 실측 요약 | 기준 |
|---|---|---|---|---|---|
| 1 | 당일 | TTL: 365일 초과 파티션 메타데이터 드롭 (events + identity_edges) < 30초 | **FAIL** | {"job_exec_s": 39.286, "statuses": ["dropped", "dropped"]} | < 30 s, both tables `dropped`, metadata-only |
| 2 | 당일 | 준비 구간 ≥150초 동안 Pipelines 스냅샷 변경(snap_changed=True) 상태에서 2단계 커밋 성공 | **PASS** | {"events": {"prepare_window_s": 12561.5, "pipelines_commits_in_window": 151, "snap_changed": true, "commit_ms": 516749.1, "attempts": 1, "conflicts": 0}} | window ≥ 150 s, snap_changed=True, committed |
| 3 | 당일 | 365일 활동 유저 1명 삭제 (PostHog 식별 후 user_id IS NULL 행 포함) | **PASS** | {"target_rows_before": 2551, "target_user_id_null_before": 1745, "target_rows_left_in_rewritten_partitions": 0} | 대상 행 0 (재작성한 파티션 전체), PostHog user_id NULL 행 포함 |
| 4 | 당일 | 공용 기기(익명 ID 1개에 2명 연결): 타 유저 데이터 무손상 | **PASS** | {"shared_anon": {"before": 60, "after": 60}, "other_user_b": {"before": 93, "after": 93}, "tombstones_for_SH": 1} | SH 익명 행·B 행·이웃 N 행 불변, SH→T 묘비, SH→B 유지 |
| 5 | 당일 | 커밋 실패 주입: 고아 파일 0 (자가 정리) | **PASS** | {"final_orphans": 0} | 거부·결과불명 후 정리 시 job 파일 0, 응답 유실 시 참조 파일 손실 0, 최종 고아 0 |
| 6 | 당일 | GDPR 1명 삭제: 총 재작성 GB·소요 시간·피크 메모리 측정 | **WARN** | {"bytes_rewritten_gb": 14.497, "workflow_duration_s": 13403.8, "peak_memory_mb": 4083.9} | 측정 완료; 피크 메모리 < 인스턴스 메모리의 80% (standard-1 4096 MiB) |
| 7 | 당일 | 컴팩션 일시 OFF → 2단계 커밋 → ON (events + identity_edges) | **PASS** | {"service_after_run": {"events": "enabled", "identity_edges": "enabled"}} | before=enabled, 잡 동안 disabled, 종료 후 enabled (서비스에서 재확인) |
| 8 | 후속 A | 스냅샷 만료 후 재조회: 대상 행 0 · 전체 정상 행 수 불변 (부활·중복 없음) | **PASS** | {"after_expiry_confirmed": true, "hours_after_commit": 38.6, "days_changed": 0, "target_rows_left": 0} | 스냅샷 만료 PASS 이후(약 26시간 이후), 재작성 파티션의 일별 행 수 = 커밋 직후, 대상 0, COUNT = COUNT(DISTINCT) 불변 |
| 9 | 후속 A | 스냅샷 만료(1d) 후 R2에서 옛 파일 객체 실제 소멸 | **PASS** | {"hours_after_commit": 38.4, "removed_by_jobs": 1601, "still_in_r2": 0} | 잡이 테이블에서 뺀 파일(GDPR 원본 + TTL 드롭) 중 R2에 남은 것 0, job 고아 0 |
| 10 | 당일 | Workflows + Containers 실행 (작업 계획 8절 결정 7: 긴 exec 생존, 콜드 스타트, 메모리) | **WARN** | {"longest_step": {"name": "commit events", "wall_s": 526.0, "exec_s": null, "job_s": 521.5}, "cold_start_s_gdpr": 5.1, "steps_reusing_container": "726/727"} | 인스턴스 complete, 컨테이너 유실로 인한 재시도 0, 피크 메모리 < 80% |
| 11 | 후속 B | [후속 B] Pipelines가 쓴 당일(S) 파티션 재작성 (S+3 이후) | **PASS** | {"day_s": "2026-11-29", "followup_target_rows": {"before": 9, "user_id_null_before": 6, "after": 0}, "day_s_total_rows": {"before": 2230, "expected_after": 221… | S 파티션 원본이 Pipelines 경유 파일(loader·gdpr 0), 후속 B 대상 행(user_id NULL 포함)·엣지 0, 타 행 불변 |

## TTL: 365일 초과 파티션 메타데이터 드롭 (events + identity_edges) < 30초

판정 **FAIL**. 측정값은 컨테이너 안 잡 프로세스 시간(exec). 콜드 스타트 포함 스텝 시간은 별도 표기

```json
{
  "job_exec_s": 39.286,
  "job_internal_s": 36.6803,
  "step_wall_s_incl_cold_start": 41.248,
  "instance_status": "complete",
  "cutoff_day": "2025-11-30",
  "statuses": [
    "dropped",
    "dropped"
  ],
  "dropped": {
    "hapsu.events": {
      "partitions": 36,
      "rows": 8794751,
      "added_files": null
    },
    "hapsu.identity_edges": {
      "partitions": 36,
      "rows": 227107,
      "added_files": null
    }
  },
  "partitions_older_than_cutoff_left": {
    "events": 0,
    "identity_edges": 0
  },
  "expected_fixture_days": 31,
  "fixture_missing_before": {
    "events": [],
    "identity_edges": []
  },
  "fixture_missing_from_drop": {
    "events": [],
    "identity_edges": []
  }
}
```

## 준비 구간 ≥150초 동안 Pipelines 스냅샷 변경(snap_changed=True) 상태에서 2단계 커밋 성공

판정 **PASS**. events 기준 판정, identity_edges는 함께 기록

```json
{
  "instance_status": "complete",
  "events": {
    "prepare_window_s": 12561.5,
    "pipelines_commits_in_window": 151,
    "snap_changed": true,
    "commit_ms": 516749.1,
    "attempts": 1,
    "conflicts": 0
  },
  "identity_edges": {
    "prepare_window_s": 3749.2,
    "pipelines_commits_in_window": 55,
    "snap_changed": true,
    "commit_ms": 23394.4,
    "attempts": 1,
    "conflicts": 0
  },
  "commit_step_errors": []
}
```

## 365일 활동 유저 1명 삭제 (PostHog 식별 후 user_id IS NULL 행 포함)

판정 **PASS**. 닫힌 파티션(48시간, ≤ 2026-11-27)만 당일 재작성; 미뤄진 파티션(2026-11-28, 2026-11-29: S-2·S-1·S)은 job이 deferred로 보고하며, Pipelines가 쓴 당일(S) 파티션 재작성은 후속 확인 B 대상

```json
{
  "target_rows_before": 2551,
  "target_user_id_null_before": 1745,
  "target_days_before": 401,
  "target_span_days": 401,
  "eligible_through_day": "2026-11-27",
  "target_rows_left_in_rewritten_partitions": 0,
  "target_rows_in_newer_partitions": 20,
  "deferred_rows_reported": 20,
  "deferred_days_for_followup_b": [
    "2026-11-28",
    "2026-11-29"
  ],
  "deferred_partitions_for_followup_b": [
    {
      "table": "events",
      "day": "2026-11-28",
      "matched_rows": 9
    },
    {
      "table": "events",
      "day": "2026-11-29",
      "matched_rows": 11
    },
    {
      "table": "identity_edges",
      "day": "2026-11-29",
      "matched_rows": 1
    }
  ],
  "target_edges_left_in_rewritten_partitions": 0,
  "day_s_rows_via_posthog_adapter": {
    "rows": 24,
    "target_rows": 11,
    "target_user_id_null": 8,
    "target_server_rows": 2,
    "followup_rows": 9,
    "followup_user_id_null": 6,
    "followup_server_rows": 2,
    "day_s_edges": 2,
    "protocols": [
      "posthog"
    ],
    "kinds": [
      "unknown",
      "user"
    ]
  },
  "kept_rows_exact": {
    "days_compared": 363,
    "mismatches": {}
  }
}
```

## 공용 기기(익명 ID 1개에 2명 연결): 타 유저 데이터 무손상

판정 **PASS**.

```json
{
  "shared_anon": {
    "before": 60,
    "after": 60
  },
  "other_user_b": {
    "before": 93,
    "after": 93
  },
  "neighbour": {
    "before": 303,
    "after": 303
  },
  "edge_SH_to_B_kept": true,
  "edge_SH_to_T_left": false,
  "tombstones_for_SH": 1,
  "conflicts_reported": 1
}
```

## 커밋 실패 주입: 고아 파일 0 (자가 정리)

판정 **PASS**. 실제 카탈로그 앞 로컬 TLS 프록시가 job 커밋 요청만 실패시킴(제품 코드 무변경).

```json
{
  "cohort": {
    "user": "poc3-user-inject-r4",
    "anonymous": "poc3-anon-inject-r4",
    "keep": "poc3-user-keep-r4"
  },
  "checks": {
    "reject_proxy_intercepted": true,
    "unknown_proxy_intercepted": true,
    "lost_proxy_forwarded_success": true,
    "reject_failed_not_landed": true,
    "reject_events_files_removed_by_commit": true,
    "reject_all_files_gone_after_abort": true,
    "unknown_failed_not_landed": true,
    "unknown_all_files_gone_after_abort": true,
    "lost_response_landed": true,
    "lost_response_no_referenced_file_deleted": true,
    "batch_finished_after_failures": true,
    "final_orphans_zero": true,
    "inject_user_rows_gone": true,
    "kept_rows_intact": true,
    "compaction_restored": true
  },
  "rounds": [
    {
      "mode": "reject",
      "replacement_objects_written": {
        "events": 3,
        "identity_edges": 0
      },
      "commit_exit": 1,
      "commit_landed": false,
      "objects_after_failure": {
        "events": 0,
        "identity_edges": 0
      },
      "objects_after_abort": {
        "events": 0,
        "identity_edges": 0
      },
      "referenced_replacements": 0,
      "referenced_replacements_missing": 0,
      "marker_objects_after_abort": {
        "events": {
          "count": 0,
          "sizes": [],
          "sample": []
        },
        "identity_edges": {
          "count": 0,
          "sizes": [],
          "sample": []
        }
      },
      "abort_reconcile_attempts": 1,
      "abort_reconcile_seconds": 14.72,
      "proxy_intercepted": [
        {
          "mode": "reject",
          "table": "events",
          "forwarded": false
        },
        {
          "mode": "reject",
          "table": "events",
          "forwarded": false
        },
        {
          "mode": "reject",
          "table": "events",
          "forwarded": false
        },
        {
          "mode": "reject",
          "table": "events",
          "forwarded": false
        },
        {
          "mode": "reject",
          "table": "events",
          "forwarded": false
        },
        {
          "mode": "reject",
          "table": "events",
          "forwarded": false
        },
        {
          "mode": "reject",
          "table": "events",
          "forwarded": false
        },
        {
          "mode": "reject",
          "table": "events",
          "forwarded": false
        },
        {
          "mode": "reject",
          "table": "events",
          "forwarded": false
        },
        {
          "mode": "reject",
          "table": "events",
          "forwarded": false
        }
      ]
    },
    {
      "mode": "unknown",
      "replacement_objects_written": {
        "events": 3,
        "identity_edges": 0
      },
      "commit_exit": 1,
      "commit_landed": false,
      "objects_after_failure": {
        "events": 3,
        "identity_edges": 0
      },
      "objects_after_abort": {
        "events": 0,
        "identity_edges": 0
      },
      "referenced_replacements": 0,
      "referenced_replacements_missing": 0,
      "marker_objects_after_abort": {
        "events": {
          "count": 0,
          "sizes": [],
          "sample": []
        },
        "identity_edges": {
          "count": 0,
          "sizes": [],
          "sample": []
        }
      },
      "abort_reconcile_attempts": 1,
      "abort_reconcile_seconds": 20.57,
      "proxy_intercepted": [
        {
          "mode": "unknown",
          "table": "events",
          "forwarded": false
        }
      ]
    },
    {
      "mode": "lost",
      "replacement_objects_written": {
        "events": 3,
        "identity_edges": 0
      },
      "commit_exit": 1,
      "commit_landed": true,
      "objects_after_failure": {
        "events": 3,
        "identity_edges": 0
      },
      "objects_after_abort": {
        "events": 3,
        "identity_edges": 0
      },
      "referenced_replacements": 3,
      "referenced_replacements_missing": 0,
      "marker_objects_after_abort": {
        "events": {
          "count": 0,
          "sizes": [],
          "sample": []
        },
        "identity_edges": {
          "count": 0,
          "sizes": [],
          "sample": []
        }
      },
      "abort_reconcile_attempts": 1,
      "abort_reconcile_seconds": 8.79,
      "proxy_intercepted": [
        {
          "mode": "lost",
          "table": "events",
          "forwarded": true,
          "upstream_status": 200,
          "response_lost": true
        }
      ]
    }
  ],
  "proxy_intercepted": [
    {
      "mode": "reject",
      "table": "events",
      "forwarded": false
    },
    {
      "mode": "reject",
      "table": "events",
      "forwarded": false
    },
    {
      "mode": "reject",
      "table": "events",
      "forwarded": false
    },
    {
      "mode": "reject",
      "table": "events",
      "forwarded": false
    },
    {
      "mode": "reject",
      "table": "events",
      "forwarded": false
    },
    {
      "mode": "reject",
      "table": "events",
      "forwarded": false
    },
    {
      "mode": "reject",
      "table": "events",
      "forwarded": false
    },
    {
      "mode": "reject",
      "table": "events",
      "forwarded": false
    },
    {
      "mode": "reject",
      "table": "events",
      "forwarded": false
    },
    {
      "mode": "reject",
      "table": "events",
      "forwarded": false
    },
    {
      "mode": "unknown",
      "table": "events",
      "forwarded": false
    },
    {
      "mode": "lost",
      "table": "events",
      "forwarded": true,
      "upstream_status": 200,
      "response_lost": true
    }
  ],
  "abort_attempts": {
    "reject": [
      {
        "batch": "20261130T061740Z-3721ea",
        "owner": "poc3-inject-a9d264cf-reject",
        "at": "2026-11-30T06:50:12+00:00",
        "exit": 0,
        "seconds": 14.71,
        "result": {
          "job": "gdpr",
          "action": "abort",
          "batch_i
```

## GDPR 1명 삭제: 총 재작성 GB·소요 시간·피크 메모리 측정

판정 **WARN**.

```json
{
  "bytes_read_gb": 14.65,
  "bytes_rewritten_gb": 14.497,
  "files_rewritten": {
    "events": 1443,
    "identity_edges": 3
  },
  "files_removed": {
    "events": 1443,
    "identity_edges": 3
  },
  "rows_deleted": {
    "events": 2480,
    "identity_edges": 2
  },
  "rows_tombstoned": {
    "events": 0,
    "identity_edges": 1
  },
  "workflow_duration_s": 13403.8,
  "job_duration_s_sum_of_units": 7809.8,
  "peak_memory_mb": 4083.9,
  "instance_memory_mb": 4096,
  "extrapolation": {
    "per_unit": {
      "dense_units": 11,
      "light_units": 352,
      "dense_mean": {
        "bytes_read": 515005663.0,
        "bytes_written": 514871500.455,
        "wall_s": 57.523,
        "exec_s": 57.276,
        "job_s": 53.271,
        "files_read": 4.0
      },
      "light_mean": {
        "bytes_read": 25092619.491,
        "bytes_written": 25091120.83,
        "wall_s": 17.841,
        "exec_s": 17.675,
        "job_s": 13.696,
        "files_read": 3.974
      },
      "dense_peak_memory_mb": 4083.9,
      "all_peak_memory_mb": 4083.9
    },
    "non_events_rewrite_steps_s": 4050.7,
    "at_100m_per_month": {
      "assumption": "하루 = 측정한 고밀도 하루(100M/월 = 3.3M 행/일, 128MB 목표 파일 4개); 대상 유저 행이 모든 파일에 있음(최악)",
      "rewrite_gb": 187.9,
      "read_gb": 188.0,
      "rewrite_steps_hours": 5.83,
      "total_hours": 6.96,
      "peak_memory_mb": 4083.9,
      "brief_estimate_gb": "90~280"
    }
  }
}
```

## 컴팩션 일시 OFF → 2단계 커밋 → ON (events + identity_edges)

판정 **PASS**.

```json
{
  "events": {
    "before": "enabled",
    "paused": "disabled",
    "after": "enabled",
    "waited_s": 0.9
  },
  "identity_edges": {
    "before": "enabled",
    "paused": "disabled",
    "after": "enabled",
    "waited_s": 0.9
  },
  "service_after_run": {
    "events": "enabled",
    "identity_edges": "enabled"
  }
}
```

## 스냅샷 만료 후 재조회: 대상 행 0 · 전체 정상 행 수 불변 (부활·중복 없음)

판정 **PASS**.

```json
{
  "hours_after_commit": 38.6,
  "after_expiry_confirmed": true,
  "expiry_confirmed_at": "2026-12-02T04:08:53+00:00",
  "days_compared": 360,
  "days_changed": 0,
  "changed_sample": {},
  "target_rows_left": 0,
  "distinct_check": {
    "2025-12-29": {
      "rows": 3333000,
      "distinct_event_ids": 3300000
    },
    "2026-01-28": {
      "rows": 3333000,
      "distinct_event_ids": 3300000
    },
    "2026-02-27": {
      "rows": 3333001,
      "distinct_event_ids": 3300001
    }
  },
  "distinct_changed": {},
  "checks_run": 1
}
```

## 스냅샷 만료(1d) 후 R2에서 옛 파일 객체 실제 소멸

판정 **PASS**.

```json
{
  "hours_after_commit": 38.4,
  "removed_by_jobs": 1601,
  "still_in_r2": 0,
  "job_orphans": 0,
  "per_table": {
    "events": {
      "removed_by_jobs": 1517,
      "still_in_r2": 0,
      "sample_still_in_r2": [],
      "snapshots": 150,
      "oldest_snapshot_age_h": 3.9,
      "job_orphans": 0,
      "job_marker_objects": 0,
      "unreferenced_data_objects": {
        "poc3_loader": 48
      }
    },
    "identity_edges": {
      "removed_by_jobs": 84,
      "still_in_r2": 0,
      "sample_still_in_r2": [],
      "snapshots": 149,
      "oldest_snapshot_age_h": 4.1,
      "job_orphans": 0,
      "job_marker_objects": 0,
      "unreferenced_data_objects": {
        "poc3_loader": 12
      }
    }
  },
  "checks_run": 2
}
```

## Workflows + Containers 실행 (작업 계획 8절 결정 7: 긴 exec 생존, 콜드 스타트, 메모리)

판정 **WARN**.

```json
{
  "instance_status": "complete",
  "job_steps": 731,
  "longest_step": {
    "name": "commit events",
    "wall_s": 526.0,
    "exec_s": null,
    "job_s": 521.5
  },
  "cold_start_s_gdpr": 5.1,
  "cold_start_s_ttl": 2.0,
  "steps_reusing_container": "726/727",
  "steps_reuse_unobserved": 3,
  "steps_retried": [],
  "peak_memory_mb": 4083.9,
  "gdpr_instance_type": "standard-1 (1/2 vCPU, 4 GiB)",
  "ttl_instance_type": "basic (1/4 vCPU, 1 GiB)"
}
```

## [후속 B] Pipelines가 쓴 당일(S) 파티션 재작성 (S+3 이후)

판정 **PASS**. S 파티션의 Pipelines 원본이 S+3 전 자동 컴팩션으로 병합된 상태에서 재작성됨(운영 동일 경로)

```json
{
  "mode": "followup_b",
  "day_s": "2026-11-29",
  "target_user": "poc3-user-followup",
  "workflow_status": "complete",
  "batch_id": "20261202T001851Z-fe747e",
  "carried_over_from_earlier_batch": true,
  "followup_target_rows": {
    "before": 9,
    "user_id_null_before": 6,
    "after": 0
  },
  "followup_target_edges": {
    "before": 1,
    "after": 0
  },
  "day_s_target_T_rows": {
    "before": 11,
    "after": 0
  },
  "other_user_b": {
    "before": 2,
    "after": 2
  },
  "neighbour": {
    "before": 2,
    "after": 2
  },
  "day_s_total_rows": {
    "before": 2230,
    "expected_after": 2210,
    "after": 2210
  },
  "source_file_origins": {
    "events": {
      "total_sources": 1,
      "counts": {
        "pipelines_compacted": 1
      },
      "all_pipelines_origin": true,
      "direct_pipelines_confirmed": 0,
      "compacted_pipelines": 1,
      "non_pipelines_files": [],
      "sample_sources": [
        {
          "file": "__ingest_ts_day=2026-11-29/compacted-00000-01a227fd-f88f-7e31-8506-c534c4e1d22b.parquet",
          "origin": "pipelines_compacted",
          "snapshot_id": 7221576720768748382,
          "snapshot_operation": "replace"
        }
      ]
    },
    "identity_edges": {
      "total_sources": 1,
      "counts": {
        "pipelines_compacted": 1
      },
      "all_pipelines_origin": true,
      "direct_pipelines_confirmed": 0,
      "compacted_pipelines": 1,
      "non_pipelines_files": [],
      "sample_sources": [
        {
          "file": "__ingest_ts_day=2026-11-29/compacted-00000-01a227fd-f4c1-7443-9ff7-28cec96c4844.parquet",
          "origin": "pipelines_compacted",
          "snapshot_id": 6476430771032588078,
          "snapshot_operation": "replace"
        }
      ]
    }
  },
  "compaction_after": {
    "events": "enabled",
    "identity_edges": "enabled"
  }
}
```

## 설정·실행 기록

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
        "files": 1989,
        "bytes": 16853538683,
        "rows": 108469771,
        "upload_s": 15390.9
      },
      "seconds": 7141.6
    },
    "baseline_tables": {
      "events": {
        "snapshot_id": 3328054429842454701,
        "snapshots": 295,
        "files": 1519,
        "records": 103020001,
        "bytes": 15857259619
      },
      "identity_edges": {
        "snapshot_id": 767936447360429912,
        "snapshots": 283,
        "files": 443,
        "records": 2554935,
        "bytes": 168508321
      }
    }
  },
  "run": {
    "early": true,
    "queued": {
      "request_id": "req_01M8NYQPXBN5Q959TNR7YTMQZQ",
      "at": "2026-11-30T10:06:47+00:00",
      "next_run": "2026-12-06T18:37:00Z",
      "eligible_through_day": "2026-12-03"
    },
    "ttl_instance": "poc3-ttl-20261130T100647",
    "gdpr_instance": "poc3-gdpr-20261130T100735",
    "batch": "20261130T100742Z-d05803",
    "tail": {
      "events": {
        "commit_ts_ms": 1796046449764,
        "newer_snapshots": 27
      },
      "identity_edges": {
        "commit_ts_ms": 1796046484292,
        "newer_snapshots": 26
      },
      "waited_s": 3
    },
    "traffic": {
      "batches": 66,
      "ok": 66,
      "errors": 0,
      "events": 594,
      "identifies": 66,
      "statuses": {
        "200": 66
      }
    }
  },
  "followup_b": {
    "queued": {
      "user": "poc3-user-followup",
      "request_id": "req_01M8T1WCHKCGH3FSFFJ4W9B3K7",
      "at": "2026-12-02T00:18:44+00:00",
      "next_run": "2026-12-06T18:37:00Z",
      "eligible_through_day": "2026-12-03"
    },
    "gdpr_instance": "poc3-followup-b-20261202T001844",
    "batch": "20261202T001851Z-fe747e",
    "done_at": "2026-12-02T03:00:13+00:00",
    "traffic": {
      "batches": 810,
      "ok": 810,
      "errors": 0,
      "events": 7290,
      "identifies": 810,
      "statuses": {
        "200": 810
      }
    }
  },
  "teardown": {
    "exit": 0,
    "ok": true,
    "at": "2026-12-02T13:26:23+00:00",
    "leftovers_of_instance": [],
    "result": {
      "ok": true,
      "deleted": [
        "worker      hapsu-p4-ej3p8o-ingest",
        "worker      hapsu-p4-ej3p8o-mcp",
        "worker      hapsu-p4-ej3p8o-cleanup",
        "workflow    hapsu-p4-ej3p8o-cleanup-ttl",
        "workflow    hapsu-p4-ej3p8o-cleanup-gdpr",
        "container   hapsu-p4-ej3p8o-cleanup-gdprcontainer",
        "container   hapsu-p4-ej3p8o-cleanup-cleanupcontainer",
        "do-namespace hapsu-p4-ej3p8o-ingest_WriteKeyQuota",
        "do-namespace hapsu-p4-ej3p8o-cleanup_CleanupContainer",
        "do-namespace hapsu-p4-ej3p8o-cleanup_GdprContainer",
        "pipeline    hapsu_p4_ej3p8o_events_pipeline",
        "pipeline    hapsu_p4_ej3p8o_identity_edges_pipeline",
        "sink        hapsu_p4_ej3p8o_events_sink",
        "sink        hapsu_p4_ej3p8o_identity_edges_sink",
        "stream      hapsu_p4_ej3p8o_events_stream",
        "stream      hapsu_p4_ej3p8o_identity_edges_stream",
        "bucket      hapsu-p4-ej3p8o (catalog active, tables hapsu.events, hapsu.identity_edges)",
        "image       hapsu-p4-ej3p8o-cleanup-cleanupcontainer:99342a07",
        "image       hapsu-p4-ej3p8o-cleanup-cleanupcontainer:d252f5f2",
        "image       hapsu-p4-ej3p8o-cleanup-gdprcontainer:99342a07",
        "image       hapsu-p4-ej3p8o-cleanup-gdprcontainer:d252f5f2"
      ]
    },
    "independent_verification": {
      "at": "2026-12-02T13:26:27+00:00",
      "full_cli_discovery_ok": true,
      "full_cli_leftovers": [],
      "full_cli_verification_errors": [],
      "provision_list_ok": true,
      "owned_resources_by_kind": {
        "buckets": [],
        "pipelines": [],
        "sinks": [],
        "streams": []
      },
      "owned_resources_total": 0,
      "scope": "Only this session instance; other account resources were not modified."
    }
  }
}
```

계정 ID와 토큰은 리포트에 넣지 않습니다. 원시 측정값은 `poc/.state/poc3/<instance>/results/`(git 제외)에 있습니다.
