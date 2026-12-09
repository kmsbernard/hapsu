// Shared Ingest Level 3 (Check A) acceptance runner (§9, §9.1).
// Pure Web-Standard TypeScript with ZERO hardcoded protocol, vendor, or SDK names (§3 rule 4).
// Supports:
//   - `observe` mode: sends probes to the vendor `scratch` project and records what the vendor
//     answered and kept (used before an adapter exists).
//   - `diff` mode: sends the same probes to the vendor `scratch` project AND local Hapsu,
//     comparing HTTP status, response acceptance, kept counts, event names, event IDs, and
//     timestamps through an exact value-pinned per-service comparison table.
//     Any unlisted or value-mismatched difference fails the run; every matched row counts as a waiver.
import type {
  OracleClient,
  OraclePreflight,
  Probe,
  RawRequest,
  SendResult,
  StoredEvent,
} from "./types.ts";

export class OracleBlockedError extends Error {
  readonly verdict: Exclude<OraclePreflight["verdict"], "PASS">;
  constructor(verdict: Exclude<OraclePreflight["verdict"], "PASS">, message: string) {
    super(message);
    this.name = "OracleBlockedError";
    this.verdict = verdict;
  }
}

export type ComparisonDimension =
  | "status_class"
  | "status"
  | "body_acceptance"
  | "kept_count"
  | "event_name"
  | "event_id"
  | "time";

export const ALL_CHECK_A_DIMENSIONS: readonly ComparisonDimension[] = [
  "status_class",
  "status",
  "body_acceptance",
  "kept_count",
  "event_name",
  "event_id",
  "time",
];

/**
 * Value-pinned waiver entry (§9, B3):
 * Waives ONLY the exact `(probeId, dimension, expectedVendor, expectedHapsu)` difference.
 * Wildcards are forbidden: an unexpected Hapsu value (e.g. 500 instead of 401, or 0 rows instead
 * of 2) fails the run instead of being hidden by a broad waiver.
 */
export interface ComparisonTableRow {
  readonly probeId: string;
  readonly dimension: ComparisonDimension;
  readonly expectedVendor: unknown;
  readonly expectedHapsu: unknown;
  readonly reason: string;
  readonly briefRef: string;
}

export interface NormalizedStoredSummary {
  readonly probeId?: string | undefined;
  readonly eventId?: string | undefined;
  readonly eventName?: string | undefined;
  readonly distinctId?: string | undefined;
  readonly timestamp?: string | number | null | undefined;
  readonly extra?: Readonly<Record<string, unknown>> | undefined;
}

export interface HapsuProbeResponse {
  readonly probeId: string;
  readonly status: number;
  readonly body: unknown;
  readonly events: readonly Record<string, unknown>[];
  readonly identityEdges: readonly Record<string, unknown>[];
  readonly rejected: Readonly<Record<string, number>>;
  readonly discarded: Readonly<Record<string, number>>;
}

export interface CheckADifference {
  readonly probeId: string;
  readonly dimension: ComparisonDimension;
  readonly vendorValue: unknown;
  readonly hapsuValue: unknown;
  readonly waived: boolean;
  readonly waiver?: ComparisonTableRow | undefined;
}

export interface CheckAProbeResult {
  readonly probeId: string;
  readonly description: string;
  readonly vendorStatus: number;
  readonly vendorBody: unknown;
  readonly vendorAcceptance?: "accepted" | "rejected" | "unknown" | undefined;
  readonly vendorStoredCount: number;
  readonly vendorStored: readonly NormalizedStoredSummary[];
  readonly hapsu?:
    | {
        readonly status: number;
        readonly body: unknown;
        readonly acceptance: "accepted" | "rejected";
        readonly eventCount: number;
        readonly edgeCount: number;
        readonly rejected: Readonly<Record<string, number>>;
        readonly discarded: Readonly<Record<string, number>>;
      }
    | undefined;
  readonly differences: readonly CheckADifference[];
}

export interface CheckAReport {
  readonly service: string;
  readonly mode: "observe" | "diff";
  readonly runId: string;
  readonly ranAt: string;
  readonly verdict:
    | "PASS"
    | "OBSERVED"
    | "FAIL"
    | "BLOCKED_ENV"
    | "BLOCKED_CREDENTIALS"
    | "BLOCKED_RATE_LIMIT"
    | "BLOCKED_STALE_SEED"
    | "BLOCKED_APPROVAL"
    | "BLOCKED_NEEDS_HUMAN";
  readonly detail: string;
  readonly comparedDimensions: readonly ComparisonDimension[];
  readonly probes: readonly CheckAProbeResult[];
  readonly unassignedVendorRows: readonly NormalizedStoredSummary[];
  readonly unwaivedDifferences: readonly CheckADifference[];
  readonly waivedDifferences: readonly CheckADifference[];
}

export interface CheckAOracleExtension extends OracleClient {
  /** Extract normalized summary fields from a vendor's exported `StoredEvent`. */
  summarizeStored?(event: StoredEvent): NormalizedStoredSummary | null;
  /** Per-service table of exact, value-pinned intended differences between vendor and Hapsu (§9). */
  readonly comparisonTable?: readonly ComparisonTableRow[] | undefined;
  /** Rewrite a probe request for local Hapsu replay (e.g. substituting local fake write key). */
  toLocalHapsuRequest?(probe: Probe): RawRequest;
  /** Classify whether the vendor response body indicates acceptance or rejection (e.g. HTTP 200 status:0). */
  classifyVendorAcceptance?(sent: SendResult): "accepted" | "rejected" | "unknown";
  /** Probe ID treated as a read-back canary: if accepted by the vendor yet absent from export, the run ends BLOCKED_ENV (B2). */
  readonly canaryProbeId?: string | undefined;
  /** Allowed timestamp delta in milliseconds between vendor stored timestamp and local `occurred_at` (default 5000 ms). */
  readonly timeToleranceMs?: number | undefined;
}

const DEFAULT_TIME_TOLERANCE_MS = 5_000;

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function findWaiver(
  table: readonly ComparisonTableRow[],
  probeId: string,
  dimension: ComparisonDimension,
  vendorValue: unknown,
  hapsuValue: unknown,
): ComparisonTableRow | undefined {
  return table.find(
    (row) =>
      row.probeId !== "*" &&
      (row.dimension as string) !== "*" &&
      row.probeId === probeId &&
      row.dimension === dimension &&
      valuesEqual(row.expectedVendor, vendorValue) &&
      valuesEqual(row.expectedHapsu, hapsuValue),
  );
}

function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

function defaultClassifyAcceptance(status: number, body: unknown): "accepted" | "rejected" {
  if (!isSuccessStatus(status)) return "rejected";
  if (typeof body === "object" && body !== null && "status" in body) {
    const s = (body as { status?: unknown }).status;
    if (s === 0 || s === false) return "rejected";
  }
  return "accepted";
}

/**
 * Converts a stored timestamp (ISO-8601 string, Unix seconds, or Unix milliseconds) to epoch ms.
 * Returns null if unparseable.
 */
export function normalizeTimestampToMs(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    // Heuristic: < 1e11 is seconds (valid through year 5138), >= 1e11 is milliseconds.
    return Math.abs(value) < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum) && /^\d+(\.\d+)?$/.test(trimmed)) {
      return Math.abs(asNum) < 1e11 ? Math.round(asNum * 1000) : Math.round(asNum);
    }
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/**
 * Executes Check A (Ingest Level 3) in `observe` or `diff` mode (§9.1).
 * Never touches any `sample` or `seeded` project: `send` is always called with role `"scratch"`.
 */
export async function runCheckA(options: {
  readonly service: string;
  readonly oracle: CheckAOracleExtension;
  readonly mode: "observe" | "diff";
  readonly runId: string;
  readonly now?: Date | undefined;
  readonly runLocalHapsu?:
    | ((probe: Probe, request: RawRequest) => Promise<HapsuProbeResponse>)
    | undefined;
  readonly onProgress?: ((message: string) => void) | undefined;
}): Promise<CheckAReport> {
  const now = options.now ?? new Date();
  const comparedDimensions = options.mode === "diff" ? ALL_CHECK_A_DIMENSIONS : [];
  const makeBlocked = (
    verdict: Exclude<OraclePreflight["verdict"], "PASS">,
    detail: string,
  ): CheckAReport => ({
    service: options.service,
    mode: options.mode,
    runId: options.runId,
    ranAt: now.toISOString(),
    verdict,
    detail,
    comparedDimensions,
    probes: [],
    unassignedVendorRows: [],
    unwaivedDifferences: [],
    waivedDifferences: [],
  });

  options.onProgress?.(`checking ${options.service}/scratch preflight (runId=${options.runId})...`);
  const pre = await options.oracle.preflight();
  if (!pre.ok) {
    return makeBlocked(pre.verdict === "PASS" ? "BLOCKED_ENV" : pre.verdict, pre.detail);
  }

  if (options.mode === "diff" && !options.runLocalHapsu) {
    return makeBlocked("BLOCKED_ENV", "diff mode requires a local Hapsu runner callback");
  }

  const probes = options.oracle.probes({ runId: options.runId, now });
  options.onProgress?.(`sending ${probes.length} probe(s) to ${options.service}/scratch...`);
  const sendStarted = new Date();
  const requests = probes.map((p) => p.request);
  let sendResults: readonly SendResult[];
  try {
    sendResults = await options.oracle.send(requests, "scratch");
  } catch (err) {
    if (err instanceof OracleBlockedError) {
      return makeBlocked(err.verdict, err.message);
    }
    return makeBlocked(
      "BLOCKED_ENV",
      `Vendor send failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Run local Hapsu immediately after vendor send when in diff mode.
  const hapsuByProbeId = new Map<string, HapsuProbeResponse>();
  if (options.mode === "diff" && options.runLocalHapsu) {
    options.onProgress?.(
      `replaying ${probes.length} probe(s) against local hapsu-ingest Worker...`,
    );
    for (const probe of probes) {
      const localReq = options.oracle.toLocalHapsuRequest
        ? options.oracle.toLocalHapsuRequest(probe)
        : probe.request;
      const res = await options.runLocalHapsu(probe, localReq);
      hapsuByProbeId.set(probe.id, res);
    }
  }

  // Export what the vendor actually kept for this `runId`.
  options.onProgress?.(`waiting for ${options.service}/scratch read-back export...`);
  const storedByProbeId = new Map<string, NormalizedStoredSummary[]>();
  const unassignedVendorRows: NormalizedStoredSummary[] = [];
  const window = {
    from: new Date(sendStarted.getTime() - 24 * 60 * 60 * 1000),
    to: new Date(),
  };
  let storedCount = 0;
  try {
    for await (const stored of options.oracle.export(window, options.runId)) {
      const summary = options.oracle.summarizeStored
        ? options.oracle.summarizeStored(stored)
        : ({ extra: { raw: stored.raw } } as NormalizedStoredSummary);
      if (!summary) continue;
      storedCount++;
      if (!summary.probeId) {
        unassignedVendorRows.push(summary);
        continue;
      }
      const list = storedByProbeId.get(summary.probeId) ?? [];
      list.push(summary);
      storedByProbeId.set(summary.probeId, list);
    }
  } catch (err) {
    if (err instanceof OracleBlockedError) {
      return makeBlocked(err.verdict, err.message);
    }
    return makeBlocked(
      "BLOCKED_ENV",
      `Vendor export failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  options.onProgress?.(
    `received ${storedCount} stored row(s) from ${options.service}/scratch; evaluating...`,
  );

  // B2 canary check: if the baseline probe was accepted by the vendor yet missing from export,
  // read-back is incomplete or lagged — never report zeros as OBSERVED or FAIL.
  if (options.oracle.canaryProbeId) {
    const canaryIdx = probes.findIndex((p) => p.id === options.oracle.canaryProbeId);
    if (canaryIdx >= 0) {
      const canarySent = sendResults[canaryIdx];
      const canaryAcceptance = canarySent
        ? options.oracle.classifyVendorAcceptance
          ? options.oracle.classifyVendorAcceptance(canarySent)
          : defaultClassifyAcceptance(canarySent.status, canarySent.body)
        : "rejected";
      const canaryStored = storedByProbeId.get(options.oracle.canaryProbeId) ?? [];
      if (canaryAcceptance === "accepted" && canaryStored.length === 0) {
        return makeBlocked(
          "BLOCKED_ENV",
          `Read-back canary "${options.oracle.canaryProbeId}" was accepted by ${options.service} (HTTP ${canarySent?.status ?? 0}) but absent from vendor export; read-back incomplete or lagged`,
        );
      }
    }
  }

  const comparisonTable = options.oracle.comparisonTable ?? [];
  const timeToleranceMs = options.oracle.timeToleranceMs ?? DEFAULT_TIME_TOLERANCE_MS;
  const probeResults: CheckAProbeResult[] = [];
  const unwaivedDifferences: CheckADifference[] = [];
  const waivedDifferences: CheckADifference[] = [];

  for (let i = 0; i < probes.length; i++) {
    const probe = probes[i] as Probe;
    const sent = sendResults[i] ?? { status: 0, body: null };
    const vendorAcceptance = options.oracle.classifyVendorAcceptance
      ? options.oracle.classifyVendorAcceptance(sent)
      : defaultClassifyAcceptance(sent.status, sent.body);
    const vendorStored = storedByProbeId.get(probe.id) ?? [];
    const hapsu = hapsuByProbeId.get(probe.id);
    const hapsuAcceptance = hapsu ? defaultClassifyAcceptance(hapsu.status, hapsu.body) : undefined;
    const diffs: CheckADifference[] = [];

    if (options.mode === "diff" && hapsu && hapsuAcceptance) {
      const recordDiff = (
        dimension: ComparisonDimension,
        vendorValue: unknown,
        hapsuValue: unknown,
      ) => {
        const waiver = findWaiver(comparisonTable, probe.id, dimension, vendorValue, hapsuValue);
        const item: CheckADifference = {
          probeId: probe.id,
          dimension,
          vendorValue,
          hapsuValue,
          waived: Boolean(waiver),
          ...(waiver ? { waiver } : {}),
        };
        diffs.push(item);
        if (waiver) waivedDifferences.push(item);
        else unwaivedDifferences.push(item);
      };

      // 1. HTTP status class & exact status.
      if (isSuccessStatus(sent.status) !== isSuccessStatus(hapsu.status)) {
        recordDiff("status_class", sent.status, hapsu.status);
      } else if (sent.status !== hapsu.status) {
        recordDiff("status", sent.status, hapsu.status);
      }

      // 2. Response acceptance signal (captures HTTP 200 body rejection such as { status: 0 }).
      if (vendorAcceptance !== "unknown" && vendorAcceptance !== hapsuAcceptance) {
        recordDiff("body_acceptance", vendorAcceptance, hapsuAcceptance);
      }

      // 3. Stored / emitted row count comparison.
      if (vendorStored.length !== hapsu.events.length) {
        recordDiff("kept_count", vendorStored.length, hapsu.events.length);
      }

      // 4. Event names, event IDs, and timestamps when both sides kept rows.
      if (vendorStored.length > 0 && hapsu.events.length > 0) {
        const vendorNames = [
          ...new Set(vendorStored.map((s) => s.eventName).filter((v): v is string => Boolean(v))),
        ].sort();
        const hapsuNames = [
          ...new Set(
            hapsu.events
              .map((r) => (typeof r.event_name === "string" ? r.event_name : undefined))
              .filter((v): v is string => Boolean(v)),
          ),
        ].sort();
        if (JSON.stringify(vendorNames) !== JSON.stringify(hapsuNames)) {
          recordDiff("event_name", vendorNames, hapsuNames);
        }

        const vendorIds = [
          ...new Set(vendorStored.map((s) => s.eventId).filter((v): v is string => Boolean(v))),
        ].sort();
        const hapsuIds = [
          ...new Set(
            hapsu.events
              .map((r) => (typeof r.event_id === "string" ? r.event_id : undefined))
              .filter((v): v is string => Boolean(v)),
          ),
        ].sort();
        if (
          vendorIds.length > 0 &&
          hapsuIds.length > 0 &&
          JSON.stringify(vendorIds) !== JSON.stringify(hapsuIds)
        ) {
          recordDiff("event_id", vendorIds, hapsuIds);
        }

        const vendorTimes = vendorStored
          .map((s) => normalizeTimestampToMs(s.timestamp))
          .filter((t): t is number => t !== null)
          .sort((a, b) => a - b);
        const hapsuTimes = hapsu.events
          .map((r) =>
            normalizeTimestampToMs(
              typeof r.occurred_at === "string" || typeof r.occurred_at === "number"
                ? r.occurred_at
                : null,
            ),
          )
          .filter((t): t is number => t !== null)
          .sort((a, b) => a - b);
        if (vendorTimes.length > 0 && hapsuTimes.length > 0) {
          const minVendor = vendorTimes[0] as number;
          const minHapsu = hapsuTimes[0] as number;
          const maxVendor = vendorTimes[vendorTimes.length - 1] as number;
          const maxHapsu = hapsuTimes[hapsuTimes.length - 1] as number;
          const maxDelta = Math.max(Math.abs(minVendor - minHapsu), Math.abs(maxVendor - maxHapsu));
          if (maxDelta > timeToleranceMs) {
            recordDiff("time", new Date(minVendor).toISOString(), new Date(minHapsu).toISOString());
          }
        }
      }
    }

    probeResults.push({
      probeId: probe.id,
      description: probe.description,
      vendorStatus: sent.status,
      vendorBody: sent.body,
      vendorAcceptance,
      vendorStoredCount: vendorStored.length,
      vendorStored,
      ...(hapsu && hapsuAcceptance
        ? {
            hapsu: {
              status: hapsu.status,
              body: hapsu.body,
              acceptance: hapsuAcceptance,
              eventCount: hapsu.events.length,
              edgeCount: hapsu.identityEdges.length,
              rejected: hapsu.rejected,
              discarded: hapsu.discarded,
            },
          }
        : {}),
      differences: diffs,
    });
  }

  const verdict =
    options.mode === "observe" ? "OBSERVED" : unwaivedDifferences.length === 0 ? "PASS" : "FAIL";

  const dimsText = comparedDimensions.join(", ");
  return {
    service: options.service,
    mode: options.mode,
    runId: options.runId,
    ranAt: now.toISOString(),
    verdict,
    detail:
      options.mode === "observe"
        ? `Observed ${probeResults.length} probe(s) against ${options.service}/scratch (${unassignedVendorRows.length} unassigned row(s))`
        : unwaivedDifferences.length === 0
          ? `PASS: ${probeResults.length} probe(s) compared across [${dimsText}] (${waivedDifferences.length} exact table-waived difference(s))`
          : `FAIL: ${unwaivedDifferences.length} unwaived difference(s) across ${probeResults.length} probe(s) [${dimsText}]`,
    comparedDimensions,
    probes: probeResults,
    unassignedVendorRows,
    unwaivedDifferences,
    waivedDifferences,
  };
}
