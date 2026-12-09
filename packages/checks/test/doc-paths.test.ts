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
    file: "docs/designs/mixpanel-adapter-work-plan.md",
    path: "apps/ingest/src/adapters/mixpanel/",
    reason:
      "Planned location of the Mixpanel adapter (task I13). The directory does not exist until that work lands.",
  },
];

function isPocReport(rel: string): boolean {
  return /^poc\/[^/]+\/report\.(md|json)$/.test(rel);
}

const ignoredCache = new Map<string, boolean>();
function gitignored(rel: string): boolean {
  const cached = ignoredCache.get(rel);
  if (cached !== undefined) return cached;
  try {
    execFileSync("git", ["check-ignore", "-q", "--", rel], { cwd: repoRoot, stdio: "ignore" });
    ignoredCache.set(rel, true);
    return true;
  } catch {
    ignoredCache.set(rel, false);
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
      if (
        isHistoricalFile(rel) ||
        (rel.startsWith("docs/reviews/") && rel !== "docs/reviews/README.md")
      )
        continue;
      const lines = readFileSync(path.join(repoRoot, rel), "utf8").split("\n");
      let fence = false;
      for (const [index, line] of lines.entries()) {
        if (/^(?:`{3,}|~{3,})/.test(line.trim())) {
          fence = !fence;
          continue;
        }
        if (fence) continue;
        if (
          line.includes("docs/work-plan.md") ||
          /\]\([^)]*(?:^|\/)work-plan\.md(?:#[^)]*)?\)/.test(line)
        ) {
          hits.push(`${rel}:${index + 1} references the retired tracker`);
        }
        if (rel === "docs/hapsu-project-brief.md" && line.includes("(amendment")) continue;
        for (const span of spansOnLine(line)) {
          if (!isRepoPath(span)) continue;
          const normalized = span.replace(/^\.\//, "");
          if (isPocReport(normalized)) continue;
          if (!existsSync(path.join(repoRoot, normalized)) && gitignored(normalized)) continue;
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
