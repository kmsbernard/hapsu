import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  compareGoldenRows,
  computeColumnDistribution,
  formatColumnDistributionMarkdown,
  formatGroupedRowChanges,
  type GoldenRowDiff,
  type LoadedFixture,
  type MultiRequestRowsFile,
  type RowsFile,
  summarizeRowChanges,
} from "../core/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function git(args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
}

function tryGitShow(ref: string, filePath: string): string | null {
  try {
    return execFileSync("git", ["show", `${ref}:${filePath}`], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

function inferProtocolSender(filePath: string): { protocol: string; senderId: string } {
  const parts = filePath.split("/");
  if (parts[0] === "fixtures" && parts.length >= 3) {
    return { protocol: parts[1] ?? "unknown", senderId: parts[2] ?? "unknown" };
  }
  const base = path.basename(filePath);
  const dash = base.indexOf("-");
  return {
    protocol: dash > 0 ? base.slice(0, dash) : "unknown",
    senderId: filePath.includes("recorded-web") ? "web" : "unknown",
  };
}

function stubFixture(id: string, protocol: string, senderId: string): LoadedFixture {
  return {
    format: 2,
    id,
    protocol,
    scenario: "",
    seq: 1,
    origin: "recorded",
    upstream: "stub",
    wire: "original",
    legacy: false,
    sender: { id: senderId, version: "" },
    received_at: "",
    client_ip: "",
    request: { method: "POST", path: "", query: "", headers: {}, body_base64: "", body_text: null },
    response: { status: 200, body: null },
    expect: { rejected: [], discarded: {}, time_basis: ["client", "corrected"] },
  };
}

export interface CiSummaryOptions {
  readonly baseRef: string;
}

/**
 * Computes the CI PR summary of waivers and golden-row changes against `baseRef` (§4.2, §7.4–7.5).
 * Designed to run in GitHub Actions with `fetch-depth: 0` and write to `$GITHUB_STEP_SUMMARY`.
 */
export function buildCiSummaryMarkdown(options: CiSummaryOptions): string {
  let mergeBase: string;
  try {
    mergeBase = git(["merge-base", options.baseRef, "HEAD"]);
  } catch {
    mergeBase = options.baseRef;
  }

  const changedRaw = git(["diff", "--name-status", mergeBase, "HEAD"]);
  const changedLines = changedRaw ? changedRaw.split("\n").filter(Boolean) : [];

  const waiverFiles: { status: string; path: string; kind: string }[] = [];
  const addedRowsFiles: string[] = [];
  const modifiedRowsFiles: string[] = [];

  for (const line of changedLines) {
    const [status = "", filePath = ""] = line.split(/\t/);
    if (!filePath) continue;

    if (filePath.endsWith(".rows.json")) {
      if (status.startsWith("A")) addedRowsFiles.push(filePath);
      else modifiedRowsFiles.push(filePath);
      waiverFiles.push({ status, path: filePath, kind: "golden_rows" });
    } else if (filePath.endsWith(".calls.json")) {
      waiverFiles.push({ status, path: filePath, kind: "calls" });
    } else if (filePath.endsWith("legacy-sidecars.json")) {
      waiverFiles.push({ status, path: filePath, kind: "fixture_expect" });
    } else if (/^harness\/protocols\/[^/]+\/index\.ts$/.test(filePath)) {
      waiverFiles.push({ status, path: filePath, kind: "manifest_or_uncovered" });
    } else if (/^harness\/services\/[^/]+\//.test(filePath)) {
      waiverFiles.push({ status, path: filePath, kind: "oracle_comparison" });
    }
  }

  const sections: string[] = ["## Verification Harness — Waivers & Golden Rows Summary"];

  if (waiverFiles.length === 0) {
    sections.push("\nNo waiver files or golden rows changed relative to base.");
    return `${sections.join("\n")}\n`;
  }

  sections.push(
    `\nBase: \`${mergeBase.slice(0, 8)}\` · Changed waiver/golden files: **${waiverFiles.length}**`,
  );

  // List non-rows waiver files explicitly
  const nonRowsWaivers = waiverFiles.filter((w) => w.kind !== "golden_rows");
  if (nonRowsWaivers.length > 0) {
    sections.push("\n### Waiver-bearing files changed");
    for (const w of nonRowsWaivers) {
      sections.push(`- \`${w.status}\` \`${w.path}\` (${w.kind})`);
    }
  }

  // Latest committed change note from fixtures/rows-changelog.json
  const changelogPath = path.join(REPO_ROOT, "fixtures/rows-changelog.json");
  if (fs.existsSync(changelogPath)) {
    const entries = JSON.parse(fs.readFileSync(changelogPath, "utf8")) as {
      timestamp: string;
      reason: string;
      expect: string[];
      first_generation: boolean;
    }[];
    const latest = entries.at(-1);
    if (latest) {
      sections.push("\n### Latest golden-rows change note");
      sections.push(
        `- **Reason:** ${latest.reason}\n- **Expected columns:** ${latest.expect.length > 0 ? latest.expect.map((c) => `\`${c}\``).join(", ") : "(first generation)"}\n- **Recorded at:** ${latest.timestamp}`,
      );
    }
  }

  // Grouped diffs for modified golden rows files
  if (modifiedRowsFiles.length > 0) {
    const diffs: GoldenRowDiff[] = [];
    for (const filePath of modifiedRowsFiles) {
      const beforeText = tryGitShow(mergeBase, filePath);
      const absPath = path.join(REPO_ROOT, filePath);
      if (!beforeText || !fs.existsSync(absPath)) continue;
      const before = JSON.parse(beforeText) as RowsFile | MultiRequestRowsFile;
      const after = JSON.parse(fs.readFileSync(absPath, "utf8")) as RowsFile | MultiRequestRowsFile;
      const { protocol, senderId } = inferProtocolSender(filePath);
      const baseId = filePath.slice(0, -".rows.json".length);

      if ("requests" in after && "requests" in before) {
        for (const [seq, afterEntry] of Object.entries(after.requests)) {
          const beforeEntry = before.requests[seq];
          if (!beforeEntry) continue;
          const cmp = compareGoldenRows(
            stubFixture(`${baseId}#${seq}`, protocol, senderId),
            {
              events: afterEntry.events as unknown as Record<string, unknown>[],
              identityEdges: afterEntry.identity_edges as unknown as Record<string, unknown>[],
            },
            beforeEntry,
          );
          diffs.push(...cmp.diffs);
        }
      } else if ("events" in after && "events" in before) {
        const cmp = compareGoldenRows(
          stubFixture(baseId, protocol, senderId),
          {
            events: after.events as unknown as Record<string, unknown>[],
            identityEdges: after.identity_edges as unknown as Record<string, unknown>[],
          },
          before,
        );
        diffs.push(...cmp.diffs);
      }
    }
    sections.push(`\n### Modified golden rows (${modifiedRowsFiles.length} file(s))`);
    sections.push("```text");
    sections.push(formatGroupedRowChanges(summarizeRowChanges(diffs)));
    sections.push("```");
  }

  // First-generation column distribution for newly added golden rows files (§7.4 item 4)
  if (addedRowsFiles.length > 0) {
    const entries: { protocol: string; senderId: string; events: Record<string, unknown>[] }[] = [];
    for (const filePath of addedRowsFiles) {
      const absPath = path.join(REPO_ROOT, filePath);
      if (!fs.existsSync(absPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(absPath, "utf8")) as
        | RowsFile
        | MultiRequestRowsFile;
      const { protocol, senderId } = inferProtocolSender(filePath);
      if ("requests" in parsed) {
        for (const req of Object.values(parsed.requests)) {
          entries.push({
            protocol,
            senderId,
            events: req.events as unknown as Record<string, unknown>[],
          });
        }
      } else if ("events" in parsed) {
        entries.push({
          protocol,
          senderId,
          events: parsed.events as unknown as Record<string, unknown>[],
        });
      }
    }
    const dist = computeColumnDistribution(entries);
    sections.push(
      `\n### First-generation golden rows column distribution (${addedRowsFiles.length} new file(s))`,
    );
    sections.push(formatColumnDistributionMarkdown(dist));
  }

  return `${sections.join("\n")}\n`;
}

export function runCiSummary(args: readonly string[]): number {
  const baseIdx = args.indexOf("--base");
  const baseRef = (baseIdx !== -1 ? args[baseIdx + 1] : undefined) ?? "origin/main";
  const markdown = buildCiSummaryMarkdown({ baseRef });
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    fs.appendFileSync(summaryPath, `\n${markdown}\n`, "utf8");
  }
  console.log(markdown);
  return 0;
}
