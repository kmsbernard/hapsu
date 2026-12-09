import { describe, expect, it } from "vitest";
import {
  applyReconcileActions,
  type BlockerNode,
  type BoardIssue,
  computeReconcileActions,
  G2_ISSUE_NUMBER,
  type IssueRestClient,
  targetStateAfterUnblock,
} from "../src/issue-unblock.ts";

const REPO = "kmsbernard/hapsu";

function boardIssue(
  number: number,
  labels: readonly string[],
  blockedBy: readonly BlockerNode[],
  overrides: Partial<BoardIssue> = {},
): BoardIssue {
  return {
    number,
    repository: REPO,
    state: "OPEN",
    labels,
    blockedBy,
    ...overrides,
  };
}

describe("issue queue reconciliation", () => {
  it.each([
    [["kind:task", "state:blocked", "actor:implementer"], "state:ready"],
    [["kind:task", "state:blocked", "actor:mac"], "state:ready"],
    [["kind:task", "state:blocked", "actor:pm"], "state:ready"],
    [["kind:task", "state:blocked", "actor:human"], "state:needs-human"],
    [["kind:task", "state:blocked", "actor:human", "gate"], "state:needs-human"],
    [["kind:decision", "state:blocked", "actor:pm"], "state:needs-human"],
  ] as const)("maps %j -> %s", (labels, expected) => {
    expect(targetStateAfterUnblock(labels)).toBe(expected);
  });

  it("promotes completed blockers, demotes reopened blockers, and respects G2 authority and NOT_PLANNED", () => {
    const board: BoardIssue[] = [
      // All blockers COMPLETED -> state:ready
      boardIssue(
        60,
        ["kind:task", "state:blocked", "actor:implementer"],
        [
          { number: 58, state: "CLOSED", stateReason: "COMPLETED" },
          { number: 124, state: "CLOSED", stateReason: "COMPLETED" },
        ],
      ),
      // Human gate with all blockers COMPLETED (and G2=open!) -> stays blocked because G2 is open in docs/gates.json
      boardIssue(
        107,
        ["kind:task", "state:blocked", "actor:human", "gate"],
        [
          { number: G2_ISSUE_NUMBER, state: "CLOSED", stateReason: "COMPLETED" },
          { number: 57, state: "CLOSED", stateReason: "COMPLETED" },
        ],
      ),
      // Blocker closed as NOT_PLANNED -> route to state:needs-human (not state:ready)
      boardIssue(
        64,
        ["kind:task", "state:blocked", "actor:implementer"],
        [{ number: 62, state: "CLOSED", stateReason: "NOT_PLANNED" }],
      ),
      // Reopened blocker on a state:ready issue -> demote back to state:blocked
      boardIssue(
        92,
        ["kind:task", "state:ready", "actor:implementer"],
        [{ number: 91, state: "OPEN", stateReason: null }],
      ),
      // Missing state:* label (partial state recovery) with completed blocker -> recover to state:ready
      boardIssue(
        96,
        ["kind:task", "actor:implementer"],
        [{ number: 94, state: "CLOSED", stateReason: "COMPLETED" }],
      ),
      // Foreign repository candidate -> ignored
      boardIssue(
        15,
        ["kind:task", "state:blocked", "actor:implementer"],
        [{ number: 10, state: "CLOSED", stateReason: "COMPLETED" }],
        { repository: "other/repo" },
      ),
      // Already in-progress -> never overwritten
      boardIssue(
        88,
        ["kind:task", "state:in-progress", "actor:implementer"],
        [{ number: 86, state: "OPEN", stateReason: null }],
      ),
    ];

    const actions = computeReconcileActions(board, {
      expectedRepo: REPO,
      gates: { G2: "open" },
      triggerIssue: 124,
    });

    expect(actions.map((a) => [a.issue, a.targetState])).toEqual([
      [60, "state:ready"],
      [64, "state:needs-human"],
      [92, "state:blocked"],
      [96, "state:ready"],
    ]);
    expect(actions.find((a) => a.issue === 64)?.comment).toContain("NOT_PLANNED");

    // Once docs/gates.json records G2="done", #107 promotes to state:needs-human
    const m3Issue = board[1];
    if (!m3Issue) throw new Error("missing #107 fixture");
    const afterG2 = computeReconcileActions([m3Issue], {
      expectedRepo: REPO,
      gates: { G2: "done" },
    });
    expect(afterG2.map((a) => [a.issue, a.targetState])).toEqual([[107, "state:needs-human"]]);
  });

  it("applies atomic PATCH preserving unrelated labels, skips concurrent claims, and survives 503 mid-batch", async () => {
    const store = new Map<number, { state: string; labels: string[]; comments: string[] }>([
      [
        60,
        {
          state: "open",
          labels: ["kind:task", "state:blocked", "actor:implementer", "touches-contract"],
          comments: [],
        },
      ],
      [
        61,
        {
          state: "open",
          labels: ["kind:task", "state:in-progress", "actor:implementer"],
          comments: [],
        },
      ],
      [62, { state: "open", labels: ["kind:task", "state:blocked", "actor:pm"], comments: [] }],
    ]);

    let fail60Once = true;
    const client: IssueRestClient = {
      async getIssue(num) {
        const entry = store.get(num);
        if (!entry) throw new Error("missing");
        return { state: entry.state, labels: [...entry.labels] };
      },
      async patchLabels(num, labels) {
        if (num === 60 && fail60Once) {
          fail60Once = false;
          throw new Error("GitHub REST PATCH failed (503)");
        }
        const entry = store.get(num);
        if (!entry) throw new Error("missing");
        entry.labels = [...labels];
      },
      async postComment(num, body) {
        store.get(num)?.comments.push(body);
      },
    };

    const actions = [
      {
        issue: 60,
        fromState: "state:blocked",
        targetState: "state:ready" as const,
        comment: "ok 60",
      },
      {
        issue: 61,
        fromState: "state:blocked",
        targetState: "state:ready" as const,
        comment: "ok 61",
      },
      {
        issue: 62,
        fromState: "state:blocked",
        targetState: "state:ready" as const,
        comment: "ok 62",
      },
    ];

    // First pass: #60 hits 503 (keeps its original state:blocked label intact!), #61 skipped (concurrent claim), #62 succeeds
    const first = await applyReconcileActions(actions, client);
    expect(first.applied).toEqual([62]);
    expect(first.skipped).toEqual([61]);
    expect(first.errors).toEqual([expect.stringContaining("#60")]);
    expect(store.get(60)?.labels).toContain("state:blocked");
    expect(store.get(61)?.labels).toContain("state:in-progress");
    expect(store.get(62)?.labels).toEqual(["kind:task", "actor:pm", "state:ready"]);

    // Retry pass: #60 now succeeds atomically preserving touches-contract, #62 is idempotently skipped
    const retry = await applyReconcileActions(actions, client);
    expect(retry.applied).toEqual([60]);
    expect(retry.skipped).toEqual([61, 62]);
    expect(retry.errors).toEqual([]);
    expect(store.get(60)?.labels).toEqual([
      "kind:task",
      "actor:implementer",
      "touches-contract",
      "state:ready",
    ]);
  });
});
