/**
 * get_schema: the agent's manual. Columns come from TABLES; the rules and SQL patterns are
 * the ones the brief fixes (6.3, 6.4, 6.5) and Day 0 check 6 ran on Basin SQL. Every SQL
 * example must pass guardSql (enforced by test/tools/get-schema.test.ts).
 */

import { type ColumnDef, PII_CLASSES, TABLES } from "@hapsu/schema";
import { z } from "zod";
import { DEFAULT_LIMIT, MAX_LIMIT } from "../sql/guard.ts";
import {
  EDGES_TABLE,
  EVENTS_TABLE,
  EXPECTED_VISIBILITY_SECONDS,
  edgeHasNoSharedIdSql,
  INGEST_TS,
  personRowsSql,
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

export const SCHEMA_COLUMNS = [
  "table",
  "column",
  "type",
  "required",
  "description",
  "enum",
  "max_length",
  "pii",
  "example",
];
export const ENUM_VALUE_COLUMNS = ["table", "column", "value", "description"];
export const CONTEXT_PATH_COLUMNS = [
  "path",
  "type",
  "segment",
  "posthog",
  "mixpanel",
  "pii",
  "description",
];

function tableColumns(def: (typeof TABLES)[keyof typeof TABLES]): readonly ColumnDef[] {
  return [...def.systemColumns, ...def.fields];
}

/** One row per column of both tables, system columns first, straight from TABLES. */
export function schemaRows(namespace: string): unknown[][] {
  const rows: unknown[][] = [];
  for (const def of [TABLES.events, TABLES.identity_edges]) {
    const table = qualifiedTable(namespace, def.table);
    for (const col of tableColumns(def)) {
      rows.push([
        table,
        col.name,
        col.type,
        col.required,
        col.description,
        col.enum ? col.enum.join("|") : null,
        col.maxLength ?? null,
        col.pii,
        // JSON examples as text, the way the column is stored.
        col.type === "json" ? JSON.stringify(col.example) : col.example,
      ]);
    }
  }
  return rows;
}

/** One row per value of every enum column: what the value means and when it is written. */
export function enumValueRows(namespace: string): unknown[][] {
  const rows: unknown[][] = [];
  for (const def of [TABLES.events, TABLES.identity_edges]) {
    const table = qualifiedTable(namespace, def.table);
    for (const col of tableColumns(def)) {
      for (const value of col.enum ?? []) {
        rows.push([table, col.name, value, col.enumDescriptions?.[value] ?? null]);
      }
    }
  }
  return rows;
}

const CONTEXT_COLUMN: ColumnDef | undefined = tableColumns(TABLES.events).find(
  (col) => col.name === "context",
);

/** One row per documented path of events.context. */
export function contextPathRows(): unknown[][] {
  return (CONTEXT_COLUMN?.paths ?? []).map((p) => [
    p.path,
    p.type,
    p.segment,
    p.posthog,
    p.mixpanel,
    p.pii ?? CONTEXT_COLUMN?.pii ?? null,
    p.description,
  ]);
}

function contextPathList(): string {
  return (CONTEXT_COLUMN?.paths ?? []).map((p) => p.path).join(", ");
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
      AND ${edgeHasNoSharedIdSql("e1.", "      ")}
      AND NOT EXISTS (
        SELECT 1 FROM ${ed} e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
          AND e2.edge_type IN ('identify', 'observed')
          AND ${edgeHasNoSharedIdSql("e2.", "          ")}
      )
  ) ranked
  WHERE rn = 1 AND to_id NOT LIKE 'hapsu:erased:%'
)`;
  const merged = (indent: string) =>
    `FROM ${ev} e\n${indent}LEFT JOIN first_edge fe\n${indent}  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id`;
  const e7 = (indent: string) =>
    `e.${INGEST_TS} >= now() - INTERVAL '7 days' - INTERVAL '5 minutes'\n${indent}  AND e.occurred_at >= now() - INTERVAL '7 days'`;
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
        "whether a distinct_id is a user, anonymous or unknown person ID (the person kinds), a synthetic group actor ('group', " +
        "used by Mixpanel /groups rows and PostHog $groupidentify rows whose distinct_id is $<group_type>_<group_key>), " +
        "or a value many visitors share ('shared': PostHog cookieless_mode's $posthog_cookieless, and $mp_exempt, which " +
        "Hapsu fills in for Mixpanel consent_mode 'exempt' events sent before consent without any ID). Always keep " +
        "person kinds only when filtering, counting or following users: distinct_id_kind IN ('user', 'anonymous', 'unknown') " +
        "AND distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt'). The second condition is the rule for rows stored " +
        "before the 'shared' kind existed, which keep $posthog_cookieless under 'anonymous'; edges stored then may also " +
        "have it as from_id, so the identity_merge reading skips edges with a shared ID. Shared rows count as events, " +
        "but unique users, funnels, retention and sessions are not available for them: answer such a question as " +
        "'not available for these events' and report how many there are. Ordinary backend PostHog events without $is_identified (such as " +
        "posthog-python capture() and set()) have distinct_id_kind = 'unknown' (with user_id and anonymous_id " +
        "NULL), while $identify explicitly gets 'user' and synthetic $groupidentify gets 'group': never filter " +
        "distinct_id_kind = 'user' when you want backend events — keep person kinds only instead. " +
        `To see one person across anonymous and account IDs, merge through ${ed} ` +
        "(topic identity_merge) or call resolve_identity.",
      sql: [
        `SELECT project_id, COUNT(DISTINCT distinct_id) AS users
FROM ${ev}
WHERE ${last30}
  AND ${personRowsSql("", "  ")}
GROUP BY project_id`,
      ],
    },
    {
      topic: "at_least_once",
      text:
        "Delivery is at-least-once: the same event can appear more than once, and copies may differ in " +
        "received_at, occurred_at and " +
        `${INGEST_TS}. A repeat PostHog import of an explicit window can leave a second row of an event when ` +
        "PostHog returns a copy of the same uuid with a different receive day: in the rehearsal that was 157 of " +
        "883,988 events (0.018%). Counting distinct event IDs once across the full window counts each copied event once; daily distinct counts include it on both receive days. " +
        "event_id (per project_id) is the only deduplication key; never deduplicate on " +
        "(event_id, occurred_at). Unique-user metrics (COUNT(DISTINCT distinct_id), funnels, retention) need no " +
        "deduplication (they do need topic identity_merge to follow a person across login). Event counts: COUNT(DISTINCT event_id), or approx_distinct(event_id) when approximate is " +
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
        "any from_id that also appears as the to_id of an identify or observed edge: this blocks user -> user cycles (A -> B and B -> A)." +
        " An alias edge neither merges nor blocks. Then LEFT " +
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
  AND ${personRowsSql("e.", "  ")}
GROUP BY 1, 2
ORDER BY events DESC`,
      ],
    },
    {
      topic: "query_cost",
      text:
        "Cost is bytes scanned ($0.0025 per GB). Basin SQL inlines CTEs: a CTE is scanned again every time it is " +
        "referenced, and every subquery over a table is its own scan. Measured on a six-month three-step funnel: " +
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
    AND ${personRowsSql("", "    ")}
    AND event_name = 'product_viewed'
  GROUP BY project_id
) c1
FULL JOIN (
  SELECT project_id, approx_distinct(distinct_id) AS n
  FROM ${ev}
  WHERE ${last30.replaceAll("\n", "\n  ")}
    AND ${personRowsSql("", "    ")}
    AND event_name = 'order_completed'
  GROUP BY project_id
) c2 ON c1.project_id = c2.project_id`,
      ],
    },
    {
      topic: "funnels",
      text:
        "Ordered funnel (step 1, then step 2 at or after it, then step 3 at or after step 2) in two scans of events, " +
        "with no window functions and no DISTINCT, a form verified exact against ground truth: one scan for " +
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
    AND ${personRowsSql("e.", "    ")}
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
      AND ${personRowsSql("e.", "      ")}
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
        "ranges. Use approx_distinct for those (measured at 100M rows: 0.3 to 1.0% error, never refused), or add " +
        "a GROUP BY. Unique users from separate time ranges cannot be added together: a person active in two " +
        "months is counted twice, and a funnel split by month misses steps that cross a month boundary (measured " +
        "at 100M rows: the summed monthly funnel was +43% at step 1 and -30% at step 3). Query the whole range at " +
        "once.",
      sql: [
        `WITH ${firstEdge}
SELECT e.project_id, approx_distinct(COALESCE(fe.to_id, e.distinct_id)) AS persons
FROM ${ev} e
LEFT JOIN first_edge fe
  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
WHERE ${e30("")}
  AND ${personRowsSql("e.", "  ")}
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
  AND ${personRowsSql("", "  ")}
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
        "context uses one dialect, Segment's paths, for Segment, PostHog and Mixpanel events (PostHog and Mixpanel $os, $app_*, " +
        "$device_*, $lib / mp_lib, $screen_* and similar keys are moved there, so never look for them in properties). " +
        `data.context_paths lists every documented path with its type and source: ${contextPathList()}. Read a ` +
        "path with one getter argument per key: os.name is json_get_str(context, 'os', 'name'). Values are as " +
        "the SDK sent them. A path whose segment, posthog or mixpanel source is null is not filled by that protocol's " +
        "SDKs (a Segment client can still put anything in its context): " +
        "device.type is Segment's platform word ('ios'), hapsu.device_class PostHog's device class ('Mobile'), " +
        "so compare platforms with the platform column. Paths under hapsu.* are defined or added by Hapsu " +
        "itself (network location, PostHog's typed groups, inferred mobile-client marker hapsu.sender_inferred) " +
        "and cannot be set by a client. Segment rows keep " +
        "the client's whole context object, so they may hold more keys than the documented ones. Three " +
        "deployment settings change what is present: context.ip exists only where the deployment collects IP " +
        "addresses (off by default), context.userAgent is absent where it turned User-Agent collection off, and " +
        "page.url and page.referrer have no query string where it strips them. The promoted columns platform, os_name, page_host, page_path, referrer_host, " +
        "os_version, app_version and country_code are cheaper than reading context. Call list_property_keys " +
        "with column = 'context' for the keys actually present.",
      sql: [
        `SELECT project_id, json_get_str(context, 'device', 'model') AS device_model,
       COUNT(DISTINCT distinct_id) AS users
FROM ${ev}
WHERE ${last7}
  AND ${personRowsSql("", "  ")}
GROUP BY 1, 2
ORDER BY users DESC`,
      ],
    },
    {
      topic: "web",
      text:
        "Web events carry the page they happened on in three columns, set on every event with a page and not " +
        "only on page views: page_host (lowercase, no port), page_path (no query string or fragment) and " +
        "referrer_host. They are NULL on events that carry no page, as app events do; a server that sends " +
        "page calls fills them too, so add platform = 'web' when you mean browsers only. Group pages by page_host and page_path " +
        "together. referrer_host is the referrer as the SDK reports it, and the protocols differ: Segment " +
        "reports the document the browser came from, so inside a visit it is the site itself; PostHog reports " +
        "the referrer the visit arrived with and repeats it on every event of the visit. Because posthog-js " +
        "repeats that arrival referrer after a visitor signs up during the same visit, counting raw distinct_id " +
        "double-counts signed-up visitors (once under the anonymous ID and again under the account ID). For " +
        "external traffic sources, keep rows where referrer_host IS NOT NULL AND referrer_host <> page_host " +
        "and count merged persons (topic identity_merge, person kinds only), not raw events or " +
        "raw distinct_id. NULL referrer_host means a direct " +
        "visit or a browser that sent no referrer. The columns are the normalized page: host and path " +
        "both come from the page URL. context.page.path is the path as the SDK reports it and can differ " +
        "(a logical or unmasked path, or the browser's path beside a canonical link's URL), so group " +
        "pages by the columns, never by context.page.path. The full URL, referrer, title and UTM values are in " +
        "context (page.url, page.referrer, page.title, campaign.source, campaign.medium, campaign.name). " +
        "platform = 'web' means a browser SDK on any device. PostHog's web SDK reports the device OS in os_name; " +
        "Segment's does not by default, so its web rows have os_name NULL unless the app sets context.os. " +
        "Count page views and visitors in separate queries, as the first two examples do: views count every " +
        "page view, also those whose distinct_id is shared by many visitors (topic distinct_id), while " +
        "visitors count person rows only. One query with the person filter in WHERE would drop those views.",
      sql: [
        `SELECT project_id, page_host, page_path, approx_distinct(event_id) AS views
FROM ${ev}
WHERE ${last7}
  AND event_kind = 'page'
  AND platform = 'web'
GROUP BY 1, 2, 3
ORDER BY views DESC`,
        `SELECT project_id, page_host, page_path, approx_distinct(distinct_id) AS visitors
FROM ${ev}
WHERE ${last7}
  AND ${personRowsSql("", "  ")}
  AND event_kind = 'page'
  AND platform = 'web'
GROUP BY 1, 2, 3
ORDER BY visitors DESC`,
        `WITH ${firstEdge}
SELECT e.project_id, e.referrer_host, json_get_str(e.context, 'campaign', 'source') AS utm_source,
       approx_distinct(COALESCE(fe.to_id, e.distinct_id)) AS visitors
${merged("")}
WHERE ${e7("")}
  AND ${personRowsSql("e.", "  ")}
  AND e.event_kind = 'page'
  AND e.platform = 'web'
  AND e.referrer_host IS NOT NULL
  AND e.referrer_host <> e.page_host
GROUP BY 1, 2, 3
ORDER BY visitors DESC`,
      ],
    },
    {
      topic: "sessions",
      text:
        "session_id is the session the client states: PostHog's client SDKs normally send one, its server SDKs " +
        "only when the caller passes it, Segment's send none unless the app sets context.sessionId, and Mixpanel " +
        "rows always have session_id NULL. Use it " +
        "wherever it is filled, and check how far that is first (first example, counted per event). The other " +
        "two examples infer sessions ONLY for events that have no session_id; they are a fallback, never a " +
        "replacement for a stated ID, and their result must be reported as inferred. The rule: reduce to one " +
        "row per event_id first, across every copy of the event: keep a copy that states a session_id when " +
        "the copies disagree, otherwise a copy that is not from a server. Only then leave out the events that " +
        "have a session_id and the ones that came from a server. Within one device order by " +
        "occurred_at then event_id and start a new session when the gap to the previous event exceeds 30 " +
        "minutes (a gap of exactly 30 minutes continues the session). Rows whose distinct_id is shared by " +
        "many visitors (distinct_id_kind 'shared', topic distinct_id) have no device and are left out, like every non-person row. " +
        "The device is COALESCE(anonymous_id, " +
        "distinct_id): Segment keeps sending the device's anonymous_id after login, so two devices of one " +
        "account stay apart; where a row has no anonymous_id the account ID is all there is, and two devices " +
        "of one account active in the same half hour merge into one inferred session. Server events are " +
        "left out, since they would bridge gaps. The second example counts inferred sessions per " +
        "device and the third numbers each event's session (session_seq, from 1 per device); the LAG and " +
        "running-SUM shape ran on Basin SQL and matched a hand-checked case, on a small table. A session " +
        "that began before the window is cut at its edge: to avoid that, widen both time bounds by 30 " +
        "minutes and discard sessions that start in the added margin. Window functions over long ranges can " +
        "be refused by the scan budget (topic unique_counts): keep the range to days, not months.",
      sql: [
        `SELECT project_id, source_protocol, platform,
       approx_distinct(event_id) AS events,
       approx_distinct(CASE WHEN session_id IS NOT NULL THEN event_id END) AS events_with_session_id
FROM ${ev}
WHERE ${last7}
GROUP BY 1, 2, 3`,
        `WITH marked AS (
  SELECT project_id, device_id,
         CASE WHEN LAG(occurred_at) OVER (PARTITION BY project_id, device_id ORDER BY occurred_at, event_id) IS NULL
                OR occurred_at - LAG(occurred_at) OVER (PARTITION BY project_id, device_id ORDER BY occurred_at, event_id) > INTERVAL '30 minutes'
              THEN 1 ELSE 0 END AS is_start
  FROM (
    SELECT project_id, COALESCE(anonymous_id, distinct_id) AS device_id, event_id, occurred_at, session_id, platform
    FROM ${ev}
    WHERE ${last7.replaceAll("\n", "\n    ")}
      AND ${personRowsSql("", "      ")}
    QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id ORDER BY CASE WHEN session_id IS NOT NULL THEN 0 ELSE 1 END, CASE WHEN platform = 'server' THEN 1 ELSE 0 END, received_at) = 1
  ) deduped
  WHERE session_id IS NULL
    AND platform <> 'server'
)
SELECT project_id, device_id, SUM(is_start) AS inferred_sessions
FROM marked
GROUP BY project_id, device_id
ORDER BY inferred_sessions DESC`,
        `WITH marked AS (
  SELECT project_id, device_id, event_id, occurred_at,
         CASE WHEN LAG(occurred_at) OVER (PARTITION BY project_id, device_id ORDER BY occurred_at, event_id) IS NULL
                OR occurred_at - LAG(occurred_at) OVER (PARTITION BY project_id, device_id ORDER BY occurred_at, event_id) > INTERVAL '30 minutes'
              THEN 1 ELSE 0 END AS is_start
  FROM (
    SELECT project_id, COALESCE(anonymous_id, distinct_id) AS device_id, event_id, occurred_at, session_id, platform
    FROM ${ev}
    WHERE ${last7.replaceAll("\n", "\n    ")}
      AND ${personRowsSql("", "      ")}
    QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id ORDER BY CASE WHEN session_id IS NOT NULL THEN 0 ELSE 1 END, CASE WHEN platform = 'server' THEN 1 ELSE 0 END, received_at) = 1
  ) deduped
  WHERE session_id IS NULL
    AND platform <> 'server'
)
SELECT project_id, device_id, event_id, occurred_at,
       SUM(is_start) OVER (PARTITION BY project_id, device_id ORDER BY occurred_at, event_id
                           ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS session_seq
FROM marked
ORDER BY project_id, device_id, occurred_at, event_id`,
      ],
    },
    {
      topic: "active_users",
      text:
        "An active user is a person who did something the project counts as use, so the list of qualifying " +
        "events belongs to the project: ask for it or propose one from list_events. Counting every row " +
        "overstates activity, because SDKs send events of their own (PostHog names its own with a leading " +
        "'$', for example '$feature_flag_called', and posthog-python set() stores a track row named '$set'; " +
        "lifecycle events such as 'Application Opened' have no prefix), and identify, group and alias rows " +
        "are bookkeeping. Server SDK events and webhooks carry platform = 'server' and can fire when a user " +
        "never opened the app: add platform <> 'server' for client-only activity (second example). Always " +
        "keep person kinds only (topic distinct_id), so neither group actors nor shared IDs count. The '$' prefix is a hint, not a rule: " +
        "an app may use it too. Count merged people (topic identity_merge), per project, over the whole range " +
        "at once (topic unique_counts).",
      sql: [
        `WITH ${firstEdge}
SELECT e.project_id, approx_distinct(COALESCE(fe.to_id, e.distinct_id)) AS active_persons
${merged("")}
WHERE ${e30("")}
  AND ${personRowsSql("e.", "  ")}
  AND e.event_kind IN ('track', 'screen', 'page')
  AND e.event_name IN ('Order Completed', 'Product Viewed', '$screen', '$pageview')
GROUP BY e.project_id`,
        `WITH ${firstEdge}
SELECT e.project_id, DATE_TRUNC('day', e.occurred_at) AS utc_day,
       approx_distinct(COALESCE(fe.to_id, e.distinct_id)) AS client_active_persons
${merged("")}
WHERE ${e30("")}
  AND ${personRowsSql("e.", "  ")}
  AND e.platform <> 'server'
  AND e.event_kind IN ('track', 'screen', 'page')
  AND e.event_name NOT IN ('$feature_flag_called', 'Application Opened')
GROUP BY 1, 2
ORDER BY 1, 2`,
      ],
    },
    {
      topic: "user_traits",
      text:
        "Hapsu is append-only (no mutable profile table), and each row's traits JSON contains only the keys " +
        "sent in that call. Never filter only on traits IS NOT NULL: a later login identify sending {name} " +
        "without plan hides an earlier plan. Instead, merge persons through first_edge, keep person kinds only " +
        "(topic distinct_id) and exclude group events (event_kind <> 'group', whose traits hold group " +
        "attributes), filter on the specific key being non-null with its typed getter (e.g. " +
        "json_get_str(e.traits, 'plan') IS NOT NULL), and keep the latest row per merged person with QUALIFY " +
        `ROW_NUMBER(). Look back over the full ${TTL_DAYS}-day retention window, not 30 days: a trait is often ` +
        "sent only once, and a shorter window loses it for everyone who has been quiet since. " +
        "Do not filter event_kind = 'identify': posthog-python set() stores a track row named " +
        "'$set' (with platform = 'server' and distinct_id_kind = 'unknown'), PostHog capture(..., $set=...) " +
        "writes traits on track rows, and RevenueCat puts subscriber_attributes in traits on track rows. " +
        "traits holds only overwrite-semantics updates ($set / Segment identify traits). PostHog and Mixpanel " +
        "$set_once operations stay in properties.$set_once (first-write-wins: read the earliest row where " +
        "json_get_str(e.properties, '$set_once', '<key>') IS NOT NULL, ORDER BY e.occurred_at ASC, " +
        "e.received_at ASC). PostHog and Mixpanel $unset operations stay in properties.$unset (a JSON array of " +
        "cleared key names) and write nothing to traits: if your app uses $unset, compare the key's latest " +
        "traits timestamp against the latest row whose properties.$unset clears that key.",
      sql: [
        `WITH ${firstEdge}
SELECT e.project_id,
       COALESCE(fe.to_id, e.distinct_id) AS person_id,
       e.occurred_at AS traits_updated_at,
       json_get_str(e.traits, 'plan') AS plan
${merged("")}
WHERE e.__ingest_ts >= now() - INTERVAL '${TTL_DAYS} days'
  AND ${personRowsSql("e.", "  ")}
  AND e.event_kind <> 'group'
  AND json_get_str(e.traits, 'plan') IS NOT NULL
QUALIFY ROW_NUMBER() OVER (
  PARTITION BY e.project_id, COALESCE(fe.to_id, e.distinct_id)
  ORDER BY e.occurred_at DESC, e.received_at DESC
) = 1
ORDER BY traits_updated_at DESC`,
      ],
    },
    {
      topic: "groups",
      text:
        "Account-level (company/group) analysis differs by protocol. PostHog SDKs attach active groups ($groups) " +
        "to every event, and Hapsu stores them in context.hapsu.groups as {group_type: group_key}: read " +
        "json_get_str(e.context, 'hapsu', 'groups', 'company') directly in one scan (first example). Segment's " +
        "group() call records membership on a source_protocol = 'segment', event_kind = 'group' row with " +
        "context.groupId, while subsequent track events do not repeat groupId: restrict memberships to " +
        "source_protocol = 'segment' so real-person PostHog $groupidentify rows (which only update group " +
        "attributes, never membership) are not misread as Segment membership (and add source_protocol = 'segment' " +
        "to actions if your project mixes protocols). Deduplicate memberships per (project_id, person_id, " +
        "company_id) with MIN(occurred_at) AS joined_at and join with a.occurred_at >= m.joined_at (second " +
        "example; widen the memberships window if users joined earlier). A user belonging to multiple accounts " +
        "contributes to each account they joined before the event; for single-company-per-user models, pick " +
        "only the latest membership at or before a.occurred_at instead. Keep person kinds only on " +
        "person scans so synthetic group actors (PostHog server $groupidentify and Mixpanel /groups rows) and shared IDs are " +
        "excluded from person counts. Group attributes live in traits on event_kind = 'group' rows keyed by " +
        "(project_id, json_get_str(context, 'groupId')) on Segment, plus json_get_str(context, 'hapsu', " +
        "'group_type') on PostHog and Mixpanel when multiple group types can share the same key.",
      sql: [
        `WITH ${firstEdge}
SELECT e.project_id,
       COALESCE(json_get_str(e.context, 'hapsu', 'groups', 'company'), '(none)') AS company_id,
       approx_distinct(e.event_id) AS events,
       approx_distinct(COALESCE(fe.to_id, e.distinct_id)) AS active_persons
${merged("")}
WHERE ${e30("")}
  AND ${personRowsSql("e.", "  ")}
  AND e.event_kind = 'track'
  AND e.event_name = 'Note Created'
GROUP BY 1, 2
ORDER BY events DESC`,
        `WITH ${firstEdge},
memberships AS (
  SELECT e.project_id,
         COALESCE(fe.to_id, e.distinct_id) AS person_id,
         json_get_str(e.context, 'groupId') AS company_id,
         MIN(e.occurred_at) AS joined_at
  ${merged("  ")}
  WHERE ${e30("  ")}
    AND e.source_protocol = 'segment'
    AND ${personRowsSql("e.", "    ")}
    AND e.event_kind = 'group'
    AND json_get_str(e.context, 'groupId') IS NOT NULL
  GROUP BY 1, 2, 3
),
actions AS (
  SELECT e.project_id,
         COALESCE(fe.to_id, e.distinct_id) AS person_id,
         e.event_id,
         MIN(e.occurred_at) AS occurred_at
  ${merged("  ")}
  WHERE ${e30("  ")}
    AND ${personRowsSql("e.", "    ")}
    AND e.event_kind = 'track'
    AND e.event_name = 'Note Created'
  GROUP BY 1, 2, 3
)
SELECT a.project_id,
       COALESCE(m.company_id, '(none)') AS company_id,
       COUNT(*) AS events,
       approx_distinct(a.person_id) AS active_persons
FROM actions a
LEFT JOIN memberships m
  ON m.project_id = a.project_id
 AND m.person_id = a.person_id
 AND a.occurred_at >= m.joined_at
GROUP BY 1, 2
ORDER BY events DESC`,
      ],
    },
    {
      topic: "attribution",
      text:
        "For first-touch attribution, browser SDKs read utm_* query parameters from the current URL into " +
        "context.campaign.*, so only a landing page carries them (usually while anonymous, before identify). " +
        "Merge persons with first_edge, keep each converting person's earliest conversion timestamp " +
        "(MIN(occurred_at) AS signup_at), restrict candidate web page views to external touches (non-empty " +
        "context.campaign.source, or non-empty referrer_host different from page_host), LEFT JOIN only touches " +
        "at or before conversion (t.touch_at <= s.signup_at), and pick each person's earliest matching external " +
        "touch with QUALIFY ROW_NUMBER(). Conversions with no preceding external touch (including signups " +
        "followed by a later campaign visit, or direct/self-referring visits only) remain in the output as " +
        "'(none)'. Keep person kinds only on both scans.",
      sql: [
        `WITH ${firstEdge},
signups AS (
  SELECT e.project_id,
         COALESCE(fe.to_id, e.distinct_id) AS person_id,
         MIN(e.occurred_at) AS signup_at
  ${merged("  ")}
  WHERE ${e30("  ")}
    AND ${personRowsSql("e.", "    ")}
    AND e.event_kind = 'track'
    AND e.event_name = 'Signed Up'
  GROUP BY 1, 2
),
external_touches AS (
  SELECT e.project_id,
         COALESCE(fe.to_id, e.distinct_id) AS person_id,
         e.occurred_at AS touch_at,
         e.received_at,
         e.event_id,
         CASE
           WHEN json_get_str(e.context, 'campaign', 'source') <> ''
           THEN json_get_str(e.context, 'campaign', 'source')
         END AS utm_source,
         CASE
           WHEN e.referrer_host IS NOT NULL
            AND e.referrer_host <> ''
            AND (e.page_host IS NULL OR e.referrer_host <> e.page_host)
           THEN e.referrer_host
         END AS external_referrer
  ${merged("  ")}
  WHERE ${e30("  ")}
    AND ${personRowsSql("e.", "    ")}
    AND e.event_kind = 'page'
    AND e.platform = 'web'
    AND (
      (json_get_str(e.context, 'campaign', 'source') IS NOT NULL
       AND json_get_str(e.context, 'campaign', 'source') <> '')
      OR (e.referrer_host IS NOT NULL
          AND e.referrer_host <> ''
          AND (e.page_host IS NULL OR e.referrer_host <> e.page_host))
    )
),
attributed AS (
  SELECT s.project_id,
         s.person_id,
         COALESCE(t.utm_source, t.external_referrer, '(none)') AS first_touch_source
  FROM signups s
  LEFT JOIN external_touches t
    ON t.project_id = s.project_id
   AND t.person_id = s.person_id
   AND t.touch_at <= s.signup_at
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY s.project_id, s.person_id
    ORDER BY t.touch_at ASC, t.received_at ASC, t.event_id ASC
  ) = 1
)
SELECT project_id,
       first_touch_source,
       COUNT(*) AS signed_up_persons
FROM attributed
GROUP BY 1, 2
ORDER BY signed_up_persons DESC`,
      ],
    },
    {
      topic: "backend_geo",
      text:
        "Server SDK events (platform = 'server', such as analytics-python or posthog-python) always have " +
        "country_code = NULL so the server's data center is never mistaken for the user's location (RevenueCat " +
        "webhooks are the exception: they fill country_code from the store account). Ordinary backend PostHog " +
        "events without $is_identified also carry distinct_id_kind = 'unknown' (while $identify gets 'user' " +
        "and synthetic $groupidentify gets 'group'). To break down backend events by buyer country, filter " +
        "e.platform = 'server' before deduplicating by (project_id, event_id) on merged persons (so client " +
        "events with the same business name are not counted as backend revenue) and LEFT JOIN to each person's " +
        "client events where platform <> 'server' AND country_code IS NOT NULL (ORDER BY occurred_at ASC for " +
        "first observed country, or DESC for most recent). Keep person kinds only on both scans.",
      sql: [
        `WITH ${firstEdge},
purchases AS (
  SELECT e.project_id,
         COALESCE(fe.to_id, e.distinct_id) AS person_id,
         e.event_id,
         json_get_float(e.properties, 'revenue') AS revenue
  ${merged("  ")}
  WHERE ${e30("  ")}
    AND ${personRowsSql("e.", "    ")}
    AND e.platform = 'server'
    AND e.event_kind = 'track'
    AND e.event_name = 'Subscription Started'
  QUALIFY ROW_NUMBER() OVER (PARTITION BY e.project_id, e.event_id ORDER BY e.received_at) = 1
),
person_country AS (
  SELECT e.project_id,
         COALESCE(fe.to_id, e.distinct_id) AS person_id,
         e.country_code,
         ROW_NUMBER() OVER (
           PARTITION BY e.project_id, COALESCE(fe.to_id, e.distinct_id)
           ORDER BY e.occurred_at, e.received_at
         ) AS rn
  ${merged("  ")}
  WHERE ${e30("  ")}
    AND ${personRowsSql("e.", "    ")}
    AND e.platform <> 'server'
    AND e.country_code IS NOT NULL
)
SELECT p.project_id,
       COALESCE(c.country_code, '(unknown)') AS country_code,
       COUNT(*) AS purchases,
       SUM(p.revenue) AS revenue
FROM purchases p
LEFT JOIN person_country c
  ON c.project_id = p.project_id
 AND c.person_id = p.person_id
 AND c.rn = 1
GROUP BY 1, 2
ORDER BY revenue DESC`,
      ],
    },
    {
      topic: "revenuecat",
      text:
        "RevenueCat webhook rows carry source_protocol = 'revenuecat' and can only be written with the " +
        "dedicated webhook token (never a public SDK write key). Always filter on source_protocol = " +
        "'revenuecat' for trusted revenue queries: a public write key can still send an event named " +
        "rc_initial_purchase_event through an SDK route. Event names follow the defaults of RevenueCat's " +
        "PostHog integration (raw type is always in properties.type): rc_initial_purchase_event, " +
        "rc_trial_started_event, rc_renewal_event, rc_trial_converted_event, rc_cancellation_event, " +
        "rc_trial_cancelled_event, rc_non_subscription_purchase_event, and rc_<type in lowercase>_event " +
        "for other types (rc_expiration_event, rc_billing_issue_event, rc_product_change_event, " +
        "rc_uncancellation_event, rc_subscription_paused_event, rc_transfer_event, ...); TEST events are " +
        "discarded and not stored. json_get_float(properties, 'price') is USD before store commission and " +
        "tax (0 for trials, negative for refunds on rc_cancellation_event with cancel_reason = " +
        "'CUSTOMER_SUPPORT', NULL when unknown); price_in_purchased_currency and currency hold the local " +
        "charge, and commission_percentage / tax_percentage are estimates. Always reduce to one row per " +
        "(project_id, event_id) before summing price (topic at_least_once). Filter sandbox rows with " +
        "json_get_str(properties, 'environment') = 'PRODUCTION' unless inspecting sandbox purchases. " +
        "distinct_id is subscriber_attributes.$posthogUserId when set, usable and not a shared ID " +
        "(distinct_id_kind = 'unknown'), else app_user_id (or transferred_to[0] / redeemed_by[0]; " +
        "distinct_id_kind is 'shared' for a shared ID, 'anonymous' if it starts with '$RCAnonymousID:', " +
        "else 'user'). Regardless of which value became distinct_id, the RevenueCat ID is always stored " +
        "in anonymous_id (when '$RCAnonymousID:') or user_id (otherwise), except a shared ID; no identity_edges are emitted for RevenueCat in v0. traits holds flattened " +
        "subscriber_attributes ({name: value}) without $ip (context.ip only when IP collection is on) or " +
        "push tokens ($apnsTokens, $fcmTokens); country_code is the store account's country.",
      sql: [
        `WITH rc_events AS (
  SELECT project_id, event_id, event_name, occurred_at, properties
  FROM ${ev}
  WHERE ${last30.replaceAll("\n", "\n  ")}
    AND source_protocol = 'revenuecat'
    AND json_get_str(properties, 'environment') = 'PRODUCTION'
  QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id ORDER BY received_at) = 1
)
SELECT project_id,
       COUNT(*) AS events,
       SUM(CASE WHEN json_get_float(properties, 'price') > 0 THEN json_get_float(properties, 'price') ELSE 0 END) AS gross_usd,
       SUM(CASE WHEN json_get_float(properties, 'price') < 0 THEN json_get_float(properties, 'price') ELSE 0 END) AS refunds_usd,
       SUM(COALESCE(json_get_float(properties, 'price'), 0)) AS net_usd
FROM rc_events
GROUP BY project_id`,
        `SELECT project_id,
       event_name,
       store,
       COUNT(*) AS events,
       SUM(COALESCE(price_usd, 0)) AS net_usd
FROM (
  SELECT project_id,
         event_id,
         MAX(event_name) AS event_name,
         MAX(json_get_str(properties, 'store')) AS store,
         MAX(json_get_float(properties, 'price')) AS price_usd
  FROM ${ev}
  WHERE ${last30.replaceAll("\n", "\n  ")}
    AND source_protocol = 'revenuecat'
    AND json_get_str(properties, 'environment') = 'PRODUCTION'
  GROUP BY project_id, event_id
) per_event
GROUP BY project_id, event_name, store
ORDER BY net_usd DESC`,
      ],
    },
    {
      topic: "mixpanel",
      text:
        "Mixpanel rows carry source_protocol = 'mixpanel' across three endpoints stored in the same events table: " +
        "/track maps $identify -> event_kind = 'identify' ('$identify'), $create_alias -> 'alias' ('$create_alias', " +
        "recorded as an alias edge and excluded from standard merge), $mp_web_page_view -> 'page' ('$pageview', " +
        "title in context.page.title, view_name NULL, $direct referrer -> NULL), mobile $mp_page_view -> 'screen' " +
        "('$screen', view_name from current_page_title), and all other events (including SDK-generated $ae_* and " +
        "$merge events) -> 'track' with the raw event name. /engage (user profile updates) becomes append-only " +
        "event_kind = 'identify' ('$identify') rows with platform = 'unknown', sdk_name NULL, and anonymous_id NULL " +
        "(never emits an identity edge; device ID moves to context.device.id). /groups (group profile updates) " +
        "becomes append-only event_kind = 'group' ('$groupidentify') rows with platform = 'unknown', sdk_name NULL, " +
        "context.hapsu.group_type = $group_key, context.groupId = $group_id, and a synthetic actor distinct_id = " +
        "'$group:[\"<group_key>\",\"<group_id>\"]' with distinct_id_kind = 'group'. Always keep person kinds only " +
        "on user queries (topic distinct_id) so synthetic group actors never count as people or collide with " +
        "user accounts; group keys attached to /track events stay as ordinary keys in properties (not " +
        "context.hapsu.groups). Anonymous client events use distinct_id = '$device:<uuid>' (distinct_id_kind = " +
        "'anonymous'); post-identify events carry the account ID (distinct_id_kind = 'user' when matching $user_id " +
        "or on /track $identify, else 'unknown' on server calls with only distinct_id) and merge via first_edge (topic " +
        "identity_merge). On /engage and /groups, overwrite $set moves into traits (on /engage, including " +
        "SDK-attached $os/$browser keys), while every other operation ($set_once, $add, $append, $union, $remove, " +
        "$unset, $delete) stays in properties under its operation name; $delete is recorded only and does not erase " +
        "data. Mixpanel has no wire sent_at, so sent_at is always NULL and client clock skew is never corrected " +
        "(valid timestamps get time_basis = 'client', out-of-range timestamps clamp to received_at as reset_past or " +
        "reset_future, and missing timestamps get 'received'); session_id is always NULL. Web and Python /track " +
        "send $insert_id (used as event_id), while React Native /track and timed Python/RN /engage and /groups get " +
        "deterministic h1: hashes so unchanged resends (including web sendBeacon page-hide resends and RN JS-mode " +
        "retries) collapse under standard (project_id, event_id) deduplication. Web /engage and /groups omit both " +
        "$insert_id and $time, so each delivery gets time_basis = 'received' (occurred_at = received_at) and a " +
        "fresh random r1: event_id: retried web profile or group updates produce distinct r1: rows rather than " +
        "deduplicating by event_id. Read attributes with QUALIFY ROW_NUMBER() rather than counting /engage or " +
        "/groups rows, and note that selecting the latest received matching $set value is still sensitive to " +
        "delayed untimed web retries (a late retry of an older update gets a later received_at and sorts ahead " +
        "of a newer update). Imported /engage profile snapshots are $identify rows at one snapshot day's " +
        `${INGEST_TS} 00:00 UTC; a repeat import onto the same snapshot day stores no event_id twice there, but ` +
        "an unchanged profile keeps its event_id on a later snapshot day, and a profile changed in Mixpanel " +
        "between imports gets a new event_id, so several versions can be stored: read them with QUALIFY " +
        "ROW_NUMBER() like any other traits, never by counting rows.",
      sql: [
        `WITH ${firstEdge}
SELECT e.project_id,
       e.event_kind,
       e.event_name,
       approx_distinct(e.event_id) AS events,
       approx_distinct(COALESCE(fe.to_id, e.distinct_id)) AS persons
${merged("")}
WHERE ${e30("")}
  AND e.source_protocol = 'mixpanel'
  AND ${personRowsSql("e.", "  ")}
  AND e.event_kind IN ('track', 'screen', 'page')
GROUP BY 1, 2, 3
ORDER BY events DESC`,
        `SELECT project_id,
       json_get_str(context, 'hapsu', 'group_type') AS group_type,
       json_get_str(context, 'groupId') AS group_id,
       occurred_at AS updated_at,
       json_get_str(traits, 'plan') AS plan
FROM ${ev}
WHERE ${last30}
  AND source_protocol = 'mixpanel'
  AND event_kind = 'group'
  AND json_get_str(traits, 'plan') IS NOT NULL
QUALIFY ROW_NUMBER() OVER (
  PARTITION BY project_id,
               json_get_str(context, 'hapsu', 'group_type'),
               json_get_str(context, 'groupId')
  ORDER BY occurred_at DESC, received_at DESC
) = 1
ORDER BY updated_at DESC`,
        `WITH ${firstEdge}
SELECT e.project_id,
       COALESCE(fe.to_id, e.distinct_id) AS person_id,
       e.occurred_at AS first_set_at,
       json_get_str(e.properties, '$set_once', 'first_seen') AS first_seen
${merged("")}
WHERE ${e30("")}
  AND e.source_protocol = 'mixpanel'
  AND ${personRowsSql("e.", "  ")}
  AND e.event_kind = 'identify'
  AND json_get_str(e.properties, '$set_once', 'first_seen') IS NOT NULL
QUALIFY ROW_NUMBER() OVER (
  PARTITION BY e.project_id, COALESCE(fe.to_id, e.distinct_id)
  ORDER BY e.occurred_at ASC, e.received_at ASC
) = 1
ORDER BY first_set_at DESC`,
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
    "identity_edges) with length limits, personal-data class and an example each, the meaning of every enum " +
    "value, the documented context paths, and the rules for querying them correctly, each with copy-paste SQL: the required " +
    "__ingest_ts range, distinct_id as the only user key, at-least-once deduplication (counts vs sums), the " +
    "identity merge CTE, query cost (CTEs are rescanned per reference), the two-scan funnel, exact vs " +
    "approximate unique counts, the context dialect, the typed JSON getters, web pages and traffic sources, " +
    "sessions, active users (including client-only activity), user traits ($set/$set_once/$unset), account/group " +
    "analysis, first-touch attribution, backend event country joins, RevenueCat webhook revenue queries, and " +
    "Mixpanel protocol query guidance. Static and free; no input.",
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
        enum_values: { columns: ENUM_VALUE_COLUMNS, rows: enumValueRows(ctx.namespace) },
        context_paths: { columns: CONTEXT_PATH_COLUMNS, rows: contextPathRows() },
        pii_classes: PII_CLASSES,
        guide: schemaGuide(ctx.namespace),
      },
      query: null,
    });
  },
});
