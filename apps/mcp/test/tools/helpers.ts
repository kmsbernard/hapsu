import type {
  ExplainResult,
  QueryEngine,
  QueryError,
  QueryResult,
  Result,
} from "../../src/sql/engine.ts";
import type { ToolContext, ToolFailure, ToolResponse, ToolSuccess } from "../../src/tools/types.ts";

export const NOW = new Date("2026-11-29T12:34:56.789Z");
export const NAMESPACE = "hapsu";

export interface FakeEngine extends QueryEngine {
  readonly explained: string[];
  readonly queried: string[];
}

export interface FakeEngineOptions {
  explain?: Result<ExplainResult, QueryError>;
  /** Canned result, or a function of the SQL. */
  query?: Result<QueryResult, QueryError> | ((sql: string) => Result<QueryResult, QueryError>);
}

export function rowsResult(
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
): Result<QueryResult, QueryError> {
  return {
    ok: true,
    value: {
      columns: columns.map((name) => ({ name, type: "Utf8" })),
      rows,
      metrics: { bytesScanned: 1234, filesScanned: 3, storageRequests: 4, cacheHits: 0 },
      elapsedMs: 42,
    },
  };
}

/** A QueryEngine that records every SQL it receives and returns canned results. */
export function fakeEngine(options: FakeEngineOptions = {}): FakeEngine {
  const explained: string[] = [];
  const queried: string[] = [];
  return {
    explained,
    queried,
    async explain(sql) {
      explained.push(sql);
      return (
        options.explain ?? {
          ok: true,
          value: { estimatedBytes: 1000, scans: 100, plan: {}, elapsedMs: 1 },
        }
      );
    },
    async query(sql) {
      queried.push(sql);
      const q = options.query ?? rowsResult([], []);
      return typeof q === "function" ? q(sql) : q;
    },
  };
}

export function context(engine: QueryEngine, overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    engine,
    namespace: NAMESPACE,
    maxScanBytes: 10 * 1024 ** 3,
    now: () => NOW,
    ...overrides,
  };
}

export function expectSuccess(res: ToolResponse): ToolSuccess {
  if (!res.ok) throw new Error(`expected success, got ${JSON.stringify(res.error)}`);
  return res;
}

export function expectFailure(res: ToolResponse): ToolFailure {
  if (res.ok) throw new Error(`expected failure, got ${JSON.stringify(res)}`);
  return res;
}
