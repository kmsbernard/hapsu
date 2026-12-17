import { funnelTool } from "./funnel.ts";
import { getSchemaTool } from "./get-schema.ts";
import { getStatusTool } from "./get-status.ts";
import { getUserTimelineTool } from "./get-user-timeline.ts";
import { listEventsTool } from "./list-events.ts";
import { listProjectsTool } from "./list-projects.ts";
import { listPropertyKeysTool } from "./list-property-keys.ts";
import { metricTimeseriesTool } from "./metric-timeseries.ts";
import { ToolRegistry } from "./registry.ts";
import { renderChartTool } from "./render-chart.ts";
import { resolveIdentityTool } from "./resolve-identity.ts";
import { runSqlTool } from "./run-sql.ts";
import type { ToolDefinition } from "./types.ts";

/** The six baseline v0 tools (brief 6.5). */
export const V0_TOOLS: readonly ToolDefinition[] = [
  getSchemaTool,
  getStatusTool,
  listEventsTool,
  listPropertyKeysTool,
  resolveIdentityTool,
  runSqlTool,
];

/**
 * All registered tools: baseline, MCP Apps interactive tools (brief 2026-12-05 amendment) and
 * list_projects (#334, outside V0_TOOLS: it has no recorded golden).
 */
export const ALL_TOOLS: readonly ToolDefinition[] = [
  ...V0_TOOLS,
  listProjectsTool,
  renderChartTool,
  getUserTimelineTool,
  metricTimeseriesTool,
  funnelTool,
];

export function createToolRegistry(): ToolRegistry {
  return new ToolRegistry(ALL_TOOLS);
}

export { type GuideTopic, schemaGuide } from "./get-schema.ts";
export { type ToolCallOptions, type ToolListing, ToolRegistry } from "./registry.ts";
export { MAX_CELL_CHARS, toTsv } from "./respond.ts";
export type {
  CacheTtlSeconds,
  ExecutedQuery,
  Issue,
  ToolContext,
  ToolDefinition,
  ToolErrorCode,
  ToolFailure,
  ToolResponse,
  ToolSuccess,
  ToolUiConfig,
  Truncation,
  UiViewKind,
  UiVisibility,
} from "./types.ts";
