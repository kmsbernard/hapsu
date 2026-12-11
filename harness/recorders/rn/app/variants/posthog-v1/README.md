# `posthog-react-native` 5.1.0 (Capture v1) sample-app build config

Reproducible dependency manifests (`package.json` and `package-lock.json`) for recording
`posthog-react-native` 5.1.0 (Capture v1, `POST /i/v1/analytics/events` with `Authorization: Bearer`)
on iOS Simulator and Android Emulator in `#128`, while preserving the committed `4.87.3`
(`@posthog/core` `1.69.2`) configuration and evidence in `harness/recorders/rn/app/`.

## Differences from `harness/recorders/rn/app/package.json`

- `dependencies["posthog-react-native"]`: `"4.87.3"` -> `"5.1.0"`
- `overrides["@posthog/core"]`: `"1.69.2"` -> `"1.72.0"`
- Every other dependency pin (Expo 58.1.0, React Native 0.88.1, Segment RN 2.24.2, Mixpanel RN 4.1.0) is unchanged.

## Reproducible build (for `#128` on Mac)

Build in an ephemeral copy or restore `app/package.json` and `app/package-lock.json` before
committing recording artifacts (per `docs/runbooks/mac-recording/README.md`, `#128` commits only
Mac recording artifacts):

```bash
# Example using an ephemeral build copy outside the git worktree:
BUILD_DIR=$(mktemp -d /tmp/hapsu-rn-posthog-v1.XXXXXX)
cp -R harness/recorders/rn/app/* "$BUILD_DIR/"
cp harness/recorders/rn/app/variants/posthog-v1/package.json "$BUILD_DIR/package.json"
cp harness/recorders/rn/app/variants/posthog-v1/package-lock.json "$BUILD_DIR/package-lock.json"
(cd "$BUILD_DIR" && npm ci && npx tsc --noEmit && npx expo prebuild)
# Then run `npx expo run:ios` or `npx expo run:android` from "$BUILD_DIR".
```

The app resolves `SDK_VERSIONS` dynamically from `package.json` and overrides
`posthog-react-native` with `clients.posthog.getLibraryVersion()` at runtime, so the recorder
and post-processor report `"5.1.0"` and emit Format 2 fixtures under
`fixtures/posthog/rn-<platform>-v1/5.1.0/recorded-<platform>/`.
