import type { Pipeline } from "cloudflare:pipelines";

/** Bindings declared in wrangler.jsonc. */
export interface Env {
  /** Pipelines stream for `events` rows. */
  EVENTS_STREAM: Pipeline;
  /** Pipelines stream for `identity_edges` rows. */
  IDENTITY_EDGES_STREAM: Pipeline;
}

type IngestEnv = Env;

declare global {
  namespace Cloudflare {
    // Types `env` from `cloudflare:test` and `cloudflare:workers`.
    interface Env extends IngestEnv {}
  }
}
