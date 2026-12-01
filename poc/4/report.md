# PoC 4 · 초기 배포와 원격 MCP — PASS

실행 모드 **live** · 2026-12-01T13:38:13.674Z ~ 2026-12-01T13:42:52.638Z (UTC)

초기 배포 **71.22초**, 데이터 가시화 **87.17초**, 정리 **31.23초**, 잔여 리소스 **0**, 남은 커스텀 도메인 **0**.
캐시 히트 서버 조회 시간(`cache.lookup_ms`)은 p50 **4 ms**, p95 **34 ms**이며(클라이언트 왕복 RTT p50 **299.17 ms**, p95 **788.09 ms**), 판정에는 반올림 전 서버 조회 시간 p95를 사용합니다.

사전 준비 5단계 (배포 시간에서 제외)

1. Cloudflare Paid 계정에서 R2·Basin과 workers.dev 활성화
2. Node 24·pnpm 10·Docker 데몬 준비
3. 체크아웃 의존성 설치 및 Hapsu CLI 빌드
4. 계정 ID와 배포 토큰을 환경에 설정
5. 전용 HTTPS 도메인을 이번 인스턴스의 MCP Worker로 연결

| 기준 | 판정 | 통과 조건 |
| --- | --- | --- |
| 초기 배포 | PASS · PASS | init_duration_s < 300 |
| 원격 MCP Bearer 연결 | PASS · PASS | initialize, tools/list, tools/call, health 200 · 미인증/오인증 401 |
| 수집 → Basin → MCP 조회 | PASS · PASS | 두 프로토콜, 중복·병합·PII, 도구 6종과 스키마 예제 전부, 조회 지표 4종 |
| SQL 가드레일 | PASS · PASS | 정적 거절·경고·LIMIT, 원격 EXPLAIN 추정값, 같은 가드의 1 B 예산 초과 거절 |
| 메타데이터 캐시 | PASS · PASS | 커스텀 도메인 준비 대기(최대 10분), 첫 miss → hit, 인자 변경 miss, 인증 격리, 커스텀 도메인 warm p95 < 50 ms |
| 리소스 정리 | PASS · PASS | teardown 성공, 잔여 리소스 0, 검증 오류 0, 남은 Workers Custom Domain 0 |

OAuth 클라이언트는 작업 계획 §8 결정에 따라 NOT_IN_V0_SCOPE입니다. Bearer 연결은 Streamable HTTP 클라이언트로 확인합니다.
캐시 지연 판정은 Worker 내부 `ToolResultCache.fetch` I/O 경계에서 측정한 `cache.lookup_ms`를 사용합니다(Cloudflare Workers의 Spectre 완화 특성상 순수 CPU 구간은 제외). 실행 머신 기준 전체 HTTP 왕복 시간(`client_p50_ms`/`client_p95_ms`)은 ISP·PoP 라우팅 참고치로 함께 기록합니다. workers.dev 단독 실행은 커스텀 도메인 항목을 SKIP_NEEDS_CUSTOM_DOMAIN으로 남깁니다.
배포된 MCP의 도구 이름은 run_sql과 resolve_identity입니다. 반환된 timeline_sql을 실행해 병합 타임라인을 확인합니다.

## 초기 배포

```json
{
  "init_duration_s": 71.215898416,
  "steps": [
    {
      "stage": "bucket",
      "seconds": 2.89
    },
    {
      "stage": "catalog",
      "seconds": 1.747
    },
    {
      "stage": "compaction",
      "seconds": 2.012
    },
    {
      "stage": "snapshot_expiration",
      "seconds": 2.381
    },
    {
      "stage": "stream_events",
      "seconds": 3.089
    },
    {
      "stage": "sink_events",
      "seconds": 2.656
    },
    {
      "stage": "pipeline_events",
      "seconds": 3.837
    },
    {
      "stage": "stream_identity_edges",
      "seconds": 3.232
    },
    {
      "stage": "sink_identity_edges",
      "seconds": 2.197
    },
    {
      "stage": "pipeline_identity_edges",
      "seconds": 3.827
    },
    {
      "stage": "deploy_ingest",
      "seconds": 5.075
    },
    {
      "stage": "deploy_mcp",
      "seconds": 6.414
    },
    {
      "stage": "deploy_cleanup",
      "seconds": 24.243
    },
    {
      "stage": "verify",
      "seconds": 5.13
    }
  ],
  "exit_code": 0
}
```

## 원격 MCP Bearer 연결

```json
{
  "health_http": 200,
  "initialize_http": 200,
  "tools_list_http": 200,
  "tools_call_http": 200,
  "missing_http": 401,
  "wrong_http": 401
}
```

## 수집 → Basin → MCP 조회

```json
{
  "sent": {
    "segment": 4,
    "posthog": 3,
    "distinct_events": 6,
    "identity_edges": 2
  },
  "visibility_polls": 6,
  "visible_distinct_events": 6,
  "retry_copies": 2,
  "visible_edges": 2,
  "visibility_s": 87.16621558300001,
  "run_sql_metrics": {
    "bytes_scanned": 29589,
    "files_scanned": 6,
    "r2_requests_count": 12,
    "cache_hits": 2
  },
  "examples_advertised": 19,
  "examples_executed": 19,
  "deduplicated_purchase_count": 1,
  "deduplicated_gross": 42,
  "timeline_rows": 4,
  "verified_tools": [
    "get_schema",
    "get_status",
    "list_events",
    "list_property_keys",
    "resolve_identity",
    "run_sql"
  ]
}
```

## SQL 가드레일

```json
{
  "static_rejections": [
    "missing_range",
    "delete",
    "drop",
    "insert"
  ],
  "identity_warning_columns": [
    "user_id",
    "anonymous_id"
  ],
  "default_limit": 500,
  "clamped_limit": 10000,
  "remote_estimated_bytes": 20758,
  "local_budget_bytes": 1,
  "post_explain_query_calls": 0,
  "low_budget_estimated_bytes": 20758
}
```

## 메타데이터 캐시

```json
{
  "custom_domain_polls": 1,
  "custom_domain_state": "ready",
  "custom_domain_wait_s": 3.042205457999982,
  "host_type": "custom_domain",
  "missing_http": 401,
  "wrong_http": 401,
  "cache_path_http": 401,
  "first": "miss",
  "second": "hit",
  "changed_args": "miss",
  "miss_lookup_ms": 2165,
  "miss_client_ms": 2911.435124999989,
  "age_seconds": 2,
  "hit_metrics": {
    "bytes_scanned": 30334,
    "files_scanned": 6,
    "r2_requests_count": 6,
    "cache_hits": 5
  },
  "samples": 10,
  "p50_ms": 4,
  "p95_ms": 34,
  "client_p50_ms": 299.16520899999887,
  "client_p95_ms": 788.0928750000021
}
```

## 리소스 정리

```json
{
  "instance": "hapsu-p5-0oc5dv",
  "remaining_resources": 0,
  "remaining_custom_domains": 0,
  "attempts": 1,
  "exit_code": 0,
  "verification_errors": 0,
  "steps": [
    {
      "stage": 1,
      "seconds": 2.808
    },
    {
      "stage": 2,
      "seconds": 0.454
    },
    {
      "stage": 3,
      "seconds": 0.753
    },
    {
      "stage": 4,
      "seconds": 0.885
    },
    {
      "stage": 5,
      "seconds": 0.193
    },
    {
      "stage": 6,
      "seconds": 0.088
    },
    {
      "stage": 7,
      "seconds": 9.462
    },
    {
      "stage": 8,
      "seconds": 3.699
    },
    {
      "stage": 9,
      "seconds": 0.827
    },
    {
      "stage": 10,
      "seconds": 1.439
    },
    {
      "stage": 11,
      "seconds": 5.013
    }
  ],
  "teardown_duration_s": 31.231791374999972
}
```
