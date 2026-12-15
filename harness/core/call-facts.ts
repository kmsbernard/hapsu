// Layer 2 — Call facts verification (§7.2, §6.3).
// Pure Web-Standard TypeScript with zero protocol, vendor, or SDK names (§3 rule 4).
// Verifies that every call recorded in `*.calls.json` produced the expected row(s) and
// identity edges, collapsing scenario rows by `event_id` and counting unclaimed rows.
import { TABLES } from "@hapsu/schema";
import type { Call, FailureItem, Sender } from "./types.ts";

/** Canonical `event_kind` values derived from `@hapsu/schema` (not duplicated here). */
const EVENT_KIND_FIELD = TABLES.events.fields.find((f) => f.name === "event_kind");
const CANONICAL_EVENT_KINDS = new Set<string>(
  EVENT_KIND_FIELD && "enum" in EVENT_KIND_FIELD && Array.isArray(EVENT_KIND_FIELD.enum)
    ? EVENT_KIND_FIELD.enum
    : [],
);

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
  if (props) {
    if (props[MARKER_KEY] === marker) return true;
    // Also inspect direct `$`-prefixed stored operation objects (e.g. `properties.$set_once.hapsu_step`).
    for (const [key, value] of Object.entries(props)) {
      if (!key.startsWith("$")) continue;
      const op = asRecord(value);
      if (op && op[MARKER_KEY] === marker) return true;
    }
  }
  const traits = asRecord(row.traits);
  if (traits && traits[MARKER_KEY] === marker) return true;
  return false;
}

function rowMatchesUser(row: Record<string, unknown>, user: string | undefined): boolean {
  return row.distinct_id === user || row.user_id === user;
}

/** With `call.users`: at least one ID field is set, and every set one is in the list. */
function rowMatchesUserList(row: Record<string, unknown>, users: readonly string[]): boolean {
  const ids = [row.distinct_id, row.user_id].filter((v) => v !== null && v !== undefined);
  return ids.length > 0 && ids.every((v) => typeof v === "string" && users.includes(v));
}

/**
 * Runs every Layer 2 call-fact check (§7.2, §6.3) for one scenario:
 * 1. Validates calls file is non-empty and markers are unique.
 * 2. Marked call (`call.marker`):
 *    - Exactly 1 collapsed row carries `hapsu_step === call.marker` in `properties` or `traits`.
 *    - If `call.kind` is a canonical `event_kind`, asserts `row.event_kind === call.kind` (and
 *      `event_name` for `track`). If `call.kind` is a custom step (§6.3, e.g. `set_profile`),
 *      matches by marker alone without demanding `event_kind === call.kind`.
 *    - When `call.user` is set, asserts `distinct_id` or `user_id` equals `call.user`.
 * 3. Unmarked `identify` or `alias` call: requires `call.user` and matches an unclaimed row of
 *    that `event_kind` whose `distinct_id` or `user_id` equals `call.user` (1-to-1).
 * 4. Unmarked vendor/event call: when `call.discarded` is true, asserts 0 rows match; otherwise
 *    requires at least `name` or `user` and matches an unclaimed row by `event_kind`, `event_name`
 *    (when specified), and `user` (when specified) (1-to-1).
 * 5. `call.edge === true`: at least 1 `identity_edges` row has `to_id === call.user`.
 * 6. Rows claimed by no call are allowed and returned in `unclaimedRows`.
 */
export function checkLayer2CallFacts(input: Layer2Input): Layer2Result {
  const failures: FailureItem[] = [];
  const collapsed = collapseByEventId(input.events);
  const claimedIndices = new Set<number>();
  const seenMarkers = new Set<string>();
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

  if (input.calls.length === 0) {
    push("call_fact", "call_fact:empty_calls", "calls.json must declare at least one call");
    return { failures, matchedCalls: 0, unclaimedRows: collapsed.length };
  }

  for (let callIdx = 0; callIdx < input.calls.length; callIdx++) {
    const call = input.calls[callIdx] as Call;
    if (LIFECYCLE_ONLY_KINDS.has(call.kind)) continue;

    const label = call.marker ?? `${call.kind}:${call.name ?? call.user ?? `#${callIdx + 1}`}`;
    const expectedName = call.expectedEventName ?? call.name;
    const isCanonicalKind = CANONICAL_EVENT_KINDS.has(call.kind);

    if (call.marker !== undefined) {
      if (seenMarkers.has(call.marker)) {
        push(
          "call_fact",
          "call_fact:duplicate_call_marker",
          `Duplicate marker "${call.marker}" declared in calls.json`,
        );
        continue;
      }
      seenMarkers.add(call.marker);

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

        // Custom steps (§6.3) are matched by marker alone; canonical steps verify event_kind/name.
        if (isCanonicalKind) {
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
        }
        const userOk =
          call.users !== undefined
            ? rowMatchesUserList(row, call.users)
            : call.user === undefined || rowMatchesUser(row, call.user);
        if (!userOk) {
          callOk = false;
          push(
            "call_fact",
            "call_fact:user_mismatch",
            `Call "${label}": expected ${call.users ? `distinct_id and user_id each unset or one of "${call.users.join('", "')}"` : `distinct_id or user_id="${call.user}"`}, got distinct_id="${String(row.distinct_id)}", user_id="${String(row.user_id)}"`,
          );
        }
        if (callOk) matchedCalls++;
      }
    } else if (call.kind === "identify" || call.kind === "alias") {
      if (!call.user) {
        push(
          "call_fact",
          "call_fact:missing_user_on_identity_call",
          `Unmarked ${call.kind} call "${label}" must specify "user"`,
        );
        continue;
      }
      const matchIdx = collapsed.findIndex(
        (row, i) =>
          !claimedIndices.has(i) &&
          row.event_kind === call.kind &&
          rowMatchesUser(row, call.user as string),
      );
      if (call.discarded) {
        if (matchIdx !== -1) {
          push(
            "call_fact",
            "call_fact:unexpected_discarded_row",
            `Discarded ${call.kind} call "${label}" unexpectedly produced a row`,
          );
        } else {
          matchedCalls++;
        }
      } else if (matchIdx === -1) {
        push(
          "call_fact",
          "call_fact:missing_identity_call",
          `No unclaimed ${call.kind} row found for call "${label}" (user="${call.user}")`,
        );
      } else {
        claimedIndices.add(matchIdx);
        matchedCalls++;
      }
    } else {
      // Unmarked non-lifecycle call (e.g. vendor webhook delivery or unmarked group/page/track).
      if (!isCanonicalKind) {
        push(
          "call_fact",
          "call_fact:unmarked_custom_step",
          `Custom step "${call.kind}" must carry a marker (§6.3)`,
        );
        continue;
      }
      if (call.kind === "track" && expectedName === undefined && call.user === undefined) {
        push(
          "call_fact",
          "call_fact:underspecified_call",
          `Unmarked track call "${label}" must specify "name" or "user"`,
        );
        continue;
      }
      const matchIdx = collapsed.findIndex((row, i) => {
        if (claimedIndices.has(i)) return false;
        if (row.event_kind !== call.kind) return false;
        if (expectedName !== undefined && row.event_name !== expectedName) return false;
        if (call.user !== undefined && !rowMatchesUser(row, call.user)) return false;
        return true;
      });
      if (call.discarded) {
        if (matchIdx !== -1) {
          push(
            "call_fact",
            "call_fact:unexpected_discarded_row",
            `Discarded call "${label}" unexpectedly produced a row`,
          );
        } else {
          matchedCalls++;
        }
      } else if (matchIdx === -1) {
        push(
          "call_fact",
          "call_fact:missing_unmarked_call",
          `No unclaimed row found matching call "${label}" (kind="${call.kind}", name="${expectedName ?? "*"}", user="${call.user ?? "*"}")`,
        );
      } else {
        claimedIndices.add(matchIdx);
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
