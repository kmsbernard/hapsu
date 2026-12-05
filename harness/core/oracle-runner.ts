// Shared Ingest Level 3 (Check A) acceptance runner (§9, §9.1).
// Pure Web-Standard TypeScript with ZERO hardcoded protocol, vendor, or SDK names (§3 rule 4).
// Supports:
//   - `observe` mode: sends probes to the vendor `scratch` project and records what the vendor
//     answered and kept (used before an adapter exists).
//   - `diff` mode: sends the same probes to the vendor `scratch` project AND local Hapsu,
//     comparing responses, kept counts, and canonical fields through a per-service comparison
//     table. Any unlisted difference fails the run; every table row counts as a waiver.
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

export interface ComparisonTableRow {
  readonly probeId: string;
  /** Which comparison dimension this waiver covers (`"status" | "kept_count" | "event_name" | "time" | "body_shape"` or `"*"`). */
  readonly dimension: string;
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
  readonly dimension: string;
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
  readonly vendorStoredCount: number;
  readonly vendorStored: readonly NormalizedStoredSummary[];
  readonly hapsu?:
    | {
        readonly status: number;
        readonly body: unknown;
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
  readonly probes: readonly CheckAProbeResult[];
  readonly unwaivedDifferences: readonly CheckADifference[];
  readonly waivedDifferences: readonly CheckADifference[];
}

export interface CheckAOracleExtension extends OracleClient {
  /** Optional hook to extract normalized summary fields from a vendor's exported `StoredEvent`. */
  summarizeStored?(event: StoredEvent): NormalizedStoredSummary | null;
  /** Per-service table of intended differences between vendor and Hapsu (§9). */
  readonly comparisonTable?: readonly ComparisonTableRow[] | undefined;
  /** Optional local request rewriter (e.g., substituting local fake write key before local Hapsu replay). */
  toLocalHapsuRequest?(probe: Probe): RawRequest;
}

function findWaiver(
  table: readonly ComparisonTableRow[],
  probeId: string,
  dimension: string,
): ComparisonTableRow | undefined {
  return table.find(
    (row) =>
      (row.probeId === probeId || row.probeId === "*") &&
      (row.dimension === dimension || row.dimension === "*"),
  );
}

function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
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
}): Promise<CheckAReport> {
  const now = options.now ?? new Date();
  const pre = await options.oracle.preflight();
  if (!pre.ok) {
    return {
      service: options.service,
      mode: options.mode,
      runId: options.runId,
      ranAt: now.toISOString(),
      verdict: pre.verdict === "PASS" ? "BLOCKED_ENV" : pre.verdict,
      detail: pre.detail,
      probes: [],
      unwaivedDifferences: [],
      waivedDifferences: [],
    };
  }

  if (options.mode === "diff" && !options.runLocalHapsu) {
    return {
      service: options.service,
      mode: options.mode,
      runId: options.runId,
      ranAt: now.toISOString(),
      verdict: "BLOCKED_ENV",
      detail: "diff mode requires a local Hapsu runner callback",
      probes: [],
      unwaivedDifferences: [],
      waivedDifferences: [],
    };
  }

  const probes = options.oracle.probes({ runId: options.runId, now });
  const sendStarted = new Date();
  const requests = probes.map((p) => p.request);
  let sendResults: readonly SendResult[];
  try {
    sendResults = await options.oracle.send(requests, "scratch");
  } catch (err) {
    if (err instanceof OracleBlockedError) {
      return {
        service: options.service,
        mode: options.mode,
        runId: options.runId,
        ranAt: now.toISOString(),
        verdict: err.verdict,
        detail: err.message,
        probes: [],
        unwaivedDifferences: [],
        waivedDifferences: [],
      };
    }
    throw err;
  }

  // Run local Hapsu in parallel or immediately after vendor send when in diff mode.
  const hapsuByProbeId = new Map<string, HapsuProbeResponse>();
  if (options.mode === "diff" && options.runLocalHapsu) {
    for (const probe of probes) {
      const localReq = options.oracle.toLocalHapsuRequest
        ? options.oracle.toLocalHapsuRequest(probe)
        : probe.request;
      const res = await options.runLocalHapsu(probe, localReq);
      hapsuByProbeId.set(probe.id, res);
    }
  }

  // Export what the vendor actually kept for this `runId`.
  const storedByProbeId = new Map<string, NormalizedStoredSummary[]>();
  const window = {
    from: new Date(sendStarted.getTime() - 24 * 60 * 60 * 1000),
    to: new Date(),
  };
  try {
    for await (const stored of options.oracle.export(window, options.runId)) {
      const summary = options.oracle.summarizeStored
        ? options.oracle.summarizeStored(stored)
        : ({ extra: { raw: stored.raw } } as NormalizedStoredSummary);
      if (!summary) continue;
      const key = summary.probeId ?? "__unassigned__";
      const list = storedByProbeId.get(key) ?? [];
      list.push(summary);
      storedByProbeId.set(key, list);
    }
  } catch (err) {
    if (err instanceof OracleBlockedError) {
      return {
        service: options.service,
        mode: options.mode,
        runId: options.runId,
        ranAt: now.toISOString(),
        verdict: err.verdict,
        detail: err.message,
        probes: [],
        unwaivedDifferences: [],
        waivedDifferences: [],
      };
    }
    throw err;
  }

  const comparisonTable = options.oracle.comparisonTable ?? [];
  const probeResults: CheckAProbeResult[] = [];
  const unwaivedDifferences: CheckADifference[] = [];
  const waivedDifferences: CheckADifference[] = [];

  for (let i = 0; i < probes.length; i++) {
    const probe = probes[i] as Probe;
    const sent = sendResults[i] ?? { status: 0, body: null };
    const vendorStored = storedByProbeId.get(probe.id) ?? [];
    const hapsu = hapsuByProbeId.get(probe.id);
    const diffs: CheckADifference[] = [];

    if (options.mode === "diff" && hapsu) {
      const recordDiff = (dimension: string, vendorValue: unknown, hapsuValue: unknown) => {
        const waiver = findWaiver(comparisonTable, probe.id, dimension);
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

      // 1. Acceptance class (2xx vs non-2xx) and exact status comparison.
      if (isSuccessStatus(sent.status) !== isSuccessStatus(hapsu.status)) {
        recordDiff("status_class", sent.status, hapsu.status);
      } else if (sent.status !== hapsu.status) {
        recordDiff("status", sent.status, hapsu.status);
      }

      // 2. Stored / emitted row count comparison.
      if (vendorStored.length !== hapsu.events.length) {
        recordDiff("kept_count", vendorStored.length, hapsu.events.length);
      }

      // 3. Stored event names set comparison (when both kept rows).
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
      }
    }

    probeResults.push({
      probeId: probe.id,
      description: probe.description,
      vendorStatus: sent.status,
      vendorBody: sent.body,
      vendorStoredCount: vendorStored.length,
      vendorStored,
      ...(hapsu
        ? {
            hapsu: {
              status: hapsu.status,
              body: hapsu.body,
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

  return {
    service: options.service,
    mode: options.mode,
    runId: options.runId,
    ranAt: now.toISOString(),
    verdict,
    detail:
      options.mode === "observe"
        ? `Observed ${probeResults.length} probe(s) against ${options.service}/scratch`
        : unwaivedDifferences.length === 0
          ? `PASS: ${probeResults.length} probe(s) compared (${waivedDifferences.length} table-waived difference(s))`
          : `FAIL: ${unwaivedDifferences.length} unwaived difference(s) across ${probeResults.length} probe(s)`,
    probes: probeResults,
    unwaivedDifferences,
    waivedDifferences,
  };
}
