import { BasinSqlClient } from "../../apps/mcp/src/sql/basin.ts";
import { runGuardedQuery } from "../../apps/mcp/src/sql/guarded.ts";
import { buildIngestFixture } from "../../e2e/src/fixture.ts";
import { sqlString } from "../../e2e/src/stage-utils.ts";
import { scanMetrics } from "./client.mjs";
import { requireCheck } from "./report.mjs";

const range = "__ingest_ts >= now() - INTERVAL '1 day'";
const bounded = `SELECT event_id FROM hapsu.events WHERE ${range}`;
const pii = "synthetic-p5@example.invalid";

function field(body, row, name) {
  return row[body.columns.indexOf(name)];
}

export async function checkTools(c, info, deps, m) {
  const f = buildIngestFixture(info.instance, new Date());
  const purchase = f.segmentBatch.batch[0];
  purchase.event = "Purchase";
  purchase.properties.email = pii;
  const post = (path, body, headers) =>
    deps.request(new URL(path, info.ingest), {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  for (const batch of [f.segmentBatch, { ...f.segmentBatch, batch: [purchase] }]) {
    const response = await post("/v1/batch", batch, {
      authorization: `Basic ${Buffer.from(`${info.writeKey}:`).toString("base64")}`,
    });
    requireCheck(
      response.status === 200 && (await response.json()).success === true,
      "SEGMENT_INGEST",
    );
  }
  const ph = await post("/batch/", { ...f.posthogBatch, api_key: info.writeKey });
  requireCheck(ph.status === 200 && (await ph.json()).status === 1, "POSTHOG_INGEST");
  m.sent = { segment: 4, posthog: 3, distinct_events: 6, identity_edges: 2 };
  const project = info.project;
  const where = `project_id = ${sqlString(project)}`;
  const ids = f.expectedEvents.map((e) => sqlString(e.event_id)).join(", ");
  const eventSql = `SELECT event_id, source_protocol, COUNT(*) AS copies FROM hapsu.events WHERE ${range} AND ${where} AND event_id IN (${ids}) GROUP BY event_id, source_protocol`;
  const edgeSql = `SELECT DISTINCT event_id FROM hapsu.identity_edges WHERE ${where} AND event_id IN (${f.expectedEdgeEventIds.map(sqlString).join(", ")})`;
  const started = deps.now();
  m.visibility_polls = 0;
  for (;;) {
    m.visibility_polls++;
    const ev = await c.call("run_sql", { sql: eventSql });
    const ed = await c.call("run_sql", { sql: edgeSql });
    const copies = (e) =>
      Number(ev.rows?.find((r) => r[0] === e.event_id && r[1] === e.source_protocol)?.[2] ?? 0);
    m.visible_distinct_events = f.expectedEvents.filter((e) => copies(e) > 0).length;
    m.retry_copies = copies(f.expectedEvents[0]);
    m.visible_edges = f.expectedEdgeEventIds.filter((id) =>
      ed.rows?.some((r) => r[0] === id),
    ).length;
    m.visibility_s = (deps.now() - started) / 1000;
    if (
      ev.ok &&
      ed.ok &&
      m.visible_distinct_events === 6 &&
      m.retry_copies >= 2 &&
      m.visible_edges === 2
    ) {
      m.run_sql_metrics = scanMetrics(ev.query);
      break;
    }
    requireCheck(m.visibility_s < 420, "BASIN_VISIBILITY_TIMEOUT");
    await deps.sleep(10_000);
  }
  const schema = await c.success("get_schema", {});
  requireCheck(
    schema.rows?.some((row) => row[1] === "__ingest_ts"),
    "SCHEMA_COLUMNS",
  );
  const examples = schema.data.guide.flatMap((topic) => topic.sql ?? []);
  requireCheck(examples.length > 0, "NO_SCHEMA_EXAMPLES");
  m.examples_advertised = examples.length;
  m.examples_executed = 0;
  for (const sql of examples) {
    const example = await c.success("run_sql", { sql });
    if (sql.includes("AS gross") && sql.includes("json_get_int")) {
      m.deduplicated_purchase_count = Number(example.rows?.[0]?.[0]);
      m.deduplicated_gross = Number(example.rows?.[0]?.[1]);
      requireCheck(
        m.deduplicated_purchase_count === 1 && m.deduplicated_gross === purchase.properties.amount,
        "RETRY_REVENUE_DEDUP",
      );
    }
    m.examples_executed++;
  }
  const status = await c.success("get_status", { project_id: project });
  for (const [table, min] of [
    ["events", 7],
    ["identity_edges", 2],
  ]) {
    const row = status.rows.find((r) => field(status, r, "table_name") === table);
    requireCheck(row && Number(field(status, row, "approx_rows")) >= min, "STATUS_ROW_COUNT");
  }
  const events = await c.success("list_events", { project_id: project });
  const expectedNames = new Set(
    f.expectedEvents.map((e) =>
      e.event_id === purchase.messageId ? purchase.event : e.event_name,
    ),
  );
  requireCheck(
    [...expectedNames].every((n) => events.rows.some((r) => field(events, r, "event_name") === n)),
    "EVENT_NAMES",
  );
  const keys = await c.success("list_property_keys", {
    project_id: project,
    event_name: purchase.event,
  });
  const email = keys.rows.find((r) => field(keys, r, "key") === "email");
  requireCheck(
    email &&
      field(keys, email, "examples_redacted") === "key" &&
      field(keys, email, "examples")?.length === 0 &&
      !JSON.stringify(keys).includes(pii),
    "PII_EXAMPLES",
  );
  const identity = await c.success("resolve_identity", { project_id: project, id: f.segAnonId });
  requireCheck(
    identity.data?.distinct_ids?.includes(f.segAnonId) &&
      identity.data.distinct_ids.includes(f.segUserId) &&
      identity.data.person_ids.includes(f.segUserId) &&
      typeof identity.data.timeline_sql === "string",
    "IDENTITY_MERGE",
  );
  const timeline = await c.success("run_sql", { sql: identity.data.timeline_sql });
  requireCheck(
    [f.segAnonId, f.segUserId].every((id) =>
      timeline.rows.some((r) => field(timeline, r, "distinct_id") === id),
    ),
    "MERGED_TIMELINE",
  );
  m.timeline_rows = timeline.rows.length;
  m.verified_tools = [
    "get_schema",
    "get_status",
    "list_events",
    "list_property_keys",
    "resolve_identity",
    "run_sql",
  ];
}

export async function checkGuards(c, info, deps, m) {
  m.static_rejections = [];
  for (const [label, sql, issue] of [
    ["missing_range", "SELECT event_id FROM hapsu.events", "missing_ingest_ts_range"],
    ["delete", "DELETE FROM hapsu.p5_unused WHERE 1 = 0", "syntax"],
    ["drop", "DROP TABLE hapsu.p5_unused", "syntax"],
    ["insert", "INSERT INTO hapsu.p5_unused VALUES (1)", "syntax"],
  ]) {
    const b = await c.call("run_sql", { sql });
    requireCheck(
      !b.ok &&
        b.error?.code === "guard_rejected" &&
        b.query?.stage === "guard" &&
        b.error.issues?.some((i) => i.code === issue),
      `STATIC_GUARD_${label}`,
    );
    m.static_rejections.push(label);
  }
  m.identity_warning_columns = [];
  for (const column of ["user_id", "anonymous_id"]) {
    const b = await c.success("run_sql", { sql: `${bounded} AND ${column} = 'p5' ` });
    requireCheck(
      b.warnings.some((w) => w.code === "identity_column_without_distinct_id"),
      `MISSING_WARNING_${column}`,
    );
    m.identity_warning_columns.push(column);
    requireCheck(
      b.warnings.some((w) => w.code === "limit_applied") && /\bLIMIT\s+500\s*$/i.test(b.query.sql),
      "LIMIT_DEFAULT",
    );
  }
  const b = await c.success("run_sql", { sql: `${bounded} LIMIT 10001` });
  requireCheck(
    b.warnings.some((w) => w.code === "limit_clamped") && /\bLIMIT\s+10000\s*$/i.test(b.query.sql),
    "LIMIT_CLAMP",
  );
  m.default_limit = 500;
  m.clamped_limit = 10000;
  m.remote_estimated_bytes = Number.isSafeInteger(b.query.estimated_bytes)
    ? b.query.estimated_bytes
    : null;
  requireCheck(
    Number.isSafeInteger(m.remote_estimated_bytes) && m.remote_estimated_bytes > 0,
    "REMOTE_EXPLAIN_ESTIMATE",
  );
  // The deployed tool accepts no byte-budget argument. Exercise the same guard with a real
  // plan for this disposable bucket and a 1-byte budget, without reconfiguring the Worker.
  const basin = new BasinSqlClient({
    accountId: info.accountId,
    bucket: info.instance,
    token: info.sqlToken,
    fetch: deps.request,
  });
  m.local_budget_bytes = 1;
  m.post_explain_query_calls = 0;
  const limited = await runGuardedQuery(
    {
      explain: basin.explain.bind(basin),
      query: () => {
        m.post_explain_query_calls++;
        requireCheck(false, "EXPLAIN_CAP_NOT_ENFORCED");
      },
    },
    bounded,
    { maxScanBytes: m.local_budget_bytes },
  );
  requireCheck(
    !limited.ok &&
      limited.error.kind === "scan_limit_exceeded" &&
      limited.error.estimatedBytes > m.local_budget_bytes &&
      m.post_explain_query_calls === 0,
    "EXPLAIN_CAP_NOT_ENFORCED",
  );
  m.low_budget_estimated_bytes = limited.error.estimatedBytes;
}
