import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  applyReconcileActions,
  computeReconcileActions,
  createRestClient,
  type ReconcileAction,
  TRIAGE_ONLY_LABELS,
} from "../src/issue-unblock.ts";
import { repoRoot } from "./repo.ts";

const TEMPLATE_DIR = path.join(repoRoot, ".github/ISSUE_TEMPLATE");
const REPO = "kmsbernard/hapsu";

function templateLabels(file: string): string[] {
  const doc = parse(readFileSync(path.join(TEMPLATE_DIR, file), "utf8")) as { labels?: unknown };
  return Array.isArray(doc.labels) ? doc.labels.map(String) : [];
}

describe("external bug-report intake", () => {
  const labels = templateLabels("bug-report.yml");

  it("uses only the triage label, never a state:* or actor:* label", () => {
    expect(labels).toEqual(["kind:bug-report"]);
    expect(labels.filter((l) => l.startsWith("state:") || l.startsWith("actor:"))).toEqual([]);
    expect(labels.every((l) => TRIAGE_ONLY_LABELS.has(l))).toBe(true);
  });

  it("is the only template whose labels are triage-only", () => {
    const files = readdirSync(TEMPLATE_DIR).filter((f) => f.endsWith(".yml") && f !== "config.yml");
    const triageOnly = files.filter((f) =>
      templateLabels(f).some((l) => TRIAGE_ONLY_LABELS.has(l)),
    );
    expect(triageOnly).toEqual(["bug-report.yml"]);
  });

  it.each([
    ["no state, completed blocker", [], [{ state: "CLOSED", stateReason: "COMPLETED" }]],
    ["no state, open blocker", [], [{ state: "OPEN", stateReason: null }]],
    ["no state, abandoned blocker", [], [{ state: "CLOSED", stateReason: "NOT_PLANNED" }]],
    ["no state, no blockers", [], []],
    [
      "state:blocked added by hand, completed blocker",
      ["state:blocked"],
      [{ state: "CLOSED", stateReason: "COMPLETED" }],
    ],
    [
      "actor:implementer added by hand, completed blocker",
      ["actor:implementer"],
      [{ state: "CLOSED", stateReason: "COMPLETED" }],
    ],
  ] as const)("is never reconciled into a queue (%s)", (_name, extra, blockers) => {
    const actions = computeReconcileActions(
      [
        {
          number: 500,
          repository: REPO,
          state: "OPEN",
          labels: [...labels, ...extra],
          blockedBy: blockers.map((b, i) => ({ number: 400 + i, repository: REPO, ...b })),
        },
      ],
      { expectedRepo: REPO, gates: { G2: "done" } },
    );
    expect(actions).toEqual([]);
  });

  it("is reconciled normally once triage replaces kind:bug-report with kind:defect", () => {
    const actions = computeReconcileActions(
      [
        {
          number: 500,
          repository: REPO,
          state: "OPEN",
          labels: ["kind:defect", "state:blocked", "actor:implementer"],
          blockedBy: [{ number: 400, repository: REPO, state: "CLOSED", stateReason: "COMPLETED" }],
        },
      ],
      { expectedRepo: REPO, gates: { G2: "done" } },
    );
    expect(actions.map((a) => a.targetState)).toEqual(["state:ready"]);
  });

  it("routes security reports to private advisories and keeps blank issues off", () => {
    const config = parse(readFileSync(path.join(TEMPLATE_DIR, "config.yml"), "utf8")) as {
      blank_issues_enabled: boolean;
      contact_links: { url: string }[];
    };
    expect(config.blank_issues_enabled).toBe(false);
    expect(config.contact_links.map((c) => c.url)).toContain(
      "https://github.com/kmsbernard/hapsu/security/advisories/new",
    );
  });

  describe("concurrent kind:bug-report labelling during applyReconcileActions", () => {
    type Interleave = "before-first-get" | "between-get-and-post";

    async function run(
      initial: readonly string[],
      expectedStates: string[],
      when: Interleave,
      plan: Pick<ReconcileAction, "reason" | "targetState"> = {
        reason: "completed",
        targetState: "state:ready",
      },
    ) {
      const labels = new Set(initial);
      const comments: string[] = [];
      const writes: string[] = [];
      let getCount = 0;
      if (when === "before-first-get") labels.add("kind:bug-report");

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url.endsWith("/issues/500")) {
          getCount++;
          const snapshot = [...labels].map((name) => ({ name }));
          if (when === "between-get-and-post" && getCount === 1) labels.add("kind:bug-report");
          return new Response(JSON.stringify({ state: "open", labels: snapshot }), { status: 200 });
        }
        if (method === "POST" && url.endsWith("/issues/500/labels")) {
          const body = JSON.parse(String(init?.body)) as { labels: string[] };
          writes.push(`add:${body.labels.join(",")}`);
          for (const l of body.labels) labels.add(l);
          return new Response("[]", { status: 200 });
        }
        if (method === "DELETE" && url.includes("/issues/500/labels/")) {
          const name = decodeURIComponent(url.split("/labels/")[1] ?? "");
          writes.push(`remove:${name}`);
          labels.delete(name);
          return new Response("[]", { status: 200 });
        }
        if (method === "POST" && url.endsWith("/issues/500/comments")) {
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
        issue: 500,
        ...plan,
        expectedStates,
        comment: `Automatically moved to \`${plan.targetState}\`.`,
      };
      const result = await applyReconcileActions([action], client);
      return { result, labels: [...labels].sort(), comments, writes };
    }

    it.each([
      ["report with no state/actor labels", [], []],
      ["blocked task", ["kind:task", "state:blocked", "actor:implementer"], ["state:blocked"]],
    ] as const)(
      "skips before any write when labelled before the first GET (%s)",
      async (_n, initial, expected) => {
        const out = await run(initial, [...expected], "before-first-get");
        expect(out.result).toMatchObject({ applied: [], skipped: [500], errors: [] });
        expect(out.writes).toEqual([]);
        expect(out.comments).toEqual([]);
        expect(out.labels).toEqual([...initial, "kind:bug-report"].sort());
      },
    );

    it.each([
      ["report with no state/actor labels", [], []],
      ["blocked task", ["kind:task", "state:blocked", "actor:implementer"], ["state:blocked"]],
    ] as const)(
      "rolls back only its own label when labelled between GET and POST (%s)",
      async (_n, initial, expected) => {
        const out = await run(initial, [...expected], "between-get-and-post");
        expect(out.result).toMatchObject({ applied: [], skipped: [500], errors: [] });
        expect(out.writes).toEqual(["add:state:ready", "remove:state:ready"]);
        expect(out.comments).toEqual([]);
        expect(out.labels).toEqual([...initial, "kind:bug-report"].sort());
      },
    );

    it("rolls back its own state:needs-human on a report with no prior labels and a NOT_PLANNED blocker", async () => {
      const board = computeReconcileActions(
        [
          {
            number: 500,
            repository: REPO,
            state: "OPEN",
            labels: [],
            blockedBy: [
              { number: 400, repository: REPO, state: "CLOSED", stateReason: "NOT_PLANNED" },
            ],
          },
        ],
        { expectedRepo: REPO, gates: { G2: "done" } },
      );
      expect(board.map((a) => [a.reason, a.targetState, a.expectedStates])).toEqual([
        ["abandoned", "state:needs-human", []],
      ]);
      const out = await run([], [], "between-get-and-post", {
        reason: "abandoned",
        targetState: "state:needs-human",
      });
      expect(out.result).toMatchObject({ applied: [], skipped: [500], errors: [] });
      expect(out.writes).toEqual(["add:state:needs-human", "remove:state:needs-human"]);
      expect(out.comments).toEqual([]);
      expect(out.labels).toEqual(["kind:bug-report"]);
    });

    it.each(["before-first-get", "between-get-and-post"] as const)(
      "preserves a pre-existing state:needs-human hold when triage arrives (%s)",
      async (when) => {
        // Partial dual-state recovery plan: needs-human already present, obsolete state:ready left over.
        const initial = ["kind:defect", "state:needs-human", "state:ready", "actor:implementer"];
        const out = await run(initial, ["state:needs-human", "state:ready"], when, {
          reason: "abandoned",
          targetState: "state:needs-human",
        });
        expect(out.result).toMatchObject({ applied: [], skipped: [500], errors: [] });
        expect(out.writes).toEqual([]);
        expect(out.comments).toEqual([]);
        expect(out.labels).toEqual([...initial, "kind:bug-report"].sort());
      },
    );
  });
});
