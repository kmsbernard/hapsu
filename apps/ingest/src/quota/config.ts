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
 * - chunk 8 MB: what an isolate reserves from the key's Durable Object at a time (gate.ts).
 *   ~1,600 requests of 5 KB per call; at 30 GB a day ~3,750 object calls a day per key.
 *
 * Per deployment through `vars` (QUOTA_DAILY_BYTES, QUOTA_HOURLY_BYTES, QUOTA_CHUNK_BYTES),
 * changeable in the dashboard or `wrangler deploy` without a code change; per key through the
 * object's own `budget` table (object.ts), editable in the dashboard's Data Studio.
 */
export interface QuotaConfig {
  /** Bytes per key per UTC day. */
  readonly dailyBytes: number;
  /** Bytes per key per UTC hour. */
  readonly hourlyBytes: number;
  /** Bytes an isolate asks for at a time; also its fail-open allowance per key per hour. */
  readonly chunkBytes: number;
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
  const config: QuotaConfig = {
    dailyBytes: positiveInteger(
      "QUOTA_DAILY_BYTES",
      env.QUOTA_DAILY_BYTES,
      DEFAULT_QUOTA.dailyBytes,
    ),
    hourlyBytes: positiveInteger(
      "QUOTA_HOURLY_BYTES",
      env.QUOTA_HOURLY_BYTES,
      DEFAULT_QUOTA.hourlyBytes,
    ),
    chunkBytes: positiveInteger(
      "QUOTA_CHUNK_BYTES",
      env.QUOTA_CHUNK_BYTES,
      DEFAULT_QUOTA.chunkBytes,
    ),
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
