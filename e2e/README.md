# Hapsu 야간 스테이징 E2E (`e2e/`)

브리프 6.6절 "로컬 개발 & CI" 및 작업 계획 D4에 따라, 일회용 Cloudflare 인스턴스(`hapsu-e2e-<난수 6자>`)를 생성해 **수집(Segment + PostHog) → Pipelines 적재 → 원격 MCP / Basin SQL 조회·가드 → `hapsu-cleanup`(TTL · GDPR 워크플로) → 완전 정리(`cf teardown`)**를 한 번의 명령으로 검증합니다.

## 실행 방법

사전 조건: Node 24(`.nvmrc`), `pnpm` 10, 실행 중인 Docker 데몬(`hapsu cf init`이 체크아웃에서 `apps/cleanup/container/Dockerfile`을 빌드합니다).

```bash
nvm use
pnpm install
set -a; . ./.env; set +a    # CF_API_TOKEN, CF_ACCOUNT_ID (또는 CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID)
pnpm --filter @hapsu/e2e e2e
```

CLI 빌드를 이미 마쳤다면 직접 옵션을 넘겨 실행할 수도 있습니다.

```bash
node e2e/src/run.ts \
  --report poc/.state/hapsu-e2e-report.json \
  --state-file poc/.state/hapsu-e2e-state.json \
  --visibility-timeout 240 \
  --workflow-timeout 600
```

- 인스턴스 이름과 임시 자격 증명은 `$RUNNER_TEMP`(CI) 또는 `poc/.state/`(로컬, `.gitignore` 대상)에만 기록되며, 정상 정리 시 삭제됩니다.
- JSON 리포트에는 `CF_API_TOKEN`, `CF_ACCOUNT_ID`, 쓰기 키(`hk_…`), MCP 토큰, 인증 헤더가 절대 기록되지 않습니다(직렬화 전 재귀 마스킹 적용).
- 실제 Cloudflare 계정 없이 로컬에서 검증할 단위 테스트:

```bash
pnpm --filter @hapsu/e2e test
```

## 필요한 토큰 권한

스크립트는 일회용 스테이징 인스턴스에 `hapsu cf init --label e2e --single-token`을 사용하므로, `CF_API_TOKEN` 하나에 아래 계정(Account) 권한이 필요합니다(`packages/cli/src/cf/context.ts` 사전 점검 및 Workflows/R2 호출 기준).

| 권한 | 용도 |
|---|---|
| **Workers Scripts: Edit** | Worker 3종(`ingest`·`mcp`·`cleanup`), Durable Objects, **Workflows** 배포·트리거·조회·삭제 |
| **Workers R2 Storage: Edit** | R2 버킷 생성·비우기·삭제, S3 호환 API를 통한 GDPR 삭제 큐 쓰기/조회 |
| **Workers R2 Data Catalog (Basin Catalog): Edit** | 카탈로그 활성화, 컴팩션/스냅샷 만료 설정, 테이블 드롭, PyIceberg 메타데이터 조회·커밋 |
| **Basin SQL: Read** (또는 R2 Admin Read & Write 포함) | `hapsu-mcp` Worker의 Basin SQL REST 조회 및 `EXPLAIN` |
| **Pipelines: Edit** | `events` / `identity_edges` 스트림·싱크·파이프라인 생성 및 삭제 |
| **Containers: Edit** | `hapsu-cleanup` 컨테이너 이미지 푸시, 애플리케이션 생성·실행·삭제 |

> `workers.dev` 서브도메인이 계정에 등록되어 있어야 합니다(`cf init` 사전 점검 항목).

## 단계별 검증 내용과 통과 기준

| 단계 | 수행 내용 | 통과 기준 |
|---|---|---|
| `cf_init` | `hapsu cf init --label e2e --single-token --json` | 종료 코드 0, `ok: true`, `hapsu-e2e-[a-z0-9]{6}` 이름, URL·자격 증명 반환 |
| `ingest` | Segment `/v1/batch`(track 2 + identify 1), PostHog `/batch/`(track 2 + `$identify` 1) 전송 | Segment `200 {"success":true}`, PostHog `200 {"status":1}` |
| `wait_visibility` | 캐시되지 않는 MCP `run_sql`로 폴링 (기본 최대 240초) | 보낸 6개 `event_id`와 2개 `identity_edges` 행이 모두 Basin SQL에서 조회됨 |
| `mcp_checks` | 배포된 `hapsu-mcp` Worker에 Bearer 인증 Streamable HTTP 호출 | ① `get_schema` 정상(`__ingest_ts`, `partition_pruning` 포함) ② `get_status` 양 테이블 행 수·신선도 정상 ③ `run_sql`로 6건 전체 매핑 + `json_get_str`/`json_get_int` + `result.metrics.bytes_scanned` 확인 ④ `resolve_identity`가 Segment·PostHog 익명/계정 ID 연결 반환 ⑤ `__ingest_ts` 없는 `events` 쿼리가 `guard_rejected` / `missing_ingest_ts_range`(stage `guard`)로 차단 |
| `cleanup_ttl` | REST API로 `${instance}-cleanup-ttl` 트리거·폴링 | 상태 `complete`, `exitCode: 0`, `report.ok: true`, `hapsu.events`·`hapsu.identity_edges` 모두 `noop` |
| `cleanup_gdpr` | `queue-delete-user`로 Segment 유저 1명 등록 후 `${instance}-cleanup-gdpr` 트리거·폴링 | 큐 등록 성공 → 워크플로 `complete` → `plan` 단계가 큐 1건 클레임(`requests: 1`) → 닫힌 파티션 0건(`units: 0`, `status: finalized`) → 양 테이블 컴팩션 복구(`restored: true`) → `queue-delete-user --list` 기준 잔여 큐 0건·열린 배치 없음 |
| `cf_teardown` | 성공·실패와 무관하게 `finally`에서 `hapsu cf teardown --name <instance> --yes --json` 실행 | 종료 코드 0, `ok: true`, 잔여 리소스(`leftovers`) 0건 |

## 검증하는 것과 하지 않는 것

- **검증하는 것**:
  - `cf init` → 실제 Worker 3종·Pipelines 2세트·Basin Catalog·Workflows·Containers 배포 → `cf teardown`의 전체 수명 주기와 잔여 리소스 0 보장
  - Segment/PostHog 수집 어댑터, Pipelines 2분 가시성, 원격 MCP Streamable HTTP(Bearer), Basin SQL 조회·JSON getter·`result.metrics`, 정적 SQL 가드(`__ingest_ts` 필수)
  - `hapsu-cleanup` TTL/GDPR Workflows와 PyIceberg 컨테이너가 실제 계정에서 콜드 스타트해 끝까지 정상 실행되고, `queue-delete-user`로 R2에 쓴 큐를 GDPR `plan` 단계가 읽어 클레임·컴팩션 토글/복구·종료하는 경로
- **검증하지 않는 것**:
  - **실제 TTL 파티션 드롭 및 GDPR 행 재작성·동시 커밋 충돌(`snap_changed=True`)·스냅샷 만료 후 R2 객체 소멸**: 갓 만든 인스턴스에는 365일 초과 파티션이나 48시간 이전 닫힌 파티션이 없으므로 야간 E2E는 "지울 닫힌 파티션이 없음(`noop` / `units: 0`)"으로 정상 종료하는 것까지를 기준으로 삼습니다. 실제 삭제·부활 방지·고아 파일 정리 검증은 **PoC 3**(`poc/3/`)의 몫입니다.
  - **Workers Cache API 히트 검증**: `workers.dev`가 아닌 커스텀 도메인 전제이며 `apps/mcp/scripts/staging-cache-check.mjs`와 PoC 4가 담당합니다.
  - **장시간 소크·대규모 비용·RN 실기기 계약**: PoC 1·2·5가 담당합니다.

## 예상 소요 시간과 비용 (1회 실행 기준)

실제 스테이징 계정 검증 결과(2026-11-29): **PASS**, 총 **523초(약 8.7분)**, 잔여 리소스(`leftovers`) **0건**.

| 구간 | 실측 (2026-11-29) | 예상 범위 | 근거 |
|---|---:|---:|---|
| `cf_init` (Docker 이미지 빌드·푸시 포함) | 244초 | 약 4 ~ 6분 | `apps/cleanup/container/Dockerfile`(~527MB, Python 3.12 + PyIceberg/PyArrow) 빌드 및 CF 레지스트리 푸시 포함 |
| `ingest` | 4초 | 수 초 | Segment `/v1/batch` + PostHog `/batch/` 각 1회 |
| `wait_visibility` | 138초 | 약 2 ~ 2.5분 | roll 60초 + 커밋 전파 ~60초(Day 0 실측 110~135초) |
| `mcp_checks` | 14초 | 약 10 ~ 20초 | 소형 테이블 Basin SQL 조회·가드 검사 |
| `cleanup_ttl` | 13초 | 약 15 ~ 60초 | `basic` 컨테이너 기동 + 메타데이터 `noop` 확인 |
| `cleanup_gdpr` | 49초 | 약 1 ~ 2분 | `queue-delete-user` + `standard-1` 컨테이너 기동 + `plan`/`pause`/`commit(0)`/`finalize` + 큐 소진 확인 |
| `cf_teardown` | 61초 | 약 1 ~ 1.5분 | 컨테이너 앱·Worker·레지스트리 이미지·Pipelines·R2 버킷 삭제 및 사후 목록 확인 |
| **합계** | **523초 (~8.7분)** | **약 9분 (여유 포함 8 ~ 13분)** | 워크플로 스텝 타임아웃 24분, 잡 타임아웃 30분 설정 |

- **예상 Cloudflare 비용**: Workers Paid($5/월) 기존 스테이징 계정 기준 **1회 사실상 `$0.00` (월 30회 기준 < `$0.05`)**.
  - Pipelines: 이벤트 7건(~10KB) — 월 50GB 무료 한도 내 `$0`.
  - Basin SQL: 쿼리 ~10회 × 최소 과금 10MB = ~100MB — 월 10GB 무료 한도 내 `$0` (초과 시에도 회당 `$0.000025`).
  - R2 스토리지·Basin Catalog: 수 KB 저장 후 즉시 삭제 — 무료 한도 내 `$0`.
  - Containers: `basic` 1회 + `standard-1` 1회 × 약 1~2분 — 월 무료 할당(25 GiB-hr · 375 vCPU-min) 내 `$0`.

## 사람이 해야 할 일 (GitHub Actions 활성화)

워크플로 파일은 `.github/workflows/nightly-e2e.yml`입니다. 시크릿이 등록되기 전이나 포크에서는 실패하지 않고 자동으로 건너뜁니다.

1. 스테이징 Cloudflare 계정에서 위 권한을 가진 API 토큰을 발급합니다(운영 계정과 분리 권장).
2. GitHub 레포 **Settings → Secrets and variables → Actions → Repository secrets**에 아래 두 시크릿을 등록합니다:
   - `CF_API_TOKEN`
   - `CF_ACCOUNT_ID`
3. **Actions → Nightly Staging E2E → Run workflow**로 수동 1회 실행해 정상 통과 및 잔여 리소스 0을 확인합니다.
4. 이후 매일 `19:17 UTC`(`04:17 KST`)에 자동 실행되며, 실패 시에도 fallback teardown 스텝과 redacted 리포트 아티팩트(`nightly-e2e-report`, 14일 보관)가 남습니다.
