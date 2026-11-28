import type { CleanupContainer } from "./container.ts";
import type { TtlParams } from "./ttl-workflow.ts";

/** Bindings, vars and secrets declared in wrangler.jsonc. */
export interface Env {
  /** Weekly TTL Workflow (src/ttl-workflow.ts). */
  TTL_WORKFLOW: Workflow<TtlParams>;
  /** One Durable Object per Workflow instance; each owns that run's container. */
  CLEANUP_CONTAINER: DurableObjectNamespace<CleanupContainer>;
  /** Secret: R2 Admin Read & Write token. Passed only to the job process; never logged. */
  HAPSU_CATALOG_TOKEN?: string;
  /** Secret: `https://catalog.cloudflarestorage.com/<account>/<bucket>`. */
  HAPSU_CATALOG_URI?: string;
  /** Secret: `<account>_<bucket>`. */
  HAPSU_CATALOG_WAREHOUSE?: string;
  /** Var: Iceberg namespace (default `hapsu`). */
  HAPSU_NAMESPACE?: string;
}

type CleanupEnv = Env;

declare global {
  namespace Cloudflare {
    // Types `env` from `cloudflare:test` and `cloudflare:workers`.
    interface Env extends CleanupEnv {}
  }
}
