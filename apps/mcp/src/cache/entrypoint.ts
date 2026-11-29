/**
 * The cached entrypoint: the only entrypoint with Workers Caching enabled (wrangler.jsonc
 * `exports.ToolResultCache`). The gateway reaches it over ctx.exports after authenticating; it
 * holds no auth logic of its own and trusts only ctx.props, which a public HTTP request cannot
 * set. Anything that is not a well-formed call from the gateway gets an uncacheable 404.
 */

import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../env.ts";
import { toolContextFromEnv } from "../mcp/context.ts";
import { createToolRegistry } from "../tools/index.ts";
import {
  CACHE_VERSION,
  CALL_ID_HEADER,
  type CachedCall,
  cachePath,
  fillToolResult,
} from "./index.ts";

const registry = createToolRegistry();
const NOT_FOUND = () =>
  new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });

function isCachedCall(props: unknown): props is CachedCall {
  if (!props || typeof props !== "object") return false;
  const p = props as Partial<CachedCall>;
  return (
    p.version === CACHE_VERSION &&
    typeof p.tool === "string" &&
    typeof p.namespace === "string" &&
    typeof p.scope === "string" &&
    (p.default_project === null || typeof p.default_project === "string") &&
    "input" in p
  );
}

export class ToolResultCache extends WorkerEntrypoint<Env, unknown> {
  override async fetch(request: Request): Promise<Response> {
    const call = this.ctx.props;
    const callId = request.headers.get(CALL_ID_HEADER);
    if (request.method !== "GET" || !isCachedCall(call) || !callId || callId.length > 64) {
      return NOT_FOUND();
    }
    const tool = registry.get(call.tool);
    // Path and props must describe the same call; only cacheable tools run here.
    if (!tool || tool.cacheTtlSeconds === null) return NOT_FOUND();
    if (new URL(request.url).pathname !== (await cachePath(call))) return NOT_FOUND();

    const base = toolContextFromEnv(this.env, request.signal);
    const { defaultProjectId: _envDefault, ...rest } = base;
    const ctx = {
      ...rest,
      namespace: call.namespace,
      ...(call.default_project !== null ? { defaultProjectId: call.default_project } : {}),
    };
    return fillToolResult(registry, call, callId, ctx);
  }
}
