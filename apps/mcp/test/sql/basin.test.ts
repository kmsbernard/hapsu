import { afterEach, describe, expect, it, vi } from "vitest";
import day0Report from "../../../../docs/day0-smoke-report.json";
import { BasinSqlClient, basinSqlClientFromEnv, estimatePlanBytes } from "../../src/sql/basin.ts";
import { MAX_QUERY_TIMEOUT_MS } from "../../src/sql/engine.ts";

const ACCOUNT = "acc0123456789abcdef";
const BUCKET = "hapsu-m1-abc123";
const TOKEN = "tok_SECRET_value-123";

// Real responses measured in Day 0 (docs/day0-smoke-report.json).
type Day0Result = { id: number; details: Record<string, unknown> };
const day0 = (id: number) =>
  (day0Report.results as unknown as Day0Result[]).find((r) => r.id === id)?.details as Record<
    string,
    unknown
  >;
const QUERY_OK = day0(3).full_response_sample;
const EXPLAIN_FULL = day0(1).explain_full_sample;
const EXPLAIN_EMPTY = day0(1).explain_received_at_future_sample;
const MIN_BY_ERROR = (day0(6).min_by_support as { error: unknown }).error;

interface Call {
  url: string;
  init: RequestInit;
}

function mockFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return respond(call);
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function client(respond: (call: Call) => Response | Promise<Response>, timeoutMs?: number) {
  const mock = mockFetch(respond);
  const c = new BasinSqlClient({
    accountId: ACCOUNT,
    bucket: BUCKET,
    token: TOKEN,
    fetch: mock.fetch,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  return { client: c, calls: mock.calls };
}

/** A fetch that only settles when its signal aborts. */
function hangingFetch(call: Call): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = call.init.signal;
    signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("BasinSqlClient.query", () => {
  it("posts the query to the Basin SQL endpoint with the bearer token", async () => {
    const { client: c, calls } = client(() => json(QUERY_OK));
    await c.query("SELECT COUNT(*) AS cnt FROM hapsu.events");
    expect(calls).toHaveLength(1);
    const call = calls[0] as Call;
    expect(call.url).toBe(
      `https://api.sql.cloudflarestorage.com/api/v1/accounts/${ACCOUNT}/basin-sql/query/${BUCKET}`,
    );
    expect(call.init.method).toBe("POST");
    const headers = new Headers(call.init.headers);
    expect(headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(call.init.body as string)).toEqual({
      query: "SELECT COUNT(*) AS cnt FROM hapsu.events",
    });
  });

  it("returns columns, rows, measured metrics and elapsed time (Day 0 check 3 shape)", async () => {
    const { client: c } = client(() => json(QUERY_OK));
    const res = await c.query("SELECT COUNT(*) AS cnt FROM hapsu.events");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.columns).toEqual([{ name: "cnt", type: "int64" }]);
    expect(res.value.rows).toEqual([[5]]);
    expect(res.value.metrics).toEqual({
      bytesScanned: 20408,
      filesScanned: 6,
      storageRequests: 4,
      cacheHits: 3,
    });
    expect(res.value.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it("keeps column order from the schema and fills missing values with null", async () => {
    const body = {
      result: {
        schema: [
          { name: "b", descriptor: "Utf8" },
          { name: "a", descriptor: { type: { name: "int64" }, nullable: true } },
        ],
        rows: [{ a: 1, b: "x" }, { b: "y" }],
        metrics: {},
      },
      success: true,
      errors: [],
      messages: [],
    };
    const { client: c } = client(() => json(body));
    const res = await c.query("SELECT b, a FROM t");
    expect(res.ok && res.value.columns).toEqual([
      { name: "b", type: "Utf8" },
      { name: "a", type: "int64" },
    ]);
    expect(res.ok && res.value.rows).toEqual([
      ["x", 1],
      ["y", null],
    ]);
    expect(res.ok && res.value.metrics).toEqual({
      bytesScanned: null,
      filesScanned: null,
      storageRequests: null,
      cacheHits: null,
    });
  });

  it("falls back to row keys when the schema is missing", async () => {
    const { client: c } = client(() => json({ result: { rows: [{ x: 1, y: 2 }] }, success: true }));
    const res = await c.query("SELECT x, y FROM t");
    expect(res.ok && res.value.columns.map((col) => col.name)).toEqual(["x", "y"]);
    expect(res.ok && res.value.rows).toEqual([[1, 2]]);
  });
});

describe("BasinSqlClient.explain", () => {
  it("prefixes EXPLAIN FORMAT JSON and sums plan bytes (Day 0 check 1)", async () => {
    const { client: c, calls } = client(() => json(EXPLAIN_FULL));
    const res = await c.explain("SELECT event_id FROM hapsu.events");
    expect(JSON.parse((calls[0] as Call).init.body as string)).toEqual({
      query: "EXPLAIN FORMAT JSON SELECT event_id FROM hapsu.events",
    });
    expect(res.ok && res.value.estimatedBytes).toBe(12352);
    expect(res.ok && (res.value.plan as { name: string }).name).toBe("DataSourceExec");
  });

  it("estimates 0 bytes for a fully pruned plan (EmptyExec)", async () => {
    const { client: c } = client(() => json(EXPLAIN_EMPTY));
    const res = await c.explain("SELECT event_id FROM hapsu.events WHERE received_at > now()");
    expect(res.ok && res.value.estimatedBytes).toBe(0);
  });

  it("returns null when a scan node reports no size", async () => {
    const plan = JSON.stringify({
      name: "ProjectionExec",
      children: [{ name: "DataSourceExec", table: "hapsu.events" }],
    });
    const { client: c } = client(() =>
      json({ result: { schema: [], rows: [{ plan }], metrics: {} }, success: true }),
    );
    const res = await c.explain("SELECT 1 FROM hapsu.events");
    expect(res.ok && res.value.estimatedBytes).toBeNull();
  });

  it("returns null when the plan is not JSON", async () => {
    const { client: c } = client(() =>
      json({
        result: { rows: [{ plan: "DataSourceExec: table=hapsu.events" }], metrics: {} },
        success: true,
      }),
    );
    const res = await c.explain("SELECT 1 FROM hapsu.events");
    expect(res.ok && res.value.estimatedBytes).toBeNull();
  });

  it("sums bytes across several scan nodes", () => {
    const plan = {
      name: "HashJoinExec",
      children: [
        { name: "DataSourceExec", table: "hapsu.events", bytes: 100 },
        { name: "DataSourceExec", table: "hapsu.identity_edges", bytes: 23 },
      ],
    };
    expect(estimatePlanBytes([JSON.stringify(plan)])).toBe(123);
  });
});

describe("BasinSqlClient errors", () => {
  it("classifies the Day 0 MIN_BY 400 as invalid SQL with its code", async () => {
    const { client: c } = client(() => json(MIN_BY_ERROR, 400));
    const res = await c.query("SELECT MIN_BY(a, b) FROM t");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toMatchObject({
      kind: "invalid_sql",
      status: 400,
      code: 40004,
      retryable: false,
    });
    expect(res.error.message).toContain("Invalid function 'min_by'");
  });

  it("classifies a 400 that reads like a resource budget as budget_rejected", async () => {
    const body = {
      result: null,
      success: false,
      errors: [
        { code: 40010, message: "query rejected: estimated memory exceeds the query budget" },
      ],
    };
    const { client: c } = client(() => json(body, 400));
    const res = await c.query("SELECT COUNT(DISTINCT event_id) FROM hapsu.events");
    expect(!res.ok && res.error).toMatchObject({
      kind: "budget_rejected",
      status: 400,
      code: 40010,
    });
  });

  it("classifies a missing table (404, code 40010) as invalid SQL, not retryable", async () => {
    // Shape measured on a live stack: {"success":false,"errors":[{"code":40010,"message":...}]}
    const { client: c } = client(() =>
      Response.json(
        {
          success: false,
          errors: [{ code: 40010, message: 'iceberg table not found "hapsu.nope"' }],
        },
        { status: 404 },
      ),
    );
    const res = await c.query("SELECT 1 FROM hapsu.nope");
    expect(!res.ok && res.error).toMatchObject({
      kind: "invalid_sql",
      status: 404,
      code: 40010,
      retryable: false,
    });
  });

  it("classifies 502 Bad Gateway as a retryable upstream failure", async () => {
    const { client: c } = client(
      () => new Response("<html>502 Bad Gateway</html>", { status: 502 }),
    );
    const res = await c.query("SELECT 1");
    expect(!res.ok && res.error).toMatchObject({ kind: "upstream", status: 502, retryable: true });
    expect(!res.ok && res.error.message).toContain("502");
  });

  it.each([500, 503])("classifies %i as upstream", async (status) => {
    const { client: c } = client(() =>
      json({ success: false, errors: [{ code: 1, message: "boom" }] }, status),
    );
    const res = await c.query("SELECT 1");
    expect(!res.ok && res.error).toMatchObject({ kind: "upstream", status, retryable: true });
  });

  it("classifies 429 as retryable upstream", async () => {
    const { client: c } = client(() => json({ success: false, errors: [] }, 429));
    expect(await c.query("SELECT 1")).toMatchObject({
      ok: false,
      error: { kind: "upstream", retryable: true },
    });
  });

  it("classifies a gateway timeout (504) as timeout", async () => {
    const { client: c } = client(() => new Response("timeout", { status: 504 }));
    expect(await c.query("SELECT 1")).toMatchObject({
      ok: false,
      error: { kind: "timeout", status: 504 },
    });
  });

  it.each([401, 403])("classifies %i as auth", async (status) => {
    const { client: c } = client(() =>
      json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, status),
    );
    expect(await c.query("SELECT 1")).toMatchObject({
      ok: false,
      error: { kind: "auth", status, retryable: false },
    });
  });

  it("classifies a Cloudflare auth code sent with 400 as auth", async () => {
    const { client: c } = client(() =>
      json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 400),
    );
    expect(await c.query("SELECT 1")).toMatchObject({
      ok: false,
      error: { kind: "auth", code: 10000 },
    });
  });

  it("treats HTTP 200 with success:false as an upstream failure", async () => {
    const { client: c } = client(() =>
      json({ result: null, success: false, errors: [{ code: 7, message: "odd" }] }),
    );
    expect(await c.query("SELECT 1")).toMatchObject({
      ok: false,
      error: { kind: "upstream", status: 200, code: 7 },
    });
  });

  it("reports a network failure as retryable upstream", async () => {
    const { client: c } = client(() => {
      throw new TypeError("network connection lost");
    });
    expect(await c.query("SELECT 1")).toMatchObject({
      ok: false,
      error: {
        kind: "upstream",
        retryable: true,
        message: "network error: network connection lost",
      },
    });
  });

  it("times out and aborts the request", async () => {
    let signal: AbortSignal | undefined;
    const { client: c } = client((call) => {
      signal = call.init.signal ?? undefined;
      return hangingFetch(call);
    });
    const res = await c.query("SELECT 1", { timeoutMs: 20 });
    expect(res).toMatchObject({ ok: false, error: { kind: "timeout", retryable: true } });
    expect(!res.ok && res.error.message).toContain("20 ms");
    expect(signal?.aborted).toBe(true);
  });

  it("clamps the timeout to 30 seconds", async () => {
    const spy = vi.spyOn(globalThis, "setTimeout");
    const { client: c } = client(() => json(QUERY_OK));
    await c.query("SELECT 1", { timeoutMs: 120_000 });
    expect(spy).toHaveBeenCalledWith(expect.any(Function), MAX_QUERY_TIMEOUT_MS);
    spy.mockClear();
    await c.explain("SELECT 1");
    expect(spy).toHaveBeenCalledWith(expect.any(Function), MAX_QUERY_TIMEOUT_MS);
  });

  it("stops when the caller aborts", async () => {
    const controller = new AbortController();
    const { client: c } = client(hangingFetch);
    const pending = c.query("SELECT 1", { signal: controller.signal, timeoutMs: 5_000 });
    controller.abort();
    expect(await pending).toMatchObject({
      ok: false,
      error: { kind: "upstream", message: "request aborted by caller" },
    });
  });

  it("never puts the token or account ID in an error message", async () => {
    const echoes = [
      () =>
        json(
          {
            success: false,
            errors: [
              {
                code: 10000,
                message: `bad token ${TOKEN} for account ${ACCOUNT}; header Authorization: Bearer ${TOKEN}`,
              },
            ],
          },
          400,
        ),
      () =>
        new Response(`upstream echoed Bearer ${TOKEN} at /accounts/${ACCOUNT}/basin-sql`, {
          status: 502,
        }),
      () => {
        throw new Error(`fetch failed for https://x/${ACCOUNT}?t=${TOKEN}`);
      },
    ];
    for (const respond of echoes) {
      const { client: c } = client(respond);
      const res = await c.query("SELECT 1");
      expect(res.ok).toBe(false);
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain(TOKEN);
      expect(serialized).not.toContain(ACCOUNT);
      expect(serialized).toContain("[redacted]");
    }
  });
});

describe("construction", () => {
  it("requires account, bucket and token", () => {
    expect(() => new BasinSqlClient({ accountId: "", bucket: BUCKET, token: TOKEN })).toThrow();
  });

  it("names missing Worker secrets without printing values", () => {
    expect(() => basinSqlClientFromEnv({ BASIN_ACCOUNT_ID: ACCOUNT })).toThrow(
      "missing Worker secrets: BASIN_BUCKET, BASIN_SQL_TOKEN",
    );
    try {
      basinSqlClientFromEnv({ BASIN_ACCOUNT_ID: ACCOUNT, BASIN_SQL_TOKEN: TOKEN });
    } catch (err) {
      expect(String(err)).not.toContain(TOKEN);
      expect(String(err)).not.toContain(ACCOUNT);
    }
  });

  it("builds a client from env", () => {
    const c = basinSqlClientFromEnv({
      BASIN_ACCOUNT_ID: ACCOUNT,
      BASIN_BUCKET: BUCKET,
      BASIN_SQL_TOKEN: TOKEN,
    });
    expect(c).toBeInstanceOf(BasinSqlClient);
  });
});
