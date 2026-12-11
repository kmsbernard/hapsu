import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OracleBlockedError } from "../core/index.ts";
import { mixpanelService } from "../services/index.ts";
import {
  createMixpanelImportSpec,
  MIXPANEL_IMPORT_GENERATOR_V1,
  mixpanelRegionFromHost,
} from "../services/mixpanel/import.ts";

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
