import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  distinctIdShape,
  distribution,
  formatMeasureMarkdown,
  guardFloorEvidence,
  lagEvidence,
  MEASURE_STEPS,
  type MeasureDeps,
  parseMeasureArgs,
  runMeasurements,
  scrubText,
  timestampFormat,
} from "../cli/measure-mixpanel.ts";

const TOKEN = "scratchtoken0123456789abcdef0000";
const USER = "measure-sa.fake.mp-service-account";
const SECRET = "measure-secret-ZZZZZZZZZZZZZZZZ";
const CONSUMER_SECRET = "consumer-secret-YYYYYYYYYYYYYYYY";
const PROJECT = "3141592";

let tmp: string | undefined;

afterEach(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

function stateDir(withConsumer: boolean): string {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-measure-"));
  fs.writeFileSync(
    path.join(tmp, "projects.json"),
    JSON.stringify({
      version: 1,
      projects: [
        {
          service: "mixpanel",
          role: "scratch",
          host: "https://api.mixpanel.com",
          export_host: "https://data.mixpanel.com",
          project_id: PROJECT,
        },
      ],
    }),
  );
  const creds = [
    `HAPSU_HARNESS_MIXPANEL_SCRATCH_TOKEN=${TOKEN}`,
    `HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_USER=${USER}`,
    `HAPSU_HARNESS_MIXPANEL_SCRATCH_SERVICE_SECRET=${SECRET}`,
    ...(withConsumer
      ? [
          "HAPSU_HARNESS_MIXPANEL_SCRATCH_CONSUMER_USER=consumer-sa.fake",
          `HAPSU_HARNESS_MIXPANEL_SCRATCH_CONSUMER_SECRET=${CONSUMER_SECRET}`,
        ]
      : []),
  ].join("\n");
  fs.writeFileSync(path.join(tmp, "credentials.env"), `${creds}\n`, { mode: 0o600 });
  return tmp;
}

describe("measure mixpanel-import sanitizers", () => {
  it("classifies distinct_id shapes without returning the ID", () => {
    expect(distinctIdShape("dev-1", "dev-1")).toBe("bare_device_id");
    expect(distinctIdShape("$device:dev-1", "dev-1")).toBe("device_prefixed");
    expect(distinctIdShape("$device:other", "dev-1")).toBe("device_prefixed_other");
    expect(distinctIdShape("user@example.com")).toBe("other_string");
    expect(distinctIdShape(42)).toBe("number");
    expect(distinctIdShape("")).toBe("empty");
    expect(distinctIdShape(undefined)).toBe("missing");
  });

  it("classifies timestamp formats row by row", () => {
    expect(timestampFormat("2026-12-07T12:00:00")).toBe("iso_no_offset");
    expect(timestampFormat("2026-12-07T12:00:00Z")).toBe("iso_utc_z");
    expect(timestampFormat("2026-12-07T12:00:00.123Z")).toBe("iso_utc_z");
    expect(timestampFormat("2026-12-07T12:00:00+09:00")).toBe("iso_with_offset");
    expect(timestampFormat("2026-12-07T12:00:00.5")).toBe("iso_fraction_no_offset");
    expect(timestampFormat(1_796_644_800)).toBe("epoch_s");
    expect(timestampFormat(1_796_644_800_000)).toBe("epoch_ms");
    expect(timestampFormat("yesterday")).toBe("other_string");
    expect(timestampFormat(undefined)).toBe("missing");
  });

  it("summarizes order statistics and scrubs free text", () => {
    expect(distribution([3, 1, 2])).toEqual({ count: 3, min: 1, median: 2, p95: 2, max: 3 });
    expect(distribution([])).toEqual({ count: 0, min: null, median: null, p95: null, max: null });
    const scrubbed = scrubText(`bad ${SECRET} for a@example.com project 3141592`, [SECRET]);
    expect(scrubbed).not.toContain(SECRET);
    expect(scrubbed).not.toContain("a@example.com");
    expect(scrubbed).not.toContain("3141592");
  });

  it("reports guard floor evidence and lag from exported records", () => {
    const t = 1_796_644_800_000;
    const rows = Array.from({ length: 60 }, (_, i) => ({
      event: "e",
      properties: {
        time: t + i * 1000,
        // Every 10th row runs ten minutes ahead of its receive stamp.
        $mp_api_timestamp_ms: t + i * 1000 + (i % 10 === 0 ? -600_000 : 2_000),
      },
    }));
    const guard = guardFloorEvidence(rows, [10, 50]);
    expect(guard.rowsWithBothStamps).toBe(60);
    expect(guard.rowsAhead).toBe(6);
    expect(guard.mismatch).toBe(true);
    expect(guard.byPrefix.map((p) => p.twoStampRows)).toEqual([10, 50]);
    const lag = lagEvidence(rows);
    expect(lag.withApiStamp).toBe(60);
    expect(lag.lagSeconds.median).toBe(2);
  });
});

describe("measure mixpanel-import runner", () => {
  it("parses arguments and refuses unknown steps", () => {
    const ok = parseMeasureArgs(["mixpanel-import", "--only", "export-scan", "--days", "3"]);
    expect(ok).toMatchObject({ steps: ["export-scan"], days: 3, confirmLive: false });
    expect(parseMeasureArgs(["mixpanel-import", "--only", "nope"])).toHaveProperty("error");
    expect(parseMeasureArgs(["other"])).toHaveProperty("error");
    expect(parseMeasureArgs(["mixpanel-import", "--days", "99"])).toHaveProperty("error");
  });

  it("covers every design §3.8 item and every deferred issue item in its plan", () => {
    const answers = MEASURE_STEPS.flatMap((s) => s.answers).join("\n");
    for (let item = 1; item <= 12; item++) expect(answers).toContain(`§3.8 #${item} `);
    for (const deferred of ["#230", "#231", "#232"]) expect(answers).toContain(deferred);
  });

  it("makes no request and reads no state without --confirm-live", async () => {
    let calls = 0;
    const deps: MeasureDeps = {
      fetch: (async () => {
        calls++;
        throw new Error("no network in plan mode");
      }) as typeof fetch,
      now: () => new Date("2026-12-12T00:00:00Z"),
      sleep: async () => {},
      env: { HAPSU_HARNESS_STATE_DIR: "/nonexistent/hapsu-harness" },
      rawGet: async () => {
        calls++;
        throw new Error("no network in plan mode");
      },
    };
    const args = parseMeasureArgs(["mixpanel-import"]);
    if ("error" in args) throw new Error(args.error);
    const report = await runMeasurements(args, deps);
    expect(calls).toBe(0);
    expect(report.live).toBe(false);
    expect(report.steps.every((s) => s.status === "NOT_RUN")).toBe(true);
  });

  it("blocks without a scratch project and never touches the network", async () => {
    let calls = 0;
    const deps: MeasureDeps = {
      fetch: (async () => {
        calls++;
        return new Response("{}");
      }) as typeof fetch,
      now: () => new Date(),
      sleep: async () => {},
      env: { HAPSU_HARNESS_STATE_DIR: "/nonexistent/hapsu-harness" },
      rawGet: async () => ({ status: 200, headers: {}, body: Buffer.alloc(0) }),
    };
    const args = parseMeasureArgs(["mixpanel-import", "--confirm-live"]);
    if ("error" in args) throw new Error(args.error);
    const report = await runMeasurements(args, deps);
    expect(calls).toBe(0);
    expect(report.steps.every((s) => s.status === "BLOCKED_ENV")).toBe(true);
  });

  it("keeps secrets, project IDs, emails and distinct IDs out of a faked live report", async () => {
    const dir = stateDir(true);
    const sentProfiles: Record<string, unknown>[] = [];
    const sentEvents: Record<string, unknown>[] = [];
    const urls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      const body = typeof init?.body === "string" ? init.body : "";
      if (url.includes("/track") || url.includes("/import")) {
        sentEvents.push(...(JSON.parse(body) as Record<string, unknown>[]));
        return new Response(JSON.stringify({ status: 1, error: null }));
      }
      if (url.includes("/engage?verbose")) {
        sentProfiles.push(...(JSON.parse(body) as Record<string, unknown>[]));
        return new Response(JSON.stringify({ status: 1, error: null }));
      }
      if (url.includes("/api/2.0/export")) {
        const lines = sentEvents
          .filter((e) => e.event !== "$identify")
          .map((e) => {
            const { token: _t, ...props } = e.properties as Record<string, unknown>;
            const time = Number(props.time) * 1000;
            return JSON.stringify({
              event: e.event,
              properties: {
                ...props,
                time,
                distinct_id: props.distinct_id ?? `$device:${String(props.$device_id)}`,
                $mp_api_timestamp_ms: time + 1500,
                mp_processing_time_ms: time + 1800,
              },
            });
          });
        return new Response(lines.join("\n"), { headers: { "x-ratelimit-remaining": "54" } });
      }
      if (url.includes("/api/query/engage")) {
        const form = new URLSearchParams(body);
        const results =
          form.get("page") === "1"
            ? []
            : sentProfiles.slice(0, 3).map((p) => ({
                $distinct_id: p.$distinct_id,
                $properties: { ...(p.$set as object), $last_seen: "2026-12-12T00:00:00" },
              }));
        if (
          init?.headers &&
          JSON.stringify(init.headers).includes(
            Buffer.from("consumer-sa.fake").toString("base64").slice(0, 8),
          )
        ) {
          return new Response(JSON.stringify({ error: `denied for ${CONSUMER_SECRET}` }), {
            status: 403,
          });
        }
        return new Response(
          JSON.stringify({ page: 0, page_size: 1000, session_id: "sess-123", total: 3, results }),
        );
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const deps: MeasureDeps = {
      fetch: fakeFetch,
      now: () => new Date("2026-12-12T01:00:00Z"),
      sleep: async () => {},
      env: { HAPSU_HARNESS_STATE_DIR: dir },
      rawGet: async () => ({
        status: 200,
        headers: { "content-encoding": "gzip", "content-length": "0" },
        body: Buffer.alloc(0),
      }),
    };
    const args = parseMeasureArgs([
      "mixpanel-import",
      "--confirm-live",
      "--profiles",
      "3",
      "--memory-profiles",
      "50",
      "--session-waits",
      "0",
    ]);
    if ("error" in args) throw new Error(args.error);
    const report = await runMeasurements(args, deps);

    expect(report.live).toBe(true);
    expect(report.steps.map((s) => `${s.id}:${s.status}`)).toEqual([
      "send-events:OBSERVED",
      "export-scan:OBSERVED",
      "empty-gzip:OBSERVED",
      "profiles-seed:OBSERVED",
      "profiles-query:OBSERVED",
      "session-expiry:OBSERVED",
      "consumer-role:OBSERVED",
      "profiles-memory:OBSERVED",
    ]);
    const send = report.steps[0]?.results ?? {};
    expect(send.item2_anonymous_distinct_id_shape).toBe("device_prefixed");
    expect(send.item3_server_added_keys).toEqual(["$mp_api_timestamp_ms", "mp_processing_time_ms"]);
    expect(report.steps[2]?.results?.gunzip_result).toBe("throws:Z_BUF_ERROR");
    // Every outgoing synthetic email uses example.com and every profile carries $ip: "0".
    for (const p of sentProfiles) {
      expect(p.$ip).toBe("0");
      const email = (p.$set as Record<string, unknown> | undefined)?.$email;
      if (email !== undefined) expect(String(email)).toMatch(/@example\.com$/);
    }
    // Only the scratch project is addressed.
    expect(urls.every((u) => !u.includes("seeded"))).toBe(true);

    const serialized = JSON.stringify(report) + formatMeasureMarkdown(report);
    for (const secret of [
      TOKEN,
      USER,
      SECRET,
      CONSUMER_SECRET,
      PROJECT,
      "@example.com",
      "sess-123",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toMatch(/hapsu-measure-mm/);
  });
});
