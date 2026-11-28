import { z } from "zod";
import { type EventsRow, type IdentityEdgesRow, TABLES } from "./generated/tables.ts";

export type { EventsRow, IdentityEdgesRow };
export { TABLES };

export type TableName = keyof typeof TABLES;
export type ColumnType = "string" | "timestamp" | "json" | "int32";

export interface ColumnDef {
  readonly name: string;
  readonly type: ColumnType;
  readonly required: boolean;
  readonly description: string;
  readonly enum?: readonly string[];
}

const INT32_MIN = -(2 ** 31);
const INT32_MAX = 2 ** 31 - 1;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function columnSchema(column: ColumnDef): z.ZodType {
  let schema: z.ZodType;
  switch (column.type) {
    case "string":
      schema = column.enum ? z.enum(column.enum as [string, ...string[]]) : z.string();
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
