# React Native SDK 녹화 체크리스트 (작업 I8)

이 문서만 보고 녹화를 끝낼 수 있게 썼습니다. 브리프를 읽지 않아도 됩니다.

**무엇을 하나요?** 실제 React Native SDK 두 개(`@segment/analytics-react-native` 2.24.2, `posthog-react-native` 4.87.3)가 들어 있는 작은 앱을 에뮬레이터·시뮬레이터에서 실행하고, 화면의 버튼을 순서대로 누릅니다. 맥에서 돌아가는 **녹화기**가 앱이 보내는 요청을 모두 파일로 남기고, 정해진 순간에는 일부러 오류(400·401·413·429·503)를 답해 SDK가 어떻게 재시도하는지 기록합니다. 끝나면 스크립트 하나로 저장소 형식의 픽스처와 결과표가 만들어집니다.

**Cloudflare 계정, 실제 키는 필요 없습니다.** 앱에는 가짜 키만 들어 있고, 녹화기는 혹시 다른 키가 오더라도 가짜 키로 바꿔서 저장합니다.

## 0. 시간 계획

| 묶음 | Android 에뮬레이터 | iOS 시뮬레이터 |
|---|---|---|
| 준비(설치, 첫 빌드) | 30~40분 | 30~40분 (CocoaPods 포함) |
| 기본 페이로드·식별·수명주기 5개 | 약 25분 | 약 25분 |
| 오류 재시도 7개 (각 11분) | 약 80분 | 약 80분 |
| Segment 401 지속 관찰 1개 | 약 25분 | 선택 (하면 25분) |
| 후처리와 보내기 | 10분 | 10분 |
| **합계** | **약 2시간 50분** | **약 2시간 30분** |

한 플랫폼씩 차례로 하세요. 두 기기를 동시에 녹화기에 붙이지 않습니다(어느 기기의 요청인지 섞일 수 있음).

## 1. 준비물과 버전

| 항목 | 버전 | 확인 명령 |
|---|---|---|
| macOS | iOS 녹화에 필수. Android만 하면 Linux도 됨 | |
| Node.js | 22.12 이상 (저장소 `.nvmrc` 24) | `node -v` |
| pnpm | 10 | `pnpm -v` |
| JDK | 17 | `java -version` |
| Android Studio | Android SDK Platform 37(`compileSdk 37`, Build-Tools `37.0.0`, `targetSdk 36`), Emulator, 시스템 이미지 **API 35 또는 36 (Google APIs, arm64 또는 x86_64)** | Android Studio → Device Manager |
| Xcode | 16.1 이상 (27.2에서 Expo SDK 58 시뮬레이터 빌드 확인), iOS 시뮬레이터 런타임 | `xcodebuild -version` |
| CocoaPods | 1.15 이상 | `pod --version` |
| 환경 변수 | `ANDROID_HOME=$HOME/Library/Android/sdk`, `PATH`에 `$ANDROID_HOME/platform-tools` | `adb version` |

샘플 앱은 **Expo SDK 58 (React Native 0.88.1) 개발 빌드**입니다. Expo Go 앱으로는 실행되지 않습니다(Segment SDK가 자체 네이티브 모듈을 쓰기 때문). 아래 명령이 네이티브 프로젝트를 만들고 빌드합니다.

## 2. 한 번만 하는 설정 (약 10분 + 첫 빌드)

저장소 루트에서:

```bash
pnpm install                                   # 녹화기가 쓰는 로컬 hapsu-ingest Worker
cd poc/5/rn-recorder/app && npm ci && cd -     # 샘플 앱 (버전 고정 lockfile)
node --experimental-strip-types poc/5/rn-recorder/selftest/selftest.ts
```

마지막 줄이 `selftest: NN passed, 0 failed`이면 녹화기와 후처리가 정상입니다. 실패가 있으면 멈추고 출력 전체를 보내 주세요.

## 3. 녹화기 켜기 (플랫폼마다 새 세션)

터미널 1을 열어 둡니다. 세션 이름에 플랫폼을 넣으세요.

```bash
node --experimental-strip-types poc/5/rn-recorder/recorder/recorder.ts --session android-$(date +%Y%m%d)
```

시작 메시지에 기기별 주소가 나옵니다.

| 기기 | 앱이 쓰는 녹화기 주소 | 추가 설정 |
|---|---|---|
| Android 에뮬레이터 | `http://10.0.2.2:8787` (자동) | 없음 |
| iOS 시뮬레이터 | `http://127.0.0.1:8787` (자동) | 없음 |
| Android 실기기 (USB) | `http://localhost:8787` | 녹화기가 시작할 때 `adb reverse tcp:8787 tcp:8787`을 자동 실행. 기기를 나중에 꽂았다면 직접 실행 |
| Android·iPhone 실기기 (같은 Wi-Fi) | `http://<맥의 Wi-Fi IP>:8787` (시작 메시지의 `device on Wi-Fi`) | 앱 아래쪽 '녹화기 주소'에 입력 → 저장 → 앱 재시작. 맥 방화벽이 Node의 수신 연결을 허용해야 함 |

평문 HTTP 허용은 앱에 이미 들어 있습니다: Android는 `usesCleartextTraffic=true`(`expo-build-properties`), iOS는 `NSAllowsArbitraryLoads` + `NSAllowsLocalNetworking`. iPhone 실기기는 처음 실행 때 **로컬 네트워크 접근 허용** 창이 뜨면 허용합니다.

다른 터미널에서 녹화기 상태를 볼 때(선택):

```bash
node --experimental-strip-types poc/5/rn-recorder/recorder/ctl.ts status
```

## 4. 앱 설치·실행

터미널 2에서 (Metro가 이 터미널에서 계속 돌아야 합니다. 녹화가 끝날 때까지 끄지 마세요):

**Android 에뮬레이터**

1. Android Studio → Device Manager에서 API 35 에뮬레이터를 켭니다.
2. 화면이 꺼지지 않게: `adb shell svc power stayon true`
3. `cd poc/5/rn-recorder/app && npx expo run:android` (첫 빌드 10~15분)

**iOS 시뮬레이터**

1. `cd poc/5/rn-recorder/app && npx expo run:ios` (CocoaPods 설치 포함 첫 빌드 15~20분, 시뮬레이터가 자동으로 뜸)

**확인:** 앱 맨 위에 초록색 `● 녹화기 연결됨 http://…:8787`이 보이고, 녹화기 터미널에 `app started on android …`(또는 ios)가 찍힙니다. 빨간 `연결되지 않음`이면 10절을 보세요.

## 5. 시나리오를 수행하는 방법 (공통)

1. 앱의 '시나리오' 아래 버튼 중 해당 시나리오(예: `baseline-segment (4분)`)를 누릅니다. 녹화기 터미널에 `started 0N-<시나리오>`가 찍힙니다.
2. 파란 **다음 단계 실행** 버튼을 누르면 앱이 '다음 단계' 상자에 적힌 일을 합니다. 단계가 끝날 때까지 반복합니다.
   - **대기** 단계는 카운트다운이 끝나야 다음 버튼이 켜집니다. 대기 중에는 앱을 전면에 두고 화면을 켜 둡니다.
   - **수동** 단계(백그라운드, 앱 종료 후 재실행)는 버튼을 먼저 누른 다음, 상자에 적힌 대로 직접 합니다. 앱을 다시 열면 같은 시나리오의 다음 단계부터 이어집니다.
3. '모든 단계 완료'가 보이면 **저장하고 종료**를 누릅니다. 녹화기 터미널에 `stopped 0N-<시나리오> (… requests) → …/sessions/<세션>/0N-<시나리오>`가 찍히면 그 폴더에 `requests.jsonl`, `timeline.jsonl`, `run.json`이 있습니다.
4. 같은 시나리오를 다시 하고 싶으면 그 시나리오 버튼을 다시 누릅니다. 후처리는 가장 마지막 실행을 씁니다.

앱 조작 방법:

| 동작 | Android 에뮬레이터 | iOS 시뮬레이터 |
|---|---|---|
| 백그라운드로 보내기 | 에뮬레이터 툴바의 홈(○) 버튼 | `Cmd+Shift+H` |
| 다시 열기 | 앱 서랍에서 `Hapsu RN Recorder` 아이콘 | 홈 화면의 아이콘 |
| 완전히 종료 | 최근 앱(□) → 위로 밀기. 또는 `adb shell am force-stop dev.hapsu.rnrecorder` | `Cmd+Shift+H` 두 번 → 위로 밀기. 또는 `xcrun simctl terminate booted dev.hapsu.rnrecorder` |
| 앱 데이터 초기화(삭제) | `adb uninstall dev.hapsu.rnrecorder` 후 `npx expo run:android` | `xcrun simctl uninstall booted dev.hapsu.rnrecorder` 후 `npx expo run:ios` |

'녹화기가 받은 요청 (최근)' 목록이 **앱이 실제로 보낸 것**입니다. 빨간 줄은 2xx가 아닌 답(또는 연결 끊김)입니다.

## 6. 시나리오 목록과 권장 순서

| 순서 | ID | 시간 | 확인하는 것 |
|---|---|---|---|
| 1 | `startup` | 3분 | 설정 호출, 원격 설정, 첫 실행 이벤트 |
| 2 | `baseline-segment` | 4분 | Segment 호출 종류별 페이로드 |
| 3 | `baseline-posthog` | 4분 | PostHog 호출 종류별 페이로드 |
| 4 | `identity-journey` | 8분 | `$is_identified`, `$screen_name` 유지, 재식별 `$anon_distinct_id` |
| 5 | `lifecycle` | 4분 | 백그라운드·포그라운드 이벤트와 flush |
| 6~12 | `err-400`, `err-401`, `err-413`, `err-429-retry-after`, `err-429`, `err-503`, `err-network` | 각 11분 | 오류 코드별 재시도·백오프·4xx 폐기 |
| 13 | `segment-401-long` | 25분 | Segment 2.24.x가 401에 1회 폐기를 유지하는지, 지속 트래픽 시 대기열 비증가 확인 |

### 6.1 `startup` (3분)

이 시나리오만 앱을 열기 **전에** 시작합니다.

1. 터미널 3에서 `node --experimental-strip-types poc/5/rn-recorder/recorder/ctl.ts start startup`
2. 앱 데이터를 초기화하고 다시 설치·실행합니다(5절 표의 '앱 데이터 초기화'). 첫 실행 이벤트(`Application Installed`)를 녹화하기 위해서입니다.
3. 앱이 뜨면 **다음 단계 실행** 3번: 40초 대기 → 두 SDK flush → 10초 대기.
4. **저장하고 종료**.

기대 화면: 요청 목록에 `GET /v1/projects/…/settings`, `GET /array/…/config`, `POST /v1/b`, `POST /batch/`가 모두 200.
생기는 파일: `sessions/<세션>/01-startup/requests.jsonl`

### 6.2 `baseline-segment` (4분)

**다음 단계 실행** 15번. 앱이 Segment의 track → screen → identify → (identify 뒤) track → group → alias → reset 뒤 track을 하나씩 보내고 매번 flush합니다.

기대 화면: `POST /v1/b` 7개가 200. 이벤트 이름이 `Order Completed`, `(screen)`, `(identify)`, `After Identify`, `(group)`, `(alias)`, `After Reset` 순서.
생기는 파일: `sessions/<세션>/0N-baseline-segment/requests.jsonl`

### 6.3 `baseline-posthog` (4분)

**다음 단계 실행** 20번. capture, screen, identify(`$set`/`$set_once`), capture 속 `$set`, setPersonProperties, group, alias, register 뒤 capture, reset 뒤 capture.

기대 화면: `POST /batch/` 9개가 200. `$identify`, `$set`, `$groupidentify`, `$create_alias`가 보입니다.
생기는 파일: `sessions/<세션>/0N-baseline-posthog/requests.jsonl`

### 6.4 `identity-journey` (8분)

**다음 단계 실행** 22번. 중간(17번째 단계)에 앱을 **완전히 종료하고 다시 엽니다**. 다시 열면 18번째 단계부터 이어집니다.

기대 화면: `/v1/b`와 `/batch/`가 각각 7번 안팎 200. 'B로 이벤트' 직전 `/batch/`에 `$identify`.
생기는 파일: `sessions/<세션>/0N-identity-journey/requests.jsonl`

### 6.5 `lifecycle` (4분)

**다음 단계 실행** 5번. 2번째 단계 뒤 앱을 백그라운드로 보내 10초 뒤 다시 열고, 3번째 단계 뒤 다시 백그라운드로 보내 60초 뒤 다시 엽니다.

기대 화면: PostHog는 전환마다 `POST /batch/`(Application Backgrounded / Became Active), Segment는 `Application Backgrounded` / `Application Opened`.
생기는 파일: `sessions/<세션>/0N-lifecycle/requests.jsonl`

### 6.6 오류 재시도 7개 (각 11분)

`err-400`, `err-401`, `err-413`, `err-429-retry-after`, `err-429`, `err-503`, `err-network` 모두 같은 8단계입니다. 녹화기가 **이벤트 업로드에만** 오류를 답하고 설정 호출은 정상으로 둡니다.

| 단계 | 할 일 | 화면에서 보이는 것 |
|---|---|---|
| 1 | 다음 단계 실행 (프록시 오류 시작) | 빨간 `프록시 오류 응답 중: 503` 등 |
| 2 | 다음 단계 실행 (probe 이벤트를 두 SDK로 보내고 flush) | 빨간 줄: `POST /v1/b … → 503`, `POST /batch/ … → 503` |
| 3 | 5분 대기. 앱을 전면에, 화면을 켜 둠 | 400·401·413은 두 SDK 모두 배치를 폐기해 1회 이후 멈추는 것이 정상(PostHog 413은 절반 분할 후 폐기). 429·503·연결 끊김에서는 백오프·`Retry-After`에 따라 빨간 줄이 늘어남 |
| 4 | 다음 단계 실행 → 앱을 **완전히 종료하고 다시 열기** | 다시 열면 5단계부터 |
| 5 | 2분 대기 | 429·503·연결 끊김에서는 Segment가 재시작 뒤에도 같은 이벤트를 다시 보낼 수 있음(400·401·413은 이미 폐기돼 재전송 없음) |
| 6 | 다음 단계 실행 (복구) | 빨간 문구가 사라짐 |
| 7 | 다음 단계 실행 (flush) | 남아 있던 이벤트가 있으면 200(400·401·413은 이미 폐기돼 200이 안 나올 수 있음) |
| 8 | 90초 대기 → **저장하고 종료** | |

각 시나리오의 오류: `err-400` 400, `err-401` 401, `err-413` 413(probe 이벤트 8개를 한 배치로), `err-429-retry-after` 429 + `Retry-After: 10`, `err-429` 429(헤더 없음, Segment 2.24.x 기본 대기 60초), `err-503` 503(Segment 2.24.x 지수 백오프), `err-network` 응답 없이 연결을 끊음(네트워크 오류).

생기는 파일: `sessions/<세션>/0N-err-…/requests.jsonl`, `timeline.jsonl`(재시작·복구 시각)

### 6.7 `segment-401-long` (25분)

작업 계획 8절 결정 8번의 질문("폐기된 키에 401을 주면 Segment RN이 재전송 없이 배치를 버리는가?")을 유휴·지속 트래픽·백그라운드·재시작 구간에 걸쳐 확인하는 시나리오입니다. **Android 에뮬레이터에서는 필수**, iOS는 시간이 되면 합니다.

1. 화면이 꺼지지 않는지 확인(Android: `adb shell svc power stayon true`, 실기기는 자동 잠금 '안 함'). 충전기 연결.
2. **다음 단계 실행** (Segment 업로드에만 401 시작. PostHog는 정상)
3. **다음 단계 실행** (probe 3개 전송)
4. 10분 대기. 새 이벤트를 만들지 않습니다. 화면 위 `segment: 요청 N, 실패 N`의 실패 수가 1에서 더 늘지 않는지 보세요.
5. **다음 단계 실행** (10초마다 이벤트를 만드는 트래픽 켜기) → 5분 대기 → **다음 단계 실행** (트래픽 끄기)
6. **다음 단계 실행** → 앱을 백그라운드로 보내고 5분 뒤 다시 엽니다(그동안 다른 앱을 써도 됨).
7. **다음 단계 실행** → 앱을 완전히 종료하고 다시 엽니다 → 2분 대기
8. **다음 단계 실행** (복구) → flush → 90초 대기 → **저장하고 종료**

기대 화면(2.24.2 소스 기준 예측): 유휴 10분 동안 실패 수가 1에서 멈추고, 트래픽 5분 동안은 매 flush마다 새 이벤트 3건 안팎만 보내고 대기열이 커지지 않으며, 복구 뒤에도 처음 probe 이벤트는 들어오지 않습니다. 예측과 다르면 그대로 두고 메모만 남기세요. 그것이 측정 결과입니다.
생기는 파일: `sessions/<세션>/0N-segment-401-long/requests.jsonl`

**배터리(선택, Android 실기기만 의미 있음):** 시작 전 `adb shell dumpsys batterystats --reset`, 끝난 뒤 `adb shell dumpsys batterystats dev.hapsu.rnrecorder > battery.txt`를 받아 함께 보내 주세요. 에뮬레이터·시뮬레이터의 배터리 수치는 의미가 없으니 생략합니다.

## 7. 녹화기를 끄기

모든 시나리오가 끝나면 녹화기 터미널에서 `Ctrl+C`. `saving and shutting down`이 찍히고 꺼집니다.

## 8. 후처리 (5분)

저장소 루트에서 세션마다:

```bash
node --experimental-strip-types poc/5/rn-recorder/postprocess/postprocess.ts poc/5/rn-recorder/sessions/android-20261130
```

출력:

- `fixtures/segment/react-native/2.24.2/recorded-android/` 와 `fixtures/posthog/react-native/4.87.3/recorded-android/` : 요청 하나당 JSON 하나 + `README.md`(기기, OS 버전, SDK 버전, 날짜)
- `poc/5/rn-recorder/results/segment-analytics-react-native-2.24.2-android.{json,md}`, `posthog-react-native-4.87.3-android.{json,md}` : 관찰된 재시도 표, `responses.ts`와의 차이(녹화 전 `responses.ts`가 2.20.5 기준이므로 Segment 400·401·413에서 `MISMATCH`가 표시되는 것이 정상), 식별 질문 답, 승격 컬럼 채움률, 손으로 만든 픽스처와의 차이

같은 플랫폼을 다시 후처리하면 `--force`가 필요합니다(이미 있는 `recorded-<플랫폼>` 폴더만 지우고 다시 씀).

## 9. 보낼 것

1. `poc/5/rn-recorder/sessions/<세션>` 폴더 전체(플랫폼마다 하나). 압축해서 보내도 됩니다. 가짜 키만 들어 있습니다.
2. 8절에서 생긴 `fixtures/*/react-native/*/recorded-*` 폴더와 `poc/5/rn-recorder/results/` 파일.
3. 짧은 메모: 기기(에뮬레이터 이미지 이름, iOS 런타임), 단계 중 예상과 다르게 보였던 것, 건너뛴 시나리오와 이유, (선택) `battery.txt`.

## 10. 문제 해결

| 증상 | 해결 |
|---|---|
| 앱에 `● 녹화기에 연결되지 않음` | 녹화기가 켜져 있는지 확인. 에뮬레이터는 `10.0.2.2`, 시뮬레이터는 `127.0.0.1`. 실기기는 앱의 '녹화기 주소'에 맥 Wi-Fi IP를 넣고 저장 후 앱 재시작. 맥 방화벽에서 node 수신 허용 |
| Android에서 요청이 하나도 안 옴 | `adb reverse --list`로 8787이 있는지 확인. 없으면 `adb reverse tcp:8787 tcp:8787` |
| 앱이 빨간 화면(Metro 연결 실패) | 터미널 2의 Metro가 꺼졌음. `cd poc/5/rn-recorder/app && npx expo start`로 다시 켜고 앱을 재실행 |
| `npx expo run:ios`가 서명 오류 | 시뮬레이터는 서명이 필요 없음. 실기기는 Xcode에서 `ios/HapsuRNRecorder.xcworkspace`를 열어 Team 지정 |
| 단계를 잘못 눌렀음 | 그 시나리오 버튼을 다시 눌러 처음부터. 이전 실행은 폴더에 남지만 후처리는 마지막 실행만 씀 |
| 녹화기가 `upstream failed` | 저장소 루트에서 `pnpm install`을 다시 실행했는지 확인. 출력 전체를 보내 주세요 |
