// spec: 6.9.mixpanel
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  checkTimezone,
  type EventClocks,
  type MixpanelProbeOptions,
  parseMixpanelRegion,
  parseMixpanelTimezone,
  probeMixpanel,
  TIMEZONE_PROBE_EVENTS,
} from "../src/import/mixpanel-probe.ts";

// biome-ignore lint/suspicious/noExportsInTest: the row checker reads this literal; no test file imports it
export const COVERED_ROWS = ["6.9.mixpanel#timezone-probe-guard"] as const;

const NOW = new Date("2026-06-15T12:00:00Z");
const SECRET = "fake-secret-0a1b2c3d";
const PAIR = `importer.abc.mp-service-account:${SECRET}`;
const RECEIVED = Date.parse("2026-06-14T10:00:00Z");
const MINUTE = 60_000;

/** An event received `lagMinutes` after its `time`, as if the project timezone were UTC. */
function clocks(lagMinutes: number, stamp: Record<string, unknown> | null = {}): EventClocks {
  return {
    properties: {
      time: RECEIVED - lagMinutes * MINUTE,
      ...(stamp ? { $mp_api_timestamp_ms: RECEIVED, ...stamp } : {}),
    },
  };
}

function line(lagMinutes: number): string {
  return JSON.stringify({
    event: "Opened",
    properties: {
      ...clocks(lagMinutes).properties,
      distinct_id: "person@example.com",
    },
  });
}

async function probe(
  respond: (url: URL, init?: RequestInit) => Response | Promise<Response>,
  overrides: Partial<MixpanelProbeOptions> = {},
) {
  const requests: { url: URL; init?: RequestInit | undefined }[] = [];
  const sleeps: number[] = [];
  const result = await probeMixpanel({
    region: "us",
    projectId: "123",
    serviceAccount: PAIR,
    profiles: false,
    now: NOW,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push({ url, init });
      return respond(url, init);
    },
    ...overrides,
  });
  return { result, requests, sleeps };
}

describe("mixpanel probe", () => {
  describe.each(COVERED_ROWS)("%s", () => {
    it("accepts a median up to 30 minutes from zero and refuses the next minute, on both sides", () => {
      for (const lag of [0, 30, -30]) {
        expect(checkTimezone([clocks(lag)], "UTC")).toEqual({ status: "ok", events: 1 });
      }
      for (const lag of [31, -31]) {
        expect(checkTimezone([clocks(lag)], "UTC")).toMatchObject({
          status: "mismatch",
          offsetMinutes: lag,
        });
      }
    });

    it("decides by the median, so late stragglers and backfills do not refuse an import", () => {
      const mixed = [clocks(0), clocks(1), clocks(2), clocks(600), clocks(90_000)];
      expect(checkTimezone(mixed, "UTC")).toEqual({ status: "ok", events: 5 });
    });

    it("averages the two middle values of an even count", () => {
      const lags = (...minutes: number[]) =>
        checkTimezone(
          minutes.map((m) => clocks(m)),
          "UTC",
        );
      expect(lags(600, 20, 0, 40)).toEqual({ status: "ok", events: 4 });
      expect(lags(600, 20, 0, 42)).toMatchObject({ status: "mismatch", offsetMinutes: 31 });
    });

    it("never prints a refused offset as the 30 minutes that are allowed", () => {
      for (const lag of [30.1, -30.1]) {
        expect(checkTimezone([clocks(lag)], "UTC")).toMatchObject({
          status: "mismatch",
          message: expect.stringContaining("0h 31m"),
        });
      }
    });

    it("handles a half-hour zone", () => {
      expect(checkTimezone([clocks(-330)], "Asia/Kolkata")).toEqual({ status: "ok", events: 1 });
      expect(checkTimezone([clocks(-330)], "UTC")).toMatchObject({
        message: expect.stringContaining("5h 30m after"),
      });
      // Off by the half hour alone is within the limit; off by an hour and a half is not.
      expect(checkTimezone([clocks(-330)], "Asia/Karachi")).toMatchObject({ status: "ok" });
      expect(checkTimezone([clocks(-330)], "Asia/Dubai")).toMatchObject({ offsetMinutes: -90 });
    });

    it("converts each event with the offset of its own day across a DST change", () => {
      const at = (received: string, wallClock: string): EventClocks => ({
        properties: {
          time: Date.parse(`${wallClock}Z`),
          $mp_api_timestamp_ms: Date.parse(received),
        },
      });
      // New York moves from UTC-5 to UTC-4 on 2026-03-08 at 07:00Z.
      const before = at("2026-03-08T06:30:00Z", "2026-03-08T01:30:00");
      const after = at("2026-03-08T07:30:00Z", "2026-03-08T03:30:00");
      for (const events of [[before], [after], [before, after]]) {
        expect(checkTimezone(events, "America/New_York")).toMatchObject({ status: "ok" });
      }
      // The same zone without DST is right on one side only.
      expect(checkTimezone([before], "America/Panama")).toMatchObject({ status: "ok" });
      expect(checkTimezone([after], "America/Panama")).toMatchObject({ offsetMinutes: -60 });
    });

    it("prints the observed offset and the direction", () => {
      // Seoul wall-clock time read as UTC is nine hours in the future.
      expect(checkTimezone([clocks(-540), clocks(-540)], "UTC")).toMatchObject({
        message:
          "with timezone UTC, event times are 9h 00m after the time Mixpanel received the events (median of 2 recent events)",
      });
      expect(checkTimezone([clocks(-540)], "Asia/Seoul")).toEqual({ status: "ok", events: 1 });
      expect(checkTimezone([clocks(300)], "UTC")).toMatchObject({
        message: expect.stringContaining("5h 00m before the time Mixpanel received"),
      });
    });

    it("falls back to mp_processing_time_ms and ignores events without both clocks", () => {
      const processed = clocks(45, {
        $mp_api_timestamp_ms: undefined,
        mp_processing_time_ms: RECEIVED,
      });
      expect(checkTimezone([processed, clocks(0, null)], "UTC")).toMatchObject({
        status: "mismatch",
        events: 1,
      });
    });

    it("reports unchecked when there are no recent events", async () => {
      expect(checkTimezone([], "UTC")).toEqual({ status: "unchecked" });
      expect(checkTimezone([clocks(0, null)], "UTC")).toEqual({ status: "unchecked" });
      const { result } = await probe(() => new Response(""));
      expect(result).toEqual({ ok: true, clocks: [], profiles: null });
    });

    it("reads at most 1,000 events of the last seven full UTC days and never sends limit", async () => {
      const body = Array.from({ length: TIMEZONE_PROBE_EVENTS + 500 }, () => line(0)).join("\n");
      const { result, requests } = await probe(() => new Response(body));
      expect(result.ok && result.clocks).toHaveLength(TIMEZONE_PROBE_EVENTS);
      expect(requests).toHaveLength(1);
      expect(Object.fromEntries(requests[0]?.url.searchParams ?? [])).toEqual({
        project_id: "123",
        from_date: "2026-06-08",
        to_date: "2026-06-14",
        time_in_ms: "true",
      });
    });
  });

  it("stops a gzipped download after 1,000 events", async () => {
    const rows = Array.from({ length: 200_000 }, (_, i) => `${line(0).slice(0, -1)},"n":${i}}`);
    const gzipped = gzipSync(rows.join("\n"));
    const chunkBytes = 16_384;
    let sent = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= gzipped.length) return controller.close();
        controller.enqueue(gzipped.subarray(sent, sent + chunkBytes));
        sent += chunkBytes;
      },
      cancel() {
        cancelled = true;
      },
    });
    const { result } = await probe(
      () => new Response(body, { headers: { "content-encoding": "gzip" } }),
    );
    expect(result.ok && result.clocks).toHaveLength(TIMEZONE_PROBE_EVENTS);
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(gzipped.length);
  });

  it("refuses properties that are not an object", async () => {
    for (const properties of ["[]", "null", '"x"', "[1]"]) {
      const { result } = await probe(
        () => new Response(`{"event":"x","properties":${properties}}\n`),
      );
      expect(result).toMatchObject({
        ok: false,
        reason: "unavailable",
        detail: expect.stringContaining("unreadable event"),
      });
    }
  });

  it("keeps nothing of an event but its clocks", async () => {
    const { result } = await probe(() => new Response(`${line(0)}\n${line(1)}`));
    expect(result.ok && result.clocks).toHaveLength(2);
    expect(JSON.stringify(result)).not.toContain("person@example.com");
  });

  it("separates a rejected credential from an unavailable Mixpanel, without leaking the secret", async () => {
    const echo = `bad login ${PAIR} ${SECRET} ${Buffer.from(PAIR).toString("base64")}`;
    const rejected = await probe(() => new Response(echo, { status: 401 }));
    expect(rejected.result).toMatchObject({ ok: false, reason: "auth" });
    expect(rejected.requests).toHaveLength(1);

    const limited = await probe(() => new Response(echo, { status: 429 }));
    expect(limited.result).toMatchObject({ ok: false, reason: "unavailable" });
    // A rate limit is not retried: each request counts toward 60 per hour.
    expect(limited.requests).toHaveLength(1);

    const down = await probe(() => new Response(echo, { status: 503 }));
    expect(down.result).toMatchObject({ ok: false, reason: "unavailable" });
    expect(down.requests).toHaveLength(2);
    expect(down.sleeps).toHaveLength(1);

    for (const { result } of [rejected, limited, down]) {
      const text = JSON.stringify(result);
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(Buffer.from(PAIR).toString("base64"));
    }
  });

  it("reports an unreadable line without quoting it", async () => {
    const { result } = await probe(() => new Response('{"event":"x","properties":{"email":"a@b.c'));
    expect(result).toMatchObject({ ok: false, reason: "unavailable" });
    expect(JSON.stringify(result)).not.toContain("a@b.c");
  });

  it("uses the fixed host of each region", async () => {
    const hosts: string[] = [];
    for (const region of ["us", "eu", "in"] as const) {
      const { requests } = await probe(() => new Response(""), { region });
      hosts.push(requests[0]?.url.host ?? "");
    }
    expect(hosts).toEqual(["data.mixpanel.com", "data-eu.mixpanel.com", "data-in.mixpanel.com"]);
  });

  it("parses regions and IANA timezones and refuses anything else", () => {
    expect(parseMixpanelRegion(" EU ")).toBe("eu");
    expect(() => parseMixpanelRegion("asia")).toThrow(
      /--mixpanel-region "asia": expected us, eu, in/,
    );
    expect(parseMixpanelTimezone("America/Argentina/Buenos_Aires")).toBe(
      "America/Argentina/Buenos_Aires",
    );
    for (const bad of ["", "+09:00", "Asia/Nowhere", "Asia/Seoul; rm"]) {
      expect(() => parseMixpanelTimezone(bad)).toThrow(/expected an IANA timezone name/);
    }
  });
});
