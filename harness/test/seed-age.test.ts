import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  addUtcDays,
  evaluateSeedAge,
  loadSeedAge,
  POSTHOG_SEED_READABLE_HORIZON_DAYS,
  seedMirrorPath,
} from "../import/seed-age.ts";

const HORIZON = POSTHOG_SEED_READABLE_HORIZON_DAYS;
const DAY = "2026-12-05";
const SECRET = "SECRET_MARKER_DO_NOT_PRINT";

function shift(day: string, days: number): Date {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

function ledger(days: Record<string, object>, extra?: Record<string, unknown>): string {
  return JSON.stringify({ version: 1, service: "posthog", days, ...extra });
}

function dayEntry(day: string, seed = "hapsu-seed-v1"): object {
  return { day, generator_version: "v1", seed };
}

const oneDay = ledger({ [DAY]: dayEntry(DAY) });

describe("seed age", () => {
  it("locks the provisional horizon at the documented free-plan retention", () => {
    expect(POSTHOG_SEED_READABLE_HORIZON_DAYS).toBe(365);
    expect(addUtcDays(DAY, HORIZON - 1)).toBe("2027-12-04");
    expect(addUtcDays("2026-12-07", HORIZON - 1)).toBe("2027-12-06");
  });

  it("passes at horizon - 2 days", () => {
    const result = evaluateSeedAge({
      now: shift(DAY, HORIZON - 2),
      ledgerText: oneDay,
      mirrorText: oneDay,
    });
    expect(result.ok).toBe(true);
    expect(result.verdict).toBe("PASS");
    expect(result.reason).toBe("ok");
    expect(result.day).toBe(DAY);
    expect(result.ageDays).toBe(HORIZON - 2);
    expect(result.daysRemaining).toBe(1);
    expect(result.line).toContain(`age_days=${HORIZON - 2}`);
    expect(result.line).toContain("days_remaining=1");
    expect(result.line).toContain("verdict=PASS");
    expect(result.line).not.toContain("reason=");
  });

  it("returns BLOCKED_STALE_SEED at horizon - 1 day", () => {
    const result = evaluateSeedAge({
      now: shift(DAY, HORIZON - 1),
      ledgerText: oneDay,
      mirrorText: oneDay,
    });
    expect(result.ok).toBe(false);
    expect(result.verdict).toBe("BLOCKED_STALE_SEED");
    expect(result.reason).toBe("stale");
    expect(result.ageDays).toBe(HORIZON - 1);
    expect(result.daysRemaining).toBe(0);
    expect(result.line).toContain("verdict=BLOCKED_STALE_SEED");
    expect(result.line).toContain("reason=stale");
    expect(result.line).toContain(`day=${DAY}`);
  });

  it("fails closed when the ledger is missing", () => {
    const result = evaluateSeedAge({
      now: new Date("2026-12-08T18:30:00.000Z"),
      ledgerText: null,
      mirrorText: oneDay,
    });
    expect(result.verdict).toBe("BLOCKED_STALE_SEED");
    expect(result.reason).toBe("missing_ledger");
    expect(result.day).toBeNull();
    expect(result.ageDays).toBeNull();
    expect(result.line).toContain("day=none");
    expect(result.line).toContain("age_days=none");
    expect(result.line).toContain("days_remaining=none");
  });

  it("fails closed when the ledger is unparseable and does not print it", () => {
    const result = evaluateSeedAge({
      now: new Date("2026-12-08T18:30:00.000Z"),
      ledgerText: `{"token":"${SECRET}"`,
      mirrorText: oneDay,
    });
    expect(result.verdict).toBe("BLOCKED_STALE_SEED");
    expect(result.reason).toBe("unparseable_ledger");
    expect(result.line).not.toContain(SECRET);
    expect(result.detail).not.toContain(SECRET);
  });

  it("fails closed on a mismatched day set and does not print the secret", () => {
    const runtime = ledger(
      { [DAY]: { day: DAY, generator_version: "v1", seed: SECRET } },
      { token: SECRET },
    );
    const mirror = ledger({ "2026-12-06": dayEntry("2026-12-06") });
    const result = evaluateSeedAge({
      now: shift("2026-12-06", HORIZON - 2),
      ledgerText: runtime,
      mirrorText: mirror,
    });
    expect(result.verdict).toBe("BLOCKED_STALE_SEED");
    expect(result.reason).toBe("ledger_mismatch");
    expect(result.line).toContain("runtime_day_count=1");
    expect(result.line).toContain("mirror_day_count=1");
    expect(result.line).toMatch(/runtime_day_sha256=[0-9a-f]{64}/);
    expect(result.line).toMatch(/mirror_day_sha256=[0-9a-f]{64}/);
    expect(result.line).not.toContain(SECRET);
    expect(result.detail).not.toContain(SECRET);
    expect(result.line).not.toContain(DAY);
    expect(result.line).not.toContain("2026-12-06");
  });

  it("passes when non-day fields differ and the day set matches", () => {
    const runtime = ledger({
      [DAY]: {
        day: DAY,
        generator_version: "v9",
        seed: SECRET,
        marker_event_id: SECRET,
      },
    });
    const result = evaluateSeedAge({
      now: new Date("2026-12-08T18:30:54.000Z"),
      ledgerText: runtime,
      mirrorText: oneDay,
    });
    expect(result.verdict).toBe("PASS");
    expect(result.day).toBe(DAY);
    expect(result.ageDays).toBe(3);
    expect(result.daysRemaining).toBe(HORIZON - 1 - 3);
    expect(result.line).not.toContain(SECRET);
    expect(result.detail).not.toContain(SECRET);
  });

  it("ages the latest closed day, which Check D read at age 3", () => {
    const both = ledger({
      "2026-12-05": dayEntry("2026-12-05"),
      "2026-12-07": dayEntry("2026-12-07", "hapsu-seed-v2"),
    });
    const measured = evaluateSeedAge({
      now: new Date("2026-12-08T18:30:54.000Z"),
      ledgerText: both,
      mirrorText: both,
    });
    expect(measured.verdict).toBe("PASS");
    expect(measured.day).toBe("2026-12-05");
    expect(measured.ageDays).toBe(3);
    expect(measured.daysRemaining).toBe(HORIZON - 1 - 3);

    const closed = evaluateSeedAge({
      now: new Date("2026-12-10T00:00:00.000Z"),
      ledgerText: both,
      mirrorText: both,
    });
    expect(closed.verdict).toBe("PASS");
    expect(closed.day).toBe("2026-12-07");
    expect(closed.ageDays).toBe(3);
  });

  it("fails closed before any seeded day has closed", () => {
    const both = ledger({
      "2026-12-05": dayEntry("2026-12-05"),
      "2026-12-07": dayEntry("2026-12-07", "hapsu-seed-v2"),
    });
    const result = evaluateSeedAge({
      now: new Date("2026-12-06T12:00:00.000Z"),
      ledgerText: both,
      mirrorText: both,
    });
    expect(result.verdict).toBe("BLOCKED_STALE_SEED");
    expect(result.reason).toBe("not_closed");
    expect(result.detail).toContain("2026-12-10");
  });

  it("matches the committed PostHog mirror day set", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const text = fs.readFileSync(seedMirrorPath(repoRoot, "posthog"), "utf8");
    const parsed = JSON.parse(text) as { days: Record<string, { day?: string }> };
    expect(Object.keys(parsed.days).sort()).toEqual(["2026-12-05", "2026-12-07"]);
    expect(parsed.days["2026-12-05"]?.day).toBe("2026-12-05");
    expect(parsed.days["2026-12-07"]?.day).toBe("2026-12-07");
  });

  it("loads a matching ledger from the state directory", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-seed-age-"));
    try {
      fs.mkdirSync(path.join(dir, "ledger"));
      const mirrorText = fs.readFileSync(seedMirrorPath(repoRoot, "posthog"), "utf8");
      fs.writeFileSync(path.join(dir, "ledger", "seed-posthog.json"), mirrorText);
      const result = loadSeedAge({
        now: new Date("2026-12-08T18:30:54.000Z"),
        env: { HAPSU_HARNESS_STATE_DIR: dir },
        repoRoot,
      });
      expect(result.verdict).toBe("PASS");
      expect(result.day).toBe("2026-12-05");
      expect(result.ageDays).toBe(3);
      expect(result.daysRemaining).toBe(361);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when the state-directory ledger is missing", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-seed-age-"));
    try {
      const result = loadSeedAge({
        now: new Date("2026-12-08T18:30:54.000Z"),
        env: { HAPSU_HARNESS_STATE_DIR: dir },
        repoRoot,
      });
      expect(result.verdict).toBe("BLOCKED_STALE_SEED");
      expect(result.reason).toBe("missing_ledger");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
