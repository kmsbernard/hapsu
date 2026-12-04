import { Hono } from "hono";
import type { Env } from "./env.ts";

export { GdprContainer, ImportContainer, JobsContainer } from "./container.ts";
export { GdprWorkflow } from "./gdpr-workflow.ts";
export { ImportWorkflow } from "./import-workflow.ts";
export { TtlWorkflow } from "./ttl-workflow.ts";

const app = new Hono<{ Bindings: Env }>();

app.get("/healthz", (c) => c.json({ ok: true, service: "hapsu-jobs" }));

// No `scheduled` handler: the weekly run is the TTL Workflow's own `schedules` (wrangler.jsonc),
// and the scheduled TTL instance starts the GDPR Workflow as its last step.
export default {
  fetch: app.fetch,
} satisfies ExportedHandler<Env>;
