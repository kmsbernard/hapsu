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
  /** Var. EXPLAIN scan-byte ceiling for agent queries, in bytes (decimal string). */
  readonly MAX_SCAN_BYTES?: string;
}
