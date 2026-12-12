// Automated CI scratch SDK re-recording & offline local Worker replay for `pnpm harness drift`
// (H7, design §11, brief §6.2.common.6).
// ZERO hardcoded protocol, vendor, or SDK names — driven strictly by manifests & sender runtimes.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkScenarioCoverageAlignment,
  type Format2FixtureFile,
  isFormat2FixtureFile,
  type NormalizedCanonicalRow,
  type NormalizedFaultOutcome,
  type NormalizedRecordingSnapshot,
  normalizeFaultScenarios,
  type ProtocolHarness,
  type ScenarioCoverageAlignment,
  type Sender,
  type WorkerReplaySummary,
} from "../core/index.ts";

export type ScratchRecordMode = "payloads" | "faults";

export interface ScratchCommandStep {
  readonly kind: "install" | "record";
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

export type ScratchRecordPlan =
  | {
      readonly ok: true;
      readonly runtime: "python-uv" | "web-playwright";
      readonly protocol: string;
      readonly sender: string;
      readonly packageName: string;
      readonly targetVersion: string;
      readonly mode: ScratchRecordMode;
      readonly outDir: string;
      readonly fixturesDir: string;
      readonly faultsSearchDir: string;
      readonly steps: readonly ScratchCommandStep[];
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface CommandExecResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string | undefined;
}

export type CommandExecutor = (step: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}) => CommandExecResult;

export interface WorkerReplayFixtureEntry {
  readonly id: string;
  readonly scenario: string;
  readonly routeKind: "ingest" | "aux" | "unknown";
  readonly adapted: boolean;
  readonly status: number;
  readonly responseBody?: unknown;
  readonly responseHeaders?: Readonly<Record<string, string>> | undefined;
  readonly events: readonly Record<string, unknown>[];
  readonly identityEdges: readonly Record<string, unknown>[];
  readonly rejectedCount: number;
}

export interface WorkerReplayResponseInfo {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

export interface WorkerReplayBatchJson {
  readonly protocol: string;
  readonly replayedFixtures: number;
  readonly adaptedFixtures: number;
  readonly unadaptedFixtures: number;
  readonly totalRows: number;
  readonly totalRejected: number;
  readonly results: readonly WorkerReplayFixtureEntry[];
}

export interface WorkerReplayResult {
  readonly rows: readonly NormalizedCanonicalRow[];
  readonly rejectedCount: number;
  readonly statusByFilePath: ReadonlyMap<string, number>;
  readonly responseByFilePath?: ReadonlyMap<string, WorkerReplayResponseInfo> | undefined;
  readonly summary: WorkerReplaySummary;
}

export const defaultCommandExecutor: CommandExecutor = (step) => {
  const res = spawnSync(step.command, [...step.args], {
    cwd: step.cwd,
    env: step.env ? { ...process.env, ...step.env } : process.env,
    encoding: "utf8",
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    ...(res.error ? { error: res.error.message } : {}),
  };
};

const NON_CAPTURE_COMPANION_SUFFIXES = [".rows.json", ".calls.json", ".meta.json"] as const;

const NON_CAPTURE_COMPANION_FILENAMES = new Set([
  "meta.json",
  "report.json",
  "run.json",
  "session.json",
  "verification.json",
]);

const NON_CAPTURE_SUBDIRS = new Set(["results"]);

/**
 * Side recording sets made by their own recorders (harness/recorders/web/record-cookieless.mjs
 * and record-no-storage.mjs, #252) beside a pinned version's journey `recorded/` set. A scratch
 * re-recording never produces them, so drift skips them; otherwise they would always show as
 * scenarios missing from the candidate.
 */
const SIDE_RECORDING_SUBDIRS = new Set(["recorded-cookieless", "recorded-no-storage"]);

export interface ExpectedFixtureProvenance {
  readonly protocol: string;
  readonly senderId: string;
  readonly version: string;
  readonly packageName?: string | undefined;
}

export interface LoadedDiskFormat2Fixture {
  readonly filePath: string;
  readonly fixture: Format2FixtureFile;
}

/**
 * Collects Format 2 capture fixture JSON files recursively in deterministic sorted order,
 * skipping known non-capture companion, report, and metadata files (`.rows.json`, `.calls.json`,
 * `.meta.json`, `meta.json`, `report.json`, `run.json`, `session.json`, `verification.json`,
 * `results/` subdirectories, and the side recording sets `recorded-cookieless/` and
 * `recorded-no-storage/`).
 */
export function collectFormat2FixtureFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (NON_CAPTURE_SUBDIRS.has(entry.name) || SIDE_RECORDING_SUBDIRS.has(entry.name)) continue;
      out.push(...collectFormat2FixtureFiles(full));
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".json") &&
      !NON_CAPTURE_COMPANION_SUFFIXES.some((suffix) => entry.name.endsWith(suffix)) &&
      !NON_CAPTURE_COMPANION_FILENAMES.has(entry.name)
    ) {
      out.push(full);
    }
  }
  return out.sort();
}

/**
 * Validates that a Format 2 fixture matches the expected protocol, sender ID, SDK version, and
 * package provenance before replay or normalization. Throws on any missing or mismatched field.
 */
export function validateFormat2FixtureProvenance(
  filePath: string,
  rootDir: string,
  f2: Format2FixtureFile,
  expected: ExpectedFixtureProvenance,
): void {
  const rawRecord = f2 as unknown as Record<string, unknown>;
  if ("protocol" in rawRecord && rawRecord.protocol !== undefined) {
    if (typeof rawRecord.protocol !== "string" || rawRecord.protocol.trim() !== expected.protocol) {
      throw new Error(
        `Fixture provenance mismatch in ${filePath}: expected protocol="${expected.protocol}", got "${String(rawRecord.protocol)}"`,
      );
    }
  }

  const relParts = path.relative(rootDir, filePath).split(path.sep);
  if (relParts[0] === "fixtures" && relParts.length >= 3 && relParts[1]) {
    if (relParts[1] !== expected.protocol) {
      throw new Error(
        `Fixture provenance mismatch in ${filePath}: expected protocol="${expected.protocol}", got path protocol "${relParts[1]}"`,
      );
    }
  }

  const senderRaw = rawRecord.sender;
  if (typeof senderRaw !== "object" || senderRaw === null || Array.isArray(senderRaw)) {
    throw new Error(`Fixture provenance error in ${filePath}: missing sender metadata`);
  }
  const senderObj = senderRaw as Record<string, unknown>;
  const actualId = typeof senderObj.id === "string" ? senderObj.id.trim() : "";
  if (!actualId || actualId !== expected.senderId) {
    throw new Error(
      `Fixture provenance mismatch in ${filePath}: expected sender.id="${expected.senderId}", got "${actualId || String(senderObj.id ?? "")}"`,
    );
  }

  const actualVersion = typeof senderObj.version === "string" ? senderObj.version.trim() : "";
  if (!actualVersion || actualVersion !== expected.version) {
    throw new Error(
      `Fixture provenance mismatch in ${filePath}: expected sender.version="${expected.version}", got "${actualVersion || String(senderObj.version ?? "")}"`,
    );
  }

  if (expected.packageName) {
    const actualPackage = typeof senderObj.package === "string" ? senderObj.package.trim() : "";
    if (!actualPackage || actualPackage !== expected.packageName) {
      throw new Error(
        `Fixture provenance mismatch in ${filePath}: expected sender.package="${expected.packageName}", got "${actualPackage || String(senderObj.package ?? "")}"`,
      );
    }
  }
}

/**
 * Loads and strictly validates every Format 2 capture fixture in `dir`.
 * Fails closed (throwing with the exact file path) on any unreadable, unparseable, non-Format-2,
 * structurally invalid, or provenance-mismatched capture file.
 */
export function loadFormat2FixturesFromDir(
  dir: string,
  provenance?: ExpectedFixtureProvenance,
): readonly LoadedDiskFormat2Fixture[] {
  const files = collectFormat2FixtureFiles(dir);
  const loaded: LoadedDiskFormat2Fixture[] = [];

  for (const filePath of files) {
    let rawText: string;
    try {
      rawText = fs.readFileSync(filePath, "utf8");
    } catch (err) {
      throw new Error(
        `Failed to read capture fixture ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText) as unknown;
    } catch (err) {
      throw new Error(
        `Malformed JSON in capture fixture ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!isFormat2FixtureFile(parsed)) {
      throw new Error(
        `Invalid Format 2 capture fixture ${filePath}: expected format=2 and request object`,
      );
    }
    if (typeof parsed.request.method !== "string" || parsed.request.method.trim().length === 0) {
      throw new Error(`Invalid Format 2 capture fixture ${filePath}: missing request.method`);
    }
    if (typeof parsed.request.path !== "string" || parsed.request.path.trim().length === 0) {
      throw new Error(`Invalid Format 2 capture fixture ${filePath}: missing request.path`);
    }
    if (typeof parsed.scenario !== "string" || parsed.scenario.trim().length === 0) {
      throw new Error(`Invalid Format 2 capture fixture ${filePath}: missing scenario`);
    }

    if (provenance) {
      validateFormat2FixtureProvenance(filePath, dir, parsed, provenance);
    }

    loaded.push({ filePath, fixture: parsed });
  }

  return loaded;
}

/**
 * Pure planner that builds the exact scratch installation & recording steps for an automated
 * `python-uv` or `web-playwright` sender at `targetVersion` without mutating any repo file (§11).
 */
export function buildScratchRecordPlan(args: {
  readonly protocol: ProtocolHarness;
  readonly sender: Sender;
  readonly targetVersion: string;
  readonly mode: ScratchRecordMode;
  readonly profiles?: readonly string[] | undefined;
  readonly scratchRoot: string;
  readonly repoRoot: string;
}): ScratchRecordPlan {
  const { protocol, sender, targetVersion, mode, profiles, scratchRoot, repoRoot } = args;
  const trimmedVersion = targetVersion.trim();
  if (!trimmedVersion) {
    return { ok: false, error: "targetVersion must be non-empty" };
  }
  if (!sender.automated) {
    return {
      ok: false,
      error: `Sender ${protocol.protocol}/${sender.id} is not automated (runtime=${sender.runtime})`,
    };
  }
  if (!sender.package) {
    return {
      ok: false,
      error: `Sender ${protocol.protocol}/${sender.id} declares no package name`,
    };
  }

  const outDir = path.join(scratchRoot, "out");
  const fixturesDir = path.join(outDir, "fixtures", protocol.protocol, sender.id);

  if (sender.runtime === "python-uv") {
    if (!sender.driverScript) {
      return {
        ok: false,
        error: `Sender ${protocol.protocol}/${sender.id} has no driverScript registered`,
      };
    }
    return {
      ok: true,
      runtime: "python-uv",
      protocol: protocol.protocol,
      sender: sender.id,
      packageName: sender.package,
      targetVersion: trimmedVersion,
      mode,
      outDir,
      fixturesDir,
      faultsSearchDir: path.join(outDir, "results"),
      steps: [
        {
          kind: "record",
          command: process.execPath,
          args: [
            "--experimental-strip-types",
            path.join(repoRoot, "apps/ingest/contract/run.ts"),
            protocol.protocol,
            "--sender",
            sender.id,
            "--mode",
            mode,
            "--upstream",
            "stub",
            "--sdk-version",
            trimmedVersion,
            "--out",
            outDir,
          ],
          cwd: repoRoot,
        },
      ],
    };
  }

  if (sender.runtime === "web-playwright") {
    if (!sender.webDriver) {
      return {
        ok: false,
        error: `Sender ${protocol.protocol}/${sender.id} has no webDriver registered`,
      };
    }
    const pkgDir = path.join(scratchRoot, "pkg");
    const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
    const profileArgs = profiles && profiles.length > 0 ? ["--profiles", profiles.join(",")] : [];
    return {
      ok: true,
      runtime: "web-playwright",
      protocol: protocol.protocol,
      sender: sender.id,
      packageName: sender.package,
      targetVersion: trimmedVersion,
      mode,
      outDir,
      fixturesDir,
      faultsSearchDir: outDir,
      steps: [
        {
          kind: "install",
          command: npmBin,
          args: [
            "install",
            "--no-save",
            "--no-package-lock",
            "--ignore-scripts",
            "--prefix",
            pkgDir,
            `${sender.package}@${trimmedVersion}`,
          ],
          cwd: repoRoot,
        },
        {
          kind: "record",
          command: process.execPath,
          args: [
            "--experimental-strip-types",
            path.join(repoRoot, "harness/recorders/web/record.mjs"),
            "--protocol",
            protocol.protocol,
            "--mode",
            mode,
            "--assets-root",
            pkgDir,
            "--sdk-version",
            trimmedVersion,
            "--out",
            outDir,
            ...profileArgs,
          ],
          cwd: repoRoot,
        },
      ],
    };
  }

  return {
    ok: false,
    error: `Scratch re-recording supports python-uv and web-playwright runtimes (got "${sender.runtime}" for ${protocol.protocol}/${sender.id})`,
  };
}

/**
 * Executes a `ScratchRecordPlan` sequentially and throws an informative error if any step fails.
 */
export function executeScratchRecordPlan(
  plan: Extract<ScratchRecordPlan, { ok: true }>,
  exec: CommandExecutor = defaultCommandExecutor,
): void {
  fs.mkdirSync(plan.outDir, { recursive: true });
  for (const step of plan.steps) {
    if (step.kind === "install") {
      const prefixIdx = step.args.indexOf("--prefix");
      const prefixDir = prefixIdx !== -1 ? step.args[prefixIdx + 1] : undefined;
      if (prefixDir) fs.mkdirSync(prefixDir, { recursive: true });
    }
    const res = exec(step);
    if (res.error || res.status !== 0) {
      const snippet = (res.stderr || res.stdout).trim().slice(0, 600);
      throw new Error(
        `Scratch ${step.kind} step failed for ${plan.protocol}/${plan.sender}@${plan.targetVersion} (exit=${String(res.status)}${res.error ? `, error=${res.error}` : ""})${snippet ? `: ${snippet}` : ""}`,
      );
    }
  }
}

/**
 * Discovers and normalizes fault/retry outcomes from a scratch output directory or committed
 * fallback report file(s) (`report.json` or `results/*.json`).
 */
export function loadFaultOutcomesFromPaths(
  candidateDirsOrFiles: readonly string[],
): readonly NormalizedFaultOutcome[] {
  const files: string[] = [];
  for (const target of candidateDirsOrFiles) {
    if (!target || !fs.existsSync(target)) continue;
    const stat = fs.statSync(target);
    if (stat.isFile()) {
      files.push(target);
    } else if (stat.isDirectory()) {
      const directReport = path.join(target, "report.json");
      if (fs.existsSync(directReport)) files.push(directReport);
      const resultsSubdir = path.join(target, "results");
      if (fs.existsSync(resultsSubdir) && fs.statSync(resultsSubdir).isDirectory()) {
        for (const name of fs.readdirSync(resultsSubdir).sort()) {
          if (name.endsWith(".json")) files.push(path.join(resultsSubdir, name));
        }
      }
      for (const name of fs.readdirSync(target).sort()) {
        if (name.endsWith(".json") && name !== "report.json") {
          const full = path.join(target, name);
          if (fs.statSync(full).isFile()) files.push(full);
        }
      }
    }
  }

  for (const filePath of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
      const normalized = normalizeFaultScenarios(parsed);
      if (normalized.length > 0) return normalized;
    } catch {
      // ignore non-report JSON files
    }
  }
  return [];
}

/**
 * Resolves the committed contract results JSON path for a sender pin (if present), purely from
 * `sender.package` and `sender.version`.
 */
export function committedContractResultsPath(repoRoot: string, sender: Sender): string | null {
  if (!sender.package) return null;
  const candidate = path.join(
    repoRoot,
    "apps/ingest/contract/results",
    `${sender.package}-${sender.version}.json`,
  );
  return fs.existsSync(candidate) ? candidate : null;
}

/**
 * Replays every Format 2 fixture in `fixtureDir` through the local Miniflare `hapsu-ingest`
 * Worker (`apps/ingest/test/drift-replay.test.ts`), completely offline with zero live vendor or
 * Cloudflare calls, returning normalized canonical rows, rejection counts, and Worker statuses.
 */
export function replayFixtureDirThroughWorker(args: {
  readonly manifest: ProtocolHarness;
  readonly fixtureDir: string;
  readonly repoRoot: string;
  readonly provenance?: ExpectedFixtureProvenance | undefined;
  readonly exec?: CommandExecutor | undefined;
}): WorkerReplayResult {
  const loaded = loadFormat2FixturesFromDir(args.fixtureDir, args.provenance);
  const fixtures: {
    readonly id: string;
    readonly protocol: string;
    readonly raw: Format2FixtureFile;
  }[] = loaded.map(({ filePath, fixture }) => ({
    id: filePath,
    protocol: args.manifest.protocol,
    raw: fixture,
  }));

  if (fixtures.length === 0) {
    return {
      rows: [],
      rejectedCount: 0,
      statusByFilePath: new Map(),
      responseByFilePath: new Map(),
      summary: {
        replayedFixtures: 0,
        adaptedFixtures: 0,
        unadaptedFixtures: 0,
        rowsProduced: 0,
        rejectedCount: 0,
      },
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-drift-worker-replay-"));
  const inputPath = path.join(tmpDir, "input.json");
  const outPath = path.join(tmpDir, "output.json");
  const exec = args.exec ?? defaultCommandExecutor;
  const pnpmBin = process.platform === "win32" ? "pnpm.cmd" : "pnpm";

  try {
    fs.writeFileSync(
      inputPath,
      JSON.stringify({ protocol: args.manifest.protocol, fixtures }),
      "utf8",
    );
    const res = exec({
      command: pnpmBin,
      args: ["--filter", "@hapsu/ingest", "exec", "vitest", "run", "test/drift-replay.test.ts"],
      cwd: args.repoRoot,
      env: {
        HAPSU_DRIFT_REPLAY_INPUT_PATH: inputPath,
        HAPSU_DRIFT_REPLAY_OUT_PATH: outPath,
      },
    });
    if (res.error || res.status !== 0 || !fs.existsSync(outPath)) {
      const snippet = (res.stderr || res.stdout).trim().slice(0, 600);
      throw new Error(
        `Offline Worker replay failed for ${args.manifest.protocol} (${args.fixtureDir}): exit=${String(res.status)}${res.error ? `, error=${res.error}` : ""}${snippet ? `\n${snippet}` : ""}`,
      );
    }

    const batch = JSON.parse(fs.readFileSync(outPath, "utf8")) as WorkerReplayBatchJson;
    const rows: NormalizedCanonicalRow[] = [];
    const statusByFilePath = new Map<string, number>();
    const responseByFilePath = new Map<string, WorkerReplayResponseInfo>();

    for (const item of batch.results) {
      if (item.adapted) {
        statusByFilePath.set(item.id, item.status);
        responseByFilePath.set(item.id, {
          status: item.status,
          ...(item.responseBody !== undefined ? { body: item.responseBody } : {}),
          ...(item.responseHeaders !== undefined ? { headers: item.responseHeaders } : {}),
        });
      }
      for (const ev of item.events) {
        const evKind = String(ev.event_kind ?? "");
        rows.push({
          callType: evKind ? `${item.scenario}:${evKind}` : item.scenario,
          event_kind: evKind,
          platform: String(ev.platform ?? ""),
          time_basis: String(ev.time_basis ?? ""),
          distinct_id_kind: String(ev.distinct_id_kind ?? ""),
          ...(ev.context && typeof ev.context === "object"
            ? { context: ev.context as Record<string, unknown> }
            : {}),
        });
      }
    }

    return {
      rows,
      rejectedCount: batch.totalRejected,
      statusByFilePath,
      responseByFilePath,
      summary: {
        replayedFixtures: batch.replayedFixtures,
        adaptedFixtures: batch.adaptedFixtures,
        unadaptedFixtures: batch.unadaptedFixtures,
        rowsProduced: batch.totalRows,
        rejectedCount: batch.totalRejected,
      },
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export interface ScratchSnapshotBundle {
  readonly committed: NormalizedRecordingSnapshot;
  readonly candidate: NormalizedRecordingSnapshot;
  readonly committedLabel: string;
  readonly candidateLabel: string;
  readonly baselineSource: "committed" | "same-pin-fresh";
  readonly committedSamePinAlignment?: ScenarioCoverageAlignment | undefined;
  readonly workerReplay?: WorkerReplaySummary | undefined;
}

export type SnapshotBuilderFn = (
  manifest: ProtocolHarness,
  dir: string,
  options?: {
    readonly workerReplay?: WorkerReplayResult | undefined;
    readonly faults?: readonly NormalizedFaultOutcome[] | undefined;
  },
) => Promise<NormalizedRecordingSnapshot>;

function matchesSelectedProfiles(scenario: string, profiles: readonly string[]): boolean {
  return profiles.some((p) => scenario === p || scenario.endsWith(`-${p}`));
}

/**
 * Narrows a baseline snapshot to only scenarios matching explicitly selected `--profiles`
 * (e.g., `desktop` -> `*-desktop`). Protocol-agnostic.
 */
export function filterSnapshotByProfiles(
  snapshot: NormalizedRecordingSnapshot,
  profiles: readonly string[],
): NormalizedRecordingSnapshot {
  if (profiles.length === 0) return snapshot;
  const requests = snapshot.requests.filter(
    (r) => typeof r.scenario === "string" && matchesSelectedProfiles(r.scenario, profiles),
  );
  const rows = snapshot.rows.filter((r) => {
    const colon = r.callType.indexOf(":");
    const scenario = colon === -1 ? r.callType : r.callType.slice(0, colon);
    return matchesSelectedProfiles(scenario, profiles);
  });
  const scenarios = (snapshot.scenarios ?? []).filter((s) => matchesSelectedProfiles(s, profiles));
  return {
    ...snapshot,
    requests,
    rows,
    ...(scenarios.length > 0 ? { scenarios } : { scenarios: [] }),
  };
}

/**
 * End-to-end automated scratch recording + offline local Worker replay + same-pin scenario
 * alignment orchestration for `pnpm harness drift --record-scratch` (§11, 6.2.common.6).
 * Always cleans up its temporary scratch root, even on failure.
 */
export async function recordScratchAndBuildSnapshots(args: {
  readonly protocol: ProtocolHarness;
  readonly sender: Sender;
  readonly latestVersion: string;
  readonly mode: ScratchRecordMode;
  readonly profiles?: readonly string[] | undefined;
  readonly samePin: boolean;
  readonly noWorkerReplay: boolean;
  readonly repoRoot: string;
  readonly buildSnapshot: SnapshotBuilderFn;
  readonly exec?: CommandExecutor | undefined;
  readonly replayWorker?:
    | ((opts: {
        readonly manifest: ProtocolHarness;
        readonly fixtureDir: string;
        readonly repoRoot: string;
      }) => WorkerReplayResult)
    | undefined;
}): Promise<ScratchSnapshotBundle> {
  const {
    protocol,
    sender,
    latestVersion,
    mode,
    profiles,
    samePin,
    noWorkerReplay,
    repoRoot,
    buildSnapshot,
    exec = defaultCommandExecutor,
    replayWorker = (opts) => replayFixtureDirThroughWorker({ ...opts, exec }),
  } = args;

  const scratchRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), `hapsu-drift-scratch-${protocol.protocol}-${sender.id}-`),
  );

  try {
    const committedDir = path.join(
      repoRoot,
      "fixtures",
      protocol.protocol,
      sender.id,
      sender.version,
    );
    const committedFaultPath =
      mode === "faults" ? committedContractResultsPath(repoRoot, sender) : null;
    const committedFaults = committedFaultPath
      ? loadFaultOutcomesFromPaths([committedFaultPath])
      : [];

    if (samePin) {
      const candRoot = path.join(scratchRoot, "same-pin");
      const plan = buildScratchRecordPlan({
        protocol,
        sender,
        targetVersion: sender.version,
        mode,
        profiles,
        scratchRoot: candRoot,
        repoRoot,
      });
      if (!plan.ok) throw new Error(plan.error);
      executeScratchRecordPlan(plan, exec);

      const candWorker = noWorkerReplay
        ? undefined
        : replayWorker({ manifest: protocol, fixtureDir: plan.fixturesDir, repoRoot });
      const candFaults =
        mode === "faults" ? loadFaultOutcomesFromPaths([plan.faultsSearchDir, plan.outDir]) : [];

      const rawCommitted = await buildSnapshot(protocol, committedDir, {
        ...(committedFaults.length > 0 ? { faults: committedFaults } : {}),
      });
      const committed =
        profiles && profiles.length > 0
          ? filterSnapshotByProfiles(rawCommitted, profiles)
          : rawCommitted;
      const candidate = await buildSnapshot(protocol, plan.fixturesDir, {
        ...(candWorker ? { workerReplay: candWorker } : {}),
        ...(candFaults.length > 0 ? { faults: candFaults } : {}),
      });
      return {
        committed,
        candidate,
        committedLabel:
          profiles && profiles.length > 0
            ? `${committedDir} (profiles=${profiles.join(",")})`
            : committedDir,
        candidateLabel: `${plan.fixturesDir} (same-pin ${sender.version})`,
        baselineSource: "committed",
        ...(candWorker ? { workerReplay: candWorker.summary } : {}),
      };
    }

    // Record BOTH same-pin fresh baseline (`sender.version`) AND candidate (`latestVersion`)
    // with the exact same driver/mode/profiles so baseline vs candidate scenario coverage is
    // apples-to-apples, and also compute scenario alignment against committed fixtures.
    const baseRoot = path.join(scratchRoot, "baseline");
    const candRoot = path.join(scratchRoot, "candidate");
    const basePlan = buildScratchRecordPlan({
      protocol,
      sender,
      targetVersion: sender.version,
      mode,
      profiles,
      scratchRoot: baseRoot,
      repoRoot,
    });
    if (!basePlan.ok) throw new Error(basePlan.error);

    const candPlan = buildScratchRecordPlan({
      protocol,
      sender,
      targetVersion: latestVersion,
      mode,
      profiles,
      scratchRoot: candRoot,
      repoRoot,
    });
    if (!candPlan.ok) throw new Error(candPlan.error);

    executeScratchRecordPlan(basePlan, exec);
    executeScratchRecordPlan(candPlan, exec);

    const baseWorker = noWorkerReplay
      ? undefined
      : replayWorker({ manifest: protocol, fixtureDir: basePlan.fixturesDir, repoRoot });
    const candWorker = noWorkerReplay
      ? undefined
      : replayWorker({ manifest: protocol, fixtureDir: candPlan.fixturesDir, repoRoot });

    const baseFaults =
      mode === "faults"
        ? loadFaultOutcomesFromPaths([basePlan.faultsSearchDir, basePlan.outDir])
        : [];
    const candFaults =
      mode === "faults"
        ? loadFaultOutcomesFromPaths([candPlan.faultsSearchDir, candPlan.outDir])
        : [];

    const baselineSnap = await buildSnapshot(protocol, basePlan.fixturesDir, {
      ...(baseWorker ? { workerReplay: baseWorker } : {}),
      ...(baseFaults.length > 0 ? { faults: baseFaults } : {}),
    });
    const candidateSnap = await buildSnapshot(protocol, candPlan.fixturesDir, {
      ...(candWorker ? { workerReplay: candWorker } : {}),
      ...(candFaults.length > 0 ? { faults: candFaults } : {}),
    });

    let committedSamePinAlignment: ScenarioCoverageAlignment | undefined;
    if (fs.existsSync(committedDir)) {
      const rawCommittedSnap = await buildSnapshot(protocol, committedDir);
      if (rawCommittedSnap.requests.length > 0) {
        const expectedCommittedSnap =
          profiles && profiles.length > 0
            ? filterSnapshotByProfiles(rawCommittedSnap, profiles)
            : rawCommittedSnap;
        if (profiles && profiles.length > 0 && expectedCommittedSnap.requests.length === 0) {
          throw new Error(
            `No committed baseline scenarios matched --profiles=${profiles.join(",")} under ${committedDir}`,
          );
        }
        committedSamePinAlignment = checkScenarioCoverageAlignment(
          expectedCommittedSnap,
          baselineSnap,
        );
      }
    }

    return {
      committed: baselineSnap,
      candidate: candidateSnap,
      committedLabel: `${basePlan.fixturesDir} (same-pin ${sender.version})`,
      candidateLabel: `${candPlan.fixturesDir} (candidate ${latestVersion})`,
      baselineSource: "same-pin-fresh",
      ...(committedSamePinAlignment ? { committedSamePinAlignment } : {}),
      ...(candWorker ? { workerReplay: candWorker.summary } : {}),
    };
  } finally {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }
}
