/**
 * Best-effort look for rows the live adapter wrote before a day (spec 6.9, Mixpanel cutover).
 * Only the operator's own SQL token can answer: `hapsu import` itself needs no read access to data.
 */

import { BasinSqlClient } from "@hapsu/mcp/src/sql/basin.ts";
import type { QueryEngine } from "@hapsu/mcp/src/sql/engine.ts";
import { qualifiedTable, sqlString } from "@hapsu/mcp/src/tools/sql-text.ts";
import type { Io } from "../io.ts";
import { parseUtcDay } from "./window.ts";

export const SQL_TOKEN_ENV = ["HAPSU_SQL_TOKEN", "BASIN_SQL_TOKEN"] as const;

export type LiveRowsCheck =
  | { readonly status: "found" }
  | { readonly status: "none" }
  | { readonly status: "not_checked"; readonly reason: string };

export async function checkLiveRowsBefore(options: {
  readonly io: Io;
  readonly accountId: string;
  readonly bucket: string;
  readonly projectId: string;
  /** First UTC day to look at. */
  readonly fromDay: string;
  /** First UTC day to leave out. */
  readonly beforeDay: string;
}): Promise<LiveRowsCheck> {
  const { io, accountId, bucket } = options;
  const token = SQL_TOKEN_ENV.map((name) => io.env[name]?.trim()).find(Boolean);
  if (!token) return { status: "not_checked", reason: `${SQL_TOKEN_ENV[0]} is not set` };

  // Everything from here on can fail on a bad environment, and none of it may stop an import.
  try {
    const fromDay = parseUtcDay(options.fromDay);
    const beforeDay = parseUtcDay(options.beforeDay);
    if (beforeDay <= fromDay) return { status: "none" };
    const config = { accountId, bucket, token };
    const engine: QueryEngine = io.createEngine
      ? io.createEngine(config)
      : new BasinSqlClient({ ...config, fetch: io.fetch });
    // The importer writes `__ingest_ts` equal to `received_at`. Pipelines stamps a live row later.
    const sql = [
      "SELECT 1 AS live",
      `FROM ${qualifiedTable(io.env.HAPSU_NAMESPACE?.trim() || "hapsu", "events")}`,
      `WHERE project_id = ${sqlString(options.projectId)}`,
      `  AND __ingest_ts >= TIMESTAMP '${fromDay} 00:00:00'`,
      `  AND __ingest_ts < TIMESTAMP '${beforeDay} 00:00:00'`,
      "  AND __ingest_ts <> received_at",
      "LIMIT 1",
    ].join("\n");
    const res = await engine.query(sql);
    if (!res.ok) return { status: "not_checked", reason: res.error.message };
    return res.value.rows.length > 0 ? { status: "found" } : { status: "none" };
  } catch (err) {
    return { status: "not_checked", reason: err instanceof Error ? err.message : String(err) };
  }
}
