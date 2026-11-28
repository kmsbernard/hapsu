# Hapsu Cloudflare Lean Basin — Day 0 스모크 검증 (무인 에이전트 실행용)

[hapsu-project-brief-cloudflare.md](../hapsu-project-brief-cloudflare.md) (초안 v4.4) 6.8절의 **Day 0 스모크 9항목**을 **사람 개입 없이** 에이전트가 1회 명령으로 Preflight → 프로비저닝 → 9항목 검증 → R2 버킷 비우기·완전 정리 → 기계 판독 판정(`smoke-report.json`)까지 수행하도록 구성한 스위트입니다.

---

## 무인 실행 방법 (1-Command)

환경 변수로 토큰만 주입하면 `.env` 파일 생성, 계정 ID 입력, 스트림 URL 복사, 대시보드 클릭, 버킷 비우기 모두 필요 없습니다.

```bash
export CF_API_TOKEN="<R2 Storage Admin Read & Write + Basin Pipelines/Catalog/SQL 권한 토큰>"
# 계정이 여러 개면 CF_ACCOUNT_ID도 함께 export (1개뿐이면 자동 탐지)
# export CF_ACCOUNT_ID="<account-id>"

./day0-smoke/run_day0.sh
```

- **자동 수행 순서**:
  1. **Preflight**: 계정 ID 자동 탐지 + 토큰/R2/Pipelines 권한 사전 검증 (누락 권한 있으면 리소스 생성 전 2초 내 즉시 실패, exit `2`)
  2. **Setup**: 완전 비대화형(`CI=true`, `stdin=/dev/null`)으로 R2 버킷 · Basin Catalog · Pipelines 2세트(`events` 27컬럼, `identity_edges` 9컬럼) 생성 + REST API로 스트림 HTTP URL 자동 획득
  3. **Checks 1~9**: 모든 항목 자동 검증 (수동 대시보드 단계 없음 — Check 4 GraphQL 인트로스펙션, Check 5 Alerting v3 API 자동 조회, Check 7 실제 R2 대용량 파일 적재 후 60초 커밋 창 교차 2단계 커밋 + 컴팩션 일시 OFF/ON)
  4. **Guaranteed Teardown (`finally`)**: 중간에 실패해도 파이프라인·싱크·스트림 삭제 + `hapsu-day0-smoke*` 버킷 안전 가드 하에 Iceberg 테이블 드롭 · 잔여 R2 객체 전량 삭제 · 버킷 삭제까지 자동 완료
  5. **Verdict 출력**: `smoke-report.md` · `smoke-report.json` 저장 + stdout 마지막 줄에 기계 판독 JSON 요약 출력

---

## 에이전트용 종료 코드 & 판정(`verdict.code`) 계약

| Exit Code | `verdict.code` | 의미 및 에이전트 후속 조치 |
|---|---|---|
| `0` | `GO_POC1` | Day 0 통과 → 운영 스트림 스키마 동결 및 PoC 1 착수 |
| `1` | `CONDITIONAL_FALLBACK_2TABLE` | Check 7만 실패 → GDPR 필수 시 v3 2-테이블 구조 전환, 아니면 순수 Lean Basin 진행 |
| `1` | `BLOCKED_NO_PARTITION` | Check 1 실패(일 단위 파티션 없음) → 원본 VPS안(`olup/porcupine` 평가 선행) 회귀 |
| `1` | `NEEDS_INVESTIGATION` | 기타 항목 실패 → `smoke-report.json`의 `failed_checks` 원인 수정 |
| `2` | `PREFLIGHT_FAILED` | 토큰 또는 권한 누락 → `preflight.missing_permissions` 확인 |

---

## 부분 실행 옵션

```bash
# 권한 사전 점검만 (리소스 생성 없음)
uv run --script day0-smoke/run_smoke.py --preflight --json-summary

# 빠른 드라이런 (Check 7을 16MB로 단축; 최종 게이트는 기본 256MB 실행 권장)
./day0-smoke/run_day0.sh --c1-target-mb 16

# 리소스 남겨두고 특정 항목만 반복 디버깅
./day0-smoke/setup.sh
uv run --script day0-smoke/run_smoke.py --only 1,2,3,6,9 --json-summary
./day0-smoke/teardown.sh --delete-bucket
```
