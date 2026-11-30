# Hapsu v0 작업 계획 — 에이전트 팀용

> 기준 문서: [hapsu-project-brief.md](./hapsu-project-brief.md) 초안 v4.6 (Day 0 `GO_POC1` 및 v0 `hapsu cf` 단일 배포 경로 반영)
> 갱신: 2026-11-30. 요구사항의 원천은 항상 브리프이며, 이 문서는 **누가 무엇을 어떤 순서로 하는가**와 **게이트 판정 기준·현재 인수인계**만 다룹니다. 둘이 어긋나면 브리프가 우선합니다.

---

## 1. 계획의 핵심 판단

1. **PoC와 구현을 직렬로 두지 않습니다.** PoC는 버릴 프로토타입이 아니라 **실제 구현물의 첫 검증 실행**으로 취급하며, PoC 4~5 통과가 막는 것은 구현이 아니라 **운영 스트림 동결과 v0 릴리스**입니다.
2. **달력 시간이 임계 경로입니다.** PoC 2는 24시간 이상, PoC 5는 1주일 청구 대조가 필요합니다. PoC 3은 365일치 적재 당일에 본 실행을 마쳐 G1 판정을 수행하고, 대기가 필요한 후속 확인 A(약 26시간 뒤)·B(S+3 이후)는 G1을 막지 않는 후속 검증으로 분리합니다.
3. **스트림 스키마는 G2 전까지 전부 일회용입니다.** 스트림은 생성 후 수정할 수 없으므로 G2(운영 스트림 동결) 전에 만드는 모든 스트림·테이블은 `hapsu-<라벨>-<6자>` 임시 리소스이고, 운영용 이름은 G2 이후 사람 승인으로만 만듭니다.

---

## 2. 마일스톤과 게이트

| 단계 | 상태 | 내용 | 종료 조건 | 승인 |
|---|---|---|---|---|
| **Day 0 스모크** | 완료 | Basin 플랫폼 가정 9항목 실측 | `GO_POC1` (2026-11-28, PASS 7 / WARN 2 / FAIL 0) | — |
| **M0 기반** | 완료 | 모노레포·스키마 단일 원천·CI·프로비저닝 스크립트 | F1~F5 완료 | 리드 |
| **M1 병렬 구현 + PoC 1~3** | 진행 중 | 수집·MCP·정리 잡 코어 구현(완료), PoC 1·2(완료)·3(실행 중) | PoC 1~3 리포트(`poc/N/report.json`) 판정 | **G1: 사람** — 아키텍처 최종 확정 또는 폴백 분기 |
| **M2 통합 + PoC 4~5** | 진행 중 | CLI 프로비저닝·업그레이드(완료), 원격 MCP·캐시(완료), I8 iOS(완료), PoC 4·5 | PoC 4~5 리포트 판정(I8 완료) | **G2: 사람** — 운영 스트림 스키마·오류 응답 정책 동결 |
| **M3 v0 릴리스** | 대기 | 경계 TF 예시(D3), 공식 문서(D5), cleanup 이미지·npm 발행, 최종 점검 | 새 계정에서 `cf init` → SDK 4종 수집 → MCP 조회 → `cf upgrade` → `teardown` 통과 | 사람 |

상태 값은 `대기` · `진행 중` · `완료` · `차단` 네 가지이며, 4절 작업 표에도 같은 값을 씁니다. 작업을 시작·종료하는 에이전트가 자기 작업 행을 직접 갱신하고, 마일스톤 행과 `차단` 판정은 리드가 갱신합니다.

### G1 게이트 — 아키텍처 최종 확정 (2차 점검, 사람 승인)

**결정해야 하는 것**
1. **Lean Basin + 주간 TTL/GDPR 잡 최종 확정** vs **폴백 분기** (조회 엔진 / 수집 배관 / GDPR 구조)
2. **정리 잡 컨테이너 실행 방식(`exec`) 유지 확정** (8절 #7) vs 잡 단위 컨테이너 + R2 리포트 전환
3. **365일 규모 삭제 잡 구조 변경 필요 여부** (현 파티션당 1스텝 유지 vs 파티션 묶음·후보 프루닝 등)

**근거가 되는 큐**

| 근거 산출물 | 현재 상태 | 통과 큐 | 분기 / 실패 큐 |
|---|---|---|---|
| **PoC 1** (`poc/1/report.json`) | **완료 (`PASS`)** | 6억 행 환산 6개월 퍼널 5.8초·$0.119(≤$0.15), 7일 타임라인 p95 3.65초(<10초), 중복 1% 오차 0% | *(통과 완료 — `Container DuckDB` 폴백 기각)* |
| **PoC 2** (`poc/2/report.json`) | **완료 (`PASS`)** | 24.5시간 5,122,506건 유실 **0**(엣지 102,443건 유실 **0**), 가시성 지연 p95 **86.9초**(<150초), 불량 7,782건 적재 **0**·Pipelines 드롭 **0**, 배포 8회 무손실, 중복률 **0.018%**(플랫폼 0), CPU p50 중앙값 3.43ms·오류 0 | *(통과 완료 — `olup/porcupine` 회귀 기각. C8 예외: 런북 4.4 3건 + 실행 머신 회선 끊김 중 `oversize_gzip` 1건 타임아웃; C11 `tail.jsonl` 1.37GB 미측정)* |
| **PoC 3 당일 본 실행** (`poc/3/report.json`) | **실행 중** (별도 머신, 365일 규모) | TTL **< 30초**, `snap_changed=True`(>150초 준비 구간) 동시 커밋 성공, `events` 커밋 스텝 30분 제한 여유(내부 재시도 한도 내·25분 경고선 미만·5분/15분 유휴 경계 무사 통과), 공용 기기 타 유저 무손상, 커밋 실패 주입 고아 파일 **0**, 컨테이너 재사용률·피크 메모리 정상 | `snap_changed=True` 동시 커밋만 플랫폼 제약으로 실패 → **2-테이블(`landing`/`curated`) 도입 vs GDPR v1 연기 결정**(TTL 유지)<br>`exec` 유휴 종료·유실 또는 커밋 30분 근접 → **해당 스텝 R2 리포트 분리 또는 파티션 묶음 등 구조 변경 검토** |

> PoC 3 **후속 확인 A**(커밋 ~26시간 뒤 `1d` 스냅샷 만료 후 R2 옛 파일 물리 소멸·재조회)와 **B**(S+3 이후 Pipelines가 직접 쓴 파티션 재작성)는 G1을 막지 않으며, 실패 시 G1 이후 해당 항목을 다시 엽니다.

### G2 게이트 — 운영 스트림 스키마 · 오류 응답 정책 동결 (사람 승인)

**결정해야 하는 것**
1. **운영 스트림 스키마 최종 동결** (`events` 30컬럼 + `__ingest_ts`, `identity_edges` 9컬럼 — 승격 컬럼 7종 유지·조정, 웹 컬럼 3종 `page_host`·`page_path`·`referrer_host`는 posthog-js·analytics.js 실브라우저 녹화로 값 규칙 확인 후 동결)
2. **오류 응답 정책 최종 동결**: 폐기·미등록 쓰기 키 `401` 유지(8절 #8), 할당량 초과 `429 quota_exceeded`(`Retry-After ≤ 60초`) 장기 지속 정책(8절 #13)
3. **현실 월간 비용표·기본 DO 지출 상한(100GB/일·12GB/시간 ≈ 최악 $6/일)·운영 리소스 명명 정책 확정**

**근거가 되는 큐**

| 근거 산출물 | 현재 상태 | 확인·통과 큐 |
|---|---|---|
| **PoC 4** (`poc/4/report.json`) | 하네스·오프라인 23/23 완료, **실계정 대기** | • `hapsu cf init` **< 5분(300초)** + 사전 준비 단계 수 기록 + `teardown` 잔여 **0**<br>• Bearer 원격 MCP 6종 도구·`get_schema` SQL 예제·`result.metrics` 정상<br>• 정적 가드(`__ingest_ts`, 읽기 전용, `user_id` 경고, `LIMIT`) + `EXPLAIN` 사전 차단 정상<br>• **커스텀 도메인** warm 캐시 히트 p95 **< 50ms** (`verdict === "PASS"`)<br>• `hapsu cf upgrade` 후 커스텀 도메인·`workers.dev` 차단 유지 회귀 확인(`ingest` `preview_urls` 동작 포함) |
| **I8 RN 오류 재시도** (`poc/5/rn-recorder/results/`) | **완료** (Android 13/13 · iOS 필수 12/12) | • `400`/`401`: Android·iOS 양 SDK 모두 1회 폐기(iOS `0/3`, 선택 항목 iOS `segment-401-long`은 미실행 — `401` 유지 근거)<br>• `413`: Segment 1회 폐기(iOS `0/8`), PostHog `8→4→2→1` 분할 후 복구 전달(iOS `6/8`)<br>• `429`/`503`/`429+Retry-After: 10`: Segment 재시작 보존·복구 전달(iOS `3/3`, `~60초`/`~30초`, 중복 0), PostHog `Retry-After` 무시·이벤트당 3초 간격 4회 후 폐기(iOS `0/3`) (8절 #13 근거)<br>• 연결 끊김: 양 SDK 모두 재시작 보존·복구 전달(iOS `3/3`, HTTP 503과 구분) |
| **PoC 5** (`poc/5/report.json`) | 대기 (**1주일 청구 대조** 포함) | • 실제 SDK 4종 오류 코드별 재시도 표 검증 완료<br>• **승격 컬럼 7종 SDK별 적격 행 채움률** (스키마 동결 직접 근거)<br>• Python 서버 이벤트 Geo 미적용 · 이벤트당 바이트·배치 크기·부가 호출 + **1주일 실제 CF 청구서 대조** (비용표 확정 근거)<br>• 유출 키 공격 시뮬레이션에서 **DO 바이트 할당량이 설정 예산 이내로 과금 폭주 억제** |
| **PoC 3 후속 확인 A·B** | G1 비차단, G2 전 마감 권장 | • `1d` 스냅샷 만료 후 R2 옛 파일 물리 소멸 & 재조회 시 대상 0건·정상 행 불변 ("~3일 내 물리 삭제" 약속 근거)<br>• S+3 이후 Pipelines 직접 작성 파티션 삭제 재작성 성공 |

---

## 3. 레포 구조 (확정)

```text
packages/schema      스트림 스키마 단일 원천(JSON) → TS 타입·Zod 검증기·get_schema 문서 생성
packages/core        순수 정규화 로직 (시간 결정표, event_id, 위생 규칙, 상한) — Workers API 의존 없음
apps/ingest          hapsu-ingest Worker (Hono, 어댑터, 사전 검증, WriteKeyQuota DO, Pipelines 전송)
apps/mcp             hapsu-mcp Worker (McpHandler, ToolRegistry, BasinSqlClient, SQL 가드, 캐시)
apps/cleanup         hapsu-cleanup (Cron + Workflows Worker, PyIceberg 컨테이너 이미지)
packages/cli         npx hapsu (cf init / upgrade / status / teardown / queue-delete-user / tool call)
examples/terraform-edge  init 이후 경계 하드닝 Terraform 예시(커스텀 도메인·Access, PR CI validate, D3, G2 이후)
fixtures/            SDK 녹화 픽스처 (sdk/버전/시나리오 단위)
poc/                 PoC 1~5 하네스·합성 데이터 생성기·리포트
e2e/                 야간 스테이징 E2E (일회용 인스턴스 생성 → 수집 → MCP 조회 → TTL·GDPR → 정리)
docs/                브리프, 작업 계획, 러너북, Day 0 스모크 결과, 중간 점검 기록
```

`packages/schema`와 `packages/core`의 공개 인터페이스가 트랙 간 유일한 계약입니다. 이 둘의 변경은 리드만 병합합니다.

---

## 4. 작업 분해

### M0 기반

| ID | 상태 | 작업 | 산출물 | 선행 |
|---|---|---|---|---|
| F1 | 완료 | pnpm 워크스페이스·TypeScript·lint·vitest(`@cloudflare/vitest-plugin`) 골격, 빈 Worker 3개 | 레포 구조, `pnpm check` 통과 | — |
| F2 | 완료 | 스키마 단일 원천(`packages/schema/tables/*.json`) → TS 타입·Zod 검증기·Pipelines 스키마·문서 생성 | `packages/schema`, 일치 테스트 | F1 |
| F3 | 완료 | `AGENTS.md`: 작업 규약, 디렉터리 소유권, 완료 정의 | `AGENTS.md` | F1 |
| F4 | 완료 | PR CI: 타입 검사·lint·단위·계약 테스트 | `.github/workflows/ci.yml` | F1 |
| F5 | 완료 | 스테이징 프로비저닝 스크립트: 접두사 가드·종료 시 정리 보장 | `poc/lib/provision` | F2 |

### M1 — 수집 트랙 (I)

| ID | 상태 | 작업 | 브리프 | 선행 | 비고 |
|---|---|---|---|---|---|
| I1 | 완료 | 시간 결정표(`occurred_at`·`time_basis`, 불변식), `event_id`(`h1:`/`r1:`, 128자 초과 해시) | 6.3 | F2 | 표 기반 테스트 고정 |
| I2 | 완료 | 필드·문자열 위생: ID 문자열화·격리 규칙, UTF-8 치환, 열거형 정규화, JSON 객체 래핑, 무의미 ID 목록 | 6.2 공통 1·4 | F2 | |
| I3 | 완료 | Segment 어댑터: `/v1/b`, `/v1/batch`, 설정 응답, Basic/본문 `writeKey`, 매핑표 행 단위 구현 | 6.2, 6.3 | I1, I2 | |
| I4 | 완료 | PostHog 어댑터: `/batch/`, `/capture/`, 부가 호출 고정 응답, `$snapshot` 폐기, allowlist `$` → `context`, `offset`·`$ignore_sent_at` | 6.2, 6.3 | I1, I2 | |
| I5 | 완료 | 전송 계층: 스트림 스키마 사전 검증, 5MB 청크 분할, 이벤트 단위 격리 카운터, `identity_edges` 전송 조건·폐기 필터·isolate LRU | 6.2 공통 3, 6.3 | F2 | |
| I6 | 완료 | HTTP 셸: 라우팅, gzip 스트리밍 해제와 5MB 상한, DO 바이트 할당량(`WriteKeyQuota`), Rate Limiting, 오류 응답 정책, `/healthz`, 클라이언트 한정 Geo, 본문 키 로그 제거 | 6.2 공통 1·2·5 | I3, I4, I5 | 쓰기 키 매핑은 `INGEST_WRITE_KEYS` Secret |
| I7 | 완료 | Python SDK 라이브 계약 테스트(`segment-analytics-python` 2.4.0, `posthog` 7.91.4)와 픽스처 녹화 | 6.2 공통 6 | I6 | |
| I8 | 완료 (Android 13/13·iOS 필수 12/12) | RN SDK 2종 오류 재시도 실측 완료, 기존 실녹화 84개 CI 유지 | 6.2 공통 6, PoC 5 | I6 | [전체 요약](../poc/5/rn-recorder/results/README.md) · [iOS 오류 7개 결과](../poc/5/rn-recorder/results/ios-retry-20261129/README.md): 123요청, 대기·재시작·복구 검증. iOS 장기 401은 선택·미실행. G2 정책 동결은 별도 |

### M1 — 조회 트랙 (M)

| ID | 상태 | 작업 | 브리프 | 선행 | 비고 |
|---|---|---|---|---|---|
| M1 | 완료 | `BasinSqlClient`: REST 호출, `EXPLAIN FORMAT JSON` 바이트 추출, `result.metrics` 반환, 30초 타임아웃 | 6.4, 6.5 | F1 | 엔진 교체 가능 인터페이스 |
| M2 | 완료 | SQL 정적 가드: `events` `__ingest_ts` 범위 술어 필수, `user_id`/`anonymous_id` 단독 경고, 읽기 전용 강제, `LIMIT` 기본 500·최대 10,000 | 6.4 | F1 | 우회 적대적 테스트 포함 |
| M3 | 완료 | `ToolRegistry` + 도구 6종, `get_schema` 본문(프루닝·중복 보정·병합 CTE·JSON getter·묘비 안내) | 6.5 | M1, M2, F2 | |
| M4 | 완료 | `McpHandler`: Streamable HTTP, Bearer 인증 (Access JWT 선택) | 6.5 | M3 | OAuth는 v0 범위 밖 |
| M5 | 완료 | Workers Cache API 메타데이터 캐시(도구별 5~15분) | 6.4 | M3 | 커스텀 도메인 지연 검증은 PoC 4에서 수행 |
| M6 | 완료 | 골든 테스트: P1 합성 데이터에 대한 도구 6종 기대 출력 고정 | 6.5 | M3, P1 | |

### M1 — 정리 잡 트랙 (C)

| ID | 상태 | 작업 | 브리프 | 선행 | 비고 |
|---|---|---|---|---|---|
| C1 | 완료 | PyIceberg 컨테이너 이미지 + TTL: 365일 초과 닫힌 파티션 메타데이터 드롭(`events`, `identity_edges`) | 6.4 | F5 | |
| C2 | 완료 | GDPR 배치: 삭제 술어(PostHog `user_id IS NULL` 포함), 공용 기기 묘비 처리, CoW 2단계 커밋, 고아 파일 정리, 컴팩션 OFF/ON, 내부 재시도 계측 | 6.4 | C1 | 실패 시 컴팩션 복구 포함 |
| C3 | 완료 | Cron(주간 일요일 18:37 UTC) → Workflows(TTL→GDPR) → Containers(`exec`) 오케스트레이션, 파티션 단위 스텝 재개 | 6.4 | C1 | |
| C4 | 완료 | R2 삭제 큐 파일 형식 + `hapsu queue-delete-user` | 6.6 | C2 | |

### PoC 트랙 (P) — 구현물을 검증 대상으로 사용

| ID | 상태 | 작업 | 선행 | 달력 시간 | 비고 |
|---|---|---|---|---|---|
| P1 | 완료 | 합성 데이터 생성기(이벤트 200종, 키 30~50개, 유저 100만, 중복 1%, 실제 비율 `identify`) | F2 | — | |
| P2 | 완료 | **PoC 1**: 1~3억 행 적재 후 5개 측정 실행, 리포트 (`poc/1/report.md`) | P1, F5 | 완료 | 판정 `PASS` (아래 실측 전제 참고) |
| P3 | 완료 | **PoC 2**: 24시간 소크 + 장애 주입 + 배포 중 트래픽 (`poc/2/report.md`) | I5, I6 | 완료 (24.5h) | 런북 기준 `PASS` (아래 실측 요약 참고). 인스턴스 `hapsu-soak-dd53ef` 정리 완료 |
| P4 | 진행 중 (별도 머신 당일 본 실행 중) | **PoC 3**: 365일치 당일 본 실행(TTL + GDPR `snap_changed=True`·365일 유저·공용 기기·커밋 실패 주입) + 후속 확인 A(약 26시간 뒤)·B(S+3 이후) | C1, C2, P1 | 당일(G1) + 후속 확인(비차단) | 당일 리포트로 G1 판정 |
| P5 | 진행 중 (하네스·오프라인 23/23 완료, 실계정 대기) | **PoC 4**: `cf init` → `teardown` 시간, Bearer MCP, 가드레일·캐시 검증 | D1, M4, M5 | — | `poc/4/poc4.mjs`, `poc/4/test/selftest.mjs` 완료. 커스텀 도메인 준비 대기(최대 10분)와 정리 후 Workers Custom Domain 잔여 확인 추가. PoC 3 후 실계정 실행 (`cf upgrade` 후 커스텀 도메인·`workers.dev` 차단 유지 회귀 확인 포함) |
| P6 | 대기 | **PoC 5**: 실제 SDK 4종 트래픽, 재시도, 승격 컬럼 채움률, 유출 키 DO 할당량 공격, 1주일 비용 대조 | I7, I8 | **1주일**(청구 대조) | 선행(`I7`·`I8`) 완료 — 하네스·오프라인 자체 검사 선행 착수 가능, 실계정 실행(공격·1주일 청구 대조)은 PoC 3 후 사람 승인. 6.8 비용표·스트림 스키마 확정 근거 |

각 PoC는 단일 명령, 종료 시 정리 보장, `report.md` + 기계 판독 `report.json`(통과 기준별 실측값·판정 코드, 시크릿·계정 ID 제거) 계약을 따릅니다.

**PoC 1 실측으로 확정된 Basin SQL 전제 (2026-11-29, `poc/1/report.md`, `PASS`)**:
- 예산 거부는 HTTP `400`이 아니라 **`422`, 코드 `40015`**("scan budget exceeded")입니다.
- Basin SQL은 **CTE를 참조할 때마다 다시 스캔**합니다(2회 스캔 $0.119 vs 3회 참조 $0.356).
- `EXPLAIN` 추정치는 프루닝 후 남은 파일의 전체 크기라 실제 스캔의 2.3~1,228배이며, SELECT 목록의 스칼라 서브쿼리 안 스캔은 0바이트로 추정됩니다.
- 월 단위로 쪼개 실행한 고유 유저 수 단순 합산은 틀립니다(퍼널 1단계 +43%, 3단계 −30%).

**PoC 2 실측 요약 (2026-11-30, `poc/2/report.md`, 런북 기준 `PASS`)**:
- 24.5시간 정상 50건/초 + 1,000건/초 버스트 25회(실행 ID `p2de6zu6`, DO 바이트 할당량 포함 코드): 응답 이벤트 5,122,506건 유실 **0**, 엣지 102,443건 유실 **0**, 가시성 지연 p50 56.8초·p95 **86.9초**(최악 시간대 141.8초), 불량 7,782건 적재 **0**(같은 배치 정상 동료 3,125건 유실 0), Pipelines GraphQL `userErrors`/`decodeErrors` **0**, 배포 8회 유실 **0**, 총 221,917요청 중 Worker 오류 **0**(CPU p50 중앙값 3.43ms·p99 21.27ms), 중복률 **0.018%**(927건 전부 실행 머신 회선 끊김 재전송, 플랫폼 중복 0). 추정 지출 ~$0.12~0.15.
- 예외·미측정: 하네스 자동 판정 `FIX_AND_RERUN_POC2`는 C8(런북 4.4 예외 3건: `byte_rate_limit`·`ip_rate_limit`·`send_failure` + 실행 머신 2차 회선 장애 중 `oversize_gzip` 1건 연결 타임아웃) 때문이며, Worker 결함 아님으로 예외 인정. C11은 `tail.jsonl`(1.37GB)이 Node `readFileSync` 문자열 길이 한도를 넘어 미측정(리허설 19/19 일치, C6·C7로 간접 확인). `send_failure`의 삭제 스트림 `send()` reject 여부는 필요 시 단발 확인.

### M2~M3 — 배포 DX 트랙 (D)

| ID | 상태 | 작업 | 브리프 | 선행 | 비고 |
|---|---|---|---|---|---|
| D1 | 완료 | `npx hapsu cf init` / `upgrade` / `status` / `teardown`, npm `package` DeploySource(`build:package`/`prepack`) | 6.6 | F5, I6, M4 | `cf upgrade` 원격 `workers_dev` 보존 + 배포 전 양 스트림과 선택한 repo/package 스키마 비교·불일치/조회 실패 차단 완료(`--dry-run`·`--only`·`--skip-verify` 포함). 2026-11-30 실계정 읽기 전용 스키마 응답을 익명화 픽스처로 검증, `pnpm check` 통과·별도 Claude 리뷰 반영. 실계정 업그레이드 1회 확인(PoC 4 회귀 포함) 및 G2 후 운영 이름 정책 반영 남음 |
| D2 | 완료 | `hapsu tool call` (ToolRegistry 재사용) | 6.5 | M3 | |
| D3 | 대기 | 경계 하드닝 Terraform 예시 (`examples/terraform-edge/`: 커스텀 도메인·Access, PR CI `terraform validate`) | 6.6 | G2 | 풀 스택 TF는 v1 재검토(8절 #14) |
| D4 | 완료 | 야간 스테이징 E2E (`e2e/`, `.github/workflows/nightly-e2e.yml`) | 6.6 | D1, C3 | 최신 `main` 실계정 PASS(14분, 잔여 0). GitHub 시크릿 등록 완료, 다음 19:17 UTC 자동 실행 확인 예정 |
| D5 | 진행 중 (초안 작성 완료, G2 후 확정) | 공식 문서: SDK 4종 연동, 설치·업그레이드·CI 가이드(`cf upgrade --source package`/`cf status`)·경계 하드닝 절차(도메인→Access→`ACCESS_AUD`→`workers.dev` 차단)·자격 증명 수동 로테이션(계정 토큰 TF 발급은 `tfstate` 경고 포함 문서만 수록)·GDPR·토큰 권한(`Account Analytics Read`), IP·PII 정책, 비용·지출 상한 공식, 에이전트용 SQL 가이드 | 6.7 | G2 | `docs/guides/` 5종 + `README.md` 사전 릴리스 초안 작성. G1/G2 미확정 항목은 `TODO(G1)`/`TODO(G2)` 표기; CI 가이드·경계 하드닝·수동 로테이션·`workers.dev` 보존 반영 예정 |
| D6 | 완료 | 관측성: 격리 표본 로그(`ingest.quarantine_sample`, 0.1), `cf status` Pipelines GraphQL 드롭 지표 | 6.7, 8-7 | I5 | 현재 토큰으로 실제 조회 확인 |

---

## 5. 실행 순서

```text
M0   F1 → F2 → F3·F4·F5 (완료)
      │
M1   ├─ 구현   I1~I8 · M1~M6 · C1~C4 (완료)
      └─ PoC    P1·P2(PoC 1 PASS) · P3(PoC 2 PASS) · P4(PoC 3 실행 중)
      ══ G1: PoC 1~3 판정 (사람) ══
M2   D1·D2·D4·D6(완료) ─→ P5(PoC 4 실계정)    I7·I8(완료) ─→ P6(PoC 5, 1주)
      ══ G2: 스트림 스키마·오류 응답 정책 동결 (사람) ══
M3   D3(경계 TF 예시) · D5(문서) · cleanup 이미지/npm 발행 ─→ 새 계정 최종 릴리스 점검
```

---

## 6. 에이전트 팀 운영 규약

- **역할**: 리드(작업 배정, `packages/schema`·`packages/core` 변경 병합, 검토·통합, 게이트 취합) / 구현 워커(독립 자식 워크트리에서 작업 ID 수행, 미커밋 상태로 보고) / 교차 모델 리뷰 유지.
- **완료 정의**: `pnpm check` 통과, 브리프 규칙별 테스트, 브리프와 다르거나 미명시된 결정 기록, `docs/work-plan.md` 상태 갱신.
- **Cloudflare 계정 안전 규칙**: 임시 리소스는 `hapsu-<작업ID>-<6자>` 접두사만 생성·삭제. 운영용 이름(`events`, `identity_edges`)은 G2 이후 사람 승인으로만 생성·삭제. 토큰은 환경 변수로만 주입하고 레포·로그·리포트에 남기지 않으며, R2 Admin 토큰은 수집 트랙에 주지 않음. 비용 발생 실행·인스턴스 삭제는 사람 사전 승인.

---

## 7. 사람이 해야 하는 일 (남은 항목)

| 시점 | 내용 |
|---|---|
| G1 | PoC 1~3 판정 승인(PoC 3은 당일 본 실행 리포트 기준), 폴백 분기 및 `exec` 유지 확정 |
| M2 | PoC 4 커스텀 도메인 제공(실계정 캐시 `<50ms` 게이트용) |
| M2 | PoC 5 공격 시뮬레이션·1주일 청구 대조 실행 승인 |
| G2 | 승격 컬럼 7종·운영 스트림 스키마·오류 응답 정책(`401`, `429` 60초)·비용표 동결 승인 |
| M3 | `hapsu-cleanup` 컨테이너 이미지·npm `hapsu` 패키지 발행 및 릴리스 승인 |

---

## 8. 미결 사항 (남은 결정)

확정 완료되어 코드·브리프에 반영된 결정은 생략했습니다(v0 Bearer 전용, `INGEST_WRITE_KEYS` Secret, 격리 카운터+표본 로그, 공용 기기 최초 소유자 묘비, 주간 일요일 18:37 UTC TTL→GDPR 스케줄, `WriteKeyQuota` DO 출력 바이트 할당량, Segment RN `2.24.x` 상향 및 실녹화 84개 CI 연결, PoC 3 당일 본 실행+후속 확인 A·B 분리, PyIceberg 내부 재시도 계측 `4f0f459`).

| # | 사항 | 관련 게이트 | 현재 방침 및 확인 포인트 |
|---|---|---|---|
| 7 | 정리 잡 컨테이너 명령 전달 방식(`exec` 유지 여부) | **G1** | **1차 점검 결정**: PoC 3 당일 본 실행 결과 확인 후 `exec` 유지 최종 확정(리허설: 유실 재시도 0, 148/148 재사용, 최장 `exec` 139초). **외부 사례 점검(2026-11-29)**: `ctx.container.exec()`는 Sandbox SDK 1.0도 채택한 방향이고, HTTP 프록시(`containerFetch`+`sleepAfter`)는 조기 `SIGTERM`·`inflightRequests` 누수 이슈(#138·#162·#241·#242)가 잦으며 스텝별 `start()`+`monitor()`는 ~730회 콜드 스타트 부담이 큼. **PoC 3 중점 관찰**: 365일 `events` 커밋이 **5분(`INACTIVITY_TIMEOUT_MS`)·15분 경계**를 넘을 때 유휴 종료·hang 없이 완주하는지 확인(장시간 커밋만 문제가 나면 해당 스텝만 R2 리포트로 분리 검토). **G1 이후 `exec` 확정 시 보강 후보**: ① `apps/cleanup/src/container.ts` `constructor`에 `setInactivityTimeout` 복구 추가(DO 재시작 대비), ② `stderr` 크기가 문제 되면 `process.output()` 대신 스트리밍 tail 전환(DO 128MB 보호) |
| 8 | 폐기·미등록 쓰기 키 응답 코드(`401` 유지 여부) | **G2** | **1차 점검 확정 · 실측 근거 완료**: `401` 유지(Android 13/13·iOS 필수 12/12 실측에서 Segment RN `2.24.2`·PostHog RN `4.87.3` 모두 400·401 1회 폐기 확인; Android는 608초 장기 401 재전송 0건, iOS 선택 항목 `segment-401-long`은 미실행). **G2 사람 최종 동결 승인 대기**(구버전 Segment 2.22.x 이하는 계속 재전송함) |
| 13 | 할당량 초과(`429 quota_exceeded`) 장기 지속 시 정책 | **G2** | **1차 점검 확정 · 실측 근거 완료**: 현 동작(`Retry-After` 최대 60초) 유지. Android·iOS 모두 Segment RN `2.24.2`는 429(~60초)·429+`Retry-After: 10`(~30초) 재시작 후 보존·복구 시 중복 0 전달(장기 시 최대 100회/12시간 후 폐기, SDK 소스), PostHog RN `4.87.3`은 `Retry-After`를 무시하고 이벤트당 3초 간격 4회 시도 후 폐기(iOS 429+`Retry-After` 집계 8회는 앞선 413 배치 축소 영향으로 서로 다른 2개 배치의 각 4회 시도; 연결 끊김은 HTTP 429/503과 달리 양 SDK 모두 재시작 보존·복구 전달). **G2에서 최종 선택 대기**(현 동작 문서 명시 / `Retry-After` 연장 / 초과분 200 폐기) |
| 14 | 풀 스택 Terraform v1 재검토 | **v1** | **확정 (2026-11-29, 교차 검토·사람 승인)**: Cloudflare Provider `v5.29.0` 기준 Containers Application 리소스 부재 및 `cloudflare_r2_data_catalog.maintenance_config` 읽기 전용 제약으로 v0는 `hapsu cf` 단일 배포 + 경계 하드닝 TF 예시(`examples/terraform-edge/`)로 확정(브리프 4·5·6.6절 반영). **재검토 트리거**: ① Provider에 Container Application 리소스(또는 `worker_version.containers`의 이미지·`instance_type`·`max_instances`) 추가 **AND** ② `cloudflare_r2_data_catalog.maintenance_config` 쓰기·`Update()` 지원(가점: 시크릿 write-only/ephemeral), **OR** ③ TF 의무화로 도입 불가 외부 요청 누적(예: 서로 다른 조직 3곳). 릴리스 체크리스트에서 Provider 변경 이력 추적 |

---

## 9. 현재 상태와 인수인계 (2026-11-30 기준)

새 세션이 이 절만 읽고 이어받을 수 있도록 핵심 상태만 유지합니다. 장시간 PoC(PoC 2·3) 실행 절차는 [poc-runbook.md](./poc-runbook.md)에 있습니다.

**코드베이스 상태 (`main`, 최신 커밋 `c6b2a7c`)**
- 최근 통합: 1차 점검 전 코드리뷰·구조 단순화(`5270883`..`c9f269a`), PR #1(`1a54225`, Android 13/13·iOS 5/12 실녹화 84개), 병렬 3건 통합(`5b2ce30` 실녹화 84개 CI 연결·`responses.ts` 갱신, `52bf94a` CLI `cf upgrade`·npm `package` DeploySource, `832d45b` PoC 4 하네스·오프라인 17/17), `c7e4dfd`(컨테이너 `exec` 외부 사례 점검 반영), `e35324a`(D5 공식 가이드 초안 5종·README), `e26ba3b`(v0 경계 하드닝 TF 스코프 확정·`cf upgrade` `workers.dev` 보존), PR #2(`1cd33a1`, I8 iOS 오류 7개 실측 완료·`responses.ts` 주석 갱신), PR #3(`87160bf`, 30컬럼 스키마·웹 SDK·프라이버시 설정), PR #4(`34b3b45`, 예약 GDPR ID 수정·PoC 3 하네스 복구), `25a6acd`..`c32eaf7`(CLI 스키마 호환성 가드·cleanup TTL 병렬화·PoC 4 커스텀 도메인 대기·문서/README 개편), PR #6(`c6b2a7c`, PoC 2 24.5시간 소크 리포트 `PASS`).
- 통합 검증 통과(Node `v24.15.0`): `pnpm check` 60파일 2,192 테스트 PASS + `poc/4/test/selftest.mjs` 17/17 + `poc/5/rn-recorder/selftest/selftest.ts` 54/54 + cleanup `pytest` 173 + `poc/3/poc3 selftest` 83 + `provision` `pytest` 12.
- PoC 3 리허설 기준선(`poc/3/rehearsal/report.md`, 75일·295파일): `events` 커밋 139초(`head_moved_during_commit: true`, 충돌 0), `identity_edges` 커밋 15초, 파티션당 rewrite 15.1초(365일치 단순 곱 약 3시간 추정), 피크 메모리 234MB, 컨테이너 재사용 148/148, 고아/표시 객체 0.

**계정에 남아 있는 리소스 (함부로 삭제 금지)**
- **PoC 1 스택** `hapsu-p2-wejnc9` (`poc/1/STACK`): 버킷·테이블만 유지(1억 행, 약 18GB). `events_x6`가 `events` 데이터 파일을 참조하므로 purge 드롭 금지.
- **PoC 3 본 실행 인스턴스**: 별도 머신에서 실행 중(후속 확인 A·B 종료까지 유지).
- PoC 2 소크 인스턴스(`hapsu-soak-dd53ef`), 스테이징·임시 인스턴스: 정리 완료(`provision.py list` 잔여 없음 확인). 점검 명령: `uv run --script poc/lib/provision/provision.py list`

**다음에 할 일 (순서대로)**
1. **PoC 3 완료 대기 → G1(2차 점검) 판정**: PoC 1·2 완료(`PASS`). PoC 3 당일 본 실행 리포트가 나오면 2절 G1 큐 판정(PoC 3 후속 확인 A·B는 비차단 진행 후 인스턴스 정리).
2. **PoC 3 종료 뒤 실계정 검증 묶음**:
   - **PoC 4 (`P5`) 실계정 실행** (커스텀 도메인 연결 포함)
   - **`hapsu cf upgrade` 실계정 1회 확인** (커스텀 도메인·`workers.dev` 차단 보존 회귀 확인 포함)
   - **수집 Worker 서버 처리 시간 p50 ~370ms 원인 실측** (`timings_ms` 계측 반영 완료)
   - **(선택) PoC 2 `send_failure` 단발 확인** (삭제된 스트림 `send()`가 실제로 throw → 503 반환하는지 검증)
   - **야간 E2E(D4) GitHub Actions 자동 실행 첫 결과 확인** (19:17 UTC)
3. **PoC 5 (`P6`) 하네스 준비·실행 → G2 동결**: I8 완료로 선행 해제됨(하네스·오프라인 자체 검사는 PoC 3 대기 중 선행 가능) → PoC 5 실계정 실행(공격 시뮬레이션·1주일 청구 대조) → 2절 G2 큐 판정 및 스키마·오류 응답·비용표 동결.
4. **M3 v0 릴리스**: D3(경계 TF 예시), D5(외부 셀프호스터 문서), G2 후 운영 이름 정책 반영, cleanup 컨테이너 이미지·npm `hapsu` 발행, 새 계정 최종 점검. *(D5 문서 초안·릴리스 워크플로 초안은 PoC 대기 중 선행 가능)*

**운영·작업 방식 메모**
- **커밋·푸시 vs 승인**: 검토·테스트를 마친 변경은 리드가 판단해 커밋·푸시하고 사후 알림(사용자 지시, 2026-11-29). Cloudflare 인스턴스 삭제와 비용 발생 실행은 사전 승인.
- **동시 배포 회피**: 이 머신의 Node IPv6 `fetch failed` 이슈(CLI에 재시도 및 주소당 2초 대기 적용 완료)와 계정 충돌 방지를 위해 인스턴스 배포 실행은 동시에 여러 개 돌리지 않음.
- **환경**: Node 24(`.nvmrc`, 현재 설치 `v24.15.0`, 기본 Node 20이므로 `nvm use` 또는 `$HOME/.nvm/versions/node/v24.*/bin` 사용). 토큰은 루트 `.env`에서 읽고 출력 금지.
- **도구 주의사항**: Cloudflare API를 Python `urllib`로 부르면 403/1010 봇 차단에 걸리므로 `curl` 또는 Node `fetch` 사용. `gh run view --log`는 64KiB 초과 줄에서 출력이 끊기므로 원본 로그는 `gh api repos/<owner>/<repo>/actions/jobs/<id>/logs`로 확인.
