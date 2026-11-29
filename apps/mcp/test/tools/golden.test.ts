/**
 * M6 golden tests: replays poc/1/golden/tools/<tool>.json, recorded on the real engine against
 * the PoC 1 dataset by poc/1/golden/record.ts, without network.
 *
 * A fake engine answers only the exact (kind, SQL) pairs the recording saw, in order. So a
 * change to any tool's SQL fails here until the goldens are re-recorded on Basin SQL, and a
 * change to how a tool turns the engine's answer into its envelope fails the output comparison.
 * Ground-truth checks the recorder stored (PoC 1 ground_truth.json / local_truth.json) must hold.
 *
 * Re-record (about 22 GB scanned, ~$0.06; credentials from CF_API_TOKEN / CF_ACCOUNT_ID or the
 * file HAPSU_ENV_FILE names, default ./.env), then `pnpm format`:
 *   HAPSU_ENV_FILE=/path/to/.env node --experimental-transform-types --no-warnings poc/1/golden/record.ts
 */

import { describe, expect, it } from "vitest";
import getSchema from "../../../../poc/1/golden/tools/get_schema.json";
import getStatus from "../../../../poc/1/golden/tools/get_status.json";
import listEvents from "../../../../poc/1/golden/tools/list_events.json";
import listPropertyKeys from "../../../../poc/1/golden/tools/list_property_keys.json";
import resolveIdentity from "../../../../poc/1/golden/tools/resolve_identity.json";
import runSql from "../../../../poc/1/golden/tools/run_sql.json";
import { toolContextFromEnv } from "../../src/mcp/context.ts";
import type {
  ExplainResult,
  QueryEngine,
  QueryError,
  QueryResult,
  Result,
} from "../../src/sql/engine.ts";
import { createToolRegistry } from "../../src/tools/index.ts";
import type { ToolContext } from "../../src/tools/types.ts";

interface RecordedCall {
  readonly kind: "explain" | "query";
  readonly sql: string;
  readonly result: unknown;
}

interface GoldenCase {
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly context?: { readonly maxScanBytes?: number };
  readonly calls: readonly RecordedCall[];
  readonly response: unknown;
  readonly ground_truth?: readonly { source: string; match: boolean; note?: string }[];
  readonly legacy_resolve_identity?: { readonly same_rows: boolean };
}

interface GoldenFile {
  readonly tool: string;
  readonly now: string;
  readonly context: { readonly namespace: string; readonly defaultProjectId: string };
  readonly cases: readonly GoldenCase[];
}

const FILES = [
  getSchema,
  getStatus,
  listEvents,
  listPropertyKeys,
  resolveIdentity,
  runSql,
] as unknown as GoldenFile[];

/** Answers the recorded calls in order; anything else is a changed query. */
function replayEngine(calls: readonly RecordedCall[]) {
  let next = 0;
  const unexpected: string[] = [];
  const answer = (kind: "explain" | "query", sql: string) => {
    const call = calls[next];
    if (!call || call.kind !== kind || call.sql !== sql) {
      unexpected.push(`${kind}: ${sql}`);
      throw new Error(
        `the tool sent SQL the golden does not hold (re-record against the real engine):\n${kind}: ${sql}`,
      );
    }
    next++;
    return call.result;
  };
  const engine: QueryEngine = {
    async explain(sql) {
      return answer("explain", sql) as Result<ExplainResult, QueryError>;
    },
    async query(sql) {
      return answer("query", sql) as Result<QueryResult, QueryError>;
    },
  };
  return { engine, unexpected, consumed: () => next };
}

/** Fields that may differ between runs (none are expected after recording, kept defensive). */
function stable(response: unknown): unknown {
  const r = structuredClone(response) as { query?: { elapsed_ms?: number } | null };
  if (r.query && "elapsed_ms" in r.query) r.query.elapsed_ms = 0;
  return r;
}

const registry = createToolRegistry();

describe("goldens cover every v0 tool", () => {
  it("has a golden file per registered tool", () => {
    expect(FILES.map((f) => f.tool).sort()).toEqual(registry.names().sort());
  });

  it("covers the identity hard cases", () => {
    const names = resolveIdentity.cases.map((c) => c.name).join("\n");
    for (const s of [
      "shared device",
      "cycle, side a",
      "cycle, side b",
      "alias decoy",
      "unknown id",
    ])
      expect(names).toContain(s);
  });
});

for (const file of FILES) {
  describe(`golden: ${file.tool}`, () => {
    it.each(file.cases.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
      const replay = replayEngine(c.calls);
      const base = toolContextFromEnv({
        HAPSU_NAMESPACE: file.context.namespace,
        DEFAULT_PROJECT_ID: file.context.defaultProjectId,
      });
      const ctx: ToolContext = {
        ...base,
        engine: replay.engine,
        now: () => new Date(file.now),
        ...(c.context?.maxScanBytes !== undefined ? { maxScanBytes: c.context.maxScanBytes } : {}),
      };
      const response = await registry.call(file.tool, c.input, ctx);
      expect(replay.unexpected).toEqual([]);
      // Every recorded call was made: a tool that stops sending a query is a change too.
      expect(replay.consumed()).toBe(c.calls.length);
      expect(stable(response)).toEqual(stable(c.response));
      for (const t of c.ground_truth ?? [])
        expect(t.match, `${t.source} ${t.note ?? ""}`).toBe(true);
      if (c.legacy_resolve_identity) expect(c.legacy_resolve_identity.same_rows).toBe(true);
    });
  });
}
