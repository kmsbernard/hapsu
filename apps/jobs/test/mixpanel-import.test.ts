// spec: 6.9.mixpanel
import { introspectWorkflowInstance, runInDurableObject } from "cloudflare:test";
import { env, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { CLI_PATH, type JobsContainer } from "../src/container.ts";
import type { Env } from "../src/env.ts";
import {
  type ImportParams,
  importSecretProblem,
  rateLimitSleepSeconds,
  stagePrepareRunCommand,
} from "../src/import-commands.ts";
import {
  IMPORT_STAGE_POLICY,
  MAX_RATE_LIMIT_WAITS,
  mixpanelStageTimeoutHint,
  validateImportParams,
} from "../src/import-workflow.ts";
import { type JobCommand, type JobRun, redact, redactions } from "../src/jobs.ts";
import { type JobRunner, runJobStep, STEP_DEADLINE_MARGIN_MS } from "../src/run-job.ts";
import {
  attachFake,
  FakeContainer,
  MIXPANEL_PAIR,
  MIXPANEL_SECRET,
  POSTHOG_KEY,
  report,
} from "./helpers.ts";

const BASE64 = btoa(MIXPANEL_PAIR);
const FORMS = [MIXPANEL_PAIR, MIXPANEL_SECRET, BASE64];
const PARAMS: ImportParams = {
  source: "mixpanel",
  runId: "mp-1",
  mixpanelRegion: "us",
  mixpanelProjectId: "12345",
  projectId: "default",
  now: "2026-06-20T12:00:00Z",
};

const line = (fields: Record<string, unknown>) => `${JSON.stringify(fields)}\n`;
const ok = (fields: Record<string, unknown>) => ({
  exitCode: 0,
  stdout: line({ ok: true, ...fields }),
});
const PREPARED = ok({
  status: "ready",
  from_day: "2026-06-10",
  to_day: "2026-06-10",
  watermark: null,
  batches: [
    {
      index: 1,
      batch_run_id: "mp-1-b001",
      from_day: "2026-06-10",
      to_day: "2026-06-10",
      day_count: 1,
    },
  ],
});
const RATE_LIMITED = {
  exitCode: 1,
  stdout: line({ ok: false, error: "HTTP 429", error_code: "rate_limited" }),
};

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

async function start(id: string, fake: FakeContainer, params: ImportParams = PARAMS) {
  await attachFake(id, fake, env.IMPORT_CONTAINER);
  const instance = await introspectWorkflowInstance(env.IMPORT_WORKFLOW, id);
  instances.push(instance);
  await instance.modify(async (m) => {
    await m.disableRetryDelays();
    await m.disableSleeps();
  });
  await env.IMPORT_WORKFLOW.create({ id, params });
  return instance;
}

/** `prepare-run`, `stage`, `import plan`, ... without arguments. */
const labels = (fake: FakeContainer) =>
  fake.jobs.map(({ cmd }) => (cmd[0] === CLI_PATH ? `${cmd[1]} ${cmd[2]}` : cmd[2]));

describe("Mixpanel import params", () => {
  const at = new Date("2026-06-20T12:00:00Z");

  it("applies defaults", () => {
    expect(validateImportParams(PARAMS, at)).toMatchObject({
      source: "mixpanel",
      action: "import",
      mixpanelTimezone: "UTC",
      batchDays: 5,
    });
    const zone = (mixpanelTimezone: string) =>
      validateImportParams({ ...PARAMS, mixpanelTimezone }, at);
    expect(zone("America/Argentina/Buenos_Aires")).toMatchObject({ source: "mixpanel" });
    expect(() => zone("--from")).toThrow(/mixpanelTimezone/);
  });

  it.each([
    ["a service account", { serviceAccount: MIXPANEL_PAIR }],
    ["a secret", { mixpanelSecret: MIXPANEL_SECRET }],
    ["a PostHog host", { posthogHost: "https://us.posthog.com" }],
    ["the PostHog lookback", { exportLookbackDays: 1 }],
    ["an unknown region", { mixpanelRegion: "ap" }],
    ["a project ID that is not a number", { mixpanelProjectId: "a/b" }],
    ["an unknown source", { source: "amplitude" }],
  ])("rejects %s", (_label, extra) => {
    const attempt = () => validateImportParams({ ...PARAMS, ...extra }, at);
    expect(attempt).toThrow();
    try {
      attempt();
    } catch (err) {
      for (const form of FORMS) expect(String(err)).not.toContain(form);
    }
  });

  it("still reads params without a source as PostHog", () => {
    const posthog = {
      runId: "r",
      posthogHost: "https://us.posthog.com",
      posthogProjectId: "1",
      projectId: "default",
    };
    expect(validateImportParams(posthog, at)).not.toHaveProperty("source");
    expect(() => validateImportParams({ ...posthog, mixpanelRegion: "us" }, at)).toThrow(/unknown/);
    const command = stagePrepareRunCommand(validateImportParams(posthog, at), "wf");
    expect(command).not.toHaveProperty("source");
    expect(command.args).not.toContain("--source");
  });
});

describe("the Mixpanel credential", () => {
  it("is redacted as a pair, as the bare secret and as Base64", () => {
    const pairs = redactions({ MIXPANEL_SERVICE_ACCOUNT: MIXPANEL_PAIR });
    expect(redact(`${BASE64} ${MIXPANEL_SECRET} ${MIXPANEL_PAIR}`, pairs)).toBe(
      Array(3).fill("<mixpanel-service-account>").join(" "),
    );
  });

  it.each(["user:e", "user:1", "finished", "user:finished"])(
    "malformed or not (%s), never changes the output of another job",
    async (value) => {
      const stdout = line({ ok: true, job: "ttl", status: "finished", n: 1 });
      const jobs = [
        [env.JOBS_CONTAINER, { argv: ["ttl"] }],
        [env.GDPR_CONTAINER, { argv: ["gdpr", "plan"] }],
        [env.IMPORT_CONTAINER, { argv: ["import", "plan"] }],
        [env.IMPORT_CONTAINER, { argv: ["stage"], runner: "node-stage" }],
      ] as const;
      for (const [i, [namespace, request]] of jobs.entries()) {
        const name = `mp-bad-${value}-${i}`;
        await attachFake(name, new FakeContainer([{ exitCode: 0, stdout }]), namespace);
        const run = await runInDurableObject(
          namespace.getByName(name),
          (instance: JobsContainer) => {
            const target = instance as unknown as { env: Env };
            target.env = { ...target.env, MIXPANEL_SERVICE_ACCOUNT: value };
            return instance.runJob({
              ...request,
              argv: [...request.argv],
              timeoutMs: 60_000,
              freshContainer: false,
            });
          },
        );
        expect(run.stdout).toBe(stdout);
      }
    },
  );

  it("stops a Mixpanel import before the container starts when missing or malformed", () => {
    const params = validateImportParams(PARAMS, new Date("2026-06-20T12:00:00Z"));
    const problem = (value: string | undefined, p = params) =>
      importSecretProblem(p, { MIXPANEL_SERVICE_ACCOUNT: value, POSTHOG_API_KEY: undefined });
    expect(problem(MIXPANEL_PAIR)).toBeNull();
    expect(problem(undefined)).toBe(
      "MIXPANEL_SERVICE_ACCOUNT secret is not configured on hapsu-jobs",
    );
    expect(problem("user:qz")).toMatch(/^MIXPANEL_SERVICE_ACCOUNT must be .* at least 8/);
    expect(problem("user:qz")).not.toContain("qz");
    expect(problem("user:qz", { ...params, action: "verify" })).toBeNull();
    const posthog = validateImportParams(
      {
        runId: "r",
        posthogHost: "https://us.posthog.com",
        posthogProjectId: "1",
        projectId: "default",
      },
      new Date("2026-06-20T12:00:00Z"),
    );
    expect(problem("user:qz", posthog)).toBe(
      "POSTHOG_API_KEY secret is not configured on hapsu-jobs",
    );
    expect(importSecretProblem(posthog, { POSTHOG_API_KEY: POSTHOG_KEY })).toBeNull();
  });

  it("reaches only node-stage processes of a Mixpanel import", async () => {
    const leak = FORMS.join(" ");
    const fake = new FakeContainer([
      { exitCode: 0, stdout: report({ ok: true, leak }), stderr: leak },
    ]);
    await attachFake("mp-iso", fake, env.IMPORT_CONTAINER);
    const container = env.IMPORT_CONTAINER.getByName("mp-iso");
    const request = { timeoutMs: 60_000, freshContainer: false };
    const run = await container.runJob({
      ...request,
      argv: ["stage"],
      runner: "node-stage",
      source: "mixpanel",
    });
    await container.runJob({ ...request, argv: ["stage"], runner: "node-stage" });
    await container.runJob({ ...request, argv: ["import", "plan"], source: "mixpanel" });
    const credentials = fake.jobs.map(({ options }) => [
      options?.env?.MIXPANEL_SERVICE_ACCOUNT,
      options?.env?.POSTHOG_API_KEY,
    ]);
    expect(credentials).toEqual([
      [MIXPANEL_PAIR, undefined],
      [undefined, POSTHOG_KEY],
      [undefined, undefined],
    ]);
    expect(fake.starts[0]?.env).toBeUndefined();
    for (const form of FORMS) {
      expect(run.stdout).not.toContain(form);
      expect(run.stderrTail).not.toContain(form);
    }
  });
});

it("waits 15 minutes to 1 hour on a rate limit, as Retry-After asks", () => {
  const seconds = (retry_after_seconds?: number) =>
    rateLimitSleepSeconds({
      ok: false,
      ...(retry_after_seconds === undefined ? {} : { retry_after_seconds }),
    });
  expect([seconds(), seconds(5), seconds(1_800), seconds(86_400)]).toEqual([
    900, 900, 1_800, 3_600,
  ]);
});

describe("ImportWorkflow with source: mixpanel", { timeout: 30_000 }, () => {
  it("stages without export steps, waits out 429s, and reports what it left out", async () => {
    const fake = new FakeContainer([
      PREPARED,
      RATE_LIMITED,
      ok({ status: "refreshed" }),
      RATE_LIMITED,
      ok({ status: "refreshed" }),
      ok({
        status: "staged",
        chunks: 2,
        total_input_rows: 12,
        accepted_edges: 1,
        rejected: { "mixpanel.missing_distinct_id": 2 },
        discarded: {},
        dropped_edges: { placeholder_id: 1 },
        deduplicated_edges: 3,
        repeated_rows: 5,
        insert_id_missing: 4,
      }),
      ok({ status: "planned", run_id: "mp-1-b001", days: ["2026-06-10"], pending_chunks: 2 }),
      ok({ status: "loaded", day: "2026-06-10", rows: 11 }),
      ok({ status: "finalized" }),
      ok({ advanced: true, watermark: { last_completed_day: "2026-06-10" } }),
      ok({ status: "cleaned", lock_released: true }),
    ]);
    const instance = await start("mp-rate-limited", fake);
    await expect(instance.waitForStatus("complete")).resolves.not.toThrow();
    const output = await instance.getOutput();
    expect(output).toMatchObject({
      status: "loaded",
      rowsLoaded: 11,
      details: {
        rejected: { "mixpanel.missing_distinct_id": 2 },
        droppedEdges: { placeholder_id: 1 },
        deduplicatedEdges: 3,
        repeatedRows: 5,
        insertIdMissing: 4,
      },
    });
    expect(labels(fake)).toEqual([
      "prepare-run",
      "stage",
      "refresh-lock",
      "stage",
      "refresh-lock",
      "stage",
      "import plan",
      "import load",
      "import finalize",
      "advance-watermark",
      "cleanup-run",
    ]);
    for (const { cmd, options } of fake.jobs) {
      expect(options?.env?.POSTHOG_API_KEY).toBeUndefined();
      expect(options?.env?.MIXPANEL_SERVICE_ACCOUNT).toBe(
        cmd[0] === CLI_PATH ? undefined : MIXPANEL_PAIR,
      );
      for (const form of FORMS) expect(cmd.join(" ")).not.toContain(form);
    }
    for (const form of FORMS) {
      expect(JSON.stringify(output)).not.toContain(form);
      expect(logged()).not.toContain(form);
    }
  });

  it("gives up after the last allowed wait and cleans up", async () => {
    const fake = new FakeContainer([], (args) => {
      if (args.includes("prepare-run")) return PREPARED;
      return args.includes("stage") ? RATE_LIMITED : ok({ status: "ok" });
    });
    const instance = await start("mp-rate-cap", fake);
    await expect(instance.waitForStatus("errored")).resolves.not.toThrow();
    const ran = labels(fake);
    expect(ran.filter((l) => l === "stage")).toHaveLength(MAX_RATE_LIMIT_WAITS + 1);
    expect(ran.filter((l) => l === "refresh-lock")).toHaveLength(MAX_RATE_LIMIT_WAITS);
    expect(ran).toContain("cleanup-run");
    expect(logged()).toContain("[rate_limited]");
  });
});

describe("a Mixpanel stage step that hits the 30-minute limit (#278)", () => {
  it.each([
    [5, "Rerun with --batch-days 2 (this run used 5)."],
    [4, "Rerun with --batch-days 2 (this run used 4)."],
    [3, "Rerun with --batch-days 1 (this run used 3)."],
    [2, "Rerun with --batch-days 1 (this run used 2)."],
    [30, "Rerun with --batch-days 15 (this run used 30)."],
    [1, "The batch is already one day (--batch-days 1), so a smaller --batch-days cannot help."],
  ])("with --batch-days %i names what to rerun with", (batchDays, hint) => {
    expect(mixpanelStageTimeoutHint(batchDays)).toBe(hint);
  });

  const run = (timedOut: boolean): JobRun => ({
    exitCode: 137,
    stdout: "",
    stderrTail: "",
    durationMs: IMPORT_STAGE_POLICY.timeoutMs - 30_000,
    timedOut,
    reusedContainer: true,
  });
  /** Calls the step like Workflows does: up to `retries.limit` retries unless the error is NonRetryable. */
  function retryingStep(): { step: WorkflowStep; attempts: () => number } {
    let attempts = 0;
    const step = {
      do: async <T>(
        _name: string,
        config: { retries: { limit: number } },
        cb: (ctx: { attempt: number }) => Promise<T>,
      ) => {
        for (;;) {
          attempts++;
          try {
            return await cb({ attempt: attempts });
          } catch (error) {
            if (error instanceof NonRetryableError || attempts > config.retries.limit) throw error;
          }
        }
      },
    } as unknown as WorkflowStep;
    return { step, attempts: () => attempts };
  }
  const runner = (timedOut: boolean): JobRunner => ({
    runJob: async () => run(timedOut),
    stop: async () => ({ wasRunning: false }),
  });
  const command: JobCommand = { runner: "node-stage", job: "stage", args: [] };

  it("fails the run once, without retry, and names a smaller --batch-days", async () => {
    const { step, attempts } = retryingStep();
    const error = await runJobStep(step, runner(true), "stage b066", command, IMPORT_STAGE_POLICY, {
      noRetryOnTimeout: mixpanelStageTimeoutHint(5),
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NonRetryableError);
    expect(attempts()).toBe(1);
    expect((error as Error).message).toBe(
      "stage b066: [step_timeout] timed out at the 30-minute step limit, not retried. Rerun with --batch-days 2 (this run used 5).",
    );
  });

  it("fails without retry when the runner has not returned at the deadline (slow start)", async () => {
    vi.useFakeTimers();
    try {
      const { step, attempts } = retryingStep();
      let calls = 0;
      const stuck: JobRunner = {
        runJob: () => {
          calls++;
          return new Promise<JobRun>(() => {});
        },
        stop: async () => ({ wasRunning: true }),
      };
      let settled: unknown;
      const pending = runJobStep(step, stuck, "stage b001", command, IMPORT_STAGE_POLICY, {
        noRetryOnTimeout: mixpanelStageTimeoutHint(5),
      }).then(
        () => {
          settled = "resolved";
        },
        (e: unknown) => {
          settled = e;
        },
      );
      const deadline = IMPORT_STAGE_POLICY.timeoutMs - STEP_DEADLINE_MARGIN_MS;
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(settled).toBeInstanceOf(NonRetryableError);
      expect((settled as Error).message).toBe(
        "stage b001: [step_timeout] timed out at the 30-minute step limit, not retried. Rerun with --batch-days 2 (this run used 5).",
      );
      // Before the Workflows step timeout (30 minutes from the attempt's start), and only once.
      expect(deadline).toBeLessThan(IMPORT_STAGE_POLICY.timeoutMs);
      expect(attempts()).toBe(1);
      expect(calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still retries a lost container that did not time out", async () => {
    const { step, attempts } = retryingStep();
    const error = await runJobStep(
      step,
      runner(false),
      "stage b066",
      command,
      IMPORT_STAGE_POLICY,
      {
        noRetryOnTimeout: mixpanelStageTimeoutHint(5),
      },
    ).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(NonRetryableError);
    expect(attempts()).toBe(IMPORT_STAGE_POLICY.retries.limit + 1);
  });

  it("retries a timeout as before when the step does not opt out", async () => {
    const { step, attempts } = retryingStep();
    const error = await runJobStep(
      step,
      runner(true),
      "stage b001",
      command,
      IMPORT_STAGE_POLICY,
    ).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(NonRetryableError);
    expect((error as Error).message).toBe("stage b001: timed out");
    expect(attempts()).toBe(IMPORT_STAGE_POLICY.retries.limit + 1);
  });
});
