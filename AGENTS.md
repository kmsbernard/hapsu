# Hapsu 에이전트 작업 규약

이 레포에서 작업하는 모든 에이전트가 따르는 규칙입니다. 요구사항의 원천은 [docs/hapsu-project-brief.md](./docs/hapsu-project-brief.md)이고, 작업 단위와 순서는 [docs/work-plan.md](./docs/work-plan.md)에 있습니다. 세 문서가 어긋나면 브리프 > 작업 계획 > 이 문서 순으로 따릅니다.

## 시작하기 전에

1. `docs/work-plan.md` 4절에서 맡은 작업 ID 행을 읽고 선행 작업이 `완료`인지 확인합니다.
2. 그 행의 "브리프" 열이 가리키는 절을 브리프에서 **직접** 읽습니다. 작업 지시서의 요약만 보고 구현하지 않습니다.
3. 브랜치는 `task/<ID>-<요약>` 형식으로 만듭니다(예: `task/I3-segment-adapter`).

## Cloudflare 권장 방식 우선

Cloudflare 제품을 쓸 때 Cloudflare가 현재 권장하는 방식이 있으면 그 방식을 씁니다. 브리프의 문구나 자체 설계와 다르더라도 권장 방식이 우선입니다.

- 구현 전에 현재 공식 문서와 `wrangler`의 경고·권장 메시지를 확인합니다. 최근 제품(Workflows, Containers, Pipelines, Basin)은 API가 자주 바뀌므로 기억에 의존하지 않습니다.
- 권장 방식이 브리프와 다르면 권장 방식으로 구현하고, 무엇이 달라졌는지 PR 본문에 적습니다.
- 권장 방식을 따르면 잃는 것(보장, 비용 등)이 있을 때는 조용히 벗어나지 말고 리드에게 올립니다.

## 명령

Node는 `.nvmrc`의 버전(24)을 쓰고 pnpm 10이 필요합니다. 최소 버전은 wrangler가 요구하는 22.12이며, 그보다 낮은 Node에서는 `pnpm`이 설치와 실행을 거부합니다(`.npmrc`의 `engine-strict`). 셸의 기본 Node가 다르면 `nvm use`로 맞춘 뒤 작업합니다. Python 스크립트는 `uv run --script`로 실행합니다.

```bash
pnpm install
pnpm check        # lint + typecheck + test. PR 전에 반드시 통과시킵니다.
pnpm format       # Biome 자동 수정
pnpm generate     # packages/schema/tables/*.json 수정 후 생성물 갱신
pnpm --filter @hapsu/ingest test   # 패키지 하나만 실행
pnpm --filter @hapsu/ingest contract   # 실제 Python SDK 계약 테스트 (SDK 버전을 바꿀 때, 약 5분)

# 배포: 인스턴스 하나를 통째로 만들고 지웁니다. Worker를 개별로 wrangler deploy 하지 않습니다.
pnpm --filter hapsu build
node packages/cli/dist/hapsu.js cf init --label <라벨> --single-token   # hapsu-<라벨>-<6자> 생성
node packages/cli/dist/hapsu.js cf status --name <인스턴스>
node packages/cli/dist/hapsu.js cf teardown --name <인스턴스>
```

## 디렉터리와 소유권

| 경로 | 내용 | 수정 가능한 트랙 |
|---|---|---|
| `packages/schema` | 스트림 스키마 단일 원천(`tables/*.json`), 생성된 Pipelines 스키마(`streams/`)와 TS 타입, Zod 검증기 | **리드만** |
| `packages/core` | Workers API에 의존하지 않는 순수 정규화 로직 | 수집(I). 공개 인터페이스 변경은 리드 병합 |
| `apps/ingest` | `hapsu-ingest` Worker | 수집(I) |
| `apps/mcp` | `hapsu-mcp` Worker | 조회(M) |
| `apps/cleanup` | `hapsu-cleanup` Worker와 PyIceberg 컨테이너 | 정리(C) |
| `poc/` | PoC 하네스, 합성 데이터 생성기, 프로비저닝 스크립트 | PoC(P) |
| `examples/` | 프로덕션 경계 하드닝 예시 (`terraform-edge/` 등) | 배포 DX(D) / 리드 |
| `docs/` | 브리프, 작업 계획, Day 0 스모크 결과 | 리드 |

자기 트랙 밖의 경로는 읽기 전용입니다. 다른 트랙의 코드가 필요하면 고치지 말고 리드에게 요청합니다.

## 스키마 규칙

- 컬럼의 이름·타입·필수 여부·열거값은 `packages/schema/tables/*.json`에만 적습니다. 다른 곳에 컬럼 목록을 다시 쓰지 않고 `@hapsu/schema`의 `TABLES`와 행 타입을 가져다 씁니다.
- `streams/*.schema.json`과 `src/generated/`는 생성물입니다. 손으로 고치지 말고 `pnpm generate`를 실행합니다. 생성물이 낡으면 테스트가 실패합니다.
- Pipelines는 스키마를 위반한 레코드를 받은 뒤 조용히 버립니다. 스트림에 보내는 모든 레코드는 `send()` 전에 `eventsRowSchema` / `identityEdgesRowSchema`를 통과해야 합니다.
- 스트림 스키마는 생성 후 바꿀 수 없습니다. G2(운영 스트림 동결) 전까지 만드는 스트림은 모두 일회용입니다.

## Cloudflare 계정 안전 규칙

- Worker까지 포함한 전체 인스턴스는 `hapsu cf init`으로, Worker 없이 버킷·Pipelines만 필요한 임시 스택은 `poc/lib/provision/provision.py`로 만듭니다. 두 도구 모두 `hapsu-<라벨>-<난수 6자>` 형식의 이름만 만들고 지웁니다.
- 지속되는 스테이징 인스턴스의 이름과 자격 증명은 `poc/.state/`(gitignore 대상)에 둡니다. 레포에 적지 않습니다.
- 임시 리소스는 `poc/lib/provision/provision.py`로만 만듭니다. 이 스크립트는 모든 이름을 `hapsu-<작업ID>-<난수 6자>` 접두사에서 만들고, 그 형식의 접두사만 삭제합니다.

  ```bash
  uv run --script poc/lib/provision/provision.py preflight            # 권한 점검(읽기 전용)
  uv run --script poc/lib/provision/provision.py run --task p2 -- <명령>   # 생성 → 명령 실행 → 항상 정리
  uv run --script poc/lib/provision/provision.py list                 # 계정에 남은 hapsu-* 리소스
  ```

- 접두사 없는 리소스나 운영용 이름(`events_stream`, `identity_edges_stream`)의 스트림은 G2 이후 사람 승인으로만 만들거나 지웁니다.
- 토큰은 `CF_API_TOKEN` 환경 변수로만 받습니다. 레포, 로그, 리포트, PR 본문에 남기지 않습니다. 계정 ID도 리포트에 적지 않습니다.
- R2 Admin 토큰은 수집 트랙에 주지 않습니다. `hapsu-ingest`는 Pipelines 바인딩만 씁니다.
- 스트림의 공개 HTTP 엔드포인트는 인증 없이 열리므로 기본으로 끕니다. Worker 없이 써야 하는 하네스만 `--http-ingest`를 씁니다.
- 비용이 드는 실행(PoC 1 대량 적재, PoC 2 소크, PoC 5 공격 시뮬레이션)은 예상 비용을 적고 사람 승인을 받은 뒤 시작합니다.

## 완료 정의

- `pnpm check` 통과.
- 브리프의 해당 규칙마다 대응하는 테스트가 있습니다. 결정표나 매핑표는 행 단위로 테스트합니다.
- 브리프와 다르게 구현했거나 브리프가 답하지 않는 결정을 내렸다면 PR 본문에 적습니다. 브리프가 틀렸다고 판단되면 구현을 맞추지 말고 리드에게 올립니다.
- `docs/work-plan.md`의 자기 작업 행 상태를 갱신합니다.
- 구현자와 다른 세션이 리뷰합니다.

## PoC 리포트 계약

PoC는 Day 0와 같은 형식을 따릅니다. 한 번의 명령으로 실행되고, 실패해도 리소스를 정리하며, `poc/<번호>/report.md`와 기계 판독용 `report.json`(통과 기준별 실측값, 판정 코드)을 남깁니다.
