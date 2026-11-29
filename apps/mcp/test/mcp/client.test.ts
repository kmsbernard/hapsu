import { afterEach, describe, expect, it, vi } from "vitest";
import { createToolRegistry } from "../../src/tools/index.ts";
import {
  basinError,
  captureConsole,
  connectClient,
  envelope,
  mockBasin,
  TOKEN,
  worker,
} from "./helpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MCP over Streamable HTTP (SDK client handshake)", () => {
  it.each([false, true])(
    "preserves all scan metrics in responses and logs (missing=%s)",
    async (missing) => {
      const logs = captureConsole();
      mockBasin(() =>
        Response.json({
          success: true,
          result: {
            rows: [{ value: 1 }],
            metrics: missing
              ? {}
              : {
                  bytes_scanned: 100,
                  files_scanned: 2,
                  r2_requests_count: 7,
                  cache_hits: 3,
                },
          },
        }),
      );
      const client = await connectClient({ token: TOKEN });
      const response = envelope(
        await client.callTool({
          name: "run_sql",
          arguments: {
            sql: "SELECT event_id FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '1 day'",
          },
        }),
      );
      const expected = {
        bytes_scanned: missing ? null : 100,
        files_scanned: missing ? null : 2,
        r2_requests_count: missing ? null : 7,
        cache_hits: missing ? null : 3,
      };
      expect(response.query).toMatchObject(expected);
      expect(
        logs.some((line) => {
          try {
            const record = JSON.parse(line);
            return (
              record.r2_requests_count === expected.r2_requests_count &&
              record.cache_hits === expected.cache_hits
            );
          } catch {
            return false;
          }
        }),
      ).toBe(true);
      await client.close();
    },
  );
  it("connects, lists the six tools with the registry's names, descriptions and schemas", async () => {
    const client = await connectClient({ token: TOKEN });
    expect(client.getServerVersion()?.name).toBe("hapsu-mcp");
    const { tools } = await client.listTools();
    const registry = createToolRegistry().list();
    expect(tools.map((t) => t.name)).toEqual(registry.map((t) => t.name));
    for (const listing of registry) {
      const tool = tools.find((t) => t.name === listing.name);
      expect(tool?.description).toBe(listing.description);
      const { $schema: _dialect, ...schema } = listing.inputSchema;
      expect(tool?.inputSchema).toEqual(schema);
      expect(tool?.annotations?.readOnlyHint).toBe(true);
    }
    await client.close();
  });

  it("calls every tool through the real Basin client and returns the envelope as one text block", async () => {
    const basin = mockBasin();
    const client = await connectClient({ token: TOKEN });
    const calls: [string, Record<string, unknown>][] = [
      ["get_schema", {}],
      ["get_status", {}],
      ["list_events", {}],
      ["list_property_keys", { event_name: "Purchase" }],
      ["resolve_identity", { id: "user-42" }],
      [
        "run_sql",
        {
          sql: "SELECT event_name FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '1 day'",
        },
      ],
    ];
    for (const [name, args] of calls) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, name).toBe(false);
      const body = envelope(result);
      expect(body.ok, name).toBe(true);
      expect(body.tool).toBe(name);
      expect(result.structuredContent).toBeUndefined();
      if (name === "get_schema") {
        expect(body.query).toBeNull();
      } else {
        // The executed SQL and measured scan metrics reach the agent.
        const query = body.query as Record<string, unknown>;
        expect(typeof query.sql).toBe("string");
        expect(query.bytes_scanned).toBe(2048);
        expect(query.files_scanned).toBe(2);
      }
    }
    // Every query used the server's Basin credential, which never appears in a result.
    expect(
      basin.calls.every((c) => c.authorization === "Bearer basin-secret-9d8c7b6a5f4e3d2c1b0a"),
    ).toBe(true);
    await client.close();
  });

  it("reports cache status only for cached tools", async () => {
    mockBasin();
    const client = await connectClient({ token: TOKEN });
    const schema = envelope(await client.callTool({ name: "get_schema", arguments: {} }));
    expect(schema.cache).toBeUndefined();
    const sql = envelope(
      await client.callTool({
        name: "run_sql",
        arguments: {
          sql: "SELECT 1 AS x FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '1 day'",
        },
      }),
    );
    expect(sql.cache).toBeUndefined();
    // Vitest does not run Workers Caching, so cached tools say the cache is unavailable.
    const events = envelope(await client.callTool({ name: "list_events", arguments: {} }));
    expect(events.cache).toEqual({ status: "unavailable" });
    await client.close();
  });
});

describe("error mapping", () => {
  it("returns invalid input as a tool error with the registry's teachable message", async () => {
    const basin = mockBasin();
    const client = await connectClient({ token: TOKEN });
    const result = await client.callTool({ name: "list_events", arguments: { days: 0, bogus: 1 } });
    expect(result.isError).toBe(true);
    const body = envelope(result);
    expect(body.ok).toBe(false);
    const error = body.error as { code: string; message: string; hint: string; issues: unknown[] };
    expect(error.code).toBe("invalid_input");
    expect(error.message).toContain("days");
    expect(error.message).toContain("bogus: unknown field");
    expect(error.hint).toMatch(/Fix the listed fields/);
    expect(basin.calls).toHaveLength(0);
    await client.close();
  });

  it("returns a guard rejection with its SQL and hint, without running it", async () => {
    const basin = mockBasin();
    const client = await connectClient({ token: TOKEN });
    const result = await client.callTool({
      name: "run_sql",
      arguments: { sql: "SELECT event_name FROM hapsu.events" },
    });
    expect(result.isError).toBe(true);
    const body = envelope(result);
    const error = body.error as { code: string; hint: string };
    expect(error.code).toBe("guard_rejected");
    expect(error.hint).toContain("__ingest_ts");
    expect(body.query).toEqual({ sql: "SELECT event_name FROM hapsu.events", stage: "guard" });
    expect(basin.calls).toHaveLength(0);
    await client.close();
  });

  it("returns engine errors as tool errors with the failed SQL", async () => {
    mockBasin(() => basinError(400, 40004, "invalid query: column nope not found"));
    const client = await connectClient({ token: TOKEN });
    const result = await client.callTool({
      name: "run_sql",
      arguments: {
        sql: "SELECT nope FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '1 day'",
      },
    });
    expect(result.isError).toBe(true);
    const body = envelope(result);
    expect((body.error as { code: string }).code).toBe("invalid_sql");
    expect((body.query as { stage: string }).stage).toBe("query");
    await client.close();
  });

  it("keeps an unknown tool a protocol error", async () => {
    const client = await connectClient({ token: TOKEN });
    await expect(client.callTool({ name: "drop_table", arguments: {} })).rejects.toThrow(
      /drop_table/,
    );
    await client.close();
  });
});

describe("raw JSON-RPC", () => {
  it("answers a stateless tools/list POST without an initialize handshake", async () => {
    const res = await worker("https://mcp.hapsu.test/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("get_schema");
    expect(res.headers.get("mcp-session-id")).toBeNull();
  });

  it("serves initialize-based (2025-era) clients statelessly", async () => {
    const post = (body: unknown, protocolVersion?: string) =>
      worker("https://mcp.hapsu.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(protocolVersion ? { "MCP-Protocol-Version": protocolVersion } : {}),
        },
        body: JSON.stringify(body),
      });
    const init = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "legacy-client", version: "1.0.0" },
      },
    });
    expect(init.status).toBe(200);
    const initText = await init.text();
    expect(initText).toContain('"protocolVersion":"2025-06-18"');
    expect(initText).toContain("hapsu-mcp");
    expect(init.headers.get("mcp-session-id")).toBeNull();

    const call = await post(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_schema", arguments: {} },
      },
      "2025-06-18",
    );
    expect(call.status).toBe(200);
    expect(await call.text()).toContain('\\"tool\\":\\"get_schema\\"');
  });
});
