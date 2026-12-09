import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  auditIssuesAgainstRepo,
  G2_MIRROR_ISSUE,
  GATES_REL,
  type LiveGraphIssue,
  parseGates,
} from "../src/issue-audit.ts";
import type { KnownDefectPin } from "../src/known-defects.ts";
import type { Waiver } from "../src/spec-trace.ts";
import { repoRoot } from "./repo.ts";

function makeIssue(number: number, overrides: Partial<LiveGraphIssue> = {}): LiveGraphIssue {
  return {
    number,
    state: "OPEN",
    labels: ["kind:task", "state:ready", "actor:implementer"],
    blockedBy: [],
    ...overrides,
  };
}

const G2_OPEN = makeIssue(G2_MIRROR_ISSUE, {
  labels: ["kind:task", "state:needs-human", "actor:human", "gate"],
});

function issueMap(list: readonly LiveGraphIssue[]): Map<number, LiveGraphIssue> {
  return new Map(list.map((item) => [item.number, item]));
}

describe("docs/gates.json parser", () => {
  it("parses the committed docs/gates.json file", () => {
    const raw = readFileSync(path.join(repoRoot, GATES_REL), "utf8");
    expect(["open", "done"]).toContain(parseGates(raw).G2);
  });

  it.each(["open", "done"] as const)("accepts G2=%s", (state) => {
    expect(parseGates(JSON.stringify({ G2: state }))).toEqual({ G2: state });
  });

  it.each(["{}", "null", "[]", '{"G2":"planned"}', "broken", '{"G2":"open","extra":true}'])(
    "rejects %s",
    (raw) => {
      expect(() => parseGates(raw)).toThrow();
    },
  );
});

describe("auditIssuesAgainstRepo", () => {
  const sampleWaiver: Waiver = {
    id: "6.2.adapters",
    reason: "not yet traced",
    issue: 62,
    expires_when: { kind: "issue_closed", issue: 62 },
  };

  const sampleDefectPin: KnownDefectPin = {
    id: "m10-quarantine-not-visible",
    kind: "defect",
    issue: 65,
    description: "quarantine not visible",
    layer: "MCP",
    test: "apps/mcp/test/known-defects/m10-quarantine.test.ts",
  };

  const sampleDecisionPin: KnownDefectPin = {
    id: "current behavior, decision 16 undecided",
    kind: "undecided",
    issue: 110,
    description: "decision 16 undecided",
    layer: "Ingest",
    test: "apps/ingest/test/known-defects/decision-16-old-events.test.ts",
  };

  const healthyIssues = [
    G2_OPEN,
    makeIssue(62),
    makeIssue(65, { labels: ["kind:defect", "state:ready", "actor:implementer"] }),
    makeIssue(110, { labels: ["kind:decision", "state:needs-human", "actor:human"] }),
    makeIssue(114, { labels: ["ci-failure"] }),
    makeIssue(115, { labels: ["sdk-drift"] }),
  ];

  it("passes on a clean issue graph with automated alert issues ignored", () => {
    const problems = auditIssuesAgainstRepo({
      waivers: [sampleWaiver],
      rowWaivers: [],
      pins: [sampleDefectPin, sampleDecisionPin],
      gates: { G2: "open" },
      issues: issueMap(healthyIssues),
    });
    expect(problems).toEqual([]);
  });

  it("flags G2 mirror mismatch or missing gate label", () => {
    const closedG2 = { ...G2_OPEN, state: "CLOSED" as const };
    expect(
      auditIssuesAgainstRepo({
        waivers: [],
        rowWaivers: [],
        pins: [],
        gates: { G2: "open" },
        issues: issueMap([closedG2]),
      }),
    ).toEqual([expect.stringContaining("disagreeing with docs/gates.json")]);

    expect(
      auditIssuesAgainstRepo({
        waivers: [],
        rowWaivers: [],
        pins: [],
        gates: { G2: "done" },
        issues: issueMap([closedG2]),
      }),
    ).toEqual([]);

    expect(
      auditIssuesAgainstRepo({
        waivers: [],
        rowWaivers: [],
        pins: [],
        gates: { G2: "open" },
        issues: issueMap([makeIssue(G2_MIRROR_ISSUE)]),
      }),
    ).toEqual([expect.stringContaining('lacks the "gate" label')]);
  });

  it("fails when an issue_closed waiver target is closed or unknown", () => {
    const closedProblems = auditIssuesAgainstRepo({
      waivers: [sampleWaiver],
      rowWaivers: [],
      pins: [],
      gates: { G2: "open" },
      issues: issueMap([G2_OPEN, makeIssue(62, { state: "CLOSED" })]),
    });
    expect(closedProblems).toEqual([
      expect.stringContaining("waiver 6.2.adapters has expired (GitHub issue #62 is closed)"),
    ]);

    const missingProblems = auditIssuesAgainstRepo({
      waivers: [sampleWaiver],
      rowWaivers: [],
      pins: [],
      gates: { G2: "open" },
      issues: issueMap([G2_OPEN]),
    });
    expect(missingProblems.some((p) => p.includes("unknown GitHub issue #62"))).toBe(true);
  });

  it("fails when a known-defect pin points to a closed issue or an undecided pin is resolved", () => {
    const closedPin = auditIssuesAgainstRepo({
      waivers: [],
      rowWaivers: [],
      pins: [sampleDefectPin],
      gates: { G2: "open" },
      issues: issueMap([G2_OPEN, makeIssue(65, { state: "CLOSED" })]),
    });
    expect(closedPin).toEqual([expect.stringContaining("references closed issue #65")]);

    const decidedPin = auditIssuesAgainstRepo({
      waivers: [],
      rowWaivers: [],
      pins: [sampleDecisionPin],
      gates: { G2: "open" },
      issues: issueMap([
        G2_OPEN,
        makeIssue(110, { labels: ["kind:decision", "state:ready", "actor:implementer"] }),
      ]),
    });
    expect(decidedPin).toEqual([
      expect.stringContaining("is not an open kind:decision + state:needs-human issue"),
    ]);
  });

  it("fails when an open kind:defect issue has no pin in known-defects.json", () => {
    const problems = auditIssuesAgainstRepo({
      waivers: [],
      rowWaivers: [],
      pins: [],
      gates: { G2: "open" },
      issues: issueMap([
        G2_OPEN,
        makeIssue(78, { labels: ["kind:defect", "state:needs-human", "actor:human"] }),
      ]),
    });
    expect(problems).toEqual([expect.stringContaining("open kind:defect issue #78 has no pin")]);
  });

  it("enforces agent queue labels and blockedBy consistency on open work issues", () => {
    const problems = auditIssuesAgainstRepo({
      waivers: [],
      rowWaivers: [],
      pins: [],
      gates: { G2: "open" },
      issues: issueMap([
        G2_OPEN,
        // Missing state and actor
        makeIssue(200, { labels: ["kind:task"] }),
        // Stale state:blocked (all blockers closed)
        makeIssue(201, {
          labels: ["kind:task", "state:blocked", "actor:implementer"],
          blockedBy: [{ number: 55, state: "CLOSED" }],
        }),
        // Invalid state:ready with open blocker
        makeIssue(202, {
          labels: ["kind:task", "state:ready", "actor:implementer"],
          blockedBy: [{ number: 52, state: "OPEN" }],
        }),
        // Valid state:blocked with open blocker
        makeIssue(203, {
          labels: ["kind:task", "state:blocked", "actor:implementer"],
          blockedBy: [{ number: 52, state: "OPEN" }],
        }),
      ]),
    });
    expect(problems).toEqual([
      expect.stringContaining("#200 must have exactly one actor:* label"),
      expect.stringContaining("#200 must have exactly one state:* label"),
      expect.stringContaining("#201 is labelled state:blocked but has no open GitHub blockedBy"),
      expect.stringContaining("#202 is labelled state:ready but is blocked by open issue(s): #52"),
    ]);
  });
});
