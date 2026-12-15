// spec: 6.9.mixpanel-profiles
/** The profile phase of `ImportWorkflow`: order of steps, restarts, rate limits and failures. */
import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { CLI_PATH } from "../src/container.ts";
import {
  type ImportParams,
  MAX_PROFILE_RESTARTS,
  MAX_RATE_LIMIT_WAITS,
  parsePreparedBatches,
  parseProfileProgress,
  stageAdvanceProfileMarkerCommand,
  stageFetchProfilesCommand,
  stagePrepareRunCommand,
  stageProfilesCommand,
  stageVerifyCommand,
  validateImportParams,
} from "../src/import-commands.ts";
import { IMPORT_PROFILE_FETCH_POLICY } from "../src/import-workflow.ts";
import type { JobReport, JobRun, JobRunRequest } from "../src/jobs.ts";
import { freshStubRunner, type JobRunner } from "../src/run-job.ts";
import { attachFake, FakeContainer, MIXPANEL_PAIR, MIXPANEL_SECRET } from "./helpers.ts";

const S = "2026-06-10";
const PARAMS: ImportParams = {
  source: "mixpanel",
  runId: "mp-1",
  mixpanelRegion: "us",
  mixpanelProjectId: "12345",
  projectId: "default",
  now: "2026-06-20T12:00:00Z",
};
const AT = new Date("2026-06-20T12:00:00Z");

const answer = (exitCode: number, fields: Record<string, unknown>) => ({
  exitCode,
  stdout: `${JSON.stringify(fields)}\n`,
});
const ok = (fields: Record<string, unknown> = {}) => answer(0, { ok: true, ...fields });
const failed = (error_code: string, fields: Record<string, unknown> = {}) =>
  answer(1, { ok: false, error: `simulated ${error_code}`, error_code, ...fields });

const EVENT_BATCH = {
  index: 1,
  batch_run_id: "mp-1-b001",
  from_day: S,
  to_day: S,
  day_count: 1,
};
const prepared = (withEvents: boolean, sinceDay: string | null = null) =>
  ok({
    status: "ready",
    from_day: withEvents ? S : null,
    to_day: withEvents ? S : null,
    watermark: null,
    batches: withEvents ? [EVENT_BATCH] : [],
    profiles: {
      index: withEvents ? 2 : 1,
      batch_run_id: withEvents ? "mp-1-b002" : "mp-1-b001",
      snapshot_day: S,
      since_day: sinceDay,
    },
  });
/** `pages` read so far, of 60 pages with 1,000 profiles each. */
const progress = (pages: number) => ({
  next_page: pages,
  session_id: "session-1",
  page_size: 1_000,
  total: 60_000,
  fetched: pages * 1_000,
});
const NO_PAGES = { next_page: 0, session_id: null, page_size: null, total: null, fetched: 0 };
const partial = (pages: number) => ok({ status: "partial", ...progress(pages) });
const COMPLETE = ok({ status: "complete", ...progress(60) });
const RATE_LIMITED = "rate_limited";

/** Everything but fetching succeeds. `fetches` are the answers of the fetch steps, in order. */
function container(
  withEvents: boolean,
  fetches: ReturnType<typeof answer>[] | (() => ReturnType<typeof answer>),
  overrides: Record<string, ReturnType<typeof answer>> = {},
) {
  return new FakeContainer([], (args) => {
    const job = args[0] === "import" ? `import ${args[1]}` : (args[1] ?? args[0] ?? "");
    if (overrides[job]) return overrides[job];
    switch (job) {
      case "prepare-run":
        return prepared(withEvents);
      case "stage":
        return ok({ status: "staged", chunks: 1, total_input_rows: 7, rejected: {} });
      case "fetch-profiles":
        return typeof fetches === "function" ? fetches() : fetches.shift();
      case "stage-profiles":
        return ok({
          status: "staged",
          chunks: 3,
          total_input_rows: 60_000,
          rejected: { "mixpanel.missing_distinct_id": 2 },
          discarded: { "mixpanel.empty_profile": 3 },
          duplicate_profiles: 4,
        });
      case "import plan":
        return ok({ status: "planned", days: [S], pending_chunks: 1, skipped_chunks: 0 });
      case "import load":
        return ok({
          status: "loaded",
          day: S,
          rows: args.includes("mp-1-b001") && withEvents ? 7 : 59_991,
        });
      case "advance-watermark":
        return ok({ advanced: true, watermark: { last_completed_day: S } });
      default:
        return ok({ status: "ok" });
    }
  });
}

type Introspected = Awaited<ReturnType<typeof introspectWorkflowInstance>>;
const instances: Introspected[] = [];
let logs: MockInstance<typeof console.log>;
beforeEach(() => {
  logs = vi.spyOn(console, "log");
});
afterEach(async () => {
  try {
    await Promise.allSettled(instances.splice(0).map((instance) => instance.dispose()));
  } finally {
    logs.mockRestore();
  }
});
const logged = () => logs.mock.calls.map((call) => call.join(" ")).join("\n");

async function finish(
  id: string,
  fake: FakeContainer,
  status: "complete" | "errored",
  params: ImportParams = PARAMS,
) {
  await attachFake(id, fake, env.IMPORT_CONTAINER);
  const instance = await introspectWorkflowInstance(env.IMPORT_WORKFLOW, id);
  instances.push(instance);
  await instance.modify(async (m) => {
    await m.disableRetryDelays();
    await m.disableSleeps();
  });
  await env.IMPORT_WORKFLOW.create({ id, params });
  await expect(instance.waitForStatus(status)).resolves.not.toThrow();
  return status === "complete" ? await instance.getOutput() : undefined;
}

const labels = (fake: FakeContainer) =>
  fake.jobs.map(({ cmd }) => (cmd[0] === CLI_PATH ? `${cmd[1]} ${cmd[2]}` : cmd[2]));
const count = (fake: FakeContainer, label: string) =>
  labels(fake).filter((l) => l === label).length;
const commands = (fake: FakeContainer, label: string) =>
  fake.jobs.filter(({ cmd }) => cmd[2] === label).map(({ cmd }) => cmd.join(" "));
/** Names of finished steps, as logged. */
const stepNames = () =>
  [...logged().matchAll(/"step":"([^"]+)"/g)].map((match) => match[1] as string);

describe("profile params and commands", () => {
  const params = validateImportParams(PARAMS, AT);
  const profiles = { index: 2, batchRunId: "mp-1-b002", snapshotDay: S, sinceDay: "2026-06-01" };

  it("accepts noProfiles for Mixpanel only", () => {
    expect(params).toMatchObject({ noProfiles: false });
    const without = validateImportParams({ ...PARAMS, noProfiles: true }, AT);
    expect(stagePrepareRunCommand(without, "wf").args).toContain("--no-profiles");
    expect(stagePrepareRunCommand(params, "wf").args).not.toContain("--no-profiles");
    const verify = validateImportParams({ ...PARAMS, action: "verify", noProfiles: true }, AT);
    for (const command of [
      stagePrepareRunCommand(verify, "wf"),
      stageVerifyCommand(verify, "wf"),
    ]) {
      expect(command.args).not.toContain("--no-profiles");
    }
    expect(() => validateImportParams({ ...PARAMS, noProfiles: "yes" }, AT)).toThrow(/noProfiles/);
    const posthog = {
      runId: "r",
      posthogHost: "https://us.posthog.com",
      posthogProjectId: "1",
      projectId: "default",
    };
    expect(() => validateImportParams({ ...posthog, noProfiles: true }, AT)).toThrow(/unknown/);
    const ph = validateImportParams(posthog, AT);
    for (const build of [
      () => stageFetchProfilesCommand(ph, profiles, null, "wf"),
      () => stageProfilesCommand(ph, profiles, 1, "wf"),
      () => stageAdvanceProfileMarkerCommand(ph, profiles, "wf"),
    ]) {
      expect(build).toThrow(/only to a Mixpanel import/);
    }
  });

  it("accepts a run without batches only for profiles, and rejects malformed reports", () => {
    const parse = (extra: Record<string, unknown>) =>
      parsePreparedBatches({ ok: true, status: "ready", batches: [], ...extra } as JobReport);
    const entry = { index: 1, batch_run_id: "mp-1-b001", snapshot_day: S, since_day: null };
    expect(parse({ profiles: entry })).toMatchObject({
      batches: [],
      profiles: { index: 1, batchRunId: "mp-1-b001", snapshotDay: S, sinceDay: null },
    });
    expect(() => parse({})).toThrow(/batches/);
    for (const bad of [
      null,
      { ...entry, snapshot_day: "soon" },
      { ...entry, since_day: 5 },
      { ...entry, batch_run_id: "../x" },
      { ...entry, index: 0 },
    ]) {
      expect(() => parse({ profiles: bad })).toThrow(/profiles/);
    }
    expect(parseProfileProgress({ ok: true, ...NO_PAGES })).toBeNull();
    expect(() => parseProfileProgress({ ok: true })).toThrow(/next_page/);
    expect(() => parseProfileProgress({ ok: true, ...progress(1), total: "many" })).toThrow(
      /total/,
    );
  });
});

describe("ImportWorkflow profile phase", { timeout: 30_000 }, () => {
  it("imports profiles after the events, as one batch on the last day", async () => {
    const fake = container(true, [partial(25), partial(50), COMPLETE]);
    const output = await finish("mpp-full", fake, "complete");
    expect(labels(fake)).toEqual([
      "prepare-run",
      "stage",
      "import plan",
      "import load",
      "import finalize",
      "advance-watermark",
      "fetch-profiles",
      "fetch-profiles",
      "fetch-profiles",
      "stage-profiles",
      "import plan",
      "import load",
      "import finalize",
      "advance-profile-marker",
      "cleanup-run",
    ]);
    expect(output).toMatchObject({
      status: "loaded",
      fromDay: S,
      toDay: S,
      totalBatches: 1,
      rowsLoaded: 7,
      totalInputRows: 7,
      profiles: {
        snapshotDay: S,
        since: null,
        fetched: 60_000,
        rowsLoaded: 59_991,
        skippedChunks: 0,
        duplicates: 4,
        rejected: { "mixpanel.missing_distinct_id": 2 },
        discarded: { "mixpanel.empty_profile": 3 },
        restarts: 0,
      },
    });
    const fetches = commands(fake, "fetch-profiles");
    expect(fetches[0]).not.toContain("--session-id");
    expect(fetches[1]).toContain("--page 25 --session-id=session-1");
    expect(fetches[2]).toContain("--fetched 50000");
    expect(commands(fake, "stage-profiles")[0]).toContain("--fetched 60000");
    expect(stepNames()).toEqual(
      expect.arrayContaining([
        "fetch-profiles b002 p0",
        "fetch-profiles b002 p25",
        "stage-profiles b002",
        `load b002 ${S}`,
        "profile-marker b002",
      ]),
    );
    for (const { cmd, options } of fake.jobs) {
      expect(options?.env?.MIXPANEL_SERVICE_ACCOUNT).toBe(
        cmd[0] === CLI_PATH ? undefined : MIXPANEL_PAIR,
      );
    }
    for (const form of [MIXPANEL_PAIR, MIXPANEL_SECRET]) expect(logged()).not.toContain(form);
  });

  it("imports profiles alone when no event day is due", async () => {
    const fake = container(false, [COMPLETE]);
    const output = await finish("mpp-only", fake, "complete");
    expect(labels(fake)).toEqual([
      "prepare-run",
      "fetch-profiles",
      "stage-profiles",
      "import plan",
      "import load",
      "import finalize",
      "advance-profile-marker",
      "cleanup-run",
    ]);
    expect(output).toMatchObject({
      status: "loaded",
      fromDay: null,
      toDay: null,
      totalBatches: 0,
      rowsLoaded: 0,
      profiles: { fetched: 60_000 },
    });
  });

  it("records an empty snapshot without loading anything", async () => {
    const none = { next_page: 1, session_id: null, page_size: 1_000, total: 0, fetched: 0 };
    const fake = container(false, [ok({ status: "complete", ...none })], {
      "stage-profiles": ok({ status: "empty", chunks: 0, total_input_rows: 0, rejected: {} }),
    });
    const output = await finish("mpp-empty", fake, "complete");
    expect(output).toMatchObject({ status: "empty", profiles: { fetched: 0, rowsLoaded: 0 } });
    expect(labels(fake)).not.toContain("import plan");
    expect(count(fake, "advance-profile-marker")).toBe(1);
  });

  it("starts over on a lost session", async () => {
    const lost = failed("profiles_restart");
    const fake = container(true, [partial(25), lost, partial(25), lost, partial(25), COMPLETE]);
    const output = await finish("mpp-restart", fake, "complete");
    expect(output).toMatchObject({ profiles: { restarts: 2, fetched: 60_000 } });
    const fetches = commands(fake, "fetch-profiles");
    expect(fetches.map((c) => / --page (\d+)/.exec(c)?.[1] ?? "0")).toEqual([
      "0",
      "25",
      "0",
      "25",
      "0",
      "25",
    ]);
    expect(stepNames()).toEqual(
      expect.arrayContaining(["fetch-profiles b002 r1 p0", "fetch-profiles b002 r2 p25"]),
    );
  });

  it("gives up after two restarts with the events and their watermark in place", async () => {
    const fake = container(true, () => failed("profiles_restart"));
    await finish("mpp-restart-cap", fake, "errored");
    expect(count(fake, "fetch-profiles")).toBe(MAX_PROFILE_RESTARTS + 1);
    const ran = labels(fake);
    expect(ran.indexOf("advance-watermark")).toBeLessThan(ran.indexOf("fetch-profiles"));
    expect(ran).not.toContain("stage-profiles");
    expect(ran).not.toContain("advance-profile-marker");
    expect(ran).toContain("cleanup-run");
    expect(logged()).toContain("[profiles_incomplete]");
    expect(logged()).toContain("The events of this run are loaded and stay loaded.");
  });

  it("sleeps on a 429 and continues the same session with the pages it has", async () => {
    const fake = container(true, [
      failed(RATE_LIMITED, NO_PAGES),
      failed(RATE_LIMITED, { ...progress(10), retry_after_seconds: 1_800 }),
      failed(RATE_LIMITED, progress(10)),
      partial(35),
      COMPLETE,
    ]);
    const output = await finish("mpp-429", fake, "complete");
    expect(output).toMatchObject({ profiles: { restarts: 0, fetched: 60_000 } });
    expect(count(fake, "refresh-lock")).toBe(3);
    const fetches = commands(fake, "fetch-profiles");
    expect(fetches[1]).not.toContain("--page ");
    expect(fetches[2]).toContain("--page 10 --session-id=session-1");
    expect(fetches[3]).toContain("--page 10 --session-id=session-1");
    expect(new Set(stepNames()).size).toBe(stepNames().length);
  });

  it("counts 429 waits per page, and gives up at the limit", async () => {
    // Every step reads one page before the next 429, for longer than the limit allows in place.
    const advancing = Array.from({ length: MAX_RATE_LIMIT_WAITS + 4 }, (_, i) =>
      failed(RATE_LIMITED, progress(i + 1)),
    );
    const moving = container(true, [...advancing, COMPLETE]);
    expect(await finish("mpp-429-moving", moving, "complete")).toMatchObject({ status: "loaded" });

    const stuck = container(true, () => failed(RATE_LIMITED, progress(10)));
    await finish("mpp-429-cap", stuck, "errored");
    // The first answer read ten pages, so the waits start after it.
    expect(count(stuck, "fetch-profiles")).toBe(MAX_RATE_LIMIT_WAITS + 1);
    expect(logged()).toContain("[profiles_incomplete]");
    expect(labels(stuck)).not.toContain("stage-profiles");
  });

  it("retries a fetch step whose container was lost, from that step's first page (#292)", async () => {
    // The container restarted: the attempt returns no report.
    const lostContainer = { exitCode: 137, stdout: "" };
    const fake = container(true, [
      partial(25),
      lostContainer,
      lostContainer,
      partial(50),
      COMPLETE,
    ]);
    const output = await finish("mpp-lost", fake, "complete");
    expect(output).toMatchObject({ profiles: { restarts: 0, fetched: 60_000 } });
    const pages = commands(fake, "fetch-profiles").map((c) => / --page (\d+)/.exec(c)?.[1] ?? "0");
    expect(pages).toEqual(["0", "25", "25", "25", "50"]);
    expect(count(fake, "stage-profiles")).toBe(1);
  });

  it("gives up on a fetch step after its retries, with the events in place", async () => {
    const fake = container(true, () => ({ exitCode: 137, stdout: "" }));
    await finish("mpp-lost-cap", fake, "errored");
    expect(count(fake, "fetch-profiles")).toBe(IMPORT_PROFILE_FETCH_POLICY.retries.limit + 1);
    const ran = labels(fake);
    expect(ran.indexOf("advance-watermark")).toBeLessThan(ran.indexOf("fetch-profiles"));
    expect(ran).not.toContain("stage-profiles");
  });

  it("does not record the snapshot when loading it fails", async () => {
    const fake = container(false, [COMPLETE], { "import load": failed("load_failed") });
    await finish("mpp-load", fake, "errored");
    expect(labels(fake)).not.toContain("advance-profile-marker");
    expect(labels(fake)).toContain("import release");
  });

  it("stops on a report that shows no progress", async () => {
    const fake = container(false, () => ok({ status: "partial", ...NO_PAGES }));
    await finish("mpp-stuck", fake, "errored");
    expect(count(fake, "fetch-profiles")).toBe(1);
  });
});

describe("surviving a container or host restart (#292)", () => {
  it("gives the fetch step 4 retries after 2, 4, 8 and 16 minutes, inside the step limits", () => {
    expect(IMPORT_PROFILE_FETCH_POLICY.retries).toEqual({
      limit: 4,
      delay: "2 minutes",
      backoff: "exponential",
    });
    // Workflows caps one attempt at 30 minutes.
    expect(IMPORT_PROFILE_FETCH_POLICY.timeoutMs).toBe(30 * 60_000);
    const delaysMin = [1, 2, 3, 4].map((n) => 2 * 2 ** (n - 1));
    const worstCaseMin = 5 * 30 + delaysMin.reduce((a, b) => a + b, 0);
    expect(delaysMin).toEqual([2, 4, 8, 16]);
    expect(worstCaseMin).toBe(180);
  });

  it("asks for a new Durable Object stub on every call", async () => {
    const run: JobRun = {
      exitCode: 0,
      stdout: "",
      stderrTail: "",
      durationMs: 1,
      timedOut: false,
      reusedContainer: false,
    };
    const stubs: number[] = [];
    let made = 0;
    const runner = freshStubRunner((): JobRunner => {
      const id = ++made;
      return {
        runJob: async (_request: JobRunRequest) => {
          stubs.push(id);
          // The first stub's instance is gone, as at 16:03Z on 2026-12-15 (#244).
          if (id === 1) {
            throw new Error("Connection closed: this Durable Object instance is no longer active");
          }
          return run;
        },
        stop: async () => ({ wasRunning: false }),
      };
    });
    const request: JobRunRequest = { argv: ["x"], timeoutMs: 1_000, freshContainer: false };
    await expect(runner.runJob(request)).rejects.toThrow(/no longer active/);
    await expect(runner.runJob(request)).resolves.toBe(run);
    await runner.stop();
    expect(stubs).toEqual([1, 2]);
    expect(made).toBe(3);
  });
});
