// spec: 6.7.requirements
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMIT, type GuardErrorCode, guardSql, MAX_LIMIT } from "../../src/sql/guard.ts";

// Brief 6.3 invariant: occurred_at in [a, b) -> __ingest_ts >= a - 5 min AND < b + 30 d + 10 min.
const LOWER = "__ingest_ts >= TIMESTAMP '2026-11-01 00:00:00' - INTERVAL '5 minutes'";
const UPPER =
  "__ingest_ts < TIMESTAMP '2026-11-08 00:00:00' + INTERVAL '30 days' + INTERVAL '10 minutes'";
const RANGE = `${LOWER} AND ${UPPER}`;
const RECENT = "__ingest_ts >= now() - INTERVAL '7 days'";

describe("accepted queries", () => {
  const cases: [string, string][] = [
    [
      "canonical occurred_at window",
      `SELECT event_name, COUNT(DISTINCT event_id) AS n FROM hapsu.events
       WHERE project_id = 'p' AND ${RANGE}
         AND occurred_at >= TIMESTAMP '2026-11-01' AND occurred_at < TIMESTAMP '2026-11-08'
       GROUP BY event_name ORDER BY n DESC`,
    ],
    ["lower bound only, relative to now()", `SELECT COUNT(*) FROM hapsu.events WHERE ${RECENT}`],
    ["unqualified table name", `SELECT COUNT(*) FROM events WHERE ${RECENT}`],
    [
      "BETWEEN",
      "SELECT event_id FROM hapsu.events WHERE __ingest_ts BETWEEN TIMESTAMP '2026-11-01' AND TIMESTAMP '2026-11-02'",
    ],
    [
      "bound written on the left",
      "SELECT 1 FROM hapsu.events WHERE TIMESTAMP '2026-11-01' <= __ingest_ts",
    ],
    ["strict > bound", "SELECT 1 FROM hapsu.events WHERE __ingest_ts > '2026-11-01'"],
    [
      "CURRENT_TIMESTAMP",
      "SELECT 1 FROM hapsu.events WHERE __ingest_ts >= CURRENT_TIMESTAMP - INTERVAL '1' DAY",
    ],
    [
      "CAST bound",
      "SELECT 1 FROM hapsu.events WHERE __ingest_ts >= CAST('2026-11-01' AS TIMESTAMP)",
    ],
    [":: cast bound", "SELECT 1 FROM hapsu.events WHERE __ingest_ts >= '2026-11-01'::timestamp"],
    [
      "date_trunc bound",
      "SELECT 1 FROM hapsu.events WHERE __ingest_ts >= date_trunc('day', now()) - INTERVAL '1 day'",
    ],
    ["alias qualifier", `SELECT e.event_id FROM hapsu.events e WHERE e.${RECENT}`],
    ["AS alias qualifier", `SELECT e.event_id FROM hapsu.events AS e WHERE e.${RECENT}`],
    ["table-name qualifier", `SELECT 1 FROM hapsu.events WHERE events.${RECENT}`],
    ["fully qualified column", `SELECT 1 FROM hapsu.events WHERE hapsu.events.${RECENT}`],
    [
      "quoted identifiers",
      `SELECT "event_id" FROM "hapsu"."events" WHERE "__ingest_ts" >= now() - INTERVAL '1 day'`,
    ],
    [
      "keyword case and whitespace variants",
      "sElEcT\tevent_id\nFrOm   HAPSU.EVENTS\r\n  wHeRe __INGEST_TS>=NOW()-INTERVAL '1 day'",
    ],
    [
      "bound nested in parentheses",
      `SELECT 1 FROM hapsu.events WHERE (project_id = 'p' AND ((${RECENT})))`,
    ],
    [
      "bound ANDed with an OR group",
      `SELECT 1 FROM hapsu.events WHERE ${RECENT} AND (event_name = 'a' OR event_name = 'b')`,
    ],
    ["trailing semicolon", `SELECT 1 FROM hapsu.events WHERE ${RECENT};`],
    [
      "comment that mentions keywords",
      `-- DROP TABLE events; WHERE nothing\nSELECT 1 /* UNION */ FROM hapsu.events WHERE ${RECENT}`,
    ],
    [
      "identity_edges needs no bound",
      "SELECT from_id, to_id FROM hapsu.identity_edges WHERE project_id = 'p'",
    ],
    ["no FROM", "SELECT 1"],
    [
      "nested json path",
      `SELECT json_get_str(context, 'os', 'name') AS os, json_get_int(properties, 'amount') AS amt
       FROM hapsu.events WHERE ${RECENT} AND json_get_str(properties, '$feature_flag') = 'x'`,
    ],
    [
      "identity merge CTE (brief 6.3, Day 0 check 6)",
      `WITH first_edge AS (
         SELECT project_id, from_id, to_id FROM (
           SELECT project_id, from_id, to_id,
                  ROW_NUMBER() OVER (PARTITION BY project_id, from_id ORDER BY received_at, to_id) AS rn
           FROM hapsu.identity_edges
           WHERE project_id = 'p' AND edge_type IN ('identify', 'observed')
             AND from_id NOT IN (SELECT to_id FROM hapsu.identity_edges WHERE project_id = 'p')
         ) t WHERE rn = 1
       )
       SELECT COALESCE(fe.to_id, e.distinct_id) AS person_id, COUNT(DISTINCT e.event_id) AS distinct_events
       FROM hapsu.events e
       LEFT JOIN first_edge fe ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
       WHERE e.project_id = 'p' AND e.${LOWER} AND e.${UPPER}
       GROUP BY 1 ORDER BY 1`,
    ],
    [
      "identity merge CTE with NOT EXISTS",
      `WITH first_edge AS (
         SELECT project_id, from_id, to_id FROM (
           SELECT project_id, from_id, to_id,
                  ROW_NUMBER() OVER (PARTITION BY project_id, from_id ORDER BY received_at, to_id) AS rn
           FROM hapsu.identity_edges e1
           WHERE e1.project_id = 'p' AND e1.edge_type IN ('identify', 'observed')
             AND NOT EXISTS (SELECT 1 FROM hapsu.identity_edges e2 WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id)
         ) t WHERE rn = 1
       )
       SELECT COALESCE(fe.to_id, e.distinct_id) AS person_id, COUNT(DISTINCT e.event_id) AS distinct_events
       FROM hapsu.events e LEFT JOIN first_edge fe ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
       WHERE e.project_id = 'p' AND e.${RECENT}
       GROUP BY 1`,
    ],
    [
      "QUALIFY revenue dedup (brief 6.3, Day 0 check 6)",
      `WITH canonical AS (
         SELECT event_id, properties FROM hapsu.events
         WHERE project_id = 'p' AND event_kind = 'track' AND event_name = 'Purchase' AND ${RANGE}
         QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id ORDER BY received_at) = 1
       )
       SELECT COUNT(*) AS purchases, SUM(json_get_int(properties, 'amount')) AS gross FROM canonical`,
    ],
    [
      "resolve_identity two-step timeline (brief 6.3)",
      `SELECT occurred_at, event_name FROM hapsu.events
       WHERE project_id = 'p' AND distinct_id IN ('a1', 'u1') AND ${RECENT} ORDER BY occurred_at DESC NULLS LAST`,
    ],
    ["approx_distinct", `SELECT approx_distinct(event_id) FROM hapsu.events WHERE ${RECENT}`],
    [
      "UNION with every branch bounded",
      `SELECT event_id FROM hapsu.events WHERE ${RECENT}
       UNION ALL SELECT event_id FROM hapsu.events WHERE ${LOWER}
       UNION SELECT event_id FROM hapsu.identity_edges`,
    ],
    [
      "parenthesized UNION branches",
      `(SELECT event_id FROM hapsu.events WHERE ${RECENT} LIMIT 5) UNION (SELECT event_id FROM hapsu.events WHERE ${RECENT})`,
    ],
    [
      "IN subquery bounded in both scopes",
      `SELECT * FROM hapsu.events WHERE ${RECENT} AND distinct_id IN (SELECT distinct_id FROM hapsu.events WHERE ${LOWER})`,
    ],
    [
      "correlated EXISTS bounded in both scopes",
      `SELECT * FROM hapsu.events e WHERE e.${RECENT}
       AND NOT EXISTS (SELECT 1 FROM hapsu.events e2 WHERE e2.event_id = e.event_id AND e2.${RECENT})`,
    ],
    [
      "derived table bounded inside",
      `SELECT t.n FROM (SELECT COUNT(*) AS n FROM hapsu.events WHERE ${RECENT}) t`,
    ],
    [
      "CTE chain",
      `WITH a AS (SELECT * FROM hapsu.events WHERE ${RECENT}), b AS (SELECT * FROM a) SELECT COUNT(*) FROM b`,
    ],
    [
      "self-join with both sides bounded",
      `SELECT 1 FROM hapsu.events a JOIN hapsu.events b ON a.event_id = b.event_id WHERE a.${RECENT} AND b.${RECENT}`,
    ],
    [
      "CASE, window frame, FILTER, IS NOT NULL elsewhere",
      `SELECT CASE WHEN platform = 'ios' THEN 1 ELSE 0 END AS ios,
              SUM(1) OVER (PARTITION BY distinct_id ORDER BY occurred_at ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running,
              COUNT(*) FILTER (WHERE session_id IS NOT NULL) OVER () AS with_session
       FROM hapsu.events WHERE ${RECENT} AND view_name LIKE 'Home%' AND country_code IS NOT NULL`,
    ],
    [
      "GROUP BY / HAVING",
      `SELECT platform, COUNT(*) c FROM hapsu.events WHERE ${RECENT} GROUP BY platform HAVING COUNT(*) > 10`,
    ],
    ["LEFT() string function", `SELECT LEFT(event_name, 3) FROM hapsu.events WHERE ${RECENT}`],
    // Known limit of static checking: syntactically a range, unbounded in practice. The EXPLAIN
    // scan-byte threshold (guarded.ts) is what stops this one.
    [
      "ancient literal bound (left to EXPLAIN)",
      "SELECT 1 FROM hapsu.events WHERE __ingest_ts >= '1970-01-01'",
    ],
  ];

  it.each(cases)("%s", (_name, sql) => {
    const result = guardSql(sql);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it.each(cases)("rewrite is idempotent: %s", (_name, sql) => {
    const once = guardSql(sql);
    const twice = guardSql(once.sql);
    expect(twice.ok).toBe(true);
    expect(twice.sql).toBe(once.sql);
  });
});

describe("rejected queries", () => {
  const cases: [string, string, GuardErrorCode][] = [
    // Read-only, single statement.
    ["INSERT", "INSERT INTO hapsu.events VALUES (1)", "syntax"],
    ["DELETE", "DELETE FROM hapsu.events", "syntax"],
    ["UPDATE", "UPDATE hapsu.events SET event_name = 'x'", "syntax"],
    ["DROP", "DROP TABLE hapsu.events", "syntax"],
    ["CREATE", "CREATE TABLE t AS SELECT 1", "syntax"],
    ["COPY", "COPY hapsu.events TO 's3://x'", "syntax"],
    ["EXPLAIN (would bypass billing guard semantics)", "EXPLAIN SELECT 1", "syntax"],
    ["SHOW", "SHOW TABLES", "syntax"],
    ["SET", "SET datafusion.execution.batch_size = 1", "syntax"],
    [
      "stacked statements",
      `SELECT 1 FROM hapsu.events WHERE ${RECENT}; DROP TABLE hapsu.events`,
      "syntax",
    ],
    ["two SELECTs", "SELECT 1; SELECT 2", "syntax"],
    ["SELECT INTO", `SELECT * INTO t FROM hapsu.events WHERE ${RECENT}`, "syntax"],
    ["empty input", "", "syntax"],
    ["whitespace only", "  \n\t ", "syntax"],
    ["comment only", "-- SELECT 1", "syntax"],
    ["WITH RECURSIVE", "WITH RECURSIVE r AS (SELECT 1) SELECT * FROM r", "syntax"],

    // Missing or unusable __ingest_ts range.
    ["no WHERE", "SELECT * FROM hapsu.events", "missing_ingest_ts_range"],
    [
      "received_at only",
      "SELECT * FROM hapsu.events WHERE received_at >= now() - INTERVAL '1 day'",
      "missing_ingest_ts_range",
    ],
    [
      "occurred_at only",
      "SELECT * FROM hapsu.events WHERE occurred_at >= now() - INTERVAL '1 day'",
      "missing_ingest_ts_range",
    ],
    [
      "upper bound only",
      "SELECT * FROM hapsu.events WHERE __ingest_ts < now()",
      "missing_ingest_ts_range",
    ],
    [
      "bound in a line comment",
      "SELECT * FROM hapsu.events WHERE project_id = 'p' -- AND __ingest_ts >= now()",
      "missing_ingest_ts_range",
    ],
    [
      "bound in a block comment",
      "SELECT * FROM hapsu.events WHERE project_id = 'p' /* AND __ingest_ts >= now() */",
      "missing_ingest_ts_range",
    ],
    [
      "bound in a string literal",
      "SELECT * FROM hapsu.events WHERE project_id = 'x'' AND __ingest_ts >= now() --'",
      "missing_ingest_ts_range",
    ],
    [
      "bound text inside a quoted identifier",
      `SELECT "__ingest_ts >= now()" FROM hapsu.events`,
      "missing_ingest_ts_range",
    ],
    [
      "json key named __ingest_ts",
      "SELECT * FROM hapsu.events WHERE json_get_str(properties, '__ingest_ts') >= '2026-01-01'",
      "missing_ingest_ts_range",
    ],
    [
      "quoted identifier with other case",
      `SELECT * FROM hapsu.events WHERE "__INGEST_TS" >= now()`,
      "missing_ingest_ts_range",
    ],
    [
      "OR-ed with another filter",
      `SELECT * FROM hapsu.events WHERE ${RECENT} OR project_id = 'p'`,
      "missing_ingest_ts_range",
    ],
    [
      "OR-ed with TRUE",
      `SELECT * FROM hapsu.events WHERE TRUE OR ${RECENT}`,
      "missing_ingest_ts_range",
    ],
    [
      "OR of two bounds",
      `SELECT * FROM hapsu.events WHERE (${RECENT} OR ${LOWER})`,
      "missing_ingest_ts_range",
    ],
    [
      "IS NOT NULL",
      "SELECT * FROM hapsu.events WHERE __ingest_ts IS NOT NULL",
      "missing_ingest_ts_range",
    ],
    [
      "self comparison",
      "SELECT * FROM hapsu.events WHERE __ingest_ts = __ingest_ts",
      "missing_ingest_ts_range",
    ],
    [
      "self-referencing bound",
      "SELECT * FROM hapsu.events WHERE __ingest_ts >= __ingest_ts - INTERVAL '1 day'",
      "missing_ingest_ts_range",
    ],
    [
      "bound against another column",
      "SELECT * FROM hapsu.events WHERE __ingest_ts >= received_at",
      "missing_ingest_ts_range",
    ],
    [
      "negated upper bound",
      "SELECT * FROM hapsu.events WHERE NOT (__ingest_ts < now())",
      "missing_ingest_ts_range",
    ],
    [
      "NOT BETWEEN",
      "SELECT * FROM hapsu.events WHERE __ingest_ts NOT BETWEEN '2026-01-01' AND '2026-02-01'",
      "missing_ingest_ts_range",
    ],
    [
      "NOT before BETWEEN",
      "SELECT * FROM hapsu.events WHERE NOT __ingest_ts BETWEEN '2026-01-01' AND '2026-02-01'",
      "missing_ingest_ts_range",
    ],
    [
      "NULL bound",
      "SELECT * FROM hapsu.events WHERE __ingest_ts >= NULL",
      "missing_ingest_ts_range",
    ],
    [
      "non-allowlisted function bound",
      "SELECT * FROM hapsu.events WHERE __ingest_ts >= random_ts()",
      "missing_ingest_ts_range",
    ],
    [
      "subquery bound",
      `SELECT * FROM hapsu.events WHERE __ingest_ts >= (SELECT MIN(__ingest_ts) FROM hapsu.events WHERE ${RECENT})`,
      "missing_ingest_ts_range",
    ],
    [
      "expression on the column",
      "SELECT * FROM hapsu.events WHERE __ingest_ts + INTERVAL '0 days' >= now()",
      "missing_ingest_ts_range",
    ],
    [
      "cast of the column",
      "SELECT * FROM hapsu.events WHERE CAST(__ingest_ts AS DATE) >= DATE '2026-11-01'",
      "missing_ingest_ts_range",
    ],
    [
      "function of the column",
      "SELECT * FROM hapsu.events WHERE date_trunc('day', __ingest_ts) >= DATE '2026-11-01'",
      "missing_ingest_ts_range",
    ],
    ["unquoted Events folds to events", "SELECT * FROM hapsu.Events", "missing_ingest_ts_range"],
    [
      "bound only in JOIN ON",
      `SELECT 1 FROM hapsu.identity_edges ie JOIN hapsu.events e ON e.distinct_id = ie.from_id AND e.${RECENT}`,
      "missing_ingest_ts_range",
    ],

    // Predicate in the wrong scope.
    [
      "bound in a different CTE than the scan",
      `WITH recent AS (SELECT distinct_id FROM hapsu.events WHERE ${RECENT})
       SELECT * FROM hapsu.events e JOIN recent r ON r.distinct_id = e.distinct_id`,
      "missing_ingest_ts_range",
    ],
    [
      "bound only in the outer query over a CTE",
      `WITH x AS (SELECT * FROM hapsu.events) SELECT * FROM x WHERE ${RECENT}`,
      "missing_ingest_ts_range",
    ],
    [
      "bound only outside a derived table",
      `SELECT * FROM (SELECT * FROM hapsu.events) t WHERE t.${RECENT}`,
      "missing_ingest_ts_range",
    ],
    [
      "bound only in an IN subquery",
      `SELECT * FROM hapsu.events WHERE event_id IN (SELECT event_id FROM hapsu.events WHERE ${RECENT})`,
      "missing_ingest_ts_range",
    ],
    [
      "inner scan bounded through the outer alias",
      `SELECT * FROM hapsu.events e WHERE e.${RECENT}
       AND EXISTS (SELECT 1 FROM hapsu.events e2 WHERE e2.event_id = e.event_id AND e.${RECENT})`,
      "missing_ingest_ts_range",
    ],
    [
      "unbounded scalar subquery in SELECT",
      `SELECT (SELECT COUNT(*) FROM hapsu.events) FROM hapsu.events WHERE ${RECENT}`,
      "missing_ingest_ts_range",
    ],
    [
      "unbounded subquery in ORDER BY",
      `SELECT 1 FROM hapsu.events WHERE ${RECENT} ORDER BY (SELECT MAX(event_id) FROM hapsu.events)`,
      "missing_ingest_ts_range",
    ],
    [
      "UNION with one branch unbounded",
      `SELECT event_id FROM hapsu.events WHERE ${RECENT} UNION SELECT event_id FROM hapsu.events`,
      "missing_ingest_ts_range",
    ],
    [
      "UNION ALL with the third branch unbounded",
      `SELECT 1 FROM hapsu.events WHERE ${RECENT} UNION ALL SELECT 1 FROM hapsu.identity_edges UNION ALL SELECT 1 FROM hapsu.events`,
      "missing_ingest_ts_range",
    ],
    [
      "self-join with one side bounded",
      `SELECT 1 FROM hapsu.events a JOIN hapsu.events b ON a.event_id = b.event_id WHERE a.${RECENT}`,
      "missing_ingest_ts_range",
    ],
    [
      "comma join with one side bounded",
      `SELECT 1 FROM hapsu.events a, hapsu.events b WHERE a.${RECENT}`,
      "missing_ingest_ts_range",
    ],
    [
      "unqualified bound with two tables in FROM",
      `SELECT 1 FROM hapsu.events e JOIN hapsu.identity_edges ie ON ie.from_id = e.distinct_id WHERE ${RECENT}`,
      "missing_ingest_ts_range",
    ],
    [
      "bound on the wrong alias",
      `SELECT 1 FROM hapsu.events e JOIN hapsu.identity_edges ie ON ie.from_id = e.distinct_id WHERE ie.${RECENT}`,
      "missing_ingest_ts_range",
    ],
    [
      "table name qualifier after aliasing",
      `SELECT 1 FROM hapsu.events e WHERE events.${RECENT}`,
      "missing_ingest_ts_range",
    ],

    // Shadowing and unknown tables.
    [
      "CTE named events",
      `WITH events AS (SELECT now() AS __ingest_ts) SELECT * FROM events WHERE ${RECENT}`,
      "shadowed_table",
    ],
    [
      "quoted CTE named EVENTS",
      `WITH "EVENTS" AS (SELECT 1) SELECT * FROM "EVENTS"`,
      "shadowed_table",
    ],
    [
      "CTE named identity_edges",
      "WITH identity_edges AS (SELECT 1) SELECT * FROM identity_edges",
      "shadowed_table",
    ],
    [
      "alias shadowing a table in the same FROM",
      `SELECT 1 FROM hapsu.identity_edges AS events, hapsu.events WHERE events.${RECENT}`,
      "duplicate_name",
    ],
    [
      "same table twice without aliases",
      `SELECT 1 FROM hapsu.events, other.events WHERE ${RECENT}`,
      "duplicate_name",
    ],
    ["duplicate CTE", "WITH a AS (SELECT 1), a AS (SELECT 2) SELECT * FROM a", "duplicate_name"],
    ["unknown table", "SELECT * FROM hapsu.secrets", "unknown_table"],
    ["information_schema", "SELECT * FROM information_schema.tables", "unknown_table"],
    ["quoted mixed-case table", `SELECT * FROM hapsu."Events"`, "unknown_table"],
    [
      "qualified reference to a CTE name",
      `WITH r AS (SELECT 1) SELECT * FROM hapsu.r`,
      "unknown_table",
    ],
    [
      "CTE used before it is defined",
      "WITH a AS (SELECT * FROM b), b AS (SELECT 1) SELECT * FROM a",
      "unknown_table",
    ],
    ["table function", "SELECT * FROM read_parquet('s3://bucket/x.parquet')", "syntax"],
    ["UNNEST", "SELECT * FROM UNNEST([1, 2])", "syntax"],
    ["VALUES", "SELECT * FROM (VALUES (1)) v", "syntax"],

    // Lexical tricks that tokenizers disagree on: rejected outright.
    [
      "backslash in a string",
      `SELECT * FROM hapsu.events WHERE project_id = 'a\\' AND ${RECENT} --'`,
      "syntax",
    ],
    [
      "nested block comment",
      `SELECT 1 /* a /* b */ FROM hapsu.events WHERE ${RECENT} */`,
      "syntax",
    ],
    ["unterminated block comment", "SELECT 1 /* ", "syntax"],
    ["unterminated string", "SELECT 'abc", "syntax"],
    ["unterminated quoted identifier", 'SELECT "abc', "syntax"],
    ["dollar-quoted string", "SELECT $$x$$", "syntax"],
    ["backtick identifier", "SELECT `event_id` FROM hapsu.events", "syntax"],
    ["placeholder", "SELECT * FROM hapsu.events WHERE __ingest_ts >= ?", "syntax"],
    ["positional placeholder", "SELECT * FROM hapsu.events WHERE __ingest_ts >= $1", "syntax"],
    ["E'' escape string", `SELECT E'\\x' FROM hapsu.events WHERE ${RECENT}`, "syntax"],
    ["JSON arrow operator", `SELECT properties->>'a' FROM hapsu.events WHERE ${RECENT}`, "syntax"],
    ["non-ASCII identifier", `SELECT évent FROM hapsu.events WHERE ${RECENT}`, "syntax"],
    ["chained comparison", `SELECT 1 FROM hapsu.events WHERE ${RECENT} = TRUE`, "syntax"],
    ["array subscript", `SELECT properties['a'] FROM hapsu.events WHERE ${RECENT}`, "syntax"],

    // LIMIT / OFFSET.
    ["LIMIT expression", `SELECT 1 FROM hapsu.events WHERE ${RECENT} LIMIT 10 * 1000`, "syntax"],
    ["negative LIMIT", `SELECT 1 FROM hapsu.events WHERE ${RECENT} LIMIT -1`, "syntax"],
    ["LIMIT ALL", `SELECT 1 FROM hapsu.events WHERE ${RECENT} LIMIT ALL`, "syntax"],
    ["LIMIT subquery", `SELECT 1 FROM hapsu.events WHERE ${RECENT} LIMIT (SELECT 1)`, "syntax"],
    ["fractional LIMIT", `SELECT 1 FROM hapsu.events WHERE ${RECENT} LIMIT 1.5`, "invalid_limit"],
    [
      "OFFSET before LIMIT",
      `SELECT 1 FROM hapsu.events WHERE ${RECENT} OFFSET 5 LIMIT 10`,
      "syntax",
    ],
  ];

  it.each(cases)("%s", (_name, sql, code) => {
    const result = guardSql(sql);
    expect(result.ok).toBe(false);
    expect(result.limit).toBeNull();
    expect(result.sql).toBe(sql);
    expect(result.errors.map((e) => e.code)).toContain(code);
  });

  it("teaches the pruning invariant when the range is missing", () => {
    const result = guardSql(
      "SELECT * FROM hapsu.events WHERE received_at >= now() - INTERVAL '1 day'",
    );
    const message = result.errors[0]?.message ?? "";
    expect(message).toContain("__ingest_ts >= a - INTERVAL '5 minutes'");
    expect(message).toContain("__ingest_ts < b + INTERVAL '30 days' + INTERVAL '10 minutes'");
    expect(message).toContain("received_at");
  });

  it("hints at qualification when the bound is unqualified among several tables", () => {
    const result = guardSql(
      `SELECT 1 FROM hapsu.events e JOIN hapsu.identity_edges ie ON ie.from_id = e.distinct_id WHERE ${RECENT}`,
    );
    expect(result.errors[0]?.message).toContain("e.__ingest_ts");
  });

  it("reports every unbounded scan, naming where it is", () => {
    const result = guardSql(
      "WITH a AS (SELECT * FROM hapsu.events) SELECT * FROM a UNION SELECT * FROM hapsu.events x",
    );
    const messages = result.errors.map((e) => e.message).join("\n");
    expect(messages).toContain("CTE a");
    expect(messages).toContain("hapsu.events AS x");
  });
});

describe("identity column warning", () => {
  const warns = (sql: string) =>
    guardSql(sql).warnings.some((w) => w.code === "identity_column_without_distinct_id");

  it.each([
    ["user_id in WHERE", `SELECT 1 FROM hapsu.events WHERE ${RECENT} AND user_id = 'u1'`],
    [
      "anonymous_id in WHERE",
      `SELECT 1 FROM hapsu.events WHERE ${RECENT} AND anonymous_id IN ('a')`,
    ],
    ["qualified user_id", `SELECT 1 FROM hapsu.events e WHERE e.${RECENT} AND e.user_id = 'u1'`],
    [
      "anonymous_id in JOIN ON",
      `SELECT 1 FROM hapsu.events e JOIN hapsu.identity_edges ie ON ie.from_id = e.anonymous_id WHERE e.${RECENT}`,
    ],
    [
      "user_id in a subquery's WHERE",
      `SELECT 1 FROM hapsu.events WHERE ${RECENT} AND distinct_id IN (SELECT to_id FROM hapsu.identity_edges WHERE to_id IN (SELECT user_id FROM hapsu.events WHERE ${RECENT} AND user_id IS NOT NULL))`,
    ],
  ])("warns: %s", (_name, sql) => {
    expect(guardSql(sql).ok).toBe(true);
    expect(warns(sql)).toBe(true);
  });

  it.each([
    [
      "user_id alongside distinct_id",
      `SELECT 1 FROM hapsu.events WHERE ${RECENT} AND (distinct_id = 'u1' OR user_id = 'u1')`,
    ],
    ["user_id only in the select list", `SELECT user_id FROM hapsu.events WHERE ${RECENT}`],
    [
      "user_id only in a string",
      `SELECT 1 FROM hapsu.events WHERE ${RECENT} AND event_name = 'user_id'`,
    ],
    ["no identity columns", `SELECT 1 FROM hapsu.events WHERE ${RECENT} AND distinct_id = 'u1'`],
  ])("does not warn: %s", (_name, sql) => {
    expect(guardSql(sql).ok).toBe(true);
    expect(warns(sql)).toBe(false);
  });

  it("warns once even when several scopes trigger it", () => {
    const sql = `SELECT 1 FROM hapsu.events WHERE ${RECENT} AND user_id = 'a' UNION SELECT 1 FROM hapsu.events WHERE ${RECENT} AND anonymous_id = 'b'`;
    expect(
      guardSql(sql).warnings.filter((w) => w.code === "identity_column_without_distinct_id"),
    ).toHaveLength(1);
  });
});

describe("person-kinds warning for distinct_id counts (#252)", () => {
  const warns = (sql: string) =>
    guardSql(sql).warnings.some((w) => w.code === "distinct_id_count_without_person_kinds");
  const PERSON = "distinct_id_kind IN ('user', 'anonymous', 'unknown')";

  it.each([
    ["no kind filter", `SELECT COUNT(DISTINCT distinct_id) FROM hapsu.events WHERE ${RECENT}`],
    [
      "the old <> 'group' filter keeps shared rows",
      `SELECT approx_distinct(distinct_id) FROM hapsu.events WHERE ${RECENT} AND distinct_id_kind <> 'group'`,
    ],
    [
      "a kind list that includes shared",
      `SELECT COUNT(DISTINCT distinct_id) FROM hapsu.events WHERE ${RECENT} AND distinct_id_kind IN ('user', 'shared')`,
    ],
    [
      "the kind filter OR-ed away",
      `SELECT COUNT(DISTINCT distinct_id) FROM hapsu.events WHERE ${RECENT} AND (${PERSON} OR event_name = 'x')`,
    ],
    [
      "qualified count over a merge",
      `SELECT approx_distinct(COALESCE(ie.to_id, e.distinct_id)) FROM hapsu.events e LEFT JOIN hapsu.identity_edges ie ON ie.from_id = e.distinct_id WHERE e.${RECENT}`,
    ],
    [
      "in HAVING",
      `SELECT event_name FROM hapsu.events WHERE ${RECENT} GROUP BY event_name HAVING COUNT(DISTINCT distinct_id) > 5`,
    ],
  ])("warns: %s", (_name, sql) => {
    expect(guardSql(sql).ok).toBe(true);
    expect(warns(sql)).toBe(true);
  });

  it.each([
    [
      "person kinds",
      `SELECT COUNT(DISTINCT distinct_id) FROM hapsu.events WHERE ${RECENT} AND ${PERSON}`,
    ],
    [
      "person kinds and the older-rows rule",
      `SELECT approx_distinct(distinct_id) FROM hapsu.events WHERE ${RECENT} AND ${PERSON} AND distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')`,
    ],
    [
      "one person kind",
      `SELECT COUNT(DISTINCT distinct_id) FROM hapsu.events WHERE ${RECENT} AND distinct_id_kind = 'user'`,
    ],
    [
      "qualified person kinds",
      `SELECT approx_distinct(e.distinct_id) FROM hapsu.events e WHERE e.${RECENT} AND e.${PERSON}`,
    ],
    [
      "counting events",
      `SELECT COUNT(*), approx_distinct(event_id) FROM hapsu.events WHERE ${RECENT}`,
    ],
    [
      "counting distinct_id over a CTE, not events",
      `WITH p AS (SELECT distinct_id FROM hapsu.events WHERE ${RECENT} AND ${PERSON}) SELECT COUNT(DISTINCT distinct_id) FROM p`,
    ],
    [
      "counting edges",
      `SELECT COUNT(DISTINCT from_id) FROM hapsu.identity_edges WHERE to_id = 'u1'`,
    ],
  ])("does not warn: %s", (_name, sql) => {
    expect(guardSql(sql).ok).toBe(true);
    expect(warns(sql)).toBe(false);
  });

  describe("older rows: person kinds alone are not the complete rule", () => {
    const legacy = (sql: string) =>
      guardSql(sql).warnings.some(
        (w) => w.code === "distinct_id_count_without_shared_id_exclusion",
      );
    const SHARED = "distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')";
    it.each([
      [
        "person kinds without the exclusion",
        `SELECT approx_distinct(distinct_id) FROM hapsu.events WHERE ${RECENT} AND ${PERSON}`,
      ],
      [
        "one person kind without the exclusion",
        `SELECT COUNT(DISTINCT distinct_id) FROM hapsu.events WHERE ${RECENT} AND distinct_id_kind = 'anonymous'`,
      ],
      [
        "an exclusion of only one shared ID",
        `SELECT COUNT(DISTINCT distinct_id) FROM hapsu.events WHERE ${RECENT} AND ${PERSON} AND distinct_id <> '$posthog_cookieless'`,
      ],
      [
        "the exclusion OR-ed away",
        `SELECT COUNT(DISTINCT distinct_id) FROM hapsu.events WHERE ${RECENT} AND ${PERSON} AND (${SHARED} OR event_name = 'x')`,
      ],
      [
        "an IN instead of NOT IN",
        `SELECT COUNT(DISTINCT distinct_id) FROM hapsu.events WHERE ${RECENT} AND ${PERSON} AND distinct_id IN ('$posthog_cookieless', '$mp_exempt')`,
      ],
    ])("warns: %s", (_name, sql) => {
      expect(guardSql(sql).ok).toBe(true);
      expect(legacy(sql)).toBe(true);
      expect(warns(sql)).toBe(false);
    });
    it.each([
      [
        "the complete rule",
        `SELECT approx_distinct(distinct_id) FROM hapsu.events WHERE ${RECENT} AND ${PERSON} AND ${SHARED}`,
      ],
      [
        "qualified complete rule",
        `SELECT approx_distinct(e.distinct_id) FROM hapsu.events e WHERE e.${RECENT} AND e.${PERSON} AND e.${SHARED}`,
      ],
      [
        "one <> per shared ID",
        `SELECT COUNT(DISTINCT distinct_id) FROM hapsu.events WHERE ${RECENT} AND ${PERSON} AND distinct_id <> '$posthog_cookieless' AND distinct_id != '$mp_exempt'`,
      ],
      ["counting events", `SELECT COUNT(*) FROM hapsu.events WHERE ${RECENT} AND ${PERSON}`],
    ])("does not warn: %s", (_name, sql) => {
      expect(legacy(sql)).toBe(false);
    });
    it("is not added on top of the person-kinds warning", () => {
      const sql = `SELECT COUNT(DISTINCT distinct_id) FROM hapsu.events WHERE ${RECENT}`;
      expect(warns(sql)).toBe(true);
      expect(legacy(sql)).toBe(false);
    });
    it("names the exclusion and why", () => {
      const w = guardSql(
        `SELECT COUNT(DISTINCT distinct_id) FROM hapsu.events WHERE ${RECENT} AND ${PERSON}`,
      ).warnings.find((x) => x.code === "distinct_id_count_without_shared_id_exclusion");
      expect(w?.message).toContain("NOT IN ('$posthog_cookieless', '$mp_exempt')");
      expect(w?.message).toContain("0.1.0-rc.2");
    });
  });

  it("names the rule and the older-rows exclusion", () => {
    const w = guardSql(
      `SELECT COUNT(DISTINCT distinct_id) FROM hapsu.events WHERE ${RECENT}`,
    ).warnings.find((x) => x.code === "distinct_id_count_without_person_kinds");
    expect(w?.message).toContain("distinct_id_kind IN ('user', 'anonymous', 'unknown')");
    expect(w?.message).toContain("NOT IN ('$posthog_cookieless', '$mp_exempt')");
  });
});

describe("LIMIT", () => {
  const base = `SELECT event_id FROM hapsu.events WHERE ${RECENT}`;

  it("adds the default LIMIT when absent", () => {
    const result = guardSql(base);
    expect(result.ok).toBe(true);
    expect(result.limit).toBe(DEFAULT_LIMIT);
    expect(result.sql).toBe(`${base}\nLIMIT ${DEFAULT_LIMIT}`);
    expect(result.warnings.map((w) => w.code)).toContain("limit_applied");
  });

  it("drops a trailing comment so the added LIMIT is not commented out", () => {
    const result = guardSql(`${base} -- newest first`);
    expect(result.sql).toBe(`${base}\nLIMIT ${DEFAULT_LIMIT}`);
  });

  it("drops a trailing semicolon", () => {
    expect(guardSql(`${base};`).sql).toBe(`${base}\nLIMIT ${DEFAULT_LIMIT}`);
  });

  it("keeps a LIMIT within the maximum", () => {
    const result = guardSql(`${base} LIMIT ${MAX_LIMIT}`);
    expect(result.sql).toBe(`${base} LIMIT ${MAX_LIMIT}`);
    expect(result.limit).toBe(MAX_LIMIT);
    expect(result.warnings).toEqual([]);
  });

  it("clamps a LIMIT above the maximum", () => {
    const result = guardSql(`${base} LIMIT 20000 OFFSET 10`);
    expect(result.ok).toBe(true);
    expect(result.sql).toBe(`${base} LIMIT ${MAX_LIMIT} OFFSET 10`);
    expect(result.limit).toBe(MAX_LIMIT);
    expect(result.warnings.map((w) => w.code)).toContain("limit_clamped");
  });

  it("keeps LIMIT with OFFSET", () => {
    expect(guardSql(`${base} ORDER BY event_id LIMIT 50 OFFSET 100`).sql).toBe(
      `${base} ORDER BY event_id LIMIT 50 OFFSET 100`,
    );
  });

  it("inserts the default LIMIT before a lone OFFSET", () => {
    expect(guardSql(`${base} OFFSET 100`).sql).toBe(`${base} LIMIT ${DEFAULT_LIMIT} OFFSET 100`);
  });

  it("limits the whole UNION, not one branch", () => {
    const sql = `${base} UNION ALL ${base}`;
    expect(guardSql(sql).sql).toBe(`${sql}\nLIMIT ${DEFAULT_LIMIT}`);
  });

  it("ignores a LIMIT inside a subquery", () => {
    const sql = `SELECT * FROM (${base} LIMIT 20000) t`;
    const result = guardSql(sql);
    expect(result.sql).toBe(`${sql}\nLIMIT ${DEFAULT_LIMIT}`);
    expect(result.limit).toBe(DEFAULT_LIMIT);
  });

  it("honours custom defaults", () => {
    const result = guardSql(base, { defaultLimit: 20, maxLimit: 100 });
    expect(result.sql).toBe(`${base}\nLIMIT 20`);
    expect(guardSql(`${base} LIMIT 500`, { maxLimit: 100 }).limit).toBe(100);
  });
});
