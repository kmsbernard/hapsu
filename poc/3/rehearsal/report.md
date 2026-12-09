# Hapsu PoC 3 리포트 — 주간 TTL/GDPR 정리 잡

- **판정**: **`PASS_PENDING_FOLLOWUP`** — 당일 기준 모두 통과(G1 판정 가능) — 후속 확인 A(스냅샷 만료·재조회)·B(Pipelines 파일 재작성) 대기 중 (후속 실패 시 전체 판정이 NO_GO_POC3로 전환됨)
- **G1 게이트 판정**: **`REHEARSAL`** — 리허설 실행(소규모): 게이트 판정에 쓰지 않음
- **컴팩션 하네스 복구 개입**: False (단계별: {"setup": {"compaction_backstop_used": false, "status": "not_needed"}, "run": {"compaction_backstop_used": false, "status": "not_needed"}, "expire": {"compaction_backstop_used": false, "status": null}, "recheck": {"compaction_backstop_used": false, "status": "not_needed"}})
- **후속 확인 상태**: 후속 A(스냅샷 만료·재조회) 대기 / 후속 B(Pipelines 파일 재작성) 대기
- **판정 규칙**: 당일 기준 8항목(1~7, 10)이 모두 통과이면 후속 A·B 대기 중에도 **`PASS_PENDING_FOLLOWUP`**으로 G1 판정 가능. 후속 A·B 중 하나라도 실패하면 전체 판정이 **`NO_GO_POC3`**로 전환됨.
- 항목: 전체 PASS 8 / WARN 1 / FAIL 0 / 대기 2 / 판정 불가 0 (당일: PASS 8·WARN 0·FAIL 0·대기 0 / 후속: PASS 0·WARN 1·FAIL 0·대기 2)
- **리허설 실행**입니다(소규모, 대기 생략). 수치는 하네스 동작 확인용이며 게이트 판정에 쓰지 않습니다.
- 프로파일: `rehearsal` (rehearsal: sparse days, ~2k rows per day), 설정일 S = 2026-12-03, 생성 2026-12-03T02:50:17+00:00

| # | 구분 | 통과 기준 | 판정 | 실측 요약 | 기준 |
|---|---|---|---|---|---|
| 1 | 당일 | TTL: 365일 초과 파티션 메타데이터 드롭 (events + identity_edges) < 30초 | **PASS** | {"job_exec_s": 14.874, "statuses": ["dropped", "dropped"]} | < 30 s, both tables `dropped`, metadata-only |
| 2 | 당일 | 준비 구간 ≥150초 동안 Pipelines 스냅샷 변경(snap_changed=True) 상태에서 2단계 커밋 성공 | **PASS** | {"events": {"prepare_window_s": 1275.7, "pipelines_commits_in_window": 19, "snap_changed": true, "commit_ms": 47285.1, "attempts": 1, "conflicts": 0, "head_mov… | window ≥ 150 s, snap_changed=True, committed |
| 3 | 당일 | 365일 활동 유저 1명 삭제 (PostHog 식별 후 user_id IS NULL 행 포함) | **PASS** | {"target_rows_before": 544, "target_user_id_null_before": 362, "target_rows_left_in_rewritten_partitions": 0} | 대상 행 0 (재작성한 파티션 전체), PostHog user_id NULL 행 포함 |
| 4 | 당일 | 공용 기기(익명 ID 1개에 2명 연결): 타 유저 데이터 무손상 | **PASS** | {"shared_anon": {"before": 14, "after": 14}, "other_user_b": {"before": 24, "after": 24}, "tombstones_for_SH": 1} | SH 익명 행·B 행·이웃 N 행 불변, SH→T 묘비, SH→B 유지 |
| 5 | 당일 | 커밋 실패 주입: 고아 파일 0 (자가 정리) | **PASS** | {"final_orphans": 0} | 거부·결과불명 후 정리 시 job 파일 0, 응답 유실 시 참조 파일 손실 0, 최종 고아 0 |
| 6 | 당일 | GDPR 1명 삭제: 총 재작성 GB·소요 시간·피크 메모리 측정 | **PASS** | {"bytes_rewritten_gb": 0.027, "workflow_duration_s": 1411.5, "peak_memory_mb": 199.1} | 측정 완료; 피크 메모리 < 인스턴스 메모리의 80% (standard-1 4096 MiB) |
| 7 | 당일 | 컴팩션 일시 OFF → 2단계 커밋 → ON (events + identity_edges) | **PASS** | {"service_after_run": {"events": "enabled", "identity_edges": "enabled"}} | before=enabled, 잡 동안 disabled, 종료 후 enabled (서비스에서 재확인) |
| 8 | 후속 A | 스냅샷 만료 후 재조회: 대상 행 0 · 전체 정상 행 수 불변 (부활·중복 없음) | **WARN** | {"after_expiry_confirmed": false, "hours_after_commit": 0.2, "days_changed": 0, "target_rows_left": 0} | 스냅샷 만료 PASS 이후(약 26시간 이후), 재작성 파티션의 일별 행 수 = 커밋 직후, 대상 0, COUNT = COUNT(DISTINCT) 불변 |
| 9 | 후속 A | 스냅샷 만료(1d) 후 R2에서 옛 파일 객체 실제 소멸 | 대기 | {"hours_after_commit": 0.2, "removed_by_jobs": 301, "still_in_r2": 301} | 잡이 테이블에서 뺀 파일(GDPR 원본 + TTL 드롭) 중 R2에 남은 것 0, job 고아 0 |
| 10 | 당일 | Workflows + Containers 실행 (작업 계획 8절 결정 7: 긴 exec 생존, 콜드 스타트, 메모리) | **PASS** | {"longest_step": {"name": "commit events", "wall_s": 54.3, "exec_s": 54.0}, "cold_start_s_gdpr": 1.7, "steps_reusing_container": "152/152"} | 인스턴스 complete, 컨테이너 유실로 인한 재시도 0, 피크 메모리 < 80% |
| 11 | 후속 B | [후속 B] Pipelines가 쓴 당일(S) 파티션 재작성 (S+3 이후) | 대기 | - | S 파티션 원본이 Pipelines 경유 파일(loader·gdpr 0), 후속 B 대상 행(user_id NULL 포함)·엣지 0, 타 행 불변 |

## TTL: 365일 초과 파티션 메타데이터 드롭 (events + identity_edges) < 30초

판정 **PASS**. 측정값은 컨테이너 안 잡 프로세스 시간(exec). 콜드 스타트 포함 스텝 시간은 별도 표기

```json
{
  "job_exec_s": 14.874,
  "job_internal_s": 12.197299999999998,
  "step_wall_s_incl_cold_start": 15.977,
  "instance_status": "complete",
  "cutoff_day": "2025-12-03",
  "statuses": [
    "dropped",
    "dropped"
  ],
  "dropped": {
    "hapsu.events": {
      "partitions": 3,
      "rows": 3488,
      "added_files": null
    },
    "hapsu.identity_edges": {
      "partitions": 3,
      "rows": 1073,
      "added_files": null
    }
  },
  "partitions_older_than_cutoff_left": {
    "events": 0,
    "identity_edges": 0
  },
  "expected_fixture_days": 3,
  "fixture_missing_before": {
    "events": [],
    "identity_edges": []
  },
  "fixture_missing_from_drop": {
    "events": [],
    "identity_edges": []
  },
  "per_table": {
    "hapsu.events": {
      "duration_ms": 11837.7,
      "timings_ms": {
        "load_ms": 689.4,
        "plan_ms": 1025.8,
        "commit_ms": 10122.3
      },
      "manifests": {
        "total": 16,
        "cache_hits": 3,
        "cache_bytes": 387259
      },
      "attempts": 1,
      "conflicts": []
    },
    "hapsu.identity_edges": {
      "duration_ms": 5238.1,
      "timings_ms": {
        "load_ms": 512.6,
        "plan_ms": 903.7,
        "commit_ms": 3821.6
      },
      "manifests": {
        "total": 15,
        "cache_hits": 2,
        "cache_bytes": 108733
      },
      "attempts": 1,
      "conflicts": []
    }
  }
}
```

## 준비 구간 ≥150초 동안 Pipelines 스냅샷 변경(snap_changed=True) 상태에서 2단계 커밋 성공

판정 **PASS**. events 기준 판정, identity_edges는 함께 기록

```json
{
  "instance_status": "complete",
  "events": {
    "prepare_window_s": 1275.7,
    "pipelines_commits_in_window": 19,
    "snap_changed": true,
    "commit_ms": 47285.1,
    "attempts": 1,
    "conflicts": 0,
    "head_moved_during_commit": false,
    "catalog_commit_attempts": 1,
    "internal_retries": 0,
    "internal_conflicts": 0,
    "catalog_commit_ms": [
      1189.1
    ],
    "commit_phase_ms": {
      "data_file_ms": 43624.5,
      "stage_ms": 15.8,
      "producer_commit_ms": 1532.6,
      "transaction_commit_ms": 2112.2
    }
  },
  "identity_edges": {
    "prepare_window_s": 575.8,
    "pipelines_commits_in_window": 8,
    "snap_changed": true,
    "commit_ms": 8014.6,
    "attempts": 1,
    "conflicts": 0,
    "head_moved_during_commit": true,
    "catalog_commit_attempts": 2,
    "internal_retries": 1,
    "internal_conflicts": 1,
    "catalog_commit_ms": [
      466.4,
      1184.7
    ],
    "commit_phase_ms": {
      "data_file_ms": 457.1,
      "stage_ms": 8.9,
      "producer_commit_ms": 1236.7,
      "transaction_commit_ms": 6311.8
    }
  },
  "commit_step_errors": []
}
```

## 365일 활동 유저 1명 삭제 (PostHog 식별 후 user_id IS NULL 행 포함)

판정 **PASS**. 닫힌 파티션(48시간, ≤ 2026-11-30)만 당일 재작성; 미뤄진 파티션(2026-12-01, 2026-12-02, 2026-12-03: S-2·S-1·S)은 job이 deferred로 보고하며, Pipelines가 쓴 당일(S) 파티션 재작성은 후속 확인 B 대상

```json
{
  "target_rows_before": 544,
  "target_user_id_null_before": 362,
  "target_days_before": 79,
  "target_span_days": 401,
  "eligible_through_day": "2026-11-30",
  "target_rows_left_in_rewritten_partitions": 0,
  "target_rows_in_newer_partitions": 29,
  "deferred_rows_reported": 29,
  "deferred_days_for_followup_b": [
    "2026-12-01",
    "2026-12-02",
    "2026-12-03"
  ],
  "deferred_partitions_for_followup_b": [
    {
      "table": "events",
      "day": "2026-12-01",
      "matched_rows": 9
    },
    {
      "table": "events",
      "day": "2026-12-02",
      "matched_rows": 9
    },
    {
      "table": "events",
      "day": "2026-12-03",
      "matched_rows": 11
    },
    {
      "table": "identity_edges",
      "day": "2026-12-03",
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
    "days_compared": 75,
    "mismatches": {}
  }
}
```

## 공용 기기(익명 ID 1개에 2명 연결): 타 유저 데이터 무손상

판정 **PASS**.

```json
{
  "shared_anon": {
    "before": 14,
    "after": 14
  },
  "other_user_b": {
    "before": 24,
    "after": 24
  },
  "neighbour": {
    "before": 67,
    "after": 67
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
    "user": "poc3-user-inject",
    "anonymous": "poc3-anon-inject",
    "keep": "poc3-user-keep"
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
      "abort_reconcile_seconds": 11.23,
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
      "abort_reconcile_attempts": 3,
      "abort_reconcile_seconds": 43.02,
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
      "abort_reconcile_seconds": 8.99,
      "proxy_intercepted": [
        {
          "mode": "lost",
          "table": "events",
          "forwarded": true,
          "upstream_status": 409,
          "response_lost": false,
          "upstream_error": "{\"error\":{\"message\":\"CatalogCommitConflicts, context: { expected: 1158605157024527270, found: 8649499829430236739 } => Requirement failed: Branch or tag `main`'s snapshot has changed\",\"type\":\"CatalogCommitConflicts\",\"code\":409,\"stack\":[\"01a239a6-4163-7192-b794-f104fbe0c830\"]}}"
        },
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
      "fo
```

## GDPR 1명 삭제: 총 재작성 GB·소요 시간·피크 메모리 측정

판정 **PASS**.

```json
{
  "bytes_read_gb": 0.028,
  "bytes_rewritten_gb": 0.027,
  "files_rewritten": {
    "events": 292,
    "identity_edges": 3
  },
  "files_removed": {
    "events": 292,
    "identity_edges": 3
  },
  "rows_deleted": {
    "events": 512,
    "identity_edges": 2
  },
  "rows_tombstoned": {
    "events": 0,
    "identity_edges": 1
  },
  "workflow_duration_s": 1411.5,
  "job_duration_s_sum_of_units": 597.7,
  "peak_memory_mb": 199.1,
  "instance_memory_mb": 4096,
  "extrapolation": {
    "per_unit": {
      "dense_units": 2,
      "light_units": 73,
      "dense_mean": {
        "bytes_read": 2371558.5,
        "bytes_written": 2358058.5,
        "wall_s": 10.627,
        "exec_s": 10.297,
        "job_s": 5.33,
        "files_read": 4.0
      },
      "light_mean": {
        "bytes_read": 307928.384,
        "bytes_written": 306423.616,
        "wall_s": 10.001,
        "exec_s": 9.648,
        "job_s": 4.809,
        "files_read": 3.932
      },
      "dense_peak_memory_mb": 199.1,
      "all_peak_memory_mb": 199.1
    },
    "non_events_rewrite_steps_s": 653.9,
    "at_100m_per_month": {
      "assumption": "하루 = 측정한 고밀도 하루(100M/월 = 3.3M 행/일, 128MB 목표 파일 4개); 대상 유저 행이 모든 파일에 있음(최악)",
      "rewrite_gb": 0.9,
      "read_gb": 0.9,
      "rewrite_steps_hours": 1.08,
      "total_hours": 1.26,
      "peak_memory_mb": 199.1,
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
    "waited_s": 0.8
  },
  "identity_edges": {
    "before": "enabled",
    "paused": "disabled",
    "after": "enabled",
    "waited_s": 1.1
  },
  "service_after_run": {
    "events": "enabled",
    "identity_edges": "enabled"
  }
}
```

## 스냅샷 만료 후 재조회: 대상 행 0 · 전체 정상 행 수 불변 (부활·중복 없음)

판정 **WARN**. 스냅샷 만료 확인 이전 재조회(리허설/조기 실행): 스냅샷 만료 PASS 이후 재실행 필요

```json
{
  "hours_after_commit": 0.2,
  "after_expiry_confirmed": false,
  "expiry_confirmed_at": null,
  "days_compared": 75,
  "days_changed": 0,
  "changed_sample": {},
  "target_rows_left": 0,
  "distinct_check": {
    "2026-01-04": {
      "rows": 20200,
      "distinct_event_ids": 20000
    },
    "2026-06-03": {
      "rows": 20201,
      "distinct_event_ids": 20001
    }
  },
  "distinct_changed": {},
  "checks_run": 1
}
```

## 스냅샷 만료(1d) 후 R2에서 옛 파일 객체 실제 소멸

판정 대기. 만료가 아직 돌지 않음: 12시간 뒤 `expire` 재실행

```json
{
  "hours_after_commit": 0.2,
  "removed_by_jobs": 301,
  "still_in_r2": 301,
  "job_orphans": 0,
  "per_table": {
    "events": {
      "removed_by_jobs": 295,
      "still_in_r2": 295,
      "sample_still_in_r2": [
        "__r2_data_catalog/01a2399e-9474-7e12-a3de-d8af0faa39f5/01a2399e-bcae-77e0-b103-9149130828b8/data/poc3-load-2025-10-29-0-0aae1544.parquet",
        "__r2_data_catalog/01a2399e-9474-7e12-a3de-d8af0faa39f5/01a2399e-bcae-77e0-b103-9149130828b8/data/poc3-load-2025-11-08-0-552e5a76.parquet",
        "__r2_data_catalog/01a2399e-9474-7e12-a3de-d8af0faa39f5/01a2399e-bcae-77e0-b103-9149130828b8/data/poc3-load-2025-11-18-0-3f9c6520.parquet"
      ],
      "snapshots": 50,
      "oldest_snapshot_age_h": 0.8,
      "job_orphans": 0,
      "job_marker_objects": 0,
      "unreferenced_data_objects": {}
    },
    "identity_edges": {
      "removed_by_jobs": 6,
      "still_in_r2": 6,
      "sample_still_in_r2": [
        "__r2_data_catalog/01a2399e-9474-7e12-a3de-d8af0faa39f5/01a2399e-9608-70d3-8ad6-059566d915fb/data/poc3-load-2025-10-29-87fefd17.parquet",
        "__r2_data_catalog/01a2399e-9474-7e12-a3de-d8af0faa39f5/01a2399e-9608-70d3-8ad6-059566d915fb/data/poc3-load-2025-11-08-8295e724.parquet",
        "__r2_data_catalog/01a2399e-9474-7e12-a3de-d8af0faa39f5/01a2399e-9608-70d3-8ad6-059566d915fb/data/poc3-load-2025-11-18-4f5c13c9.parquet"
      ],
      "snapshots": 48,
      "oldest_snapshot_age_h": 0.8,
      "job_orphans": 0,
      "job_marker_objects": 0,
      "unreferenced_data_objects": {}
    }
  },
  "checks_run": 1
}
```

## Workflows + Containers 실행 (작업 계획 8절 결정 7: 긴 exec 생존, 콜드 스타트, 메모리)

판정 **PASS**.

```json
{
  "instance_status": "complete",
  "job_steps": 153,
  "longest_step": {
    "name": "commit events",
    "wall_s": 54.3,
    "exec_s": 54.0
  },
  "cold_start_s_gdpr": 1.7,
  "cold_start_s_ttl": 1.1,
  "steps_reusing_container": "152/152",
  "steps_retried": [],
  "peak_memory_mb": 199.1,
  "gdpr_instance_type": "standard-1 (1/2 vCPU, 4 GiB)",
  "ttl_instance_type": "basic (1/4 vCPU, 1 GiB)"
}
```

## [후속 B] Pipelines가 쓴 당일(S) 파티션 재작성 (S+3 이후)

판정 대기. S+3(2026-12-06T00:15:00+00:00) 이후 `poc3 followup-b` 실행

## 설정·실행 기록

```json
{
  "setup": {
    "cf_init": {
      "seconds": 112.9,
      "cli_total_seconds": 112.697,
      "steps": [
        {
          "id": "bucket",
          "status": "created",
          "seconds": 3.639
        },
        {
          "id": "catalog",
          "status": "created",
          "seconds": 1.827
        },
        {
          "id": "compaction",
          "status": "created",
          "seconds": 1.862
        },
        {
          "id": "snapshot_expiration",
          "status": "created",
          "seconds": 2.049
        },
        {
          "id": "stream_events",
          "status": "created",
          "seconds": 2.782
        },
        {
          "id": "sink_events",
          "status": "created",
          "seconds": 2.584
        },
        {
          "id": "pipeline_events",
          "status": "created",
          "seconds": 3.501
        },
        {
          "id": "stream_identity_edges",
          "status": "created",
          "seconds": 2.825
        },
        {
          "id": "sink_identity_edges",
          "status": "created",
          "seconds": 2.066
        },
        {
          "id": "pipeline_identity_edges",
          "status": "created",
          "seconds": 4.72
        },
        {
          "id": "deploy_ingest",
          "status": "deployed",
          "seconds": 5.498
        },
        {
          "id": "deploy_mcp",
          "status": "deployed",
          "seconds": 7.07
        },
        {
          "id": "deploy_cleanup",
          "status": "deployed",
          "seconds": 64.601
        },
        {
          "id": "verify",
          "status": "verified",
          "seconds": 5.051
        }
      ]
    },
    "load": {
      "stats": {
        "files": 381,
        "bytes": 29158457,
        "rows": 159240,
        "upload_s": 143.4
      },
      "seconds": 134.1
    },
    "baseline_tables": {
      "events": {
        "snapshot_id": 3866841376541984876,
        "snapshots": 16,
        "files": 315,
        "records": 159715,
        "bytes": 28837582
      },
      "identity_edges": {
        "snapshot_id": 4303378598499362811,
        "snapshots": 14,
        "files": 87,
        "records": 5316,
        "bytes": 779589
      }
    }
  },
  "run": {
    "early": true,
    "queued": {
      "request_id": "req_01M8WTT3N31DH72V0XH3F15A8S",
      "at": "2026-12-03T02:12:53+00:00",
      "next_run": "2026-12-06T18:37:00Z",
      "eligible_through_day": "2026-12-03"
    },
    "ttl_instance": "poc3-ttl-20261203T021253",
    "gdpr_instance": "poc3-gdpr-20261203T021325",
    "batch": "20261203T021333Z-6a5e27",
    "tail": {
      "events": {
        "commit_ts_ms": 1796265364681,
        "newer_snapshots": 7
      },
      "identity_edges": {
        "commit_ts_ms": 1796265379685,
        "newer_snapshots": 6
      },
      "waited_s": 372
    },
    "traffic": {
      "batches": 167,
      "ok": 167,
      "errors": 0,
      "events": 1503,
      "identifies": 167,
      "statuses": {
        "200": 167
      }
    }
  },
  "followup_b": null,
  "teardown": {
    "exit": 0,
    "ok": true,
    "at": "2026-12-03T02:50:17+00:00",
    "leftovers_of_instance": [],
    "result": {
      "ok": true,
      "deleted": [
        "worker      hapsu-p4-d5jw20-ingest",
        "worker      hapsu-p4-d5jw20-mcp",
        "worker      hapsu-p4-d5jw20-cleanup",
        "workflow    hapsu-p4-d5jw20-cleanup-ttl",
        "workflow    hapsu-p4-d5jw20-cleanup-gdpr",
        "container   hapsu-p4-d5jw20-cleanup-gdprcontainer",
        "container   hapsu-p4-d5jw20-cleanup-cleanupcontainer",
        "do-namespace hapsu-p4-d5jw20-ingest_WriteKeyQuota",
        "do-namespace hapsu-p4-d5jw20-cleanup_CleanupContainer",
        "do-namespace hapsu-p4-d5jw20-cleanup_GdprContainer",
        "pipeline    hapsu_p4_d5jw20_events_pipeline",
        "pipeline    hapsu_p4_d5jw20_identity_edges_pipeline",
        "sink        hapsu_p4_d5jw20_events_sink",
        "sink        hapsu_p4_d5jw20_identity_edges_sink",
        "stream      hapsu_p4_d5jw20_events_stream",
        "stream      hapsu_p4_d5jw20_identity_edges_stream",
        "bucket      hapsu-p4-d5jw20 (catalog active, tables hapsu.events, hapsu.identity_edges)",
        "image       hapsu-p4-d5jw20-cleanup-cleanupcontainer:fd43d9cd",
        "image       hapsu-p4-d5jw20-cleanup-gdprcontainer:fd43d9cd"
      ]
    }
  }
}
```

계정 ID와 토큰은 리포트에 넣지 않습니다. 원시 측정값은 `poc/.state/poc3/<instance>/results/`(git 제외)에 있습니다.
