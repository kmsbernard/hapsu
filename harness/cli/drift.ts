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
  type Format2FixtureFile,
  formatDriftMarkdown,
  type NormalizedCanonicalRow,
  type NormalizedRecordingSnapshot,
  type NormalizedWireRequest,
  type ProtocolHarness,
  type RawRequest,
  type Runtime,
  type Sender,
  type SenderDriftResult,
  utf8ToBytes,
} from "../core/index.ts";
import { BUILTIN_PROTOCOLS } from "../protocols/index.ts";
import { BUILTIN_RUNTIMES } from "../runtimes/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function collectJsonFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJsonFiles(full));
    else if (
      entry.isFile() &&
      entry.name.endsWith(".json") &&
      !entry.name.endsWith(".rows.json") &&
      !entry.name.endsWith(".calls.json") &&
      !entry.name.endsWith(".meta.json") &&
      entry.name !== "meta.json"
    ) {
      out.push(full);
    }
  }
  return out.sort();
}

/**
 * Builds a `NormalizedRecordingSnapshot` from a directory of Format 2 fixture files (and any
 * companion `.rows.json` golden snapshots) using `manifest.wire.{classify,decode}` (B1).
 */
export async function buildSnapshotFromFixtureDir(
  manifest: ProtocolHarness,
  dir: string,
): Promise<NormalizedRecordingSnapshot> {
  const requests: NormalizedWireRequest[] = [];
  const rows: NormalizedCanonicalRow[] = [];

  for (const filePath of collectJsonFiles(dir)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    } catch {
      continue;
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      (parsed as { format?: unknown }).format !== 2
    ) {
      continue;
    }
    const f2 = parsed as Format2FixtureFile;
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
    const baseReq = {
      method: rawReq.method,
      path: rawReq.path,
      routeKind: cls.kind,
      status: f2.response?.status ?? 200,
      headers: rawReq.headers,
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
      } catch {
        // ignore unreadable golden companion
      }
    }
  }

  return { requests, rows, rejectedCount: 0 };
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
  readonly fetchImpl?: typeof fetch | undefined;
  readonly now?: () => Date | undefined;
  /**
   * Optional hook that records an automated sender at `latestVersion` into a scratch directory
   * and returns both committed and candidate normalized snapshots for `compareRecordingsNormalized`.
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

      const reg = await fetchLatestRegistryVersion(registry, sender.package, fetchImpl);
      if (!reg.ok || !reg.latestVersion) {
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

      if (reg.latestVersion === sender.version) {
        results.push({
          protocol: manifest.protocol,
          sender: sender.id,
          runtime: sender.runtime,
          package: sender.package,
          pinnedVersion: sender.version,
          latestVersion: reg.latestVersion,
          verdict: "NO_NEW_VERSION",
          detail: `Pinned ${sender.package}@${sender.version} matches latest registry version`,
          diffs: [],
        });
        continue;
      }

      if (!sender.automated) {
        results.push({
          protocol: manifest.protocol,
          sender: sender.id,
          runtime: sender.runtime,
          package: sender.package,
          pinnedVersion: sender.version,
          latestVersion: reg.latestVersion,
          verdict: "NATIVE_UPDATE_DUE",
          detail: `New version ${sender.package}@${reg.latestVersion} available (pinned ${sender.version}); manual device/emulator recording is due`,
          diffs: [],
        });
        continue;
      }

      if (!options.checkVersionsOnly && options.recordAndSnapshot) {
        const snapshots = await options.recordAndSnapshot({
          protocol: manifest,
          sender,
          latestVersion: reg.latestVersion,
        });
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
              latestVersion: reg.latestVersion,
              verdict: "CHECK_ERROR",
              detail: `Cannot compare empty recording snapshot(s): ${emptySides.join("; ")}`,
              diffs: [],
            });
            continue;
          }
          const cmp = compareRecordingsNormalized(snapshots.committed, snapshots.candidate);
          results.push({
            protocol: manifest.protocol,
            sender: sender.id,
            runtime: sender.runtime,
            package: sender.package,
            pinnedVersion: sender.version,
            latestVersion: reg.latestVersion,
            verdict: cmp.verdict,
            detail:
              cmp.diffs.length === 0
                ? `${sender.package} ${sender.version} -> ${reg.latestVersion}: normalized recording identical`
                : `${sender.package} ${sender.version} -> ${reg.latestVersion}: ${cmp.diffs.length} normalized diff(s)`,
            diffs: cmp.diffs,
          });
          continue;
        }
      }

      results.push({
        protocol: manifest.protocol,
        sender: sender.id,
        runtime: sender.runtime,
        package: sender.package,
        pinnedVersion: sender.version,
        latestVersion: reg.latestVersion,
        verdict: "UPDATE_AVAILABLE",
        detail: `New version ${sender.package}@${reg.latestVersion} available (pinned ${sender.version}); version-only check — run scratch recording comparison (--candidate-dir) before bumping pin`,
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
  readonly checkVersionsOnly: boolean;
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
  let checkVersionsOnly = false;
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
    } else if (arg === "--out-json" || arg.startsWith("--out-json=")) {
      const v = arg === "--out-json" ? args[++i] : arg.slice("--out-json=".length);
      if (!v) return { ok: false, error: "--out-json requires a file path" };
      outJson = v;
    } else if (arg === "--check-versions-only") {
      checkVersionsOnly = true;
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

  return {
    ok: true,
    ...(protocol ? { protocol } : {}),
    ...(sender ? { sender } : {}),
    ...(candidateDir ? { candidateDir } : {}),
    checkVersionsOnly,
    json,
    markdown,
    ...(outJson ? { outJson } : {}),
  };
}

export async function runDrift(args: readonly string[]): Promise<number> {
  const parsed = parseDriftArgs(args);
  if (!parsed.ok) {
    console.error(parsed.error);
    return 1;
  }

  const report = await evaluateSdkDrift({
    filterProtocol: parsed.protocol,
    filterSender: parsed.sender,
    checkVersionsOnly: parsed.checkVersionsOnly,
    ...(parsed.candidateDir
      ? {
          recordAndSnapshot: async ({ protocol, sender }) => {
            const committedDir = path.join(
              REPO_ROOT,
              "fixtures",
              protocol.protocol,
              sender.id,
              sender.version,
            );
            const candidateResolved = path.resolve(parsed.candidateDir as string);
            const committed = await buildSnapshotFromFixtureDir(protocol, committedDir);
            const candidate = await buildSnapshotFromFixtureDir(protocol, candidateResolved);
            return {
              committed,
              candidate,
              committedLabel: committedDir,
              candidateLabel: candidateResolved,
            };
          },
        }
      : {}),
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

  return 0;
}
