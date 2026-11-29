/**
 * Error response policy (brief 6.2 rule 2).
 *
 * The status decides whether an SDK drops a batch or sends it again, so each one was chosen
 * from what the pinned SDKs do with it (read from their sources; the two Python columns were
 * then confirmed by running the SDKs: apps/ingest/contract/results/):
 *
 * | Status | Segment RN 2.20.5            | segment-analytics-python 2.4.0           | posthog-react-native 4.87 (@posthog/core 1.69) | posthog (Python) 7.91          |
 * |--------|------------------------------|------------------------------------------|------------------------------------------------|--------------------------------|
 * | 2xx    | dequeued                     | done                                     | dequeued (any 2xx)                             | done (only 200)                |
 * | 400    | kept, resent every flush (1) | dropped                                  | dropped                                        | dropped                        |
 * | 401    | kept, resent every flush (1) | dropped                                  | dropped                                        | dropped                        |
 * | 413    | kept, resent every flush (1) | dropped                                  | batch halved and resent; one event → dropped   | dropped                        |
 * | 415    | kept, resent every flush (1) | dropped                                  | dropped                                        | dropped                        |
 * | 429    | kept, resent every flush (1) | Retry-After: re-queued for ≤ 30 min (2)  | 3 retries 3 s apart, then dropped              | 3 retries, backoff (3), drop   |
 * | 503    | kept, resent every flush (1) | Retry-After as 429; else 10 retries (4)  | 3 retries 3 s apart, then dropped              | 3 retries, backoff (3), drop   |
 *
 * (1) `SegmentDestination.sendEvents` dequeues only batches whose response is `ok`; any other
 *     status leaves the events queued for the next flush, with no status distinction, no
 *     backoff and no limit. A revoked key answered 401 is therefore resent forever, as the
 *     brief warns. That is accepted for v0: the request is rejected before any parsing cost
 *     beyond the body read, and is bounded per IP. To be confirmed by the I8 recordings.
 * (2) `max_rate_limit_duration` 1800 s, Retry-After capped at 300 s.
 * (3) `_backoff`: 2^attempt seconds, capped, Retry-After as a minimum. The public client's
 *     default is `max_retries=3` (observed: 4 attempts at 1/2/4 s, or 10 s apart with
 *     Retry-After: 10); the 10 in the SDK source is the internal consumer's default, which
 *     the client never uses. A persistent 429/503 loses the batch after about 7 s.
 * (4) Exponential backoff from 0.5 s, capped at 60 s, within 12 h.
 *
 * Choices, per failure (unknown path or method: 404):
 * - Per-event validation failure: the event is quarantined and the batch answers 200
 *   (`route.success()`), so good events are kept and the bad one is not resent.
 * - Missing or unknown write key: 401 (the brief's choice; Python and PostHog RN drop).
 * - Malformed body (not JSON, no batch array, bad gzip): 400. Every SDK but Segment RN drops
 *   it, which is right: resending the same bytes cannot succeed.
 * - Body over the size limit, or more events than the batch cap: 413. PostHog RN halves its
 *   batch and resends, the others drop. Segment SDKs cap a batch at 500 KB / 100 events,
 *   so they do not reach it.
 * - `Content-Encoding` or `compression` the shell cannot decode: 415 (no SDK sends one).
 * - Rate limited, on requests (`rate_limited`) or on bytes (`byte_limited`): 429 with
 *   `Retry-After`. All four SDKs retry it. The two codes keep the cause apart in the log.
 * - Events `send()` failed, configuration missing: 503. All four SDKs retry it.
 * - Unexpected exception: 500, which every SDK also retries, so a fixed bug loses nothing.
 * - Key over its daily or hourly byte budget (`quota_exceeded`, src/quota/): 429 with
 *   `Retry-After` = seconds until the spent budget resets, at most 60. A daily refusal lasts
 *   hours, so the status must not make SDKs retry in a tight loop: Segment RN resends at its
 *   own flush interval (30 s) as for any status, and delivers once the budget is raised or
 *   resets; segment-analytics-python waits Retry-After between attempts for up to 30 min,
 *   then drops; posthog-react-native retries 3 times 3 s apart and drops; posthog (Python)
 *   retries 3 times Retry-After apart (observed with 10 s) and drops. Every SDK sees an error,
 *   so the app's own error hooks show it. 200-and-drop would stop Segment RN's resends but
 *   lose the batches for good and hide the refusal from the app; 400/413 would make PostHog
 *   RN drop at once or split the batch. The cap of 60 s keeps posthog-python's consumer from
 *   sleeping for hours on one batch; detail says which budget ("day" or "hour").
 * - Quota object unreachable and the bounded fail-open allowance spent (`quota_unavailable`):
 *   503 like other transient faults; SDKs retry.
 */
export const ERROR_STATUS = {
  not_found: 404,
  missing_write_key: 401,
  unknown_write_key: 401,
  malformed_body: 400,
  bad_gzip: 400,
  read_failed: 400,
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
