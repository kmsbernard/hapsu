/**
 * ToolRegistry: tool definitions plus their Zod input schemas, free of transport types so the
 * MCP handler (M4), the `hapsu tool call` CLI and golden tests share it (brief 6.5).
 */

import { z } from "zod";
import { failure } from "./respond.ts";
import { IDENTIFIER, isSqlSafe } from "./sql-text.ts";
import type {
  CacheTtlSeconds,
  Issue,
  ToolContext,
  ToolDefinition,
  ToolResponse,
  ToolUiConfig,
} from "./types.ts";

/** What a client needs to offer a tool: name, description and JSON Schema of the input. */
export interface ToolListing {
  readonly name: string;
  readonly description: string;
  /** JSON Schema (draft 2020-12) of the input as the caller sends it (defaults optional). */
  readonly inputSchema: Record<string, unknown>;
  readonly cacheTtlSeconds: CacheTtlSeconds;
  readonly ui?: ToolUiConfig;
}

export interface ToolCallOptions {
  /**
   * Preserve `ui_meta` on successful responses for the MCP Apps transport. Defaults to false so
   * CLI callers (`hapsu tool call`) and golden snapshots never print or store UI-only data.
   */
  readonly includeUiMeta?: boolean;
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  constructor(tools: readonly ToolDefinition[]) {
    for (const tool of tools) {
      if (this.tools.has(tool.name)) throw new Error(`duplicate tool name: ${tool.name}`);
      this.tools.set(tool.name, tool);
    }
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  list(): ToolListing[] {
    return [...this.tools.values()].map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: z.toJSONSchema(tool.input, { io: "input" }) as Record<string, unknown>,
      cacheTtlSeconds: tool.cacheTtlSeconds,
      ...(tool.ui ? { ui: tool.ui } : {}),
    }));
  }

  /**
   * Validates `input` against the tool's schema and runs it. Never throws: unknown tools,
   * invalid input, a misconfigured context and handler exceptions all become error envelopes.
   */
  async call(
    name: string,
    input: unknown,
    ctx: ToolContext,
    options: ToolCallOptions = {},
  ): Promise<ToolResponse> {
    const tool = this.tools.get(name);
    if (!tool) {
      return failure(
        name,
        "unknown_tool",
        `There is no tool named "${name}".`,
        `Use one of: ${this.names().join(", ")}.`,
      );
    }

    const contextProblem = checkContext(ctx);
    if (contextProblem) {
      return failure(
        name,
        "internal",
        `The server is misconfigured: ${contextProblem}.`,
        "This is not fixable by changing the call: tell the operator.",
      );
    }

    const parsed = tool.input.safeParse(input ?? {});
    if (!parsed.success) {
      const accepted =
        tool.input instanceof z.ZodObject ? Object.keys(tool.input.shape).join(", ") : "";
      const issues = parsed.error.issues.flatMap((issue): Issue[] => {
        const at = issue.path.length > 0 ? `${issue.path.join(".")}.` : "";
        if (issue.code === "unrecognized_keys") {
          return issue.keys.map((key) => ({
            code: issue.code,
            message: `${at}${key}: unknown field (accepted: ${accepted || "none"})`,
          }));
        }
        return [
          {
            code: issue.code,
            message: `${issue.path.length > 0 ? issue.path.join(".") : "(input)"}: ${issue.message}`,
          },
        ];
      });
      return failure(
        name,
        "invalid_input",
        `The input for ${name} is invalid: ${issues.map((i) => i.message).join("; ")}.`,
        "Fix the listed fields and call again. The tool's input schema lists every accepted field.",
        { issues },
      );
    }

    try {
      const response = await tool.handler(parsed.data, ctx);
      if (response.ok && response.ui_meta !== undefined && !options.includeUiMeta) {
        const { ui_meta: _omitted, ...clean } = response;
        return clean;
      }
      return response;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return failure(
        name,
        "internal",
        `The tool failed unexpectedly: ${detail}`,
        "Retry once; if it fails again, use run_sql or report it to the operator.",
        { retryable: true },
      );
    }
  }
}

function checkContext(ctx: ToolContext): string | undefined {
  if (!IDENTIFIER.test(ctx.namespace)) return `namespace must match ${IDENTIFIER.source}`;
  if (!Number.isFinite(ctx.maxScanBytes) || ctx.maxScanBytes <= 0) {
    return "maxScanBytes must be a positive number";
  }
  if (ctx.defaultProjectId !== undefined && !isSqlSafe(ctx.defaultProjectId)) {
    return "defaultProjectId contains a backslash or control character";
  }
  if (Number.isNaN(ctx.now().getTime())) return "the clock returned an invalid date";
  return undefined;
}
