/**
 * D14. Two published recipes answer the wrong question. The missing recipes in the same
 * row are not pinned: there is no incorrect result to assert until a recipe exists.
 *
 * (1) "Latest user traits" keeps the latest row that has any traits. A later identify
 * without `plan` hides the plan. The correct result is the latest row in which the key
 * is set.
 * (2) "External traffic sources" counts distinct_id. A PostHog visitor who signs up during
 * the visit is counted under the anonymous ID and again under the account ID. Counting
 * merged persons is the right count. get_schema's web template uses the same count.
 *
 * Both recipes are executed as published, through harness/quality/evaluate.py, which is
 * the DuckDB stand-in the analysis quality check uses. The fixture is the two-row case
 * the finding describes, not the full simulated app.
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
    normalization_version: 1,
    ...overrides,
  };
}

const events = [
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
  }),
  event({
    event_id: "page-user",
    received_at: recent(2, 12),
    occurred_at: recent(2, 12),
    event_kind: "page",
    event_name: "$pageview",
    page_host: "app.test",
    page_path: "/app",
    referrer_host: "google.com",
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
    normalization_version: 1,
  },
];

function fencedSql(markdown: string, marker: string): string {
  for (const match of markdown.matchAll(/```sql\r?\n([\s\S]*?)```/g)) {
    if (match[1]?.includes(marker)) return match[1];
  }
  throw new Error(`no sql fence contains ${marker}`);
}

const guide = readFileSync(path.join(repoRoot, "docs/guides/sql-guide.md"), "utf8");
const guideTraits = fencedSql(guide, "json_get_str(traits, 'plan')");
const guideTraffic = fencedSql(guide, "External traffic sources");
// Finding (3) is a missing recipe, so get_schema has no traits SQL today and this list is
// empty. A later template that uses both markers is included.
const schemaTraits = schemaGuide("hapsu")
  .flatMap((topic) => topic.sql ?? [])
  .filter((sql) => /json_get_str\(\s*traits/.test(sql) && /ROW_NUMBER/.test(sql));
const schemaTraffic = schemaGuide("hapsu")
  .flatMap((topic) => topic.sql ?? [])
  .filter((sql) => sql.includes("referrer_host") && sql.includes("visitors"));

if (schemaTraffic.length === 0) throw new Error("get_schema has no traffic-source recipe");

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

function planOf(table: QueryTable): string {
  return cell(table, "plan", (row) => row.includes("user-1"));
}

function visitorsOf(table: QueryTable): number {
  return Number(cell(table, "visitors", (row) => row.includes("google.com")));
}

describe("D14 recipes", () => {
  it("runs the published traits and traffic recipes on the fixture", () => {
    expect(traitTables.length).toBeGreaterThan(0);
    expect(trafficTables.length).toBeGreaterThan(1);
    for (const table of traitTables) {
      expect(table.headers).toContain("plan");
      expect(table.rows.some((row) => row.includes("user-1"))).toBe(true);
    }
    for (const table of trafficTables) {
      expect(table.headers).toContain("visitors");
      expect(table.rows.some((row) => row.includes("google.com"))).toBe(true);
    }
  });

  it.fails("d14-latest-traits", () => {
    for (const table of traitTables) expect(planOf(table)).toBe("pro");
  });

  it.fails("d14-traffic-sources", () => {
    for (const table of trafficTables) expect(visitorsOf(table)).toBe(1);
  });
});
