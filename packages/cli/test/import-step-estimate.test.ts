import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  estimateImportRunSteps,
  estimateWorstCaseImportSteps,
  MAX_POLLS_PER_BATCH,
  MAX_RATE_LIMIT_WAITS,
  PROFILE_STEP_ALLOWANCE,
  splitIntoTargetBatches,
} from "../src/import/window.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

describe("import step estimate: one implementation for the CLI and prepare-run (#232 review)", () => {
  it("prepare-run calls the CLI's estimateImportRunSteps instead of its own formula", () => {
    const stage = readFileSync(resolve(REPO_ROOT, "apps/jobs/container/src/stage/cli.ts"), "utf8");
    expect(stage).toMatch(
      /estimateImportRunSteps\(\s*scope\.source === "mixpanel" \? "mixpanel" : "posthog",\s*batches,\s*Boolean\(profiles\),?\s*\)/,
    );
    // A second copy of the formula would let the two checks drift apart again.
    expect(stage).not.toContain("estimateWorstCaseImportSteps(");
    expect(stage).not.toContain("PROFILE_STEP_ALLOWANCE");
    const command = readFileSync(resolve(REPO_ROOT, "packages/cli/src/commands/import.ts"), "utf8");
    expect(command).toContain("estimateImportRunSteps(");
  });

  it("estimates each source and profile choice row by row", () => {
    const batches = splitIntoTargetBatches("run-1", "2026-01-01", "2026-03-01", 5);
    const rows: [Parameters<typeof estimateImportRunSteps>[0], boolean, number][] = [
      ["posthog", false, estimateWorstCaseImportSteps(batches, MAX_POLLS_PER_BATCH)],
      // PostHog never imports profiles, so the flag adds nothing.
      ["posthog", true, estimateWorstCaseImportSteps(batches, MAX_POLLS_PER_BATCH)],
      ["mixpanel", false, estimateWorstCaseImportSteps(batches, 2 * MAX_RATE_LIMIT_WAITS)],
      [
        "mixpanel",
        true,
        estimateWorstCaseImportSteps(batches, 2 * MAX_RATE_LIMIT_WAITS) + PROFILE_STEP_ALLOWANCE,
      ],
    ];
    for (const [source, profiles, expected] of rows) {
      expect(estimateImportRunSteps(source, batches, profiles), `${source}/${profiles}`).toBe(
        expected,
      );
    }
    // A profile-only Mixpanel run has no event batches.
    expect(estimateImportRunSteps("mixpanel", [], true)).toBe(
      estimateWorstCaseImportSteps([], 2 * MAX_RATE_LIMIT_WAITS) + PROFILE_STEP_ALLOWANCE,
    );
  });
});
