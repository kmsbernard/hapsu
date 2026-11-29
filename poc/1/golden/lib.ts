/**
 * Shared setup for the M6 recorders: credentials, the PoC 1 stack, and a recording engine.
 * Credentials come from CF_API_TOKEN / CF_ACCOUNT_ID (or HAPSU_ENV_FILE); nothing here prints them.
 */

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BasinSqlClient } from "../../../apps/mcp/src/sql/basin.ts";
import type {
  ExplainResult,
  QueryEngine,
  QueryError,
  QueryResult,
  Result,
} from "../../../apps/mcp/src/sql/engine.ts";

export const ROOT = fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/, "");
export const GOLDEN = `${ROOT}/poc/1/golden`;
/** PoC 1 results (ground truth and raw measurements). Override when they live elsewhere. */
export const RESULTS = process.env.HAPSU_POC1_RESULTS ?? `${ROOT}/poc/1/results`;
/** Basin SQL price per GB scanned (as measure.ts). */
export const PRICE_PER_GB = 0.0025;

export function loadEnv(): { token: string; accountId: string; bucket: string } {
  const envFile = process.env.HAPSU_ENV_FILE ?? `${ROOT}/.env`;
  if (existsSync(envFile)) {
    for (const line of readFileSync(envFile, "utf8").split("\n")) {
      const m = line.trim().match(/^(?:export\s+)?([A-Z0-9_]+)=(.*)$/);
      if (m?.[1] && process.env[m[1]] === undefined)
        process.env[m[1]] = (m[2] ?? "").replace(/^['"]|['"]$/g, "");
    }
  }
  const token = process.env.CF_API_TOKEN ?? "";
  const accountId = process.env.CF_ACCOUNT_ID ?? "";
  // The PoC 1 stack's bucket is named after its prefix (poc/1/STACK).
  const bucket = process.env.HAPSU_BUCKET ?? readFileSync(`${ROOT}/poc/1/STACK`, "utf8").trim();
  if (!token || !accountId) throw new Error("CF_API_TOKEN / CF_ACCOUNT_ID not set");
  return { token, accountId, bucket };
}

export function basinClient(): BasinSqlClient {
  const { token, accountId, bucket } = loadEnv();
  return new BasinSqlClient({ accountId, bucket, token });
}

export function readJson<T = unknown>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** One engine call as the goldens store it. */
export type RecordedCall =
  | {
      readonly kind: "explain";
      readonly sql: string;
      readonly result: Result<ExplainResult, QueryError>;
    }
  | {
      readonly kind: "query";
      readonly sql: string;
      readonly result: Result<QueryResult, QueryError>;
    };

/**
 * Wraps an engine and keeps every call. Volatile parts are fixed so a re-recording only differs
 * where the engine's answer does: elapsed times are 0 and EXPLAIN plans are dropped (the
 * estimate and scan count computed from them are kept).
 */
export function recordingEngine(inner: QueryEngine): QueryEngine & { calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  return {
    calls,
    async explain(sql, options) {
      const res = await inner.explain(sql, options);
      const result: Result<ExplainResult, QueryError> = res.ok
        ? { ok: true, value: { ...res.value, plan: null, elapsedMs: 0 } }
        : res;
      calls.push({ kind: "explain", sql, result });
      return result;
    },
    async query(sql, options) {
      const res = await inner.query(sql, options);
      const result: Result<QueryResult, QueryError> = res.ok
        ? { ok: true, value: { ...res.value, elapsedMs: 0 } }
        : res;
      calls.push({ kind: "query", sql, result });
      return result;
    },
  };
}

export function bytesOf(calls: readonly RecordedCall[]): number {
  return calls.reduce(
    (n, c) =>
      n + (c.kind === "query" && c.result.ok ? (c.result.value.metrics.bytesScanned ?? 0) : 0),
    0,
  );
}
