/**
 * Static SQL guard for agent-written queries (brief 6.4 "SQL 비용·정확성 가드레일").
 *
 * Rules:
 *  1. Read-only: exactly one SELECT or WITH ... SELECT statement.
 *  2. Every SELECT whose own FROM scans `events` must put a lower bound on that scan's
 *     `__ingest_ts` in its own WHERE clause, as a top-level AND conjunct, against a constant.
 *  3. `user_id` / `anonymous_id` in WHERE or JOIN ON without `distinct_id` adds a warning.
 *  4. Top-level LIMIT defaults to 500 and is clamped to 10,000.
 *  5. No scalar subquery (a SELECT used as a value) may read a table, directly or through a CTE.
 *     Basin SQL evaluates uncorrelated scalar subqueries while planning and folds the result
 *     into the plan as a literal, so EXPLAIN shows no scan for them (estimate 0 B) and has
 *     already done the work by the time it answers. PoC 1 measured this on the SELECT list
 *     (a funnel that scanned 142.5 GB estimated 0 B), and the M6 probes found the same in WHERE
 *     and HAVING; a correlated one was planned as a join and is refused too, for simplicity.
 *     IN (SELECT ...) and EXISTS (SELECT ...) do appear in the plan and stay allowed.
 *
 * The guard also counts the table scans the query implies once CTEs are inlined (Basin SQL
 * inlines a CTE at every reference, so a CTE read three times is scanned three times). The
 * EXPLAIN step in guarded.ts refuses a plan that accounts for fewer scans than that, so a scan
 * the estimate does not cover is treated as unknown rather than as free.
 *
 * The guard fails closed: a query outside the grammar in parser.ts, a table it does not know,
 * or a predicate shape it cannot prove is rejected. Where static checking stops: a syntactic
 * lower bound against any constant passes, even one that is unbounded in practice
 * (`__ingest_ts >= '1970-01-01'`). The bound's value is left to the EXPLAIN scan-byte
 * threshold in guarded.ts, which measures what the predicate actually prunes.
 */

import { SHARED_DISTINCT_IDS } from "@hapsu/core";
import { TABLES } from "@hapsu/schema";
import {
  type Expr,
  type FromItem,
  parseTokens,
  type Query,
  type Select,
  type SetExpr,
} from "./parser.ts";
import { SqlSyntaxError, type Token, tokenize } from "./tokenizer.ts";

type EventsColumn = (typeof TABLES.events.fields)[number]["name"];

const EVENTS_TABLE = TABLES.events.table;
const EDGES_TABLE = TABLES.identity_edges.table;
/** Partition column added by Pipelines: day(__ingest_ts). */
const INGEST_TS = TABLES.events.systemColumns[0].name;
const DISTINCT_ID: EventsColumn = "distinct_id";
const IDENTITY_COLUMNS: readonly EventsColumn[] = ["user_id", "anonymous_id"];

export const DEFAULT_LIMIT = 500;
export const MAX_LIMIT = 10_000;

/** Functions allowed inside an `__ingest_ts` bound. All are constant once now() is fixed. */
const BOUND_FUNCTIONS = new Set([
  "now",
  "current_timestamp",
  "current_date",
  "today",
  "date_trunc",
  "date_bin",
  "to_timestamp",
  "to_timestamp_seconds",
  "to_timestamp_millis",
  "to_timestamp_micros",
  "to_timestamp_nanos",
  "to_date",
  "make_date",
  "from_unixtime",
  "arrow_cast",
]);

export type GuardErrorCode =
  | "syntax"
  | "unknown_table"
  | "shadowed_table"
  | "duplicate_name"
  | "missing_ingest_ts_range"
  | "table_scalar_subquery"
  | "invalid_limit";

export type GuardWarningCode =
  | "distinct_id_count_without_person_kinds"
  | "distinct_id_count_without_shared_id_exclusion"
  | "identity_column_without_distinct_id"
  | "limit_applied"
  | "limit_clamped";

export interface GuardIssue<Code extends string = string> {
  readonly code: Code;
  readonly message: string;
}

export interface GuardResult {
  readonly ok: boolean;
  /** The SQL to run: the input with the LIMIT added or clamped. Equal to the input when !ok. */
  readonly sql: string;
  /** Effective row limit of the rewritten query, or null when rejected. */
  readonly limit: number | null;
  /**
   * Table scans (events or identity_edges) the query implies with every CTE inlined at each
   * reference, or null when rejected. A lower bound on the scan nodes a faithful plan contains.
   */
  readonly tableScans: number | null;
  readonly errors: readonly GuardIssue<GuardErrorCode>[];
  readonly warnings: readonly GuardIssue<GuardWarningCode>[];
}

export interface GuardOptions {
  readonly defaultLimit?: number;
  readonly maxLimit?: number;
}

export const INGEST_TS_RULE =
  `Every SELECT that reads ${EVENTS_TABLE} must bound ${INGEST_TS} in its own WHERE clause: ` +
  `a lower bound (>=, > or BETWEEN) against a constant, joined to the rest of the filter with AND. ` +
  `${INGEST_TS} is the partition key (day(${INGEST_TS})) and the only column that prunes manifests; ` +
  `received_at or occurred_at alone scan every manifest. For occurred_at in [a, b) use ` +
  `${INGEST_TS} >= a - INTERVAL '5 minutes' AND ${INGEST_TS} < b + INTERVAL '30 days' + INTERVAL '10 minutes'.`;

export function guardSql(sql: string, options: GuardOptions = {}): GuardResult {
  const defaultLimit = options.defaultLimit ?? DEFAULT_LIMIT;
  const maxLimit = options.maxLimit ?? MAX_LIMIT;

  let tokens: Token[];
  let query: Query;
  try {
    tokens = tokenize(sql);
    query = parseTokens(tokens);
  } catch (err) {
    if (err instanceof SqlSyntaxError) {
      return reject(sql, [
        {
          code: "syntax",
          message:
            `The guard could not accept this query: ${err.message}. ` +
            "Only a single read-only SELECT (optionally WITH ... SELECT) in the supported subset is allowed.",
        },
      ]);
    }
    throw err;
  }

  const analyzer = new Analyzer();
  const tableScans = analyzer.query(query, new Map(), "the main query");
  if (analyzer.errors.length > 0) return reject(sql, analyzer.errors);

  const warnings: GuardIssue<GuardWarningCode>[] = [...analyzer.warnings];

  // LIMIT rewrite. Everything after the last real token (a trailing ";" or comment) is dropped,
  // so an appended LIMIT can never land inside a line comment.
  const lastToken = [...tokens]
    .reverse()
    .find((t) => t.kind !== "eof" && !(t.kind === "op" && t.value === ";"));
  const end = lastToken ? lastToken.end : sql.length;
  let rewritten: string;
  let limit: number;

  if (query.limit) {
    const tok = query.limit;
    if (!/^\d+$/.test(tok.value)) {
      return reject(sql, [
        { code: "invalid_limit", message: "LIMIT must be a non-negative integer literal." },
      ]);
    }
    const requested = Number(tok.value);
    if (requested > maxLimit) {
      limit = maxLimit;
      rewritten = sql.slice(0, tok.start) + String(maxLimit) + sql.slice(tok.end, end);
      warnings.push({
        code: "limit_clamped",
        message: `LIMIT ${tok.value} exceeds the maximum of ${maxLimit}; it was lowered to ${maxLimit}. Use OFFSET to page.`,
      });
    } else {
      limit = requested;
      rewritten = sql.slice(0, end);
    }
  } else {
    limit = defaultLimit;
    // LIMIT must precede OFFSET.
    const insertAt = query.offset ? query.offset.keyword.start : end;
    rewritten = query.offset
      ? `${sql.slice(0, insertAt)}LIMIT ${defaultLimit} ${sql.slice(insertAt, end)}`
      : `${sql.slice(0, end)}\nLIMIT ${defaultLimit}`;
    warnings.push({
      code: "limit_applied",
      message: `No LIMIT given; LIMIT ${defaultLimit} was added (maximum ${maxLimit}).`,
    });
  }
  if (query.offset && !/^\d+$/.test(query.offset.value.value)) {
    return reject(sql, [
      { code: "invalid_limit", message: "OFFSET must be a non-negative integer literal." },
    ]);
  }

  return { ok: true, sql: rewritten, limit, tableScans, errors: [], warnings };
}

function reject(sql: string, errors: readonly GuardIssue<GuardErrorCode>[]): GuardResult {
  return { ok: false, sql, limit: null, tableScans: null, errors, warnings: [] };
}

// --- analysis --------------------------------------------------------------------------------

interface Source {
  readonly kind: "events" | "edges" | "cte" | "derived";
  /** Name the scope knows this source by: the alias, else the table's last name part. */
  readonly key: string | undefined;
  /** Qualifiers that resolve to this source (["e"], or ["hapsu","events"] and ["events"]). */
  readonly qualifiers: readonly (readonly string[])[];
  readonly label: string;
  /** Table scans reading this source costs (1 for a table, the inlined count for a CTE). */
  readonly scans: number;
}

export const SCALAR_SUBQUERY_RULE =
  "A scalar subquery (a SELECT used as a value, as in SELECT (SELECT COUNT(*) FROM s1)) may not read " +
  `${EVENTS_TABLE} or ${EDGES_TABLE}, directly or through a CTE: Basin SQL runs it while planning, so EXPLAIN ` +
  "reports 0 bytes for it and the cost check cannot see it. Compute the value in FROM instead and cross-join " +
  "the one-row results: SELECT c1.n AS step1, c2.n AS step2 FROM (SELECT COUNT(*) AS n FROM s1) c1 " +
  "CROSS JOIN (SELECT COUNT(*) AS n FROM s2) c2. For a per-row lookup use a JOIN.";

class Analyzer {
  readonly errors: GuardIssue<GuardErrorCode>[] = [];
  readonly warnings: GuardIssue<GuardWarningCode>[] = [];

  private error(code: GuardErrorCode, message: string): void {
    if (!this.errors.some((e) => e.code === code && e.message === message))
      this.errors.push({ code, message });
  }

  private warn(code: GuardWarningCode, message: string): void {
    if (!this.warnings.some((w) => w.code === code)) this.warnings.push({ code, message });
  }

  /** Analyzes a query and returns the table scans it implies with CTEs inlined. */
  query(query: Query, outerCtes: ReadonlyMap<string, number>, where: string): number {
    const ctes = new Map(outerCtes);
    const local = new Set<string>();
    for (const cte of query.ctes) {
      const lower = cte.name.toLowerCase();
      if (lower === EVENTS_TABLE || lower === EDGES_TABLE) {
        this.error(
          "shadowed_table",
          `A CTE may not be named "${cte.name}": it would shadow the ${lower} table. Rename the CTE.`,
        );
        continue;
      }
      if (local.has(cte.name)) {
        this.error("duplicate_name", `CTE "${cte.name}" is defined twice.`);
        continue;
      }
      // Non-recursive: a CTE sees only the CTEs defined before it. Its scans count once per
      // reference, not here.
      ctes.set(cte.name, this.query(cte.query, ctes, `CTE ${cte.name}`));
      local.add(cte.name);
    }
    let scans = this.setExpr(query.body, ctes, where);
    for (const e of query.orderBy) scans += this.subqueries(e, ctes, where);
    return scans;
  }

  private setExpr(body: SetExpr, ctes: ReadonlyMap<string, number>, where: string): number {
    switch (body.kind) {
      case "select":
        return this.select(body, ctes, where);
      case "setop":
        return this.setExpr(body.left, ctes, where) + this.setExpr(body.right, ctes, where);
      case "nested":
        return this.query(body.query, ctes, where);
    }
  }

  private select(select: Select, ctes: ReadonlyMap<string, number>, where: string): number {
    const sources: Source[] = [];
    const joinConditions: Expr[] = [];
    for (const item of select.from) this.collectSources(item, ctes, where, sources, joinConditions);

    const keys = new Map<string, number>();
    for (const s of sources) {
      if (s.key === undefined) continue;
      const k = s.key.toLowerCase();
      keys.set(k, (keys.get(k) ?? 0) + 1);
    }
    for (const [k, count] of keys) {
      if (count > 1) {
        this.error(
          "duplicate_name",
          `"${k}" names more than one table in the same FROM clause (${where}); give each table a distinct alias.`,
        );
      }
    }

    const conjuncts = select.where ? flattenAnd(select.where) : [];
    for (const s of sources) {
      if (s.kind !== "events") continue;
      const bounded = conjuncts.some((c) => isLowerBound(c, s, sources));
      if (!bounded) {
        const unqualifiedHint =
          sources.length > 1
            ? ` With more than one table in FROM, qualify it (${qualifierHint(s)}.${INGEST_TS}).`
            : "";
        this.error(
          "missing_ingest_ts_range",
          `${s.label} in ${where} has no usable ${INGEST_TS} range. ${INGEST_TS_RULE} ` +
            "OR-ed, negated, IS NOT NULL or self-referencing conditions do not count, and a bound in another " +
            `CTE, subquery or outer query does not count for this scan.${unqualifiedHint}`,
        );
      }
    }

    // Rule 3: identity columns in this SELECT's own filters (subqueries are checked on their own).
    const filterColumns = [...(select.where ? [select.where] : []), ...joinConditions].flatMap(
      (e) => columnNames(e),
    );
    if (
      filterColumns.some((c) => IDENTITY_COLUMNS.includes(c as EventsColumn)) &&
      !filterColumns.includes(DISTINCT_ID)
    ) {
      this.warn(
        "identity_column_without_distinct_id",
        `${IDENTITY_COLUMNS.join(" / ")} is used in WHERE or JOIN without ${DISTINCT_ID}. ` +
          `These columns are filled only when the payload states them, so PostHog rows may be missed. ` +
          `Filter, join and aggregate on ${DISTINCT_ID}; resolve linked IDs through ${EDGES_TABLE} first.`,
      );
    }

    // Rule 4 (#252): counting distinct_id over events must apply the complete person-row rule:
    // person kinds only AND distinct_id not a shared ID. The second half is the query-time rule
    // for rows stored before the `shared` kind (`$posthog_cookieless` under 'anonymous').
    const filters = [...conjuncts, ...joinConditions.flatMap(flattenAnd)];
    const countsPeople =
      sources.some((s) => s.kind === "events") &&
      [...select.items, ...(select.having ? [select.having] : [])].some(countsDistinctId);
    const hasPersonKinds = filters.some(keepsPersonKinds);
    if (countsPeople && hasPersonKinds && !excludesSharedIds(filters)) {
      this.warn(
        "distinct_id_count_without_shared_id_exclusion",
        `${DISTINCT_ID} is counted with person kinds but without ` +
          `${DISTINCT_ID} NOT IN ('$posthog_cookieless', '$mp_exempt'). Rows stored by 0.1.0-rc.2 or ` +
          `earlier keep $posthog_cookieless under ${DISTINCT_ID_KIND} = 'anonymous', so every cookieless ` +
          `visitor of those rows would count as one person. Add the exclusion.`,
      );
    }
    if (countsPeople && !hasPersonKinds) {
      this.warn(
        "distinct_id_count_without_person_kinds",
        `${DISTINCT_ID} is counted without keeping person kinds only. Add ` +
          `${DISTINCT_ID_KIND} IN ('user', 'anonymous', 'unknown') AND ${DISTINCT_ID} NOT IN ('$posthog_cookieless', '$mp_exempt') ` +
          `so synthetic group actors and IDs shared by many visitors (${DISTINCT_ID_KIND} = 'shared', and ` +
          `$posthog_cookieless stored under 'anonymous' before that kind existed) never count as people.`,
      );
    }

    const exprs: Expr[] = [
      ...select.items,
      ...(select.where ? [select.where] : []),
      ...select.groupBy,
      ...(select.having ? [select.having] : []),
      ...(select.qualify ? [select.qualify] : []),
      ...joinConditions,
    ];
    let scans = sources.reduce((n, s) => n + s.scans, 0);
    for (const e of exprs) scans += this.subqueries(e, ctes, where);
    return scans;
  }

  private collectSources(
    item: FromItem,
    ctes: ReadonlyMap<string, number>,
    where: string,
    out: Source[],
    joinConditions: Expr[],
  ): void {
    switch (item.kind) {
      case "join":
        this.collectSources(item.left, ctes, where, out, joinConditions);
        this.collectSources(item.right, ctes, where, out, joinConditions);
        if (item.on) joinConditions.push(item.on);
        return;
      case "derived":
        out.push({
          scans: this.query(item.query, ctes, `a derived table in ${where}`),
          kind: "derived",
          key: item.alias,
          qualifiers: item.alias !== undefined ? [[item.alias]] : [],
          label: `derived table${item.alias !== undefined ? ` ${item.alias}` : ""}`,
        });
        return;
      case "table": {
        const parts = item.parts;
        const last = parts[parts.length - 1] as string;
        const qualifiers = item.alias !== undefined ? [[item.alias]] : [parts, [last]];
        const key = item.alias ?? last;
        if (parts.length === 1 && ctes.has(last)) {
          out.push({
            kind: "cte",
            key,
            qualifiers,
            label: `CTE ${last}`,
            scans: ctes.get(last) ?? 0,
          });
          return;
        }
        const lower = last.toLowerCase();
        // Quoted names keep their case, and the engine treats "Events" as a different table,
        // so only an exact lowercase match is one of ours.
        if (last === EVENTS_TABLE || last === EDGES_TABLE) {
          const label = `${parts.join(".")}${item.alias !== undefined ? ` AS ${item.alias}` : ""}`;
          out.push({
            kind: last === EVENTS_TABLE ? "events" : "edges",
            key,
            qualifiers,
            label,
            scans: 1,
          });
          return;
        }
        this.error(
          "unknown_table",
          `Unknown table "${parts.join(".")}"${lower !== last ? " (quoted names are case-sensitive)" : ""}. ` +
            `Only ${EVENTS_TABLE} and ${EDGES_TABLE}, or CTEs defined in the query, can be read.`,
        );
        return;
      }
    }
  }

  /**
   * Analyzes every subquery inside an expression as its own scope and returns their scans.
   * Scalar subqueries that read a table are refused (rule 5).
   */
  private subqueries(expr: Expr, ctes: ReadonlyMap<string, number>, where: string): number {
    let scans = 0;
    walkExpr(expr, (e) => {
      if (e.kind === "subquery" || e.kind === "exists" || e.kind === "in_query") {
        const n = this.query(e.query, ctes, `a subquery in ${where}`);
        if (e.kind === "subquery" && n > 0) {
          this.error(
            "table_scalar_subquery",
            `A scalar subquery in ${where} reads a table. ${SCALAR_SUBQUERY_RULE}`,
          );
        }
        scans += n;
      }
    });
    return scans;
  }
}

function qualifierHint(s: Source): string {
  const q = s.qualifiers[s.qualifiers.length - 1];
  return q ? q.join(".") : EVENTS_TABLE;
}

/** Top-level AND conjuncts, looking through parentheses. */
const DISTINCT_ID_KIND = "distinct_id_kind";
const PERSON_KIND_VALUES = new Set(["user", "anonymous", "unknown"]);

/** True when the expression aggregates distinct_id with COUNT or approx_distinct. */
function countsDistinctId(expr: Expr): boolean {
  let found = false;
  walkExpr(expr, (e) => {
    if (
      e.kind === "func" &&
      (e.name.toLowerCase() === "count" || e.name.toLowerCase() === "approx_distinct") &&
      e.args.some((a) => columnNames(a).includes(DISTINCT_ID))
    ) {
      found = true;
    }
  });
  return found;
}

function isKindColumn(expr: Expr): boolean {
  const e = unparen(expr);
  return e.kind === "column" && e.parts[e.parts.length - 1] === DISTINCT_ID_KIND;
}

/**
 * True for a positive filter to person kinds: `distinct_id_kind IN (...)` or
 * `distinct_id_kind = '...'` naming person kinds only. `<> 'group'` does not count: it keeps
 * `shared` rows.
 */
function keepsPersonKinds(conjunct: Expr): boolean {
  const c = unparen(conjunct);
  if (c.kind === "in_list" && isKindColumn(c.expr)) {
    return (
      c.list.length > 0 &&
      c.list.every((v) => {
        const u = unparen(v);
        return u.kind === "string" && PERSON_KIND_VALUES.has(u.value);
      })
    );
  }
  if (c.kind === "binary" && c.op === "=") {
    const [col, val] = isKindColumn(c.left) ? [c.left, c.right] : [c.right, c.left];
    const v = unparen(val);
    return isKindColumn(col) && v.kind === "string" && PERSON_KIND_VALUES.has(v.value);
  }
  return false;
}

function isDistinctIdColumn(expr: Expr): boolean {
  const e = unparen(expr);
  return e.kind === "column" && e.parts[e.parts.length - 1] === DISTINCT_ID;
}

/**
 * True when the AND-ed filters exclude every shared ID from `distinct_id`: one
 * `distinct_id NOT IN (...)` naming them, or `distinct_id <> '...'` (or `!=`) per ID, in any mix.
 */
function excludesSharedIds(filters: readonly Expr[]): boolean {
  const excluded = new Set<string>();
  for (const f of filters) {
    const c = unparen(f);
    if (c.kind === "unary" && c.op === "not") {
      const inner = unparen(c.expr);
      if (inner.kind === "in_list" && isDistinctIdColumn(inner.expr)) {
        for (const v of inner.list) {
          const u = unparen(v);
          if (u.kind === "string") excluded.add(u.value);
        }
      }
    } else if (c.kind === "binary" && (c.op === "<>" || c.op === "!=")) {
      const [col, val] = isDistinctIdColumn(c.left) ? [c.left, c.right] : [c.right, c.left];
      const v = unparen(val);
      if (isDistinctIdColumn(col) && v.kind === "string") excluded.add(v.value);
    }
  }
  return SHARED_DISTINCT_IDS.every((id) => excluded.has(id));
}

function flattenAnd(expr: Expr): Expr[] {
  if (expr.kind === "paren") return flattenAnd(expr.expr);
  if (expr.kind === "binary" && expr.op === "and")
    return [...flattenAnd(expr.left), ...flattenAnd(expr.right)];
  return [expr];
}

function unparen(expr: Expr): Expr {
  return expr.kind === "paren" ? unparen(expr.expr) : expr;
}

function isLowerBound(conjunct: Expr, source: Source, scope: readonly Source[]): boolean {
  const c = unparen(conjunct);
  if (c.kind === "binary") {
    if ((c.op === ">=" || c.op === ">") && isIngestTsOf(c.left, source, scope))
      return isConstantBound(c.right);
    if ((c.op === "<=" || c.op === "<") && isIngestTsOf(c.right, source, scope))
      return isConstantBound(c.left);
    return false;
  }
  if (c.kind === "between" && !c.negated) {
    return isIngestTsOf(c.expr, source, scope) && isConstantBound(c.low) && isConstantBound(c.high);
  }
  return false;
}

/** True when the expression is a bare reference to this source's __ingest_ts. */
function isIngestTsOf(expr: Expr, source: Source, scope: readonly Source[]): boolean {
  const e = unparen(expr);
  if (e.kind !== "column") return false;
  const parts = e.parts;
  if (parts[parts.length - 1] !== INGEST_TS) return false;
  if (parts.length === 1) return scope.length === 1 && scope[0] === source;
  const qualifier = parts.slice(0, -1);
  return source.qualifiers.some((q) => sameParts(q, qualifier));
}

function sameParts(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((p, i) => p === b[i]);
}

/**
 * A bound the planner can fold to a constant: literals, typed literals, intervals,
 * CURRENT_TIMESTAMP, allow-listed time functions, casts and +/- of those. No column, no
 * subquery, no aggregate or window.
 */
function isConstantBound(expr: Expr): boolean {
  switch (expr.kind) {
    case "string":
    case "number":
    case "typed":
    case "keyword_value":
      return true;
    case "paren":
      return isConstantBound(expr.expr);
    case "unary":
      return (expr.op === "-" || expr.op === "+") && isConstantBound(expr.expr);
    case "binary":
      return (
        (expr.op === "+" || expr.op === "-") &&
        isConstantBound(expr.left) &&
        isConstantBound(expr.right)
      );
    case "cast":
      return isConstantBound(expr.expr);
    case "func":
      return (
        BOUND_FUNCTIONS.has(expr.name) &&
        expr.window === undefined &&
        expr.filter === undefined &&
        expr.args.every(isConstantBound)
      );
    default:
      return false;
  }
}

/** Last name part of every column reference, not descending into subqueries. */
function columnNames(expr: Expr): string[] {
  const names: string[] = [];
  walkExpr(expr, (e) => {
    if (e.kind === "column") names.push(e.parts[e.parts.length - 1] as string);
  });
  return names;
}

/** Visits an expression tree. Subquery bodies are not entered; the visitor sees the node. */
function walkExpr(expr: Expr, visit: (e: Expr) => void): void {
  visit(expr);
  const children: Expr[] = [];
  switch (expr.kind) {
    case "typed":
      children.push(expr.value);
      break;
    case "binary":
      children.push(expr.left, expr.right);
      break;
    case "unary":
    case "cast":
    case "paren":
      children.push(expr.expr);
      break;
    case "func":
      children.push(...expr.args);
      if (expr.filter) children.push(expr.filter);
      if (expr.window) children.push(...expr.window.partitionBy, ...expr.window.orderBy);
      break;
    case "case":
      children.push(...expr.parts);
      break;
    case "in_list":
      children.push(expr.expr, ...expr.list);
      break;
    case "in_query":
      children.push(expr.expr);
      break;
    case "between":
      children.push(expr.expr, expr.low, expr.high);
      break;
    case "predicate":
      children.push(...expr.args);
      break;
    default:
      break;
  }
  for (const c of children) walkExpr(c, visit);
}
