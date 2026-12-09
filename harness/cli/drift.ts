// Weekly SDK drift CLI (`pnpm harness drift`) (H7, design §11, Decision 5).
// ZERO hardcoded protocol, vendor, or SDK names — driven strictly by manifests & runtimes.
// Never commits fixtures or bumps version pins.
import fs from "node:fs";
import path from "node:path";
import {
  base64ToBytes,
  compareRecordingsNormalized,
  type DriftReport,
  driftNeedsIssue,
  formatDriftMarkdown,
  type NormalizedCanonicalRow,
  type NormalizedFaultOutcome,
  type NormalizedRecordingSnapshot,
  type NormalizedWireRequest,
  type ProtocolHarness,
  type RawRequest,
  type Runtime,
  type ScenarioCoverageAlignment,
  type Sender,
  type SenderDriftResult,
  utf8ToBytes,
  type WorkerReplaySummary,
} from "../core/index.ts";
import { BUILTIN_PROTOCOLS } from "../protocols/index.ts";
import { BUILTIN_RUNTIMES } from "../runtimes/index.ts";
import {
  committedContractResultsPath,
  type ExpectedFixtureProvenance,
  loadFaultOutcomesFromPaths,
  loadFormat2FixturesFromDir,
  recordScratchAndBuildSnapshots,
  replayFixtureDirThroughWorker,
  type ScratchRecordMode,
  type WorkerReplayResult,
} from "./drift-scratch.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

export interface BuildSnapshotOptions {
  /** Optional offline Worker replay result for candidate/fresh fixtures without `.rows.json`. */
  readonly workerReplay?: WorkerReplayResult | undefined;
  /** Optional normalized fault/retry outcomes loaded from a contract/recorder report. */
  readonly faults?: readonly NormalizedFaultOutcome[] | undefined;
  /** Optional provenance expectation validated strictly against every capture fixture before normalization. */
  readonly provenance?: ExpectedFixtureProvenance | undefined;
}

/**
 * Builds a `NormalizedRecordingSnapshot` from a directory of Format 2 fixture files (and any
 * companion `.rows.json` golden snapshots, or an offline Worker replay result) using
 * `manifest.wire.{classify,decode}` (B1). Fails closed on unreadable, malformed, invalid, or
 * provenance-mismatched capture files.
 */
export async function buildSnapshotFromFixtureDir(
  manifest: ProtocolHarness,
  dir: string,
  options: BuildSnapshotOptions = {},
): Promise<NormalizedRecordingSnapshot> {
  const requests: NormalizedWireRequest[] = [];
  const rows: NormalizedCanonicalRow[] = [];
  const scenarios = new Set<string>();

  for (const { filePath, fixture: f2 } of loadFormat2FixturesFromDir(dir, options.provenance)) {
    if (f2.scenario && f2.scenario.trim().length > 0) {
      scenarios.add(f2.scenario.trim());
    }
    const bodyBytes = f2.request.body_base64
      ? base64ToBytes(f2.request.body_base64)
      : f2.request.body_text
        ? utf8ToBytes(f2.request.body_text)
        : null;
    const rawReq: RawRequest = {
      method: f2.request.method,
      path: f2.request.path,
      query: f2.request.query ?? "",
      headers: f2.request.headers ?? {},
      body: bodyBytes,
    };
    const cls = manifest.wire.classify(rawReq);
    const decoded = await manifest.wire.decode(rawReq);
    // Derive per-event call-type entries (§11) so mixed-kind batches never union JSON schemas
    // across distinct SDK call kinds and splitting/merging batches of identical events stays
    // drift-equivalent. Purely structural (zero protocol or field names hardcoded).
    const wireEvents = cls.kind === "ingest" ? manifest.wire.events(decoded, rawReq) : [];
    const normalizedPath = filePath.replace(/\.json$/, "");
    const replayedResp =
      options.workerReplay?.responseByFilePath?.get(filePath) ??
      options.workerReplay?.responseByFilePath?.get(normalizedPath);
    const replayedStatus =
      replayedResp?.status ??
      options.workerReplay?.statusByFilePath.get(filePath) ??
      options.workerReplay?.statusByFilePath.get(normalizedPath);
    const responseBody =
      replayedResp !== undefined && replayedResp.body !== undefined
        ? replayedResp.body
        : f2.response?.body;
    const baseReq = {
      method: rawReq.method,
      path: rawReq.path,
      routeKind: cls.kind,
      status: replayedStatus ?? f2.response?.status ?? 200,
      ...(responseBody !== undefined ? { responseBody } : {}),
      headers: rawReq.headers,
      ...(f2.scenario ? { scenario: f2.scenario } : {}),
    };

    const isObjArray = (v: unknown): v is readonly Record<string, unknown>[] =>
      Array.isArray(v) &&
      v.length > 0 &&
      v.every((item) => item !== null && typeof item === "object" && !Array.isArray(item));

    let batched: {
      readonly envelopeJson: unknown;
      readonly items: readonly Record<string, unknown>[];
    } | null = null;

    if (wireEvents.length > 0 && decoded.json !== null && decoded.json !== undefined) {
      if (isObjArray(decoded.json) && decoded.json.length === wireEvents.length) {
        batched = { envelopeJson: [], items: decoded.json };
      } else if (typeof decoded.json === "object" && !Array.isArray(decoded.json)) {
        const obj = decoded.json as Record<string, unknown>;
        const matchingArrayKeys = Object.entries(obj).filter(
          ([, v]) => isObjArray(v) && v.length === wireEvents.length,
        );
        if (matchingArrayKeys.length === 1) {
          const [arrKey, arrVal] = matchingArrayKeys[0] as [
            string,
            readonly Record<string, unknown>[],
          ];
          batched = {
            envelopeJson: { ...obj, [arrKey]: [] },
            items: arrVal,
          };
        }
      }
    }

    if (batched) {
      requests.push({
        ...baseReq,
        callType: `${f2.scenario}:envelope`,
        json: batched.envelopeJson,
        eventPayloads: batched.items.map((item, i) => ({
          callType: `${f2.scenario}:${wireEvents[i]?.kind || "event"}`,
          json: item,
        })),
      });
    } else if (wireEvents.length === 1 && wireEvents[0]?.kind) {
      requests.push({
        ...baseReq,
        callType: `${f2.scenario}:${wireEvents[0].kind}`,
        json: decoded.json,
      });
    } else {
      requests.push({
        ...baseReq,
        callType: `${f2.scenario}:${cls.kind}`,
        json: decoded.json,
      });
    }

    if (!options.workerReplay) {
      const rowsFile = filePath.replace(/\.json$/, ".rows.json");
      if (fs.existsSync(rowsFile)) {
        try {
          const golden = JSON.parse(fs.readFileSync(rowsFile, "utf8")) as {
            events?: readonly Record<string, unknown>[];
          };
          for (const ev of golden.events ?? []) {
            const evKind = String(ev.event_kind ?? "");
            rows.push({
              callType: evKind ? `${f2.scenario}:${evKind}` : f2.scenario,
              event_kind: evKind,
              platform: String(ev.platform ?? ""),
              time_basis: String(ev.time_basis ?? ""),
              distinct_id_kind: String(ev.distinct_id_kind ?? ""),
              ...(ev.context && typeof ev.context === "object"
                ? { context: ev.context as Record<string, unknown> }
                : {}),
            });
          }
        } catch (err) {
          throw new Error(
            `Malformed golden rows companion ${rowsFile}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }

  const finalRows = options.workerReplay ? [...options.workerReplay.rows] : rows;
  const rejectedCount = options.workerReplay ? options.workerReplay.rejectedCount : 0;

  return {
    requests,
    rows: finalRows,
    rejectedCount,
    ...(options.faults && options.faults.length > 0 ? { faults: options.faults } : {}),
    ...(scenarios.size > 0 ? { scenarios: [...scenarios].sort() } : {}),
  };
}

export interface RegistryVersionResult {
  readonly ok: boolean;
  readonly latestVersion: string | null;
  readonly error?: string | undefined;
}

/**
 * Fetches the latest published version for a package from its runtime's registry (§11 step 1).
 */
export async function fetchLatestRegistryVersion(
  registry: "pypi" | "npm",
  packageName: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RegistryVersionResult> {
  const url =
    registry === "pypi"
      ? `https://pypi.org/pypi/${encodeURIComponent(packageName)}/json`
      : `https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`;
  try {
    const res = await fetchImpl(url, {
      headers: { accept: "application/json", "user-agent": "hapsu-harness-drift/1.0" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      return { ok: false, latestVersion: null, error: `${registry} HTTP ${res.status}` };
    }
    const body = (await res.json()) as { version?: unknown; info?: { version?: unknown } };
    const version =
      registry === "pypi"
        ? typeof body?.info?.version === "string"
          ? body.info.version.trim()
          : null
        : typeof body?.version === "string"
          ? body.version.trim()
          : null;
    if (!version) {
      return { ok: false, latestVersion: null, error: `${registry} response missing version` };
    }
    return { ok: true, latestVersion: version };
  } catch (err) {
    return {
      ok: false,
      latestVersion: null,
      error: `${registry} fetch error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export interface DriftEvaluationOptions {
  readonly protocols?: readonly ProtocolHarness[] | undefined;
  readonly runtimes?: readonly Runtime[] | undefined;
  readonly filterProtocol?: string | undefined;
  readonly filterSender?: string | undefined;
  readonly checkVersionsOnly?: boolean | undefined;
  /** When true, run `recordAndSnapshot` even if `latestVersion === sender.version` (same-pin coverage check). */
  readonly samePin?: boolean | undefined;
  /**
   * Optional explicit candidate version to compare against (e.g. from `--candidate-version`
   * alongside `--candidate-dir`). When set, avoids querying the package registry for `latest`
   * and enforces strict Format 2 provenance matching `sender.version === candidateVersion`.
   */
  readonly candidateVersion?: string | undefined;
  /**
   * When true, invoke `recordAndSnapshot` for non-automated senders (e.g. React Native senders
   * compared against a supplied `--candidate-dir`) instead of short-circuiting to
   * `NATIVE_UPDATE_DUE`. Leave false/unset for automated scratch runs so non-automated senders
   * preserve `NATIVE_UPDATE_DUE`.
   */
  readonly compareNonAutomated?: boolean | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly now?: () => Date | undefined;
  /**
   * Optional hook that records an automated sender at `latestVersion` into a scratch directory
   * (or loads a supplied candidate directory, including for non-automated senders when
   * `compareNonAutomated` is true) and returns both baseline and candidate normalized snapshots
   * for `compareRecordingsNormalized`.
   */
  readonly recordAndSnapshot?: (args: {
    readonly protocol: ProtocolHarness;
    readonly sender: Sender;
    readonly latestVersion: string;
  }) => Promise<{
    readonly committed: NormalizedRecordingSnapshot;
    readonly candidate: NormalizedRecordingSnapshot;
    readonly committedLabel?: string | undefined;
    readonly candidateLabel?: string | undefined;
    readonly baselineSource?: "committed" | "same-pin-fresh" | "custom-dir" | undefined;
    readonly committedSamePinAlignment?: ScenarioCoverageAlignment | undefined;
    readonly workerReplay?: WorkerReplaySummary | undefined;
  } | null>;
}

/**
 * Evaluates SDK drift across all manifest senders (§11) without mutating any repo file or pin.
 */
export async function evaluateSdkDrift(options: DriftEvaluationOptions = {}): Promise<DriftReport> {
  const protocols = options.protocols ?? BUILTIN_PROTOCOLS;
  const runtimes = options.runtimes ?? BUILTIN_RUNTIMES;
  const runtimeById = new Map(runtimes.map((r) => [r.id, r]));
  const fetchImpl = options.fetchImpl ?? fetch;
  const checkedAt = (options.now?.() ?? new Date()).toISOString();
  const results: SenderDriftResult[] = [];

  for (const manifest of protocols) {
    if (options.filterProtocol && manifest.protocol !== options.filterProtocol) continue;

    for (const sender of manifest.senders) {
      if (options.filterSender && sender.id !== options.filterSender) continue;

      if (sender.pinnedLegacyReason) {
        results.push({
          protocol: manifest.protocol,
          sender: sender.id,
          runtime: sender.runtime,
          ...(sender.package ? { package: sender.package } : {}),
          pinnedVersion: sender.version,
          latestVersion: null,
          verdict: "NOT_MONITORED",
          detail: `Pinned legacy sender (drift check skipped): ${sender.pinnedLegacyReason}`,
          diffs: [],
        });
        continue;
      }

      const runtime = runtimeById.get(sender.runtime);
      const registry =
        runtime?.registry === "pypi" || runtime?.registry === "npm" ? runtime.registry : null;
      if (!registry || !sender.package) {
        results.push({
          protocol: manifest.protocol,
          sender: sender.id,
          runtime: sender.runtime,
          ...(sender.package ? { package: sender.package } : {}),
          pinnedVersion: sender.version,
          latestVersion: null,
          verdict: "NOT_MONITORED",
          detail:
            "Runtime has no supported package registry behind it (webhook or unmanaged sender)",
          diffs: [],
        });
        continue;
      }

      let effectiveLatest: string;
      if (options.candidateVersion) {
        if (options.samePin && options.candidateVersion !== sender.version) {
          results.push({
            protocol: manifest.protocol,
            sender: sender.id,
            runtime: sender.runtime,
            package: sender.package,
            pinnedVersion: sender.version,
            latestVersion: options.candidateVersion,
            verdict: "CHECK_ERROR",
            detail: `--same-pin requires --candidate-version to match pinned version ${sender.version} (got ${options.candidateVersion})`,
            diffs: [],
          });
          continue;
        }
        effectiveLatest = options.candidateVersion;
      } else {
        const reg = await fetchLatestRegistryVersion(registry, sender.package, fetchImpl);
        if (!reg.ok || !reg.latestVersion) {
          if (!options.samePin) {
            results.push({
              protocol: manifest.protocol,
              sender: sender.id,
              runtime: sender.runtime,
              package: sender.package,
              pinnedVersion: sender.version,
              latestVersion: null,
              verdict: "CHECK_ERROR",
              detail: `Registry check failed for ${sender.package}: ${reg.error ?? "unknown error"}`,
              diffs: [],
            });
            continue;
          }
        }
        effectiveLatest = options.samePin ? sender.version : (reg.latestVersion as string);
      }

      if (!options.samePin && !options.candidateVersion && effectiveLatest === sender.version) {
        results.push({
          protocol: manifest.protocol,
          sender: sender.id,
          runtime: sender.runtime,
          package: sender.package,
          pinnedVersion: sender.version,
          latestVersion: effectiveLatest,
          verdict: "NO_NEW_VERSION",
          detail: `Pinned ${sender.package}@${sender.version} matches latest registry version`,
          diffs: [],
        });
        continue;
      }

      const canCompareSnapshots =
        !options.checkVersionsOnly &&
        Boolean(options.recordAndSnapshot) &&
        (sender.automated || Boolean(options.compareNonAutomated));

      if (!sender.automated && !canCompareSnapshots) {
        results.push({
          protocol: manifest.protocol,
          sender: sender.id,
          runtime: sender.runtime,
          package: sender.package,
          pinnedVersion: sender.version,
          latestVersion: effectiveLatest,
          verdict: "NATIVE_UPDATE_DUE",
          detail: `New version ${sender.package}@${effectiveLatest} available (pinned ${sender.version}); manual device/emulator recording is due`,
          diffs: [],
        });
        continue;
      }

      if (canCompareSnapshots && options.recordAndSnapshot) {
        let snapshots: Awaited<
          ReturnType<NonNullable<DriftEvaluationOptions["recordAndSnapshot"]>>
        >;
        try {
          snapshots = await options.recordAndSnapshot({
            protocol: manifest,
            sender,
            latestVersion: effectiveLatest,
          });
        } catch (err) {
          // A check that could not run is reported as CHECK_ERROR (never as COMPATIBLE, 6.2.common.6).
          results.push({
            protocol: manifest.protocol,
            sender: sender.id,
            runtime: sender.runtime,
            package: sender.package,
            pinnedVersion: sender.version,
            latestVersion: effectiveLatest,
            verdict: "CHECK_ERROR",
            detail: `Snapshot recording/replay failed for ${sender.package}@${effectiveLatest}: ${err instanceof Error ? err.message : String(err)}`,
            diffs: [],
          });
          continue;
        }
        if (snapshots) {
          if (
            snapshots.committed.requests.length === 0 ||
            snapshots.candidate.requests.length === 0
          ) {
            const emptySides: string[] = [];
            if (snapshots.committed.requests.length === 0) {
              emptySides.push(`committed (${snapshots.committedLabel ?? "0 Format 2 requests"})`);
            }
            if (snapshots.candidate.requests.length === 0) {
              emptySides.push(`candidate (${snapshots.candidateLabel ?? "0 Format 2 requests"})`);
            }
            results.push({
              protocol: manifest.protocol,
              sender: sender.id,
              runtime: sender.runtime,
              package: sender.package,
              pinnedVersion: sender.version,
              latestVersion: effectiveLatest,
              verdict: "CHECK_ERROR",
              detail: `Cannot compare empty recording snapshot(s): ${emptySides.join("; ")}`,
              diffs: [],
            });
            continue;
          }
          // Fail closed if same-pin fresh baseline did not cover all expected committed scenarios:
          // never approve a partial recording as COMPATIBLE.
          if (
            snapshots.committedSamePinAlignment &&
            snapshots.committedSamePinAlignment.missingInCandidate.length > 0
          ) {
            const align = snapshots.committedSamePinAlignment;
            results.push({
              protocol: manifest.protocol,
              sender: sender.id,
              runtime: sender.runtime,
              package: sender.package,
              pinnedVersion: sender.version,
              latestVersion: effectiveLatest,
              verdict: "CHECK_ERROR",
              detail: `Incomplete same-pin baseline coverage against committed fixtures (${align.sharedScenarios.length}/${align.baselineScenarios.length}; missing=[${align.missingInCandidate.join(", ")}]); refusing to approve partial recording`,
              diffs: [],
              committedSamePinAlignment: align,
              ...(snapshots.baselineSource ? { baselineSource: snapshots.baselineSource } : {}),
              ...(snapshots.workerReplay ? { workerReplay: snapshots.workerReplay } : {}),
            });
            continue;
          }
          const cmp = compareRecordingsNormalized(snapshots.committed, snapshots.candidate);
          const extraSamePinDiffs =
            snapshots.committedSamePinAlignment &&
            snapshots.committedSamePinAlignment.extraInCandidate.length > 0
              ? snapshots.committedSamePinAlignment.extraInCandidate.map((extra) => ({
                  category: "scenario_coverage" as const,
                  severity: "review" as const,
                  detail: `Same-pin fresh baseline included extra scenario not in committed fixtures: ${extra}`,
                }))
              : [];
          const combinedDiffs = [...cmp.diffs, ...extraSamePinDiffs];
          const effectiveVerdict =
            extraSamePinDiffs.length > 0 &&
            (cmp.verdict === "COMPATIBLE" || cmp.verdict === "COMPATIBLE_WITH_ADDITIONS")
              ? "NEEDS_REVIEW"
              : cmp.verdict;
          results.push({
            protocol: manifest.protocol,
            sender: sender.id,
            runtime: sender.runtime,
            package: sender.package,
            pinnedVersion: sender.version,
            latestVersion: effectiveLatest,
            verdict: effectiveVerdict,
            detail:
              combinedDiffs.length === 0
                ? `${sender.package} ${sender.version} -> ${effectiveLatest}: normalized recording identical`
                : `${sender.package} ${sender.version} -> ${effectiveLatest}: ${combinedDiffs.length} normalized diff(s)`,
            diffs: combinedDiffs,
            scenarioAlignment: cmp.scenarioAlignment,
            ...(snapshots.baselineSource ? { baselineSource: snapshots.baselineSource } : {}),
            ...(snapshots.committedSamePinAlignment
              ? { committedSamePinAlignment: snapshots.committedSamePinAlignment }
              : {}),
            ...(snapshots.workerReplay ? { workerReplay: snapshots.workerReplay } : {}),
          });
          continue;
        }
      }

      if (!sender.automated) {
        results.push({
          protocol: manifest.protocol,
          sender: sender.id,
          runtime: sender.runtime,
          package: sender.package,
          pinnedVersion: sender.version,
          latestVersion: effectiveLatest,
          verdict: "NATIVE_UPDATE_DUE",
          detail: `New version ${sender.package}@${effectiveLatest} available (pinned ${sender.version}); manual device/emulator recording is due`,
          diffs: [],
        });
        continue;
      }

      results.push({
        protocol: manifest.protocol,
        sender: sender.id,
        runtime: sender.runtime,
        package: sender.package,
        pinnedVersion: sender.version,
        latestVersion: effectiveLatest,
        verdict: "UPDATE_AVAILABLE",
        detail: `New version ${sender.package}@${effectiveLatest} available (pinned ${sender.version}); version-only check — run scratch recording comparison (--record-scratch or --candidate-dir) before bumping pin`,
        diffs: [],
      });
    }
  }

  return {
    schema_version: 1,
    checked_at: checkedAt,
    needsIssue: driftNeedsIssue(results),
    results,
  };
}

export interface ParsedDriftArgs {
  readonly ok: true;
  readonly protocol?: string | undefined;
  readonly sender?: string | undefined;
  readonly candidateDir?: string | undefined;
  readonly candidateVersion?: string | undefined;
  readonly baselineDir?: string | undefined;
  readonly checkVersionsOnly: boolean;
  readonly recordScratch?: boolean | undefined;
  readonly samePin?: boolean | undefined;
  readonly mode?: ScratchRecordMode | undefined;
  readonly profiles?: readonly string[] | undefined;
  readonly noWorkerReplay?: boolean | undefined;
  readonly json: boolean;
  readonly markdown: boolean;
  readonly outJson?: string | undefined;
}

export function parseDriftArgs(
  args: readonly string[],
): ParsedDriftArgs | { readonly ok: false; readonly error: string } {
  let protocol: string | undefined;
  let sender: string | undefined;
  let candidateDir: string | undefined;
  let candidateVersion: string | undefined;
  let baselineDir: string | undefined;
  let checkVersionsOnly = false;
  let recordScratch = false;
  let samePin = false;
  let mode: ScratchRecordMode | undefined;
  let profiles: string[] | undefined;
  let noWorkerReplay = false;
  let json = false;
  let markdown = false;
  let outJson: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--protocol" || arg.startsWith("--protocol=")) {
      const v = arg === "--protocol" ? args[++i] : arg.slice("--protocol=".length);
      if (!v) return { ok: false, error: "--protocol requires a value" };
      protocol = v;
    } else if (arg === "--sender" || arg.startsWith("--sender=")) {
      const v = arg === "--sender" ? args[++i] : arg.slice("--sender=".length);
      if (!v) return { ok: false, error: "--sender requires a value" };
      sender = v;
    } else if (arg === "--candidate-dir" || arg.startsWith("--candidate-dir=")) {
      const v = arg === "--candidate-dir" ? args[++i] : arg.slice("--candidate-dir=".length);
      if (!v) return { ok: false, error: "--candidate-dir requires a directory path" };
      candidateDir = v;
    } else if (arg === "--candidate-version" || arg.startsWith("--candidate-version=")) {
      const v =
        arg === "--candidate-version" ? args[++i] : arg.slice("--candidate-version=".length);
      if (!v || v.startsWith("-")) {
        return { ok: false, error: "--candidate-version requires a version string" };
      }
      candidateVersion = v;
    } else if (arg === "--baseline-dir" || arg.startsWith("--baseline-dir=")) {
      const v = arg === "--baseline-dir" ? args[++i] : arg.slice("--baseline-dir=".length);
      if (!v) return { ok: false, error: "--baseline-dir requires a directory path" };
      baselineDir = v;
    } else if (arg === "--mode" || arg.startsWith("--mode=")) {
      const v = arg === "--mode" ? args[++i] : arg.slice("--mode=".length);
      if (v !== "payloads" && v !== "faults") {
        return { ok: false, error: `--mode must be "payloads" or "faults" (got "${v ?? ""}")` };
      }
      mode = v;
    } else if (arg === "--profiles" || arg.startsWith("--profiles=")) {
      const v = arg === "--profiles" ? args[++i] : arg.slice("--profiles=".length);
      const list = (v ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (list.length === 0) {
        return { ok: false, error: "--profiles requires a comma-separated list of profile names" };
      }
      profiles = list;
    } else if (arg === "--out-json" || arg.startsWith("--out-json=")) {
      const v = arg === "--out-json" ? args[++i] : arg.slice("--out-json=".length);
      if (!v) return { ok: false, error: "--out-json requires a file path" };
      outJson = v;
    } else if (arg === "--check-versions-only") {
      checkVersionsOnly = true;
    } else if (arg === "--record-scratch") {
      recordScratch = true;
    } else if (arg === "--same-pin") {
      samePin = true;
    } else if (arg === "--no-worker-replay") {
      noWorkerReplay = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--markdown") {
      markdown = true;
    } else {
      return { ok: false, error: `Unknown flag: ${arg}` };
    }
  }

  if (candidateDir && (!protocol || !sender)) {
    return {
      ok: false,
      error: "--candidate-dir requires both --protocol and --sender",
    };
  }
  if (candidateVersion && !candidateDir) {
    return {
      ok: false,
      error: "--candidate-version requires --candidate-dir",
    };
  }
  if (baselineDir && !candidateDir) {
    return {
      ok: false,
      error: "--baseline-dir requires --candidate-dir",
    };
  }
  if (recordScratch && checkVersionsOnly) {
    return {
      ok: false,
      error: "Cannot combine --record-scratch with --check-versions-only",
    };
  }
  if (recordScratch && candidateDir) {
    return {
      ok: false,
      error: "Cannot combine --record-scratch with --candidate-dir",
    };
  }

  return {
    ok: true,
    ...(protocol ? { protocol } : {}),
    ...(sender ? { sender } : {}),
    ...(candidateDir ? { candidateDir } : {}),
    ...(candidateVersion ? { candidateVersion } : {}),
    ...(baselineDir ? { baselineDir } : {}),
    checkVersionsOnly,
    ...(recordScratch ? { recordScratch: true } : {}),
    ...(samePin ? { samePin: true } : {}),
    ...(mode ? { mode } : {}),
    ...(profiles ? { profiles } : {}),
    ...(noWorkerReplay ? { noWorkerReplay: true } : {}),
    json,
    markdown,
    ...(outJson ? { outJson } : {}),
  };
}

/**
 * Returns non-zero exit code (1) whenever any checked sender ended in `CHECK_ERROR`
 * (e.g. missing tools, failed scratch execution, incomplete baseline coverage, or registry error),
 * so CLI runs and CI pipelines never report an unexecuted check as green (6.2.common.6).
 */
export function driftExitCode(report: DriftReport): number {
  return report.results.some((r) => r.verdict === "CHECK_ERROR") ? 1 : 0;
}

export async function runDrift(
  args: readonly string[],
  evalOverrides?: Partial<DriftEvaluationOptions>,
): Promise<number> {
  const parsed = parseDriftArgs(args);
  if (!parsed.ok) {
    console.error(parsed.error);
    return 1;
  }

  const report = await evaluateSdkDrift({
    filterProtocol: parsed.protocol,
    filterSender: parsed.sender,
    checkVersionsOnly: parsed.checkVersionsOnly,
    samePin: parsed.samePin,
    ...(parsed.candidateVersion ? { candidateVersion: parsed.candidateVersion } : {}),
    ...(parsed.candidateDir
      ? {
          compareNonAutomated: true,
          recordAndSnapshot: async ({ protocol, sender, latestVersion }) => {
            const baselineResolved = parsed.baselineDir
              ? path.resolve(parsed.baselineDir)
              : path.join(REPO_ROOT, "fixtures", protocol.protocol, sender.id, sender.version);
            const candidateResolved = path.resolve(parsed.candidateDir as string);
            const useWorkerReplay = !parsed.noWorkerReplay;
            const baselineProvenance: ExpectedFixtureProvenance = {
              protocol: protocol.protocol,
              senderId: sender.id,
              version: sender.version,
              ...(sender.package ? { packageName: sender.package } : {}),
            };
            const candidateProvenance: ExpectedFixtureProvenance = {
              protocol: protocol.protocol,
              senderId: sender.id,
              version: latestVersion,
              ...(sender.package ? { packageName: sender.package } : {}),
            };

            // Validate candidate & baseline capture files strictly (JSON integrity, Format 2 shape,
            // and protocol/sender/version provenance) before launching any offline Worker replay.
            loadFormat2FixturesFromDir(candidateResolved, candidateProvenance);
            loadFormat2FixturesFromDir(baselineResolved, baselineProvenance);

            const baselineWorker =
              useWorkerReplay && parsed.baselineDir
                ? replayFixtureDirThroughWorker({
                    manifest: protocol,
                    fixtureDir: baselineResolved,
                    repoRoot: REPO_ROOT,
                    provenance: baselineProvenance,
                  })
                : undefined;
            const candidateWorker = useWorkerReplay
              ? replayFixtureDirThroughWorker({
                  manifest: protocol,
                  fixtureDir: candidateResolved,
                  repoRoot: REPO_ROOT,
                  provenance: candidateProvenance,
                })
              : undefined;

            const committedFaultPath = committedContractResultsPath(REPO_ROOT, sender);
            const baselineFaults = loadFaultOutcomesFromPaths([
              baselineResolved,
              path.dirname(baselineResolved),
              ...(committedFaultPath ? [committedFaultPath] : []),
            ]);
            const candidateFaults = loadFaultOutcomesFromPaths([
              candidateResolved,
              path.dirname(candidateResolved),
            ]);

            const committed = await buildSnapshotFromFixtureDir(protocol, baselineResolved, {
              ...(baselineWorker ? { workerReplay: baselineWorker } : {}),
              ...(baselineFaults.length > 0 ? { faults: baselineFaults } : {}),
              provenance: baselineProvenance,
            });
            const candidate = await buildSnapshotFromFixtureDir(protocol, candidateResolved, {
              ...(candidateWorker ? { workerReplay: candidateWorker } : {}),
              ...(candidateFaults.length > 0 ? { faults: candidateFaults } : {}),
              provenance: candidateProvenance,
            });
            return {
              committed,
              candidate,
              committedLabel: baselineResolved,
              candidateLabel: candidateResolved,
              baselineSource: parsed.baselineDir ? "custom-dir" : "committed",
              ...(candidateWorker ? { workerReplay: candidateWorker.summary } : {}),
            };
          },
        }
      : parsed.recordScratch
        ? {
            recordAndSnapshot: async ({ protocol, sender, latestVersion }) =>
              recordScratchAndBuildSnapshots({
                protocol,
                sender,
                latestVersion,
                mode: parsed.mode ?? "payloads",
                profiles: parsed.profiles,
                samePin: Boolean(parsed.samePin),
                noWorkerReplay: Boolean(parsed.noWorkerReplay),
                repoRoot: REPO_ROOT,
                buildSnapshot: buildSnapshotFromFixtureDir,
              }),
          }
        : {}),
    ...evalOverrides,
  });

  if (parsed.outJson) {
    const outPath = path.resolve(parsed.outJson);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  if (parsed.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (parsed.markdown) {
    console.log(formatDriftMarkdown(report));
  } else {
    console.log(formatDriftMarkdown(report));
  }

  return driftExitCode(report);
}
