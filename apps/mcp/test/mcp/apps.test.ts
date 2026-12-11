import { RESOURCE_MIME_TYPE, RESOURCE_URI_META_KEY } from "@modelcontextprotocol/ext-apps/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callToolCached, fillToolResult } from "../../src/cache/index.ts";
import { VIEWER_HTML, VIEWER_URI } from "../../src/generated/viewer-html.ts";
import { createToolRegistry } from "../../src/tools/index.ts";
import { fakeEngine, context as toolContext } from "../tools/helpers.ts";
import { captureConsole, connectClient, envelope, mockBasin, TOKEN, worker } from "./helpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MCP Apps protocol integration", () => {
  it("advertises strict _meta.ui.visibility on every tool, blocks app visibility on SQL tools, and sets resourceUri only on UI tools", async () => {
    const client = await connectClient({ token: TOKEN });
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    // Every non-UI tool MUST explicitly restrict visibility to ["model"] so iframes cannot call run_sql.
    for (const name of [
      "get_schema",
      "get_status",
      "list_events",
      "list_property_keys",
      "resolve_identity",
      "run_sql",
    ]) {
      const meta = byName[name]?._meta as Record<string, unknown> | undefined;
      expect(meta?.ui, name).toEqual({ visibility: ["model"] });
      expect(meta?.[RESOURCE_URI_META_KEY], name).toBeUndefined();
    }

    // render_chart: UI view attached, but model-only visibility.
    const renderMeta = byName.render_chart?._meta as Record<string, unknown> | undefined;
    expect(renderMeta?.ui).toEqual({ resourceUri: VIEWER_URI, visibility: ["model"] });
    expect(renderMeta?.[RESOURCE_URI_META_KEY]).toBe(VIEWER_URI);

    // Interactive analytics tools: UI view attached, callable from both model and app.
    for (const name of ["get_user_timeline", "metric_timeseries", "funnel"]) {
      const meta = byName[name]?._meta as Record<string, unknown> | undefined;
      expect(meta?.ui, name).toEqual({ resourceUri: VIEWER_URI, visibility: ["model", "app"] });
      expect(meta?.[RESOURCE_URI_META_KEY], name).toBe(VIEWER_URI);
    }

    // Structural security invariant: NO tool whose input accepts arbitrary `sql` may ever be app-callable.
    for (const tool of tools) {
      const props = (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      if ("sql" in props) {
        const vis = (tool._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility;
        expect(vis, `${tool.name} accepts sql and must never allow app visibility`).toEqual([
          "model",
        ]);
      }
    }

    await client.close();
  });

  it("lists and serves the versioned self-contained viewer resource with strict CSP", async () => {
    const client = await connectClient({ token: TOKEN });
    const { resources } = await client.listResources();
    const viewer = resources.find((r) => r.uri === VIEWER_URI);
    expect(viewer).toBeDefined();
    expect(viewer?.mimeType).toBe(RESOURCE_MIME_TYPE);
    expect((viewer?._meta as { ui?: unknown } | undefined)?.ui).toEqual({
      csp: { connectDomains: [], resourceDomains: [] },
      prefersBorder: true,
    });

    const read = await client.readResource({ uri: VIEWER_URI });
    expect(read.contents).toHaveLength(1);
    const content = read.contents[0] as {
      uri: string;
      mimeType?: string;
      text?: string;
      _meta?: { ui?: unknown };
    };
    expect(content.uri).toBe(VIEWER_URI);
    expect(content.mimeType).toBe(RESOURCE_MIME_TYPE);
    expect(content.text).toBe(VIEWER_HTML);
    expect(content.text).toContain("<!doctype html>");
    expect(content._meta?.ui).toEqual({
      csp: { connectDomains: [], resourceDomains: [] },
      prefersBorder: true,
    });

    await client.close();
  });

  it("serves _meta.ui and resources/read statelessly for 2025-era initialize clients", async () => {
    const headers = {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    const rpc = async (id: number, method: string, params: Record<string, unknown> = {}) => {
      const res = await worker("https://mcp.example.com/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
      expect(res.status, method).toBe(200);
      const text = await res.text();
      const dataLine = text
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5)
        .trim();
      return JSON.parse(dataLine ?? text) as { result?: Record<string, unknown> };
    };

    const init = await rpc(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "legacy-2025", version: "1.0" },
    });
    expect(init.result?.serverInfo).toEqual({ name: "hapsu-mcp", version: "0.0.0" });

    const listed = await rpc(2, "tools/list");
    const listedTools = (listed.result?.tools ?? []) as {
      name: string;
      _meta?: { ui?: unknown };
    }[];
    expect(listedTools.find((t) => t.name === "run_sql")?._meta?.ui).toEqual({
      visibility: ["model"],
    });
    expect(listedTools.find((t) => t.name === "render_chart")?._meta?.ui).toEqual({
      resourceUri: VIEWER_URI,
      visibility: ["model"],
    });

    const read = await rpc(3, "resources/read", { uri: VIEWER_URI });
    const contents = (read.result?.contents ?? []) as {
      uri: string;
      mimeType: string;
      text: string;
      _meta?: { ui?: unknown };
    }[];
    expect(contents).toHaveLength(1);
    expect(contents[0]?.mimeType).toBe(RESOURCE_MIME_TYPE);
    expect(contents[0]?.text).toBe(VIEWER_HTML);
    expect(contents[0]?._meta?.ui).toEqual({
      csp: { connectDomains: [], resourceDomains: [] },
      prefersBorder: true,
    });
  });

  it("rejects unauthenticated resources/read with 401", async () => {
    const res = await worker("https://mcp.example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: VIEWER_URI },
      }),
    });
    expect(res.status).toBe(401);
  });

  it("moves ui_meta into _meta.hapsu_ui without leaking into text, logs, structuredContent, or CLI", async () => {
    const logs = captureConsole();
    const sentinel = "SECRET_UI_META_SENTINEL_99123";
    mockBasin((sql) => {
      if (sql.includes("identity_edges")) {
        return Response.json({
          success: true,
          result: {
            rows: [
              {
                project_id: "app",
                person_id: "u1",
                distinct_id: "u1",
                role: "account",
                linked_at: null,
              },
            ],
            metrics: { bytes_scanned: 100, files_scanned: 1, r2_requests_count: 2, cache_hits: 0 },
          },
        });
      }
      return Response.json({
        success: true,
        result: {
          rows: [
            {
              project_id: "app",
              event_id: "ev-1",
              occurred_at: "2026-12-04 12:00:00",
              event_kind: "track",
              event_name: "Purchase",
              view_name: null,
              page_path: null,
              platform: "ios",
              os_name: "ios",
              app_version: "1.0.0",
              distinct_id: "u1",
              session_id: null,
              properties: JSON.stringify({ note: sentinel }),
              context: "{}",
            },
          ],
          metrics: { bytes_scanned: 500, files_scanned: 3, r2_requests_count: 4, cache_hits: 1 },
        },
      });
    });

    const client = await connectClient({ token: TOKEN });
    const result = await client.callTool({
      name: "get_user_timeline",
      arguments: { id: "u1" },
    });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toBeUndefined();

    const textBlock = (result.content as { type: string; text: string }[])[0]?.text ?? "";
    expect(textBlock).not.toContain(sentinel);
    expect(textBlock).not.toContain("ui_meta");

    const hapsuUi = (result._meta as { hapsu_ui?: Record<string, unknown> } | undefined)?.hapsu_ui;
    expect(hapsuUi).toBeDefined();
    expect(hapsuUi?.v).toBe(1);
    expect(hapsuUi?.view).toBe("timeline");
    expect(JSON.stringify(hapsuUi)).toContain(sentinel);

    const toolLog = logs
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.msg === "tool call" && entry.tool === "get_user_timeline");
    expect(toolLog).toMatchObject({
      ok: true,
      bytes_scanned: 600,
      files_scanned: 4,
      r2_requests_count: 6,
      cache_hits: 1,
    });
    expect(logs.join("\n")).not.toContain(sentinel);

    const engine = fakeEngine({
      query: (sql) =>
        sql.includes("identity_edges")
          ? {
              ok: true,
              value: {
                columns: ["project_id", "person_id", "distinct_id", "role", "linked_at"].map(
                  (name) => ({ name, type: "string" }),
                ),
                rows: [],
                elapsedMs: 1,
                metrics: { bytesScanned: 10, filesScanned: 1, storageRequests: 1, cacheHits: 0 },
              },
            }
          : {
              ok: true,
              value: {
                columns: [
                  "project_id",
                  "event_id",
                  "occurred_at",
                  "event_kind",
                  "event_name",
                  "view_name",
                  "page_path",
                  "platform",
                  "os_name",
                  "app_version",
                  "distinct_id",
                  "session_id",
                  "properties",
                  "context",
                ].map((name) => ({ name, type: "string" })),
                rows: [
                  [
                    "app",
                    "e1",
                    "2026-12-04 12:00:00",
                    "track",
                    "Click",
                    null,
                    null,
                    "ios",
                    null,
                    null,
                    "u1",
                    null,
                    `{"secret":"${sentinel}"}`,
                    "{}",
                  ],
                ],
                elapsedMs: 1,
                metrics: { bytesScanned: 10, filesScanned: 1, storageRequests: 1, cacheHits: 0 },
              },
            },
    });
    const cliRes = await createToolRegistry().call(
      "get_user_timeline",
      { id: "u1" },
      toolContext(engine),
    );
    expect(cliRes.ok).toBe(true);
    if (cliRes.ok) {
      expect(cliRes.ui_meta).toBeUndefined();
      expect(JSON.stringify(cliRes)).not.toContain(sentinel);
    }

    await client.close();
  });

  it("preserves _meta.hapsu_ui across ToolResultCache hits", async () => {
    const registry = createToolRegistry();
    const engine = fakeEngine({
      query: (sql) =>
        sql.includes("identity_edges")
          ? {
              ok: true,
              value: {
                columns: ["project_id", "person_id", "distinct_id", "role", "linked_at"].map(
                  (name) => ({ name, type: "string" }),
                ),
                rows: [],
                elapsedMs: 1,
                metrics: { bytesScanned: 10, filesScanned: 1, storageRequests: 1, cacheHits: 0 },
              },
            }
          : {
              ok: true,
              value: {
                columns: [
                  "project_id",
                  "event_id",
                  "occurred_at",
                  "event_kind",
                  "event_name",
                  "view_name",
                  "page_path",
                  "platform",
                  "os_name",
                  "app_version",
                  "distinct_id",
                  "session_id",
                  "properties",
                  "context",
                ].map((name) => ({ name, type: "string" })),
                rows: [
                  [
                    "app",
                    "e1",
                    "2026-12-04 12:00:00",
                    "track",
                    "Signup",
                    null,
                    null,
                    "web",
                    null,
                    null,
                    "u1",
                    null,
                    '{"plan":"pro"}',
                    "{}",
                  ],
                ],
                elapsedMs: 2,
                metrics: { bytesScanned: 100, filesScanned: 1, storageRequests: 1, cacheHits: 0 },
              },
            },
    });
    const ctx = toolContext(engine);
    const store = new Map<string, unknown>();
    let clock = 1_700_000_000_000;
    const fakeCache = {
      async fetch(path: string, call: Parameters<typeof fillToolResult>[1], callId: string) {
        if (store.has(path)) {
          return { body: store.get(path), cacheStatus: "HIT" };
        }
        const res = await fillToolResult(registry, call, callId, ctx, () => clock);
        const body = await res.json();
        store.set(path, body);
        return { body, cacheStatus: "MISS" };
      },
    };

    const first = await callToolCached(registry, "get_user_timeline", { id: "u1" }, ctx, {
      cache: fakeCache,
      dataScope: "scope",
      now: () => clock,
    });
    expect(first.cache?.status).toBe("miss");
    expect(first.response.ok && first.response.ui_meta).toBeDefined();

    clock += 10_000;
    const second = await callToolCached(registry, "get_user_timeline", { id: "u1" }, ctx, {
      cache: fakeCache,
      dataScope: "scope",
      now: () => clock,
    });
    expect(second.cache?.status).toBe("hit");
    expect(second.response.ok && second.response.ui_meta).toBeDefined();
    if (second.response.ok) {
      expect((second.response.ui_meta as { events?: unknown[] })?.events).toHaveLength(1);
    }
  });

  it("renders inline render_chart cleanly via MCP and leaves run_sql unchanged", async () => {
    const client = await connectClient({ token: TOKEN });
    const res = await client.callTool({
      name: "render_chart",
      arguments: {
        title: "Daily Signups",
        chart_type: "bar",
        x: "day",
        y: ["signups"],
        columns: ["day", "signups"],
        rows: [
          ["2026-12-01", 12],
          ["2026-12-02", 19],
        ],
      },
    });
    expect(res.isError).toBe(false);
    const body = envelope(res);
    expect(body.ok).toBe(true);
    expect(body.data).toMatchObject({ mode: "inline", data_source: "assistant_provided" });
    const hapsuUi = (res._meta as { hapsu_ui?: Record<string, unknown> } | undefined)?.hapsu_ui;
    expect(hapsuUi).toMatchObject({ v: 1, view: "chart", mode: "inline", total_rows: 2 });
    await client.close();
  });
});
