import type { QuarantineCountersNamespace } from "./quarantine/index.ts";

/**
 * Worker bindings for hapsu-mcp. Secrets are set with `wrangler secret put <NAME>` and never
 * appear in wrangler.jsonc or the repository.
 */
export interface Env {
  /** Secret. Cloudflare account that owns the R2 bucket. */
  readonly BASIN_ACCOUNT_ID?: string;
  /** Secret. R2 bucket with the Basin Catalog (events, identity_edges). */
  readonly BASIN_BUCKET?: string;
  /** Secret. API token with Basin SQL read access. */
  readonly BASIN_SQL_TOKEN?: string;
  /**
   * Var. Per-query ceiling, in bytes (decimal string), on EXPLAIN's upper bound: the size of the
   * files left after __ingest_ts pruning, once per table scan. Default 200 GB ($0.50 worst case
   * at $0.0025/GB); see DEFAULT_MAX_SCAN_BYTES in src/sql/guarded.ts for the calibration.
   */
  readonly MAX_SCAN_BYTES?: string;
  /**
   * Secret. Bearer tokens MCP clients may send, separated by commas or whitespace. More than
   * one lets a token be rotated without downtime: add the new one, move clients, remove the
   * old one. Each must be at least 32 characters; shorter values are ignored. Unset or empty
   * means no Bearer client can connect (the server fails closed).
   */
  readonly MCP_AUTH_TOKENS?: string;
  /**
   * Var. Application Audience (AUD) tag of the Cloudflare Access application in front of this
   * Worker. Unset (the default) disables Access authentication. When set, a request Access
   * authenticated for this audience (`ctx.access.aud`) is accepted without a Bearer token.
   */
  readonly ACCESS_AUD?: string;
  /** Var. Iceberg namespace holding `events` and `identity_edges` (default `hapsu`). */
  readonly HAPSU_NAMESPACE?: string;
  /**
   * Var. Hapsu release this Worker was deployed from, reported as MCP `serverInfo.version`.
   * The CLI sets it on every `hapsu init` and `hapsu upgrade`; unset under plain `wrangler`.
   */
  readonly HAPSU_VERSION?: string;
  /** Var. project_id the convenience tools filter on by default. Unset: every project. */
  readonly DEFAULT_PROJECT_ID?: string;
  /**
   * Optional cross-script Durable Object binding to `hapsu-ingest`'s `QuarantineCounters`
   * class (`script_name` points to the instance's ingest Worker). Read-only in `get_status`;
   * absent in CLI `hapsu tool call` or older deployments, where `get_status` degrades gracefully.
   */
  readonly QUARANTINE_COUNTERS?: QuarantineCountersNamespace;
}

type McpEnv = Env;

declare global {
  namespace Cloudflare {
    // Types `env` from `cloudflare:test` and `cloudflare:workers`.
    interface Env extends McpEnv {}
  }
}
