import { describe, expect, it } from "vitest";
import {
  applyReconcileActions,
  type BlockerNode,
  type BoardIssue,
  computeReconcileActions,
  createRestClient,
  G2_ISSUE_NUMBER,
  type IssueRestClient,
  type ReconcileAction,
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

  it("promotes completed blockers, demotes reopened blockers, catches abandoned blockers, protects dual-state claims, and scopes G2 to local repo", () => {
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
      // Foreign-repo blocker numbered 52 does NOT trigger Hapsu's G2 gate exception -> state:ready
      boardIssue(
        205,
        ["kind:task", "state:blocked", "actor:implementer"],
        [blocker(G2_ISSUE_NUMBER, "CLOSED", "COMPLETED", "other/repo")],
      ),
      // Blocker closed as NOT_PLANNED on state:blocked -> state:needs-human
      boardIssue(
        64,
        ["kind:task", "state:blocked", "actor:implementer"],
        [blocker(62, "CLOSED", "NOT_PLANNED")],
      ),
      // Blocker closed as DUPLICATE on state:ready -> state:needs-human
      boardIssue(
        66,
        ["kind:task", "state:ready", "actor:implementer"],
        [blocker(61, "CLOSED", "DUPLICATE")],
      ),
      // Reopened blocker on state:ready -> demote back to state:blocked
      boardIssue(92, ["kind:task", "state:ready", "actor:implementer"], [blocker(91, "OPEN")]),
      // Independent state:needs-human hold is preserved even if a dependency reopens
      boardIssue(
        73,
        ["kind:task", "state:needs-human", "actor:implementer"],
        [blocker(91, "OPEN")],
      ),
      // Two state labels including protected state:in-progress -> protected by presence, NEVER touched
      boardIssue(
        88,
        ["kind:task", "state:ready", "state:in-progress", "actor:implementer"],
        [blocker(86, "OPEN")],
      ),
      // Two non-protected states left from an interrupted DELETE -> cleaned up cleanly to state:ready
      boardIssue(
        95,
        ["kind:task", "state:blocked", "state:ready", "actor:implementer"],
        [blocker(94, "CLOSED")],
      ),
      // Missing state:* label with completed blocker -> recover to state:ready
      boardIssue(96, ["kind:task", "actor:implementer"], [blocker(94, "CLOSED")]),
      // Foreign repository candidate -> ignored
      boardIssue(15, ["kind:task", "state:blocked", "actor:implementer"], [blocker(10, "CLOSED")], {
        repository: "other/repo",
      }),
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
      [95, "state:ready"],
      [96, "state:ready"],
      [205, "state:ready"],
    ]);
    expect(actions.find((a) => a.issue === 64)?.comment).toContain("NOT_PLANNED");
    expect(actions.find((a) => a.issue === 66)?.comment).toContain("DUPLICATE");

    const m3Issue = board[1];
    if (!m3Issue) throw new Error("missing #107 fixture");
    const afterG2 = computeReconcileActions([m3Issue], {
      expectedRepo: REPO,
      gates: { G2: "done" },
    });
    expect(afterG2.map((a) => [a.issue, a.targetState])).toEqual([[107, "state:needs-human"]]);
  });

  it("preserves concurrent claim and unrelated label added between GET and POST via targeted add/remove + rollback", async () => {
    // Production REST client backed by an in-memory GitHub transport that simulates
    // an agent claiming the issue and adding `needs-live-cf` between the pre-write GET and POST /labels.
    const labels = new Set(["kind:task", "state:ready", "actor:implementer"]);
    const comments: string[] = [];
    let getCount = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/issues/92")) {
        getCount++;
        const snapshot = [...labels].map((name) => ({ name }));
        // Interleave concurrent edit right after the first GET returns!
        if (getCount === 1) {
          labels.delete("state:ready");
          labels.add("state:in-progress");
          labels.add("needs-live-cf");
        }
        return new Response(JSON.stringify({ state: "open", labels: snapshot }), { status: 200 });
      }
      if (method === "POST" && url.endsWith("/issues/92/labels")) {
        const body = JSON.parse(String(init?.body)) as { labels: string[] };
        for (const l of body.labels) labels.add(l);
        return new Response("[]", { status: 200 });
      }
      if (method === "DELETE" && url.includes("/issues/92/labels/")) {
        const name = decodeURIComponent(url.split("/labels/")[1] ?? "");
        labels.delete(name);
        return new Response("[]", { status: 200 });
      }
      if (method === "POST" && url.endsWith("/issues/92/comments")) {
        const body = JSON.parse(String(init?.body)) as { body: string };
        comments.push(body.body);
        return new Response("{}", { status: 201 });
      }
      return new Response("not found", { status: 404 });
    };

    const client = createRestClient(
      "kmsbernard",
      "hapsu",
      "tok",
      "https://api.github.com",
      mockFetch,
    );
    const action: ReconcileAction = {
      issue: 92,
      reason: "reblocked",
      expectedStates: ["state:ready"],
      targetState: "state:blocked",
      comment: "Re-blocked on #91.",
    };

    const result = await applyReconcileActions([action], client);
    expect(result.applied).toEqual([]);
    expect(result.skipped).toEqual([92]);
    expect(result.errors).toEqual([]);
    expect(comments).toEqual([]);
    // Concurrent claim AND unrelated label are 100% preserved, and state:blocked was rolled back!
    expect([...labels].sort()).toEqual([
      "actor:implementer",
      "kind:task",
      "needs-live-cf",
      "state:in-progress",
    ]);
  });

  it("recomputes completed-promotion destination in both directions, survives 503, and isolates comment failures", async () => {
    const store = new Map<number, { state: string; labels: Set<string>; comments: string[] }>([
      // Normal unblock (hits 503 once on POST, keeps state:blocked intact, succeeds on retry)
      [
        60,
        {
          state: "open",
          labels: new Set(["kind:task", "state:blocked", "actor:implementer", "touches-contract"]),
          comments: [],
        },
      ],
      // Fresh GET shows actor changed human -> implementer: must recompute to state:ready!
      [
        61,
        {
          state: "open",
          labels: new Set(["kind:task", "state:blocked", "actor:implementer"]),
          comments: [],
        },
      ],
      // Fresh GET shows actor changed implementer -> human: must recompute to state:needs-human!
      [
        62,
        {
          state: "open",
          labels: new Set(["kind:task", "state:blocked", "actor:human"]),
          comments: [],
        },
      ],
      // Fresh GET shows PM set state:deferred: skipped!
      [
        63,
        {
          state: "open",
          labels: new Set(["kind:task", "state:deferred", "actor:mac"]),
          comments: [],
        },
      ],
      // Label transition succeeds, comment fails: still counted as applied with warning
      [
        64,
        {
          state: "open",
          labels: new Set(["kind:task", "state:blocked", "actor:pm"]),
          comments: [],
        },
      ],
    ]);

    let fail60Once = true;
    const client: IssueRestClient = {
      async getIssue(num) {
        const entry = store.get(num);
        if (!entry) throw new Error("missing");
        return { state: entry.state, labels: [...entry.labels] };
      },
      async addLabels(num, labels) {
        if (num === 60 && fail60Once) {
          fail60Once = false;
          throw new Error("GitHub REST POST /labels failed (503)");
        }
        const entry = store.get(num);
        if (!entry) throw new Error("missing");
        for (const l of labels) entry.labels.add(l);
      },
      async removeLabel(num, label) {
        store.get(num)?.labels.delete(label);
      },
      async postComment(num, body) {
        if (num === 64) throw new Error("GitHub REST comment failed (503)");
        store.get(num)?.comments.push(body);
      },
    };

    const actions: ReconcileAction[] = [
      {
        issue: 60,
        reason: "completed",
        expectedStates: ["state:blocked"],
        targetState: "state:ready",
        comment: "ok 60",
      },
      // Originally planned for actor:human (state:needs-human), but fresh GET has actor:implementer
      {
        issue: 61,
        reason: "completed",
        expectedStates: ["state:blocked"],
        targetState: "state:needs-human",
        comment: "ok 61",
      },
      // Originally planned for actor:implementer (state:ready), but fresh GET has actor:human
      {
        issue: 62,
        reason: "completed",
        expectedStates: ["state:blocked"],
        targetState: "state:ready",
        comment: "ok 62",
      },
      {
        issue: 63,
        reason: "completed",
        expectedStates: ["state:blocked"],
        targetState: "state:ready",
        comment: "ok 63",
      },
      {
        issue: 64,
        reason: "completed",
        expectedStates: ["state:blocked"],
        targetState: "state:ready",
        comment: "ok 64",
      },
    ];

    const first = await applyReconcileActions(actions, client);
    expect(first.applied).toEqual([61, 62, 64]);
    expect(first.skipped).toEqual([63]);
    expect(first.errors).toEqual([expect.stringContaining("#60")]);
    expect(first.commentWarnings).toEqual([expect.stringContaining("#64 comment failed")]);
    expect([...(store.get(60)?.labels ?? [])]).toContain("state:blocked");
    expect([...(store.get(61)?.labels ?? [])].sort()).toEqual([
      "actor:implementer",
      "kind:task",
      "state:ready",
    ]);
    expect([...(store.get(62)?.labels ?? [])].sort()).toEqual([
      "actor:human",
      "kind:task",
      "state:needs-human",
    ]);
    expect([...(store.get(63)?.labels ?? [])]).toContain("state:deferred");
    expect([...(store.get(64)?.labels ?? [])].sort()).toEqual([
      "actor:pm",
      "kind:task",
      "state:ready",
    ]);

    // Retry pass: #60 succeeds preserving touches-contract; #61/#62/#64 idempotently skipped
    const retry = await applyReconcileActions(actions, client);
    expect(retry.applied).toEqual([60]);
    expect(retry.skipped).toEqual([61, 62, 63, 64]);
    expect(retry.errors).toEqual([]);
    expect([...(store.get(60)?.labels ?? [])].sort()).toEqual([
      "actor:implementer",
      "kind:task",
      "state:ready",
      "touches-contract",
    ]);
  });

  it("recovers partial state:needs-human + state:ready after a 503 on abandoned blocker transition", async () => {
    const labels = new Set(["kind:task", "state:ready", "actor:implementer"]);
    let failDeleteOnce = true;

    const client: IssueRestClient = {
      async getIssue() {
        return { state: "open", labels: [...labels] };
      },
      async addLabels(_num, added) {
        for (const l of added) labels.add(l);
      },
      async removeLabel(_num, label) {
        if (failDeleteOnce) {
          failDeleteOnce = false;
          throw new Error("GitHub REST DELETE failed (503)");
        }
        labels.delete(label);
      },
      async postComment() {},
    };

    const makeBoard = (): BoardIssue[] => [
      boardIssue(66, [...labels], [blocker(61, "CLOSED", "NOT_PLANNED")]),
    ];

    // Pass 1: POST state:needs-human succeeds, DELETE state:ready fails with 503 -> dual state remains
    const firstActions = computeReconcileActions(makeBoard(), {
      expectedRepo: REPO,
      gates: { G2: "open" },
    });
    const first = await applyReconcileActions(firstActions, client);
    expect(first.errors).toEqual([expect.stringContaining("#66")]);
    expect([...labels].sort()).toEqual([
      "actor:implementer",
      "kind:task",
      "state:needs-human",
      "state:ready",
    ]);

    // Pass 2 (fresh sweep): planner detects partial state:needs-human + state:ready and cleans up state:ready
    const secondActions = computeReconcileActions(makeBoard(), {
      expectedRepo: REPO,
      gates: { G2: "open" },
    });
    expect(secondActions.map((a) => [a.issue, a.targetState])).toEqual([[66, "state:needs-human"]]);
    const second = await applyReconcileActions(secondActions, client);
    expect(second.applied).toEqual([66]);
    expect(second.errors).toEqual([]);
    expect([...labels].sort()).toEqual(["actor:implementer", "kind:task", "state:needs-human"]);
  });

  it("preserves source state if target disappears before second GET and rolls back if actor changes before second GET", async () => {
    // Scenario A: target state:ready disappears before second GET -> source state:blocked MUST NOT be deleted
    const labelsA = new Set(["kind:task", "state:blocked", "actor:implementer"]);
    let getA = 0;
    const clientA: IssueRestClient = {
      async getIssue() {
        getA++;
        if (getA === 2) labelsA.delete("state:ready");
        return { state: "open", labels: [...labelsA] };
      },
      async addLabels(_n, added) {
        for (const l of added) labelsA.add(l);
      },
      async removeLabel(_n, label) {
        labelsA.delete(label);
      },
      async postComment() {},
    };
    const resA = await applyReconcileActions(
      [
        {
          issue: 70,
          reason: "completed",
          expectedStates: ["state:blocked"],
          targetState: "state:ready",
          comment: "ready",
        },
      ],
      clientA,
    );
    expect(resA.applied).toEqual([]);
    expect(resA.skipped).toEqual([70]);
    expect([...labelsA].sort()).toEqual(["actor:implementer", "kind:task", "state:blocked"]);

    // Scenario B: actor changes human -> implementer between first GET and second GET ->
    // state:needs-human is rolled back so issue is not stranded in human queue
    const labelsB = new Set(["kind:task", "state:blocked", "actor:human"]);
    let getB = 0;
    const clientB: IssueRestClient = {
      async getIssue() {
        getB++;
        if (getB === 2) {
          labelsB.delete("actor:human");
          labelsB.add("actor:implementer");
        }
        return { state: "open", labels: [...labelsB] };
      },
      async addLabels(_n, added) {
        for (const l of added) labelsB.add(l);
      },
      async removeLabel(_n, label) {
        labelsB.delete(label);
      },
      async postComment() {},
    };
    const resB = await applyReconcileActions(
      [
        {
          issue: 71,
          reason: "completed",
          expectedStates: ["state:blocked"],
          targetState: "state:needs-human",
          comment: "needs human",
        },
      ],
      clientB,
    );
    expect(resB.applied).toEqual([]);
    expect(resB.skipped).toEqual([71]);
    expect([...labelsB].sort()).toEqual(["actor:implementer", "kind:task", "state:blocked"]);

    // Scenario C: combined actor reassignment + explicit standalone state:needs-human hold
    // starting from EITHER state:blocked OR no initial state -> MUST preserve hold across sweeps!
    for (const initialStates of [["state:blocked"], []] as const) {
      const labelsC = new Set(["kind:task", ...initialStates, "actor:human"]);
      let getC = 0;
      const mockFetchC: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url.endsWith("/issues/72")) {
          getC++;
          const snap = [...labelsC].map((name) => ({ name }));
          if (getC === 1) {
            labelsC.delete("actor:human");
            labelsC.delete("state:blocked");
            labelsC.add("actor:implementer");
            labelsC.add("state:needs-human");
            labelsC.add("needs-live-cf");
          }
          return new Response(JSON.stringify({ state: "open", labels: snap }), { status: 200 });
        }
        if (method === "POST" && url.endsWith("/issues/72/labels")) {
          const body = JSON.parse(String(init?.body)) as { labels: string[] };
          for (const l of body.labels) labelsC.add(l);
          return new Response("[]", { status: 200 });
        }
        if (method === "DELETE" && url.includes("/issues/72/labels/")) {
          const name = decodeURIComponent(url.split("/labels/")[1] ?? "");
          labelsC.delete(name);
          return new Response("[]", { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };
      const clientC = createRestClient(
        "kmsbernard",
        "hapsu",
        "tok",
        "https://api.github.com",
        mockFetchC,
      );
      const resC = await applyReconcileActions(
        [
          {
            issue: 72,
            reason: "completed",
            expectedStates: [...initialStates],
            targetState: "state:needs-human",
            comment: "needs human",
          },
        ],
        clientC,
      );
      expect(resC.applied).toEqual([]);
      expect(resC.skipped).toEqual([72]);
      expect([...labelsC].sort()).toEqual([
        "actor:implementer",
        "kind:task",
        "needs-live-cf",
        "state:needs-human",
      ]);

      // Next sweep must preserve the standalone state:needs-human hold (zero actions)
      const nextSweep = computeReconcileActions(
        [boardIssue(72, [...labelsC], [blocker(60, "CLOSED")])],
        { expectedRepo: REPO, gates: { G2: "open" } },
      );
      expect(nextSweep).toEqual([]);
    }
  });
});
