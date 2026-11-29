/**
 * McpHandler (brief 6.5): the ToolRegistry served over Streamable HTTP by a stateless MCP
 * server. `createMcpHandler` from `agents/mcp/server` builds a fresh McpServer per request (no
 * Durable Object, no session), answers both the 2026-07-28 stateless protocol and older
 * initialize-based clients, and validates Host/Origin. It only runs after authentication.
 */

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
import type { ToolListing, ToolRegistry } from "../tools/registry.ts";
import { toolContextFromEnv } from "./context.ts";
import { toMcpResult } from "./result.ts";

export const MCP_ROUTE = "/mcp";
export const SERVER_INFO = { name: "hapsu-mcp", version: "0.0.0" } as const;

const INSTRUCTIONS =
  "Read-only product analytics over two Iceberg tables (events, identity_edges). Call get_schema " +
  "first: it lists the columns and the query rules the server enforces.";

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
    const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS });
    for (const listing of listings) {
      server.registerTool(
        listing.name,
        {
          description: listing.description,
          inputSchema: passthroughSchema(listing),
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        },
        async (args: unknown) => {
          const toolCtx = toolContextFromEnv(env, request.signal);
          const started = Date.now();
          const { response, cache } = await callToolCached(registry, listing.name, args, toolCtx, {
            cache: toolCache,
            dataScope: principal.dataScope,
          });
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
              ...(response.ok && response.query && cache?.status !== "hit"
                ? {
                    bytes_scanned: response.query.bytes_scanned,
                    files_scanned: response.query.files_scanned,
                    r2_requests_count: response.query.r2_requests_count,
                    cache_hits: response.query.cache_hits,
                  }
                : {}),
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
