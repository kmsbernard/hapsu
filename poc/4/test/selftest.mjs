import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { unauthorized } from "../../../apps/mcp/src/auth/index.ts";
import { toMcpResult } from "../../../apps/mcp/src/mcp/result.ts";
import { createToolRegistry } from "../../../apps/mcp/src/tools/index.ts";
import { run } from "../poc4.mjs";

const env = {
  CF_ACCOUNT_ID: "aabbccddeeffaabbccddeeff11223344",
  CF_API_TOKEN: "sentinel-deployment-token",
  HAPSU_DATA_TOKEN: "sentinel-data-token",
  HAPSU_SQL_TOKEN: "sentinel-sql-token",
};
const writeKey = "hk_11223344556677889900aabbccddeeff";
const mcpToken = "sentinel-mcp-token-present-only-in-init-json";
const basic = Buffer.from(`${writeKey}:`).toString("base64");
const secrets = [...Object.values(env), writeKey, mcpToken, basic];
const noise = secrets.join(" ");
const instance = "hapsu-p5abc123";

async function scenario(t, fault = "", options = {}) {
  const outputDir = await mkdtemp(join(tmpdir(), "p5-selftest-"));
  t.after(() => rm(outputDir, { recursive: true, force: true }));
  const registry = createToolRegistry();
  const cliCalls = [];
  const clock = { ms: 0 };
  const events = [];
  let edges = [];
  let groupedPolls = 0;
  const cache = new Map();
  let customHealthPolls = 0;
  async function cli(args, config) {
    cliCalls.push(args);
    if (args[0] === "init") {
      assert.deepEqual(args, [
        "init",
        "--disposable",
        "--label",
        "p5",
        "--project",
        "p5",
        "--json",
      ]);
      config.onStderrChunk(`[0.1s] hapsu init hapsu-p5`);
      config.onStderrChunk(`abc123 from checkout\n${noise}\n`);
      clock.ms += fault === "slow_init" ? 300000 : 299999;
      if (fault === "partial_init") return { code: 1, stdout: noise, stderr: noise };
      return {
        code: 0,
        stderr: noise,
        stdout: JSON.stringify({
          ok: true,
          instance,
          urls: { mcp: "https://p5.workers.dev/mcp", ingest: "https://ingest.invalid" },
          credentials: { write_key: writeKey, mcp_token: mcpToken },
          steps: [{ id: "deploy", seconds: 27, label: noise, detail: noise }],
        }),
      };
    }
    assert.deepEqual(args, ["teardown", "--name", instance, "--yes", "--json"]);
    clock.ms += 1000;
    return {
      code: 0,
      stderr: noise,
      stdout: JSON.stringify({
        ok: true,
        instance,
        steps: [{ step: `delete Worker ${noise}`, seconds: 1 }],
        leftovers: fault === "leftovers" ? ["resource"] : [],
        verificationErrors: fault === "listing_error" ? [noise] : [],
      }),
    };
  }
  // Seed-dependent rows from a small fake query engine. The actual registry, SQL guard,
  // tool transforms (including PII), guide examples and MCP result encoder run offline.
  const engine = {
    async explain() {
      return { ok: true, value: { estimatedBytes: 4096, elapsedMs: 1 } };
    },
    async query(sql) {
      let columns = [],
        rows = [];
      if (sql.startsWith("SELECT event_id, source_protocol, COUNT")) {
        if (++groupedPolls > 1 && fault !== "visibility") {
          rows = [...new Set(events.map((e) => e.id))].map((id) => {
            const copies = events.filter((e) => e.id === id);
            return [id, copies[0].protocol, copies.length];
          });
        }
        columns = ["event_id", "source_protocol", "copies"];
      } else if (sql.startsWith("SELECT DISTINCT event_id FROM hapsu.identity_edges")) {
        columns = ["event_id"];
        rows = edges.map((e) => [e.id]);
      } else if (sql.includes(" AS approx_rows")) {
        columns = ["table_name", "approx_rows"];
        rows = [
          ["events", events.length],
          ["identity_edges", edges.length],
        ];
      } else if (sql.includes(" AS first_seen")) {
        columns = ["event_name"];
        rows = events.map((e) => [e.name]);
      } else if (sql.startsWith("SELECT properties\n")) {
        columns = ["properties"];
        rows = events.filter((e) => e.name === "Purchase").map((e) => [e.properties]);
      } else if (sql.includes("AS gross") && sql.includes("json_get_int")) {
        columns = ["purchases", "gross"];
        const unique = new Map(
          events.filter((e) => e.name === "Purchase").map((e) => [e.id, e.properties.amount]),
        );
        rows = [[unique.size, [...unique.values()].reduce((sum, n) => sum + n, 0)]];
      } else if (sql.startsWith("WITH side AS")) {
        columns = ["project_id", "person_id", "distinct_id"];
        const seg = edges.find((e) => e.protocol === "segment");
        rows = [
          ["p5", seg.user, seg.anon],
          ["p5", seg.user, seg.user],
        ];
      } else if (sql.startsWith("SELECT occurred_at, event_kind") && sql.includes("e2e-seg-")) {
        columns = ["distinct_id"];
        rows = events.filter((e) => e.protocol === "segment").map((e) => [e.user || e.anon]);
      }
      return {
        ok: true,
        value: {
          columns: columns.map((name) => ({ name })),
          rows,
          elapsedMs: 2,
          metrics: { bytesScanned: 400, filesScanned: 1, storageRequests: 2, cacheHits: 0 },
        },
      };
    },
  };
  async function serve(url, req) {
    const body = req.method === "POST" ? await req.json() : null;
    if (url.hostname === "api.sql.cloudflarestorage.com") {
      assert.equal(req.headers.get("Authorization"), `Bearer ${env.HAPSU_SQL_TOKEN}`);
      assert.ok(body.query.startsWith("EXPLAIN FORMAT JSON "));
      return Response.json({
        success: true,
        result: {
          rows: [
            {
              plan: JSON.stringify({
                name: "DataSourceExec",
                table: "events",
                bytes: fault === "empty_plan" ? 0 : 4096,
              }),
            },
          ],
        },
      });
    }
    if (url.hostname === "api.cloudflare.com") {
      assert.equal(url.pathname, `/client/v4/accounts/${env.CF_ACCOUNT_ID}/workers/domains`);
      assert.equal(req.headers.get("authorization"), `Bearer ${env.CF_API_TOKEN}`);
      if (fault === "domain_listing_error")
        return Response.json({ success: false, errors: [{ message: noise }] }, { status: 403 });
      const result = [
        { hostname: "other.example.com", service: "hapsu-p5zzz999-mcp" },
        { hostname: "prefix.example.com", service: `${instance}x-mcp` },
      ];
      if (fault === "domain_leftover")
        result.push({ hostname: "mcp.invalid", service: `${instance}-mcp` });
      return Response.json({
        success: true,
        result,
        result_info: { total_count: result.length + (fault === "domain_listing_paged" ? 1 : 0) },
      });
    }
    if (url.hostname === "ingest.invalid") {
      const segment = url.pathname === "/v1/batch";
      if (segment) assert.equal(req.headers.get("authorization"), `Basic ${basic}`);
      else {
        assert.equal(url.pathname, "/batch/");
        assert.equal(body.api_key, writeKey);
      }
      for (const e of body.batch)
        events.push({
          protocol: segment ? "segment" : "posthog",
          id: e.messageId ?? e.uuid,
          name: e.event ?? "$identify",
          anon: e.anonymousId ?? e.properties?.$anon_distinct_id,
          user: e.userId ?? e.distinct_id,
          properties: e.properties,
        });
      edges = events.filter((e) => e.name === "$identify");
      return Response.json(segment ? { success: true } : { status: 1 });
    }
    assert.ok(["p5.workers.dev", "mcp.invalid"].includes(url.hostname));
    if (url.pathname === "/healthz") {
      if (url.hostname === "mcp.invalid") {
        customHealthPolls++;
        if (fault === "domain_pending" || (fault === "domain_late" && customHealthPolls < 3))
          return new Response("no such host", { status: 530 });
      }
      return Response.json({ service: "hapsu-mcp" });
    }
    const auth = req.headers.get("Authorization");
    if (fault === "domain_other_instance" && url.hostname === "mcp.invalid")
      return unauthorized(Boolean(auth));
    if (auth !== `Bearer ${mcpToken}`) {
      if (fault === "leak" && cache.size)
        return Response.json({ error: "unauthorized", rows: [noise] }, { status: 401 });
      return unauthorized(Boolean(auth));
    }
    let result;
    if (body.method === "initialize") {
      assert.equal(body.params.protocolVersion, "2025-06-18");
      result = { protocolVersion: "2025-06-18", serverInfo: { name: "hapsu-mcp" } };
    } else if (body.method === "notifications/initialized") {
      assert.ok(!Object.hasOwn(body, "id"));
      return new Response(null, { status: 202 });
    } else if (body.method === "tools/list") result = { tools: registry.list() };
    else {
      assert.equal(req.headers.get("MCP-Protocol-Version"), "2025-06-18");
      const { name, arguments: args } = body.params;
      if (fault === "schema_error" && events.length && name === "get_schema")
        throw new Error(noise);
      const key = JSON.stringify(args);
      let envelope;
      let info;
      if (name === "list_events" && args.days && cache.has(key)) {
        envelope = structuredClone(cache.get(key));
        const serverMs = fault === "slow_cache" ? 50 : 49;
        clock.ms += 650;
        if (fault === "cache_metrics") envelope.query.bytes_scanned++;
        info =
          fault === "missing_lookup_ms"
            ? { status: "hit", age_seconds: 1 }
            : { status: "hit", age_seconds: 1, lookup_ms: serverMs };
      } else {
        envelope = await registry.call(name, args, {
          namespace: "hapsu",
          engine,
          now: () => new Date(),
          maxScanBytes: 100000,
        });
        if (fault === "guard_bypass" && args.sql?.startsWith("DELETE"))
          envelope = { ok: true, tool: name };
        if (fault === "missing_metric" && name === "get_status") envelope.query.cache_hits = null;
        if (name === "list_events" && args.days) {
          if (fault === "unavailable") info = { status: "unavailable" };
          else {
            clock.ms += 900;
            cache.set(key, envelope);
            info = { status: "miss", lookup_ms: 420 };
          }
        }
      }
      result = toMcpResult(envelope, info);
    }
    const response = JSON.stringify({ jsonrpc: "2.0", id: body.id, result });
    return body.method === "tools/list"
      ? Response.json(JSON.parse(response))
      : new Response(`event: message\ndata: ${response}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
  }

  // All fetches, including the standby Basin client, go exclusively to this loopback port.
  const server = createServer(async (incoming, outgoing) => {
    try {
      const parts = [];
      for await (const chunk of incoming) parts.push(chunk);
      const url = new URL(incoming.headers["x-test-url"]);
      const req = new Request(url, {
        method: incoming.method,
        headers: incoming.headers,
        ...(parts.length ? { body: Buffer.concat(parts) } : {}),
      });
      const res = await serve(url, req);
      outgoing.writeHead(res.status, Object.fromEntries(res.headers));
      outgoing.end(await res.text());
    } catch (err) {
      if (!(fault === "schema_error" && err.message === noise)) throw err;
      outgoing.writeHead(500);
      outgoing.end(noise);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const transport = (url, init) =>
    fetch(`http://127.0.0.1:${server.address().port}`, {
      ...init,
      headers: { ...Object.fromEntries(new Headers(init.headers)), "x-test-url": String(url) },
    });
  const logs = [];
  const stdout = t.mock.method(process.stdout, "write", (chunk) => {
    logs.push(String(chunk));
    return true;
  });
  const stderr = t.mock.method(process.stderr, "write", (chunk) => {
    logs.push(String(chunk));
    return true;
  });
  let report;
  try {
    report = await run(
      { customUrl: "https://mcp.invalid/mcp", outputDir, ...options },
      {
        env,
        cli,
        transport,
        now: () => clock.ms,
        sleep: async (ms) => {
          clock.ms += ms;
        },
        mode: "offline_selftest",
      },
    );
  } finally {
    stdout.mock.restore();
    stderr.mock.restore();
  }
  const json = await readFile(join(outputDir, "report.json"), "utf8");
  const md = await readFile(join(outputDir, "report.md"), "utf8");
  assert.deepEqual(JSON.parse(json), report);
  assert.ok(md.includes(report.verdict));
  assert.ok(logs.join("").includes(`PoC 4 ${report.verdict}`));
  for (const value of [...secrets, "synthetic-p5@example.invalid"]) {
    for (const out of [json, md, logs.join("")])
      assert.ok(!out.includes(value), "secret in output");
  }
  return { report, cliCalls };
}

test("Streamable HTTP, retry, merge, PII, guide SQL, metadata cache and verified teardown", async (t) => {
  const { report, cliCalls } = await scenario(t);
  assert.equal(report.verdict, "PASS", JSON.stringify(report.criteria));
  assert.equal(report.criteria.teardown.measured.remaining_resources, 0);
  assert.equal(report.criteria.teardown.measured.remaining_custom_domains, 0);
  assert.equal(report.criteria.cache.measured.custom_domain_polls, 1);
  assert.equal(report.criteria.cache.measured.custom_domain_wait_s, 0);
  assert.equal(report.criteria.cache.measured.miss_lookup_ms, 420);
  assert.equal(report.criteria.cache.measured.p95_ms, 49);
  assert.equal(report.criteria.cache.measured.client_p95_ms, 650);
  assert.equal(report.criteria.tools.measured.retry_copies, 2);
  assert.equal(report.criteria.tools.measured.visibility_polls, 2);
  assert.ok(report.criteria.tools.measured.examples_executed > 10);
  assert.deepEqual(
    cliCalls.map((a) => a[0]),
    ["init", "teardown"],
  );
});
for (const [fault, stage, code] of [
  ["slow_init", "init", "INIT_AT_OR_ABOVE_300_S"],
  ["slow_cache", "cache", "CACHE_P95_AT_OR_ABOVE_50_MS"],
  ["missing_lookup_ms", "cache", "CACHE_LOOKUP_MS_MISSING"],
  ["cache_metrics", "cache", "CACHE_QUERY_CHANGED"],
  ["leak", "cache", "DENIAL_BODY_LEAK"],
  ["guard_bypass", "guards", "STATIC_GUARD_delete"],
  ["empty_plan", "guards", "EXPLAIN_CAP_NOT_ENFORCED"],
  ["schema_error", "tools", "TOOL_HTTP_ERROR"],
  ["visibility", "tools", "BASIN_VISIBILITY_TIMEOUT"],
  ["missing_metric", "tools", "MISSING_SCAN_METRICS"],
  ["partial_init", "init", "INIT_FAILED"],
  ["unavailable", "cache", "CACHE_KEY_ISOLATION"],
  ["listing_error", "teardown", "TEARDOWN_NOT_VERIFIED_CLEAN"],
  ["leftovers", "teardown", "TEARDOWN_NOT_VERIFIED_CLEAN"],
  ["domain_pending", "cache", "CUSTOM_DOMAIN_NOT_READY"],
  ["domain_other_instance", "cache", "CUSTOM_DOMAIN_NOT_READY"],
  ["domain_leftover", "teardown", "CUSTOM_DOMAIN_LEFTOVER"],
  ["domain_listing_error", "teardown", "CUSTOM_DOMAINS_NOT_VERIFIED"],
  ["domain_listing_paged", "teardown", "CUSTOM_DOMAINS_NOT_VERIFIED"],
])
  test(`${fault}: FAIL, teardown attempted, report and logs scrubbed`, async (t) => {
    const { report, cliCalls } = await scenario(t, fault);
    assert.equal(report.verdict, "FAIL");
    assert.equal(report.criteria[stage].code, code);
    assert.equal(cliCalls.at(-1)[0], "teardown");
    const cleanup = report.criteria.teardown;
    if (stage !== "teardown") assert.equal(cleanup.status, "PASS");
    else if (fault.startsWith("domain_")) {
      assert.equal(cleanup.measured.remaining_resources, 0);
      assert.equal(
        cleanup.measured.remaining_custom_domains,
        fault === "domain_leftover" ? 1 : null,
      );
    } else {
      assert.equal(cleanup.measured.remaining_resources, fault === "listing_error" ? null : 1);
      assert.equal(cleanup.measured.remaining_custom_domains, 0);
    }
    if (fault === "domain_pending" || fault === "domain_other_instance") {
      const waited = report.criteria.cache.measured;
      assert.equal(waited.custom_domain_wait_s, 600);
      assert.equal(
        waited.custom_domain_state,
        fault === "domain_pending" ? "not_hapsu_mcp" : "other_instance_or_blocked",
      );
      assert.equal(waited.samples, undefined);
    }
  });
test("a Custom Domain that becomes ready during the run is waited for, then measured", async (t) => {
  const { report } = await scenario(t, "domain_late");
  assert.equal(report.verdict, "PASS", JSON.stringify(report.criteria));
  assert.equal(report.criteria.cache.measured.custom_domain_polls, 3);
  assert.equal(report.criteria.cache.measured.custom_domain_wait_s, 20);
  assert.equal(report.criteria.cache.measured.custom_domain_state, "ready");
});
for (const fault of ["unavailable", "slow_cache"])
  test(`workers.dev with ${fault} cannot certify custom domain`, async (t) => {
    const { report } = await scenario(t, fault, { customUrl: undefined });
    assert.equal(report.verdict, "CONDITIONAL_PASS");
    assert.equal(report.criteria.cache.code, "SKIP_NEEDS_CUSTOM_DOMAIN");
    assert.equal(report.criteria.cache.measured.wrong_http, 401);
    assert.equal(report.criteria.cache.measured.custom_domain_polls, undefined);
    assert.equal(report.criteria.teardown.measured.remaining_custom_domains, 0);
  });
test("explicit retention records an unverified resource count", async (t) => {
  const { report, cliCalls } = await scenario(t, "", { keepInstance: true });
  assert.equal(cliCalls.length, 1);
  assert.equal(report.verdict, "CONDITIONAL_PASS");
  assert.equal(report.criteria.teardown.code, "KEPT_FOR_DEBUG");
  assert.equal(report.criteria.teardown.measured.remaining_resources, null);
});
