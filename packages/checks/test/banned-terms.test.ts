import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isHistoricalFile, repoRoot, walk } from "./repo.ts";

const TERMS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: "hapsu-cleanup", pattern: /hapsu-cleanup/ },
  { label: "hapsu_cleanup", pattern: /hapsu_cleanup/ },
  { label: "4 SDKs", pattern: /(?<![\d])4 SDKs/ },
  { label: "SDK 4개", pattern: /SDK 4개/ },
];

const LINE_WAIVERS: readonly {
  readonly file: string;
  readonly includes: string;
  readonly reason: string;
}[] = [
  {
    file: "docs/work-plan.md",
    includes: "live traffic from 4 SDKs",
    reason:
      "P6 names PoC 5's recorded experiment scope. The v0 source list is the M3 region, and spec 6.3 states the freeze requirement.",
  },
];

function scannedFiles(): string[] {
  return walk(repoRoot, (rel) => {
    if (isHistoricalFile(rel)) return false;
    if (
      rel.startsWith("fixtures/") ||
      rel.startsWith("packages/checks/") ||
      rel === "pnpm-lock.yaml"
    )
      return false;
    return /\.(md|ts|tsx|yml|yaml|py|mjs)$/.test(rel);
  });
}

function termIn(line: string): string | undefined {
  return TERMS.find((term) => term.pattern.test(line))?.label;
}

describe("banned and renamed terms", () => {
  it("allows the old names only in historical records and listed waivers", () => {
    const hits: string[] = [];
    for (const rel of scannedFiles()) {
      const lines = readFileSync(path.join(repoRoot, rel), "utf8").split("\n");
      for (const [index, line] of lines.entries()) {
        const label = termIn(line);
        if (!label) continue;
        if (rel === "docs/hapsu-project-brief.md" && line.includes("(amendment")) continue;
        const waived = LINE_WAIVERS.some(
          (waiver) => waiver.file === rel && line.includes(waiver.includes),
        );
        if (waived) continue;
        hits.push(`${rel}:${index + 1} ${label}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("keeps each line waiver pointed at a live hit", () => {
    for (const waiver of LINE_WAIVERS) {
      const lines = readFileSync(path.join(repoRoot, waiver.file), "utf8").split("\n");
      const line = lines.find((candidate) => candidate.includes(waiver.includes));
      expect(line, waiver.reason).toBeTruthy();
      expect(termIn(line ?? "")).toBeTruthy();
    }
  });
});
