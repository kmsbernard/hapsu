import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  auditReferencedIssues,
  fetchPrClosingIssues,
  GATES_REL,
  type GraphQLRunner,
  type LiveIssueSummary,
  paginateConnection,
  parseGates,
} from "../src/issue-audit.ts";
import type { KnownDefectPin } from "../src/known-defects.ts";
import type { Waiver } from "../src/spec-trace.ts";
import { repoRoot } from "./repo.ts";

function makeIssue(number: number, overrides: Partial<LiveIssueSummary> = {}): LiveIssueSummary {
  return {
    number,
    state: "OPEN",
    labels: ["kind:task", "state:ready", "actor:implementer"],
    ...overrides,
  };
}

function issueMap(list: readonly LiveIssueSummary[]): Map<number, LiveIssueSummary> {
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

describe("auditReferencedIssues", () => {
  const sampleWaiver: Waiver = {
    id: "6.8.cost",
    reason: "not yet traced",
    issue: 56,
    expires_when: { kind: "issue_closed", issue: 56 },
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
    makeIssue(56),
    makeIssue(65, { labels: ["kind:defect", "state:ready", "actor:implementer"] }),
    makeIssue(110, { labels: ["kind:decision", "state:needs-human", "actor:human"] }),
  ];

  it("passes when all referenced waivers and pins point to open issues", () => {
    expect(
      auditReferencedIssues({
        waivers: [sampleWaiver],
        rowWaivers: [],
        pins: [sampleDefectPin, sampleDecisionPin],
        issues: issueMap(healthyIssues),
      }),
    ).toEqual([]);
  });

  it("allows a fix PR that removes the pin and closes #65 on merge", () => {
    expect(
      auditReferencedIssues({
        waivers: [],
        rowWaivers: [],
        pins: [],
        issues: issueMap(healthyIssues),
        closingIssues: new Set([65]),
      }),
    ).toEqual([]);
  });

  it("fails when a PR closes #56 while retaining #56's waiver (inverse waiver check)", () => {
    const problems = auditReferencedIssues({
      waivers: [sampleWaiver],
      rowWaivers: [],
      pins: [],
      issues: issueMap(healthyIssues),
      closingIssues: new Set([56]),
    });
    expect(problems).toEqual([
      expect.stringContaining("waiver 6.8.cost has expired (this PR closes GitHub issue #56)"),
    ]);
  });

  it("fails when a PR closes #65 while retaining #65's pin", () => {
    const problems = auditReferencedIssues({
      waivers: [],
      rowWaivers: [],
      pins: [sampleDefectPin],
      issues: issueMap(healthyIssues),
      closingIssues: new Set([65]),
    });
    expect(problems).toEqual([
      expect.stringContaining(
        "known-defect pin m10-quarantine-not-visible is stale (this PR closes #65)",
      ),
    ]);
  });

  it("fails when an issue_closed waiver target is already closed or unknown", () => {
    expect(
      auditReferencedIssues({
        waivers: [sampleWaiver],
        rowWaivers: [],
        pins: [],
        issues: issueMap([makeIssue(56, { state: "CLOSED" })]),
      }),
    ).toEqual([expect.stringContaining("GitHub issue #56 is closed")]);

    expect(
      auditReferencedIssues({
        waivers: [sampleWaiver],
        rowWaivers: [],
        pins: [],
        issues: issueMap([]),
      }).some((p) => p.includes("unknown GitHub issue #56")),
    ).toBe(true);
  });

  it("keeps an undecided pin valid across queue states and fails if closed or no longer kind:decision", () => {
    expect(
      auditReferencedIssues({
        waivers: [],
        rowWaivers: [],
        pins: [sampleDefectPin],
        issues: issueMap([makeIssue(65, { state: "CLOSED" })]),
      }),
    ).toEqual([expect.stringContaining("issue #65 is closed")]);

    // An open kind:decision stays valid even under state:blocked or state:deferred
    expect(
      auditReferencedIssues({
        waivers: [],
        rowWaivers: [],
        pins: [sampleDecisionPin],
        issues: issueMap([
          makeIssue(110, { labels: ["kind:decision", "state:blocked", "actor:human"] }),
        ]),
      }),
    ).toEqual([]);

    expect(
      auditReferencedIssues({
        waivers: [],
        rowWaivers: [],
        pins: [sampleDecisionPin],
        issues: issueMap([
          makeIssue(110, { labels: ["kind:task", "state:ready", "actor:implementer"] }),
        ]),
      }),
    ).toEqual([expect.stringContaining("does not carry kind:decision")]);
  });

  it("does not fail on unrelated unlabelled or newly filed defect issues", () => {
    expect(
      auditReferencedIssues({
        waivers: [],
        rowWaivers: [],
        pins: [],
        issues: issueMap([
          makeIssue(300, { labels: [] }),
          makeIssue(301, { labels: ["kind:defect"] }),
        ]),
      }),
    ).toEqual([]);
  });
});

describe("pagination and PR closing-issue transport", () => {
  it("follows cursors to exhaustion and fails on ceiling, missing cursor, or cursor loop", async () => {
    const pages = [
      { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [1, 2] },
      { pageInfo: { hasNextPage: false, endCursor: "c2" }, nodes: [3] },
    ];
    let i = 0;
    expect(
      await paginateConnection(async () => {
        const page = pages[i++];
        if (!page) throw new Error("unexpected page");
        return page;
      }, "test"),
    ).toEqual([1, 2, 3]);

    await expect(
      paginateConnection(
        async () => ({ pageInfo: { hasNextPage: true, endCursor: null }, nodes: [1] }),
        "missing-cursor",
      ),
    ).rejects.toThrow(/missing or repeated cursor/);

    await expect(
      paginateConnection(
        async () => ({ pageInfo: { hasNextPage: true, endCursor: "same" }, nodes: [1] }),
        "loop",
      ),
    ).rejects.toThrow(/missing or repeated cursor/);

    let n = 0;
    await expect(
      paginateConnection(
        async () => ({ pageInfo: { hasNextPage: true, endCursor: `c${++n}` }, nodes: [n] }),
        "ceiling",
        2,
      ),
    ).rejects.toThrow(/exceeded 2-page ceiling/);
  });

  it("reads same-repo closingIssuesReferences and rejects missing PR", async () => {
    const runner: GraphQLRunner = async <T>(
      _q: string,
      vars?: Record<string, unknown>,
    ): Promise<T> => {
      if (vars?.pr === 999) {
        return { repository: { pullRequest: null } } as T;
      }
      return {
        repository: {
          pullRequest: {
            closingIssuesReferences: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                { number: 65, repository: { nameWithOwner: "kmsbernard/hapsu" } },
                { number: 12, repository: { nameWithOwner: "other/repo" } },
              ],
            },
          },
        },
      } as T;
    };

    expect([...(await fetchPrClosingIssues("kmsbernard", "hapsu", 126, runner))]).toEqual([65]);
    await expect(fetchPrClosingIssues("kmsbernard", "hapsu", 999, runner)).rejects.toThrow(
      /Pull request #999 not found/,
    );
  });
});
