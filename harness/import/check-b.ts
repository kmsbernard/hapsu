// Protocol-agnostic Check B & shared import-row verification (§9.2, §9.4).
// Contains ZERO hardcoded protocol, vendor, or SDK names — driven solely by `CheckableImportSpec`.
import {
  type EventsRow,
  eventsRowSchema,
  type IdentityEdgesRow,
  identityEdgesRowSchema,
} from "@hapsu/schema";
import { checkLayer2CallFacts, OracleBlockedError } from "../core/index.ts";
import type {
  CheckableImportSpec,
  ExpectedSeedSlice,
  ImportCheckFailure,
  ImportCheckReport,
} from "./check-types.ts";

export interface MarkerInfo {
  readonly generatorVersion: string;
  readonly seed: string;
  readonly day: string;
  readonly eventId: string;
}

function parseJsonObject(val: unknown): Record<string, unknown> | null {
  if (typeof val === "object" && val !== null && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  if (typeof val === "string" && val.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(val);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * The UTC day a marker's `hapsu_harness.day` names, in any form a vendor returns it:
 * - `YYYY-MM-DD` as sent;
 * - `YYYY-MM-DDT00:00:00` (optionally with zero fractional seconds), which is how Mixpanel's export
 *   returns a date-shaped string it parsed (design §3.8.1 row 3a; the v1 Mixpanel seed);
 * - `YYYY-MM-DD#day`, the Mixpanel v2 seed form, which no vendor parses as a date.
 * Anything else comes back unchanged, so a wrong day still mismatches.
 */
export function markerDay(value: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})(?:T00:00:00(?:\.0+)?|#day)?$/.exec(value);
  return m ? (m[1] as string) : value;
}

/** Extracts the seed marker metadata from normalized imported events (§9.2). */
export function findSeedMarker(events: readonly EventsRow[]): MarkerInfo | null {
  for (const row of events) {
    const props = parseJsonObject(row.properties);
    const tag = props ? parseJsonObject(props.hapsu_harness) : null;
    if (
      tag &&
      (tag.kind === "seed" || tag.kind === "seed_marker") &&
      typeof tag.generator_version === "string" &&
      typeof tag.seed === "string" &&
      typeof tag.day === "string"
    ) {
      // Match explicit `kind: "seed_marker"`, `seed_marker: true`, or marker event name.
      if (
        tag.kind === "seed_marker" ||
        props?.seed_marker === true ||
        row.event_name.includes("marker")
      ) {
        return {
          generatorVersion: tag.generator_version,
          seed: tag.seed,
          day: markerDay(tag.day),
          eventId: row.event_id,
        };
      }
    }
  }
  return null;
}

/**
 * Shared verifier over normalized imported rows against an expected deterministic seed slice.
 * Used by both Check B (live exported seeded day) and Check C (committed export fixtures).
 */
export function verifyImportedRowsAgainstSlice(options: {
  readonly spec: CheckableImportSpec;
  readonly expected: ExpectedSeedSlice;
  readonly events: readonly EventsRow[];
  readonly identityEdges: readonly IdentityEdgesRow[];
  readonly rejectedCount: number;
  readonly check: "check_b" | "check_c";
}): ImportCheckReport {
  const { spec, expected, events, identityEdges, rejectedCount, check } = options;
  const failures: ImportCheckFailure[] = [];

  if (rejectedCount > 0) {
    failures.push({
      check: "import_rejected",
      detail: `${rejectedCount} exported record(s) were rejected by normalizeStored`,
    });
  }

  // 1. Validate every row against @hapsu/schema and checkTimes (brief §6.9).
  for (const row of events) {
    const { __ingest_ts: ingestTs, ...streamRow } = row as EventsRow & { __ingest_ts?: unknown };
    if (
      ingestTs !== undefined &&
      (typeof ingestTs !== "string" || Number.isNaN(Date.parse(ingestTs)))
    ) {
      failures.push({
        check: "events_schema",
        detail: `Event ${row.event_id} has invalid __ingest_ts: ${String(ingestTs)}`,
      });
    }
    const schemaRes = eventsRowSchema.safeParse(streamRow);
    if (!schemaRes.success) {
      failures.push({
        check: "events_schema",
        detail: `Event ${row.event_id} failed eventsRowSchema: ${schemaRes.error.issues[0]?.message ?? "invalid"}`,
      });
    }
    const timeErr = spec.checkTimes({
      received_at: row.received_at,
      occurred_at: row.occurred_at,
      original_at: row.original_at,
      sent_at: row.sent_at,
      time_basis: row.time_basis,
      ...(typeof ingestTs === "string" ? { __ingest_ts: ingestTs } : {}),
    });
    if (timeErr) {
      failures.push({
        check: "check_times",
        detail: `Event ${row.event_id} violated checkTimes: ${timeErr}`,
      });
    }
  }

  for (const edge of identityEdges) {
    const { __ingest_ts: _edgeIngestTs, ...streamEdge } = edge as IdentityEdgesRow & {
      __ingest_ts?: unknown;
    };
    const edgeRes = identityEdgesRowSchema.safeParse(streamEdge);
    if (!edgeRes.success) {
      failures.push({
        check: "identity_edges_schema",
        detail: `Identity edge failed identityEdgesRowSchema: ${edgeRes.error.issues[0]?.message ?? "invalid"}`,
      });
    }
  }

  // 2. Exact event_id set equality (0 missing, 0 extra, 0 duplicates; §9.2, §9.4, N14).
  const expectedSet = new Set(expected.expectedEventIds);
  const importedIds = events.map((e) => e.event_id);
  const importedSet = new Set(importedIds);

  if (importedIds.length !== importedSet.size) {
    const seen = new Set<string>();
    const dupes = new Set<string>();
    for (const id of importedIds) {
      if (seen.has(id)) dupes.add(id);
      seen.add(id);
    }
    failures.push({
      check: "duplicate_event_ids",
      detail: `Found ${importedIds.length - importedSet.size} duplicate imported event_id(s): ${[...dupes].sort().join(", ")}`,
    });
  }

  const missingEventIds = [...expectedSet].filter((id) => !importedSet.has(id)).sort();
  const extraEventIds = [...importedSet].filter((id) => !expectedSet.has(id)).sort();

  if (missingEventIds.length > 0) {
    failures.push({
      check: "missing_event_ids",
      detail: `Missing ${missingEventIds.length} expected event_id(s): ${missingEventIds.join(", ")}`,
    });
  }
  if (extraEventIds.length > 0) {
    failures.push({
      check: "extra_event_ids",
      detail: `Found ${extraEventIds.length} unexpected event_id(s): ${extraEventIds.join(", ")}`,
    });
  }

  // 3. Expected identity form per seed event (`distinct_id` paired with `distinct_id_kind`).
  const distinctIdKinds: Record<string, string> = {};
  for (const identity of expected.expectedIdentities ?? []) {
    const row = events.find((e) => e.event_id === identity.eventId);
    if (!row) continue; // Already reported as a missing event_id.
    distinctIdKinds[identity.label] = row.distinct_id_kind;
    const ok = identity.allowed.some(
      (a) => a.distinctId === row.distinct_id && a.distinctIdKind === row.distinct_id_kind,
    );
    if (!ok) {
      // Name the ID forms by their expected kind, not by value.
      const form = identity.allowed.find((a) => a.distinctId === row.distinct_id);
      const got = form ? `the ${form.distinctIdKind} distinct_id` : "an unexpected distinct_id";
      const want = identity.allowed
        .map((a) => `"${a.distinctIdKind}" with the ${a.distinctIdKind} distinct_id`)
        .join(" or ");
      failures.push({
        check: "distinct_id_kind",
        detail: `Event "${identity.label}": distinct_id_kind="${row.distinct_id_kind}" with ${got}; expected ${want}`,
      });
    }
  }

  // 4. Layer 2 call facts & identity edges (§7.2, §9.2).
  const layer2 = checkLayer2CallFacts({
    scenarioId: `import-${expected.generatorVersion}-${expected.day}`,
    protocol: spec.protocol,
    sender: expected.sender,
    calls: expected.calls,
    events: events.map((row) => ({
      event_id: row.event_id,
      event_kind: row.event_kind,
      event_name: row.event_name,
      distinct_id: row.distinct_id,
      user_id: row.user_id,
      properties: parseJsonObject(row.properties) ?? {},
      traits: parseJsonObject(row.traits) ?? {},
    })),
    identityEdges: identityEdges.map((e) => ({
      from_id: e.from_id,
      to_id: e.to_id,
      edge_type: e.edge_type,
    })),
  });
  for (const f of layer2.failures) {
    failures.push({
      check: f.check,
      detail: f.detail,
    });
  }

  const verdict = failures.length === 0 ? "PASS" : "FAIL";
  return {
    service: spec.service,
    check,
    day: expected.day,
    generatorVersion: expected.generatorVersion,
    seed: expected.seed,
    verdict,
    detail:
      verdict === "PASS"
        ? `PASS: ${events.length}/${expected.expectedEventIds.length} imported events & ${identityEdges.length} edge(s) matched expected slice (${expected.generatorVersion}/${expected.day})`
        : `FAIL: ${failures.length} failure(s) verifying imported slice (${expected.generatorVersion}/${expected.day})`,
    expectedEventCount: expected.expectedEventIds.length,
    importedEventCount: events.length,
    importedEdgeCount: identityEdges.length,
    ...(expected.expectedIdentities ? { distinctIdKinds } : {}),
    missingEventIds,
    extraEventIds,
    failures,
    parityDiffs: [],
    waivedParityDiffs: [],
  };
}

/**
 * Runs Check B (Import Level 2): exports a closed seeded day from the vendor's `seeded` project,
 * normalizes every record via `spec.normalizeStored`, requires the seed marker, and compares
 * against the deterministic expected slice (§9.2, §9.4).
 */
export async function runCheckB(
  spec: CheckableImportSpec,
  options?: {
    readonly projectId?: string | undefined;
    readonly now?: Date | undefined;
  },
): Promise<ImportCheckReport> {
  const now = options?.now ?? new Date();
  const projectId = options?.projectId ?? `proj_${spec.service}_seeded`;

  const makeBlocked = (
    verdict: "BLOCKED_ENV" | "BLOCKED_CREDENTIALS" | "BLOCKED_RATE_LIMIT" | "BLOCKED_STALE_SEED",
    detail: string,
    day = "",
  ): ImportCheckReport => ({
    service: spec.service,
    check: "check_b",
    day,
    verdict,
    detail,
    expectedEventCount: 0,
    importedEventCount: 0,
    importedEdgeCount: 0,
    missingEventIds: [],
    extraEventIds: [],
    failures: [],
    parityDiffs: [],
    waivedParityDiffs: [],
  });

  const pre = await spec.preflightCheckB(now);
  if (!pre.ok) {
    const v =
      pre.verdict === "BLOCKED_CREDENTIALS" ||
      pre.verdict === "BLOCKED_RATE_LIMIT" ||
      pre.verdict === "BLOCKED_STALE_SEED"
        ? pre.verdict
        : "BLOCKED_ENV";
    return makeBlocked(v, pre.detail);
  }

  const range = spec.readableDays(now);
  if (!range.from) {
    return makeBlocked(
      "BLOCKED_STALE_SEED",
      `No closed readable seeded day available for ${spec.service}`,
    );
  }
  const day = range.to || range.from;

  const events: EventsRow[] = [];
  const identityEdges: IdentityEdgesRow[] = [];
  let rejectedCount = 0;

  try {
    for await (const raw of spec.exportDay(day)) {
      const normalized = await spec.normalizeStored(raw, { projectId });
      events.push(...normalized.events);
      identityEdges.push(...normalized.identityEdges);
      rejectedCount += normalized.rejected.length;
    }
  } catch (err) {
    if (err instanceof OracleBlockedError) {
      const v =
        err.verdict === "BLOCKED_CREDENTIALS" ||
        err.verdict === "BLOCKED_RATE_LIMIT" ||
        err.verdict === "BLOCKED_STALE_SEED"
          ? err.verdict
          : "BLOCKED_ENV";
      return makeBlocked(v, err.message, day);
    }
    return makeBlocked(
      "BLOCKED_ENV",
      `Seeded export failed: ${err instanceof Error ? err.message : String(err)}`,
      day,
    );
  }

  const marker = findSeedMarker(events);
  if (!marker) {
    return makeBlocked(
      "BLOCKED_STALE_SEED",
      `Missing seed marker event in exported day ${day} (${events.length} event(s) returned)`,
      day,
    );
  }
  if (!spec.supportedGeneratorVersions.includes(marker.generatorVersion)) {
    return makeBlocked(
      "BLOCKED_STALE_SEED",
      `Exported day ${day} carries unsupported generator version "${marker.generatorVersion}" (supported: ${spec.supportedGeneratorVersions.join(", ")})`,
      day,
    );
  }

  const expected = spec.computeExpectedSlice({
    generatorVersion: marker.generatorVersion,
    seed: marker.seed,
    day: marker.day,
  });

  return verifyImportedRowsAgainstSlice({
    spec,
    expected,
    events,
    identityEdges,
    rejectedCount,
    check: "check_b",
  });
}
