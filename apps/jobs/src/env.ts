import type { GdprContainer, ImportContainer, JobsContainer } from "./container.ts";
import type { GdprParams } from "./gdpr-workflow.ts";
import type { ImportParams } from "./import-workflow.ts";
import type { TtlParams } from "./ttl-workflow.ts";

/** Bindings, vars and secrets declared in wrangler.jsonc. */
export interface Env {
  /** Weekly TTL Workflow (src/ttl-workflow.ts). */
  TTL_WORKFLOW: Workflow<TtlParams>;
  /** Weekly GDPR batch delete (src/gdpr-workflow.ts); started by the scheduled TTL run. */
  GDPR_WORKFLOW: Workflow<GdprParams>;
  /** On-demand history import Workflow (src/import-workflow.ts). */
  IMPORT_WORKFLOW: Workflow<ImportParams>;
  /** One Durable Object per TTL Workflow instance; each owns that run's container. */
  JOBS_CONTAINER: DurableObjectNamespace<JobsContainer>;
  /** One Durable Object per GDPR Workflow instance, on the larger GDPR container. */
  GDPR_CONTAINER: DurableObjectNamespace<GdprContainer>;
  /** One Durable Object per import Workflow instance, on its dedicated container class. */
  IMPORT_CONTAINER: DurableObjectNamespace<ImportContainer>;
  /** Secret: R2 Admin Read & Write token. Passed only to the job process; never logged. */
  HAPSU_CATALOG_TOKEN?: string;
  /** Secret: `https://catalog.cloudflarestorage.com/<account>/<bucket>`. */
  HAPSU_CATALOG_URI?: string;
  /** Secret: `<account>_<bucket>`. */
  HAPSU_CATALOG_WAREHOUSE?: string;
  /** Optional secret: PostHog Personal API Key. Passed ONLY to node-stage exec() calls of a PostHog import; never logged. */
  POSTHOG_API_KEY?: string;
  /**
   * Optional secret: Mixpanel service account, `username:secret`. Passed ONLY to node-stage exec()
   * calls of a Mixpanel import; never logged.
   */
  MIXPANEL_SERVICE_ACCOUNT?: string;
  /**
   * Var: what this Worker can import, comma-separated: the sources, and `mixpanel-profiles` for
   * Mixpanel user profiles. `hapsu import` reads it before it stores a credential, so an outdated
   * Worker never receives one it cannot use.
   */
  HAPSU_IMPORT_SOURCES?: string;
  /** Var: Iceberg namespace (default `hapsu`). */
  HAPSU_NAMESPACE?: string;
}

type JobsEnv = Env;

declare global {
  namespace Cloudflare {
    // Types `env` from `cloudflare:test` and `cloudflare:workers`.
    interface Env extends JobsEnv {}
  }
}
