import { type PeriodKind, periods, type QuotaConfig } from "./config.ts";
import type { ReserveReply, ReserveRequest } from "./object.ts";

/**
 * The isolate's side of the per-key byte quota (config.ts, object.ts).
 *
 * The object is not called per request. Each isolate reserves part of a key's budget and
 * spends it locally; it calls the object again only when a request does not fit in what is
 * left. Concurrent requests of one key in one isolate share one call.
 *
 * How much it reserves adapts to what the isolate spends:
 *
 * - it first asks for FIRST_CHUNK_BYTES (64 KB);
 * - when it comes back within the hour having spent at least half as much as its newest
 *   grant since that grant, its size doubles, up to the chunk of the budgets (config.ts: 8 MB
 *   with the defaults). The size is what it asks for by default; a larger single request or
 *   burst is asked for as below and does not change the size;
 * - when an hour ends, the next request is at most twice what the isolate spent in that hour
 *   (never below the first size);
 * - requests already waiting for the answer are asked for too, up to one chunk, and a request
 *   larger than the current size is asked for exactly.
 *
 * The first size is the chunk itself when the chunk is below 64 KB (budgets under 800 MB a
 * day or 96 MB an hour, or a lower QUOTA_CHUNK_BYTES).
 *
 * So a busy isolate reaches the full chunk after seven more calls and then calls once per
 * chunk (with 5 KB requests, one call per ~1,600 requests). A burst on a new isolate usually
 * takes two round trips instead of one: the first call knows only its own request. A new isolate sending
 * small requests reserves less than twice what it sends plus 64 KB in its first hour; later
 * hours start from the size the previous one justified.
 *
 * Bound. The object counts bytes when it grants them, and a grant expires at the end of the
 * UTC hour it was counted in, so bytes let through on grants never exceed the daily or hourly
 * budget: reserving ahead allows no overshoot, whatever the number of isolates, locations or
 * the request rate. The price is the other way: what an isolate does not spend before its
 * grants expire or it is evicted is lost to the key. Because grants follow what the isolate
 * spends, that loss is small for an isolate with little traffic (at most 64 KB for one that
 * sends less than that), which is the case that used to exhaust a budget: with a fixed 8 MB
 * chunk, PoC 5 saw a 2 GB/day budget spent in 4.57 hours by 46.8 MB of traffic from about 55
 * isolates an hour. The default budgets hold 187,500 first grants an hour and 1,562,500 a day.
 * An isolate whose traffic falls sharply can still lose the unspent part of its last large
 * grant and, in its next active hour, up to one more chunk.
 *
 * Failure (the object errors, is unreachable or takes longer than RESERVE_TIMEOUT_MS). The
 * existing limiters fail open because they are not the bound; this one is, and either pure
 * choice is wrong. Failing closed turns a short object fault into dropped events once the
 * SDKs give up (PostHog's after ~7 s). Failing open without limit removes the bound for as
 * long as the fault lasts. So it fails open for a bounded amount:
 *
 * - an isolate keeps spending what it already holds (counted, so free of risk);
 * - if its last answer for the key was a grant from this or the previous hour, it may let
 *   through one more chunk per key per UTC hour on its own (the emergency allowance), and
 *   reports those bytes as debt on its next successful call, where they are counted. The
 *   allowance is the derived chunk, so with lowered budgets it is smaller too, and a request
 *   larger than the chunk is not let through on it;
 * - otherwise, and once that allowance is spent, it answers 503 `quota_unavailable` (SDKs
 *   retry) and does not call the object again for UNAVAILABLE_BACKOFF_MS.
 *
 * A key whose last answer was a refusal gets no emergency allowance: an attacker who spent a
 * key's budget cannot reopen it by overloading the object. Worst-case overshoot, then, is one
 * chunk per isolate that held a recent grant, per hour of object fault (8 MB x 1,000 isolates
 * = 8 GB, $0.48, per hour), and it is counted afterwards. Every such request is logged at
 * error level with `quota_failed_open` and the error's name.
 *
 * Refusal. A refused isolate answers 429 `quota_exceeded` from memory and asks the object
 * again after RECHECK_MS, so a refused key costs at most one object call per isolate per 10 s
 * and a raised or reset budget applies within that.
 */
export const RESERVE_TIMEOUT_MS = 2_000;
/** What an isolate asks for first, for a key it has not spent a grant of yet. */
export const FIRST_CHUNK_BYTES = 64_000;
export const RECHECK_MS = 10_000;
export const UNAVAILABLE_BACKOFF_MS = 5_000;

/** Calls the key's object. Injected so tests can stand in many isolates and faults. */
export type Reserver = (keyId: string, request: ReserveRequest) => Promise<ReserveReply>;

/** One object call made by this request, for the log line. */
export interface QuotaCall {
  readonly result: "granted" | "refused" | "failed";
  readonly ms: number;
  readonly grantedBytes: number;
  /** Name of what the call threw, or "QuotaTimeout". */
  readonly error?: string;
}

export type QuotaDecision = { readonly source: "local" | "waited" | "rpc" } & (
  | {
      readonly allowed: true;
      readonly call?: QuotaCall;
      /** Let through on the emergency allowance, with the name of the fault. */
      readonly failedOpen?: string;
    }
  | {
      readonly allowed: false;
      readonly reason: "exceeded";
      readonly period: PeriodKind;
      readonly retryAfterSeconds: number;
      readonly call?: QuotaCall;
    }
  | {
      readonly allowed: false;
      readonly reason: "unavailable";
      readonly error: string;
      readonly call?: QuotaCall;
    }
);

interface KeyState {
  /** Granted bytes not yet spent, valid until `expiresAt`. */
  bytes: number;
  expiresAt: number;
  /** What to ask for next: grows while grants are spent, shrinks to what an hour spent. */
  chunk: number;
  /** Bytes granted in the hour ending at `expiresAt`, to know what that hour spent. */
  grantedThisHour: number;
  /** Size of the newest grant applied, 0 once a call fails, is refused or the hour ends. */
  lastGrant: number;
  /** Bytes let through on grants since `lastGrant` was applied. */
  spentSinceGrant: number;
  /** Bytes of the requests of this key being decided right now, the one asking included. */
  demand: number;
  last: "none" | "granted" | "refused";
  /** `expiresAt` of the last grant (the end of the hour it counted in). */
  lastGrantExpiresAt: number;
  refusal: { period: PeriodKind; resetAt: number } | null;
  refusedUntil: number;
  unavailableUntil: number;
  lastError: string;
  /** Emergency allowance left in the hour ending at `emergencyHourEnd`. */
  emergencyBytes: number;
  emergencyHourEnd: number;
  /** Emergency bytes not yet reported to the object. */
  debt: number;
  inflight: Promise<QuotaCall> | null;
  reservationSequence: number;
  /** Newest valid reply applied; a newer transport failure does not supersede a refusal. */
  replySequence: number;
}

const HOUR_MS = 3_600_000;
const MAX_RETRY_AFTER_SECONDS = 60;

export class QuotaGate {
  private readonly keys = new Map<string, KeyState>();

  private readonly firstChunk: number;

  constructor(
    private readonly config: QuotaConfig,
    private readonly now: () => number = Date.now,
    firstChunkBytes: number = FIRST_CHUNK_BYTES,
  ) {
    this.firstChunk = Math.max(1, Math.min(firstChunkBytes, config.chunkBytes));
  }

  /** Lets `bytes` through for the key or says why not. Never throws. */
  async admit(keyId: string, bytes: number, reserve: Reserver): Promise<QuotaDecision> {
    const s = this.state(keyId);
    // Counted while this request is being decided. `finally` runs in the same turn as the
    // return, so a request that was just let through is not asked for by the next one.
    s.demand += bytes;
    try {
      let call: QuotaCall | undefined;
      let source: QuotaDecision["source"] = "local";
      for (;;) {
        const now = this.now();
        if (s.expiresAt <= now) this.expire(s);
        if (s.bytes >= bytes) {
          s.bytes -= bytes;
          s.spentSinceGrant += bytes;
          return { allowed: true, source, ...(call && { call }) };
        }
        if (s.refusal !== null && s.refusedUntil > now) {
          return {
            allowed: false,
            source,
            reason: "exceeded",
            period: s.refusal.period,
            retryAfterSeconds: Math.min(
              MAX_RETRY_AFTER_SECONDS,
              Math.max(1, Math.ceil((s.refusal.resetAt - now) / 1000)),
            ),
            ...(call && { call }),
          };
        }
        if (s.unavailableUntil > now) return { ...this.emergency(s, bytes, now, call), source };
        if (s.inflight !== null) {
          // Another request of this isolate is asking; its answer may cover this one too.
          if (source === "local") source = "waited";
          await s.inflight;
          continue;
        }
        source = "rpc";
        call = await this.reserve(keyId, s, bytes - s.bytes, reserve);
      }
    } finally {
      s.demand -= bytes;
    }
  }

  private state(keyId: string): KeyState {
    let s = this.keys.get(keyId);
    if (!s) {
      s = {
        bytes: 0,
        expiresAt: 0,
        chunk: this.firstChunk,
        grantedThisHour: 0,
        lastGrant: 0,
        spentSinceGrant: 0,
        demand: 0,
        last: "none",
        lastGrantExpiresAt: 0,
        refusal: null,
        refusedUntil: 0,
        unavailableUntil: 0,
        lastError: "",
        emergencyBytes: 0,
        emergencyHourEnd: 0,
        debt: 0,
        inflight: null,
        reservationSequence: 0,
        replySequence: 0,
      };
      this.keys.set(keyId, s);
    }
    return s;
  }

  /**
   * The hour of the held grants is over: what is left of them is lost to the key. The next
   * request is at most twice what the isolate spent in that hour, so an isolate whose traffic
   * fell stops reserving what it no longer spends. It never grows here, nor falls below the
   * first size. Bytes let through on the emergency allowance are not grants and do not count
   * as spent, so after an hour that was mostly an object fault a busy isolate starts smaller
   * than its traffic and grows back, at the cost of a few more calls.
   */
  private expire(s: KeyState): void {
    if (s.grantedThisHour > 0) {
      const spent = s.grantedThisHour - s.bytes;
      s.chunk = Math.max(this.firstChunk, Math.min(s.chunk, 2 * spent));
    }
    s.bytes = 0;
    s.grantedThisHour = 0;
    s.lastGrant = 0;
    s.spentSinceGrant = 0;
  }

  private emergency(
    s: KeyState,
    bytes: number,
    now: number,
    call: QuotaCall | undefined,
  ): QuotaDecision {
    const { hourEnd } = periods(now);
    // Only a key this isolate was granted bytes for in this or the previous hour.
    const eligible = s.last === "granted" && s.lastGrantExpiresAt >= hourEnd - HOUR_MS;
    if (eligible && s.emergencyHourEnd !== hourEnd) {
      s.emergencyHourEnd = hourEnd;
      s.emergencyBytes = this.config.chunkBytes;
    }
    if (eligible && s.emergencyBytes >= bytes) {
      s.emergencyBytes -= bytes;
      s.debt += bytes;
      return { allowed: true, source: "local", failedOpen: s.lastError, ...(call && { call }) };
    }
    return {
      allowed: false,
      source: "local",
      reason: "unavailable",
      error: s.lastError,
      ...(call && { call }),
    };
  }

  /** One object call, shared by the isolate's waiting requests and bounded in time. */
  private reserve(keyId: string, s: KeyState, need: number, reserve: Reserver): Promise<QuotaCall> {
    const started = this.now();
    // Transfer ownership to this RPC. A caller timeout never requeues its debt:
    // another RPC can only report emergency spend accrued after this transfer.
    const debt = s.debt;
    s.debt = 0;
    const sequence = ++s.reservationSequence;
    // Back for more having spent at least half as much as the newest grant since it came: ask
    // for twice as much, up to the chunk of the budgets (config.ts). Not after a failed or
    // refused call, and not when little was spent and the request is simply larger than what
    // is left. What was spent is counted, not what is left: bytes carried over from earlier
    // grants would otherwise keep an isolate at a small size for good.
    if (s.lastGrant > 0 && s.expiresAt > started && s.spentSinceGrant * 2 >= s.lastGrant) {
      s.chunk = Math.min(this.config.chunkBytes, s.chunk * 2);
    }
    // Requests already waiting for this answer are known demand, not a guess: ask for them
    // too, so a burst on a new isolate is not served one small grant at a time. Up to one
    // chunk: a waiting request may still be refused, and its bytes would then sit here
    // unspent while other isolates of the key go without.
    const waiting = Math.min(s.demand - s.bytes, this.config.chunkBytes);
    const request: ReserveRequest = {
      min: need,
      want: Math.max(s.chunk, need, waiting),
      debt,
    };
    // The answer is applied whenever it arrives, even after the timeout: a late grant is
    // counted by the object, so it is used rather than lost.
    const answer = (async (): Promise<QuotaCall> => {
      try {
        const reply = await reserve(keyId, request);
        if (
          !Number.isSafeInteger(reply.granted) ||
          reply.granted < 0 ||
          (reply.granted < need && reply.refused === undefined)
        ) {
          throw new TypeError("bad reserve reply");
        }
        if (sequence === s.reservationSequence) s.unavailableUntil = 0;
        const now = this.now();
        const newestReply = sequence >= s.replySequence;
        if (newestReply) s.replySequence = sequence;
        if (reply.refused !== undefined) {
          if (newestReply) {
            s.lastGrant = 0;
            s.last = "refused";
            s.refusal = { period: reply.refused.period, resetAt: reply.refused.resetAt };
            s.refusedUntil = Math.min(now + RECHECK_MS, reply.refused.resetAt);
          }
          return { result: "refused", ms: now - started, grantedBytes: 0 };
        }
        // Expired late grants must not resurrect an earlier hour or replace newer credit.
        if (reply.expiresAt > now && reply.expiresAt >= s.expiresAt) {
          if (s.expiresAt !== reply.expiresAt) this.expire(s);
          s.expiresAt = reply.expiresAt;
          s.bytes += reply.granted;
          s.grantedThisHour += reply.granted;
          if (newestReply) {
            s.lastGrant = reply.granted;
            s.spentSinceGrant = 0;
          }
        }
        if (newestReply) {
          s.last = "granted";
          s.lastGrantExpiresAt = reply.expiresAt;
          s.refusal = null;
          s.refusedUntil = 0;
        }
        return { result: "granted", ms: now - started, grantedBytes: reply.granted };
      } catch (error) {
        // The underlying RPC, not its caller timeout, returns unacknowledged debt once.
        s.debt += debt;
        const name = error instanceof Error ? error.name : typeof error;
        if (sequence === s.reservationSequence) {
          s.lastError = name;
          s.unavailableUntil = this.now() + UNAVAILABLE_BACKOFF_MS;
          s.lastGrant = 0;
        }
        return { result: "failed", ms: this.now() - started, grantedBytes: 0, error: name };
      }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<QuotaCall>((resolve) => {
      timer = setTimeout(() => {
        if (sequence === s.reservationSequence) {
          s.lastError = "QuotaTimeout";
          s.unavailableUntil = this.now() + UNAVAILABLE_BACKOFF_MS;
          s.lastGrant = 0;
        }
        resolve({
          result: "failed",
          ms: this.now() - started,
          grantedBytes: 0,
          error: "QuotaTimeout",
        });
      }, RESERVE_TIMEOUT_MS);
    });
    const bounded = Promise.race([answer, timeout]).finally(() => {
      clearTimeout(timer);
      if (s.inflight === bounded) s.inflight = null;
    });
    s.inflight = bounded;
    return bounded;
  }
}

let isolateGate: { key: string; gate: QuotaGate } | null = null;

/** The isolate's gate for the current settings (a new one only if the settings change). */
export function isolateQuotaGate(config: QuotaConfig): QuotaGate {
  const key = `${config.dailyBytes}|${config.hourlyBytes}|${config.chunkBytes}`;
  if (isolateGate?.key !== key) isolateGate = { key, gate: new QuotaGate(config) };
  return isolateGate.gate;
}

/** Drops the cached isolate gate (used by tests that rewind fake clocks across the same write key). */
export function clearIsolateQuotaGate(): void {
  isolateGate = null;
}
