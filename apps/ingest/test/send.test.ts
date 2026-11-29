import { env } from "cloudflare:test";
import type { EventsRow } from "@hapsu/schema";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { OBSERVED_EDGE_CACHE_SIZE, observedEdgeCache } from "../src/pipeline/edges.ts";
import { DEFAULT_LIMITS } from "../src/pipeline/limits.ts";
import { LruSet } from "../src/pipeline/lru.ts";
import {
  type SendRowsInput,
  type SendRowsOptions,
  type Streams,
  sendRows,
  streamsFromEnv,
} from "../src/pipeline/send.ts";
import { edgeRow, eventRow, FakeStream, utf8 } from "./helpers.ts";

let log: MockInstance;
let warn: MockInstance;
let error: MockInstance;

beforeEach(() => {
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  error = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function setup(failEvents: number[] = [], failEdges: number[] = []) {
  const events = new FakeStream(new Set(failEvents));
  const identityEdges = new FakeStream(new Set(failEdges));
  return { streams: { events, identityEdges }, events, identityEdges };
}

const noCache: SendRowsOptions = { observedEdgeCache: null };

/** Existing transport cases use one valid parent for their independently constructed edges. */
function sendWithParents(
  streams: Streams,
  input: Omit<SendRowsInput, "identityEdgeEventIndices">,
  options: SendRowsOptions = {},
) {
  return sendRows(
    streams,
    {
      ...input,
      events:
        input.events.length === 0 && input.identityEdges.length > 0 ? [eventRow()] : input.events,
      identityEdgeEventIndices: input.identityEdges.map(() => 0),
    },
    options,
  );
}

function events(n: number, make: (i: number) => Partial<EventsRow> = () => ({})): EventsRow[] {
  return Array.from({ length: n }, (_, i) => eventRow({ event_id: `evt-${i}`, ...make(i) }));
}

describe("sendRows: quarantine", () => {
  it("links edges by parent index even when event IDs are duplicated", async () => {
    const { streams, events: stream, identityEdges } = setup();
    const result = await sendRows(
      streams,
      {
        events: [eventRow({ event_name: "x".repeat(1_000_001) }), eventRow()],
        identityEdges: [edgeRow({ from_id: "bad-parent" }), edgeRow({ from_id: "good-parent" })],
        identityEdgeEventIndices: [0, 1],
      },
      noCache,
    );
    expect(stream.records).toHaveLength(1);
    expect(identityEdges.records.map((edge) => edge.from_id)).toEqual(["good-parent"]);
    expect(result.droppedEdges).toEqual([{ index: 0, reason: "parent_quarantined" }]);
  });

  it("quarantines one invalid row and sends the rest of its batch", async () => {
    const { streams, events: stream } = setup();
    const rows = events(3);
    rows[1] = eventRow({ event_id: "evt-1", event_kind: "pageview" as never });

    const result = await sendWithParents(streams, { events: rows, identityEdges: [] }, noCache);

    expect(result.ok).toBe(true);
    expect(result.events.sent).toEqual([0, 2]);
    expect(result.quarantined).toEqual([
      { stream: "events", index: 1, reason: "schema_invalid", detail: "event_kind: invalid_value" },
    ]);
    expect(stream.calls).toHaveLength(1);
    expect(stream.records).toEqual([rows[0], rows[2]]);
  });

  it("counts each quarantine reason per stream", async () => {
    const { streams } = setup();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const rows = [
      eventRow(),
      eventRow({ event_kind: "bogus" as never }),
      eventRow({ context: cyclic }),
      eventRow({ properties: { blob: "x".repeat(DEFAULT_LIMITS.maxJsonColumnBytes) } }),
      eventRow({ traits: { big: 1n } }),
      eventRow({ event_name: "x".repeat(DEFAULT_LIMITS.maxRowBytes) }),
      eventRow({ event_kind: "bogus" as never }),
    ];
    const edges = [edgeRow(), edgeRow({ normalization_version: 1.5 })];

    const result = await sendWithParents(streams, { events: rows, identityEdges: edges }, noCache);

    expect(result.log.events.quarantined).toEqual({
      schema_invalid: 2,
      json_too_deep: 1,
      json_too_large: 1,
      unserializable: 1,
      row_too_large: 1,
    });
    expect(result.log.identity_edges.quarantined).toEqual({
      schema_invalid: 1,
      json_too_deep: 0,
      json_too_large: 0,
      unserializable: 0,
      row_too_large: 0,
    });
    expect(result.events.sent).toEqual([0]);
    expect(result.identityEdges.sent).toEqual([0]);
    expect(result.quarantined.map((q) => [q.stream, q.index, q.reason])).toEqual([
      ["events", 1, "schema_invalid"],
      ["events", 2, "json_too_deep"],
      ["events", 3, "json_too_large"],
      ["events", 4, "unserializable"],
      ["events", 5, "row_too_large"],
      ["events", 6, "schema_invalid"],
      ["identity_edges", 1, "schema_invalid"],
    ]);
  });

  it("drops edges that fail the discard filter without quarantining them", async () => {
    const { streams, identityEdges } = setup();
    const edges = [
      edgeRow({ from_id: "same", to_id: "same" }),
      edgeRow({ from_id: "undefined" }),
      edgeRow({ to_id: "Guest" }),
      edgeRow(),
    ];
    const result = await sendWithParents(streams, { events: [], identityEdges: edges }, noCache);
    expect(result.droppedEdges).toEqual([
      { index: 0, reason: "self_reference" },
      { index: 1, reason: "placeholder_id" },
      { index: 2, reason: "placeholder_id" },
    ]);
    expect(result.quarantined).toEqual([]);
    expect(identityEdges.records).toEqual([edges[3]]);
  });
});

describe("sendRows: chunking", () => {
  it("splits at 5 MB of UTF-8 bytes, not characters, keeping order", async () => {
    const { streams, events: stream } = setup();
    // ~840 KB per row in 3-byte characters: twelve rows are 3.36M characters (one chunk
    // if length were measured), ~10.08 MB (three chunks), below the 10 MiB output cap.
    const name = "한".repeat(280_000);
    const rows = events(12, () => ({ event_name: name }));

    const result = await sendWithParents(streams, { events: rows, identityEdges: [] }, noCache);

    expect(result.events.sent).toEqual(rows.map((_, i) => i));
    expect(stream.calls.map((c) => c.length)).toEqual([5, 5, 2]);
    for (const call of stream.calls) {
      const json = JSON.stringify(call);
      expect(json.length).toBeLessThan(DEFAULT_LIMITS.maxSendBytes);
      expect(utf8(json)).toBeLessThanOrEqual(DEFAULT_LIMITS.maxSendBytes);
    }
    // Six rows would have crossed the limit.
    expect(utf8(JSON.stringify(rows.slice(0, 6)))).toBeGreaterThan(DEFAULT_LIMITS.maxSendBytes);
    expect(stream.records.map((r) => r.event_id)).toEqual(rows.map((r) => r.event_id));
    expect(result.events.chunksSent).toBe(3);
    expect(result.events.bytesSent).toBe(rows.reduce((sum, r) => sum + utf8(JSON.stringify(r)), 0));
  });

  it("fills a send to exactly the limit with multi-byte rows", async () => {
    const { streams, events: stream } = setup();
    const rows = events(3, (i) => ({ event_name: `구매-${i}` }));
    const exact = utf8(JSON.stringify(rows));
    const limits = { maxSendBytes: exact, maxRowBytes: exact - 2 };

    await sendWithParents(streams, { events: rows, identityEdges: [] }, { ...noCache, limits });
    expect(stream.calls.map((c) => c.length)).toEqual([3]);

    stream.calls.length = 0;
    const tighter = { maxSendBytes: exact - 1, maxRowBytes: exact - 3 };
    await sendWithParents(
      streams,
      { events: rows, identityEdges: [] },
      { ...noCache, limits: tighter },
    );
    expect(stream.calls.map((c) => c.length)).toEqual([2, 1]);
  });

  it("preserves order across chunks with quarantined rows in between", async () => {
    const { streams, events: stream } = setup();
    const rows = events(10, (i) => (i % 3 === 1 ? { time_basis: "late" as never } : {}));
    const oneRow = utf8(JSON.stringify(rows[0]));
    const limits = { maxSendBytes: oneRow * 2 + 3, maxRowBytes: oneRow + 1 };

    const result = await sendWithParents(
      streams,
      { events: rows, identityEdges: [] },
      { ...noCache, limits },
    );

    expect(result.events.sent).toEqual([0, 2, 3, 5, 6, 8, 9]);
    expect(stream.calls.length).toBeGreaterThan(1);
    expect(stream.records.map((r) => r.event_id)).toEqual(
      [0, 2, 3, 5, 6, 8, 9].map((i) => `evt-${i}`),
    );
  });

  it("sends nothing when there are no valid rows", async () => {
    const { streams, events: stream, identityEdges } = setup();
    const result = await sendWithParents(streams, { events: [], identityEdges: [] }, noCache);
    expect(result.ok).toBe(true);
    expect(stream.calls).toEqual([]);
    expect(identityEdges.calls).toEqual([]);
  });
});

describe("sendRows: failures", () => {
  const oneRowLimits = () => {
    const bytes = utf8(JSON.stringify(eventRow({ event_id: "evt-0" })));
    return { maxSendBytes: bytes + 2, maxRowBytes: bytes };
  };

  it("surfaces an events send failure as retryable and skips edges", async () => {
    const { streams, events: stream, identityEdges } = setup([1]);
    const rows = events(3);

    const result = await sendWithParents(
      streams,
      { events: rows, identityEdges: [edgeRow()] },
      { ...noCache, limits: oneRowLimits() },
    );

    expect(result.ok).toBe(false);
    expect(result.retryable).toBe(true);
    expect(result.events.sent).toEqual([0]);
    expect(result.events.unsent).toEqual([1, 2]);
    expect(result.events.chunksSent).toBe(1);
    expect(result.events.chunksTotal).toBe(3);
    expect(result.events.failure).toEqual({
      error: "Error: stream unavailable (call 1)",
      retryable: true,
    });
    // Stops at the first failure.
    expect(stream.calls).toHaveLength(2);
    expect(identityEdges.calls).toEqual([]);
    expect(result.identityEdges).toMatchObject({ skipped: true, unsent: [0], sent: [] });
    expect(result.log.outcome).toBe("events_failed");
    expect(error).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  });

  it("keeps the request ok when only the edges send fails", async () => {
    const { streams, events: stream } = setup([], [0]);
    const rows = events(2);

    const result = await sendWithParents(
      streams,
      { events: rows, identityEdges: [edgeRow(), edgeRow({ from_id: "anon-2" })] },
      noCache,
    );

    expect(result.ok).toBe(true);
    expect(result.events.sent).toEqual([0, 1]);
    expect(stream.records).toEqual(rows);
    expect(result.identityEdges.failure).toMatchObject({ retryable: true });
    expect(result.identityEdges.unsent).toEqual([0, 1]);
    expect(result.log.outcome).toBe("edges_failed");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("describes non-Error throws without their contents and truncates long messages", async () => {
    const thrower = {
      calls: 0,
      async send(): Promise<void> {
        this.calls += 1;
        if (this.calls === 1) throw { secret: "payload" };
        throw new Error("x".repeat(500));
      },
    };
    const first = await sendWithParents(
      { events: thrower, identityEdges: new FakeStream() },
      { events: [eventRow()], identityEdges: [] },
      noCache,
    );
    expect(first.events.failure?.error).toBe("non-error: object");
    const second = await sendWithParents(
      { events: thrower, identityEdges: new FakeStream() },
      { events: [eventRow()], identityEdges: [] },
      noCache,
    );
    expect(second.events.failure?.error.length).toBeLessThanOrEqual(201);
  });
});

describe("sendRows: observed edge suppression", () => {
  const observed = (overrides = {}) => edgeRow({ edge_type: "observed", ...overrides });

  it("sends a repeated observed edge once per request and once per isolate cache", async () => {
    const { streams, identityEdges } = setup();
    const cache = new LruSet(10);
    const edges = [observed({ event_id: "e1" }), observed({ event_id: "e2" })];

    const first = await sendWithParents(
      streams,
      { events: [], identityEdges: edges },
      { observedEdgeCache: cache },
    );
    expect(first.identityEdges.sent).toEqual([0]);
    expect(first.droppedEdges).toEqual([{ index: 1, reason: "duplicate_observed" }]);

    const second = await sendWithParents(
      streams,
      { events: [], identityEdges: [observed({ event_id: "e3" })] },
      { observedEdgeCache: cache },
    );
    expect(second.identityEdges.sent).toEqual([]);
    expect(second.log.identity_edges.dropped.duplicate_observed).toBe(1);
    expect(identityEdges.records.map((r) => r.event_id)).toEqual(["e1"]);
  });

  it("keys on project, from_id and to_id", async () => {
    const { streams } = setup();
    const cache = new LruSet(10);
    const edges = [
      observed(),
      observed({ project_id: "proj_2" }),
      observed({ from_id: "anon-2" }),
      observed({ to_id: "user-2" }),
    ];
    const result = await sendWithParents(
      streams,
      { events: [], identityEdges: edges },
      { observedEdgeCache: cache },
    );
    expect(result.identityEdges.sent).toEqual([0, 1, 2, 3]);
  });

  it("never suppresses identify or alias edges", async () => {
    const { streams } = setup();
    const cache = new LruSet(10);
    const edges = [
      edgeRow(),
      edgeRow(),
      edgeRow({ edge_type: "alias" }),
      edgeRow({ edge_type: "alias" }),
    ];
    await sendWithParents(
      streams,
      { events: [], identityEdges: edges },
      { observedEdgeCache: cache },
    );
    const again = await sendWithParents(
      streams,
      { events: [], identityEdges: edges },
      { observedEdgeCache: cache },
    );
    expect(again.identityEdges.sent).toEqual([0, 1, 2, 3]);
    expect(cache.size).toBe(0);
  });

  it("does not remember edges whose send failed", async () => {
    const failing = setup([], [0]);
    const cache = new LruSet(10);
    await sendWithParents(
      failing.streams,
      { events: [], identityEdges: [observed()] },
      { observedEdgeCache: cache },
    );
    expect(cache.size).toBe(0);

    const { streams } = setup();
    const retry = await sendWithParents(
      streams,
      { events: [], identityEdges: [observed()] },
      { observedEdgeCache: cache },
    );
    expect(retry.identityEdges.sent).toEqual([0]);
  });

  it("sends an evicted edge again", async () => {
    const { streams } = setup();
    const cache = new LruSet(2);
    const a = observed({ from_id: "a" });
    const b = observed({ from_id: "b" });
    const c = observed({ from_id: "c" });
    await sendWithParents(
      streams,
      { events: [], identityEdges: [a, b, c] },
      { observedEdgeCache: cache },
    );
    const again = await sendWithParents(
      streams,
      { events: [], identityEdges: [a, c] },
      { observedEdgeCache: cache },
    );
    // a was evicted by c; c is still cached.
    expect(again.identityEdges.sent).toEqual([0]);
    expect(again.droppedEdges).toEqual([{ index: 1, reason: "duplicate_observed" }]);
  });

  it("still deduplicates within a request when the cache is disabled", async () => {
    const { streams } = setup();
    const result = await sendWithParents(
      streams,
      { events: [], identityEdges: [observed(), observed()] },
      noCache,
    );
    expect(result.identityEdges.sent).toEqual([0]);
  });

  it("uses the per-isolate cache by default", async () => {
    observedEdgeCache.clear();
    try {
      const { streams } = setup();
      const edge = observed({ from_id: "default-cache" });
      await sendWithParents(streams, { events: [], identityEdges: [edge] });
      expect(observedEdgeCache.capacity).toBe(OBSERVED_EDGE_CACHE_SIZE);
      expect(observedEdgeCache.size).toBe(1);
      const again = await sendWithParents(streams, { events: [], identityEdges: [edge] });
      expect(again.droppedEdges).toEqual([{ index: 0, reason: "duplicate_observed" }]);
    } finally {
      observedEdgeCache.clear();
    }
  });
});

describe("sendRows: log line", () => {
  it("writes exactly one stable, payload-free record per call", async () => {
    const { streams } = setup();
    const rows = [
      eventRow({
        distinct_id: "secret-distinct-id",
        properties: { email: "someone@example.com" },
        context: { library: { name: "analytics-python" } },
      }),
      eventRow({ event_kind: "nope" as never, distinct_id: "secret-distinct-id" }),
    ];
    const edges = [
      edgeRow({ from_id: "secret-anon", to_id: "secret-user" }),
      edgeRow({ from_id: "null" }),
    ];

    const result = await sendWithParents(
      streams,
      { events: rows, identityEdges: edges },
      { ...noCache, logContext: { project_id: "proj_1", route: "/v1/batch" } },
    );

    expect(log).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    const [record] = log.mock.calls[0] ?? [];
    expect(record).toBe(result.log);
    const zero = {
      schema_invalid: 0,
      json_too_deep: 0,
      json_too_large: 0,
      unserializable: 0,
      row_too_large: 0,
    };
    expect(record).toEqual({
      msg: "ingest.send",
      v: 1,
      outcome: "ok",
      project_id: "proj_1",
      route: "/v1/batch",
      events: {
        received: 2,
        sent_rows: 1,
        sent_bytes: utf8(JSON.stringify(rows[0])),
        sent_chunks: 1,
        unsent_rows: 0,
        quarantined: { ...zero, schema_invalid: 1 },
        error: null,
      },
      identity_edges: {
        received: 2,
        sent_rows: 1,
        sent_bytes: utf8(JSON.stringify(edges[0])),
        sent_chunks: 1,
        unsent_rows: 0,
        quarantined: zero,
        error: null,
        dropped: {
          parent_quarantined: 0,
          self_reference: 0,
          placeholder_id: 1,
          duplicate_observed: 0,
        },
      },
    });
    const text = JSON.stringify(record);
    for (const secret of ["secret", "someone@example.com", "analytics-python"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("omits absent context fields and records the failing stream's error", async () => {
    const { streams } = setup([0]);
    const result = await sendWithParents(
      streams,
      { events: [eventRow()], identityEdges: [] },
      noCache,
    );
    expect(result.log).not.toHaveProperty("project_id");
    expect(result.log).not.toHaveProperty("route");
    expect(result.log.events.error).toBe("Error: stream unavailable (call 0)");
    expect(result.log.events.unsent_rows).toBe(1);
    expect(error).toHaveBeenCalledWith(result.log);
  });
});

describe("local Pipelines bindings", () => {
  it("binds both streams from wrangler.jsonc to a stub whose send() resolves", async () => {
    const result = await sendWithParents(
      streamsFromEnv(env),
      { events: [eventRow()], identityEdges: [edgeRow()] },
      noCache,
    );
    expect(result.ok).toBe(true);
    expect(result.events.sent).toEqual([0]);
    expect(result.identityEdges.sent).toEqual([0]);
  });
});
