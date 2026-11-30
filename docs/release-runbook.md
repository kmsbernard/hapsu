# M3 v0 릴리스 러너북 (초안)

> **상태:** 사전 릴리스 초안 (G1/G2 진행 중 선행 작성). 실제 발행은 **G2(스트림 스키마·오류 응답 정책 동결) 완료 및 M3 사람 승인** 이후에 수행합니다.
> **워크플로:** [`.github/workflows/release.yml`](../.github/workflows/release.yml) · **기준 계획:** [work-plan.md](./work-plan.md)

이 문서는 Hapsu v0의 두 릴리스 산출물(**`hapsu-cleanup` 컨테이너 이미지**와 **npm `hapsu` CLI 패키지**)을 검증·발행하고, 새 Cloudflare 계정에서 최종 점검하는 절차를 정의합니다.

---

## 빠른 실행 요약 (TL;DR)

- **드라이런만 확인 (발행 안 함):**
  ```bash
  gh workflow run release.yml
  ```
- **최초 1회만 준비 (세부 절차는 2절):**
  1. GitHub 저장소 **Public** 전환 (`npm --provenance` 필수 조건)
  2. Docker Hub 공개 리포지토리(`hapsu/hapsu-cleanup`) 생성 · 불변 태그 설정 · PAT 발급
  3. GitHub `release` Environment 생성 (승인자, `v*.*.*` 태그 제한, `vars.DOCKERHUB_USERNAME`, `secrets.DOCKERHUB_TOKEN`)
  4. 로컬에서 첫 RC 1회 부트스트랩 발행 → npmjs.com **Trusted Publisher(OIDC)** 연결 (`release.yml` / `release` 환경)
- **매 릴리스 실행 (세부 절차는 5절):**
  1. `packages/cli/package.json`의 `version`을 올리고(최초 1회는 `private: true` 제거 및 `repository` 추가) `main`에 병합 *(이미지 태그는 이 버전을 자동 추적하므로 `pyproject.toml`은 건드리지 않음)*
  2. 태그 푸시:
     ```bash
     git checkout main && git pull --ff-only
     git tag -a v0.1.0 -m "Release v0.1.0"   # RC는 v0.1.0-rc.1 (npm `next`로만 발행)
     git push origin v0.1.0
     ```
  3. GitHub Actions에서 `prepare` → `ci` → `image` · `package` 통과 후 **`release` Environment 승인 1회 클릭** → Docker Hub 푸시 · 익명 공개 검증 · npm OIDC 발행 · GitHub Release 생성 자동 완료

---

## 1. 릴리스 파이프라인과 핵심 설계 결정

```text
push tag (v*.*.*)  ──► publish 모드
workflow_dispatch  ──► 항상 dry-run 리허설 (발행 안 함)
   │
   ▼
[prepare] ─── 레포 공개 여부·private·repository·버전·main 조상 검증
   │
   ▼
[ci] ──────── .github/workflows/ci.yml 재사용 (workflow_call)
   │
   ├──► [image]    linux/amd64 로컬 빌드 · uid=10001 · CLI/PyIceberg 스모크
   └──► [package]  pnpm pack → package-manifest.json에서 cleanupImage 읽기 → 레포 밖 clean 설치 검증
           │ (태그 푸시 && GitHub Environment `release` 사람 승인 1회)
           ▼
[publish] ─── Docker Hub linux/amd64 푸시 → docker logout 후 익명 공개 검증
              → 검증 완료된 동일 .tgz를 npm OIDC Trusted Publishing(--provenance)으로 발행
   │
   ▼
[github-release] ─── GitHub Release 생성 (--generate-notes + 설치/업그레이드 명령 + digest)
```

### 핵심 설계 결정

| 결정 | 근거 |
|---|---|
| **GHCR 대신 Docker Hub(`docker.io`)** | Cloudflare Containers는 외부 레지스트리 중 **Docker Hub(`docker.io`)**, Amazon ECR, GAR만 네이티브 풀을 지원하며 `ghcr.io` 직접 풀은 지원하지 않습니다(`wrangler` `ExternalRegistryKind` 확인). |
| **단일 원천 원칙** | 버전은 `packages/cli/package.json`, 이미지 이름은 `packages/cli/build.mjs` 한 곳에서만 정합니다. 워크플로는 `pnpm pack` 결과의 `dist/package-manifest.json`에서 `cleanupImage`를 읽어 그대로 푸시하므로 이름 불일치나 정규식 중복이 없습니다. `apps/cleanup/container/pyproject.toml`은 이미지 태그가 곧 버전이므로 별도 동기화하지 않습니다(`uv.lock` 불일치 방지). |
| **Docker Buildx `provenance: false`, `sbom: false`** | 단일 `linux/amd64` 매니페스트를 유지해 OCI Image Index 래퍼로 인한 런타임 호환성 문제를 피합니다. |
| **익명 공개 검증(`docker logout` 후 `imagetools inspect`)** | 로그인 세션에서 검사하면 Docker Hub 저장소가 실수로 비공개(private)여도 통과해 사용자의 `cf init`이 깨집니다. 로그아웃 후 익명으로 공개 풀 가능 여부를 확인한 뒤 npm을 발행합니다. |
| **단일 `publish` 잡 + 승인 1회 + 액션 SHA 고정** | Docker 푸시와 npm 발행을 하나의 `environment: release` 잡으로 묶어 사람 승인이 1회만 걸리고, v1에서 digest 고정(`@sha256:`)으로 전환할 때도 스텝 순서만 바꾸면 됩니다. `id-token: write` 권한 보호를 위해 워크플로의 모든 액션은 커밋 SHA로 고정했습니다. |
| **`pnpm pack` → `npm publish <tgz> --provenance`** | 검증한 `.tgz`를 바이트 단위로 동일하게 발행하며, `actions/setup-node`의 `registry-url`을 생략해 `.npmrc`의 빈 `_authToken=`이 OIDC Trusted Publishing을 가로막는 문제를 방지합니다. `NPM_TOKEN` 폴백 분기는 두지 않고 OIDC 전용으로 운영합니다. |
| **발행 경로 단일화** | 태그 푸시(`v*.*.*`)만 발행하고 `workflow_dispatch`는 항상 `dry-run`입니다. |

---

## 2. 최초 1회 사전 설정 (사람 작업, M3 전 완료)

### 2.1 GitHub 저장소 공개 전환 (필수)
- 현재 저장소가 **Private** 상태라면 npm `--provenance`가 거부됩니다. M3 첫 발행 전에 저장소를 **Public**으로 전환합니다(`prepare` 잡이 비공개 상태를 자동 차단합니다).

### 2.2 Docker Hub 준비
1. Docker Hub에서 배포용 네임스페이스(기본: `hapsu`)와 **공개(public)** 리포지토리 `hapsu-cleanup`을 생성합니다.
2. **불변 태그(Immutable Tags) 설정 권장**: npm 패키지가 `:<version>` 태그를 참조하므로, Docker Hub 저장소 설정에서 버전 태그 덮어쓰기를 방지하도록 불변 태그(또는 팀 규칙)를 활성화합니다.
3. 네임스페이스가 `hapsu`가 아니라면 `packages/cli/build.mjs`(및 `packages/cli/test/package-source.test.ts`)의 기본값 `docker.io/<namespace>/hapsu-cleanup`을 먼저 맞춥니다.
4. Docker Hub에서 `hapsu-cleanup` 쓰기 권한만 가진 Access Token(PAT)을 발급하고 GitHub **`release` Environment**에 등록합니다:
   - **Environment Variable (`vars`):** `DOCKERHUB_USERNAME` *(시크릿에 넣으면 네임스페이스와 같을 때 job output이 마스킹되므로 반드시 `vars`에 둡니다)*
   - **Environment Secret (`secrets`):** `DOCKERHUB_TOKEN`

### 2.3 GitHub `release` Environment 및 태그 보호
1. **Settings > Environments > New environment**에서 `release`를 생성합니다.
2. **Required reviewers**에 릴리스 승인자(사람)를 등록합니다.
3. **Deployment branches and tags**에서 `Selected branches and tags` → 태그 패턴 `v*.*.*`만 허용합니다.
4. **Settings > Rules > Rulesets**에서 `v*.*.*` 태그 생성·삭제를 관리자/릴리스 담당자로 제한합니다.

### 2.4 npm `hapsu` 부트스트랩 및 Trusted Publisher(OIDC) 연결
> npm Trusted Publishers(OIDC)는 패키지가 npmjs.com에 **최소 1회 등록된 뒤**부터 설정할 수 있습니다.

1. **최초 1회 로컬 부트스트랩 발행** (예: `0.1.0-rc.0`, `--tag next`):
   ```bash
   # packages/cli/package.json의 private 제거, version/repository 설정 후
   pnpm --filter hapsu pack --pack-destination /tmp/hapsu-bootstrap
   npm login
   npm publish /tmp/hapsu-bootstrap/hapsu-0.1.0-rc.0.tgz --access public --tag next
   ```
   *(또는 최소 스텁/첫 RC를 로컬에서 1회 발행합니다. CI에 장기 `NPM_TOKEN`을 넣지 않습니다.)*
2. **Trusted Publisher 설정** (npmjs.com > `hapsu` > Settings > Trusted Publishers > GitHub Actions):
   - **Organization / User:** GitHub 소유자 (예: `kmsbernard` 또는 이전 시 `hapsu-dev`)
   - **Repository:** `hapsu`
   - **Workflow filename:** `release.yml`
   - **Environment name:** `release`
3. 이후 모든 RC·정식 릴리스는 장기 토큰 없이 GitHub Actions OIDC + Sigstore provenance로만 발행됩니다.

---

## 3. G2 → M3 릴리스 전 준비 체크리스트

- [ ] **G1 · G2 게이트 사람 승인 완료** (`docs/work-plan.md` 2절)
- [ ] **GitHub 저장소 Public 전환** (npm `--provenance` 전제)
- [ ] **D3 완료**: `examples/terraform-edge/` 경계 하드닝 TF 예시 + PR CI `terraform validate`
- [ ] **D5 완료**: `docs/guides/` 및 `README.md`의 `TODO(G1)` / `TODO(G2)` 해소
- [ ] **Cloudflare Terraform Provider 변경 이력 확인** (`docs/work-plan.md` 8절 #14)
- [ ] **운영 리소스 명명 정책 반영**: `packages/cli/src/cf/naming.ts`의 사전 G2 제한을 확정 정책에 맞게 갱신
- [ ] **`packages/cli/package.json` 발행 메타데이터 갱신**:
  - `"private": true` 제거
  - `"version"`을 릴리스 버전(예: `"0.1.0-rc.1"` 또는 `"0.1.0"`)으로 갱신
  - `"repository"` (`{ "type": "git", "url": "git+https://github.com/<owner>/hapsu.git", "directory": "packages/cli" }`), `"homepage"`, `"bugs"`, `"keywords"` 추가
  - `packages/cli/README.md` 및 `LICENSE` 포함 여부 확정 (`files` 필드 확인)
- [ ] **Docker Hub 네임스페이스 확정**: `packages/cli/build.mjs` 기본값과 일치 확인
- [ ] **`pnpm check` + 전체 Python 테스트 통과**

---

## 4. 사전 리허설 (`dry-run`, G2 전에도 실행 가능)

토큰이나 발행 없이 `prepare` → `ci` → `image` · `package` 파이프라인 전체를 점검합니다.

```bash
gh workflow run release.yml
gh run list --workflow release.yml --limit 5
```

확인 항목:
1. `prepare` Job Summary에 미충족 사전 조건(비공개 레포, `private: true`, `0.0.0`, `repository.url` 누락)이 정확히 표시되는지
2. `ci` 재사용 워크플로가 `main` 푸시 CI를 취소하지 않고 독립 통과하는지
3. `image`가 `linux/amd64`, `uid=10001`, CLI 도움말, `pyiceberg` 임포트를 통과하는지
4. `package`가 `dist/package-manifest.json`의 `cleanupImage`·버전을 검증하고 레포 밖 `npm install` 후 `hapsu --version`·`cf --help`를 통과하는지
5. 업로드된 `hapsu-npm-tarball` 아티팩트에 불필요한 파일이 없는지

---

## 5. 정식 릴리스 실행 절차 (M3)

1. **버전 범프 PR 병합**: 3절 체크리스트를 반영한 PR을 리뷰·병합해 `main`을 릴리스 커밋으로 맞춥니다.
2. **프리릴리스 RC 먼저 발행·검증 (권장)**:
   ```bash
   git checkout main && git pull --ff-only
   git tag -a v0.1.0-rc.1 -m "Release v0.1.0-rc.1"
   git push origin v0.1.0-rc.1
   ```
   - `prepare`·`ci`·`image`·`package`가 모두 통과하면 `release` Environment에서 **1회 승인**합니다.
   - RC는 npm dist-tag `next`, Docker Hub `:<version>`으로만 발행되며 `latest`를 건드리지 않습니다.
3. **새 Cloudflare 계정 최종 점검 (M3 종료 조건, `docs/work-plan.md` 2절)**:
   로컬 Docker가 없는 환경(또는 레포 밖 디렉터리)에서 발행된 패키지로 전체 흐름을 통과시킵니다:
   - `npx hapsu@0.1.0-rc.1 cf init` (로컬 Docker 없이 Docker Hub 공개 이미지 풀 확인)
   - SDK 4종 수집(RN/Web/Python Segment·PostHog) → 가시성 확인
   - 원격 MCP 도구 6종 조회 확인
   - `npx hapsu@0.1.0-rc.1 cf upgrade --name <instance> --source package`
   - `npx hapsu@0.1.0-rc.1 cf teardown --name <instance>` (잔여 리소스 0 확인)
4. **정식 `v0.1.0` 태그 발행**:
   - `packages/cli/package.json` 버전을 `0.1.0`으로 올려 `main`에 병합 → `v0.1.0` 태그 푸시 → `release` Environment 1회 승인 → Docker Hub(`0.1.0`), npm(`latest`), GitHub Release 생성 확인.

---

## 6. 부분 실패·롤백·핫픽스 대응

- **Docker 푸시 또는 익명 공개 검증 실패**: npm 발행은 실행되지 않습니다. 원인 수정 후(저장소가 비공개였다면 공개 전환 후 재실행, 코드 수정이 필요하면 다음 패치/RC 버전으로 태그) 진행합니다.
- **Docker 푸시 성공 후 `npm publish` 실패**: Docker 불변 태그를 유지한 채 원인만 고치고, 같은 버전이 npm에 아직 없다면 다음 패치/RC 버전을 올리거나(권장) OIDC 설정 수정 후 수동 재실행 시 이미 푸시된 태그 덮어쓰기 정책을 확인합니다.
- **발행 후 치명적 결함 발견**:
  - npm은 unpublish 대신 `npm deprecate hapsu@<ver> "<이유 및 대체 버전>"`을 사용합니다.
  - 수정 후 패치 버전(`v0.1.1`)을 발행합니다. 기존 버전 Docker 태그는 덮어쓰지 않습니다.
  - 운영자가 즉시 우회해야 할 때는 `HAPSU_CLEANUP_IMAGE=docker.io/<ns>/hapsu-cleanup:<good-ver>`로 컨테이너 이미지를 지정할 수 있습니다.

---

## 7. M3 직전 / v1 확장 메모

- **발행 전 E2E 연동 (M3 직전 검토):** `e2e/src/run.ts`에 CLI 경로 인자를 추가하고 `nightly-e2e.yml`에 `workflow_call`을 붙이면, 발행 **전** 검증 단계에서 `hapsu-npm-tarball`로 전체 스테이징 E2E를 재사용할 수 있습니다.
- **이미지 digest 고정 (v1):** `packages/cli/src/cf/source.ts`는 이미 `@sha256:`을 허용하므로, v1에서 필요 시 `publish` 잡 안에서 이미지 푸시 → digest 획득 → `HAPSU_CLEANUP_IMAGE=<repo>@<digest>`로 `pnpm pack` → `npm publish` 순으로 바꾸면 됩니다.
- **멀티 패키지 / 변경 이력 자동화 (v1):** `package` → artifact → `npm publish <tgz>` 구조는 matrix로 그대로 확장 가능하며, 태그 기반 트리거는 release-please / changesets와도 호환됩니다(단 `GITHUB_TOKEN`이 만든 태그는 워크플로를 트리거하지 않으므로 별도 App 토큰 필요).
