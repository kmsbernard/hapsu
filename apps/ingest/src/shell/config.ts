import { DEFAULT_PRIVACY } from "../adapters/hygiene.ts";
import type { PrivacySettings } from "../adapters/types.ts";
import type { Env } from "../env.ts";
import { DEFAULT_MAX_OUTPUT_BYTES } from "../pipeline/limits.ts";

/** Input limits the HTTP shell enforces before an adapter sees a request. */
export interface ShellLimits {
  /** Body bytes after decompression (brief 6.2 rules 1 and 5: at most 5 MB). */
  maxBodyBytes: number;
  /** Body bytes as received, before decompression. Also checked against `Content-Length`. */
  maxWireBytes: number;
  /** Events in one request, counted by the route's `eventCount` before normalization. */
  maxBatchEvents: number;
  maxOutputBytes: number;
}

/** The brief's ceiling for a decompressed body. Decimal, so below 5 MiB as well. */
export const BODY_BYTES_CEILING = 5_000_000;

export const DEFAULT_SHELL_LIMITS: Readonly<ShellLimits> = Object.freeze({
  maxBodyBytes: BODY_BYTES_CEILING,
  // A JSON body that gzips at all is smaller than this; an incompressible one is never more
  // than a few hundred bytes larger, so the same figure is enough on the wire.
  maxWireBytes: BODY_BYTES_CEILING,
  // Both Segment SDKs and both PostHog SDKs default to at most 100 events per request
  // (RN `maxBatchSize` / `MAX_EVENTS_PER_BATCH`, Python `upload_size`, PostHog `maxBatchSize`,
  // posthog-python `flush_at`). 1,000 leaves room for apps that raise it; at 5 MB it still
  // allows 5 KB per event.
  maxBatchEvents: 1_000,
  maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
});

/** A deployment problem (missing secret, bad var). Answered 503 so SDKs keep the batch. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

/** A positive integer from a `vars` value; absent or empty means `fallback`. */
export function positiveInteger(name: string, value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const n = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new ConfigError(`var ${name} must be a positive integer`);
  }
  return n;
}

/** A finite number in `[0, 1]` from a `vars` value; absent or empty means `fallback`. */
export function unitInterval(name: string, value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const n = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    throw new ConfigError(`var ${name} must be a number between 0 and 1`);
  }
  return n;
}

/**
 * "true" or "false" from a `vars` value. Only a var that is not set at all means `fallback`:
 * an empty one is a mistake like any other, and for a privacy setting a mistake must stop
 * ingestion rather than pick a side.
 */
export function booleanVar(name: string, value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  const text = String(value).trim().toLowerCase();
  if (text === "true") return true;
  if (text === "false") return false;
  // Never guessed: a typo must not silently switch IP collection on or a protection off.
  throw new ConfigError(`var ${name} must be "true" or "false"`);
}

/** The deployment's personal-data settings from the `PRIVACY_*` vars. */
export function privacySettings(env: Env): PrivacySettings {
  return {
    collectIp: booleanVar("PRIVACY_COLLECT_IP", env.PRIVACY_COLLECT_IP, DEFAULT_PRIVACY.collectIp),
    collectUserAgent: booleanVar(
      "PRIVACY_COLLECT_USER_AGENT",
      env.PRIVACY_COLLECT_USER_AGENT,
      DEFAULT_PRIVACY.collectUserAgent,
    ),
    stripUrlQuery: booleanVar(
      "PRIVACY_STRIP_URL_QUERY",
      env.PRIVACY_STRIP_URL_QUERY,
      DEFAULT_PRIVACY.stripUrlQuery,
    ),
  };
}

let cached: { key: string; limits: ShellLimits } | null = null;

/** Limits from `vars`, parsed once per isolate (re-parsed only if the values change). */
export function shellLimits(env: Env): ShellLimits {
  const key = `${env.MAX_BODY_BYTES}|${env.MAX_WIRE_BYTES}|${env.MAX_BATCH_EVENTS}|${env.MAX_OUTPUT_BYTES}`;
  if (cached?.key === key) return cached.limits;
  const limits: ShellLimits = {
    maxOutputBytes: positiveInteger(
      "MAX_OUTPUT_BYTES",
      env.MAX_OUTPUT_BYTES,
      DEFAULT_SHELL_LIMITS.maxOutputBytes,
    ),
    maxBodyBytes: positiveInteger(
      "MAX_BODY_BYTES",
      env.MAX_BODY_BYTES,
      DEFAULT_SHELL_LIMITS.maxBodyBytes,
    ),
    maxWireBytes: positiveInteger(
      "MAX_WIRE_BYTES",
      env.MAX_WIRE_BYTES,
      DEFAULT_SHELL_LIMITS.maxWireBytes,
    ),
    maxBatchEvents: positiveInteger(
      "MAX_BATCH_EVENTS",
      env.MAX_BATCH_EVENTS,
      DEFAULT_SHELL_LIMITS.maxBatchEvents,
    ),
  };
  if (limits.maxBodyBytes > BODY_BYTES_CEILING) {
    throw new ConfigError(`var MAX_BODY_BYTES must not exceed ${BODY_BYTES_CEILING}`);
  }
  cached = { key, limits };
  return limits;
}
