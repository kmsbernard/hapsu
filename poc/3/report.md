# Hapsu PoC 3 리포트 — 주간 TTL/GDPR 정리 잡

- **판정**: **`PENDING`** — 당일 본 실행(setup·run)의 남은 단계를 실행하면 G1 판정 가능
- **G1 게이트 판정**: **`PENDING`** — 당일 본 실행 미완료 — setup/run 완료 후 G1 판정
- **실행 이력**: {"at": "2026-11-29T14:36:24+00:00", "source_commit": "c9f269a", "kind": "harness_only_recovery", "prior_failure": {"status": "STOPPED", "phase": "setup/fault_injection", "source_commit": "c9f269a79691cda0f4769ae0c5e66db48dff546d", "error_code": "commit_unknown", "error_response": {"job": "gdpr", "action": "plan", "ok": false, "error": "CommitStateUnknownException: events commit unresolved; replacement files and compaction quarantined", "error_code": "commit_unknown", "started_at": "2026-11-29T13:25:45.271+00:00", "finished_at": "2026-11-29T13:25:52.734+00:00"}, "stopped_at_utc": "2026-11-29T13:26:22+00:00", "instance_preserved": true, "bulk_history_load_started": false, "main_run_started": false, "automatic_continuation_stopped": true, "product_code_modified": false, "harness_code_modified": false, "finding": "unknown abort returned exit 0 with status quarantined; the harness proceeded to lost plan, which refused an unresolved events commit. Product reconciliation retains quarantine until it can prove the commit landed or was rejected by a descendant head.", "evidence_limit": "Fault-injection rounds live in a local return value until all rounds finish. The exception prevented saving setup.inject; final orphan and marker counts are unavailable, not zero.", "compaction_backstop_attempted": true, "compaction_backstop_succeeded": false, "backstop_status": "commit_unknown", "source_locations": ["poc/3/harness/phases.py:409", "apps/cleanup/container/src/hapsu_cleanup/gdpr.py:548", "apps/cleanup/container/src/hapsu_cleanup/gdpr_iceberg.py:286"], "sanitized_log_evidence": ["[13:23:34]   gdpr commit [poc3-inject-d869381c-reject]: exit 1 in 143.27s  GdprError: commit of events failed, 3 replacement files removed: CommitRetriesExhausted: commit still conflicting after 2 attempts: CommitFailedException: Commi", "[13:23:59]   gdpr abort [poc3-inject-d869381c-reject]: exit 0 in 17.89s aborted ", "[13:25:25]   gdpr commit [poc3-inject-d869381c-unknown]: exit 1 in 16.0s  CommitStateUnknownException: ServiceFailure: poc3 fault injection (unknown)", "[13:25:42]   gdpr abort [poc3-inject-d869381c-unknown]: exit 0 in 8.04s quarantined ", "[13:25:52]   gdpr plan [poc3-inject-d869381c-lost]: exit 1 in 7.97s  CommitStateUnknownException: events commit unresolved; replacement files and compaction quarantined", "[13:25:52] live traffic stopped: 45/45 batches accepted", "[13:26:01]   gdpr restore-compaction [poc3-backstop-53963876]: exit 1 in 8.15s  CommitStateUnknownException: events commit unresolved; replacement files and compaction quarantined", "[13:26:10]   gdpr restore-compaction [poc3-backstop-1fc0cf7d]: exit 1 in 7.63s  CommitStateUnknownException: events commit unresolved; replacement files and compaction quarantined"]}, "summary": "unknown abort의 quarantined 상태를 기다리지 않아 중단. 기존 이벤트 17행·엣지 1행을 원래 시드와 대조(랜덤 event_id 제외, UTC 표기 정규화)해 일치 확인. 후속 Pipelines 스냅샷의 계보로 거절 증명 가능함을 확인하고 제품 abort로 정상 정리. 시드·큐를 추가하지 않고 동일 인스턴스에서 3라운드 전체 재검증. 제품 코드는 변경하지 않음.", "harness_change…
- **컴팩션 하네스 복구 개입**: False (단계별: {"setup": {"compaction_backstop_used": false, "status": "commit_unknown"}})
- **후속 확인 상태**: 후속 A(스냅샷 만료·재조회) 대기 / 후속 B(Pipelines 파일 재작성) 대기
- **판정 규칙**: 당일 기준 8항목(1~7, 10)이 모두 통과이면 후속 A·B 대기 중에도 **`PASS_PENDING_FOLLOWUP`**으로 G1 판정 가능. 후속 A·B 중 하나라도 실패하면 전체 판정이 **`NO_GO_POC3`**로 전환됨.
- 항목: 전체 PASS 0 / WARN 0 / FAIL 0 / 대기 11 / 판정 불가 0 (당일: PASS 0·WARN 0·FAIL 0·대기 8 / 후속: PASS 0·WARN 0·FAIL 0·대기 3)
- 프로파일: `scaled` (100M events/month file layout; 12 days at full 100M/month byte density, the rest at ~5%), 설정일 S = 2026-11-29, 생성 2026-11-29T14:37:31+00:00

| # | 구분 | 통과 기준 | 판정 | 실측 요약 | 기준 |
|---|---|---|---|---|---|
| 1 | 당일 | TTL: 365일 초과 파티션 메타데이터 드롭 (events + identity_edges) < 30초 | 대기 | - | < 30 s |
| 2 | 당일 | 준비 구간 ≥150초 동안 Pipelines 스냅샷 변경(snap_changed=True) 상태에서 2단계 커밋 성공 | 대기 | - | window ≥ 150 s, snap_changed=True, committed |
| 3 | 당일 | 365일 활동 유저 1명 삭제 (PostHog 식별 후 user_id IS NULL 행 포함) | 대기 | - | 대상 행 0 (재작성한 파티션 전체), PostHog user_id NULL 행 포함 |
| 4 | 당일 | 공용 기기(익명 ID 1개에 2명 연결): 타 유저 데이터 무손상 | 대기 | - | SH 익명 행·B 행·이웃 N 행 불변, SH→T 묘비, SH→B 유지 |
| 5 | 당일 | 커밋 실패 주입: 고아 파일 0 (자가 정리) | 대기 | - | 거부·결과불명 후 정리 시 job 파일 0, 응답 유실 시 참조 파일 손실 0, 최종 고아 0 |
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

판정 대기.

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
    "load": {},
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
