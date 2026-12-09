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

function blocker(
  number: number,
  state: "OPEN" | "CLOSED",
  stateReason: string | null = state === "CLOSED" ? "COMPLETED" : null,
  repository = REPO,
): BlockerNode {
  return { number, repository, state, stateReason };
}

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

  it("promotes completed blockers, demotes reopened blockers, catches abandoned blockers on ready issues, and scopes G2 to local repo", () => {
    const board: BoardIssue[] = [
      // All blockers COMPLETED -> state:ready
      boardIssue(
        60,
        ["kind:task", "state:blocked", "actor:implementer"],
        [blocker(58, "CLOSED"), blocker(124, "CLOSED")],
      ),
      // Human gate blocked by local #52 while docs/gates.json G2=open -> stays blocked
      boardIssue(
        107,
        ["kind:task", "state:blocked", "actor:human", "gate"],
        [blocker(G2_ISSUE_NUMBER, "CLOSED"), blocker(57, "CLOSED")],
      ),
      // Foreign-repo blocker numbered 52 does NOT trigger Hapsu's G2 gate exception -> promotes to state:ready
      boardIssue(
        205,
        ["kind:task", "state:blocked", "actor:implementer"],
        [blocker(G2_ISSUE_NUMBER, "CLOSED", "COMPLETED", "other/repo")],
      ),
      // Blocker closed as NOT_PLANNED on a state:blocked issue -> state:needs-human
      boardIssue(
        64,
        ["kind:task", "state:blocked", "actor:implementer"],
        [blocker(62, "CLOSED", "NOT_PLANNED")],
      ),
      // Blocker closed as DUPLICATE on an already state:ready issue -> state:needs-human
      boardIssue(
        66,
        ["kind:task", "state:ready", "actor:implementer"],
        [blocker(61, "CLOSED", "DUPLICATE")],
      ),
      // Reopened blocker on a state:ready issue -> demote back to state:blocked
      boardIssue(92, ["kind:task", "state:ready", "actor:implementer"], [blocker(91, "OPEN")]),
      // Independent state:needs-human hold is preserved even if a dependency reopens
      boardIssue(
        73,
        ["kind:task", "state:needs-human", "actor:implementer"],
        [blocker(91, "OPEN")],
      ),
      // Missing state:* label with completed blocker -> recover to state:ready
      boardIssue(96, ["kind:task", "actor:implementer"], [blocker(94, "CLOSED")]),
      // Foreign repository candidate -> ignored
      boardIssue(15, ["kind:task", "state:blocked", "actor:implementer"], [blocker(10, "CLOSED")], {
        repository: "other/repo",
      }),
      // Active in-progress claim -> never overwritten
      boardIssue(
        88,
        ["kind:task", "state:in-progress", "actor:implementer"],
        [blocker(86, "OPEN")],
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
      [66, "state:needs-human"],
      [92, "state:blocked"],
      [96, "state:ready"],
      [205, "state:ready"],
    ]);
    expect(actions.find((a) => a.issue === 64)?.comment).toContain("NOT_PLANNED");
    expect(actions.find((a) => a.issue === 66)?.comment).toContain("DUPLICATE");

    // Once docs/gates.json records G2="done", #107 promotes to state:needs-human
    const m3Issue = board[1];
    if (!m3Issue) throw new Error("missing #107 fixture");
    const afterG2 = computeReconcileActions([m3Issue], {
      expectedRepo: REPO,
      gates: { G2: "done" },
    });
    expect(afterG2.map((a) => [a.issue, a.targetState])).toEqual([[107, "state:needs-human"]]);
  });

  it("enforces fromState CAS guard, rechecks actor/kind on fresh GET, isolates 503s, and separates comment failures", async () => {
    const store = new Map<number, { state: string; labels: string[]; comments: string[] }>([
      [
        60,
        {
          state: "open",
          labels: ["kind:task", "state:blocked", "actor:implementer", "touches-contract"],
          comments: [],
        },
      ],
      // Concurrently claimed in-progress -> must skip
      [
        61,
        {
          state: "open",
          labels: ["kind:task", "state:in-progress", "actor:implementer"],
          comments: [],
        },
      ],
      // Concurrently deferred by PM -> must skip (never overwrite with state:ready)
      [62, { state: "open", labels: ["kind:task", "state:deferred", "actor:mac"], comments: [] }],
      // Concurrently placed on human hold -> must skip
      [
        63,
        { state: "open", labels: ["kind:task", "state:needs-human", "actor:mac"], comments: [] },
      ],
      // Concurrently changed to actor:human -> must skip (never produce actor:human + state:ready)
      [64, { state: "open", labels: ["kind:task", "state:blocked", "actor:human"], comments: [] }],
      // Label PATCH succeeds, comment POST fails -> still counted as applied with warning
      [65, { state: "open", labels: ["kind:task", "state:blocked", "actor:pm"], comments: [] }],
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
        if (num === 65) throw new Error("GitHub REST comment failed (503)");
        store.get(num)?.comments.push(body);
      },
    };

    const actions = [60, 61, 62, 63, 64, 65].map((issue) => ({
      issue,
      fromState: "state:blocked",
      targetState: "state:ready" as const,
      comment: `ok ${issue}`,
    }));

    const first = await applyReconcileActions(actions, client);
    expect(first.applied).toEqual([65]);
    expect(first.skipped).toEqual([61, 62, 63, 64]);
    expect(first.errors).toEqual([expect.stringContaining("#60")]);
    expect(first.commentWarnings).toEqual([expect.stringContaining("#65 comment failed")]);
    expect(store.get(60)?.labels).toContain("state:blocked");
    expect(store.get(62)?.labels).toContain("state:deferred");
    expect(store.get(63)?.labels).toContain("state:needs-human");
    expect(store.get(64)?.labels).toContain("state:blocked");
    expect(store.get(65)?.labels).toEqual(["kind:task", "actor:pm", "state:ready"]);

    // Retry pass: #60 now succeeds atomically preserving touches-contract; #65 is skipped because liveState !== fromState
    const retry = await applyReconcileActions(actions, client);
    expect(retry.applied).toEqual([60]);
    expect(retry.skipped).toEqual([61, 62, 63, 64, 65]);
    expect(retry.errors).toEqual([]);
    expect(retry.commentWarnings).toEqual([]);
    expect(store.get(60)?.labels).toEqual([
      "kind:task",
      "actor:implementer",
      "touches-contract",
      "state:ready",
    ]);
  });
});
