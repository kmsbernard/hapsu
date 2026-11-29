import { Hono } from "hono";
import { posthogAdapter } from "./adapters/posthog/index.ts";
import { segmentAdapter } from "./adapters/segment/index.ts";
import type { ProtocolAdapter, RequestInfo } from "./adapters/types.ts";
import type { Env } from "./env.ts";
import { handleIngest } from "./shell/ingest.ts";
import { errorBody } from "./shell/responses.ts";

// The per-key byte quota's Durable Object class (wrangler.jsonc `exports`).
export { WriteKeyQuota } from "./quota/object.ts";

export const ADAPTERS: readonly ProtocolAdapter[] = [segmentAdapter, posthogAdapter];

const app = new Hono<{ Bindings: Env }>();

app.get("/healthz", (c) => c.json({ ok: true, service: "hapsu-ingest" }));

for (const adapter of ADAPTERS) {
  for (const route of adapter.ingestRoutes) {
    app.on(route.method, route.path, (c) =>
      handleIngest(c.req.raw, c.env, adapter.protocol, route),
    );
  }
  // Fixed answers: no body read, no key lookup, no rate limit, no log line.
  for (const route of adapter.auxRoutes) {
    app.on(route.method, route.path, (c) => {
      const url = new URL(c.req.url);
      const info: RequestInfo = {
        method: c.req.method,
        path: url.pathname,
        query: url.searchParams,
        headers: c.req.raw.headers,
      };
      const response = route.respond(info, c.req.param() as Record<string, string>);
      return c.json(response.body, response.status as 200, response.headers);
    });
  }
}

// Unknown paths and methods: a fixed answer, nothing read.
app.notFound((c) => c.json(errorBody("not_found"), 404));

export default app;
