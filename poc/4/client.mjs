import { isDeepStrictEqual } from "node:util";
import { parseMcpRpcBody } from "../../e2e/src/clients.ts";
import { requireCheck } from "./report.mjs";

const TOOL_NAMES = [
  "get_schema",
  "get_status",
  "list_events",
  "list_property_keys",
  "run_sql",
  "resolve_identity",
];
const metricNames = ["bytes_scanned", "files_scanned", "r2_requests_count", "cache_hits"];
const protocol = "2025-06-18";

export function scanMetrics(query) {
  requireCheck(
    metricNames.every((k) => Number.isSafeInteger(query?.[k]) && query[k] >= 0),
    "MISSING_SCAN_METRICS",
  );
  return Object.fromEntries(metricNames.map((k) => [k, query[k]]));
}

export function mcpClient(url, token, request) {
  let id = 0;
  async function rpc(method, params, credential = token) {
    const notification = method === "notifications/initialized";
    const callId = ++id;
    const res = await request(url, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(credential ? { authorization: `Bearer ${credential}` } : {}),
        ...(method === "initialize" ? {} : { "MCP-Protocol-Version": protocol }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        ...(notification ? {} : { id: callId }),
        method,
        params,
      }),
    });
    const text = await res.text();
    const rpcBody = parseMcpRpcBody(text);
    if (res.status === 200) {
      requireCheck(
        rpcBody?.jsonrpc === "2.0" && rpcBody.id === callId && !rpcBody.error,
        "MCP_PROTOCOL_ERROR",
      );
    }
    return { status: res.status, result: rpcBody?.result, text };
  }
  async function call(name, args) {
    const response = await rpc("tools/call", { name, arguments: args });
    requireCheck(response.status === 200, "TOOL_HTTP_ERROR");
    const result = response.result;
    const body = JSON.parse(result?.content?.[0]?.text);
    requireCheck(
      body.tool === name && typeof body.ok === "boolean" && result.isError === !body.ok,
      "INVALID_TOOL_ENVELOPE",
    );
    return body;
  }
  async function success(name, args) {
    const body = await call(name, args);
    requireCheck(body.ok, `TOOL_FAILED_${name}`);
    if (name !== "get_schema") scanMetrics(body.query);
    return body;
  }
  return { rpc, call, success, url, request };
}

async function checkDenials(client, args, m) {
  for (const [label, credential] of [
    ["missing", null],
    ["wrong", "invalid-p5-bearer-0000000000000000"],
  ]) {
    const res = await client.rpc(
      "tools/call",
      { name: "list_events", arguments: args },
      credential,
    );
    m[`${label}_http`] = res.status;
    requireCheck(res.status === 401, "AUTH_STATUS");
    checkDenialBody(res.text);
  }
}

function checkDenialBody(text) {
  const body = JSON.parse(text);
  requireCheck(
    body?.error === "unauthorized" &&
      Object.keys(body).every((k) => ["error", "message"].includes(k)) &&
      !/approx_events|"(?:cache|query|rows|content|filled_by)"|p5_purchase/i.test(text),
    "DENIAL_BODY_LEAK",
  );
}

export async function checkAuth(c, m) {
  const health = await c.request(new URL("/healthz", c.url));
  m.health_http = health.status;
  requireCheck(
    health.status === 200 && (await health.json()).service === "hapsu-mcp",
    "PUBLIC_HEALTH",
  );
  const init = await c.rpc("initialize", {
    protocolVersion: protocol,
    capabilities: {},
    clientInfo: { name: "hapsu-p5", version: "1" },
  });
  m.initialize_http = init.status;
  requireCheck(
    init.status === 200 &&
      init.result?.protocolVersion === protocol &&
      init.result?.serverInfo?.name === "hapsu-mcp",
    "INITIALIZE",
  );
  const ready = await c.rpc("notifications/initialized", {});
  requireCheck(ready.status === 202, "INITIALIZED_NOTIFICATION");
  const list = await c.rpc("tools/list", {});
  m.tools_list_http = list.status;
  const names = list.result?.tools?.map((t) => t.name);
  requireCheck(list.status === 200 && TOOL_NAMES.every((n) => names?.includes(n)), "TOOLS_LIST");
  await c.success("get_schema", {});
  m.tools_call_http = 200;
  await checkDenials(c, {}, m);
}

export async function checkCache(c, project, isCustom, now, m) {
  m.host_type = isCustom ? "custom_domain" : "workers.dev";
  const args = { project_id: project, days: 351 };
  const first = await c.success("list_events", args);
  const start = now();
  const second = await c.success("list_events", args);
  const samples = [now() - start];
  const other = await c.success("list_events", { ...args, days: 352 });
  const eventIndex = first.columns.indexOf("event_name");
  requireCheck(
    first.rows.some((row) => row[eventIndex] === "Purchase"),
    "CACHE_SEED_NOT_FOUND",
  );
  await checkDenials(c, args, m);
  const probe = await c.request(new URL(`/v1/list_events/${"0".repeat(64)}`, c.url));
  m.cache_path_http = probe.status;
  requireCheck(probe.status === 401, "PUBLIC_CACHE_PATH");
  checkDenialBody(await probe.text());
  const status = (b) =>
    ["miss", "hit", "unavailable"].includes(b.cache?.status) ? b.cache.status : "unknown";
  [m.first, m.second, m.changed_args] = [first, second, other].map(status);
  const skip = { status: "WARN", code: "SKIP_NEEDS_CUSTOM_DOMAIN" };
  if (!isCustom && [m.first, m.second, m.changed_args].every((v) => v === "unavailable"))
    return skip;
  requireCheck(m.first === "miss" && m.changed_args === "miss", "CACHE_KEY_ISOLATION");
  function verifyHit(b) {
    requireCheck(
      status(b) === "hit" && Number.isInteger(b.cache.age_seconds) && b.cache.age_seconds >= 0,
      "CACHE_HIT_AGE",
    );
    requireCheck(isDeepStrictEqual(first.query, b.query), "CACHE_QUERY_CHANGED");
  }
  verifyHit(second);
  m.age_seconds = second.cache.age_seconds;
  m.hit_metrics = scanMetrics(second.query);
  for (let i = 1; i < 10; i++) {
    const start = now();
    const hit = await c.success("list_events", args);
    samples.push(now() - start);
    verifyHit(hit);
  }
  samples.sort((a, b) => a - b);
  m.samples = samples.length;
  m.p50_ms = samples[Math.ceil(samples.length * 0.5) - 1];
  m.p95_ms = samples[Math.ceil(samples.length * 0.95) - 1];
  if (!isCustom) return skip;
  requireCheck(m.p95_ms < 50, "CACHE_P95_AT_OR_ABOVE_50_MS");
}
