import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  compareGoldenRows,
  computeColumnDistribution,
  formatColumnDistributionMarkdown,
  formatGroupedRowChanges,
  type GoldenRowDiff,
  type LoadedFixture,
  type RowsFile,
  summarizeRowChanges,
  validateRowsUpdateGuard,
} from "../core/index.ts";

interface DumpedEntry {
  readonly protocol: string;
  readonly senderId: string;
  readonly rows: RowsFile;
}

interface ChangelogEntry {
  readonly timestamp: string;
  readonly first_generation: boolean;
  readonly expect: readonly string[];
  readonly reason: string;
  readonly protocol?: string | undefined;
  readonly files_written: number;
  readonly new_fixtures: number;
  readonly summary: string;
}

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const CHANGELOG_PATH = path.join(REPO_ROOT, "fixtures/rows-changelog.json");

function parseFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function resolveRowsFilePath(fixtureId: string): {
  readonly filePath: string;
  readonly seqKey?: string | undefined;
} {
  const hashIdx = fixtureId.indexOf("#");
  if (hashIdx !== -1) {
    const base = fixtureId.slice(0, hashIdx);
    const seqKey = fixtureId.slice(hashIdx + 1);
    return { filePath: path.join(REPO_ROOT, `${base}.rows.json`), seqKey };
  }
  return { filePath: path.join(REPO_ROOT, `${fixtureId}.rows.json`) };
}

function readExistingRows(filePath: string, seqKey?: string): RowsFile | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as
    | RowsFile
    | { requests?: Record<string, RowsFile> };
  if (seqKey !== undefined) {
    return (parsed as { requests?: Record<string, RowsFile> }).requests?.[seqKey];
  }
  return parsed as RowsFile;
}

function makeStubFixture(fixtureId: string, entry: DumpedEntry): LoadedFixture {
  return {
    format: 2,
    id: fixtureId,
    protocol: entry.protocol,
    scenario: "",
    seq: 1,
    origin: "recorded",
    upstream: "stub",
    wire: "original",
    legacy: false,
    sender: { id: entry.senderId, version: "" },
    received_at: "",
    client_ip: "",
    request: {
      method: "POST",
      path: "",
      query: "",
      headers: {},
      body_base64: "",
      body_text: null,
    },
    response: { status: 200, body: null },
    expect: { rejected: [], discarded: {}, time_basis: ["client", "corrected"] },
  };
}

/**
 * Runs `pnpm harness rows update --expect <cols> --reason <text> [--first-gen] [--protocol P]` (§7.4).
 *
 * Per-fixture guard semantics (B2):
 * 1. Runs real Miniflare Layer 1 replay with `HARNESS_SKIP_GOLDEN=1` + `HARNESS_DUMP_ACTUAL_PATH`.
 *    Refuses to write anything if Layer 1 (or Layer 2) fails.
 * 2. Every fixture that ALREADY has golden rows ALWAYS goes through `--expect` validation —
 *    `--first-gen` NEVER disables `--expect` on existing fixtures!
 * 3. Every fixture with NO existing golden rows REQUIRES `--first-gen` — without `--first-gen`,
 *    creating new golden rows files is refused so no new fixture bypasses first-gen review.
 * 4. Runs Biome formatting on written files and skips writing a changelog note when nothing changed (N2).
 */
export function runRowsUpdate(args: readonly string[]): number {
  const expectRaw = parseFlag(args, "--expect") ?? "";
  const reason = parseFlag(args, "--reason") ?? "";
  const protocolFilter = parseFlag(args, "--protocol");
  const allowFirstGen = args.includes("--first-gen");

  const expectColumns = expectRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (reason.trim().length === 0) {
    console.error("ERROR: rows update requires --reason <text>.");
    return 1;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-rows-update-"));
  const dumpPath = path.join(tmpDir, "actual-rows.json");
  const reportPath = path.join(tmpDir, "report.json");

  try {
    console.log("Running Layer 1 replay in Miniflare to verify invariants and collect rows...");
    const res = spawnSync(
      "pnpm",
      ["--filter", "@hapsu/ingest", "exec", "vitest", "run", "test/harness-replay.test.ts"],
      {
        cwd: REPO_ROOT,
        stdio: "inherit",
        env: {
          ...process.env,
          HARNESS_SKIP_GOLDEN: "1",
          HARNESS_DUMP_ACTUAL_PATH: dumpPath,
          HARNESS_REPORT_PATH: reportPath,
          ...(protocolFilter ? { HARNESS_FILTER_PROTOCOL: protocolFilter } : {}),
        },
      },
    );

    if (res.status !== 0) {
      console.error(
        "\nREFUSED: Layer 1 (or Layer 2) checks failed. Fix the underlying failure before updating golden rows (§7.4).",
      );
      return 1;
    }

    if (!fs.existsSync(dumpPath)) {
      console.error("ERROR: Replay succeeded but produced no actual rows dump.");
      return 1;
    }

    const dumped = JSON.parse(fs.readFileSync(dumpPath, "utf8")) as Record<string, DumpedEntry>;
    const fixtureIds = Object.keys(dumped).sort();
    if (fixtureIds.length === 0) {
      console.error("ERROR: No ingest fixtures matched the filter.");
      return 1;
    }

    // Separate existing fixtures (ALWAYS checked against --expect) from new fixtures (require --first-gen).
    const allDiffs: GoldenRowDiff[] = [];
    const changedColumns = new Set<string>();
    const newFixtureIds: string[] = [];

    for (const fixtureId of fixtureIds) {
      const entry = dumped[fixtureId] as DumpedEntry;
      const { filePath, seqKey } = resolveRowsFilePath(fixtureId);
      const existing = readExistingRows(filePath, seqKey);
      if (!existing) {
        newFixtureIds.push(fixtureId);
        continue;
      }
      const cmp = compareGoldenRows(
        makeStubFixture(fixtureId, entry),
        {
          events: entry.rows.events as unknown as Record<string, unknown>[],
          identityEdges: entry.rows.identity_edges as unknown as Record<string, unknown>[],
        },
        existing,
      );
      allDiffs.push(...cmp.diffs);
      for (const col of cmp.changedColumns) changedColumns.add(col);
    }

    // Refuse creating new golden rows without --first-gen (B2).
    if (newFixtureIds.length > 0 && !allowFirstGen) {
      console.error(
        `\nREFUSED: ${newFixtureIds.length} fixture(s) have no existing golden rows (e.g. ${newFixtureIds[0]}). Pass --first-gen to generate initial golden rows and inspect their column distribution (§7.4).`,
      );
      return 1;
    }

    // Always enforce --expect on any existing fixture that changed (even when --first-gen is set, B2).
    if (changedColumns.size > 0) {
      const guard = validateRowsUpdateGuard({
        changedColumns: [...changedColumns].sort(),
        expectColumns,
        reason,
        firstGeneration: false,
      });
      if (!guard.ok) {
        console.error(`\nREFUSED: ${guard.reason}`);
        console.error("\nGrouped differences:");
        console.error(formatGroupedRowChanges(summarizeRowChanges(allDiffs)));
        return 1;
      }
    }

    // Group writes by target `.rows.json` path (rebuild multi-request maps cleanly to prune stale keys, N7).
    const singleWrites = new Map<string, RowsFile>();
    const multiWrites = new Map<string, Record<string, RowsFile>>();

    for (const fixtureId of fixtureIds) {
      const entry = dumped[fixtureId] as DumpedEntry;
      const { filePath, seqKey } = resolveRowsFilePath(fixtureId);
      if (seqKey !== undefined) {
        let map = multiWrites.get(filePath);
        if (!map) {
          map = {};
          multiWrites.set(filePath, map);
        }
        map[seqKey] = entry.rows;
      } else {
        singleWrites.set(filePath, entry.rows);
      }
    }

    const writtenPaths: string[] = [];
    for (const [filePath, rows] of singleWrites.entries()) {
      const prevParsed = fs.existsSync(filePath)
        ? JSON.parse(fs.readFileSync(filePath, "utf8"))
        : undefined;
      if (prevParsed !== undefined && JSON.stringify(prevParsed) === JSON.stringify(rows)) {
        continue;
      }
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, `${JSON.stringify(rows, null, 2)}\n`, "utf8");
      writtenPaths.push(filePath);
    }
    for (const [filePath, requests] of multiWrites.entries()) {
      const sortedRequests: Record<string, RowsFile> = {};
      for (const k of Object.keys(requests).sort()) {
        sortedRequests[k] = requests[k] as RowsFile;
      }
      const nextObj = { requests: sortedRequests };
      const prevParsed = fs.existsSync(filePath)
        ? JSON.parse(fs.readFileSync(filePath, "utf8"))
        : undefined;
      if (prevParsed !== undefined && JSON.stringify(prevParsed) === JSON.stringify(nextObj)) {
        continue;
      }
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, `${JSON.stringify(nextObj, null, 2)}\n`, "utf8");
      writtenPaths.push(filePath);
    }

    if (writtenPaths.length === 0) {
      console.log("\nNo golden rows changed; nothing written and no changelog entry appended.");
      return 0;
    }

    // Format written files with Biome so `pnpm lint` stays green (N2).
    spawnSync("pnpm", ["exec", "biome", "check", "--write", ...writtenPaths], {
      cwd: REPO_ROOT,
      stdio: "ignore",
    });

    const summaryParts: string[] = [];
    if (newFixtureIds.length > 0) {
      summaryParts.push(`First generation: ${newFixtureIds.length} new fixture(s)`);
    }
    if (allDiffs.length > 0) {
      summaryParts.push(formatGroupedRowChanges(summarizeRowChanges(allDiffs)));
    }
    const groupedSummary = summaryParts.join("\n") || `Updated ${writtenPaths.length} file(s)`;

    // Append committed change note (§7.4 item 2)
    const changelog: ChangelogEntry[] = fs.existsSync(CHANGELOG_PATH)
      ? (JSON.parse(fs.readFileSync(CHANGELOG_PATH, "utf8")) as ChangelogEntry[])
      : [];
    changelog.push({
      timestamp: new Date().toISOString(),
      first_generation: newFixtureIds.length > 0 && allDiffs.length === 0,
      expect: expectColumns,
      reason,
      ...(protocolFilter ? { protocol: protocolFilter } : {}),
      files_written: writtenPaths.length,
      new_fixtures: newFixtureIds.length,
      summary: groupedSummary,
    });
    fs.writeFileSync(CHANGELOG_PATH, `${JSON.stringify(changelog, null, 2)}\n`, "utf8");
    spawnSync("pnpm", ["exec", "biome", "check", "--write", CHANGELOG_PATH], {
      cwd: REPO_ROOT,
      stdio: "ignore",
    });

    console.log(`\nUpdated ${writtenPaths.length} golden rows file(s).`);
    console.log(`Summary:\n${groupedSummary}\n`);

    if (newFixtureIds.length > 0) {
      const dist = computeColumnDistribution(
        newFixtureIds.map((id) => {
          const e = dumped[id] as DumpedEntry;
          return {
            protocol: e.protocol,
            senderId: e.senderId,
            events: e.rows.events,
          };
        }),
      );
      console.log("First-generation column distribution (review before merging, §7.4):");
      console.log(formatColumnDistributionMarkdown(dist));
    }

    return 0;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
