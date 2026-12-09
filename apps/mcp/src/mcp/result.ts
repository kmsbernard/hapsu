/**
 * Maps ToolRegistry envelopes onto MCP CallToolResults.
 *
 * - One text block holding the envelope as compact JSON (with any `ui_meta` removed): the SQL
 *   actually run, elapsed time and scan metrics, warnings, notes and (for errors) message, hint
 *   and issues all reach the agent in one place. No structuredContent and no outputSchema:
 *   clients that pass both to the model would send every result twice.
 * - UI-only data (`ui_meta`) moves into `CallToolResult._meta.hapsu_ui` so MCP Apps viewers get
 *   rich interactive payloads without growing the model's context window or leaking into CLI output.
 * - Failures set isError: true, so the agent reads them as a tool error it can fix (the MCP
 *   spec's "tool execution error"), not a protocol error.
 * - Results of cached tools carry `cache` ({status, age_seconds, ttl_seconds, lookup_ms}), so a
 *   hit is never mistaken for a fresh query.
 */

import type { CacheInfo } from "../cache/index.ts";
import type { ToolResponse } from "../tools/types.ts";

export interface McpToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError: boolean;
  _meta?: { readonly hapsu_ui: Readonly<Record<string, unknown>> };
}

export function toMcpResult(response: ToolResponse, cache?: CacheInfo): McpToolResult {
  if (response.ok && response.ui_meta !== undefined) {
    const { ui_meta: uiMeta, ...modelEnvelope } = response;
    const body = cache ? { ...modelEnvelope, cache } : modelEnvelope;
    return {
      content: [{ type: "text", text: JSON.stringify(body) }],
      isError: false,
      _meta: { hapsu_ui: uiMeta },
    };
  }
  const body = cache ? { ...response, cache } : response;
  return { content: [{ type: "text", text: JSON.stringify(body) }], isError: !response.ok };
}
