# Hapsu PoC 3 리포트 — 주간 TTL/GDPR 정리 잡

- **판정**: **`PENDING`** — 남은 단계(달력 계획 참고)를 실행하면 최종 판정
- 항목: PASS 8 / WARN 1 / FAIL 0 / 대기 1 / 판정 불가 0
- **리허설 실행**입니다(소규모, 대기 생략). 수치는 하네스 동작 확인용이며 게이트 판정에 쓰지 않습니다.
- 프로파일: `rehearsal` (rehearsal: sparse days, ~2k rows per day), 설정일 S = 2026-11-29, 생성 2026-11-29T08:59:36+00:00

| # | 통과 기준 | 판정 | 실측 요약 | 기준 |
|---|---|---|---|---|
| 1 | TTL: 365일 초과 파티션 메타데이터 드롭 (events + identity_edges) < 30초 | **PASS** | {"job_exec_s": 24.169, "statuses": ["dropped", "dropped"]} | < 30 s, both tables `dropped`, metadata-only |
| 2 | 준비 구간 ≥150초 동안 Pipelines 스냅샷 변경(snap_changed=True) 상태에서 2단계 커밋 성공 | **PASS** | {"events": {"prepare_window_s": 1790.2, "pipelines_commits_in_window": 26, "snap_changed": true, "commit_ms": 130618.9, "attempts": 1, "conflicts": 0}} | window ≥ 150 s, snap_changed=True, committed |
| 3 | 365일 활동 유저 1명 삭제 (PostHog 식별 후 user_id IS NULL 행 포함) | **PASS** | {"target_rows_before": 544, "target_user_id_null_before": 362, "target_rows_left_in_rewritten_partitions": 0} | 대상 행 0 (재작성한 파티션 전체), PostHog user_id NULL 행 포함 |
| 4 | 공용 기기(익명 ID 1개에 2명 연결): 타 유저 데이터 무손상 | **PASS** | {"shared_anon": {"before": 14, "after": 14}, "other_user_b": {"before": 24, "after": 24}, "tombstones_for_SH": 1} | SH 익명 행·B 행·이웃 N 행 불변, SH→T 묘비, SH→B 유지 |
| 5 | 커밋 실패 주입: 고아 파일 0 (자가 정리) | **PASS** | {"final_orphans": 0} | 거부·결과불명 후 정리 시 job 파일 0, 응답 유실 시 참조 파일 손실 0, 최종 고아 0 |
| 6 | GDPR 1명 삭제: 총 재작성 GB·소요 시간·피크 메모리 측정 | **PASS** | {"bytes_rewritten_gb": 0.027, "workflow_duration_s": 2053.9, "peak_memory_mb": 233.7} | 측정 완료; 피크 메모리 < 인스턴스 메모리의 80% (standard-1 4096 MiB) |
| 7 | 컴팩션 일시 OFF → 2단계 커밋 → ON (events + identity_edges) | **PASS** | {"service_after_run": {"events": "enabled", "identity_edges": "enabled"}} | before=enabled, 잡 동안 disabled, 종료 후 enabled (서비스에서 재확인) |
| 8 | 며칠 뒤 재조회: 대상 행 0 · 전체 정상 행 수 불변 (부활·중복 없음) | **WARN** | {"hours_after_commit": 0.2, "days_changed": 0, "target_rows_left": 0} | 커밋 ≥48시간 뒤, 재작성 파티션의 일별 행 수 = 커밋 직후, 대상 0, COUNT = COUNT(DISTINCT) 불변 |
| 9 | 스냅샷 만료(1d) 후 R2에서 옛 파일 객체 실제 소멸 | 대기 | {"hours_after_commit": 0.1, "removed_by_jobs": 301, "still_in_r2": 301} | 잡이 테이블에서 뺀 파일(GDPR 원본 + TTL 드롭) 중 R2에 남은 것 0, job 고아 0 |
| 10 | Workflows + Containers 실행 (작업 계획 8절 결정 7: 긴 exec 생존, 콜드 스타트, 메모리) | **PASS** | {"longest_step": {"name": "rewrite events/2026-03-01", "wall_s": 16.8, "exec_s": 16.4}, "cold_start_s_gdpr": 8.2, "steps_reusing_container": "148/148"} | 인스턴스 complete, 컨테이너 유실로 인한 재시도 0, 피크 메모리 < 80% |

## TTL: 365일 초과 파티션 메타데이터 드롭 (events + identity_edges) < 30초

판정 **PASS**. 측정값은 컨테이너 안 잡 프로세스 시간(exec). 콜드 스타트 포함 스텝 시간은 별도 표기

```json
{
  "job_exec_s": 24.169,
  "job_internal_s": 20.109,
  "step_wall_s_incl_cold_start": 26.039,
  "instance_status": "complete",
  "cutoff_day": "2025-11-29",
  "statuses": [
    "dropped",
    "dropped"
  ],
  "dropped": {
    "hapsu.events": {
      "partitions": 3,
      "rows": 3485,
      "added_files": null
    },
    "hapsu.identity_edges": {
      "partitions": 3,
      "rows": 1072,
      "added_files": null
    }
  },
  "partitions_older_than_cutoff_left": {
    "events": 0,
    "identity_edges": 0
  }
}
```

## 준비 구간 ≥150초 동안 Pipelines 스냅샷 변경(snap_changed=True) 상태에서 2단계 커밋 성공

판정 **PASS**. events 기준 판정, identity_edges는 함께 기록

```json
{
  "instance_status": "complete",
  "events": {
    "prepare_window_s": 1790.2,
    "pipelines_commits_in_window": 26,
    "snap_changed": true,
    "commit_ms": 130618.9,
    "attempts": 1,
    "conflicts": 0
  },
  "identity_edges": {
    "prepare_window_s": 793.3,
    "pipelines_commits_in_window": 12,
    "snap_changed": true,
    "commit_ms": 6119.2,
    "attempts": 1,
    "conflicts": 0
  },
  "commit_step_errors": []
}
```

## 365일 활동 유저 1명 삭제 (PostHog 식별 후 user_id IS NULL 행 포함)

판정 **PASS**. 닫힌 파티션(48시간)만 재작성; 더 새 파티션의 행은 job이 deferred로 보고하고 다음 주 배치가 처리

```json
{
  "target_rows_before": 544,
  "target_user_id_null_before": 362,
  "target_days_before": 79,
  "target_span_days": 401,
  "eligible_through_day": "2026-11-26",
  "target_rows_left_in_rewritten_partitions": 0,
  "target_rows_in_newer_partitions": 29,
  "deferred_rows_reported": 29,
  "target_edges_left_in_rewritten_partitions": 0,
  "day_s_rows_via_posthog_adapter": {
    "rows": 15,
    "target_rows": 11,
    "target_user_id_null": 8,
    "target_server_rows": 2,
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
  "checks": {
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
      }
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
      }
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
      }
    }
  ],
  "final_orphans": 0,
  "final_marker_objects": 0
}
```

## GDPR 1명 삭제: 총 재작성 GB·소요 시간·피크 메모리 측정

판정 **PASS**.

```json
{
  "bytes_read_gb": 0.027,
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
  "workflow_duration_s": 2053.9,
  "job_duration_s_sum_of_units": 1117.0,
  "peak_memory_mb": 233.7,
  "instance_memory_mb": 4096,
  "extrapolation": {
    "per_unit": {
      "dense_units": 2,
      "light_units": 73,
      "dense_mean": {
        "bytes_read": 2359229.0,
        "bytes_written": 2338146.5,
        "wall_s": 15.281,
        "exec_s": 14.951,
        "job_s": 9.309,
        "files_read": 4.0
      },
      "light_mean": {
        "bytes_read": 303733.192,
        "bytes_written": 302266.164,
        "wall_s": 15.102,
        "exec_s": 14.717,
        "job_s": 9.041,
        "files_read": 3.932
      },
      "dense_peak_memory_mb": 233.7,
      "all_peak_memory_mb": 233.7
    },
    "non_events_rewrite_steps_s": 914.3,
    "at_100m_per_month": {
      "assumption": "하루 = 측정한 고밀도 하루(100M/월 = 3.3M 행/일, 128MB 목표 파일 4개); 대상 유저 행이 모든 파일에 있음(최악)",
      "rewrite_gb": 0.9,
      "read_gb": 0.9,
      "rewrite_steps_hours": 1.55,
      "total_hours": 1.8,
      "peak_memory_mb": 233.7,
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

## 며칠 뒤 재조회: 대상 행 0 · 전체 정상 행 수 불변 (부활·중복 없음)

판정 **WARN**. 48시간 이전 재조회는 WARN(리허설)

```json
{
  "hours_after_commit": 0.2,
  "days_compared": 75,
  "days_changed": 0,
  "changed_sample": {},
  "target_rows_left": 0,
  "distinct_check": {
    "2025-12-31": {
      "rows": 20200,
      "distinct_event_ids": 20000
    },
    "2026-05-30": {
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
  "hours_after_commit": 0.1,
  "removed_by_jobs": 301,
  "still_in_r2": 301,
  "job_orphans": 0,
  "per_table": {
    "events": {
      "removed_by_jobs": 295,
      "still_in_r2": 295,
      "sample_still_in_r2": [
        "__r2_data_catalog/01a22655-5670-7141-b863-0567b3af3602/01a22655-5953-7221-9b46-23fb00e4830a/data/poc3-load-2025-10-25-0-d9e5239a.parquet",
        "__r2_data_catalog/01a22655-5670-7141-b863-0567b3af3602/01a22655-5953-7221-9b46-23fb00e4830a/data/poc3-load-2025-11-04-0-81622dfb.parquet",
        "__r2_data_catalog/01a22655-5670-7141-b863-0567b3af3602/01a22655-5953-7221-9b46-23fb00e4830a/data/poc3-load-2025-11-14-0-391d1cb7.parquet"
      ],
      "snapshots": 54,
      "oldest_snapshot_age_h": 0.9,
      "job_orphans": 0,
      "job_marker_objects": 0,
      "unreferenced_data_objects": {}
    },
    "identity_edges": {
      "removed_by_jobs": 6,
      "still_in_r2": 6,
      "sample_still_in_r2": [
        "__r2_data_catalog/01a22655-5670-7141-b863-0567b3af3602/01a22655-589a-7581-a90e-979c3341ace0/data/poc3-load-2025-10-25-6328974a.parquet",
        "__r2_data_catalog/01a22655-5670-7141-b863-0567b3af3602/01a22655-589a-7581-a90e-979c3341ace0/data/poc3-load-2025-11-04-8d670945.parquet",
        "__r2_data_catalog/01a22655-5670-7141-b863-0567b3af3602/01a22655-589a-7581-a90e-979c3341ace0/data/poc3-load-2025-11-14-f5f486bd.parquet"
      ],
      "snapshots": 52,
      "oldest_snapshot_age_h": 0.9,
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
  "job_steps": 149,
  "longest_step": {
    "name": "rewrite events/2026-03-01",
    "wall_s": 16.8,
    "exec_s": 16.4
  },
  "cold_start_s_gdpr": 8.2,
  "cold_start_s_ttl": 1.9,
  "steps_reusing_container": "148/148",
  "steps_retried": [],
  "peak_memory_mb": 233.7,
  "gdpr_instance_type": "standard-1 (1/2 vCPU, 4 GiB)",
  "ttl_instance_type": "basic (1/4 vCPU, 1 GiB)"
}
```

## 설정·실행 기록

```json
{
  "setup": {
    "cf_init": {
      "seconds": 94.8,
      "cli_total_seconds": 94.705,
      "steps": [
        {
          "id": "bucket",
          "status": "created",
          "seconds": 4.83
        },
        {
          "id": "catalog",
          "status": "created",
          "seconds": 4.131
        },
        {
          "id": "compaction",
          "status": "created",
          "seconds": 4.221
        },
        {
          "id": "snapshot_expiration",
          "status": "created",
          "seconds": 4.461
        },
        {
          "id": "stream_events",
          "status": "created",
          "seconds": 4.353
        },
        {
          "id": "sink_events",
          "status": "created",
          "seconds": 4.445
        },
        {
          "id": "pipeline_events",
          "status": "created",
          "seconds": 4.377
        },
        {
          "id": "stream_identity_edges",
          "status": "created",
          "seconds": 4.204
        },
        {
          "id": "sink_identity_edges",
          "status": "created",
          "seconds": 4.377
        },
        {
          "id": "pipeline_identity_edges",
          "status": "created",
          "seconds": 4.552
        },
        {
          "id": "deploy_ingest",
          "status": "deployed",
          "seconds": 7.892
        },
        {
          "id": "deploy_mcp",
          "status": "deployed",
          "seconds": 9.6
        },
        {
          "id": "deploy_cleanup",
          "status": "deployed",
          "seconds": 25.917
        },
        {
          "id": "verify",
          "status": "verified",
          "seconds": 5.501
        }
      ]
    },
    "load": {
      "stats": {
        "files": 381,
        "bytes": 28855542,
        "rows": 159209,
        "upload_s": 165.0
      },
      "seconds": 144.8
    },
    "baseline_tables": {
      "events": {
        "snapshot_id": 910862192997023662,
        "snapshots": 14,
        "files": 313,
        "records": 159585,
        "bytes": 28455596
      },
      "identity_edges": {
        "snapshot_id": 4558313458841009666,
        "snapshots": 12,
        "files": 85,
        "records": 5320,
        "bytes": 766029
      }
    }
  },
  "run": {
    "queued": {
      "request_id": "req_01M8K5XMG1T39FEYY57BPD4000",
      "at": "2026-11-29T08:14:39+00:00",
      "next_run": "2026-11-29T18:37:00Z",
      "eligible_through_day": "2026-11-26"
    },
    "ttl_instance": "poc3-ttl-20261129T081439",
    "gdpr_instance": "poc3-gdpr-20261129T081511",
    "batch": "20261129T081523Z-5e451d",
    "tail": {
      "events": {
        "commit_ts_ms": 1795942080485,
        "newer_snapshots": 8
      },
      "identity_edges": {
        "commit_ts_ms": 1795942096938,
        "newer_snapshots": 6
      },
      "waited_s": 310
    },
    "traffic": {
      "batches": 212,
      "ok": 212,
      "errors": 0,
      "events": 1908,
      "identifies": 212,
      "statuses": {
        "200": 212
      }
    }
  },
  "teardown": {
    "exit": 0,
    "ok": true,
    "at": "2026-11-29T08:59:36+00:00",
    "leftovers_of_instance": [],
    "result": {
      "ok": true,
      "deleted": [
        "worker      hapsu-p4-p9pzf8-ingest",
        "worker      hapsu-p4-p9pzf8-mcp",
        "worker      hapsu-p4-p9pzf8-cleanup",
        "workflow    hapsu-p4-p9pzf8-cleanup-ttl",
        "workflow    hapsu-p4-p9pzf8-cleanup-gdpr",
        "container   hapsu-p4-p9pzf8-cleanup-gdprcontainer",
        "container   hapsu-p4-p9pzf8-cleanup-cleanupcontainer",
        "do-namespace hapsu-p4-p9pzf8-ingest_WriteKeyQuota",
        "do-namespace hapsu-p4-p9pzf8-cleanup_CleanupContainer",
        "do-namespace hapsu-p4-p9pzf8-cleanup_GdprContainer",
        "pipeline    hapsu_p4_p9pzf8_events_pipeline",
        "pipeline    hapsu_p4_p9pzf8_identity_edges_pipeline",
        "sink        hapsu_p4_p9pzf8_events_sink",
        "sink        hapsu_p4_p9pzf8_identity_edges_sink",
        "stream      hapsu_p4_p9pzf8_events_stream",
        "stream      hapsu_p4_p9pzf8_identity_edges_stream",
        "bucket      hapsu-p4-p9pzf8 (catalog active, tables hapsu.events, hapsu.identity_edges)",
        "image       hapsu-p4-p9pzf8-cleanup-cleanupcontainer:f95e1cfd",
        "image       hapsu-p4-p9pzf8-cleanup-gdprcontainer:f95e1cfd"
      ]
    }
  }
}
```

계정 ID와 토큰은 리포트에 넣지 않습니다. 원시 측정값은 `poc/.state/poc3/<instance>/results/`(git 제외)에 있습니다.
