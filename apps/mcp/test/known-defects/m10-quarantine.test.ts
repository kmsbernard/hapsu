/**
 * M10 regression suite (#65): `get_status` surfaces per-reason and per-UTC-day quarantined
 * and intentionally discarded ingest event counts from `QuarantineCounters`, emits a warning
 * when quarantined events are present, and degrades gracefully when the store is unbound or
 * unavailable. Spec 6.2 still answers HTTP 200 for quarantined records.
 */
// spec: 6.5.tools
import { afterEach, describe, expect, it, vi } from "vitest";
import { toolContextFromEnv } from "../../src/mcp/context.ts";
import {
  QUARANTINE_COUNTERS_OBJECT_NAME,
  QUARANTINE_RETENTION_DAYS,
  type QuarantineCountRow,
  type QuarantineQueryRequest,
  type QuarantineStore,
  quarantineStoreFromNamespace,
} from "../../src/quarantine/index.ts";
import { createToolRegistry } from "../../src/tools/index.ts";
import { context, expectSuccess, fakeEngine, NOW, rowsResult } from "../tools/helpers.ts";

const registry = createToolRegistry();

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const STATUS_COLUMNS = [
  "table_name",
  "approx_rows",
  "oldest_ingest_ts",
  "latest_ingest_ts",
  "latest_received_at",
  "reset_past_rows",
  "reset_past_rows_7d",
  "sender_inferred_rows",
  "sender_inferred_rows_7d",
  "unknown_sdk_rows",
  "unknown_sdk_rows_7d",
];

function statusEngine() {
  return fakeEngine({
    query: rowsResult(STATUS_COLUMNS, [
      [
        "events",
        10,
        "2026-11-01T00:00:00",
        "2026-11-29T12:30:00",
        "2026-11-29T12:30:00",
        0,
        0,
        0,
        0,
        0,
        0,
      ],
      [
        "identity_edges",
        2,
        "2026-11-01T00:00:00",
        "2026-11-29T12:30:00",
        "2026-11-29T12:30:00",
        null,
        null,
        null,
        null,
        null,
        null,
      ],
    ]),
  });
}

function fakeQuarantineStore(rows: readonly QuarantineCountRow[]): {
  store: QuarantineStore;
  requests: QuarantineQueryRequest[];
} {
  const requests: QuarantineQueryRequest[] = [];
  const store: QuarantineStore = {
    async query(req = {}) {
      requests.push(req);
      return { rows, retention_days: QUARANTINE_RETENTION_DAYS };
    },
  };
  return { store, requests };
}

describe("M10 quarantine visibility in get_status (#65)", () => {
  it("reports per-reason and per-day quarantined and discarded counts with a warning when quarantined > 0", async () => {
    // NOW is 2026-11-29T12:34:56.789Z:
    //   recent 7d inclusive: 2026-11-23 .. 2026-11-29
    //   retained 35d inclusive: 2026-10-26 .. 2026-11-29
    const { store, requests } = fakeQuarantineStore([
      {
        day: "2026-11-29",
        kind: "quarantined",
        reason: "posthog.distinct_id_conflict",
        count: 4,
      },
      {
        day: "2026-11-29",
        kind: "quarantined",
        reason: "segment.missing_distinct_id",
        count: 2,
      },
      {
        day: "2026-11-29",
        kind: "discarded",
        reason: "posthog.snapshot",
        count: 15,
      },
      {
        day: "2026-11-23", // boundary: inside 7d window
        kind: "quarantined",
        reason: "posthog.distinct_id_too_long",
        count: 3,
      },
      {
        day: "2026-11-22", // outside 7d window, inside 35d window
        kind: "quarantined",
        reason: "posthog.properties_too_large",
        count: 5,
      },
      {
        day: "2026-11-22",
        kind: "discarded",
        reason: "revenuecat_test",
        count: 1,
      },
      {
        day: "2026-10-25", // outside 35d window: ignored
        kind: "quarantined",
        reason: "schema_invalid",
        count: 99,
      },
    ]);

    const res = expectSuccess(
      await registry.call(
        "get_status",
        { project_id: "proj_mobile" },
        context(statusEngine(), { quarantineStore: store }),
      ),
    );

    expect(requests).toEqual([{ project_id: "proj_mobile", since_day: "2026-10-26" }]);
    expect(res.data).toMatchObject({
      now: NOW.toISOString(),
      quarantine: {
        available: true,
        retention_days: 35,
        window_since_day: "2026-10-26",
        recent_window_days: 7,
        recent_since_day: "2026-11-23",
        quarantined_total: 14,
        recent_7d_quarantined: 9,
        discarded_total: 16,
        recent_7d_discarded: 15,
        by_reason: {
          "posthog.properties_too_large": 5,
          "posthog.distinct_id_conflict": 4,
          "posthog.distinct_id_too_long": 3,
          "segment.missing_distinct_id": 2,
        },
        discarded_by_reason: {
          "posthog.snapshot": 15,
          revenuecat_test: 1,
        },
        by_day: [
          {
            day: "2026-11-29",
            quarantined_total: 6,
            discarded_total: 15,
            quarantined_by_reason: {
              "posthog.distinct_id_conflict": 4,
              "segment.missing_distinct_id": 2,
            },
            discarded_by_reason: { "posthog.snapshot": 15 },
          },
          {
            day: "2026-11-23",
            quarantined_total: 3,
            discarded_total: 0,
            quarantined_by_reason: { "posthog.distinct_id_too_long": 3 },
            discarded_by_reason: {},
          },
          {
            day: "2026-11-22",
            quarantined_total: 5,
            discarded_total: 1,
            quarantined_by_reason: { "posthog.properties_too_large": 5 },
            discarded_by_reason: { revenuecat_test: 1 },
          },
        ],
      },
    });

    expect(res.warnings).toEqual([
      {
        code: "quarantined_events_present",
        message: expect.stringContaining(
          "14 event(s) were quarantined in the last 35 UTC days (9 in the 7 UTC calendar days including today, since 2026-11-23",
        ),
      },
    ]);
    expect(res.warnings[0]?.message).toContain("posthog.properties_too_large=5");
    expect(res.warnings[0]?.message).toContain("HTTP 200");
  });

  it("reports empty zero counts and emits no warning when store has no quarantined events (including discarded-only)", async () => {
    const empty = fakeQuarantineStore([]);
    const emptyRes = expectSuccess(
      await registry.call(
        "get_status",
        {},
        context(statusEngine(), { quarantineStore: empty.store }),
      ),
    );
    expect(empty.requests).toEqual([{ since_day: "2026-10-26" }]);
    expect(emptyRes.data?.quarantine).toEqual({
      available: true,
      retention_days: 35,
      window_since_day: "2026-10-26",
      recent_window_days: 7,
      recent_since_day: "2026-11-23",
      quarantined_total: 0,
      recent_7d_quarantined: 0,
      discarded_total: 0,
      recent_7d_discarded: 0,
      by_reason: {},
      discarded_by_reason: {},
      by_day: [],
    });
    expect(emptyRes.warnings).toEqual([]);

    // Intentionally discarded events alone (e.g. PostHog $snapshot, RevenueCat TEST) do not warn.
    const discardedOnly = fakeQuarantineStore([
      { day: "2026-11-29", kind: "discarded", reason: "posthog.snapshot", count: 8 },
      { day: "2026-11-29", kind: "discarded", reason: "revenuecat_test", count: 1 },
    ]);
    const discardedRes = expectSuccess(
      await registry.call(
        "get_status",
        {},
        context(statusEngine(), { quarantineStore: discardedOnly.store }),
      ),
    );
    expect(discardedRes.data?.quarantine).toMatchObject({
      available: true,
      quarantined_total: 0,
      discarded_total: 9,
      recent_7d_discarded: 9,
      discarded_by_reason: { "posthog.snapshot": 8, revenuecat_test: 1 },
    });
    expect(discardedRes.warnings).toEqual([]);
  });

  it("respects defaultProjectId when project_id input is omitted", async () => {
    const { store, requests } = fakeQuarantineStore([]);
    expectSuccess(
      await registry.call(
        "get_status",
        {},
        context(statusEngine(), { defaultProjectId: "proj_default", quarantineStore: store }),
      ),
    );
    expect(requests).toEqual([{ project_id: "proj_default", since_day: "2026-10-26" }]);
  });

  it("degrades gracefully without failing get_status when store is unbound", async () => {
    const res = expectSuccess(await registry.call("get_status", {}, context(statusEngine())));
    expect(res.data).toMatchObject({
      freshness: { events: { ingest_lag_seconds: expect.any(Number) } },
      quarantine: {
        available: false,
        unavailable_reason: "quarantine counter store is not configured in this environment",
        retention_days: 35,
        window_since_day: "2026-10-26",
        recent_window_days: 7,
        recent_since_day: "2026-11-23",
        quarantined_total: null,
        recent_7d_quarantined: null,
        discarded_total: null,
        recent_7d_discarded: null,
        by_reason: {},
        discarded_by_reason: {},
        by_day: [],
      },
    });
    expect(res.warnings).toEqual([]);
  });

  it("degrades gracefully and warns when the DO read throws, times out, or returns a malformed reply", async () => {
    const throwingStore: QuarantineStore = {
      query: () => Promise.reject(new TypeError("DO unreachable: secret_token_xyz")),
    };
    const errRes = expectSuccess(
      await registry.call(
        "get_status",
        {},
        context(statusEngine(), { quarantineStore: throwingStore }),
      ),
    );
    expect(errRes.data?.quarantine).toMatchObject({
      available: false,
      unavailable_reason: "quarantine counter store read failed (TypeError)",
      quarantined_total: null,
      by_reason: {},
      by_day: [],
    });
    expect(JSON.stringify(errRes)).not.toContain("secret_token_xyz");
    expect(errRes.warnings).toEqual([
      {
        code: "quarantine_counts_unavailable",
        message: expect.stringContaining("TypeError"),
      },
    ]);

    // Timeout via quarantineStoreFromNamespace
    const slowNs = {
      getByName: () => ({
        query: () => new Promise<never>(() => {}),
      }),
    };
    const timeoutRes = expectSuccess(
      await registry.call(
        "get_status",
        {},
        context(statusEngine(), { quarantineStore: quarantineStoreFromNamespace(slowNs, 15) }),
      ),
    );
    expect(timeoutRes.data?.quarantine).toMatchObject({
      available: false,
      unavailable_reason: "quarantine counter store read failed (timeout)",
    });
    expect(timeoutRes.warnings).toEqual([
      {
        code: "quarantine_counts_unavailable",
        message: expect.stringContaining("timeout"),
      },
    ]);

    // Malformed reply from DO
    const badNs = {
      getByName: () => ({
        query: () =>
          Promise.resolve({
            rows: [{ day: "bad-day", kind: "bogus", reason: "", count: -1 }],
          } as never),
      }),
    };
    const badRes = expectSuccess(
      await registry.call(
        "get_status",
        {},
        context(statusEngine(), { quarantineStore: quarantineStoreFromNamespace(badNs) }),
      ),
    );
    expect(badRes.data?.quarantine).toMatchObject({
      available: false,
      unavailable_reason: "quarantine counter store read failed (malformed_reply)",
    });
  });

  it("toolContextFromEnv wires QUARANTINE_COUNTERS to the singleton default DO name", async () => {
    const names: string[] = [];
    const envWithDo = {
      BASIN_ACCOUNT_ID: "acc",
      BASIN_BUCKET: "bucket",
      BASIN_SQL_TOKEN: "tok",
      QUARANTINE_COUNTERS: {
        getByName(name: string) {
          names.push(name);
          return {
            query: async () => ({
              rows: [
                {
                  day: "2026-11-29",
                  kind: "quarantined" as const,
                  reason: "segment.missing_distinct_id",
                  count: 2,
                },
              ],
              retention_days: 35,
            }),
          };
        },
      },
    };
    const ctx = toolContextFromEnv(envWithDo);
    expect(ctx.quarantineStore).toBeDefined();
    const reply = await ctx.quarantineStore?.query({ since_day: "2026-10-26" });
    expect(names).toEqual([QUARANTINE_COUNTERS_OBJECT_NAME]);
    expect(reply?.rows).toHaveLength(1);
  });
});
