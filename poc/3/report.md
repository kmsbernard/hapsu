# Hapsu PoC 3 리포트 — 주간 TTL/GDPR 정리 잡

> **실행 중단 — setup 장애 주입, `commit_unknown` (2026-11-29 13:26 UTC).** 인스턴스 `hapsu-p4-ej3p8o`를 보존했고 자동 후속 실행은 중단했다. 대량 적재·당일 본 실행·A/B는 미실시. 아래 `PENDING`은 하네스의 미완료 표시이며, PoC 최종 코드나 G1 판정이 아니다.

## 중단 원인과 보존 증거

- 1차 `reject`: events 커밋이 의도한 실패로 종료(143.27초), 대체 파일 3개 제거 메시지, abort 종료 코드 0(`aborted`, 17.89초).
- 2차 `unknown`: 의도한 `CommitStateUnknownException` 발생(16.0초). abort는 종료 코드 0이지만 상태가 `quarantined`(8.04초)였다.
- 3차 `lost`: plan이 `commit_unknown`으로 거부돼 주입을 시작하지 못했다. 오류: `events commit unresolved; replacement files and compaction quarantined`.
- 제품 코드는 커밋의 반영 또는 후속 head에 의한 거절을 입증하기 전까지 파일·컴팩션 격리를 유지한다. 하네스는 `abort`의 종료 코드와 `ok`만 보고 `quarantined` 상태에서도 다음 라운드로 진행한다. 이 상태 처리의 불일치는 코드에서 확인했다. 플랫폼 동시 커밋 실패나 데이터 손상으로 판정하지 않는다.
- 컴팩션 복구 backstop 두 차례도 같은 오류로 거부됐다. `compaction_backstop_used=false`는 복구 성공을 의미하지 않는다. 격리를 강제로 해제하지 않았다.
- 트래픽은 수용 45/45 배치 후 정지했다. 제품·하네스 코드 수정, 재실행, teardown은 하지 않았다.
- 장애 주입 중간 결과는 함수 반환 전 로컬 변수에만 있어 예외 시 `setup.inject`에 보존되지 않는다. 따라서 3라운드 최종 고아 파일·디렉터리 표시 객체 수와 정확성 결과는 **미측정**이다.
- 365일 커밋 시간/내부 재시도·충돌/카탈로그 시간, 워크플로 총 시간·스텝 수, 밀집/일반 파티션 시간·메모리, 컨테이너 재사용·유실, 삭제·공용 기기 정확성은 본 실행 전 중단으로 모두 **미측정**이다.
- 다음 조치는 격리 상태를 존중하도록 장애 주입 하네스의 후속 스냅샷 확인·재조정 절차를 검토하는 것이다. 현재 자동 재시작은 비활성 상태다.

원문 오류 응답과 해당 시점의 정제된 로그는 `report.json.execution_interruption`에 보존했다.

---

- **판정**: **`PENDING`** — 당일 본 실행(setup·run)의 남은 단계를 실행하면 G1 판정 가능
- **G1 게이트 판정**: **`PENDING`** — 당일 본 실행 미완료 — setup/run 완료 후 G1 판정
- **컴팩션 하네스 복구 개입**: False (단계별: {"setup": {"compaction_backstop_used": false, "status": "commit_unknown"}})
- **후속 확인 상태**: 후속 A(스냅샷 만료·재조회) 대기 / 후속 B(Pipelines 파일 재작성) 대기
- **판정 규칙**: 당일 기준 8항목(1~7, 10)이 모두 통과이면 후속 A·B 대기 중에도 **`PASS_PENDING_FOLLOWUP`**으로 G1 판정 가능. 후속 A·B 중 하나라도 실패하면 전체 판정이 **`NO_GO_POC3`**로 전환됨.
- 항목: 전체 PASS 0 / WARN 0 / FAIL 0 / 대기 11 / 판정 불가 0 (당일: PASS 0·WARN 0·FAIL 0·대기 8 / 후속: PASS 0·WARN 0·FAIL 0·대기 3)
- 프로파일: `scaled` (100M events/month file layout; 12 days at full 100M/month byte density, the rest at ~5%), 설정일 S = 2026-11-29, 생성 2026-11-29T14:23:53+00:00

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
