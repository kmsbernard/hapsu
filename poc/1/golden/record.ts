// biome-ignore-all lint/suspicious/noExplicitAny: reads PoC 1's untyped ground-truth files
/**
 * M6 golden recorder: calls every v0 tool through the Worker's ToolRegistry and ToolContext
 * against the PoC 1 stack (100M-row events, hapsu.identity_edges) with a fixed clock, and writes
 * poc/1/golden/tools/<tool>.json. Each case keeps the tool input, every engine call (SQL and
 * the engine's answer, elapsed times zeroed, EXPLAIN plans dropped), the response envelope, and
 * the ground-truth value it corresponds to where poc/1/results has one.
 *
 *   HAPSU_ENV_FILE=/path/to/.env node --experimental-transform-types --no-warnings \
 *     poc/1/golden/record.ts [--only tool,...]   && pnpm format
 *
 * apps/mcp/test/tools/golden.test.ts replays these files without network; it fails when a tool's
 * SQL or output changes, until this script is re-run against the real engine. About 21 GB
 * scanned (~$0.05) per full run; the summary line prints the measured total.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { toolContextFromEnv } from "../../../apps/mcp/src/mcp/context.ts";
import { schemaGuide } from "../../../apps/mcp/src/tools/get-schema.ts";
import { createToolRegistry } from "../../../apps/mcp/src/tools/index.ts";
import type { ToolContext, ToolResponse } from "../../../apps/mcp/src/tools/types.ts";
import { legacyResolveIdentitySql } from "./legacy-resolve-identity.ts";
import {
  basinClient,
  bytesOf,
  GOLDEN,
  PRICE_PER_GB,
  RESULTS,
  type RecordedCall,
  readJson,
  recordingEngine,
} from "./lib.ts";

/** Fixed clock: the end of the PoC 1 window (data covers 2026-05-01 .. 2026-11-01). */
export const GOLDEN_NOW = "2026-11-01T00:00:00.000Z";
const PROJECT = "hapsu-poc";

const gt = readJson<any>(`${RESULTS}/ground_truth.json`);
const lt = readJson<any>(`${RESULTS}/local_truth.json`);
const args = process.argv.slice(2);
const only = args.includes("--only") ? new Set(args[args.indexOf("--only") + 1]?.split(",")) : null;

interface GroundTruth {
  readonly source: string;
  readonly expected: unknown;
  readonly actual: unknown;
  /** exact: must be equal; approx: relative error under 5%. */
  readonly kind: "exact" | "approx";
  readonly match: boolean;
  readonly note?: string;
}

interface Case {
  readonly name: string;
  readonly input: Record<string, unknown>;
  /** ToolContext fields that differ from the deployment default. */
  readonly context?: { readonly maxScanBytes?: number };
  readonly truth?: (res: ToolResponse) => GroundTruth[];
  /** Also run resolve_identity's previous SQL for this id and compare rows. */
  readonly legacy?: boolean;
}

// --- inputs --------------------------------------------------------------------------------

const START = "2026-05-01";
const END = "2026-11-01";
const ingestBounds = (alias: string) =>
  `${alias}__ingest_ts >= TIMESTAMP '${START} 00:00:00' - INTERVAL '5 minutes' AND ${alias}__ingest_ts < TIMESTAMP '${END} 00:00:00' + INTERVAL '30 days' + INTERVAL '10 minutes' AND ${alias}project_id = '${PROJECT}'`;
const occurredBounds = (alias: string) =>
  `${alias}occurred_at >= TIMESTAMP '${START} 00:00:00' AND ${alias}occurred_at < TIMESTAMP '${END} 00:00:00'`;

/** get_schema's funnel example, moved to the PoC 1 window: proves the guide's SQL is exact. */
function guideFunnelSql(): string {
  const funnel = schemaGuide("hapsu").find((g) => g.topic === "funnels")?.sql?.[0];
  if (!funnel) throw new Error("get_schema has no funnels example");
  const out = funnel
    .replaceAll(
      "e.__ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'",
      ingestBounds("e."),
    )
    .replaceAll("e.occurred_at >= now() - INTERVAL '30 days'", occurredBounds("e."));
  if (out.includes("now()")) throw new Error("funnel example changed shape; update guideFunnelSql");
  return out;
}

/** Ground truth counts revenue by ingest window (every generated row), as PoC 1 R2 did. */
const revenueSql = `SELECT COUNT(*) AS purchases, SUM(cents) AS cents
FROM (
  SELECT project_id, event_id, MAX(CAST(ROUND(json_get_float(properties, 'revenue') * 100) AS BIGINT)) AS cents
  FROM hapsu.events
  WHERE __ingest_ts >= TIMESTAMP '${START} 00:00:00' AND __ingest_ts < TIMESTAMP '${END} 00:00:00'
    AND project_id = '${PROJECT}'
    AND event_name = 'order_completed'
  GROUP BY project_id, event_id
) per_event`;

const eventsApproxSql = `SELECT approx_distinct(event_id) AS events
FROM hapsu.events
WHERE __ingest_ts >= TIMESTAMP '${START} 00:00:00' AND __ingest_ts < TIMESTAMP '${END} 00:00:00' AND project_id = '${PROJECT}'`;

const scalarFunnelSql = readJson<any>(`${RESULTS}/measurements.json`).records.find(
  (r: any) => r.id === "F1_raw_ordered_exact",
).sql as string;

const exactMergedPersonsSql = `WITH first_edge AS (
  SELECT project_id, from_id, to_id
  FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id,
           ROW_NUMBER() OVER (PARTITION BY e1.project_id, e1.from_id ORDER BY e1.received_at, e1.to_id) AS rn
    FROM hapsu.identity_edges e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND NOT EXISTS (SELECT 1 FROM hapsu.identity_edges e2 WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id)
  ) ranked
  WHERE rn = 1
)
SELECT COUNT(DISTINCT COALESCE(fe.to_id, e.distinct_id)) AS persons
FROM hapsu.events e
LEFT JOIN first_edge fe ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
WHERE ${ingestBounds("e.")}`;

const numbers = (res: ToolResponse) =>
  res.ok ? (res.rows?.[0] ?? []).map((v) => (v === null ? null : Number(v))) : [];
const relErr = (a: number, e: number) => (a - e) / e;

const heavy = lt.timelines["7d"][0];
const linked3 = lt.timelines["7d"].find((s: any) => s.distinct_ids.length === 3);
const unlinked = lt.timelines["7d"].find((s: any) => s.group === "random_unlinked");
const tie = gt.hard_cases.shared_devices.find((s: any) => s.same_received_at_tie);
const noTie = gt.hard_cases.shared_devices.find((s: any) => !s.same_received_at_tie);
const cycle = gt.hard_cases.cycles[0];
const alias = gt.hard_cases.alias_edges[0];

const data = (res: ToolResponse) =>
  (res.ok ? res.data : {}) as { person_ids?: string[]; distinct_ids?: string[] };
const sorted = (xs: readonly string[] | undefined) => [...(xs ?? [])].sort();

function personTruth(source: string, inputId: string, expectedPerson: string, excluded?: string) {
  return (res: ToolResponse): GroundTruth[] => {
    const d = data(res);
    const persons = d.person_ids ?? [];
    // An ID with no anonymous links resolves to itself with no rows.
    const person = persons.length === 0 ? inputId : persons.join(",");
    const ids = d.distinct_ids ?? [];
    return [
      {
        source,
        kind: "exact",
        expected: { person: expectedPerson, includes: inputId, excludes: excluded ?? null },
        actual: { person, distinct_ids: ids },
        match:
          person === expectedPerson &&
          ids.includes(inputId) &&
          (excluded === undefined || !ids.includes(excluded)),
      },
    ];
  };
}

function idSetTruth(source: string, expected: readonly string[]) {
  return (res: ToolResponse): GroundTruth[] => {
    const actual = sorted(data(res).distinct_ids);
    return [
      {
        source,
        kind: "exact",
        expected: sorted(expected),
        actual,
        match: JSON.stringify(actual) === JSON.stringify(sorted(expected)),
      },
    ];
  };
}

const CASES: Record<string, Case[]> = {
  get_schema: [{ name: "default", input: {} }],
  get_status: [
    {
      name: "default project",
      input: {},
      truth: (res) => {
        const rows = res.ok ? (res.rows ?? []) : [];
        const count = (t: string) => Number(rows.find((r) => r[0] === t)?.[1]);
        return [
          {
            source: "ground_truth.json events.total_rows, identity_edges.total_rows",
            kind: "exact",
            expected: {
              events: gt.events.total_rows,
              identity_edges: gt.identity_edges.total_rows,
            },
            actual: { events: count("events"), identity_edges: count("identity_edges") },
            match:
              count("events") === gt.events.total_rows &&
              count("identity_edges") === gt.identity_edges.total_rows,
          },
        ];
      },
    },
    { name: "unknown project (no rows)", input: { project_id: "no-such-project" } },
  ],
  list_events: [
    { name: "last 30 days", input: { days: 30, limit: 20 } },
    { name: "screens, last 7 days", input: { days: 7, event_kind: "screen", limit: 10 } },
  ],
  list_property_keys: [
    {
      name: "product_viewed properties",
      input: { event_name: "product_viewed", sample_size: 200 },
    },
    {
      name: "order_completed context",
      input: { event_name: "order_completed", column: "context", sample_size: 50, days: 3 },
    },
    { name: "unknown event (no rows)", input: { event_name: "no_such_event", days: 1 } },
  ],
  resolve_identity: [
    {
      name: "heavy user by account id",
      input: { id: heavy.input_id },
      legacy: true,
      truth: idSetTruth("local_truth.json timelines.7d[0].distinct_ids", heavy.distinct_ids),
    },
    {
      name: "account with two anonymous ids, by anonymous id",
      input: { id: linked3.distinct_ids[0] },
      legacy: true,
      truth: idSetTruth("local_truth.json timelines.7d (3 linked ids)", linked3.distinct_ids),
    },
    {
      name: "unlinked distinct_id",
      input: { id: unlinked.input_id },
      legacy: true,
      truth: idSetTruth("local_truth.json timelines.7d random_unlinked", unlinked.distinct_ids),
    },
    {
      name: "shared device, same received_at tie",
      input: { id: tie.from_id },
      legacy: true,
      truth: personTruth(
        "ground_truth.json hard_cases.shared_devices (tie)",
        tie.from_id,
        tie.resolved_to_id,
        tie.links.find((l: any) => l.to_id !== tie.resolved_to_id)?.to_id,
      ),
    },
    {
      name: "shared device, first link wins",
      input: { id: noTie.from_id },
      legacy: true,
      truth: personTruth(
        "ground_truth.json hard_cases.shared_devices",
        noTie.from_id,
        noTie.resolved_to_id,
        noTie.links.find((l: any) => l.to_id !== noTie.resolved_to_id)?.to_id,
      ),
    },
    {
      name: "user-to-user cycle, side a",
      input: { id: cycle.a },
      legacy: true,
      truth: personTruth(
        "ground_truth.json hard_cases.cycles[0]",
        cycle.a,
        cycle.a_resolves_to,
        cycle.b,
      ),
    },
    {
      name: "user-to-user cycle, side b",
      input: { id: cycle.b },
      legacy: true,
      truth: personTruth(
        "ground_truth.json hard_cases.cycles[0]",
        cycle.b,
        cycle.b_resolves_to,
        cycle.a,
      ),
    },
    {
      name: "alias decoy",
      input: { id: alias.from_id },
      legacy: true,
      truth: personTruth(
        "ground_truth.json hard_cases.alias_edges[0]",
        alias.from_id,
        alias.resolved_to_id,
        alias.alias_to_id,
      ),
    },
    {
      name: "unknown id",
      input: { id: "no-such-id-0000" },
      legacy: true,
      truth: idSetTruth("not in identity_edges", ["no-such-id-0000"]),
    },
  ],
  run_sql: [
    {
      name: "get_schema funnel example, six months, merged",
      input: { sql: guideFunnelSql() },
      truth: (res) => {
        const [s1, s2, s3] = numbers(res);
        const e = gt.funnel.merged_person;
        return [
          {
            source: "ground_truth.json funnel.merged_person",
            kind: "exact",
            expected: [e.step1, e.step2, e.step3],
            actual: [s1, s2, s3],
            match: s1 === e.step1 && s2 === e.step2 && s3 === e.step3,
          },
        ];
      },
    },
    {
      name: "revenue, one row per event_id",
      input: { sql: revenueSql },
      truth: (res) => {
        const [purchases, cents] = numbers(res);
        const r = gt.revenue;
        return [
          {
            source: "ground_truth.json revenue",
            kind: "exact",
            expected: [r.purchase_distinct_event_ids, r.sum_cents_dedup],
            actual: [purchases, cents],
            match: purchases === r.purchase_distinct_event_ids && cents === r.sum_cents_dedup,
          },
        ];
      },
    },
    {
      name: "approximate event count, tsv",
      input: { sql: eventsApproxSql, format: "tsv" },
      truth: (res) => {
        const tsv = res.ok ? (res.tsv ?? "") : "";
        const actual = Number(tsv.split("\n")[1]);
        const err = relErr(actual, gt.events.distinct_event_ids);
        return [
          {
            source: "ground_truth.json events.distinct_event_ids",
            kind: "approx",
            expected: gt.events.distinct_event_ids,
            actual,
            match: Math.abs(err) < 0.05,
            note: `relative error ${(err * 100).toFixed(3)}%`,
          },
        ];
      },
    },
    {
      name: "exact merged persons: refused by the engine budget (422 / 40015)",
      input: { sql: exactMergedPersonsSql },
    },
    {
      name: "scalar-subquery funnel (PoC 1 F1): refused by the guard",
      input: { sql: scalarFunnelSql },
    },
    {
      name: "missing __ingest_ts: refused by the guard",
      input: {
        sql: "SELECT COUNT(*) FROM hapsu.events WHERE occurred_at >= TIMESTAMP '2026-10-01 00:00:00'",
      },
    },
    {
      name: "six-month revenue under the old 10 GiB ceiling: scan_limit_exceeded",
      input: { sql: revenueSql },
      context: { maxScanBytes: 10 * 1024 ** 3 },
    },
  ],
};

// --- recording -----------------------------------------------------------------------------

const client = basinClient();
const registry = createToolRegistry();
mkdirSync(`${GOLDEN}/tools`, { recursive: true });
let totalBytes = 0;

for (const tool of registry.names()) {
  if (only && !only.has(tool)) continue;
  const cases = CASES[tool];
  if (!cases) throw new Error(`no golden cases for ${tool}`);
  const out = [];
  for (const c of cases) {
    const engine = recordingEngine(client);
    const base = toolContextFromEnv({ HAPSU_NAMESPACE: "hapsu", DEFAULT_PROJECT_ID: PROJECT });
    const ctx: ToolContext = {
      ...base,
      engine,
      now: () => new Date(GOLDEN_NOW),
      ...(c.context?.maxScanBytes !== undefined ? { maxScanBytes: c.context.maxScanBytes } : {}),
    };
    const response = await registry.call(tool, c.input, ctx);
    const truth = c.truth?.(response);
    let legacy: Record<string, unknown> | undefined;
    if (c.legacy) {
      const sql = legacyResolveIdentitySql("hapsu", String(c.input.id), PROJECT);
      const old = await client.query(sql);
      if (!old.ok) throw new Error(`legacy resolve_identity failed: ${old.error.message}`);
      const now = engine.calls.find(
        (x): x is Extract<RecordedCall, { kind: "query" }> => x.kind === "query",
      );
      const same =
        now?.result.ok === true &&
        JSON.stringify(now.result.value.rows) === JSON.stringify(old.value.rows) &&
        JSON.stringify(now.result.value.columns.map((x) => x.name)) ===
          JSON.stringify(old.value.columns.map((x) => x.name));
      const nowBytes = now?.result.ok ? now.result.value.metrics.bytesScanned : null;
      legacy = {
        same_rows: same,
        legacy_bytes_scanned: old.value.metrics.bytesScanned,
        legacy_files_scanned: old.value.metrics.filesScanned,
        bytes_scanned: nowBytes,
      };
      totalBytes += old.value.metrics.bytesScanned ?? 0;
    }
    const bytes = bytesOf(engine.calls);
    totalBytes += bytes;
    out.push({
      name: c.name,
      input: c.input,
      ...(c.context ? { context: c.context } : {}),
      calls: engine.calls,
      response,
      ...(truth ? { ground_truth: truth } : {}),
      ...(legacy ? { legacy_resolve_identity: legacy } : {}),
    });
    const verdict = truth ? (truth.every((t) => t.match) ? "truth=match" : "truth=MISMATCH") : "";
    console.log(
      `${tool} / ${c.name}: ${response.ok ? "ok" : `error ${response.error.code}`} ` +
        `${(bytes / 1e9).toFixed(3)} GB ${verdict}${legacy ? ` legacy_same=${legacy.same_rows}` : ""}`,
    );
  }
  writeFileSync(
    `${GOLDEN}/tools/${tool}.json`,
    `${JSON.stringify(
      {
        tool,
        recorded_against:
          "PoC 1 stack (poc/1/STACK), namespace hapsu, project hapsu-poc, 100M-row events",
        now: GOLDEN_NOW,
        context: { namespace: "hapsu", defaultProjectId: PROJECT },
        cases: out,
      },
      null,
      1,
    )}\n`,
  );
}
console.log(
  `total scanned ${(totalBytes / 1e9).toFixed(2)} GB ($${((totalBytes / 1e9) * PRICE_PER_GB).toFixed(3)})`,
);
