# I8 iOS 오류 재시도 실측 완료

필수 오류 시나리오 **7/7개를 완료**했습니다. 기존 iOS 기본 시나리오 5개와 합쳐 I8의 iOS 범위는 **12/12개**입니다. 이 판정은 측정 완료를 뜻하며, SDK가 모든 오류에서 이벤트를 보존한다는 뜻은 아닙니다. G2의 오류 응답 정책 동결은 별도 사람 판단입니다.

- 기기: iPhone 17 시뮬레이터, iOS 27.2, Xcode 27.2.
- SDK: Segment RN `2.24.2`, PostHog RN `4.87.3` (`@posthog/core 1.69.2`), React Native `0.88.1`, Expo 패키지 `58.1.0`.
- 유효 측정: 2026-11-29 **14:51:16–15:57:15 UTC** (한국 시각 11월 29일 23:51–11월 30일 00:57), **123개 HTTP 요청**. 설정 조회와 수명주기 이벤트도 포함한 요청 수입니다.
- 환경: 실제 네이티브 SDK → 로컬 녹화기 → 로컬 `hapsu-ingest` / capture Worker. 가짜 키만 사용했으며 Cloudflare 리소스를 생성하지 않았습니다.
- SDK flush·재시도 설정은 기존 샘플 앱 그대로이며, 체크리스트 순서대로 같은 앱 데이터에서 실행했습니다. 각 시나리오 중간에 앱 프로세스를 완전히 종료하고 다시 실행했습니다.

## 측정 결과

아래 횟수는 **probe가 포함된 실패 업로드 요청 수**이며, 전달 수는 원래 probe 중 복구 후 로컬 Worker에 도착한 고유 이벤트 수입니다. 모든 전달에서 중복 요청·중복 출력 행은 **0건**이었습니다.

| 시나리오 | Segment 실패 요청 | Segment 전달 | PostHog 실패 요청 | PostHog 전달 |
|---|---:|---:|---:|---:|
| 400 | 1 | 0/3 | 1 | 0/3 |
| 401 | 1 | 0/3 | 1 | 0/3 |
| 413 | 1 | 0/8 | 8 | 6/8 |
| 429 + `Retry-After: 10` | 15 | 3/3 | 8 (서로 다른 두 배치) | 0/3 |
| 429 (헤더 없음) | 8 | 3/3 | 4 | 0/3 |
| 503 | 12 | 3/3 | 4 | 0/3 |
| 연결 끊김 | 12 | 3/3 | 8 (재시작 전후 각 4회) | 3/3 |

- **400·401:** 두 SDK 모두 최초 배치 전송 후 폐기했습니다. 기존 probe는 재시작·복구 및 이후 시나리오에서도 다시 나타나지 않았습니다. iOS의 선택 항목 `segment-401-long`은 실행하지 않았으며, Android의 608초 장기 401 관찰을 iOS 실측으로 취급하지 않습니다.
- **413:** Segment는 8개를 한 번에 폐기했습니다. PostHog는 재시작 전후 모두 `8 → 4 → 2 → 1`로 분할했습니다. 두 번째 8개 배치에는 원래 probe 7개와 새 앱 실행 이벤트 1개가 들어 있습니다. 복구 후 원래 probe 6개가 각 1회 도착했고 2개는 도착하지 않았습니다.
- **429:** Segment는 헤더가 없으면 약 **60초**, `Retry-After: 10`이면 약 **30초** 간격으로 재시도했습니다. 두 경우 모두 재시작 후 probe를 보존하고 복구 후 전달했습니다. 헤더 없는 429의 첫 복구 전달은 약 33.55초 뒤였습니다.
- **PostHog의 429·503:** 같은 이벤트당 최초 요청 + 재시도 3회, 약 **3초** 간격 후 폐기했습니다. `Retry-After: 10`도 이 간격을 늘리지 않았습니다.
- **연결 끊김:** 두 SDK 모두 기존 probe를 재시작 후 다시 전송했고, 복구 후 모두 전달했습니다. PostHog가 HTTP 429·503을 처리할 때와 다릅니다.

### 자동 보고서의 집계 주의점

[PostHog 보고서](./posthog-react-native-4.87.3-ios.md)의 `429+Retry-After` 행은 `MISMATCH` 및 `Survived restart: yes`로 표시됩니다. 이 표는 시나리오 전체 요청을 집계합니다. 앞선 413에서 줄어든 배치 크기가 남아 있어 첫 probe 하나만 4회 전송됐고, 나머지 두 probe는 재시작 전에 생성됐지만 아직 전송되지 않은 채 큐에 보존됐습니다. 이 두 probe는 재시작 후 처음 업로드되어 함께 4회 시도한 뒤 폐기됐습니다. **어느 probe도 8회 시도한 것이 아니며, 최초 실패한 probe가 재시작 후 살아남은 것도 아닙니다.**

[이벤트별 검증 JSON](./verification.json)은 실제 이벤트 ID별 실패 시각·요청 번호·재시작 전후 관측 여부·전달 행 수를 제공합니다. `seen_before_restart`와 `resent_across_restart`로 이 차이를 확인할 수 있습니다. 자동 표의 재시작 경계를 가로지르는 긴 간격은 전면 관찰·앱 재실행 시간이 섞인 값이므로 SDK 백오프 시간으로 해석하지 않습니다. 네트워크 오류의 `not_in_table`은 `responses.ts`에 해당 행이 없다는 뜻입니다.

## 근거와 범위

- [Segment 자동 보고서](./segment-analytics-react-native-2.24.2-ios.md) · [JSON](./segment-analytics-react-native-2.24.2-ios.json)
- [PostHog 자동 보고서](./posthog-react-native-4.87.3-ios.md) · [JSON](./posthog-react-native-4.87.3-ios.json)
- [검증 결과](./verification.json): 7개 모두 `VALID_MEASUREMENT`, probe 수 일치, 오류/헤더 일치, upstream 오류 없음, 시나리오 간 probe 유출 없음. 전면 대기는 **305.36–305.63초**, 재시작 후 대기는 **125.14–125.83초**, 마지막 대기는 **93.56–93.59초**였습니다.
- 이전 기본 5개 시나리오: [Segment](../segment-analytics-react-native-2.24.2-ios.md), [PostHog](../posthog-react-native-4.87.3-ios.md). 원본 보관 위치를 찾지 못해 해당 보고서와 기존 iOS 요청 픽스처 43개를 그대로 보존했습니다. 이번 보고서의 `Missing scenarios`는 **이번 오류 전용 세션**에 없는 기본 시나리오를 가리킵니다.

오류 시나리오는 기존 후처리기의 설계상 요청 재생 픽스처를 생성하지 않습니다. 따라서 Android+iOS 기존 **84개 CI 픽스처는 변경하지 않았고**, 이번에는 재시도 원본과 보고서를 추가했습니다. 정상 전달은 로컬 capture Worker의 출력까지 확인한 값이며, Cloudflare 적재·실제 Geo·청구 비용 검증은 P6의 별도 범위입니다. 장기 429의 100회/12시간 한도도 이번 관찰로 실측하지 않았습니다.

## 원본 보존과 재현

원본 세션은 gitignore 대상인 `poc/5/rn-recorder/sessions/ios-I8-20261129-retry/`에 있습니다. [원본 압축 파일](../../sessions/ios-I8-20261129-retry.tar.gz)은 준비 요청, 중단된 실행, 완료 실행, 실행 로그 및 재현 스크립트를 포함합니다.

압축 파일은 **로컬 보관본**이며 새 clone에는 포함되지 않습니다. 워크트리 삭제와 독립적으로 유지하도록 `~/.local/share/hapsu/recordings/ios-I8-20261129-retry.tar.gz`에도 복사하고 아래 해시 일치를 확인했습니다. 재현하려면 이 보관본을 `poc/5/rn-recorder/sessions/`에 풀어야 합니다. 외부 저장소로 업로드한 백업은 아닙니다.

SHA-256: `f4de671554f6b1cfe72890a8b4131bd1eb77cacbbf9c46a3d43e091dc2f4df3e`

첫 `01-err-400`은 `expo run:ios`의 macOS 창 제어 단계 오류로 Metro가 종료되어 재실행 시 번들을 읽지 못했습니다. 이를 미완료로 표시하고 보존했습니다. Metro를 `npx expo start --localhost`로 독립 실행하고 재시작을 확인한 뒤, `02-err-400`부터 전체를 다시 시작했습니다. SDK 코드·설정은 변경하지 않았습니다.

후처리 입력 `ios-I8-20261129-retry-completed/`에는 완료된 `02`–`08` 실행과 준비 요청만 복사했으며, 각 원본 파일의 SHA-256은 검증 JSON에 있습니다. 기본 후처리기는 미완료 폴더도 읽으므로 아래처럼 완료본을 선택합니다. Node 24에서 저장소 루트 기준으로 실행하며, 출력 경로는 아직 존재하지 않는 경로여야 합니다.

```bash
node poc/5/rn-recorder/sessions/ios-I8-20261129-retry/reproduction/select.mjs poc/5/rn-recorder/sessions/ios-I8-20261129-retry poc/5/rn-recorder/sessions/ios-I8-replay
node poc/5/rn-recorder/sessions/ios-I8-20261129-retry/reproduction/audit.mjs poc/5/rn-recorder/sessions/ios-I8-replay /tmp/hapsu-i8-verification.json
node --experimental-strip-types poc/5/rn-recorder/postprocess/postprocess.ts poc/5/rn-recorder/sessions/ios-I8-replay --results-out /tmp/hapsu-i8-replay-results --fixtures-out /tmp/hapsu-i8-replay-fixtures
```

실행 중단 사유와 측정 세션을 분리했으며, 측정 시작은 이 대화에서 사용자가 지시했습니다. G1/G2 승인 상태나 서버 오류 응답 정책은 변경하지 않았습니다.

## 검증

- `pnpm check`: lint·typecheck 통과, 60개 테스트 파일 / **2,192개 테스트 통과**. 기존 RN 요청 재생 테스트 포함.
- 녹화기 self-test: **54 passed, 0 failed**. 녹화기와 앱의 TypeScript 검사 통과.
- 보존 원본에서 완료본 선택 → audit → 기존 후처리를 다시 실행해 두 SDK JSON/Markdown과 이벤트별 검증 결과가 동일하게 재생성됨을 확인했습니다(Markdown 끝의 추가 빈 줄은 커밋 시 제거). 완료 실행의 원본 파일 **21개 SHA-256**도 일치했습니다.
- Claude Sonnet 독립 읽기 전용 리뷰에서 critical/high 지적은 없었습니다. 원본 보관, 주석의 실측 범위, 미전송 큐의 재시작 보존 설명을 보완했습니다. [리뷰 및 대응 기록](./review.md).
- audit의 전면 유지 판정은 별도 OS 감시가 아니라 실행 절차에 근거합니다. 재시작은 runner의 `simctl terminate`/`launch`와 새 앱 실행 이벤트로 확인했습니다. 헤더 없는 429의 `Retry-After` 부재 및 중단된 `01`의 probe가 완료 실행에 유입되지 않은 점은 독립 리뷰에서 원본으로 추가 확인했습니다.
- 녹화기·Metro·자동 조작 프로세스 및 화면 잠금 방지 작업을 종료했고 Orca 시뮬레이터 제어 연결도 해제했습니다.
