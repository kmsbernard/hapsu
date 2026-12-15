# `@segment/analytics-react-native` 2.20.5 (`segment/rn-legacy`) sample-app build config

Reproducible dependency manifests (`package.json` and `package-lock.json`) for recording the pinned
backward-compatibility sender `segment/rn-legacy` (Segment React Native 2.20.5) in `#94`. The
committed sample app in `harness/recorders/rn/app/` stays pinned to 2.24.2. This variant is a second
build of the same app source. It does not change that pin.

## Differences from `harness/recorders/rn/app/package.json`

- `dependencies["@segment/analytics-react-native"]`: `"2.24.2"` -> `"2.20.5"`
- Every other dependency pin (Expo 58.1.0, React Native 0.88.1, `@segment/sovran-react-native`
  1.1.5, PostHog RN 4.90.1 with `@posthog/core` 1.69.9, Mixpanel RN 4.1.1, `react-native-get-random-values` 2.1.0) is unchanged.

2.20.5 declares the peer `react-native-get-random-values: 1.x`. 2.24.2 widened it to `1.x || 2.x`,
and the app uses 2.1.0. The lockfile was resolved with `--legacy-peer-deps`, so `npm ci` needs the
same flag. Only the `crypto.getRandomValues` polyfill comes from that package, and the API is
the same in both majors.

`app/src/sdks.ts` passes the Segment config through a typed variable, so `allowInsecureProxy`
(added in 2.24.1) type-checks against both pins. 2.20.5 has no such option and never rejects
`http://` proxies.

## Reproducible build (iOS Simulator)

Build in a copy outside the git worktree, so the committed app keeps its 2.24.2 manifests:

```bash
BUILD_DIR=$(mktemp -d /tmp/hapsu-rn-segment-legacy.XXXXXX)
rsync -a --exclude node_modules --exclude ios --exclude android --exclude variants \
  harness/recorders/rn/app/ "$BUILD_DIR/"
cp harness/recorders/rn/app/variants/segment-legacy/package.json "$BUILD_DIR/package.json"
cp harness/recorders/rn/app/variants/segment-legacy/package-lock.json "$BUILD_DIR/package-lock.json"
(cd "$BUILD_DIR" && npm ci --legacy-peer-deps && npx tsc --noEmit && CI=1 npx expo prebuild --clean)
```

Then build with `xcodebuild` (`-sdk iphonesimulator`, Debug), install with `xcrun simctl install`,
serve the bundle with `EXPO_PUBLIC_HAPSU_DRIVE=1 EXPO_PUBLIC_HAPSU_UNATTENDED=1 npx expo start
--dev-client`, and record with:

```bash
HAPSU_NO_STORED_AUTH=1 pnpm harness record segment rn-legacy \
  --mode payloads --upstream stub --unattended --scenario <startup|baseline-segment> --out <scratch>
```

The app reports `@segment/analytics-react-native` 2.20.5 at runtime. `postprocess.ts` files Segment
2.20.x captures under `fixtures/segment/rn-legacy/2.20.5/recorded-<platform>/`.

## Android does not build

`./gradlew assembleDebug` fails in `:segment_analytics-react-native:compileDebugKotlin`. The 2.20.5
native module `android/src/main/java/com/segmentanalyticsreactnative/AnalyticsReactNativeModule.kt`
uses React Native APIs that 0.88 no longer has:

- `Unresolved reference 'currentActivity'` (lines 192, 197, 220, 252, 254, 255)
- `'onActivityResult' overrides nothing` (line 242) and `'onNewIntent' overrides nothing` (line 246):
  the `ActivityEventListener` signatures changed
- `Class 'AnalyticsReactNativeModule' is not abstract and does not implement abstract members`
  (line 32)

The iOS native module builds and runs on the same React Native. Recording `rn-legacy` on Android
needs a separate sample app on an older React Native, or a patched SDK. A patched SDK would no
longer be the pinned 2.20.5 wire.
