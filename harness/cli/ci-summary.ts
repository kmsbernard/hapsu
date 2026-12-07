import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  compareGoldenRows,
  computeColumnDistribution,
  formatColumnDistributionMarkdown,
  formatGroupedRowChanges,
  type GoldenRowDiff,
  isFormat2FixtureFile,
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

function tryReadJson(text: string | null): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function readWorkingJson(filePath: string): unknown {
  const abs = path.join(REPO_ROOT, filePath);
  if (!fs.existsSync(abs)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(abs, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Infers `(protocol, senderId)` from the rows themselves first (platform + sdk_name), falling
 * back to path segments — zero hardcoded protocol or sender names (N3).
 */
function inferProtocolSenderFromRows(
  filePath: string,
  sampleEvent?: Record<string, unknown>,
): { protocol: string; senderId: string } {
  const protocolFromRow =
    typeof sampleEvent?.source_protocol === "string" ? sampleEvent.source_protocol : undefined;
  const platform = typeof sampleEvent?.platform === "string" ? sampleEvent.platform : undefined;
  const sdkName = typeof sampleEvent?.sdk_name === "string" ? sampleEvent.sdk_name : undefined;

  const parts = filePath.split("/");
  const protocolFromPath =
    parts[0] === "fixtures" && parts[1]
      ? parts[1]
      : path.basename(filePath).split("-")[0] || "unknown";
  const protocol = protocolFromRow ?? protocolFromPath;

  if (sdkName && platform) {
    return { protocol, senderId: `${sdkName} (${platform})` };
  }
  if (parts[0] === "fixtures" && parts.length >= 4) {
    return { protocol, senderId: parts.slice(2, -1).join("/") };
  }
  return { protocol, senderId: platform ?? "unknown" };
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

interface ParsedChange {
  readonly status: "A" | "M" | "D" | "R";
  readonly oldPath: string;
  readonly newPath: string;
}

function parseNameStatus(raw: string): ParsedChange[] {
  const changes: ParsedChange[] = [];
  for (const line of raw.split("\n").filter(Boolean)) {
    const parts = line.split("\t");
    const code = parts[0] ?? "";
    if (code.startsWith("R") && parts[1] && parts[2]) {
      changes.push({ status: "R", oldPath: parts[1], newPath: parts[2] });
    } else if (code.startsWith("A") && parts[1]) {
      changes.push({ status: "A", oldPath: parts[1], newPath: parts[1] });
    } else if (code.startsWith("D") && parts[1]) {
      changes.push({ status: "D", oldPath: parts[1], newPath: parts[1] });
    } else if (code.startsWith("M") && parts[1]) {
      changes.push({ status: "M", oldPath: parts[1], newPath: parts[1] });
    }
  }
  return changes;
}

interface WaiverDelta {
  readonly kind: string;
  readonly target: string;
  readonly detail: string;
}

function extractManifestWaiverLines(source: string | null): readonly string[] {
  if (!source) return [];
  const matches: string[] = [];
  const patterns = [
    /target:\s*"([^"]+)"[\s\S]{0,200}?reason:\s*"([^"]+)"/g,
    /step:\s*"([^"]+)"[\s\S]{0,200}?reason:\s*"([^"]+)"/g,
    /noBrowserPrivacyMarkersReason:\s*"([^"]+)"/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null = re.exec(source);
    while (m !== null) {
      matches.push(m[2] ? `${m[1]} — ${m[2]}` : (m[1] ?? ""));
      m = re.exec(source);
    }
  }
  return matches.sort();
}

export interface CiSummaryOptions {
  readonly baseRef: string;
}

/**
 * Computes the CI PR summary of waivers and golden-row changes against `baseRef` (§4.2, §7.4–7.5).
 *
 * Addresses B3 & B4:
 * - Prints ONLY changelog entries added since `mergeBase`, and warns loudly if golden rows
 *   changed without a new changelog entry.
 * - Detects Format 2 `expect` changes, sidecar changes, `.calls.json` changes, manifest
 *   `uncovered`/`unsupportedSteps`/`noBrowserPrivacyMarkersReason` entry deltas, deleted and
 *   renamed `.rows.json` files, and added/removed request keys in multi-request `.rows.json`.
 */
export function buildCiSummaryMarkdown(options: CiSummaryOptions): string {
  let mergeBase: string;
  try {
    mergeBase = git(["merge-base", options.baseRef, "HEAD"]);
  } catch {
    mergeBase = options.baseRef;
  }

  const changedRaw = git(["diff", "--name-status", "-M", mergeBase, "HEAD"]);
  const changes = parseNameStatus(changedRaw);

  const waiverDeltas: WaiverDelta[] = [];
  const addedRows: ParsedChange[] = [];
  const modifiedOrRenamedRows: ParsedChange[] = [];
  const deletedRows: ParsedChange[] = [];

  for (const ch of changes) {
    const filePath = ch.newPath;

    if (filePath.endsWith(".rows.json") || ch.oldPath.endsWith(".rows.json")) {
      if (ch.status === "A") addedRows.push(ch);
      else if (ch.status === "D") deletedRows.push(ch);
      else modifiedOrRenamedRows.push(ch);
      continue;
    }

    if (filePath.endsWith(".calls.json")) {
      waiverDeltas.push({
        kind: "calls",
        target: filePath,
        detail: `${ch.status === "A" ? "added" : ch.status === "D" ? "removed" : "modified"} call facts`,
      });
      continue;
    }

    if (filePath.endsWith("legacy-sidecars.json")) {
      waiverDeltas.push({
        kind: "fixture_expect",
        target: filePath,
        detail: `${ch.status} legacy sidecar expectations/timestamps`,
      });
      continue;
    }

    // Format 2 fixture files: detect any added/changed/removed `expect` field (B4).
    if (
      filePath.endsWith(".json") &&
      (filePath.startsWith("fixtures/") || filePath.includes("/fixtures/"))
    ) {
      const beforeObj = tryReadJson(tryGitShow(mergeBase, ch.oldPath));
      const afterObj = ch.status === "D" ? undefined : readWorkingJson(filePath);
      const beforeF2 = isFormat2FixtureFile(beforeObj) ? beforeObj : undefined;
      const afterF2 = isFormat2FixtureFile(afterObj) ? afterObj : undefined;
      if (beforeF2 || afterF2) {
        const bExp = JSON.stringify(beforeF2?.expect ?? null);
        const aExp = JSON.stringify(afterF2?.expect ?? null);
        if (bExp !== aExp && (beforeF2?.expect !== undefined || afterF2?.expect !== undefined)) {
          waiverDeltas.push({
            kind: "fixture_expect",
            target: filePath,
            detail: `expect: ${bExp} → ${aExp}`,
          });
        }
      }
      continue;
    }

    // Protocol manifests: diff exact uncovered / unsupportedSteps / privacy opt-out entries (B4).
    if (/^harness\/protocols\/[^/]+\/.+\.ts$/.test(filePath)) {
      const beforeLines = new Set(extractManifestWaiverLines(tryGitShow(mergeBase, ch.oldPath)));
      const afterText =
        ch.status === "D"
          ? null
          : fs.existsSync(path.join(REPO_ROOT, filePath))
            ? fs.readFileSync(path.join(REPO_ROOT, filePath), "utf8")
            : null;
      const afterLines = new Set(extractManifestWaiverLines(afterText));
      for (const entry of afterLines) {
        if (!beforeLines.has(entry)) {
          waiverDeltas.push({ kind: "uncovered", target: filePath, detail: `added: ${entry}` });
        }
      }
      for (const entry of beforeLines) {
        if (!afterLines.has(entry)) {
          waiverDeltas.push({ kind: "uncovered", target: filePath, detail: `removed: ${entry}` });
        }
      }
      continue;
    }

    if (/^harness\/services\/[^/]+\//.test(filePath)) {
      waiverDeltas.push({
        kind: "oracle_comparison",
        target: filePath,
        detail: `${ch.status} service oracle/comparison file`,
      });
    }
  }

  const totalRowsChanged = addedRows.length + modifiedOrRenamedRows.length + deletedRows.length;

  const sections: string[] = ["## Verification Harness — Waivers & Golden Rows Summary"];

  if (waiverDeltas.length === 0 && totalRowsChanged === 0) {
    sections.push("\nNo waivers or golden rows changed relative to base.");
    return `${sections.join("\n")}\n`;
  }

  sections.push(
    `\nBase: \`${mergeBase.slice(0, 8)}\` · Waiver deltas: **${waiverDeltas.length}** · Golden-row files changed: **${totalRowsChanged}** (+${addedRows.length} / ~${modifiedOrRenamedRows.length} / -${deletedRows.length})`,
  );

  if (waiverDeltas.length > 0) {
    sections.push("\n### Waivers changed relative to base");
    for (const w of waiverDeltas) {
      sections.push(`- **[${w.kind}]** \`${w.target}\`: ${w.detail}`);
    }
  }

  // Changelog notes added strictly SINCE mergeBase (B3).
  if (totalRowsChanged > 0) {
    const baseLog =
      (tryReadJson(tryGitShow(mergeBase, "fixtures/rows-changelog.json")) as unknown[]) ?? [];
    const headLog =
      (readWorkingJson("fixtures/rows-changelog.json") as {
        timestamp: string;
        reason: string;
        expect: string[];
        first_generation: boolean;
      }[]) ?? [];
    const addedNotes = headLog.slice(baseLog.length);

    sections.push("\n### Golden-rows change note(s) in this PR");
    if (addedNotes.length === 0) {
      sections.push(
        "> [!WARNING]\n> Golden rows changed without a new entry in `fixtures/rows-changelog.json` (hand-edited or bypassed `pnpm harness rows update`).",
      );
    } else {
      for (const note of addedNotes) {
        const cols =
          note.expect.length > 0
            ? note.expect.map((c) => `\`${c}\``).join(", ")
            : note.first_generation
              ? "(first generation)"
              : "(none)";
        sections.push(`- **Reason:** ${note.reason} · **Expected:** ${cols} · ${note.timestamp}`);
      }
    }
  }

  // Deleted golden rows (B4)
  if (deletedRows.length > 0) {
    sections.push(`\n### Deleted golden rows (${deletedRows.length} file(s))`);
    for (const d of deletedRows) {
      sections.push(`- \`D\` \`${d.oldPath}\``);
    }
  }

  // Modified or renamed golden rows, including multi-request additions/removals (B4)
  if (modifiedOrRenamedRows.length > 0) {
    const diffs: GoldenRowDiff[] = [];
    const structuralChanges: string[] = [];

    for (const ch of modifiedOrRenamedRows) {
      if (ch.status === "R") {
        structuralChanges.push(`renamed: ${ch.oldPath} → ${ch.newPath}`);
      }
      const before = tryReadJson(tryGitShow(mergeBase, ch.oldPath)) as
        | RowsFile
        | MultiRequestRowsFile
        | undefined;
      const after = readWorkingJson(ch.newPath) as RowsFile | MultiRequestRowsFile | undefined;
      if (!before || !after) continue;
      const baseId = ch.newPath.slice(0, -".rows.json".length);

      if ("requests" in after && "requests" in before) {
        const allSeqs = new Set([...Object.keys(before.requests), ...Object.keys(after.requests)]);
        for (const seq of [...allSeqs].sort()) {
          const bEntry = before.requests[seq];
          const aEntry = after.requests[seq];
          if (!bEntry && aEntry) {
            structuralChanges.push(
              `added request entry: ${baseId}#${seq} (${aEntry.events.length} event(s))`,
            );
            continue;
          }
          if (bEntry && !aEntry) {
            structuralChanges.push(
              `removed request entry: ${baseId}#${seq} (${bEntry.events.length} event(s))`,
            );
            continue;
          }
          if (bEntry && aEntry) {
            const sample = (aEntry.events[0] ?? bEntry.events[0]) as
              | Record<string, unknown>
              | undefined;
            const { protocol, senderId } = inferProtocolSenderFromRows(ch.newPath, sample);
            const cmp = compareGoldenRows(
              stubFixture(`${baseId}#${seq}`, protocol, senderId),
              {
                events: aEntry.events as unknown as Record<string, unknown>[],
                identityEdges: aEntry.identity_edges as unknown as Record<string, unknown>[],
              },
              bEntry,
            );
            diffs.push(...cmp.diffs);
          }
        }
      } else if ("events" in after && "events" in before) {
        const sample = (after.events[0] ?? before.events[0]) as Record<string, unknown> | undefined;
        const { protocol, senderId } = inferProtocolSenderFromRows(ch.newPath, sample);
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

    sections.push(`\n### Modified / renamed golden rows (${modifiedOrRenamedRows.length} file(s))`);
    if (structuralChanges.length > 0) {
      for (const s of structuralChanges) sections.push(`- ${s}`);
    }
    sections.push("```text");
    sections.push(formatGroupedRowChanges(summarizeRowChanges(diffs)));
    sections.push("```");
  }

  // First-generation column distribution for newly added golden rows files (§7.4 item 4, N3)
  if (addedRows.length > 0) {
    const entries: { protocol: string; senderId: string; events: Record<string, unknown>[] }[] = [];
    let totalEdges = 0;

    for (const ch of addedRows) {
      const parsed = readWorkingJson(ch.newPath) as RowsFile | MultiRequestRowsFile | undefined;
      if (!parsed) continue;
      if ("requests" in parsed) {
        for (const req of Object.values(parsed.requests)) {
          totalEdges += req.identity_edges.length;
          const sample = req.events[0] as Record<string, unknown> | undefined;
          const { protocol, senderId } = inferProtocolSenderFromRows(ch.newPath, sample);
          entries.push({
            protocol,
            senderId,
            events: req.events as unknown as Record<string, unknown>[],
          });
        }
      } else if ("events" in parsed) {
        totalEdges += parsed.identity_edges.length;
        const sample = parsed.events[0] as Record<string, unknown> | undefined;
        const { protocol, senderId } = inferProtocolSenderFromRows(ch.newPath, sample);
        entries.push({
          protocol,
          senderId,
          events: parsed.events as unknown as Record<string, unknown>[],
        });
      }
    }
    const dist = computeColumnDistribution(entries);
    sections.push(
      `\n### First-generation golden rows column distribution (${addedRows.length} new file(s), ${totalEdges} identity_edges)`,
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
