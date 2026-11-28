import { Hono } from "hono";
import type { Env } from "./env.ts";

export { CleanupContainer } from "./container.ts";
export { TtlWorkflow } from "./ttl-workflow.ts";

const app = new Hono<{ Bindings: Env }>();

app.get("/healthz", (c) => c.json({ ok: true, service: "hapsu-cleanup" }));

// No `scheduled` handler: the weekly run is the TTL Workflow's own `schedules` (wrangler.jsonc).
export default {
  fetch: app.fetch,
} satisfies ExportedHandler<Env>;
