// CHARACTERISATION TEST (#252, wider reproduction). It pins what Hapsu answers and stores TODAY
// for four browser SDK modes that keep no client state, recorded by
// harness/recorders/web/record-no-storage.mjs:
//   - mixpanel-browser 2.87.0 `consent_mode: 'exempt'` before and after opt-in
//   - mixpanel-browser 2.87.0 `disable_persistence: true`
//   - @segment/analytics-next 1.84.4 `disableClientPersistence: true`
//   - posthog-js 1.458.9 `persistence: 'memory'`
// The exempt rows are the "class C" case of #252: today every exempt event is rejected as
// `mixpanel.missing_distinct_id` while the request still answers 200 `1`, so the SDK treats it as
// delivered and never retries. When #252's Mixpanel part is implemented, those rows change on
// purpose; update this file with that change.
import { SELF } from "cloudflare:test";
import type { Format2FixtureFile } from "@hapsu/harness/core";
import { type EventsRow, eventsRowSchema } from "@hapsu/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureLogs, fakeStreams, ORIGIN, SEOUL_CF } from "./helpers.ts";

interface Meta {
  readonly steps: Readonly<Record<string, string>>;
}
const metas = import.meta.glob<Meta>(
  "../../../../fixtures/*/web/*/recorded-no-storage/*.meta.json",
  {
    eager: true,
    import: "default",
  },
);
const requests = import.meta.glob<Format2FixtureFile>(
  [
    "../../../../fixtures/*/web/*/recorded-no-storage/*.json",
    "!../../../../fixtures/*/web/*/recorded-no-storage/*.meta.json",
    "!../../../../fixtures/*/web/*/recorded-no-storage/*.rows.json",
  ],
  { eager: true, import: "default" },
);

function scenario(id: string): { meta: Meta; files: Format2FixtureFile[] } {
  const metaPath = Object.keys(metas).find((p) => p.endsWith(`/${id}.meta.json`));
  const meta = metaPath ? metas[metaPath] : undefined;
  if (!meta) throw new Error(`missing ${id}.meta.json`);
  const files = Object.values(requests)
    .filter((f) => f.scenario === id)
    .sort((a, b) => a.seq - b.seq);
  return { meta, files };
}

function replay(f: Format2FixtureFile) {
  const { method, path, query, headers, body_base64 } = f.request;
  return SELF.fetch(ORIGIN + path + (query ? `?${query}` : ""), {
    method,
    headers,
    body: body_base64 ? Uint8Array.from(atob(body_base64), (c) => c.charCodeAt(0)) : null,
    cf: SEOUL_CF,
  } as RequestInit);
}

interface Outcome {
  readonly step: string;
  readonly request: string;
  readonly status: number;
  readonly answer: string;
  readonly rejected: Readonly<Record<string, number>>;
  readonly rows: readonly string[];
}

/**
 * Replays every recorded request of a scenario in order. Each stored row is summarised as
 * `event_name|distinct_id|distinct_id_kind|anonymous_id|user_id|session_id` with each fresh
 * random id replaced by `<id1>`, `<id2>`, ... in order of first appearance, so the table shows
 * when an id changes (a new page load) without pinning the random value.
 */
async function replayScenario(id: string): Promise<Outcome[]> {
  const { meta, files } = scenario(id);
  const streams = fakeStreams();
  const logs = captureLogs();
  const ids = new Map<string, string>();
  const anon = (v: string | null | undefined): string => {
    if (v === null || v === undefined) return "null";
    const m = /^(\$device:)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(
      v,
    );
    if (!m?.[2]) return v;
    const uuid = m[2];
    if (!ids.has(uuid)) ids.set(uuid, `<id${ids.size + 1}>`);
    return `${m[1] ?? ""}${ids.get(uuid)}`;
  };
  const out: Outcome[] = [];
  for (const f of files) {
    const beforeRows = streams.eventRows.length;
    const beforeEdges = streams.edgeRows.length;
    const beforeLogs = logs.requestLines().length;
    const response = await replay(f);
    const answer = await response.text();
    const rows = streams.eventRows.slice(beforeRows).map((r) => eventsRowSchema.parse(r));
    expect(streams.edgeRows.length - beforeEdges, `${id}-${f.seq} edges`).toBe(0);
    const line = logs.requestLines().slice(beforeLogs)[0];
    out.push({
      step: meta.steps[String(f.seq).padStart(2, "0")] ?? "?",
      request: `${f.request.method} ${f.request.path}`,
      status: response.status,
      answer,
      rejected: line?.rejected ?? {},
      rows: (rows as EventsRow[]).map((r) =>
        [
          r.event_name,
          anon(r.distinct_id),
          r.distinct_id_kind,
          anon(r.anonymous_id),
          anon(r.user_id),
          r.session_id ? "session" : "no-session",
        ].join("|"),
      ),
    });
  }
  return out;
}

const MISSING = { "mixpanel.missing_distinct_id": 1 };
const rejected = (step: string): Outcome => ({
  step,
  request: "POST /track/",
  status: 200,
  answer: "1",
  rejected: MISSING,
  rows: [],
});
const stored = (step: string, ...rows: string[]): Outcome => ({
  step,
  request: "POST /track/",
  status: 200,
  answer: "1",
  rejected: {},
  rows,
});

afterEach(() => vi.restoreAllMocks());

describe("CHARACTERISATION #252: browser SDK modes without client storage, as handled today", () => {
  it("mixpanel-browser 2.87.0 consent_mode 'exempt': the source sends no id and time on the hour", () => {
    const { files } = scenario("mixpanel-exempt");
    const before = files.slice(0, 9).map((f) => {
      const data = new URLSearchParams(f.request.body_text ?? "").get("data") ?? "";
      const event = JSON.parse(atob(data)) as {
        event: string;
        properties: Record<string, unknown>;
      };
      return event;
    });
    expect(before.map((e) => e.event)).toEqual([
      "$mp_web_page_view",
      "$mp_click",
      "$mp_scroll",
      "$mp_web_page_view",
      "$mp_page_leave",
      "$mp_page_leave",
      "$mp_web_page_view",
      "$mp_page_leave",
      "$mp_web_page_view",
    ]);
    for (const e of before) {
      expect(e.properties.distinct_id).toBeUndefined();
      expect(e.properties.$device_id).toBeUndefined();
      expect(e.properties.$user_id).toBeUndefined();
      expect(e.properties.$mp_exempt).toBe(true);
      expect(Number(e.properties.time) % 3600).toBe(0);
      expect(typeof e.properties.$insert_id).toBe("string");
    }
    // One $insert_id per event: identical hour-rounded events do not share an insert id.
    expect(new Set(before.map((e) => e.properties.$insert_id)).size).toBe(before.length);
  });

  it("mixpanel-browser 2.87.0 consent_mode 'exempt': rejected before opt-in, anonymous after", async () => {
    expect(await replayScenario("mixpanel-exempt")).toEqual([
      // CLASS C (#252): every exempt event is quarantined, but the request answers 200 `1`, so
      // mixpanel-browser counts it as delivered: no retry, no queue, the event is lost.
      rejected("load"),
      rejected("click"),
      rejected("scroll"),
      rejected("spa-navigation"),
      rejected("spa-navigation"),
      rejected("reload"),
      rejected("reload"),
      rejected("reload-again"),
      rejected("reload-again"),
      // After opt_in_tracking(): an ordinary persisted $device: id (the same one after a reload).
      stored("opt-in", "$opt_in|$device:<id1>|anonymous|$device:<id1>|null|no-session"),
      stored(
        "track-after-opt-in",
        "Synthetic Opted In|$device:<id1>|anonymous|$device:<id1>|null|no-session",
      ),
      stored(
        "reload-after-opt-in",
        "$mp_page_leave|$device:<id1>|anonymous|$device:<id1>|null|no-session",
      ),
      stored(
        "reload-after-opt-in",
        "$pageview|$device:<id1>|anonymous|$device:<id1>|null|no-session",
      ),
      stored(
        "reload-after-opt-in",
        "$mp_scroll|$device:<id1>|anonymous|$device:<id1>|null|no-session",
      ),
    ]);
  });

  it("mixpanel-browser 2.87.0 disable_persistence: a new $device: id on every page load", async () => {
    expect(await replayScenario("mixpanel-no-persistence")).toEqual([
      stored("load", "$pageview|$device:<id1>|anonymous|$device:<id1>|null|no-session"),
      stored(
        "track",
        "Synthetic No Persistence|$device:<id1>|anonymous|$device:<id1>|null|no-session",
      ),
      stored("reload", "$pageview|$device:<id2>|anonymous|$device:<id2>|null|no-session"),
      stored(
        "track-after-reload",
        "Synthetic No Persistence|$device:<id2>|anonymous|$device:<id2>|null|no-session",
      ),
    ]);
  });

  it("@segment/analytics-next 1.84.4 disableClientPersistence: a new anonymousId on every load", async () => {
    const outcomes = await replayScenario("segment-no-persistence");
    const withRows = outcomes.filter((o) => o.rows.length > 0);
    expect(withRows.map((o) => [o.status, o.rows])).toEqual([
      [200, ["$pageview|<id1>|anonymous|<id1>|null|no-session"]],
      [200, ["Synthetic No Persistence|<id1>|anonymous|<id1>|null|no-session"]],
      [200, ["$pageview|<id2>|anonymous|<id2>|null|no-session"]],
      [200, ["Synthetic No Persistence|<id2>|anonymous|<id2>|null|no-session"]],
    ]);
    // Nothing in the payload says persistence is off: the context keys are the usual ones.
    for (const f of scenario("segment-no-persistence").files) {
      if (f.request.method !== "POST") continue;
      const body = JSON.parse(f.request.body_text ?? "{}") as {
        anonymousId?: string;
        context?: Record<string, unknown>;
      };
      expect(body.anonymousId).toMatch(/^[0-9a-f-]{36}$/);
      expect(Object.keys(body.context ?? {}).sort()).toEqual([
        "library",
        "locale",
        "page",
        "timezone",
        "userAgent",
        "userAgentData",
      ]);
    }
  });

  it("posthog-js 1.458.9 persistence 'memory': a new distinct_id and session on every load", async () => {
    const outcomes = await replayScenario("posthog-memory");
    const withRows = outcomes.filter((o) => o.rows.length > 0);
    expect(withRows.map((o) => [o.status, o.rows])).toEqual([
      [200, ["$pageview|<id1>|anonymous|<id1>|null|session"]],
      [200, ["Synthetic Memory|<id1>|anonymous|<id1>|null|session"]],
      [200, ["$pageview|<id2>|anonymous|<id2>|null|session"]],
      [200, ["Synthetic Memory|<id2>|anonymous|<id2>|null|session"]],
    ]);
  });
});
