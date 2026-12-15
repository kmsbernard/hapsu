import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EventsRow, IdentityEdgesRow } from "@hapsu/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OracleBlockedError } from "../core/index.ts";
import { markerDay, verifyImportedRowsAgainstSlice } from "../import/check-b.ts";
import { mixpanelService } from "../services/index.ts";
import {
  createMixpanelImportSpec,
  MIXPANEL_DEFAULT_SEED_V2,
  MIXPANEL_IMPORT_GENERATOR_V1,
  MIXPANEL_IMPORT_GENERATOR_V2,
  mixpanelRegionFromHost,
} from "../services/mixpanel/import.ts";
import { buildSyntheticMixpanelExportLines } from "../services/mixpanel/import-spec.ts";

const TOKEN = "seededtoken0123456789abcdef00000";
const USER = "seeded-sa.fake";
const SECRET = "seeded-secret-XXXXXXXXXXXX";
const PROJECT = "2718281";

let dir: string;
let previous: string | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-mp-import-"));
  fs.mkdirSync(path.join(dir, "ledger"));
  fs.writeFileSync(
    path.join(dir, "projects.json"),
    JSON.stringify({
      version: 1,
      projects: [
        {
          service: "mixpanel",
          role: "seeded",
          host: "https://api-eu.mixpanel.com",
          export_host: "https://data-eu.mixpanel.com",
          project_id: PROJECT,
        },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(dir, "credentials.env"),
    [
      `HAPSU_HARNESS_MIXPANEL_SEEDED_TOKEN=${TOKEN}`,
      `HAPSU_HARNESS_MIXPANEL_SEEDED_SERVICE_USER=${USER}`,
      `HAPSU_HARNESS_MIXPANEL_SEEDED_SERVICE_SECRET=${SECRET}`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  previous = process.env.HAPSU_HARNESS_STATE_DIR;
  process.env.HAPSU_HARNESS_STATE_DIR = dir;
});

afterEach(() => {
  if (previous === undefined) delete process.env.HAPSU_HARNESS_STATE_DIR;
  else process.env.HAPSU_HARNESS_STATE_DIR = previous;
  fs.rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

describe("Mixpanel ImportSpec (Node wrapper, issue #233)", () => {
  it("is registered as the mixpanel service's import spec", () => {
    expect("cli" in mixpanelService.import).toBe(true);
  });

  it("maps every Mixpanel data host to its residency and refuses other hosts", () => {
    const rows: [string, string][] = [
      ["https://data.mixpanel.com", "us"],
      ["https://api.mixpanel.com", "us"],
      ["https://data-eu.mixpanel.com", "eu"],
      ["https://api-eu.mixpanel.com", "eu"],
      ["https://data-in.mixpanel.com", "in"],
      ["https://api-in.mixpanel.com", "in"],
    ];
    for (const [host, region] of rows) expect(mixpanelRegionFromHost(host), host).toBe(region);
    expect(() => mixpanelRegionFromHost("https://example.com")).toThrow(OracleBlockedError);
  });

  it("gives Check D the seeded project, region and read-only service account, never the token", () => {
    const target = createMixpanelImportSpec().resolveSeededCliTarget?.(process.env);
    expect(target?.extraArgs).toEqual(["--mixpanel-project", PROJECT, "--mixpanel-region", "eu"]);
    expect(target?.extraEnv).toEqual({
      MIXPANEL_SERVICE_ACCOUNT_USERNAME: USER,
      MIXPANEL_SERVICE_ACCOUNT_SECRET: SECRET,
    });
    expect(JSON.stringify(target)).not.toContain(TOKEN);
    expect(target?.redactValues).toEqual(expect.arrayContaining([USER, SECRET, PROJECT]));
  });

  it("builds the CLI commands for run, verify and rerun", () => {
    const spec = createMixpanelImportSpec();
    const range = { from: "2026-12-07", to: "2026-12-07" };
    expect(spec.cli.run(range)).toEqual([
      "import",
      "mixpanel",
      "--from",
      range.from,
      "--to",
      range.to,
    ]);
    expect(spec.cli.verify()).toEqual(["import", "mixpanel", "--verify"]);
    expect(spec.cli.rerun(range)).toContain("--no-watermark");
  });

  it("reads the newest closed seeded day only", () => {
    fs.writeFileSync(
      path.join(dir, "ledger", "seed-mixpanel.json"),
      JSON.stringify({
        version: 1,
        service: "mixpanel",
        days: { "2026-12-01": {}, "2026-12-08": {}, "2026-12-11": {} },
      }),
    );
    const spec = createMixpanelImportSpec();
    expect(spec.readableDays(new Date("2026-12-11T12:00:00Z"))).toEqual({
      from: "2026-12-08",
      to: "2026-12-08",
    });
    expect(spec.readableDays(new Date("2026-12-02T12:00:00Z"))).toEqual({ from: "", to: "" });
  });

  it("seeds events then the profile to the seeded host with the real token substituted", async () => {
    const calls: { url: string; body: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, body: String(init.body) });
        return new Response(JSON.stringify({ status: 1, error: null }));
      }),
    );
    const spec = createMixpanelImportSpec();
    const slice = spec.computeExpectedSlice({
      generatorVersion: MIXPANEL_IMPORT_GENERATOR_V1,
      seed: spec.defaultSeed,
      day: "2026-12-12",
    });
    const receipt = await spec.seed(
      [...slice.liveRequests, ...(slice.snapshotRequests ?? [])],
      "2026-12-12",
    );
    expect(receipt.eventCount).toBe(slice.expectedEventIds.length);
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/track", "/engage"]);
    expect(calls.every((c) => c.url.startsWith("https://api-eu.mixpanel.com/"))).toBe(true);
    expect(calls.every((c) => c.body.includes(TOKEN) && !c.body.includes("FAKE_MIXPANEL"))).toBe(
      true,
    );
    expect(JSON.parse(calls[1]?.body ?? "[]")[0].$ip).toBe("0");
    // `/track` carries ip=0 too, so Mixpanel records no location from the seeding machine.
    const track = new URL(calls[0]?.url ?? "https://invalid.test");
    expect(track.searchParams.get("ip")).toBe("0");
    expect(track.searchParams.get("verbose")).toBe("1");
  });

  it("refuses a batch Mixpanel answers with verbose status 0", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ status: 0, error: "bad" }))),
    );
    const spec = createMixpanelImportSpec();
    const slice = spec.computeExpectedSlice({
      generatorVersion: MIXPANEL_IMPORT_GENERATOR_V1,
      seed: spec.defaultSeed,
      day: "2026-12-12",
    });
    await expect(spec.seed(slice.liveRequests, "2026-12-12")).rejects.toThrow(/refused/);
  });

  it("exports one day with the service account and stops on 429", async () => {
    const lines = ['{"event":"a","properties":{}}', '{"event":"b","properties":{}}'];
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        seen.push(url);
        return new Response(lines.join("\n"));
      }),
    );
    const spec = createMixpanelImportSpec();
    const out: unknown[] = [];
    for await (const r of spec.exportDay("2026-12-07")) out.push(r);
    expect(out).toHaveLength(2);
    expect(seen[0]).toContain("https://data-eu.mixpanel.com/api/2.0/export?");
    expect(seen[0]).toContain("from_date=2026-12-07&to_date=2026-12-07&time_in_ms=true");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 429 })),
    );
    const blocked = (async () => {
      for await (const _ of spec.exportDay("2026-12-07")) {
        // drain
      }
    })();
    await expect(blocked).rejects.toMatchObject({ verdict: "BLOCKED_RATE_LIMIT" });
  });
});

describe("Mixpanel seed generator v2 and coerced marker days (design §3.8.1 row 3a)", () => {
  const DATE_STRING = /"\d{4}-\d{2}-\d{2}"/;
  const sent = (generatorVersion: string) => {
    const spec = createMixpanelImportSpec();
    const slice = spec.computeExpectedSlice({
      generatorVersion,
      seed: spec.defaultSeed,
      day: "2026-12-12",
    });
    return [...slice.liveRequests, ...(slice.snapshotRequests ?? [])]
      .map((r) => new TextDecoder().decode(r.body ?? new Uint8Array(0)))
      .join("\n");
  };

  it("seeds v2 from now on and still reads days seeded with v1", () => {
    const spec = createMixpanelImportSpec();
    expect(spec.currentGeneratorVersion).toBe(MIXPANEL_IMPORT_GENERATOR_V2);
    expect(spec.defaultSeed).toBe(MIXPANEL_DEFAULT_SEED_V2);
    expect(spec.supportedGeneratorVersions).toEqual([
      MIXPANEL_IMPORT_GENERATOR_V1,
      MIXPANEL_IMPORT_GENERATOR_V2,
    ]);
    expect(() =>
      spec.computeExpectedSlice({ generatorVersion: "v9", seed: "s", day: "2026-12-12" }),
    ).toThrow(/Unsupported/);
  });

  it("sends no date-shaped string in v2, which Mixpanel would rewrite", () => {
    expect(sent(MIXPANEL_IMPORT_GENERATOR_V1)).toMatch(DATE_STRING);
    const v2 = sent(MIXPANEL_IMPORT_GENERATOR_V2);
    expect(v2).not.toMatch(DATE_STRING);
    expect(v2).toContain('"day":"2026-12-12#day"');
    expect(v2).not.toContain("seed_day");
  });

  it("still sends v1's seed_day but does not assert its coerced value", () => {
    const profiles = createMixpanelImportSpec().profiles;
    const v1 = profiles?.computeExpectedProfiles({
      generatorVersion: MIXPANEL_IMPORT_GENERATOR_V1,
      seed: "hapsu-mixpanel-seed-v1",
      day: "2026-12-12",
    });
    expect(new TextDecoder().decode(v1?.liveRequests[0]?.body)).toContain(
      '"seed_day":"2026-12-12"',
    );
    expect(v1?.profiles[0]?.traits).not.toHaveProperty("seed_day");
  });

  it("reads a marker day as sent, as Mixpanel coerces it, and in the v2 form", () => {
    expect(markerDay("2026-12-12")).toBe("2026-12-12");
    expect(markerDay("2026-12-12T00:00:00")).toBe("2026-12-12");
    expect(markerDay("2026-12-12T00:00:00.000")).toBe("2026-12-12");
    expect(markerDay("2026-12-12#day")).toBe("2026-12-12");
    // Any other time, or another suffix, is not the same day and must still mismatch.
    for (const other of ["2026-12-12T16:00:00", "2026-12-11T16:00:00", "2026-12-12#x", "x"]) {
      expect(markerDay(other)).toBe(other);
    }
  });
});

describe("Mixpanel import slice: anonymous event #1 after Mixpanel's ID merge (#246)", () => {
  const day = "2026-12-12";
  const userId = `seed-user-${day}`;

  async function verify(
    rewrite: (props: Record<string, unknown>) => Record<string, unknown>,
    mutateRows: (events: EventsRow[]) => void = () => {},
  ) {
    const spec = createMixpanelImportSpec();
    const args = {
      generatorVersion: MIXPANEL_IMPORT_GENERATOR_V1,
      seed: "hapsu-mixpanel-seed-v1",
      day,
    };
    const events: EventsRow[] = [];
    const identityEdges: IdentityEdgesRow[] = [];
    for (const line of buildSyntheticMixpanelExportLines(args)) {
      const record = JSON.parse(line) as { event: string; properties: Record<string, unknown> };
      const properties =
        record.event === "product_viewed" ? rewrite(record.properties) : record.properties;
      const out = await spec.normalizeStored({ ...record, properties }, { projectId: "p" });
      events.push(...out.events);
      identityEdges.push(...out.identityEdges);
    }
    mutateRows(events);
    return verifyImportedRowsAgainstSlice({
      spec,
      expected: spec.computeExpectedSlice(args),
      events,
      identityEdges,
      rejectedCount: 0,
      check: "check_b",
    });
  }

  it("passes with the $device: ID as sent (not merged yet), stored as anonymous", async () => {
    const report = await verify((p) => p);
    expect(report.failures).toEqual([]);
    expect(report.distinctIdKinds).toEqual({
      [`${day}#1`]: "anonymous",
      [`${day}#2`]: "user",
      [`${day}#3`]: "user",
      [`${day}#4`]: "user",
      [`${day}#marker`]: "user",
    });
  });

  it("passes with the seed user as distinct_id and $user_id (merged), stored as user", async () => {
    const report = await verify((p) => ({ ...p, distinct_id: userId, $user_id: userId }));
    expect(report.failures).toEqual([]);
    expect(report.verdict).toBe("PASS");
    expect(report.distinctIdKinds?.[`${day}#1`]).toBe("user");
  });

  it("fails an imported seed row with an unexpected distinct_id_kind (#283)", async () => {
    // Each row: which event, the stored kind, and the expected failure detail.
    const rows: [string, string, string][] = [
      // The merged ID still stored as anonymous: the kind must follow the ID form.
      [
        "product_viewed",
        "anonymous",
        `Event "${day}#1": distinct_id_kind="anonymous" with the user distinct_id; expected "anonymous" with the anonymous distinct_id or "user" with the user distinct_id`,
      ],
      [
        "order_completed",
        "unknown",
        `Event "${day}#2": distinct_id_kind="unknown" with the user distinct_id; expected "user" with the user distinct_id`,
      ],
      [
        "hapsu_seed_marker",
        "anonymous",
        `Event "${day}#marker": distinct_id_kind="anonymous" with the user distinct_id; expected "user" with the user distinct_id`,
      ],
    ];
    for (const [eventName, kind, detail] of rows) {
      const report = await verify(
        (p) => ({ ...p, distinct_id: userId, $user_id: userId }),
        (events) => {
          const row = events.find((e) => e.event_name === eventName);
          if (!row) throw new Error(`no ${eventName}`);
          Object.assign(row, { distinct_id_kind: kind });
        },
      );
      expect(report.verdict, eventName).toBe("FAIL");
      expect(report.failures, eventName).toEqual([{ check: "distinct_id_kind", detail }]);
    }
  });

  it("fails when either field names a third party, even beside a listed ID", async () => {
    for (const [distinctId, userIdValue] of [
      ["someone-else", userId],
      [userId, "someone-else"],
    ]) {
      const report = await verify((p) => ({
        ...p,
        distinct_id: distinctId,
        $user_id: userIdValue,
      }));
      // The ID form is not one of #1's, so the distinct_id_kind check fails as well.
      expect(report.failures.map((f) => f.check)).toEqual(["distinct_id_kind", "call_fact"]);
    }
  });

  it("fails on any other user ID", async () => {
    const report = await verify((p) => ({
      ...p,
      distinct_id: "someone-else",
      $user_id: "someone-else",
    }));
    expect(report.failures.map((f) => f.check)).toEqual(["distinct_id_kind", "call_fact"]);
  });
});
