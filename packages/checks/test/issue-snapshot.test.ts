import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  changedIssueNumbers,
  gateMirrorProblems,
  issueDirectives,
  type LiveIssue,
  loadSnapshot,
  parseGates,
  parseSnapshot,
  snapshotFromIssues,
  snapshotTaskDone,
} from "../src/issue-snapshot.ts";
import { defectPinProblems } from "../src/known-defects.ts";
import { conditionHolds } from "../src/spec-trace.ts";
import { repoRoot } from "./repo.ts";

function issue(number: number, id: string, labels = ["kind:task"]): LiveIssue {
  return { number, body: `<!-- hapsu-row: ${id} -->`, state: "open", labels, milestone: null };
}
const gate = issue(1, "G2", ["kind:task", "gate"]);
function sample() {
  return snapshotFromIssues([gate, issue(2, "F7")], ["hapsu-test-abcdef"]);
}

describe("issue snapshot validation", () => {
  it("loads the repository snapshot and checks the gate mirror offline", () => {
    const snapshot = loadSnapshot(repoRoot);
    const gates = parseGates(readFileSync(path.join(repoRoot, "docs/gates.json"), "utf8"));
    expect(gateMirrorProblems(snapshot, gates)).toEqual([]);
    expect(
      snapshot.rows.some(
        (row) => row.ids.includes("I11") && row.ids.includes("I13") && row.ids.includes("I14"),
      ),
    ).toBe(true);
  });
  it.each(["pending", "in-progress", "blocked", "planned", "undecided", null] as const)(
    "keeps %s tasks open",
    (status) => {
      const snapshot = snapshotFromIssues(
        [gate, issue(2, "F7", ["kind:task", ...(status ? [`status:${status}`] : [])])],
        [],
      );
      expect(snapshotTaskDone(snapshot, "F7")).toBe(false);
    },
  );
  it.each(["done", "dropped"] as const)(
    "requires closed for %s and only done expires waivers",
    (status) => {
      const row = {
        ...issue(2, "F7", ["kind:task", `status:${status}`]),
        state: "closed" as const,
      };
      const snapshot = snapshotFromIssues([gate, row], []);
      expect(snapshotTaskDone(snapshot, "F7")).toBe(status === "done");
      expect(
        conditionHolds({ kind: "task_done", task: "F7" }, { snapshot, exists: () => false }),
      ).toBe(status === "done");
      expect(() => snapshotFromIssues([gate, { ...row, state: "open" }], [])).toThrow(
        /State\/status/,
      );
    },
  );
  it("rejects a closed issue without a completion status", () => {
    expect(() => snapshotFromIssues([gate, { ...issue(2, "F7"), state: "closed" }], [])).toThrow(
      /State\/status/,
    );
  });
  it("expires every alias on a multi-ID completed issue", () => {
    const row = {
      ...issue(2, "I11", ["kind:task", "status:done"]),
      state: "closed" as const,
      body: "<!-- hapsu-row: I11 -->\n<!-- hapsu-row: I13 -->",
    };
    const snapshot = snapshotFromIssues([gate, row], []);
    expect(["I11", "I13"].map((id) => snapshotTaskDone(snapshot, id))).toEqual([true, true]);
  });
  it.each([
    [issue(2, "F7"), issue(3, "F7")],
    [issue(2, "F7"), issue(2, "H1")],
    [issue(2, "F7", ["kind:task", "status:done", "status:planned"])],
    [issue(2, "F7", ["kind:task", "kind:defect"])],
    [issue(2, "F7", ["kind:task", "status:invented"])],
    [issue(2, "F7", [])],
  ])("rejects ambiguous identities or labels", (...rows) => {
    expect(() => snapshotFromIssues([gate, ...rows], [])).toThrow();
  });
  it.each(["Blocked by row:F7", "Blocked by none", "Blocked by #0", "<!-- hapsu-row:F7 -->"])(
    "rejects unresolved directive %s",
    (line) => {
      expect(() => issueDirectives(line)).toThrow();
    },
  );
  it("ignores fenced examples and resolves real directives", () => {
    expect(
      issueDirectives(
        "```\n<!-- hapsu-row: FAKE1 -->\nBlocked by row:F7\n```\n<!-- hapsu-row: F7 -->\nBlocked by #1",
      ),
    ).toEqual({ ids: ["F7"], blockedBy: [1] });
  });
  it.each([
    ["````markdown", "```", "````"],
    ["~~~markdown", "```", "~~~"],
    ["```markdown", "```not-a-close", "````"],
  ])("keeps nested and mismatched fence examples inert", (opening, nested, closing) => {
    expect(
      issueDirectives(
        [
          opening,
          nested,
          "<!-- hapsu-row: FAKE1 -->",
          "Blocked by row:F7",
          closing,
          "<!-- hapsu-row: F7 -->",
          "Blocked by #1",
        ].join("\n"),
      ),
    ).toEqual({ ids: ["F7"], blockedBy: [1] });
  });
  it.each(["Blocked by #99", "Blocked by #2", "Blocked by #1\nBlocked by #1"])(
    "rejects bad blocker %s",
    (directive) => {
      expect(() =>
        snapshotFromIssues(
          [gate, { ...issue(2, "F7"), body: `<!-- hapsu-row: F7 -->\n${directive}` }],
          [],
        ),
      ).toThrow();
    },
  );
  it("rejects a dependency cycle", () => {
    expect(() =>
      snapshotFromIssues(
        [
          { ...gate, body: gate.body + "\nBlocked by #2" },
          { ...issue(2, "F7"), body: "<!-- hapsu-row: F7 -->\nBlocked by #1" },
        ],
        [],
      ),
    ).toThrow(/cycle/);
  });
  it("canonicalizes ordering and detects added, deleted and changed rows", () => {
    const a = sample();
    const b = parseSnapshot({
      ...a,
      rows: [...a.rows].reverse(),
      protectedNames: [...a.protectedNames].reverse(),
    });
    expect(changedIssueNumbers(a, b)).toEqual([]);
    expect(changedIssueNumbers(null, b)).toEqual([1, 2]);
    const c = parseSnapshot({ ...b, rows: [b.rows[0]] });
    expect(changedIssueNumbers(b, c)).toEqual([2]);
    expect(changedIssueNumbers(c, b)).toEqual([2]);
  });
  it("requires boolean found/undecided flags and valid gate identity", () => {
    const s = sample();
    const row = s.rows[1];
    for (const change of [
      { found: "false" },
      { undecided: true },
      { gate: true },
      { ids: [] },
      { issue: -1 },
    ]) {
      expect(() => parseSnapshot({ ...s, rows: [s.rows[0], { ...row, ...change }] })).toThrow();
    }
  });
  it("keeps found and undecided rows visible to defect-pin checks", () => {
    const snapshot = snapshotFromIssues(
      [gate, issue(2, "19", ["kind:decision", "found", "status:undecided"])],
      [],
    );
    const row = snapshot.rows.find((r) => r.found);
    expect(row?.undecided).toBe(true);
    expect(
      defectPinProblems(
        [{ id: "decision:19", line: 2, kind: "table", text: "Issue #2", undecided: true }],
        [],
        new Map(),
      ),
    ).toEqual(["defect row decision:19 (line 2) has no pin: Issue #2"]);
  });
});
describe("committed gate authority", () => {
  it.each(["open", "done"] as const)("parses %s", (state) =>
    expect(parseGates(JSON.stringify({ G2: state }))).toEqual({ G2: state }),
  );
  it.each(["{}", "null", "[]", '{"G2":"planned"}', "broken", '{"G2":"open","extra":true}'])(
    "rejects %s",
    (body) => expect(() => parseGates(body)).toThrow(),
  );
  it("an issue close cannot approve the gate", () => {
    const closed = snapshotFromIssues(
      [{ ...gate, state: "closed", labels: [...gate.labels, "status:done"] }],
      [],
    );
    expect(gateMirrorProblems(closed, { G2: "open" })).toHaveLength(1);
    expect(gateMirrorProblems(closed, { G2: "done" })).toEqual([]);
    expect(
      gateMirrorProblems(parseSnapshot({ rows: [], protectedNames: [] }), { G2: "open" }),
    ).toHaveLength(1);
  });
});
