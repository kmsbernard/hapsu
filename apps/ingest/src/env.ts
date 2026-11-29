import type { Pipeline } from "cloudflare:pipelines";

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
   * Worker secret: JSON object mapping each write key to its project ID (src/shell/keys.ts).
   * Optional in the type so a missing secret is handled (503) instead of crashing.
   */
  INGEST_WRITE_KEYS?: string | undefined;
  /** Limits from `vars` (src/shell/config.ts). Absent means the default. */
  MAX_BODY_BYTES?: string | number | undefined;
  MAX_WIRE_BYTES?: string | number | undefined;
  MAX_BATCH_EVENTS?: string | number | undefined;
}

type IngestEnv = Env;

declare global {
  namespace Cloudflare {
    // Types `env` from `cloudflare:test` and `cloudflare:workers`.
    interface Env extends IngestEnv {}
  }
}
