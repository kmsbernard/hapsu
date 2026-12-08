import type { Env } from "../env.ts";
import { ConfigError, positiveInteger } from "../shell/config.ts";

/**
 * Per-write-key byte quota: the spend bound of the ingest Worker (brief 6.8 risk 2, work plan
 * 8-11). Budgets count UTF-8 JSON bytes of valid events and edges delivered to streams (about
 * $0.06 per uncompressed GB).
 *
 * Two budgets per key, both fixed UTC windows:
 *
 * - daily, per UTC day: the bound that matters, dollars per day;
 * - hourly, per UTC hour: so one burst cannot spend the whole day at once. Fixed windows allow
 *   two hourly budgets back to back across an hour boundary, 24 GB with the defaults, still
 *   under a quarter of the daily budget.
 *
 * Defaults, from the traffic assumed in rate-limit.ts for one key shared by a whole app (100k
 * daily users, ~30 GB a day, ~1 MB/s in a 3x peak hour, ~3.6 GB in that hour):
 *
 * - daily 100 GB: 3.3x the assumed day. Worst case per key: 100 GB x $0.06 = $6.00 a day
 *   (~$180 a month), plus the bounded fail-open allowance described in gate.ts.
 * - hourly 12 GB: 3.3x the assumed peak hour, ~10x an average hour. Spending the daily budget
 *   takes at least 8.3 hours of sustained abuse.
 * - chunk 8 MB: the most an isolate reserves from the key's Durable Object at a time. It
 *   starts at 64 KB and grows to the chunk as it spends (gate.ts). At the full chunk, ~1,600
 *   requests of 5 KB per call; at 30 GB a day ~3,750 object calls a day per key.
 *
 * The chunk follows the budgets (`chunkBytesFor`). What an isolate reserves and does not
 * spend is lost to the key for that hour, so the number of chunks in a budget bounds how many
 * busy isolates a key's traffic may be spread over. The defaults hold 1,500 chunks an hour
 * and 12,500 a day; a lowered budget keeps those counts by shrinking the chunk instead of
 * keeping 8 MB. PoC 5 measured why: a 2 GB/day budget with fixed 8 MB reservations (250 of
 * them) was spent in 4.57 hours by 46.8 MB of traffic from about 55 isolates an hour.
 *
 * Per deployment through `vars` (QUOTA_DAILY_BYTES, QUOTA_HOURLY_BYTES, and QUOTA_CHUNK_BYTES
 * for the largest chunk), changeable in the dashboard or `wrangler deploy` without a code
 * change; per key through the object's own `budget` table (object.ts), editable in the
 * dashboard's Data Studio. A per-key budget does not change the chunk: isolates derive it from
 * the deployment's vars and never see the object's table.
 */
export interface QuotaConfig {
  /** Bytes per key per UTC day. */
  readonly dailyBytes: number;
  /** Bytes per key per UTC hour. */
  readonly hourlyBytes: number;
  /**
   * The most an isolate asks for at a time (it starts lower: gate.ts); also its fail-open
   * allowance per key per hour. Derived from the two budgets and the largest chunk allowed
   * (`chunkBytesFor`).
   */
  readonly chunkBytes: number;
}

/** How many chunks the default budgets hold: 12 GB / 8 MB an hour, 100 GB / 8 MB a day. */
export const CHUNKS_PER_HOUR = 1_500;
export const CHUNKS_PER_DAY = 12_500;

/**
 * The chunk for a pair of budgets: the largest size that still leaves CHUNKS_PER_HOUR chunks
 * in the hourly budget and CHUNKS_PER_DAY in the daily one, at most `maxChunkBytes` and at
 * least one byte. With the default budgets that is `maxChunkBytes` itself.
 */
export function chunkBytesFor(
  dailyBytes: number,
  hourlyBytes: number,
  maxChunkBytes: number,
): number {
  return Math.max(
    1,
    Math.min(
      maxChunkBytes,
      Math.floor(hourlyBytes / CHUNKS_PER_HOUR),
      Math.floor(dailyBytes / CHUNKS_PER_DAY),
    ),
  );
}

export const DEFAULT_QUOTA: Readonly<QuotaConfig> = Object.freeze({
  dailyBytes: 100_000_000_000,
  hourlyBytes: 12_000_000_000,
  chunkBytes: 8_000_000,
});

/** The per-key bound in dollars a day, at the Pipelines sink price, for messages and docs. */
export const SINK_DOLLARS_PER_GB = 0.06;

let cached: { key: string; config: QuotaConfig } | null = null;

/**
 * Quota settings from `vars`, parsed once per isolate. Throws ConfigError when the Durable
 * Object binding is missing: without it the Worker has no spend bound, so it refuses to serve
 * (503, SDKs keep the batch) instead of serving unbounded.
 */
export function quotaConfig(env: Env): QuotaConfig {
  if (env.WRITE_KEY_QUOTA === undefined) {
    throw new ConfigError(
      "Durable Object binding WRITE_KEY_QUOTA is missing: the per-key byte quota is not deployed",
    );
  }
  const key = `${env.QUOTA_DAILY_BYTES}|${env.QUOTA_HOURLY_BYTES}|${env.QUOTA_CHUNK_BYTES}`;
  if (cached?.key === key) return cached.config;
  const dailyBytes = positiveInteger(
    "QUOTA_DAILY_BYTES",
    env.QUOTA_DAILY_BYTES,
    DEFAULT_QUOTA.dailyBytes,
  );
  const hourlyBytes = positiveInteger(
    "QUOTA_HOURLY_BYTES",
    env.QUOTA_HOURLY_BYTES,
    DEFAULT_QUOTA.hourlyBytes,
  );
  // QUOTA_CHUNK_BYTES is the largest chunk, not the chunk: lowered budgets shrink it.
  const maxChunkBytes = positiveInteger(
    "QUOTA_CHUNK_BYTES",
    env.QUOTA_CHUNK_BYTES,
    DEFAULT_QUOTA.chunkBytes,
  );
  const config: QuotaConfig = {
    dailyBytes,
    hourlyBytes,
    chunkBytes: chunkBytesFor(dailyBytes, hourlyBytes, maxChunkBytes),
  };
  cached = { key, config };
  return config;
}

export type PeriodKind = "day" | "hour";

export interface Periods {
  /** Row keys in the object's `usage` table, e.g. "day:2026-11-29", "hour:2026-11-29T13". */
  readonly day: string;
  readonly hour: string;
  /** Epoch ms at which the current UTC hour and day end. */
  readonly hourEnd: number;
  readonly dayEnd: number;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export function periods(nowMs: number): Periods {
  const iso = new Date(nowMs).toISOString();
  return {
    day: `day:${iso.slice(0, 10)}`,
    hour: `hour:${iso.slice(0, 13)}`,
    hourEnd: (Math.floor(nowMs / HOUR_MS) + 1) * HOUR_MS,
    dayEnd: (Math.floor(nowMs / DAY_MS) + 1) * DAY_MS,
  };
}
