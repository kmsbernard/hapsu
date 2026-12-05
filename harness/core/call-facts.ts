// Layer 2 — Call facts verification (§7.2).
// Pure Web-Standard TypeScript with zero protocol, vendor, or SDK names (§3 rule 4).
// Verifies that every call recorded in `*.calls.json` produced the expected row(s) and
// identity edges, collapsing scenario rows by `event_id` and counting unclaimed rows.
import type { Call, FailureItem, Sender } from "./types.ts";

/** Lifecycle verbs that do not themselves emit an event row (§8). */
const LIFECYCLE_ONLY_KINDS = new Set([
  "reset",
  "flush",
  "background",
  "foreground",
  "restart",
  "wait",
]);

const MARKER_KEY = "hapsu_step";

export interface Layer2Input {
  readonly scenarioId: string;
  readonly protocol: string;
  readonly sender: Sender;
  readonly calls: readonly Call[];
  readonly events: readonly Record<string, unknown>[];
  readonly identityEdges: readonly Record<string, unknown>[];
}

export interface Layer2Result {
  readonly failures: readonly FailureItem[];
  readonly matchedCalls: number;
  readonly unclaimedRows: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Collapses scenario rows by `event_id` (first row wins; rows without a string event_id are kept). */
function collapseByEventId(
  rows: readonly Record<string, unknown>[],
): readonly Record<string, unknown>[] {
  const seen = new Set<string>();
  const out: Record<string, unknown>[] = [];
  for (const row of rows) {
    const id = row.event_id;
    if (typeof id === "string" && id.length > 0) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    out.push(row);
  }
  return out;
}

function rowHasMarker(row: Record<string, unknown>, marker: string): boolean {
  const props = asRecord(row.properties);
  if (props && props[MARKER_KEY] === marker) return true;
  const traits = asRecord(row.traits);
  if (traits && traits[MARKER_KEY] === marker) return true;
  return false;
}

function rowMatchesUser(row: Record<string, unknown>, user: string): boolean {
  return row.distinct_id === user || row.user_id === user;
}

/**
 * Runs every Layer 2 call-fact check (§7.2) for one scenario:
 * 1. Marked call (`call.marker`): exactly 1 collapsed row carries `hapsu_step === call.marker` in
 *    `properties` or `traits`; `event_kind === call.kind`; for `track`, `event_name` matches;
 *    when `call.user` is set, `distinct_id` or `user_id` equals `call.user`.
 * 2. Unmarked `identify` or `alias` call: at least 1 row of that `event_kind` whose `distinct_id`
 *    or `user_id` equals `call.user` (when specified).
 * 3. Unmarked vendor/event call (`sender.kind === "vendor"` or non-lifecycle call without marker):
 *    when `call.discarded` is true, asserts 0 rows match; otherwise at least 1 row matches
 *    `event_kind`, `event_name` (when defined), and `user` (when defined).
 * 4. `call.edge === true`: at least 1 `identity_edges` row has `to_id === call.user`.
 * 5. Rows claimed by no call are allowed and returned in `unclaimedRows`.
 */
export function checkLayer2CallFacts(input: Layer2Input): Layer2Result {
  const failures: FailureItem[] = [];
  const collapsed = collapseByEventId(input.events);
  const claimedIndices = new Set<number>();
  let matchedCalls = 0;

  const push = (check: string, groupKey: string, detail: string) => {
    failures.push({
      fixtureId: input.scenarioId,
      protocol: input.protocol,
      senderId: input.sender.id,
      check,
      groupKey,
      detail,
    });
  };

  for (let callIdx = 0; callIdx < input.calls.length; callIdx++) {
    const call = input.calls[callIdx] as Call;
    if (LIFECYCLE_ONLY_KINDS.has(call.kind)) continue;

    const label = call.marker ?? `${call.kind}:${call.name ?? call.user ?? `#${callIdx + 1}`}`;
    const expectedName = call.expectedEventName ?? call.name;

    if (call.marker !== undefined) {
      const matches: number[] = [];
      for (let i = 0; i < collapsed.length; i++) {
        if (rowHasMarker(collapsed[i] as Record<string, unknown>, call.marker)) {
          matches.push(i);
        }
      }

      if (call.discarded) {
        if (matches.length > 0) {
          push(
            "call_fact",
            "call_fact:unexpected_discarded_row",
            `Discarded call "${label}" unexpectedly produced ${matches.length} row(s)`,
          );
        } else {
          matchedCalls++;
        }
      } else if (matches.length === 0) {
        push(
          "call_fact",
          "call_fact:missing_marker",
          `Call "${label}" (marker="${call.marker}") matched 0 rows`,
        );
      } else if (matches.length > 1) {
        push(
          "call_fact",
          "call_fact:duplicate_marker",
          `Call "${label}" (marker="${call.marker}") matched ${matches.length} rows (expected exactly 1)`,
        );
      } else {
        const rowIdx = matches[0] as number;
        const row = collapsed[rowIdx] as Record<string, unknown>;
        claimedIndices.add(rowIdx);
        let callOk = true;

        if (row.event_kind !== call.kind) {
          callOk = false;
          push(
            "call_fact",
            "call_fact:event_kind",
            `Call "${label}": expected event_kind="${call.kind}", got "${String(row.event_kind)}"`,
          );
        }
        if (
          call.kind === "track" &&
          expectedName !== undefined &&
          row.event_name !== expectedName
        ) {
          callOk = false;
          push(
            "call_fact",
            "call_fact:event_name",
            `Call "${label}": expected event_name="${expectedName}", got "${String(row.event_name)}"`,
          );
        }
        if (call.user !== undefined && !rowMatchesUser(row, call.user)) {
          callOk = false;
          push(
            "call_fact",
            "call_fact:user_mismatch",
            `Call "${label}": expected distinct_id or user_id="${call.user}", got distinct_id="${String(row.distinct_id)}", user_id="${String(row.user_id)}"`,
          );
        }
        if (callOk) matchedCalls++;
      }
    } else if (call.kind === "identify" || call.kind === "alias") {
      const matches: number[] = [];
      for (let i = 0; i < collapsed.length; i++) {
        const row = collapsed[i] as Record<string, unknown>;
        if (row.event_kind !== call.kind) continue;
        if (call.user !== undefined && !rowMatchesUser(row, call.user)) continue;
        matches.push(i);
      }
      if (call.discarded) {
        if (matches.length > 0) {
          push(
            "call_fact",
            "call_fact:unexpected_discarded_row",
            `Discarded ${call.kind} call "${label}" unexpectedly produced ${matches.length} row(s)`,
          );
        } else {
          matchedCalls++;
        }
      } else if (matches.length === 0) {
        push(
          "call_fact",
          "call_fact:missing_identity_call",
          `No ${call.kind} row found for call "${label}" (user="${call.user ?? "*"}")`,
        );
      } else {
        for (const idx of matches) claimedIndices.add(idx);
        matchedCalls++;
      }
    } else {
      // Unmarked event call (e.g. vendor webhook delivery or unmarked track/page/screen/group).
      const matches: number[] = [];
      for (let i = 0; i < collapsed.length; i++) {
        const row = collapsed[i] as Record<string, unknown>;
        if (row.event_kind !== call.kind) continue;
        if (
          call.kind === "track" &&
          expectedName !== undefined &&
          row.event_name !== expectedName
        ) {
          continue;
        }
        if (call.user !== undefined && !rowMatchesUser(row, call.user)) continue;
        matches.push(i);
      }
      if (call.discarded) {
        if (matches.length > 0) {
          push(
            "call_fact",
            "call_fact:unexpected_discarded_row",
            `Discarded call "${label}" unexpectedly produced ${matches.length} row(s)`,
          );
        } else {
          matchedCalls++;
        }
      } else if (matches.length === 0) {
        push(
          "call_fact",
          "call_fact:missing_unmarked_call",
          `No row found matching call "${label}" (kind="${call.kind}", name="${expectedName ?? "*"}", user="${call.user ?? "*"}")`,
        );
      } else {
        for (const idx of matches) claimedIndices.add(idx);
        matchedCalls++;
      }
    }

    // Edge fact (§7.2): `edge: true` requires an identity_edges row whose `to_id` equals `call.user`.
    if (call.edge === true) {
      if (!call.user) {
        push(
          "edge_fact",
          "edge_fact:missing_user",
          `Call "${label}" declares edge=true without a user ID`,
        );
      } else {
        const hasEdge = input.identityEdges.some((edge) => edge.to_id === call.user);
        if (!hasEdge) {
          push(
            "edge_fact",
            "edge_fact:missing_edge",
            `Call "${label}" expected an identity_edges row with to_id="${call.user}", found none (${input.identityEdges.length} edge(s))`,
          );
        }
      }
    }
  }

  return {
    failures,
    matchedCalls,
    unclaimedRows: collapsed.length - claimedIndices.size,
  };
}
