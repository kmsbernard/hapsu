import { z } from "zod";
import { type EventsRow, type IdentityEdgesRow, TABLES } from "./generated/tables.ts";

export type { EventsRow, IdentityEdgesRow };
export { TABLES };

export type TableName = keyof typeof TABLES;
export type ColumnType = "string" | "timestamp" | "json" | "int32";

/** Personal-data class of a column or JSON path. */
export type PiiClass = keyof typeof PII_CLASSES;

/** What each `pii` value in `TABLES` means. */
export const PII_CLASSES = {
  identifier: "Identifies one person, account or device.",
  quasi_identifier:
    "Does not identify anyone alone, but narrows down who it is when combined with other columns.",
  free_form:
    "Client-supplied content that Hapsu does not inspect; it may hold personal data such as names or e-mail addresses.",
  none: "Holds no personal data.",
} as const;

/** A documented path inside a JSON column, in the Segment dialect all SDK protocols share. */
export interface JsonPathDef {
  /** Dot-separated keys from the column's root, e.g. `os.name`. */
  readonly path: string;
  /** Type the SDKs send. Not validated at ingestion. */
  readonly type: "string" | "number" | "boolean" | "object";
  /** Where a Segment payload carries the value; null when Segment has none. */
  readonly segment: string | null;
  /** Which PostHog key the value is moved from; null when PostHog has none. */
  readonly posthog: string | null;
  /** Which Mixpanel key the value is moved from; null when Mixpanel has none. */
  readonly mixpanel: string | null;
  readonly description: string;
  /** Present only when the path differs from its column's class. */
  readonly pii?: PiiClass;
}

export interface ColumnDef {
  readonly name: string;
  readonly type: ColumnType;
  readonly required: boolean;
  readonly description: string;
  readonly pii: PiiClass;
  /** A realistic value. Examples are per column; together they need not form one real event. */
  readonly example: unknown;
  readonly enum?: readonly string[];
  /** One entry per `enum` value. */
  readonly enumDescriptions?: Readonly<Record<string, string>>;
  /** String columns: maximum length in Unicode code points. Enforced by the row validators. */
  readonly maxLength?: number;
  /** JSON columns: maximum UTF-8 size of the serialized value. Enforced by the ingest Worker. */
  readonly maxBytes?: number;
  /** JSON columns: maximum nesting; the column's own object is depth 1. Enforced by the ingest Worker. */
  readonly maxDepth?: number;
  /** JSON columns: the paths with a documented meaning. */
  readonly paths?: readonly JsonPathDef[];
}

const INT32_MIN = -(2 ** 31);
const INT32_MAX = 2 ** 31 - 1;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function codePointLength(value: string): number {
  let length = 0;
  for (const _ of value) length++;
  return length;
}

function columnSchema(column: ColumnDef): z.ZodType {
  let schema: z.ZodType;
  switch (column.type) {
    case "string":
      if (column.enum) {
        schema = z.enum(column.enum as [string, ...string[]]);
      } else if (column.maxLength !== undefined) {
        const max = column.maxLength;
        // Code points, not UTF-16 units: the unit the adapters count in.
        schema = z.string().refine((value) => codePointLength(value) <= max, "too long");
      } else {
        schema = z.string();
      }
      break;
    case "timestamp":
      // UTC only ("Z" suffix). Pipelines stores microsecond precision.
      schema = z.iso.datetime();
      break;
    case "json":
      schema = z.custom<Record<string, unknown>>(isPlainObject, "expected a JSON object");
      break;
    case "int32":
      schema = z.number().int().min(INT32_MIN).max(INT32_MAX);
      break;
  }
  return column.required ? schema : schema.nullish();
}

function rowSchema<Row>(columns: readonly ColumnDef[]): z.ZodType<Row> {
  const shape = Object.fromEntries(columns.map((c) => [c.name, columnSchema(c)]));
  // Strict: the stream schema is immutable, so an unknown key is always a bug on our side.
  return z.strictObject(shape) as unknown as z.ZodType<Row>;
}

/**
 * Validators that mirror the Pipelines stream schemas. Pipelines accepts a schema-violating
 * record and then drops it silently, so every record must pass these before `send()`.
 */
export const eventsRowSchema = rowSchema<EventsRow>(TABLES.events.fields);
export const identityEdgesRowSchema = rowSchema<IdentityEdgesRow>(TABLES.identity_edges.fields);
