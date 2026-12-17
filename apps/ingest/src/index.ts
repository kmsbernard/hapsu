import { Hono } from "hono";
import { cors } from "hono/cors";
import { mixpanelAdapter } from "./adapters/mixpanel/index.ts";
import { posthogAdapter } from "./adapters/posthog/index.ts";
import { revenuecatAdapter } from "./adapters/revenuecat/index.ts";
import { segmentAdapter } from "./adapters/segment/index.ts";
import type { ProtocolAdapter, RequestInfo } from "./adapters/types.ts";
import type { Env } from "./env.ts";
import { handleIngest } from "./shell/ingest.ts";
import { notFoundLogRecord, routeLiterals } from "./shell/not-found.ts";
import { errorBody } from "./shell/responses.ts";

// Durable Object classes exported by hapsu-ingest (wrangler.jsonc `exports`).
export { QuarantineCounters } from "./quarantine/object.ts";
export { WriteKeyQuota } from "./quota/object.ts";

export const ADAPTERS: readonly ProtocolAdapter[] = [
  segmentAdapter,
  posthogAdapter,
  mixpanelAdapter,
  revenuecatAdapter,
];

const app = new Hono<{ Bindings: Env }>();

// Browser SDKs call the ingest host from the site's own origin, so every route answers CORS:
// the preflight (OPTIONS) and the headers that let the page read the response. The request's
// origin is echoed with credentials allowed, because a browser refuses "*" for a request sent
// with credentials. That grants nothing: the Worker sets no cookie and reads none, and the
// write key a browser sends is public by nature.
app.use(
  "*",
  cors({
    origin: (origin) => origin,
    credentials: true,
    allowMethods: ["GET", "POST", "OPTIONS"],
    maxAge: 7200,
  }),
);

app.get("/healthz", (c) => c.json({ ok: true, service: "hapsu-ingest" }));

/** Returns Hono's ExecutionContext when running in Workers/Miniflare, else undefined (direct app.fetch tests). */
function optionalExecutionCtx(c: { executionCtx: unknown }): ExecutionContext | undefined {
  try {
    return c.executionCtx as ExecutionContext;
  } catch {
    return undefined;
  }
}

for (const adapter of ADAPTERS) {
  for (const route of adapter.ingestRoutes) {
    app.on(route.method, route.path, (c) =>
      handleIngest(c.req.raw, c.env, adapter.protocol, route, optionalExecutionCtx(c)),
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

/** Fixed segments of every registered route: the only path text `ingest.not_found` logs. */
export const ROUTE_LITERALS = routeLiterals([
  "/healthz",
  ...ADAPTERS.flatMap((adapter) =>
    [...adapter.ingestRoutes, ...adapter.auxRoutes].map((route) => route.path),
  ),
]);

// Unknown paths and methods: a fixed answer, nothing read. One capped warning (method and a
// path template of route literals, no header, body or query) leaves a trace of a sender
// pointed at a wrong path.
app.notFound((c) => {
  console.warn(notFoundLogRecord(c.req.method, c.req.url, ROUTE_LITERALS));
  return c.json(errorBody("not_found"), 404);
});

export default app;
