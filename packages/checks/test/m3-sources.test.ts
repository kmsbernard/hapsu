import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./repo.ts";

const START = "<!-- hapsu:m3-sources:start -->";
const END = "<!-- hapsu:m3-sources:end -->";

function region(rel: string): string {
  const markdown = readFileSync(path.join(repoRoot, rel), "utf8");
  const start = markdown.indexOf(START);
  const end = markdown.indexOf(END);
  expect(start, rel).toBeGreaterThanOrEqual(0);
  expect(end, rel).toBeGreaterThan(start);
  expect(markdown.indexOf(START, start + 1), rel).toBe(-1);
  const body = markdown.slice(start + START.length, end);
  const lines = body.split("\n").filter((line) => line.trim().length > 0);
  const indent = Math.min(...lines.map((line) => line.match(/^ */)?.[0].length ?? 0));
  return lines.map((line) => line.slice(indent)).join("\n");
}

describe("M3 v0 source list", () => {
  it("is byte-identical in the work plan and the release runbook", () => {
    const workPlan = region("docs/work-plan.md");
    const runbook = region("docs/release-runbook.md");
    expect(runbook).toBe(workPlan);
    expect(workPlan).toContain("Segment, React Native, iOS:");
    expect(workPlan).toContain("RevenueCat webhook:");
  });
});
