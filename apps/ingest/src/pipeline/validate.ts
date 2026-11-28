import { eventsRowSchema, identityEdgesRowSchema, TABLES, type TableName } from "@hapsu/schema";
import type { SendLimits } from "./limits.ts";

/** Why a row was held back from `send()`. Stable: these strings are log keys. */
export const QUARANTINE_REASONS = [
  /** Fails the stream schema validator (type, required, enum, unknown key). */
  "schema_invalid",
  /** A JSON column nests deeper than `maxJsonDepth` (or is cyclic). */
  "json_too_deep",
  /** A JSON column serializes to more than `maxJsonColumnBytes`. */
  "json_too_large",
  /** `JSON.stringify` throws on the row (for example a BigInt inside a JSON column). */
  "unserializable",
  /** The whole row serializes to more than `maxRowBytes`. */
  "row_too_large",
] as const;

export type QuarantineReason = (typeof QUARANTINE_REASONS)[number];

export type RowCheck =
  | { ok: true; bytes: number }
  | { ok: false; reason: QuarantineReason; detail: string };

const SCHEMAS = {
  events: eventsRowSchema,
  identity_edges: identityEdgesRowSchema,
} as const;

function jsonColumns(table: TableName): readonly string[] {
  const fields: readonly { name: string; type: string }[] = TABLES[table].fields;
  return fields.filter((f) => f.type === "json").map((f) => f.name);
}

const JSON_COLUMNS: Record<TableName, readonly string[]> = {
  events: jsonColumns("events"),
  identity_edges: jsonColumns("identity_edges"),
};

const encoder = new TextEncoder();

/** UTF-8 byte length of a string. */
export function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength;
}

/** Nesting depth of objects and arrays; stops counting once `limit` is exceeded. */
function exceedsDepth(value: unknown, limit: number): boolean {
  const stack: [unknown, number][] = [[value, 1]];
  while (stack.length > 0) {
    const [current, depth] = stack.pop() as [unknown, number];
    if (typeof current !== "object" || current === null) continue;
    if (depth > limit) return true;
    const children = Array.isArray(current) ? current : Object.values(current);
    for (const child of children) stack.push([child, depth + 1]);
  }
  return false;
}

function stringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/**
 * Checks one row against the stream schema and the size limits. `detail` names fields and
 * issue codes only, never values, so it is safe to return to callers.
 */
export function checkRow(table: TableName, row: unknown, limits: SendLimits): RowCheck {
  const parsed = SCHEMAS[table].safeParse(row);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(row)"}: ${issue.code}`)
      .join("; ");
    return { ok: false, reason: "schema_invalid", detail };
  }

  const record = row as Record<string, unknown>;
  for (const column of JSON_COLUMNS[table]) {
    const value = record[column];
    if (value === undefined || value === null) continue;
    if (exceedsDepth(value, limits.maxJsonDepth)) {
      return { ok: false, reason: "json_too_deep", detail: column };
    }
    const json = stringify(value);
    if (json === undefined) return { ok: false, reason: "unserializable", detail: column };
    if (utf8Bytes(json) > limits.maxJsonColumnBytes) {
      return { ok: false, reason: "json_too_large", detail: column };
    }
  }

  // The row goes out as given: absent optional columns stay absent. Pipelines stores a missing
  // key as NULL (measured on a live stream, 2026-11-29), and writing explicit nulls would add
  // about 60% to a small row's bytes, which is what the sink bills.
  const json = stringify(row);
  if (json === undefined) return { ok: false, reason: "unserializable", detail: "(row)" };
  const bytes = utf8Bytes(json);
  if (bytes > limits.maxRowBytes) return { ok: false, reason: "row_too_large", detail: "(row)" };
  return { ok: true, bytes };
}
