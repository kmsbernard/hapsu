# Hapsu 프로젝트 브리프 — Cloudflare 서버리스 변형안 (Lean Basin)

> 상태: **초안 v4.6** (2026-11-29, **Day 0 스모크 9항목 실측 통과 `GO_POC1`** 및 **v0 배포 경로 `hapsu cf` 단일화·경계 Terraform 예시 분리** 반영 — `__ingest_ts` 파티션 프루닝, ~2분 가시성 지연, `result.metrics` 실측 스캔량, 스냅샷 최소 `1d`, `MIN_BY` 미지원 등 실측 확정)
> 표기: **[확정]** 은 확정된 제품·범위 결정, **[CF 변경]** 은 극강의 단순함과 제로-옵스 서버리스 전환을 위해 조정된 설계·목표, **[제안]** 은 PoC 후 최종 동결할 권장안입니다.

> **한눈에 보는 Lean Basin 아키텍처 (v3 대비 압축 결과)**
>
> - **배포 부품**: 상시 서버리스 **4종**(`hapsu-ingest` Worker · `Basin Pipelines 2세트 / Iceberg 2테이블` · `hapsu-mcp` Worker · `Basin SQL`) + 비정기 **주간 정리 잡 1종**(`hapsu-cleanup`, 주 1회 Workers Cron Trigger → **Cloudflare Workflows + Cloudflare Containers** scale-to-zero로 100% CF 내 완결: 초경량 TTL 드롭 + 요청 누적 시 주간 GDPR 배치).
> - **부품 간 규약**: **0개** (2-테이블 분리 없음, 워터마크 없음, `UNION ALL` 없음, CTE 자동 주입 없음, Metadata DO·5분 메타데이터 Cron·KV 없음, 수집 키별 바이트 할당량 DO를 제외하면 상태를 가진 자체 코드 0).
> - **유지하는 핵심**: 이름 `Hapsu` + MIT, **원격 MCP [확정]**, **v0 어댑터 2종: Segment + PostHog (React Native + Python 서버 SDK 공용) [확정]**, 표준 이벤트 스키마, 식별자 병합(`identity_edges`), 365일 TTL + 주간 GDPR 유저 삭제, 표준 Apache Iceberg + R2(zero-egress).
> - **단순함을 위해 완화한 목표**: ① 중복은 **`at-least-once`**(고유 유저 기반 퍼널·리텐션은 정확, 건수·합계만 필요 시 `event_id` distinct 보정), ② 미정렬 타임라인 수용(수 초~수십 초, **기본 범위 7일**), ③ 메타데이터는 요청 시점 Basin SQL + Workers Cache API(커스텀 도메인 기준 5~15분 캐시, 회당 1센트 미만), ④ 조회 엔진은 **Basin SQL 단일 확정**(탈락 시에만 Container DuckDB 폴백).
> - **막다른 길이 아닌 확장 경로**: 향후 실측 임계값(타임라인 p95 > 30초, 중복률 > 1%, 월 스캔 비용 > $20, 억 단위 JSON `400` 거부)을 넘으면 현재 `events` 테이블을 그대로 `events_landing`으로 두고 옆에 `curated` + 일간 정렬/중복 정리 모듈만 추가합니다(수집 경로 변경 0).

---

## 1. 프로젝트 이름 및 라이선스

**Hapsu (합수)** [확정] · 라이선스: **MIT** [확정]

- 뜻: 여러 물줄기가 하나로 합쳐지는 지점. 여러 SDK 프로토콜이 하나의 표준 이벤트 스키마로 모이는 구조를 가리킵니다.
- 확인한 것 (2026-11-28 조회):
  - `crates.io`와 `npm` 레지스트리에 `hapsu` 패키지가 없습니다.
  - `github.com/hapsu`는 사용 중이며 `github.com/hapsu-dev`는 비어 있습니다. 개인 계정 레포 또는 `hapsu-dev` 조직을 사용합니다.
- 확인하지 않은 것: 도메인, 상표 (필요 시 추후 확인).

---

## 2. 한 줄 정의

에이전트가 **원격 MCP**로 분석하는 오픈소스 **서버리스 셀프호스팅** 이벤트 수집기. 다양한 클라이언트·서버 SDK를 Cloudflare Workers 어댑터 레이어로 받아 하나의 표준 이벤트 스키마로 **Cloudflare Basin(R2 위 Apache Iceberg)**에 저장하고 **Basin SQL**로 조회합니다. (MCP는 읽기 중심이며 쓰기는 선택 사항입니다.) [CF 변경]

---

## 3. 배경

- PostHog를 대체할 셀프호스팅 이벤트 수집기가 필요합니다.
- 사람이 보는 웹 대시보드는 필요하지 않습니다. 데이터의 주 소비자는 에이전트입니다.
- 기존 대안(PostHog 셀프호스팅, Jitsu, RudderStack, OpenPanel, Pug 등)은 Kafka·NATS·Redis·ClickHouse·Postgres 등 운영 구성요소가 무겁거나 대시보드 중심입니다.
- **VPS 단일 컨테이너안의 부담과 중복성**: VPS + Rust + DuckLake 단일 컨테이너안은 벤더 중립적이지만, 운영자가 VPS·디스크·OOM·SQLite 백업·WAL 크래시 복구·HTTPS 인증서를 직접 관리해야 하며 Go + DuckLake 기반 `olup/porcupine`(MIT, v0.25)과 제품 범위가 크게 겹칩니다.
- **Lean Basin의 포지셔닝** [CF 변경]: 외부 셀프호스터에게 *"상태를 가진 서버·DB·백업·크론 없이 본인 Cloudflare 계정에 CLI 마법사로 5분 만에 띄우는 극단적으로 단순한 AI 에이전트용 PostHog/Segment 대체제"*를 제공합니다. 기존 Cloudflare 선행 사례(`cliftonc/icelight`는 BI/대시보드 예제, `sidequery/hogflare`는 LICENSE 없음·PostHog 전용·MCP 없음)가 채우지 못한 **"다중 SDK 어댑터(Segment + PostHog, 모바일·Python 서버) + 표준 스키마 + 식별자 병합 + 원격 MCP + 주간 TTL/GDPR"** 빈자리를 겨냥합니다.

---

## 4. 목표

1. **에이전트 퍼스트 & 원격 MCP** [확정]: 사람용 UI는 최소화하고 **원격 MCP(Streamable HTTP)**를 주요 인터페이스로 제공합니다. 에이전트는 **특정 유저 타임라인 추적·디버깅(기본 7일)**과 **수개월치 임의 JSON 속성 기반 퍼널·리텐션·세그먼트 집계(식별자 병합 포함)**를 모두 수행할 수 있어야 합니다.
2. **표준 이벤트 스키마** [확정]: 모든 이벤트를 하나의 표준 스키마로 저장합니다.
3. **다양한 클라이언트·서버 SDK 지원 (어댑터 레이어)** [확정]: 어댑터 레이어를 통해 **v0에서 Segment와 PostHog 프로토콜을 모두 지원**해 React Native 모바일 앱과 **Python 백엔드 서버**를 drop-in으로 수용하고, 향후 타 SDK도 갈아 끼우거나 추가할 수 있게 합니다.
4. **단일 조회 엔진 & 개방형 포맷** [CF 변경]: 조회 엔진은 **Basin SQL** 하나로 고정해 에이전트에게 노출되는 SQL 방언을 통일합니다. 저장 포맷은 표준 **Apache Iceberg(Parquet) on R2**(zero-egress)를 사용해 데이터 락인을 없앱니다. *(PoC 1에서 Basin SQL이 기준 미달일 때만 `Container DuckDB`로 폴백합니다.)*
5. **극강의 단순함 & 제로-옵스 셀프호스팅** [CF 변경]: 수집 키별 바이트 할당량 DO를 제외하면 상태를 가진 자체 코드·상시 컨테이너·Cron·KV 없이 4종의 Cloudflare 매니지드 부품으로 동작하며, 기존 Workers Paid 계정에서 `npx hapsu cf`(토큰 입력 후 초기 배포 ~5분) 단일 경로로 배포·업그레이드·제거할 수 있어야 합니다(커스텀 도메인·Cloudflare Access 같은 외부 경계 하드닝은 경량 Terraform 예시로 연동).
6. **저비용 서버리스 운영** [CF 변경]: **TypeScript on Cloudflare Workers**로 구현해 유휴 고정비를 최소화합니다(월 1,000만 건 ~$6, 월 1억 건 ~$15~44 목표).
7. **점진적 스케일 확장** [CF 변경]: v0(Lean Basin)로 **월 수백만~수천만 이벤트**를 서버 증설 없이 편안하게 커버하며, 억 단위 이상에서 스캔 비용·지연 임계값을 넘을 때 수집 경로를 건드리지 않고 별도 정리 모듈을 얹어 확장할 수 있어야 합니다.

---

## 5. 비목표

- 웹 대시보드, 차트, 퍼널 UI 같은 사람용 분석 화면.
- 피처 플래그, 세션 리플레이(`$snapshot` 포함), 설문 등 PostHog의 이벤트 수집 외 기능.
- 여러 목적지로 이벤트를 라우팅하는 CDP 기능. Segment의 `integrations` 필드는 무시합니다.
- 다중 DB 백엔드·멀티 클라우드·이중 조회 엔진 동시 지원 [확정/CF 변경].
- 100% 벤더 중립 온프레미스 배포 [CF 변경] *(데이터 포맷은 표준 Iceberg + R2 zero-egress로 개방성 유지)*.
- **v0 풀 스택 Terraform 템플릿** [CF 변경]: Cloudflare Terraform Provider `v5.29.0` 기준 Containers Application 리소스 부재와 `cloudflare_r2_data_catalog.maintenance_config` 읽기 전용 제약으로 v0에서는 `hapsu cf`를 유일한 배포 경로로 두고, 커스텀 도메인·Access 경계 하드닝 예시만 제공합니다 *(v1 재검토)*.
- **초단위 실시간(<10초) 조회, 물리 중복 0 보장, 일간 `SORTED BY` 정렬 재작성** [CF 변경]: v0에서는 **약 2분(roll 60초 + 커밋 전파 ~60초) 수집 지연**, `at-least-once` 중복 모델, 미정렬 스캔(기본 7일 타임라인)을 정식 수용해 부품 간 규약을 0으로 유지합니다. *(필요 시 v1+ 스케일 모듈로 추가)*
- 다중 테넌트 보안 격리(프로젝트 간 행 수준 보안). [확정] 멀티 프로젝트는 편의상 구분으로 다루며 보안 경계로 삼지 않습니다.
- **과거 데이터 대량 백필** (예: 기존 PostHog 이력 일괄 가져오기). [확정]
- **유저별 최신 속성 뷰** (`traits`, `$set` 최신 상태 머티리얼라이징) 및 **그룹 분석** (`$groups`, `group`). [확정]
- `alias` / `$create_alias` 기반 유저 간 전이적 병합. [제안]
- 자체 클라이언트 SDK 개발. [제안]
- Kafka 같은 메시지 큐의 직접 운영. [확정]

---

## 6. 요구사항

### 6.1 구조

**v0 기준 구성 — "Lean Basin + 주간 TTL/GDPR 정리 잡" (상시 부품 4종 · 부품 간 규약 0개)** [CF 변경]

```text
[클라이언트 SDK / 서버]
        │ (HTTPS, Cloudflare Edge 자동 TLS)
        ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 1) 공개 수집 Worker: hapsu-ingest (할당량 DO 외 상태 없음 · R2 토큰 미보유)│
│    ├─ 키별 바이트 할당량 DO(8MB 덩어리 할당) + Rate Limiting (폭주 완화)   │
│    ├─ gzip 해제 후 크기 상한(5MB)·배치·속성 상한                           │
│    ├─ 어댑터 레이어 (Segment + PostHog · RN/Python) + 클라이언트만 cf Geo   │
│    ├─ 고정 승격 컬럼 추출 + send() 전 스트림 스키마 사전 검증                │
│    ├─ Pipelines 바인딩 #1 (events_stream) ─────────▶ Basin Pipelines #1    │
│    └─ Pipelines 바인딩 #2 (identity_edges, identify 한정) ─▶ Pipelines #2  │
└────────────────────────────────────────────────────────────────────────────┘
                                        │ (roll 60초 · 실측 가시성 ~2분)
                                        ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 2) R2 + Basin Catalog (Apache Iceberg v2, 자동 binpacking · 스냅샷 1일 확정) │
│    ├─ events         (Pipelines #1 쓰기 · day(__ingest_ts) 일 단위 파티션)  │
│    └─ identity_edges (Pipelines #2 쓰기 · identify 한정 소형 엣지 테이블)   │
└────────────────────────────────────────────────────────────────────────────┘
         ▲                                                      ▲
         │ (읽기 전용 조회)                                      │ (주 1회 Cron → CF Workflows + Containers)
┌────────┴──────────────────────────────────┐    ┌──────────────┴───────────────────────────────┐
│ 3) 비공개 원격 MCP Worker: hapsu-mcp      │    │ 5) 정리 잡: hapsu-cleanup (CF Containers)    │
│    (별도 호스트 + Cloudflare Access/OAuth) │    │    (scale-to-zero · PyIceberg · CF Secrets)  │
│    ├─ Remote MCP (Streamable HTTP)        │    │    ├─ [초경량] 주 1회: 365일 초과 파티션   │
│    ├─ 4) Basin SQL REST API (Read-Only)   │    │    │  메타데이터 드롭 (재작성 0, ~10초)    │
│    ├─ EXPLAIN 사전 차단 + metrics 실측    │    │    └─ [주간 배치] GDPR 유저 삭제 (R2 큐):   │
│    └─ Workers Cache API (커스텀 도메인)   │    │       Workflows 파티션 스텝 재개 + 컴팩션   │
└───────────────────────────────────────────┘    │       일시 OFF → 2단계 커밋(CoW) → ON      │
                                                 └──────────────────────────────────────────────┘
```

- **왜 이 구조가 극단적으로 단순하고 단단한가**:
  1. **할당량 DO 외 상태 없음 & 100% Cloudflare 완결**: 메타데이터 DO·5분 메타데이터 Cron·KV·워터마크·로컬 WAL·외부 CI(GitHub Actions)가 없어 배포 재시작, `waitUntil` 취소, 메타데이터 드리프트, 일간 작업 실패로 인한 워터마크 정체 같은 장애 모드가 구조적으로 사라집니다. 유일한 예외는 `hapsu-ingest`의 키별 바이트 할당량용 Durable Object(`WriteKeyQuota`, SQLite 기반 카운터 전용)입니다. Worker isolate는 요청마다 DO를 호출하지 않고 8MB 덩어리(`QUOTA_CHUNK_BYTES`) 단위로 예산을 할당받아 로컬에서 차감하므로 대부분 요청에는 DO 왕복이 없으며, 이벤트 본문·원본 키·IP는 DO에 저장하지 않고 그 밖의 "상태 없음" 원칙을 유지합니다.
  2. **에이전트가 보는 테이블이 가상 CTE가 아닌 실제 테이블 2개**: `events`와 `identity_edges`를 그대로 조회하므로 `UNION ALL` 경계 누락이나 이중 집계 버그가 원천 차단됩니다.
  3. **수집/MCP Worker 완전 분리**: 같은 코드베이스의 배포 2개일 뿐 비용은 거의 없고, Basin SQL에 필요한 R2 Admin 토큰을 공개 수집 엔드포인트(`hapsu-ingest`)에서 완전히 격리합니다.
  4. **TTL과 GDPR만 외부 주간 잡으로 분리**: 정렬(`SORTED BY`)과 물리 중복 제거(`W=7일`)를 욕심내지 않기 때문에 자동 컴팩션을 평소 켜 둘 수 있습니다. TTL은 10초짜리 메타데이터 드롭이고, 드문 GDPR 삭제는 요청을 R2 객체에 모아 주 1회 2단계 커밋 + 컴팩션 일시 정지로 안전하게 일괄 처리합니다. *(Day 0 실측 완료: 테이블 단위 컴팩션 OFF/ON·스냅샷 1일·2단계 커밋 검증 통과, PyIceberg는 CoW 폴백 확인; 준비 구간 >150초 동시 스냅샷 변경 충돌은 PoC 3에서 추가 검증합니다.)*

---

### 6.2 어댑터 레이어

**Cloudflare Workers (TypeScript + Hono 등 경량 라우터)** 위에 프로토콜 독립적 어댑터 인터페이스를 두고, **v0에서 Segment와 PostHog 2종 어댑터를 모두 지원**해 React Native 앱과 Python 백엔드 서버를 drop-in으로 수용합니다.

**필수 조건**
- React Native 앱과 **Python 백엔드 서버**에서 쓸 수 있는 SDK가 지원되어야 합니다. [확정]
- 초기 이벤트 출처는 **React Native 모바일 앱 + Python 백엔드 서버**입니다. [확정]
- **v0 포함 어댑터** [확정]: **Segment + PostHog** 2종을 모두 v0에 포함합니다(각 프로토콜로 RN 모바일 + Python 서버 SDK 공용 지원). 자체 네이티브 JSON 엔드포인트는 필요 시 v1+ 확장 후보로 둡니다.
- 어댑터 레이어 인터페이스를 유지해 v1+에서 타 SDK 어댑터를 쉽게 갈아 끼우거나 추가할 수 있게 합니다. [확정]

**v0 어댑터 명세 (Segment + PostHog · RN 및 Python 서버 공용)**

| 어댑터 | 대상 SDK (라이선스) | 엔드포인트 · 인증 · 부가 호출 | 비고 및 검증 항목 |
|---|---|---|---|
| **Segment** | **RN**: `@segment/analytics-react-native` (MIT, 2.24.x 고정)<br>**Python**: `segment-analytics-python` (MIT) | `POST /v1/b`(RN), `POST /v1/batch`(Python, `host` 지정, `gzip=True`), 웹(analytics.js)은 `POST /v1/{t,i,p,s,g,a}`. `writeKey`는 **Basic Auth와 본문 모두 허용**. `GET /v1/projects/:writeKey/settings`에 최소 설정 응답 | RN `proxy`(`/b`)와 `cdnProxy`(`/projects/:writeKey/settings`)의 경로 접미사는 `useSegmentEndpoints: true`에 의존하며 기본은 `https://`만 허용(로컬 HTTP는 `allowInsecureProxy: true` 필요; README 고정 + `defaultSettings` 권장). 설정 응답의 `integrations["Segment.io"]` 필수 검증(`httpConfig` 생략 시 SDK 기본 재시도·4xx 폐기 정책 적용). `identify` 이후 RN 반복 `context.traits`는 **기본 폐기**. Python 성공 판정 `200`, 숫자 `user_id` 문자열 변환. Expo Go 미지원 |
| **PostHog** | **RN**: `posthog-react-native` **4.x 최신 고정**<br>**Python**: `posthog` **7.x (V0 모드, 예: 7.91.4)** 고정 *(8.x는 Capture v1만 전송하므로 RN 5.0과 함께 후속 지원)* | **`POST /batch/` (주)** 및 `/capture/`, 웹(posthog-js)은 `/e/`, 본문 `api_key`, `gzip` 압축·쿼리 파라미터 지원. 부가 호출(`/flags`, `/decide`, 원격 설정, 설문)에 고정 응답. 세션 리플레이(`$snapshot`) 수신 즉시 폐기 | **Capture v1(RN 5.0 / Python 8.x)은 후속 추가.** legacy batch의 `distinct_id`는 최상위 우선, 없으면 `properties.distinct_id`(둘 다 있고 다르면 격리). `$identify`(`$anon_distinct_id → distinct_id`)에서만 `identity_edges` 전송. allowlist 기기·OS·앱 `$` 키는 `properties`에서 빼내 `context`의 Segment 경로로 정규화(복제 금지). 레거시 `offset` 및 `$ignore_sent_at` 처리. Expo Go 포함 RN 연동 간편(`host` 1개) |

**공통 어댑터 규칙** [제안]
1. **책임 및 세부 매핑**:
   - 경로·응답 정합, 인증 추출(Basic Auth·본문 `writeKey`/`api_key` — 본문 키는 로그에서 제거).
   - **gzip 해제 & 압축 폭탄 방어**: `Content-Encoding: gzip` 요청을 Worker가 스트리밍 해제하며, 크기 상한(5MB)은 **압축 해제 후 바이트** 기준으로 적용해 초과 시 즉시 중단합니다.
   - **필드·문자열 위생**: Segment `screen`/`page` 이름은 `name` → `view_name`, 숫자형 ID는 손실 없는 문자열 변환(JS 안전 정수 초과·객체/배열·공백만 있는 ID는 격리, 대소문자·앞자리 0 유지), 빈 문자열은 `NULL`, 잘못된 UTF-8·짝 없는 서로게이트·NUL 문자는 치환, 열거형(`platform`/`os_name`/`event_kind`/`source_protocol`)은 소문자 정규화, `properties`/`context`/`traits`는 JSON 객체만 허용(배열·스칼라는 `{"value": ...}` 래핑). Segment `_metadata`·이벤트별 `integrations`·반복 `context.traits`(기본)와 PostHog `$snapshot`은 폐기합니다.
   - **클라이언트 한정 `request.cf` Geo 보강**: `request.cf` 기반 무료 Geo(`country_code` ISO alpha-2 대문자, `T1`/`XX`는 NULL; 도시·리전은 `context.hapsu.geo.*`)는 **클라이언트 SDK 요청(Segment `context.library` / PostHog `$lib`로 판별)에만 적용**합니다. Python 백엔드 서버 요청에 적용하면 모든 서버 이벤트의 `country_code`가 데이터센터 국가로 오염됩니다.
2. **오류 응답 정책 (계약 테스트 1순위 고정)**:
   - 인증 키 오류: `401` *(주의: 폐기된 쓰기 키에 `401` 반환 시 RN SDK가 무한 재시도할 수 있으므로 `401`/`400`/`413`/`429`/`503` 각각에 대한 Segment·PostHog RN/Python 실제 재시도 동작을 계약 테스트로 녹화해 정책을 고정합니다.)*
   - 남용·장애(키별 바이트 할당량·Workers Rate Limiting 초과, 할당량 DO·Pipelines 일시 장애): `429` 또는 `503`
   - 개별 이벤트 검증 실패: **이벤트 단위 격리 후 배치 응답은 `200`** (4xx는 정상 이벤트까지 배치 전체 유실, 5xx는 불량 배치 무한 재시도 유발).
3. **스키마 사전 검증 (CF 필수)** [CF 변경]: Basin Pipelines는 스트림 스키마 위반 이벤트를 `send()` 성공 후 dead-letter 없이 **조용히 드롭**합니다. 따라서 `hapsu-ingest`가 `send()` 직전에 스트림 스키마와 동일한 타입·`required`·크기 검증 및 5MB 청크 분할을 강제합니다.
4. **식별자 누락·길이 초과 규칙**: `distinct_id`를 결정할 수 없거나 길이가 상한(예: 200자)을 초과하는 이벤트는 **자르지 말고 이벤트 단위 격리**합니다(자르면 서로 다른 유저가 합쳐짐).
5. **입력 상한 & 남용 상한**: 압축 해제 후 본문 크기(5MB 이하), 배치당 이벤트 수(기본 1,000건), 요청당 총 출력 바이트 상한, JSON 속성 깊이·크기 상한을 강제합니다. **Workers Rate Limiting 바인딩**은 근사·Cloudflare 위치별 집계라 엄격한 지출 상한이 되지 못하므로 큰 폭주를 덜어내는 용도로만 남기고, 엄격한 키별 지출 상한은 **Durable Object 기반 바이트 할당량(`WriteKeyQuota`)**이 맡습니다(정규화·사전 검증 후 두 스트림으로 실제 전송되는 비압축 출력 바이트 기준 UTC 일일·시간당 예산, isolate당 8MB 덩어리 할당). 예산을 초과하면 HTTP `429`(`{"error":"quota_exceeded"}`)와 `Retry-After` 헤더(해당 기간 초기화까지 남은 초, 최대 60초)를 반환하며, DO 장애 시에는 직전 정상 할당 이력이 있는 키에 한해 isolate당 시간당 1덩어리(8MB) 비상 허용 후 `503`(`quota_unavailable`)을 반환합니다.
6. **계약 테스트 (2단 구조)**:
   - 매 커밋 CI: Miniflare(`vitest-pool-workers`)에서 Segment·PostHog RN/Python 실제 SDK 녹화 픽스처 재생
   - SDK 버전 업데이트 시: Python(`segment-analytics-python`, `posthog` 7.x)은 로컬 Worker 대상 라이브 테스트, **RN(`@segment/analytics-react-native`, `posthog-react-native`)은 Node 목 환경에서 네이티브 `context`가 가짜가 되므로 SDK 버전당 1회는 실기기 또는 에뮬레이터에서 실제 페이로드와 오류 코드별 재시도 동작을 녹화**해 픽스처로 고정합니다.

---

### 6.3 표준 이벤트 스키마 (Fable 5.2 + Codex Astra 6.2 교차 리뷰 동결안)

> **불변 스트림 스키마 원칙**: Basin Pipelines 스트림 스키마는 생성 후 수정 불가이므로, 모든 컬럼의 `NOT NULL / NULL` 계약과 Segment↔PostHog 행 단위 매핑 규칙을 스트림 생성 전에 고정합니다. SQL 예약어(`timestamp`, `type`) 충돌과 에이전트 혼동을 막기 위해 `occurred_at`·`event_kind`·`event_name`·`view_name` 네이밍을 채택합니다.

**핵심 모델 세 가지**

| 모델 | 요구사항 |
|---|---|
| 식별 (`distinct_id` + `distinct_id_kind`) | `distinct_id`를 **유저 필터·집계·조인에 쓰는 유일한 주 식별자**로 정의하고(Segment `COALESCE(user_id, anonymous_id)`, PostHog 원본 `distinct_id`), 역할 구분용 **`distinct_id_kind`(`user` / `anonymous` / `unknown`)**를 함께 기록합니다. `user_id`/`anonymous_id`는 페이로드가 명시한 값만 채우며 **단독 필터 사용을 금지**합니다(`run_sql`에서 정적 경고). |
| 시간 (상·하한 불변식 + UTC) | `original_at`, `sent_at`, `received_at`을 모두 저장하고 아래 결정표로 `occurred_at`과 `time_basis`를 계산합니다. **불변식 `received_at - 30일 <= occurred_at <= received_at + 5분`**을 강제해 1970년·미래 시계 오염을 막습니다. **Day 0 실측 확정**: Pipelines가 자동 추가하는 **`__ingest_ts`** (`day(__ingest_ts)` 파티션 키)만이 매니페스트·파티션 레벨 프루닝을 발동하므로(`received_at` 단독은 데이터 파일 통계 프루닝만 수행), 에이전트 쿼리의 안전한 파티션 프루닝 범위는 **`occurred_at ∈ [a, b)` → `__ingest_ts >= a - 5분 AND __ingest_ts < b + 30일 + 10분`**으로 고정합니다. |
| 멱등성 (`at-least-once` + 매출 보정 규칙) [CF 변경] | `(project_id, event_id)`를 중복 제거의 유일한 키로 삼습니다(중복 행은 `occurred_at`/`received_at`이 다를 수 있으므로 `(event_id, occurred_at)` 조합 금지). 클라이언트 ID(`messageId`/`uuid`)가 없으면 **원천 시각이 있을 때만** 결정적 해시(`h1:`), **원천 시각이 없으면 무작위 UUID(`r1:`)**를 발급해 정당한 연속 클릭의 과소 집계를 막습니다. 저장소는 **`at-least-once`**를 정식 보장으로 채택하며, 고유 유저 지표(퍼널·리텐션)는 그대로 정확하고, **건수는 `COUNT(DISTINCT event_id)` / `APPROX_DISTINCT(event_id)`**, **금액·합계(매출 등)는 반드시 `event_id`당 1행으로 축소(`QUALIFY ROW_NUMBER() ... = 1` 또는 `GROUP BY event_id` 서브쿼리) 후 합산**합니다. |

**시간 계산 결정표 (`occurred_at` · `time_basis`)** [확정 제안]

| `original_at` | `sent_at` (이벤트 우선, 없으면 배치) | `occurred_at` (UTC 분석 기준) | `time_basis` |
|---|---|---|---|
| 있음 | 있음 (PostHog `$ignore_sent_at` 거짓) | `received_at - (sent_at - original_at)` *(단, `> received_at`이면 `received_at`으로 재설정 → `reset_future`; `< received_at - 30일`이면 `received_at` 재설정 → `reset_past`)* | `corrected` / `reset_future` / `reset_past` |
| 있음 | 없음 (또는 `$ignore_sent_at=true`) | `original_at` *(단, `> received_at + 5분`이면 `reset_future`; `< received_at - 30일`이면 `reset_past` — 모두 경계 절단 대신 `received_at` 재설정)* | `client` / `reset_future` / `reset_past` |
| 없음 / 파싱 실패 / 범위 밖 | 무관 | `received_at` *(파싱 실패·연도 범위 밖은 `original_at = NULL` 저장, 격리하지 않음)* | `received` / `invalid` |

- 타임존 오프셋 없는 ISO 문자열은 UTC로 해석합니다. PostHog 레거시 `offset`(ms)이 있고 `timestamp`가 없으면 `original_at = sent_at - offset`으로 계산합니다.
- **결정적 해시 `event_id` (`h1:`) 입력**: `project_id`, `source_protocol`, `distinct_id`, `event_kind`, 원본 이벤트 이름, `original_at` 원문 문자열, 키 정렬 정규 JSON(`properties` + `traits`). (`received_at`, `sent_at`, `occurred_at`, `context`, Geo 제외. 단, PostHog에서 `context`로 옮기는 페이지·캠페인·그룹 키는 이벤트 내용이므로 해시 입력에 그대로 남깁니다 — 같은 시각의 두 페이지뷰가 URL만 달라도 서로 다른 이벤트입니다. 이벤트를 구분하는 값은 `properties`와 분리된 해시 입력 `about`에 담아, 어떤 속성 이름도 이와 충돌하지 않게 합니다. Segment도 같은 원칙으로 `groupId`·`previousId`·페이지 URL/경로, `page`·`screen` 호출 자체의 `category`, 그리고 `userId`와 함께 온 `anonymousId`를 `about`에 포함합니다(이름 없는 두 `page` 호출이 `context.page`의 URL만 다르거나 두 `group` 호출이 `groupId`만 달라도 서로 다른 이벤트). 개인정보 설정은 해시 계산 뒤에 적용되어 `event_id`를 바꾸지 않습니다. `original_at` 없으면 무조건 무작위 `r1:` 발급.)

**최종 추천 스키마 — `events` 테이블 (사용자 스트림 30개 컬럼 + Pipelines 자동 컬럼 `__ingest_ts` = 물리 31컬럼, Pipelines #1 / Apache Iceberg v2)** [CF 변경]

*(`raw` 컬럼 제거 — PII 중복·파이프라인 과금 2배 방지. 어댑터 디버깅용 원본은 필요 시 별도 7일 보존 `events_raw` 테이블로 분리. Day 0 1·2·9번 실측 완료: Pipelines가 1번 시스템 컬럼 `__ingest_ts`(`timestamp`, 파티션 `day(__ingest_ts)`)를 자동 주입하며, 시각 4컬럼은 Iceberg `timestamp`(UTC 마이크로초), `json` 3컬럼은 이중 인코딩 없는 Iceberg `string`, 전체 컬럼명 unquoted 사용 가능.)*

| 컬럼 | 타입 (Iceberg 물리) | Null | 설명 |
|---|---|---|---|
| *(`__ingest_ts`)* | *`timestamp` (자동 주입)* | *`NOT NULL`* | *Basin Pipelines 자동 시스템 컬럼. 물리 파티션(`day(__ingest_ts)`)·매니페스트 프루닝·TTL 드롭 기준. 모든 `events` 쿼리에 범위 술어 필수* |
| `project_id` | `string` | `NOT NULL` | 인증 쓰기 키에서 결정되는 프로젝트 (편의상 구분, 보안 경계 아님) [확정] |
| `event_id` | `string` | `NOT NULL` | 중복 제거의 유일한 키. 클라이언트 발급(`messageId`/`uuid`, 128자 초과 시 해시) 또는 `h1:`/`r1:` 생성 |
| `received_at` | `timestamp` (UTC) | `NOT NULL` | Worker 수신 시각(UTC). 시계 보정 불변식·`identity_edges` 최초 연결 기준 *(파티션 프루닝은 `__ingest_ts` 사용)* |
| `occurred_at` | `timestamp` (UTC) | `NOT NULL` | 보정·검증된 발생 시각(UTC, 분석 기준). `received_at - 30일 <= occurred_at <= received_at + 5분` 보장 |
| `original_at` | `timestamp` (UTC) | `NULL` | 클라이언트가 보낸 원천 발생 시각 원본 |
| `sent_at` | `timestamp` (UTC) | `NULL` | 클라이언트 전송 시각 (이벤트 수준 우선, 없으면 배치 수준 `sentAt`/`sent_at`) |
| `time_basis` | `string` | `NOT NULL` | `corrected` / `client` / `received` / `reset_future` / `reset_past` / `invalid` |
| `event_kind` | `string` | `NOT NULL` | `track` / `screen` / `page` / `identify` / `group` / `alias` (소문자) |
| `event_name` | `string` | `NOT NULL` | `track`은 원본 이름, 비-track은 고정 상수(`$screen`, `$pageview`, `$identify`, `$groupidentify`, `$create_alias`) — NULL 3값 논리 함정 차단 |
| `view_name` | `string` | `NULL` | 명시적 화면·페이지 이름 (Segment `screen`/`page`의 `name`, PostHog `$screen`의 `$screen_name`; 일반 `track`의 현재 화면은 `context.hapsu.current_view_name`과 구분. PostHog `$pageview`는 이름이 없어 NULL — 웹 페이지는 `page_host`·`page_path` 사용) |
| `page_host` | `string` | `NULL` | 이벤트가 발생한 페이지의 호스트 (소문자, 포트·끝점 제외, IPv6는 대괄호 표기). 페이지 정보가 있는 모든 이벤트에 **플랫폼과 무관하게** 채움(브라우저 이벤트, 페이지를 명시한 서버 `page` 호출). 페이지 정보가 없으면 NULL |
| `page_path` | `string` | `NULL` | 웹 페이지 경로 (`/`로 시작, 쿼리스트링·프래그먼트 제외). 전체 URL은 `context.page.url` |
| `referrer_host` | `string` | `NULL` | SDK가 보고한 리퍼러의 호스트 (소문자, 포트 제외). 리퍼러 없음은 NULL. **프로토콜별 의미가 다름**: Segment는 브라우저의 직전 문서(방문 두 번째 페이지부터는 자기 사이트), PostHog는 방문을 시작시킨 리퍼러를 그 방문의 모든 이벤트에 반복. 유입 경로는 `referrer_host <> page_host`인 행에서 이벤트가 아닌 방문자 수로 집계 |
| `distinct_id` | `string` | `NOT NULL` | 행위자 주 식별자 (유저 필터·집계·조인에 쓰는 유일한 컬럼) |
| `distinct_id_kind` | `string` | `NOT NULL` | `user` / `anonymous` / `unknown` (PostHog 일반 행은 `$is_identified` 미확인 시 `unknown`) |
| `user_id` | `string` | `NULL` | 페이로드가 명시한 계정 ID (단독 필터 금지; PostHog `$identify`에서 `distinct_id`, 일반 행은 `$is_identified=true`일 때만 채움) |
| `anonymous_id` | `string` | `NULL` | 페이로드가 명시한 익명 ID (단독 필터 금지; PostHog `$identify`에서 `$anon_distinct_id`, 일반 행은 `$is_identified=false`일 때만 채움) |
| `session_id` | `string` | `NULL` | 세션 ID (PostHog `$session_id`; Segment는 등록 경로 `context.sessionId`만, 기본 NULL) |
| `platform` | `string` | `NOT NULL` | `ios` / `android` / `web` / `server` / `unknown` (소문자; 서버 트래픽을 NULL로 뭉개지 않음). 브라우저 라이브러리는 단말 OS와 무관하게 `web`이며 OS는 `os_name`에 남김 |
| `os_name` | `string` | `NULL` | 단말 소문자 OS 이름 (`ios`, `android` 등; Python 서버 호스트 OS 제외) |
| `os_version` | `string` | `NULL` | 단말 OS 버전 (서버 NULL) |
| `app_version` | `string` | `NULL` | 단말 앱 버전 (서버 NULL) |
| `country_code` | `string` | `NULL` | ISO 3166-1 alpha-2 대문자 (클라이언트 요청 `request.cf.country`만; `T1`/`XX`는 NULL) |
| `properties` | `json` (`string` 확정) | `NOT NULL` | 이벤트 업무 속성. 없으면 `{}`. PostHog context allowlist `$` 키와 `$set`은 제거해 이동(복제 금지 → 스캔 비용 절감). `$set_once`/`$unset`은 의미가 달라 원본 유지. *(Day 0 확인: 숫자 키에 `json_get_str`은 `NULL` 반환 → 타입별 `json_get_int`/`float`/`bool` 사용 필수)* |
| `traits` | `json` (`string` 확정) | `NULL` | 유저·그룹 속성 변경(덮어쓰기 의미). `group` 이벤트에서는 그룹 속성(Segment `group`의 `traits`, PostHog `$group_set`), 그 밖에는 유저 속성(Segment `identify`의 `traits`, PostHog `$set`). 한 행에 유저·그룹 속성을 섞지 않으므로 PostHog `group` 이벤트의 `$set`은 `properties`에 남김. Segment RN 반복 `context.traits`는 **기본 폐기** |
| `context` | `json` (`string` 확정) | `NOT NULL` | **Segment 경로 단일 방언**으로 정규화한 기기·앱·OS·로케일·라이브러리·페이지(`page.*`)·캠페인(`campaign.*`) + `groupId`/`previousId`/`category`. Hapsu가 정의하거나 직접 추가하는 값은 **`context.hapsu.*`**에만 둠(`geo`, `current_view_name`, `device_class`, `groups`, `group_type`; 클라이언트가 보낸 `context.hapsu`는 폐기). `context.ip`는 배포가 IP 수집을 켠 경우에만 저장(기본 미저장, 6.7). 없으면 `{}`. 보장 경로 목록의 단일 원천은 `packages/schema/tables/events.json`의 `paths`. 중첩 경로 `json_get_str(context, 'os', 'name')` 정상 동작 확인 |
| `source_protocol` | `string` | `NOT NULL` | `segment` / `posthog` |
| `sdk_name`, `sdk_version` | `string` | `NULL` 각 | 보낸 라이브러리 (직접 HTTP 호출은 NULL) |
| `normalization_version` | `int32` (`int` 확정) | `NOT NULL` | 어댑터 정규화 매핑 규약 버전 (동일 물리 스키마에서 매핑 변경 시점 추적). **현재 2**: 30컬럼·웹 매핑·`context.hapsu.*`·해시 입력 변경을 반영. 버전 1 인스턴스(27컬럼)는 제자리 업그레이드 불가, 새 인스턴스로 전환 |

> **고정 승격 컬럼 최종 동결**: `session_id`, `view_name`, `platform`, `os_name`, `os_version`, `app_version`, `country_code`의 실제 채움률과 스캔 절감 효과는 PoC 5(4개 SDK 실트래픽)에서 확인한 뒤 운영 스트림을 동결합니다. 웹 승격 컬럼 `page_host`, `page_path`, `referrer_host`는 **웹 SDK(posthog-js, analytics.js) 실제 브라우저 녹화로 값 규칙을 확인한 뒤** 함께 동결합니다(아래 실녹화로 값 규칙 확인 완료; 실기기 브라우저와 배포 인스턴스 종단 검증은 남음).
>
> **2026-11-30 스키마 결정 (웹 범위 편입, G2 전)**: ① 웹 컬럼 3종 추가(전체 URL·리퍼러·UTM은 `context.page.*`·`context.campaign.*`에 기본 저장), ② 브라우저 라이브러리는 OS와 무관하게 `platform='web'`, ③ Segment 세션은 `context.sessionId` 한 경로만 읽고 그 밖에는 조회 시점 30분 간격 세션화, ④ 그룹은 컬럼 승격 없이 타입을 보존해 `context`/`traits`로 통일, ⑤ Hapsu 고유 값은 `context.hapsu.*`, IP는 양 프로토콜에서 폐기(6.7), ⑥ SDK 자동 이벤트용 `event_kind`는 만들지 않으며 `$` 접두사는 힌트일 뿐 계약이 아님(활성 사용자는 프로젝트가 정한 이벤트 목록으로 계산).
>
> **웹 SDK 실녹화 반영 (posthog-js 1.455.4, `@segment/analytics-next` 1.84.4; `poc/5/web-recorder`, 픽스처 `apps/ingest/test/fixtures/recorded-web`)**: ① 두 SDK의 기본 전송 경로를 수용 — PostHog `POST /e/`(gzip 본문을 `Content-Encoding`·`compression` 없이 `text/plain`으로 보내므로 본문 첫 2바이트로 gzip 판별), Segment `POST /v1/{t,i,p,s,g,a}`. ② 모든 경로가 CORS에 응답(OPTIONS 사전 요청 204, 요청 Origin 반향 + credentials 허용; Worker는 쿠키를 쓰지 않음). ③ PostHog `$pageview`의 `title` → `context.page.title`, Segment 직접 방문의 빈 `referrer`는 저장하지 않음. ④ `referrer_host`는 SDK 보고값 그대로이며 프로토콜별 의미 차이를 계약으로 명시(PostHog 페이로드에는 직전 문서 정보가 없어 정규화 불가). 기기 프로필 에뮬레이션 녹화이며 실기기 Mobile Safari·Android Chrome은 미검증.

**Segment ↔ PostHog 핵심 매핑표 (행 단위 계약)**

| 표준 컬럼 | Segment (RN 2.24.x / Python) | PostHog (RN 4.x / Python 7.x V0) |
|---|---|---|
| `event_id` | `messageId` | `uuid` |
| `event_kind` / `event_name` | `track` → `track` / 원본 `event`<br>`screen` → `screen` / `$screen`<br>`page` → `page` / `$pageview`<br>`identify` → `identify` / `$identify`<br>`group` → `group` / `$groupidentify`<br>`alias` → `alias` / `$create_alias` | 일반 이벤트 → `track` / 원본 `event` *(기타 `$` 제어 이벤트도 `track`/원본 유지)*<br>`$screen` → `screen` / `$screen`<br>`$pageview` → `page` / `$pageview`<br>`$identify` → `identify` / `$identify`<br>`$groupidentify` → `group` / `$groupidentify`<br>`$create_alias` → `alias` / `$create_alias` |
| `view_name` | `screen`·`page`의 `name` *(무명 page는 NULL)* | `$screen`의 `properties.$screen_name` *(일반 `track`에 붙으면 `context.hapsu.current_view_name`; `$pageview`는 NULL)* |
| `page_host` / `page_path` / `referrer_host` | `context.page.url`·`path`·`referrer` *(`page` 호출은 자신의 `properties.url`·`path`·`referrer` 우선)* | `$current_url`(없으면 `$host`) / `$pathname`(없으면 URL 경로) / `$referring_domain`(없으면 `$referrer`; `$direct`는 NULL) |
| `distinct_id` / `distinct_id_kind` | `userId` 있으면 `user`, 없으면 `anonymousId`(`anonymous`) | 최상위 `distinct_id`(없으면 `properties.distinct_id`, 충돌 시 격리). `$identify`는 `user`, 일반 행은 `$is_identified` 확인 시 `user`/`anonymous`, 미확인 시 `unknown` |
| `user_id` / `anonymous_id` | `userId` / `anonymousId` | `$identify`: `distinct_id` / `$anon_distinct_id`. 일반 행: `$is_identified` 확인 시만 채움, 없으면 둘 다 `NULL` |
| `original_at` / `sent_at` | `originalTimestamp` 우선 없으면 `timestamp` / `sentAt`(이벤트→배치) | `timestamp`(없으면 `sent_at - offset`) / `sent_at`(배치 최상위) |
| `session_id` | 등록 경로 `context.sessionId`만 (기본 NULL) | `properties.$session_id` |
| `platform` / `os_name` / `os_version` / `app_version` | `context.library.name` + `context.os.*` + `context.app.version` (서버는 `platform='server'`, 단말 컬럼 NULL) | `$lib` + `$os` + `$os_version` + `$app_version` (Python 서버는 `platform='server'`, 단말 컬럼 NULL; `$lib='web'`은 OS와 무관하게 `web`) |
| `country_code` | 클라이언트 요청 `request.cf.country`만 (`T1`/`XX` → NULL) | 동일 |
| `properties` / `traits` | `properties` / `identify`·`group`의 `traits` | `properties`(context 이동 키·`$set`·`$ip` 제외) / `$set` *(`$groupidentify`는 `$group_set`)* |
| `context` | `context`(반복 `traits`·`ip`·클라이언트 `hapsu` 제거) + `groupId`·`previousId`·`category` + `hapsu.geo` | allowlist `$` 키(`$os*`·`$app_*`·`$device_*`·`$locale`·`$timezone`·`$screen_*`·`$lib*`) → Segment 경로 변환; `$current_url`·`$pathname`·`$referrer` → `page.*`; `utm_*` → `campaign.*`; `$device_type` → `hapsu.device_class`; `$groups` → `hapsu.groups`; `$groupidentify`의 `$group_key`·`$group_type` → `groupId`·`hapsu.group_type`; + `hapsu.geo` |
| 폐기 대상 | `_metadata`, 이벤트별 `integrations`, 반복 `context.traits`(기본), `context.ip`, 클라이언트가 보낸 `context.hapsu`, 본문 `writeKey` | `$snapshot`, `properties.$ip`, 본문 `api_key` |

**최종 추천 스키마 — `identity_edges` 테이블 (9개 컬럼, Pipelines #2 / Apache Iceberg)** [CF 변경]

| 컬럼 | 타입 | Null | 설명 |
|---|---|---|---|
| `project_id` | `string` | `NOT NULL` | 프로젝트 구분자 |
| `from_id` | `string` | `NOT NULL` | 익명 ID |
| `to_id` | `string` | `NOT NULL` | 계정 ID (`from_id <> to_id` 강제) |
| `received_at` | `timestamp` (UTC) | `NOT NULL` | 서버 수신 시각 ("최초 연결" 판정 기준 — 조작 불가) |
| `occurred_at` | `timestamp` (UTC) | `NOT NULL` | 원인 이벤트의 보정 발생 시각 |
| `event_id` | `string` | `NOT NULL` | 원인 이벤트 `event_id` (역추적·엣지 중복 제거·삭제 감사) |
| `edge_type` | `string` | `NOT NULL` | `identify` / `observed` / `alias` (표준 CTE는 `identify`·`observed`만 사용) |
| `source_protocol` | `string` | `NOT NULL` | `segment` / `posthog` |
| `normalization_version` | `int32` | `NOT NULL` | 부모와 동일한 정규화 규칙 버전 |

- **전송 조건 & 폐기 필터**:
  - **폐기**: `from_id = to_id` 자기 참조 및 무의미 ID 목록(`anonymous`, `guest`, `distinct_id`, `undefined`, `null`, `true`, `false`, `0`, `[object Object]`, `NaN`, `None`, 빈 문자열 등)은 전송하지 않습니다.
  - **전송 대상**: ① **Segment** `event_kind = 'identify'`에서 `user_id`+`anonymous_id` 동시 존재(`edge_type='identify'`), ② **Segment 서버 SDK**의 비-identify 이벤트에서 두 ID 동시 존재(`edge_type='observed'`, `identify` 없는 백엔드 복구용; Worker isolate 로컬 LRU로 반복 전송 억제), ③ **PostHog** `$identify`에서 `$anon_distinct_id` 존재(`edge_type='identify'`), ④ `alias` 계열은 `edge_type='alias'`로 기록만 두고 v0 표준 병합에서는 제외.
  - **재구축 가능성**: PostHog `$identify` 행에도 `user_id`/`anonymous_id`를 채우므로, 엣지 스트림 `send()`만 실패해도 양 프로토콜 모두 `events`에서 `identity_edges`를 100% 재구축할 수 있습니다.
- **표준 조회 해석 (1:N 팬아웃 + 유저→유저 순환 방어)**:
  - `ROW_NUMBER() OVER (PARTITION BY project_id, from_id ORDER BY received_at, to_id) = 1`(동시각 동률은 `to_id` 사전순)으로 `from_id`당 최초 연결 1건만 채택하고, **`from_id NOT IN (SELECT to_id FROM identity_edges WHERE project_id = ...)`** 조건으로 리셋 없는 유저→유저 재식별(`A→B`, `B→A`) 순환을 차단합니다. *(Day 0 6번 실측 확정: `ROW_NUMBER()`, `QUALIFY`, `NOT IN`, `NOT EXISTS`, `LEFT JOIN` 모두 정상 지원, **`MIN_BY`는 미지원(`HTTP 400`)**이므로 표준 CTE는 `ROW_NUMBER()`/`QUALIFY`로 고정.)*
  - **특정 유저 타임라인 (2단계 패턴)**: `resolve_identity`가 `identity_edges`에서 연결된 `distinct_id` 집합을 먼저 조회한 뒤 `WHERE project_id = ... AND distinct_id IN (...) AND __ingest_ts >= ...`를 실행합니다(기본 범위 **최근 7일**, 파티션 프루닝).
  - **엣지 TTL**: 엣지보다 오래된 익명 이벤트는 이미 만료되므로 `identity_edges`도 `events`와 동일하게 **365일 TTL 드롭**을 적용합니다.
- **알려진 한계**: 공용 기기에서 로그아웃 시 SDK 리셋을 호출하지 않으면 다음 유저 로그인 전 익명 이벤트가 첫 유저에게 귀속됩니다.

---

### 6.4 저장소 · 주간 TTL/GDPR 정리 잡 · 조회 가드레일

- **저장소: R2 + Basin Catalog (Apache Iceberg v2 · 2테이블)** [CF 변경]
  - **`events`** (Basin Pipelines #1 쓰기): roll 60초(실측 가시성 ~2분), Pipelines 자동 컬럼 `__ingest_ts` 기준 **`day(__ingest_ts)` 일 단위 UTC 파티션**(`sort_order=[]`, Day 0 1번 확정), Basin Catalog **자동 binpacking 컴팩션 ON + 스냅샷 만료 ON(`1d` 최소 보관일 확정 — Day 0 7번; 48시간 지연 + 1일 만료로 GDPR 물리 삭제 약 3일 내 완료)**.
  - **`identity_edges`** (Basin Pipelines #2 쓰기): `identify` 한정 소형 테이블, 자동 binpacking 컴팩션 ON + 스냅샷 만료 ON(`1d`).
- **정리 잡 (`hapsu-cleanup` — 100% Cloudflare: 주 1회 Workers Cron → Cloudflare Workflows + Cloudflare Containers)** [CF 변경]
  - *정렬(`SORTED BY`)과 물리 중복 제거(`W=7일`)는 수행하지 않습니다.* 따라서 평소 자동 컴팩션을 켜 둘 수 있고 2-테이블 분리·워터마크가 필요 없습니다.
  - **100% Cloudflare 완결 실행 & 토큰 격리**: 외부 스케줄러(GitHub Actions 등) 없이 주 1회 **Workers Cron Trigger**가 **Cloudflare Workflows**를 깨워 **Cloudflare Containers**(PyIceberg 이미지, scale-to-zero)를 실행합니다. 대규모 GDPR 삭제 시에도 Workflows가 파티션/배치 단위 스텝으로 쪼개 실행해 컨테이너 중도 종료에도 안전하게 재개(durable resume)됩니다. R2 Admin 토큰은 `hapsu-cleanup` 전용 **Workers Secrets**에만 보관합니다.
  - **[초경량] 주간 TTL (365일 보존 [확정])**: 주 1회 ~30줄 PyIceberg 잡이 `events`와 `identity_edges`에서 365일 초과 **닫힌 과거 파티션(`__ingest_ts` 기준)만 메타데이터 드롭**합니다(데이터 재작성 0, ~10초 실행 후 scale-to-zero, 비용 사실상 `$0`).
  - **[주간 일괄 배치] GDPR 유저 삭제**: *"초경량"은 TTL에만 해당합니다.* 테이블이 미정렬이라 365일 활동 유저 1명 삭제 시 최악 월 1억 건에서 90~280GB 재작성이 발생할 수 있으므로 아래 규칙으로 안전·효율화합니다:
    - **주간 일괄 처리**: 삭제 요청을 R2 객체 1개(큐 파일)에 모아 **주 1회 한 번의 재작성**으로 여러 유저를 일괄 삭제합니다(대규모에서는 수 시간 걸릴 수 있음을 문서화; Workflows 스텝 재개 지원).
    - **2단계 커밋 (파이프라인 커밋 창 충돌 방지)**: Pipelines가 ~2분(roll 60초 + 커밋 전파) 주기로 커밋하므로, ① 새 Parquet 파일을 먼저 작성 완료 → ② 테이블 스냅샷 새로고침 → ③ 기존 파일 삭제 + 새 파일 추가를 짧은 원자 커밋(Day 0 7번 실측: 65,536행 `events` 6.67초 / `identity_edges` 4.26초)으로 완료합니다. 커밋 실패 시 잡이 직접 생성한 미참조 고아 파일을 삭제합니다.
    - **컴팩션 일시 정지 & `identity_edges` 동일 보호**: 자동 컴팩션과의 경합(행 부활·중복)을 막기 위해 잡 실행 동안 `events`와 `identity_edges`(파티션 보호 없음)의 자동 컴팩션을 일시 OFF하고 종료 시 다시 ON합니다(Day 0 7번 테이블 단위 토글 성공 확인).
    - **삭제 술어 & 공용 기기 보호 (PostHog 일반 행 포함)**: 삭제 대상을 **`distinct_id = 대상 OR user_id = 대상 OR (distinct_id IN (대상이 유일·최초 연결자인 익명 ID) AND user_id IS NULL)`**로 정의해 PostHog 식별 후 일반 행(`user_id IS NULL`) 누락을 막고 공용 기기의 타 유저 데이터를 보호합니다. *(공용 기기에서 A·B 다중 유저에 연결된 익명 ID는 A 엣지 제거 후 B가 유일 소유자로 재해석되지 않도록 충돌 익명 ID 목록을 별도 기록/미귀속 처리합니다.)*
    - **삭제 후 재수집 방지**: 상태가 없으므로 삭제 후 수집 중단은 앱 책임임을 문서화합니다. 48시간 이전 닫힌 파티션은 커밋 + 스냅샷 만료(`1d` 확정) 후 **약 3일 내 물리 삭제**가 완료됩니다(최근 48시간 이내 열린 파티션의 잔여 행은 다음 주 실행으로 이월 처리되며, GDPR 30일 기한을 여유 있게 충족합니다).
    - **CoW 기본 채택 (Day 0 8번 실측 반영)**: PyIceberg가 merge-on-read 미지원으로 CoW로 폴백됨을 확인했습니다(`added-position-deletes=False`). v0는 **CoW 2단계 커밋 전략**을 유지하고, 향후 Rust/Spark 기반 Iceberg writer 도입 시에만 merge-on-read를 재검토합니다.
    - *(검증 보완 및 폴백 규칙)* Day 0 7번에서 65초 준비 구간 동안 파이프라인 스냅샷 변경이 일어나지 않아(`snap_changed=False`, 실제 주기 ~120초), **PoC 3에서 준비 구간 >150초로 실제 동시 커밋 충돌 내성을 최종 검증**합니다. 여기서 플랫폼 제약으로 막힐 때만 v3의 `landing`/`curated` 2-테이블 모듈을 도입합니다.
- **조회 엔진 & 메타데이터 캐시** [CF 변경]
  - **Basin SQL 단일 확정**: Read-Only 분산 엔진(최소 10MB 과금 = `$0.000025/회`, `$0.0025/GB`).
  - **메타데이터 도구 (`list_events`, `list_property_keys`, `resolve_identity`, `get_status`)**: 별도 DO·Workers Cron 없이 요청 시점 Basin SQL로 조회하고 **Workers Cache API에 5~15분 캐시**합니다. *(주의: Workers Cache API는 `workers.dev`에서 동작하지 않고 콜로별 캐시이므로 **커스텀 도메인 전제**입니다. 캐시 미사용 시에도 메타데이터 비용은 회당 1센트 미만으로 무시할 수준입니다.)*
  - **SQL 비용·정확성 가드레일**:
    - `hapsu-mcp`는 `hapsu-ingest`와 별도 Worker·별도 호스트·별도 토큰으로 격리하고 **Cloudflare Access / OAuth**를 기본 보호선으로 둡니다.
    - **정적 사전 검사 2종**: ① `events` 쿼리에 **`__ingest_ts` 범위 술어**가 없으면 실행 전 거부(파티션·매니페스트 프루닝 불변식 안내 — Day 0 1번 실측상 `received_at` 단독은 매니페스트 전체 스캔 유발), ② `user_id`/`anonymous_id`를 `distinct_id` 없이 WHERE/JOIN에 사용하면 응답에 **"PostHog 행 누락 가능"** 경고 부착.
    - `run_sql` 실행 전 **과금 없는 `EXPLAIN FORMAT JSON`의 추정 스캔 바이트**를 검사해 임계값 초과 시 사전 차단하고, 실행 후에는 REST 응답의 **`result.metrics` (`bytes_scanned`, `files_scanned`, `r2_requests_count`, `cache_hits`)** 실측값을 그대로 로깅·반환합니다(Day 0 3번 확정).
    - 기본 `LIMIT 500`(최대 `10,000`, `OFFSET` 페이지네이션), 타임아웃 **30초 이하**, 타임라인 기본 조회 범위 **7일**.

---

### 6.5 에이전트 인터페이스 (원격 MCP)

- **원격 MCP가 주요 인터페이스입니다.** [확정]
- **구현 방식** [CF 변경]: `hapsu-mcp` Worker 안에 **Stateless Remote MCP Server**를 내장합니다 (`agents/mcp/server`의 `createMcpHandler` + `@modelcontextprotocol/server`, **Streamable HTTP** 표준, `nodejs_compat` 플래그). 로컬 stdio 클라이언트는 `mcp-remote`로 연결합니다.
- **인증**: Bearer 토큰(Claude Code/Cursor 등 헤더 지원 클라이언트) + **OAuth(`OAuthResourceServer`) / Cloudflare Access** (웹 커넥터·팀 공유 대응).
- **계층 구조** [제안]
  - `McpHandler` (Streamable HTTP + OAuth/Access/Bearer 인증)
  - `ToolRegistry` (도구 정의 + Zod 스키마; `hapsu tool call` CLI·골든 테스트에서도 재사용)
  - `BasinSqlClient` (Basin SQL REST API + `EXPLAIN` 바이트 가드레일 + 30초 타임아웃 + Workers Cache API)
- **설계 원칙**
  - 에이전트는 가상 뷰가 아닌 실제 테이블 2개(`events`, `identity_edges`)를 직접 봅니다. `get_schema`가 스키마(자동 파티션 컬럼 `__ingest_ts` 포함), `at-least-once` 중복 보정 규칙(건수 vs 매출 합계 `event_id` 1행 축소 `QUALIFY` 예시), `identity_edges` 순환 차단 `LEFT JOIN` 복사-실행 CTE 패턴(`MIN_BY` 미지원 명시), `occurred_at` ↔ `__ingest_ts` 파티션 프루닝 불변식(`a - 5분 ~ b + 30일 + 10분`), `distinct_id` 필수 사용 규칙, `context` 단일 Segment 경로, Basin SQL 타입별 JSON 함수(`json_get_str`은 숫자 키에 `NULL` 반환하므로 `json_get_int`/`float`/`bool` 사용)를 명확히 안내합니다.
  - 편의 도구는 매개변수화한 SQL 템플릿을 실행하는 얇은 래퍼로 두고, **응답에 실제 실행한 SQL·소요 시간·실측 `result.metrics` 스캔량(MB, 파일 수)**을 함께 반환합니다.
  - 응답은 토큰 절약형(컬럼/행 배열 또는 TSV + `truncated` 플래그)으로 반환합니다.
- **v0 최소 도구 6개** [제안]

| 도구 | 방식 (캐시) | 역할 |
|---|---|---|
| `get_schema` | Workers 정적 | `events`(사용자 30컬럼 + 시스템 `__ingest_ts`)·`identity_edges`(9컬럼) 스키마, `__ingest_ts` 파티션 프루닝 불변식, `distinct_id` 단일 키 규칙, 매출 합계/식별자 병합 검증된 표준 SQL 패턴(`ROW_NUMBER`/`QUALIFY`, `MIN_BY` 미지원), `context` 단일 Segment 경로, 타입별 Basin SQL JSON 문법 |
| `get_status` | Basin SQL (5분 캐시) | 데이터 신선도(최근 `__ingest_ts` / `received_at`), 보존 범위(365일 TTL 기준), 총 이벤트 근사 건수 |
| `list_events` | Basin SQL (10분 캐시) | 최근 N일(기본 30일) `event_kind`·`event_name`별 근사 건수, 최초/최근 시각 (회당 ~10MB 스캔, 1센트 미만) |
| `list_property_keys` | Basin SQL 샘플 (15분 캐시) | 지정 이벤트 최근 N행 샘플을 Worker에서 파싱해 키 경로, 관측 타입 + **권장 타입별 JSON 추출 함수(`json_get_str`/`int`/`float`/`bool`)**, 근사 채움률, 샘플 값 반환 (PII 보호 적용) |
| `resolve_identity` | Basin SQL (5분 캐시) | `identity_edges`에서 `user_id`/`anonymous_id`에 연결된 모든 `distinct_id` 집합 조회 |
| `run_sql` | Basin SQL | 읽기 전용 SQL 실행(`__ingest_ts` 범위 필수 검사, `user_id` 단독 필터 경고, `EXPLAIN` 스캔 바이트 사전 차단, 기본 500행 상한, 30초 타임아웃, 소요 시간·`result.metrics` 실측 스캔량 반환) |

- **향후 확장 도구 후보**: `get_user_timeline`(기본 7일, 2단계 자동 실행), `funnel`, `retention`, `segment_count`, `explain_sql`, `write_event`(Segment HTTP API 경유, 기본 꺼짐).

---

### 6.6 사람용 UI 및 배포·업그레이드 DX

- 사람용 분석 UI는 만들지 않습니다. [확정]
- **단순한 셀프호스팅 DX** [CF 변경]:
  - **사전 조건**: Cloudflare Workers Paid 계정($5/월) + R2 활성화(결제 수단 등록) + 대시보드에서 **R2 Admin Read & Write API 토큰 수동 발급**. *(Cloudflare `Deploy to Cloudflare` 버튼은 Pipelines·Basin Catalog를 자동 생성하지 못하므로 CLI 마법사를 표준으로 둡니다.)*
  - **5분 프로비저닝 (`npx hapsu cf init`)**: 토큰 입력 후 R2 버킷 생성, Basin Catalog 활성화(스냅샷 만료 `1d` 확정), Pipelines 2세트(`events`, `identity_edges`, 싱크 `--type r2-data-catalog`, Wrangler v4.169+ / Node 22+) 생성, `hapsu-ingest` / `hapsu-mcp` 배포 및 Secrets 주입을 일괄 자동화합니다(`cliftonc/icelight` MIT의 launch/teardown 패턴 참고).
  - **배포 경로 단일화 · 프로덕션 경계 IaC & 정리 잡 배포**: `npx hapsu cf init` / `upgrade` / `status` / `teardown`을 v0 유일한 배포 경로로 두고(`hapsu-cleanup`의 **Cloudflare Workflows + Containers** + 주간 스케줄도 함께 일괄 배포, 외부 CI 불필요), 프로덕션 팀의 외부 경계 하드닝(커스텀 도메인·Cloudflare Access)은 **경계 전용 Terraform 예시**(`examples/terraform-edge/`, PR CI `terraform validate` 검증)로 분리 제공합니다. 풀 스택 Terraform은 Provider `v5.29.0` 기준 Containers 리소스 부재 및 `cloudflare_r2_data_catalog.maintenance_config` 읽기 전용 제약으로 v1 재검토 대상으로 둡니다. GDPR 삭제 요청은 `npx hapsu queue-delete-user <id>`(R2 큐 객체 기록)으로 등록합니다.
  - **로컬 개발 & CI**: Miniflare(`vitest-pool-workers`)로 어댑터 단위/계약 테스트를 로컬·외부 PR CI에서 수행하고(RN은 SDK 버전당 1회 실기기/에뮬레이터 녹화 픽스처), Basin 쿼리·`hapsu-cleanup` E2E는 스테이징 Cloudflare 계정에서 야간/릴리스 CI로 실행합니다.

---

### 6.7 비기능·보안·운영 요구사항

| 항목 | 요구사항 |
|---|---|
| 구현 언어·라이선스 | **TypeScript (Cloudflare Workers)**, **MIT 라이선스** [확정/CF 변경] (`Hono`, `agents/mcp/server`, `@modelcontextprotocol/server`, `zod`, `wrangler`). 정리 잡(`hapsu-cleanup`)은 **Cloudflare Workflows + Cloudflare Containers**(Python `PyIceberg`, scale-to-zero)로 100% CF 내 배포. |
| 공개 범위 | **외부 셀프호스터 대상 오픈소스** (MIT) [확정] |
| 최소 사양·비용 | **Cloudflare Workers Paid ($5/월)** 계정. **월 1,000만 건 약 $6, 월 1억 건 약 $15~$44** (SDK 페이로드 크기에 따라 변동, 종량제·플랫폼 지출 상한 미보장). [CF 변경] |
| 목표 규모 & 스케일 경로 | v0(Lean Basin)로 **월 수백만~수천만 이벤트** 편안 커버. 억 단위에서 실측 임계값 초과 시 수집 경로 변경 없이 v1+ 스케일 모듈(curated + 일간 정렬/중복 정리) 추가 가능. [확정/CF 변경] |
| 수집 지연·중복 | **약 2분(110~135초) 수집 지연**(roll 60초 + 커밋 전파, Day 0 실측), **`at-least-once`**, TTL **365일**(주간 초경량 드롭), GDPR 주간 배치 삭제(스냅샷 `1d` 확정 시 **~3일 내 물리 삭제**; 수집 중단은 앱 책임). [확정/CF 변경] |
| 네트워크·키·남용 방어 | **수집(`hapsu-ingest`, 공개)과 MCP(`hapsu-mcp`, 비공개) Worker·호스트·토큰 완전 분리.** `hapsu-ingest`는 R2 Admin 토큰 미보유 + 키별 바이트 할당량 DO(엄격한 일일·시간당 예산) + Rate Limiting(폭주 완화) + 압축 해제 후 크기 상한 강제. `hapsu-mcp`는 Cloudflare Access / OAuth + `EXPLAIN` 사전 차단 + `result.metrics` 실측 로깅. `hapsu-cleanup`의 R2 Admin 토큰은 전용 **Cloudflare Workers Secrets**에 격리 보관. [CF 변경] |
| 보안·개인정보·멀티 프로젝트 | 페이로드 검증, 스트림 스키마 사전 검증, MCP 기본 읽기 전용, **IP 저장 정책(기본 미저장, 클라이언트 한정 `request.cf` 국가/도시만 선택 저장) 및 RN `context.traits` PII 제거 정책** 문서화. 개인정보 수집은 `hapsu-ingest`의 변수 세 개로 배포 단위에서 조정: `PRIVACY_COLLECT_IP`(기본 `false`; 켜면 `context.ip`에 저장 — 페이로드가 명시한 주소, 없으면 클라이언트 SDK 요청에 한해 요청 주소. 서버 SDK의 요청 주소는 데이터센터 주소라 쓰지 않음), `PRIVACY_COLLECT_USER_AGENT`(기본 `true`; 끄면 `context.userAgent`·`userAgentData`·PostHog `$raw_user_agent` 폐기), `PRIVACY_STRIP_URL_QUERY`(기본 `false`; 켜면 페이지·리퍼러·최초 유입 URL의 쿼리스트링과 프래그먼트 제거, 호스트·경로·UTM은 유지). 값이 `true`/`false`가 아니면(빈 문자열 포함) 추측하지 않고 `503`. 적용 범위는 지원 SDK가 쓰는 필드와 그 위치로 한정해 명시: 페이지·리퍼러 URL(`context.page`, Segment `page` 호출의 자체 속성, PostHog의 현재·세션 진입·최초 유입 URL 키가 놓이는 `properties`·`$set`·`$set_once`·`traits`, `$web_vitals` 지표의 페이지 URL, `$$heatmap` 데이터의 URL 키). 링크 목적지·리소스 URL과 앱이 직접 넣은 속성은 범위 밖이며 검사하지 않음. 설정은 `event_id`에 영향을 주지 않음. 멀티 프로젝트는 편의상 구분(보안 경계 아님). [확정] |
| 관측성 | `/healthz`, Workers 로그(사전 검증 격리 카운터 1차 지표), `get_status` 신선도·보존 범위 확인, Pipelines GraphQL 드롭 지표 *(Day 0 4번에서 데이터셋명/Analytics Read 권한 별도 확인 필요)*. |
| 데이터 이식성 | 표준 **Apache Iceberg + R2 (egress 무료)** 덕분에 언제든 DuckDB·ClickHouse·Spark 등으로 데이터 락인 없이 이관/직접 조회 가능. [확정/CF 변경] |

---

### 6.8 비용 구조 · 스케일 업그레이드 조건 · 필수 검증 게이트 (Day 0 + PoC 1~5)

**알려진 리스크 (Lean Basin 채택 시 감수할 트레이드오프)**

1. **플랫폼 성숙도 & 버전 고정 불가**: Cloudflare Basin은 2026-10-01 GA된 최신 관리형 서비스(과금 2026-08 시작)로, 일부 한도 문서가 미비하고 사용자가 엔진 버전을 고정할 수 없습니다.
2. **플랫폼 지출 상한 부재 가능성 (Denial-of-Wallet)**: 모바일 앱의 공개 쓰기 키 유출 시 과금이 증가할 수 있습니다. Workers Rate Limiting은 근사·위치별 집계라 엄격한 지출 상한이 되지 못하므로 큰 폭주를 덜어내는 용도로만 두고, 엄격한 상한은 키별 바이트 할당량 DO(`WriteKeyQuota`)로 강제합니다(기본 예산: 키당 UTC 일일 100GB·시간당 12GB, 정규화·사전 검증 후 스트림 전송 출력 바이트 기준 — Pipelines 싱크 단가 `$0.06/GB` 기준 키당 최악 약 `$6/일`, DO 장애 시 제한된 비상 허용분 별도 + 입력/출력 크기 상한).
3. **Basin SQL 비공개 예산 한도**: 수개월 대규모 `properties` 필터나 다중 조인이 `400`으로 거부될 수 있습니다(PoC 1에서 실측 검증, 탈락 시 `Container DuckDB` 폴백).
4. **R2 Admin 토큰 권한 범위**: Pipelines 싱크와 Basin SQL REST가 R2 Storage Admin read/write 토큰을 요구합니다(`hapsu-ingest` 완전 격리 + `hapsu-mcp` Cloudflare Access로 노출면 최소화).
5. **파티션 키 규율 (Day 0 해소·보완)**: Pipelines가 `day(__ingest_ts)` 일 단위 파티션을 자동 생성함을 확인했습니다. 단, `received_at`만 조건에 쓰면 데이터 파일은 통계로 걸러지나 매니페스트 전체를 스캔하므로, 모든 `events` 쿼리에 `__ingest_ts` 범위 조건을 정적 가드레일로 강제합니다.

**현실적 월간 비용 시뮬레이션 (종량제, 상한 없음 — PoC 5에서 실제 SDK 트래픽으로 실측 확정)**

*가정: 이벤트당 비압축 0.8~3KB(Segment ~1KB, PostHog RN `$` 속성 포함 시 2~3KB), 평균 배치 3~20건/요청, Parquet 압축률 ~7배, 365일 보관(6개월 시점 기준). 할당량 DO(8MB 덩어리 단위 소량 호출)·Workers Cron·KV·상시 Container 추가 비용 ~$0.*

| 항목 | 월 1,000만 건 | 월 5,000만 건 | 월 1억 건 | 단가 및 민감도 요인 |
|---|---|---|---|---|
| Workers Paid 기본료 | $5.00 | $5.00 | $5.00 | 1,000만 요청 포함 |
| Workers 추가 요청 | $0 | $0 ~ $2 | $0 ~ $7 | 배치 10건+이면 $0, 소배치 + PostHog `/flags`·`/decide` 또는 Segment `/settings` 호출 반영 |
| Basin Pipelines (2세트) | **$0** | $0 ~ $6 | **$5 ~ $25** | 스트림 무료. 50GB 무료 초과 시 **비압축** 기준 싱크 `$0.06/GB` (+ SQL 변환 시 `$0.04/GB`). **최대 민감도 항목** |
| R2 스토리지 (1~7일 스냅샷 포함) | ~$0.20 | ~$0.80 | ~$1.50 ~ $2.00 | `$0.015/GB`, 10GB 무료, egress 무료 |
| Basin Catalog | ~$0 | ~$0.30+ | 불명(실측) | 100만 오퍼레이션 무료 초과 시 `$9/100만` |
| Basin SQL 쿼리 (메타데이터 캐시 포함) | ~$0.50 | $1 ~ $4 | **$2.50 ~ $10+** | `$0.0025/GB`(10GB 무료, 최소 10MB). 6개월 `properties` 필터 1회 30~60GB → 에이전트 사용량 비례 |
| 주간 TTL 잡 (`hapsu-cleanup`) | **~$0** | **~$0** | **~$0** | 주 1회 10초 메타데이터 드롭 (초경량) |
| 주간 GDPR 삭제 배치 (`hapsu-cleanup`) | **~$0** | 소액 | 요청 빈도 비례 | Cloudflare Containers 기본 무료 할당(25 GiB-hr · 375 vCPU-min/월) 활용. 월 1억 건·365일 활동 유저는 90~280GB 재작성(수 시간, Workflows 스텝 + Container 시간 과금 발생) |
| **합계 (현실 추정)** | **~$6 / 월** | **~$7 ~ $18 / 월** | **~$15 ~ $44 / 월** | *헤드라인: 월 1천만 ~$6, 월 1억 ~$15~44 (SDK별 페이로드 크기 비례, GDPR 대규모 재작성 별도), 지출 상한 없음* |

**v1+ 스케일·고도화 모듈 활성화 조건 (실측 임계값)**
- 아래 중 하나라도 실측으로 넘으면, 현재 `events` 테이블을 그대로 `events_landing`으로 두고 옆에 `events`(curated) + 일간 Maintenance Container 모듈(정렬·물리 중복 제거·워터마크)만 추가합니다(**수집 경로 변경 0**):
  - 7일 유저 타임라인 p95 > **30초**
  - 실측 SDK 재전송 중복률 > **1%** (건수 지표 정확도 요구 발생 시)
  - 월 Basin SQL 스캔 비용 > **$20** (정렬/사후 승격으로 절감 실익 발생 시)
  - 억 단위 다개월 JSON 퍼널에서 Basin SQL `400` 예산 거부 발생 시

---

**확정 게이트: Day 0 스모크 (완료: `GO_POC1`) + 필수 PoC 5건** [CF 변경]

#### Day 0 스모크 실측 결과 (2026-11-28 완료 — 판정 **`GO_POC1`**, PASS 7 / WARN 2 / FAIL 0)

상세 리포트: [day0-smoke-report.md](./day0-smoke-report.md) · 원시 측정값: [day0-smoke-report.json](./day0-smoke-report.json) *(검증 스크립트 `day0-smoke/`는 게이트 통과 후 레포에서 제거, 커밋 `591908d`에 보존)*

| # | 항목 | 결과 | 실측 결과 및 v4.5 설계 반영 |
|---|---|---|---|
| 1 | 파티션·프루닝 | **PASS** | Iceberg `format_version=2`, 1번 시스템 컬럼 **`__ingest_ts`** 자동 주입, 파티션 **`day(__ingest_ts)`**, `sort_order=[]`. 미래 조건 비교: 전체 `5파일 / 8,056B` vs `received_at` `EmptyExec`이지만 메타 `5파일 / 8,056B` vs **`__ingest_ts` `3파일 / 1,687B`(매니페스트 프루닝 발동)** → 정적 가드레일 키를 `__ingest_ts`로 전환 |
| 2 | JSON·시각 물리 타입 왕복 | **PASS** | 시각 4컬럼=`timestamp`(UTC 마이크로초·`+09:00` 정규화 왕복 정상), `properties`/`traits`/`context`=`string`(이중 인코딩 없음), `normalization_version`=`int`. 중첩 경로(`context.os.name`), `$` 키, 한글 UTF-8 정상. 숫자 키는 `json_get_int=19` / `json_get_str=null` → `list_property_keys`에 타입별 getter 안내 필수 확정 |
| 3 | REST 스캔 바이트 필드 | **PASS** | 응답 `result.metrics`에 **`bytes_scanned`, `files_scanned`, `r2_requests_count`, `cache_hits`** 기본 포함 확인 |
| 4 | 스키마 위반 드롭 | **PASS** | `required`/타입 위반 전송이 HTTP `200 committed:1` 후 **적재 0건(조용한 드롭)** 확인, 정상 건은 1건 적재. `roll-interval=60` 기준 실제 가시성 지연 **~119초(약 2분)** 확인. *(GraphQL 파이프라인 데이터셋은 빈 배열 반환 — Analytics Read 권한/스키마 별도 확인 필요)* |
| 5 | 계정 지출 상한 API | **WARN** | Alerting API `HTTP 403`(Notifications Read 스코프 부재). Day 0 당시 앱 레이어 Rate Limiting을 1차 방어선으로 유지했으나, 후속 실측에서 근사 집계 한계를 확인해 키별 바이트 할당량 DO(`WriteKeyQuota`)를 엄격한 상한으로 추가 |
| 6 | 엣지 JOIN·윈도우·매출 축소 | **PASS** | `ROW_NUMBER()`, `QUALIFY`, `NOT IN`, `NOT EXISTS`, `LEFT JOIN` 모두 `200`. 병합 CTE(`user_a1`, 4건) 및 동일 금액($19×2+재시도) `QUALIFY` 중복 제거(`purchases=2, gross=38`) 정확 일치. **`MIN_BY` 미지원(`HTTP 400`) 확정** |
| 7 | TTL/GDPR 2단계 커밋·컴팩션·스냅샷 | **PASS** | **`snapshot-expiration` 최소 `1d` 확정**(카탈로그·테이블 단위 모두 성공), 테이블 단위 컴팩션 OFF/ON 성공. 65,536행 대상 `events` 6.67초 / `identity_edges` 4.26초 커밋, GDPR 잔존 0건, 유지 64,880/64,880건 보존. *(단, 65초 준비 구간 중 파이프라인 스냅샷 미변경(`snap_changed=False`, 실제 주기 ~120초) → PoC 3에서 준비 구간 >150초로 동시 충돌 재검증)* |
| 8 | Iceberg merge-on-read | **WARN** | PyIceberg가 `CoW`로 폴백(`added-position-deletes=False`). v0 기본 **CoW 2단계 커밋 전략** 확정 |
| 9 | 예약어·식별자 확인 | **PASS** | v4.4 전체 컬럼명 unquoted `SELECT`/`WHERE`/`GROUP BY`/`ORDER BY` 모두 `200` |

#### 필수 PoC 1~5

| # | PoC | 검증 내용 | 통과 기준 |
|---|---|---|---|
| 1 | **Basin SQL 단독 성능·비용·정확성** | 합성 1~3억 행(6개월, 이벤트 200종, 키 30~50개, 유저 100만, **중복 1% 주입**)을 `events`에, **`identify` 전용 실제 비율 볼륨**을 `identity_edges`에 적재. ① 미정렬 7일/30일 유저 타임라인(`__ingest_ts` 프루닝) 지연·스캔량, ② `identity_edges` 순환 차단 `LEFT JOIN` + 6개월 `properties` 필터 3단계 퍼널(고유 유저 지표 정확성), ③ **동일 금액 재전송 포함 매출 합계(`QUALIFY` 1행 축소)**, ④ PostHog 기기 키 `context` 이동 전/후 `properties` 스캔 바이트 비교, ⑤ 동시 쿼리 3~5개 | 6개월 퍼널 **< 30초**(`400`/리소스 에러 없음), 7일 타임라인 p95 < 10초(30일 < 30초), 6개월 퍼널 1회 과금 **목표 규모(6억 행) 환산 기준 ≤ $0.15**, 중복 1% 주입 시 고유 유저 퍼널·매출 합계 오차 0%, `EXPLAIN` 추정 vs `result.metrics.bytes_scanned` 실측 오차 확인 |
| 2 | **Pipelines 2세트 적재·신선도·사전 검증 소크** | **24시간 이상** 50건/초 + 1,000건/초 버스트(`events_stream` + `identity_edges_stream`). 스키마 위반·gzip 압축 폭탄·5MB 초과·`send()` 실패 주입, **Worker 배포 중** 트래픽 유지 | 사전 검증 통과 후 응답한 이벤트 유실 0, 조회 반영 지연 p95 **< 150초**(Day 0 실측 ~120초 기준), 스키마 위반 드롭 0(Worker 사전 격리), 요청당 CPU ms 안정 |
| 3 | **주간 TTL/GDPR 잡 검증 (`hapsu-cleanup`)** | Pipelines가 오늘 파티션에 커밋 중인 상태에서, ① 365일 초과 파티션 메타데이터 드롭(`events` + `identity_edges` TTL), ② **준비 구간 150초 이상(실제 파이프라인 스냅샷 변경 발생 보장, `snap_changed=True`) 상태에서 2단계 커밋 충돌 없이 성공 (Day 0 7번 보완)** + **365일 활동 유저 1명 삭제(PostHog 식별 후 `user_id IS NULL` 행 포함)** + **공용 기기(익명 ID 1개에 2명 연결) 케이스** + **커밋 실패 주입(고아 파일 자가 정리)**을 컴팩션 일시 OFF → 2단계 커밋 → ON으로 실행. 365일치를 적재한 당일에 실행하고, 대기가 필요한 확인은 후속으로 분리 | **[당일 판정 항목]** TTL < 30초, `snap_changed=True` 동시 커밋 성공, GDPR 1명 삭제 총 재작성 GB·소요 시간·피크 메모리 측정 완료, 공용 기기 타 유저 데이터 무손상, 실패 시 고아 파일 0. **[후속 확인 항목 — G1을 막지 않음]** **스냅샷 만료(`1d`) 후 R2에서 옛 파일 객체 실제 소멸 확인** 및 **스냅샷 만료 확인 시점(커밋 약 26시간 이후)에 재조회해도 PostHog 포함 대상 행 0·전체 정상 행 수 불변(부활·중복 없음)**, Pipelines가 쓴 파티션의 재작성(S+3 이후) |
| 4 | **5분 프로비저닝 · 원격 MCP · 캐시/가드레일** | 기존 Paid 계정 + R2 Admin 토큰 입력 후 `hapsu cf init` → `teardown`. Claude Code/Cursor(Bearer) 및 OAuth 요구 MCP 클라이언트 연결, **`__ingest_ts` 필수 검사**·`user_id` 경고·`EXPLAIN` 바이트 사전 차단·`result.metrics` 실측 반환 및 **커스텀 도메인** 기준 Workers Cache API 메타데이터 캐시 검증 | 토큰 입력 후 초기 배포 **< 5분**(사전 단계 수 별도 기록), OAuth/Access 인증 및 정적·`EXPLAIN` 가드레일 정상 동작, 커스텀 도메인 캐시 히트 `<50ms` |
| 5 | **실제 SDK 계약·비용 실측 & 유출 키 남용 방어** | 실기기/에뮬레이터 녹화 RN SDK(`@segment/analytics-react-native` 2.24.x, `posthog-react-native` 4.x) + 실제 Python SDK(`segment-analytics-python`, `posthog` 7.x V0) 트래픽으로 ① **`401`/`400`/`413`/`429`/`503`별 SDK 재시도 동작**, ② **PostHog RN `$is_identified`·`$screen_name` 지속·재식별 `$anon_distinct_id`·Python `sent_at` 키 이름 확인**, ③ **승격 컬럼 7종 SDK별 적격 행 채움률**, ④ **Python 서버 이벤트 Geo 미적용**, ⑤ 이벤트당 비압축 바이트·배치 크기·부가 호출·1주일 청구 대조 + 유출 키 남용(DO 바이트 할당량·Rate Limiting) 공격 시뮬레이션 | 6.8절 비용표 실측 확정, 오류 응답 정책·운영 스트림 스키마 동결, 키별 바이트 할당량 DO(`429` `quota_exceeded`)가 과금 폭주를 설정된 일일·시간당 예산(기본 100GB/일·12GB/시간, 최악 약 `$6/일`) 이내로 억제 |

- **결정 규칙**:
  - **Day 0(1~9) 통과 (`GO_POC1`, 완료)** → CoW 2단계 커밋 기반 Lean Basin으로 PoC 1~3 착수.
  - PoC 1~3 통과 → **Lean Basin + 주간 TTL/GDPR 잡 최종 확정** (PoC 4~5 통과 후 운영 스트림 동결 및 구현 착수).
  - PoC 3에서 `snap_changed=True`(>150초 준비 구간) 동시 커밋만 플랫폼 제약으로 실패 → GDPR이 필수이면 v3의 2-테이블(`landing`/`curated`) 구조 도입, 그렇지 않으면 GDPR을 v1으로 미루고 순수 Lean Basin 진행. 판정은 당일 실행 리포트로 하며, 후속 확인이 실패하면 G1 이후라도 해당 항목을 다시 엽니다.
  - PoC 1에서 **Basin SQL**이 탈락(`400` 거부·지연·비용 과다) → 그때 **Container DuckDB** 조회 엔진을 대체 후보로 측정(CF 수집 배관은 유지; 읽기 전용 카탈로그 토큰으로 R2 Admin 리스크도 감소).
  - PoC 2에서 Cloudflare 수집 자체가 실패 → VPS + DuckLake 대안(착수 전 **`olup/porcupine` 평가 선행**)으로 회귀 검토.

---

## 7. 검토한 대안 및 포지셔닝

| 대안 | 판단 및 이유 |
|---|---|
| **v3 (2-테이블 + 일간 Maintenance + DO/Cron/KV)** | 배포 부품 ~11종·규약 9개로 v0 기준 과함. v0는 Lean Basin으로 단순화하고, v3의 정렬·물리 중복 제거 부분은 **실측 임계값 초과 시 켜는 v1+ 스케일 모듈**로 격하. |
| **로컬 DuckDB stdio MCP (클라우드 수집만)** | 가장 단순하고 쿼리비 `$0`이나, **원격 MCP 미지원**(요구사항 불충족) 및 로컬 회선 다운로드 한계(월 1,000만~3,000만 건 상한)로 탈락. |
| **Container DuckDB 조회 (CF 수집 + DuckDB)** | **PoC 1 폴백 후보.** Basin SQL이 `400` 거부·성능 미달 시 채택(읽기 전용 카탈로그 토큰 사용 가능, 뷰·매크로 지원). |
| **VPS + Rust + DuckLake 단일 컨테이너안** | 벤더 중립(`docker run`)이 최우선이라면 1순위. 단, 4GB OOM·WAL·SQLite 백업·HTTPS 운영 부담이 크며 `olup/porcupine`과 제품 범위가 크게 겹침. |
| **`cliftonc/icelight`** (MIT, 별 16) | Workers + Basin 3종 + Drizzle Cube + 대시보드·MCP를 갖춘 자칭 "예제 프로젝트". PostHog 프로토콜·식별자 병합·TTL/GDPR이 없어 포크 대상은 아니며, **launch/teardown 스크립트와 Basin 배관만 참고/차용**. |
| **`sidequery/hogflare`** (Rust Worker, 별 33) | PostHog 호환 수집 + Persons DO + R2 Iceberg + 대시보드·리플레이·플래그. **LICENSE 파일이 없어 법적으로 포크·재사용 불가**하며, Segment·MCP 미지원. |
| **`olup/porcupine`** (Go, MIT, v0.25) | 임베디드 DuckDB + DuckLake, PostHog·Segment 호환, MCP, UI 없음 — **원본 VPS안과 거의 동일한 제품**(단, 크래시 시 응답한 이벤트 유실 가능 명시). 원본 VPS안으로 회귀 시 최우선 평가 대상. |
| **`pug-sh/pug`** (Go, AGPL-3.0 + CLA) | ClickHouse + NATS + Postgres + 자체 SDK + 대시보드 + 내장 MCP. 무거운 부속 DB 3개 운영이 필요해 방향이 다름. |
| **`benvinegar/counterscale`** | CF Workers + Workers Analytics Engine 기반 웹 애널리틱스(90일 보존·샘플링). 제품 이벤트·타임라인·임의 JSON 퍼널에 부적합. |
| **GCP (Cloud Run + BigQuery)** | 기능 완성도(네이티브 JSON·자동 클러스터링·파티션 TTL·행 삭제·뷰)는 높으나, 온디맨드 과금이 **비압축 논리 바이트 기준**이라 6개월 JSON 스캔 1회에 무료 1TiB를 넘길 수 있고 GCP/IAM 진입장벽이 높아 후순위. |
| **AWS (Lambda + Firehose + S3 Tables + Athena)** | 서비스 조각·IAM·과금 축이 과도하게 복잡해 인디·오픈소스 셀프호스팅 DX 최하. |
| **MotherDuck / ClickHouse Cloud** | MotherDuck Business $250/월 고정, ClickHouse Cloud 상시 수집 ~$70~160+/월로 비용 목표 초과. |
| **원본안 + Railway / Fly.io PaaS** | OS 관리·원클릭 배포는 해결되나 앱 내부 WAL/OOM/백업/컴팩션 개발·운영 부담은 그대로 남음. |
| PostHog / Jitsu / RudderStack / Trench / OpenPanel / Aptabase | ClickHouse·Kafka·Postgres 등 무거운 인프라 또는 대시보드 중심 설계로 목표와 방향이 다름. |

---

## 8. 미결 사항 및 검증 게이트

**기술 검증 게이트 (구현 전 필수)**

1. ~~**Day 0 스모크 (9항목)**~~ **완료 (`GO_POC1`, 2026-11-28)**: `day(__ingest_ts)` 파티션·매니페스트 프루닝, `timestamp`/`string` 물리 타입, `result.metrics` 실측 바이트, 스키마 위반 조용한 드롭(~2분 가시성), `ROW_NUMBER`/`QUALIFY`/`NOT IN` 지원(`MIN_BY` 미지원), 스냅샷 최소 `1d`, 테이블 컴팩션 토글, CoW 폴백, unquoted 예약어 전부 확인 완료.
2. **PoC 1~3 실행 (다음 게이트)**: Basin SQL 단독 성능·비용·중복 1% 매출/퍼널 정확성(PoC 1), Pipelines 2세트 24시간 소크(PoC 2), 주간 TTL/GDPR **준비 구간 >150초(`snap_changed=True`) 동시 커밋** + 365일 활동 유저(PostHog 포함)·공용 기기의 당일 검증과 G1을 막지 않는 후속 확인(`1d` 스냅샷 만료 확인 시점의 R2 객체 소멸·재조회, S+3 이후 Pipelines가 쓴 파티션의 재작성)(PoC 3)을 검증합니다.
3. **PoC 4~5 실행**: 5분 프로비저닝·원격 MCP OAuth/Access·`__ingest_ts` 정적/EXPLAIN 가드레일·커스텀 도메인 캐시(PoC 4), 실기기/에뮬레이터 녹화 RN + Python SDK 오류 코드별 재시도·승격 컬럼 채움률·비용 실측·DO 바이트 할당량 및 Rate Limiting 남용 방어(PoC 5)를 검증합니다.
4. **고정 승격 컬럼 & 운영 스트림 동결**: PoC 5 실트래픽 채움률 확인 후 `events`(사용자 30컬럼 + 시스템 `__ingest_ts`)·`identity_edges`(9컬럼) 운영 스트림 스키마를 동결합니다.
5. **계약 테스트용 SDK 버전 고정**: Segment(`@segment/analytics-react-native` 2.24.x, `segment-analytics-python`) 및 PostHog(`posthog-react-native` 4.x, **`posthog` Python 7.x V0 모드**) 타겟 버전 고정, RN 실기기/에뮬레이터 녹화 및 오류 코드별 재시도 동작 확인.
6. **OAuth MCP v0 포함 여부**: Claude Code/Cursor(Bearer) 외에 웹 커넥터 계열(OAuth 필수)을 v0부터 기본 포함할지 결정.
7. **Pipelines GraphQL 드롭 지표 확인**: `Analytics Read` 권한 토큰으로 Pipelines 드롭 지표 GraphQL 데이터셋명 확인(미지원 시 Worker 사전 검증 격리 카운터로 대체).

*(확정된 제품·아키텍처 결정: 이름 `Hapsu` + MIT 라이선스, 외부 셀프호스터 오픈소스, **100% Cloudflare 완결 Lean Basin + 주간 TTL/GDPR 정리 잡(Workflows+Containers, CoW 2단계 커밋)**, **원격 MCP 필수**, **v0 어댑터 2종: Segment + PostHog (RN · 웹 · Python 7.x 서버 SDK 공용)**, RN 모바일 · 웹(posthog-js, analytics.js) · Python 백엔드 서버 출처, `events`(30컬럼+`__ingest_ts`, `day(__ingest_ts)` 파티션)·`identity_edges`(9컬럼) 표준 스키마, `at-least-once` 중복 모델, 기본 TTL 365일(`events`+`identity_edges`) + 스냅샷 `1d` + 주간 GDPR 배치 삭제(~3일 내 물리 삭제), 멀티 프로젝트 편의상 구분, 과거 데이터 백필·유저별 최신 속성 뷰·그룹 분석 v0 제외.)*

---

## 9. 참고 자료

**Segment & PostHog SDK (v0 대상)**
- Segment 공통 필드 스펙: https://www.twilio.com/docs/segment/connections/spec/common
- Segment HTTP Tracking API (`/v1/batch`): https://www.twilio.com/docs/segment/connections/sources/catalog/libraries/server/http-api
- Analytics for React Native (MIT): https://github.com/segmentio/analytics-react-native
- Analytics for Python (`segment-analytics-python`, MIT): https://github.com/segmentio/analytics-python
- PostHog Capture & Batch API: https://posthog.com/docs/api/capture
- PostHog React Native SDK: https://posthog.com/docs/libraries/react-native
- PostHog Python SDK (`posthog-python`, MIT): https://github.com/PostHog/posthog-python

**Cloudflare Basin (구 Pipelines / R2 Data Catalog / R2 SQL)**
- Basin 가격 정책: https://developers.cloudflare.com/basin/platform/pricing/
- Basin Pipelines 한도: https://developers.cloudflare.com/pipelines/platform/limits/
- Basin Pipelines 스트림 관리 (스키마 불변, 위반 이벤트 드롭): https://developers.cloudflare.com/basin-pipelines/streams/manage-streams/
- Basin Pipelines 파이프라인 관리 (SQL 불변): https://developers.cloudflare.com/basin-pipelines/pipelines/manage-pipelines/
- Basin Catalog 싱크 (최소 60초 roll, R2 Admin 토큰): https://developers.cloudflare.com/pipelines/sinks/available-sinks/r2-data-catalog/
- Basin Catalog 테이블 유지보수 (자동 컴팩션, 스냅샷 보존): https://developers.cloudflare.com/basin-catalog/table-maintenance/
- Basin Catalog DuckDB 설정 (파티션 테이블 `DELETE` 미지원): https://developers.cloudflare.com/basin-catalog/config-examples/duckdb/
- Basin Catalog 변경 이력 (2026-07 읽기 전용 카탈로그 토큰): https://developers.cloudflare.com/changelog/product/basin-catalog/
- Basin SQL 레퍼런스: https://developers.cloudflare.com/basin-sql/sql-reference/
- Basin SQL 제한 및 모범 사례 (사전 예산 심사 `400` 거부): https://developers.cloudflare.com/basin-sql/reference/limitations-best-practices/
- Basin SQL REST 조회 및 토큰 권한: https://developers.cloudflare.com/basin-sql/query-data/
- Basin SQL 변경 이력: https://developers.cloudflare.com/changelog/product/basin-sql/

**Cloudflare Workers · MCP · Terraform**
- Remote MCP Server (`agents/mcp/server`, `createMcpHandler`, Streamable HTTP): https://developers.cloudflare.com/agents/model-context-protocol/transport/
- Workers 가격 및 Cache API: https://developers.cloudflare.com/workers/platform/pricing/ , https://developers.cloudflare.com/workers/runtime-apis/cache/
- Deploy to Cloudflare 버튼 지원 범위: https://developers.cloudflare.com/workers/platform/deploy-buttons/
- Cloudflare Terraform Provider (`v5.29.0` 확인 — Containers 리소스 부재 및 `cloudflare_r2_data_catalog.maintenance_config` 읽기 전용으로 v0는 경계 하드닝 예시만 제공): https://registry.terraform.io/providers/cloudflare/cloudflare/latest/docs

**선행 오픈소스 사례 & 대안**
- `cliftonc/icelight` (MIT, Cloudflare Basin + Drizzle Cube + MCP): https://github.com/cliftonc/icelight
- `sidequery/hogflare` (PostHog 호환 CF Worker, LICENSE 없음): https://github.com/sidequery/hogflare
- `olup/porcupine` (MIT, Go + DuckLake + PostHog/Segment + MCP): https://github.com/olup/porcupine
- `pug-sh/pug` (AGPL-3.0, Go + ClickHouse + NATS + Postgres + MCP): https://github.com/pug-sh/pug
- GCP BigQuery 가격 (온디맨드 비압축 논리 바이트 과금): https://cloud.google.com/bigquery/pricing
