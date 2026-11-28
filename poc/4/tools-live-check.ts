// biome-ignore-all lint/suspicious/noExplicitAny: harness script reading dynamic tool results
// Live check of the MCP tools (PoC 4): seeds a disposable stack, then calls every tool and every
// get_schema example against real Basin SQL. Prints no secrets: only tool names, codes, row
// counts, scan metrics and selected values. Writes live-result.json next to this file.
//
//   set -a; . ./.env; set +a
//   uv run --script poc/lib/provision/provision.py run --task p4 --http-ingest -- \
//     node --experimental-transform-types --no-warnings poc/4/tools-live-check.ts
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const { eventsRowSchema, identityEdgesRowSchema } = await import(
  `${ROOT}/packages/schema/src/index.ts`
);
const { BasinSqlClient } = await import(`${ROOT}/apps/mcp/src/sql/basin.ts`);
const { createToolRegistry, schemaGuide } = await import(`${ROOT}/apps/mcp/src/tools/index.ts`);

const env = process.env;
const accountId = env.CF_ACCOUNT_ID ?? "";
const token = env.CF_API_TOKEN ?? "";
const bucket = env.HAPSU_STACK_BUCKET ?? "";
const namespace = env.HAPSU_STACK_NAMESPACE ?? "hapsu";
const state = JSON.parse(readFileSync(env.HAPSU_STACK_STATE_FILE ?? "", "utf8"));
const urls = state.stream_http_urls ?? state.created?.stream_http_urls;
if (!urls?.events || !urls?.identity_edges) throw new Error("no stream HTTP URLs in state file");

const now = new Date();
const iso = (d: Date) => d.toISOString();
const minus = (ms: number) => new Date(now.getTime() - ms);
const P = "m3_live";

const base = {
  project_id: P,
  received_at: iso(now),
  original_at: null,
  sent_at: null,
  time_basis: "received",
  view_name: null,
  distinct_id_kind: "anonymous",
  user_id: null,
  anonymous_id: null,
  session_id: null,
  platform: "ios",
  os_name: "ios",
  os_version: "18.1",
  app_version: "1.2.3",
  country_code: "KR",
  traits: null,
  context: { os: { name: "ios", version: "18.1" }, device: { model: "iPhone16,1" } },
  source_protocol: "segment",
  sdk_name: "analytics-react-native",
  sdk_version: "2.20.3",
  normalization_version: 1,
};

const events = [
  // Same purchase twice (at-least-once retry) plus a second purchase: purchases=2, gross=38.
  {
    ...base,
    event_id: "p1",
    occurred_at: iso(minus(60_000)),
    event_kind: "track",
    event_name: "Purchase",
    distinct_id: "anon-1",
    properties: {
      amount: 19,
      price: 19.5,
      quantity: 1,
      is_trial: false,
      plan: "pro",
      email: "kim@example.com",
    },
  },
  {
    ...base,
    event_id: "p1",
    occurred_at: iso(minus(59_000)),
    event_kind: "track",
    event_name: "Purchase",
    distinct_id: "anon-1",
    properties: {
      amount: 19,
      price: 19.5,
      quantity: 1,
      is_trial: false,
      plan: "pro",
      email: "kim@example.com",
    },
  },
  {
    ...base,
    event_id: "p2",
    occurred_at: iso(minus(30_000)),
    event_kind: "track",
    event_name: "Purchase",
    distinct_id: "user-42",
    distinct_id_kind: "user",
    user_id: "user-42",
    properties: { amount: 19, price: 20, quantity: 2, is_trial: true, plan: "free" },
  },
  {
    ...base,
    event_id: "s1",
    occurred_at: iso(minus(20_000)),
    event_kind: "screen",
    event_name: "$screen",
    view_name: "Home",
    distinct_id: "anon-2",
    properties: {},
  },
  {
    ...base,
    event_id: "i1",
    occurred_at: iso(minus(10_000)),
    event_kind: "identify",
    event_name: "$identify",
    distinct_id: "user-42",
    distinct_id_kind: "user",
    user_id: "user-42",
    anonymous_id: "anon-1",
    properties: {},
    traits: { plan: "pro", seats: 3 },
  },
];
const edge = (from_id: string, to_id: string, offsetMs: number, event_id: string) => ({
  project_id: P,
  from_id,
  to_id,
  received_at: iso(minus(offsetMs)),
  occurred_at: iso(minus(offsetMs)),
  event_id,
  edge_type: "identify",
  source_protocol: "segment",
  normalization_version: 1,
});
const edges = [
  edge("anon-1", "user-42", 50_000, "i1"),
  edge("anon-2", "user-42", 40_000, "i2"),
  // user -> user cycle: both should be dropped by cycle protection.
  edge("cyc-a", "cyc-b", 30_000, "c1"),
  edge("cyc-b", "cyc-a", 20_000, "c2"),
];
for (const e of events) eventsRowSchema.parse(e);
for (const e of edges) identityEdgesRowSchema.parse(e);

async function send(url: string, records: unknown[]) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(records),
  });
  return res.status;
}
console.log("send events", await send(urls.events, events));
console.log("send edges", await send(urls.identity_edges, edges));

const engine = new BasinSqlClient({ accountId, bucket, token });
const registry = createToolRegistry();
const ctx = { engine, namespace, maxScanBytes: 10 * 1024 ** 3, now: () => new Date() };
const out: Record<string, unknown> = {};
const summarize = (res: any) =>
  res.ok
    ? {
        ok: true,
        rows: res.row_count,
        bytes: res.query?.bytes_scanned,
        files: res.query?.files_scanned,
        warnings: res.warnings.map((w: any) => w.code),
      }
    : { ok: false, code: res.error.code, message: res.error.message.slice(0, 400) };

// Wait for visibility (~2 min).
const probe = `SELECT COUNT(*) AS n FROM ${namespace}.events WHERE __ingest_ts >= now() - INTERVAL '1 day'`;
const started = Date.now();
for (;;) {
  const r = await registry.call("run_sql", { sql: probe }, ctx);
  const n = r.ok ? Number(r.rows?.[0]?.[0]) : -1;
  const e = await registry.call(
    "run_sql",
    { sql: `SELECT COUNT(*) AS n FROM ${namespace}.identity_edges` },
    ctx,
  );
  const m = e.ok ? Number(e.rows?.[0]?.[0]) : -1;
  console.log(
    `t+${Math.round((Date.now() - started) / 1000)}s events=${n} edges=${m}`,
    r.ok ? "" : JSON.stringify(summarize(r)),
  );
  if (n >= events.length && m >= edges.length) break;
  if (Date.now() - started > 420_000) {
    console.log("timed out waiting for rows");
    break;
  }
  await new Promise((r) => setTimeout(r, 15_000));
}

const calls: [string, unknown][] = [
  ["get_schema", {}],
  ["get_status", {}],
  ["get_status", { project_id: P }],
  ["list_events", {}],
  ["list_events", { days: 1, event_kind: "track", project_id: P }],
  ["list_property_keys", { event_name: "Purchase" }],
  ["list_property_keys", { event_name: "$identify", column: "traits" }],
  ["list_property_keys", { event_name: "Purchase", column: "context", project_id: P }],
  ["resolve_identity", { id: "anon-1" }],
  ["resolve_identity", { id: "user-42", project_id: P }],
  ["resolve_identity", { id: "cyc-a" }],
  ["resolve_identity", { id: "x' OR '1'='1" }],
  ["run_sql", { sql: `SELECT event_id FROM ${namespace}.events` }],
  [
    "run_sql",
    {
      sql: `SELECT event_id, user_id FROM ${namespace}.events WHERE __ingest_ts >= now() - INTERVAL '1 day' AND user_id = 'user-42'`,
      format: "tsv",
    },
  ],
];
for (const [tool, input] of calls) {
  const res: any = await registry.call(tool, input, ctx);
  const key = `${tool} ${JSON.stringify(input)}`;
  out[key] = {
    summary: summarize(res),
    columns: res.ok ? res.columns : undefined,
    rows: res.ok ? (res.rows ?? res.tsv) : undefined,
    data: res.ok ? (res.data && tool !== "get_schema" ? res.data : undefined) : undefined,
  };
  console.log(key, JSON.stringify(summarize(res)));
}

// Every get_schema example through run_sql.
for (const topic of schemaGuide(namespace)) {
  for (const [i, sql] of (topic.sql ?? []).entries()) {
    const res: any = await registry.call("run_sql", { sql }, ctx);
    const key = `example ${topic.topic}#${i}`;
    out[key] = {
      summary: summarize(res),
      columns: res.ok ? res.columns : undefined,
      rows: res.ok ? res.rows : undefined,
    };
    console.log(
      key,
      JSON.stringify(summarize(res)),
      res.ok ? JSON.stringify(res.rows?.slice(0, 5)) : "",
    );
  }
}

writeFileSync(new URL("./live-result.json", import.meta.url), JSON.stringify(out, null, 2));
console.log("wrote live-result.json");
