import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { posthogAdapter } from "../../../apps/ingest/src/adapters/posthog/index.ts";
import { segmentAdapter } from "../../../apps/ingest/src/adapters/segment/index.ts";
import { DEFAULT_LIMITS } from "../../../apps/ingest/src/pipeline/limits.ts";
import { checkRow } from "../../../apps/ingest/src/pipeline/validate.ts";
import { guardSql } from "../../../apps/mcp/src/sql/guard.ts";
import { actionSchedule, makeConfig, scheduledEvents } from "../lib/config.ts";
import { buildFaultRequest, checkFault } from "../lib/faults.ts";
import { blockPrefix, eventId, idBounds, parseBlockPrefix, parseEventId } from "../lib/ids.ts";
import { Ledger, readLedger } from "../lib/ledger.ts";
import { splitJsonObjects, summarizeTail } from "../lib/metrics.ts";
import { buildRequest, PROFILE_PATHS } from "../lib/payloads.ts";
import { type Criterion, verdict } from "../lib/report.ts";
import { blockCountsSql, idCountsSql, probePollSql } from "../lib/sql.ts";
import { RunState } from "../lib/state.ts";
import { PROFILES, type Profile, type ReqRecord } from "../lib/types.ts";

const RUN = "p2test01";
const config = makeConfig({
  runId: RUN,
  mode: "full",
  startedAt: Date.parse("2026-12-01T00:00:00Z"),
  ingestUrl: "http://ingest.invalid",
  sendfailUrl: null,
  projectId: "proj",
  namespace: "hapsu",
});

test("event IDs sort like their seqs and fit the Worker's client-ID limit", () => {
  const ids = [0, 9, 10, 9_999, 10_000, 1_234_567].map((s) => eventId(RUN, "e", s));
  assert.deepEqual([...ids].sort(), ids);
  for (const id of ids) assert.ok(id.length <= 128);
  assert.deepEqual(parseEventId(eventId(RUN, "x", 42)), { runId: RUN, lane: "x", seq: 42 });
  assert.equal(parseEventId("not-an-id"), null);
  assert.equal(parseBlockPrefix(RUN, "e", blockPrefix(RUN, "e", 12)), 12);
  const [lo, hi] = idBounds(RUN, "e", 100, 200);
  assert.ok(eventId(RUN, "e", 150) >= lo && eventId(RUN, "e", 150) < hi);
  assert.ok(!(eventId(RUN, "e", 200) < hi));
  // The lane upper bound excludes other lanes.
  assert.ok(eventId(RUN, "f", 0) >= idBounds(RUN, "e", 0, 10 ** 10)[1]);
});

test("every statement the harness can issue passes the product SQL guard unchanged", () => {
  const scope = { namespace: "hapsu", projectId: "proj", runId: RUN };
  const w = { loMs: config.startedAt, hiMs: config.startedAt + 3_600_000 };
  const open = { loMs: config.startedAt, hiMs: null };
  const statements = [
    blockCountsSql(scope, "e", w, 0, 500_000),
    idCountsSql(scope, "events", "e", w, 0, 10_000),
    idCountsSql(scope, "events", "e", open, 0, 10_000, { offset: 10_000 }),
    idCountsSql(scope, "events", "e", w, 0, 500_000, { dupsOnly: true }),
    idCountsSql(scope, "identity_edges", "e", w, 0, 500_000),
    idCountsSql(scope, "events", "x", open, 0, 10 ** 10),
    probePollSql(scope, config.startedAt, 3, 9),
  ];
  for (const sql of statements) {
    const g = guardSql(sql);
    assert.ok(g.ok, `${sql}\n${JSON.stringify(g.errors)}`);
    assert.equal(g.sql, sql);
    assert.ok((g.limit ?? 0) <= 10_000);
    assert.match(sql, /__ingest_ts >= TIMESTAMP '\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}'/);
  }
  assert.throws(() => idCountsSql({ ...scope, projectId: "x' OR '1'='1" }, "events", "e", w, 0, 1));
});

test("the schedule integrates to the profile in the brief", () => {
  // 24.5 h at 50/s plus 25 bursts of 30 s at 1,000/s: about 5 million events.
  const total = scheduledEvents(config, config.durationS);
  assert.equal(total, 50 * config.durationS + 950 * 30 * 25);
  assert.ok(total > 4_000_000 && total < 5_500_000);
  const actions = actionSchedule(config);
  const faults = actions.filter((a) => a.action === "fault");
  for (const k of config.faultKinds) {
    assert.ok(faults.filter((f) => f.kind === k).length >= 5, `${k} runs at least five times`);
  }
  assert.ok(actions.filter((a) => a.action === "deploy").length >= 7);
  assert.ok(actions.every((a) => a.atS < config.durationS - 900));
});

function rec(fields: Partial<ReqRecord>): ReqRecord {
  return {
    t: "req",
    id: 7,
    at: config.startedAt,
    kind: "traffic",
    profile: "segment-rn",
    target: "main",
    gzip: false,
    retry: true,
    ...fields,
  };
}

const ctx = { seed: RUN, runId: RUN, writeKey: "test-key" };
const ADAPTERS = { segment: segmentAdapter, posthog: posthogAdapter };

async function throughAdapter(profile: Profile, r: ReqRecord) {
  const built = buildRequest(ctx, r, new Date(config.startedAt + 1000));
  const adapter = ADAPTERS[profile.startsWith("segment") ? "segment" : "posthog"];
  const route = adapter.ingestRoutes.find((x) => x.path === built.path);
  assert.ok(route, `route ${built.path}`);
  assert.equal(built.path, PROFILE_PATHS[profile]);
  const headers = new Headers(built.headers);
  const info = { method: "POST", path: built.path, query: new URLSearchParams(), headers };
  // A plain body names no encoding. Segment routes read that as identity; PostHog routes ask
  // the shell to look at the body ("detect"), which resolves to identity for JSON.
  const plain = profile.startsWith("segment") ? "identity" : "detect";
  assert.equal(route.bodyEncoding(info), r.gzip ? "gzip" : plain);
  const body = r.gzip ? new Uint8Array(gunzipSync(built.body)) : built.body;
  const parsed = route.parse(info, body);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.equal(parsed.writeKey, "test-key");
  return route.normalize(parsed.payload, {
    projectId: "proj",
    receivedAt: new Date(config.startedAt + 2000),
    geo: null,
  });
}

test("request bodies go through the real adapters: IDs kept, identify edges, broken events quarantined", async () => {
  for (const profile of PROFILES) {
    for (const gzip of [false, true]) {
      const r = rec({
        profile,
        gzip,
        e: [1000, 40],
        ident: [0, 7],
        x: [500, 3],
        kind: "schema_violation",
      });
      const result = await throughAdapter(profile, r);
      assert.equal(result.events.length, 40, `${profile} good events`);
      assert.deepEqual(
        result.events.map((e) => e.event_id).sort(),
        Array.from({ length: 40 }, (_, i) => eventId(RUN, "e", 1000 + i)),
      );
      assert.equal(result.rejected.length, 3, `${profile} broken events`);
      assert.deepEqual(result.identityEdges.map((e) => e.event_id).sort(), [
        eventId(RUN, "e", 1000),
        eventId(RUN, "e", 1007),
      ]);
      for (const e of result.identityEdges) assert.equal(e.edge_type, "identify");
      // Every row passes the stream schema the send layer checks.
      for (const row of result.events) assert.ok(checkRow("events", row, DEFAULT_LIMITS).ok);
      for (const row of result.identityEdges)
        assert.ok(checkRow("identity_edges", row, DEFAULT_LIMITS).ok);
    }
  }
});

test("a retry rebuilds the same events; only the send time changes", () => {
  const r = rec({ profile: "posthog-rn", e: [0, 10] });
  const a = JSON.parse(Buffer.from(buildRequest(ctx, r, new Date(1)).body).toString());
  const b = JSON.parse(Buffer.from(buildRequest(ctx, r, new Date(99_000)).body).toString());
  assert.deepEqual(a.batch, b.batch);
  assert.notEqual(a.sent_at, b.sent_at);
});

test("fault bodies have the sizes the Worker limits are meant to stop", () => {
  const bomb = buildFaultRequest(
    ctx,
    rec({ kind: "gzip_bomb", profile: "segment-py", gzip: true, retry: false, x: [0, 3] }),
    new Date(),
    {
      writeKey: "k",
      floodWriteKey: null,
    },
  );
  assert.ok(bomb.body.byteLength < 200_000, `bomb wire bytes ${bomb.body.byteLength}`);
  assert.ok(gunzipSync(bomb.body).byteLength > 50_000_000);
  const plain = buildFaultRequest(
    ctx,
    rec({ kind: "oversize_plain", profile: "segment-py", retry: false, x: [0, 30] }),
    new Date(),
    {
      writeKey: "k",
      floodWriteKey: null,
    },
  );
  assert.ok(plain.body.byteLength > 5_000_000);
  const flood = buildFaultRequest(
    ctx,
    rec({ kind: "byte_rate_limit", profile: "segment-py", gzip: true, retry: false, f: [0, 30] }),
    new Date(),
    {
      writeKey: "k",
      floodWriteKey: "flood",
    },
  );
  const raw = gunzipSync(flood.body);
  assert.ok(raw.byteLength > 900_000 && raw.byteLength < 5_000_000);
  assert.equal(JSON.parse(raw.toString()).writeKey, "flood");
});

test("ledger: fsynced appends, torn last line ignored, state replays decisions", () => {
  const dir = mkdtempSync(join(tmpdir(), "p2-ledger-"));
  const path = join(dir, "ledger.jsonl");
  const l = new Ledger(path);
  l.append({ t: "run", at: 1, config });
  const r = rec({ id: 0, e: [0, 5] });
  l.queue(r);
  l.append({ t: "att", id: 0, n: 1, at: 2 });
  l.append({ t: "res", id: 0, n: 1, at: 3, status: 429, code: "rate_limited", ms: 1 });
  l.close();
  writeFileSync(path, `${readFileSync(path, "utf8")}{"t":"att","id":0,"n":2`, { flag: "w" });
  const read = readLedger(path);
  assert.equal(read.badLines, 1);
  const state = RunState.fromRecords(read.records);
  assert.equal(state.requests.get(0)?.final, null, "429 is retried, not final");
  assert.equal(state.next.e, 5);
  // A new writer starts on a fresh line after the torn one.
  const l2 = new Ledger(path);
  l2.append({ t: "res", id: 0, n: 2, at: 5, status: 200, ms: 1 });
  l2.close();
  const again = RunState.fromRecords(readLedger(path).records);
  assert.equal(again.requests.get(0)?.final, "acked");
  assert.equal(again.requests.get(0)?.ackAt, 5);
});

test("state decisions mirror the SDK retry policy", () => {
  const records = [
    { t: "run" as const, at: 0, config },
    rec({ id: 0, e: [0, 1] }),
    { t: "att" as const, id: 0, n: 1, at: 1 },
    { t: "res" as const, id: 0, n: 1, at: 2, status: 400, ms: 1 },
    rec({ id: 1, e: [1, 1] }),
    { t: "att" as const, id: 1, n: 1, at: 1 },
    { t: "res" as const, id: 1, n: 1, at: 2, status: 503, ms: 1 },
    rec({ id: 2, kind: "unknown_key", retry: false, x: [0, 1] }),
    { t: "att" as const, id: 2, n: 1, at: 1 },
    { t: "res" as const, id: 2, n: 1, at: 2, status: 401, ms: 1 },
  ];
  const s = RunState.fromRecords(records);
  assert.equal(s.requests.get(0)?.final, "rejected");
  assert.equal(s.requests.get(1)?.final, null);
  assert.equal(s.requests.get(2)?.final, "rejected");
  assert.equal(s.unfinished().length, 1);
  // A fault request limited by an earlier flood is resent, then judged on the real answer.
  const bomb = rec({
    id: 3,
    kind: "gzip_bomb",
    retry: false,
    x: [1, 3],
    expect: { statuses: [413], codes: ["body_too_large"] },
  });
  s.apply(bomb);
  s.apply({ t: "att", id: 3, n: 1, at: 1 });
  s.apply({ t: "res", id: 3, n: 1, at: 2, status: 429, code: "rate_limited", ms: 1 });
  assert.equal(s.requests.get(3)?.final, null);
  s.apply({ t: "att", id: 3, n: 2, at: 12_000 });
  s.apply({ t: "res", id: 3, n: 2, at: 12_001, status: 413, code: "body_too_large", ms: 1 });
  assert.equal(s.requests.get(3)?.final, "rejected");
  assert.ok(checkFault("gzip_bomb", 1, [s.requests.get(3) as never]).ok);
});

test("fault checks: expected answers, rate limits must actually limit", () => {
  const mk = (status: number, code?: string) =>
    ({ statuses: [status], codes: [code ?? null] }) as never;
  assert.ok(checkFault("gzip_bomb", 1, [mk(413, "body_too_large")]).ok);
  assert.ok(!checkFault("gzip_bomb", 1, [mk(400, "bad_gzip")]).ok);
  assert.ok(!checkFault("ip_rate_limit", 1, [mk(401, "unknown_write_key")]).ok);
  assert.ok(
    checkFault("ip_rate_limit", 1, [mk(401, "unknown_write_key"), mk(429, "rate_limited")]).ok,
  );
  assert.ok(
    !checkFault("byte_rate_limit", 1, [mk(429, "rate_limited")]).ok,
    "IP limit is not the byte limit",
  );
  assert.equal(checkFault("bad_gzip", 0, []).detail, "not injected");
});

test("tail capture: pretty-printed objects, per-project counters, CPU", () => {
  const item = (status: number, cpu: number, logs: unknown[]) => ({
    eventTimestamp: Date.parse("2026-12-01T01:00:00Z"),
    cpuTime: cpu,
    event: { response: { status } },
    logs: logs.map((m) => ({ message: [m] })),
  });
  const text = [
    JSON.stringify(
      item(200, 2, [
        {
          msg: "ingest.request",
          status: 200,
          outcome: "ok",
          project_id: "proj",
          rejected: { "segment.missing_event_name": 2 },
        },
        {
          msg: "ingest.send",
          outcome: "ok",
          project_id: "proj",
          events: { sent_rows: 10, quarantined: { schema_invalid: 0 } },
          identity_edges: { sent_rows: 1, quarantined: {} },
        },
      ]),
      null,
      2,
    ),
    JSON.stringify(
      item(200, 4, [
        {
          msg: "ingest.request",
          status: 200,
          outcome: "ok",
          project_id: "other",
          rejected: { a: 9 },
        },
      ]),
    ),
    '{"torn": "{',
  ].join("\n");
  const items = splitJsonObjects(text);
  assert.equal(items.length, 2);
  const s = summarizeTail(items, "proj");
  assert.equal(s.rejectedOn200Total, 2);
  assert.equal(s.sentRows.events, 10);
  assert.equal(s.cpuMs?.max, 4);
});

test("verdict precedence follows the brief's decision rule", () => {
  const c = (id: string, status: Criterion["status"], core = true): Criterion => ({
    id,
    name: id,
    status,
    core,
    threshold: "",
    measured: null,
    summary: "",
  });
  assert.equal(verdict([c("C3", "FAIL"), c("C8", "FAIL", false)], "full").code, "NO_GO_POC2");
  assert.equal(
    verdict([c("C3", "PASS"), c("C8", "FAIL", false)], "full").code,
    "FIX_AND_RERUN_POC2",
  );
  assert.equal(verdict([c("C3", "PASS"), c("C7", "NOT_MEASURED")], "full").code, "INCOMPLETE_POC2");
  assert.equal(
    verdict([c("C3", "PASS"), c("C12", "WARN", false)], "full").code,
    "GO_POC2_WITH_WARNINGS",
  );
  assert.equal(verdict([c("C3", "PASS")], "full").code, "GO_POC2");
  assert.equal(verdict([c("C3", "FAIL")], "short").code, "REHEARSAL_ISSUES");
});
