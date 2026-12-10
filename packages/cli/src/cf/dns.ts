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
 * before the first query. The wait never fails the step: when it ends without an answer, the
 * `/healthz` check still runs and decides.
 */

import type { Io } from "../io.ts";

export const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";

/** Pause before the first DoH query: longer than the 3.4 s seen live. */
export const DNS_SETTLE_MS = 5_000;
/** Pauses between DoH queries; the last one repeats. */
const DNS_BACKOFF_MS = [2_000, 3_000, 5_000] as const;
/** Longest wait for the record, the settle pause included. */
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
  | "unavailable";

/** One DoH check. True when the name has an address; throws when DoH gives no usable answer. */
async function hasPublicAddress(io: Io, hostname: string): Promise<boolean> {
  for (const [name, type] of ADDRESS_QUERIES) {
    const res = await io.fetch(
      `${DOH_ENDPOINT}?name=${encodeURIComponent(hostname)}&type=${name}`,
      {
        headers: { accept: "application/dns-json" },
        signal: AbortSignal.timeout(DOH_REQUEST_TIMEOUT_MS),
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
 * Waits until `hostname` has an address in public DNS, for at most `maxWaitMs`. Never throws and
 * never resolves `hostname` on this computer.
 */
export async function waitForPublicDns(
  io: Io,
  hostname: string,
  maxWaitMs: number = DNS_MAX_WAIT_MS,
): Promise<DnsWaitOutcome> {
  const start = io.now().getTime();
  // Pauses are counted as well, so the loop also ends under a clock that does not advance.
  let paused = 0;
  const pause = async (ms: number) => {
    paused += ms;
    await io.sleep(ms);
  };
  let failures = 0;

  await pause(DNS_SETTLE_MS);
  for (let i = 0; ; i++) {
    try {
      if (await hasPublicAddress(io, hostname)) return "visible";
      failures = 0;
    } catch {
      failures++;
      if (failures >= DOH_MAX_FAILURES) {
        await pause(DNS_FALLBACK_MS);
        return "unavailable";
      }
    }
    const delay = DNS_BACKOFF_MS[Math.min(i, DNS_BACKOFF_MS.length - 1)] as number;
    const waited = Math.max(paused, io.now().getTime() - start);
    if (waited + delay > maxWaitMs) return failures > 0 ? "unavailable" : "not_visible";
    await pause(delay);
  }
}
