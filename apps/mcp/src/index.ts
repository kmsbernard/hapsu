import { Hono } from "hono";
import { authenticate, type Principal } from "./auth/index.ts";
import type { Env } from "./env.ts";
import { handleMcpRequest, MCP_ROUTE } from "./mcp/server.ts";
import { createToolRegistry } from "./tools/index.ts";

const registry = createToolRegistry();

const app = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();

/** Hono types its context narrower than the runtime's (no `access`, `exports`, ...). */
const runtimeCtx = (c: { executionCtx: unknown }) => c.executionCtx as ExecutionContext;

// The only route reachable without credentials.
app.get("/healthz", (c) => c.json({ ok: true, service: "hapsu-mcp" }));

// Everything else, including unknown paths, needs a credential: authentication runs before
// routing, the MCP transport and the tool cache.
app.use("*", async (c, next) => {
  const result = await authenticate(c.req.raw, c.env, runtimeCtx(c));
  if (!result.ok) return result.response;
  c.set("principal", result.principal);
  await next();
});

app.all(MCP_ROUTE, (c) =>
  handleMcpRequest(c.req.raw, c.env, runtimeCtx(c), {
    registry,
    principal: c.get("principal"),
  }),
);

export default app;

// The cached entrypoint (src/cache/entrypoint.ts), reachable only through ctx.exports.
export { ToolResultCache } from "./cache/entrypoint.ts";
