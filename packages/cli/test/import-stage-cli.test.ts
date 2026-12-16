import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type { QueryEngine } from "@hapsu/mcp/src/sql/engine.ts";
import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { parseCatalogCoords, runStageCli } from "../../../apps/jobs/container/src/stage/cli.ts";
import { FileObjectStore } from "../../../apps/jobs/container/src/stage/file-store.ts";
import {
  stageAdvanceWatermarkCommand,
  stageBatchCommand,
  stageCleanupRunCommand,
  stageExportStartCommand,
  stageExportStatusCommand,
  stagePrepareRunCommand,
  stageRefreshLockCommand,
  stageVerifyCommand,
  validateImportParams,
} from "../../../apps/jobs/src/import-commands.ts";
import { classify, parseReport } from "../../../apps/jobs/src/jobs.ts";
import { assertPublicPostHogHost } from "../src/import/posthog-client.ts";
import {
  acquireRunLock,
  isRevenueCatEventName,
  profileKey,
  readImportProfile,
  readVerifyDayBaseline,
  refreshRunLock,
  releaseRunLock,
  runLockKey,
  scopeHash,
  verifyDayKey,
  verifyReportKey,
} from "../src/import/scope.ts";
import {
  estimateWorstCaseImportSteps,
  MAX_ESTIMATED_IMPORT_STEPS,
  splitIntoTargetBatches,
} from "../src/import/window.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

const tempDirs: string[] = [];
async function makeTempDir(prefix = "hapsu-stage-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

interface CliResult {
  readonly code: number;
  readonly raw: string;
  readonly json: Record<string, unknown>;
}

async function execStage(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  deps: Parameters<typeof runStageCli>[2] = {},
): Promise<CliResult> {
  let out = "";
  const code = await runStageCli(argv, env, {
    sleep: async () => {},
    now: () => new Date("2026-06-20T12:00:00Z"),
    ...deps,
    stdout: (text) => {
      out += text;
    },
  });
  const lines = out.trim().split("\n");
  expect(lines).toHaveLength(1);
  return { code, raw: out, json: JSON.parse(lines[0] as string) as Record<string, unknown> };
}

function gzNdjson(rows: readonly Record<string, unknown>[]): Uint8Array {
  const text = `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;
  return new Uint8Array(gzipSync(Buffer.from(text, "utf-8")));
}

function toJobRun(res: CliResult) {
  return {
    exitCode: res.code,
    stdout: res.raw,
    stderrTail: "",
    durationMs: 10,
    timedOut: false,
    reusedContainer: true,
  };
}

describe("shared import scope, batching & host guardrails", () => {
  it("validates public HTTPS PostHog hosts (incl. fc/fd DNS names) and rejects private IPv4/IPv6/local hosts", () => {
    expect(assertPublicPostHogHost("https://us.posthog.com/")).toBe("https://us.posthog.com");
    expect(assertPublicPostHogHost("https://eu.posthog.com")).toBe("https://eu.posthog.com");
    expect(assertPublicPostHogHost("https://posthog.acme.dev")).toBe("https://posthog.acme.dev");
    expect(assertPublicPostHogHost("https://fc-posthog.acme.dev")).toBe(
      "https://fc-posthog.acme.dev",
    );
    expect(assertPublicPostHogHost("https://fdanalytics.example.com")).toBe(
      "https://fdanalytics.example.com",
    );
    for (const bad of [
      "http://localhost:8000",
      "https://localhost",
      "https://localhost.",
      "https://127.0.0.1",
      "https://10.0.0.5",
      "https://172.16.1.2",
      "https://192.168.1.10",
      "https://169.254.169.254",
      "https://100.64.0.1",
      "https://posthog.local",
      "https://posthog.internal",
      "https://metadata.google.internal.",
      "https://[::1]",
      "https://[::]",
      "https://[fc00::1]",
      "https://[fd12:3456::1]",
      "https://[fe80::1]",
      "https://[fe90::1]",
      "https://[::ffff:127.0.0.1]",
      "https://[::ffff:10.0.0.1]",
      "https://[::ffff:169.254.169.254]",
      "http://us.posthog.com",
    ]) {
      expect(() => assertPublicPostHogHost(bad), `expected reject for ${bad}`).toThrow();
    }
  });

  it("splits ranges into disjoint batches and estimates worst-case Workflow steps", () => {
    const batches5 = splitIntoTargetBatches("run-2026", "2025-06-20", "2026-06-17", 5);
    expect(batches5).toHaveLength(73);
    expect(batches5[0]).toMatchObject({
      index: 1,
      batchRunId: "run-2026-b001",
      fromDay: "2025-06-20",
      toDay: "2025-06-24",
      dayCount: 5,
    });
    expect(batches5.at(-1)?.toDay).toBe("2026-06-17");
    expect(estimateWorstCaseImportSteps(batches5)).toBeLessThan(MAX_ESTIMATED_IMPORT_STEPS);

    const batches1 = splitIntoTargetBatches("run-2026", "2025-06-20", "2026-06-17", 1);
    expect(batches1).toHaveLength(363);
    expect(estimateWorstCaseImportSteps(batches1)).toBeGreaterThan(MAX_ESTIMATED_IMPORT_STEPS);
  });

  it("enforces conditional-PUT run lock exclusion, heartbeat refresh, corrupt takeover, and safe release", async () => {
    const dir = await makeTempDir();
    const store = new FileObjectStore(dir);
    const t0 = new Date("2026-06-20T12:00:00Z");

    const first = await acquireRunLock(store, {
      owner: "wf-1",
      runId: "r1",
      now: t0,
      ttlMs: 60_000,
    });
    expect(first.acquired).toBe(true);

    // Different owner blocked while active
    const blocked = await acquireRunLock(store, {
      owner: "wf-2",
      runId: "r2",
      now: new Date(t0.getTime() + 10_000),
      ttlMs: 60_000,
    });
    expect(blocked.acquired).toBe(false);
    if (!blocked.acquired) expect(blocked.holder.owner).toBe("wf-1");

    // Heartbeat refresh extends TTL beyond original expiry
    const hb = await refreshRunLock(store, {
      owner: "wf-1",
      now: new Date(t0.getTime() + 50_000),
      ttlMs: 60_000,
    });
    expect(hb.refreshed).toBe(true);
    // At t0 + 70s (past original 60s TTL), wf-2 is STILL blocked because wf-1 refreshed!
    const stillBlocked = await acquireRunLock(store, {
      owner: "wf-2",
      runId: "r2",
      now: new Date(t0.getTime() + 70_000),
      ttlMs: 60_000,
    });
    expect(stillBlocked.acquired).toBe(false);

    // Non-owner cannot refresh or release
    const wrongRefresh = await refreshRunLock(store, {
      owner: "wf-2",
      now: new Date(t0.getTime() + 70_000),
      ttlMs: 60_000,
    });
    expect(wrongRefresh.refreshed).toBe(false);
    if (!wrongRefresh.refreshed) expect(wrongRefresh.reason).toBe("not_owner");

    const wrongRelease = await releaseRunLock(store, "wf-2");
    expect(wrongRelease).toEqual({ released: false, reason: "not_owner" });

    // Expired lock can be taken over by another owner
    const takeover = await acquireRunLock(store, {
      owner: "wf-2",
      runId: "r2",
      now: new Date(t0.getTime() + 120_000),
      ttlMs: 60_000,
    });
    expect(takeover.acquired).toBe(true);

    // Owner releases cleanly
    const okRelease = await releaseRunLock(store, "wf-2");
    expect(okRelease).toEqual({ released: true, reason: "released" });

    // Corrupt lock object is safely taken over
    await store.put(runLockKey(), "{corrupt-json");
    const recovered = await acquireRunLock(store, {
      owner: "wf-3",
      runId: "r3",
      now: new Date(t0.getTime() + 130_000),
      ttlMs: 60_000,
    });
    expect(recovered.acquired).toBe(true);
  });

  it("parses Basin catalog coordinates from URI or warehouse", () => {
    const acct = "0123456789abcdef0123456789abcdef";
    expect(
      parseCatalogCoords({
        HAPSU_CATALOG_URI: `https://catalog.cloudflarestorage.com/${acct}/hapsu-prod-abc123`,
      }),
    ).toEqual({ accountId: acct, bucket: "hapsu-prod-abc123" });
    expect(parseCatalogCoords({ HAPSU_CATALOG_WAREHOUSE: `${acct}_hapsu-prod-abc123` })).toEqual({
      accountId: acct,
      bucket: "hapsu-prod-abc123",
    });
    expect(() => parseCatalogCoords({})).toThrow(/HAPSU_CATALOG_URI/);
  });

  it("matches RevenueCat PostHog event naming pattern", () => {
    expect(isRevenueCatEventName("rc_initial_purchase_event")).toBe(true);
    expect(isRevenueCatEventName("rc_trial_started_event")).toBe(true);
    expect(isRevenueCatEventName("rc_renewal_event")).toBe(true);
    expect(isRevenueCatEventName("signup_completed")).toBe(false);
    expect(isRevenueCatEventName("$pageview")).toBe(false);
  });
});

describe("container stage CLI subcommands", () => {
  it("prepare-run acquires wall-clock lock, sweeps orphans, saves profile, and cleanup-run handles 100-char IDs without cross-run collisions", async () => {
    const baseDir = await makeTempDir();
    const env = { HAPSU_IMPORT_BASE_DIR: baseDir };
    const rootStore = new FileObjectStore(baseDir);
    const stagingStore = new FileObjectStore(join(baseDir, "staging"));

    // Seed an orphaned staging object from a prior crashed run + a durable verify file
    await stagingStore.put("old-run-b001/manifest.json", '{"stale":true}\n');
    await stagingStore.put("old-run-b001/chunks/c1.jsonl.gz", new Uint8Array([1, 2, 3]));
    const scope = {
      posthogHost: "https://eu.posthog.com",
      posthogProjectId: "12345",
      hapsuProjectId: "default",
    };
    await rootStore.put(verifyDayKey(scope, "2026-06-10"), '{"keep":true}\n');

    // Past --now (16h behind wall clock) must still create an active wall-clock lock!
    const wallClock = new Date("2026-06-21T04:00:00Z");
    const prep = await execStage(
      [
        "prepare-run",
        "--run-id",
        "imp-1",
        "--owner",
        "wf-imp-1",
        "--posthog-host",
        "https://eu.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-16",
        "--batch-days",
        "5",
        "--no-user-agent",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
      { now: () => wallClock },
    );
    expect(prep.code).toBe(0);
    expect(prep.json.ok).toBe(true);
    expect(prep.json.status).toBe("ready");
    expect(prep.json.swept_orphans).toBe(2);
    expect(prep.json.scope_hash).toBe(scopeHash(scope));
    expect(prep.json.batches).toEqual([
      {
        index: 1,
        batch_run_id: "imp-1-b001",
        from_day: "2026-06-10",
        to_day: "2026-06-14",
        day_count: 5,
      },
      {
        index: 2,
        batch_run_id: "imp-1-b002",
        from_day: "2026-06-15",
        to_day: "2026-06-16",
        day_count: 2,
      },
    ]);

    // Durable verify file untouched; stale staging swept
    expect(await rootStore.get(verifyDayKey(scope, "2026-06-10"))).not.toBeNull();
    expect(await stagingStore.list("")).toEqual([]);

    // Import profile written with privacy snapshot
    const profile = await readImportProfile(rootStore, scope);
    expect(profile).toMatchObject({
      posthog_host: "https://eu.posthog.com",
      posthog_project_id: "12345",
      project_id: "default",
      privacy: { collectIp: false, collectUserAgent: false, stripUrlQuery: false },
      batch_days: 5,
      last_run_id: "imp-1",
    });
    expect(await rootStore.get(profileKey(scope))).not.toBeNull();

    // Concurrent prepare-run at wallClock is STILL blocked (lock used wall clock, not --now)
    const conflict = await execStage(
      [
        "prepare-run",
        "--run-id",
        "imp-2",
        "--owner",
        "wf-imp-2",
        "--posthog-host",
        "https://eu.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-16",
      ],
      env,
      { now: () => wallClock },
    );
    expect(conflict.code).toBe(1);
    expect(conflict.json.error_code).toBe("run_locked");
    expect(classify(toJobRun(conflict)).kind).toBe("terminal");

    // Seed batch for imp-1 AND a similarly-prefixed imp-1-2-b001; cleanup-run sweeps ONLY imp-1
    await stagingStore.put("imp-1-b001/manifest.json", "{}\n");
    await stagingStore.put("imp-1-2-b001/manifest.json", "{}\n");
    const clean = await execStage(["cleanup-run", "--run-id", "imp-1", "--owner", "wf-imp-1"], env);
    expect(clean.code).toBe(0);
    expect(clean.json).toMatchObject({
      ok: true,
      status: "cleaned",
      swept_objects: 1,
      lock_released: true,
    });
    expect(await stagingStore.get("imp-1-2-b001/manifest.json")).not.toBeNull();

    // 100-char run ID truncated to 95 chars is swept cleanly by cleanup-run
    const longRunId = `r${"a".repeat(99)}`;
    const truncatedBatch = `${longRunId.slice(0, 95)}-b001/manifest.json`;
    await stagingStore.put(truncatedBatch, "{}\n");
    const cleanLong = await execStage(
      ["cleanup-run", "--run-id", longRunId, "--owner", "wf-none"],
      env,
    );
    expect(cleanLong.code).toBe(0);
    expect(cleanLong.json.swept_objects).toBe(1);
    expect(await stagingStore.get(truncatedBatch)).toBeNull();

    // cleanup-run --lock-only releases our lock without sweeping staging objects
    await acquireRunLock(rootStore, { owner: "wf-lo", runId: "imp-lo", now: wallClock });
    await stagingStore.put("imp-lo-b001/manifest.json", "{}\n");
    const lockOnlyRes = await execStage(
      ["cleanup-run", "--run-id", "imp-lo", "--owner", "wf-lo", "--lock-only"],
      env,
    );
    expect(lockOnlyRes.code).toBe(0);
    expect(lockOnlyRes.json).toMatchObject({
      ok: true,
      lock_only: true,
      swept_objects: 0,
      lock_released: true,
    });
    expect(await stagingStore.get("imp-lo-b001/manifest.json")).not.toBeNull();
  });

  it("prepare-run releases lock if profile write fails after lock acquisition", async () => {
    const baseDir = await makeTempDir();
    const rootStore = new FileObjectStore(baseDir);
    const stagingStore = new FileObjectStore(join(baseDir, "staging"));
    const failingRoot = {
      describe: (k: string) => rootStore.describe(k),
      get: (k: string) => rootStore.get(k),
      list: (p?: string) => rootStore.list(p),
      delete: (k: string) => rootStore.delete(k),
      put: async (
        k: string,
        body: string | Uint8Array,
        opts?: Parameters<FileObjectStore["put"]>[2],
      ) => {
        if (k.startsWith("profiles/")) throw new Error("simulated profile write failure");
        return rootStore.put(k, body, opts);
      },
    };
    const res = await execStage(
      [
        "prepare-run",
        "--run-id",
        "imp-prof-fail",
        "--owner",
        "wf-prof-fail",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-10",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      {},
      {
        openStores: async () => ({
          root: failingRoot,
          staging: stagingStore,
          accountId: "00000000000000000000000000000000",
          bucket: "local-test-bucket",
        }),
      },
    );
    expect(res.code).toBe(1);
    expect(await rootStore.get(runLockKey())).toBeNull();
  });

  it("all ImportWorkflow node-stage command builders pass stage.mjs strict parseArgs without config_error", async () => {
    const baseDir = await makeTempDir();
    const env = {
      HAPSU_IMPORT_BASE_DIR: baseDir,
      POSTHOG_API_KEY: "phx_contract_test",
      HAPSU_CATALOG_TOKEN: "cf_contract_test",
    };
    const params = validateImportParams(
      {
        runId: "contract-1",
        posthogHost: "https://us.posthog.com",
        posthogProjectId: "42",
        projectId: "default",
        privacy: { collectIp: true, collectUserAgent: false, stripUrlQuery: true },
        fromDay: "2026-06-10",
        toDay: "2026-06-10",
        batchDays: 5,
        exportLookbackDays: 1,
        retentionDays: 365,
        now: "2026-06-20T12:00:00Z",
      },
      new Date("2026-06-20T12:00:00Z"),
    );
    const cmds = [
      stagePrepareRunCommand(params, "wf-c"),
      stageRefreshLockCommand("wf-c"),
      stageExportStartCommand(params, { fromDay: "2026-06-10", toDay: "2026-06-10" }),
      stageExportStatusCommand(params, ["exp-1"], "wf-c"),
      stageBatchCommand(
        params,
        { batchRunId: "contract-1-b001", fromDay: "2026-06-10", toDay: "2026-06-10" },
        ["exp-1"],
        "wf-c",
      ),
      stageAdvanceWatermarkCommand(params, "2026-06-10", "2026-06-10", "wf-c"),
      stageVerifyCommand({ ...params, action: "verify" }, "wf-c"),
      stageCleanupRunCommand(params.runId, "wf-c", { lockOnly: true }),
      stageCleanupRunCommand(params.runId, "wf-c"),
    ];
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/file_download_batch_exports/")) {
        return new Response(
          JSON.stringify({ id: "exp-1", status: "Completed", files: [], records_completed: 0 }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ results: [], hasMore: false }), { status: 200 });
    };
    const fakeEngine: QueryEngine = {
      explain: async () => ({ ok: true, value: { estimatedBytes: 0, plan: {}, elapsedMs: 1 } }),
      query: async (sql) => ({
        ok: true,
        value: {
          columns: sql.includes("physical_rows")
            ? [
                { name: "day", type: "DATE" },
                { name: "physical_rows", type: "BIGINT" },
                { name: "distinct_ids", type: "BIGINT" },
              ]
            : [
                { name: "day", type: "DATE" },
                { name: "event_name", type: "VARCHAR" },
                { name: "events", type: "BIGINT" },
              ],
          rows: [],
          metrics: { bytesScanned: 0, filesScanned: 0, storageRequests: 0, cacheHits: 0 },
          elapsedMs: 1,
        },
      }),
    };
    for (const cmd of cmds) {
      const res = await execStage([cmd.job, ...cmd.args], env, {
        fetch: fakeFetch,
        createQueryEngine: () => fakeEngine,
      });
      expect(res.code, `cmd ${cmd.job} ${cmd.args.join(" ")}: ${res.raw}`).toBe(0);
    }
  });

  it("prepare-run validates before mutating (no leaked lock/profile), handles up_to_date, watermark --from, and --mode verify", async () => {
    const baseDir = await makeTempDir();
    const env = { HAPSU_IMPORT_BASE_DIR: baseDir };
    const rootStore = new FileObjectStore(baseDir);
    const scope = {
      posthogHost: "https://us.posthog.com",
      posthogProjectId: "12345",
      hapsuProjectId: "default",
    };

    // Unknown flag -> exit 2 config_error
    const unknownFlag = await execStage(["prepare-run", "--unknown-flag"], env);
    expect(unknownFlag.code).toBe(2);
    expect(unknownFlag.json.error_code).toBe("config_error");

    // Invalid --batch-days 99 -> exit 2 config_error, NO lock and NO profile left behind
    const badBatch = await execStage(
      [
        "prepare-run",
        "--run-id",
        "imp-bad",
        "--owner",
        "wf-bad",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-12",
        "--batch-days",
        "99",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
    );
    expect(badBatch.code).toBe(2);
    expect(badBatch.json.error_code).toBe("config_error");
    expect(await rootStore.get(runLockKey())).toBeNull();
    expect(await readImportProfile(rootStore, scope)).toBeNull();

    // Private host -> posthog_host_unreachable, NO lock left behind
    const priv = await execStage(
      [
        "prepare-run",
        "--run-id",
        "imp-priv",
        "--owner",
        "wf-priv",
        "--posthog-host",
        "https://192.168.1.50",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
    );
    expect(priv.code).toBe(1);
    expect(priv.json.error_code).toBe("posthog_host_unreachable");
    expect(await rootStore.get(runLockKey())).toBeNull();

    // Step budget exceeded -> step_budget_exceeded, NO lock and NO profile left behind
    const huge = await execStage(
      [
        "prepare-run",
        "--run-id",
        "imp-huge",
        "--owner",
        "wf-huge",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--batch-days",
        "1",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
    );
    expect(huge.code).toBe(1);
    expect(huge.json.error_code).toBe("step_budget_exceeded");
    expect(await rootStore.get(runLockKey())).toBeNull();
    expect(await readImportProfile(rootStore, scope)).toBeNull();

    // Run 1 through 2026-06-15, advance watermark, release lock
    const p1 = await execStage(
      [
        "prepare-run",
        "--run-id",
        "imp-1",
        "--owner",
        "wf-1",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-15",
        "--collect-ip",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
    );
    expect(p1.code).toBe(0);
    await execStage(
      [
        "advance-watermark",
        "--run-id",
        "imp-1",
        "--owner",
        "wf-1",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--covered-from",
        "2026-06-10",
        "--completed-through",
        "2026-06-15",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
    );
    await execStage(["cleanup-run", "--run-id", "imp-1", "--owner", "wf-1"], env);

    // Watermark-derived --from picks 2026-06-16..2026-06-17 (latestClosedDay for 2026-06-20)
    const p2 = await execStage(
      [
        "prepare-run",
        "--run-id",
        "imp-2",
        "--owner",
        "wf-2",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
    );
    expect(p2.code).toBe(0);
    expect(p2.json.from_day).toBe("2026-06-16");
    expect(p2.json.to_day).toBe("2026-06-17");

    // Advance watermark through latestClosedDay (2026-06-17) and release
    await execStage(
      [
        "advance-watermark",
        "--run-id",
        "imp-2",
        "--owner",
        "wf-2",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--covered-from",
        "2026-06-16",
        "--completed-through",
        "2026-06-17",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
    );
    await execStage(["cleanup-run", "--run-id", "imp-2", "--owner", "wf-2"], env);

    // Subsequent zero-flag run returns up_to_date without acquiring lock
    const upToDate = await execStage(
      [
        "prepare-run",
        "--run-id",
        "imp-3",
        "--owner",
        "wf-3",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
    );
    expect(upToDate.code).toBe(0);
    expect(upToDate.json.status).toBe("up_to_date");
    expect(await rootStore.get(runLockKey())).toBeNull();

    // --mode verify does NOT overwrite saved privacy profile
    await execStage(
      [
        "prepare-run",
        "--run-id",
        "imp-save",
        "--owner",
        "wf-save",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--from",
        "2026-06-17",
        "--to",
        "2026-06-17",
        "--collect-ip",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
    );
    await execStage(["cleanup-run", "--run-id", "imp-save", "--owner", "wf-save"], env);

    const prepVerify = await execStage(
      [
        "prepare-run",
        "--mode",
        "verify",
        "--run-id",
        "ver-1",
        "--owner",
        "wf-ver-1",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
    );
    expect(prepVerify.code).toBe(0);
    expect(prepVerify.json.mode).toBe("verify");
    const savedProfile = await readImportProfile(rootStore, scope);
    expect(savedProfile?.privacy.collectIp).toBe(true);
    await execStage(["cleanup-run", "--run-id", "ver-1", "--owner", "wf-ver-1"], env);
  });

  it("refresh-lock & --owner heartbeat prevent long-run takeover and fence lost owners with run_lock_lost", async () => {
    const baseDir = await makeTempDir();
    const env = { HAPSU_IMPORT_BASE_DIR: baseDir, POSTHOG_API_KEY: "phx_hb_test" };
    const stagingStore = new FileObjectStore(join(baseDir, "staging"));
    let clockMs = Date.parse("2026-06-20T12:00:00Z");
    const nowFn = () => new Date(clockMs);

    // Run A starts at T0
    const prepA = await execStage(
      [
        "prepare-run",
        "--run-id",
        "run-a",
        "--owner",
        "wf-a",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-10",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
      { now: nowFn },
    );
    expect(prepA.code).toBe(0);
    await stagingStore.put("run-a-b001/manifest.json", "{}\n");

    // Advance 90 minutes and heartbeat via refresh-lock
    clockMs += 90 * 60_000;
    const hb = await execStage(["refresh-lock", "--owner", "wf-a"], env, { now: nowFn });
    expect(hb.code).toBe(0);
    expect(hb.json.status).toBe("refreshed");

    // Advance another 60 minutes (total 2h30m > original 2h TTL): run B must STILL be blocked!
    clockMs += 60 * 60_000;
    const prepB = await execStage(
      [
        "prepare-run",
        "--run-id",
        "run-b",
        "--owner",
        "wf-b",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-10",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
      { now: nowFn },
    );
    expect(prepB.code).toBe(1);
    expect(prepB.json.error_code).toBe("run_locked");
    expect(await stagingStore.get("run-a-b001/manifest.json")).not.toBeNull();

    // Advance 3 hours with NO heartbeat: run B legitimately takes over
    clockMs += 180 * 60_000;
    const prepBTakeover = await execStage(
      [
        "prepare-run",
        "--run-id",
        "run-b",
        "--owner",
        "wf-b",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-10",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
      { now: nowFn },
    );
    expect(prepBTakeover.code).toBe(0);

    // Fenced run A attempting stage or advance-watermark fails with run_lock_lost
    const fencedStage = await execStage(
      [
        "stage",
        "--run-id",
        "run-a-b001",
        "--owner",
        "wf-a",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-10",
        "--export-ids",
        "exp-1",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
      { now: nowFn },
    );
    expect(fencedStage.code).toBe(1);
    expect(fencedStage.json.error_code).toBe("run_lock_lost");

    const fencedWm = await execStage(
      [
        "advance-watermark",
        "--run-id",
        "run-a",
        "--owner",
        "wf-a",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--covered-from",
        "2026-06-10",
        "--completed-through",
        "2026-06-10",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
      { now: nowFn },
    );
    expect(fencedWm.code).toBe(1);
    expect(fencedWm.json.error_code).toBe("run_lock_lost");
  });

  it("export-start & export-status map auth, pending, export_restart_required, export_failed, and transient cleanly for jobs.ts classify()", async () => {
    const secretKey = "phx_super_secret_key_99999";

    // Missing key -> exit 2 config_error (terminal)
    const noKey = await execStage(
      [
        "export-start",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-14",
      ],
      {},
    );
    expect(noKey.code).toBe(2);
    expect(noKey.json.error_code).toBe("config_error");
    expect(classify(toJobRun(noKey)).kind).toBe("terminal");

    // 401 -> posthog_auth (terminal) + key redacted
    const authFail = await execStage(
      [
        "export-start",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-14",
      ],
      { POSTHOG_API_KEY: secretKey },
      {
        fetch: async () =>
          new Response(JSON.stringify({ detail: `bad key ${secretKey}` }), { status: 401 }),
      },
    );
    expect(authFail.code).toBe(1);
    expect(authFail.json.error_code).toBe("posthog_auth");
    expect(authFail.raw).not.toContain(secretKey);
    expect(classify(toJobRun(authFail)).kind).toBe("terminal");

    // 503 -> transient (retryable in classify())
    const server503 = await execStage(
      [
        "export-start",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-14",
      ],
      { POSTHOG_API_KEY: secretKey },
      { fetch: async () => new Response("unavailable", { status: 503 }) },
    );
    expect(server503.code).toBe(1);
    expect(server503.json.error_code).toBe("transient");
    expect(classify(toJobRun(server503)).kind).toBe("retryable");

    // export-status while Running -> exit 0 (ok: true, status: "pending")
    const pending = await execStage(
      [
        "export-status",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--export-ids",
        "exp-1,exp-2",
      ],
      { POSTHOG_API_KEY: secretKey },
      {
        fetch: async (input) => {
          const url = String(input);
          if (url.includes("exp-1")) {
            return new Response(
              JSON.stringify({ id: "exp-1", status: "Completed", files: ["p0"] }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ id: "exp-2", status: "Running", files: [] }), {
            status: 200,
          });
        },
      },
    );
    expect(pending.code).toBe(0);
    expect(pending.json.ok).toBe(true);
    expect(pending.json.status).toBe("pending");
    expect(parseReport(pending.raw)?.ok).toBe(true);
    expect(classify(toJobRun(pending)).kind).toBe("ok");

    // FailedRetryable / Expired / TimedOut -> export_restart_required (NOT transient!)
    for (const status of ["FailedRetryable", "Expired", "TimedOut"]) {
      const res = await execStage(
        [
          "export-status",
          "--posthog-host",
          "https://us.posthog.com",
          "--posthog-project",
          "12345",
          "--export-ids",
          "exp-restart",
        ],
        { POSTHOG_API_KEY: secretKey },
        {
          fetch: async () =>
            new Response(JSON.stringify({ id: "exp-restart", status, files: [] }), {
              status: 200,
            }),
        },
      );
      expect(res.code).toBe(1);
      expect(res.json.error_code).toBe("export_restart_required");
      expect(classify(toJobRun(res)).kind).toBe("terminal");
    }

    // Failed and unknown status -> export_failed
    for (const status of ["Failed", "FailedBilling", "WeirdNewStatus"]) {
      const res = await execStage(
        [
          "export-status",
          "--posthog-host",
          "https://us.posthog.com",
          "--posthog-project",
          "12345",
          "--export-ids",
          "exp-term",
        ],
        { POSTHOG_API_KEY: secretKey },
        {
          fetch: async () =>
            new Response(JSON.stringify({ id: "exp-term", status, files: [] }), { status: 200 }),
        },
      );
      expect(res.code).toBe(1);
      expect(res.json.error_code).toBe("export_failed");
      expect(classify(toJobRun(res)).kind).toBe("terminal");
    }
  });

  it("stage streams parts, writes chunks & baselines (incl. empty days), advances watermark, verifies pass/mismatch/missing/nothing_imported", async () => {
    const baseDir = await makeTempDir();
    const secretKey = "phx_test_stage_and_verify_key";
    const catalogToken = "cf_catalog_secret_token_abc";
    const env = {
      HAPSU_IMPORT_BASE_DIR: baseDir,
      POSTHOG_API_KEY: secretKey,
      HAPSU_CATALOG_TOKEN: catalogToken,
    };

    // Verify before anything imported -> nothing_imported
    const nothing = await execStage(
      [
        "verify",
        "--run-id",
        "ver-0",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
    );
    expect(nothing.code).toBe(1);
    expect(nothing.json.error_code).toBe("nothing_imported");

    // Acquire run lock via prepare-run
    const prep = await execStage(
      [
        "prepare-run",
        "--run-id",
        "imp-1",
        "--owner",
        "wf-1",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-12",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
    );
    expect(prep.code).toBe(0);

    const part0 = gzNdjson([
      {
        uuid: "11111111-1111-4111-8111-111111111111",
        event: "rc_initial_purchase_event",
        distinct_id: "user-1",
        timestamp: "2026-06-10T10:00:00.000Z",
        created_at: "2026-06-10T10:00:05.000Z",
        properties: JSON.stringify({ $lib: "posthog-react-native", amount: 9.99 }),
      },
      {
        uuid: "22222222-2222-4222-8222-222222222222",
        event: "$snapshot",
        distinct_id: "user-1",
        timestamp: "2026-06-10T10:01:00.000Z",
        created_at: "2026-06-10T10:01:01.000Z",
        properties: "{}",
      },
    ]);
    const part1 = gzNdjson([
      {
        uuid: "33333333-3333-4333-8333-333333333333",
        event: "app_opened",
        distinct_id: "user-2",
        timestamp: "2026-06-12T08:00:00.000Z",
        created_at: "2026-06-12T08:00:02.000Z",
        properties: JSON.stringify({ $lib: "posthog-react-native" }),
      },
    ]);

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/file_download_batch_exports/exp-10/download/part-0/")) {
        return new Response(part0, { status: 200 });
      }
      if (url.includes("/file_download_batch_exports/exp-10/download/part-1/")) {
        return new Response(part1, { status: 200 });
      }
      if (url.includes("/file_download_batch_exports/exp-10/")) {
        return new Response(
          JSON.stringify({
            id: "exp-10",
            status: "Completed",
            files: ["part-0", "part-1"],
            records_completed: 3,
          }),
          { status: 200 },
        );
      }
      if (url.includes("/query/") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            results: [
              ["2026-06-10", "rc_initial_purchase_event", 1],
              ["2026-06-10", "$snapshot", 1],
              ["2026-06-12", "app_opened", 1],
            ],
            hasMore: false,
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    // Stage 2026-06-10..2026-06-12 (note: 2026-06-11 is an EMPTY day!)
    const staged = await execStage(
      [
        "stage",
        "--run-id",
        "imp-1-b001",
        "--owner",
        "wf-1",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-12",
        "--export-ids",
        "exp-10",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
      { fetch: fakeFetch },
    );
    expect(staged.code).toBe(0);
    expect(staged.json).toMatchObject({
      ok: true,
      status: "staged",
      parts_processed: 2,
      rows_streamed: 3,
      days: ["2026-06-10", "2026-06-12"],
      chunks: 2,
      accepted_events: 2,
      discarded_total: 1,
      verify_days_written: 3,
      has_revenuecat_events: true,
    });

    const stagingStore = new FileObjectStore(join(baseDir, "staging"));
    expect(await stagingStore.get("imp-1-b001/manifest.json")).not.toBeNull();

    const rootStore = new FileObjectStore(baseDir);
    const scope = {
      posthogHost: "https://us.posthog.com",
      posthogProjectId: "12345",
      hapsuProjectId: "default",
    };
    const b10 = await readVerifyDayBaseline(rootStore, scope, "2026-06-10");
    const b11 = await readVerifyDayBaseline(rootStore, scope, "2026-06-11");
    const b12 = await readVerifyDayBaseline(rootStore, scope, "2026-06-12");
    expect(b10?.expected_distinct).toEqual({ rc_initial_purchase_event: 1 });
    expect(b10?.explained_loss).toEqual({ $snapshot: 1 });
    expect(b11?.expected_distinct).toEqual({});
    expect(b12?.expected_distinct).toEqual({ app_opened: 1 });

    // Advance watermark
    const wm = await execStage(
      [
        "advance-watermark",
        "--run-id",
        "imp-1",
        "--owner",
        "wf-1",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--covered-from",
        "2026-06-10",
        "--completed-through",
        "2026-06-12",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
    );
    expect(wm.code).toBe(0);
    expect(wm.json.advanced).toBe(true);

    const makeEngine = (rows: unknown[][], copies: unknown[][] = []): QueryEngine => ({
      explain: async () => ({ ok: true, value: { estimatedBytes: 0, plan: {}, elapsedMs: 1 } }),
      query: async (sql) => ({
        ok: true,
        value: {
          columns: sql.includes("physical_rows")
            ? [
                { name: "day", type: "DATE" },
                { name: "physical_rows", type: "BIGINT" },
                { name: "distinct_ids", type: "BIGINT" },
              ]
            : [
                { name: "day", type: "DATE" },
                { name: "event_name", type: "VARCHAR" },
                { name: "events", type: "BIGINT" },
              ],
          rows: sql.includes("physical_rows") ? copies : rows,
          metrics: { bytesScanned: 100, filesScanned: 1, storageRequests: 1, cacheHits: 0 },
          elapsedMs: 1,
        },
      }),
    });

    // Verify PASS
    const okEngine = makeEngine([
      ["2026-06-10", "rc_initial_purchase_event", 1],
      ["2026-06-12", "app_opened", 1],
    ]);
    const verified = await execStage(
      [
        "verify",
        "--run-id",
        "ver-1",
        "--owner",
        "wf-1",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
      { fetch: fakeFetch, createQueryEngine: () => okEngine },
    );
    expect(verified.code).toBe(0);
    expect(verified.json).toMatchObject({
      ok: true,
      status: "verified",
      from_day: "2026-06-10",
      to_day: "2026-06-12",
      total_hapsu_events: 2,
      mismatch_count: 0,
    });
    expect(await rootStore.get(verifyReportKey("ver-1"))).not.toBeNull();

    // Verify MISMATCH -> exit 1 verify_failed + report written
    const badEngine = makeEngine([["2026-06-10", "rc_initial_purchase_event", 1]]);
    const mismatch = await execStage(
      [
        "verify",
        "--run-id",
        "ver-bad",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
      { fetch: fakeFetch, createQueryEngine: () => badEngine },
    );
    expect(mismatch.code).toBe(1);
    expect(mismatch.json.error_code).toBe("verify_failed");
    expect(mismatch.json.mismatch_count).toBe(1);
    expect(await rootStore.get(verifyReportKey("ver-bad"))).not.toBeNull();

    // Spec 6.9 "Repeatable": an imported event_id stored twice on a day fails verify (#306, #310),
    // even when every distinct count matches; equal physical and distinct counts pass.
    const copiesEngine = makeEngine(
      [
        ["2026-06-10", "rc_initial_purchase_event", 1],
        ["2026-06-12", "app_opened", 1],
      ],
      [
        ["2026-06-10", 2, 1],
        ["2026-06-12", 1, 1],
      ],
    );
    const copied = await execStage(
      [
        "verify",
        "--run-id",
        "ver-copies",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
      { fetch: fakeFetch, createQueryEngine: () => copiesEngine },
    );
    expect(copied.code).toBe(1);
    expect(copied.json).toMatchObject({
      ok: false,
      error_code: "verify_failed",
      mismatch_count: 0,
      copies_count: 1,
      copies_sample: [{ day: "2026-06-10", physical: 2, distinct: 1 }],
    });

    // Missing baseline day -> verify_baseline_missing
    const missing = await execStage(
      [
        "verify",
        "--run-id",
        "ver-2",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--from",
        "2026-06-09",
        "--to",
        "2026-06-12",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
      { fetch: fakeFetch, createQueryEngine: () => okEngine },
    );
    expect(missing.code).toBe(1);
    expect(missing.json.error_code).toBe("verify_baseline_missing");
    expect(missing.json.missing_days_sample).toEqual(["2026-06-09"]);
  });

  it("stage failure paths: expired 410, shortfall, non-Completed, and mid-stream error clean up and classify properly", async () => {
    const baseDir = await makeTempDir();
    const env = { HAPSU_IMPORT_BASE_DIR: baseDir, POSTHOG_API_KEY: "phx_fail_test" };
    const rootStore = new FileObjectStore(baseDir);
    const stagingStore = new FileObjectStore(join(baseDir, "staging"));
    const scope = {
      posthogHost: "https://us.posthog.com",
      posthogProjectId: "12345",
      hapsuProjectId: "default",
    };

    await execStage(
      [
        "prepare-run",
        "--run-id",
        "imp-f",
        "--owner",
        "wf-f",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-10",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
    );

    const stageArgs = [
      "stage",
      "--run-id",
      "imp-f-b001",
      "--owner",
      "wf-f",
      "--posthog-host",
      "https://us.posthog.com",
      "--posthog-project",
      "12345",
      "--project",
      "default",
      "--from",
      "2026-06-10",
      "--to",
      "2026-06-10",
      "--export-ids",
      "exp-fail",
      "--now",
      "2026-06-20T12:00:00Z",
    ];

    // 1. Non-Completed Failed export -> export_failed
    const notCompleted = await execStage(stageArgs, env, {
      fetch: async () =>
        new Response(JSON.stringify({ id: "exp-fail", status: "Failed", files: [] }), {
          status: 200,
        }),
    });
    expect(notCompleted.code).toBe(1);
    expect(notCompleted.json.error_code).toBe("export_failed");

    // 2. Expired 410 download -> export_restart_required
    const expired410 = await execStage(stageArgs, env, {
      fetch: async (input) => {
        if (String(input).includes("/download/")) return new Response("gone", { status: 410 });
        return new Response(
          JSON.stringify({
            id: "exp-fail",
            status: "Completed",
            files: ["p0"],
            records_completed: 1,
          }),
          { status: 200 },
        );
      },
    });
    expect(expired410.code).toBe(1);
    expect(expired410.json.error_code).toBe("export_restart_required");

    // 3. recordsCompleted shortfall -> export_restart_required, no manifest, no baselines
    const partOne = gzNdjson([
      {
        uuid: "11111111-1111-4111-8111-111111111111",
        event: "app_opened",
        distinct_id: "u1",
        timestamp: "2026-06-10T10:00:00.000Z",
        created_at: "2026-06-10T10:00:01.000Z",
        properties: "{}",
      },
    ]);
    const shortfall = await execStage(stageArgs, env, {
      fetch: async (input) => {
        if (String(input).includes("/download/")) return new Response(partOne, { status: 200 });
        return new Response(
          JSON.stringify({
            id: "exp-fail",
            status: "Completed",
            files: ["p0"],
            records_completed: 5,
          }),
          { status: 200 },
        );
      },
    });
    expect(shortfall.code).toBe(1);
    expect(shortfall.json.error_code).toBe("export_restart_required");
    expect(await stagingStore.list("")).toEqual([]);
    expect(await readVerifyDayBaseline(rootStore, scope, "2026-06-10")).toBeNull();

    // 4. Mid-stream download failure on part-1 -> transient, no chunks/manifest/baselines left
    const midStream = await execStage(stageArgs, env, {
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("/download/p0/")) return new Response(partOne, { status: 200 });
        if (url.includes("/download/p1/")) return new Response("err", { status: 503 });
        return new Response(
          JSON.stringify({
            id: "exp-fail",
            status: "Completed",
            files: ["p0", "p1"],
            records_completed: 2,
          }),
          { status: 200 },
        );
      },
    });
    expect(midStream.code).toBe(1);
    expect(midStream.json.error_code).toBe("transient");
    expect(classify(toJobRun(midStream)).kind).toBe("retryable");
    expect(await stagingStore.list("")).toEqual([]);
    expect(await readVerifyDayBaseline(rootStore, scope, "2026-06-10")).toBeNull();
  });

  it("redacts catalog token, URI, account ID, and derived R2 credentials on R2 failure", async () => {
    const acct = "0123456789abcdef0123456789abcdef";
    const catalogToken = "cf_secret_catalog_token_987654321";
    const catalogUri = `https://catalog.cloudflarestorage.com/${acct}/hapsu-prod-abc123`;
    const res = await execStage(
      [
        "prepare-run",
        "--run-id",
        "imp-r2",
        "--owner",
        "wf-r2",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-10",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      {
        HAPSU_CATALOG_URI: catalogUri,
        HAPSU_CATALOG_TOKEN: catalogToken,
      },
      {
        fetch: async (input) => {
          const url = String(input);
          if (url.includes("/user/tokens/verify")) {
            return new Response(
              JSON.stringify({ success: true, result: { id: "r2_derived_access_key_id_xyz" } }),
              { status: 200 },
            );
          }
          // Fail R2 GET with leaked secrets in body to prove redaction
          return new Response(
            `boom ${catalogToken} ${catalogUri} ${acct} r2_derived_access_key_id_xyz`,
            { status: 403 },
          );
        },
      },
    );
    expect(res.code).toBe(1);
    expect(res.raw).not.toContain(catalogToken);
    expect(res.raw).not.toContain(catalogUri);
    expect(res.raw).not.toContain(acct);
    expect(res.raw).not.toContain("r2_derived_access_key_id_xyz");
  });

  it("handles completely empty batch cleanly without writing manifest", async () => {
    const baseDir = await makeTempDir();
    const env = { HAPSU_IMPORT_BASE_DIR: baseDir, POSTHOG_API_KEY: "phx_empty_test" };
    await execStage(
      [
        "prepare-run",
        "--run-id",
        "imp-empty",
        "--owner",
        "wf-empty",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-11",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
    );
    const staged = await execStage(
      [
        "stage",
        "--run-id",
        "imp-empty-b001",
        "--owner",
        "wf-empty",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "12345",
        "--project",
        "default",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-11",
        "--export-ids",
        "exp-empty",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      env,
      {
        fetch: async () =>
          new Response(
            JSON.stringify({
              id: "exp-empty",
              status: "Completed",
              files: [],
              records_completed: 0,
            }),
            { status: 200 },
          ),
      },
    );
    expect(staged.code).toBe(0);
    expect(staged.json).toMatchObject({
      ok: true,
      status: "empty",
      chunks: 0,
      verify_days_written: 2,
    });
    const stagingStore = new FileObjectStore(join(baseDir, "staging"));
    expect(await stagingStore.get("imp-empty-b001/manifest.json")).toBeNull();
    const rootStore = new FileObjectStore(baseDir);
    const scope = {
      posthogHost: "https://us.posthog.com",
      posthogProjectId: "12345",
      hapsuProjectId: "default",
    };
    expect(await readVerifyDayBaseline(rootStore, scope, "2026-06-10")).not.toBeNull();
    expect(await readVerifyDayBaseline(rootStore, scope, "2026-06-11")).not.toBeNull();
  });

  it("freshly bundled stage.mjs runs standalone as a subprocess and emits single-line JSON", async () => {
    const outDir = await makeTempDir("hapsu-stage-bundle-");
    const bundlePath = join(outDir, "stage.mjs");
    await build({
      entryPoints: [join(REPO_ROOT, "apps/jobs/container/src/stage/bin.ts")],
      bundle: true,
      platform: "node",
      target: "node24",
      format: "esm",
      outfile: bundlePath,
      nodePaths: [join(REPO_ROOT, "packages/cli/node_modules")],
      logLevel: "silent",
    });

    const baseDir = await makeTempDir();
    const out = execFileSync(
      process.execPath,
      [
        bundlePath,
        "prepare-run",
        "--run-id",
        "sub-1",
        "--owner",
        "wf-sub-1",
        "--posthog-host",
        "https://us.posthog.com",
        "--posthog-project",
        "999",
        "--project",
        "default",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-12",
        "--now",
        "2026-06-20T12:00:00Z",
      ],
      {
        encoding: "utf-8",
        env: { ...process.env, HAPSU_IMPORT_BASE_DIR: baseDir },
      },
    );
    const lines = out.trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] as string) as Record<string, unknown>;
    expect(parsed.ok).toBe(true);
    expect(parsed.status).toBe("ready");
    expect((await readdir(join(baseDir, "profiles"))).length).toBe(1);
  });
});
