import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { computeReconcileActions, TRIAGE_ONLY_LABELS } from "../src/issue-unblock.ts";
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
});
