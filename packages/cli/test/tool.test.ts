import type { QueryEngine, QueryResult } from "@hapsu/mcp/src/sql/engine.ts";
import { createToolRegistry } from "@hapsu/mcp/src/tools/index.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineConfig } from "../src/io.ts";
import { run } from "./helpers.ts";

const ENV = {
  CLOUDFLARE_ACCOUNT_ID: "acct-0123456789",
  HAPSU_BUCKET: "data",
  CLOUDFLARE_API_TOKEN: "secret-token-value-123",
};

function fakeEngine(rows: unknown[][] = [["Purchase", "track", 3]], estimatedBytes = 1000) {
  const seen = {
    explained: [] as string[],
    queried: [] as string[],
    configs: [] as EngineConfig[],
  };
  const result: QueryResult = {
    columns: [
      { name: "event_name", type: "Utf8" },
      { name: "event_kind", type: "Utf8" },
      { name: "n", type: "Int64" },
    ],
    rows,
    metrics: { bytesScanned: 2048, filesScanned: 2, storageRequests: 3, cacheHits: 0 },
    elapsedMs: 7,
  };
  const engine: QueryEngine = {
    async explain(sql) {
      seen.explained.push(sql);
      return { ok: true, value: { estimatedBytes, plan: {}, elapsedMs: 1 } };
    },
    async query(sql) {
      seen.queried.push(sql);
      return { ok: true, value: result };
    },
  };
  return {
    seen,
    createEngine: (config: EngineConfig) => {
      seen.configs.push(config);
      return engine;
    },
  };
}

const SQL =
  "SELECT event_name, event_kind, COUNT(*) AS n FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '1 day' GROUP BY 1, 2";

describe("hapsu tool --help", () => {
  it("names every registered tool", async () => {
    const res = await run(["tool", "--help"]);
    expect(res.code).toBe(0);
    const listed = /Runs the hapsu-mcp tools \(([^)]+)\)/.exec(res.stdout)?.[1]?.split(/,\s+/);
    expect(listed?.sort()).toEqual([...createToolRegistry().names()].sort());
  });
});

describe("hapsu tool list", () => {
  it("prints the registry's listing as JSON, needing no credentials", async () => {
    const res = await run(["tool", "list"]);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual(createToolRegistry().list());
  });

  it("--pretty is a table of name, cache and first sentence", async () => {
    const res = await run(["tool", "list", "--pretty"]);
    expect(res.code).toBe(0);
    const lines = res.stdout.trim().split("\n");
    expect(lines[0]).toMatch(/^TOOL\s+CACHE\s+DESCRIPTION$/);
    expect(lines.slice(1).map((l) => l.split(/\s+/)[0])).toEqual(createToolRegistry().names());
  });
});

describe("hapsu tool call", () => {
  it("runs run_sql through the Worker's guard and EXPLAIN check and prints the envelope", async () => {
    const fake = fakeEngine();
    const res = await run(["tool", "call", "run_sql", JSON.stringify({ sql: SQL })], {
      env: ENV,
      createEngine: fake.createEngine,
    });
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
    const env = JSON.parse(res.stdout);
    expect(env).toMatchObject({
      ok: true,
      tool: "run_sql",
      columns: ["event_name", "event_kind", "n"],
      rows: [["Purchase", "track", 3]],
    });
    expect(fake.seen.explained).toEqual([`${SQL}\nLIMIT 500`]);
    expect(fake.seen.queried).toEqual([`${SQL}\nLIMIT 500`]);
    expect(fake.seen.configs).toEqual([
      { accountId: "acct-0123456789", bucket: "data", token: "secret-token-value-123" },
    ]);
  });

  afterEach(() => vi.restoreAllMocks());

  it("get_status from the CLI says the quarantine counters are not available here (F13)", async () => {
    const fake = fakeEngine([]);
    const res = await run(["tool", "call", "get_status", "{}"], {
      env: ENV,
      createEngine: fake.createEngine,
    });
    const env = JSON.parse(res.stdout) as {
      data?: { quarantine?: { available: boolean; unavailable_reason?: string } };
    };
    expect(env.data?.quarantine).toMatchObject({
      available: false,
      unavailable_reason:
        "not available from the CLI (the counters live in the ingest Worker); call get_status through the MCP server to see them",
    });
  });

  it("output is the registry's envelope, byte for byte, and deterministic", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_764_374_400_000);
    const fake = fakeEngine();
    const argv = ["tool", "call", "list_events", '{"days": 7}', "--now", "2026-11-29T00:00:00Z"];
    const a = await run(argv, { env: ENV, createEngine: fake.createEngine });
    const b = await run(argv, { env: ENV, createEngine: fake.createEngine });
    expect(a.stdout).toBe(b.stdout);
    const direct = await createToolRegistry().call(
      "list_events",
      { days: 7 },
      {
        engine: fake.createEngine(ENV as never),
        namespace: "hapsu",
        maxScanBytes: 10 * 1024 ** 3,
        now: () => new Date("2026-11-29T00:00:00Z"),
      },
    );
    expect(a.stdout).toBe(`${JSON.stringify(direct, null, 2)}\n`);
  });

  it("an error envelope is printed and exits 1", async () => {
    const fake = fakeEngine();
    const res = await run(
      ["tool", "call", "run_sql", '{"sql": "SELECT event_id FROM hapsu.events"}'],
      {
        env: ENV,
        createEngine: fake.createEngine,
      },
    );
    expect(res.code).toBe(1);
    const env = JSON.parse(res.stdout);
    expect(env).toMatchObject({ ok: false, tool: "run_sql", error: { code: "guard_rejected" } });
    expect(fake.seen.explained).toEqual([]);
  });

  it("applies the scan-byte limit (flag overrides MAX_SCAN_BYTES)", async () => {
    const fake = fakeEngine([], 5000);
    const viaEnv = await run(["tool", "call", "run_sql", JSON.stringify({ sql: SQL })], {
      env: { ...ENV, MAX_SCAN_BYTES: "4000" },
      createEngine: fake.createEngine,
    });
    expect(viaEnv.code).toBe(1);
    expect(JSON.parse(viaEnv.stdout).error).toMatchObject({
      code: "scan_limit_exceeded",
      details: { max_scan_bytes: 4000 },
    });
    const viaFlag = await run(
      ["tool", "call", "run_sql", JSON.stringify({ sql: SQL }), "--max-scan-bytes", "6000"],
      {
        env: { ...ENV, MAX_SCAN_BYTES: "4000" },
        createEngine: fake.createEngine,
      },
    );
    expect(viaFlag.code).toBe(0);
  });

  it("unknown tool and invalid input are error envelopes (exit 1)", async () => {
    const unknown = await run(["tool", "call", "nope"], { env: ENV });
    expect(unknown.code).toBe(1);
    expect(JSON.parse(unknown.stdout).error.code).toBe("unknown_tool");
    const fake = fakeEngine();
    const invalid = await run(["tool", "call", "list_events", '{"days": "x", "bogus": 1}'], {
      env: ENV,
      createEngine: fake.createEngine,
    });
    expect(invalid.code).toBe(1);
    expect(JSON.parse(invalid.stdout).error.code).toBe("invalid_input");
  });

  it("--pretty renders success and failure as text", async () => {
    const fake = fakeEngine();
    const ok = await run(["tool", "call", "run_sql", JSON.stringify({ sql: SQL }), "--pretty"], {
      env: ENV,
      createEngine: fake.createEngine,
    });
    expect(ok.stdout).toMatchInlineSnapshot(`
      "event_name  event_kind  n
      Purchase    track       3
      (1 row)
      warning [limit_applied]: No LIMIT given; LIMIT 500 was added (maximum 10000).
      query: 8 ms, scanned 2048 bytes in 2 files (estimate 1000 bytes)
        SELECT event_name, event_kind, COUNT(*) AS n FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '1 day' GROUP BY 1, 2
        LIMIT 500
      "
    `);
    const bad = await run(
      ["tool", "call", "run_sql", '{"sql":"DROP TABLE hapsu.events"}', "--pretty"],
      {
        env: ENV,
        createEngine: fake.createEngine,
      },
    );
    expect(bad.code).toBe(1);
    expect(bad.stdout).toMatch(/^run_sql: error guard_rejected\n/);
    expect(bad.stdout).toContain("hint: ");
  });

  it("reads the input from stdin with -", async () => {
    const fake = fakeEngine();
    const res = await run(["tool", "call", "run_sql", "-"], {
      env: ENV,
      createEngine: fake.createEngine,
      stdin: JSON.stringify({ sql: SQL }),
    });
    expect(res.code).toBe(0);
  });

  it("get_schema needs no credentials", async () => {
    const res = await run(["tool", "call", "get_schema", "--namespace", "analytics"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("analytics.events");
  });

  it("missing credentials are a configuration error naming each setting", async () => {
    const res = await run(["tool", "call", "list_events"], { env: {} });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("BASIN_ACCOUNT_ID / CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID");
    expect(res.stderr).toContain("BASIN_BUCKET / HAPSU_BUCKET");
    expect(res.stderr).toContain("BASIN_SQL_TOKEN / CLOUDFLARE_API_TOKEN / CF_API_TOKEN");
  });

  it("the default engine is BasinSqlClient, and the token never reaches the output", async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      calls.push(
        `${req.method} ${req.url} ${req.headers.get("authorization") === `Bearer ${ENV.CLOUDFLARE_API_TOKEN}`}`,
      );
      return Response.json(
        {
          success: false,
          errors: [{ code: 10000, message: `bad token ${ENV.CLOUDFLARE_API_TOKEN}` }],
        },
        { status: 403 },
      );
    };
    const res = await run(["tool", "call", "run_sql", JSON.stringify({ sql: SQL })], {
      env: ENV,
      fetch: fetchImpl,
    });
    expect(res.code).toBe(1);
    expect(calls[0]).toBe(
      "POST https://api.sql.cloudflarestorage.com/api/v1/accounts/acct-0123456789/basin-sql/query/data true",
    );
    expect(JSON.parse(res.stdout).error.code).toBe("auth");
    expect(res.stdout + res.stderr).not.toContain(ENV.CLOUDFLARE_API_TOKEN);
  });

  it("bad JSON input is a usage error", async () => {
    const res = await run(["tool", "call", "run_sql", "{nope"], { env: ENV });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("not JSON");
    expect((await run(["tool", "call", "run_sql", "[]"], { env: ENV })).code).toBe(2);
  });
});

describe("hapsu tool call: --name (#333)", () => {
  const NO_BUCKET = {
    CLOUDFLARE_ACCOUNT_ID: "acct-0123456789",
    CLOUDFLARE_API_TOKEN: "secret-token-value-123",
  };
  const call = (argv: string[], env: Record<string, string>) => {
    const fake = fakeEngine();
    return run(["tool", "call", "list_events", '{"days": 7}', ...argv], {
      env,
      createEngine: fake.createEngine,
    }).then((res) => ({ res, buckets: fake.seen.configs.map((c) => c.bucket) }));
  };

  it("--name sets the bucket to the instance name", async () => {
    const { res, buckets } = await call(["--name", "hapsu-prod"], NO_BUCKET);
    expect(res.code).toBe(0);
    expect(buckets).toEqual(["hapsu-prod"]);
  });

  it("HAPSU_INSTANCE counts; --name wins over it and over HAPSU_BUCKET", async () => {
    expect((await call([], { ...NO_BUCKET, HAPSU_INSTANCE: "hapsu-prod" })).buckets).toEqual([
      "hapsu-prod",
    ]);
    const flag = await call(["--name", "hapsu-prod"], {
      ...NO_BUCKET,
      HAPSU_INSTANCE: "hapsu-dev",
      HAPSU_BUCKET: "data",
    });
    expect(flag.buckets).toEqual(["hapsu-prod"]);
  });

  it("--name with --bucket is a usage error", async () => {
    const { res, buckets } = await call(["--name", "hapsu-prod", "--bucket", "data"], NO_BUCKET);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("use --name or --bucket, not both");
    expect(buckets).toEqual([]);
  });

  it("an invalid --name is refused", async () => {
    const { res } = await call(["--name", "prod"], NO_BUCKET);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("refusing instance name");
  });

  it("--bucket, HAPSU_BUCKET and BASIN_BUCKET keep working", async () => {
    expect((await call(["--bucket", "flag-bucket"], NO_BUCKET)).buckets).toEqual(["flag-bucket"]);
    expect((await call([], { ...NO_BUCKET, HAPSU_BUCKET: "data" })).buckets).toEqual(["data"]);
    expect(
      (await call([], { ...NO_BUCKET, BASIN_BUCKET: "basin", HAPSU_BUCKET: "data" })).buckets,
    ).toEqual(["basin"]);
  });

  it("--name with --bucket is refused on the offline paths too, before any request", async () => {
    const both = ["--name", "hapsu-prod", "--bucket", "data"];
    let calls = 0;
    const fetch: typeof globalThis.fetch = () => {
      calls++;
      return Promise.resolve(new Response(null, { status: 599 }));
    };
    for (const argv of [
      ["tool", "list", ...both],
      ["tool", "call", "get_schema", ...both],
    ]) {
      const res = await run(argv, { fetch });
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("use --name or --bucket, not both");
    }
    expect(calls).toBe(0);
  });

  it("offline paths ignore credentials and ambient target variables", async () => {
    const env = { HAPSU_INSTANCE: "Not-An-Instance", HAPSU_BUCKET: "x" };
    expect((await run(["tool", "list"], { env })).code).toBe(0);
    expect((await run(["tool", "call", "get_schema"], { env })).code).toBe(0);
    expect(
      (await run(["tool", "call", "get_schema", "--name", "hapsu-prod"], { env: {} })).code,
    ).toBe(0);
  });

  it("help names --name", async () => {
    const res = await run(["tool", "--help"]);
    expect(res.stdout).toContain(
      "--name <instance>  Hapsu instance (its bucket; or --bucket / BASIN_BUCKET / HAPSU_BUCKET;",
    );
  });
});
