import { type EventsRow, type IdentityEdgesRow, TABLES } from "@hapsu/schema";
import { isMeaninglessId, normalizeId } from "./ids.ts";

/** Values of the `edge_type` column. */
export type EdgeType = IdentityEdgesRow["edge_type"];

type EdgeSourceProtocol = IdentityEdgesRow["source_protocol"];
type EdgeEventsRow = EventsRow & { readonly source_protocol: EdgeSourceProtocol };

const EDGE_SOURCE_PROTOCOLS: ReadonlySet<string> = new Set(
  (
    TABLES.identity_edges.fields.find((f) => f.name === "source_protocol") as {
      readonly enum: readonly string[];
    }
  ).enum,
);

function isEdgeEventsRow(row: EventsRow): row is EdgeEventsRow {
  return EDGE_SOURCE_PROTOCOLS.has(row.source_protocol);
}

/** Options for `deriveIdentityEdge`. */
export interface IdentityEdgeOptions {
  /** True when the event came from a server SDK (e.g. segment-analytics-python). */
  readonly isServerSdk: boolean;
}

// The alias source ID: Segment `previousId` (moved to context.previousId by the adapter) or
// PostHog `$create_alias` properties.alias. Only lossless string IDs count.
function aliasFromId(row: EdgeEventsRow): string | null {
  let raw: unknown;
  switch (row.source_protocol) {
    case "segment":
      raw = row.context.previousId;
      break;
    case "posthog":
      raw = row.properties.alias;
      break;
    default:
      return unreachable(row.source_protocol);
  }
  const id = normalizeId(raw);
  return id.status === "ok" ? id.value : null;
}

function unreachable(protocol: never): never {
  throw new Error(`Unsupported source protocol: ${protocol}`);
}

function edgeEnds(
  row: EdgeEventsRow,
  isServerSdk: boolean,
): { from: string | null | undefined; to: string | null | undefined; type: EdgeType } | null {
  switch (row.source_protocol) {
    case "segment": {
      if (row.event_kind === "alias") {
        return { from: aliasFromId(row), to: row.user_id ?? row.distinct_id, type: "alias" };
      }
      // ① Segment identify with both IDs.
      if (row.event_kind === "identify") {
        return { from: row.anonymous_id, to: row.user_id, type: "identify" };
      }
      // ② Segment server SDK, non-identify event with both IDs.
      if (isServerSdk) return { from: row.anonymous_id, to: row.user_id, type: "observed" };
      return null;
    }
    case "posthog": {
      if (row.event_kind === "alias") {
        return { from: aliasFromId(row), to: row.distinct_id, type: "alias" };
      }
      // ③ PostHog $identify with $anon_distinct_id (stored as anonymous_id) → distinct_id.
      if (row.event_kind === "identify") {
        return { from: row.anonymous_id, to: row.distinct_id, type: "identify" };
      }
      return null;
    }
    default:
      return unreachable(row.source_protocol);
  }
}

/**
 * Derives the identity edge to emit for a normalized `events` row, or null (brief 6.3,
 * `identity_edges` send conditions and discard filter):
 *
 * - ① Segment `identify` with `user_id` and `anonymous_id` → `identify` (anonymous → user).
 * - ② Segment server SDK, non-identify, non-alias event with both IDs → `observed`.
 *   Repeat suppression (per-isolate LRU) is the caller's job.
 * - ③ PostHog `identify` with `anonymous_id` (`$anon_distinct_id`) → `identify`
 *   (anonymous → `distinct_id`).
 * - ④ `alias` events → `alias`: Segment `context.previousId` → `user_id ?? distinct_id`,
 *   PostHog `properties.alias` → `distinct_id`.
 * - Protocols outside `identity_edges.source_protocol` (such as webhook sources) emit no edge.
 *
 * Discarded (null): a missing end, `from_id === to_id`, or either end `isMeaninglessId`.
 * Time, event ID, protocol and normalization version are copied from the row.
 */
export function deriveIdentityEdge(
  row: EventsRow,
  options: IdentityEdgeOptions,
): IdentityEdgesRow | null {
  if (!isEdgeEventsRow(row)) return null;
  const ends = edgeEnds(row, options.isServerSdk);
  if (!ends) return null;
  const { from, to, type } = ends;
  if (isMeaninglessId(from) || isMeaninglessId(to) || from === to) return null;
  return {
    project_id: row.project_id,
    from_id: from as string,
    to_id: to as string,
    received_at: row.received_at,
    occurred_at: row.occurred_at,
    event_id: row.event_id,
    edge_type: type,
    source_protocol: row.source_protocol,
    normalization_version: row.normalization_version,
  };
}
