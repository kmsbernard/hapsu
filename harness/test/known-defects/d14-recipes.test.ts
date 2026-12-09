/**
 * D14 (#66) SQL recipe regression tests.
 *
 * Executes the published SQL recipes from both docs/guides/sql-guide.md and get_schema
 * through harness/quality/evaluate.py (DuckDB with Basin SQL getters emulated):
 * (1) "Latest user traits" selects the latest row where the specific key is set on merged
 *     persons, excludes synthetic group actors and group events, and includes posthog-python
 *     `set()` (`event_kind = 'track'`, `event_name = '$set'`, `distinct_id_kind = 'unknown'`).
 * (2) "External traffic sources" counts merged persons (not raw `distinct_id`), so a
 *     PostHog visitor who signs up during the visit is counted once.
 * (3) The four newly added analytics recipes (client-only activity, first-touch attribution,
 *     account-level analysis for PostHog and Segment, and backend event country from client
 *     events) return exact answers and exclude synthetic group actors.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { schemaGuide } from "../../../apps/mcp/src/tools/get-schema.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function recent(daysAgo: number, hour: number): string {
  const date = new Date();
  date.setUTCHours(hour, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() - daysAgo);
  return date.toISOString().slice(0, 19);
}

function event(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    project_id: "app-prod",
    event_id: "e",
    received_at: recent(2, 10),
    occurred_at: recent(2, 10),
    original_at: null,
    sent_at: null,
    time_basis: "client",
    event_kind: "track",
    event_name: "E",
    view_name: null,
    page_host: null,
    page_path: null,
    referrer_host: null,
    distinct_id: "user-1",
    distinct_id_kind: "user",
    user_id: "user-1",
    anonymous_id: null,
    session_id: null,
    platform: "web",
    os_name: null,
    os_version: null,
    app_version: null,
    country_code: null,
    properties: {},
    traits: null,
    context: {},
    source_protocol: "posthog",
    sdk_name: "posthog-js",
    sdk_version: "1.0.0",
    normalization_version: 2,
    ...overrides,
  };
}

const events = [
  // User 1: earlier identify sets plan = pro, later login identify omits plan.
  event({
    event_id: "identify-plan",
    received_at: recent(3, 10),
    occurred_at: recent(3, 10),
    event_kind: "identify",
    event_name: "$identify",
    traits: { plan: "pro" },
  }),
  event({
    event_id: "identify-login",
    received_at: recent(2, 9),
    occurred_at: recent(2, 9),
    event_kind: "identify",
    event_name: "$identify",
    traits: { name: "Ada" },
  }),
  // User 1: group call (must NOT overwrite user traits; used by Segment account recipe).
  event({
    event_id: "group-join-user-1",
    received_at: recent(2, 10),
    occurred_at: recent(2, 10),
    event_kind: "group",
    event_name: "$groupidentify",
    traits: { plan: "group-plan-should-not-leak" },
    context: { groupId: "acme" },
  }),
  // Synthetic group actor (must be excluded from every user/person query).
  event({
    event_id: "synthetic-group-actor",
    received_at: recent(2, 10),
    occurred_at: recent(2, 10),
    event_kind: "group",
    event_name: "$groupidentify",
    distinct_id: "$company_acme",
    distinct_id_kind: "group",
    user_id: null,
    traits: { plan: "enterprise" },
    context: { groupId: "acme", hapsu: { group_type: "company" } },
  }),
  // User 1: anonymous landing page (utm_source = newsletter, referrer = google.com, country = KR).
  event({
    event_id: "page-anon",
    received_at: recent(2, 11),
    occurred_at: recent(2, 11),
    event_kind: "page",
    event_name: "$pageview",
    distinct_id: "anon-1",
    distinct_id_kind: "anonymous",
    user_id: null,
    anonymous_id: "anon-1",
    page_host: "app.test",
    page_path: "/",
    referrer_host: "google.com",
    country_code: "KR",
    context: { campaign: { source: "newsletter" } },
  }),
  // User 1: post-signup page view repeating arrival referrer google.com (posthog-js behavior).
  event({
    event_id: "page-user",
    received_at: recent(2, 12),
    occurred_at: recent(2, 12),
    event_kind: "page",
    event_name: "$pageview",
    page_host: "app.test",
    page_path: "/app",
    referrer_host: "google.com",
    country_code: "KR",
  }),
  // User 1: Signed Up (for first-touch attribution).
  event({
    event_id: "signup-user-1",
    received_at: recent(2, 12),
    occurred_at: recent(2, 12),
    event_kind: "track",
    event_name: "Signed Up",
    country_code: "KR",
  }),
  // User 1: Note Created with PostHog context.hapsu.groups + duplicate retry (same event_id).
  event({
    event_id: "note-1",
    received_at: recent(2, 13),
    occurred_at: recent(2, 13),
    event_kind: "track",
    event_name: "Note Created",
    context: { hapsu: { groups: { company: "acme" } } },
  }),
  event({
    event_id: "note-1",
    received_at: recent(2, 14),
    occurred_at: recent(2, 13),
    event_kind: "track",
    event_name: "Note Created",
    context: { hapsu: { groups: { company: "acme" } } },
  }),
  // User 1: Backend Subscription Started (platform = server, country_code = NULL,
  // distinct_id_kind = unknown) + duplicate retry.
  event({
    event_id: "sub-1",
    received_at: recent(2, 15),
    occurred_at: recent(2, 15),
    event_kind: "track",
    event_name: "Subscription Started",
    distinct_id_kind: "unknown",
    user_id: null,
    platform: "server",
    country_code: null,
    properties: { revenue: 49.5 },
    sdk_name: "posthog-python",
  }),
  event({
    event_id: "sub-1",
    received_at: recent(2, 16),
    occurred_at: recent(2, 15),
    event_kind: "track",
    event_name: "Subscription Started",
    distinct_id_kind: "unknown",
    user_id: null,
    platform: "server",
    country_code: null,
    properties: { revenue: 49.5 },
    sdk_name: "posthog-python",
  }),
  // User 2: server-only activity via posthog-python set() (`track` named `$set`,
  // `distinct_id_kind = 'unknown'`, `platform = 'server'`). Must appear in user traits
  // with plan = 'team' and must NOT be counted in client-only activity.
  event({
    event_id: "identify-user-2-free",
    received_at: recent(3, 8),
    occurred_at: recent(3, 8),
    event_kind: "identify",
    event_name: "$identify",
    distinct_id: "user-2",
    user_id: "user-2",
    traits: { plan: "free" },
    platform: "server",
    sdk_name: "posthog-python",
  }),
  event({
    event_id: "set-user-2-team",
    received_at: recent(2, 12),
    occurred_at: recent(2, 12),
    event_kind: "track",
    event_name: "$set",
    distinct_id: "user-2",
    distinct_id_kind: "unknown",
    user_id: null,
    platform: "server",
    traits: { plan: "team" },
    sdk_name: "posthog-python",
  }),
];

const edges = [
  {
    project_id: "app-prod",
    from_id: "anon-1",
    to_id: "user-1",
    received_at: recent(2, 11),
    occurred_at: recent(2, 11),
    event_id: "edge-1",
    edge_type: "identify",
    source_protocol: "posthog",
    normalization_version: 2,
  },
];

function fencedSql(markdown: string, marker: string): string {
  for (const match of markdown.matchAll(/```sql\r?\n([\s\S]*?)```/g)) {
    if (match[1]?.includes(marker)) return match[1];
  }
  throw new Error(`no sql fence contains ${marker}`);
}

const guide = readFileSync(path.join(repoRoot, "docs/guides/sql-guide.md"), "utf8");
const topics = schemaGuide("hapsu");
const topicSql = (topic: string) => topics.find((t) => t.topic === topic)?.sql ?? [];

const guideTraits = fencedSql(guide, "Latest `plan` trait per merged person");
const guideTraffic = fencedSql(guide, "External traffic sources");
const guideClientActive = fencedSql(guide, "Client-only daily active people");
const guideAttribution = fencedSql(guide, "First-touch attribution");
const guidePosthogGroups = fencedSql(guide, "Account-level activity on PostHog");
const guideSegmentGroups = fencedSql(guide, "Account-level activity on Segment");
const guideBackendGeo = fencedSql(
  guide,
  "Backend revenue broken down by each buyer's client country",
);

const schemaTraits = topicSql("user_traits");
const schemaTraffic = topicSql("web").filter(
  (sql) => sql.includes("referrer_host") && sql.includes("visitors"),
);
const schemaClientActive = topicSql("active_users").filter((sql) =>
  sql.includes("platform <> 'server'"),
);
const schemaAttribution = topicSql("attribution");
const [schemaPosthogGroups, schemaSegmentGroups] = topicSql("groups");
const schemaBackendGeo = topicSql("backend_geo");

interface QueryTable {
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

function runSql(sql: string): QueryTable {
  const dir = mkdtempSync(path.join(tmpdir(), "hapsu-d14-"));
  try {
    writeFileSync(
      path.join(dir, "events.jsonl"),
      events.map((row) => JSON.stringify(row)).join("\n"),
    );
    writeFileSync(
      path.join(dir, "edges.jsonl"),
      edges.map((row) => JSON.stringify(row)).join("\n"),
    );
    const result = spawnSync(
      "uv",
      [
        "run",
        "-q",
        "--script",
        path.join(repoRoot, "harness/quality/evaluate.py"),
        dir,
        "--sql",
        sql,
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );
    if (result.error && "code" in result.error && result.error.code === "ENOENT") {
      throw new Error("evaluate.py could not run: uv is not on PATH");
    }
    if (result.status !== 0) {
      throw new Error(`evaluate.py exited ${result.status}: ${result.stderr || result.stdout}`);
    }
    const lines = result.stdout
      .trim()
      .split("\n")
      .filter((line) => line.length > 0);
    const headers = (lines[0] ?? "").split("\t");
    return { headers, rows: lines.slice(1).map((line) => line.split("\t")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function cell(
  table: QueryTable,
  column: string,
  where: (row: readonly string[]) => boolean,
): string {
  const index = table.headers.indexOf(column);
  if (index < 0) throw new Error(`no ${column} in ${table.headers.join(",")}`);
  const row = table.rows.find(where);
  if (!row) throw new Error(`no row for ${column}`);
  return row[index] ?? "";
}

const traitTables = [guideTraits, ...schemaTraits].map((sql) => runSql(sql));
const trafficTables = [guideTraffic, ...schemaTraffic].map((sql) => runSql(sql));

function planOf(table: QueryTable, person: string): string {
  return cell(table, "plan", (row) => row.includes(person));
}

function visitorsOf(table: QueryTable): number {
  return Number(cell(table, "visitors", (row) => row.includes("google.com")));
}

describe("D14 recipes (#66)", () => {
  it("runs the published traits and traffic recipes from both sql-guide and get_schema", () => {
    expect(traitTables).toHaveLength(2);
    expect(trafficTables).toHaveLength(2);
    for (const table of traitTables) {
      expect(table.headers).toContain("plan");
      expect(table.rows.some((row) => row.includes("user-1"))).toBe(true);
    }
    for (const table of trafficTables) {
      expect(table.headers).toContain("visitors");
      expect(table.rows.some((row) => row.includes("google.com"))).toBe(true);
    }
  });

  it("d14-latest-traits: selects latest non-null plan per merged person, includes posthog-python $set, and excludes group rows", () => {
    for (const table of traitTables) {
      expect(planOf(table, "user-1")).toBe("pro");
      expect(planOf(table, "user-2")).toBe("team");
      expect(table.rows.some((row) => row.includes("$company_acme"))).toBe(false);
    }
  });

  it("d14-traffic-sources: counts merged persons so signed-up visitors are counted once", () => {
    for (const table of trafficTables) {
      expect(visitorsOf(table)).toBe(1);
    }
  });

  it("client-only activity recipe excludes platform = 'server' and synthetic group actors", () => {
    expect(schemaClientActive).toHaveLength(1);
    for (const sql of [guideClientActive, ...schemaClientActive]) {
      const table = runSql(sql);
      const total = table.rows.reduce(
        (sum, row) => sum + Number(row[table.headers.indexOf("client_active_persons")]),
        0,
      );
      expect(total).toBe(1);
    }
  });

  it("first-touch attribution recipe credits signups to each merged person's earliest web page utm_source", () => {
    expect(schemaAttribution).toHaveLength(1);
    for (const sql of [guideAttribution, ...schemaAttribution]) {
      const table = runSql(sql);
      expect(Number(cell(table, "signed_up_persons", (row) => row.includes("newsletter")))).toBe(1);
    }
  });

  it("account-level analysis recipes work for both PostHog context.hapsu.groups and Segment group joins", () => {
    expect(schemaPosthogGroups).toBeTruthy();
    expect(schemaSegmentGroups).toBeTruthy();
    for (const sql of [
      guidePosthogGroups,
      schemaPosthogGroups as string,
      guideSegmentGroups,
      schemaSegmentGroups as string,
    ]) {
      const table = runSql(sql);
      expect(Number(cell(table, "events", (row) => row.includes("acme")))).toBe(1);
      expect(Number(cell(table, "active_persons", (row) => row.includes("acme")))).toBe(1);
    }
  });

  it("backend event country recipe attributes deduplicated server revenue to the buyer's client country", () => {
    expect(schemaBackendGeo).toHaveLength(1);
    for (const sql of [guideBackendGeo, ...schemaBackendGeo]) {
      const table = runSql(sql);
      expect(Number(cell(table, "purchases", (row) => row.includes("KR")))).toBe(1);
      expect(Number(cell(table, "revenue", (row) => row.includes("KR")))).toBeCloseTo(49.5, 6);
    }
  });
});
