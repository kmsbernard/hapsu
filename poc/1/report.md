# Hapsu PoC 1 — Basin SQL 단독 성능·비용·정확성 리포트

> 생성: `2026-11-29T03:22:44.292169+00:00` · 스택 접두사 `hapsu-p2-wejnc9` · 원시 측정값 [`report.json`](./report.json), 쿼리별 기록 [`results/measurements.json`](./results/measurements.json)

## 판정: `PASS`

Basin SQL 단일 조회 엔진 유지, PoC 1 통과 (G1 사람 판정). 단, 비용 기준은 퍼널을 '2회 스캔' SQL 형태로 실행할 때만 충족합니다: 현재 README·ground truth의 CTE 3회 참조 형태는 6억 행에서 $0.356/회로 기준($0.15)을 넘습니다. 퍼널 SQL(향후 funnel 도구·get_schema 퍼널 안내·골든 테스트)을 2회 스캔 형태로 고정해야 합니다

| 기준 | 출처 | 임계값 | 실측 | 판정 |
|---|---|---|---|---|
| 6개월 3단계 퍼널(properties 필터, 식별자 병합 LEFT JOIN 포함) < 30초, 400/리소스 오류 없음 | brief 6.8 PoC 1 | < 30 s, HTTP 200 | 2회 스캔 (1단계 / 2+3단계, 윈도·DISTINCT 없음): 101M 200 3.559s, 600M 200 5.809s; CTE 3회 참조 (README·ground truth 형태): 101M 200 5.035s, 600M 200 8.843s; 단일 스캔 + 윈도: 101M 422 upstream 40015 1.745s, 600M 422 upstream 40015 1.059s; CTE 체인 (각 CTE 1회 참조, 윈도·DISTINCT 없음): 101M 200 4.422s, 600M - -s | **통과** |
| 미정렬 7일 유저 타임라인 p95 (resolve_identity + 타임라인 2단계, 콜드) | brief 6.8 PoC 1 | < 10 s | 2단계 p95 3.65s (타임라인만 p95 2.26s, 최대 2.40s), 30명, ID·행 수 정확 True | **통과** |
| 미정렬 30일 유저 타임라인 p95 (2단계, 콜드) | brief 6.8 PoC 1 | < 30 s | 2단계 p95 6.16s (타임라인만 p95 4.48s, 최대 4.67s), 30명, ID·행 수 정확 True | **통과** |
| 6개월 퍼널(병합) 1회 과금, 목표 규모 6억 행 (events_x6에서 실측, 없으면 101M 실측의 선형 환산) | brief 6.8 PoC 1 | <= $0.15 | 2회 스캔 (1단계 / 2+3단계, 윈도·DISTINCT 없음): 47.51 GB(실측) = $0.119 (통과); CTE 3회 참조 (README·ground truth 형태): 142.53 GB(실측) = $0.356 (탈락); 단일 스캔 + 윈도: 실행 거부; CTE 체인 (각 CTE 1회 참조, 윈도·DISTINCT 없음): 60.99 GB(환산) = $0.152 (탈락) | **통과** |
| 중복 1% 주입 상태에서 고유 유저 퍼널 오차 0% (병합 전·후 모두) | brief 6.8 PoC 1 | 0% | `F1` 일치, `F2` 일치, `F11` 일치, `F12` 일치, `F13` 일치, `F14` 일치, `Z1` 일치, `Z11` 일치, `Z12` 일치 | **통과** |
| 동일 금액 재전송 포함 매출 합계 오차 0% (QUALIFY 1행 축소) | brief 6.8 PoC 1 | 0% | QUALIFY [9622536140, 982043] (기대 [9622536140, 982043]), 일치 True | **통과** |
| EXPLAIN 추정 vs result.metrics.bytes_scanned 실측 오차 확인 | brief 6.8 PoC 1 | 측정·기록 (판정 기준 없음) | 추정/실측 비율 2.3x ~ 1228x (쿼리 178개) | 측정 |
| 400·502·타임아웃(+기타 4xx)을 모두 탈락 사유로 집계, 쿼리별 상태·오류 코드 기록 | work plan 4, PoC 1 보강 1 | 브리프 필수 쿼리(퍼널·매출·타임라인·병합 CTE·JSON)에 오류 0 | 전체 실패 7건, 필수 쿼리 실패 0건 | **통과** |
| 건수·퍼널 쿼리를 COUNT(DISTINCT)와 approx_distinct 두 형태로 실행 | work plan 4, PoC 1 보강 2 | 두 형태 모두 측정, 정확 집계만 거부되는 구간 기록 | 정확 집계 거부 3건: C7_persons_merged_exact, F5_raw_step_users_exact, F7_merged_step_users_exact | 측정 |
| 월 단위 __ingest_ts 분할 순차 실행 + 클라이언트 합산 (6개월 퍼널이 거부되거나 30초 초과일 때 판정에 사용) | work plan 4, PoC 1 보강 3 | 총 지연·총 과금 기록, 고유 유저 합산 정확성 | 병합 6회 순차 37.975s, 26.88 GB, 단순 합산 relative error 42.91%, 5.56%, -29.96% | 불필요 |
| 1억 행 properties에서 json_get_str/int/float/bool·중첩 경로 결과 정확성·오류 여부 | work plan 4, PoC 1 보강 4 | 로컬 DuckDB 기대값과 정확히 일치, 오류 0 | 6개월 properties all exact, 중첩 context 일치 True | **통과** |
| 동시 쿼리 3개(퍼널 2 + 매출), 5개(퍼널 + 매출 + 7일 타임라인 3) | brief 6.8 PoC 1 | 모두 성공, 각 30초 이내 | 최대 지연 Q3 4.101s / Q5 3.041s, 전부 성공 True | **통과** |
| PostHog 기기 키 context 이동 전/후 properties 스캔 바이트 (1천만 행·1개월 비교 테이블 2개) | brief 6.8 PoC 1 ④ | 측정·기록 | properties 필터 스캔 18.0% 감소, properties 컬럼 20.0% 감소 | 측정 |

## 지출 (실제 사용량)

| 항목 | 양 | 금액 |
|---|---|---|
| Basin SQL 스캔 (성공 220회) | 917.12 GB | $2.293 (월 10GB 포함분 차감 전) |
| Basin SQL 실패·타임아웃 14회 | metrics 없음 | 과금 여부 미확인 |
| R2 저장 (4개 테이블 데이터 파일) | 18.10 GB | $0.27/월 (스택 유지 중) |
| R2 업로드 요청·카탈로그 커밋·Pipelines 2행 | 수천 건 | ~$0.01 |

## 적재한 데이터와 실제 Pipelines 레이아웃의 차이

| 항목 | Pipelines가 만든 테이블 (부트스트랩 1행) | PoC 1 적재분 |
|---|---|---|
| 스키마·필드 ID | `__ingest_ts`=1 … `normalization_version`=28 | 동일 (테이블 스키마의 필드 ID로 Parquet 작성) |
| 파티션 스펙 / 정렬 | `[ 1000: __ingest_ts_day: day(1) ]` / `[]` | 동일 (같은 테이블에 커밋) |
| Parquet 작성기 | `parquet-rs version 58.4.0`, ZSTD, 딕셔너리, 통계 | pyarrow 22, ZSTD, 딕셔너리, 컬럼 통계, 행 그룹 최대 1,048,576행 |
| 파일 경로 | `<table>/data/<uuid>.parquet` | 동일 |
| 파일 수·크기 | 60초 roll마다 파티션별 소형 파일 → 컴팩션이 128MB 목표로 병합 | 하루 1파일 184개, 중앙값 81.3 MB, 최대 109.8 MB (컴팩션 완료 상태 근사) |
| 스냅샷·매니페스트 | 커밋마다 1스냅샷(~2분 주기), 컴팩션 재작성 | 월별 커밋 6회 → 매니페스트 7개 |

## 측정 결과

### 적재 검증·파티션 프루닝

| 쿼리 | 설명 | HTTP | 콜드 s | 웜 s | 스캔 | 파일 | EXPLAIN 추정 | 추정/실측 | $/회 | 정확성 |
|---|---|---|---|---|---|---|---|---|---|---|
| `V1_rows_per_day` | COUNT(*) per day(__ingest_ts) vs ground_truth.events.rows_by_ingest_day | 200 |4.645 | - | 370.4 MB | 199 | 15.02 GB | 40.6x | $0.0009 | 일치 (every day matches) |
| `V2_prune_one_day` | partition pruning: one day(__ingest_ts) partition | 200 |0.921 | - | 102.9 KB | 6 | 94.9 MB | 921.8x | $0.0000 | 일치 |
| `V3_prune_whole_table` | no effective pruning: whole table (includes the bootstrap row) | 200 |1.777 | - | 12.3 MB | 202 | 15.02 GB | 1222.7x | $0.0000 | 일치 (+1 for the Pipelines bootstrap row) |
| `V4_prune_one_day_column` | one day, reads event_name | 200 |0.828 | - | 601.3 KB | 6 | 94.9 MB | 157.7x | $0.0000 | - |
| `V5_whole_table_column` | six months, reads event_name | 200 |1.746 | - | 90.9 MB | 199 | 15.02 GB | 165.2x | $0.0002 | - |
| `V6_edges_by_type` | identity_edges rows by edge_type | 200 |2.208 | - | 12.4 MB | 201 | 117.2 MB | 9.4x | $0.0000 | 일치 |

### 6개월 3단계 퍼널 (properties 필터, 식별자 병합)

| 쿼리 | 설명 | HTTP | 콜드 s | 웜 s | 스캔 | 파일 | EXPLAIN 추정 | 추정/실측 | $/회 | 정확성 |
|---|---|---|---|---|---|---|---|---|---|---|
| `F1_raw_ordered_exact` | 6-month 3-step ordered funnel, distinct_id actor (no merge), exact | 200 |2.322 | 4.1 | 23.67 GB | 1156 | 0 B | - | $0.0592 | 일치 (relative error 0.000%, 0.000%, 0.000%) |
| `F2_merged_ordered_exact` | 6-month 3-step ordered funnel with identity-merge LEFT JOIN (standard CTE), exact | 200 |5.035 | 4.0 | 24.20 GB | 3458 | 0 B | - | $0.0605 | 일치 (relative error 0.000%, 0.000%, 0.000%) |
| `F3_merged_ordered_count_distinct` | same as F2, final counts as COUNT(DISTINCT actor) | 200 |3.199 | - | 24.20 GB | 3458 | 0 B | - | $0.0605 | 일치 (relative error 0.000%, 0.000%, 0.000%) |
| `F4_merged_ordered_approx` | same as F2, final counts as approx_distinct(actor) | 200 |4.947 | - | 24.20 GB | 3458 | 0 B | - | $0.0605 | 일치 (relative error -0.535%, -0.302%, 0.392%) |
| `F5_raw_step_users_exact` | 6-month users per step (unordered), COUNT(DISTINCT), no merge | 422 upstream 40015 → 연장 422  40015 1.1s |1.251 | - | - | - | 15.02 GB | - | - | - |
| `F6_raw_step_users_approx` | 6-month users per step (unordered), approx_distinct, no merge | 200 |1.822 | - | 5.78 GB | 201 | 15.02 GB | 2.6x | $0.0144 | - |
| `F7_merged_step_users_exact` | 6-month persons per step (unordered), COUNT(DISTINCT), merged | 422 upstream 40015 → 연장 422  40015 1.0s |0.835 | - | - | - | 15.26 GB | - | - | - |
| `F8_merged_step_users_approx` | 6-month persons per step (unordered), approx_distinct, merged | 200 |2.067 | - | 5.87 GB | 593 | 15.26 GB | 2.6x | $0.0147 | - |
| `F9_raw_ordered_single_scan` | 6-month ordered funnel, one scan + per-actor windows, no merge, exact | 422 upstream 40015 → 연장 422  40015 1.0s |1.164 | - | - | - | 15.02 GB | - | - | - |
| `F10_merged_ordered_single_scan` | 6-month ordered funnel, one scan + per-actor windows, identity merge, exact | 422 upstream 40015 → 연장 422  40015 1.8s |1.745 | - | - | - | 15.26 GB | - | - | - |
| `F11_raw_ordered_chain` | 6-month ordered funnel, CTE chain (each CTE used once, no windows/DISTINCT), no merge, exact | 200 |2.587 | 2.5 | 10.00 GB | 583 | 45.07 GB | 4.5x | $0.0250 | 일치 (relative error 0.000%, 0.000%, 0.000%) |
| `F12_merged_ordered_chain` | 6-month ordered funnel, CTE chain, identity merge, exact | 200 |4.422 | 2.4 | 10.27 GB | 1739 | 45.77 GB | 4.5x | $0.0257 | 일치 (relative error 0.000%, 0.000%, 0.000%) |
| `F13_raw_ordered_two_scan` | 6-month ordered funnel, two scans (step 1 / steps 2+3), no merge, exact | 200 |1.828 | 2.5 | 7.89 GB | 392 | 30.05 GB | 3.8x | $0.0197 | 일치 (relative error 0.000%, 0.000%, 0.000%) |
| `F14_merged_ordered_two_scan` | 6-month ordered funnel, two scans, identity merge, exact | 200 |3.559 | 2.4 | 8.07 GB | 1166 | 30.52 GB | 3.8x | $0.0202 | 일치 (relative error 0.000%, 0.000%, 0.000%) |

### 퍼널 SQL 형태별 비교 (병합 퍼널)

| 형태 | 정확 | 101M 상태 | 101M 콜드 s | 101M 스캔 | 600M 상태 | 600M 콜드 s | 600M 스캔 | 600M $/회 | ≤ $0.15 |
|---|---|---|---|---|---|---|---|---|---|
| 2회 스캔 (1단계 / 2+3단계, 윈도·DISTINCT 없음) | True | 200 | 3.559 | 8.07 GB | 200 | 5.809 | 47.51 GB | $0.119 | True |
| CTE 3회 참조 (README·ground truth 형태) | True | 200 | 5.035 | 24.20 GB | 200 | 8.843 | 142.53 GB | $0.356 | False |
| 단일 스캔 + 윈도 | False | 422 upstream 40015 | 1.745 | - | 422 upstream 40015 | 1.059 | - (환산) | - | False |
| CTE 체인 (각 CTE 1회 참조, 윈도·DISTINCT 없음) | False | 200 | 4.422 | 10.27 GB | - | - | 60.99 GB (환산) | $0.152 | False |

### 목표 규모 6억 행 실측 (`events_x6`: 모든 데이터 파일을 6회 참조)

| 쿼리 | 설명 | HTTP | 콜드 s | 웜 s | 스캔 | 파일 | EXPLAIN 추정 | 추정/실측 | $/회 | 정확성 |
|---|---|---|---|---|---|---|---|---|---|---|
| `Z0_x6_rows` | 600M: row count | 200 |0.788 | - | 73.4 MB | 1119 | 90.14 GB | 1227.6x | $0.0002 | 일치 |
| `Z1_x6_funnel_cte_merged` | 600M: ordered funnel, CTE form (get_schema/README shape), merged | 200 |8.843 | - | 142.53 GB | 8971 | 0 B | - | $0.3563 | 일치 (relative error 0.000%, 0.000%, 0.000%) |
| `Z2_x6_funnel_single_scan_merged` | 600M: ordered funnel, single scan, merged | 422 upstream 40015 → 연장 422  40015 1.3s |1.059 | - | - | - | 90.37 GB | - | - | - |
| `Z3_x6_funnel_single_scan_raw` | 600M: ordered funnel, single scan, no merge | 422 upstream 40015 → 연장 422  40015 1.1s |1.496 | - | - | - | 90.14 GB | - | - | - |
| `Z4_x6_revenue_qualify` | 600M: revenue, QUALIFY dedup (6 copies per event_id here) | 200 |3.283 | - | 38.97 GB | 1119 | 90.14 GB | 2.3x | $0.0974 | 일치 |
| `Z5_x6_revenue_group_by` | 600M: revenue, GROUP BY event_id dedup | 200 |2.323 | - | 36.16 GB | 1119 | 90.14 GB | 2.5x | $0.0904 | 일치 |
| `Z6_x6_events_exact` | 600M: COUNT(DISTINCT event_id) (cardinality of 100M) | 200 |2.864 | - | 11.53 GB | 1119 | 90.14 GB | 7.8x | $0.0288 | 일치 |
| `Z7_x6_events_approx` | 600M: approx_distinct(event_id) | 200 |1.372 | - | 11.53 GB | 1119 | 90.14 GB | 7.8x | $0.0288 | - |
| `Z8_x6_users_exact` | 600M: COUNT(DISTINCT distinct_id) | 200 |2.228 | - | 6.85 GB | 1119 | 90.14 GB | 13.2x | $0.0171 | 일치 |
| `Z9_x6_funnel_chain_merged` | 600M: ordered funnel, CTE chain, merged | - |- | - | - | - | 271.12 GB | - | - | - |
| `Z10_x6_funnel_chain_raw` | 600M: ordered funnel, CTE chain, no merge | - |- | - | - | - | 270.42 GB | - | - | - |
| `Z11_x6_funnel_two_scan_merged` | 600M: ordered funnel, two scans, merged | 200 |5.809 | 5.7 | 47.51 GB | 3003 | 180.75 GB | 3.8x | $0.1188 | 일치 (relative error 0.000%, 0.000%, 0.000%) |
| `Z12_x6_funnel_two_scan_raw` | 600M: ordered funnel, two scans, no merge | 200 |4.147 | - | 47.33 GB | 2229 | 180.28 GB | 3.8x | $0.1183 | 일치 (relative error 0.000%, 0.000%, 0.000%) |

600M 타임라인 (가드 우회, 같은 SQL):

| 창 | 표본 | 콜드 p95 | 최대 | 평균 스캔 | 행 수 정확 |
|---|---|---|---|---|---|
| 7d | 6 (헤비 6명) | 8.41s | 8.41s | 1.65 GB | True |
| 30d | 6 (헤비 6명) | 14.62s | 14.62s | 5.14 GB | True |

### 매출 합계 (중복 축소)

| 쿼리 | 설명 | HTTP | 콜드 s | 웜 s | 스캔 | 파일 | EXPLAIN 추정 | 추정/실측 | $/회 | 정확성 |
|---|---|---|---|---|---|---|---|---|---|---|
| `R1_dedup_qualify` | revenue with duplicates collapsed by QUALIFY ROW_NUMBER() (get_schema pattern) | 200 |3.957 | 3.4 | 6.50 GB | 199 | 15.02 GB | 2.3x | $0.0162 | 일치 |
| `R2_dedup_group_by` | revenue with duplicates collapsed by GROUP BY event_id (get_schema alternative) | 200 |1.541 | 1.7 | 6.03 GB | 199 | 15.02 GB | 2.5x | $0.0151 | 일치 |
| `R3_naive` | revenue without dedup (shows the at-least-once over-count) | 200 |1.243 | - | 4.12 GB | 199 | 15.02 GB | 3.6x | $0.0103 | 일치 |
| `R4_purchases_count_distinct` | purchases, COUNT(DISTINCT event_id) | 200 |1.002 | - | 2.36 GB | 199 | 15.02 GB | 6.4x | $0.0059 | 일치 |
| `R5_purchases_approx` | purchases, approx_distinct(event_id) | 200 |1.118 | - | 2.36 GB | 199 | 15.02 GB | 6.4x | $0.0059 | 일치 (relative error 0.595%) |

### 건수 — COUNT(DISTINCT) vs approx_distinct

| 쿼리 | 설명 | HTTP | 콜드 s | 웜 s | 스캔 | 파일 | EXPLAIN 추정 | 추정/실측 | $/회 | 정확성 |
|---|---|---|---|---|---|---|---|---|---|---|
| `C1_total_distinct_exact` | six-month event count, COUNT(DISTINCT event_id) | 200 |10.062 | 1.6 | 1.92 GB | 199 | 15.02 GB | 7.8x | $0.0048 | 일치 |
| `C2_total_distinct_approx` | six-month event count, approx_distinct(event_id) | 200 |0.642 | 2.1 | 1.92 GB | 199 | 15.02 GB | 7.8x | $0.0048 | 일치 (relative error 0.309%) |
| `C3_month_distinct_exact` | per-month COUNT(DISTINCT event_id) | 200 |1.507 | - | 2.28 GB | 199 | 15.02 GB | 6.6x | $0.0057 | 일치 (max relative error 0.000%) |
| `C4_month_distinct_approx` | per-month approx_distinct(event_id) | 200 |1.096 | - | 2.28 GB | 199 | 15.02 GB | 6.6x | $0.0057 | 일치 (max relative error 0.903%) |
| `C5_users_exact` | six-month unique distinct_id, exact | 200 |5.621 | - | 1.14 GB | 199 | 15.02 GB | 13.2x | $0.0029 | 일치 |
| `C6_users_approx` | six-month unique distinct_id, approx | 200 |2.072 | - | 1.14 GB | 199 | 15.02 GB | 13.2x | $0.0029 | 일치 (relative error -0.302%) |
| `C7_persons_merged_exact` | six-month unique persons after identity merge, exact | 422 upstream 40015 → 연장 422  40015 1.2s |0.846 | - | - | - | 15.26 GB | - | - | - |
| `C8_persons_merged_approx` | six-month unique persons after identity merge, approx | 200 |1.419 | - | 1.23 GB | 591 | 15.26 GB | 12.4x | $0.0031 | 일치 (relative error -0.968%) |

### JSON getter 대량 재확인

| 쿼리 | 설명 | HTTP | 콜드 s | 웜 s | 스캔 | 파일 | EXPLAIN 추정 | 추정/실측 | $/회 | 정확성 |
|---|---|---|---|---|---|---|---|---|---|---|
| `J1_properties_getters_6m` | json_get_str/int/float/bool and nested path over six months of properties | 200 |11.329 | 1.5 | 4.12 GB | 199 | 15.02 GB | 3.6x | $0.0103 | 일치 (all exact) |
| `J2_context_nested_1m` | nested json_get_str(context, 'os', 'name') over one month | 200 |4.369 | - | 688.3 MB | 36 | 3.05 GB | 4.4x | $0.0017 | 일치 |

### 식별자 병합 CTE

| 쿼리 | 설명 | HTTP | 콜드 s | 웜 s | 스캔 | 파일 | EXPLAIN 추정 | 추정/실측 | $/회 | 정확성 |
|---|---|---|---|---|---|---|---|---|---|---|
| `E1_resolution_counts` | standard merge CTE over all edges | 200 |0.986 | 1.5 | 157.4 MB | 583 | 0 B | - | $0.0004 | 일치 |
| `E2_hard_cases` | standard merge on hard cases: 200 shared devices (100 with same-received_at ties), 100 cycles, 100 alias decoys | 200 |0.83 | - | 89.1 MB | 392 | 234.4 MB | 2.6x | $0.0002 | 일치 (all resolve as ground truth) |

### 유저 타임라인 (미정렬, `__ingest_ts` 프루닝, 2단계)

표본: 창(7일 = 2026-10-25~11-01, 30일 = 10-02~11-01)마다 30명 — 이벤트 수 상위 6명(헤비 유저), 계정 연결된 사람 무작위 20명, 연결 없는 distinct_id 무작위 4명(시드 고정, `local_truth.py`). 1단계는 `resolve_identity` 도구의 SQL 그대로, 2단계는 도구의 `timeline_sql` 형태(LIMIT만 10,000).

| 창 | 표본 | 2단계 p50 | 2단계 p95 | 타임라인 p50 | 타임라인 p95 | 타임라인 최대 | 헤비 최대 | 평균 스캔 | 최대 스캔 | ID·행 수 정확 | 실패 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 7일 | 30 | 2.59s | 3.65s | 1.16s | 2.26s | 2.40s | 2.40s | 217.9 MB | 287.3 MB | True | 0 |
| 30일 | 30 | 2.85s | 6.16s | 1.45s | 4.48s | 4.67s | 4.67s | 906.8 MB | 1.15 GB | True | 0 |

웜 재실행(표본 앞 3명): 7일 2.3s, 1.5s, 1.4s / 30일 4.2s, 4.1s, 4.3s

### PostHog 기기 키: `context` 이동 후 vs 레거시(`properties`에 중복)

방법: 같은 시드로 1천만 행·10만 유저·1개월을 `--posthog-legacy-properties` 유무만 바꿔 두 번 생성해 `events_ctx_after`/`events_ctx_before` 테이블(같은 스키마·스펙, PyIceberg로 생성)에 적재. 두 테이블은 행·`context`가 같고 PostHog 클라이언트 행의 `properties`만 다릅니다. 이 두 테이블은 제품 가드(테이블 목록 고정)를 우회해 실행했습니다.

| 테이블 | properties 컬럼 (매니페스트) | properties 필터 스캔 | 필터 콜드 s | properties 전체 읽기 스캔 | 결과 일치 |
|---|---|---|---|---|---|
| `events_ctx_after` | 363.5 MB | 414.2 MB | 7.007 | 365.6 MB | True |
| `events_ctx_before` | 454.1 MB | 504.8 MB | 6.446 | 456.2 MB | True |

`context` 이동으로 properties 필터 스캔 18.0%, properties 컬럼 20.0% 감소.

### 동시 쿼리

| 쿼리 | 설명 | HTTP | 콜드 s | 웜 s | 스캔 | 파일 | EXPLAIN 추정 | 추정/실측 | $/회 | 정확성 |
|---|---|---|---|---|---|---|---|---|---|---|
| `Q3_funnel_raw` | concurrent (3) funnel_raw | 200 |3.749 | - | 23.67 GB | 1156 | 0 B | - | $0.0592 | - |
| `Q3_funnel_merged` | concurrent (3) funnel_merged | 200 |4.101 | - | 24.20 GB | 3458 | 0 B | - | $0.0605 | - |
| `Q3_wall` | wall time of 3 concurrent queries | None |9.104 | - | - | - | - | - | - | - |
| `Q3_revenue` | concurrent (3) revenue | 200 |1.662 | - | 6.50 GB | 199 | 15.02 GB | 2.3x | $0.0162 | - |
| `Q5_funnel_merged` | concurrent (5) funnel_merged | 200 |3.041 | - | 24.20 GB | 3458 | 0 B | - | $0.0605 | - |
| `Q5_revenue` | concurrent (5) revenue | 200 |1.29 | - | 6.50 GB | 199 | 15.02 GB | 2.3x | $0.0162 | - |
| `Q5_timeline7d_0` | concurrent (5) timeline7d_0 | 200 |1.62 | - | 287.3 MB | 22 | 814.7 MB | 2.8x | $0.0007 | - |
| `Q5_timeline7d_1` | concurrent (5) timeline7d_1 | 200 |1.633 | - | 287.3 MB | 22 | 814.7 MB | 2.8x | $0.0007 | - |
| `Q5_timeline7d_2` | concurrent (5) timeline7d_2 | 200 |1.959 | - | 287.3 MB | 22 | 814.7 MB | 2.8x | $0.0007 | - |
| `Q5_wall` | wall time of 5 concurrent queries | None |7.38 | - | - | - | - | - | - | - |

벽시계: Q3 9.1s, Q5 7.4s

### 월 단위 `__ingest_ts` 분할 실행 (보강 3)

| 쿼리 | 설명 | HTTP | 콜드 s | 웜 s | 스캔 | 파일 | EXPLAIN 추정 | 추정/실측 | $/회 | 정확성 |
|---|---|---|---|---|---|---|---|---|---|---|
| `S_merged_2026-05` | funnel (merged) over __ingest_ts month 2026-05 | 200 |2.703 | - | 3.77 GB | 2505 | 0 B | - | $0.0094 | - |
| `S_merged_2026-06` | funnel (merged) over __ingest_ts month 2026-06 | 200 |4.05 | - | 3.91 GB | 2499 | 0 B | - | $0.0098 | - |
| `S_merged_2026-07` | funnel (merged) over __ingest_ts month 2026-07 | 200 |3.002 | - | 4.34 GB | 2505 | 0 B | - | $0.0109 | - |
| `S_merged_2026-08` | funnel (merged) over __ingest_ts month 2026-08 | 200 |2.831 | - | 4.70 GB | 2505 | 0 B | - | $0.0117 | - |
| `S_merged_2026-09` | funnel (merged) over __ingest_ts month 2026-09 | 200 |2.864 | - | 4.85 GB | 2499 | 0 B | - | $0.0121 | - |
| `S_merged_2026-10` | funnel (merged) over __ingest_ts month 2026-10 | 200 |3.713 | - | 5.31 GB | 2498 | 0 B | - | $0.0133 | - |
| `S_merged_total` | month-split funnel (merged): sequential total, naive client-side sum | None |37.975 | - | 26.88 GB | - | - | - | $0.0672 | 불일치 (relative error 42.91%, 5.56%, -29.96%) |
| `S_raw_2026-05` | funnel (raw) over __ingest_ts month 2026-05 | 200 |1.639 | - | 3.23 GB | 203 | 0 B | - | $0.0081 | - |
| `S_raw_2026-06` | funnel (raw) over __ingest_ts month 2026-06 | 200 |2.136 | - | 3.37 GB | 197 | 0 B | - | $0.0084 | - |
| `S_raw_2026-07` | funnel (raw) over __ingest_ts month 2026-07 | 200 |2.098 | - | 3.81 GB | 203 | 0 B | - | $0.0095 | - |
| `S_raw_2026-08` | funnel (raw) over __ingest_ts month 2026-08 | 200 |1.869 | - | 4.16 GB | 203 | 0 B | - | $0.0104 | - |
| `S_raw_2026-09` | funnel (raw) over __ingest_ts month 2026-09 | 200 |2.67 | - | 4.31 GB | 197 | 0 B | - | $0.0108 | - |
| `S_raw_2026-10` | funnel (raw) over __ingest_ts month 2026-10 | 200 |2.125 | - | 4.78 GB | 196 | 0 B | - | $0.0120 | - |
| `S_raw_total` | month-split funnel (raw): sequential total, naive client-side sum | None |24.611 | - | 23.67 GB | - | - | - | $0.0592 | 불일치 (relative error 40.78%, 5.32%, -30.05%) |

### context 비교 쿼리

| 쿼리 | 설명 | HTTP | 콜드 s | 웜 s | 스캔 | 파일 | EXPLAIN 추정 | 추정/실측 | $/회 | 정확성 |
|---|---|---|---|---|---|---|---|---|---|---|
| `X1_events_ctx_after_category_filter` | events_ctx_after: properties filter (one month, 10M rows) | 200 |7.007 | 2.2 | 414.2 MB | 36 | 1.44 GB | 3.5x | $0.0010 | 일치 |
| `X2_events_ctx_after_properties_scan` | events_ctx_after: read the whole properties column (one month) | 200 |1.128 | - | 365.6 MB | 36 | 1.44 GB | 3.9x | $0.0009 | - |
| `X3_events_ctx_after_device_from_context` | events_ctx_after: device breakdown from context (the product path for device keys) | 200 |3.278 | - | 457.9 MB | 36 | 1.44 GB | 3.1x | $0.0011 | - |
| `X1_events_ctx_before_category_filter` | events_ctx_before: properties filter (one month, 10M rows) | 200 |6.446 | 2.7 | 504.8 MB | 36 | 1.53 GB | 3.0x | $0.0013 | 일치 |
| `X2_events_ctx_before_properties_scan` | events_ctx_before: read the whole properties column (one month) | 200 |0.981 | - | 456.2 MB | 36 | 1.53 GB | 3.3x | $0.0011 | - |
| `X3_events_ctx_before_device_from_context` | events_ctx_before: device breakdown from context (the product path for device keys) | 200 |3.481 | - | 457.9 MB | 36 | 1.53 GB | 3.3x | $0.0011 | - |

### 거부·실패 응답 원문

- `C7_persons_merged_exact` (cold): HTTP 422, BasinSqlClient 분류 `upstream`

  ```json
  {"result":null,"success":false,"errors":[{"code":40015,"message":"scan budget exceeded: scanning too much data for count(DISTINCT) without GROUP BY. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."}],"messages":["[40015] scan budget exceeded: scanning too much data for count(DISTINCT) without GROUP BY. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."]}
  ```

- `C7_persons_merged_exact` (cold_extended): HTTP 422, BasinSqlClient 분류 `None`

  ```json
  {"result":null,"success":false,"errors":[{"code":40015,"message":"scan budget exceeded: scanning too much data for count(DISTINCT) without GROUP BY. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."}],"messages":["[40015] scan budget exceeded: scanning too much data for count(DISTINCT) without GROUP BY. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."]}
  ```

- `F5_raw_step_users_exact` (cold_extended): HTTP 422, BasinSqlClient 분류 `None`

  ```json
  {"result":null,"success":false,"errors":[{"code":40015,"message":"scan budget exceeded: scanning too much data for count(DISTINCT), count(DISTINCT), count(DISTINCT) without GROUP BY. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."}],"messages":["[40015] scan budget exceeded: scanning too much data for count(DISTINCT), count(DISTINCT), count(DISTINCT) without GROUP BY. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."]}
  ```

- `F9_raw_ordered_single_scan` (cold): HTTP 422, BasinSqlClient 분류 `upstream`

  ```json
  {"result":null,"success":false,"errors":[{"code":40015,"message":"scan budget exceeded: scanning too much data for 2 unbounded window operators. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."}],"messages":["[40015] scan budget exceeded: scanning too much data for 2 unbounded window operators. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."]}
  ```

- `F9_raw_ordered_single_scan` (cold_extended): HTTP 422, BasinSqlClient 분류 `None`

  ```json
  {"result":null,"success":false,"errors":[{"code":40015,"message":"scan budget exceeded: scanning too much data for 2 unbounded window operators. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."}],"messages":["[40015] scan budget exceeded: scanning too much data for 2 unbounded window operators. Reduce data with WHERE clauses, use approximate functions (APPROX_DISTINCT, APPROX_MEDIAN, APPROX_PERCENTILE_CONT), add a GROUP BY to distribute the aggregation, or narrow the column selection."]}
  ```


## 해석 (수기 작성 — 숫자의 원천은 위 표와 `report.json`)

### 판정 요약

브리프 PoC 1의 통과 기준은 모두 실측으로 충족했습니다. 단, **6개월 퍼널 비용 기준은 퍼널 SQL을 "2회 스캔" 형태로 쓸 때만 통과합니다.** 생성기 README·ground truth 정의에 쓴 CTE 3회 참조 형태(`a`를 s1·s2·s3가 참조)는 결과는 정확하지만, 6억 행에서 1회에 142.5GB를 읽어 **$0.356**이 듭니다. 기준($0.15)의 2.4배입니다. 같은 정답을 내는 2회 스캔 형태는 6억 행에서 47.5GB, **$0.119**, 콜드 5.8초입니다. 이 차이는 엔진 성능이 아니라 SQL 모양에서 나옵니다. 그러므로 제품이 퍼널을 직접 만드는 곳(향후 `funnel` 도구, `get_schema` 안내, M6 골든 테스트)을 2회 스캔 형태로 고정하는 것이 통과의 조건입니다. 이 조건을 "조건부"로 볼지는 G1에서 판단해 주세요.

`Container DuckDB` 폴백(브리프 6.8 결정 규칙)을 부를 근거는 이번 측정에서 나오지 않았습니다. 필수 쿼리는 6억 행에서도 모두 15초 안에 끝났고, 정답이 있는 쿼리는 모두 오차 0이었습니다.

### 6억 행 측정 방법과 한계

브리프 목표 규모(6개월 6억 행)를 환산하지 않고 직접 재려고 `events_x6` 테이블을 만들었습니다(`scale6.py`). `events`의 데이터 파일 184개를 각각 6번 참조하는 매니페스트만 커밋했으므로 저장 비용은 늘지 않고, 엔진은 6억 6백만 행(파티션당 파일 6개)을 실제로 읽고 과금합니다. 고유 유저·사람·`event_id` 수는 `events`와 같으므로 퍼널·매출 정답이 그대로 성립하고, 행 수 정답만 6배가 됩니다.

- **스캔 바이트와 과금은 실측입니다.** 지연은 같은 파일을 한 쿼리에서 6번 읽으므로 엔진 캐시 덕분에 실제 6억 행보다 낙관적일 수 있습니다.
- **고유 키 수는 1억 행 수준입니다.** 실제 6억 행에는 `event_id`가 6배 많으므로 `COUNT(DISTINCT event_id)`·`QUALIFY ROW_NUMBER()`의 메모리 예산 판정이 실제보다 관대하게 나왔을 수 있습니다. 6억 행에서 통과한 `Z4`(QUALIFY 매출)와 `Z6`(정확 이벤트 수)은 실제 운영 규모에서 다시 확인해야 합니다.
- 이 테이블은 `events`의 파일을 공유합니다. 컴팩션이 재작성한 뒤 스냅샷 만료가 옛 파일을 지우면 `events`가 깨지므로, 커밋 전에 `events_x6`의 테이블 단위 컴팩션과 스냅샷 만료를 끄고 성공 메시지를 확인했습니다. **`events_x6`은 purge로 지우면 안 됩니다.** `provision.py down`은 버킷째 지우므로 안전합니다.
- CTE 체인 형태(`Z9`/`Z10`)는 EXPLAIN 추정이 271GB여서 이번 실행의 비용 가드(단일 쿼리 추정 200GB 초과 시 건너뜀)에 걸려 6억 행에서 실행하지 않았습니다. 101M 실측을 선형 환산하면 $0.152로 기준을 조금 넘습니다.

### 예상과 달랐던 점

1. **예산 거부는 `400`이 아니라 `HTTP 422`, 오류 코드 `40015`입니다.** 응답 원문은 위 "거부·실패 응답 원문"에 있습니다. 메시지는 `scan budget exceeded: scanning too much data for count(DISTINCT) without GROUP BY. ...`처럼 무엇이 예산을 넘었는지 알려 줍니다. 실행 전 약 1초 안에 거부되고 응답에 `metrics`가 없습니다(과금되지 않는 것으로 보이나 청구서로 확인하지는 않았습니다). 거부된 쿼리는 다음과 같습니다.
   - 식별자 병합 JOIN 위의 6개월 `COUNT(DISTINCT person)` (`C7`)
   - 한 SELECT 안의 `COUNT(DISTINCT CASE ...)` 3개 (`F5`, `F7`)
   - 무경계 윈도 2개(`MIN(...) OVER (PARTITION BY actor)`)를 쓴 단일 스캔 퍼널 (`F9`, `F10`, `Z2`, `Z3`)

   반대로 단일 `COUNT(DISTINCT event_id)`(1억·6억 행), `COUNT(DISTINCT distinct_id)`, 월별 `GROUP BY` + `COUNT(DISTINCT)`, `QUALIFY ROW_NUMBER()` 매출(6억 행), 병합 CTE의 `QUALIFY`는 통과했습니다. 문서의 "DISTINCT 집계와 윈도 함수는 예산 심사 대상"은 맞지만, 실제 판정은 집계 개수, 조인, 윈도 개수에 따라 달라집니다.
2. **CTE는 참조 횟수만큼 다시 스캔됩니다.** Basin SQL은 CTE를 인라인하므로 README 형태 퍼널은 `events`를 6번 읽습니다(s1 1회 + s2 2회 + s3 3회). 그래서 테이블 전체(15.0GB)보다 많은 24.2GB를 읽었습니다. 2회 스캔 형태는 1단계 스캔(유일하게 `properties`를 읽음)과 2·3단계 공용의 좁은 스캔 하나만 씁니다. "2단계 이후에 3단계가 있는가"를 "3단계 최대 시각 ≥ t2"로 바꿔, 윈도와 DISTINCT 없이 정확한 답을 냅니다.
3. **EXPLAIN 추정은 비용 가드로 그대로 쓰기 어렵습니다.**
   - 추정치는 파티션 프루닝 뒤에 남은 **파일 전체 바이트**이고 컬럼 선택을 반영하지 않습니다. 실측 대비 2.3배(매출)에서 1,228배(`COUNT(*)`, 매니페스트 통계로 답함)까지 과대합니다.
   - **SELECT 목록의 스칼라 서브쿼리 안에서 일어나는 스캔은 추정에 잡히지 않습니다.** `SELECT (SELECT COUNT(*) FROM s1) ...` 형태의 퍼널(`F1`~`F4`, 분할 실행 `S_*`, 6억 행에서 142.5GB를 읽은 `Z1`)과 `E1`의 추정이 모두 **0 B**였습니다. `estimatePlanBytes`는 0을 "테이블을 읽지 않음"으로 보므로, 제품의 `run_sql`은 이런 쿼리를 비용 검사 없이 통과시킵니다(fail-open).
   - 반대로 기본 `MAX_SCAN_BYTES` 10GiB에서는 실측 1~8GB인 6개월 쿼리도 추정이 15.0GB(6억 행에서 90GB)라 모두 거부됩니다. 6억 행에서는 30일 타임라인(추정 17.8GB, 실측 5GB)도 거부됩니다.
4. **타임라인은 여유가 있습니다.** 1억 행에서 7일 2단계 p95 3.65초, 30일 6.16초였습니다. 6억 행에서는 헤비 유저의 7일 타임라인이 쿼리 하나만으로 최대 8.4초, 30일이 14.6초였습니다. `resolve_identity` 1회(약 1.4초)를 더하면 6억 행의 7일 p95는 10초 기준에 가까워집니다. 그러니 브리프 v1+ 조건("7일 타임라인 p95 > 30초")보다 이 기준을 먼저 지켜봐야 합니다. 다만 6억 행 표본은 헤비 유저 6명뿐이고, 이들의 행이 6배로 복제돼 있어 실제보다 불리한 쪽으로 치우쳐 있습니다.
5. **`resolve_identity`는 엣지 테이블을 세 번 읽습니다.** 1회에 326MB, 파일 1,416개를 읽습니다(엣지 테이블은 117MB, 184파일). `first_edge` CTE가 `UNION` 두 갈래에서 두 번 참조되고, `NOT EXISTS`가 한 번 더 읽기 때문입니다. 비용은 회당 $0.0008로 작지만 지연 1.4초의 대부분이 여기서 나옵니다.
6. **JSON getter는 1억 행에서도 정확합니다.** `json_get_str`/`int`/`float`/`bool`, 중첩 경로(`properties.experiment.variant`, `context.os.name`), 숫자 키에 `json_get_str`이 NULL을 내는 동작까지 로컬 DuckDB 값과 모두 일치했습니다. 문제 해결 가이드에는 "JSON 함수 미구현"이라고 적혀 있지만, 이 범위에서는 문서화되지 않은 동작에 기대도 결과가 맞았습니다.
7. **월 단위 분할 실행은 필요하지 않았고, 고유 유저 수에는 쓸 수 없습니다.** 월별 퍼널을 단순 합산하면 1단계가 +43%, 3단계가 −30% 틀립니다. 여러 달에 걸친 유저를 중복으로 세고, 월 경계를 넘는 순서를 놓치기 때문입니다. `run_sql`의 10,000행 상한 안에서는 유저 단위로 정확히 합칠 방법도 없습니다.
8. **웜 실행은 빠르지만 과금은 같습니다.** `J1`은 11.3초에서 1.5초로, `C1`은 10.1초에서 1.6초로 두 번째 실행이 빨라졌지만 `bytes_scanned`는 그대로입니다.
9. **PostHog 기기 키를 `context`로 옮기면** `properties` 필터 스캔이 18%, `properties` 컬럼이 20% 줄었습니다(PostHog 비중 50% 기준).
10. `approx_distinct`의 오차는 0.3~1.0%였고, 6개월 범위 전부에서 거부 없이 실행됐습니다.

### 제품에 반영할 것

1. **`apps/mcp/src/sql/basin.ts` 오류 분류**: 예산 거부를 상태 `400`만으로 판정하지 말고, **`422` 또는 오류 코드 `40015`**를 `budget_rejected`(재시도 불가)로 분류해야 합니다. 지금은 `422`가 마지막 분기로 떨어져 `upstream`(retryable: false)이 됩니다. 메시지 정규식 `/budget/`은 실제 문구와 맞으니 상태와 관계없이 적용하면 됩니다. 실측 응답 원문을 계약 테스트 픽스처로 넣기를 권합니다.
2. **EXPLAIN 가드 (`guarded.ts`, `estimatePlanBytes`)**:
   - SQL이 `events`를 읽는데 추정이 0이면 "알 수 없음"으로 보고 막아야 합니다(현재 fail-open). 원인이 스칼라 서브쿼리이므로, 정적 가드가 SELECT 목록의 스칼라 서브쿼리를 거부하거나 FROM 절 CROSS JOIN 형태로 바꾸라고 안내하는 방법도 있습니다.
   - 추정치가 파일 전체 바이트라는 점을 반영해 임계값을 다시 정해야 합니다. 10GiB면 1억 행에서도 6개월 쿼리가 모두 막힙니다. 한 가지 방법은 추정 기준 상한을 목표 규모의 6개월 전체 테이블(6억 행에서 약 90GB) 근처로 두고, 실제 비용은 실측 `bytes_scanned` 로깅과 도구 SQL의 모양으로 통제하는 것입니다. 다른 방법은 카탈로그의 컬럼별 `column_sizes`로 컬럼 선택을 반영한 추정을 직접 계산하는 것입니다(카탈로그 읽기 토큰 필요).
3. **`get_schema` 안내**:
   - "CTE는 참조할 때마다 다시 스캔된다. 큰 범위의 CTE는 한 번만 참조하라"는 문장과 2회 스캔 퍼널 예시를 추가합니다.
   - 6개월 범위에서 여러 개의 `COUNT(DISTINCT)`, 조인 위의 `COUNT(DISTINCT)`, 무경계 윈도는 `422`/`40015`로 거부될 수 있으니 `approx_distinct`나 `GROUP BY`로 바꾸라고 안내합니다. 현재 안내 "Event counts: COUNT(DISTINCT event_id)"는 단일 집계에서는 맞지만, 병합 고유 사람 수(`C7`)는 정확형이 거부됐습니다.
4. **향후 `funnel` 도구와 M6 골든 테스트**는 2회 스캔 SQL(`measure.ts`의 `funnelTwoScanSql`)을 템플릿으로 쓰고, 정답은 `ground_truth.json`의 `funnel.*`로 고정합니다.
5. **`resolve_identity` SQL**: `first_edge`를 한 번만 참조하도록 바꾸면 엣지 스캔이 3회에서 1~2회로 줄어, 타임라인 2단계의 지연이 줄어듭니다.
6. (리드 영역) 생성기 README의 퍼널 정의 SQL은 정답 정의로는 맞지만, 그대로 실행하면 비용이 3배라는 점을 적어 두면 좋겠습니다. `docs/work-plan.md`의 P2 상태 갱신과, 보강 항목 1의 "`400`" 문구(실측은 `422`)도 반영해 주세요.

### 적재 레이아웃이 실제와 다른 점 (스캔 비용에 주는 영향)

- 하루 1파일(중앙값 81MB, 최대 110MB)로 적재했습니다. 실제 Pipelines는 60초마다 파티션별로 작은 파일을 쓰고 컴팩션이 128MB 목표로 병합합니다. 컴팩션이 따라잡은 뒤의 모습은 비슷하지만, **당일·전날 파티션에는 작은 파일이 많이 남아 있을 수 있습니다.** 파일 수가 늘면 계획 단계와 요청 수가 늘어, 최근 7일 타임라인 지연이 이번 측정보다 길어질 수 있습니다.
- 스냅샷·매니페스트가 7개뿐입니다. 실제 테이블은 약 2분마다 커밋하므로 6개월이면 커밋이 10만 건을 넘습니다. 스냅샷 만료(1일)와 매니페스트 재작성이 이를 어떻게 유지하느냐에 따라 계획 단계 지연이 더 생길 수 있는데, 이번 측정에는 반영되지 않았습니다.
- Parquet 작성기는 pyarrow(행 그룹 최대 1,048,576행, ZSTD, 딕셔너리, 컬럼 통계)이고, Pipelines는 parquet-rs입니다. 데이터가 정렬돼 있지 않아 행 그룹 통계로 걸러지는 양이 거의 없으므로, 스캔 바이트 차이는 작을 것으로 봅니다.
- `events`에는 Pipelines가 만든 부트스트랩 행 1개(프로젝트 `hapsu-p2-bootstrap`, 2026-11-29 파티션)가 있습니다. 모든 정답 쿼리는 `project_id = 'hapsu-poc'`와 6개월 `__ingest_ts` 범위로 이 행을 제외합니다.

### 다시 실행하기

`poc/1/README.md`를 보세요. 적재된 스택에 측정만 다시 하는 명령은 `poc/1/run.sh measure`입니다.

