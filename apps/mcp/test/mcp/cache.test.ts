import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CACHE_VERSION,
  CALL_ID_HEADER,
  type CachedCall,
  cachedCall,
  cachePath,
  callToolCached,
  canonicalJson,
  fillToolResult,
  isEmptyResult,
  type ToolResultCache,
} from "../../src/cache/index.ts";
import { createToolRegistry } from "../../src/tools/index.ts";
import { success } from "../../src/tools/respond.ts";
import type { ToolContext } from "../../src/tools/types.ts";
import { context, type FakeEngine, fakeEngine, rowsResult } from "../tools/helpers.ts";
import {
  basinRows,
  connectClient,
  envelope,
  mockBasin,
  TOKEN,
  WORKERS_DEV_HOST,
  worker,
} from "./helpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const registry = createToolRegistry();
const T0 = Date.parse("2026-11-29T12:00:00Z");

function clock(start = T0) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

/**
 * Fake of Workers Caching in front of the ToolResultCache entrypoint: keyed on path and props
 * (as the platform keys on path, ctx.props and entrypoint), stores only responses whose
 * Cache-Control carries max-age, expires them by `now`, and runs the real fill function on a miss.
 */
function fakeWorkersCache(
  engine: FakeEngine,
  now: () => number,
  overrides: Partial<ToolContext> = {},
) {
  const entries = new Map<string, { body: unknown; expiresAt: number }>();
  const fills: CachedCall[] = [];
  const cache: ToolResultCache = {
    async fetch(path, call, callId) {
      const key = `${path} ${canonicalJson(call)}`;
      const entry = entries.get(key);
      if (entry && now() < entry.expiresAt) return { body: entry.body, cacheStatus: "HIT" };
      fills.push(call);
      const ctx = context(engine, {
        ...overrides,
        namespace: call.namespace,
        ...(call.default_project !== null ? { defaultProjectId: call.default_project } : {}),
      });
      const res = await fillToolResult(registry, call, callId, ctx, now);
      const body: unknown = await res.json();
      const maxAge = /max-age=(\d+)/.exec(res.headers.get("Cache-Control") ?? "");
      if (maxAge) entries.set(key, { body, expiresAt: now() + Number(maxAge[1]) * 1000 });
      return { body, cacheStatus: maxAge ? "MISS" : "BYPASS" };
    },
  };
  return { cache, entries, fills };
}

const listEventsResult = rowsResult(["event_kind", "event_name"], [["track", "Purchase"]]);

describe("callToolCached (fake Workers Caching)", () => {
  it("misses, stores, then hits with the entry's age and the original query metrics", async () => {
    const engine = fakeEngine({ query: listEventsResult });
    const t = clock();
    const wc = fakeWorkersCache(engine, t.now);
    const opts = { cache: wc.cache, dataScope: "all", now: t.now };
    const first = await callToolCached(registry, "list_events", {}, context(engine), opts);
    expect(first.cache).toEqual({ status: "miss", ttl_seconds: 600, lookup_ms: 0 });
    t.advance(125_000);
    const second = await callToolCached(registry, "list_events", {}, context(engine), opts);
    expect(second.cache).toEqual({
      status: "hit",
      age_seconds: 125,
      ttl_seconds: 600,
      lookup_ms: 0,
    });
    expect(second.response).toEqual(first.response);
    expect(engine.queried).toHaveLength(1);
  });

  it("records lookup_ms across the cache fetch on both miss and hit", async () => {
    const engine = fakeEngine({ query: listEventsResult });
    const t = clock();
    const wc = fakeWorkersCache(engine, t.now);
    const timedCache: ToolResultCache = {
      async fetch(path, call, callId) {
        const res = await wc.cache.fetch(path, call, callId);
        t.advance(res.cacheStatus === "HIT" ? 7 : 340);
        return res;
      },
    };
    const opts = { cache: timedCache, dataScope: "all", now: t.now };
    const first = await callToolCached(registry, "list_events", {}, context(engine), opts);
    expect(first.cache).toEqual({ status: "miss", ttl_seconds: 600, lookup_ms: 340 });
    t.advance(10_000);
    const second = await callToolCached(registry, "list_events", {}, context(engine), opts);
    expect(second.cache).toEqual({
      status: "hit",
      age_seconds: 10,
      ttl_seconds: 600,
      lookup_ms: 7,
    });
  });

  it("expires entries after the tool's TTL", async () => {
    const engine = fakeEngine({ query: listEventsResult });
    const t = clock();
    const opts = { cache: fakeWorkersCache(engine, t.now).cache, dataScope: "all", now: t.now };
    await callToolCached(registry, "get_status", {}, context(engine), opts);
    t.advance(299_999);
    expect(
      (await callToolCached(registry, "get_status", {}, context(engine), opts)).cache?.status,
    ).toBe("hit");
    t.advance(1);
    const expired = await callToolCached(registry, "get_status", {}, context(engine), opts);
    expect(expired.cache).toEqual({ status: "miss", ttl_seconds: 300, lookup_ms: 0 });
    expect(engine.queried).toHaveLength(2);
  });

  it("reruns the tool if the cache serves an entry older than the TTL by our clock", async () => {
    const engine = fakeEngine({ query: listEventsResult });
    const t = clock();
    const stale: ToolResultCache = {
      async fetch(_path, call) {
        const res = await fillToolResult(
          registry,
          call,
          "someone-else",
          context(engine),
          () => T0 - 601_000,
        );
        return { body: await res.json(), cacheStatus: "HIT" };
      },
    };
    const res = await callToolCached(registry, "list_events", {}, context(engine), {
      cache: stale,
      dataScope: "all",
      now: t.now,
    });
    expect(res.cache).toEqual({ status: "miss", ttl_seconds: 600, lookup_ms: 0 });
    expect(engine.queried).toHaveLength(2);
  });

  it("stores successes only for each tool's declared TTL: 5, 10 and 15 minutes", async () => {
    const calls: [string, unknown][] = [
      ["get_status", {}],
      ["list_events", {}],
      ["list_property_keys", { event_name: "Purchase" }],
      ["resolve_identity", { id: "user-42" }],
    ];
    const ttls: (string | null)[] = [];
    for (const [tool, input] of calls) {
      const call = cachedCall(
        tool,
        registry.get(tool)?.input.parse(input),
        context(fakeEngine()),
        "all",
      );
      // A non-empty result for each tool: empty results are never stored.
      const query =
        tool === "list_property_keys"
          ? rowsResult(["properties"], [['{"plan":"pro"}']])
          : listEventsResult;
      const res = await fillToolResult(registry, call, "id", context(fakeEngine({ query })));
      ttls.push(res.headers.get("Cache-Control"));
    }
    expect(ttls).toEqual(["max-age=300", "max-age=600", "max-age=900", "max-age=300"]);
  });

  it("never stores an error, so the next call runs again", async () => {
    let fail = true;
    const engine = fakeEngine({
      query: () =>
        fail
          ? { ok: false, error: { kind: "timeout", message: "timed out", retryable: true } }
          : listEventsResult,
    });
    const t = clock();
    const wc = fakeWorkersCache(engine, t.now);
    const opts = { cache: wc.cache, dataScope: "all", now: t.now };
    const first = await callToolCached(registry, "list_events", {}, context(engine), opts);
    expect(first.response.ok).toBe(false);
    expect(wc.entries.size).toBe(0);
    fail = false;
    const second = await callToolCached(registry, "list_events", {}, context(engine), opts);
    expect(second.response.ok).toBe(true);
    expect(second.cache?.status).toBe("miss");
    expect(engine.queried).toHaveLength(2);
  });

  it("list_projects: an empty list is never stored, a new project shows next call, and a cached list refreshes at 300 s (#334, #325)", async () => {
    const columns = ["project_id", "approx_rows", "oldest_ingest_ts", "latest_ingest_ts"];
    let projects: (readonly unknown[])[] = [];
    const engine = fakeEngine({ query: () => rowsResult(columns, projects) });
    const t = clock();
    const wc = fakeWorkersCache(engine, t.now);
    const opts = { cache: wc.cache, dataScope: "all", now: t.now };
    const listed = async () => {
      const res = await callToolCached(registry, "list_projects", {}, context(engine), opts);
      if (!res.response.ok) throw new Error("list_projects failed");
      return {
        ids: (res.response.rows ?? []).map((row) => row[0]),
        status: res.cache?.status,
      };
    };

    // Empty instance: answered, never stored.
    expect(await listed()).toEqual({ ids: [], status: "miss" });
    expect(wc.entries.size).toBe(0);

    // Project A gets its first rows: it shows on the very next call, which is then stored.
    projects = [["A", 3, "2026-11-29 11:00:00", "2026-11-29 11:59:00"]];
    t.advance(1_000);
    expect(await listed()).toEqual({ ids: ["A"], status: "miss" });
    expect(wc.entries.size).toBe(1);

    // Project B arrives: the cached list holds until the 300 s TTL, then refreshes.
    projects = [["B", 1, "2026-11-29 12:00:00", "2026-11-29 12:00:01"], ...projects];
    t.advance(299_999);
    expect(await listed()).toEqual({ ids: ["A"], status: "hit" });
    t.advance(1);
    expect(await listed()).toEqual({ ids: ["B", "A"], status: "miss" });
    expect(engine.queried).toHaveLength(3);
  });

  it("never stores an empty result, so events that arrive later show up on the next call", async () => {
    let rows: (readonly unknown[])[] = [];
    const engine = fakeEngine({ query: () => rowsResult(["event_kind", "event_name"], rows) });
    const t = clock();
    const wc = fakeWorkersCache(engine, t.now);
    const opts = { cache: wc.cache, dataScope: "all", now: t.now };
    const first = await callToolCached(registry, "list_events", {}, context(engine), opts);
    expect(first.response.ok && first.response.row_count).toBe(0);
    expect(wc.entries.size).toBe(0);
    rows = [["track", "Purchase"]];
    t.advance(30_000);
    const second = await callToolCached(registry, "list_events", {}, context(engine), opts);
    expect(second.response.ok && second.response.row_count).toBe(1);
    expect(second.cache?.status).toBe("miss");
    // Once non-empty, the result is cached as before.
    t.advance(30_000);
    const third = await callToolCached(registry, "list_events", {}, context(engine), opts);
    expect(third.cache?.status).toBe("hit");
    expect(engine.queried).toHaveLength(2);
  });

  it("never stores a get_status whose tables count zero rows", async () => {
    const statusRows = (n: number) =>
      rowsResult(
        ["table_name", "approx_rows", "latest_ingest_ts"],
        [
          ["events", n, null],
          ["identity_edges", 0, null],
        ],
      );
    let count = 0;
    const engine = fakeEngine({ query: () => statusRows(count) });
    const t = clock();
    const wc = fakeWorkersCache(engine, t.now);
    const opts = { cache: wc.cache, dataScope: "all", now: t.now };
    await callToolCached(registry, "get_status", {}, context(engine), opts);
    expect(wc.entries.size).toBe(0);
    count = 1;
    const second = await callToolCached(registry, "get_status", {}, context(engine), opts);
    expect(second.cache?.status).toBe("miss");
    expect(wc.entries.size).toBe(1);
    expect(
      (await callToolCached(registry, "get_status", {}, context(engine), opts)).cache?.status,
    ).toBe("hit");
  });

  it("reruns the tool if the cache serves an empty entry", async () => {
    const engine = fakeEngine({ query: rowsResult(["event_kind", "event_name"], []) });
    const stored: ToolResultCache = {
      async fetch(_path, call) {
        const res = await fillToolResult(registry, call, "someone-else", context(engine), () => T0);
        return { body: await res.json(), cacheStatus: "HIT" };
      },
    };
    const res = await callToolCached(registry, "list_events", {}, context(engine), {
      cache: stored,
      dataScope: "all",
      now: () => T0,
    });
    expect(res.cache?.status).toBe("miss");
    expect(engine.queried).toHaveLength(2);
  });

  it("marks an empty result uncacheable for the platform", async () => {
    const engine = fakeEngine({ query: rowsResult(["event_kind", "event_name"], []) });
    const call = cachedCall("list_events", { days: 30, limit: 200 }, context(engine), "all");
    const res = await fillToolResult(registry, call, "id", context(engine));
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("marks an error response uncacheable for the platform", async () => {
    const engine = fakeEngine({
      query: { ok: false, error: { kind: "upstream", message: "502", retryable: true } },
    });
    const call = cachedCall("list_events", { days: 30, limit: 200 }, context(engine), "all");
    const res = await fillToolResult(registry, call, "id", context(engine));
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it.each([
    ["get_schema", {}],
    [
      "run_sql",
      { sql: "SELECT 1 AS x FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '1 day'" },
    ],
  ])("never caches %s", async (name, input) => {
    const engine = fakeEngine();
    const wc = fakeWorkersCache(engine, () => T0);
    const res = await callToolCached(registry, name, input, context(engine), {
      cache: wc.cache,
      dataScope: "all",
    });
    expect(res.response.ok).toBe(true);
    expect(res.cache).toBeUndefined();
    expect(wc.fills).toHaveLength(0);
  });

  it("does not send invalid input to the cache", async () => {
    const wc = fakeWorkersCache(fakeEngine(), () => T0);
    const res = await callToolCached(registry, "list_events", { days: 0 }, context(fakeEngine()), {
      cache: wc.cache,
      dataScope: "all",
    });
    expect(res.response.ok).toBe(false);
    expect(res.cache).toBeUndefined();
    expect(wc.fills).toHaveLength(0);
  });

  it("answers fresh and reports unavailable without a cache", async () => {
    const engine = fakeEngine({ query: listEventsResult });
    const opts = { cache: undefined, dataScope: "all" };
    const first = await callToolCached(registry, "list_events", {}, context(engine), opts);
    const second = await callToolCached(registry, "list_events", {}, context(engine), opts);
    expect(first.response.ok && second.response.ok).toBe(true);
    expect([first.cache, second.cache]).toEqual([
      { status: "unavailable" },
      { status: "unavailable" },
    ]);
    expect(engine.queried).toHaveLength(2);
  });

  it("reports unavailable when the entrypoint answered without Cf-Cache-Status (caching off)", async () => {
    const engine = fakeEngine({ query: listEventsResult });
    const uncached: ToolResultCache = {
      async fetch(_path, call, callId) {
        const res = await fillToolResult(registry, call, callId, context(engine));
        return { body: await res.json(), cacheStatus: null };
      },
    };
    const res = await callToolCached(registry, "list_events", {}, context(engine), {
      cache: uncached,
      dataScope: "all",
    });
    expect(res.response.ok).toBe(true);
    expect(res.cache).toEqual({ status: "unavailable" });
    expect(engine.queried).toHaveLength(1);
  });

  it.each([
    ["throws", async () => Promise.reject(new Error("loopback down"))],
    ["returns a malformed body", async () => ({ body: { nope: true }, cacheStatus: "HIT" })],
  ])("answers fresh and reports unavailable when the cache %s", async (_label, fetch) => {
    const engine = fakeEngine({ query: listEventsResult });
    const res = await callToolCached(registry, "list_events", {}, context(engine), {
      cache: { fetch } as ToolResultCache,
      dataScope: "all",
    });
    expect(res.response.ok).toBe(true);
    expect(res.cache).toEqual({ status: "unavailable" });
  });

  it("separates results by input, project, default project, namespace and scope", async () => {
    const engine = fakeEngine({ query: listEventsResult });
    const t = clock();
    const wc = fakeWorkersCache(engine, t.now);
    const run = (input: unknown, scope = "all", overrides: Partial<ToolContext> = {}) =>
      callToolCached(registry, "list_events", input, context(engine, overrides), {
        cache: wc.cache,
        dataScope: scope,
        now: t.now,
      });
    await run({});
    await run({ days: 7 });
    await run({ project_id: "a" });
    await run({ project_id: "b" });
    await run({}, "all", { defaultProjectId: "a" });
    await run({}, "all", { namespace: "other" });
    await run({}, "project:a");
    expect(wc.entries.size).toBe(7);
    expect(engine.queried).toHaveLength(7);
    // The same call again hits.
    expect((await run({ project_id: "a" })).cache?.status).toBe("hit");
  });

  it("normalizes defaults and key order through the tool schema", async () => {
    const engine = fakeEngine({ query: listEventsResult });
    const wc = fakeWorkersCache(engine, () => T0);
    const opts = { cache: wc.cache, dataScope: "all", now: () => T0 };
    await callToolCached(registry, "list_events", {}, context(engine), opts);
    await callToolCached(registry, "list_events", { days: 30 }, context(engine), opts);
    await callToolCached(registry, "list_events", { limit: 200, days: 30 }, context(engine), opts);
    expect(wc.entries.size).toBe(1);
    expect(engine.queried).toHaveLength(1);
  });
});

describe("isEmptyResult", () => {
  const ok = (tool: string, columns: string[], rows: unknown[][], format?: "tsv") =>
    success(tool, { columns, rows, query: null, ...(format ? { format } : {}) });

  it.each([
    ["no rows", ok("list_events", ["event_name"], []), true],
    ["no rows (tsv)", ok("get_user_timeline", ["event_name"], [], "tsv"), true],
    ["rows", ok("list_events", ["event_name"], [["Purchase"]]), false],
    [
      "rows of a tool with no count column",
      ok("resolve_identity", ["distinct_id"], [["u"]]),
      false,
    ],
    [
      "funnel with 0 users in every step",
      ok(
        "funnel",
        ["step", "users"],
        [
          [1, 0],
          [2, 0],
        ],
      ),
      true,
    ],
    [
      "funnel with users in step 1",
      ok(
        "funnel",
        ["step", "users"],
        [
          [1, 3],
          [2, 0],
        ],
      ),
      false,
    ],
    [
      "metric_timeseries with 0 in every bucket",
      ok(
        "metric_timeseries",
        ["bucket_utc", "value"],
        [
          ["d1", 0],
          ["d2", 0],
        ],
        "tsv",
      ),
      true,
    ],
    [
      "metric_timeseries with a non-zero bucket",
      ok(
        "metric_timeseries",
        ["bucket_utc", "value"],
        [
          ["d1", 0],
          ["d2", 2.5],
        ],
        "tsv",
      ),
      false,
    ],
    [
      "get_status with 0 or NULL rows in every table",
      ok(
        "get_status",
        ["table_name", "approx_rows"],
        [
          ["events", "0"],
          ["identity_edges", null],
        ],
      ),
      true,
    ],
    [
      "get_status with events",
      ok(
        "get_status",
        ["table_name", "approx_rows"],
        [
          ["events", "4"],
          ["identity_edges", 0],
        ],
      ),
      false,
    ],
    [
      "a count tool without its count column",
      ok("get_status", ["table_name"], [["events"]]),
      false,
    ],
  ])("%s", (_label, response, empty) => {
    expect(isEmptyResult(response)).toBe(empty);
  });

  it("is false for an error", () => {
    expect(
      isEmptyResult({
        ok: false,
        tool: "list_events",
        error: { code: "timeout", message: "m", hint: "h", retryable: true },
        query: null,
      }),
    ).toBe(false);
  });
});

describe("cache keys", () => {
  const ctx = { namespace: "hapsu", defaultProjectId: undefined };

  it("carries the call as props and only a digest in the path", async () => {
    const call = cachedCall("resolve_identity", { id: "user-42@example.com" }, ctx, "all");
    expect(call).toEqual({
      version: CACHE_VERSION,
      tool: "resolve_identity",
      input: { id: "user-42@example.com" },
      default_project: null,
      namespace: "hapsu",
      scope: "all",
    });
    const path = await cachePath(call);
    expect(path).toMatch(new RegExp(`^/${CACHE_VERSION}/resolve_identity/[0-9a-f]{64}$`));
    expect(path).not.toContain("user-42");
  });

  it("holds nothing from the environment beyond namespace and default project", () => {
    const call = cachedCall(
      "get_status",
      {},
      context(fakeEngine(), { defaultProjectId: "p1" }),
      "all",
    );
    expect(Object.keys(call).sort()).toEqual([
      "default_project",
      "input",
      "namespace",
      "scope",
      "tool",
      "version",
    ]);
  });

  it("separates a project given in the input from the same project as the server default", async () => {
    const inInput = await cachePath(cachedCall("list_events", { project_id: "p1" }, ctx, "all"));
    const asDefault = await cachePath(
      cachedCall("list_events", {}, { ...ctx, defaultProjectId: "p1" }, "all"),
    );
    expect(inInput).not.toBe(asDefault);
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe('{"a":[{"c":2,"d":1}],"b":1}');
  });
});

describe("ToolResultCache entrypoint", () => {
  type Factory = (options?: { props: unknown }) => { fetch(r: Request): Promise<Response> };
  const entrypoint = (exports as unknown as { ToolResultCache: Factory }).ToolResultCache;

  async function request(
    props: unknown,
    init: { path?: string; callId?: string | null; method?: string } = {},
  ) {
    const call = props as CachedCall;
    const path = init.path ?? (await cachePath(call));
    const headers: Record<string, string> = {};
    if (init.callId !== null) headers[CALL_ID_HEADER] = init.callId ?? "call-1";
    return entrypoint(props === undefined ? undefined : { props }).fetch(
      new Request(`https://tool-cache.invalid${path}`, { method: init.method ?? "GET", headers }),
    );
  }

  const goodCall = cachedCall(
    "get_status",
    {},
    { namespace: "hapsu", defaultProjectId: undefined },
    "all",
  );

  it("computes a result for a well-formed call", async () => {
    mockBasin(() => basinRows([{ table_name: "events", approx_rows: 3 }]));
    const res = await request(goodCall);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("max-age=300");
    const body = (await res.json()) as { filled_by: string; response: { ok: boolean } };
    expect(body.filled_by).toBe("call-1");
    expect(body.response.ok).toBe(true);
  });

  it.each([
    ["no props (as a public request would have)", undefined, {}],
    ["empty props", {}, {}],
    ["another cache version", { ...goodCall, version: "v0" }, {}],
    ["an uncached tool", { ...goodCall, tool: "run_sql" }, {}],
    ["an unknown tool", { ...goodCall, tool: "drop_table" }, {}],
    ["a path that does not match the props", goodCall, { path: "/v1/get_status/0000" }],
    ["no call id", goodCall, { callId: null }],
    ["POST", goodCall, { method: "POST" }],
  ])("refuses %s with an uncacheable 404 and runs nothing", async (_label, props, init) => {
    const basin = mockBasin();
    const path = (init as { path?: string }).path ?? (await cachePath(goodCall));
    const res = await request(props, { ...(init as object), path });
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(basin.calls).toHaveLength(0);
  });
});

describe("cache through the Worker (Vitest does not run Workers Caching)", () => {
  it("answers through the cached entrypoint and reports the cache unavailable", async () => {
    const basin = mockBasin();
    const client = await connectClient({ token: TOKEN });
    const first = envelope(await client.callTool({ name: "list_events", arguments: { days: 41 } }));
    const second = envelope(
      await client.callTool({ name: "list_events", arguments: { days: 41 } }),
    );
    expect(first.ok && second.ok).toBe(true);
    expect(first.cache).toEqual({ status: "unavailable" });
    expect(second.cache).toEqual({ status: "unavailable" });
    expect(basin.queries()).toHaveLength(2);
    await client.close();
  });

  it("works the same on workers.dev", async () => {
    mockBasin();
    const client = await connectClient({ token: TOKEN, host: WORKERS_DEV_HOST });
    const res = envelope(await client.callTool({ name: "get_status", arguments: {} }));
    expect(res.ok).toBe(true);
    expect(res.cache).toEqual({ status: "unavailable" });
    await client.close();
  });

  it("checks authentication before the cache: a refused request never reaches it", async () => {
    const basin = mockBasin();
    const call = JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "list_events", arguments: { days: 44 } },
    });
    for (const authorization of [undefined, "Bearer wrong-token", `Basic ${btoa(TOKEN)}`]) {
      const res = await worker("https://mcp.hapsu.test/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(authorization ? { Authorization: authorization } : {}),
        },
        body: call,
      });
      expect(res.status).toBe(401);
      const text = await res.text();
      expect(text).not.toContain("approx_events");
      expect(text).not.toContain("cache");
    }
    expect(basin.calls).toHaveLength(0);
  });
});
