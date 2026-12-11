/**
 * McpHandler (brief 6.5): the ToolRegistry served over Streamable HTTP by a stateless MCP
 * server. `createMcpHandler` from `agents/mcp/server` builds a fresh McpServer per request (no
 * Durable Object, no session), answers both the 2026-07-28 stateless protocol and older
 * initialize-based clients, and validates Host/Origin. It only runs after authentication.
 */

import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import type { Principal } from "../auth/index.ts";
import {
  callToolCached,
  type EntrypointFactory,
  type ToolResultCache,
  workersToolCache,
} from "../cache/index.ts";
import type { Env } from "../env.ts";
import { VIEWER_HTML, VIEWER_URI } from "../generated/viewer-html.ts";
import type { ToolListing, ToolRegistry } from "../tools/registry.ts";
import type { ExecutedQuery, ToolResponse } from "../tools/types.ts";
import { toolContextFromEnv } from "./context.ts";
import { toMcpResult } from "./result.ts";

export const MCP_ROUTE = "/mcp";
/** Reported when the Worker was not deployed by the CLI (`wrangler dev`, tests). */
const DEV_VERSION = "0.0.0";

function serverInfo(env: Env): { name: string; version: string } {
  return { name: "hapsu-mcp", version: env.HAPSU_VERSION?.trim() || DEV_VERSION };
}

const INSTRUCTIONS =
  "Read-only product analytics over two Iceberg tables (events, identity_edges). Call get_schema " +
  "first: it lists the columns and the query rules the server enforces. Use metric_timeseries, " +
  "funnel, get_user_timeline, or render_chart when interactive visual output helps the user.";

const VIEWER_UI_META = {
  csp: { connectDomains: [] as string[], resourceDomains: [] as string[] },
  prefersBorder: true,
};

/**
 * Advertises the registry's JSON Schema in tools/list and passes the arguments through
 * unchanged: ToolRegistry.call validates them and returns a teachable invalid_input error,
 * which the SDK's own validation would replace with a bare protocol error.
 */
function passthroughSchema(listing: ToolListing): StandardSchemaWithJSON<unknown, unknown> {
  const { $schema: _dialect, ...jsonSchema } = listing.inputSchema;
  return {
    "~standard": {
      version: 1,
      vendor: "hapsu",
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: () => jsonSchema, output: () => jsonSchema },
    },
  };
}

/** The cached entrypoint over the ctx.exports loopback, when the runtime provides it. */
function toolResultCache(ctx: ExecutionContext): ToolResultCache | undefined {
  const exports = (ctx as { exports?: { ToolResultCache?: EntrypointFactory } }).exports;
  const entrypoint = exports?.ToolResultCache;
  return typeof entrypoint === "function" ? workersToolCache(entrypoint) : undefined;
}

function sumOptional(values: readonly (number | null)[]): number | null {
  let acc: number | null = null;
  for (const v of values) {
    if (v !== null) acc = (acc ?? 0) + v;
  }
  return acc;
}

/** Sums measured scan metrics across `query` and any `prior_queries` for the request log line. */
function logMetrics(response: ToolResponse): Record<string, number | null> | undefined {
  if (!response.ok) return undefined;
  const queries: ExecutedQuery[] = [
    ...(response.prior_queries ?? []),
    ...(response.query ? [response.query] : []),
  ];
  if (queries.length === 0) return undefined;
  return {
    bytes_scanned: sumOptional(queries.map((q) => q.bytes_scanned)),
    files_scanned: sumOptional(queries.map((q) => q.files_scanned)),
    r2_requests_count: sumOptional(queries.map((q) => q.r2_requests_count)),
    cache_hits: sumOptional(queries.map((q) => q.cache_hits)),
  };
}

export interface McpRequestDeps {
  readonly registry: ToolRegistry;
  readonly principal: Principal;
}

/** Serves one authenticated MCP request. */
export async function handleMcpRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  { registry, principal }: McpRequestDeps,
): Promise<Response> {
  const listings = registry.list();
  const toolCache = toolResultCache(ctx);

  const createServer = () => {
    const server = new McpServer(serverInfo(env), { instructions: INSTRUCTIONS });

    registerAppResource(
      server,
      "Hapsu Interactive Viewer",
      VIEWER_URI,
      {
        description:
          "Self-contained interactive chart and user timeline viewer for Hapsu MCP analytics tools.",
        mimeType: RESOURCE_MIME_TYPE,
        _meta: { ui: VIEWER_UI_META },
      },
      async () => ({
        contents: [
          {
            uri: VIEWER_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: VIEWER_HTML,
            _meta: { ui: VIEWER_UI_META },
          },
        ],
      }),
    );

    for (const listing of listings) {
      // Security default: omit "app" unless a tool explicitly opts in so the sandboxed iframe
      // cannot invoke arbitrary tools such as run_sql through the host bridge.
      const visibility = [...(listing.ui?.visibility ?? ["model"])];
      const uiMeta = listing.ui?.view ? { resourceUri: VIEWER_URI, visibility } : { visibility };

      registerAppTool(
        server,
        listing.name,
        {
          description: listing.description,
          inputSchema: passthroughSchema(listing),
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          _meta: { ui: uiMeta },
        },
        async (args: unknown) => {
          const toolCtx = toolContextFromEnv(env, request.signal);
          const started = Date.now();
          const { response, cache } = await callToolCached(registry, listing.name, args, toolCtx, {
            cache: toolCache,
            dataScope: principal.dataScope,
          });
          const metrics = cache?.status !== "hit" ? logMetrics(response) : undefined;
          // One line per call: no input values (they may hold user IDs), no SQL, no credential.
          console.log(
            JSON.stringify({
              msg: "tool call",
              tool: listing.name,
              principal: `${principal.method}:${principal.id}`,
              ok: response.ok,
              ...(response.ok ? {} : { code: response.error.code }),
              ...(cache ? { cache: cache.status } : {}),
              elapsed_ms: Date.now() - started,
              ...(metrics ?? {}),
            }),
          );
          return toMcpResult(response, cache);
        },
      );
    }
    return server;
  };

  const handler = createMcpHandler(createServer, {
    route: MCP_ROUTE,
    // Non-browser clients only: no CORS headers, and the default Origin check still refuses
    // browser pages from other origins (DNS rebinding).
    corsOptions: false,
    onerror: (error) =>
      console.error(JSON.stringify({ msg: "mcp handler error", error: error.message })),
  });
  return handler(request, env, ctx);
}
