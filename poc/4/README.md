# PoC 4 · 초기 배포, 원격 MCP, SQL 가드레일과 캐시

`P5`는 새 인스턴스 하나에 대해 배포부터 정리까지 실행한다. 실제 배포 결과의 기본 위치는 `poc/4/report.json`과 `poc/4/report.md`다. 오프라인 자체 검사는 임시 디렉터리에 같은 형식의 리포트를 기록하고 삭제한다.

## 오프라인 자체 검사

Node 24와 pnpm 10을 사용한다. 저장소 루트에서 실행한다.

```sh
nvm use
pnpm install --frozen-lockfile
node --experimental-transform-types --disable-warning=ExperimentalWarning --test poc/4/test/selftest.mjs
```

자체 검사는 loopback HTTP 서버, 가짜 CLI와 측정 시계를 사용한다. 로컬에서 실제 6종 도구 레지스트리, SQL 가드, MCP 결과 인코더와 Basin EXPLAIN 파서를 실행한다. 성공, 경계값, 부분 배포, 수집 지연·조회 실패, 잘못된 캐시 응답, 정리 검증 실패, 커스텀 도메인의 지연·미연결·다른 인스턴스 연결·정리 후 잔여·목록 조회 실패를 주입하고 두 리포트와 stdout/stderr에서 합성 비밀값을 검색한다. `pnpm check`는 별도로 실행한다.

## 실제 실행

1. Cloudflare Paid 계정에 R2, Basin, Pipelines, Workers와 Containers 사용 권한, workers.dev 서브도메인을 준비한다.
2. Node 24, pnpm 10, Docker 데몬을 준비한다.
3. 저장소 루트에서 `pnpm install --frozen-lockfile`과 `pnpm --filter hapsu build`를 실행한다.
4. 배포용 `CF_API_TOKEN`과 `CF_ACCOUNT_ID`를 환경 변수로 설정한다. CLI가 확인하는 세부 권한은 `node packages/cli/dist/hapsu.js cf --help`에 있다.
5. `HAPSU_DATA_TOKEN`에 R2 Admin Read & Write 및 카탈로그 권한이 있는 데이터 토큰을 설정한다. 별도 SQL 토큰은 `HAPSU_SQL_TOKEN`에 설정할 수 있다. 배포 토큰 하나를 sink와 Worker에도 저장하는 일회용 계정 실행 방식은 `--single-token`을 명시해 선택한다.
6. 정식 캐시 게이트에는 운영자가 관리하는 전용 HTTPS 호스트가 필요하다. 아래 명령을 시작하면 하네스가 CLI에서 생성된 `hapsu-p5-xxxxxx-mcp` 이름을 출력한다. 해당 Worker가 배포되면 이 호스트의 Custom Domain을 해당 Worker에 연결한다. 하네스는 캐시 단계 직전에 이 호스트의 `/healthz`와 이번 실행의 MCP Bearer를 쓴 `initialize`가 모두 200이 될 때까지 10초 간격으로 최대 10분 기다리고, 그 안에 준비되지 않으면 `CUSTOM_DOMAIN_NOT_READY`로 실패한다. 하네스는 지정한 URL에 이번 실행의 MCP Bearer를 보낸다. DNS와 도메인 설정은 운영자가 관리한다. Custom Domain을 지워도 Cloudflare가 발급한 Advanced Certificate는 자동으로 삭제되지 않으므로 실행 뒤 운영자가 직접 정리한다. [Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

```sh
node --experimental-transform-types poc/4/poc4.mjs --mcp-custom-domain-url https://p5-mcp.example.com/mcp
```

도메인 없는 리허설에서는 다음 한 명령을 사용한다. 출력 디렉터리를 실행별로 분리하면 이전 결과를 보존할 수 있다.

```sh
node --experimental-transform-types poc/4/poc4.mjs --output-dir poc/.state/p5-rehearsal
```

`--keep-instance`는 디버깅 용도로 인스턴스를 유지한다. 이 경우 잔여 개수는 `null`이며 정리 기준은 `KEPT_FOR_DEBUG`다. 하네스는 생성된 쓰기 키와 MCP 토큰을 저장하지 않는다. 보존 상태, 실제 정리 실패, 프로세스 강제 종료 상황에서는 출력된 인스턴스 이름으로 정리를 재개한다.

```sh
node packages/cli/dist/hapsu.js cf teardown --name <이번-실행의-인스턴스> --yes --json
```

## 판정 기준

| 리포트 항목 | 확인 내용 |
| --- | --- |
| `init` | `cf init --label p5 --project p5 --json` 시작부터 종료까지 단조 시계로 측정한다. 300초 이상이면 실패다. CLI 단계별 소요시간과 사전 준비 목록·개수를 따로 기록한다. |
| `auth` | Streamable HTTP로 Bearer initialize, tools/list, tools/call 200과 초기화 알림, 공개 health 200, 토큰 누락·오류 401을 확인한다. Claude Code/Cursor 방식의 프로토콜 연결을 검사한다. GUI 실행은 포함하지 않는다. OAuth는 작업 계획 §8의 `NOT_IN_V0_SCOPE`다. |
| `tools` | Segment 3건과 첫 Purchase 재전송, PostHog 3건을 생성된 쓰기 키로 보낸다. 캐시 없는 SQL로 최대 7분간 고유 이벤트 ID 6개, 복제본과 두 identity edge를 기다린다. 스키마, 테이블 행 수, 이벤트 이름, email 예시 비공개, 병합 타임라인을 검사한다. get_schema의 SQL 예제를 모두 실행하며 정수 매출 예제에서 Purchase 1건·합계 42를 확인한다. |
| `guards` | 시간 범위 누락 및 DELETE/DROP/INSERT가 실행 전에 거절되고 올바른 issue code가 반환돼야 한다. user_id와 anonymous_id 필터 경고, 기본 LIMIT 500과 최대 10,000 재작성, 배포된 MCP가 반환한 양수 `estimated_bytes`를 검사한다. 별도로 같은 인스턴스에 실제 EXPLAIN을 보내 체크아웃의 운영 가드를 1바이트 예산에서 실행한다. `scan_limit_exceeded`와 후속 데이터 쿼리 호출 0회를 확인한다. Worker의 예산은 배포 설정에 있으며 도구 인자로 변경할 수 없다. |
| `cache` | 같은 list_events 입력으로 miss → hit, 음수가 아닌 `age_seconds`, 동일한 원래 query 지표, 인자 변경 시 miss, 잘못된 인증과 내부 경로 모양의 공개 GET에 401·본문 격리를 검사한다. warm hit 10회의 전체 HTTP 왕복 p50/p95를 nearest-rank로 계산한다. 커스텀 도메인은 p95가 50ms 이상이면 실패다. 커스텀 도메인 실행은 측정 전에 도메인 준비를 기다리며 대기 시간(`custom_domain_wait_s`), 폴링 횟수와 마지막 상태(`ready`, `unreachable`, `not_hapsu_mcp`, `other_instance_or_blocked`)를 기록한다. |
| `teardown` | `finally`에서 캡처한 이번 P5 이름만 대상으로 `cf teardown --yes --json`을 실행한다. CLI의 종료 코드·인스턴스 이름·성공 여부와 삭제 후 재조회한 `leftovers`, `verificationErrors`를 확인한다. 실패 시 한 번 재시도한다. 목록 조회 실패는 잔여 수 `null`이다. 정리 시간은 재시도를 포함한다. `cf teardown`은 Workers Custom Domain을 조회하지 않으므로, 하네스가 정리 뒤 배포 토큰으로 계정의 `/workers/domains`를 읽어 이번 인스턴스의 Worker에 붙은 도메인 수를 `remaining_custom_domains`에 기록한다(읽기 전용, 삭제하지 않음). 1개 이상이면 `CUSTOM_DOMAIN_LEFTOVER`, 조회 실패나 목록이 한 페이지를 넘으면 `null`과 `CUSTOM_DOMAINS_NOT_VERIFIED`로 실패다. 도메인 없는 리허설에서도 확인한다. |

v0에서 요청 항목 `query_sql`은 실제 도구 `run_sql`에 대응한다. `get_user_timeline`은 `resolve_identity`의 `data.timeline_sql`을 `run_sql`로 실행한다. 나머지 네 도구는 `get_schema`, `get_status`, `list_events`, `list_property_keys`다. SQL 도구는 Basin의 `result.metrics`를 MCP 응답 본문 `query`의 `bytes_scanned`, `files_scanned`, `r2_requests_count`, `cache_hits`로 전달한다. 하네스는 네 수치가 유효한지 검사한다. 정적 도구 `get_schema`의 `query`는 `null`이다.

캐시 구현은 인증된 게이트웨이에서 `ctx.exports.ToolResultCache.fetch`로 호출하는 Workers Caching이다. 캐시 키는 Worker에 속하므로 workers.dev에서도 hit가 관찰될 수 있다. workers.dev 단독 실행에서도 본문 격리와 관측 가능한 캐시 동작을 확인하며, 커스텀 도메인 지연 기준은 `SKIP_NEEDS_CUSTOM_DOMAIN`으로 기록한다. 커스텀 도메인에서 `unavailable`은 실패다. [Cloudflare Workers Caching 구성](https://developers.cloudflare.com/workers/cache/configuration/) · [캐시 키](https://developers.cloudflare.com/workers/cache/cache-keys/)

모든 필수 기준을 확인하면 `PASS`, 도메인 미제공 또는 명시적 인스턴스 보존만 남으면 `CONDITIONAL_PASS`, 실패나 필수 단계 미실행이 있으면 `FAIL`이다. 종료 코드는 PASS·CONDITIONAL_PASS 0, FAIL 1, 인자 또는 리포트 저장 오류 2다. 엄격한 게이트는 JSON의 `verdict === "PASS"`를 확인한다.

기존 `tools-live-check.ts`는 공개 스트림과 로컬 레지스트리를 사용한 초기 도구 검증 스크립트다. 정식 P5 실행 진입점은 `poc4.mjs`다.
