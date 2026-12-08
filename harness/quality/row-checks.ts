/**
 * Checks on the stored rows that need no SQL engine, so they run in every-commit CI:
 * is every call stored, on the right person, at the right time, with the right labels.
 */
import type {
  Action,
  CheckResult,
  QualityRenderer,
  Scenario,
  StoredEdge,
  StoredEvent,
} from "./types.ts";

const MAX_TIME_ERROR_MS = 5000;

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
  readonly events: readonly StoredEvent[];
  readonly edges: readonly StoredEdge[];
  /** HTTP status → number of requests. */
  readonly statuses: Readonly<Record<string, number>>;
  /** Reasons the Worker's request log gave for rejected or discarded events → count. */
  readonly refused: Readonly<Record<string, number>>;
}

export function runRowChecks(input: RowCheckInput): CheckResult[] {
  const { scenario, renderer } = input;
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
    scenario.actions.length,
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

  // Time: the corrected time against the true time, for every kind of sender.
  const late: Record<string, number> = {};
  let wrongDay = 0;
  for (const action of scenario.actions) {
    const row = stored.get(action.mid);
    if (!row) continue;
    const occurred = Date.parse(row.occurred_at);
    if (Math.abs(occurred - action.at) > MAX_TIME_ERROR_MS) {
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
    if (Math.floor(occurred / 86_400_000) !== Math.floor(action.at / 86_400_000)) wrongDay++;
  }
  check("r09", "events whose occurred_at is more than 5 s from the true time", late, {});
  check("r10", "events stored on the wrong UTC day", wrongDay, 0);

  // Labels a breakdown relies on.
  const wrong = { kind: 0, name: 0, platform: 0, country: 0, appVersion: 0 };
  for (const action of scenario.actions) {
    const row = stored.get(action.mid);
    if (!row) continue;
    if (row.event_kind !== EXPECTED_KIND[action.kind]) {
      // A backend call that sets person properties has no identify form in every protocol.
      if (!(action.kind === "identify" && action.device.type === "server")) wrong.kind++;
    }
    if (action.kind === "track" && row.event_name !== action.name) wrong.name++;
    if (row.platform !== action.device.type) wrong.platform++;
    if ((row.country_code ?? null) !== action.device.country) wrong.country++;
    const mobile = action.device.type === "ios" || action.device.type === "android";
    if (mobile && row.app_version !== action.device.appVersion) wrong.appVersion++;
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
