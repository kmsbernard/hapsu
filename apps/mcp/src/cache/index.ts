/**
 * Metadata cache (brief 6.4/6.5) on Workers Caching, the cache Cloudflare points new Workers at
 * (developers.cloudflare.com/workers/cache/). Successful results of tools that declare
 * cacheTtlSeconds are kept for that long.
 *
 * The cached unit is one tool result, never the HTTP response to an MCP request:
 * - The public `default` entrypoint (auth, MCP transport) has caching disabled in wrangler.jsonc.
 * - After authentication, a tool call becomes a GET to the `ToolResultCache` entrypoint over the
 *   ctx.exports loopback (entrypoint.ts). Only that entrypoint has caching enabled. Its response
 *   body is the tool envelope plus when and by which call it was computed.
 * - Workers Caching keys on entrypoint, path and query, ctx.props and the Worker version, not
 *   on host or request headers (workers/cache/cache-keys/). The call (tool, validated input,
 *   default project, namespace, data scope, CACHE_VERSION) travels as ctx.props and its SHA-256
 *   is the path, so both the platform key and the path separate every call. No credential is
 *   part of either: the loopback request carries no Authorization header.
 * - Only non-empty successes get `Cache-Control: max-age=<ttl>`. Errors and empty successes
 *   (isEmptyResult) get `no-store` and are never stored, so a first event shows up on the next
 *   call instead of after the TTL (#325). An empty result costs one small scan per call.
 * - Hit or fresh is decided by a per-call nonce echoed in the body (`filled_by`), not by response
 *   headers, so a hit is recognised even if Cf-Cache-Status does not reach the caller. A fresh
 *   result reports "miss" when Cf-Cache-Status is present and "unavailable" when it is not
 *   (caching disabled, local dev and Vitest, which do not exercise Workers Caching).
 */

import type { ToolRegistry } from "../tools/registry.ts";
import type { CacheTtlSeconds, ToolContext, ToolResponse, ToolSuccess } from "../tools/types.ts";

/** Bump when the envelope shape or a tool's SQL changes, so old entries stop matching. */
export const CACHE_VERSION = "v2";
/** Header carrying the caller's nonce to the cached entrypoint. Not part of the cache key. */
export const CALL_ID_HEADER = "X-Hapsu-Call-Id";
/** Host of loopback requests. Workers Caching does not key on the host. */
const LOOPBACK_ORIGIN = "https://tool-cache.invalid";

/** What the response says about the cache. Absent for tools that are never cached. */
export type CacheInfo =
  | {
      readonly status: "hit";
      readonly age_seconds: number;
      readonly ttl_seconds: number;
      /** Worker-side duration of the cache lookup I/O in ms (clamped at 0; excludes pure CPU per CF Workers timer rules). */
      readonly lookup_ms: number;
    }
  | {
      readonly status: "miss";
      readonly ttl_seconds: number;
      readonly lookup_ms: number;
    }
  /** No Workers Caching here (disabled, local dev, or it failed): the result is fresh. */
  | { readonly status: "unavailable" };

/** One cacheable call. Sent as the cached entrypoint's ctx.props, so it is part of the key. */
export interface CachedCall {
  readonly version: string;
  readonly tool: string;
  /** The input after validation, with defaults applied. */
  readonly input: unknown;
  /** ToolContext.defaultProjectId: the project scope when the input names none. */
  readonly default_project: string | null;
  readonly namespace: string;
  /** Principal.dataScope of the caller. */
  readonly scope: string;
}

/** Body of a cached entrypoint response. */
export interface FilledResult {
  /** Epoch milliseconds when the tool started running. */
  readonly stored_at: number;
  /** Nonce of the call that computed this result. */
  readonly filled_by: string;
  readonly response: ToolResponse;
}

/** Read-through store: returns the stored result for `call`, or one computed for it now. */
export interface ToolResultCache {
  fetch(
    path: string,
    call: CachedCall,
    callId: string,
  ): Promise<{ readonly body: unknown; readonly cacheStatus: string | null }>;
}

/**
 * Tools whose rows are always present (one per funnel step, time bucket or table) and whose
 * result is empty when this count column is 0 (or NULL) in every row.
 */
const EMPTY_WHEN_ZERO: Readonly<Record<string, string>> = {
  funnel: "users",
  metric_timeseries: "value",
  get_status: "approx_rows",
};

/** Values of one column of a success envelope, from `rows` or from `tsv` (header line first). */
function columnValues(response: ToolSuccess, column: string): readonly unknown[] | null {
  const at = response.columns.indexOf(column);
  if (at < 0) return null;
  if (response.rows) return response.rows.map((row) => row[at]);
  if (response.tsv === undefined) return null;
  return response.tsv
    .split("\n")
    .slice(1)
    .filter((line) => line !== "")
    .map((line) => line.split("\t")[at]);
}

function isZero(value: unknown): boolean {
  return value === null || value === undefined || value === "\\N" || Number(value) === 0;
}

/**
 * The one definition of an empty result (#325): a success with no rows, or, for the tools in
 * EMPTY_WHEN_ZERO, with 0 in that count column of every row. Empty results are never cached.
 */
export function isEmptyResult(response: ToolResponse): boolean {
  if (!response.ok) return false;
  if (response.row_count === 0) return true;
  const column = EMPTY_WHEN_ZERO[response.tool];
  if (column === undefined) return false;
  const values = columnValues(response, column);
  return values !== null && values.every(isZero);
}

/** JSON with object keys sorted at every level, so equal inputs give equal keys. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function cachedCall(
  tool: string,
  input: unknown,
  ctx: { readonly namespace: string; readonly defaultProjectId?: string | undefined },
  scope: string,
): CachedCall {
  return {
    version: CACHE_VERSION,
    tool,
    input,
    default_project: ctx.defaultProjectId ?? null,
    namespace: ctx.namespace,
    scope,
  };
}

/** Path of a call: `/<version>/<tool>/<sha256 of the canonical call>`. */
export async function cachePath(call: CachedCall): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalJson(call)),
  );
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `/${CACHE_VERSION}/${encodeURIComponent(call.tool)}/${hex}`;
}

/**
 * Fill side, run by the cached entrypoint: computes the result and says whether Workers Caching
 * may store it. `ctx` must use the call's namespace and default project.
 */
export async function fillToolResult(
  registry: ToolRegistry,
  call: CachedCall,
  callId: string,
  ctx: ToolContext,
  now: () => number = Date.now,
): Promise<Response> {
  const storedAt = now();
  const response = await registry.call(call.tool, call.input, ctx, { includeUiMeta: true });
  const ttl = registry.get(call.tool)?.cacheTtlSeconds ?? null;
  const body: FilledResult = { stored_at: storedAt, filled_by: callId, response };
  return Response.json(body, {
    headers: {
      "Cache-Control":
        response.ok && ttl !== null && !isEmptyResult(response) ? `max-age=${ttl}` : "no-store",
    },
  });
}

/** Loopback binding factory, as ctx.exports exposes a WorkerEntrypoint class. */
export type EntrypointFactory = (options: { props: CachedCall }) => {
  fetch(request: Request): Promise<Response>;
};

/** ToolResultCache over the ctx.exports loopback to the cached entrypoint. */
export function workersToolCache(entrypoint: EntrypointFactory): ToolResultCache {
  return {
    async fetch(path, call, callId) {
      const res = await entrypoint({ props: call }).fetch(
        new Request(`${LOOPBACK_ORIGIN}${path}`, { headers: { [CALL_ID_HEADER]: callId } }),
      );
      return { body: await res.json(), cacheStatus: res.headers.get("Cf-Cache-Status") };
    },
  };
}

function isFilledResult(value: unknown): value is FilledResult {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<FilledResult>;
  return (
    typeof v.stored_at === "number" &&
    Number.isFinite(v.stored_at) &&
    typeof v.filled_by === "string" &&
    !!v.response &&
    typeof v.response === "object" &&
    typeof (v.response as { ok?: unknown }).ok === "boolean"
  );
}

export interface CachedCallOptions {
  /** undefined: no Workers Caching here. */
  readonly cache: ToolResultCache | undefined;
  readonly dataScope: string;
  /** Epoch milliseconds. Injected for tests. */
  readonly now?: () => number;
}

export interface CachedCallResult {
  readonly response: ToolResponse;
  readonly cache?: CacheInfo;
}

/**
 * ToolRegistry.call through the cache. Callers authenticate first: this function is reached only
 * from an authenticated MCP request, and the cached entrypoint is reached only from here.
 */
export async function callToolCached(
  registry: ToolRegistry,
  name: string,
  input: unknown,
  ctx: ToolContext,
  options: CachedCallOptions,
): Promise<CachedCallResult> {
  const tool = registry.get(name);
  const ttl: CacheTtlSeconds = tool?.cacheTtlSeconds ?? null;
  const callOpts = { includeUiMeta: true } as const;
  if (!tool || ttl === null) return { response: await registry.call(name, input, ctx, callOpts) };

  const parsed = tool.input.safeParse(input ?? {});
  if (!parsed.success) return { response: await registry.call(name, input, ctx, callOpts) };

  const fresh = async (): Promise<CachedCallResult> => ({
    response: await registry.call(name, input, ctx, callOpts),
    cache: UNAVAILABLE,
  });
  if (!options.cache) return fresh();

  const now = options.now ?? Date.now;
  const call = cachedCall(name, parsed.data, ctx, options.dataScope);
  const callId = crypto.randomUUID();
  const started = now();
  let body: unknown;
  let cacheStatus: string | null;
  try {
    ({ body, cacheStatus } = await options.cache.fetch(await cachePath(call), call, callId));
  } catch {
    return fresh();
  }
  const finished = now();
  const lookupMs = Math.max(0, finished - started);
  if (!isFilledResult(body)) return fresh();

  if (body.filled_by === callId) {
    // Computed for this call. Cf-Cache-Status is absent where Workers Caching is not running.
    return {
      response: body.response,
      cache: cacheStatus ? { status: "miss", ttl_seconds: ttl, lookup_ms: lookupMs } : UNAVAILABLE,
    };
  }

  const ageMs = finished - body.stored_at;
  if (body.response.ok && !isEmptyResult(body.response) && ageMs >= 0 && ageMs < ttl * 1000) {
    return {
      response: body.response,
      cache: {
        status: "hit",
        age_seconds: Math.floor(ageMs / 1000),
        ttl_seconds: ttl,
        lookup_ms: lookupMs,
      },
    };
  }
  // A stored entry the cache should not have served (expired by our clock, an error, or empty).
  const rerunStarted = now();
  const response = await registry.call(name, input, ctx, callOpts);
  return {
    response,
    cache: { status: "miss", ttl_seconds: ttl, lookup_ms: Math.max(0, now() - rerunStarted) },
  };
}

const UNAVAILABLE: CacheInfo = { status: "unavailable" };
