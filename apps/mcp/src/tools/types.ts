/**
 * Transport-free tool contract. The MCP handler (M4), the `hapsu tool call` CLI and golden
 * tests all call tools through ToolRegistry with these types; nothing here knows about MCP.
 */

import type { z } from "zod";
import type { QuarantineStore } from "../quarantine/index.ts";
import type { QueryEngine } from "../sql/engine.ts";

/** What every tool handler receives besides its validated input. */
export interface ToolContext {
  readonly engine: QueryEngine;
  /** Catalog namespace that holds `events` and `identity_edges` (e.g. "hapsu"). */
  readonly namespace: string;
  /**
   * Project the convenience tools filter on when the caller passes no `project_id`. Unset means
   * every project. project_id is a convenience label, not a security boundary (brief 6.3).
   */
  readonly defaultProjectId?: string;
  /** EXPLAIN scan-byte ceiling for every query a tool runs. */
  readonly maxScanBytes: number;
  /** Clock used for time windows. Injected so generated SQL is reproducible in tests. */
  readonly now: () => Date;
  /** Per-query timeout; the engine clamps it to 30 s. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Optional read-only handle to `hapsu-ingest`'s `QuarantineCounters` DO for `get_status`. */
  readonly quarantineStore?: QuarantineStore;
  /** Why `get_status` has no quarantine counters when `quarantineStore` is absent (e.g. the CLI). */
  readonly quarantineUnavailableReason?: string;
}

/**
 * Cache lifetime a tool declares for M5. null: never cache. Values follow the brief's tool
 * table (6.5): 5, 10 or 15 minutes, or none.
 */
export type CacheTtlSeconds = 300 | 600 | 900 | null;

/** Metadata of the query a tool ran, returned with every result and every engine error. */
export interface ExecutedQuery {
  /** The SQL actually sent to the engine (after the guard's LIMIT rewrite). */
  readonly sql: string;
  readonly elapsed_ms: number;
  readonly bytes_scanned: number | null;
  readonly files_scanned: number | null;
  readonly r2_requests_count: number | null;
  readonly cache_hits: number | null;
  /** EXPLAIN estimate the scan-byte check passed on. */
  readonly estimated_bytes: number | null;
}

export interface Issue {
  readonly code: string;
  readonly message: string;
}

export interface Truncation {
  /** More rows exist (or may exist) than were returned. */
  readonly rows?: true;
  /** Number of cell values shortened to keep the response small. */
  readonly cells?: number;
}

/** View rendered by the single-file MCP App viewer for tools that declare one. */
export type UiViewKind = "chart" | "timeline" | "timeseries" | "funnel";

/** Who may invoke a tool in an MCP Apps host (defaults to ["model"] on the server). */
export type UiVisibility = "model" | "app";

/** Transport-free UI declaration; the MCP layer maps this onto `_meta.ui`. */
export interface ToolUiConfig {
  /** Which view inside `ui://hapsu/viewer.<hash>.html` renders this tool's result. */
  readonly view?: UiViewKind;
  /** Defaults to `["model"]` when omitted, preventing iframe access to arbitrary tools. */
  readonly visibility?: readonly UiVisibility[];
}

/** One envelope for every successful tool call. */
export interface ToolSuccess {
  readonly ok: true;
  readonly tool: string;
  /** "rows": `columns` + `rows`. "tsv": `columns` + `tsv` (header line included). */
  readonly format: "rows" | "tsv";
  readonly columns: readonly string[];
  readonly rows?: readonly (readonly unknown[])[];
  readonly tsv?: string;
  readonly row_count: number;
  readonly truncated: boolean;
  readonly truncation?: Truncation;
  /** Tool-specific derived values (freshness lag, resolved ID set, the schema guide). */
  readonly data?: Readonly<Record<string, unknown>>;
  /** Guard warnings and tool warnings. Always present, often empty. */
  readonly warnings: readonly Issue[];
  /** Short guidance for the next step. */
  readonly notes?: readonly string[];
  /** The query that produced the result. null only for tools that run no SQL (get_schema). */
  readonly query: ExecutedQuery | null;
  /** Earlier queries run before `query` in multi-step tools (e.g. identity lookup in timeline). */
  readonly prior_queries?: readonly ExecutedQuery[];
  /**
   * UI-only payload for MCP Apps (`CallToolResult._meta.hapsu_ui`). Stripped by
   * `ToolRegistry.call()` unless `includeUiMeta: true` is passed, so CLI output, model text
   * envelopes and golden snapshots never include it.
   */
  readonly ui_meta?: Readonly<Record<string, unknown>>;
}

export type ToolErrorCode =
  | "unknown_tool"
  | "invalid_input"
  | "guard_rejected"
  | "scan_limit_exceeded"
  | "scan_estimate_unavailable"
  | "budget_rejected"
  | "invalid_sql"
  | "timeout"
  | "upstream"
  | "auth"
  | "internal";

/** One envelope for every failed tool call. */
export interface ToolFailure {
  readonly ok: false;
  readonly tool: string;
  readonly error: {
    readonly code: ToolErrorCode;
    /** What went wrong. */
    readonly message: string;
    /** What to change before calling again. */
    readonly hint: string;
    /** True when the same call may succeed later unchanged. */
    readonly retryable: boolean;
    /** Field errors for invalid_input, rule violations for guard_rejected. */
    readonly issues?: readonly Issue[];
    readonly details?: Readonly<Record<string, unknown>>;
  };
  /** The SQL that failed, when one was built. Never sent to the engine for guard_rejected. */
  readonly query: { readonly sql: string; readonly stage?: "guard" | "explain" | "query" } | null;
}

export type ToolResponse = ToolSuccess | ToolFailure;

export interface ToolDefinition<Schema extends z.ZodType = z.ZodType> {
  readonly name: string;
  /** Written for an AI agent: when to use the tool and what it returns. */
  readonly description: string;
  readonly input: Schema;
  readonly cacheTtlSeconds: CacheTtlSeconds;
  /** Optional MCP Apps view/visibility config (transport-free). */
  readonly ui?: ToolUiConfig;
  // Method syntax on purpose: it lets a registry hold tools with different input types.
  handler(input: z.output<Schema>, ctx: ToolContext): Promise<ToolResponse>;
}

/** Infers the handler's input type from the schema. */
export function defineTool<Schema extends z.ZodType>(
  tool: ToolDefinition<Schema>,
): ToolDefinition<Schema> {
  return tool;
}
