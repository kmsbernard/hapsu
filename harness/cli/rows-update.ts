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
  type MultiRequestRowsFile,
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
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as RowsFile | MultiRequestRowsFile;
  if (seqKey !== undefined) {
    return (parsed as MultiRequestRowsFile).requests?.[seqKey];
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
 * 1. Runs the real Miniflare replay suite with `HARNESS_SKIP_GOLDEN=1` and `HARNESS_DUMP_ACTUAL_PATH`.
 *    If Layer 1 or Layer 2 fails, refuses to write anything (exit 1).
 * 2. Compares actual rows against existing `*.rows.json` files.
 * 3. Enforces `--expect` & `--reason` via `validateRowsUpdateGuard` (refuses updates outside `--expect`).
 * 4. Writes updated `*.rows.json` files and appends a committed change note to `fixtures/rows-changelog.json`.
 */
export function runRowsUpdate(args: readonly string[]): number {
  const expectRaw = parseFlag(args, "--expect") ?? "";
  const reason = parseFlag(args, "--reason") ?? "";
  const protocolFilter = parseFlag(args, "--protocol");
  const firstGen = args.includes("--first-gen");

  const expectColumns = expectRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (reason.trim().length === 0) {
    console.error("ERROR: rows update requires --reason <text>.");
    return 1;
  }
  if (!firstGen && expectColumns.length === 0) {
    console.error(
      "ERROR: rows update requires --expect <col1,col2,...> (or --first-gen for initial generation).",
    );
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

    // Compare against existing golden rows to compute changed columns and grouped summary.
    const allDiffs: GoldenRowDiff[] = [];
    const changedColumns = new Set<string>();
    let missingExisting = 0;

    for (const fixtureId of fixtureIds) {
      const entry = dumped[fixtureId] as DumpedEntry;
      const { filePath, seqKey } = resolveRowsFilePath(fixtureId);
      const existing = readExistingRows(filePath, seqKey);
      if (!existing) {
        missingExisting++;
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

    const isFirstGen = firstGen && missingExisting > 0;
    const guard = validateRowsUpdateGuard({
      changedColumns: [...changedColumns].sort(),
      expectColumns,
      reason,
      firstGeneration: isFirstGen,
    });

    if (!guard.ok) {
      console.error(`\nREFUSED: ${guard.reason}`);
      console.error("\nGrouped differences:");
      console.error(formatGroupedRowChanges(summarizeRowChanges(allDiffs)));
      return 1;
    }

    // Group writes by target `.rows.json` path (multi-request web files write one combined file).
    const singleWrites = new Map<string, RowsFile>();
    const multiWrites = new Map<string, Record<string, RowsFile>>();

    for (const fixtureId of fixtureIds) {
      const entry = dumped[fixtureId] as DumpedEntry;
      const { filePath, seqKey } = resolveRowsFilePath(fixtureId);
      if (seqKey !== undefined) {
        let map = multiWrites.get(filePath);
        if (!map) {
          map = {};
          if (fs.existsSync(filePath)) {
            const prev = JSON.parse(fs.readFileSync(filePath, "utf8")) as MultiRequestRowsFile;
            Object.assign(map, prev.requests ?? {});
          }
          multiWrites.set(filePath, map);
        }
        map[seqKey] = entry.rows;
      } else {
        singleWrites.set(filePath, entry.rows);
      }
    }

    let filesWritten = 0;
    for (const [filePath, rows] of singleWrites.entries()) {
      const next = `${JSON.stringify(rows, null, 2)}\n`;
      if (!fs.existsSync(filePath) || fs.readFileSync(filePath, "utf8") !== next) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, next, "utf8");
        filesWritten++;
      }
    }
    for (const [filePath, requests] of multiWrites.entries()) {
      const sortedRequests: Record<string, RowsFile> = {};
      for (const k of Object.keys(requests).sort()) {
        sortedRequests[k] = requests[k] as RowsFile;
      }
      const next = `${JSON.stringify({ requests: sortedRequests }, null, 2)}\n`;
      if (!fs.existsSync(filePath) || fs.readFileSync(filePath, "utf8") !== next) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, next, "utf8");
        filesWritten++;
      }
    }

    const groupedSummary = isFirstGen
      ? `First generation: ${fixtureIds.length} fixtures written across ${filesWritten} .rows.json files`
      : formatGroupedRowChanges(summarizeRowChanges(allDiffs));

    // Append committed change note (§7.4 item 2)
    const changelog: ChangelogEntry[] = fs.existsSync(CHANGELOG_PATH)
      ? (JSON.parse(fs.readFileSync(CHANGELOG_PATH, "utf8")) as ChangelogEntry[])
      : [];
    changelog.push({
      timestamp: new Date().toISOString(),
      first_generation: isFirstGen,
      expect: expectColumns,
      reason,
      ...(protocolFilter ? { protocol: protocolFilter } : {}),
      files_written: filesWritten,
      summary: groupedSummary,
    });
    fs.writeFileSync(CHANGELOG_PATH, `${JSON.stringify(changelog, null, 2)}\n`, "utf8");

    console.log(`\nUpdated ${filesWritten} golden rows file(s).`);
    console.log(`Summary:\n${groupedSummary}\n`);

    if (isFirstGen) {
      const dist = computeColumnDistribution(
        fixtureIds.map((id) => {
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
