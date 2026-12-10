/**
 * Waits for a newly attached Custom Domain to appear in public DNS before anything on this
 * computer looks the name up (issue #188).
 *
 * Cloudflare publishes the record a few seconds after the attach (live 2026-12-10: `NXDOMAIN` at
 * 0.2 s, published by 3.4 s), and the zone lets resolvers keep `NXDOMAIN` for up to 1800 s. A
 * `/healthz` request sent too early can therefore make the name look missing for 30 minutes.
 *
 * The check is DNS over HTTPS through the injected `io.fetch`, so this computer only ever resolves
 * the DoH server's own name. The DoH resolver caches `NXDOMAIN` too, which is why there is a pause
 * before the first query. This is best effort: a limit shorter than that pause leaves no room for
 * a query, and a domain that was already attached is not waited for. The wait never fails the step: when it ends without an answer, the
 * `/healthz` check still runs and decides.
 */

import type { Io } from "../io.ts";

export const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";

/** Pause before the first DoH query: longer than the 3.4 s seen live. */
export const DNS_SETTLE_MS = 5_000;
/** Pauses between DoH queries; the last one repeats. */
const DNS_BACKOFF_MS = [2_000, 3_000, 5_000] as const;
/** Longest wait in total: every pause and every request. */
export const DNS_MAX_WAIT_MS = 60_000;
/** Per-request limit, so a silently dropped connection cannot stall the step. */
const DOH_REQUEST_TIMEOUT_MS = 5_000;
/** DoH failures in a row after which the check is treated as blocked. */
const DOH_MAX_FAILURES = 2;
/** Extra pause instead of the check when DoH cannot be used. */
export const DNS_FALLBACK_MS = 10_000;

const NOERROR = 0;
const NXDOMAIN = 3;
/** Address record types, as the DNS numbers the JSON answer carries. */
const ADDRESS_QUERIES = [
  ["A", 1],
  ["AAAA", 28],
] as const;

export type DnsWaitOutcome =
  /** Public DNS returned an address. */
  | "visible"
  /** DoH answered, but without an address, until the limit. */
  | "not_visible"
  /** DoH could not be used (offline, blocked, proxy page, resolver error). */
  | "unavailable"
  /** The time limit left no room for a query. */
  | "not_checked";

/**
 * One DoH check. True when the name has an address; throws when DoH gives no usable answer.
 * `remaining` is the time left in ms: no request starts, or runs on, after it is used up.
 */
async function hasPublicAddress(
  io: Io,
  hostname: string,
  remaining: () => number,
): Promise<boolean> {
  for (const [name, type] of ADDRESS_QUERIES) {
    const budget = remaining();
    if (budget <= 0) return false;
    const res = await io.fetch(
      `${DOH_ENDPOINT}?name=${encodeURIComponent(hostname)}&type=${name}`,
      {
        headers: { accept: "application/dns-json" },
        signal: AbortSignal.timeout(Math.min(DOH_REQUEST_TIMEOUT_MS, budget)),
      },
    );
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`DNS over HTTPS: HTTP ${res.status}`);
    }
    const body = (await res.json()) as {
      Status?: unknown;
      Answer?: readonly { readonly type?: unknown }[];
    } | null;
    if (body?.Status === NXDOMAIN) return false;
    if (body?.Status !== NOERROR) throw new Error("DNS over HTTPS: no usable answer");
    if (Array.isArray(body.Answer) && body.Answer.some((a) => a?.type === type)) return true;
  }
  return false;
}

/**
 * Waits until `hostname` has an address in public DNS. `maxWaitMs` is one limit for all pauses
 * and requests together; with 0 it returns at once. Never throws and never resolves `hostname`
 * on this computer.
 */
export async function waitForPublicDns(
  io: Io,
  hostname: string,
  maxWaitMs: number = DNS_MAX_WAIT_MS,
): Promise<DnsWaitOutcome> {
  const budget = Math.max(0, maxWaitMs);
  const start = io.now().getTime();
  // Pauses are counted as well, so the loop also ends under a clock that does not advance.
  let paused = 0;
  const remaining = () => budget - Math.max(paused, io.now().getTime() - start);
  const pause = async (ms: number) => {
    const clamped = Math.min(ms, remaining());
    if (clamped <= 0) return;
    paused += clamped;
    await io.sleep(clamped);
  };

  let failures = 0;
  let outcome: DnsWaitOutcome = "not_checked";
  await pause(DNS_SETTLE_MS);
  for (let i = 0; remaining() > 0; i++) {
    try {
      if (await hasPublicAddress(io, hostname, remaining)) return "visible";
      failures = 0;
      outcome = "not_visible";
    } catch {
      failures++;
      // A request cut off by the limit does not undo an earlier answer.
      if (outcome === "not_checked") outcome = "unavailable";
      if (failures >= DOH_MAX_FAILURES) {
        await pause(DNS_FALLBACK_MS);
        return "unavailable";
      }
    }
    await pause(DNS_BACKOFF_MS[Math.min(i, DNS_BACKOFF_MS.length - 1)] as number);
  }
  return outcome;
}
