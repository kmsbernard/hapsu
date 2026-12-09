import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireSeedDayLock, readSeedLedger, writeSeedLedgerRecord } from "../cli/ledger.ts";
import { runCheckB } from "../import/check-b.ts";
import { runSeedCommand } from "../import/seed.ts";
import {
  DEFAULT_SEED as DEFAULT_V1_SEED,
  generatePostHogSeedSlice,
  deterministicUuid as nodeDeterministicUuid,
} from "../import/seed-posthog.ts";
import {
  buildSyntheticPostHogExportLines,
  createPostHogImportSpec,
  POSTHOG_DEFAULT_SEED_V2,
} from "../services/posthog/import.ts";
import { deterministicUuidPure } from "../services/posthog/import-spec.ts";

function makeSeededStateDir(): {
  dir: string;
  cleanup: () => void;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-h6a-test-"));
  fs.writeFileSync(
    path.join(dir, "projects.json"),
    JSON.stringify({
      version: 1,
      projects: [
        {
          service: "posthog",
          role: "seeded",
          host: "https://us.i.posthog.example.test",
          export_host: "https://us.posthog.example.test",
          project_id: "777001",
        },
      ],
    }),
    "utf8",
  );
  const credPath = path.join(dir, "credentials.env");
  fs.writeFileSync(
    credPath,
    [
      "HAPSU_HARNESS_POSTHOG_SEEDED_WRITE_KEY=phc_FAKE_SEEDED_KEY",
      "HAPSU_HARNESS_POSTHOG_SEEDED_API_KEY=phx_FAKE_SEEDED_API_KEY",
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

describe("H6a PostHog ImportSpec & Check B (§9.2, §9.4)", () => {
  it("keeps pure SHA-256 deterministicUuidPure bit-identical to Node crypto deterministicUuid", () => {
    for (const [ver, seed, day, label] of [
      ["v1", "hapsu-seed-v1", "2026-12-05", "seed_marker"],
      ["v1", "hapsu-seed-v1", "2026-12-05", "anon_track"],
      ["v2", POSTHOG_DEFAULT_SEED_V2, "2026-12-05", "unicode_track"],
    ] as const) {
      expect(deterministicUuidPure(ver, seed, day, label)).toBe(
        nodeDeterministicUuid(ver, seed, day, label),
      );
    }

    // Pure v1 slice matches H0's generatePostHogSeedSlice UUID-for-UUID.
    const spec = createPostHogImportSpec();
    const h0 = generatePostHogSeedSlice({ day: "2026-12-05", seed: DEFAULT_V1_SEED });
    const pureV1 = spec.computeExpectedSlice({
      generatorVersion: "v1",
      seed: DEFAULT_V1_SEED,
      day: "2026-12-05",
    });
    expect(pureV1.expectedEventIds).toEqual(h0.events.map((e) => e.uuid));
    expect(pureV1.markerEventId).toBe(h0.markerEventId);
  });

  it("exposes exact PostHog CLI command templates and stagingPrefix", () => {
    const spec = createPostHogImportSpec();
    expect(spec.cli.run({ from: "2026-12-05", to: "2026-12-05" })).toEqual([
      "import",
      "posthog",
      "--from",
      "2026-12-05",
      "--to",
      "2026-12-05",
    ]);
    expect(spec.cli.verify()).toEqual(["import", "posthog", "--verify"]);
    expect(spec.cli.rerun({ from: "2026-12-05", to: "2026-12-05" })).toEqual([
      "import",
      "posthog",
      "--from",
      "2026-12-05",
      "--to",
      "2026-12-05",
      "--no-watermark",
    ]);
    expect(spec.stagingPrefix).toBe("import/staging/");
  });

  it("returns BLOCKED_STALE_SEED before Day 1 closes and PASSES full Check B round-trip once closed", async () => {
    const tmp = makeSeededStateDir();
    const prevEnv = process.env.HAPSU_HARNESS_STATE_DIR;
    process.env.HAPSU_HARNESS_STATE_DIR = tmp.dir;

    try {
      // The committed mirror's day set is 2026-12-05 and 2026-12-07. seed-age
      // compares that set, then ages the latest closed day.
      writeSeedLedgerRecord(tmp.dir, "posthog", {
        day: "2026-12-05",
        generator_version: "v2",
        seed: POSTHOG_DEFAULT_SEED_V2,
        seeded_at: "2026-12-05T12:00:00.000Z",
        event_count: 9,
        marker_event_id: deterministicUuidPure(
          "v2",
          POSTHOG_DEFAULT_SEED_V2,
          "2026-12-05",
          "seed_marker",
        ),
      });
      writeSeedLedgerRecord(tmp.dir, "posthog", {
        day: "2026-12-07",
        generator_version: "v2",
        seed: POSTHOG_DEFAULT_SEED_V2,
        seeded_at: "2026-12-07T03:30:00.000Z",
        event_count: 9,
        marker_event_id: deterministicUuidPure(
          "v2",
          POSTHOG_DEFAULT_SEED_V2,
          "2026-12-07",
          "seed_marker",
        ),
      });

      const spec = createPostHogImportSpec({ pollIntervalMs: 0 });

      // 1. On 2026-12-06 (only 1 day later): BLOCKED_STALE_SEED, zero network calls!
      let fetchCalled = false;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        fetchCalled = true;
        return new Response("", { status: 200 });
      });
      const early = await runCheckB(spec, { now: new Date("2026-12-06T12:00:00.000Z") });
      expect(early.verdict).toBe("BLOCKED_STALE_SEED");
      // Newest seeded day is 2026-12-07, readable 72h after that day starts.
      expect(early.detail).toContain("2026-12-10");
      expect(fetchCalled).toBe(false);

      // 2. On 2026-12-08 (closed day readable!): full File Download Batch Export gzipped JSONL round-trip -> PASS!
      const exportLines = buildSyntheticPostHogExportLines({
        generatorVersion: "v2",
        seed: POSTHOG_DEFAULT_SEED_V2,
        day: "2026-12-05",
        now: new Date("2026-12-05T12:00:00.000Z"),
      });
      const gzBody = zlib.gzipSync(Buffer.from(`${exportLines.join("\n")}\n`, "utf8"));

      vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const u = String(url);
        if (init?.method === "POST" && u.endsWith("/file_download_batch_exports/")) {
          return new Response(JSON.stringify({ id: "exp-run-1" }), { status: 202 });
        }
        if (u.endsWith("/file_download_batch_exports/exp-run-1/")) {
          return new Response(JSON.stringify({ status: "Completed", files: ["part-0.jsonl.gz"] }), {
            status: 200,
          });
        }
        if (u.includes("/download/?file=part-0.jsonl.gz")) {
          return new Response(gzBody, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      });

      const ok = await runCheckB(spec, { now: new Date("2026-12-08T12:00:00.000Z") });
      expect(ok.verdict).toBe("PASS");
      expect(ok.expectedEventCount).toBe(9);
      expect(ok.importedEventCount).toBe(9);
      expect(ok.importedEdgeCount).toBe(2); // identify + alias
      expect(ok.missingEventIds).toEqual([]);
      expect(ok.extraEventIds).toEqual([]);

      // 3. 401 -> BLOCKED_CREDENTIALS, 429 -> BLOCKED_RATE_LIMIT
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("no auth", { status: 401 }));
      const authBlocked = await runCheckB(spec, { now: new Date("2026-12-08T12:00:00.000Z") });
      expect(authBlocked.verdict).toBe("BLOCKED_CREDENTIALS");

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response("slow down", { status: 429 }),
      );
      const rateBlocked = await runCheckB(spec, { now: new Date("2026-12-08T12:00:00.000Z") });
      expect(rateBlocked.verdict).toBe("BLOCKED_RATE_LIMIT");
    } finally {
      if (prevEnv === undefined) delete process.env.HAPSU_HARNESS_STATE_DIR;
      else process.env.HAPSU_HARNESS_STATE_DIR = prevEnv;
      tmp.cleanup();
    }
  });

  it("dispatches `pnpm harness seed` through CheckableImportSpec (v2 on render) with midnight, phx_, and idempotency guards", async () => {
    const tmp = makeSeededStateDir();
    const saved = new Map<string, string | undefined>();
    saved.set("HAPSU_HARNESS_STATE_DIR", process.env.HAPSU_HARNESS_STATE_DIR);
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("HAPSU_HARNESS_POSTHOG_")) {
        saved.set(k, process.env[k]);
        delete process.env[k];
      }
    }
    process.env.HAPSU_HARNESS_STATE_DIR = tmp.dir;

    try {
      // Unknown service -> exit 1; UNAVAILABLE service -> exit 2.
      expect(await runSeedCommand(["unknown-svc"])).toBe(1);
      expect(await runSeedCommand(["segment"])).toBe(2);

      // Midnight guard blocks within 10 min of UTC midnight.
      expect(await runSeedCommand(["posthog"], { now: new Date("2026-12-07T00:05:00.000Z") })).toBe(
        2,
      );

      // Dry-run works offline with v2.
      expect(
        await runSeedCommand(["posthog", "--dry-run"], {
          now: new Date("2026-12-07T03:30:00.000Z"),
        }),
      ).toBe(0);

      // Live mocked delivery uses v2 (`posthogManifest.wire.render`, 9 events) and substitutes real write key.
      const capturedBodies: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        capturedBodies.push(String(init?.body ?? ""));
        return new Response(JSON.stringify({ status: "Ok" }), { status: 200 });
      });

      const code = await runSeedCommand(["posthog"], {
        now: new Date("2026-12-07T03:30:00.000Z"),
      });
      expect(code).toBe(0);
      expect(capturedBodies).toHaveLength(1);
      const sent = JSON.parse(capturedBodies[0] as string) as {
        api_key: string;
        batch: { uuid: string; properties: { $lib?: string } }[];
      };
      expect(sent.api_key).toBe("phc_FAKE_SEEDED_KEY");
      expect(sent.batch).toHaveLength(9);
      expect(sent.batch[0]?.properties.$lib).toBe("posthog-python");

      // Ledger records v2 receipt and second run is idempotent (ALREADY_SEEDED, 0 extra network calls).
      const ledger = readSeedLedger(tmp.dir, "posthog");
      expect(ledger.days["2026-12-07"]).toMatchObject({
        day: "2026-12-07",
        generator_version: "v2",
        seed: POSTHOG_DEFAULT_SEED_V2,
        event_count: 9,
      });
      const secondCode = await runSeedCommand(["posthog"], {
        now: new Date("2026-12-07T04:00:00.000Z"),
      });
      expect(secondCode).toBe(0);
      expect(capturedBodies).toHaveLength(1);

      // Same-version --force re-sends the identical deterministic slice.
      const sameVersionForce = await runSeedCommand(["posthog", "--force"], {
        now: new Date("2026-12-07T04:05:00.000Z"),
      });
      expect(sameVersionForce).toBe(0);
      expect(capturedBodies).toHaveLength(2);
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      tmp.cleanup();
    }
  });

  it("blocks flag typos, incompatible cross-version --force, overlapping sends, personal keys, bad origins, redirects, and preserves status on body-drain errors", async () => {
    const tmp = makeSeededStateDir();
    const saved = new Map<string, string | undefined>();
    saved.set("HAPSU_HARNESS_STATE_DIR", process.env.HAPSU_HARNESS_STATE_DIR);
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("HAPSU_HARNESS_POSTHOG_")) {
        saved.set(k, process.env[k]);
        delete process.env[k];
      }
    }
    process.env.HAPSU_HARNESS_STATE_DIR = tmp.dir;
    const noon = new Date("2026-12-07T12:00:00.000Z");

    try {
      let fetchCalls = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        fetchCalls++;
        return new Response(JSON.stringify({ status: "Ok" }), { status: 200 });
      });

      // 1. Unknown flag typo (`--dryrun`) & extra positional fail with exit 1, 0 sends, 0 ledger writes.
      expect(await runSeedCommand(["posthog", "--dryrun"], { now: noon })).toBe(1);
      expect(await runSeedCommand(["posthog", "extra"], { now: noon })).toBe(1);
      expect(fetchCalls).toBe(0);
      expect(readSeedLedger(tmp.dir, "posthog").days["2026-12-07"]).toBeUndefined();

      // 2. Personal API key (`phx_...`) is refused with exit 2 and 0 sends.
      process.env.HAPSU_HARNESS_POSTHOG_SEEDED_WRITE_KEY = "phx_PERSONAL_KEY_MUST_FAIL";
      expect(await runSeedCommand(["posthog"], { now: noon })).toBe(2);
      expect(fetchCalls).toBe(0);
      delete process.env.HAPSU_HARNESS_POSTHOG_SEEDED_WRITE_KEY;

      // 3. Incompatible cross-version --force (v1 recorded, CLI runs v2) is blocked (exit 2, 0 sends, v1 receipt intact).
      const v1Record = {
        day: "2026-12-05",
        generator_version: "v1",
        seed: DEFAULT_V1_SEED,
        event_count: 10,
        seeded_at: "2026-12-05T12:00:00.000Z",
        marker_event_id: deterministicUuidPure("v1", DEFAULT_V1_SEED, "2026-12-05", "seed_marker"),
      };
      writeSeedLedgerRecord(tmp.dir, "posthog", v1Record);
      expect(
        await runSeedCommand(["posthog", "--force"], { now: new Date("2026-12-05T13:00:00.000Z") }),
      ).toBe(2);
      expect(fetchCalls).toBe(0);
      expect(readSeedLedger(tmp.dir, "posthog").days["2026-12-05"]).toEqual(v1Record);

      // 4. Overlapping concurrent invocations for the same day only allow 1 send; the second is BLOCKED_ENV (exit 2).
      let releaseFetch!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseFetch = resolve;
      });
      const seenRedirectModes: (string | undefined)[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        fetchCalls++;
        seenRedirectModes.push(init?.redirect);
        await gate;
        return new Response(JSON.stringify({ status: "Ok" }), { status: 200 });
      });
      const p1 = runSeedCommand(["posthog"], { now: noon });
      const p2 = runSeedCommand(["posthog"], { now: noon });
      releaseFetch();
      const [c1, c2] = await Promise.all([p1, p2]);
      expect([c1, c2].sort()).toEqual([0, 2]);
      expect(fetchCalls).toBe(1);
      expect(seenRedirectModes).toEqual(["manual"]);

      // 5. Redirect responses (302) are rejected with BLOCKED_ENV (exit 2).
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response("", { status: 302, headers: { location: "https://evil.invalid/" } }),
      );
      expect(await runSeedCommand(["posthog"], { now: new Date("2026-12-08T12:00:00.000Z") })).toBe(
        2,
      );

      // 6. Body-read failure on HTTP 429 or 403 preserves BLOCKED_* (exit 2, not FAIL/1).
      for (const status of [429, 403] as const) {
        const brokenRes = {
          status,
          ok: false,
          type: "basic",
          text: async () => {
            throw new Error("simulated stream disconnect");
          },
        } as unknown as Response;
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(brokenRes);
        expect(
          await runSeedCommand(["posthog"], { now: new Date("2026-12-09T12:00:00.000Z") }),
        ).toBe(2);
      }

      // 7. Malformed non-origin hosts (query, path, http, credentials) are rejected with exit 2 and 0 sends.
      let badOriginFetches = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        badOriginFetches++;
        return new Response("ok", { status: 200 });
      });
      for (const badHost of [
        "https://unit.invalid?region=us",
        "https://unit.invalid/subpath",
        "https://unit.invalid#frag",
        "http://unit.invalid",
        "https://user:pass@unit.invalid",
      ]) {
        fs.writeFileSync(
          path.join(tmp.dir, "projects.json"),
          JSON.stringify({
            version: 1,
            projects: [
              {
                service: "posthog",
                role: "seeded",
                host: badHost,
                project_id: "777001",
              },
            ],
          }),
          "utf8",
        );
        expect(
          await runSeedCommand(["posthog"], { now: new Date("2026-12-10T12:00:00.000Z") }),
        ).toBe(2);
      }
      expect(badOriginFetches).toBe(0);
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      tmp.cleanup();
    }
  });

  it("keeps seed-day locks fail-closed across delays, ownership-safe on release, and blocks concurrent reclaimers on abandoned/corrupt reservations", async () => {
    const tmp = makeSeededStateDir();
    const saved = new Map<string, string | undefined>();
    saved.set("HAPSU_HARNESS_STATE_DIR", process.env.HAPSU_HARNESS_STATE_DIR);
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("HAPSU_HARNESS_POSTHOG_")) {
        saved.set(k, process.env[k]);
        delete process.env[k];
      }
    }
    process.env.HAPSU_HARNESS_STATE_DIR = tmp.dir;

    try {
      // 1. Live owner stays exclusive even after mtime exceeds 5 minutes (e.g. delay or suspension).
      const lock1 = acquireSeedDayLock(tmp.dir, "posthog", "2026-12-11");
      if (!lock1.acquired) throw new Error("expected lock1 to succeed");
      const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000);
      fs.utimesSync(lock1.lockPath, tenMinAgo, tenMinAgo);
      expect(acquireSeedDayLock(tmp.dir, "posthog", "2026-12-11").acquired).toBe(false);

      // 2. Ownership-safe release: if another owner holds the lock path, releasing lock1 must NOT
      // delete lock2 or allow a third caller in.
      fs.unlinkSync(lock1.lockPath);
      const lock2 = acquireSeedDayLock(tmp.dir, "posthog", "2026-12-11");
      if (!lock2.acquired) throw new Error("expected lock2 to succeed");
      lock1.release();
      expect(fs.existsSync(lock2.lockPath)).toBe(true);
      expect(acquireSeedDayLock(tmp.dir, "posthog", "2026-12-11").acquired).toBe(false);
      lock2.release();
      expect(fs.existsSync(lock2.lockPath)).toBe(false);

      // 3. Abandoned dead-PID reservation & corrupt reservation: NEVER auto-unlinked; two concurrent
      // callers both fail closed with BLOCKED_ENV (exit 2) and 0 fetches.
      let fetchCalls = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        fetchCalls++;
        return new Response(JSON.stringify({ status: "Ok" }), { status: 200 });
      });

      const deadLockPath = path.join(tmp.dir, "ledger", "seed-posthog-2026-12-12.lock");
      fs.mkdirSync(path.dirname(deadLockPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        deadLockPath,
        `${JSON.stringify({ pid: 999_999, token: "dead-owner", acquired_at: "2026-12-12T01:00:00.000Z" })}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      fs.utimesSync(deadLockPath, tenMinAgo, tenMinAgo);

      const [r1, r2] = await Promise.all([
        runSeedCommand(["posthog"], { now: new Date("2026-12-12T12:00:00.000Z") }),
        runSeedCommand(["posthog"], { now: new Date("2026-12-12T12:00:00.000Z") }),
      ]);
      expect([r1, r2]).toEqual([2, 2]);
      expect(fetchCalls).toBe(0);
      expect(fs.existsSync(deadLockPath)).toBe(true);

      const corruptLockPath = path.join(tmp.dir, "ledger", "seed-posthog-2026-12-13.lock");
      fs.writeFileSync(corruptLockPath, "not-valid-json", { encoding: "utf8", mode: 0o600 });
      fs.utimesSync(corruptLockPath, tenMinAgo, tenMinAgo);
      const [c1, c2] = await Promise.all([
        runSeedCommand(["posthog"], { now: new Date("2026-12-13T12:00:00.000Z") }),
        runSeedCommand(["posthog"], { now: new Date("2026-12-13T12:00:00.000Z") }),
      ]);
      expect([c1, c2]).toEqual([2, 2]);
      expect(fetchCalls).toBe(0);
      expect(fs.existsSync(corruptLockPath)).toBe(true);
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      tmp.cleanup();
    }
  });
});
