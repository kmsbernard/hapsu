import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { consumeProjectBudget } from "../cli/ledger.ts";
import {
  buildAllowlistedMixpanelSampleInventory,
  refreshMixpanelSampleInventory,
} from "../services/mixpanel/sample-inventory.ts";

function makeSampleStateDir(extraCreds: string[] = []): {
  dir: string;
  cleanup: () => void;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-h11-test-"));
  fs.writeFileSync(
    path.join(dir, "projects.json"),
    JSON.stringify({
      version: 1,
      projects: [
        {
          service: "mixpanel",
          role: "sample",
          host: "https://api.mixpanel.example.test",
          export_host: "https://data.mixpanel.example.test",
          project_id: "888001",
        },
      ],
    }),
    "utf8",
  );
  const credPath = path.join(dir, "credentials.env");
  fs.writeFileSync(
    credPath,
    [
      "HAPSU_HARNESS_MIXPANEL_SAMPLE_SERVICE_USER=sample_readonly_user",
      "HAPSU_HARNESS_MIXPANEL_SAMPLE_SERVICE_SECRET=sample_readonly_secret",
      ...extraCreds,
    ].join("\n"),
    "utf8",
  );
  fs.chmodSync(credPath, 0o600);
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("H11 Mixpanel sample allowlist shape inventory (§9.6)", () => {
  it("strips all custom keys at every depth, drops all values except safe mp_lib/$lib_version, and emits percentages only", () => {
    const adversarialLines = [
      JSON.stringify({
        event: "Secret Tenant Checkout",
        properties: {
          distinct_id: "alice@secret-corp.example",
          time: 1735689600, // 2025-01-01
          mp_lib: "web",
          $lib_version: "2.55.0",
          $browser: "Chrome",
          $current_url: "https://app.secret-corp.example/users/alice",
          utm_source: "secret_partner_campaign",
          gclid: "EAIaIQobChMI_SECRET_CLICK",
          secret_tenant_prop: {
            "bob@secret-corp.example": {
              nested_secret_flag: true,
            },
          },
          $mp_metadata: {
            $mp_event_id: "evt_secret_123",
            tenant_leak_key: { deep_leak: "nope" },
          },
        },
      }),
      JSON.stringify({
        event: "$mp_web_page_view",
        properties: {
          distinct_id: "$device:uuid-secret-2",
          time: 1767225600, // 2026-01-01
          mp_lib: "web",
          $lib_version: "2.55.0",
          $os: "Mac OS X",
          $screen_width: 1440,
        },
      }),
      JSON.stringify({
        event: "Another Private Event",
        properties: {
          distinct_id: "charlie@secret-corp.example",
          time: 1767225601,
          mp_lib: "secretcorp-etl",
          $lib_version: "1.2.3-secretcorp.build",
          feature_x: "secret_value",
        },
      }),
    ];

    const inv = buildAllowlistedMixpanelSampleInventory(adversarialLines, {
      collectedOn: "2026-12-06",
      fromDate: "2025-01-01",
      toDate: "2026-12-06",
      limit: 1000,
    });

    const serialized = JSON.stringify(inv);

    // Zero PII, custom event names, custom keys, nested keys, or raw values anywhere in output.
    for (const forbidden of [
      "Secret Tenant Checkout",
      "Another Private Event",
      "alice@secret-corp.example",
      "bob@secret-corp.example",
      "charlie@secret-corp.example",
      "secret_tenant_prop",
      "nested_secret_flag",
      "tenant_leak_key",
      "deep_leak",
      "feature_x",
      "secret_value",
      "secret_partner_campaign",
      "EAIaIQobChMI_SECRET_CLICK",
      "evt_secret_123",
      "secretcorp-etl",
      "1.2.3-secretcorp.build",
      "Chrome",
      "Mac OS X",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    // Zero raw event/group counts anywhere in output keys.
    expect(serialized).not.toMatch(/"(count|total|totalEvents|eventCount|rows)"\s*:/);

    expect(inv.hasEvents).toBe(true);
    expect(inv.observedMonths).toEqual({ oldest: "2025-01", newest: "2026-01" });
    expect(inv.sdkGroups).toHaveLength(2);

    const webGroup = inv.sdkGroups.find((g) => g.mp_lib === "web" && g.lib_version === "2.55.0");
    expect(webGroup).toBeDefined();
    expect(webGroup?.sharePct).toBe(66.7);
    expect(webGroup?.eventNames).toEqual([
      { name: "<custom>", sharePct: 50 },
      { name: "$mp_web_page_view", sharePct: 50 },
    ]);
    const propPaths = webGroup?.properties.map((p) => p.path) ?? [];
    expect(propPaths).toContain("$browser");
    expect(propPaths).toContain("$mp_metadata.$mp_event_id");
    expect(propPaths).toContain("$mp_metadata.<custom>");
    expect(propPaths).toContain("<custom>");
    expect(propPaths).toContain("utm_source");
    expect(propPaths).toContain("gclid");

    const otherGroup = inv.sdkGroups.find((g) => g.mp_lib === "<other>");
    expect(otherGroup?.lib_version).toBe("<other>");
    expect(otherGroup?.sharePct).toBe(33.3);
  });

  it("refuses to run if a sample write token is exposed in credentials.env (§9.6)", async () => {
    const tmp = makeSampleStateDir(["HAPSU_HARNESS_MIXPANEL_SAMPLE_TOKEN=SHOULD_NOT_EXIST"]);
    const prevEnv = process.env.HAPSU_HARNESS_STATE_DIR;
    process.env.HAPSU_HARNESS_STATE_DIR = tmp.dir;
    let fetchCalled = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      fetchCalled = true;
      return new Response("", { status: 200 });
    });
    try {
      const res = await refreshMixpanelSampleInventory({
        outPath: path.join(tmp.dir, "out.json"),
      });
      expect(res.verdict).toBe("BLOCKED_CREDENTIALS");
      expect(res.detail).toContain("SAFETY REFUSAL");
      expect(fetchCalled).toBe(false);
    } finally {
      if (prevEnv === undefined) delete process.env.HAPSU_HARNESS_STATE_DIR;
      else process.env.HAPSU_HARNESS_STATE_DIR = prevEnv;
      tmp.cleanup();
    }
  });

  it("writes raw export only to <stateDir>/samples/, always deletes it, and handles 429 & budget", async () => {
    const tmp = makeSampleStateDir();
    const prevEnv = process.env.HAPSU_HARNESS_STATE_DIR;
    process.env.HAPSU_HARNESS_STATE_DIR = tmp.dir;
    const outPath = path.join(tmp.dir, "sample-inventory.json");
    try {
      // 1. Success path: builds allowlisted JSON and leaves 0 files in samples/
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          `${JSON.stringify({
            event: "Private Event",
            properties: {
              time: 1767225600,
              mp_lib: "python",
              $lib_version: "4.10.0",
              pii: "secret",
            },
          })}\n`,
          { status: 200 },
        ),
      );
      const ok = await refreshMixpanelSampleInventory({
        fromDate: "2026-01-01",
        toDate: "2026-01-02",
        limit: 10,
        outPath,
      });
      expect(ok.verdict).toBe("PASS");
      expect(fs.existsSync(outPath)).toBe(true);
      expect(fs.readdirSync(path.join(tmp.dir, "samples"))).toEqual([]);
      expect(fs.readFileSync(outPath, "utf8")).not.toContain("Private Event");
      expect(fs.readFileSync(outPath, "utf8")).not.toContain("secret");

      // 2. HTTP 429 -> BLOCKED_RATE_LIMIT and 0 files in samples/
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response("rate limited", { status: 429 }),
      );
      const rate = await refreshMixpanelSampleInventory({ outPath });
      expect(rate.verdict).toBe("BLOCKED_RATE_LIMIT");
      expect(fs.readdirSync(path.join(tmp.dir, "samples"))).toEqual([]);

      // 3. Exhausted sample ledger -> BLOCKED_RATE_LIMIT without calling fetch
      for (let i = 0; i < 55; i++) {
        consumeProjectBudget({
          stateDir: tmp.dir,
          service: "mixpanel",
          role: "sample",
          limitPerHour: 55,
          op: `fill-${i}`,
        });
      }
      let fetchAfterFull = false;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        fetchAfterFull = true;
        return new Response("", { status: 200 });
      });
      const exhausted = await refreshMixpanelSampleInventory({ outPath });
      expect(exhausted.verdict).toBe("BLOCKED_RATE_LIMIT");
      expect(fetchAfterFull).toBe(false);
    } finally {
      if (prevEnv === undefined) delete process.env.HAPSU_HARNESS_STATE_DIR;
      else process.env.HAPSU_HARNESS_STATE_DIR = prevEnv;
      tmp.cleanup();
    }
  });

  it("rejects invalid --limit / --from / --to before spending ledger or calling fetch, and truncates client-side (B2)", async () => {
    const tmp = makeSampleStateDir();
    const prevEnv = process.env.HAPSU_HARNESS_STATE_DIR;
    process.env.HAPSU_HARNESS_STATE_DIR = tmp.dir;
    const outPath = path.join(tmp.dir, "bounded-out.json");
    let fetchCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      fetchCalls++;
      // Return 5 lines even though limit=2 to prove client-side truncation!
      const lines = Array.from({ length: 5 }, (_, i) =>
        JSON.stringify({
          event: "Custom",
          properties: {
            time: 1767225600 + i,
            mp_lib: i < 2 ? "web" : "python",
            $lib_version: "2.87.0",
          },
        }),
      );
      return new Response(`${lines.join("\n")}\n`, { status: 200 });
    });
    try {
      const now = new Date("2026-12-06T00:00:00.000Z");
      expect(
        (await refreshMixpanelSampleInventory({ limit: Number.NaN, outPath, now })).verdict,
      ).toBe("BLOCKED_ENV");
      expect(
        (await refreshMixpanelSampleInventory({ limit: 100_000_000, outPath, now })).verdict,
      ).toBe("BLOCKED_ENV");
      expect(
        (await refreshMixpanelSampleInventory({ fromDate: "not-a-date", outPath, now })).verdict,
      ).toBe("BLOCKED_ENV");
      expect(
        (
          await refreshMixpanelSampleInventory({
            fromDate: "2026-12-05",
            toDate: "2026-12-01",
            outPath,
            now,
          })
        ).verdict,
      ).toBe("BLOCKED_ENV");
      // None of the invalid calls should have called fetch OR created a ledger file!
      expect(fetchCalls).toBe(0);
      expect(fs.existsSync(path.join(tmp.dir, "ledger", "mixpanel-sample.json"))).toBe(false);

      // Valid bounded call with limit=2 must truncate the 5-line response to 2 lines (only "web", never "python").
      const bounded = await refreshMixpanelSampleInventory({
        fromDate: "2026-12-01",
        toDate: "2026-12-05",
        limit: 2,
        outPath,
        now,
      });
      expect(bounded.verdict).toBe("PASS");
      expect(bounded.inventory?.sdkGroups).toHaveLength(1);
      expect(bounded.inventory?.sdkGroups[0]?.mp_lib).toBe("web");
      expect(fs.readdirSync(path.join(tmp.dir, "samples"))).toEqual([]);
    } finally {
      if (prevEnv === undefined) delete process.env.HAPSU_HARNESS_STATE_DIR;
      else process.env.HAPSU_HARNESS_STATE_DIR = prevEnv;
      tmp.cleanup();
    }
  });
});
