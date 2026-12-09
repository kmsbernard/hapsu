import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isHistoricalFile, markdownFiles, repoRoot } from "./repo.ts";

const PATH_RE =
  /^(?:\.\/|\.\.\/)*(?:apps|packages|docs|harness|fixtures|e2e|poc|\.github)(?:\/[A-Za-z0-9_.@+-]+)+\/?$/;

const WAIVERS: readonly {
  readonly file: string;
  readonly path: string;
  readonly reason: string;
}[] = [
  {
    file: "docs/work-plan.md",
    path: "apps/ingest/src/adapters/mixpanel/",
    reason:
      "Planned location of the Mixpanel adapter (tasks F7 and I13). The directory does not exist until that work lands.",
  },
  {
    file: "docs/designs/mixpanel-adapter-work-plan.md",
    path: "apps/ingest/src/adapters/mixpanel/",
    reason:
      "Planned location of the Mixpanel adapter (task I13). The directory does not exist until that work lands.",
  },
  {
    file: "docs/reviews/46.md",
    path: "docs/design/",
    reason:
      "Review of 08588ff names the directory this design used before it moved to docs/designs/. The review record is not edited.",
  },
  {
    file: "docs/reviews/46.md",
    path: "docs/design/work-plan-to-issues.md",
    reason:
      "Review of 08588ff names the design path before the move to docs/designs/work-plan-to-issues.md. The review record is not edited.",
  },
];

function isPocReport(rel: string): boolean {
  return /^poc\/[^/]+\/report\.(md|json)$/.test(rel);
}

function gitignored(rel: string): boolean {
  try {
    execFileSync("git", ["check-ignore", "-q", "--", rel], { cwd: repoRoot, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function spansOnLine(line: string): string[] {
  return [...line.matchAll(/`([^`\n]+)`/g)].flatMap((hit) => (hit[1] ? [hit[1]] : []));
}

function isRepoPath(text: string): boolean {
  if (/[*\s$<>{}?,]/.test(text)) return false;
  return PATH_RE.test(text);
}

describe("backtick repo paths in docs", () => {
  it("resolve, aside from historical records and listed waivers", () => {
    const hits: string[] = [];
    const used = new Set<string>();
    for (const rel of markdownFiles({ skipPoc: true })) {
      if (isHistoricalFile(rel)) continue;
      const lines = readFileSync(path.join(repoRoot, rel), "utf8").split("\n");
      let fence = false;
      for (const [index, line] of lines.entries()) {
        if (/^(?:`{3,}|~{3,})/.test(line.trim())) {
          fence = !fence;
          continue;
        }
        if (fence) continue;
        if (rel === "docs/hapsu-project-brief.md" && line.includes("(amendment")) continue;
        for (const span of spansOnLine(line)) {
          if (!isRepoPath(span)) continue;
          const normalized = span.replace(/^\.\//, "");
          if (isPocReport(normalized) || gitignored(normalized)) continue;
          const waiver = WAIVERS.find((item) => item.file === rel && item.path === normalized);
          if (!existsSync(path.join(repoRoot, normalized))) {
            if (waiver) used.add(`${waiver.file}:${waiver.path}`);
            else hits.push(`${rel}:${index + 1} \`${span}\``);
          } else if (waiver) {
            hits.push(`stale waiver ${rel} ${normalized}`);
          }
        }
      }
    }
    expect(hits).toEqual([]);
    expect([...used].sort()).toEqual(
      WAIVERS.map((waiver) => `${waiver.file}:${waiver.path}`).sort(),
    );
  });
});
