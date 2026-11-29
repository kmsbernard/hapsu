/**
 * get_schema: the agent's manual. Columns come from TABLES; the rules and SQL patterns are
 * the ones the brief fixes (6.3, 6.4, 6.5) and Day 0 check 6 ran on Basin SQL. Every SQL
 * example must pass guardSql (enforced by test/tools/get-schema.test.ts).
 */

import { TABLES } from "@hapsu/schema";
import { z } from "zod";
import { DEFAULT_LIMIT, MAX_LIMIT } from "../sql/guard.ts";
import {
  EDGES_TABLE,
  EVENTS_TABLE,
  EXPECTED_VISIBILITY_SECONDS,
  INGEST_TS,
  TTL_DAYS,
} from "./common.ts";
import { success } from "./respond.ts";
import { qualifiedTable } from "./sql-text.ts";
import { defineTool } from "./types.ts";

export interface GuideTopic {
  readonly topic: string;
  readonly text: string;
  /** Copy-paste SQL. Runs as is against this deployment's namespace. */
  readonly sql?: readonly string[];
}

export const SCHEMA_COLUMNS = ["table", "column", "type", "required", "description", "enum"];

/** One row per column of both tables, system columns first, straight from TABLES. */
export function schemaRows(namespace: string): unknown[][] {
  const rows: unknown[][] = [];
  for (const def of [TABLES.events, TABLES.identity_edges]) {
    const table = qualifiedTable(namespace, def.table);
    for (const col of [...def.systemColumns, ...def.fields]) {
      rows.push([
        table,
        col.name,
        col.type,
        col.required,
        col.description,
        "enum" in col ? col.enum.join("|") : null,
      ]);
    }
  }
  return rows;
}

export function schemaGuide(namespace: string): GuideTopic[] {
  const ev = qualifiedTable(namespace, EVENTS_TABLE);
  const ed = qualifiedTable(namespace, EDGES_TABLE);
  const last7 = `${INGEST_TS} >= now() - INTERVAL '7 days' - INTERVAL '5 minutes'\n  AND occurred_at >= now() - INTERVAL '7 days'`;
  const last30 = `${INGEST_TS} >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'\n  AND occurred_at >= now() - INTERVAL '30 days'`;
  const firstEdge = `first_edge AS (
  SELECT project_id, from_id, to_id
  FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id,
           ROW_NUMBER() OVER (PARTITION BY e1.project_id, e1.from_id ORDER BY e1.received_at, CASE WHEN e1.to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END, e1.to_id) AS rn
    FROM ${ed} e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND NOT EXISTS (
        SELECT 1 FROM ${ed} e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
      )
  ) ranked
  WHERE rn = 1 AND to_id NOT LIKE 'hapsu:erased:%'
)`;
  const merged = (indent: string) =>
    `FROM ${ev} e\n${indent}LEFT JOIN first_edge fe\n${indent}  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id`;
  const e30 = (indent: string) =>
    `e.${INGEST_TS} >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'\n${indent}  AND e.occurred_at >= now() - INTERVAL '30 days'`;

  return [
    {
      topic: "tables",
      text:
        `Two real tables, no views: ${ev} (one row per ingested event) and ${ed} (anonymous ID -> account ID links ` +
        `written at identify time). Both are Apache Iceberg tables partitioned by day(${INGEST_TS}), a timestamp ` +
        `Basin Pipelines adds at write time. Data becomes queryable about ${EXPECTED_VISIBILITY_SECONDS} s after ` +
        `ingestion. Retention is ${TTL_DAYS} days by ${INGEST_TS}. All timestamps are UTC. properties, traits and ` +
        "context are JSON objects stored as strings. project_id separates projects; add project_id = '...' when " +
        "several projects share the deployment.",
    },
    {
      topic: "partition_pruning",
      text:
        `Every SELECT that reads ${ev} must put a lower bound on ${INGEST_TS} in its own WHERE clause (CTEs and ` +
        `subqueries included); the server rejects queries without one. ${INGEST_TS} is the only column that prunes ` +
        "partitions and manifests: received_at or occurred_at alone scan everything. Because occurred_at is always " +
        `within received_at - 30 days and received_at + 5 minutes, occurred_at in [a, b) maps to ${INGEST_TS} >= ` +
        `a - 5 minutes AND ${INGEST_TS} < b + 30 days + 10 minutes. Keep the occurred_at filter too: ${INGEST_TS} ` +
        "only narrows the scan. Worked example, occurred_at in [2026-11-01, 2026-11-08): a - 5 minutes = " +
        "2026-10-31 23:55:00, b + 30 days + 10 minutes = 2026-12-08 00:10:00. For 'the last N days' the upper " +
        "bound is in the future and can be left out.",
      sql: [
        `SELECT project_id, COUNT(DISTINCT event_id) AS events
FROM ${ev}
WHERE ${INGEST_TS} >= TIMESTAMP '2026-10-31 23:55:00'
  AND ${INGEST_TS} < TIMESTAMP '2026-12-08 00:10:00'
  AND occurred_at >= TIMESTAMP '2026-11-01 00:00:00'
  AND occurred_at < TIMESTAMP '2026-11-08 00:00:00'
GROUP BY project_id`,
        `SELECT project_id, event_name, COUNT(DISTINCT event_id) AS events
FROM ${ev}
WHERE ${last7}
GROUP BY project_id, event_name
ORDER BY events DESC`,
      ],
    },
    {
      topic: "distinct_id",
      text:
        "User identity is (project_id, distinct_id): always preserve project_id when grouping or joining users " +
        "across projects. Within a project, distinct_id is the only user key. user_id and " +
        "anonymous_id are filled only when the payload states them (PostHog rows often leave both NULL), so " +
        "filtering on them alone silently drops rows; the server warns when you do. distinct_id_kind tells " +
        `whether a distinct_id is a user, anonymous or unknown ID. To see one person across anonymous and account ` +
        `IDs, merge through ${ed} (topic identity_merge) or call resolve_identity.`,
      sql: [
        `SELECT project_id, COUNT(DISTINCT distinct_id) AS users
FROM ${ev}
WHERE ${last30}
GROUP BY project_id`,
      ],
    },
    {
      topic: "at_least_once",
      text:
        "Delivery is at-least-once: the same event can appear more than once, and copies may differ in " +
        "received_at, occurred_at and " +
        `${INGEST_TS}. event_id (per project_id) is the only deduplication key; never deduplicate on ` +
        "(event_id, occurred_at). Unique-user metrics (COUNT(DISTINCT distinct_id), funnels, retention) need no " +
        "correction. Event counts: COUNT(DISTINCT event_id), or approx_distinct(event_id) when approximate is " +
        "fine; never COUNT(*). Sums and amounts (revenue): first reduce to one row per event_id, with QUALIFY " +
        "ROW_NUMBER() ... = 1 or a GROUP BY project_id, event_id subquery, then sum. Keep project_id in " +
        "distinct-count groups too, as the examples do. Read the amount with the getter " +
        "list_property_keys reports for it (json_get_int for integers, json_get_float for decimals).",
      sql: [
        `SELECT project_id, event_name, COUNT(DISTINCT event_id) AS events, approx_distinct(event_id) AS approx_events
FROM ${ev}
WHERE ${last30}
GROUP BY project_id, event_name
ORDER BY events DESC`,
        `WITH purchases AS (
  SELECT event_id, properties
  FROM ${ev}
  WHERE ${last30.replaceAll("\n", "\n  ")}
    AND event_kind = 'track'
    AND event_name = 'Purchase'
  QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id ORDER BY received_at) = 1
)
SELECT COUNT(*) AS purchases, SUM(json_get_int(properties, 'amount')) AS gross
FROM purchases`,
        `SELECT COUNT(*) AS purchases, SUM(amount) AS gross
FROM (
  SELECT project_id, event_id, MAX(json_get_float(properties, 'amount')) AS amount
  FROM ${ev}
  WHERE ${last30.replaceAll("\n", "\n  ")}
    AND event_kind = 'track'
    AND event_name = 'Purchase'
  GROUP BY project_id, event_id
) per_event`,
      ],
    },
    {
      topic: "identity_merge",
      text:
        `${ed} links an anonymous from_id to an account to_id. Standard reading: keep only the first link per ` +
        "from_id within project_id, ordered by received_at, then tombstones before real accounts, then to_id. " +
        "Use edge_type identify and observed only (alias is recorded but not merged), and drop " +
        "any from_id that also appears as a to_id: this blocks user -> user cycles (A -> B and B -> A). Then LEFT " +
        "JOIN events on distinct_id = from_id and use COALESCE(to_id, distinct_id) as the person. MIN_BY is not " +
        "supported by Basin SQL; use ROW_NUMBER as below. Known limit: on a shared device whose app never resets " +
        "the SDK on logout, anonymous events before the next login go to the first user. After a GDPR deletion on " +
        "a shared device, to_id may hold a placeholder 'hapsu:erased:<random>': an erased user, not a person; " +
        "keep tombstones during ROW_NUMBER ranking, with CASE WHEN to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END " +
        "before to_id to preserve ownership on equal received_at. Only AFTER rn = 1, apply " +
        "to_id NOT LIKE 'hapsu:erased:%'. Never filter them before ranking: that would transfer a shared device " +
        "to another account. The LEFT JOIN then leaves the anonymous distinct_id unattributed.",
      sql: [
        `WITH ${firstEdge}
SELECT e.project_id, COALESCE(fe.to_id, e.distinct_id) AS person_id,
       COUNT(DISTINCT e.event_id) AS events
FROM ${ev} e
LEFT JOIN first_edge fe
  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
WHERE e.${INGEST_TS} >= now() - INTERVAL '7 days' - INTERVAL '5 minutes'
  AND e.occurred_at >= now() - INTERVAL '7 days'
GROUP BY 1, 2
ORDER BY events DESC`,
      ],
    },
    {
      topic: "query_cost",
      text:
        "Cost is bytes scanned ($0.0025 per GB). Basin SQL inlines CTEs: a CTE is scanned again every time it is " +
        "referenced, and every subquery over a table is its own scan. Measured (PoC 1, six-month three-step funnel): " +
        "a CTE over events referenced three times read 24.2 GB at 100M rows and 142.5 GB ($0.36) at 600M rows; the " +
        "same answer in two scans read 8.1 GB and 47.5 GB ($0.12). Reference a large-range CTE once; compute " +
        "several steps from one scan with CASE inside aggregates (topic funnels). A scalar subquery that reads a " +
        "table (SELECT (SELECT COUNT(*) FROM ...)) is refused: Basin runs it while planning, so its cost cannot be " +
        "checked; put it in FROM and CROSS JOIN the one-row results. Before running, the server takes EXPLAIN's " +
        "estimate, which is the full size of the files left after " +
        `${INGEST_TS} pruning, once per scan, whatever columns you read: an upper bound, typically 2 to 10 times ` +
        "the real scan. Queries whose bound exceeds the server's limit are refused; narrowing the " +
        `${INGEST_TS} range or scanning fewer times lowers it, selecting fewer columns lowers only the real cost. ` +
        "Every response reports query.estimated_bytes and the measured query.bytes_scanned.",
      sql: [
        `SELECT COALESCE(c1.project_id, c2.project_id) AS project_id, c1.n AS viewed, c2.n AS purchased
FROM (
  SELECT project_id, approx_distinct(distinct_id) AS n
  FROM ${ev}
  WHERE ${last30.replaceAll("\n", "\n  ")}
    AND event_name = 'product_viewed'
  GROUP BY project_id
) c1
FULL JOIN (
  SELECT project_id, approx_distinct(distinct_id) AS n
  FROM ${ev}
  WHERE ${last30.replaceAll("\n", "\n  ")}
    AND event_name = 'order_completed'
  GROUP BY project_id
) c2 ON c1.project_id = c2.project_id`,
      ],
    },
    {
      topic: "funnels",
      text:
        "Ordered funnel (step 1, then step 2 at or after it, then step 3 at or after step 2) in two scans of events, " +
        "with no window functions and no DISTINCT, the form PoC 1 verified exact against ground truth: one scan for " +
        "step 1 (the only one reading properties) gives each person's first step-1 time t1; one narrow scan for " +
        "steps 2 and 3 together gives t2 = the first step-2 time at or after t1 and the latest step-3 time; a " +
        "person reached step 3 when that latest time is at or after t2. Six months at 600M rows: 47.5 GB, $0.12, " +
        "6 s. The first_edge CTE is referenced twice but reads only the small identity_edges table. For a " +
        "distinct_id funnel without merging, drop first_edge and use e.distinct_id. Do not run the funnel per month " +
        "and add the months up (see topic unique_counts).",
      sql: [
        `WITH ${firstEdge},
step1 AS (
  SELECT e.project_id, COALESCE(fe.to_id, e.distinct_id) AS person_id, MIN(e.occurred_at) AS t1
  ${merged("  ")}
  WHERE ${e30("  ")}
    AND e.event_name = 'product_viewed'
    AND json_get_str(e.properties, 'category') = 'electronics'
  GROUP BY 1, 2
),
per_person AS (
  SELECT s.project_id, s.person_id,
         MIN(CASE WHEN x.event_name = 'product_added' AND x.occurred_at >= s.t1 THEN x.occurred_at END) AS t2,
         MAX(CASE WHEN x.event_name = 'order_completed' THEN x.occurred_at END) AS last3
  FROM step1 s
  LEFT JOIN (
    SELECT e.project_id, COALESCE(fe.to_id, e.distinct_id) AS person_id, e.event_name, e.occurred_at
    ${merged("    ")}
    WHERE ${e30("    ")}
      AND e.event_name IN ('product_added', 'order_completed')
  ) x ON x.project_id = s.project_id AND x.person_id = s.person_id
  GROUP BY s.project_id, s.person_id
)
SELECT COUNT(*) AS step1,
       COUNT(t2) AS step2,
       SUM(CASE WHEN last3 >= t2 THEN 1 ELSE 0 END) AS step3
FROM per_person`,
      ],
    },
    {
      topic: "unique_counts",
      text:
        "A single COUNT(DISTINCT distinct_id) or COUNT(DISTINCT event_id) over six months runs. The engine refuses " +
        "with budget_rejected (HTTP 422, 'scan budget exceeded') before running: COUNT(DISTINCT) over the " +
        "identity-merge join, several COUNT(DISTINCT) in one SELECT, and unbounded window functions over long " +
        "ranges. Use approx_distinct for those (PoC 1: 0.3 to 1.0% error, never refused), or add a GROUP BY. " +
        "Unique users from separate time ranges cannot be added together: a person active in two months is " +
        "counted twice, and a funnel split by month misses steps that cross a month boundary (PoC 1: the summed " +
        "monthly funnel was +43% at step 1 and -30% at step 3). Query the whole range at once.",
      sql: [
        `WITH ${firstEdge}
SELECT e.project_id, approx_distinct(COALESCE(fe.to_id, e.distinct_id)) AS persons
FROM ${ev} e
LEFT JOIN first_edge fe
  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
WHERE ${e30("")}
GROUP BY e.project_id`,
      ],
    },
    {
      topic: "user_timeline",
      text:
        "For one person's events use two steps: call resolve_identity with project_id and the ID you have to get every linked " +
        "distinct_id, then filter events with distinct_id IN (...) and a bounded " +
        `${INGEST_TS} range (default: the last 7 days).`,
      sql: [
        `SELECT occurred_at, event_kind, event_name, view_name, distinct_id, properties
FROM ${ev}
WHERE ${last7}
  AND project_id = 'your-project'
  AND distinct_id IN ('anon-123', 'user-42')
ORDER BY occurred_at
LIMIT 200`,
      ],
    },
    {
      topic: "json_getters",
      text:
        "Read JSON with the getter that matches the value's type: json_get_str for strings, json_get_int for " +
        "integers, json_get_float for decimals, json_get_bool for booleans. json_get_str returns NULL for numeric " +
        "values, so a wrong getter silently yields NULL rather than an error. Nested keys are extra arguments: " +
        "json_get_str(context, 'os', 'name'). list_property_keys reports the observed type and the getter to use " +
        "for every key of an event.",
      sql: [
        `SELECT json_get_str(context, 'os', 'name') AS os,
       json_get_str(properties, 'plan') AS plan,
       json_get_int(properties, 'quantity') AS quantity,
       json_get_float(properties, 'price') AS price,
       json_get_bool(properties, 'is_trial') AS is_trial
FROM ${ev}
WHERE ${last7}
  AND event_name = 'Purchase'
LIMIT 20`,
      ],
    },
    {
      topic: "context",
      text:
        "context uses one dialect, Segment's paths, for both Segment and PostHog events (PostHog $os, $app_*, " +
        "$device_*, $lib, $screen_* and similar keys are moved there): os.name, os.version, app.version, " +
        "app.build, device.manufacturer, device.model, locale, timezone, library.name, library.version, " +
        "screen.width, screen.height, plus geo, groupId, previousId, category, current_view_name (the screen a " +
        "track event happened on) and the reserved hapsu.* namespace. Never look for PostHog $-keys in " +
        "properties; they are not there. The promoted columns platform, os_name, os_version, app_version and " +
        "country_code are cheaper than reading context. Call list_property_keys with column = 'context' for the " +
        "keys actually present.",
      sql: [
        `SELECT project_id, json_get_str(context, 'device', 'model') AS device_model,
       COUNT(DISTINCT distinct_id) AS users
FROM ${ev}
WHERE ${last7}
GROUP BY 1, 2
ORDER BY users DESC`,
      ],
    },
    {
      topic: "limits",
      text:
        `run_sql accepts one read-only SELECT. Results default to LIMIT ${DEFAULT_LIMIT} (at most ${MAX_LIMIT}; ` +
        "page with OFFSET). Queries time out after 30 s. Before running, the server asks EXPLAIN for an upper " +
        "bound on the scan and refuses queries above the configured limit (topic query_cost); scalar subqueries " +
        "over tables are refused. Every response carries the SQL actually run, elapsed time, the estimate and the " +
        "measured bytes and files scanned. Basin SQL does not support MIN_BY; ROW_NUMBER, QUALIFY, NOT IN, " +
        "NOT EXISTS, LEFT JOIN, CROSS JOIN and approx_distinct work.",
    },
  ];
}

export const getSchemaTool = defineTool({
  name: "get_schema",
  description:
    "Start here. Returns both tables' columns (events with its __ingest_ts partition column, and " +
    "identity_edges) and the rules for querying them correctly, each with copy-paste SQL: the required " +
    "__ingest_ts range, distinct_id as the only user key, at-least-once deduplication (counts vs sums), the " +
    "identity merge CTE, query cost (CTEs are rescanned per reference), the two-scan funnel, exact vs " +
    "approximate unique counts, the context dialect and the typed JSON getters. Static and free; no input.",
  input: z.strictObject({}),
  cacheTtlSeconds: null,
  async handler(_input, ctx) {
    return success("get_schema", {
      columns: SCHEMA_COLUMNS,
      rows: schemaRows(ctx.namespace),
      data: {
        tables: {
          [EVENTS_TABLE]: qualifiedTable(ctx.namespace, EVENTS_TABLE),
          [EDGES_TABLE]: qualifiedTable(ctx.namespace, EDGES_TABLE),
        },
        guide: schemaGuide(ctx.namespace),
      },
      query: null,
    });
  },
});
