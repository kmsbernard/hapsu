// spec: 6.9.mixpanel
/** The container's `stage` CLI for `--source mixpanel`, and its transient/terminal split (REL-5). */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { QueryEngine } from "@hapsu/mcp/src/sql/engine.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  collectEnvSecrets,
  runStageCli,
  type StageCliDeps,
} from "../../../apps/jobs/container/src/stage/cli.ts";
import { FileObjectStore } from "../../../apps/jobs/container/src/stage/file-store.ts";
import {
  DEFAULT_BATCH_DAYS,
  MAX_RATE_LIMIT_WAITS as JOBS_MAX_RATE_LIMIT_WAITS,
  MIXPANEL_REGIONS as JOBS_MIXPANEL_REGIONS,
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
import { classify, type JobCommand } from "../../../apps/jobs/src/jobs.ts";
import { parseJsonc } from "../src/cf/jsonc.ts";
import { R2Store, StoreError } from "../src/gdpr/store.ts";
import { mixpanelStampWhere } from "../src/import/mixpanel-filter.ts";
import { PostHogClient } from "../src/import/posthog-client.ts";
import {
  IMPORT_CAPABILITIES,
  MIXPANEL_REGIONS,
  readImportProfile,
  runLockKey,
} from "../src/import/scope.ts";
import {
  MAX_RATE_LIMIT_WAITS,
  DEFAULT_BATCH_DAYS as WINDOW_BATCH_DAYS,
} from "../src/import/window.ts";

const SECRET = "fake-secret-0a1b2c3d";
const PAIR = `importer.abc.mp-service-account:${SECRET}`;
const BASE64 = Buffer.from(PAIR).toString("base64");
const OWNER = "wf-mp";
const T = Date.UTC(2026, 5, 10, 10);
const SCOPE = {
  source: "mixpanel",
  mixpanelRegion: "us",
  mixpanelProjectId: "12345",
  hapsuProjectId: "default",
} as const;

const params = validateImportParams(
  {
    source: "mixpanel",
    runId: "mp-1",
    mixpanelRegion: "us",
    mixpanelProjectId: "12345",
    projectId: "default",
    fromDay: "2026-06-10",
    toDay: "2026-06-11",
    retentionDays: 365,
    now: "2026-06-20T12:00:00Z",
  },
  new Date("2026-06-20T12:00:00Z"),
);
const BATCH = { batchRunId: "mp-1-b001", fromDay: "2026-06-10", toDay: "2026-06-11" };
const STAGE = stageBatchCommand(params, BATCH, [], OWNER);

let baseDir: string;
beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "hapsu-mp-stage-"));
});
afterEach(async () => {
  await rm(baseDir, { recursive: true, force: true });
});

async function run(
  command: Pick<JobCommand, "job" | "args">,
  deps: StageCliDeps = {},
  env: Record<string, string | undefined> = { MIXPANEL_SERVICE_ACCOUNT: PAIR },
) {
  let out = "";
  const code = await runStageCli(
    [command.job, ...command.args],
    { HAPSU_IMPORT_BASE_DIR: baseDir, ...env },
    {
      sleep: async () => {},
      now: () => new Date("2026-06-20T12:00:00Z"),
      ...deps,
      stdout: (text) => {
        out += text;
      },
    },
  );
  expect(out.trim().split("\n")).toHaveLength(1);
  for (const form of [PAIR, SECRET, BASE64]) expect(out).not.toContain(form);
  const outcome = classify({
    exitCode: code,
    stdout: out,
    stderrTail: "",
    durationMs: 1,
    timedOut: false,
    reusedContainer: true,
  });
  return { code, json: JSON.parse(out) as Record<string, unknown>, kind: outcome.kind };
}

const event = (id: string, props: Record<string, unknown> = {}) => ({
  event: "Order Completed",
  properties: {
    time: T,
    distinct_id: "user-1",
    $user_id: "user-1",
    $device_id: "device-1",
    $insert_id: id,
    mp_lib: "web",
    $mp_api_timestamp_ms: T + 1_000,
    ...props,
  },
});
const ndjson = (events: readonly unknown[]) => events.map((e) => JSON.stringify(e)).join("\n");

/** An injected `fetch` that answers every request with `respond()`. */
function answering(respond: () => Response): { fetch: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetch: async (input) => {
      urls.push(String(input));
      return respond();
    },
  };
}
const exporting = (events: readonly unknown[]) =>
  answering(() => new Response(new Uint8Array(gzipSync(ndjson(events)))));

const engineWith = (rows: unknown[][]): QueryEngine => ({
  explain: async () => ({ ok: true, value: { estimatedBytes: 0, plan: {}, elapsedMs: 1 } }),
  query: async (sql) => ({
    ok: true,
    value: {
      columns: (sql.includes("physical_rows")
        ? ["day", "physical_rows", "distinct_ids"]
        : ["day", "event_name", "events"]
      ).map((name) => ({ name, type: "VARCHAR" })),
      rows: sql.includes("physical_rows") ? [] : rows,
      metrics: { bytesScanned: 0, filesScanned: 0, storageRequests: 0, cacheHits: 0 },
      elapsedMs: 1,
    },
  }),
});

describe("a Mixpanel import through the Workflow's own commands", () => {
  it("prepares, stages, advances the watermark, verifies and cleans up", async () => {
    const root = new FileObjectStore(baseDir);
    const prep = await run(stagePrepareRunCommand(params, OWNER));
    expect(prep.json).toMatchObject({ ok: true, status: "ready", batch_count: 1 });
    expect(await readImportProfile(root, SCOPE)).toMatchObject({ mixpanel_timezone: "UTC" });
    expect((await run(stageRefreshLockCommand(OWNER, "mixpanel"))).code).toBe(0);

    const { fetch, urls } = exporting([
      event("a"),
      // An identical repeat, as some projects export each event once per requested day (#265).
      event("a"),
      event("b", { time: T + 60_000, $mp_api_timestamp_ms: T + 61_000 }),
      event("", { $insert_id: undefined }),
      event("bad", { distinct_id: undefined, $user_id: undefined, $device_id: undefined }),
      event("outside", { time: T - 3 * 86_400_000, $mp_api_timestamp_ms: T - 3 * 86_400_000 }),
    ]);
    const staged = await run(STAGE, { fetch });
    expect(staged.json).toMatchObject({
      ok: true,
      status: "staged",
      rows_streamed: 6,
      accepted_events: 3,
      repeated_rows: 1,
      rejected: { "mixpanel.missing_distinct_id": 1 },
      deduplicated_edges: 3,
      insert_id_missing: 1,
      verify_days_written: 2,
    });
    // Late delivery needs 6 earlier days and a zone east or west of UTC one later day.
    const query = new URL(urls[0] as string).searchParams;
    expect(urls).toHaveLength(1);
    expect([query.get("from_date"), query.get("to_date")]).toEqual(["2026-06-04", "2026-06-12"]);
    // Only rows the batch can keep cross the wire (#268).
    expect(query.get("where")).toBe(mixpanelStampWhere("2026-06-10", "2026-06-11"));

    const advanced = await run(
      stageAdvanceWatermarkCommand(params, "2026-06-10", "2026-06-11", OWNER),
    );
    expect(advanced.json).toMatchObject({ ok: true, advanced: true });

    // Checking needs no Mixpanel credential and sends Mixpanel nothing.
    const verify = stageVerifyCommand({ ...params, action: "verify" }, OWNER);
    const offline: StageCliDeps = {
      fetch: async () => {
        throw new Error("verify must not use the network");
      },
    };
    const verified = await run(
      verify,
      { ...offline, createQueryEngine: () => engineWith([["2026-06-10", "Order Completed", 3]]) },
      {},
    );
    expect(verified.json).toMatchObject({ ok: true, status: "verified", total_hapsu_events: 3 });
    const short = await run(
      verify,
      { ...offline, createQueryEngine: () => engineWith([["2026-06-10", "Order Completed", 2]]) },
      {},
    );
    expect(short.json).toMatchObject({ ok: false, error_code: "verify_failed" });

    const cleaned = await run(stageCleanupRunCommand("mp-1", OWNER, { source: "mixpanel" }));
    expect(cleaned.json).toMatchObject({ ok: true, lock_released: true });
    expect(await root.get(runLockKey())).toBeNull();
  });

  it("marks every command with its source, and has no PostHog export commands", () => {
    for (const command of [
      stagePrepareRunCommand(params, OWNER),
      stageRefreshLockCommand(OWNER, params.source),
      STAGE,
      stageAdvanceWatermarkCommand(params, "2026-06-10", "2026-06-11", OWNER),
      stageVerifyCommand(params, OWNER),
      stageCleanupRunCommand("mp-1", OWNER, { source: params.source }),
    ]) {
      expect(command.source).toBe("mixpanel");
    }
    expect(() => stageExportStartCommand(params, BATCH)).toThrow(/does not apply/);
    expect(() => stageExportStatusCommand(params, ["e1"], OWNER)).toThrow(/does not apply/);
  });

  it("keeps the Worker's copies of the shared constants equal to the CLI's", () => {
    expect(JOBS_MIXPANEL_REGIONS).toEqual(MIXPANEL_REGIONS);
    expect(JOBS_MAX_RATE_LIMIT_WAITS).toBe(MAX_RATE_LIMIT_WAITS);
    expect(DEFAULT_BATCH_DAYS).toBe(WINDOW_BATCH_DAYS);
  });

  it("announces both sources and profiles in every wrangler environment", async () => {
    const path = new URL("../../../apps/jobs/wrangler.jsonc", import.meta.url);
    const config = parseJsonc(await readFile(path, "utf-8")) as {
      vars: Record<string, string>;
      env: Record<string, { vars: Record<string, string> }>;
    };
    for (const { vars } of [config, ...Object.values(config.env)]) {
      expect(vars.HAPSU_IMPORT_SOURCES).toBe(IMPORT_CAPABILITIES.join(","));
    }
  });

  it("stages an empty export", async () => {
    await run(stagePrepareRunCommand(params, OWNER));
    const { fetch } = answering(() => new Response("", { headers: { "content-length": "0" } }));
    expect((await run(STAGE, { fetch })).json).toMatchObject({
      ok: true,
      status: "empty",
      chunks: 0,
      verify_days_written: 2,
    });
  });
});

describe("failed Mixpanel batches", () => {
  const failingWith = async (respond: () => Response) => {
    await run(stagePrepareRunCommand(params, OWNER));
    const result = await run(STAGE, { fetch: answering(respond).fetch });
    // Nothing of a failed attempt stays behind.
    expect(await new FileObjectStore(join(baseDir, "staging")).list("")).toEqual([]);
    return result;
  };

  it("reports 429 as rate_limited with the wait Mixpanel asked for", async () => {
    const res = await failingWith(
      () => new Response(`slow down ${PAIR}`, { status: 429, headers: { "retry-after": "1800" } }),
    );
    expect(res.json).toMatchObject({ error_code: "rate_limited", retry_after_seconds: 1_800 });
    expect(res.code).toBe(1);
  });

  it("reports 401 as terminal without any form of the credential", async () => {
    const res = await failingWith(
      () => new Response(`${PAIR} ${SECRET} ${BASE64}`, { status: 401 }),
    );
    expect(res.json).toMatchObject({ error_code: "mixpanel_auth", http_status: 401 });
    expect(res.kind).toBe("terminal");
  });

  it("retries a truncated export and a connection lost mid-body", async () => {
    const gz = gzipSync(ndjson(Array.from({ length: 200 }, (_, i) => event(`id-${i}`))));
    const cut = await failingWith(() => new Response(new Uint8Array(gz.subarray(0, -8))));
    expect(cut.json.error_code).toBe("transient");
    expect(cut.kind).toBe("retryable");
    const reset = await failingWith(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(gz.subarray(0, 100)));
              controller.error(new TypeError("terminated"));
            },
          }),
        ),
    );
    expect(reset.json.error_code).toBe("transient");
    expect(reset.kind).toBe("retryable");
  });

  it("stops on a wrong project timezone", async () => {
    const ahead = { time: T + 9 * 3_600_000, $mp_api_timestamp_ms: T };
    const res = await failingWith(() => new Response(ndjson([event("a", ahead)])));
    expect(res.json).toMatchObject({
      error_code: "timezone_mismatch",
      rows_ahead: 1,
      rows_checked: 1,
    });
    expect(res.kind).toBe("terminal");
  });

  it("needs a well-formed MIXPANEL_SERVICE_ACCOUNT", async () => {
    await run(stagePrepareRunCommand(params, OWNER));
    for (const value of [undefined, "no-separator-here", "user:e"]) {
      const res = await run(STAGE, {}, { MIXPANEL_SERVICE_ACCOUNT: value });
      expect(res.code).toBe(2);
      expect(res.json.error_code).toBe("config_error");
      expect(res.json.error).toContain("MIXPANEL_SERVICE_ACCOUNT");
      if (value) expect(JSON.stringify(res.json)).not.toContain(value);
    }
  });
});

describe("source flags", () => {
  const prepare = (...extra: string[]) => ({
    job: "prepare-run",
    args: [...stagePrepareRunCommand(params, OWNER).args, ...extra],
  });

  it.each([
    ["a PostHog flag", ["--posthog-project", "1"]],
    ["the PostHog lookback", ["--export-lookback-days", "1"]],
    ["an unknown timezone", ["--mixpanel-timezone", "Mars/Olympus"]],
    ["an unknown region", ["--mixpanel-region", "ap"]],
    ["an unknown source", ["--source", "amplitude"]],
    ["a project ID that is not a number", ["--mixpanel-project", "abc"]],
  ])("rejects %s before taking the lock", async (_label, extra) => {
    const res = await run(prepare(...extra));
    expect(res.json.error_code).toBe("config_error");
    expect(await new FileObjectStore(baseDir).get(runLockKey())).toBeNull();
  });

  it("rejects Mixpanel flags on a PostHog import", async () => {
    const posthog = validateImportParams(
      {
        runId: "ph-1",
        posthogHost: "https://us.posthog.com",
        posthogProjectId: "1",
        projectId: "default",
        now: "2026-06-20T12:00:00Z",
      },
      new Date("2026-06-20T12:00:00Z"),
    );
    const { args } = stagePrepareRunCommand(posthog, OWNER);
    const res = await run({ job: "prepare-run", args: [...args, "--mixpanel-project", "1"] });
    expect(res.json.error_code).toBe("config_error");
  });

  it("redacts all three forms of the service account", () => {
    expect(collectEnvSecrets({ MIXPANEL_SERVICE_ACCOUNT: PAIR })).toEqual([PAIR, SECRET, BASE64]);
  });
});

describe("REL-5: connection failures and body reads", () => {
  const lost = (code: string) =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error(`getaddrinfo ${code} host`), { code }),
    });

  it.each(["ENOTFOUND", "ECONNREFUSED", "EHOSTUNREACH"])(
    "treats %s as final only in prepare-run",
    async (code) => {
      const openStores = async () => {
        throw new StoreError(`R2: ${code}`);
      };
      const inPrepare = await run(stagePrepareRunCommand(params, OWNER), { openStores });
      expect(inPrepare.kind).toBe("terminal");
      for (const command of [
        stageRefreshLockCommand(OWNER),
        STAGE,
        stageAdvanceWatermarkCommand(params, "2026-06-10", "2026-06-11", OWNER),
        stageVerifyCommand(params, OWNER),
        stageCleanupRunCommand("mp-1", OWNER),
      ]) {
        const later = await run(command, { openStores });
        expect(later.json.error_code, command.job).toBe("transient");
        expect(later.kind).toBe("retryable");
      }
      const thrown = await run(STAGE, {
        openStores: async () => {
          throw lost(code);
        },
      });
      expect(thrown.kind).toBe("retryable");
    },
  );

  /** A response whose headers arrive and whose body then breaks off. */
  const breaking = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"id":'));
          controller.error(new TypeError("terminated"));
        },
      }),
      { status: 200 },
    );

  it("wraps a PostHog body that breaks off", async () => {
    const client = new PostHogClient({
      host: "https://us.posthog.com",
      projectId: "1",
      apiKey: "phx_fake_key",
      fetch: async () => breaking(),
      sleep: async () => {},
    });
    const err = await client.getExport("e1").catch((e) => e);
    expect(["PostHogExportError", "NetworkRetryError"]).toContain(err.name);
    const res = await run(STAGE, {
      openStores: async () => {
        throw err;
      },
    });
    expect(res.json.error_code).toBe("transient");
  });

  it("wraps an R2 body that breaks off", async () => {
    const store = new R2Store({
      accountId: "0".repeat(32),
      bucket: "b",
      prefix: "import/",
      credentials: { accessKeyId: "fake-key-id", secretAccessKey: "fake-secret-key" },
      fetch: async () => breaking(),
      retry: { sleep: async () => {} },
    });
    const res = await run(STAGE, {
      openStores: async () => {
        await store.get("x");
        throw new Error("the read should have failed");
      },
    });
    expect(res.json.error_code).toBe("transient");
  });
});
