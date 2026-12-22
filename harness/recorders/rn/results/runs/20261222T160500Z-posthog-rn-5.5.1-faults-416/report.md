# Mac Recording Run Report — PostHog React Native 5.5.1 fault scenarios (`#416`)

```text
status: PASS (14 of 14 fault runs recorded; behaviour matches 5.2.4 and spec 6.2)
run_id: 20261222T160500Z
branch: kmsbernard/sdk-drift-416-rn
sdk: posthog-react-native 5.5.1 (@posthog/core 1.74.1), variant posthog-v1 (Capture v1)
mode: --mode faults --upstream stub --unattended, one scenario per session
platforms: iOS simulator (iPhone 17, iOS 27.2); Android emulator HapsuSdkCheck_API35 (API 35, arm64)
expected_cost_usd_per_month: 0
running_total_usd_per_month: 0
```

## What ran

All seven retry scenarios of `harness/protocols/posthog` (`err-400`, `err-401`, `err-413`, `err-429-retry-after`, `err-429`, `err-503`, `err-network`) ran once on each platform. Each one followed the usual scenario plan: the stub fails the route, the app captures its probes, the stub keeps failing for 300 s, the app is stopped and started again, the stub keeps failing for 120 s, then it recovers and the app flushes and the run waits 90 s. Faults were injected on `/i/v1/analytics/events`. There was no Worker and no Cloudflare instance. Both platforms ran at the same time on separate recorder ports. The raw sessions stay under the gitignored `harness/recorders/rn/sessions/`.

Method: the same as the 5.2.4 measurement (#276). Counts come from the recorder's `requests.jsonl`, not from `postprocess.ts`, because its `analyzeRetry` counts only Worker answers.
- **Failed requests**: PostHog uploads that carried probe events and got the planned error or a dropped connection.
- **Delivered**: the distinct probe `uuid`s from those uploads that later arrived in a `2xx` answer.
- **Duplicate**: a `uuid` that arrived in more than one `2xx` answer.

## Results

| Answer | iOS failed | iOS delivered | Android failed | Android delivered | 5.2.4 (iOS / Android) |
|---|---:|---:|---:|---:|---|
| `400` | 1 | 0/3 | 1 | 0/3 | 1, 0/3 / 1, 0/3 |
| `401` | 1 | 0/3 | 1 | 0/3 | 1, 0/3 / 1, 0/3 |
| `413` | 11 | 0/8 | 11 | 0/8 | 11, 0/8 / 11, 0/8 |
| `429` with `Retry-After: 10` | 21 | 3/3 | 21 | 3/3 | 21, 3/3 / 21, 3/3 |
| `429` without the header | 23 | 3/3 | 23 | 3/3 | 23, 3/3 / 23, 3/3 |
| `503` | 24 | 3/3 | 23 | 3/3 | 23, 3/3 / 23, 3/3 |
| Network disconnect | 22 | 3/3 | 46 | 3/3 | 22, 3/3 / 46, 3/3 |

No event was delivered twice on either platform.

- **`400` and `401`**: the batch is dropped after one attempt. No probe arrived after the restart or after recovery.
- **`413`**: the batch is halved (9, 4, 2, 1 events; the 9 are 8 probes plus `Application Opened`). Then each remaining event is sent alone, and each one still refused is dropped. Every split has a fresh `PostHog-Request-Id` and `PostHog-Attempt: 1`. After the restart, no probe was sent again.
- **`429` with `Retry-After: 10`**: the first four retries wait 10.0 s. After that the wait backs off to about 30 s. The upload is retried 14 times before the restart and 7 times after it. All 3 probes arrived after recovery.
- **`429` without the header, and `503`**: the backoff runs about 1, 2, 4, 8 and 16 s, then holds at a 30 s cap with jitter. The queue survives the restart, where the attempts start again at about 1 s. All 3 probes arrived after recovery.
- **Network disconnect**: the queue survives the restart and all 3 probes arrive after recovery. On Android, OkHttp retries each dropped socket once at once, which doubles the wire requests and repeats each `PostHog-Attempt` value. That gives 46 requests, the same as 5.2.4.
- **iOS `503`, 24 against 23**: this is one more jittered retry inside the fixed 300 s failing window (16 before the restart against 15). Delivery, duplicates, and the backoff shape are unchanged.

Compared with spec 6.2 (`6.2.posthog-v1-responses`) and 5.2.4: no difference changes what is delivered or stored.

## AI events

5.5.1 adds `captureAi()` and a separate AI queue. These scenarios sent no AI events, so this run says nothing about how AI events are retried. The RN analytics sender also does not supply the optional size-resend hook, so a `413` on the analytics route follows the halving path above. This run does not cover the AI queue.

## Teardown

The simulator and the emulator were existing devices. Both were booted for this run and shut down afterwards, and neither was wiped or recreated. Metro, Gradle daemons and `caffeinate` were stopped. Nothing was created in Cloudflare.
