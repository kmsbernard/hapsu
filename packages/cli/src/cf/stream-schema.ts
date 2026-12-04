import { readFileSync } from "node:fs";
import { z } from "zod";
import type { CloudflareApi } from "./api.ts";
import { TABLES, type Table } from "./naming.ts";
import type { DeploySource } from "./source.ts";

// Hapsu's generated streams use scalar fields. Refuse unsupported schema shapes rather
// than silently ignoring attributes that could change ingestion or SQL column semantics.
const fieldSchema = z.strictObject({
  name: z.string().min(1),
  type: z.enum([
    "string",
    "int32",
    "int64",
    "float32",
    "float64",
    "bool",
    "timestamp",
    "json",
    "binary",
  ]),
  required: z.boolean().default(false),
  sql_name: z.string().min(1).optional(),
  metadata_key: z.string().min(1).optional(),
  unit: z.enum(["second", "millisecond", "microsecond", "nanosecond"]).optional(),
});
const streamSchema = z.strictObject({
  fields: z.array(fieldSchema).min(1),
  inferred: z.literal(false).optional(),
});
type Field = z.infer<typeof fieldSchema>;

function fields(value: unknown, label: string): Map<string, Field> {
  const parsed = streamSchema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "schema"} (${issue.code})`)
      .join(", ");
    throw new Error(
      `${label}: missing, malformed or unsupported explicit stream schema: ${issues}`,
    );
  }
  const result = new Map<string, Field>();
  for (const field of parsed.data.fields) {
    if (result.has(field.name)) throw new Error(`${label}: duplicate field ${field.name}`);
    if (field.unit !== undefined && field.type !== "timestamp")
      throw new Error(`${label}: timestamp unit on non-timestamp field ${field.name}`);
    result.set(field.name, { ...field, sql_name: field.sql_name ?? field.name });
  }
  return result;
}

/** All reads finish before runUpgrade invokes Wrangler, even for --only/--skip-verify. */
export async function requireMatchingStreamSchemas(
  api: CloudflareApi,
  source: DeploySource,
  streamIds: Readonly<Record<Table, string>>,
): Promise<void> {
  for (const table of TABLES) {
    let expected: Map<string, Field>;
    try {
      expected = fields(JSON.parse(readFileSync(source.schemaFile(table), "utf8")), table);
    } catch (err) {
      // JSON syntax errors can quote file contents; do not expose those in the report.
      const reason =
        err instanceof SyntaxError
          ? "invalid JSON"
          : err instanceof Error
            ? err.message
            : "unreadable schema";
      throw new Error(
        `Cannot verify ${table} schema from ${source.kind} deployment assets: ${reason}. No Workers were deployed.`,
      );
    }
    let actual: Map<string, Field>;
    try {
      const remote = await api.request<{ schema?: unknown } | null>(
        "GET",
        `/pipelines/v1/streams/${encodeURIComponent(streamIds[table])}`,
      );
      actual = fields(remote?.schema, `${table} remote stream`);
    } catch (err) {
      throw new Error(
        `Cannot verify ${table} remote stream schema: ${err instanceof Error ? err.message : "lookup failed"}. ` +
          "No Workers were deployed. Check stream read permissions and the remote schema before retrying.",
      );
    }
    const differences: string[] = [];
    for (const [name, wanted] of expected) {
      const found = actual.get(name);
      if (!found) {
        differences.push(`missing field ${name}`);
        continue;
      }
      for (const key of ["type", "required", "sql_name", "metadata_key", "unit"] as const) {
        if (wanted[key] !== found[key])
          differences.push(
            `${name}.${key}: expected ${wanted[key] ?? "unset"}, got ${found[key] ?? "unset"}`,
          );
      }
    }
    for (const name of actual.keys()) {
      if (!expected.has(name)) differences.push(`unexpected field ${name}`);
    }
    if (differences.length) {
      throw new Error(
        `Stream schema mismatch for ${table}: ${differences.join("; ")}. No Workers were deployed. ` +
          "Use deployment assets matching this instance's schema, or create a new instance with hapsu init. " +
          "hapsu upgrade does not migrate streams or existing data.",
      );
    }
  }
}
