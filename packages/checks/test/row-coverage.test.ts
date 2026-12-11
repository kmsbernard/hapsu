/**
 * G-04. Every row of the decision tables named in ROW_COVERAGE_IDS is either asserted
 * by a test that exports COVERED_ROWS or waived in docs/spec-row-waivers.json until
 * its expires_when is true. The rows below are the parser and the set equality.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  auditRows,
  decisionRows,
  loadRowAudit,
  ROW_COVERAGE_IDS,
  rowSlug,
} from "../src/spec-trace.ts";
import { repoRoot } from "./repo.ts";

const FILE = "docs/spec/6.2-sample.md";
const TABLE = [
  "<!-- spec-id: 6.2.webhooks -->",
  "| Topic | Rule |",
  "| --- | --- |",
  "| **Route** | POST /webhooks/revenuecat |",
  "| **Credentials** | one secret |",
  "| **Route** | again |",
].join("\n");

function source(ids: readonly string[], body = "expect(row).toBeTruthy();"): string {
  const listed = ids.map((id) => `  "${id}",`).join("\n");
  return [
    "export const COVERED_ROWS = [",
    listed,
    "] as const;",
    "",
    'it.each(COVERED_ROWS)("covers %s", (row) => {',
    `  ${body}`,
    "});",
    "",
  ].join("\n");
}

function audit(markdown: string, testSource: string, waivers: unknown = [], exists = () => false) {
  return auditRows({
    specs: [{ file: FILE, markdown }],
    sources: [{ file: "apps/ingest/test/sample.test.ts", source: testSource }],
    rowWaiversBody: waivers,
    exists,
  });
}

function kinds(markdown: string, testSource: string, waivers: unknown = []): string[] {
  return audit(markdown, testSource, waivers).problems.map((problem) => problem.kind);
}

describe("row slug", () => {
  it("strips markdown and disambiguates a repeated first cell", () => {
    expect(rowSlug("**Route**")).toBe("route");
    expect(rowSlug("`event_id`")).toBe("event-id");
    expect(rowSlug("`original_at` / `sent_at`")).toBe("original-at-sent-at");
    expect(rowSlug("**Contract tests** [Proposed]")).toBe("contract-tests-proposed");
    expect(rowSlug("`__ingest_ts` **[Confirmed]**")).toBe("ingest-ts-confirmed");
    expect(rowSlug("Absent / parse failure / out of range")).toBe(
      "absent-parse-failure-out-of-range",
    );
    expect(rowSlug("`os_*`")).toBe("os");
    const parsed = decisionRows(FILE, TABLE);
    expect(parsed.problems).toEqual([]);
    expect(parsed.rows.map((row) => row.id)).toEqual([
      "6.2.webhooks#route",
      "6.2.webhooks#credentials",
      "6.2.webhooks#route-2",
    ]);
  });

  it("reads the real time table as three stable row ids", () => {
    const markdown = readFileSync(path.join(repoRoot, "docs/spec/6.3-event-schema.md"), "utf8");
    const rows = decisionRows("docs/spec/6.3-event-schema.md", markdown).rows.filter((row) =>
      row.id.startsWith("6.3.time#"),
    );
    expect(rows.map((row) => row.id)).toEqual([
      "6.3.time#present",
      "6.3.time#present-2",
      "6.3.time#absent-parse-failure-out-of-range",
    ]);
  });
});

describe("row coverage fixtures", () => {
  const route = "6.2.webhooks#route";
  const credentials = "6.2.webhooks#credentials";
  const again = "6.2.webhooks#route-2";

  it("accepts exercised rows that match the table", () => {
    const result = audit(TABLE, source([route, credentials, again]));
    expect(result.problems).toEqual([]);
    expect(result.covered).toEqual([again, credentials, route].sort());
  });

  it("fails when a test row is deleted", () => {
    expect(kinds(TABLE, source([route, credentials]))).toEqual(["uncovered-row"]);
  });

  it("fails when a doc row is added without a test", () => {
    const extra = `${TABLE}\n| **Authentication** | token |`;
    expect(kinds(extra, source([route, credentials, again]))).toEqual(["uncovered-row"]);
  });

  it("fails on an orphan COVERED_ROWS entry", () => {
    const orphan = "6.2.webhooks#no-such-row";
    expect(kinds(TABLE, source([route, credentials, again, orphan]))).toContain("orphan-row");
  });

  it("fails on an expired waiver", () => {
    const waiver = {
      id: again,
      reason: "not yet traced",
      issue: 74,
      expires_when: { kind: "file_exists", path: "package.json" },
    };
    const result = audit(TABLE, source([route, credentials]), [waiver], () => true);
    expect(result.problems.map((problem) => problem.kind)).toEqual(["expired-waiver"]);
    expect(result.problems[0]?.detail).toContain("add tests or renew with a reason");
  });

  it("rejects a bare COVERED_ROWS list", () => {
    const bare = `export const COVERED_ROWS = ["${route}", "${credentials}", "${again}"] as const;\n`;
    expect(kinds(TABLE, bare).sort()).toEqual([
      "uncovered-row",
      "uncovered-row",
      "uncovered-row",
      "unexercised-row",
      "unexercised-row",
      "unexercised-row",
    ]);
  });

  it("rejects a waiver of a covered row and a waiver of a missing row", () => {
    const waivers = [
      {
        id: route,
        reason: "duplicate of a test",
        issue: 74,
        expires_when: { kind: "issue_closed", issue: 74 },
      },
      {
        id: "6.2.webhooks#missing",
        reason: "no such row",
        issue: 74,
        expires_when: { kind: "issue_closed", issue: 74 },
      },
    ];
    expect(kinds(TABLE, source([route, credentials, again]), waivers).sort()).toEqual([
      "unknown-row-waiver",
      "waived-and-covered",
    ]);
  });

  it("counts a row id written into an existing test", () => {
    const tagged = [
      "export const COVERED_ROWS = [",
      `  "${route}",`,
      "] as const;",
      `it("${route} posts to the route", () => {`,
      "  expect(path).toBe('/webhooks/revenuecat');",
      "});",
      "",
    ].join("\n");
    const onlyRoute = [
      "<!-- spec-id: 6.2.webhooks -->",
      "| Topic | Rule |",
      "| --- | --- |",
      "| **Route** | POST |",
    ].join("\n");
    expect(audit(onlyRoute, tagged).problems).toEqual([]);
  });

  it("reads a Python COVERED_ROWS list exercised by assert", () => {
    const py = [
      "COVERED_ROWS = [",
      `    "${route}",`,
      "]",
      "def test_route():",
      `    assert "${route}" == "${route}"`,
      "",
    ].join("\n");
    const onlyRoute = [
      "<!-- spec-id: 6.2.webhooks -->",
      "| Topic | Rule |",
      "| --- | --- |",
      "| **Route** | POST |",
    ].join("\n");
    const result = auditRows({
      specs: [{ file: FILE, markdown: onlyRoute }],
      sources: [{ file: "harness/tools/test_route.py", source: py }],
      rowWaiversBody: [],
      exists: () => false,
    });
    expect(result.problems).toEqual([]);
  });
});

describe("decision tables in the repository", () => {
  it("covers every parsed row or waives it", () => {
    const audit = loadRowAudit(repoRoot);
    expect(audit.problems).toEqual([]);
    expect(audit.tables.map((table) => table.id)).toEqual([...ROW_COVERAGE_IDS]);
    for (const id of ["6.2.mixpanel", "6.2.mixpanel-responses", "6.3.mixpanel"]) {
      const table = audit.tables.find((entry) => entry.id === id);
      expect(table?.rows.length).toBeGreaterThan(0);
      expect(table?.waived).toEqual([]);
    }
    for (const table of audit.tables) {
      expect(new Set([...table.covered, ...table.waived])).toEqual(new Set(table.rows));
    }
  });
});
