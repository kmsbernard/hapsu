import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runIssuesMigrate } from "../cli/work-plan-github.ts";
import {
  afterClauseIds,
  applyPlan,
  dependsOnTaskIds,
  findCycles,
  formatDryRunMarkdown,
  type GitHubIssue,
  type GitHubMilestone,
  type IssuesClient,
  type IssueWrite,
  MIGRATION_LABELS,
  type MilestoneWrite,
  mergeBody,
  planWorkPlan,
  readLedger,
  renderIssueBody,
  rollbackMigration,
} from "../cli/work-plan-issues.ts";

const workPlan = fs.readFileSync(
  path.resolve(import.meta.dirname, "fixtures/work-plan-before-migration.txt"),
  "utf8",
);
const plan = planWorkPlan(workPlan);
const artifactPath = path.resolve(
  import.meta.dirname,
  "../../docs/reviews/work-plan-migration-dry-run.md",
);

function issue(id: string) {
  const found = plan.issues.find((item) => item.ids.includes(id));
  if (!found) throw new Error(`missing ${id}`);
  return found;
}

const EDGES: readonly (readonly [string, string])[] = [
  ["B5", "H14"],
  ["D5", "G2"],
  ["D5", "P6"],
  ["G2", "P6"],
  ["H12", "H16"],
  ["H18", "H16"],
  ["H19", "H17"],
  ["H19", "H18"],
  ["H20", "H16"],
  ["H20", "H18"],
  ["H21", "H18"],
  ["H23", "H22"],
  ["H24", "H18"],
  ["H24", "H20"],
  ["H24", "H21"],
  ["H24", "H22"],
  ["H25", "H24"],
  ["H27", "H25"],
  ["H28", "H20"],
  ["H28", "H26"],
  ["I11", "F7"],
  ["I11", "H17"],
  ["I11", "H19"],
  ["I11", "H20"],
  ["I11", "H21"],
  ["I11", "20"],
  ["I15", "B5"],
  ["I15", "H14"],
  ["M3", "G2"],
  ["M9", "F7"],
  ["M9", "I11"],
];

class FakeGitHub implements IssuesClient {
  issues: GitHubIssue[] = [];
  labels = new Set<string>();
  milestones: GitHubMilestone[] = [];
  comments: { issue: number; body: string }[] = [];
  writes = 0;
  private nextIssue = 1;
  private nextMilestone = 1;

  async listIssues(): Promise<GitHubIssue[]> {
    return this.issues.map((item) => ({ ...item, labels: [...item.labels] }));
  }

  async createIssue(input: IssueWrite): Promise<GitHubIssue> {
    this.writes++;
    const issue: GitHubIssue = {
      number: this.nextIssue++,
      title: input.title,
      body: input.body,
      state: input.state,
      labels: [...input.labels],
      milestone: input.milestone,
    };
    this.issues.push(issue);
    return { ...issue, labels: [...issue.labels] };
  }

  async updateIssue(number: number, input: IssueWrite): Promise<GitHubIssue> {
    this.writes++;
    const index = this.issues.findIndex((item) => item.number === number);
    const current = this.issues[index];
    if (!current) throw new Error(`missing issue ${number}`);
    const next: GitHubIssue = {
      number,
      title: input.title,
      body: input.body,
      state: input.state,
      labels: [...input.labels],
      milestone: input.milestone,
    };
    this.issues[index] = next;
    return { ...next, labels: [...next.labels] };
  }

  async listLabels(): Promise<readonly string[]> {
    return [...this.labels];
  }

  async createLabel(name: string): Promise<void> {
    this.writes++;
    this.labels.add(name);
  }

  async listMilestones(): Promise<readonly GitHubMilestone[]> {
    return this.milestones.map((item) => ({ ...item }));
  }

  async createMilestone(input: MilestoneWrite): Promise<GitHubMilestone> {
    this.writes++;
    const milestone: GitHubMilestone = { number: this.nextMilestone++, ...input };
    this.milestones.push(milestone);
    return { ...milestone };
  }

  async updateMilestone(number: number, input: MilestoneWrite): Promise<GitHubMilestone> {
    this.writes++;
    const index = this.milestones.findIndex((item) => item.number === number);
    const next: GitHubMilestone = { number, ...input };
    this.milestones[index] = next;
    return { ...next };
  }

  async addComment(issue: number, body: string): Promise<void> {
    this.writes++;
    this.comments.push({ issue, body });
  }
}

describe("work-plan migration plan", () => {
  it("counts 55 core issues, found on 6, and 7 new ids", () => {
    expect(plan.counts).toMatchObject({
      core: 55,
      coreTask: 46,
      coreDecision: 8,
      coreDefect: 1,
      found: 6,
      added: 7,
      issues: 62,
      taskDone: 9,
      taskInProgress: 3,
      taskPlanned: 12,
      taskOpen: 22,
      decisionUndecided: 3,
      decisionPlanned: 1,
      decisionDone: 3,
      decisionDropped: 1,
    });
    expect(plan.issues.filter((item) => item.found).map((item) => item.ids[0])).toEqual([
      "M10",
      "D14",
      "gdpr-erasure-of-a-shared-anonymous-id-depends-on-the-order-of-the-requests",
      "16",
      "17",
      "19",
    ]);
    expect(plan.issues.filter((item) => !item.core).map((item) => item.ids[0])).toEqual([
      "20",
      "D15",
      "LC1",
      "LC2",
      "LC3",
      "LC4",
      "LC5",
    ]);
  });

  it("keeps a multi-id cell as one issue", () => {
    const mixpanel = issue("I11");
    expect(mixpanel.ids).toEqual(["I11", "I13", "I14"]);
    expect(plan.issues.filter((item) => item.ids.includes("I13"))).toHaveLength(1);
    expect(issue("M9").ids).toEqual(["M9", "D13"]);
    expect(plan.issues.filter((item) => item.ids.includes("D13"))).toHaveLength(1);
    const body = renderIssueBody(mixpanel);
    expect(body).toContain("<!-- hapsu-row: I11 -->");
    expect(body).toContain("<!-- hapsu-row: I13 -->");
    expect(body).toContain("<!-- hapsu-row: I14 -->");
    expect(mixpanel.title.startsWith("I11 · I13 · I14: ")).toBe(true);
    expect(mixpanel.title.length).toBeLessThanOrEqual(256);
    expect(plan.issues.some((item) => item.ids.join() === "I10,H12")).toBe(false);
  });

  it("extracts After, depends-on, and the decided edges", () => {
    expect(afterClauseIds("After F7 (M9) and I13 (D13). More.")).toEqual(["F7", "I13"]);
    expect(afterClauseIds("After B5 and H14. POST")).toEqual(["B5", "H14"]);
    expect(afterClauseIds("After F7. Per-route.")).toEqual(["F7"]);
    expect(afterClauseIds("Keep Retry-After capped at 60 s.")).toEqual([]);
    expect(dependsOnTaskIds("It depends on H17, H19, H20 and H21.")).toEqual([
      "H17",
      "H19",
      "H20",
      "H21",
    ]);
    expect(
      dependsOnTaskIds(
        "It depends on H16. It follows the H20 pattern and depends on that runbook.",
      ),
    ).toEqual(["H16"]);
    expect(
      dependsOnTaskIds("a success body that depends on `verbose`. It depends on H17."),
    ).toEqual(["H17"]);
    expect(
      dependsOnTaskIds("PR-10 is the re-record. It depends on H17, H19, H20 and H21."),
    ).toEqual(["H17", "H19", "H20", "H21"]);

    expect(issue("I11").blockedBy).toEqual(["F7", "H17", "H19", "H20", "H21", "20"]);
    expect(issue("H12").blockedBy).toEqual(["H16"]);
    expect(issue("M9").blockedBy).toEqual(["F7", "I11"]);
    expect(issue("I15").blockedBy).toEqual(["B5", "H14"]);
    expect(issue("B5").blockedBy).toEqual(["H14"]);
    expect(issue("H14").blockedBy).toEqual([]);
    expect(issue("D5").blockedBy).toEqual(["G2", "P6"]);
    expect(issue("M3").blockedBy).toEqual(["G2"]);
    expect(issue("G2").blockedBy).toEqual(["P6"]);
    expect(issue("P6").blockedBy).toEqual([]);
    expect(issue("D5").blockedBy).not.toContain("M3");
    expect(issue("M3").blockedBy).not.toContain("D5");
    expect(issue("M3").blockedBy).not.toContain("N1");
    expect(plan.edges.map((edge) => [edge.blocked, edge.blocker])).toEqual(EDGES);
    expect(plan.cycles).toEqual([]);
    expect(plan.unresolved).toEqual([]);
    expect(
      findCycles([
        { blocked: "A", blocker: "B" },
        { blocked: "B", blocker: "A" },
      ]),
    ).toEqual([["A", "B", "A"]]);
  });

  it("maps status, found, owners, areas, and milestones", () => {
    expect(issue("B6").status).toBe("done");
    expect(issue("B6").state).toBe("closed");
    expect(issue("H17").status).toBe("done");
    expect(issue("H17").state).toBe("closed");
    expect(issue("H16").status).toBe("planned");
    expect(issue("H19").status).toBe("planned");
    expect(issue("G-01").status).toBe("in-progress");
    expect(issue("G-04").status).toBe("in-progress");
    expect(issue("G-07").status).toBe("in-progress");
    expect(issue("G-12").status).toBe("done");
    expect(issue("G-12").found).toBe(false);
    expect(issue("G-12").owners).toEqual([]);
    expect(issue("H9").status).toBeNull();
    expect(issue("H9").labels.some((label) => label.startsWith("status:"))).toBe(false);
    expect(issue("R6").status).toBeNull();
    expect(issue("R6").state).toBe("open");
    expect(issue("R6").areas).toEqual(["6.8"]);
    expect(issue("R6").labels.some((label) => label.startsWith("status:"))).toBe(false);
    expect(issue("R6").blockedBy).toEqual([]);
    expect(issue("P6").status).toBe("done");
    expect(issue("P6").state).toBe("closed");
    expect(issue("P6").labels).toContain("status:done");
    expect(issue("P6").sections.find((item) => item.heading === "Remaining")?.body).toBe("done");
    const p6Task = issue("P6").sections.find((item) => item.heading === "Task")?.body ?? "";
    expect(p6Task).toContain(
      "PASS across all 7 criteria on `hapsu-p6-q1upzm` (2026-12-02 01:45 UTC → 12-09 01:45 UTC; decision evidence in Section 2). Torn down in 63.91 s (0 leftovers, 0 DO namespaces); offline `selftest.test.ts` 10/10 PASS. The committed report is unchanged. The harness reads the Format 2 fixture directories so that self-test runs. #8 merged as fab23a80.",
    );
    expect(issue("D15").found).toBe(false);
    expect(issue("D15").status).toBeNull();
    expect(issue("D15").kind).toBe("task");
    expect(issue("20").kind).toBe("decision");
    expect(issue("20").status).toBe("undecided");
    expect(issue("20").state).toBe("open");
    expect(issue("16").found).toBe(true);
    expect(issue("16").status).toBe("undecided");
    expect(issue("16").kind).toBe("decision");
    expect(issue("M10").kind).toBe("task");
    expect(issue("M10").found).toBe(true);

    expect(
      plan.issues
        .filter((item) => item.core && item.kind === "task" && item.status === "done")
        .map((item) => item.ids[0]),
    ).toEqual(["P6", "B6", "H17", "G-02", "G-03", "G-05", "G-09", "G-12", "G-13"]);

    expect(issue("F7").owners).toEqual(["implementer-agent"]);
    expect(issue("B5").owners).toEqual(["implementer-agent"]);
    expect(issue("M10").owners).toEqual(["implementer-agent"]);
    expect(issue("H28").owners).toEqual(["implementer-agent"]);
    expect(issue("G2").owners).toEqual(["maintainer"]);
    expect(issue("M3").owners).toEqual(["maintainer"]);
    expect(issue("G2").gate).toBe(true);
    expect(issue("G2").labels).toContain("gate");
    expect(plan.issues.filter((item) => item.gate).map((item) => item.ids[0])).toEqual(["G2"]);
    expect(issue("P6").labels).not.toContain("status:open");

    expect(issue("P6").areas).toEqual(["6.8"]);
    expect(issue("H14").areas).toEqual(["6.2", "harness"]);
    expect(issue("H12").areas).toEqual(["6.2", "harness"]);
    expect(issue("H9").areas).toEqual(["6.9", "harness"]);
    expect(issue("H7").areas).toEqual(["harness"]);
    expect(issue("M8").areas).toEqual(["5", "6.5", "6.6"]);
    expect(issue("B6").areas).toEqual(["6.2", "6.3", "6.7"]);
    expect(issue("I11").areas).toEqual(["6.2", "6.3"]);
    expect(issue("H16").areas).toEqual([]);

    expect(issue("P6").milestone).toBe("M2");
    expect(issue("G2").milestone).toBe("G2");
    expect(issue("M3").milestone).toBe("M3");
    expect(issue("14").milestone).toBe("v1");
    expect(
      plan.issues.filter((item) => item.milestone === "M2").map((item) => item.ids[0]),
    ).toEqual(["P6"]);
    expect(plan.milestones.map((item) => [item.title, item.state])).toEqual([
      ["M1", "closed"],
      ["M2", "open"],
      ["G2", "open"],
      ["M3", "open"],
      ["v1", "open"],
    ]);
    expect(plan.labels).toEqual(MIGRATION_LABELS);
  });

  it("maps decisions 8, 13, and the §6 table", () => {
    expect(issue("8").kind).toBe("decision");
    expect(issue("8").status).toBe("done");
    expect(issue("8").state).toBe("closed");
    expect(issue("8").title.startsWith("#8: ")).toBe(true);
    expect(issue("8").sections.find((item) => item.heading === "Date")?.body).toBe("2026-12-08");
    expect(issue("8").sections.find((item) => item.heading === "Approver role")?.body).toBe(
      "maintainer",
    );
    expect(issue("13").status).toBe("done");
    expect(issue("13").title).toContain("429");
    expect(issue("13").ids).toEqual(["13"]);
    expect(issue("15").status).toBe("planned");
    expect(issue("15").state).toBe("open");
    expect(issue("15").sections.find((item) => item.heading === "Stance")?.body).toBe("planned");
    expect(issue("15").sections.find((item) => item.heading === "Date")?.body).toBe("2026-12-05");
    expect(issue("15").sections.find((item) => item.heading === "Approver role")?.body).toBe("");
    expect(issue("18").sections.find((item) => item.heading === "Approver role")?.body).toBe(
      "pm-agent",
    );
    expect(issue("18").found).toBe(false);
    expect(issue("18").status).toBe("done");
    expect(issue("14").status).toBe("dropped");
    expect(issue("14").state).toBe("closed");
    expect(issue("14").sections.find((item) => item.heading === "Stance")?.body).toBe("decided");
    expect(issue("14").sections.find((item) => item.heading === "Date")?.body).toBe("");
    expect(issue("14").sections.find((item) => item.heading === "Decision")?.body).toContain(
      "Terraform",
    );
    expect(issue("16").title.startsWith("#16: ")).toBe(true);
    expect(issue("20").sections.find((item) => item.heading === "Date")?.body).toBe("");
    expect(issue("20").sections.find((item) => item.heading === "Stance")?.body).toBe("undecided");
  });

  it("lists every §2.7 untagged row and folds the named text into the target", () => {
    expect(plan.untagged.map((item) => [item.line, item.disposition, item.target])).toEqual([
      [72, "fold", "N1"],
      [73, "issue", "M3"],
      [75, "fold", "release-runbook"],
      [91, "fold", "I11"],
      [92, "issue", "20"],
      [93, "issue", "gdpr-erasure-of-a-shared-anonymous-id-depends-on-the-order-of-the-requests"],
      [94, "issue", "D15"],
      [96, "issue", "LC1"],
      [97, "issue", "LC2"],
      [98, "issue", "LC3"],
      [99, "issue", "LC4"],
      [100, "issue", "LC5"],
      [101, "drop", ""],
      [103, "fold", "I10 · H12"],
      [107, "drop", ""],
      [108, "drop", ""],
      [109, "drop", ""],
      [110, "drop", ""],
      [111, "fold", "14"],
    ]);
    expect(plan.untagged.find((item) => item.line === 75)?.endLine).toBe(89);
    expect(issue("N1").sections.find((item) => item.heading === "Remaining")?.body).toContain(
      "Spec text for the 2026-12-08",
    );
    expect(issue("I11").sections.find((item) => item.heading === "Remaining")?.body).toContain(
      "mp_lib",
    );
    expect(issue("I11").sections.find((item) => item.heading === "Remaining")?.body).toContain(
      "depends on H17",
    );
    for (const id of ["I10", "H12"]) {
      expect(issue(id).sections.find((item) => item.heading === "Approval")?.body).toContain(
        "throwaway RevenueCat project",
      );
      expect(issue(id).sections.find((item) => item.heading === "Remaining")?.body).toContain(
        "Superseded by brief amendment 15",
      );
    }
    expect(issue("X5").sections.find((item) => item.heading === "Approval")?.body).toContain(
      "$0.50",
    );
    expect(issue("H9").sections.find((item) => item.heading === "Approval")?.body).toContain(
      "approvals.json",
    );
    expect(plan.protectedNames).toEqual([
      "hapsu-p2-wejnc9",
      "hapsu-p6-q1upzm",
      "hapsu-seg-rx-f62435",
    ]);
  });

  it("matches the committed dry-run artifact", () => {
    const artifact = fs.readFileSync(artifactPath, "utf8");
    expect(artifact).toBe(formatDryRunMarkdown(plan));
    expect(artifact.includes(`${4} SDKs`)).toBe(false);
    expect(artifact).toContain("four SDKs");
    expect(artifact.includes("](")).toBe(false);
    expect(issue("P6").title.includes(`${4} SDKs`)).toBe(true);
    expect(artifact).toContain("`6.8.cost`");
    expect(artifact).toContain("`6.8.day0`");
    expect(artifact).toContain("`6.8.pocs`");
    expect(artifact).toContain("task_done R6");
    expect(artifact.includes("task_done P6")).toBe(false);
    expect(artifact).toContain("Blocked by row:P6");
  });
});

describe("apply against a fake GitHub client", () => {
  it("creates once and changes nothing on the second run", async () => {
    const client = new FakeGitHub();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-migrate-"));
    const ledgerPath = path.join(dir, "ledger.json");
    const snapshotPath = path.join(dir, "snapshot.json");
    const first = await applyPlan(plan, client, { ledgerPath, snapshotPath });
    expect(first.created).toBe(62);
    expect(first.labelsCreated).toEqual(MIGRATION_LABELS);
    expect(first.milestonesCreated).toEqual(["M1", "M2", "G2", "M3", "v1"]);
    expect(first.updated).toBe(plan.issues.filter((item) => item.blockedBy.length > 0).length);
    const createdI11 = client.issues.find((item) => item.body.includes("<!-- hapsu-row: I11 -->"));
    expect(createdI11?.body).toContain("Blocked by #");
    expect(createdI11?.body).not.toContain("Blocked by row:");
    const numbers = new Map<string, number>();
    for (const item of client.issues) {
      for (const marker of item.body.match(/<!-- hapsu-row: (\S+) -->/g) ?? []) {
        const id = marker.slice("<!-- hapsu-row: ".length, -" -->".length);
        numbers.set(id, item.number);
      }
    }
    for (const id of ["F7", "H17", "H19", "H20", "H21", "20"]) {
      expect(createdI11?.body).toContain(`Blocked by #${numbers.get(id)}`);
    }
    expect(first.snapshot.rows).toHaveLength(62);
    expect(first.snapshot.protectedNames).toEqual(plan.protectedNames);
    const h17 = first.snapshot.rows.find((row) => row.ids[0] === "H17");
    expect(h17?.state).toBe("closed");
    expect(h17?.status).toBe("done");
    const p6row = first.snapshot.rows.find((row) => row.ids[0] === "P6");
    expect(p6row?.state).toBe("closed");
    expect(p6row?.status).toBe("done");
    expect(fs.statSync(ledgerPath).mode & 0o777).toBe(0o600);
    expect(readLedger(ledgerPath)).toHaveLength(62);

    for (const item of plan.issues) {
      const body = renderIssueBody(item, first.markerMap);
      expect(mergeBody(body, body)).toBe(body);
    }

    client.writes = 0;
    const second = await applyPlan(plan, client, { ledgerPath, snapshotPath });
    expect(second.created).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.unchanged).toBe(62);
    expect(second.labelsCreated).toEqual([]);
    expect(second.milestonesCreated).toEqual([]);
    expect(second.ledgerWritten).toBe(false);
    expect(client.writes).toBe(0);

    const p6Index = client.issues.findIndex((item) => item.title.startsWith("P6:"));
    const p6 = client.issues[p6Index];
    if (!p6) throw new Error("missing P6");
    client.issues[p6Index] = {
      ...p6,
      body: p6.body.replace("## Task", "## Notes\nkeep me\n\n## Task"),
    };
    client.writes = 0;
    await applyPlan(plan, client, { ledgerPath });
    const edited = client.issues.find((item) => item.number === p6.number);
    expect(edited?.body).toContain("keep me");
    expect(edited?.body).toContain("<!-- hapsu-row: P6 -->");
    client.writes = 0;
    const third = await applyPlan(plan, client, { ledgerPath });
    expect(third.updated).toBe(0);
    expect(third.created).toBe(0);
    expect(client.writes).toBe(0);
    expect(client.issues.find((item) => item.number === p6.number)?.body).toContain("keep me");
  });

  it("stops when two issues carry the same marker", async () => {
    const client = new FakeGitHub();
    client.issues.push(
      {
        number: 4,
        title: "one",
        body: "<!-- hapsu-row: P6 -->\n",
        state: "open",
        labels: [],
        milestone: null,
      },
      {
        number: 9,
        title: "two",
        body: "<!-- hapsu-row: P6 -->\n",
        state: "open",
        labels: [],
        milestone: null,
      },
    );
    await expect(applyPlan(plan, client)).rejects.toThrow(/issues 4,9/);
    expect(client.writes).toBe(0);
    expect(client.issues).toHaveLength(2);
  });

  it("rolls the ledger back by closing, not deleting", async () => {
    const client = new FakeGitHub();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-rollback-"));
    const ledgerPath = path.join(dir, "ledger.json");
    await applyPlan(plan, client, { ledgerPath });
    const before = client.issues.length;
    await rollbackMigration(client, readLedger(ledgerPath));
    expect(client.issues).toHaveLength(before);
    expect(client.issues.every((item) => item.state === "closed")).toBe(true);
    expect(client.issues.every((item) => item.labels.includes("status:rolled-back"))).toBe(true);
    expect(client.comments.length).toBe(before);
    expect(client.comments[0]?.body).toContain("<!-- hapsu-row:");
    expect(client.labels.has("status:rolled-back")).toBe(true);
  });
});

describe("issues migrate command", () => {
  it("dry-run writes the plan and does not call GitHub", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-dry-"));
    const out = path.join(dir, "dry-run.md");
    let fetches = 0;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const token = "hpsu-test-token-do-not-leak";
    const code = await runIssuesMigrate(
      [
        "--dry-run",
        "--out",
        out,
        "--work-plan",
        path.resolve(import.meta.dirname, "fixtures/work-plan-before-migration.txt"),
      ],
      {
        env: { GITHUB_TOKEN: token },
        stdout: (chunk) => stdout.push(chunk),
        stderr: (chunk) => stderr.push(chunk),
        fetch: () => {
          fetches++;
          throw new Error("dry-run called GitHub");
        },
      },
    );
    expect(code).toBe(0);
    expect(fetches).toBe(0);
    expect(stdout.join("")).toContain("action\trow\tissue");
    expect(stdout.join("")).toContain("disposition\tline\ttarget\tnote");
    expect(stdout.join("")).toContain("edge\tI11\t20");
    expect(stdout.join("")).not.toContain(token);
    expect(stderr.join("")).toContain("0 GitHub writes");
    expect(stderr.join("")).not.toContain(token);
    expect(fs.readFileSync(out, "utf8")).toBe(formatDryRunMarkdown(plan));
  });

  it("refuses --apply without a token", async () => {
    let fetches = 0;
    const stderr: string[] = [];
    const code = await runIssuesMigrate(
      [
        "--apply",
        "--work-plan",
        path.resolve(import.meta.dirname, "fixtures/work-plan-before-migration.txt"),
      ],
      {
        env: {},
        stderr: (chunk) => stderr.push(chunk),
        fetch: () => {
          fetches++;
          throw new Error("apply without a token called GitHub");
        },
      },
    );
    expect(code).toBe(2);
    expect(fetches).toBe(0);
    expect(stderr.join("")).toContain("GITHUB_TOKEN");
  });
});
