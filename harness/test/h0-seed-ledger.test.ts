import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { consumeProjectBudget, readSeedLedger, writeSeedLedgerRecord } from "../cli/ledger.ts";
import {
  deterministicUuid,
  generatePostHogSeedSlice,
  renderMacLaunchdPlist,
  runPostHogSeedCommand,
} from "../import/seed-posthog.ts";

describe("H0 request ledger & PostHog v1 seed generator", () => {
  it("enforces per-project hourly request budget and blocks without retrying (§9.5)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-ledger-test-"));
    try {
      const t0 = new Date("2026-12-05T12:00:00.000Z");
      const r1 = consumeProjectBudget({
        stateDir: tmp,
        service: "mixpanel",
        role: "scratch",
        limitPerHour: 2,
        op: "export:1",
        now: t0,
      });
      const r2 = consumeProjectBudget({
        stateDir: tmp,
        service: "mixpanel",
        role: "scratch",
        limitPerHour: 2,
        op: "export:2",
        now: new Date(t0.getTime() + 10_000),
      });
      const r3 = consumeProjectBudget({
        stateDir: tmp,
        service: "mixpanel",
        role: "scratch",
        limitPerHour: 2,
        op: "export:3",
        now: new Date(t0.getTime() + 20_000),
      });
      expect(r1).toMatchObject({ ok: true, usedInLastHour: 1, remaining: 1 });
      expect(r2).toMatchObject({ ok: true, usedInLastHour: 2, remaining: 0 });
      expect(r3).toMatchObject({ ok: false, usedInLastHour: 2, remaining: 0 });

      // After 61 minutes, window rolls over cleanly.
      const r4 = consumeProjectBudget({
        stateDir: tmp,
        service: "mixpanel",
        role: "scratch",
        limitPerHour: 2,
        op: "export:4",
        now: new Date(t0.getTime() + 61 * 60 * 1000),
      });
      expect(r4).toMatchObject({ ok: true, usedInLastHour: 1, remaining: 1 });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("persists and reloads daily seed idempotency ledger records", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-seed-ledger-"));
    try {
      expect(readSeedLedger(tmp, "posthog").days).toEqual({});
      writeSeedLedgerRecord(tmp, "posthog", {
        day: "2026-12-05",
        generator_version: "v1",
        seed: "hapsu-seed-v1",
        event_count: 10,
        seeded_at: "2026-12-05T16:00:00.000Z",
        marker_event_id: "8e9617b7-359d-5cb7-9705-f2a1c63a9307",
      });
      const loaded = readSeedLedger(tmp, "posthog");
      expect(loaded.days["2026-12-05"]?.event_count).toBe(10);
      expect(loaded.days["2026-12-05"]?.marker_event_id).toBe(
        "8e9617b7-359d-5cb7-9705-f2a1c63a9307",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("generates deterministic v1 seed slices with marker event, tags, and unique UUIDs (§9.2)", () => {
    const a = generatePostHogSeedSlice({ day: "2026-12-05" });
    const b = generatePostHogSeedSlice({ day: "2026-12-05" });
    const c = generatePostHogSeedSlice({ day: "2026-12-06" });

    expect(a).toEqual(b);
    expect(a.markerEventId).not.toBe(c.markerEventId);
    expect(a.events.length).toBe(10);
    expect(a.calls.length).toBe(10);
    expect(new Set(a.events.map((e) => e.uuid)).size).toBe(10);

    // Every event carries hapsu_harness tag, and marker carries generator_version + seed + day.
    for (const ev of a.events) {
      expect(ev.properties.hapsu_harness).toBeDefined();
    }
    const marker = a.events.find((e) => e.uuid === a.markerEventId);
    expect(marker?.event).toBe("$hapsu_seed_marker");
    expect(marker?.properties.hapsu_harness).toMatchObject({
      kind: "seed_marker",
      generator_version: "v1",
      day: "2026-12-05",
      expected_event_count: 10,
    });

    // UUID format check (RFC 4122 version 5 shape).
    expect(deterministicUuid("v1", "s", "2026-12-05", "x")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("refuses phx_ personal key in HAPSU_HARNESS_POSTHOG_SEEDED_WRITE_KEY and handles non-posthog services honestly", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-seed-guard-"));
    const prevStateDir = process.env.HAPSU_HARNESS_STATE_DIR;
    const prevWriteKey = process.env.HAPSU_HARNESS_POSTHOG_SEEDED_WRITE_KEY;
    try {
      fs.writeFileSync(
        path.join(tmp, "projects.json"),
        JSON.stringify({
          version: 1,
          projects: [
            {
              service: "posthog",
              role: "seeded",
              host: "https://us.i.posthog.com",
              project_id: "123",
            },
          ],
        }),
        "utf8",
      );
      process.env.HAPSU_HARNESS_STATE_DIR = tmp;
      process.env.HAPSU_HARNESS_POSTHOG_SEEDED_WRITE_KEY = "phx_WRONG_PERSONAL_KEY";

      // Non-posthog service returns exit 2 (no tool).
      expect(await runPostHogSeedCommand(["segment"])).toBe(2);
      // Personal API key in WRITE_KEY slot returns exit 2 (BLOCKED_CREDENTIALS) without network call.
      expect(await runPostHogSeedCommand(["posthog", "--force"])).toBe(2);

      // Dry-run works offline.
      expect(await runPostHogSeedCommand(["posthog", "--dry-run"])).toBe(0);

      // launchd plist renders valid XML containing HAPSU_NO_STORED_AUTH.
      const plist = renderMacLaunchdPlist("/repo");
      expect(plist).toContain("dev.hapsu.harness.seed-posthog");
      expect(plist).toContain("HAPSU_NO_STORED_AUTH");
    } finally {
      if (prevStateDir === undefined) delete process.env.HAPSU_HARNESS_STATE_DIR;
      else process.env.HAPSU_HARNESS_STATE_DIR = prevStateDir;
      if (prevWriteKey === undefined) delete process.env.HAPSU_HARNESS_POSTHOG_SEEDED_WRITE_KEY;
      else process.env.HAPSU_HARNESS_POSTHOG_SEEDED_WRITE_KEY = prevWriteKey;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
