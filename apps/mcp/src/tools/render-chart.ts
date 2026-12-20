/**
 * render_chart: renders interactive charts (line, bar, stacked_bar, area, heatmap, table, kpi)
 * inside MCP Apps hosts.
 *
 * Primary mode executes read-only `sql` through the exact same guard and EXPLAIN ceiling as
 * `run_sql`, avoiding token duplication and transcription errors while staying useful in text-only
 * hosts. Secondary inline `rows` mode accepts small assistant-provided datasets (≤ 200 rows,
 * ≤ 64 KB) explicitly tagged as `assistant_provided`.
 */

import { z } from "zod";
import { MAX_LIMIT } from "../sql/guard.ts";
import { columnNames, executedQuery, failure, runToolQuery, success } from "./respond.ts";
import { MAX_SQL_LENGTH } from "./run-sql.ts";
import { defineTool, type Issue } from "./types.ts";
import { fitUiArray, UI_META_VERSION, utf8ByteLength } from "./ui-meta.ts";

export const CHART_TYPES = [
  "line",
  "bar",
  "stacked_bar",
  "area",
  "heatmap",
  "table",
  "kpi",
] as const;

export type ChartType = (typeof CHART_TYPES)[number];

export const VALUE_FORMATS = ["number", "percent", "currency"] as const;
export type ValueFormat = (typeof VALUE_FORMATS)[number];

export const MAX_INLINE_ROWS = 200;
export const MAX_INLINE_COLUMNS = 12;
export const MAX_INLINE_CELL_CHARS = 200;
export const MAX_INLINE_BYTES = 64 * 1024;
export const MAX_CHART_SQL_ROWS = 500;

const inlineCellSchema = z.union([
  z.string().max(MAX_INLINE_CELL_CHARS),
  z.number(),
  z.boolean(),
  z.null(),
]);

const kpiItemSchema = z.strictObject({
  label: z.string().min(1).max(60),
  value: z.string().min(1).max(40),
  delta: z.string().min(1).max(32).optional(),
});

export const renderChartInput = z.strictObject({
  title: z.string().min(1, "must not be empty").max(120).describe("Chart title shown to the user."),
  subtitle: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("Optional short subtitle or scope note."),
  chart_type: z
    .enum(CHART_TYPES)
    .describe("Chart layout: line, bar, stacked_bar, area, heatmap, table, or kpi."),
  x: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Column name for the X axis (required for line, bar, stacked_bar, area, heatmap)."),
  y: z
    .array(z.string().min(1).max(128))
    .min(1)
    .max(8)
    .optional()
    .describe(
      "One to eight numeric column names for values (required for line, bar, stacked_bar, area, heatmap).",
    ),
  series: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe(
      "Optional grouping column to split into multiple series (exclusive with multiple y columns; required as Y category for heatmap).",
    ),
  y_format: z
    .enum(VALUE_FORMATS)
    .default("number")
    .describe(
      "Display format for numeric values: number, percent, or currency (USD). percent expects 0–100 values (e.g. 36.9 for 36.9%), not 0–1 fractions.",
    ),
  kpis: z
    .array(kpiItemSchema)
    .min(1)
    .max(8)
    .optional()
    .describe(
      "Optional KPI summary cards shown above the chart (or primary content when chart_type is kpi).",
    ),
  sql: z
    .string()
    .min(1, "must not be empty")
    .max(MAX_SQL_LENGTH, `must be at most ${MAX_SQL_LENGTH} characters`)
    .optional()
    .describe(
      "Primary mode: one read-only SELECT (or WITH ... SELECT) run through the Basin SQL guard and EXPLAIN ceiling.",
    ),
  columns: z
    .array(z.string().min(1).max(128))
    .min(1)
    .max(MAX_INLINE_COLUMNS)
    .optional()
    .describe("Secondary inline mode: column names (must be paired with rows; omit sql)."),
  rows: z
    .array(z.array(inlineCellSchema).max(MAX_INLINE_COLUMNS))
    .max(MAX_INLINE_ROWS)
    .optional()
    .describe(
      `Secondary inline mode: at most ${MAX_INLINE_ROWS} rows (≤ ${MAX_INLINE_BYTES / 1024} KB total), tagged as assistant-provided.`,
    ),
  source_sql: z
    .string()
    .min(1)
    .max(MAX_SQL_LENGTH)
    .optional()
    .describe(
      "Inline mode only: optional SQL shown as unverified reference text in the viewer (never executed).",
    ),
});

export type RenderChartInput = z.output<typeof renderChartInput>;

function isNumericCell(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return false;
    return Number.isFinite(Number(trimmed));
  }
  return false;
}

function validateSpecPreQuery(input: RenderChartInput): Issue[] {
  const issues: Issue[] = [];
  const hasSql = input.sql !== undefined;
  const hasColumns = input.columns !== undefined;
  const hasRows = input.rows !== undefined;
  const hasInline = hasColumns || hasRows;

  if (hasColumns !== hasRows) {
    issues.push({
      code: "invalid_data_source",
      message: "columns and rows must both be provided together for inline mode.",
    });
  }
  if (hasSql && hasInline) {
    issues.push({
      code: "invalid_data_source",
      message: "Provide either sql OR (columns + rows), not both.",
    });
  }
  if (!hasSql && !hasInline) {
    if (input.chart_type !== "kpi" || !input.kpis || input.kpis.length === 0) {
      issues.push({
        code: "invalid_data_source",
        message:
          input.chart_type === "kpi"
            ? "kpi charts need kpis, sql, or (columns + rows)."
            : "Provide sql (recommended) or inline (columns + rows).",
      });
    }
  }
  if (hasSql && input.source_sql !== undefined) {
    issues.push({
      code: "invalid_data_source",
      message: "source_sql is only for inline mode; sql mode already records the executed SQL.",
    });
  }
  if (hasSql && input.kpis !== undefined) {
    issues.push({
      code: "invalid_data_source",
      message:
        "kpis cannot be combined with sql mode (assistant-typed KPI strings must not appear under a Verified Basin SQL badge). Use chart_type: 'kpi' with sql to derive verified KPI cards from row 1, or use inline mode.",
    });
  }

  const needsAxes =
    input.chart_type === "line" ||
    input.chart_type === "bar" ||
    input.chart_type === "stacked_bar" ||
    input.chart_type === "area" ||
    input.chart_type === "heatmap";

  if (needsAxes) {
    if (!input.x) {
      issues.push({ code: "missing_axis", message: `${input.chart_type} charts require x.` });
    }
    if (!input.y || input.y.length === 0) {
      issues.push({ code: "missing_axis", message: `${input.chart_type} charts require y.` });
    }
  }
  if (input.chart_type === "heatmap") {
    if (!input.series) {
      issues.push({
        code: "missing_axis",
        message: "heatmap charts require series (the Y-axis category column).",
      });
    }
    if (input.y && input.y.length !== 1) {
      issues.push({
        code: "invalid_axis",
        message: "heatmap charts require exactly one y column (the cell value).",
      });
    }
  } else if (input.series && input.y && input.y.length > 1) {
    issues.push({
      code: "invalid_axis",
      message:
        "series cannot be combined with multiple y columns; pick either series or multiple y.",
    });
  }

  if (hasColumns && hasRows && input.columns && input.rows) {
    const uniqueCols = new Set(input.columns);
    if (uniqueCols.size !== input.columns.length) {
      issues.push({
        code: "duplicate_columns",
        message: "columns must not contain duplicate names.",
      });
    }
    const expectedLen = input.columns.length;
    const badRow = input.rows.findIndex((row) => row.length !== expectedLen);
    if (badRow !== -1) {
      issues.push({
        code: "row_length_mismatch",
        message: `rows[${badRow}] has ${input.rows[badRow]?.length} values, expected ${expectedLen} to match columns.`,
      });
    }
    const bytes = utf8ByteLength(JSON.stringify({ columns: input.columns, rows: input.rows }));
    if (bytes > MAX_INLINE_BYTES) {
      issues.push({
        code: "inline_too_large",
        message: `Inline columns + rows are ${bytes} bytes (max ${MAX_INLINE_BYTES}). Use sql mode or aggregate first.`,
      });
    }
  }

  return issues;
}

function validateColumnsAgainstData(
  input: RenderChartInput,
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
): Issue[] {
  const issues: Issue[] = [];
  const colIndex = new Map<string, number>();
  for (let i = 0; i < columns.length; i++) {
    const col = columns[i];
    if (col !== undefined && !colIndex.has(col)) colIndex.set(col, i);
  }

  const checkCol = (field: string, name: string | undefined) => {
    if (name !== undefined && !colIndex.has(name)) {
      issues.push({
        code: "unknown_column",
        message: `${field} references "${name}", which is not in columns (${columns.join(", ") || "none"}).`,
      });
    }
  };

  checkCol("x", input.x);
  checkCol("series", input.series);
  for (const yCol of input.y ?? []) {
    checkCol("y", yCol);
  }

  if (issues.length > 0 || rows.length === 0) return issues;

  // Verify every referenced y column contains numeric values (ignore all-null columns only if empty).
  for (const yCol of input.y ?? []) {
    const idx = colIndex.get(yCol);
    if (idx === undefined) continue;
    let nonNull = 0;
    let numeric = 0;
    for (const row of rows) {
      const cell = row[idx];
      if (cell === null || cell === undefined) continue;
      nonNull++;
      if (isNumericCell(cell)) numeric++;
    }
    if (nonNull > 0 && numeric === 0) {
      issues.push({
        code: "non_numeric_y",
        message: `y column "${yCol}" has no numeric values.`,
      });
    }
  }

  return issues;
}

function chartSpec(input: RenderChartInput): Record<string, unknown> {
  return {
    title: input.title,
    ...(input.subtitle ? { subtitle: input.subtitle } : {}),
    chart_type: input.chart_type,
    ...(input.x ? { x: input.x } : {}),
    ...(input.y ? { y: input.y } : {}),
    ...(input.series ? { series: input.series } : {}),
    y_format: input.y_format,
    ...(input.kpis ? { kpis: input.kpis } : {}),
  };
}

export const renderChartTool = defineTool({
  name: "render_chart",
  description:
    "Renders an interactive chart (line, bar, stacked_bar, area, heatmap, table, or kpi) in MCP Apps hosts. " +
    "Preferred mode: pass `sql` (a single read-only SELECT with an __ingest_ts bound on events, executed through " +
    "the same guard and EXPLAIN ceiling as run_sql) so verified rows and scan metrics are returned and plotted " +
    "directly. Secondary inline mode: pass `columns` + `rows` (≤ 200 rows, ≤ 64 KB) for small already-computed " +
    "datasets; inline charts are labeled assistant-provided. Use run_sql for non-visual exploration.",
  input: renderChartInput,
  cacheTtlSeconds: null,
  ui: { view: "chart", visibility: ["model"] },
  async handler(input, ctx) {
    const preIssues = validateSpecPreQuery(input);
    if (preIssues.length > 0) {
      return failure(
        "render_chart",
        "invalid_input",
        `Invalid chart specification: ${preIssues.map((i) => i.message).join(" ")}`,
        "Fix the listed chart fields and call render_chart again.",
        { issues: preIssues },
      );
    }

    const spec = chartSpec(input);

    // Primary mode: execute SQL through runToolQuery.
    if (input.sql !== undefined) {
      const run = await runToolQuery("render_chart", ctx, input.sql);
      if (!run.ok) return run.failure;
      const { result } = run;
      const columns = columnNames(result);
      const colIssues = validateColumnsAgainstData(input, columns, result.rows);
      if (colIssues.length > 0) {
        return failure(
          "render_chart",
          "invalid_input",
          `Chart columns do not match the SQL result: ${colIssues.map((i) => i.message).join(" ")}`,
          "Match x, y and series to the exact column aliases returned by your SELECT, and ensure y columns are numeric.",
          { issues: colIssues, query: { sql: result.sql, stage: "query" } },
        );
      }

      const clipped = result.rows.length > MAX_CHART_SQL_ROWS;
      const chartRows = clipped ? result.rows.slice(0, MAX_CHART_SQL_ROWS) : result.rows;
      const atLimit =
        clipped || (result.limit > 0 && result.rows.length >= Math.min(result.limit, MAX_LIMIT));
      const query = executedQuery(result);
      const notes: string[] = [];
      if (atLimit) {
        notes.push(
          `Chart plotted the first ${chartRows.length} rows; aggregate in SQL for complete series.`,
        );
      }
      if (result.rows.length === 0) {
        notes.push("Query returned 0 rows; the viewer will show an empty state.");
      }

      const uiMeta = fitUiArray(chartRows, (slice, uiTruncated) => ({
        v: UI_META_VERSION,
        view: "chart",
        mode: "sql",
        data_source: "basin_sql",
        spec,
        columns,
        rows: slice,
        total_rows: result.rows.length,
        limit: result.limit,
        ui_truncated: uiTruncated || clipped,
      }));

      return success("render_chart", {
        columns,
        rows: chartRows,
        format: "rows",
        moreRows: atLimit,
        data: {
          mode: "sql",
          data_source: "basin_sql",
          chart: spec,
        },
        warnings: result.warnings,
        notes,
        query,
        uiMeta,
      });
    }

    // Secondary mode: inline rows or KPI-only.
    const columns = input.columns ?? [];
    const rows = input.rows ?? [];
    if (columns.length > 0) {
      const colIssues = validateColumnsAgainstData(input, columns, rows);
      if (colIssues.length > 0) {
        return failure(
          "render_chart",
          "invalid_input",
          `Chart columns do not match inline data: ${colIssues.map((i) => i.message).join(" ")}`,
          "Ensure x, y and series exist in columns and y columns hold numeric values.",
          { issues: colIssues },
        );
      }
    }

    const uiMeta = fitUiArray(rows, (slice, uiTruncated) => ({
      v: UI_META_VERSION,
      view: "chart",
      mode: "inline",
      data_source: "assistant_provided",
      spec,
      columns,
      rows: slice,
      total_rows: rows.length,
      ...(input.source_sql ? { source_sql: input.source_sql } : {}),
      ui_truncated: uiTruncated,
    }));

    return success("render_chart", {
      columns: [],
      rows: [],
      data: {
        mode: "inline",
        data_source: "assistant_provided",
        plotted_rows: rows.length,
        chart: spec,
      },
      notes: [
        "Rendered inline chart (data provided by the assistant, not re-verified by Basin SQL). Use sql mode to plot directly from a query.",
      ],
      query: null,
      uiMeta,
    });
  },
});
