# Segment protocol fixtures

Request captures replayed by `apps/ingest/test/adapters/segment/`. Each JSON file holds one
HTTP request: `method`, `path`, `headers` (lowercased), `receivedAt` (when the capture server
got it), `body` (the decompressed JSON body) and `sdk` (library, version, gzip flag).

Write keys are fake (`FAKE_WRITE_KEY_python`, `FAKE_WRITE_KEY_rn`). The Python
`authorization` header is `Basic base64("FAKE_WRITE_KEY_python:")`.

## `python/2.4.0/` — recorded

Recorded from the real `segment-analytics-python` 2.4.0 (the latest release on 2026-11-29)
with `fixtures/segment/python/record.py`:

```bash
uv run --script fixtures/segment/python/record.py
```

The script starts a capture server on `127.0.0.1`, points `Client(host=...)` at it, makes
the calls listed in the script, flushes, and writes one file per scenario into
`python/<sdk-version>/`. The SDK was given the fake write key directly, so nothing was
redacted except the `host` header (random local port).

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

## `react-native/2.20.5/` — constructed, not recorded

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

IDs, timestamps and device values are invented. Replace these files with real recordings
(task I8, brief 6.2 common rule 6) before relying on them for anything but shape.
