// Protocol-agnostic profile snapshot check, shared by Check C (fixtures) and Check D (live rows).
// Contains ZERO hardcoded protocol, vendor, or SDK names — driven solely by `ProfileSnapshotSpec`.
import { type EventsRow, eventsRowSchema } from "@hapsu/schema";
import type { RawRequest } from "../core/index.ts";
import { PARITY_FIELDS } from "./check-c.ts";
import type {
  CheckableImportSpec,
  ExpectedProfile,
  ImportCheckFailure,
  LiveReplayResult,
  ProfileSnapshotSpec,
} from "./check-types.ts";

const DAY_MS = 86_400_000;
/** A snapshot row's `occurred_at` lies in `[S - 30 days, S]` (spec 6.9 profile snapshot rows). */
const SNAPSHOT_LOOKBACK_MS = 30 * DAY_MS;

export interface ProfileSnapshotReport {
  readonly verdict: "PASS" | "FAIL";
  readonly detail: string;
  readonly snapshotDay: string;
  readonly expectedProfileCount: number;
  readonly snapshotRowCount: number;
  readonly missingDistinctIds: readonly string[];
  /** Snapshot rows for profiles this check did not expect, such as other seeded days. Reported only. */
  readonly extraProfileCount: number;
  readonly failures: readonly ImportCheckFailure[];
}

type Row = EventsRow & { readonly __ingest_ts?: unknown };

function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string" && value.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(sortKeysDeep(a)) === JSON.stringify(sortKeysDeep(b));
}

function withoutKeys(
  traits: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(traits).filter(([key]) => !keys.includes(key)));
}

/**
 * Verifies the snapshot rows of one import against the profiles a seeded day wrote:
 *   1. Every row passes the events schema and `checkTimes`, is an `identify` row, has
 *      `received_at = __ingest_ts = S 00:00:00Z` and `occurred_at` in `[S - 30 days, S]`.
 *   2. Every expected profile appears exactly once, carrying every expected trait value.
 *      Rows for other profiles are counted, never failed (a snapshot holds every profile to date).
 *   3. With `runLiveRequests`, the expected rows match the live Worker's rows for the same seed
 *      requests on every parity column, except the vendor-only traits the spec names.
 */
export async function runProfileSnapshotCheck(options: {
  readonly spec: CheckableImportSpec;
  readonly rows: readonly Row[];
  readonly snapshotDay: string;
  readonly expected: readonly ExpectedProfile[];
  readonly liveRequests?: readonly RawRequest[] | undefined;
  readonly runLiveRequests?:
    | ((requests: readonly RawRequest[]) => Promise<LiveReplayResult>)
    | undefined;
}): Promise<ProfileSnapshotReport> {
  const { spec, rows, snapshotDay, expected } = options;
  const profiles = spec.profiles as ProfileSnapshotSpec | undefined;
  const failures: ImportCheckFailure[] = [];
  if (!profiles) {
    failures.push({ check: "profiles_unsupported", detail: `${spec.service} has no profiles` });
  }
  const snapshotMs = Date.parse(`${snapshotDay}T00:00:00.000Z`);

  for (const row of rows) {
    const { __ingest_ts: ingestTs, ...streamRow } = row;
    const label = `Profile row ${row.event_id} (${row.distinct_id})`;
    const parsed = eventsRowSchema.safeParse(streamRow);
    if (!parsed.success) {
      failures.push({
        check: "profiles_schema",
        detail: `${label} failed eventsRowSchema: ${parsed.error.issues[0]?.message ?? "invalid"}`,
      });
    }
    if (row.event_kind !== "identify") {
      failures.push({
        check: "profiles_event_kind",
        detail: `${label} has event_kind=${row.event_kind}, expected identify`,
      });
    }
    if (Date.parse(row.received_at) !== snapshotMs) {
      failures.push({
        check: "profiles_received_at",
        detail: `${label} has received_at=${row.received_at}, expected ${snapshotDay}T00:00:00Z`,
      });
    }
    if (typeof ingestTs === "string" && Date.parse(ingestTs) !== snapshotMs) {
      failures.push({
        check: "profiles_ingest_ts",
        detail: `${label} has __ingest_ts=${ingestTs}, expected ${snapshotDay}T00:00:00Z`,
      });
    }
    const occurredMs = Date.parse(row.occurred_at);
    if (
      Number.isNaN(occurredMs) ||
      occurredMs < snapshotMs - SNAPSHOT_LOOKBACK_MS ||
      occurredMs > snapshotMs
    ) {
      failures.push({
        check: "profiles_occurred_at",
        detail: `${label} has occurred_at=${row.occurred_at}, outside [S - 30 days, S]`,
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
    if (timeErr) failures.push({ check: "check_times", detail: `${label}: ${timeErr}` });
  }

  const byDistinctId = new Map<string, Row[]>();
  for (const row of rows) {
    const list = byDistinctId.get(row.distinct_id) ?? [];
    list.push(row);
    byDistinctId.set(row.distinct_id, list);
  }

  const missingDistinctIds: string[] = [];
  const expectedIds = new Set(expected.map((p) => p.distinctId));
  for (const profile of expected) {
    const matches = byDistinctId.get(profile.distinctId) ?? [];
    if (matches.length === 0) {
      missingDistinctIds.push(profile.distinctId);
      continue;
    }
    if (matches.length > 1) {
      failures.push({
        check: "profiles_duplicate",
        detail: `Profile ${profile.distinctId} produced ${matches.length} snapshot rows (expected 1)`,
      });
    }
    const traits = parseObject((matches[0] as Row).traits);
    for (const [key, value] of Object.entries(profile.traits)) {
      if (!sameJson(traits[key], value)) {
        failures.push({
          check: "profiles_trait",
          detail: `Profile ${profile.distinctId} trait "${key}"=${JSON.stringify(traits[key])}, expected ${JSON.stringify(value)}`,
        });
      }
    }
  }
  if (missingDistinctIds.length > 0) {
    failures.push({
      check: "profiles_missing",
      detail: `Missing ${missingDistinctIds.length} expected profile(s): ${missingDistinctIds.join(", ")}`,
    });
  }
  const extraProfileCount = [...byDistinctId.keys()].filter((id) => !expectedIds.has(id)).length;

  if (options.runLiveRequests && options.liveRequests && profiles) {
    const live = await options.runLiveRequests(options.liveRequests);
    const liveById = new Map(live.events.map((e) => [e.distinct_id, e]));
    for (const profile of expected) {
      const imported = byDistinctId.get(profile.distinctId)?.[0];
      const liveRow = liveById.get(profile.distinctId);
      if (!imported) continue;
      if (!liveRow) {
        failures.push({
          check: "profiles_live_missing",
          detail: `Live Worker wrote no row for profile ${profile.distinctId}`,
        });
        continue;
      }
      for (const field of PARITY_FIELDS) {
        const importedValue =
          field === "traits"
            ? withoutKeys(parseObject(imported.traits), profiles.snapshotOnlyTraitKeys)
            : imported[field];
        const liveValue = field === "traits" ? parseObject(liveRow.traits) : liveRow[field];
        const equal =
          field === "traits" || field === "properties" || field === "context"
            ? sameJson(parseObject(importedValue), parseObject(liveValue))
            : Object.is(importedValue, liveValue);
        if (!equal) {
          failures.push({
            check: `profiles_live_parity:${field}`,
            detail: `Profile ${profile.distinctId} field "${field}" differed: imported=${JSON.stringify(importedValue)} vs live=${JSON.stringify(liveValue)}`,
          });
        }
      }
    }
    if (live.identityEdges.length > 0) {
      failures.push({
        check: "profiles_live_parity:identity_edges",
        detail: `Live profile writes emitted ${live.identityEdges.length} identity edge(s); imports emit none`,
      });
    }
  }

  const verdict = failures.length === 0 ? "PASS" : "FAIL";
  return {
    verdict,
    detail:
      verdict === "PASS"
        ? `PASS: ${expected.length} expected profile(s) found among ${rows.length} snapshot row(s) on ${snapshotDay} (${extraProfileCount} other profile(s) reported)`
        : `FAIL: profile snapshot on ${snapshotDay} had ${failures.length} failure(s)`,
    snapshotDay,
    expectedProfileCount: expected.length,
    snapshotRowCount: rows.length,
    missingDistinctIds,
    extraProfileCount,
    failures,
  };
}
