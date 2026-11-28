import { getSchemaTool } from "./get-schema.ts";
import { getStatusTool } from "./get-status.ts";
import { listEventsTool } from "./list-events.ts";
import { listPropertyKeysTool } from "./list-property-keys.ts";
import { ToolRegistry } from "./registry.ts";
import { resolveIdentityTool } from "./resolve-identity.ts";
import { runSqlTool } from "./run-sql.ts";
import type { ToolDefinition } from "./types.ts";

/** The six v0 tools (brief 6.5), in the order clients list them. */
export const V0_TOOLS: readonly ToolDefinition[] = [
  getSchemaTool,
  getStatusTool,
  listEventsTool,
  listPropertyKeysTool,
  resolveIdentityTool,
  runSqlTool,
];

export function createToolRegistry(): ToolRegistry {
  return new ToolRegistry(V0_TOOLS);
}

export { type GuideTopic, schemaGuide } from "./get-schema.ts";
export { type ToolListing, ToolRegistry } from "./registry.ts";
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
  Truncation,
} from "./types.ts";
