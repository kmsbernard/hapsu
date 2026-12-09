/**
 * The product questions. Each has the SQL an analyst or agent would write from
 * docs/guides/sql-guide.md and the answer the simulator knows to be true.
 *
 * The SQL is written for Basin SQL as the guide teaches it (`__ingest_ts` bounds, the
 * `first_edge` merge, typed JSON getters, deduplication by `event_id`); harness/quality/evaluate.py
 * runs it on DuckDB with those functions emulated. Add a question by appending to `QUESTIONS`.
 */
import { expectedActionOccurredAt, expectedDistinctEventCount } from "./row-checks.ts";
import type { Action, ProtocolTraits, Scenario } from "./types.ts";

export type Row = readonly (string | number | null)[];

export interface QuestionContext {
  /** The renderer's name. */
  readonly protocol: string;
  readonly projectId: string;
  readonly scenario: Scenario;
  readonly traits: ProtocolTraits;
  readonly sendAtByMid?: ReadonlyMap<string, number>;
}

export interface Question {
  readonly id: string;
  readonly title: string;
  sql(ctx: QuestionContext): string;
  expected(ctx: QuestionContext): Row[];
  /**
   * The question is known to get a wrong answer today, and why. It is reported as KNOWN_GAP
   * instead of FAIL; once it passes, the run fails until this marker is removed.
   */
  readonly knownGap?: {
    readonly task: string;
    readonly reason: string;
    /** Renderers the gap applies to; all of them when absent. */
    readonly protocols?: readonly string[];
  };
}

const DAY = 86_400_000;
const sqlTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Rule 1: the `__ingest_ts` bounds that go with an `occurred_at` window, and the project. */
function scope(ctx: QuestionContext, alias = "e"): string {
  const { startMs, endMs } = ctx.scenario;
  return [
    `${alias}.__ingest_ts >= TIMESTAMP '${sqlTime(startMs - 5 * 60_000)}'`,
    `${alias}.__ingest_ts < TIMESTAMP '${sqlTime(endMs + 30 * DAY + 10 * 60_000)}'`,
    `${alias}.occurred_at >= TIMESTAMP '${sqlTime(startMs)}'`,
    `${alias}.occurred_at < TIMESTAMP '${sqlTime(endMs)}'`,
    `${alias}.project_id = '${ctx.projectId}'`,
  ].join(" AND ");
}

/** Rule 4, verbatim. */
const FIRST_EDGE = `first_edge AS (
  SELECT project_id, from_id, to_id FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id,
           ROW_NUMBER() OVER (
             PARTITION BY e1.project_id, e1.from_id
             ORDER BY e1.received_at,
                      CASE WHEN e1.to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END,
                      e1.to_id
           ) AS rn
    FROM hapsu.identity_edges e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND NOT EXISTS (
        SELECT 1 FROM hapsu.identity_edges e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
          AND e2.edge_type IN ('identify', 'observed')
      )
  ) ranked
  WHERE rn = 1 AND to_id NOT LIKE 'hapsu:erased:%'
)`;
const PERSON = "COALESCE(fe.to_id, e.distinct_id)";
const MERGED = `hapsu.events e LEFT JOIN first_edge fe ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id`;
/** "Active": a client-side track, page or screen event. */
const ACTIVE = "e.event_kind IN ('track', 'screen', 'page') AND e.platform <> 'server'";
const ONCE =
  "QUALIFY ROW_NUMBER() OVER (PARTITION BY e.project_id, e.event_id ORDER BY e.received_at) = 1";

const isActive = (a: Action) =>
  a.kind !== "identify" && a.kind !== "group" && a.device.type !== "server";
const isMobile = (a: Action) => a.device.type === "ios" || a.device.type === "android";

function countBy<T>(items: Iterable<T>, key: (item: T) => string | null): Row[] {
  const counts = new Map<string | null, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return [...counts].map(([k, n]) => [k, n]);
}

function distinctBy(actions: Iterable<Action>, key: (a: Action) => string | null): Row[] {
  const sets = new Map<string | null, Set<string>>();
  for (const a of actions) {
    const k = key(a);
    sets.set(k, (sets.get(k) ?? new Set()).add(a.personId));
  }
  return [...sets].map(([k, s]) => [k, s.size]);
}

/** Effective `occurred_at` of an action given the protocol's clock-correction support. */
function actionAt(ctx: QuestionContext, action: Action): number {
  return expectedActionOccurredAt(
    action,
    ctx.sendAtByMid?.get(action.mid),
    ctx.traits.clockCorrection !== false,
  );
}

/** Actions whose effective `occurred_at` falls inside `[startMs, endMs)`. */
function inScope(ctx: QuestionContext, actions: readonly Action[]): Action[] {
  const { startMs, endMs } = ctx.scenario;
  return actions.filter((a) => {
    const t = actionAt(ctx, a);
    return t >= startMs && t < endMs;
  });
}

/** When each member joined a company: the first group call of the person. */
function memberships(ctx: QuestionContext): Map<string, { at: number; company: string }> {
  const joined = new Map<string, { at: number; company: string }>();
  for (const a of inScope(ctx, ctx.scenario.actions)) {
    if (a.kind === "group" && a.groupId) {
      const at = actionAt(ctx, a);
      const prev = joined.get(a.personId);
      if (!prev || at < prev.at) {
        joined.set(a.personId, { at, company: a.groupId });
      }
    }
  }
  return joined;
}

/** People by the external site their landing visit came from. */
function visitorsByReferrer(scenario: Scenario): Row[] {
  const landings = scenario.actions.filter((a) => a.kind === "page" && a.page?.path === "/");
  return distinctBy(
    landings.filter((a) => a.page?.referrer),
    (a) => (a.page?.referrer ?? "").split("/")[2] ?? null,
  );
}

/** Up to ten accounts that used at least two devices, for the timeline question. */
function multiDeviceAccounts(scenario: Scenario): string[] {
  const devices = new Map<string, Set<string>>();
  for (const a of scenario.actions) {
    if (!a.anonymousId) continue;
    devices.set(a.personId, (devices.get(a.personId) ?? new Set()).add(a.anonymousId));
  }
  return scenario.persons
    .filter((p) => p.userId !== null && (devices.get(p.id)?.size ?? 0) >= 2)
    .slice(0, 10)
    .map((p) => p.userId as string);
}

export const QUESTIONS: readonly Question[] = [
  {
    id: "q01",
    title: "How many events were collected (each once)?",
    sql: (ctx) => `SELECT approx_distinct(e.event_id) FROM hapsu.events e WHERE ${scope(ctx)}`,
    expected: (ctx) => {
      const separate = ctx.traits.separateProfileAndGroupEndpoints === true;
      if (ctx.traits.clockCorrection !== false && !separate) {
        return [[ctx.scenario.actions.length]];
      }
      const kept = inScope(ctx, ctx.scenario.actions);
      return [[expectedDistinctEventCount({ ...ctx.scenario, actions: kept }, separate)]];
    },
  },
  {
    id: "q02",
    title: "How many people were active in the period?",
    sql: (ctx) =>
      `WITH ${FIRST_EDGE} SELECT approx_distinct(${PERSON}) FROM ${MERGED} WHERE ${scope(ctx)} AND ${ACTIVE}`,
    expected: (ctx) => [
      [
        new Set(
          inScope(ctx, ctx.scenario.actions)
            .filter(isActive)
            .map((a) => a.personId),
        ).size,
      ],
    ],
  },
  {
    id: "q03",
    title: "Daily active people",
    sql: (ctx) => `WITH ${FIRST_EDGE}
SELECT CAST(DATE_TRUNC('day', e.occurred_at) AS DATE), approx_distinct(${PERSON})
FROM ${MERGED} WHERE ${scope(ctx)} AND ${ACTIVE} GROUP BY 1`,
    expected: (ctx) =>
      distinctBy(inScope(ctx, ctx.scenario.actions).filter(isActive), (a) => day(actionAt(ctx, a))),
  },
  {
    id: "q04",
    title: "Funnel: landing page → Signed Up → Subscription Started (a backend event)",
    sql: (ctx) => `WITH ${FIRST_EDGE},
step1 AS (
  SELECT e.project_id, ${PERSON} AS person_id, MIN(e.occurred_at) AS t1
  FROM ${MERGED} WHERE ${scope(ctx)} AND e.event_kind = 'page' AND e.page_path = '/' GROUP BY 1, 2
),
per_person AS (
  SELECT s.person_id,
         MIN(CASE WHEN x.event_name = 'Signed Up' AND x.occurred_at >= s.t1 THEN x.occurred_at END) AS t2,
         MAX(CASE WHEN x.event_name = 'Subscription Started' THEN x.occurred_at END) AS last3
  FROM step1 s
  LEFT JOIN (
    SELECT e.project_id, ${PERSON} AS person_id, e.event_name, e.occurred_at
    FROM ${MERGED} WHERE ${scope(ctx)} AND e.event_name IN ('Signed Up', 'Subscription Started')
  ) x ON x.project_id = s.project_id AND x.person_id = s.person_id
  GROUP BY 1
)
SELECT COUNT(*), COUNT(t2), SUM(CASE WHEN last3 >= t2 THEN 1 ELSE 0 END) FROM per_person`,
    expected: ({ scenario }) => {
      const landed = new Map<string, number>();
      const signed = new Map<string, number>();
      const paid = new Set<string>();
      for (const a of scenario.actions) {
        if (a.kind === "page" && a.page?.path === "/" && !landed.has(a.personId)) {
          landed.set(a.personId, a.at);
        }
      }
      for (const a of scenario.actions) {
        const t1 = landed.get(a.personId);
        if (a.name === "Signed Up" && t1 !== undefined && a.at >= t1 && !signed.has(a.personId)) {
          signed.set(a.personId, a.at);
        }
      }
      for (const a of scenario.actions) {
        const t2 = signed.get(a.personId);
        if (a.name === "Subscription Started" && t2 !== undefined && a.at >= t2)
          paid.add(a.personId);
      }
      return [[landed.size, signed.size, paid.size]];
    },
  },
  {
    id: "q05",
    title: "People who signed up, by the utm_source of their first page view",
    sql: (ctx) => `WITH ${FIRST_EDGE},
touch AS (
  SELECT ${PERSON} AS person_id, json_get_str(e.context, 'campaign', 'source') AS source,
         ROW_NUMBER() OVER (PARTITION BY ${PERSON} ORDER BY e.occurred_at) AS rn
  FROM ${MERGED} WHERE ${scope(ctx)} AND e.event_kind = 'page'
),
signup AS (
  SELECT DISTINCT ${PERSON} AS person_id FROM ${MERGED} WHERE ${scope(ctx)} AND e.event_name = 'Signed Up'
)
SELECT COALESCE(t.source, '(none)'), COUNT(*)
FROM signup s LEFT JOIN touch t ON t.person_id = s.person_id AND t.rn = 1 GROUP BY 1`,
    expected: ({ scenario }) =>
      countBy(
        scenario.persons.filter((p) => p.userId !== null),
        (p) => p.utmSource ?? "(none)",
      ),
  },
  {
    id: "q06",
    title: "Web visitors by external referrer host — the guide's traffic-source recipe as written",
    sql: (ctx) => `WITH ${FIRST_EDGE}
SELECT e.referrer_host, approx_distinct(${PERSON}) FROM ${MERGED}
WHERE ${scope(ctx)} AND e.distinct_id_kind <> 'group' AND e.event_kind = 'page' AND e.platform = 'web'
  AND e.referrer_host IS NOT NULL AND e.referrer_host <> e.page_host GROUP BY 1`,
    expected: ({ scenario }) => visitorsByReferrer(scenario),
  },
  {
    id: "q06b",
    title: "Web visitors by external referrer host — counting merged persons",
    sql: (ctx) => `WITH ${FIRST_EDGE}
SELECT e.referrer_host, approx_distinct(${PERSON}) FROM ${MERGED}
WHERE ${scope(ctx)} AND e.event_kind = 'page' AND e.platform = 'web'
  AND e.referrer_host IS NOT NULL AND e.referrer_host <> e.page_host GROUP BY 1`,
    expected: ({ scenario }) => visitorsByReferrer(scenario),
  },
  {
    id: "q07",
    title: "Signup cohort: size, active the next day, active on day 7",
    sql: (ctx) => `WITH ${FIRST_EDGE},
cohort AS (
  SELECT ${PERSON} AS person_id, DATE_TRUNC('day', MIN(e.occurred_at)) AS cohort_day
  FROM ${MERGED} WHERE ${scope(ctx)} AND e.event_name = 'Signed Up' GROUP BY 1
),
per_person AS (
  SELECT c.person_id,
         MAX(CASE WHEN r.activity_day = c.cohort_day + INTERVAL '1 day' THEN 1 ELSE 0 END) AS d1,
         MAX(CASE WHEN r.activity_day = c.cohort_day + INTERVAL '7 days' THEN 1 ELSE 0 END) AS d7
  FROM cohort c
  LEFT JOIN (
    SELECT ${PERSON} AS person_id, DATE_TRUNC('day', e.occurred_at) AS activity_day
    FROM ${MERGED} WHERE ${scope(ctx)} AND ${ACTIVE}
  ) r ON r.person_id = c.person_id
  GROUP BY 1
)
SELECT COUNT(*), SUM(d1), SUM(d7) FROM per_person`,
    expected: (ctx) => {
      const kept = inScope(ctx, ctx.scenario.actions);
      const activeDays = new Map<string, Set<string>>();
      for (const a of kept.filter(isActive)) {
        activeDays.set(
          a.personId,
          (activeDays.get(a.personId) ?? new Set()).add(day(actionAt(ctx, a))),
        );
      }
      let size = 0;
      let d1 = 0;
      let d7 = 0;
      for (const a of kept) {
        if (a.name !== "Signed Up") continue;
        const signupDay = Math.floor(actionAt(ctx, a) / DAY) * DAY;
        size++;
        if (activeDays.get(a.personId)?.has(day(signupDay + DAY))) d1++;
        if (activeDays.get(a.personId)?.has(day(signupDay + 7 * DAY))) d7++;
      }
      return [[size, d1, d7]];
    },
  },
  {
    id: "q08",
    title: "Subscription Started: how many, and total revenue",
    sql: (ctx) => `WITH purchases AS (
  SELECT e.project_id, e.event_id, e.properties FROM hapsu.events e
  WHERE ${scope(ctx)} AND e.event_name = 'Subscription Started' ${ONCE}
)
SELECT COUNT(*), SUM(json_get_float(properties, 'revenue')) FROM purchases`,
    expected: ({ scenario }) => {
      const sales = scenario.actions.filter((a) => a.name === "Subscription Started");
      return [[sales.length, sales.reduce((sum, a) => sum + (a.props.revenue as number), 0)]];
    },
  },
  {
    id: "q09",
    title: "Revenue by the buyer's country (the purchase is a backend event without one)",
    sql: (ctx) => `WITH ${FIRST_EDGE},
purchases AS (
  SELECT ${PERSON} AS person_id, e.event_id, json_get_float(e.properties, 'revenue') AS revenue
  FROM ${MERGED} WHERE ${scope(ctx)} AND e.event_name = 'Subscription Started' ${ONCE}
),
home AS (
  SELECT ${PERSON} AS person_id, e.country_code,
         ROW_NUMBER() OVER (PARTITION BY ${PERSON} ORDER BY e.occurred_at) AS rn
  FROM ${MERGED} WHERE ${scope(ctx)} AND e.country_code IS NOT NULL
)
SELECT h.country_code, SUM(p.revenue)
FROM purchases p LEFT JOIN home h ON h.person_id = p.person_id AND h.rn = 1 GROUP BY 1`,
    expected: ({ scenario }) => {
      const country = new Map(scenario.persons.map((p) => [p.id, p.country]));
      const sums = new Map<string, number>();
      for (const a of scenario.actions) {
        if (a.name !== "Subscription Started") continue;
        const c = country.get(a.personId) as string;
        sums.set(c, (sums.get(c) ?? 0) + (a.props.revenue as number));
      }
      return [...sums];
    },
  },
  {
    id: "q10",
    title: 'Users on the pro plan now — the guide\'s "Latest user traits" recipe as written',
    sql: (ctx) => `WITH ${FIRST_EDGE}
SELECT COUNT(*) FROM (
  SELECT ${PERSON} AS person_id, json_get_str(e.traits, 'plan') AS plan FROM ${MERGED}
  WHERE ${scope(ctx)} AND e.distinct_id_kind <> 'group' AND e.event_kind <> 'group'
    AND json_get_str(e.traits, 'plan') IS NOT NULL
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY e.project_id, ${PERSON} ORDER BY e.occurred_at DESC, e.received_at DESC
  ) = 1
) latest WHERE plan = 'pro'`,
    expected: ({ scenario }) => [[scenario.persons.filter((p) => p.plan === "pro").length]],
  },
  {
    id: "q11",
    title: "Users on the pro plan now — latest row in which `plan` is set",
    sql: (ctx) => `SELECT COUNT(*) FROM (
  SELECT e.distinct_id, json_get_str(e.traits, 'plan') AS plan FROM hapsu.events e
  WHERE ${scope(ctx)} AND e.event_kind <> 'group' AND json_get_str(e.traits, 'plan') IS NOT NULL
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY e.project_id, e.distinct_id ORDER BY e.occurred_at DESC, e.received_at DESC
  ) = 1
) latest WHERE plan = 'pro'`,
    expected: ({ scenario }) => [[scenario.persons.filter((p) => p.plan === "pro").length]],
  },
  {
    id: "q12",
    title: "Note Created per company, counting a member's notes from the day they joined",
    sql: (ctx) =>
      ctx.traits.separateProfileAndGroupEndpoints
        ? `WITH ${FIRST_EDGE},
member AS (
  SELECT ${PERSON} AS person_id,
         regexp_extract(e.traits, '"company":\\["([^"]+)"\\]', 1) AS company,
         e.occurred_at AS since,
         ROW_NUMBER() OVER (PARTITION BY ${PERSON} ORDER BY e.occurred_at) AS rn
  FROM ${MERGED}
  WHERE ${scope(ctx)} AND e.event_kind = 'identify'
    AND regexp_extract(e.traits, '"company":\\["([^"]+)"\\]', 1) <> ''
),
notes AS (
  SELECT ${PERSON} AS person_id, e.event_id, MIN(e.occurred_at) AS occurred_at
  FROM ${MERGED} WHERE ${scope(ctx)} AND e.event_name = 'Note Created' GROUP BY 1, 2
)
SELECT COALESCE(m.company, '(none)'), COUNT(*)
FROM notes n LEFT JOIN member m ON m.person_id = n.person_id AND m.rn = 1 AND n.occurred_at >= m.since
GROUP BY 1`
        : `WITH ${FIRST_EDGE},
member AS (
  SELECT ${PERSON} AS person_id, json_get_str(e.context, 'groupId') AS company, e.occurred_at AS since,
         ROW_NUMBER() OVER (PARTITION BY ${PERSON} ORDER BY e.occurred_at) AS rn
  FROM ${MERGED} WHERE ${scope(ctx)} AND e.event_kind = 'group'
),
notes AS (
  SELECT ${PERSON} AS person_id, e.event_id, MIN(e.occurred_at) AS occurred_at
  FROM ${MERGED} WHERE ${scope(ctx)} AND e.event_name = 'Note Created' GROUP BY 1, 2
)
SELECT COALESCE(m.company, '(none)'), COUNT(*)
FROM notes n LEFT JOIN member m ON m.person_id = n.person_id AND m.rn = 1 AND n.occurred_at >= m.since
GROUP BY 1`,
    expected: (ctx) => {
      const joined = memberships(ctx);
      return countBy(
        inScope(ctx, ctx.scenario.actions).filter((a) => a.name === "Note Created"),
        (a) => {
          const m = joined.get(a.personId);
          return m && actionAt(ctx, a) >= m.at ? m.company : "(none)";
        },
      );
    },
  },
  {
    id: "q13",
    title: "How many client sessions took place?",
    sql: (ctx) =>
      ctx.traits.sessionId
        ? `SELECT approx_distinct(e.session_id) FROM hapsu.events e WHERE ${scope(ctx)} AND e.platform <> 'server'`
        : // The guide's fallback for a protocol that sends no session ID.
          `WITH marked AS (
  SELECT device_id,
         CASE WHEN LAG(occurred_at) OVER (PARTITION BY device_id ORDER BY occurred_at, event_id) IS NULL
                OR occurred_at - LAG(occurred_at) OVER (PARTITION BY device_id ORDER BY occurred_at, event_id) > INTERVAL '30 minutes'
              THEN 1 ELSE 0 END AS is_start
  FROM (
    SELECT COALESCE(e.anonymous_id, e.distinct_id) AS device_id, e.event_id, e.occurred_at, e.session_id, e.platform
    FROM hapsu.events e WHERE ${scope(ctx)} ${ONCE}
  ) deduped
  WHERE session_id IS NULL AND platform NOT IN ('server', 'unknown')
)
SELECT SUM(is_start) FROM marked`,
    expected: (ctx) => {
      if (ctx.traits.clockCorrection !== false) {
        return [
          [new Set(ctx.scenario.actions.map((a) => a.sessionId).filter((s) => s !== null)).size],
        ];
      }
      // Without `sent_at`, compute 30-minute session boundaries over effective client timestamps.
      const byDevice = new Map<string, number[]>();
      for (const a of inScope(ctx, ctx.scenario.actions)) {
        if (a.device.type === "server" || a.kind === "group") continue;
        const dev = a.anonymousId ?? a.userId ?? a.device.key;
        const list = byDevice.get(dev);
        const t = actionAt(ctx, a);
        if (list) list.push(t);
        else byDevice.set(dev, [t]);
      }
      let sessions = 0;
      for (const times of byDevice.values()) {
        times.sort((a, b) => a - b);
        for (let i = 0; i < times.length; i++) {
          if (i === 0 || (times[i] as number) - (times[i - 1] as number) > 30 * 60_000) {
            sessions++;
          }
        }
      }
      return [[sessions]];
    },
  },
  {
    id: "q14",
    title: "Events by platform",
    sql: (ctx) =>
      `SELECT e.platform, approx_distinct(e.event_id) FROM hapsu.events e WHERE ${scope(ctx)} GROUP BY 1`,
    expected: (ctx) => {
      const kept = inScope(ctx, ctx.scenario.actions);
      if (!ctx.traits.separateProfileAndGroupEndpoints) {
        return countBy(kept, (a) => a.device.type);
      }
      const counts = new Map<string, number>();
      const add = (p: string) => counts.set(p, (counts.get(p) ?? 0) + 1);
      for (const a of kept) {
        if (a.kind === "group") {
          add("unknown");
          if (Object.keys(a.traits).length > 0) add("unknown");
        } else if (a.kind === "identify") {
          if (a.device.type === "server") {
            add("unknown");
          } else {
            add(a.device.type);
            if (Object.keys(a.traits).length > 0) add("unknown");
          }
        } else {
          add(a.device.type);
        }
      }
      return [...counts].map(([k, n]) => [k, n]);
    },
  },
  {
    id: "q15",
    title: "Note Created on mobile, by app version",
    sql: (ctx) => `SELECT e.app_version, approx_distinct(e.event_id) FROM hapsu.events e
WHERE ${scope(ctx)} AND e.event_name = 'Note Created' AND e.platform IN ('ios', 'android') GROUP BY 1`,
    expected: (ctx) =>
      countBy(
        inScope(ctx, ctx.scenario.actions).filter((a) => a.name === "Note Created" && isMobile(a)),
        (a) => a.device.appVersion,
      ),
  },
  {
    id: "q16",
    title: "Page views by path",
    sql: (ctx) => `SELECT e.page_path, approx_distinct(e.event_id) FROM hapsu.events e
WHERE ${scope(ctx)} AND e.event_kind = 'page' AND e.platform = 'web' GROUP BY 1`,
    expected: (ctx) =>
      countBy(
        inScope(ctx, ctx.scenario.actions).filter((a) => a.kind === "page"),
        (a) => a.page?.path ?? null,
      ),
  },
  {
    id: "q17",
    title: "Screen views by screen name",
    sql: (ctx) => `SELECT e.view_name, approx_distinct(e.event_id) FROM hapsu.events e
WHERE ${scope(ctx)} AND e.event_kind = 'screen' GROUP BY 1`,
    expected: (ctx) =>
      countBy(
        inScope(ctx, ctx.scenario.actions).filter((a) => a.kind === "screen"),
        (a) => a.name,
      ),
  },
  {
    id: "q18",
    title: "Active people by country",
    sql: (ctx) => `WITH ${FIRST_EDGE}
SELECT e.country_code, approx_distinct(${PERSON}) FROM ${MERGED} WHERE ${scope(ctx)} AND ${ACTIVE} GROUP BY 1`,
    expected: (ctx) =>
      distinctBy(inScope(ctx, ctx.scenario.actions).filter(isActive), (a) => a.device.country),
  },
  {
    id: "q19",
    title: "Signups by platform",
    sql: (ctx) => `SELECT e.platform, approx_distinct(e.distinct_id) FROM hapsu.events e
WHERE ${scope(ctx)} AND e.event_name = 'Signed Up' GROUP BY 1`,
    expected: (ctx) =>
      countBy(
        inScope(ctx, ctx.scenario.actions).filter((a) => a.name === "Signed Up"),
        (a) => a.device.type,
      ),
  },
  {
    id: "q20",
    title: "Everything a multi-device account did, including before it logged in on each device",
    sql: (ctx) => `WITH ${FIRST_EDGE}
SELECT ${PERSON}, approx_distinct(e.event_id) FROM ${MERGED}
WHERE ${scope(ctx)} AND ${PERSON} IN (${["", ...multiDeviceAccounts(ctx.scenario)]
      .map((id) => `'${id}'`)
      .join(", ")}) GROUP BY 1`,
    expected: (ctx) => {
      const wanted = new Set(multiDeviceAccounts(ctx.scenario));
      const userOf = new Map(ctx.scenario.persons.map((p) => [p.id, p.userId]));
      const counts = new Map<string, number>();
      for (const a of inScope(ctx, ctx.scenario.actions)) {
        const u = userOf.get(a.personId);
        if (!u || !wanted.has(u)) continue;
        // On Mixpanel, client identify with traits emits both `/track` `$identify` and `/engage`
        // `$set` on the person, while `/groups` has synthetic `distinct_id_kind = 'group'`.
        const rowsOnPerson =
          ctx.traits.separateProfileAndGroupEndpoints &&
          a.kind === "identify" &&
          a.device.type !== "server" &&
          Object.keys(a.traits).length > 0
            ? 2
            : 1;
        counts.set(u, (counts.get(u) ?? 0) + rowsOnPerson);
      }
      return [...counts].map(([k, n]) => [k, n]);
    },
  },
];

/** Order-independent comparison of result rows; numbers compare with a small tolerance. */
export function sameRows(got: readonly Row[], want: readonly Row[]): boolean {
  if (got.length !== want.length) return false;
  const norm = (rows: readonly Row[]) =>
    rows
      .map((row) => row.map((v) => (typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v)))
      .map((row) => JSON.stringify(row))
      .sort();
  const a = norm(got);
  const b = norm(want);
  return a.every((row, i) => row === b[i]);
}
