# Hapsu PoC 3 리포트 — 주간 TTL/GDPR 정리 잡

- **판정**: **`PENDING`** — 남은 단계(달력 계획 참고)를 실행하면 최종 판정
- 항목: PASS 7 / WARN 2 / FAIL 0 / 대기 1 / 판정 불가 0
- **리허설 실행**입니다(소규모, 대기 생략). 수치는 하네스 동작 확인용이며 게이트 판정에 쓰지 않습니다.
- 프로파일: `rehearsal` (rehearsal: sparse days, ~2k rows per day), 설정일 S = 2026-11-29, 생성 2026-11-29T05:31:42+00:00

| # | 통과 기준 | 판정 | 실측 요약 | 기준 |
|---|---|---|---|---|
| 1 | TTL: 365일 초과 파티션 메타데이터 드롭 (events + identity_edges) < 30초 | **PASS** | {"job_exec_s": 19.488, "statuses": ["dropped", "dropped"]} | < 30 s, both tables `dropped`, metadata-only |
| 2 | 준비 구간 ≥150초 동안 Pipelines 스냅샷 변경(snap_changed=True) 상태에서 2단계 커밋 성공 | **PASS** | {"events": {"prepare_window_s": 2495.8, "pipelines_commits_in_window": 37, "snap_changed": true, "commit_ms": 68562.0, "attempts": 1, "conflicts": 0}} | window ≥ 150 s, snap_changed=True, committed |
| 3 | 365일 활동 유저 1명 삭제 (PostHog 식별 후 user_id IS NULL 행 포함) | **PASS** | {"target_rows_before": 544, "target_user_id_null_before": 362, "target_rows_left_in_rewritten_partitions": 0} | 대상 행 0 (재작성한 파티션 전체), PostHog user_id NULL 행 포함 |
| 4 | 공용 기기(익명 ID 1개에 2명 연결): 타 유저 데이터 무손상 | **PASS** | {"shared_anon": {"before": 14, "after": 14}, "other_user_b": {"before": 24, "after": 24}, "tombstones_for_SH": 1} | SH 익명 행·B 행·이웃 N 행 불변, SH→T 묘비, SH→B 유지 |
| 5 | 커밋 실패 주입: 고아 파일 0 (자가 정리) | **WARN** | {"final_orphans": 0} | 거부·결과불명 후 정리 시 job 파일 0, 응답 유실 시 참조 파일 손실 0, 최종 고아 0 |
| 6 | GDPR 1명 삭제: 총 재작성 GB·소요 시간·피크 메모리 측정 | **PASS** | {"bytes_rewritten_gb": 0.027, "workflow_duration_s": 3384.7, "peak_memory_mb": 217.0} | 측정 완료; 피크 메모리 < 인스턴스 메모리의 80% (standard-1 4096 MiB) |
| 7 | 컴팩션 일시 OFF → 2단계 커밋 → ON (events + identity_edges) | **PASS** | {"service_after_run": {"events": "enabled", "identity_edges": "enabled"}} | before=enabled, 잡 동안 disabled, 종료 후 enabled (서비스에서 재확인) |
| 8 | 며칠 뒤 재조회: 대상 행 0 · 전체 정상 행 수 불변 (부활·중복 없음) | **WARN** | {"hours_after_commit": 0.3, "days_changed": 0, "target_rows_left": 0} | 커밋 ≥48시간 뒤, 재작성 파티션의 일별 행 수 = 커밋 직후, 대상 0, COUNT = COUNT(DISTINCT) 불변 |
| 9 | 스냅샷 만료(1d) 후 R2에서 옛 파일 객체 실제 소멸 | 대기 | {"hours_after_commit": 0.3, "removed_by_jobs": 301, "still_in_r2": 301} | 잡이 테이블에서 뺀 파일(GDPR 원본 + TTL 드롭) 중 R2에 남은 것 0, job 고아 0 |
| 10 | Workflows + Containers 실행 (작업 계획 8절 결정 7: 긴 exec 생존, 콜드 스타트, 메모리) | **PASS** | {"longest_step": {"name": "commit identity_edges", "wall_s": 660.4, "exec_s": 660.0}, "cold_start_s_gdpr": 5.1, "steps_reusing_container": "148/150"} | 인스턴스 complete, 컨테이너 유실로 인한 재시도 0, 피크 메모리 < 80% |

## TTL: 365일 초과 파티션 메타데이터 드롭 (events + identity_edges) < 30초

판정 **PASS**. 측정값은 컨테이너 안 잡 프로세스 시간(exec). 콜드 스타트 포함 스텝 시간은 별도 표기

```json
{
  "job_exec_s": 19.488,
  "job_internal_s": 17.4031,
  "step_wall_s_incl_cold_start": 21.577,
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
    "prepare_window_s": 2495.8,
    "pipelines_commits_in_window": 37,
    "snap_changed": true,
    "commit_ms": 68562.0,
    "attempts": 1,
    "conflicts": 0
  },
  "identity_edges": {
    "prepare_window_s": 1362.8,
    "pipelines_commits_in_window": 19,
    "snap_changed": true,
    "commit_ms": 4291.4,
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

판정 **WARN**. 실제 카탈로그 앞 로컬 TLS 프록시가 job 커밋 요청만 실패시킴(제품 코드 무변경). Parquet 고아는 0이지만 job 접두사 아래 0바이트 디렉터리 마커 객체 3개가 남음(pyarrow S3 파일시스템이 파일 삭제 후 빈 상위 '디렉터리'를 표시하려고 쓰는 객체로 보임): WARN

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
          "count": 3,
          "sizes": [
            0
          ],
          "sample": [
            "hapsu-gdpr-20261129T041738Z-00c4e4/2026-10-10/",
            "hapsu-gdpr-20261129T041738Z-00c4e4/2026-10-15/",
            "hapsu-gdpr-20261129T041738Z-00c4e4/2026-10-20/"
          ]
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
          "count": 3,
          "sizes": [
            0
          ],
          "sample": [
            "hapsu-gdpr-20261129T041738Z-00c4e4/2026-10-10/",
            "hapsu-gdpr-20261129T041738Z-00c4e4/2026-10-15/",
            "hapsu-gdpr-20261129T041738Z-00c4e4/2026-10-20/"
          ]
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
          "count": 3,
          "sizes": [
            0
          ],
          "sample": [
            "hapsu-gdpr-20261129T041738Z-00c4e4/2026-10-10/",
            "hapsu-gdpr-20261129T041738Z-00c4e4/2026-10-15/",
            "hapsu-gdpr-20261129T041738Z-00c4e4/2026-10-20/"
          ]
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
  "final_marker_objects": 3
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
  "workflow_duration_s": 3384.7,
  "job_duration_s_sum_of_units": 2803.2,
  "peak_memory_mb": 217.0,
  "instance_memory_mb": 4096,
  "extrapolation": {
    "per_unit": {
      "dense_units": 2,
      "light_units": 73,
      "dense_mean": {
        "bytes_read": 2359238.5,
        "bytes_written": 2338147.5,
        "wall_s": 17.084,
        "exec_s": 16.671,
        "job_s": 13.114,
        "files_read": 4.0
      },
      "light_mean": {
        "bytes_read": 303733.562,
        "bytes_written": 302265.452,
        "wall_s": 16.63,
        "exec_s": 16.218,
        "job_s": 12.947,
        "files_read": 3.932
      },
      "dense_peak_memory_mb": 217.0,
      "all_peak_memory_mb": 217.0
    },
    "non_events_rewrite_steps_s": 2130.1,
    "at_100m_per_month": {
      "assumption": "하루 = 측정한 고밀도 하루(100M/월 = 3.3M 행/일, 128MB 목표 파일 4개); 대상 유저 행이 모든 파일에 있음(최악)",
      "rewrite_gb": 0.9,
      "read_gb": 0.9,
      "rewrite_steps_hours": 1.73,
      "total_hours": 2.32,
      "peak_memory_mb": 217.0,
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
    "waited_s": 0.8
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
  "hours_after_commit": 0.3,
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
  "hours_after_commit": 0.3,
  "removed_by_jobs": 301,
  "still_in_r2": 301,
  "job_orphans": 0,
  "per_table": {
    "events": {
      "removed_by_jobs": 295,
      "still_in_r2": 295,
      "sample_still_in_r2": [
        "__r2_data_catalog/01a22583-78c2-7822-83f1-4b9006ec3775/01a22583-7a3f-7f42-8c29-d7b1eb8dc0bf/data/poc3-load-2025-10-25-0-67e82d8f.parquet",
        "__r2_data_catalog/01a22583-78c2-7822-83f1-4b9006ec3775/01a22583-7a3f-7f42-8c29-d7b1eb8dc0bf/data/poc3-load-2025-11-04-0-10e47b98.parquet",
        "__r2_data_catalog/01a22583-78c2-7822-83f1-4b9006ec3775/01a22583-7a3f-7f42-8c29-d7b1eb8dc0bf/data/poc3-load-2025-11-14-0-764850ac.parquet"
      ],
      "snapshots": 73,
      "oldest_snapshot_age_h": 1.2,
      "job_orphans": 0,
      "job_marker_objects": 3,
      "unreferenced_data_objects": {
        "directory_markers": 3
      }
    },
    "identity_edges": {
      "removed_by_jobs": 6,
      "still_in_r2": 6,
      "sample_still_in_r2": [
        "__r2_data_catalog/01a22583-78c2-7822-83f1-4b9006ec3775/01a22583-964f-7032-a4db-03b4f1787a32/data/poc3-load-2025-10-25-2b54d57e.parquet",
        "__r2_data_catalog/01a22583-78c2-7822-83f1-4b9006ec3775/01a22583-964f-7032-a4db-03b4f1787a32/data/poc3-load-2025-11-04-a470f683.parquet",
        "__r2_data_catalog/01a22583-78c2-7822-83f1-4b9006ec3775/01a22583-964f-7032-a4db-03b4f1787a32/data/poc3-load-2025-11-14-0cbc7b65.parquet"
      ],
      "snapshots": 70,
      "oldest_snapshot_age_h": 1.2,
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
  "job_steps": 151,
  "longest_step": {
    "name": "commit identity_edges",
    "wall_s": 660.4,
    "exec_s": 660.0
  },
  "cold_start_s_gdpr": 5.1,
  "cold_start_s_ttl": 2.1,
  "steps_reusing_container": "148/150",
  "steps_retried": [],
  "peak_memory_mb": 217.0,
  "gdpr_instance_type": "standard-1 (1/2 vCPU, 4 GiB)",
  "ttl_instance_type": "basic (1/4 vCPU, 1 GiB)"
}
```

## 설정·실행 기록

```json
{
  "setup": {
    "cf_init": {
      "seconds": 91.7,
      "cli_total_seconds": 91.626,
      "steps": [
        {
          "id": "bucket",
          "status": "created",
          "seconds": 2.812
        },
        {
          "id": "catalog",
          "status": "created",
          "seconds": 1.876
        },
        {
          "id": "compaction",
          "status": "created",
          "seconds": 2.098
        },
        {
          "id": "snapshot_expiration",
          "status": "created",
          "seconds": 2.165
        },
        {
          "id": "stream_events",
          "status": "created",
          "seconds": 3.185
        },
        {
          "id": "sink_events",
          "status": "created",
          "seconds": 2.172
        },
        {
          "id": "pipeline_events",
          "status": "created",
          "seconds": 3.844
        },
        {
          "id": "stream_identity_edges",
          "status": "created",
          "seconds": 3.287
        },
        {
          "id": "sink_identity_edges",
          "status": "created",
          "seconds": 2.388
        },
        {
          "id": "pipeline_identity_edges",
          "status": "created",
          "seconds": 3.589
        },
        {
          "id": "deploy_ingest",
          "status": "deployed",
          "seconds": 5.269
        },
        {
          "id": "deploy_mcp",
          "status": "deployed",
          "seconds": 6.042
        },
        {
          "id": "deploy_cleanup",
          "status": "deployed",
          "seconds": 45.7
        },
        {
          "id": "verify",
          "status": "verified",
          "seconds": 4.933
        }
      ]
    },
    "load": {
      "stats": {
        "files": 381,
        "bytes": 28855581,
        "rows": 159209,
        "upload_s": 137.1
      },
      "seconds": 122.9
    },
    "baseline_tables": {
      "events": {
        "snapshot_id": 2922356879753229347,
        "snapshots": 15,
        "files": 314,
        "records": 159648,
        "bytes": 28514641
      },
      "identity_edges": {
        "snapshot_id": 1606131867245043310,
        "snapshots": 13,
        "files": 86,
        "records": 5329,
        "bytes": 775508
      }
    }
  },
  "run": {
    "queued": {
      "request_id": "req_01M8JRXFEP9AW0N24T9JH7W9PV",
      "at": "2026-11-29T04:27:22+00:00",
      "next_run": "2026-11-29T18:37:00Z",
      "eligible_through_day": "2026-11-26"
    },
    "ttl_instance": "poc3-ttl-20261129T042722",
    "gdpr_instance": "poc3-gdpr-20261129T042753",
    "batch": "20261129T042802Z-ac8cac",
    "tail": {
      "events": {
        "commit_ts_ms": 1795929093583,
        "newer_snapshots": 15
      },
      "identity_edges": {
        "commit_ts_ms": 1795929145420,
        "newer_snapshots": 13
      },
      "waited_s": 1
    },
    "traffic": {
      "batches": 32,
      "ok": 32,
      "errors": 0,
      "events": 288,
      "identifies": 32,
      "statuses": {
        "200": 32
      }
    }
  },
  "teardown": {
    "exit": 0,
    "ok": true,
    "at": "2026-11-29T05:29:49+00:00",
    "leftovers_of_instance": [],
    "result": {
      "ok": true,
      "deleted": [
        "worker      hapsu-p4-41dd73-ingest",
        "worker      hapsu-p4-41dd73-mcp",
        "worker      hapsu-p4-41dd73-cleanup",
        "workflow    hapsu-p4-41dd73-cleanup-ttl",
        "workflow    hapsu-p4-41dd73-cleanup-gdpr",
        "container   hapsu-p4-41dd73-cleanup-gdprcontainer",
        "container   hapsu-p4-41dd73-cleanup-cleanupcontainer",
        "pipeline    hapsu_p4_41dd73_events_pipeline",
        "pipeline    hapsu_p4_41dd73_identity_edges_pipeline",
        "sink        hapsu_p4_41dd73_events_sink",
        "sink        hapsu_p4_41dd73_identity_edges_sink",
        "stream      hapsu_p4_41dd73_events_stream",
        "stream      hapsu_p4_41dd73_identity_edges_stream",
        "bucket      hapsu-p4-41dd73 (catalog active, tables hapsu.events, hapsu.identity_edges)",
        "image       hapsu-p4-41dd73-cleanup-cleanupcontainer:2bcae014",
        "image       hapsu-p4-41dd73-cleanup-gdprcontainer:2bcae014"
      ]
    }
  }
}
```

계정 ID와 토큰은 리포트에 넣지 않습니다. 원시 측정값은 `poc/.state/poc3/<instance>/results/`(git 제외)에 있습니다.
