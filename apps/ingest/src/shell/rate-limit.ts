/**
 * Workers Rate Limiting (brief 6.2 rule 5, 6.8 risk 2: denial of wallet).
 *
 * Three `simple` limiters configured in wrangler.jsonc (the only place the platform takes a
 * limit; `period` is 10 or 60 seconds). Every count is per Cloudflare location, not
 * worldwide, and approximate: a key used from N locations gets N times each allowance.
 *
 * - `IP_RATE_LIMITER`, keyed by client IP, before the body is read: 500 requests / 10 s. The
 *   only limit on requests whose key is missing, malformed or unknown, and a cap on the
 *   decompression one address can cause. Cloudflare advises against IP keys because many
 *   users share an address (mobile carrier NAT), so it is generous.
 * - `KEY_RATE_LIMITER`, keyed by a hash of the resolved write key: 3,000 requests / 10 s.
 * - `KEY_BYTES_LIMITER`, same key, counting decompressed body kilobytes (1 KB = 1,000 bytes)
 *   through `limit({ key, delta })`: 50,000 KB / 10 s = 5 MB/s. Checked after the body is read
 *   and the key resolved, before `normalize` and `send()`. Meant as the wallet bound; see below
 *   for why it is not one.
 *
 * Traffic assumed for one key shared by a whole app: 100k daily users, about 10 active
 * minutes each, one flush per active user every 10 s (posthog-react-native `flushInterval`
 * 10 s; Segment RN flushes every 30 s or 20 events, so it sends fewer requests), 1-2 events
 * of up to 3 KB per request (brief 6.8 payload sizes). That is ~6 M requests and ~30 GB a
 * day, ~70 requests/s and ~350 KB/s on average; with a 3x peak hour, all in one location for
 * a one-country app, ~210 requests/s and ~1 MB/s. The limits leave ~1.4x on requests and
 * ~5x on bytes over that peak.
 *
 * If every limiter held its configured number, the worst case per key, per location, would be:
 *
 * - Requests (the brief's formula): 300 req/s × 5,000,000 B × 86,400 = 129.6 TB/day. The
 *   request limit alone does not bound spend, which is why the byte limit exists.
 * - Bytes: 5 MB/s × 86,400 = 432 GB/day, $43.20/day at the Pipelines price of $0.10 per
 *   uncompressed GB, sink plus transform (≤ $47.52/day with the one-request overshoot a
 *   window allows).
 *
 * They do not hold it. Measured on a deployed instance from one client in one location
 * (November 2026; `scripts/rate-limit-check.ts` repeats it): traffic at 2x a limit was never
 * rejected over 90 s, with a 10 s or a 60 s period; at 8x the IP limit, 7.8x was let through
 * per window (first 429 after 2,843 requests, 7.2 s); at 81x the byte limit, 10-14x was let
 * through, ~61 MB/s, ~5.2 TB/day, ~$520/day, and the allowance grows with the offered rate.
 * The platform documents counts as approximate, per location and eventually consistent, and
 * points to Durable Objects for a strict limit. So these limiters shed floods and protect the
 * Worker; they are not the denial-of-wallet bound the brief asks for (6.8 risk 2).
 *
 * The IP is only passed to the limiter as its key; it is not logged or stored. If a limiter
 * call throws, the request is let through: losing events to a limiter fault is worse than not
 * limiting, which the platform already does loosely. The request log line names the limiter
 * that failed open and the error's name, and is written at error level whatever the status,
 * so a limiter that keeps failing shows up in every query or alert on errors.
 */
export interface LimitOutcome {
  readonly allowed: boolean;
  /** The limiter threw and the request was let through. */
  readonly failedOpen: boolean;
  /** Name of what the limiter threw (never its message, which could quote the key). */
  readonly error?: string;
}

export async function checkLimit(
  limiter: RateLimit,
  key: string,
  delta?: number,
): Promise<LimitOutcome> {
  try {
    const { success } = await limiter.limit(delta === undefined ? { key } : { key, delta });
    return { allowed: success, failedOpen: false };
  } catch (error) {
    return {
      allowed: true,
      failedOpen: true,
      error: error instanceof Error ? error.name : typeof error,
    };
  }
}

/** Unit of `KEY_BYTES_LIMITER`: decimal kilobytes, so 5 MB is 5,000 units. */
export const BYTES_PER_LIMIT_UNIT = 1_000;

/** `delta` for a decompressed body: whole kilobytes, rounded up, at least 1 (a positive integer). */
export function bodyKilobytes(body: Uint8Array): number {
  return Math.max(1, Math.ceil(body.byteLength / BYTES_PER_LIMIT_UNIT));
}

/** Limiter key for a client, from `CF-Connecting-IP` (set by Cloudflare on every request). */
export function ipLimiterKey(headers: Headers): string {
  return `ip:${headers.get("cf-connecting-ip") ?? "unknown"}`;
}
