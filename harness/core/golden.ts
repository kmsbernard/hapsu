import { createHash } from "node:crypto";
import { type EventsRow, type IdentityEdgesRow, TABLES } from "@hapsu/schema";
import type { FailureItem, LoadedFixture, RowsFile } from "./types.ts";

export interface GoldenRowDiff {
  readonly fixtureId: string;
  readonly protocol: string;
  readonly senderId: string;
  readonly table: "events" | "identity_edges";
  readonly rowIndex: number;
  readonly column: string;
  readonly before: unknown;
  readonly after: unknown;
  readonly pattern: string;
}

export interface GroupedRowChange {
  readonly table: "events" | "identity_edges";
  readonly column: string;
  readonly pattern: string;
  readonly rowCount: number;
  readonly senders: readonly string[];
  readonly sampleFixture: string;
}

export interface ColumnDistributionEntry {
  readonly protocol: string;
  readonly senderId: string;
  readonly column: string;
  readonly totalRows: number;
  readonly nonNullRows: number;
  readonly fillRatePct: number;
  readonly distinctCount: number;
  readonly samples: readonly string[];
}

export interface RowsUpdateGuardResult {
  readonly ok: boolean;
  readonly unexpectedColumns: readonly string[];
  readonly reason: string;
}

function stableStringify(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

// Derive closed enum columns directly from `@hapsu/schema` `TABLES` (`enum` property, AGENTS.md Schema Rules),
// plus low-cardinality geo/OS columns whose literal values matter in grouped diffs (B2).
const ALL_SCHEMA_FIELDS: readonly { readonly name: string; readonly enum?: readonly string[] }[] = [
  ...TABLES.events.fields,
  ...TABLES.identity_edges.fields,
];
const LITERAL_ENUM_COLUMNS: ReadonlySet<string> = new Set([
  ...ALL_SCHEMA_FIELDS.filter((f) => Array.isArray(f.enum) && f.enum.length > 0).map((f) => f.name),
  "country_code",
  "os_name",
]);

function summarizeValueKind(column: string, value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") return "<number>";
  if (typeof value === "string") {
    return LITERAL_ENUM_COLUMNS.has(column) ? JSON.stringify(value) : "<string>";
  }
  if (Array.isArray(value)) return "<array>";
  return "<object>";
}

/** 8-hex SHA-256 of a before/after pair, so distinct non-enum strings do not share a group. */
function hashTransition(before: unknown, after: unknown): string {
  return createHash("sha256")
    .update(stableStringify(before))
    .update("\0")
    .update(stableStringify(after))
    .digest("hex")
    .slice(0, 8);
}

function isNonEnumString(column: string, value: unknown): boolean {
  return typeof value === "string" && !LITERAL_ENUM_COLUMNS.has(column);
}

function describeTransition(column: string, before: unknown, after: unknown): string {
  const beforeVal = before ?? null;
  const afterVal = after ?? null;
  const base = `${summarizeValueKind(column, beforeVal)} → ${summarizeValueKind(column, afterVal)}`;
  if (isNonEnumString(column, beforeVal) || isNonEnumString(column, afterVal)) {
    return `${base} #${hashTransition(beforeVal, afterVal)}`;
  }
  return base;
}

/**
 * Compares actual normalized rows against a golden `RowsFile` (Layer 3, §7.2 & §7.4).
 * Produces both structured `FailureItem`s (with grouped keys) and detailed `GoldenRowDiff`s.
 */
export function compareGoldenRows(
  fixture: LoadedFixture,
  actual: {
    readonly events: readonly Record<string, unknown>[];
    readonly identityEdges: readonly Record<string, unknown>[];
  },
  expected: RowsFile,
): {
  readonly failures: readonly FailureItem[];
  readonly diffs: readonly GoldenRowDiff[];
  readonly changedColumns: readonly string[];
} {
  const failures: FailureItem[] = [];
  const diffs: GoldenRowDiff[] = [];
  const changedCols = new Set<string>();

  const compareTable = (
    table: "events" | "identity_edges",
    actualRows: readonly Record<string, unknown>[],
    expectedRows: readonly Record<string, unknown>[],
  ): void => {
    if (actualRows.length !== expectedRows.length) {
      const col = `${table}.__row_count__`;
      changedCols.add(col);
      failures.push({
        fixtureId: fixture.id,
        protocol: fixture.protocol,
        senderId: fixture.sender.id,
        check: "golden_rows",
        groupKey: `${table}.__row_count__:${expectedRows.length}->${actualRows.length}`,
        detail: `${table} row count changed from ${expectedRows.length} to ${actualRows.length}`,
      });
    }

    const len = Math.min(actualRows.length, expectedRows.length);
    for (let i = 0; i < len; i++) {
      const actRow = actualRows[i] as Record<string, unknown>;
      const expRow = expectedRows[i] as Record<string, unknown>;
      const keys = new Set([...Object.keys(expRow), ...Object.keys(actRow)]);
      for (const col of [...keys].sort()) {
        const before = expRow[col];
        const after = actRow[col];
        // Treat absent key and `undefined` identically (JSON omits undefined properties).
        if (before === undefined && after === undefined) continue;
        if (stableStringify(before ?? null) === stableStringify(after ?? null)) continue;

        const pattern = describeTransition(col, before, after);
        changedCols.add(table === "events" ? col : `${table}.${col}`);
        diffs.push({
          fixtureId: fixture.id,
          protocol: fixture.protocol,
          senderId: fixture.sender.id,
          table,
          rowIndex: i,
          column: col,
          before: before ?? null,
          after: after ?? null,
          pattern,
        });
        failures.push({
          fixtureId: fixture.id,
          protocol: fixture.protocol,
          senderId: fixture.sender.id,
          check: "golden_rows",
          groupKey: `${table}.${col}:${pattern}`,
          detail: `${table}.${col}: ${pattern} (row ${i})`,
        });
      }
    }
  };

  compareTable(
    "events",
    actual.events,
    expected.events as unknown as readonly Record<string, unknown>[],
  );
  compareTable(
    "identity_edges",
    actual.identityEdges,
    expected.identity_edges as unknown as readonly Record<string, unknown>[],
  );

  return {
    failures,
    diffs,
    changedColumns: [...changedCols].sort(),
  };
}

/** Groups golden row diffs by `(table, column, pattern)` (§7.4 item 3). */
export function summarizeRowChanges(diffs: readonly GoldenRowDiff[]): readonly GroupedRowChange[] {
  const map = new Map<
    string,
    {
      table: "events" | "identity_edges";
      column: string;
      pattern: string;
      rowCount: number;
      senders: Set<string>;
      sampleFixture: string;
    }
  >();

  for (const d of diffs) {
    const key = `${d.table}|${d.column}|${d.pattern}`;
    const existing = map.get(key);
    if (existing) {
      existing.rowCount++;
      existing.senders.add(d.senderId);
    } else {
      map.set(key, {
        table: d.table,
        column: d.column,
        pattern: d.pattern,
        rowCount: 1,
        senders: new Set([d.senderId]),
        sampleFixture: d.fixtureId,
      });
    }
  }

  return [...map.values()]
    .map((g) => ({
      table: g.table,
      column: g.column,
      pattern: g.pattern,
      rowCount: g.rowCount,
      senders: [...g.senders].sort(),
      sampleFixture: g.sampleFixture,
    }))
    .sort((a, b) => b.rowCount - a.rowCount || a.column.localeCompare(b.column));
}

export function formatGroupedRowChanges(changes: readonly GroupedRowChange[]): string {
  if (changes.length === 0) return "(no golden row differences)";
  return changes
    .map((c) => {
      const colName = c.table === "events" ? c.column : `${c.table}.${c.column}`;
      return `${colName}: ${c.pattern}, ${c.rowCount} row(s), senders [${c.senders.join(", ")}], sample ${c.sampleFixture}`;
    })
    .join("\n");
}

/**
 * Enforces the `rows update` guard (§7.4 item 2):
 * - Always requires a non-empty `--reason`.
 * - For non-first-generation updates, every changed column must be listed in `--expect`.
 */
export function validateRowsUpdateGuard(args: {
  readonly changedColumns: readonly string[];
  readonly expectColumns: readonly string[];
  readonly reason: string;
  readonly firstGeneration?: boolean | undefined;
}): RowsUpdateGuardResult {
  if (args.reason.trim().length === 0) {
    return {
      ok: false,
      unexpectedColumns: [],
      reason: "rows update requires a non-empty --reason explaining the change",
    };
  }
  if (args.firstGeneration) {
    return { ok: true, unexpectedColumns: [], reason: "first generation" };
  }
  const expected = new Set(args.expectColumns.map((c) => c.trim()).filter((c) => c.length > 0));
  const unexpected = args.changedColumns.filter((col) => {
    if (expected.has(col)) return false;
    // Allow matching `events.<col>` when user wrote `<col>` or vice versa.
    if (col.startsWith("events.") && expected.has(col.slice("events.".length))) return false;
    if (expected.has(`events.${col}`)) return false;
    return true;
  });

  if (unexpected.length > 0) {
    return {
      ok: false,
      unexpectedColumns: unexpected,
      reason: `Refusing rows update: columns changed outside --expect: [${unexpected.join(", ")}]`,
    };
  }
  return { ok: true, unexpectedColumns: [], reason: "all changed columns match --expect" };
}

/** Computes first-generation per-sender column value distribution (§7.4 item 4). */
export function computeColumnDistribution(
  entries: readonly {
    readonly protocol: string;
    readonly senderId: string;
    readonly events: readonly (EventsRow | Record<string, unknown>)[];
  }[],
): readonly ColumnDistributionEntry[] {
  const bySender = new Map<
    string,
    {
      protocol: string;
      senderId: string;
      rows: Record<string, unknown>[];
      columns: Set<string>;
    }
  >();

  for (const entry of entries) {
    const key = `${entry.protocol}:${entry.senderId}`;
    let bucket = bySender.get(key);
    if (!bucket) {
      bucket = {
        protocol: entry.protocol,
        senderId: entry.senderId,
        rows: [],
        columns: new Set(),
      };
      bySender.set(key, bucket);
    }
    for (const row of entry.events) {
      const rec = row as Record<string, unknown>;
      bucket.rows.push(rec);
      for (const col of Object.keys(rec)) bucket.columns.add(col);
    }
  }

  const out: ColumnDistributionEntry[] = [];
  for (const bucket of bySender.values()) {
    const totalRows = bucket.rows.length;
    if (totalRows === 0) continue;
    for (const col of [...bucket.columns].sort()) {
      let nonNullRows = 0;
      const distinct = new Set<string>();
      const samples: string[] = [];
      for (const row of bucket.rows) {
        const val = row[col];
        if (val === null || val === undefined) continue;
        nonNullRows++;
        const repr =
          typeof val === "object"
            ? `{${Object.keys(val as Record<string, unknown>)
                .slice(0, 4)
                .join(",")}}`
            : String(val).slice(0, 40);
        if (!distinct.has(repr)) {
          distinct.add(repr);
          if (samples.length < 3) samples.push(repr);
        }
      }
      out.push({
        protocol: bucket.protocol,
        senderId: bucket.senderId,
        column: col,
        totalRows,
        nonNullRows,
        fillRatePct: Math.round((nonNullRows / totalRows) * 1000) / 10,
        distinctCount: distinct.size,
        samples,
      });
    }
  }

  return out.sort(
    (a, b) =>
      a.protocol.localeCompare(b.protocol) ||
      a.senderId.localeCompare(b.senderId) ||
      a.column.localeCompare(b.column),
  );
}

/** Formats a Markdown summary table of per-sender column distributions (§7.4 item 4). */
export function formatColumnDistributionMarkdown(dist: readonly ColumnDistributionEntry[]): string {
  const lines = [
    "| Protocol | Sender | Column | Fill % | Distinct | Samples |",
    "|---|---|---|---:|---:|---|",
  ];
  for (const d of dist) {
    const samples = d.samples.map((s) => `\`${s.replace(/\|/g, "\\|")}\``).join(", ");
    lines.push(
      `| ${d.protocol} | ${d.senderId} | \`${d.column}\` | ${d.fillRatePct.toFixed(1)}% (${d.nonNullRows}/${d.totalRows}) | ${d.distinctCount} | ${samples} |`,
    );
  }
  return lines.join("\n");
}

/** Normalizes a RowsFile to clean JSON-serializable shape (strips undefined keys). */
export function toSerializableRowsFile(
  events: readonly Record<string, unknown>[],
  identityEdges: readonly Record<string, unknown>[],
): RowsFile {
  return JSON.parse(
    JSON.stringify({
      events: events as unknown as EventsRow[],
      identity_edges: identityEdges as unknown as IdentityEdgesRow[],
    }),
  ) as RowsFile;
}
