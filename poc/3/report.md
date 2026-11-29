# Hapsu PoC 3 리포트 — 주간 TTL/GDPR 정리 잡

- **판정**: **`NO_GO_POC3`** — 동시 커밋 외 항목 탈락: 정리 잡 수정 후 재실행
- **G1 게이트 판정**: **`FAIL`** — 탈락 항목 존재 — 수정 후 재실행 필요
- **실행 이력**: {"at": "2026-11-29T14:36:24+00:00", "source_commit": "c9f269a", "kind": "harness_only_recovery", "prior_failure": {"status": "STOPPED", "phase": "setup/fault_injection", "source_commit": "c9f269a79691cda0f4769ae0c5e66db48dff546d", "error_code": "commit_unknown", "error_response": {"job": "gdpr", "action": "plan", "ok": false, "error": "CommitStateUnknownException: events commit unresolved; replacement files and compaction quarantined", "error_code": "commit_unknown", "started_at": "2026-11-29T13:25:45.271+00:00", "finished_at": "2026-11-29T13:25:52.734+00:00"}, "stopped_at_utc": "2026-11-29T13:26:22+00:00", "instance_preserved": true, "bulk_history_load_started": false, "main_run_started": false, "automatic_continuation_stopped": true, "product_code_modified": false, "harness_code_modified": false, "finding": "unknown abort returned exit 0 with status quarantined; the harness proceeded to lost plan, which refused an unresolved events commit. Product reconciliation retains quarantine until it can prove the commit landed or was rejected by a descendant head.", "evidence_limit": "Fault-injection rounds live in a local return value until all rounds finish. The exception prevented saving setup.inject; final orphan and marker counts are unavailable, not zero.", "compaction_backstop_attempted": true, "compaction_backstop_succeeded": false, "backstop_status": "commit_unknown", "source_locations": ["poc/3/harness/phases.py:409", "apps/cleanup/container/src/hapsu_cleanup/gdpr.py:548", "apps/cleanup/container/src/hapsu_cleanup/gdpr_iceberg.py:286"], "sanitized_log_evidence": ["[13:23:34]   gdpr commit [poc3-inject-d869381c-reject]: exit 1 in 143.27s  GdprError: commit of events failed, 3 replacement files removed: CommitRetriesExhausted: commit still conflicting after 2 attempts: CommitFailedException: Commi", "[13:23:59]   gdpr abort [poc3-inject-d869381c-reject]: exit 0 in 17.89s aborted ", "[13:25:25]   gdpr commit [poc3-inject-d869381c-unknown]: exit 1 in 16.0s  CommitStateUnknownException: ServiceFailure: poc3 fault injection (unknown)", "[13:25:42]   gdpr abort [poc3-inject-d869381c-unknown]: exit 0 in 8.04s quarantined ", "[13:25:52]   gdpr plan [poc3-inject-d869381c-lost]: exit 1 in 7.97s  CommitStateUnknownException: events commit unresolved; replacement files and compaction quarantined", "[13:25:52] live traffic stopped: 45/45 batches accepted", "[13:26:01]   gdpr restore-compaction [poc3-backstop-53963876]: exit 1 in 8.15s  CommitStateUnknownException: events commit unresolved; replacement files and compaction quarantined", "[13:26:10]   gdpr restore-compaction [poc3-backstop-1fc0cf7d]: exit 1 in 7.63s  CommitStateUnknownException: events commit unresolved; replacement files and compaction quarantined"]}, "summary": "unknown abort의 quarantined 상태를 기다리지 않아 중단. 기존 이벤트 17행·엣지 1행을 원래 시드와 대조(랜덤 event_id 제외, UTC 표기 정규화)해 일치 확인. 후속 Pipelines 스냅샷의 계보로 거절 증명 가능함을 확인하고 제품 abort로 정상 정리. 시드·큐를 추가하지 않고 동일 인스턴스에서 3라운드 전체 재검증. 제품 코드는 변경하지 않음.", "harness_change…
- **실행 이력**: {"at": "2026-11-29T14:59:25+00:00", "kind": "lost_injection_invalid", "verdict": "NO_GO_POC3", "summary": "lost 주입의 실제 카탈로그 응답이 HTTP 409였으나 프록시가 이를 주입용 502로 덮어썼다. 커밋 반영 후 응답 유실 조건이 성립하지 않아 하네스 판정 NO_GO_POC3. 자동 후속 프로세스 중지 및 setup 정상 인터럽트, 인스턴스 보존. 제품/플랫폼 데이터 손상 판정이 아님.", "evidence": {"commit_exit": 1, "commit_landed": false, "proxy_intercepted": [{"mode": "lost", "table": "events", "forwarded": true, "upstream_status": 409}], "referenced_replacements": 0, "referenced_replacements_missing": 0, "final_job_orphans_at_injection_end": 0, "final_job_marker_objects_at_injection_end": 0, "injection_rows_after": {"inject_target": 0, "inject_keep": 9}, "compaction_final": {"events": "enabled", "identity_edges": "enabled"}}, "evidence_limit": "상류 409 응답 본문은 기존 프록시가 저장하지 않아 복원할 수 없음. 주입용 502와 원래 409를 구분해 보고. 고아 0은 장애 주입 종료 시점의 job 파일 기준이며, 적재 중단 청크의 loader 파일은 포함하지 않음.", "detection": "setup은 장애 주입 직후 통과 기준을 평가하지 않고 적재를 시작했다. 상태 확인 중 saved lost 결과를 발견하여 report 명령으로 NO_GO를 확인하고 중지했다.", "loaded_days_committed": 59, "load_stats_last_completed_chunk": {"files": 202, "bytes": 1463117968, "rows": 9549606, "upload_s": 1985.4}, "main_run_and_followups_started": false, "remaining_work": "lost 프록시는 성공한 upstream 응답만 유실시켜야 하며 409는 원문 그대로 전달해야 한다. setup은 주입 판정 실패 시 bulk load 전에 중단해야 한다. 사용자 지시 전 재실행/수정/teardown 없음."}
- **컴팩션 하네스 복구 개입**: False (단계별: {"setup": {"compaction_backstop_used": false, "status": "not_needed"}})
- **후속 확인 상태**: 후속 A(스냅샷 만료·재조회) 대기 / 후속 B(Pipelines 파일 재작성) 대기
- **판정 규칙**: 당일 기준 8항목(1~7, 10)이 모두 통과이면 후속 A·B 대기 중에도 **`PASS_PENDING_FOLLOWUP`**으로 G1 판정 가능. 후속 A·B 중 하나라도 실패하면 전체 판정이 **`NO_GO_POC3`**로 전환됨.
- 항목: 전체 PASS 0 / WARN 0 / FAIL 1 / 대기 10 / 판정 불가 0 (당일: PASS 0·WARN 0·FAIL 1·대기 7 / 후속: PASS 0·WARN 0·FAIL 0·대기 3)
- 프로파일: `scaled` (100M events/month file layout; 12 days at full 100M/month byte density, the rest at ~5%), 설정일 S = 2026-11-29, 생성 2026-11-29T14:59:25+00:00

| # | 구분 | 통과 기준 | 판정 | 실측 요약 | 기준 |
|---|---|---|---|---|---|
| 1 | 당일 | TTL: 365일 초과 파티션 메타데이터 드롭 (events + identity_edges) < 30초 | 대기 | - | < 30 s |
| 2 | 당일 | 준비 구간 ≥150초 동안 Pipelines 스냅샷 변경(snap_changed=True) 상태에서 2단계 커밋 성공 | 대기 | - | window ≥ 150 s, snap_changed=True, committed |
| 3 | 당일 | 365일 활동 유저 1명 삭제 (PostHog 식별 후 user_id IS NULL 행 포함) | 대기 | - | 대상 행 0 (재작성한 파티션 전체), PostHog user_id NULL 행 포함 |
| 4 | 당일 | 공용 기기(익명 ID 1개에 2명 연결): 타 유저 데이터 무손상 | 대기 | - | SH 익명 행·B 행·이웃 N 행 불변, SH→T 묘비, SH→B 유지 |
| 5 | 당일 | 커밋 실패 주입: 고아 파일 0 (자가 정리) | **FAIL** | {"final_orphans": 0} | 거부·결과불명 후 정리 시 job 파일 0, 응답 유실 시 참조 파일 손실 0, 최종 고아 0 |
| 6 | 당일 | GDPR 1명 삭제: 총 재작성 GB·소요 시간·피크 메모리 측정 | 대기 | - | 측정 완료; 피크 메모리 < 인스턴스 메모리의 80% (standard-1 4096 MiB) |
| 7 | 당일 | 컴팩션 일시 OFF → 2단계 커밋 → ON (events + identity_edges) | 대기 | - | before=enabled, 잡 동안 disabled, 종료 후 enabled (서비스에서 재확인) |
| 8 | 후속 A | 스냅샷 만료 후 재조회: 대상 행 0 · 전체 정상 행 수 불변 (부활·중복 없음) | 대기 | - | 스냅샷 만료 PASS 이후(약 26시간 이후), 재작성 파티션의 일별 행 수 = 커밋 직후, 대상 0, COUNT = COUNT(DISTINCT) 불변 |
| 9 | 후속 A | 스냅샷 만료(1d) 후 R2에서 옛 파일 객체 실제 소멸 | 대기 | - | 잡이 테이블에서 뺀 파일(GDPR 원본 + TTL 드롭) 중 R2에 남은 것 0, job 고아 0 |
| 10 | 당일 | Workflows + Containers 실행 (작업 계획 8절 결정 7: 긴 exec 생존, 콜드 스타트, 메모리) | 대기 | - | 인스턴스 complete, 컨테이너 유실로 인한 재시도 0, 피크 메모리 < 80% |
| 11 | 후속 B | [후속 B] Pipelines가 쓴 당일(S) 파티션 재작성 (S+3 이후) | 대기 | - | S 파티션 원본이 Pipelines 경유 파일(loader·gdpr 0), 후속 B 대상 행(user_id NULL 포함)·엣지 0, 타 행 불변 |

## TTL: 365일 초과 파티션 메타데이터 드롭 (events + identity_edges) < 30초

판정 대기.

## 준비 구간 ≥150초 동안 Pipelines 스냅샷 변경(snap_changed=True) 상태에서 2단계 커밋 성공

판정 대기.

## 365일 활동 유저 1명 삭제 (PostHog 식별 후 user_id IS NULL 행 포함)

판정 대기.

## 공용 기기(익명 ID 1개에 2명 연결): 타 유저 데이터 무손상

판정 대기.

## 커밋 실패 주입: 고아 파일 0 (자가 정리)

판정 **FAIL**. 실제 카탈로그 앞 로컬 TLS 프록시가 job 커밋 요청만 실패시킴(제품 코드 무변경).

```json
{
  "checks": {
    "reject_proxy_intercepted": true,
    "unknown_proxy_intercepted": true,
    "lost_proxy_forwarded_success": false,
    "reject_failed_not_landed": true,
    "reject_events_files_removed_by_commit": true,
    "reject_all_files_gone_after_abort": true,
    "unknown_failed_not_landed": true,
    "unknown_all_files_gone_after_abort": true,
    "lost_response_landed": false,
    "lost_response_no_referenced_file_deleted": false,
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
      "abort_reconcile_seconds": 11.87,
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
      "abort_reconcile_attempts": 2,
      "abort_reconcile_seconds": 29.14,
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
      "abort_reconcile_seconds": 15.96,
      "proxy_intercepted": [
        {
          "mode": "lost",
          "table": "events",
          "forwarded": true,
          "upstream_status": 409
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
      "upstream_status": 409
    }
  ],
  "abort_attempts": {
    "reject": [
      {
        "batch": "20261129T131959Z-822850",
        "owner": "poc3-inject-7d74ff19-reject",
        "at": "2026-11-29T14:41:13+00:00",
        "exit": 0,
        "seconds": 11.87,
        "result": {
          "job": "gdpr",
          "action": "abort",
          "batch_id": "20261129T131959Z-822850",
          "ok": true,
          "status": "aborted",
          "orphans_removed": {
            "events": 0,
            "identity_edges": 0
          }
```

## GDPR 1명 삭제: 총 재작성 GB·소요 시간·피크 메모리 측정

판정 대기.

## 컴팩션 일시 OFF → 2단계 커밋 → ON (events + identity_edges)

판정 대기.

## 스냅샷 만료 후 재조회: 대상 행 0 · 전체 정상 행 수 불변 (부활·중복 없음)

판정 대기.

## 스냅샷 만료(1d) 후 R2에서 옛 파일 객체 실제 소멸

판정 대기.

## Workflows + Containers 실행 (작업 계획 8절 결정 7: 긴 exec 생존, 콜드 스타트, 메모리)

판정 대기.

## [후속 B] Pipelines가 쓴 당일(S) 파티션 재작성 (S+3 이후)

판정 대기. S+3(2026-12-02T00:15:00+00:00) 이후 `poc3 followup-b` 실행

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

계정 ID와 토큰은 리포트에 넣지 않습니다. 원시 측정값은 `poc/.state/poc3/<instance>/results/`(git 제외)에 있습니다.
