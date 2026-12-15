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

## PostHog React Native 4.90.1 re-measurement (#276)

Measured on 2026-12-16 after the legacy PostHog React Native pin moved from `4.87.3` to `4.90.1` (`@posthog/core` 1.69.9). The same seven retry scenarios ran once on the iOS simulator (iOS 27.2) and once on the Android emulator (API 36), against the local stub recorder. The tables above stay as the `4.87.3` record. The counts come from the recorder's `requests.jsonl`, not from `postprocess.ts`, whose `analyzeRetry` counts only Worker answers and these runs answered from the stub. Failed requests are PostHog uploads carrying probe events that got the planned error or a dropped connection. Delivered counts the distinct probe event `uuid`s from those uploads that later arrived in a `2xx` answer. A `uuid` that arrived in more than one `2xx` answer would count as a duplicate.

| Answer | iOS failed requests | iOS delivered | Android failed requests | Android delivered |
|---|---:|---:|---:|---:|
| `400` | 1 | 0/3 | 1 | 0/3 |
| `401` | 1 | 0/3 | 1 | 0/3 |
| `413` | 7 | 7/8 | 7 | 7/8 |
| `429` with `Retry-After: 10` | 4 | 0/3 | 4 | 0/3 |
| `429` without the header | 4 | 0/3 | 4 | 0/3 |
| `503` | 4 | 0/3 | 4 | 0/3 |
| Network disconnect | 8 | 3/3 | 16 | 3/3 |

No event was delivered twice. The behaviour is unchanged from `4.87.3`. `400` and `401` drop the batch after one attempt. `413` halves the batch (9, 4, 2, 1) and drops a single event that is still refused. `429` and `503` make 4 attempts about 3 s apart, ignore `Retry-After`, then drop the batch; after the restart a second batch without probe events did the same. A network disconnect keeps the events across the restart and delivers them after recovery. The `413` delivered count differs from `4.87.3` (7/8 against 6/8) only in which events were left in the batch that was finally refused.


## PostHog React Native 5.2.4 (Capture v1) measurement (#276)

Measured on 2026-12-16 after the Capture v1 React Native pin moved from `5.1.0` to `5.2.4` (`@posthog/core` 1.73.3). The same seven retry scenarios ran once on the iOS simulator (iOS 27.2) and once on the Android emulator (API 36), against the local stub recorder, with faults injected on `/i/v1/analytics/events`. The counts come from `requests.jsonl` in the same way as the `4.90.1` section. The `5.1.0` behaviour stays recorded in spec 6.2 (`6.2.posthog-v1-responses`, `#128`).

| Answer | iOS failed requests | iOS delivered | Android failed requests | Android delivered |
|---|---:|---:|---:|---:|
| `400` | 1 | 0/3 | 1 | 0/3 |
| `401` | 1 | 0/3 | 1 | 0/3 |
| `413` | 11 | 0/8 | 11 | 0/8 |
| `429` with `Retry-After: 10` | 21 | 3/3 | 21 | 3/3 |
| `429` without the header | 23 | 3/3 | 23 | 3/3 |
| `503` | 23 | 3/3 | 23 | 3/3 |
| Network disconnect | 22 | 3/3 | 46 | 3/3 |

No event was delivered twice. The behaviour matches what spec 6.2 records for `5.1.0`. `400` and `401` drop the batch after one attempt. `413` halves the batch (9, 4, 2, 1), then sends each remaining event alone and drops every one that is still refused. With `Retry-After: 10` the first retries wait 10 s, then back off to about 30 s. Without the header, `429` and `503` back off from about 1 s to a 30 s cap. `429`, `503` and a network disconnect keep the queue across the app restart and deliver the events after recovery.
