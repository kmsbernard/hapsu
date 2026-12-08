// Protocol-agnostic Check C runner (Import Level 1, every-commit CI, §9.3).
// Contains ZERO hardcoded protocol, vendor, or SDK names — driven solely by `CheckableImportSpec`.
import type { EventsRow, IdentityEdgesRow } from "@hapsu/schema";
import type { RawRequest } from "../core/index.ts";
import { findSeedMarker, verifyImportedRowsAgainstSlice } from "./check-b.ts";
import type {
  CheckableImportSpec,
  ImportCheckReport,
  ImportParityWaiver,
  LiveParityDiff,
  LiveReplayResult,
} from "./check-types.ts";

/** Events columns compared value-for-value between an imported row and the live Worker row. */
export const PARITY_FIELDS = [
  "project_id",
  "event_kind",
  "event_name",
  "distinct_id",
  "distinct_id_kind",
  "user_id",
  "anonymous_id",
  "session_id",
  "page_host",
  "page_path",
  "referrer_host",
  "view_name",
  "platform",
  "os_name",
  "os_version",
  "app_version",
  "country_code",
  "sdk_name",
  "sdk_version",
  "source_protocol",
  "normalization_version",
  "context",
  "properties",
  "traits",
] as const;

/**
 * Events columns whose relationship is checked by `ImportSpec.checkTimes`
 * (clock invariant), not by live-vs-import parity.
 */
export const IMPORT_CHECK_TIME_FIELDS = [
  "__ingest_ts",
  "received_at",
  "occurred_at",
  "original_at",
  "sent_at",
  "time_basis",
] as const;

/** Join key for live-vs-import parity. The value itself is not a parity field. */
export const IMPORT_PARITY_JOIN_KEY = "event_id" as const;

/** Events columns intentionally absent from parity, checkTimes, and the join key. */
export const IMPORT_COLUMN_WAIVERS: readonly { readonly field: string; readonly reason: string }[] =
  [];

function canonicalJson(val: unknown): string {
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.stringify(sortKeysDeep(JSON.parse(trimmed)));
      } catch {
        return val;
      }
    }
    return val;
  }
  return JSON.stringify(sortKeysDeep(val));
}

function sortKeysDeep(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(sortKeysDeep);
  if (typeof val === "object" && val !== null) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val as Record<string, unknown>).sort()) {
      out[k] = sortKeysDeep((val as Record<string, unknown>)[k]);
    }
    return out;
  }
  return val;
}

function findParityWaiver(
  waivers: readonly ImportParityWaiver[],
  field: string,
  eventName: string,
): ImportParityWaiver | undefined {
  return waivers.find(
    (w) => w.field === field && (w.eventName === undefined || w.eventName === eventName),
  );
}

/**
 * Runs Check C (Import Level 1) offline over committed JSONL export lines:
 *   1. Normalizes every line through `spec.normalizeStored`.
 *   2. Verifies marker, schema, `checkTimes`, exact `event_id` set, and Layer 2 call facts.
 *   3. When `runLiveRequests` is provided, replays `expected.liveRequests` through the live
 *      Worker and asserts row-by-row parity (and edge parity) through `spec.liveParityWaivers`.
 */
export async function runCheckC(options: {
  readonly spec: CheckableImportSpec;
  readonly lines: readonly string[];
  readonly generatorVersion: string;
  readonly seed: string;
  readonly day: string;
  readonly projectId: string;
  readonly now?: Date | undefined;
  readonly runLiveRequests?:
    | ((requests: readonly RawRequest[]) => Promise<LiveReplayResult>)
    | undefined;
}): Promise<ImportCheckReport> {
  const { spec, lines, generatorVersion, seed, day, projectId, now, runLiveRequests } = options;

  const events: EventsRow[] = [];
  const identityEdges: IdentityEdgesRow[] = [];
  let rejectedCount = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const record = JSON.parse(trimmed) as unknown;
    const normalized = await spec.normalizeStored(record, { projectId });
    events.push(...normalized.events);
    identityEdges.push(...normalized.identityEdges);
    rejectedCount += normalized.rejected.length;
  }

  const marker = findSeedMarker(events);
  if (!marker) {
    return {
      service: spec.service,
      check: "check_c",
      day,
      generatorVersion,
      seed,
      verdict: "BLOCKED_STALE_SEED",
      detail: `Check C fixture (${generatorVersion}/${day}) is missing its seed marker event`,
      expectedEventCount: 0,
      importedEventCount: events.length,
      importedEdgeCount: identityEdges.length,
      missingEventIds: [],
      extraEventIds: [],
      failures: [],
      parityDiffs: [],
      waivedParityDiffs: [],
    };
  }
  // N17: Verify marker metadata agrees with the fixture's seed parameters.
  if (marker.generatorVersion !== generatorVersion || marker.seed !== seed || marker.day !== day) {
    return {
      service: spec.service,
      check: "check_c",
      day,
      generatorVersion,
      seed,
      verdict: "FAIL",
      detail: `Check C marker mismatch: marker has (${marker.generatorVersion}, ${marker.seed}, ${marker.day}) vs seed metadata (${generatorVersion}, ${seed}, ${day})`,
      expectedEventCount: 0,
      importedEventCount: events.length,
      importedEdgeCount: identityEdges.length,
      missingEventIds: [],
      extraEventIds: [],
      failures: [
        {
          check: "marker_metadata_mismatch",
          detail: `Marker (${marker.generatorVersion}, ${marker.seed}, ${marker.day}) != expected (${generatorVersion}, ${seed}, ${day})`,
        },
      ],
      parityDiffs: [],
      waivedParityDiffs: [],
    };
  }

  const expected = spec.computeExpectedSlice({ generatorVersion, seed, day, now });
  const baseReport = verifyImportedRowsAgainstSlice({
    spec,
    expected,
    events,
    identityEdges,
    rejectedCount,
    check: "check_c",
  });

  const projectIdFailures = [...baseReport.failures];
  for (const row of events) {
    if (row.project_id !== projectId) {
      projectIdFailures.push({
        check: "project_id_mismatch",
        detail: `Event ${row.event_id} (${row.event_name}) had project_id=${JSON.stringify(row.project_id)} instead of ${JSON.stringify(projectId)}`,
      });
    }
  }
  for (const edge of identityEdges) {
    if (edge.project_id !== projectId) {
      projectIdFailures.push({
        check: "project_id_mismatch",
        detail: `Identity edge ${edge.edge_type}:${edge.from_id}->${edge.to_id} had project_id=${JSON.stringify(edge.project_id)} instead of ${JSON.stringify(projectId)}`,
      });
    }
  }

  if (!runLiveRequests) {
    const verdict = projectIdFailures.length === 0 ? "PASS" : "FAIL";
    return {
      ...baseReport,
      verdict,
      detail:
        verdict === "PASS"
          ? baseReport.detail
          : `FAIL: Check C (${generatorVersion}/${day}) had ${projectIdFailures.length} failure(s)`,
      failures: projectIdFailures,
    };
  }

  const live = await runLiveRequests(expected.liveRequests);
  const liveById = new Map(live.events.map((e) => [e[IMPORT_PARITY_JOIN_KEY], e]));
  const importedById = new Map(events.map((e) => [e[IMPORT_PARITY_JOIN_KEY], e]));
  const waivers = spec.liveParityWaivers ?? [];
  const parityDiffs: LiveParityDiff[] = [];
  const waivedParityDiffs: LiveParityDiff[] = [];
  const extraFailures = [...projectIdFailures];

  // N16: Bidirectional parity — catch rows present ONLY on the live side too!
  for (const liveRow of live.events) {
    if (!importedById.has(liveRow.event_id)) {
      extraFailures.push({
        check: "live_parity_extra_live_event",
        detail: `Live Worker emitted event ${liveRow.event_id} (${liveRow.event_name}) that was absent from imported rows`,
      });
    }
  }

  for (const imp of events) {
    const liveRow = liveById.get(imp.event_id);
    if (!liveRow) {
      extraFailures.push({
        check: "live_parity_missing_event",
        detail: `Imported event ${imp.event_id} (${imp.event_name}) was absent from live Worker replay`,
      });
      continue;
    }

    for (const field of PARITY_FIELDS) {
      const impVal = imp[field];
      const liveVal = liveRow[field];
      const equal =
        field === "properties" || field === "traits" || field === "context"
          ? canonicalJson(impVal) === canonicalJson(liveVal)
          : Object.is(impVal, liveVal);
      if (!equal) {
        const waiver = findParityWaiver(waivers, field, imp.event_name);
        const diff: LiveParityDiff = {
          eventId: imp.event_id,
          eventName: imp.event_name,
          field,
          importedValue: impVal,
          liveValue: liveVal,
          waived: Boolean(waiver),
          ...(waiver ? { waiver } : {}),
        };
        if (waiver) {
          waivedParityDiffs.push(diff);
        } else {
          parityDiffs.push(diff);
          extraFailures.push({
            check: `live_parity:${field}`,
            detail: `Event ${imp.event_id} (${imp.event_name}) field "${field}" differed: imported=${JSON.stringify(impVal)} vs live=${JSON.stringify(liveVal)}`,
          });
        }
      }
    }
  }

  // Compare identity edge tuples (project_id, edge_type, from_id, to_id).
  const edgeSig = (edges: readonly IdentityEdgesRow[]) =>
    edges.map((e) => `${e.project_id}:${e.edge_type}:${e.from_id}->${e.to_id}`).sort();
  const impEdges = edgeSig(identityEdges);
  const liveEdges = edgeSig(live.identityEdges);
  if (JSON.stringify(impEdges) !== JSON.stringify(liveEdges)) {
    extraFailures.push({
      check: "live_parity:identity_edges",
      detail: `Identity edges differed: imported=${JSON.stringify(impEdges)} vs live=${JSON.stringify(liveEdges)}`,
    });
  }

  const verdict = extraFailures.length === 0 ? "PASS" : "FAIL";
  return {
    ...baseReport,
    verdict,
    detail:
      verdict === "PASS"
        ? `PASS: Check C (${generatorVersion}/${day}) verified ${events.length} imported events, ${identityEdges.length} edge(s), and live-vs-import parity (${waivedParityDiffs.length} waived field diff(s))`
        : `FAIL: Check C (${generatorVersion}/${day}) had ${extraFailures.length} failure(s)`,
    failures: extraFailures,
    parityDiffs,
    waivedParityDiffs,
  };
}
