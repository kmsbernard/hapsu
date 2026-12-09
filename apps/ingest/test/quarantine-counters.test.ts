// spec: 6.2.common.2
// spec: 6.2.common.4
// QuarantineCounters SQLite Durable Object, per-isolate coalescer, and end-to-end ingest
// recording for quarantined and intentionally discarded events (M10 / issue #65).
import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../src/index.ts";
import {
  QUARANTINE_COUNTERS_OBJECT_NAME,
  QUARANTINE_RETENTION_DAYS,
  type QuarantineCounters,
  type QuarantineCountIncrement,
  retentionCutoffDay,
  utcDayString,
} from "../src/quarantine/object.ts";
import {
  buildQuarantineIncrements,
  QuarantineCounterRecorder,
} from "../src/quarantine/recorder.ts";
import {
  basic,
  captureLogs,
  fakeStreams,
  json,
  POSTHOG_KEY,
  SEGMENT_KEY,
  segmentBatch,
} from "./shell/helpers.ts";

const T0 = Date.UTC(2026, 11, 9, 12, 0, 0); // 2026-12-09T12:00:00Z

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function namespace() {
  const ns = env.QUARANTINE_COUNTERS;
  if (!ns) throw new Error("QUARANTINE_COUNTERS binding missing in test config");
  return ns;
}

function freshObjectName(): string {
  return `test-${crypto.randomUUID()}`;
}

function at(ms: number): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ms);
}

describe("QuarantineCounters Durable Object", () => {
  it("records and aggregates quarantined and discarded counts per project, day, kind and reason", async () => {
    at(T0);
    const stub = namespace().getByName(freshObjectName());

    await stub.record([
      {
        project_id: "proj_a",
        day: "2026-12-08",
        kind: "quarantined",
        reason: "segment.missing_distinct_id",
        count: 3,
      },
      {
        project_id: "proj_a",
        day: "2026-12-09",
        kind: "quarantined",
        reason: "posthog.distinct_id_conflict",
        count: 2,
      },
      {
        project_id: "proj_a",
        day: "2026-12-09",
        kind: "discarded",
        reason: "posthog.snapshot",
        count: 5,
      },
      {
        project_id: "proj_b",
        day: "2026-12-09",
        kind: "quarantined",
        reason: "posthog.distinct_id_conflict",
        count: 4,
      },
    ]);
    // Second increment sums atomically into the same bucket.
    await stub.record([
      {
        project_id: "proj_a",
        day: "2026-12-09",
        kind: "quarantined",
        reason: "posthog.distinct_id_conflict",
        count: 1,
      },
    ]);

    const projA = await stub.query({ project_id: "proj_a", since_day: "2026-12-01" });
    expect(projA).toEqual({
      retention_days: QUARANTINE_RETENTION_DAYS,
      rows: [
        {
          day: "2026-12-09",
          kind: "discarded",
          reason: "posthog.snapshot",
          count: 5,
        },
        {
          day: "2026-12-09",
          kind: "quarantined",
          reason: "posthog.distinct_id_conflict",
          count: 3,
        },
        {
          day: "2026-12-08",
          kind: "quarantined",
          reason: "segment.missing_distinct_id",
          count: 3,
        },
      ],
    });

    // Omitting project_id sums across all projects per (day, kind, reason).
    const all = await stub.query({ since_day: "2026-12-01" });
    expect(all.rows).toEqual([
      {
        day: "2026-12-09",
        kind: "discarded",
        reason: "posthog.snapshot",
        count: 5,
      },
      {
        day: "2026-12-09",
        kind: "quarantined",
        reason: "posthog.distinct_id_conflict",
        count: 7,
      },
      {
        day: "2026-12-08",
        kind: "quarantined",
        reason: "segment.missing_distinct_id",
        count: 3,
      },
    ]);
  });

  it("prunes rows older than 35 UTC calendar days on record()", async () => {
    const id = freshObjectName();
    const stub = namespace().getByName(id);

    at(Date.UTC(2026, 9, 1, 12, 0, 0)); // 2026-10-01
    await stub.record([
      {
        project_id: "proj_a",
        day: "2026-10-01",
        kind: "quarantined",
        reason: "segment.missing_distinct_id",
        count: 2,
      },
    ]);

    // Advance 40 days to 2026-11-10: cutoff is 2026-10-07 (35 days inclusive).
    const later = Date.UTC(2026, 10, 10, 12, 0, 0);
    at(later);
    expect(retentionCutoffDay(later)).toBe("2026-10-07");
    await stub.record([
      {
        project_id: "proj_a",
        day: "2026-10-06", // expired: silently skipped
        kind: "quarantined",
        reason: "segment.missing_distinct_id",
        count: 9,
      },
      {
        project_id: "proj_a",
        day: "2026-10-07", // boundary: retained
        kind: "quarantined",
        reason: "segment.missing_distinct_id",
        count: 1,
      },
      {
        project_id: "proj_a",
        day: "2026-11-10",
        kind: "quarantined",
        reason: "posthog.distinct_id_too_long",
        count: 4,
      },
    ]);

    const reply = await stub.query({ since_day: "2026-01-01" });
    expect(reply.rows).toEqual([
      {
        day: "2026-11-10",
        kind: "quarantined",
        reason: "posthog.distinct_id_too_long",
        count: 4,
      },
      {
        day: "2026-10-07",
        kind: "quarantined",
        reason: "segment.missing_distinct_id",
        count: 1,
      },
    ]);
  });

  it("rejects malformed entries and non-constant reasons (prevents user IDs entering the store)", async () => {
    at(T0);
    const stub = namespace().getByName(freshObjectName());
    const badEntries: unknown[] = [
      {
        project_id: "p",
        day: "2026-12-09",
        kind: "quarantined",
        reason: "User:alice@example.com",
        count: 1,
      },
      { project_id: "p", day: "2026-12-09", kind: "quarantined", reason: "has space", count: 1 },
      {
        project_id: "p",
        day: "2026/12/09",
        kind: "quarantined",
        reason: "schema_invalid",
        count: 1,
      },
      { project_id: "p", day: "2026-12-09", kind: "other", reason: "schema_invalid", count: 1 },
      {
        project_id: "p",
        day: "2026-12-09",
        kind: "quarantined",
        reason: "schema_invalid",
        count: 0,
      },
      {
        project_id: "p",
        day: "2026-12-09",
        kind: "quarantined",
        reason: "schema_invalid",
        count: -1,
      },
      {
        project_id: "",
        day: "2026-12-09",
        kind: "quarantined",
        reason: "schema_invalid",
        count: 1,
      },
    ];
    for (const bad of badEntries) {
      let thrown: unknown;
      try {
        await stub.record([bad as QuarantineCountIncrement]);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(TypeError);
    }
  });

  it("stores counters only: no event payloads, user IDs, write keys or IPs", async () => {
    at(T0);
    const id = freshObjectName();
    await namespace()
      .getByName(id)
      .record([
        {
          project_id: "proj_a",
          day: "2026-12-09",
          kind: "quarantined",
          reason: "segment.missing_distinct_id",
          count: 1,
        },
      ]);
    const dump = await runInDurableObject(
      namespace().getByName(id),
      (_: QuarantineCounters, state) => {
        const tables = state.storage.sql
          .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
          .toArray()
          .map((t) => t.name)
          .filter((n) => !n.startsWith("_cf") && !n.startsWith("sqlite"));
        const kv = [...state.storage.kv.list()];
        return {
          tables: tables.sort(),
          kv,
          rows: tables.map((t) => state.storage.sql.exec(`SELECT * FROM ${t}`).toArray()),
        };
      },
    );
    expect(dump.tables).toEqual(["counts"]);
    expect(dump.kv).toEqual([]);
    const columns = new Set(dump.rows.flat().flatMap((r) => Object.keys(r)));
    expect([...columns].sort()).toEqual(["count", "day", "kind", "project_id", "reason"]);
  });
});

describe("QuarantineCounterRecorder coalescing", () => {
  it("makes zero calls on empty increments and coalesces concurrent requests into one follow-up RPC", async () => {
    const recorder = new QuarantineCounterRecorder();
    const batches: (readonly QuarantineCountIncrement[])[] = [];
    let releaseFirst: (() => void) | undefined;

    await recorder.enqueue([], async (batch) => {
      batches.push(batch);
    });
    expect(batches).toHaveLength(0);

    const inc = (reason: string, count = 1): QuarantineCountIncrement => ({
      project_id: "p1",
      day: "2026-12-09",
      kind: "quarantined",
      reason,
      count,
    });

    const p1 = recorder.enqueue([inc("a", 1)], async (batch) => {
      batches.push(batch);
      if (batches.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
    });
    // Arrive while first RPC is still in flight: all three coalesce into ONE second RPC.
    const p2 = recorder.enqueue([inc("b", 2)], async () => {
      throw new Error("should reuse in-flight drain");
    });
    const p3 = recorder.enqueue([inc("b", 3), inc("c", 1)], async () => {
      throw new Error("should reuse in-flight drain");
    });

    expect(p2).toBe(p1);
    expect(p3).toBe(p1);
    releaseFirst?.();
    await Promise.all([p1, p2, p3]);

    expect(batches).toHaveLength(2);
    expect(batches[0]).toEqual([inc("a", 1)]);
    expect(batches[1]).toEqual([inc("b", 5), inc("c", 1)]);
    expect(recorder.pendingSize).toBe(0);
  });

  it("logs a structured warning and never throws when the DO fails", async () => {
    const logs = captureLogs();
    const recorder = new QuarantineCounterRecorder();
    await expect(
      recorder.enqueue(
        [
          {
            project_id: "p1",
            day: "2026-12-09",
            kind: "quarantined",
            reason: "schema_invalid",
            count: 2,
          },
        ],
        async () => {
          throw new TypeError("DO unreachable");
        },
      ),
    ).resolves.toBeUndefined();
    expect(logs.text()).toContain("ingest.quarantine_counter_error");
    expect(recorder.pendingSize).toBe(0);
  });

  it("sanitizes any unexpected reason string to unknown_reason", () => {
    const out = buildQuarantineIncrements({
      projectId: "p1",
      receivedAt: new Date(T0),
      rejected: [{ index: 0, reason: "RAW_USER_ID:alice@example.com" }],
      quarantined: [
        { stream: "identity_edges", index: 0, reason: "json_too_large", detail: "properties" },
      ],
      discarded: { "posthog.snapshot": 2 },
    });
    expect(out).toEqual([
      {
        project_id: "p1",
        day: "2026-12-09",
        kind: "quarantined",
        reason: "unknown_reason",
        count: 1,
      },
      {
        project_id: "p1",
        day: "2026-12-09",
        kind: "quarantined",
        reason: "identity_edges.json_too_large",
        count: 1,
      },
      {
        project_id: "p1",
        day: "2026-12-09",
        kind: "discarded",
        reason: "posthog.snapshot",
        count: 2,
      },
    ]);
  });
});

describe("end-to-end ingest -> QuarantineCounters DO", () => {
  async function resetDefaultCounters(): Promise<void> {
    await runInDurableObject(
      namespace().getByName(QUARANTINE_COUNTERS_OBJECT_NAME),
      (_: QuarantineCounters, state) => {
        state.storage.sql.exec("DELETE FROM counts");
      },
    );
  }

  async function fetchIngest(path: string, init: RequestInit, testEnv = env): Promise<Response> {
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request(`https://ingest.hapsu.test${path}`, init),
      testEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return res;
  }

  it("clean batches make zero calls to QUARANTINE_COUNTERS", async () => {
    fakeStreams();
    captureLogs();
    const recordSpy = vi.fn();
    const testEnv = {
      ...env,
      QUARANTINE_COUNTERS: {
        getByName: () => ({ record: recordSpy, query: vi.fn() }),
      } as never,
    };
    const res = await fetchIngest(
      "/v1/batch",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: basic(SEGMENT_KEY) },
        body: json(segmentBatch(2)),
      },
      testEnv,
    );
    expect(res.status).toBe(200);
    expect(recordSpy).not.toHaveBeenCalled();
  });

  it("records Segment and PostHog quarantined and discarded events by reason and UTC day", async () => {
    await resetDefaultCounters();
    const streams = fakeStreams();
    captureLogs();
    const today = utcDayString(Date.now());

    // Segment batch: 1 valid, 1 missing actor, 1 ID > 200 chars, 1 properties > 256 KB.
    const segRes = await fetchIngest("/v1/batch", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: basic(SEGMENT_KEY) },
      body: json({
        batch: [
          { type: "track", event: "Valid", userId: "u1", messageId: "m-ok" },
          { type: "track", event: "NoActor", messageId: "m-no-actor" },
          { type: "track", event: "LongId", userId: "x".repeat(201), messageId: "m-long" },
          {
            type: "track",
            event: "HugeProps",
            userId: "u1",
            messageId: "m-huge",
            properties: { blob: "a".repeat(270_000) },
          },
        ],
      }),
    });
    expect(segRes.status).toBe(200);
    expect(streams.eventRows).toHaveLength(1);

    // PostHog batch: 1 valid, 1 conflicting distinct_id, 1 ID > 200 chars, 1 properties > 256 KB, 2 $snapshot discards.
    const phRes = await fetchIngest("/batch/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: json({
        api_key: POSTHOG_KEY,
        batch: [
          { event: "valid_event", distinct_id: "u2", properties: {} },
          {
            event: "conflict_event",
            distinct_id: "u_top",
            properties: { distinct_id: "u_nested" },
          },
          { event: "long_id", distinct_id: "y".repeat(201), properties: {} },
          { event: "huge_props", distinct_id: "u2", properties: { blob: "b".repeat(270_000) } },
          { event: "$snapshot", distinct_id: "u2", properties: {} },
          { event: "$snapshot", distinct_id: "u2", properties: {} },
        ],
      }),
    });
    expect(phRes.status).toBe(200);

    const stub = namespace().getByName(QUARANTINE_COUNTERS_OBJECT_NAME);
    const segCounts = await stub.query({ project_id: "proj_segment_py", since_day: today });
    expect(segCounts.rows).toEqual([
      { day: today, kind: "quarantined", reason: "segment.invalid_user_id.too_long", count: 1 },
      { day: today, kind: "quarantined", reason: "segment.missing_distinct_id", count: 1 },
      { day: today, kind: "quarantined", reason: "segment.properties_too_large", count: 1 },
    ]);

    const phCounts = await stub.query({ project_id: "proj_posthog", since_day: today });
    expect(phCounts.rows).toEqual([
      { day: today, kind: "discarded", reason: "posthog.snapshot", count: 2 },
      { day: today, kind: "quarantined", reason: "posthog.distinct_id_conflict", count: 1 },
      { day: today, kind: "quarantined", reason: "posthog.distinct_id_too_long", count: 1 },
      { day: today, kind: "quarantined", reason: "posthog.properties_too_large", count: 1 },
    ]);
  });

  it("does not record counts when events send() fails (503 retry must not double-count)", async () => {
    await resetDefaultCounters();
    captureLogs();
    const failingEnv = {
      ...env,
      EVENTS_STREAM: {
        send: () => Promise.reject(new Error("pipelines down")),
      },
      IDENTITY_EDGES_STREAM: { send: () => Promise.resolve() },
    };
    const res = await fetchIngest(
      "/v1/batch",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: basic(SEGMENT_KEY) },
        body: json({
          batch: [
            { type: "track", event: "Valid", userId: "u1", messageId: "m-1" },
            { type: "track", event: "NoActor", messageId: "m-2" },
          ],
        }),
      },
      failingEnv,
    );
    expect(res.status).toBe(503);
    const all = await namespace()
      .getByName(QUARANTINE_COUNTERS_OBJECT_NAME)
      .query({ since_day: "2020-01-01" });
    expect(all.rows).toEqual([]);
  });

  it("still returns HTTP 200 when QUARANTINE_COUNTERS DO throws", async () => {
    fakeStreams();
    const logs = captureLogs();
    const brokenCountersEnv = {
      ...env,
      QUARANTINE_COUNTERS: {
        getByName: () => ({
          record: () => Promise.reject(new Error("DO temporarily unavailable")),
          query: vi.fn(),
        }),
      } as never,
    };
    const res = await fetchIngest(
      "/batch/",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: json({
          api_key: POSTHOG_KEY,
          batch: [{ event: "$snapshot", distinct_id: "u1", properties: {} }],
        }),
      },
      brokenCountersEnv,
    );
    expect(res.status).toBe(200);
    expect(logs.text()).toContain("ingest.quarantine_counter_error");
  });
});
