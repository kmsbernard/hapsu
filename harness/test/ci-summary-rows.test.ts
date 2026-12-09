import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { rowsChangelogGap } from "../cli/ci-summary.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

describe("golden-row changelog gate", () => {
  it.each([
    [false, 0, true],
    [false, 1, true],
    [true, 0, false],
    [true, 1, true],
    [true, 2, true],
  ] as const)("rowsChanged=%s addedNotes=%s passes=%s", (rowsChanged, addedNotes, passes) => {
    const gap = rowsChangelogGap(rowsChanged, addedNotes);
    expect(gap === null).toBe(passes);
    if (gap !== null) expect(gap).toContain("fixtures/rows-changelog.json");
  });

  it("accepts the changelog entry rows update appends when it writes rows", () => {
    const source = readFileSync(path.join(REPO_ROOT, "harness/cli/rows-update.ts"), "utf8");
    expect(source).toContain("changelog.push(");
    expect(source).toContain('parseFlag(args, "--reason")');
    expect(rowsChangelogGap(true, 1)).toBeNull();
  });

  it("fails the ci-summary command instead of warning", () => {
    const source = readFileSync(path.join(REPO_ROOT, "harness/cli/ci-summary.ts"), "utf8");
    expect(source).not.toContain("[!WARNING]");
    expect(source).toContain("if (report.failure !== null)");
    expect(source).toContain("return 1");
  });
});
