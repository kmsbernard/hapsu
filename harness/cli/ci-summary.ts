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

export interface CiSummaryReport {
  readonly markdown: string;
  readonly failure: string | null;
}

/**
 * A golden-row diff needs a changelog entry appended after the base log.
 * `pnpm harness rows update --reason` appends one entry whenever it writes rows,
 * so that command leaves this check passing. A hand edit of `*.rows.json` does not.
 */
export function rowsChangelogGap(rowsChanged: boolean, addedNotes: number): string | null {
  if (!rowsChanged || addedNotes > 0) return null;
  return (
    "Golden rows changed without a new entry in fixtures/rows-changelog.json " +
    "(hand-edited or bypassed `pnpm harness rows update`)."
  );
}

/**
 * Computes the CI PR summary of waivers and golden-row changes against `baseRef` (§4.2, §7.4–7.5).
 *
 * Addresses B3 & B4:
 * - Prints ONLY changelog entries added since `mergeBase`, and fails if golden rows
 *   changed without a new changelog entry.
 * - Detects Format 2 `expect` changes, `.calls.json` changes, manifest
 *   `uncovered`/`unsupportedSteps`/`noBrowserPrivacyMarkersReason` entry deltas, and deleted or
 *   renamed `.rows.json` files.
 */
export function buildCiSummaryMarkdown(options: CiSummaryOptions): CiSummaryReport {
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
    return { markdown: `${sections.join("\n")}\n`, failure: null };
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
  let addedNotesCount = 0;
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
    addedNotesCount = addedNotes.length;
    const gap = rowsChangelogGap(true, addedNotesCount);

    sections.push("\n### Golden-rows change note(s) in this PR");
    if (gap !== null) {
      sections.push(`**CI failure:** ${gap}`);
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

  // Match deleted base multi-request bundles (`{ requests: { "01": RowsFile } }`) against newly
  // added split per-request `*-<seq>.rows.json` files so structural splits report exact row diffs.
  const addedByBase = new Map<string, ParsedChange>();
  for (const a of addedRows) addedByBase.set(path.basename(a.newPath), a);

  const splitDiffs: GoldenRowDiff[] = [];
  const splitComparisons: string[] = [];
  const consumedDeleted = new Set<string>();
  const consumedAdded = new Set<string>();

  for (const d of deletedRows) {
    const beforeRaw = tryReadJson(tryGitShow(mergeBase, d.oldPath)) as
      | { requests?: Record<string, RowsFile> }
      | undefined;
    if (!beforeRaw || typeof beforeRaw !== "object" || !beforeRaw.requests) continue;
    const slug = path.basename(d.oldPath, ".rows.json");
    const matchedEntries: { seq: string; added: ParsedChange; before: RowsFile }[] = [];
    for (const [seq, beforeEntry] of Object.entries(beforeRaw.requests)) {
      const targetName = `${slug}-${seq}.rows.json`;
      const addedMatch = addedByBase.get(targetName);
      if (addedMatch) {
        matchedEntries.push({ seq, added: addedMatch, before: beforeEntry });
      }
    }
    if (
      matchedEntries.length === Object.keys(beforeRaw.requests).length &&
      matchedEntries.length > 0
    ) {
      consumedDeleted.add(d.oldPath);
      for (const m of matchedEntries) {
        consumedAdded.add(m.added.newPath);
        const after = readWorkingJson(m.added.newPath) as RowsFile | undefined;
        if (!after || !("events" in after)) continue;
        const baseId = m.added.newPath.slice(0, -".rows.json".length);
        const sample = (after.events[0] ?? m.before.events[0]) as
          | Record<string, unknown>
          | undefined;
        const { protocol, senderId } = inferProtocolSenderFromRows(m.added.newPath, sample);
        const cmp = compareGoldenRows(
          stubFixture(baseId, protocol, senderId),
          {
            events: after.events as unknown as Record<string, unknown>[],
            identityEdges: after.identity_edges as unknown as Record<string, unknown>[],
          },
          m.before,
        );
        splitDiffs.push(...cmp.diffs);
      }
      splitComparisons.push(`split: ${d.oldPath} → ${matchedEntries.length} per-request file(s)`);
    }
  }

  const remainingDeletedRows = deletedRows.filter((d) => !consumedDeleted.has(d.oldPath));
  const remainingAddedRows = addedRows.filter((a) => !consumedAdded.has(a.newPath));

  // Deleted golden rows (B4)
  if (remainingDeletedRows.length > 0) {
    sections.push(`\n### Deleted golden rows (${remainingDeletedRows.length} file(s))`);
    for (const d of remainingDeletedRows) {
      sections.push(`- \`D\` \`${d.oldPath}\``);
    }
  }

  // Modified, renamed, or split golden rows (B4)
  if (modifiedOrRenamedRows.length > 0 || splitComparisons.length > 0) {
    const diffs: GoldenRowDiff[] = [...splitDiffs];
    const structuralChanges: string[] = [...splitComparisons];

    for (const ch of modifiedOrRenamedRows) {
      if (ch.status === "R") {
        structuralChanges.push(`renamed: ${ch.oldPath} → ${ch.newPath}`);
      }
      const before = tryReadJson(tryGitShow(mergeBase, ch.oldPath)) as RowsFile | undefined;
      const after = readWorkingJson(ch.newPath) as RowsFile | undefined;
      if (!before || !after) continue;
      const baseId = ch.newPath.slice(0, -".rows.json".length);

      if ("events" in after && "events" in before) {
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

    sections.push(
      `\n### Modified / renamed / split golden rows (${modifiedOrRenamedRows.length + splitComparisons.length} entry/entries)`,
    );
    if (structuralChanges.length > 0) {
      for (const s of structuralChanges) sections.push(`- ${s}`);
    }
    sections.push("```text");
    sections.push(formatGroupedRowChanges(summarizeRowChanges(diffs)));
    sections.push("```");
  }

  // First-generation column distribution for newly added golden rows files (§7.4 item 4, N3)
  if (remainingAddedRows.length > 0) {
    const entries: { protocol: string; senderId: string; events: Record<string, unknown>[] }[] = [];
    let totalEdges = 0;

    for (const ch of remainingAddedRows) {
      const parsed = readWorkingJson(ch.newPath) as RowsFile | undefined;
      if (!parsed || !("events" in parsed)) continue;
      totalEdges += parsed.identity_edges.length;
      const sample = parsed.events[0] as Record<string, unknown> | undefined;
      const { protocol, senderId } = inferProtocolSenderFromRows(ch.newPath, sample);
      entries.push({
        protocol,
        senderId,
        events: parsed.events as unknown as Record<string, unknown>[],
      });
    }
    const dist = computeColumnDistribution(entries);
    sections.push(
      `\n### First-generation golden rows column distribution (${remainingAddedRows.length} new file(s), ${totalEdges} identity_edges)`,
    );
    sections.push(formatColumnDistributionMarkdown(dist));
  }

  const gap = rowsChangelogGap(totalRowsChanged > 0, addedNotesCount);
  return { markdown: `${sections.join("\n")}\n`, failure: gap };
}

export function runCiSummary(args: readonly string[]): number {
  const baseIdx = args.indexOf("--base");
  const baseRef = (baseIdx !== -1 ? args[baseIdx + 1] : undefined) ?? "origin/main";
  const report = buildCiSummaryMarkdown({ baseRef });
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    fs.appendFileSync(summaryPath, `\n${report.markdown}\n`, "utf8");
  }
  console.log(report.markdown);
  if (report.failure !== null) {
    console.error(`ci-summary: ${report.failure}`);
    return 1;
  }
  return 0;
}
