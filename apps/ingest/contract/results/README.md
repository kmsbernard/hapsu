# Live contract results: summary

Run of 2026-11-29 (`pnpm --filter @hapsu/ingest contract`), CPython 3.12, local Worker under
`createTestHarness()`. Both SDKs **PASS**: segment-analytics-python 2.4.0 156/156 checks,
posthog 7.91.4 185/185. Per-SDK detail: `segment-analytics-python-2.4.0.{md,json}`,
`posthog-7.91.4.{md,json}`.

## Drop-in

Both SDKs, unmodified and configured only with `host` and the key, deliver every call type
(gzip on and off, numeric IDs, Korean and emoji text, a 250-event batch the SDK splits into
100/100/50) with 200 answers, no SDK error or warning, one row per call, nothing rejected,
discarded or quarantined, and server columns as the brief requires: `platform = 'server'`,
`os_name` / `os_version` / `app_version` / `country_code` NULL, `sdk_name` / `sdk_version` from
the library. A raw client-library request in the same run does get `country_code` (`KR`
locally), so the NULL is real. PostHog side calls (`/flags/?v=4`, `/flags/definitions`,
`remote_config`) are answered 200, flags read as off, and the SDK logs nothing.

## Observed retry behavior (background consumer, defaults)

| Status | segment-analytics-python 2.4.0 | posthog 7.91.4 |
|---|---|---|
| 400, 401, 413, 415 | 1 attempt, dropped, `on_error` | 1 attempt, dropped, `on_error` |
| 429 + `Retry-After: 10` | re-queued, resent every 10 s until `max_rate_limit_duration` (default 1800 s; 60 s in the run: 6 attempts), then dropped; `flush()` blocks meanwhile | 4 attempts, 10 s apart, then dropped |
| 429 without `Retry-After` | 11 attempts, 0 / 0.5 / 1 / 2 / 4 / 8 / 16 / 32 / 60 / 60 s (~3 min), dropped | 4 attempts, 1 / 2 / 4 s, dropped |
| 500, 503 | 11 attempts, same schedule, dropped | 4 attempts, 1 / 2 / 4 s, dropped |
| Any of them once, then 200 | non-retryable: dropped; retryable: delivered once, no duplicate | same |

`sync_mode=True`: one attempt for every status. Segment raises `APIError` to the caller;
PostHog swallows it and logs `Error in capture`. The real Worker's own 401 (unknown key), 413
(batch cap) and 503 (`send()` failed) behave exactly like the proxied statuses.

## Differences from `src/shell/responses.ts`

- **posthog (Python) 429 and 503: 3 retries, not 10.** `Posthog(max_retries=3)` is the client
  default; the consumer's own default of 10 never applies through the public client. Delays
  are 1, 2, 4 s (`max(2^attempt, Retry-After)`, cap 30 s), so a persistent 429/503 loses the
  batch after ~7 s (~30 s with `Retry-After: 10`). The table and footnote (3) should say
  "3 retries".
- segment-analytics-python: none. The table does not state the 429-without-`Retry-After` case;
  observed it is the same counted backoff as 503.
- posthog `flush()` returns after its 10 s default timeout while a retrying batch is still
  pending, without telling the caller; Segment's `flush()` blocks until the batch is settled.

## Other observations

- Error bodies: the Worker answers `{"error": "<code>"}`. segment-analytics-python reads
  `code` / `message` and so logs every failed attempt as `Unknown error: [503] Service
  Unavailable`; posthog reads `detail` and logs the raw body. Harmless, but adding `code` and
  `message` (Segment) or `detail` (PostHog) would make SDK logs name the cause.
- Retries of segment-analytics-python carry `X-Retry-Count: <n>`; the Worker ignores it.
- posthog 7.91 opt-in features with their own endpoints get 404 from the Worker, outside v0:
  `metrics` (`POST /i/v1/metrics`, logged once, dropped) and `capture_mode="v1"`
  (`POST /i/v1/analytics/events`, 4 attempts then `on_error`).
- PostHog `alias(previous_id=A, distinct_id=B)` is sent as `$create_alias` with
  `distinct_id = A`, `properties.alias = B`; the Worker records the alias edge `B → A`, while
  Segment `alias(previous_id=A, user_id=B)` gives `A → B`. Alias edges are excluded from v0
  merging (brief 6.3 ④), so this only matters if they are ever used.
