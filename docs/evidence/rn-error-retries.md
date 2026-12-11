# React Native SDK error retries

What the two React Native SDKs do with events when ingest answers an error. Measured on 2026-11-29 and 2026-11-30 with the native SDKs in a sample app, a local recorder and a local `hapsu-ingest`. These measurements back the error response policy in `apps/ingest/src/shell/responses.ts` and the retry table in the [SDK guide](../guides/sdks.md).

| SDK | Version |
|---|---|
| Segment React Native | `2.24.2` |
| PostHog React Native | `4.87.3` (`@posthog/core` 1.69.2) |

Coverage: 13 of 13 scenarios on the Android emulator (API 36) and 12 of 12 required scenarios on the iOS simulator (iOS 27.2). The optional long `401` run was not done on iOS.

## iOS results

Failed requests are uploads that carried probe events. Delivered counts the original probe events that arrived after the server recovered. No event was delivered twice.

| Answer | Segment failed requests | Segment delivered | PostHog failed requests | PostHog delivered |
|---|---:|---:|---:|---:|
| `400` | 1 | 0/3 | 1 | 0/3 |
| `401` | 1 | 0/3 | 1 | 0/3 |
| `413` | 1 | 0/8 | 8 | 6/8 |
| `429` with `Retry-After: 10` | 15 | 3/3 | 8 (two batches of 4 attempts) | 0/3 |
| `429` without the header | 8 | 3/3 | 4 | 0/3 |
| `503` | 12 | 3/3 | 4 | 0/3 |
| Network disconnect | 12 | 3/3 | 8 | 3/3 |

## Findings, both platforms

- **`400` and `401`:** both SDKs drop the batch after one attempt. On Android, no Segment `401` probe came back during 608 s of idle observation, later traffic, a restart or recovery.
- **`413`:** Segment drops the batch after one attempt. PostHog halves the batch (8, 4, 2, 1) and drops a single event that is still refused.
- **`429` and `503`:** Segment keeps the events across an app restart and delivers them after recovery. On iOS it retried about every 60 s, or about every 30 s with `Retry-After: 10`. PostHog makes 4 attempts about 3 s apart, ignores `Retry-After`, then drops the event.
- **Network disconnect:** both SDKs keep the events across a restart and deliver them after recovery.

Not measured: Segment's long `429` limits (100 attempts or 12 hours, from the SDK source).
