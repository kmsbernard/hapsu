import { Hono } from "hono";
import type { Env } from "./env.ts";

export { CleanupContainer, GdprContainer } from "./container.ts";
export { GdprWorkflow } from "./gdpr-workflow.ts";
export { TtlWorkflow } from "./ttl-workflow.ts";

const app = new Hono<{ Bindings: Env }>();

app.get("/healthz", (c) => c.json({ ok: true, service: "hapsu-cleanup" }));

// No `scheduled` handler: the weekly run is the TTL Workflow's own `schedules` (wrangler.jsonc),
// and the scheduled TTL instance starts the GDPR Workflow as its last step.
export default {
  fetch: app.fetch,
} satisfies ExportedHandler<Env>;
