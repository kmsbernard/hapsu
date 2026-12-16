import type { Pipeline } from "cloudflare:pipelines";
import type { QuarantineCounters } from "./quarantine/object.ts";
import type { WriteKeyQuota } from "./quota/object.ts";

/** Bindings declared in wrangler.jsonc. */
export interface Env {
  /** Pipelines stream for `events` rows. */
  EVENTS_STREAM: Pipeline;
  /** Pipelines stream for `identity_edges` rows. */
  IDENTITY_EDGES_STREAM: Pipeline;
  /** Workers Rate Limiting, keyed per write key (see src/shell/rate-limit.ts). */
  KEY_RATE_LIMITER: RateLimit;
  /** Workers Rate Limiting on decompressed body kilobytes per write key (`delta`). */
  KEY_BYTES_LIMITER: RateLimit;
  /** Workers Rate Limiting, keyed per client IP, applied before the body is read. */
  IP_RATE_LIMITER: RateLimit;
  /**
   * Per-write-key byte quota, one object per key hash (src/quota/). Optional in the type so a
   * deployment without it is refused with 503 instead of serving without a spend bound.
   */
  WRITE_KEY_QUOTA?: DurableObjectNamespace<WriteKeyQuota> | undefined;
  /**
   * Instance-wide SQLite Durable Object recording per-reason, per-UTC-day quarantined and
   * discarded event counts (src/quarantine/), read by hapsu-mcp `get_status`. Optional so tests
   * or older deployments without it degrade gracefully without failing ingest.
   */
  QUARANTINE_COUNTERS?: DurableObjectNamespace<QuarantineCounters> | undefined;
  /** Quota budgets from `vars` (src/quota/config.ts). Absent means the default. */
  QUOTA_DAILY_BYTES?: string | number | undefined;
  QUOTA_HOURLY_BYTES?: string | number | undefined;
  /** The largest chunk an isolate reserves; lowered budgets use a smaller one. */
  QUOTA_CHUNK_BYTES?: string | number | undefined;
  /**
   * Plain-text Worker variable (a secret on instances made before 0.1.0-rc.6): JSON object
   * mapping each write key to its project ID (src/shell/keys.ts). Optional in the type so a
   * missing map is handled (503) instead of crashing.
   */
  INGEST_WRITE_KEYS?: string | undefined;
  /**
   * Optional per-source webhook secret: JSON array of `{project, token, signing_secret?}`
   * (src/shell/keys.ts, brief 6.2). Absent means no token matches (401 on webhook routes).
   */
  INGEST_WEBHOOK_REVENUECAT?: string | undefined;
  /** Limits from `vars` (src/shell/config.ts). Absent means the default. */
  MAX_BODY_BYTES?: string | number | undefined;
  MAX_WIRE_BYTES?: string | number | undefined;
  MAX_OUTPUT_BYTES?: string | number | undefined;
  MAX_BATCH_EVENTS?: string | number | undefined;
  /**
   * What personal data is kept, "true" or "false" (src/shell/config.ts). Absent means the
   * default: no IP address, User-Agent kept, URLs kept whole.
   */
  PRIVACY_COLLECT_IP?: string | boolean | undefined;
  PRIVACY_COLLECT_USER_AGENT?: string | boolean | undefined;
  PRIVACY_STRIP_URL_QUERY?: string | boolean | undefined;
  /** Quarantine sample log rate in [0, 1] (src/shell/quarantine.ts). Absent means 0.1. */
  QUARANTINE_SAMPLE_RATE?: string | number | undefined;
}

type IngestEnv = Env;

declare global {
  namespace Cloudflare {
    // Types `env` from `cloudflare:test` and `cloudflare:workers`.
    interface Env extends IngestEnv {}
  }
}
