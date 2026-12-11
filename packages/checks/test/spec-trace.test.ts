/**
 * G-03. Every table and Common rule in docs/spec/6.*.md has a spec id. Every id is
 * cited by a test or listed in docs/spec-waivers.json with an expires_when that is
 * not yet true. Offline pnpm test checks format and file_exists; CI live check
 * (packages/checks/src/issue-audit.ts) evaluates issue_closed against GitHub.
 */

import { describe, expect, it } from "vitest";
import {
  auditSpec,
  conditionHolds,
  type ExpiresWhen,
  loadAudit,
  parseSpecFile,
  tagsInSource,
} from "../src/spec-trace.ts";
import { repoRoot } from "./repo.ts";

const FILE = "docs/spec/6.2-sample.md";

function kinds(markdown: string, file = FILE): string[] {
  return parseSpecFile(file, markdown).problems.map((problem) => problem.kind);
}

const TABLE = "| A | B |\n| --- | --- |\n| 1 | 2 |";

describe("spec ids on the repository", () => {
  it("cites every id or waives it, with no expired file_exists condition", () => {
    const audit = loadAudit(repoRoot);
    expect(audit.problems).toEqual([]);
    expect(new Set(audit.ids)).toEqual(new Set([...audit.tags, ...audit.waiverIds]));
    expect(audit.tags.filter((id) => audit.waiverIds.includes(id))).toEqual([]);
  });
});

describe("marker parser fixtures", () => {
  it("accepts a marker on the line before a table, blanks included", () => {
    const marked = parseSpecFile(FILE, `<!-- spec-id: 6.2.adapters -->\n\n${TABLE}`);
    expect(marked.problems).toEqual([]);
    expect(marked.ids.map((hit) => hit.id)).toEqual(["6.2.adapters"]);
  });

  it("rejects an unmarked table", () => {
    expect(kinds(TABLE)).toEqual(["unmarked-table"]);
  });

  it("rejects a marker that is not immediately before its table", () => {
    const markdown = `<!-- spec-id: 6.2.adapters -->\nSee below.\n${TABLE}`;
    expect(kinds(markdown).sort()).toEqual(["misplaced-marker", "unmarked-table"]);
  });

  it("rejects a duplicate id", () => {
    const markdown = [
      "<!-- spec-id: 6.2.adapters -->",
      TABLE,
      "<!-- spec-id: 6.2.adapters -->",
      "| C | D |",
      "| --- | --- |",
    ].join("\n");
    const audit = auditSpec({
      specs: [{ file: FILE, markdown }],
      sources: [],
      waiversBody: [],
      exists: () => false,
    });
    expect(audit.problems.map((problem) => problem.kind)).toContain("duplicate-id");
  });

  it("rejects an id that uses the row suffix", () => {
    expect(kinds(`<!-- spec-id: 6.2.adapters#token -->\n${TABLE}`)).toContain("invalid-id");
  });

  it("ignores a table inside a fence and still requires a real one", () => {
    const markdown = ["```", "| A | B |", "| --- | --- |", "```", TABLE].join("\n");
    expect(kinds(markdown)).toEqual(["unmarked-table"]);
  });

  it("requires Common rule N under Common Adapter Rules", () => {
    const markdown = [
      "**Common Adapter Rules** [Proposed]",
      "1. **Responsibilities and field hygiene**:",
      "   - keep going",
      "2. **Error response policy**:",
    ].join("\n");
    const parsed = parseSpecFile(FILE, markdown);
    expect(parsed.problems.map((problem) => problem.kind)).toEqual([
      "unmarked-common-rule",
      "unmarked-common-rule",
    ]);
    expect(parsed.problems.map((problem) => problem.detail)).toEqual([
      `${FILE}:2 Common rule 1 has no spec-id marker`,
      `${FILE}:4 Common rule 2 has no spec-id marker`,
    ]);
  });

  it("accepts common-rule ids and rejects a slug that drops the number", () => {
    const bad = [
      "**Common Adapter Rules**",
      "<!-- spec-id: 6.2.hygiene -->",
      "1. **Responsibilities**:",
    ].join("\n");
    expect(kinds(bad)).toEqual(["invalid-id"]);

    const good = [
      "**Other numbered list**",
      "1. **Not a common rule**:",
      "**Common Adapter Rules**",
      "<!-- spec-id: 6.2.common.1 -->",
      "1. **Responsibilities**:",
    ].join("\n");
    expect(parseSpecFile(FILE, good).problems).toEqual([]);
  });

  it("accepts a line written as Common rule N", () => {
    const markdown = "<!-- spec-id: 6.2.common.4 -->\n**Common rule 4**\n";
    expect(parseSpecFile(FILE, markdown).problems).toEqual([]);
  });
});

describe("condition evaluator fixtures", () => {
  const closedIssues = new Set([101]);

  const rows: readonly {
    readonly name: string;
    readonly condition: ExpiresWhen;
    readonly holds: boolean;
  }[] = [
    {
      name: "a missing path has not expired",
      condition: { kind: "file_exists", path: "apps/ingest/src/adapters/mixpanel" },
      holds: false,
    },
    {
      name: "a path that exists has expired",
      condition: { kind: "file_exists", path: "package.json" },
      holds: true,
    },
    {
      name: "an open GitHub issue has not expired",
      condition: { kind: "issue_closed", issue: 58 },
      holds: false,
    },
    {
      name: "a closed GitHub issue has expired",
      condition: { kind: "issue_closed", issue: 101 },
      holds: true,
    },
  ];

  it.each(rows)("$name", ({ condition, holds }) => {
    expect(
      conditionHolds(condition, {
        closedIssues,
        exists: (rel) => rel === "package.json",
      }),
    ).toBe(holds);
  });
});

describe("expired-condition fixture", () => {
  const markdown = `<!-- spec-id: 6.2.adapters -->\n${TABLE}`;
  const waiver = {
    id: "6.2.adapters",
    reason: "not yet traced",
    issue: 58,
    expires_when: { kind: "file_exists", path: "package.json" },
  };

  it("fails once the condition is true and says to add tests or renew", () => {
    const audit = auditSpec({
      specs: [{ file: FILE, markdown }],
      sources: [],
      waiversBody: [waiver],
      exists: () => true,
    });
    expect(audit.problems.map((problem) => problem.kind)).toEqual(["expired-waiver"]);
    expect(audit.problems[0]?.detail).toContain("add tests or renew with a reason");
    expect(new Set(audit.ids)).toEqual(new Set(audit.waiverIds));
  });

  it("fails once an issue_closed target is in closedIssues", () => {
    const audit = auditSpec({
      specs: [{ file: FILE, markdown }],
      sources: [],
      waiversBody: [
        {
          id: "6.2.adapters",
          reason: "not yet traced",
          issue: 62,
          expires_when: { kind: "issue_closed", issue: 62 },
        },
      ],
      closedIssues: new Set([62]),
      exists: () => false,
    });
    expect(audit.problems.map((problem) => problem.kind)).toEqual(["expired-waiver"]);
    expect(audit.problems[0]?.detail).toContain("GitHub issue #62 is closed");
  });

  it("stays quiet while the same condition is still false", () => {
    const audit = auditSpec({
      specs: [{ file: FILE, markdown }],
      sources: [],
      waiversBody: [waiver],
      exists: () => false,
    });
    expect(audit.problems).toEqual([]);
  });

  it("rejects an orphan tag, a waiver of a cited id, and an unknown waiver", () => {
    const audit = auditSpec({
      specs: [{ file: FILE, markdown }],
      sources: [
        {
          file: "apps/ingest/test/sample.test.ts",
          source: "// spec: 6.2.adapters\n// spec: 6.2.missing\n",
        },
        { file: "harness/tools/test_sample.py", source: "# spec: 6.2.missing\n" },
      ],
      waiversBody: [
        waiver,
        {
          id: "6.2.nope",
          reason: "not yet traced",
          issue: 62,
          expires_when: { kind: "issue_closed", issue: 62 },
        },
      ],
      exists: () => false,
    });
    expect(audit.problems.map((problem) => problem.kind).sort()).toEqual([
      "orphan-tag",
      "orphan-tag",
      "unknown-waiver",
      "waived-and-tagged",
    ]);
  });
});

describe("spec tag comments", () => {
  it("reads a TypeScript line comment and a Python line comment", () => {
    expect(tagsInSource("pkg/test/a.test.ts", "const x = 1;\n// spec: 6.3.time\n").tags).toEqual([
      { id: "6.3.time", file: "pkg/test/a.test.ts", line: 2 },
    ]);
    expect(tagsInSource("harness/tools/test_a.py", "# spec: 6.3.time\n").tags).toEqual([
      { id: "6.3.time", file: "harness/tools/test_a.py", line: 1 },
    ]);
    expect(tagsInSource("pkg/test/a.test.ts", "# spec: 6.3.time\n").tags).toEqual([]);
  });
});
