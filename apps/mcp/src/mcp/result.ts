/**
 * Maps ToolRegistry envelopes onto MCP CallToolResults.
 *
 * - One text block holding the envelope as compact JSON: the SQL actually run, elapsed time
 *   and scan metrics, warnings, notes and (for errors) message, hint and issues all reach the
 *   agent in one place. No structuredContent and no outputSchema: clients that pass both to
 *   the model would send every result twice.
 * - Failures set isError: true, so the agent reads them as a tool error it can fix (the MCP
 *   spec's "tool execution error"), not a protocol error. Only an unknown tool name stays a
 *   JSON-RPC error, raised by the SDK before any tool runs.
 * - Results of cached tools carry `cache` ({status, age_seconds, ttl_seconds, lookup_ms}), so a hit is
 *   never mistaken for a fresh query: its `query` metrics describe the run `age_seconds` ago.
 */

import type { CacheInfo } from "../cache/index.ts";
import type { ToolResponse } from "../tools/types.ts";

export interface McpToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError: boolean;
}

export function toMcpResult(response: ToolResponse, cache?: CacheInfo): McpToolResult {
  const body = cache ? { ...response, cache } : response;
  return { content: [{ type: "text", text: JSON.stringify(body) }], isError: !response.ok };
}
