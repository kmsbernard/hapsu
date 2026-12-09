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
import type { EventsRow } from "@hapsu/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IngestRoute } from "../src/adapters/types.ts";
import app from "../src/index.ts";
import {
  MAX_RECORD_ENTRIES,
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
import { handleIngest } from "../src/shell/ingest.ts";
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
const LONG_PROJECT_ID = `proj_${"long".repeat(35)}`; // 145 chars (>128), valid in keys.ts
const WEBHOOK_TOKEN = "wh_tok_quarantine_test_001";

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

    const firstReply = await stub.record([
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
    expect(firstReply).toEqual({ recorded: 4, skipped: 0 });

    // Second increment sums atomically into the same bucket.
    const secondReply = await stub.record([
      {
        project_id: "proj_a",
        day: "2026-12-09",
        kind: "quarantined",
        reason: "posthog.distinct_id_conflict",
        count: 1,
      },
    ]);
    expect(secondReply).toEqual({ recorded: 1, skipped: 0 });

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
    const reply = await stub.record([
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
    expect(reply).toEqual({ recorded: 2, skipped: 0 });

    const queried = await stub.query({ since_day: "2026-01-01" });
    expect(queried.rows).toEqual([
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

  it("isolates malformed entries per row without aborting valid sibling projects in a coalesced batch", async () => {
    at(T0);
    const logs = captureLogs();
    const stub = namespace().getByName(freshObjectName());

    // Mixed-project batch: one malformed entry + one valid sibling project.
    const mixedReply = await stub.record([
      {
        project_id: "proj_bad",
        day: "2026-12-09",
        kind: "quarantined",
        reason: "User:alice@example.com",
        count: 1,
      },
      {
        project_id: "proj_valid_sibling",
        day: "2026-12-09",
        kind: "quarantined",
        reason: "segment.missing_distinct_id",
        count: 3,
      },
    ]);
    expect(mixedReply).toEqual({ recorded: 1, skipped: 1 });
    expect(logs.text()).toContain("quarantine_counters.invalid_entries");

    const sibling = await stub.query({ project_id: "proj_valid_sibling", since_day: "2026-12-09" });
    expect(sibling.rows).toEqual([
      {
        day: "2026-12-09",
        kind: "quarantined",
        reason: "segment.missing_distinct_id",
        count: 3,
      },
    ]);
    const badProj = await stub.query({ project_id: "proj_bad", since_day: "2026-12-09" });
    expect(badProj.rows).toEqual([]);

    // Individual malformed shapes are all skipped with zero rows written.
    const isolatedStub = namespace().getByName(freshObjectName());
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
      {
        project_id: "   ",
        day: "2026-12-09",
        kind: "quarantined",
        reason: "schema_invalid",
        count: 1,
      },
    ];
    for (const bad of badEntries) {
      expect(await isolatedStub.record([bad as QuarantineCountIncrement])).toEqual({
        recorded: 0,
        skipped: 1,
      });
    }
    expect((await isolatedStub.query({ since_day: "2026-12-01" })).rows).toEqual([]);

    // Top-level call contract violations (> MAX_RECORD_ENTRIES) still throw TypeError.
    const tooMany = Array.from({ length: MAX_RECORD_ENTRIES + 1 }, (_, i) => ({
      project_id: `p_${i}`,
      day: "2026-12-09",
      kind: "quarantined" as const,
      reason: "schema_invalid",
      count: 1,
    }));
    let thrown: unknown;
    try {
      await isolatedStub.record(tooMany);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(TypeError);
  });

  it("accepts any non-blank project_id matching ingest key/webhook rules (>128 chars included)", async () => {
    at(T0);
    const stub = namespace().getByName(freshObjectName());
    expect(LONG_PROJECT_ID.length).toBeGreaterThan(128);

    const reply = await stub.record([
      {
        project_id: LONG_PROJECT_ID,
        day: "2026-12-09",
        kind: "quarantined",
        reason: "segment.missing_distinct_id",
        count: 2,
      },
    ]);
    expect(reply).toEqual({ recorded: 1, skipped: 0 });

    const byProject = await stub.query({ project_id: LONG_PROJECT_ID, since_day: "2026-12-09" });
    expect(byProject.rows).toEqual([
      {
        day: "2026-12-09",
        kind: "quarantined",
        reason: "segment.missing_distinct_id",
        count: 2,
      },
    ]);
    const allProjects = await stub.query({ since_day: "2026-12-09" });
    expect(allProjects.rows).toEqual(byProject.rows);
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

describe("QuarantineCounterRecorder coalescing and error isolation", () => {
  const inc = (reason: string, count = 1, projectId = "p1"): QuarantineCountIncrement => ({
    project_id: projectId,
    day: "2026-12-09",
    kind: "quarantined",
    reason,
    count,
  });

  it("makes zero calls on empty increments and coalesces concurrent requests into one follow-up RPC", async () => {
    const recorder = new QuarantineCounterRecorder();
    const batches: (readonly QuarantineCountIncrement[])[] = [];
    let releaseFirst: (() => void) | undefined;

    await recorder.enqueue([], async (batch) => {
      batches.push(batch);
    });
    expect(batches).toHaveLength(0);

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

  it("does NOT strand Request B's pending increments when Request A's in-flight RPC rejects (no subsequent traffic)", async () => {
    const logs = captureLogs();
    const recorder = new QuarantineCounterRecorder();
    const attempted: (readonly QuarantineCountIncrement[])[] = [];
    const recorded: QuarantineCountIncrement[] = [];
    let rejectFirst: ((err: Error) => void) | undefined;

    const pA = recorder.enqueue([inc("schema_invalid", 2)], async (batch) => {
      attempted.push(batch);
      if (attempted.length === 1) {
        await new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      recorded.push(...batch);
    });

    // Request B arrives while Request A's RPC is still in flight and joins the drain promise.
    const pB = recorder.enqueue([inc("json_too_large", 3)], async () => {
      throw new Error("should reuse in-flight drain");
    });
    expect(pB).toBe(pA);

    // Request A's RPC fails; NO subsequent ingest traffic arrives.
    rejectFirst?.(new Error("transient DO error"));
    await Promise.all([pA, pB]);

    // A's already-attempted chunk is dropped (not blindly retried), while B IS attempted and recorded.
    expect(attempted).toEqual([[inc("schema_invalid", 2)], [inc("json_too_large", 3)]]);
    expect(recorded).toEqual([inc("json_too_large", 3)]);
    expect(recorder.pendingSize).toBe(0);
    expect(logs.text()).toContain("ingest.quarantine_counter_error");
  });

  it("continues draining remaining chunks in a multi-chunk snapshot when chunk 1 fails", async () => {
    const logs = captureLogs();
    const recorder = new QuarantineCounterRecorder({ maxBatchEntries: 2 });
    const attempted: (readonly QuarantineCountIncrement[])[] = [];
    const recorded: QuarantineCountIncrement[] = [];

    await recorder.enqueue(
      [inc("reason_1", 1), inc("reason_2", 2), inc("reason_3", 3), inc("reason_4", 4)],
      async (chunk) => {
        attempted.push(chunk);
        if (attempted.length === 1) {
          throw new TypeError("chunk 1 RPC failed");
        }
        recorded.push(...chunk);
      },
    );

    expect(attempted).toHaveLength(2);
    expect(attempted[0]).toEqual([inc("reason_1", 1), inc("reason_2", 2)]);
    expect(attempted[1]).toEqual([inc("reason_3", 3), inc("reason_4", 4)]);
    expect(recorded).toEqual([inc("reason_3", 3), inc("reason_4", 4)]);
    expect(recorder.pendingSize).toBe(0);
    expect(logs.text()).toContain("ingest.quarantine_counter_error");
  });

  it("bounds consecutive failures during a prolonged DO outage and recovers cleanly afterward", async () => {
    const logs = captureLogs();
    const recorder = new QuarantineCounterRecorder({
      maxBatchEntries: 1,
      maxConsecutiveFailures: 2,
    });
    let attempts = 0;

    // 4 chunks, every RPC fails: stops after 2 consecutive failures and drops remaining 2.
    await recorder.enqueue([inc("r1", 1), inc("r2", 1), inc("r3", 1), inc("r4", 1)], async () => {
      attempts += 1;
      throw new Error("DO outage");
    });
    expect(attempts).toBe(2);
    expect(recorder.pendingSize).toBe(0);
    expect(logs.text()).toContain("ingest.quarantine_counter_dropped");
    expect(logs.text()).toContain("consecutive_failures");

    // Once DO recovers, subsequent traffic flushes cleanly.
    const recovered: QuarantineCountIncrement[] = [];
    await recorder.enqueue([inc("r5", 7)], async (chunk) => {
      recovered.push(...chunk);
    });
    expect(recovered).toEqual([inc("r5", 7)]);
  });

  it("caps distinct pending keys and logs overflow drops without throwing", async () => {
    const logs = captureLogs();
    const recorder = new QuarantineCounterRecorder({ maxPendingKeys: 2 });
    const recorded: QuarantineCountIncrement[] = [];

    await recorder.enqueue([inc("k1", 1), inc("k2", 2), inc("k3", 3)], async (chunk) => {
      recorded.push(...chunk);
    });
    expect(recorded).toEqual([inc("k1", 1), inc("k2", 2)]);
    expect(logs.text()).toContain("pending_key_limit");
  });

  it("logs a structured warning and never throws when the DO fails", async () => {
    const logs = captureLogs();
    const recorder = new QuarantineCounterRecorder();
    await expect(
      recorder.enqueue([inc("schema_invalid", 2)], async () => {
        throw new TypeError("DO unreachable");
      }),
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

  it("unauthenticated 401 requests (SDK and webhook) make zero calls to QUARANTINE_COUNTERS", async () => {
    fakeStreams();
    captureLogs();
    const recordSpy = vi.fn();
    const testEnv = {
      ...env,
      INGEST_WEBHOOK_REVENUECAT: JSON.stringify([{ project: "proj_rc", token: WEBHOOK_TOKEN }]),
      QUARANTINE_COUNTERS: {
        getByName: () => ({ record: recordSpy, query: vi.fn() }),
      } as never,
    };

    const seg401 = await fetchIngest(
      "/v1/batch",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: basic("bad_write_key") },
        body: json({ batch: [{ type: "track", event: "NoActor", messageId: "m-1" }] }),
      },
      testEnv,
    );
    expect(seg401.status).toBe(401);

    const rc401 = await fetchIngest(
      "/webhooks/revenuecat",
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer wrong_token" },
        body: json({ event: { id: "rc-1", type: "TEST" } }),
      },
      testEnv,
    );
    expect(rc401.status).toBe(401);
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

  it("records RevenueCat missing-actor quarantine and revenuecat_test discard", async () => {
    await resetDefaultCounters();
    fakeStreams();
    captureLogs();
    const today = utcDayString(Date.now());
    const rcEnv = {
      ...env,
      INGEST_WEBHOOK_REVENUECAT: JSON.stringify([{ project: "proj_rc", token: WEBHOOK_TOKEN }]),
    };

    const testEventRes = await fetchIngest(
      "/webhooks/revenuecat",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${WEBHOOK_TOKEN}`,
        },
        body: json({
          api_version: "1.0",
          event: { id: "rc-test-1", type: "TEST", event_timestamp_ms: Date.now() },
        }),
      },
      rcEnv,
    );
    expect(testEventRes.status).toBe(200);

    const missingActorRes = await fetchIngest(
      "/webhooks/revenuecat",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${WEBHOOK_TOKEN}`,
        },
        body: json({
          api_version: "1.0",
          event: { id: "rc-no-actor-1", type: "INITIAL_PURCHASE", event_timestamp_ms: Date.now() },
        }),
      },
      rcEnv,
    );
    expect(missingActorRes.status).toBe(200);

    const rcCounts = await namespace()
      .getByName(QUARANTINE_COUNTERS_OBJECT_NAME)
      .query({ project_id: "proj_rc", since_day: today });
    expect(rcCounts.rows).toEqual([
      { day: today, kind: "discarded", reason: "revenuecat_test", count: 1 },
      { day: today, kind: "quarantined", reason: "revenuecat.missing_distinct_id", count: 1 },
    ]);
  });

  it("records quarantined and discarded counts for accepted >128-char project IDs on both SDK and webhook routes", async () => {
    await resetDefaultCounters();
    fakeStreams();
    captureLogs();
    const today = utcDayString(Date.now());
    const longKey = "FAKE_WRITE_KEY_long_project";
    const longWebhookToken = "wh_tok_long_project_001";
    const longEnv = {
      ...env,
      INGEST_WRITE_KEYS: JSON.stringify({ [longKey]: LONG_PROJECT_ID }),
      INGEST_WEBHOOK_REVENUECAT: JSON.stringify([
        { project: LONG_PROJECT_ID, token: longWebhookToken },
      ]),
    };

    const phRes = await fetchIngest(
      "/batch/",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: json({
          api_key: longKey,
          batch: [{ event: "$snapshot", distinct_id: "u1", properties: {} }],
        }),
      },
      longEnv,
    );
    expect(phRes.status).toBe(200);

    const rcRes = await fetchIngest(
      "/webhooks/revenuecat",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${longWebhookToken}`,
        },
        body: json({
          api_version: "1.0",
          event: { id: "rc-long-1", type: "INITIAL_PURCHASE", event_timestamp_ms: Date.now() },
        }),
      },
      longEnv,
    );
    expect(rcRes.status).toBe(200);

    const counts = await namespace()
      .getByName(QUARANTINE_COUNTERS_OBJECT_NAME)
      .query({ project_id: LONG_PROJECT_ID, since_day: today });
    expect(counts.rows).toEqual([
      { day: today, kind: "discarded", reason: "posthog.snapshot", count: 1 },
      { day: today, kind: "quarantined", reason: "revenuecat.missing_distinct_id", count: 1 },
    ]);
  });

  it("records pre-validation schema_invalid rows emitted by the pipeline validator", async () => {
    await resetDefaultCounters();
    fakeStreams();
    captureLogs();
    const today = utcDayString(Date.now());

    // Synthetic route emitting a schema-invalid EventsRow directly into handleIngest's preparer.
    const route: IngestRoute<{ count: number }> = {
      method: "POST",
      path: "/v1/schema-invalid-test",
      credential: "write_key",
      bodyEncoding: () => "identity",
      parse: () => ({ ok: true, payload: { count: 1 }, writeKey: SEGMENT_KEY }),
      eventCount: (p) => p.count,
      normalize: async (_payload, ctx) => {
        const badRow = { event_id: 12345 } as unknown as EventsRow;
        ctx.onRow?.(badRow, null, 0, -1);
        return {
          events: [badRow],
          identityEdges: [],
          identityEdgeEventIndices: [],
          rejected: [],
          discarded: {},
        };
      },
      success: () => ({ status: 200, body: { success: true } }),
    };

    const execCtx = createExecutionContext();
    const res = await handleIngest(
      new Request("https://ingest.hapsu.test/v1/schema-invalid-test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      env,
      "segment",
      route,
      execCtx,
    );
    await waitOnExecutionContext(execCtx);
    expect(res.status).toBe(200);

    const counts = await namespace()
      .getByName(QUARANTINE_COUNTERS_OBJECT_NAME)
      .query({ project_id: "proj_segment_py", since_day: today });
    expect(counts.rows).toEqual([
      { day: today, kind: "quarantined", reason: "schema_invalid", count: 1 },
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
