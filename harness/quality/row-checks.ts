/**
 * Checks on the stored rows that need no SQL engine, so they run in every-commit CI:
 * is every call stored, on the right person, at the right time, with the right labels.
 */
import type {
  Action,
  CheckResult,
  DeliveryBatch,
  QualityRenderer,
  Scenario,
  StoredEdge,
  StoredEvent,
} from "./types.ts";

const MAX_TIME_ERROR_MS = 5000;
const MAX_PAST_SKEW_MS = 30 * 86_400_000;
const MAX_FUTURE_SKEW_MS = 5 * 60_000;

/**
 * Expected `occurred_at` for an action given the protocol's clock-correction capability.
 * Protocols with `sent_at` (Segment, PostHog) recover `action.at`; protocols without `sent_at`
 * (Mixpanel) use the client clock subject to the Row 2 `[sendAt - 30d, sendAt + 5m]` reset rule.
 */
export function expectedActionOccurredAt(
  action: Action,
  firstSendAt: number | undefined,
  clockCorrection: boolean,
): number {
  if (clockCorrection || action.device.clockSkewMs === 0) return action.at;
  const reported = action.at + action.device.clockSkewMs;
  if (firstSendAt !== undefined) {
    if (reported > firstSendAt + MAX_FUTURE_SKEW_MS || reported < firstSendAt - MAX_PAST_SKEW_MS) {
      return firstSendAt;
    }
  }
  return reported;
}

/** First non-retry `sendAt` for each action mid from delivered batches. */
export function firstSendAtByMid(batches: readonly DeliveryBatch[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const batch of batches) {
    if (batch.retry) continue;
    for (const action of batch.actions) {
      if (!map.has(action.mid)) map.set(action.mid, batch.sendAt);
    }
  }
  return map;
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
  const clockCorrection = renderer.traits.clockCorrection !== false;
  const separateEndpoints = renderer.traits.separateProfileAndGroupEndpoints === true;
  const sendAtByMid = input.batches ? firstSendAtByMid(input.batches) : new Map<string, number>();
  const results: CheckResult[] = [];
  const check = (id: string, title: string, got: unknown, want: unknown, note?: string) =>
    results.push({
      id,
      title,
      ok: JSON.stringify(got) === JSON.stringify(want),
      got,
      want,
      note,
    });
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
  check(
    "r04",
    "distinct event IDs stored vs calls made",
    new Set(events.map((r) => r.event_id)).size,
    expectedDistinctEventCount(scenario, separateEndpoints),
  );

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

  // Time: the corrected time against the true time (or Row 2 client-clock expectation when the
  // protocol has no `sent_at`), for every kind of sender.
  const late: Record<string, number> = {};
  let wrongDay = 0;
  for (const action of scenario.actions) {
    const row = stored.get(action.mid);
    if (!row) continue;
    const occurred = Date.parse(row.occurred_at);
    const expectedAt = expectedActionOccurredAt(
      action,
      sendAtByMid.get(action.mid),
      clockCorrection,
    );
    if (Math.abs(occurred - expectedAt) > MAX_TIME_ERROR_MS) {
      const group =
        action.device.clockSkewMs !== 0
          ? "device clock wrong"
          : action.offline
            ? "sent hours later"
            : action.device.type === "server"
              ? "backend"
              : "ordinary";
      late[`${group} (${row.time_basis})`] = (late[`${group} (${row.time_basis})`] ?? 0) + 1;
    }
    if (Math.floor(occurred / 86_400_000) !== Math.floor(expectedAt / 86_400_000)) wrongDay++;
  }
  check("r09", "events whose occurred_at is more than 5 s from the true time", late, {});
  check("r10", "events stored on the wrong UTC day", wrongDay, 0);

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
