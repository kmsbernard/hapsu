/**
 * Error response policy (brief 6.2 rule 2).
 *
 * The Python contracts are in apps/ingest/contract/results/. RN measurements are from the
 * Android emulator (13/13 scenarios) and iOS simulator (12/12 required), with the native
 * SDKs in a sample app, a local recorder and a local hapsu-ingest (2026-11-29/30). iOS
 * confirms the RN 400/401/413/429/503 behavior below; its optional long 401 run was not
 * performed. The PostHog RN column was measured on 4.87.3 and re-measured unchanged on
 * 4.90.1 (7 retry scenarios on each platform, #276). No event was delivered twice in any
 * scenario. On a network disconnect both RN SDKs keep the events across an app restart
 * and deliver them after recovery.
 *
 * | Status | Segment RN 2.24.2              | segment-analytics-python 2.4.0           | posthog-react-native 4.90.1 (@posthog/core 1.69) | posthog (Python) 7.91          |
 * |--------|--------------------------------|------------------------------------------|--------------------------------------------------|--------------------------------|
 * | 2xx    | dequeued                       | done                                     | dequeued (any 2xx)                               | done (only 200)                |
 * | 400    | dropped on first attempt       | dropped                                  | dropped on first attempt                         | dropped                        |
 * | 401    | dropped on first attempt (1)   | dropped                                  | dropped on first attempt                         | dropped                        |
 * | 413    | dropped on first attempt       | dropped                                  | batch halved, single event dropped (5)           | dropped                        |
 * | 415    | dropped (SDK source)           | dropped                                  | dropped (SDK source)                             | dropped                        |
 * | 429    | kept until recovery (6)        | Retry-After: re-queued for ≤ 30 min (2)  | 3 retries 3 s apart, then dropped (5)            | 3 retries, backoff (3), drop   |
 * | 503    | kept until recovery (6)        | Retry-After as 429; else 10 retries (4)  | 3 retries 3 s apart, then dropped                | 3 retries, backoff (3), drop   |
 *
 * (1) On Android, no 401 probe reappeared during the 608 s idle observation, later traffic, restart or
 *     recovery. Legacy Segment RN 2.20.x keeps failed batches and resends on every flush,
 *     including on 401. The 415 row for both RN SDKs is source-based.
 * (2) `max_rate_limit_duration` 1800 s, Retry-After capped at 300 s.
 * (3) `_backoff`: 2^attempt seconds, capped, Retry-After as a minimum. The public client's
 *     default is `max_retries=3` (observed: 4 attempts at 1/2/4 s, or 10 s apart with
 *     Retry-After: 10); the 10 in the SDK source is the internal consumer's default, which
 *     the client never uses. Without Retry-After, a persistent 429/503 loses the batch after about 7 s.
 * (4) Exponential backoff from 0.5 s, capped at 60 s, within 12 h.
 * (5) PostHog RN ignored Retry-After: 10. Each of two batches made four attempts about 3 s
 *     apart. On 413 the batch halves and a single event that is still refused is dropped.
 *     4.87.3: the first batch shrank 8 → 4 → 2 → 1; six of eight original events reached the
 *     Worker once after recovery. 4.90.1: it shrank 9 → 4 → 2 → 1; seven of eight reached
 *     the local stub once.
 * (6) Segment RN survived restart and delivered without duplicates on 429 and 503. Typical
 *     429 intervals were 60 s without Retry-After and 30 s with Retry-After: 10. Persistent
 *     429 is bounded by SDK defaults (100 retries or 12 h, source-based).
 *
 * Choices, per failure (unknown path or method: 404):
 * - Per-event validation failure: the event is quarantined and the batch answers 200
 *   (`route.success()`), so good events are kept and the bad one is not resent.
 * - Missing or unknown write key: 401 (Android/iOS retry recordings complete; G2 policy
 *   freeze remains a separate decision).
 * - Malformed body (not JSON, no batch array, bad gzip): 400. The pinned SDKs drop the batch.
 * - PostHog live `historical_migration: true` (`historical_migration_not_supported`): 400 with a
 *   PostHog-shaped validation error pointing to `hapsu import posthog`, evaluated after auth.
 * - Body over the size limit, or more events than the batch cap: 413. PostHog RN halves its
 *   batch and resends, the others drop. Segment SDKs cap a batch at 500 KB / 100 events,
 *   so they do not reach it.
 * - `Content-Encoding` or `compression` the shell cannot decode: 415 (no SDK sends one).
 * - Rate limited, on requests (`rate_limited`) or on bytes (`byte_limited`): 429 with
 *   `Retry-After`. All four SDKs retry it. The two codes keep the cause apart in the log.
 * - Events `send()` failed, configuration missing: 503. All four SDKs retry it.
 * - Unexpected exception: 500. Recovery depends on the SDK retry budget.
 * - Key over its daily or hourly byte budget (`quota_exceeded`, src/quota/): 429 with
 *   `Retry-After` = seconds until the spent budget resets, at most 60. A daily refusal lasts
 *   hours and can outlast the SDK retry budgets above. Checkpoint 1 keeps the 60 s cap
 *   with Android/iOS retry evidence available for G2. The error detail identifies the
 *   day or hour budget. This cap does not prevent PostHog RN from dropping events after
 *   its four attempts when the quota refusal persists.
 * - Quota object unreachable and the bounded fail-open allowance spent (`quota_unavailable`):
 *   503 like other transient faults; SDKs retry.
 *
 * On connection loss, both RN SDKs retained the recorded probes through restart and
 * delivered them once after recovery (distinct from HTTP 503).
 */
export const ERROR_STATUS = {
  not_found: 404,
  missing_write_key: 401,
  unknown_write_key: 401,
  missing_webhook_token: 401,
  unknown_webhook_token: 401,
  invalid_webhook_signature: 401,
  malformed_body: 400,
  bad_gzip: 400,
  read_failed: 400,
  historical_migration_not_supported: 400,
  body_too_large: 413,
  output_too_large: 413,
  wire_too_large: 413,
  too_many_events: 413,
  unsupported_encoding: 415,
  rate_limited: 429,
  byte_limited: 429,
  quota_exceeded: 429,
  send_failed: 503,
  quota_unavailable: 503,
  config_error: 503,
  internal_error: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

/** Fixed `Retry-After` for 429: the rate limit period, so the next attempt sees a new window. */
export const RATE_LIMIT_RETRY_AFTER_SECONDS = 10;

/** The body of every error answer: a stable code, never request content. */
export function errorBody(code: ErrorCode): { error: ErrorCode } {
  return { error: code };
}

export interface ErrorResponse {
  readonly status: number;
  readonly body: { readonly error: ErrorCode } | { readonly status: 0; readonly error: string };
}

/**
 * Mixpanel error response policy (brief 6.2 "Mixpanel responses"):
 * - Unknown or missing write key: HTTP 200 with `{"status": 0, "error": "invalid token"}`.
 * - Undecodable whole body (`malformed_body`, `bad_gzip`): HTTP 200 with `{"status": 0, "error": "<code>"}`.
 * - Interrupted upload (`read_failed`): HTTP 400 with `{"status": 0, "error": "read_failed"}`.
 * - Size/batch/encoding caps and rate/quota limits (`413`, `415`, `429`): default status with `{"status": 0, "error": "<code>"}`.
 * - Transient server/config failures (`503`, `500`): unchanged status and `{"error": "<code>"}` body.
 */
export function mixpanelErrorResponse(code: ErrorCode): ErrorResponse {
  const status = ERROR_STATUS[code];
  if (status >= 500) {
    return { status, body: errorBody(code) };
  }
  if (code === "unknown_write_key" || code === "missing_write_key") {
    return { status: 200, body: { status: 0, error: "invalid token" } };
  }
  if (code === "malformed_body" || code === "bad_gzip") {
    return { status: 200, body: { status: 0, error: code } };
  }
  return { status, body: { status: 0, error: code } };
}
