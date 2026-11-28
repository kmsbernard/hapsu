# Hapsu 프로젝트 브리프

> 상태: 초안 v4 (2026-11-28, Fable 5.2 최종 리뷰 P0/P1/P2 및 제품 결정 반영)
> 표기: **[확정]** 은 논의에서 정해진 내용, **[제안]** 은 아직 확정되지 않은 권장안입니다.

## 1. 프로젝트 이름 및 라이선스

**Hapsu (합수)** [확정] · 라이선스: **MIT** [확정]

- 뜻: 여러 물줄기가 하나로 합쳐지는 지점. 여러 SDK 프로토콜이 하나의 표준 이벤트 스키마로 모이는 구조를 가리킵니다.
- 확인한 것 (2026-11-28 조회):
  - `crates.io`와 `npm` 레지스트리에 `hapsu` 패키지가 없습니다.
  - `github.com/hapsu`는 사용 중이며 `github.com/hapsu-dev`는 비어 있습니다. 개인 계정 레포 또는 `hapsu-dev` 조직을 사용합니다.
- 확인하지 않은 것: 도메인, 상표 (필요 시 추후 확인).

## 2. 한 줄 정의

에이전트가 MCP로 분석하는 오픈소스 셀프호스팅 이벤트 수집기. 다양한 클라이언트·서버 SDK를 어댑터 레이어로 받아 하나의 표준 이벤트 스키마로 **DuckLake(DuckDB + Parquet)**에 저장합니다. (MCP는 읽기 중심이며 쓰기는 선택 사항입니다.)

## 3. 배경

- PostHog를 대체할 셀프호스팅 이벤트 수집기가 필요합니다.
- 사람이 보는 웹 대시보드는 필요하지 않습니다. 데이터의 주 소비자는 에이전트입니다.
- 기존 대안은 요구 조건에 비해 무겁거나 맞지 않습니다 (7절 참고).
  - PostHog 셀프호스팅은 공식적으로 취미용 배포이며 지원 보증이 없습니다.
  - Jitsu, RudderStack, OpenPanel은 Kafka, Redis, Postgres 등 부속 구성요소가 많습니다.
- **공개 범위** [확정]: 외부 셀프호스터를 대상으로 하는 오픈소스 프로젝트(MIT)로 공개합니다. 순수 OSI 승인 라이선스 스택과 단순한 초기 배포 경험이 중요합니다.

## 4. 목표

1. **에이전트 퍼스트** [확정]: 사람을 위한 UI는 최소화하고 MCP를 주요 인터페이스로 제공합니다. 에이전트는 **특정 유저 타임라인 추적·디버깅**과 **수개월치 임의 JSON 속성 기반 퍼널·리텐션·세그먼트 집계**를 모두 수행할 수 있어야 합니다.
2. **표준 이벤트 스키마** [확정]: 모든 이벤트를 하나의 표준 스키마로 저장합니다.
3. **다양한 클라이언트 SDK 지원** [확정]: 어댑터 레이어를 통해 SDK를 갈아 끼울 수 있게 합니다.
4. **단일 DB 백엔드** [확정]: 저장소는 하나의 DB만 지원합니다. **현재 조건부 기준안은 DuckLake(DuckDB 2.0 LTS + DuckLake 1.1 + Parquet)**이며, 실제 4GB VPS에서 Day 0 스모크와 핵심 PoC 1~3을 통과하면 최종 확정하고, 실패 시 **ClickHouse**로 선회합니다.
5. **오픈소스 셀프호스팅** [확정]: 외부 사용자가 자체 인프라에서 쉽게 운영할 수 있어야 합니다.
6. **비용 효율** [확정]: **Rust**로 구현해 컴퓨팅 자원·구성요소 수·운영 부담을 최소로 유지합니다.
7. **최소 자원, 최대 스케일** [확정]: 최소 구성은 **4GB RAM ($20/월 VPS)**에서 단일 컨테이너로 시작하고, 목표 규모(**월 수백만~수천만 이벤트**, 그 이상 확장 가능)에서는 스키마와 SQL 방언을 바꾸지 않고 확장할 수 있어야 합니다.

## 5. 비목표

- 웹 대시보드, 차트, 퍼널 UI 같은 사람용 분석 화면.
- 피처 플래그, 세션 리플레이(`$snapshot` 포함), 설문 등 PostHog의 이벤트 수집 외 기능.
- 여러 목적지로 이벤트를 라우팅하는 CDP 기능. Segment의 `integrations` 필드는 무시합니다.
- 다중 DB 백엔드 지원. [확정] 에이전트에게 노출되는 SQL 방언과 스키마를 하나로 유지합니다. DuckLake는 Parquet을 기본 저장 포맷으로 쓰므로 다른 DB·분석 도구와의 상호운용이 별도 내보내기 없이 해결됩니다.
- 다중 테넌트 보안 격리(프로젝트 간 행 수준 보안). [확정] 멀티 프로젝트는 편의상 구분으로 다루며 보안 경계로 삼지 않습니다.
- **과거 데이터 대량 백필** (예: 기존 PostHog 이력 수천만~수억 행 일괄 가져오기). [확정] `day(received_at)` 파티션·일간 중복 제거·TTL 전제와 충돌하므로 v0 비목표로 둡니다.
- **유저별 최신 속성 뷰** (`traits`, `$set` 최신 상태 머티리얼라이징) 및 **그룹 분석** (`$groups`, `group`). [확정] v0에서는 이벤트 `properties`에 원본을 보존하며, 최신 속성 모델은 v0 이후 과제로 둡니다.
- `alias` / `$create_alias` 기반 유저 간 전이적 병합. [제안] v0에서는 이벤트만 저장하고 병합하지 않습니다.
- 자체 클라이언트 SDK 개발. 기존 오픈소스 SDK를 그대로 사용합니다. [제안]
- Kafka 같은 메시지 큐에 대한 필수 의존. [확정]

## 6. 요구사항

### 6.1 구조

**최소 구성 (단일 컨테이너, 외부 DB 서버 없음)**

```text
클라이언트 SDK (HTTPS via 내장 ACME 또는 Caddy)
  -> Hapsu 단일 컨테이너 (Rust)
       ├─ 공개 포트: HTTP 어댑터 레이어 -> 로컬 NDJSON WAL 세그먼트 (그룹 fsync)
       ├─ Writer -> 내장 DuckDB/DuckLake (SQLite 카탈로그 + 로컬/R2 Parquet)
       ├─ Maintain -> 인라인 Flush / 계층형 컴팩션 / 일간 중복정리·TTL / VACUUM INTO 백업
       └─ 비공개 포트: MCP 서버 (읽기 전용 조회 인스턴스) -> 에이전트
```

**확장 구성 (동일 바이너리 역할 분리, 스키마·SQL 방언 동일)**

```text
클라이언트 SDK -> hapsu ingest (수평 확장, 로컬 WAL) ──┐
에이전트 (MCP) <- hapsu mcp (읽기 전용 분리)       ──┼─> DuckLake (PostgreSQL 카탈로그 + S3/R2 Parquet)
                  hapsu maintain (어드바이저리 락 1대) ┘
```

### 6.2 어댑터 레이어

**필수 조건**

- React Native 앱에서 쓸 수 있는 SDK가 지원되어야 합니다. [확정]
- 초기 이벤트 출처는 **React Native 모바일 앱 주력 + 백엔드 서버 이벤트 보조**입니다. [확정]
- SDK 종류에 따라 어댑터를 교체하거나 추가할 수 있어야 합니다. [확정]
- **v0 포함 어댑터** [확정]: **PostHog + Segment + 네이티브 어댑터** 3종을 모두 v0에 포함합니다.

**v0 어댑터 명세**

| 어댑터 | 대상 SDK / 출처 | 주 프로토콜·인증·부가 호출 | 비고 및 확인/검증 항목 |
|---|---|---|---|
| PostHog | `posthog-react-native` **4.x 최신 고정** (배포 주류) | **`POST /batch/` (주)**, 본문 `api_key`, gzip 압축·쿼리 파라미터 지원. 부가 호출(`/flags`, `/decide`, 원격 설정, 설문)에 고정 응답. 세션 리플레이(`$snapshot`) 수신 즉시 폐기 | **Capture v1은 RN 5.0 메이저(진행 중) 정식 릴리스 후 추가.** `$identify`(`$anon_distinct_id`)에서만 `identity_map` 엣지 생성. `$lib`/`$lib_version`만 추출하고 나머지 `$` 속성은 `properties`에 그대로 보존. `$screen`/`$pageview` 등은 `event`에 원본 보존 후 `type` 파생 |
| Segment | `@segment/analytics-react-native` (MIT, 2.20.x 고정) | `POST /v1/b` (`useSegmentEndpoints` 동작 대응), `writeKey`는 **Basic Auth와 본문 모두 허용**. `GET /v1/projects/:writeKey/settings`에 유효한 최소 설정 응답 | 배치 본문 `{ batch: [...], sentAt }`. 클라이언트의 `timestamp`를 `original_timestamp`로 매핑. **주의:** 설정 응답에 `integrations["Segment.io"]`가 없으면 전송 플러그인이 꺼질 수 있으므로 계약 테스트 1순위로 검증. Expo Go 미지원(Custom Dev Client / EAS) |
| 네이티브 | 백엔드 서버, 에이전트, 자체 클라이언트 | 자체 JSON 형식, Bearer 토큰 | 백엔드 서버 이벤트 보조 수집 및 에이전트 직접 쓰기(옵션). `posthog-node`/Segment 서버 SDK로 보낼 수도 있음 |

**공통 어댑터 규칙** [제안]

1. **책임**: 경로·응답 형식 정합, 인증 추출, 표준 이벤트 변환, 부가 요청 고정 응답.
2. **오류 응답 정책**:
   - 인증 키 오류: `401`
   - 백프레셔(WAL·디스크 상한, 속도 제한): `429` 또는 `503` (SDK 재시도 유도)
   - 개별 이벤트 검증 실패: **이벤트 단위 격리 후 배치 응답은 `200`** (4xx는 정상 이벤트까지 배치 전체 유실, 5xx는 불량 배치 무한 재시도 유발). 각 SDK의 실제 반응은 계약 테스트로 고정합니다.
3. **식별자 누락 규칙**: `distinct_id`를 결정할 수 없는 이벤트(식별자 전부 누락)는 네이티브에서는 거부, SDK 어댑터에서는 이벤트 단위 격리합니다.
4. **입력 상한**: 요청 본문 크기, 배치당 이벤트 수, JSON 속성 깊이·크기, `distinct_id` 길이(예: 200자 초과 처리) 상한을 강제합니다.
5. **계약 테스트 (2단 구조)**:
   - 매 커밋 CI: 실제 SDK에서 녹화한 요청 픽스처 재생
   - 야간 / SDK 버전 업데이트 시: Node 환경에서 실제 SDK를 구동하는 라이브 계약 테스트 (모바일 에뮬레이터 미사용)

### 6.3 표준 이벤트 스키마

**기준선** [제안]: Segment 공통 필드와 PostHog `distinct_id` 모델을 모두 수용하는 합집합 스키마를 사용합니다.

**핵심 모델 세 가지**

| 모델 | 요구사항 |
|---|---|
| 식별 (`distinct_id` 중심) | `distinct_id`를 **어댑터가 결정하는 주 식별자**로 정의합니다(PostHog는 원본 `distinct_id` 그대로, Segment·네이티브는 `COALESCE(user_id, anonymous_id)`). `user_id`와 `anonymous_id`는 프로토콜상 알 수 있을 때만 채웁니다. 병합은 저장 시점이 아니라 조회 시점에 해석합니다. |
| 시간 (결정표 + UTC) | `original_timestamp`, `sent_at`, `received_at`을 모두 저장하고 아래 결정표로 `timestamp`를 계산합니다. 파티션과 워터마크의 날짜 경계는 **UTC** 기준입니다. |
| 멱등성 | `(project_id, event_id)`를 중복 제거 키로 삼습니다(재전송 시 보정 `timestamp`가 달라질 수 있으므로 날짜 제외). SDK 어댑터에서 ID가 누락되면 **결정적 해시**(프로젝트, 식별자, 이벤트, 시각, 본문)로 생성해 재전송 중복 제거를 유지합니다. 네이티브는 `event_id` 필수(UUIDv7 권장)로 하거나 미지정 시 무작위 생성하고 "재전송 중복 제거 없음"을 문서화합니다. |

**시간 계산 결정표** [제안]

| `original_timestamp` | `sent_at` | `timestamp` (분석 기준 시각) |
|---|---|---|
| 있음 | 있음 | `received_at - (sent_at - original_timestamp)`, 상한 클램프 (`<= received_at + 허용 오차`) |
| 있음 | 없음 (서버 이벤트 등) | `original_timestamp`, 상한 클램프 (서버 시계 신뢰) |
| 없음 | 무관 | `received_at` |

**권장 컬럼** [제안]

| 컬럼 | 타입 (DuckDB) | 설명 |
|---|---|---|
| `project_id` | `VARCHAR` | 프로젝트 구분자 (편의상 구분, 보안 경계 아님) [확정] |
| `event_id` | `VARCHAR` | 메시지 ID. `(project_id, event_id)` 중복 제거 키 |
| `type` | `VARCHAR` | identify, group, track, page, screen, alias |
| `event` | `VARCHAR` | 원본 이벤트 이름 (screen/page 이름 포함 원본 보존) |
| `distinct_id` | `VARCHAR` | 어댑터가 결정하는 주 식별자 (Parquet 정렬·프루닝용 물리 컬럼) |
| `user_id`, `anonymous_id` | `VARCHAR` | 프로토콜상 구분 가능할 때만 기록 (PostHog 일반 이벤트는 NULL 가능) |
| `original_timestamp`, `sent_at`, `received_at` | `TIMESTAMPTZ` | 원본 시각 세 가지 (`received_at`은 UTC 파티션·TTL 기준) |
| `timestamp` | `TIMESTAMPTZ` | 시간 결정표로 보정·클램프된 발생 시각 (분석 기준) |
| `properties` | `VARIANT` | 이벤트 속성 (`traits`, `$set`, `$set_once`, `$groups`, PostHog `$` 속성 포함. 최상위 `VARIANT` 유지) |
| `context` | `VARIANT` | 앱, 기기, OS, 로케일 등 (최상위 `VARIANT`. 프로토콜마다 채워지는 정도가 다름을 `get_schema`에 명시) |
| `source_protocol` | `VARCHAR` | 어느 어댑터로 들어왔는지 |
| `sdk_name`, `sdk_version` | `VARCHAR` | 보낸 SDK 정보 (PostHog는 `$lib`/`$lib_version`에서 추출) |
| `schema_version` | `SMALLINT` | 표준 스키마 버전 |
| `raw` | `VARCHAR` | 원본 페이로드 (**기본 꺼짐**, 선택 활성화) |

**식별자 병합 모델 (`identity_map`)** [제안]

- 원본 이벤트 테이블은 수정하지 않고, 이벤트 적재와 같은 트랜잭션에서 연결이 관측될 때 삽입 전용 엣지 테이블 `identity_map(project_id, from_id, to_id, first_seen_at)`에 기록합니다(원본 이벤트에서 언제든 재구축 가능).
  - Segment: `user_id`와 `anonymous_id`가 함께 온 이벤트에서 `(anonymous_id → user_id)` 엣지 생성.
  - PostHog: `$identify` 이벤트의 `($anon_distinct_id → distinct_id)`에서만 엣지 생성.
- **통일된 조회 해석 & 1:N 팬아웃 방지**:
  - `from_id`당 최초 연결 1건(`arg_min(to_id, first_seen_at)`)만 채택해 1:N 조인 팬아웃(퍼널 부풀림)을 방지합니다.
  - 다중 Writer 경합으로 중복 엣지가 들어가도 `GROUP BY` + `min(first_seen_at)` 집계로 무해합니다.
  - 공개 뷰 `events_resolved`는 `person_id = COALESCE(map[distinct_id], distinct_id)`를 제공합니다.
- **타임라인 조회 2단계 패턴**: `events_resolved`에 `person_id = 'u1'`을 직접 걸면 조인 후 필터로 풀스캔이 되므로, "맵에서 연결된 `distinct_id` 집합 조회 → `distinct_id IN (...)`" 2단계(테이블 매크로·도구)로 유도합니다.
- **알려진 한계**: 공용 기기에서 로그아웃 시 SDK 리셋을 호출하지 않으면 다음 유저 로그인 전 익명 이벤트가 첫 유저에게 귀속됩니다.

### 6.4 저장소 (DuckLake — 조건부 기준안)

> 현재 조건부 기준안인 **DuckLake (DuckDB 2.0.1+ LTS + DuckLake 1.1)**를 전제로 쓴 절입니다. 6.8절의 Day 0 스모크 또는 PoC 1~3 중 하나라도 통과하지 못하면 기준안을 **ClickHouse**로 전환합니다(PoC 1의 ClickHouse 기준선 DDL과 설정을 폴백 자산으로 보존).

- **카탈로그와 스토리지**
  - 최소 구성: 로컬 `SQLite` 카탈로그(네트워크 볼륨 금지; 저널 모드 제어 가능 여부는 Day 0/PoC에서 확인) + 로컬 디스크 `Parquet`. S3/R2는 선택 사항. 데이터 디렉터리 잠금 파일로 단일 인스턴스 실행을 보장합니다.
  - 확장 구성: `PostgreSQL` 카탈로그 + `S3` 또는 `Cloudflare R2`. `hapsu catalog migrate`(Writer 정지 → 인라인 데이터 전부 flush → 메타데이터 복사 → 스냅샷·행 수 검증)로 무손실 이전 경로를 제공합니다.
- **카탈로그 백업·정리 순서·복원 (v0 필수)** [제안]
  - 단일 프로세스 원칙을 유지하기 위해 별도 데몬(Litestream) 대신 **프로세스 내 주기적 `VACUUM INTO` + 외부 스토리지(R2/S3) 업로드**를 사용합니다.
  - **RPO 목표**: 5~15분 (일간 백업은 최대 24시간 메타데이터·인라인 데이터 유실 위험).
  - **정합성 규칙**: **"백업 후 정리"** 및 **"파일 정리 지연(`cleanup_old_files`) > 백업 주기 + 여유"**를 강제해 복원된 카탈로그가 이미 삭제된 Parquet 파일을 가리키지 않게 합니다.
  - Parquet까지 로컬 디스크에 두는 순수 로컬 구성은 호스트 디스크 장애 시 내구성 한계가 있음을 문서화하고, `hapsu restore` 복원 절차와 훈련(PoC 5)을 제공합니다.
- **파티션과 정렬** [제안]
  - 파티션: **`PARTITIONED BY (day(received_at))`** (UTC 기준). 지난 날짜 파티션이 불변으로 유지되어 지연 도착·시계 오류로부터 컴팩션 전제를 보호합니다. 분석 시 `timestamp >= X` 조건에는 상한 클램프 덕분에 `received_at >= X` 프루닝 힌트를 안전하게 추가할 수 있습니다.
  - 정렬: **`SORTED BY (project_id, distinct_id, timestamp)`**. 특정 유저 타임라인의 RowGroup 프루닝을 확보하고 다개월 집계는 컬럼 스캔으로 처리합니다.
- **가변 JSON 저장 (`VARIANT`)**
  - `properties`, `context`는 최상위 **`VARIANT`** 컬럼으로 저장합니다(중첩 `STRUCT(VARIANT)`, `VARIANT[]` 금지).
  - `read_json` 호출 시 `columns={...}`와 `format='newline_delimited'`를 명시하고 `properties`/`context`를 `JSON`으로 읽은 뒤 `::JSON::VARIANT`로 변환합니다.
- **`event_id` 중복 제거 (워터마크 기반 2단계)** [확정]
  1. **수집 전/배치 내 최적화**: Rust 인메모리 LRU(최선 노력) + 배치 `INSERT` 시 배치 내 `QUALIFY` 중복 제거.
  2. **일간 정리**: 닫힌 UTC 파티션에 대해 파티션 내부 중복과 **직전 7일(`W = 7일`, 설정 가능)** `event_id` 중복을 `DELETE`(**`received_at`이 가장 이른 행 유지**) 후 재작성하고, 같은 트랜잭션에서 워터마크를 **리터럴 상수**로 박아 공개 뷰를 재생성합니다.
  3. **조회 뷰**: `received_at < 워터마크`는 그대로, `>= 워터마크`는 `QUALIFY row_number() OVER (PARTITION BY project_id, event_id ORDER BY received_at ASC) = 1`을 적용해 `UNION ALL`합니다.
  4. **보장 범위**: 일반 재전송은 즉시 제거되며, 며칠 오프라인이었다가 늦게 도착한 재전송은 최대 약 하루 동안 중복으로 보이다가 일간 정리에서 합쳐집니다(7일 초과 지연 재전송 제외). [확정]
- **데이터 보존 기간 (TTL)** [확정]
  - 기본 TTL은 **`received_at` 기준 365일(1년)**이며 설정으로 변경·비활성화할 수 있습니다. 일간 유지보수에서 일 파티션 단위로 삭제합니다.
- **추가 전용 메타데이터 카탈로그 (`event_catalog`, `property_catalog`)** [제안]
  - DuckLake에서 잦은 `UPDATE`는 삭제 파일을 누적시키므로, 이벤트 건수·시각과 JSON 키 경로·관측 타입·샘플은 **추가 전용 델타 행(시간 단위 집계)**으로 기록하고 뷰에서 합산합니다.
  - 동적 키 폭증을 막기 위해 이벤트당 키 수 상한을 두고, 샘플 값에는 개인정보 노출 방지를 위해 **길이 제한·비활성화 옵션·만료**를 둡니다.
- **SQL 샌드박스 (읽기 전용 조회 보호)**
  - 읽기 전용 ATTACH, `SELECT` 문장 허용 목록, `allowed_directories`, `lock_configuration`, 확장 자동 설치/로드 비활성화, `read_text`/`ATTACH`/`COPY TO`/`INSTALL`/`SET`/httpfs SSRF 차단, 쿼리 타임아웃·동시성 세마포어(1~2개)·결과 행/바이트 상한.

### 6.5 에이전트 인터페이스 (MCP)

- MCP가 주요 인터페이스입니다. [확정]
- **구현 방식** [확정]: Hapsu Rust 바이너리 안에 **전용 MCP 서버**를 내장합니다. **단순하게 시작하되 향후 편의 도구를 쉽게 추가할 수 있는 확장 구조**로 설계합니다.
- **계층 구조** [제안]
  - `MCP ServerHandler` (비공개 포트 Streamable HTTP + 베어러 토큰, 로컬 클라이언트용 stdio)
  - `ToolRegistry` (`Tool` 트레이트: 도구 추가 = 구현체 1개 + 레지스트리 등록 1줄. `hapsu tool call` CLI로도 노출해 골든 테스트 가능)
  - `QueryEngine` (읽기 전용 DuckDB 조회 인스턴스 + 타임아웃/행·바이트 상한/취소 가드레일)
- **설계 원칙**
  - 시맨틱 레이어는 공개 뷰와 테이블 매크로(`events`, `events_resolved`, `user_timeline(...)`)로 두고, 원본 테이블은 `_raw` 접두사로 숨깁니다.
  - 편의 도구는 매개변수화한 SQL 템플릿을 실행하는 얇은 래퍼로 두고, **응답에 실제 실행한 SQL을 함께 반환**합니다.
  - 응답은 토큰 절약형(컬럼/행 배열 또는 TSV + `truncated` 플래그)으로 반환합니다.
- **v0 최소 도구 5개** [제안]

| 도구 | 역할 |
|---|---|
| `get_schema` | 공개 뷰/컬럼 설명 및 사용 규칙(중복 제거 워터마크, 식별자 해석, `timestamp` vs `received_at`, `context` 프로토콜 차이, `VARIANT` 문법) |
| `get_status` | 데이터 신선도, 현재 중복 제거 워터마크, 보존 범위, 마지막 유지보수 시각 |
| `list_events` | `event_catalog` 델타 뷰 기반 이벤트 이름, 건수, 최초/최근 시각 (365일 풀스캔 회피) |
| `list_property_keys` | `property_catalog` 델타 뷰 기반 이벤트별 `properties`/`context` 키 경로, 관측 타입, 채움률, 샘플 값 |
| `run_sql` | 읽기 전용 SQL 실행(매개변수, 기본 행 상한, 경과 시간 반환) |

- **향후 확장 도구 후보**: `get_user_timeline`, `funnel`, `retention`, `segment_count`, `explain_sql`, `write_event`(네이티브 어댑터 경유, 기본 꺼짐).

### 6.6 사람용 UI

- 최소화합니다. [확정]
- 프로젝트·키 관리, 카탈로그 이전(`hapsu catalog migrate`), 복원(`hapsu restore`), 격리 세그먼트 재적재 같은 운영 작업은 설정 파일과 CLI로 처리합니다. [제안]

### 6.7 비기능·보안·운영 요구사항

| 항목 | 요구사항 |
|---|---|
| 구현 언어·라이선스 | **Rust**, **MIT 라이선스** [확정] (`axum`, `duckdb-rs` + DuckDB 2.0.1+ LTS, `rmcp` 등) |
| 공개 범위 | **외부 셀프호스터 대상 오픈소스** (순수 OSI 라이선스 스택) [확정] |
| 최소 사양·배포 | **4GB RAM ($20/월 VPS)**에서 단일 Docker 컨테이너(확장 사전 포함)로 기동. [확정] 모바일 SDK는 HTTPS가 필수이므로 **내장 ACME 또는 리버스 프록시(Caddy)** 구성을 기본 배포 가이드에 포함 |
| 목표 규모·스토리지 | **월 수백만~수천만 이벤트** 기본 커버. [확정] 365일 TTL 기준 **로컬 80GB SSD는 월 1~2천만 건(40GB는 월 500만~1천만 건)**이 현실적 상한이며(가용 공간 50~60%), 그 이상은 R2/S3 또는 추가 볼륨을 권장 (아래 스토리지 가이드 참고) |
| 디스크 보호 | **디스크 워터마크** 강제: 80% 경고, 90% 컴팩션 축소, 95% 수집 `503` 반환 |
| 네트워크·키 관리 | **수집(공개)과 MCP(비공개) 포트 분리**. 쓰기 키-프로젝트 매핑은 설정 파일로 관리하며 키 회전·폐기, MCP 토큰 범위(읽기/쓰기)·회전, 키·IP별 속도 제한, 본문·배치·속성 크기 상한 적용 |
| 보안·멀티 프로젝트 | 페이로드 검증, MCP 기본 읽기 전용 + SQL 샌드박스. 멀티 프로젝트는 편의상 구분(보안 경계 아님). [확정] |
| 개인정보·유저 삭제 | 유저 삭제 절차(`events` + `identity_map` + 카탈로그 샘플 + WAL/`dead/` + 백업) 및 물리 삭제 완료까지의 시간, IP 저장 정책을 문서화 |
| 관측성 | `/healthz`, `/readyz`, Prometheus 지표(WAL 크기, 미적재 최장 대기, 격리 세그먼트 수, 파일·스냅샷 수, 카탈로그 크기, 워터마크 지연, 마지막 유지보수 시각, 디스크 여유, RSS, 거부 이벤트 사유별 건수) |
| 업그레이드 | 기동 시 자동 마이그레이션, 버전 테이블, 마이그레이션 전 백업, **DuckDB 2.0.1+ 버전 고정 및 다운그레이드 불가** 명시 |

**스토리지 가이드 (365일 TTL, `raw` 꺼짐, Parquet zstd 60~150B/이벤트 추정 — PoC 1에서 실측 확정)**

| 월 이벤트 | 365일 행 수 | Parquet 추정 용량 | 권장 스토리지 |
|---|---|---|---|
| 300만 | 3,600만 | 2~5GB | 로컬 SSD (40GB+) |
| 1,000만 | 1.2억 | 7~18GB | 로컬 SSD (80GB+) |
| 3,000만 | 3.6억 | 22~54GB | Cloudflare R2 / S3 또는 추가 볼륨 |
| 5,000만 | 6억 | 36~90GB | Cloudflare R2 / S3 (월 ~$1.4 수준) |

### 6.8 자원 효율, 스케일 및 알려진 리스크

**알려진 리스크 (DuckLake 조건부 채택 시 감수할 트레이드오프)**

1. **신생 버전 리스크**: DuckDB 2.0.0 LTS와 DuckLake 1.1(`VARIANT` SQLite/Postgres 인라이닝)은 2026년 10월 말 출시된 최신 경로입니다. 2.0.1 이상에서 출발하고 바이너리에 버전을 고정하며 업그레이드 테스트를 CI에 넣습니다.
2. **프로세스 운명 공동체**: DuckDB `memory_limit`은 버퍼 매니저 우회 연산으로 초과될 수 있어 나쁜 에이전트 쿼리가 수집 프로세스를 OOM-kill할 위험이 있습니다(WAL 선기록 + 읽기/쓰기 예산 분리 + 자동 재시작으로 완화).
3. **단일 정렬 순서**: 타임라인 우선 정렬을 택했으므로 이벤트 이름 기준 프루닝은 희생하고 컬럼 스캔에 의존합니다.
4. **`VARIANT` 슈레딩 불확실성**: 파일 첫 로우 그룹 구조로 자동 슈레딩되어 이벤트 종류가 섞일 때 편차가 생길 수 있습니다(PoC 1 핵심 검증 대상).

**수집 경로 (로컬 NDJSON WAL + 일괄 적재)** [제안]

- HTTP 배치를 표준 이벤트로 변환해 로컬 append-only **NDJSON WAL 세그먼트**에 기록합니다.
  - **내구성**: 50~100ms 그룹 커밋 `fsync` 후 `200 OK` 반환. 레코드에 `wal_version` 포함.
  - **복구 및 격리**: 기동 시 활성 세그먼트의 마지막 불완전 줄을 절단하고 봉인 세그먼트만 적재. N회 실패 시 `dead/`로 격리(경보 + CLI 재적재 명령).
  - **상태 주의**: 로컬 WAL 때문에 수집 노드는 수초 동안 상태를 가지므로 영속 볼륨과 종료 시 드레인이 필수입니다.
- **일괄 적재 및 멱등성**: 2~5초 또는 N건마다 로테이션 → Writer가 `read_json()`(명시적 스키마)으로 읽어 `::JSON::VARIANT` 일괄 `INSERT` + 같은 트랜잭션에 `_ingest_log(node_id, segment_id, committed_at)` 기록 → 커밋 성공 후 세그먼트 삭제.

**4GB VPS 메모리 예산** [제안]

| 항목 | 예산 |
|---|---|
| OS + 페이지 캐시 | 0.8~1GB |
| Rust 힙 (HTTP 버퍼, LRU, MCP) | 0.2~0.3GB |
| DuckDB 쓰기 / 유지보수 인스턴스 | 0.5~0.75GB |
| DuckDB 조회 인스턴스 (MCP) | 1~1.25GB |
| 한도 밖 할당 여유 | 0.5GB 이상 |

- 쓰기/조회 인스턴스 분리(한 프로세스 내 공존은 Day 0/PoC 3 검증), `threads = vCPU`, `preserve_insertion_order=false`, `temp_directory` 스필(`max_temp_directory_size`), 스왑 1~2GB, 자동 재시작.

**유지보수 루프 (Writer 큐와 분리된 별도 커넥션)** [제안]

- 확장 구성에서는 어드바이저리 락으로 `hapsu maintain` 단일성을 보장합니다.
- **주기**: 2~5초 WAL 적재(Data Inlining 활용) → 5~15분 `VACUUM INTO` 외부 백업 및 `ducklake_flush_inlined_data()` → 매 시간 스냅샷 만료·계층형 컴팩션(목표 파일 128~256MB, `max_compacted_files` 제한) → 일간 중복 제거 + 워터마크 뷰 갱신 + TTL 삭제 → 백업 이후 안전한 지연 뒤에 `ducklake_cleanup_old_files()`.

**DuckLake 확정 게이트: Day 0 스모크 + 필수 PoC 5건** [확정]

모두 **실제 4GB RAM / 2 vCPU / 160GB+ 디스크 VPS**에서 수행합니다.

- **Day 0 스모크 (1~2일, 대형 PoC 착수 전 필수)**: `duckdb-rs` + DuckDB 2.0.1+ + `ducklake` + `sqlite`로 ① 한 프로세스 내 인스턴스 2개 동시 ATTACH 및 SQLite 저널 모드 확인, ② 최상위 `VARIANT` 인라이닝 INSERT, ③ `ducklake_flush_inlined_data()`, ④ 정렬 테이블 `ducklake_merge_adjacent_files()`, ⑤ 리터럴 워터마크 뷰 재생성, ⑥ 중복 행 `DELETE`를 단건 실행해 API·동작 가용성을 먼저 확인합니다.

| # | PoC | 검증 내용 | 통과 기준 |
|---|---|---|---|
| 1 | **쿼리 성능 + ClickHouse 기준선** | 합성 3억 행(6개월×5천만, 160GB+ 디스크), 이벤트 200종(종류별 키 30~50개), 유저 100만. 동일 데이터를 4GB 튜닝 ClickHouse에도 적재(DDL·설정 폴백 자산 보존) | 유저 타임라인 30일(`distinct_id` 2단계 식별자 해석) p95 < 1초(로컬) / < 3초(R2). `properties` 필터 6개월 3단계 퍼널 < 60초, OOM 없음, 피크 RSS < 3.2GB, `EXPLAIN ANALYZE` 프루닝 확인, 이벤트당 저장 바이트 실측, ClickHouse 대비 3배 이내 |
| 2 | **수집 소크 + 크래시·디스크 풀** | 72시간 50건/초 + 1,000건/초 버스트. 임의 `kill -9`, **디스크 풀(워터마크/커밋 중 공간 부족)**, **며칠 지연된 재전송** 시나리오 포함 | 응답한 이벤트 유실 0, 보장 범위 기준 중복 0, 신선도 p99 < 10초, RSS·카탈로그 크기 평탄, 디스크 풀 복구 후 무손상 |
| 3 | **메모리 압박 하 유지보수** | 수집 + 에이전트 쿼리 1~2개와 동시에 컴팩션·중복 제거·TTL(7일 백로그 + 비정상 대형 일 파티션 포함). 로컬 및 R2 | **단일 프로세스 내 인스턴스 2개 + SQLite 공존 확인**, OOM-kill 없음, 컴팩션 중 적재 지연 < 30초, 일 파티션(160만 행) 컴팩션 < 10분, 만료 후 스냅샷 수 안정 |
| 4 | **패키징** | DuckDB 2.0.x + `ducklake`/`sqlite`/`httpfs`/`postgres` 확장 포함 재현 가능 빌드(x86_64, aarch64) | 오프라인 환경에서 `docker run` 한 줄로 기동, 콜드 스타트 < 2초, 패치 업그레이드 시 카탈로그 정상 |
| 5 | **이전·분리·복원·샌드박스** | SQLite → PostgreSQL 및 로컬 → R2 이전, **`hapsu restore` 백업 복원 훈련**, 역할 분리 동시 구동, 악성 SQL 목록 실행 | 이전·복원 전후 행 수·스냅샷 일치, 커밋 재시도 폭주 없음, 악성 SQL 전부 차단 또는 타임아웃, 수집 영향 없음 |

- **결정 규칙**:
  - Day 0 + PoC 1~3 통과 → **DuckLake 최종 확정** (이후 PoC 4~5 통과 후 구현 착수).
  - PoC 1에서 `VARIANT` 집계만 기준 미달 → 자주 쓰는 키를 타입 컬럼으로 승격해 재측정, 그래도 미달이면 **ClickHouse**로 전환.
  - Day 0, PoC 2, PoC 3 실패(API 부재, 유실, OOM, 컴팩션 정체) → **ClickHouse**로 전환.

## 7. 검토한 대안 및 포지셔닝

| 대안 | 판단 및 이유 |
|---|---|
| **ClickHouse** | **조건부 2순위(폴백).** 성숙도·중복 제거/TTL 내장·프로젝션·쿼리 거버넌스·장애 격리·스케일 상한에서 최강. Day 0 또는 PoC 1~3에서 DuckLake가 탈락하면 PoC 1 기준선 자산을 바탕으로 채택합니다. |
| PostHog 셀프호스팅 | 취미용 배포로 규정되어 있고 상용 지원이 없습니다. |
| Jitsu | Segment RN SDK 호환이 문서화된 유일한 ClickHouse 기반 구현체이나 Kafka 필수·프로덕션 K8s 요구. |
| RudderStack | HTTP API가 Segment 호환이지만 데이터 플레인 운영이 무겁습니다. |
| Trench | 수신 경로가 `POST /events`와 `events` 배열이라 Segment SDK를 바로 붙일 수 없고 Kafka 필수. |
| OpenPanel | 전용 RN SDK가 있지만 최소 4GB RAM에 서비스가 여러 개 필요하며 대시보드 중심 제품. |
| Aptabase | 가장 가볍지만 사용자 식별과 셀프호스팅용 `host` 옵션이 README에 문서화되어 있지 않음. |
| Porcupine | 컨셉이 가장 유사(에이전트 전용, MCP, PostHog/Segment 호환). 1인 메인테이너 v0.x로 설계 참고용. |
| PostgreSQL + TimescaleDB | 컬럼스토어 압축·보존정책이 Apache 2.0이 아닌 Timescale License(TSL)라 MIT/OSI 오픈소스 목표와 충돌하며, JSONB 저장/스캔 효율이 낮습니다. (`pg_mooncake`는 인수 후 업스트림 정체) |
| 순수 Parquet + DuckDB (레이크 없음) | 실시간 조회와 컴팩션 관리 문제가 있었으나, DuckLake의 Data Inlining과 계층형 컴팩션으로 해소되어 DuckLake를 채택 후보로 올렸습니다. |
| 순수 단일 파일 DuckDB | 최소 구성에서는 단순하나 S3 분리와 다중 노드 확장이 안 되어 목표 7과 충돌. (DuckLake 유지보수 PoC 실패 시 2순위 참고) |
| QuestDB | 네이티브 JSON 컬럼이 없어(`VARCHAR` 런타임 파싱) 다개월 임의 `properties` 분석에 부적합. |
| GreptimeDB / Apache Doris | 관측성(메트릭/로그/트레이스) 중심이거나 4GB 최소 사양·제품 분석 워크로드에 맞지 않음. |
| chDB | 장기 실행 수집 서버용이 아니고 Rust 바인딩 성숙도가 낮음. |
| 다중 DB 백엔드 | SQL 방언이 에이전트에게 그대로 노출되고 엔진별 최적화·검증 비용이 폭증합니다. |

## 8. 미결 사항 및 검증 게이트

**기술 검증 게이트 (구현 전 필수)**

1. **Day 0 스모크 + DuckLake 확정 게이트 PoC (1~5) 실행**: 실제 4GB / 2 vCPU / 160GB+ 디스크 VPS에서 6.8절 Day 0과 PoC 1~3을 먼저 검증해 DuckLake 최종 확정 여부(또는 ClickHouse 전환)를 결정합니다.
2. **계약 테스트용 SDK 타겟 버전 고정 및 세부 동작 확인**:
   - PostHog: `posthog-react-native` 4.x 최신 버전 고정 및 `/batch/` 압축·부가 호출·오류 재시도 동작 확인(5.0 Capture v1 출시 시 후속 추가).
   - Segment: `@segment/analytics-react-native` 2.20.x 실제 배포 버전 확인, `integrations["Segment.io"]` 포함 최소 설정 응답 형태 및 `writeKey` 전송 위치 확인.
3. **도그푸딩 우선순위 확인**: 현재 내부 앱에서 사용 중인 SDK 종류를 확인해 3종 어댑터(PostHog, Segment, 네이티브) 중 도그푸딩 착수 순서를 정합니다.
4. **세부 설계 `[제안]` 항목 최종 확정**: PoC 결과를 반영해 파티션/정렬, `identity_map`, 델타 카탈로그, MCP v0 도구 5개, 어댑터 오류 응답·입력 상한을 구현 스펙으로 동결합니다.

*(확정된 제품·아키텍처 결정: 이름 `Hapsu` + MIT 라이선스, 외부 셀프호스터 오픈소스, Rust 단일 컨테이너, v0 어댑터 3종(PostHog `/batch/` 주 + Segment + 네이티브), RN 모바일 주력 + 백엔드 서버 보조, 최소 4GB RAM / 월 수백만~수천만 건+, 기본 TTL 365일(`received_at`) + 중복 정리 `W=7일`, 지연 재전송 일간 정리 허용, 멀티 프로젝트 편의상 구분, 과거 데이터 백필 및 유저별 최신 속성 뷰 v0 제외, Rust 내장 확장형 MCP.)*

## 9. 참고 자료

**PostHog**
- 셀프호스팅 면책 고지: https://posthog.com/docs/self-host/open-source/disclaimer
- Capture와 batch API: https://posthog.com/docs/api/capture
- React Native SDK: https://posthog.com/docs/libraries/react-native
- React Native 4.65.0 릴리스: https://newreleases.io/project/github/PostHog/posthog-js/release/posthog-react-native@4.65.0
- React Native 5.0 메이저 이슈 (#5534): https://github.com/PostHog/posthog-js/issues/5534
- React Native Capture v1 전환 PR (#5702): https://github.com/PostHog/posthog-js/pull/5702
- capture v1 이전 안내 (Go/iOS/Rust SDK): https://posthog.com/docs/libraries/go/migration.md

**Segment**
- 공통 필드 스펙: https://www.twilio.com/docs/segment/connections/spec/common
- Analytics for React Native 문서: https://www.twilio.com/docs/segment/connections/sources/catalog/libraries/mobile/react-native
- Analytics for React Native GitHub: https://github.com/segmentio/analytics-react-native

**DuckDB & DuckLake**
- DuckDB 2.0.0 LTS 발표: https://duckdb.org/2026/10/21/announcing-duckdb-200
- DuckDB `VARIANT` 타입 (2.0): https://duckdb.org/docs/2.0/sql/data_types/variant.html
- Parquet Variant Shredding 스펙: https://parquet.apache.org/docs/file-format/types/variantshredding/
- DuckDB OOM 가이드 (2.0): https://duckdb.org/docs/2.0/guides/troubleshooting/oom_errors
- DuckDB 확장 링크 (2.0): https://duckdb.org/docs/2.0/dev/building/linking_extensions
- DuckDB Rust 클라이언트 트러블슈팅 (2.0): https://duckdb.org/docs/2.0/clients/rust/troubleshoot
- DuckDB 동시성 처리: https://duckdb.org/docs/current/connect/concurrency.html
- DuckLake v1.0 발표: https://ducklake.select/2026/04/13/ducklake-10/
- DuckLake 데이터 인라이닝: https://ducklake.select/docs/stable/duckdb/advanced_features/data_inlining
- DuckLake 카탈로그 DB 선택: https://www.ducklake.select/docs/stable/duckdb/usage/choosing_a_catalog_database
- DuckLake `merge_adjacent_files`: https://ducklake.select/docs/stable/duckdb/maintenance/merge_adjacent_files
- DuckLake 컴팩션 지연 이슈 (#687): https://github.com/duckdb/ducklake/issues/687

**ClickHouse (조건부 폴백)**
- 비동기 인서트: https://clickhouse.com/docs/concepts/features/operations/insert/asyncinserts
- 오픈소스 운영 권장 사항: https://clickhouse.com/docs/guides/oss/best-practices/tips
- 사이징과 하드웨어 권장 사항: https://clickhouse.com/docs/guides/oss/best-practices/sizing-and-hardware-recommendations.md
- 인서트 전략 선택: https://clickhouse.com/docs/best-practices/selecting-an-insert-strategy
- JSON 데이터 타입: https://clickhouse.com/docs/reference/data-types/newjson
- 공식 MCP 서버: https://github.com/ClickHouse/mcp-clickhouse

**DB 선정 검토**
- PostHog의 Postgres 분석 지원 폐기 계획: https://github.com/PostHog/posthog/issues/6662
- PostHog가 웨어하우스 제품을 DuckDB에서 옮기는 이유: https://posthog.com/blog/moving-off-duckdb
- DuckDB vs ClickHouse (PostHog): https://posthog.com/blog/duckdb-vs-clickhouse
- Cloudflare의 TimescaleDB 채택 사례: https://blog.cloudflare.com/timescaledb-art/
- Apache Doris 하드웨어 요구 사항: https://doris.apache.org/docs/4.x/install/preparation/env-checking/

**검토한 대안**
- Jitsu React Native 연동: https://jitsu.com/docs/sending-data/react-native
- Jitsu 셀프호스팅 Quick Start: https://jitsu.com/docs/self-hosting/quick-start
- RudderStack HTTP API: https://www.rudderstack.com/docs/api/http-api/
- Trench: https://github.com/FrigadeHQ/trench
- OpenPanel Docker Compose 배포: https://openpanel.dev/docs/self-hosting/deploy-docker-compose
- Aptabase React Native SDK: https://github.com/aptabase/aptabase-react-native
- Porcupine Segment 호환 수신 PR: https://github.com/olup/porcupine/pull/4
- Vector ClickHouse 싱크: https://vector.dev/docs/reference/configuration/sinks/clickhouse/
