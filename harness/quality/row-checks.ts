/**
 * Checks on the stored rows that need no SQL engine, so they run in every-commit CI:
 * is every call stored, on the right person, at the right time, with the right labels.
 */
import {
  expectedMixpanelWebUntimedDeliveries,
  firstSendAtByMid,
  isMixpanelUntimedPrimaryAction,
  predictedMixpanelActionTime,
} from "./mixpanel-limitation.ts";
import { deliver } from "./scenario.ts";
import type {
  Action,
  CheckOutcome,
  CheckResult,
  DeliveryBatch,
  QualityRenderer,
  Scenario,
  StoredEdge,
  StoredEvent,
} from "./types.ts";

const MAX_TIME_ERROR_MS = 5000;
const RECEIVED_AT_TOLERANCE_MS = 1000;

/**
 * Verifies that every stored `r1:` row on Mixpanel matches the exact multiset of expected
 * untimed Web `/engage` & `/groups` deliveries `(eventKind, distinctId, sendAt)`.
 */
function matchesExpectedWebUntimedDeliveries(
  randomRows: readonly StoredEvent[],
  deliveries: readonly ReturnType<typeof expectedMixpanelWebUntimedDeliveries>[number][],
): boolean {
  if (randomRows.length !== deliveries.length) return false;
  if (new Set(randomRows.map((r) => r.event_id)).size !== deliveries.length) return false;

  const actual: { eventKind: string; distinctId: string; receivedMs: number }[] = [];
  for (const row of randomRows) {
    if (
      row.time_basis !== "received" ||
      row.platform !== "unknown" ||
      row.occurred_at !== row.received_at
    ) {
      return false;
    }
    const receivedMs = Date.parse(row.received_at);
    if (Number.isNaN(receivedMs)) return false;
    actual.push({
      eventKind: row.event_kind,
      distinctId: row.distinct_id,
      receivedMs,
    });
  }

  const byKey = (
    a: { eventKind: string; distinctId: string; t: number },
    b: { eventKind: string; distinctId: string; t: number },
  ) =>
    a.eventKind.localeCompare(b.eventKind) || a.distinctId.localeCompare(b.distinctId) || a.t - b.t;

  const sortedActual = actual
    .map((r) => ({ eventKind: r.eventKind, distinctId: r.distinctId, t: r.receivedMs }))
    .sort(byKey);
  const sortedExpected = deliveries
    .map((d) => ({ eventKind: d.eventKind, distinctId: d.distinctId, t: d.sendAt }))
    .sort(byKey);

  for (let i = 0; i < sortedExpected.length; i++) {
    const got = sortedActual[i];
    const want = sortedExpected[i];
    if (
      !got ||
      !want ||
      got.eventKind !== want.eventKind ||
      got.distinctId !== want.distinctId ||
      Math.abs(got.t - want.t) > RECEIVED_AT_TOLERANCE_MS
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Total distinct wire records a protocol emits across `scenario.actions`.
 * When `separateProfileAndGroupEndpoints` is true (Mixpanel):
 * - client `identify` with non-empty traits emits 1 `/track` `$identify` + 1 `/engage` `$set`;
 * - client `group` with non-empty traits emits 1 `/engage` membership `$set` + 1 `/groups` `$set`.
 */
export function expectedDistinctEventCount(scenario: Scenario, separateEndpoints: boolean): number {
  if (!separateEndpoints) return scenario.actions.length;
  let total = 0;
  for (const action of scenario.actions) {
    total += 1;
    if (
      action.kind === "identify" &&
      action.device.type !== "server" &&
      Object.keys(action.traits).length > 0
    ) {
      total += 1;
    } else if (action.kind === "group" && Object.keys(action.traits).length > 0) {
      total += 1;
    }
  }
  return total;
}

/**
 * The guide's standard identity merge (docs/guides/sql-guide.md Rule 4) in JavaScript: the
 * earliest `identify`/`observed` link per `from_id`, ignoring a `from_id` that is itself the
 * target of a link.
 */
export function firstEdges(edges: readonly StoredEdge[]): Map<string, string> {
  const targets = new Set(edges.map((e) => e.to_id));
  const first = new Map<string, StoredEdge>();
  for (const edge of edges) {
    if (edge.edge_type !== "identify" && edge.edge_type !== "observed") continue;
    if (targets.has(edge.from_id)) continue;
    const current = first.get(edge.from_id);
    if (
      !current ||
      edge.received_at < current.received_at ||
      (edge.received_at === current.received_at && edge.to_id < current.to_id)
    ) {
      first.set(edge.from_id, edge);
    }
  }
  return new Map([...first].map(([from, edge]) => [from, edge.to_id]));
}

/** One row per action: the copy received first, as the guide's deduplication keeps. */
export function rowsByAction(
  rows: readonly StoredEvent[],
  renderer: Pick<QualityRenderer, "midOf">,
): Map<string, StoredEvent> {
  const byMid = new Map<string, StoredEvent>();
  for (const row of rows) {
    const mid = renderer.midOf ? renderer.midOf(row) : row.event_id.slice(-36);
    if (mid === null) continue;
    const current = byMid.get(mid);
    if (!current || row.received_at < current.received_at) byMid.set(mid, row);
  }
  return byMid;
}

const EXPECTED_KIND: Record<Action["kind"], string> = {
  track: "track",
  page: "page",
  screen: "screen",
  identify: "identify",
  group: "group",
};

export interface RowCheckInput {
  readonly scenario: Scenario;
  readonly renderer: QualityRenderer;
  /** Delivered batches for `scenario`; computed deterministically from `renderer.delivery` if omitted. */
  readonly batches?: readonly DeliveryBatch[];
  readonly events: readonly StoredEvent[];
  readonly edges: readonly StoredEdge[];
  /** HTTP status → number of requests. */
  readonly statuses: Readonly<Record<string, number>>;
  /** Reasons the Worker's request log gave for rejected or discarded events → count. */
  readonly refused: Readonly<Record<string, number>>;
}

export function runRowChecks(input: RowCheckInput): CheckResult[] {
  const { scenario, renderer } = input;
  const separateEndpoints = renderer.traits.separateProfileAndGroupEndpoints === true;
  const isMixpanel = renderer.protocol === "mixpanel";
  const batches = isMixpanel ? (input.batches ?? deliver(scenario, renderer.delivery)) : [];
  const sendAtByMid = isMixpanel ? firstSendAtByMid(batches) : new Map<string, number>();
  const results: CheckResult[] = [];
  const check = (
    id: string,
    title: string,
    got: unknown,
    want: unknown,
    knownGapReason?: string,
  ) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    const outcome: CheckOutcome = ok ? "PASS" : knownGapReason ? "KNOWN_GAP" : "FAIL";
    results.push({
      id,
      title,
      ok,
      outcome,
      got,
      want,
      note: ok ? undefined : knownGapReason,
    });
  };
  const events = input.events.filter((row) => row.project_id === renderer.projectId);
  const edges = input.edges.filter((row) => row.project_id === renderer.projectId);
  const stored = rowsByAction(events, renderer);
  const personOf = new Map(scenario.persons.map((p) => [p.id, p]));

  const non200 = Object.fromEntries(Object.entries(input.statuses).filter(([s]) => s !== "200"));
  check("r01", "requests answered with something other than 200", non200, {});
  check("r02", "events the Worker rejected or discarded", input.refused, {});

  const missing = scenario.actions.filter((a) => !stored.has(a.mid));
  const missingBy: Record<string, number> = {};
  for (const a of missing) {
    const key = `${a.device.type}/${a.kind}`;
    missingBy[key] = (missingBy[key] ?? 0) + 1;
  }
  check("r03", "calls with no stored row", missingBy, {});
  const wantDistinct = expectedDistinctEventCount(scenario, separateEndpoints);
  const gotDistinct = new Set(events.map((r) => r.event_id)).size;
  let r04KnownGap: string | undefined;
  if (isMixpanel && gotDistinct !== wantDistinct) {
    const deliveries = expectedMixpanelWebUntimedDeliveries(batches);
    const baseUntimedCount = deliveries.filter((d) => !d.retry).length;
    const retryUntimedCount = deliveries.filter((d) => d.retry).length;
    const deterministicIds = new Set(
      events.filter((r) => !r.event_id.startsWith("r1:")).map((r) => r.event_id),
    );
    const randomRows = events.filter((r) => r.event_id.startsWith("r1:"));
    if (
      retryUntimedCount > 0 &&
      gotDistinct === wantDistinct + retryUntimedCount &&
      deterministicIds.size === wantDistinct - baseUntimedCount &&
      matchesExpectedWebUntimedDeliveries(randomRows, deliveries)
    ) {
      r04KnownGap = `protocol limitation (spec §6.3): Mixpanel Web 2.87.0 /engage and /groups omit $insert_id and $time, so ${retryUntimedCount} delivered retry record(s) stored distinct r1: IDs`;
    }
  }
  check("r04", "distinct event IDs stored vs calls made", gotDistinct, wantDistinct, r04KnownGap);

  // Identity: resolve each row to a person the documented way, compare with who really acted.
  const edgeOf = firstEdges(edges);
  const resolvedToTrue = new Map<string, Set<string>>();
  const trueToResolved = new Map<string, Set<string>>();
  let misattributed = 0;
  for (const action of scenario.actions) {
    const row = stored.get(action.mid);
    if (!row) continue;
    const resolved = edgeOf.get(row.distinct_id) ?? row.distinct_id;
    const a = resolvedToTrue.get(resolved) ?? new Set();
    resolvedToTrue.set(resolved, a.add(action.personId));
    const b = trueToResolved.get(action.personId) ?? new Set();
    trueToResolved.set(action.personId, b.add(resolved));
    const userId = personOf.get(action.personId)?.userId;
    if (userId && resolved !== userId) misattributed++;
  }
  const acting = new Set(scenario.actions.map((a) => a.personId)).size;
  check("r05", "persons after the identity merge vs real persons", resolvedToTrue.size, acting);
  check(
    "r06",
    "real persons split over several merged IDs",
    [...trueToResolved.values()].filter((ids) => ids.size > 1).length,
    0,
  );
  check(
    "r07",
    "merged IDs that mix several real persons",
    [...resolvedToTrue.values()].filter((ids) => ids.size > 1).length,
    0,
  );
  check("r08", "events of an account not attributed to its account ID", misattributed, 0);

  // Time: the stored time against the simulation's independent true time, for every kind of sender.
  const late: Record<string, number> = {};
  let wrongDay = 0;
  let r09Unexpected = 0;
  let r10Unexpected = 0;
  for (const action of scenario.actions) {
    const row = stored.get(action.mid);
    if (!row) continue;
    const occurred = Date.parse(row.occurred_at);
    const exceedsTolerance = Math.abs(occurred - action.at) > MAX_TIME_ERROR_MS;
    const onWrongDay = Math.floor(occurred / 86_400_000) !== Math.floor(action.at / 86_400_000);
    if (!exceedsTolerance && !onWrongDay) continue;

    // A Mixpanel time/day mismatch is attributable to §6.3 ONLY when the action is genuinely
    // subject to one of Mixpanel's two wire limitations AND its stored (occurred_at, time_basis)
    // matches the exact bounded prediction for that action and delivery time.
    const subjectToMixpanelLimitation =
      isMixpanel && (action.device.clockSkewMs !== 0 || isMixpanelUntimedPrimaryAction(action));
    const predicted = subjectToMixpanelLimitation
      ? predictedMixpanelActionTime(action, sendAtByMid.get(action.mid))
      : null;
    const matchesPredictedTime =
      predicted !== null &&
      row.time_basis === predicted.timeBasis &&
      Math.abs(occurred - predicted.occurredAt) <= MAX_TIME_ERROR_MS &&
      (predicted.timeBasis !== "received" || row.occurred_at === row.received_at);

    if (exceedsTolerance) {
      const group =
        action.device.clockSkewMs !== 0
          ? "device clock wrong"
          : action.offline
            ? "sent hours later"
            : action.device.type === "server"
              ? "backend"
              : "ordinary";
      late[`${group} (${row.time_basis})`] = (late[`${group} (${row.time_basis})`] ?? 0) + 1;
      if (!matchesPredictedTime) r09Unexpected++;
    }
    if (onWrongDay) {
      wrongDay++;
      const matchesPredictedDay =
        matchesPredictedTime &&
        predicted !== null &&
        Math.floor(occurred / 86_400_000) === Math.floor(predicted.occurredAt / 86_400_000);
      if (!matchesPredictedDay) r10Unexpected++;
    }
  }
  const lateKeys = Object.keys(late);
  const r09KnownGap =
    isMixpanel && lateKeys.length > 0 && r09Unexpected === 0
      ? "protocol limitation (spec §6.3): Mixpanel has no wire sent_at so skewed client clocks follow Row 2 bounds (and untimed Web /engage uses receive time)"
      : undefined;
  const r10KnownGap =
    isMixpanel && wrongDay > 0 && r10Unexpected === 0
      ? "protocol limitation (spec §6.3): Mixpanel has no wire sent_at so skewed client clocks can land on the predicted wrong UTC day"
      : undefined;
  check(
    "r09",
    "events whose occurred_at is more than 5 s from the true time",
    late,
    {},
    r09KnownGap,
  );
  check("r10", "events stored on the wrong UTC day", wrongDay, 0, r10KnownGap);

  // Labels a breakdown relies on.
  const wrong = { kind: 0, name: 0, platform: 0, country: 0, appVersion: 0 };
  for (const action of scenario.actions) {
    const row = stored.get(action.mid);
    if (!row) continue;
    // On Mixpanel, `/engage` handles server `identify` and client `group` membership updates,
    // which carry no sender marker (`platform = 'unknown'`, `country_code = NULL`, `app_version = NULL`).
    const isMixpanelEngageAction =
      separateEndpoints &&
      (action.kind === "group" || (action.kind === "identify" && action.device.type === "server"));
    const expectedKind = isMixpanelEngageAction ? "identify" : EXPECTED_KIND[action.kind];
    if (row.event_kind !== expectedKind) {
      // A backend call that sets person properties has no identify form in every protocol.
      if (!(action.kind === "identify" && action.device.type === "server")) wrong.kind++;
    }
    if (action.kind === "track" && row.event_name !== action.name) wrong.name++;
    const expectedPlatform = isMixpanelEngageAction ? "unknown" : action.device.type;
    if (row.platform !== expectedPlatform) wrong.platform++;
    const expectedCountry = isMixpanelEngageAction ? null : action.device.country;
    if ((row.country_code ?? null) !== expectedCountry) wrong.country++;
    const mobile = action.device.type === "ios" || action.device.type === "android";
    if (mobile && !isMixpanelEngageAction && row.app_version !== action.device.appVersion) {
      wrong.appVersion++;
    }
  }
  check(
    "r11",
    "rows with a wrong event_kind / event_name / platform / country / app_version",
    wrong,
    {
      kind: 0,
      name: 0,
      platform: 0,
      country: 0,
      appVersion: 0,
    },
  );
  return results;
}
