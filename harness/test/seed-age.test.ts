import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  appendSeedObservation,
  BLOCKED_STALE_SEED_SUSPECTED,
  effectiveObservedHorizon,
  evaluateSeedAge,
  loadSeedAge,
  observedHorizonDays,
  POSTHOG_SEED_AGE_PROFILE,
  POSTHOG_SEED_HORIZON_ASSUMPTION,
  POSTHOG_SEED_MEASURED_READS,
  parseSeedObservations,
  runSeedAge,
  type SeedHorizonAssumption,
  verdictWhenCheckDFails,
} from "../import/seed-age.ts";
import { MIXPANEL_SEED_AGE_PROFILE } from "../services/mixpanel/import.ts";
import { seedAgeProfileFor } from "../services/seed-age-profiles.ts";

const MEASURED: SeedHorizonAssumption = {
  days: 365,
  measured: true,
  source: "injected measured horizon",
};
const HORIZON = MEASURED.days;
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
  it("keeps 365 as an unverified retention assumption, not the readable horizon", () => {
    expect(POSTHOG_SEED_HORIZON_ASSUMPTION.days).toBe(365);
    expect(POSTHOG_SEED_HORIZON_ASSUMPTION.measured).toBe(false);
    expect(POSTHOG_SEED_HORIZON_ASSUMPTION.source).toContain(
      "https://posthog.com/docs/data/events-retention",
    );
    expect(POSTHOG_SEED_HORIZON_ASSUMPTION.source).toContain("not the readableDays window");
    expect(observedHorizonDays(POSTHOG_SEED_MEASURED_READS)).toBe(3);
    expect(effectiveObservedHorizon()).toBe(3);
  });

  it("does not block at the unverified assumption, and prints horizon unverified", () => {
    const result = evaluateSeedAge({
      now: shift(DAY, POSTHOG_SEED_HORIZON_ASSUMPTION.days - 1),
      ledgerText: oneDay,
    });
    expect(result.verdict).toBe("PASS");
    expect(result.horizonMeasured).toBe(false);
    expect(result.daysRemaining).toBeNull();
    expect(result.observedHorizonDays).toBe(3);
    expect(result.unverifiedLine).toContain("horizon unverified");
    expect(result.detail).toContain("horizon unverified");
    expect(result.line).toContain("days_remaining=none");
  });

  it("passes at a measured horizon - 2 days", () => {
    const result = evaluateSeedAge({
      now: shift(DAY, HORIZON - 2),
      ledgerText: oneDay,
      horizon: MEASURED,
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
    expect(result.unverifiedLine).toBeNull();
  });

  it("returns BLOCKED_STALE_SEED at a measured horizon - 1 day", () => {
    const result = evaluateSeedAge({
      now: shift(DAY, HORIZON - 1),
      ledgerText: oneDay,
      horizon: MEASURED,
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
    });
    expect(result.verdict).toBe("BLOCKED_STALE_SEED");
    expect(result.reason).toBe("unparseable_ledger");
    expect(result.line).not.toContain(SECRET);
    expect(result.detail).not.toContain(SECRET);
  });

  it("fails closed when the ledger declares another service and does not print it", () => {
    const wrongService = JSON.stringify({
      version: 1,
      service: "mixpanel",
      days: { "2027-02-14": dayEntry("2027-02-14") },
      token: SECRET,
    });
    const result = evaluateSeedAge({
      now: new Date("2027-02-17T18:30:54.000Z"),
      ledgerText: wrongService,
      service: "posthog",
    });
    expect(result.ok).toBe(false);
    expect(result.verdict).toBe("BLOCKED_STALE_SEED");
    expect(result.reason).toBe("service_mismatch");
    expect(result.day).toBeNull();
    expect(result.line).toContain("reason=service_mismatch");
    expect(result.line).not.toContain("mixpanel");
    expect(result.detail).not.toContain("mixpanel");
    expect(result.line).not.toContain(SECRET);
    expect(result.detail).not.toContain(SECRET);

    const secretService = JSON.stringify({
      version: 1,
      service: SECRET,
      days: { [DAY]: dayEntry(DAY) },
    });
    const leakedCheck = evaluateSeedAge({
      now: new Date("2026-12-08T18:30:54.000Z"),
      ledgerText: secretService,
      service: "posthog",
    });
    expect(leakedCheck.reason).toBe("service_mismatch");
    expect(leakedCheck.line).not.toContain(SECRET);
    expect(leakedCheck.detail).not.toContain(SECRET);
  });

  it("fails closed when the ledger omits the service field", () => {
    const missingService = JSON.stringify({
      version: 1,
      days: { [DAY]: dayEntry(DAY) },
    });
    const result = evaluateSeedAge({
      now: new Date("2026-12-08T18:30:54.000Z"),
      ledgerText: missingService,
      service: "posthog",
    });
    expect(result.verdict).toBe("BLOCKED_STALE_SEED");
    expect(result.reason).toBe("unparseable_ledger");
  });

  it("fails closed when the state-directory ledger declares another service", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-seed-age-"));
    try {
      fs.mkdirSync(path.join(dir, "ledger"));
      fs.writeFileSync(
        path.join(dir, "ledger", "seed-posthog.json"),
        JSON.stringify({
          version: 1,
          service: "mixpanel",
          days: { "2027-02-14": dayEntry("2027-02-14", "hapsu-seed-v2") },
        }),
      );
      const result = loadSeedAge({
        service: "posthog",
        now: new Date("2027-02-17T18:30:54.000Z"),
        env: { HAPSU_HARNESS_STATE_DIR: dir },
      });
      expect(result.ok).toBe(false);
      expect(result.verdict).toBe("BLOCKED_STALE_SEED");
      expect(result.reason).toBe("service_mismatch");
      expect(result.day).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not leak non-day fields from the ledger on PASS", () => {
    const runtime = ledger(
      {
        [DAY]: {
          day: DAY,
          generator_version: "v9",
          seed: SECRET,
          marker_event_id: SECRET,
        },
      },
      { token: SECRET },
    );
    const result = evaluateSeedAge({
      now: new Date("2026-12-08T18:30:54.000Z"),
      ledgerText: runtime,
    });
    expect(result.verdict).toBe("PASS");
    expect(result.day).toBe(DAY);
    expect(result.ageDays).toBe(3);
    expect(result.daysRemaining).toBeNull();
    expect(result.unverifiedLine).toContain("horizon unverified");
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
    });
    expect(measured.verdict).toBe("PASS");
    expect(measured.day).toBe("2026-12-05");
    expect(measured.ageDays).toBe(3);
    expect(measured.daysRemaining).toBeNull();
    expect(measured.observedHorizonDays).toBe(3);
    expect(measured.unverifiedLine).toContain("horizon unverified");

    const closed = evaluateSeedAge({
      now: new Date("2026-12-10T00:00:00.000Z"),
      ledgerText: both,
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
    });
    expect(result.verdict).toBe("BLOCKED_STALE_SEED");
    expect(result.reason).toBe("not_closed");
    expect(result.detail).toContain("2026-12-10");
  });

  it("loads any seeded ledger from the state directory without a committed mirror", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-seed-age-"));
    try {
      fs.mkdirSync(path.join(dir, "ledger"));
      const customDay = "2027-02-14";
      fs.writeFileSync(
        path.join(dir, "ledger", "seed-posthog.json"),
        ledger({ [customDay]: dayEntry(customDay, "hapsu-seed-v2") }),
      );
      const result = loadSeedAge({
        now: new Date("2027-02-17T18:30:54.000Z"),
        env: { HAPSU_HARNESS_STATE_DIR: dir },
      });
      expect(result.verdict).toBe("PASS");
      expect(result.day).toBe(customDay);
      expect(result.ageDays).toBe(3);
      expect(result.daysRemaining).toBeNull();
      expect(result.unverifiedLine).toContain("horizon unverified");
      expect(result.observedHorizonDays).toBe(3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when the state-directory ledger is missing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-seed-age-"));
    try {
      const result = loadSeedAge({
        now: new Date("2026-12-08T18:30:54.000Z"),
        env: { HAPSU_HARNESS_STATE_DIR: dir },
      });
      expect(result.verdict).toBe("BLOCKED_STALE_SEED");
      expect(result.reason).toBe("missing_ledger");
      expect(result.unverifiedLine).toContain("horizon unverified");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the oldest PASS age as the observed horizon", () => {
    expect(
      observedHorizonDays([
        { day: "2026-12-05", ageDays: 3, verdict: "PASS" },
        { day: "2026-12-05", ageDays: 5, verdict: "PASS" },
        { day: "2026-12-05", ageDays: 10, verdict: "FAIL" },
      ]),
    ).toBe(5);
    expect(observedHorizonDays([{ day: "2026-12-05", ageDays: 9, verdict: "FAIL" }])).toBeNull();
    const log = appendSeedObservation(
      appendSeedObservation("", { day: "2026-12-05", ageDays: 4, verdict: "PASS" }),
      { day: "2026-12-07", ageDays: 8, verdict: "FAIL" },
    );
    expect(log).not.toContain(SECRET);
    const parsed = parseSeedObservations(`${log}not-json\n`);
    expect(parsed.skippedLines).toBe(1);
    expect(parsed.observations).toEqual([
      { day: "2026-12-05", ageDays: 4, verdict: "PASS" },
      { day: "2026-12-07", ageDays: 8, verdict: "FAIL" },
    ]);
    expect(effectiveObservedHorizon(parsed.observations)).toBe(4);
  });

  it("labels a fresh seed whose Check D failed, and leaves an already-stale seed alone", () => {
    const fresh = evaluateSeedAge({
      now: new Date("2026-12-08T18:30:54.000Z"),
      ledgerText: oneDay,
    });
    expect(fresh.verdict).toBe("PASS");
    expect(
      verdictWhenCheckDFails({
        seedAgeOk: fresh.ok,
        seedAgeDetail: fresh.detail,
        checkVerdict: "FAIL",
        seedReadFailed: true,
      }),
    ).toBe(BLOCKED_STALE_SEED_SUSPECTED);
    // A failure before any seed read (cf_init, wait_tables, teardown) stays FAIL (#114).
    expect(
      verdictWhenCheckDFails({
        seedAgeOk: fresh.ok,
        seedAgeDetail: fresh.detail,
        checkVerdict: "FAIL",
        seedReadFailed: false,
      }),
    ).toBe("FAIL");
    expect(
      verdictWhenCheckDFails({
        seedAgeOk: fresh.ok,
        seedAgeDetail: fresh.detail,
        checkVerdict: "PASS",
        seedReadFailed: true,
      }),
    ).toBe("PASS");

    const stale = evaluateSeedAge({
      now: shift(DAY, HORIZON - 1),
      ledgerText: oneDay,
      horizon: MEASURED,
    });
    expect(stale.verdict).toBe("BLOCKED_STALE_SEED");
    expect(
      verdictWhenCheckDFails({
        seedAgeOk: stale.ok,
        seedAgeDetail: stale.detail,
        checkVerdict: "FAIL",
        seedReadFailed: true,
      }),
    ).toBe("FAIL");
    expect(
      verdictWhenCheckDFails({
        seedAgeOk: stale.ok,
        seedAgeDetail: stale.detail,
        checkVerdict: "BLOCKED_STALE_SEED",
        seedReadFailed: true,
      }),
    ).toBe("BLOCKED_STALE_SEED");
  });
});

describe("seed age per service (no PostHog evidence in another service)", () => {
  const mixpanelLedger = JSON.stringify({
    version: 1,
    service: "mixpanel",
    days: { [DAY]: dayEntry(DAY, "hapsu-mixpanel-seed-v1") },
  });

  function withStateDir<T>(files: Record<string, string>, run: (dir: string) => T): T {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-seed-age-svc-"));
    try {
      for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), text);
      }
      return run(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  function captureStdout(run: () => number): { code: number; out: string } {
    const chunks: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = run();
      return { code, out: chunks.join("") };
    } finally {
      process.stdout.write = original;
    }
  }

  it("gives Mixpanel no observed horizon and its own assumption source", () => {
    const result = evaluateSeedAge({
      now: shift(DAY, 4),
      ledgerText: mixpanelLedger,
      service: "mixpanel",
      horizon: MIXPANEL_SEED_AGE_PROFILE.horizon,
      measuredReads: MIXPANEL_SEED_AGE_PROFILE.measuredReads,
      observations: [],
    });
    expect(result.verdict).toBe("PASS");
    expect(result.observedHorizonDays).toBeNull();
    expect(result.line).toContain("horizon_days=none");
    expect(result.unverifiedLine).not.toContain("posthog.com");
    // PostHog keeps its own measured age-3 read.
    expect(effectiveObservedHorizon([], POSTHOG_SEED_AGE_PROFILE.measuredReads)).toBe(3);
    expect(effectiveObservedHorizon([], MIXPANEL_SEED_AGE_PROFILE.measuredReads)).toBeNull();
  });

  it("looks the profile up per service and refuses a service without one", () => {
    expect(seedAgeProfileFor("posthog")).toBe(POSTHOG_SEED_AGE_PROFILE);
    expect(seedAgeProfileFor("mixpanel")).toBe(MIXPANEL_SEED_AGE_PROFILE);
    expect(seedAgeProfileFor("segment")).toBeNull();
    expect(seedAgeProfileFor("constructor")).toBeNull();
  });

  it("runs `seed-age --service mixpanel` with Mixpanel's profile, not PostHog's", () => {
    withStateDir({ "ledger/seed-mixpanel.json": mixpanelLedger }, (dir) => {
      const previous = process.env.HAPSU_HARNESS_STATE_DIR;
      process.env.HAPSU_HARNESS_STATE_DIR = dir;
      try {
        const { code, out } = captureStdout(() =>
          runSeedAge(["--service", "mixpanel"], seedAgeProfileFor),
        );
        expect(code).toBe(0);
        expect(out).toContain("service=mixpanel");
        expect(out).toContain("horizon_days=none");
        expect(out).not.toContain("posthog.com");
        // Without a profile lookup only PostHog is known, so another service is refused.
        expect(runSeedAge(["--service", "mixpanel"])).toBe(1);
      } finally {
        if (previous === undefined) delete process.env.HAPSU_HARNESS_STATE_DIR;
        else process.env.HAPSU_HARNESS_STATE_DIR = previous;
      }
    });
  });

  it("computes a Mixpanel observation's horizon from the Mixpanel log alone", () => {
    withStateDir(
      {
        "seed-age.json": JSON.stringify({ day: DAY, ageDays: 2, ok: true }),
        "report.json": JSON.stringify({ verdict: "PASS" }),
      },
      (dir) => {
        const args = (service: string, log: string) => [
          "observe",
          "--service",
          service,
          "--seed-age-json",
          path.join(dir, "seed-age.json"),
          "--report",
          path.join(dir, "report.json"),
          "--log",
          path.join(dir, log),
        ];
        const mixpanel = captureStdout(() =>
          runSeedAge(args("mixpanel", "mixpanel.jsonl"), seedAgeProfileFor),
        );
        expect(mixpanel.code).toBe(0);
        // Age 2 is the only Mixpanel evidence; PostHog's age-3 read must not show up.
        expect(mixpanel.out).toContain("observed_horizon_days=2");
        const posthog = captureStdout(() =>
          runSeedAge(args("posthog", "posthog.jsonl"), seedAgeProfileFor),
        );
        expect(posthog.out).toContain("observed_horizon_days=3");
        expect(
          fs.readFileSync(path.join(dir, "mixpanel.jsonl"), "utf8").trim().split("\n"),
        ).toHaveLength(1);
      },
    );
  });
});
