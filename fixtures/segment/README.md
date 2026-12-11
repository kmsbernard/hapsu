# Segment protocol fixtures

Request captures replayed by `apps/ingest/test/harness-replay.test.ts`,
`apps/ingest/test/adapters/segment/`, and `apps/ingest/test/shell/`.
Every JSON file uses Format 2 (`format: 2`, `sender`, `received_at`, `client_ip`, `request`,
`response`; see [docs/designs/protocol-verification-harness.md](../../docs/designs/protocol-verification-harness.md#71-format-2))
under `fixtures/segment/<sender>/<version>/<origin>/`.

Write keys are fake (`FAKE_WRITE_KEY_python`, `FAKE_WRITE_KEY_rn`). The Python
`authorization` header is `Basic base64("FAKE_WRITE_KEY_python:")`.

## `python/2.4.0/recorded/` — recorded

Recorded from the real `segment-analytics-python` 2.4.0 against the local stub (`pnpm harness record segment python --mode payloads --upstream stub`; driver at `apps/ingest/contract/sdk/segment_contract.py`). The SDK was given the fake write key directly, so nothing was redacted except the `host` header (random local port).

- `all-call-types-01.json` (+ `all-call-types.calls.json`): Format 2 journey with `hapsu_step` markers covering `identify`, `track`, `page`, `screen`, `group`, and `alias`.
- `batch-all-types-gzip-01.json`: `gzip=True`; every call type in one batch including `context.ip` (203.0.113.7), anonymous-only track, Korean/emoji non-ASCII names/properties, SDK-stringified numeric `user_id`/`anonymous_id`, named and unnamed `page`, `screen`, `group`, and `alias`.
- `batch-all-types-non-ascii-plain-01.json`: `gzip=False`; the same 10-call batch uncompressed.

Observed SDK behavior worth knowing: the SDK sends the write key both as Basic Auth and as
body `writeKey`; it sends absent IDs, `name` and `category` as explicit `null`; it puts no
`sentAt` on events, only on the batch; `context` carries only `library` unless the caller
adds more.

## React Native 2.24.2 recordings

| Directory | Device | Requests |
|---|---|---:|
| [rn-android/2.24.2/recorded-android/](rn-android/2.24.2/recorded-android/) | Android 16 emulator | 17 |
| [rn-ios/2.24.2/recorded-ios/](rn-ios/2.24.2/recorded-ios/) | iPhone 17 simulator, iOS 27.2 | 18 |

Each file captures a first-attempt success. The SDK sent `POST /v1/b` with a body write
key and fetched `GET /v1/projects/:writeKey/settings` at startup and restart. The baselines,
identity journey and lifecycle batches include native context, screen names and
identify/alias events. Segment supplied no session ID on either platform.

Android completed 13/13 scenarios and iOS completed 5/12 required scenarios across both
SDKs. The seven iOS retry scenarios resume after G1.
[Recording checkpoint and retry reports](https://github.com/kmsbernard/hapsu/blob/ebb2978a161ddcdffc8c6ef9bd03ddf075eb74d4/poc/5/rn-recorder/results/README.md)

## `rn-legacy/2.20.5/` — iOS recorded, Android constructed

`recorded-ios/` is recorded from the real 2.20.5 SDK on iOS Simulator (#94), built from
`harness/recorders/rn/app/variants/segment-legacy` (scenarios `startup` and `baseline-segment`).

Android cannot be recorded: 2.20.5's Android native module (`AnalyticsReactNativeModule.kt`)
does not compile on React Native 0.88.1, the sample app's version (`currentActivity` and the
`ActivityEventListener` overrides are gone; details in the variant README). So
`constructed/batch-android.json` stays constructed. It was **written by hand** from the SDK
source at tag
`@segment/analytics-react-native-v2.20.5`:

- body shape `{ batch, sentAt, writeKey }`, no auth header: `src/api.ts` `uploadEvents`;
- per-event `messageId`, `timestamp`, `integrations: {}`: `src/analytics.ts`
  `applyRawEventData`; `anonymousId` / `userId` / identify `traits`: `processUserInfo`;
- `context` (app, device, library, locale, network, os, screen, timezone, `traits`,
  `instanceId`): `src/context.ts`, with native values shaped like
  `ios/AnalyticsReactNative.swift` (`osName = UIDevice.systemName`) and the Android module
  (`osName = "Android"`);
- `_metadata`: `src/plugins/DestinationMetadataEnrichment.ts`.

IDs, timestamps and device values are invented. This legacy Android sample preserves 2.20.5
Android payload-shape coverage. The 2.24.2 request fixtures capture device payloads, and their
companion reports record retry behavior.
