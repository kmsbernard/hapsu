# Segment protocol fixtures

Request captures replayed by `apps/ingest/test/harness-replay.test.ts`,
`apps/ingest/test/adapters/segment/`, and `apps/ingest/test/shell/`.
Every JSON file uses Format 2 (`format: 2`, `sender`, `received_at`, `client_ip`, `request`,
`response`; see [docs/designs/protocol-verification-harness.md](../../docs/designs/protocol-verification-harness.md#71-format-2))
under `fixtures/segment/<sender>/<version>/<origin>/`.

Write keys are fake (`FAKE_WRITE_KEY_python`, `FAKE_WRITE_KEY_rn`). The Python
`authorization` header is `Basic base64("FAKE_WRITE_KEY_python:")`.

## `python/2.4.0/recorded/` — recorded

Recorded from the real `segment-analytics-python` 2.4.0. The SDK was given the fake write key
directly, so nothing was redacted except the `host` header (random local port).

- **Regenerable via `pnpm harness record segment python`** (`apps/ingest/contract/sdk/segment_contract.py`, emits Format 2 into scratch):
  `all-call-types` (with `*.calls.json`), `batch-all-types-non-ascii-plain`, and (with
  `pnpm harness record segment python --mode faults`) `batch-retry-after-503-plain`.
- **Archived 2.4.0 captures** (migrated to Format 2 on disk; frozen for existing adapter unit tests
  until replaced on a future SDK version bump):
  `batch-all-types-gzip.json`, `batch-numeric-ids-plain.json`.

- `batch-all-types-gzip.json`: `gzip=True`; identify, track (both IDs, extra
  `context.ip`), track (anonymous only), named page with category, unnamed page, screen,
  group, alias.
- `batch-numeric-ids-plain.json`: `gzip=False`; numeric `user_id` / `anonymous_id`, which
  the SDK already stringifies (`stringify_id`) before sending.

Observed SDK behavior worth knowing: the SDK sends the write key both as Basic Auth and as
body `writeKey`; it sends absent IDs, `name` and `category` as explicit `null`; it puts no
`sentAt` on events, only on the batch; `context` carries only `library` unless the caller
adds more. The recorded batches waited about 60 s in the SDK queue (`upload_interval`), so
`sentAt - timestamp` is about 60 s.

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
[Recording checkpoint and retry reports](../../poc/5/rn-recorder/results/README.md)

## `rn-legacy/2.20.5/constructed/` — constructed, not recorded

`@segment/analytics-react-native` cannot run here (it needs a device or emulator), so these
payloads were **written by hand** from the SDK source at tag
`@segment/analytics-react-native-v2.20.5`:

- body shape `{ batch, sentAt, writeKey }`, no auth header: `src/api.ts` `uploadEvents`;
- per-event `messageId`, `timestamp`, `integrations: {}`: `src/analytics.ts`
  `applyRawEventData`; `anonymousId` / `userId` / identify `traits`: `processUserInfo`;
- `context` (app, device, library, locale, network, os, screen, timezone, `traits`,
  `instanceId`): `src/context.ts`, with native values shaped like
  `ios/AnalyticsReactNative.swift` (`osName = UIDevice.systemName`) and the Android module
  (`osName = "Android"`);
- `_metadata`: `src/plugins/DestinationMetadataEnrichment.ts`.

IDs, timestamps and device values are invented. These legacy samples preserve 2.20.5
payload-shape coverage. The 2.24.2 request fixtures capture device payloads, and their
companion reports record retry behavior.
