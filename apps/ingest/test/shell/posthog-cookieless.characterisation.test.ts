// CHARACTERISATION TEST (#252). It pins what Hapsu stores for posthog-js `cookieless_mode`
// traffic, recorded from posthog-js 1.458.9 by harness/recorders/web/record-cookieless.mjs. The
// fixed sentinel `$posthog_cookieless` is stored with distinct_id_kind = 'shared' and user_id /
// anonymous_id NULL; no identity edge has it on either side; a `$identify` row whose
// `$anon_distinct_id` is the sentinel has `anonymous_id` NULL (rows marked FIXED). Rows stored
// before this change keep the sentinel under 'anonymous'; see the query-time rule in spec 6.3.
import { SELF } from "cloudflare:test";
import type { Format2FixtureFile } from "@hapsu/harness/core";
import { type EventsRow, eventsRowSchema } from "@hapsu/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureLogs, fakeStreams, ORIGIN, SEOUL_CF } from "./helpers.ts";

const DIR = "../../../../fixtures/posthog/web/1.458.9/recorded-cookieless";
const SENTINEL = "$posthog_cookieless";
const USER = "synthetic-web-user";
/** A fresh posthog-js UUIDv7 device id (the same id within one scenario row's `uuid` slot). */
const UUID = "<uuid>";

interface Meta {
  readonly cookieless_mode: "always" | "on_reject";
  readonly steps: Readonly<Record<string, string>>;
}
const metas = import.meta.glob<Meta>(
  "../../../../fixtures/posthog/web/1.458.9/recorded-cookieless/*.meta.json",
  { eager: true, import: "default" },
);
const requests = import.meta.glob<Format2FixtureFile>(
  [
    "../../../../fixtures/posthog/web/1.458.9/recorded-cookieless/*.json",
    "!../../../../fixtures/posthog/web/1.458.9/recorded-cookieless/*.meta.json",
    "!../../../../fixtures/posthog/web/1.458.9/recorded-cookieless/*.rows.json",
  ],
  { eager: true, import: "default" },
);

function scenario(id: string): { meta: Meta; files: Format2FixtureFile[] } {
  const meta = metas[`${DIR}/${id}.meta.json`];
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

interface Stored {
  readonly step: string;
  readonly event_name: string;
  readonly distinct_id: string;
  readonly distinct_id_kind: string;
  readonly anonymous_id: string | null;
  readonly user_id: string | null;
  readonly session_id: "set" | null;
  readonly cookieless_flag: boolean | null;
  readonly edge: string | null;
}

/** Replays every recorded request of a scenario in order and returns one entry per stored row. */
async function stored(id: string): Promise<Stored[]> {
  const { meta, files } = scenario(id);
  const streams = fakeStreams();
  captureLogs();
  const out: Stored[] = [];
  for (const f of files) {
    const beforeRows = streams.eventRows.length;
    const beforeEdges = streams.edgeRows.length;
    const response = await replay(f);
    expect(response.status, `${id}-${f.seq} ${f.request.path}`).toBe(200);
    const rows = streams.eventRows.slice(beforeRows).map((r) => eventsRowSchema.parse(r));
    const edges = streams.edgeRows.slice(beforeEdges) as Array<Record<string, string>>;
    expect(edges.length).toBeLessThanOrEqual(rows.length);
    for (const row of rows as EventsRow[]) {
      const edge = edges.find((e) => e.event_id === row.event_id);
      const flag = row.properties.$cookieless_mode;
      out.push({
        step: meta.steps[String(f.seq).padStart(2, "0")] ?? "?",
        event_name: row.event_name,
        distinct_id: row.distinct_id,
        distinct_id_kind: row.distinct_id_kind,
        anonymous_id: row.anonymous_id ?? null,
        user_id: row.user_id ?? null,
        session_id: row.session_id ? "set" : null,
        cookieless_flag: typeof flag === "boolean" ? flag : null,
        edge: edge ? `${edge.edge_type}:${edge.from_id}->${edge.to_id}` : null,
      });
    }
  }
  return out;
}

/** Replaces each scenario's fresh device UUIDs with `<uuid>` so the table is stable. */
function normalise(rows: Stored[]): Stored[] {
  const re = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const id = (v: string | null) => (v !== null && re.test(v) ? UUID : v);
  return rows.map((r) => ({
    ...r,
    distinct_id: id(r.distinct_id) as string,
    anonymous_id: id(r.anonymous_id),
    edge: r.edge?.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, UUID) ?? null,
  }));
}

function row(
  step: string,
  event_name: string,
  distinct_id: string,
  distinct_id_kind: string,
  anonymous_id: string | null,
  user_id: string | null,
  session_id: "set" | null,
  cookieless_flag: boolean | null,
  edge: string | null = null,
): Stored {
  return {
    step,
    event_name,
    distinct_id,
    distinct_id_kind,
    anonymous_id,
    user_id,
    session_id,
    cookieless_flag,
    edge,
  };
}

afterEach(() => vi.restoreAllMocks());

describe("CHARACTERISATION #252: posthog-js 1.458.9 cookieless_mode as stored", () => {
  it('cookieless_mode "always": every anonymous event is the one sentinel id', async () => {
    expect(normalise(await stored("cookieless-always"))).toEqual([
      // FIXED (#252): the fixed sentinel is stored as `shared`, never as one anonymous visitor.
      row("pageview", "$pageview", SENTINEL, "shared", null, null, null, true),
      row("track", "Synthetic Cookieless", SENTINEL, "shared", null, null, null, true),
      // FIXED (#252): identify() in cookieless mode sends $anon_distinct_id = sentinel. Hapsu used
      // to store it as anonymous_id and emit an identify edge from it, merging every cookieless
      // visitor into USER; now anonymous_id is NULL and no edge is emitted.
      row("identify", "$identify", USER, "user", null, USER, null, true),
      row("track-after-identify", "Synthetic After Identify", USER, "user", null, USER, null, true),
      row(
        "alias",
        "$create_alias",
        USER,
        "user",
        null,
        USER,
        null,
        true,
        `alias:synthetic-web-alias->${USER}`,
      ),
      // opt_in_capturing() is ignored under "always": the event stays cookieless.
      row("track-after-opt-in", "Synthetic After Opt In", USER, "user", null, USER, null, true),
    ]);
  });

  it('cookieless_mode "on_reject" before consent sends no event at all', async () => {
    const { files } = scenario("cookieless-on-reject-pending");
    expect(files.map((f) => `${f.request.method} ${f.request.path}`)).toEqual([
      "GET /array/phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00/config",
    ]);
    expect(await stored("cookieless-on-reject-pending")).toEqual([]);
  });

  it('cookieless_mode "on_reject" after opt_in_capturing() is ordinary anonymous traffic', async () => {
    expect(normalise(await stored("cookieless-on-reject-opt-in"))).toEqual([
      row("opt-in", "$opt_in", UUID, "anonymous", UUID, null, "set", null),
      row("pageview", "$pageview", UUID, "anonymous", UUID, null, "set", null),
      row("track", "Synthetic Opted In", UUID, "anonymous", UUID, null, "set", null),
      row(
        "identify",
        "$identify",
        USER,
        "user",
        UUID,
        USER,
        "set",
        null,
        `identify:${UUID}->${USER}`,
      ),
      row(
        "track-after-identify",
        "Synthetic After Identify",
        USER,
        "user",
        null,
        USER,
        "set",
        null,
      ),
    ]);
  });

  it('cookieless_mode "on_reject" after opt_out_capturing() sends the sentinel', async () => {
    expect(normalise(await stored("cookieless-on-reject-opt-out"))).toEqual([
      // FIXED (#252): `shared`, as under "always".
      row("pageview", "$pageview", SENTINEL, "shared", null, null, null, true),
      row("track", "Synthetic Opted Out", SENTINEL, "shared", null, null, null, true),
      // FIXED (#252): identify() while opted out still sends $identify from the sentinel (the SDK
      // keeps the sentinel afterwards); Hapsu stores anonymous_id NULL and emits no edge.
      row("identify", "$identify", USER, "user", null, USER, null, true),
      row(
        "track-after-identify",
        "Synthetic After Identify",
        SENTINEL,
        "shared",
        null,
        null,
        null,
        true,
      ),
    ]);
  });

  it('cookieless_mode "on_reject" switching consent mints a new id after each opt-in', async () => {
    expect(normalise(await stored("cookieless-on-reject-switch"))).toEqual([
      row("opt-in", "$opt_in", UUID, "anonymous", UUID, null, "set", null),
      row("pageview-opted-in", "$pageview", UUID, "anonymous", UUID, null, "set", null),
      row("pageview-opted-out", "$pageview", SENTINEL, "shared", null, null, null, true),
      row("opt-in-again", "$opt_in", UUID, "anonymous", UUID, null, "set", null),
      row("pageview-opted-in-again", "$pageview", UUID, "anonymous", UUID, null, "set", null),
    ]);
  });

  it("FIXED (#252): three separate browsers' cookieless events are shared, not one visitor", async () => {
    const all = [
      ...(await stored("cookieless-always")),
      ...(await stored("cookieless-on-reject-opt-out")),
      ...(await stored("cookieless-on-reject-switch")),
    ];
    const cookieless = all.filter((r) => r.cookieless_flag === true && r.distinct_id === SENTINEL);
    expect(cookieless.length).toBe(6); // 2 + 3 + 1 sentinel rows
    // One distinct_id for three browsers, but stored as `shared`, which every person query
    // (person kinds only: user, anonymous, unknown) leaves out.
    expect(new Set(cookieless.map((r) => r.distinct_id)).size).toBe(1);
    expect(new Set(cookieless.map((r) => r.distinct_id_kind))).toEqual(new Set(["shared"]));
    expect(cookieless.every((r) => r.anonymous_id === null && r.user_id === null)).toBe(true);
    expect(cookieless.every((r) => r.session_id === null)).toBe(true);
    // The raw SDK property stays in `properties`.
    expect(cookieless.every((r) => r.cookieless_flag === true)).toBe(true);
  });
});
