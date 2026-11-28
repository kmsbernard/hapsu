# Hapsu Cloudflare Lean Basin — Day 0 스모크 리포트

> 2026-11-28에 실제 Cloudflare 계정에서 실행한 Day 0 스모크 9항목의 결과입니다. 항목별 해석과 설계 반영은 [브리프 6.8절](./hapsu-project-brief.md)에 있고, 항목별 원시 측정값은 [day0-smoke-report.json](./day0-smoke-report.json)에 있습니다(계정 ID와 스트림 ID는 가렸습니다).
>
> 검증에 쓴 스크립트(`day0-smoke/`)는 게이트 통과 후 레포에서 제거했습니다. 다시 실행하거나 Check 7의 2단계 커밋 코드를 참고하려면 커밋 `591908d`의 `day0-smoke/run_smoke.py`를 보세요.

- 실행 시각 (UTC): `2026-11-28T16:38:03.634661+00:00`
- 버킷 / 네임스페이스: `hapsu-day0-smoke` / `hapsu_smoke`
- **최종 게이트 판정**: **`GO_POC1`** — Day 0 통과: 운영 스트림 스키마 확정 및 PoC 1 착수 가능

| # | 검증 항목 | 결과 | 요약 |
|---|---|---|---|
| 1 | 파티션·프루닝 | **PASS** | format_v=2, spec=['__ingest_ts_day'], bytes_scanned full=8056 | future received_at=8056(pruned=False) | future __ingest_ts=1687(pruned=True) |
| 2 | JSON·시각 물리 타입 왕복 | **PASS** | iceberg_types={'received_at': 'timestamp', 'occurred_at': 'timestamp', 'original_at': 'timestamp', 'sent_at': 'timestamp', 'properties': 'string', 'traits': 'string', 'context': 'string', 'normalization_version': 'int'}, nested/$/numeric 쿼리 모두 200 |
| 3 | REST 스캔 바이트 필드 | **PASS** | HTTP 200, top_keys=['result', 'success', 'errors', 'messages'], result_keys=['request_id', 'schema', 'rows', 'metrics'], 실제 스캔 바이트 필드 확인됨 |
| 4 | 스키마 위반 드롭 | **PASS** | 위반 send()->HTTP 200, 적재=0건(조용한 드롭 확인), 정상 적재=1건, GraphQL datasets=[] |
| 5 | 계정 지출 상한 (API 조회) | **WARN** | Alerting API HTTP 403 (토큰에 Notifications Read 권한 부재 가능; 앱 레이어 Rate Limiting 기본 전제 유지) |
| 6 | 엣지 JOIN & 윈도우·매출 축소 | **PASS** | NOT_IN=200, NOT_EXISTS=200, QUALIFY_rev=200(exact_38=True), MIN_BY=400 |
| 7 | TTL/GDPR 2단계 커밋·컴팩션·스냅샷 | **PASS** | rows=65536, prep=65.0s(snap_changed=False), events_commit=6670.4ms, edges_commit=4256.6ms, del_rem=0, keep=64880/64880, min_snap_days=1 |
| 8 | Iceberg merge-on-read 지원 | **WARN** | CoW로 실행됨(added-position-deletes=False). 기본 CoW 2단계 커밋 전략 유지. |
| 9 | 예약어·식별자 확인 | **PASS** | unquoted SELECT=200, GROUP/ORDER BY=200 |
