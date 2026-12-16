import { describe, expect, it } from "vitest";
import {
  applyReconcileActions,
  BLOCKED_LABEL,
  type BlockerNode,
  type BoardIssue,
  computeReconcileActions,
  createRestClient,
  G2_ISSUE_NUMBER,
  labelsAfterUnblock,
  NEEDS_OWNER_LABEL,
  type ReconcileAction,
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
  return { number, repository: REPO, state: "OPEN", labels, blockedBy, ...overrides };
}

function plan(issue: BoardIssue, gates: { G2: "open" | "done" } = { G2: "done" }) {
  return computeReconcileActions([issue], { expectedRepo: REPO, gates }).map((a) => ({
    reason: a.reason,
    add: a.add,
    remove: a.remove,
  }));
}

describe("labels after every blocker completes", () => {
  it.each([
    [["kind:task", "blocked"], []],
    [["kind:defect", "blocked"], []],
    [["kind:decision", "blocked"], [NEEDS_OWNER_LABEL]],
  ] as const)("maps %j -> %j", (labels, expected) => {
    expect(labelsAfterUnblock(labels)).toEqual(expected);
  });
});

describe("issue board reconciliation decision table", () => {
  it.each([
    // [name, labels, blockers, expected plan]
    [
      "task, all blockers completed -> remove blocked",
      ["kind:task", "blocked"],
      [blocker(58, "CLOSED"), blocker(124, "CLOSED")],
      [{ reason: "completed", add: [], remove: [BLOCKED_LABEL] }],
    ],
    [
      "defect, all blockers completed -> remove blocked",
      ["kind:defect", "blocked", "needs-live-cf"],
      [blocker(58, "CLOSED")],
      [{ reason: "completed", add: [], remove: [BLOCKED_LABEL] }],
    ],
    [
      "decision, all blockers completed -> needs-owner",
      ["kind:decision", "blocked"],
      [blocker(58, "CLOSED")],
      [{ reason: "completed", add: [NEEDS_OWNER_LABEL], remove: [BLOCKED_LABEL] }],
    ],
    [
      "decision already needs-owner, all blockers completed -> only remove blocked",
      ["kind:decision", "blocked", "needs-owner"],
      [blocker(58, "CLOSED")],
      [{ reason: "completed", add: [], remove: [BLOCKED_LABEL] }],
    ],
    [
      "blocker closed NOT_PLANNED -> needs-owner",
      ["kind:task", "blocked"],
      [blocker(62, "CLOSED", "NOT_PLANNED")],
      [{ reason: "abandoned", add: [NEEDS_OWNER_LABEL], remove: [BLOCKED_LABEL] }],
    ],
    [
      "blocker closed DUPLICATE next to a completed one -> needs-owner",
      ["kind:task", "blocked"],
      [blocker(61, "CLOSED"), blocker(63, "CLOSED", "DUPLICATE")],
      [{ reason: "abandoned", add: [NEEDS_OWNER_LABEL], remove: [BLOCKED_LABEL] }],
    ],
    [
      "blocker closed NOT_PLANNED, needs-owner already there -> only remove blocked",
      ["kind:task", "blocked", "needs-owner"],
      [blocker(62, "CLOSED", "NOT_PLANNED")],
      [{ reason: "abandoned", add: [], remove: [BLOCKED_LABEL] }],
    ],
    [
      "blocker reopened -> blocked again",
      ["kind:task"],
      [blocker(58, "CLOSED"), blocker(59, "OPEN")],
      [{ reason: "reblocked", add: [BLOCKED_LABEL], remove: [] }],
    ],
    [
      "open blocker on a needs-owner issue -> blocked added, needs-owner kept",
      ["kind:decision", "needs-owner"],
      [blocker(59, "OPEN")],
      [{ reason: "reblocked", add: [BLOCKED_LABEL], remove: [] }],
    ],
    [
      "open blocker, already blocked -> nothing",
      ["kind:task", "blocked"],
      [blocker(59, "OPEN")],
      [],
    ],
    ["unblocked, not labelled blocked -> nothing", ["kind:task"], [blocker(58, "CLOSED")], []],
    [
      "abandoned blocker after the owner removed needs-owner -> nothing",
      ["kind:task"],
      [blocker(62, "CLOSED", "NOT_PLANNED")],
      [],
    ],
    [
      "blocked by hand, no blocker links -> remove blocked",
      ["kind:task", "blocked"],
      [],
      [{ reason: "completed", add: [], remove: [BLOCKED_LABEL] }],
    ],
    ["no blockers, no blocked label -> nothing", ["kind:task"], [], []],
    ["epic -> never touched", ["kind:epic", "blocked"], [blocker(58, "CLOSED")], []],
    ["ci-failure alert -> never touched", ["ci-failure", "kind:defect"], [blocker(59, "OPEN")], []],
    ["sdk-drift alert -> never touched", ["sdk-drift", "kind:task"], [blocker(59, "OPEN")], []],
    [
      "untriaged bug report -> never touched",
      ["kind:bug-report", "blocked"],
      [blocker(58, "CLOSED")],
      [],
    ],
  ] as const)("%s", (_name, labels, blockers, expected) => {
    expect(plan(boardIssue(70, labels, blockers))).toEqual(expected);
  });

  it("keeps an issue blocked by local G2 while docs/gates.json says open, and releases it when done", () => {
    const issue = boardIssue(107, ["kind:task", "blocked"], [blocker(G2_ISSUE_NUMBER, "CLOSED")]);
    expect(plan(issue, { G2: "open" })).toEqual([]);
    expect(plan(issue, { G2: "done" })).toEqual([
      { reason: "completed", add: [], remove: [BLOCKED_LABEL] },
    ]);
    const unlabelled = boardIssue(108, ["kind:task"], [blocker(G2_ISSUE_NUMBER, "CLOSED")]);
    const [action] = computeReconcileActions([unlabelled], {
      expectedRepo: REPO,
      gates: { G2: "open" },
    });
    expect(action?.add).toEqual([BLOCKED_LABEL]);
    expect(action?.comment).toContain("G2 is still `open`");
  });

  it("does not treat a foreign-repo #52 as G2", () => {
    const issue = boardIssue(
      205,
      ["kind:task", "blocked"],
      [blocker(G2_ISSUE_NUMBER, "CLOSED", "COMPLETED", "other/repo")],
    );
    expect(plan(issue, { G2: "open" })).toEqual([
      { reason: "completed", add: [], remove: [BLOCKED_LABEL] },
    ]);
  });

  it("skips closed and foreign-repo issues and sorts actions by issue number", () => {
    const actions = computeReconcileActions(
      [
        boardIssue(90, ["kind:task", "blocked"], [blocker(1, "CLOSED")]),
        boardIssue(80, ["kind:task"], [blocker(2, "OPEN")]),
        boardIssue(81, ["kind:task", "blocked"], [], { state: "CLOSED" }),
        boardIssue(82, ["kind:task", "blocked"], [], { repository: "other/repo" }),
      ],
      { expectedRepo: REPO, gates: { G2: "done" } },
    );
    expect(actions.map((a) => a.issue)).toEqual([80, 90]);
  });

  it("names the trigger blocker in the comment", () => {
    const [action] = computeReconcileActions(
      [boardIssue(60, ["kind:decision", "blocked"], [blocker(58, "CLOSED")])],
      { expectedRepo: REPO, gates: { G2: "done" }, triggerIssue: 58 },
    );
    expect(action?.comment).toBe(
      "Blocker #58 closed and no open blockers remain. Added `needs-owner` and removed `blocked`.",
    );
  });
});

describe("applyReconcileActions", () => {
  function fakeGitHub(initial: Record<number, { state?: string; labels: string[] }>) {
    const issues = new Map(
      Object.entries(initial).map(([n, v]) => [
        Number(n),
        { state: v.state ?? "open", labels: new Set(v.labels) },
      ]),
    );
    const writes: string[] = [];
    const comments: string[] = [];
    let failComment = false;
    let failAdd = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const match = /\/issues\/(\d+)(\/.*)?$/.exec(url);
      const issue = match ? issues.get(Number(match[1])) : undefined;
      if (!match || !issue) return new Response("not found", { status: 404 });
      const suffix = match[2] ?? "";
      if (method === "GET" && suffix === "") {
        return new Response(
          JSON.stringify({
            state: issue.state,
            labels: [...issue.labels].map((name) => ({ name })),
          }),
          { status: 200 },
        );
      }
      if (method === "POST" && suffix === "/labels") {
        if (failAdd) return new Response("unavailable", { status: 503 });
        const body = JSON.parse(String(init?.body)) as { labels: string[] };
        writes.push(`#${match[1]} add:${body.labels.join(",")}`);
        for (const l of body.labels) issue.labels.add(l);
        return new Response("[]", { status: 200 });
      }
      if (method === "DELETE" && suffix.startsWith("/labels/")) {
        const name = decodeURIComponent(suffix.slice("/labels/".length));
        writes.push(`#${match[1]} remove:${name}`);
        issue.labels.delete(name);
        return new Response("[]", { status: 200 });
      }
      if (method === "POST" && suffix === "/comments") {
        if (failComment) return new Response("unavailable", { status: 503 });
        comments.push(`#${match[1]} ${(JSON.parse(String(init?.body)) as { body: string }).body}`);
        return new Response("{}", { status: 201 });
      }
      return new Response("not found", { status: 404 });
    };
    return {
      client: createRestClient("kmsbernard", "hapsu", "tok", "https://api.github.com", fetchImpl),
      issues,
      writes,
      comments,
      failComments() {
        failComment = true;
      },
      failAdds() {
        failAdd = true;
      },
    };
  }

  const unblockDecision: ReconcileAction = {
    issue: 60,
    reason: "completed",
    add: [NEEDS_OWNER_LABEL],
    remove: [BLOCKED_LABEL],
    comment: "done",
  };

  it("adds before it removes and keeps unrelated labels", async () => {
    const gh = fakeGitHub({ 60: { labels: ["kind:decision", "blocked", "touches-contract"] } });
    const result = await applyReconcileActions([unblockDecision], gh.client);
    expect(result).toEqual({ applied: [60], skipped: [], errors: [], commentWarnings: [] });
    expect(gh.writes).toEqual(["#60 add:needs-owner", "#60 remove:blocked"]);
    expect([...(gh.issues.get(60)?.labels ?? [])].sort()).toEqual([
      "kind:decision",
      "needs-owner",
      "touches-contract",
    ]);
    expect(gh.comments).toEqual(["#60 done"]);
  });

  it.each([
    ["the issue closed", { state: "closed", labels: ["kind:decision", "blocked"] }],
    ["blocked was removed by hand", { labels: ["kind:decision"] }],
    ["triage relabelled it kind:bug-report", { labels: ["kind:bug-report", "blocked"] }],
  ])("skips without writing when %s since the board read", async (_n, live) => {
    const gh = fakeGitHub({ 60: live });
    const result = await applyReconcileActions([unblockDecision], gh.client);
    expect(result).toMatchObject({ applied: [], skipped: [60], errors: [] });
    expect(gh.writes).toEqual([]);
    expect(gh.comments).toEqual([]);
  });

  it("skips a reblock when blocked is already on the issue", async () => {
    const gh = fakeGitHub({ 61: { labels: ["kind:task", "blocked"] } });
    const result = await applyReconcileActions(
      [{ issue: 61, reason: "reblocked", add: [BLOCKED_LABEL], remove: [], comment: "x" }],
      gh.client,
    );
    expect(result).toMatchObject({ applied: [], skipped: [61] });
    expect(gh.writes).toEqual([]);
  });

  it("reports a failed write as an error and leaves blocked in place", async () => {
    const gh = fakeGitHub({ 60: { labels: ["kind:decision", "blocked"] } });
    gh.failAdds();
    const result = await applyReconcileActions([unblockDecision], gh.client);
    expect(result.applied).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("#60");
    expect(gh.issues.get(60)?.labels.has("blocked")).toBe(true);
  });

  it("keeps the label change when only the comment fails", async () => {
    const gh = fakeGitHub({ 60: { labels: ["kind:decision", "blocked"] } });
    gh.failComments();
    const result = await applyReconcileActions([unblockDecision], gh.client);
    expect(result.applied).toEqual([60]);
    expect(result.errors).toEqual([]);
    expect(result.commentWarnings).toHaveLength(1);
    expect(gh.issues.get(60)?.labels.has("needs-owner")).toBe(true);
  });

  it("writes nothing on a dry run", async () => {
    const gh = fakeGitHub({ 60: { labels: ["kind:decision", "blocked"] } });
    const result = await applyReconcileActions([unblockDecision], gh.client, { dryRun: true });
    expect(result.applied).toEqual([60]);
    expect(gh.writes).toEqual([]);
  });
});
