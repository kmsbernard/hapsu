# Hapsu PoC 실행 계획 — 장시간 실행 전용 머신용

> 대상: 오래 켜 둘 수 있는 별도 머신에서 PoC만 맡아 실행하는 에이전트.
> 범위: **PoC 2(24시간 소크)**와 **PoC 3(TTL·GDPR, 당일 본 실행 + 약 4일간 후속 확인)**. PoC 1은 완료(`poc/1/report.md`, 판정 `PASS`). 구현 작업은 이 문서의 범위가 아닙니다.
> 요구사항의 원천은 [hapsu-project-brief.md](./hapsu-project-brief.md) 6.8절, 전체 진행 상황은 [work-plan.md](./work-plan.md)입니다. 작업 규칙은 레포 루트의 `AGENTS.md`를 따릅니다.

---

## 1. 이 머신이 맡는 일과 맡지 않는 일

| 맡는 일 | 맡지 않는 일 |
|---|---|
| PoC용 인스턴스 생성, 하네스 실행, 대기, 검증, 리포트 작성 | 제품 코드 수정(`apps/`, `packages/`) |
| 리포트를 브랜치로 푸시 | `main`에 직접 푸시, G1 판정 |
| 실행 중 발견한 결함을 리포트에 기록 | 결함 수정. 발견하면 기록하고 사람에게 알림 |

하네스 자체가 깨져 실행이 불가능한 경우에만 `poc/` 아래를 고칠 수 있고, 고친 내용은 리포트에 적습니다.

## 2. 머신 준비

1. **도구**: Node 24(`.nvmrc`, 최소 22.12), pnpm 10, `uv`, Docker(실행 중이어야 함), `git`, `curl`. macOS와 Linux 모두 가능합니다.
2. **레포**: `git clone` 후 `pnpm install`, `pnpm --filter hapsu build`.
3. **자격 증명**: 레포 루트에 `.env`를 만들고 권한을 소유자 전용으로 둡니다(`chmod 600 .env`). 이 파일은 gitignore 대상입니다.

   ```bash
   CF_ACCOUNT_ID="<계정 ID>"
   CF_API_TOKEN="<API 토큰>"
   ```

   토큰에 필요한 권한: R2 Storage Admin Read & Write, Basin Pipelines·Catalog·SQL, Workers Scripts Edit(Workflows·Containers 포함), Account Analytics Read. 지금까지 한 토큰으로 모두 동작했습니다. 토큰과 계정 ID는 로그, 리포트, 커밋에 남기지 않습니다.
4. **권한 점검**: `set -a; . ./.env; set +a; uv run --script poc/lib/provision/provision.py preflight`
5. **잠들지 않게**: 장시간 프로세스는 `nohup`으로 띄우고 macOS는 `caffeinate -i -w <PID>`, Linux는 `systemd-inhibit` 또는 절전 해제를 씁니다. `tmux`만으로는 절전을 막지 못합니다.
6. **모든 명령 앞에**: `set -a; . ./.env; set +a`. Cloudflare API를 Python `urllib`로 부르면 봇 차단(403, 코드 1010)에 걸리므로 `curl`이나 Node `fetch`를 씁니다.

## 3. 계정에 이미 있는 것 (건드리지 말 것)

`uv run --script poc/lib/provision/provision.py list`로 확인합니다.

| 리소스 | 용도 | 규칙 |
|---|---|---|
| `hapsu-staging-*` 인스턴스 | 개발 머신의 스테이징 | 배포·삭제·부하 금지 |
| `poc/1/STACK`에 적힌 버킷 | PoC 1의 1억 행 데이터(파이프라인 없음) | PoC 3 하네스가 쓰라고 한 경우에만 사용. `events_x6` 테이블은 `events`의 데이터 파일을 참조하므로 purge로 드롭 금지 |
| 그 밖의 `hapsu-<라벨>-<6자>` | 다른 작업의 임시 리소스 | 자기가 만든 것만 삭제 |

이 머신이 만드는 인스턴스는 `hapsu cf init --label <라벨>`이 붙이는 이름만 쓰고, 그 이름과 자격 증명은 `poc/.state/`(gitignore)에만 둡니다.

## 4. PoC 2 — 24시간 소크

**목적**: 응답한 이벤트가 하나도 유실되지 않고, 조회 반영 지연 p95가 150초 미만이며, 스키마 위반이 Worker에서 걸러지는지를 24시간 부하로 확인합니다. 하네스 설명은 `poc/2/README.md`에 있습니다.

**예상 비용**: $0.15~$1. **달력 시간**: 준비 30분, 리허설 15분, 본 실행 24시간, 검증 10분.

### 4.1 인스턴스 만들기

```bash
nvm use            # .nvmrc의 Node 24
set -a; . ./.env; set +a
export CLOUDFLARE_API_TOKEN="$CF_API_TOKEN" CLOUDFLARE_ACCOUNT_ID="$CF_ACCOUNT_ID"
mkdir -p poc/.state/p2 && umask 077
node packages/cli/dist/hapsu.js cf init --label soak --project soak --single-token --json \
  > poc/.state/soak-instance.json 2> poc/.state/soak-init.log
```

출력 JSON의 `instance`, `urls.ingest`, `credentials.write_key`가 필요합니다. 값은 화면에 출력하지 않습니다.

### 4.2 두 번째 쓰기 키와 실행 설정

소크는 정상 트래픽용 키와 폭주 주입용 키를 따로 씁니다. 두 키를 같은 프로젝트에 매핑한 JSON을 만들어 수집 Worker의 `INGEST_WRITE_KEYS` 시크릿에 넣습니다. 시크릿을 다시 넣으면 Worker의 새 배포가 만들어지므로, 같은 명령이 "배포 중 트래픽 유지" 검증의 배포 명령으로도 쓰입니다.

- `poc/.state/p2/write-keys.json`: `{"<write_key>": "soak", "<새 flood 키>": "soak"}`
- `poc/.state/p2/redeploy.sh`: `wrangler secret put INGEST_WRITE_KEYS --name <instance>-ingest < poc/.state/p2/write-keys.json`
- `poc/.state/p2/env.sh`: 아래 변수를 `export`

| 변수 | 값 |
|---|---|
| `P2_INGEST_URL` | `urls.ingest` |
| `P2_WRITE_KEY`, `P2_FLOOD_WRITE_KEY` | 두 키 |
| `P2_PROJECT_ID` | `soak` |
| `P2_BUCKET` | 인스턴스 이름 |
| `P2_NAMESPACE` | `hapsu` |
| `P2_WORKER_SCRIPT` | `<instance>-ingest` |
| `P2_SQL_TOKEN` | `$CF_API_TOKEN` |
| `P2_DEPLOY_CMD` | `sh poc/.state/p2/redeploy.sh` |
| `P2_TAIL_CMD` | `apps/ingest/node_modules/.bin/wrangler tail <instance>-ingest --format json` |

`redeploy.sh`를 한 번 실행한 뒤 두 키로 각각 이벤트 하나를 보내 200이 오는지 확인합니다.

### 4.3 리허설과 본 실행

```bash
N="node --experimental-transform-types --no-warnings"
. poc/.state/p2/env.sh
$N poc/2/soak.ts all --short > poc/.state/p2/rehearsal.log 2>&1     # 10분 + 대조
nohup $N poc/2/soak.ts all > poc/.state/p2/run.log 2>&1 &           # 24시간
```

- 리허설에서 **이벤트 유실 0, 엣지 유실 0, 지연 p95 150초 미만, 배포 중 유실 0**이면 본 실행을 시작합니다. 개발 머신의 리허설 기준값: 14,702건 유실 0, p95 80초, CPU p50 0.64ms.
- 본 실행 중 프로세스가 죽으면 `run.log` 첫머리에 적힌 `resume --run-dir ...` 명령으로 같은 실행을 이어갑니다. 원장(ledger)이 디스크에 있으므로 유실 판정은 유지됩니다.
- 6시간마다 `tail -1 poc/.state/p2/run.log`로 `acked`가 `requests`를 따라가는지만 확인합니다.

### 4.4 알려진 예외 (실패로 나와도 PoC 실패가 아님)

| 항목 | 이유 |
|---|---|
| Rate Limiting 장애 주입(`ip_rate_limit`, `byte_rate_limit`)이 "제한되지 않음" | Workers Rate Limiting은 한도의 몇 배가 들어와야 걸립니다(work-plan 8절 11번). 하네스의 기대가 틀린 것이며, 실제 지출 상한은 구현 중인 DO 할당량이 맡습니다 |
| `send_failure`가 "미실시" | 주입 방법이 검증되지 않아 이번 실행에서는 생략 |

이 둘 때문에 장애 주입 항목(C8)이 실패로 표시됩니다. 리포트에 위 이유를 적고, **판정은 C3(이벤트 유실), C5(지연), C6(스키마 위반 격리), C9(배포 중 유실), C12(중복률), C13(정상 트래픽 응답)으로 내립니다.** 엣지 유실(C4)은 별도 수치로 보고합니다(엣지는 `events`에서 재구축 가능하므로 브리프상 유실 기준이 아님).

### 4.5 마무리

1. 리포트는 `poc/2/report.md`와 `report.json`에 써집니다. 맨 위에 판정, 실제 지출, 위 예외를 적습니다.
2. 인스턴스를 지웁니다: `node packages/cli/dist/hapsu.js cf teardown --name <instance> --yes`. 이후 `provision.py list`로 자기 이름이 남지 않았는지 확인합니다.
3. 6절의 방식으로 리포트를 푸시합니다.

**PoC 2 탈락 시**: 응답한 이벤트가 하나라도 유실되면 브리프 결정 규칙상 Cloudflare 수집 자체의 실패입니다. 인스턴스를 **지우지 말고** 유실된 이벤트 ID, 해당 요청의 응답, 시각을 리포트에 남긴 뒤 사람에게 알립니다.

## 5. PoC 3 — TTL·GDPR 검증

**하네스**: `poc/3/`. 설계와 리허설 결과는 `poc/3/README.md`와 `poc/3/rehearsal/report.md`에 있습니다. PoC 1 데이터를 재사용하지 않고 전용 인스턴스(`hapsu cf init --label p4`)를 새로 만듭니다. 정확한 명령과 옵션은 `poc/3/README.md`의 최신 절차를 따릅니다.

**무엇을 확인하나** (브리프 6.8절 PoC 3 행)

- **당일 판정 항목**: 365일 초과 파티션 드롭 30초 이내, Pipelines가 스냅샷을 바꾸는 동안의 2단계 커밋(`snap_changed=True`), 400일 활동 유저(브리프 기준 365일 이상) 삭제(PostHog `user_id IS NULL` 행 포함)와 공용 기기 보호, 커밋 실패 주입 후 고아 파일 0, 재작성 GB·시간·메모리.
- **후속 확인 항목 (G1을 막지 않음)**: 커밋 약 26시간 뒤 스냅샷 만료(`1d`) 후 R2 옛 파일 객체 소멸 및 같은 시점 재조회(대상 행 부활 없음·정상 행 수 불변), S+3 이후 Pipelines가 직접 쓴 당일 파티션에 대한 삭제 재작성 경로.

**일정과 판정 방식** (S는 시작일, 예상 비용 $1 미만. 명령은 `poc/3/README.md`의 최신 절차를 따릅니다.)

| 단계 | 시점 | 내용 | 판정 |
|---|---|---|---|
| 1. 당일 본 실행 | S일 | 전용 인스턴스 생성, 과거 400일치 적재(TTL 대상 30여 일 포함) 후 같은 날 TTL·GDPR 워크플로와 커밋 실패 주입을 실행. **머신이 깨어 있어야 함** | **이 당일 실행 리포트로 G1 판정** |
| 2. 후속 확인 A | 커밋 약 26시간 뒤 | 스냅샷 만료(`1d`) 후 R2에서 옛 파일 객체가 사라졌는지, 대상 행이 되살아나지 않았고 정상 행 수가 그대로인지 같은 시점에 확인 | G1을 막지 않음 |
| 3. 후속 확인 B | S+3 이후 | 남겨 둔 인스턴스에서, 수집 Worker를 거쳐 Pipelines가 직접 쓴 당일 파티션을 대상으로 삭제를 한 번 더 돌려 재작성 경로를 확인(당일 실행에서는 48시간 닫힘 규칙 때문에 이 파티션이 미뤄짐) | G1을 막지 않음 |
| 4. 정리 | 후속 확인 A·B 완료 후(약 4일) | 인스턴스 삭제 및 `provision.py list`로 잔여 리소스 없음 확인 | — |

후속 확인 A·B는 G1을 막지 않지만, 실패하면 G1 이후라도 문제로 다시 엽니다(A 실패는 "약 3일 내 물리 삭제" 약속에, B 실패는 삭제 잡에 영향). 인스턴스는 후속 확인 A·B가 모두 끝날 때까지(약 4일) 지우지 않고 남겨 둡니다.

**주의**

- 당일 본 실행이나 후속 확인 B가 일요일에 겹치면 18:00 UTC 전에 시작하거나 주간 스케줄 완료 뒤로 맞춥니다. 인스턴스의 주간 스케줄(일요일 18:37 UTC)도 워크플로를 시작하며, 약 4일간 인스턴스를 유지하는 동안 일요일 18:37 UTC가 포함될 수 있으므로 겹치지 않게 주의합니다.
- 스냅샷 만료는 최근 5개 스냅샷을 남기므로 본 실행에서 새 스냅샷 6개가 생길 때까지 트래픽을 유지합니다.
- 리허설 기준값(작은 데이터): TTL 19.5초, GDPR 워크플로 151단계 56분·재시도 0, 준비 구간 2,496초 동안 Pipelines 커밋 37회와 `snap_changed=true` 1회 시도 성공, 대상 행 544개 중 잔존 0, 다른 유저 데이터 일치, 커밋 실패 3종 모두 Parquet 고아 0.
- 리허설에서 드러난 삭제 잡의 문제 세 가지(work-plan 9절 "알려진 문제")는 2026-11-29에 수정됐고(커밋 `807ec97`) 일회용 스택의 실제 검증은 통과했으나, 리허설 규모와 본 실행 규모에서의 시간 단축은 아직 실측되지 않았습니다. 디렉터리 표시 객체가 남는 것은 커밋 실패 항목의 WARN으로 보고합니다. 파티션당 약 17초의 단계 오버헤드와 느린 커밋 후 정리 때문에 1년치 실행이 길어지며, 커밋 단계가 30분 제한에 걸리면 정확한 소요 시간과 함께 기록합니다.

**추가로 기록할 것**: 가장 긴 워크플로 단계의 소요 시간, 컨테이너가 끝까지 유지됐는지, 콜드 스타트, 128MB급 파일에서의 피크 메모리. 정리 잡 컨테이너의 명령 전달 방식(work-plan 8절 7번)을 이 결과로 결정합니다.

**PoC 3 탈락 시**: 동시 커밋(`snap_changed=True`)만 플랫폼 제약으로 실패하면 브리프의 폴백 규칙(2-테이블 구조 또는 GDPR 연기) 대상이므로, 정확한 오류 응답을 리포트에 남기고 사람에게 알립니다.

## 6. 결과 보고

- 브랜치 `poc/results-<YYYYMMDD>`를 만들어 `poc/2/report.*`, `poc/3/report.*`와 하네스 수정분만 커밋하고 그 브랜치를 푸시합니다. `main`에는 푸시하지 않습니다.
- 커밋 전에 변경분에 계정 ID, 토큰, 쓰기 키, 인스턴스의 자격 증명이 없는지 확인합니다(`git diff --cached | grep`으로 `.env`와 `poc/.state/`의 값을 대조).
- 리포트 형식은 `AGENTS.md`의 PoC 리포트 계약을 따릅니다. `report.json`에 통과 기준별 실측값·기준·판정과 전체 판정 코드, `report.md`는 한국어로 판정을 맨 위에.
- 판정을 부드럽게 쓰지 않습니다. 기준 미달은 숫자와 함께 그대로 적습니다.

## 7. 멈추고 사람에게 알릴 때

- 예상 비용을 넘길 것으로 보일 때(PoC 2 $5, PoC 3 $10 초과)
- 자기가 만들지 않은 리소스를 지우거나 고쳐야 진행할 수 있을 때
- 응답한 이벤트의 유실, 삭제 후 행 부활, 테이블이 없는 파일을 참조하는 상태 등 데이터 정확성 문제를 발견했을 때
- 토큰 권한이 부족할 때(필요한 권한 이름을 적어서)
- 하네스가 문서와 다르게 동작해 결과를 믿을 수 없을 때

## 8. 끝났을 때 계정에 남아 있어야 하는 것

이 머신이 만든 인스턴스와 임시 스택은 모두 삭제하고, 3절의 기존 리소스는 그대로 둡니다. 마지막에 `provision.py list`의 출력에서 자기 라벨이 없는 것을 확인해 리포트에 적습니다.
