/**
 * M10. An event the worker quarantines is answered 200, is not stored, and is counted only
 * in Workers Logs. get_status does not report those counts per reason and day, so an agent
 * cannot see that the class of events is missing.
 *
 * The pin is the get_status result. Ingest and MCP do not share a process in this suite, and
 * there is no quarantine store to read, so the pin cannot assert a non-zero count from a log
 * line. It asserts the breakdown the row asks get_status to grow: an object under
 * data.quarantine with one field per reason and one per day. Spec 6.2 still answers 200 for
 * a quarantined record; this pin does not change that.
 */
import { describe, expect, it } from "vitest";
import { createToolRegistry } from "../../src/tools/index.ts";
import { context, expectSuccess, fakeEngine, rowsResult } from "../tools/helpers.ts";

const registry = createToolRegistry();

function statusEngine() {
  return fakeEngine({
    query: rowsResult(
      ["table_name", "approx_rows", "oldest_ingest_ts", "latest_ingest_ts", "latest_received_at"],
      [
        ["events", 1, "2026-12-01T00:00:00", "2026-12-09T00:00:00", "2026-12-09T00:00:00"],
        ["identity_edges", 0, null, null, null],
      ],
    ),
  });
}

function reportsQuarantineByReasonAndDay(data: unknown): boolean {
  if (typeof data !== "object" || data === null) return false;
  const block = (data as { quarantine?: unknown }).quarantine;
  if (typeof block !== "object" || block === null || Array.isArray(block)) return false;
  const keys = Object.keys(block);
  return keys.some((key) => /reason/i.test(key)) && keys.some((key) => /day/i.test(key));
}

describe("M10 quarantine visibility", () => {
  it("get_status answers with freshness", async () => {
    const res = expectSuccess(await registry.call("get_status", {}, context(statusEngine())));
    expect(res.data).toMatchObject({
      freshness: { events: { ingest_lag_seconds: expect.any(Number) } },
    });
  });

  it.fails("m10-quarantine-not-visible", async () => {
    const res = expectSuccess(await registry.call("get_status", {}, context(statusEngine())));
    expect(reportsQuarantineByReasonAndDay(res.data)).toBe(true);
  });
});
