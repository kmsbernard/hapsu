import { SELF } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { vi } from "vitest";
import day0Report from "../../../../docs/day0-smoke-report.json";
import { guardSql } from "../../src/sql/guard.ts";

/** MCP_AUTH_TOKENS in vitest.config.ts: the current token and the one being rotated in. */
export const TOKEN = "tok-current-6b1f0c9e2d7a4c58b3e91f06a2d4c7e8";
export const NEXT_TOKEN = "tok-next-0f3a9d2c7b6e4a1f8c5d2e9b7a6f3c10";
export const BASIN_TOKEN = "basin-secret-9d8c7b6a5f4e3d2c1b0a";
export const SECRETS = [TOKEN, NEXT_TOKEN, BASIN_TOKEN];

/** A custom domain, where the Cache API works. */
export const HOST = "https://mcp.hapsu.test";
export const WORKERS_DEV_HOST = "https://hapsu-mcp.example.workers.dev";

/** Requests to the Worker under test (the default export, in this isolate). */
export function worker(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  // Real requests always carry Host; the MCP handler checks it on workers.dev.
  if (!request.headers.has("Host")) request.headers.set("Host", new URL(request.url).host);
  return SELF.fetch(request);
}

type Day0Result = { id: number; details: Record<string, unknown> };
const EXPLAIN_SAMPLE = (day0Report.results as unknown as Day0Result[]).find((r) => r.id === 1)
  ?.details.explain_full_sample;

export interface BasinCall {
  readonly sql: string;
  readonly authorization: string | null;
}

export type BasinResponder = (sql: string) => Response | undefined;

/**
 * Intercepts Basin SQL REST calls made by the Worker (it shares this isolate, so a global fetch
 * spy reaches it). EXPLAIN gets the Day 0 sample plan (12 KB, one scan node), repeated once per
 * table scan the query implies so the plan accounts for every scan; queries get `respond(sql)`
 * or an empty result with fixed metrics.
 */
export function mockBasin(respond: BasinResponder = () => undefined) {
  const calls: BasinCall[] = [];
  const real = globalThis.fetch;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (!request.url.startsWith("https://api.sql.cloudflarestorage.com/")) return real(request);
    const { query } = (await request.json()) as { query: string };
    calls.push({ sql: query, authorization: request.headers.get("Authorization") });
    if (query.startsWith("EXPLAIN FORMAT JSON ")) return explainSample(query);
    return respond(query) ?? basinRows([]);
  });
  return {
    calls,
    spy,
    /** Queries actually run (EXPLAINs excluded). */
    queries: () => calls.filter((c) => !c.sql.startsWith("EXPLAIN ")).map((c) => c.sql),
  };
}

function explainSample(query: string): Response {
  const sample = EXPLAIN_SAMPLE as { result: { rows: unknown[] } };
  const scans = guardSql(query.slice("EXPLAIN FORMAT JSON ".length)).tableScans ?? 1;
  const rows = Array.from({ length: Math.max(1, scans) }, () => sample.result.rows).flat();
  return Response.json({ ...sample, result: { ...sample.result, rows } });
}

export function basinRows(rows: Record<string, unknown>[], bytesScanned = 2048): Response {
  return Response.json({
    result: {
      rows,
      metrics: {
        bytes_scanned: bytesScanned,
        files_scanned: 2,
        r2_requests_count: 3,
        cache_hits: 0,
      },
    },
    success: true,
    errors: [],
    messages: [],
  });
}

export function basinError(status: number, code: number, message: string): Response {
  return Response.json(
    { result: null, success: false, errors: [{ code, message }], messages: [] },
    { status },
  );
}

/** A connected MCP SDK client that talks to the Worker through `worker()`. */
export async function connectClient(
  options: { token?: string; host?: string; headers?: Record<string, string> } = {},
): Promise<Client> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`;
  const transport = new StreamableHTTPClientTransport(new URL(`${options.host ?? HOST}/mcp`), {
    requestInit: { headers },
    fetch: (url, init) => worker(String(url), init),
  });
  const client = new Client({ name: "hapsu-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

/** The envelope inside a CallToolResult's single text block. */
export function envelope(result: unknown): Record<string, unknown> & {
  ok: boolean;
  cache?: { status: string; age_seconds?: number; ttl_seconds?: number; lookup_ms?: number };
} {
  const content = (result as { content: { type: string; text: string }[] }).content;
  if (content.length !== 1 || content[0]?.type !== "text") {
    throw new Error(`expected one text block, got ${JSON.stringify(content)}`);
  }
  return JSON.parse(content[0].text);
}

/** Every console line written during `fn`, joined, for secret scans. */
export function captureConsole() {
  const lines: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    });
  }
  return lines;
}
