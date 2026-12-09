// spec: 6.7.requirements
import { introspectWorkflowInstance } from "cloudflare:test";
import { env, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { CLI_PATH, IDLE_ENTRYPOINT, INACTIVITY_TIMEOUT_MS } from "../src/container.ts";
import { gdprChildInstanceId, leaseOwner, startGdprStep } from "../src/gdpr-workflow.ts";
import { runJobStep } from "../src/run-job.ts";
import { type TtlParams, TtlWorkflow } from "../src/ttl-workflow.ts";
import { ACCOUNT, attachFake, FakeContainer, report, TOKEN } from "./helpers.ts";

const DROPPED = {
  ok: true,
  dry_run: false,
  tables: [{ table: "events", status: "dropped" }],
};
const STRADDLES = {
  ok: false,
  tables: [
    { table: "events", status: "error", error: "TtlError: s3://b/f.parquet crosses the cutoff" },
  ],
};

type IntrospectedInstance = Awaited<ReturnType<typeof introspectWorkflowInstance>>;
const activeInstances: IntrospectedInstance[] = [];

let logs: MockInstance<typeof console.log>;
beforeEach(() => {
  logs = vi.spyOn(console, "log");
});
afterEach(async () => {
  try {
    await Promise.allSettled(activeInstances.splice(0).map((instance) => instance.dispose()));
  } finally {
    logs.mockRestore();
  }
});
// The local engine reports a generic message for an instance ended by NonRetryableError, so
// the tests read the reason from the structured logs.
const logged = () => logs.mock.calls.map((call) => call.join(" ")).join("\n");

/** A step that runs each callback once, recording its name. */
function stepOf(steps: string[]): WorkflowStep {
  return {
    do: async (name: string, _config: unknown, callback: (ctx: unknown) => Promise<unknown>) => {
      steps.push(name);
      return callback({ step: { name, count: 1 }, attempt: 1, config: {} });
    },
  } as unknown as WorkflowStep;
}

/**
 * A scheduled TTL instance. The local engine parses `schedules` but never fires them, and
 * create() cannot set `event.schedule`, so this drives run() directly with the event a schedule
 * delivers. The GDPR instance it starts gets a fake container whose queue is empty.
 */
async function scheduledRun(id: string, fake: FakeContainer) {
  await attachFake(id, fake);
  const gdprId = await gdprChildInstanceId(id);
  const gdprFake = new FakeContainer([
    {
      exitCode: 0,
      stdout: `${JSON.stringify({ job: "gdpr", action: "plan", ok: true, status: "empty" })}\n`,
    },
  ]);
  await attachFake(gdprId, gdprFake, env.GDPR_CONTAINER);
  const gdpr = await introspectWorkflowInstance(env.GDPR_WORKFLOW, gdprId);
  activeInstances.push(gdpr);
  await gdpr.modify(async (m) => {
    await m.disableRetryDelays();
  });
  const steps: string[] = [];
  // The runtime only lets the engine construct a WorkflowEntrypoint; run() reads just `env`.
  const run = () =>
    TtlWorkflow.prototype.run.call(
      { env } as unknown as TtlWorkflow,
      {
        payload: undefined as unknown as TtlParams,
        timestamp: new Date("2026-11-30T00:05:00Z"), // created just after midnight
        instanceId: id,
        workflowName: "hapsu-jobs-ttl",
        schedule: { cron: "37 18 * * SUN", scheduledTime: Date.UTC(2026, 10, 29, 18, 37) },
      },
      stepOf(steps),
    );
  return { gdpr, gdprId, gdprFake, steps, run };
}

async function start(id: string, fake: FakeContainer, params: Record<string, unknown>) {
  await attachFake(id, fake);
  const instance = await introspectWorkflowInstance(env.TTL_WORKFLOW, id);
  activeInstances.push(instance);
  await instance.modify(async (m) => {
    await m.disableRetryDelays();
  });
  await env.TTL_WORKFLOW.create({ id, params });
  return instance;
}

describe("TtlWorkflow", () => {
  it("starts the container, runs the job, returns its report, then stops the container", async () => {
    const fake = new FakeContainer([{ exitCode: 0, stdout: report(DROPPED) }]);
    await using instance = await start("wf-ok", fake, { dryRun: false, asOf: "2026-11-29" });
    await instance.waitForStatus("complete");

    expect(fake.events).toEqual(["start", "exec ttl --as-of 2026-11-29", "destroy"]);
    expect(fake.running).toBe(false);
    expect(fake.starts[0]).toEqual({ entrypoint: IDLE_ENTRYPOINT, enableInternet: true });
    expect(fake.inactivity).toEqual([INACTIVITY_TIMEOUT_MS]);
    expect(fake.jobs[0]?.cmd[0]).toBe(CLI_PATH);

    const ttl = await instance.waitForStepResult({ name: "ttl" });
    expect(await instance.waitForStepResult({ name: "stop container" })).toEqual({
      wasRunning: true,
    });
    const output = await instance.getOutput();
    expect(output).toEqual(ttl);
    expect(output).toMatchObject({
      job: "ttl",
      args: ["--as-of", "2026-11-29"],
      exitCode: 0,
      report: { job: "ttl", ...DROPPED },
      reportTruncated: false,
      attempt: 1,
      reusedContainer: false,
    });
  });

  it("runs the real TTL when started without params, as a schedule does", async () => {
    const fake = new FakeContainer();
    await using instance = await start("wf-no-params", fake, {});
    await instance.waitForStatus("complete");
    const today = new Date().toISOString().slice(0, 10);
    expect(fake.jobs[0]?.cmd.slice(1)).toEqual(["ttl", "--as-of", today]);
  });

  it("runs a dry run only when asked for one", async () => {
    const fake = new FakeContainer();
    await using instance = await start("wf-dry-run", fake, { dryRun: true, asOf: "2026-11-29" });
    await instance.waitForStatus("complete");
    expect(fake.jobs[0]?.cmd.slice(1)).toEqual(["ttl", "--dry-run", "--as-of", "2026-11-29"]);
  });

  it("runs a scheduled instance as of its trigger date, stops the container, then starts GDPR", async () => {
    const fake = new FakeContainer([{ exitCode: 0, stdout: report(DROPPED) }]);
    // Real Cloudflare Cron instance ID format (contains spaces and `*`).
    const id = "37 18 * * SUN-1795977420000";
    const scheduled = await scheduledRun(id, fake);
    const { gdprId, gdprFake, steps, run } = scheduled;
    await using gdpr = scheduled.gdpr;
    const result = await run();

    // GDPR is started only after TTL's container is stopped, so their commits never overlap.
    expect(steps).toEqual(["ttl", "stop container", "start gdpr"]);
    expect(fake.events).toEqual(["start", "exec ttl --as-of 2026-11-29", "destroy"]);
    expect(result).toMatchObject({ args: ["--as-of", "2026-11-29"], report: DROPPED });
    expect(logged()).toContain('"trigger":"schedule","cron":"37 18 * * SUN"');

    // The GDPR instance is a real run (no params) and runs to completion on its own.
    await gdpr.waitForStatus("complete");
    // Its units run under the job's lease, owned by the derived GDPR instance ID.
    expect(gdprId).toMatch(/^gdpr-37-18-SUN-1795977420000-[0-9a-f]{32}$/);
    expect(gdprFake.events).toEqual(["start", `exec gdpr plan --owner ${gdprId}`, "destroy"]);
    expect(logged()).toContain(`"gdprInstanceId":"${gdprId}","created":true`);

    // A replayed or retried start step finds the instance instead of creating a second one.
    const again = await startGdprStep(stepOf([]), env, id);
    expect(again).toEqual({ id: gdprId, created: false });
  });

  it("starts GDPR after a failed scheduled TTL as well", async () => {
    const fake = new FakeContainer([{ exitCode: 1, stdout: report(STRADDLES) }]);
    const scheduled = await scheduledRun("37 18 * * SUN-1796582220000", fake);
    const { steps, run } = scheduled;
    await using gdpr = scheduled.gdpr;
    await expect(run()).rejects.toThrow("crosses the cutoff");
    expect(steps).toEqual(["ttl", "stop container", "start gdpr"]);
    await gdpr.waitForStatus("complete");
  });

  it("does not start GDPR from a manual run", async () => {
    const fake = new FakeContainer();
    await using instance = await start("wf-manual-no-gdpr", fake, { asOf: "2026-11-29" });
    await instance.waitForStatus("complete");
    await expect(
      env.GDPR_WORKFLOW.get(await gdprChildInstanceId("wf-manual-no-gdpr")),
    ).rejects.toThrow();
  });

  it("passes retention and table overrides as CLI flags", async () => {
    const fake = new FakeContainer();
    await using instance = await start("wf-flags", fake, {
      dryRun: true,
      asOf: "2026-11-29",
      retentionDays: 30,
      tables: ["events", "identity_edges"],
    });
    await instance.waitForStatus("complete");
    expect(fake.jobs[0]?.cmd.slice(1)).toEqual([
      "ttl",
      "--dry-run",
      "--as-of",
      "2026-11-29",
      "--retention-days",
      "30",
      "--table",
      "events",
      "--table",
      "identity_edges",
    ]);
  });

  it("rejects invalid params without starting a container", async () => {
    const fake = new FakeContainer();
    await using instance = await start("wf-bad-params", fake, { tables: ["--catalog=x"] });
    await instance.waitForStatus("errored");
    expect(fake.events).toEqual([]);
    expect(logged()).toContain("invalid table name");
  });

  it("retries a run with no report in a fresh container", async () => {
    const fake = new FakeContainer([
      { exitCode: 137, stderr: "Killed" },
      { exitCode: 0, stdout: report(DROPPED) },
    ]);
    await using instance = await start("wf-retry-kill", fake, {
      dryRun: false,
      asOf: "2026-11-29",
    });
    await instance.waitForStatus("complete");

    expect(fake.jobs).toHaveLength(2);
    expect(fake.events).toEqual([
      "start",
      "exec ttl --as-of 2026-11-29",
      "destroy", // attempt 2 replaces the container
      "start",
      "exec ttl --as-of 2026-11-29",
      "destroy", // stop step
    ]);
    expect(await instance.getOutput()).toMatchObject({ attempt: 2, exitCode: 0 });
  });

  it("retries when the container cannot run the command", async () => {
    const fake = new FakeContainer([
      new Error("container unavailable"),
      { exitCode: 0, stdout: report(DROPPED) },
    ]);
    await using instance = await start("wf-retry-exec", fake, {
      dryRun: false,
      asOf: "2026-11-29",
    });
    await instance.waitForStatus("complete");
    expect(fake.jobs).toHaveLength(2);
    expect(fake.running).toBe(false);
  });

  it("gives up after the retry limit and still stops the container", async () => {
    const fake = new FakeContainer([
      { exitCode: 137 },
      { exitCode: 137 },
      { exitCode: 137 },
      { exitCode: 137 },
    ]);
    await using instance = await start("wf-retry-exhausted", fake, { asOf: "2026-11-29" });
    await instance.waitForStatus("errored");
    expect(fake.jobs).toHaveLength(3); // 1 attempt + 2 retries
    expect(fake.running).toBe(false);
    expect(fake.events.at(-1)).toBe("destroy");
  });

  it("does not retry the job's own failure and stops the container", async () => {
    const fake = new FakeContainer([{ exitCode: 1, stdout: report(STRADDLES) }]);
    await using instance = await start("wf-terminal", fake, { dryRun: false, asOf: "2026-11-29" });
    await instance.waitForStatus("errored");

    expect(fake.jobs).toHaveLength(1);
    expect(fake.events).toEqual(["start", "exec ttl --as-of 2026-11-29", "destroy"]);
    expect(await instance.waitForStepResult({ name: "stop container" })).toEqual({
      wasRunning: true,
    });
    expect(logged()).toContain('"event":"jobs.step.failed"');
    expect(logged()).toContain("crosses the cutoff");
  });

  it("does not retry a configuration error", async () => {
    const config = { ok: false, error: "config: HAPSU_CATALOG_URI is not set" };
    const fake = new FakeContainer([{ exitCode: 2, stdout: report(config) }]);
    await using instance = await start("wf-config", fake, { asOf: "2026-11-29" });
    await instance.waitForStatus("errored");
    expect(fake.jobs).toHaveLength(1);
    expect(fake.running).toBe(false);
    expect(logged()).toContain("HAPSU_CATALOG_URI is not set");
  });

  it("passes the secrets only to the job process and keeps them out of logs and step output", async () => {
    // The job would never print these; a leak here checks the Worker's own redaction.
    const leaky = {
      ok: true,
      note: `token ${TOKEN} at https://catalog.cloudflarestorage.com/${ACCOUNT}/hapsu-test`,
    };
    const fake = new FakeContainer([
      { exitCode: 137, stderr: `Traceback: Authorization: Bearer ${TOKEN} account ${ACCOUNT}` },
      { exitCode: 0, stdout: report(leaky) },
    ]);
    await using instance = await start("wf-secrets", fake, { dryRun: false, asOf: "2026-11-29" });
    await instance.waitForStatus("complete");

    expect(fake.jobs[0]?.options?.env).toMatchObject({
      HAPSU_CATALOG_TOKEN: TOKEN,
      HAPSU_CATALOG_WAREHOUSE: `${ACCOUNT}_hapsu-test`,
      HAPSU_NAMESPACE: "hapsu",
    });
    expect(fake.jobs[0]?.options?.env).not.toHaveProperty("HAPSU_CATALOG_TYPE");
    for (const options of fake.starts) expect(options).not.toHaveProperty("env");

    const persisted = JSON.stringify([
      await instance.waitForStepResult({ name: "ttl" }),
      await instance.waitForStepResult({ name: "stop container" }),
      await instance.getOutput(),
    ]);
    expect(persisted).toContain("<catalog-uri>");
    const text = logged();
    expect(text).toContain("jobs.step.retryable");
    expect(text).toContain("jobs.step.ok");
    for (const text of [persisted, logged()]) {
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(ACCOUNT);
    }
  });
});

describe("gdprChildInstanceId and startGdprStep", () => {
  const WORKFLOW_ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}$/;

  it.each([
    "37 18 * * SUN-1795977420000",
    "*/5 * * * *-1795977420000",
    "wf-scheduled",
    "",
    "***   ///",
    "---leading-and-trailing---",
    "한국어-🔥-1795977420000",
    `${"a".repeat(61)}-boundary`,
    "x".repeat(140),
  ])("derives a valid, deterministic Workflows and lease-owner ID for %j", async (parentId) => {
    const first = await gdprChildInstanceId(parentId);
    const second = await gdprChildInstanceId(parentId);
    expect(first).toBe(second);
    expect(first).toMatch(WORKFLOW_ID);
    expect(first.length).toBeLessThanOrEqual(100);
    expect(leaseOwner(first)).toBe(first);
  });

  it("avoids collisions across punctuation variants and long prefixes", async () => {
    const parents = [
      "37 18 * * SUN-1795977420000",
      "37-18-SUN-1795977420000",
      "a b",
      "a*b",
      "a-b",
      "a_b",
      "",
      "***",
      `${"x".repeat(120)}-1`,
      `${"x".repeat(120)}-2`,
    ];
    const children = await Promise.all(parents.map((id) => gdprChildInstanceId(id)));
    expect(new Set(children).size).toBe(parents.length);
  });

  it("does not retry instance.invalid_id failures from Workflow.create", async () => {
    const fakeEnv = {
      GDPR_WORKFLOW: {
        get: vi.fn().mockRejectedValue(new Error("not found")),
        create: vi
          .fn()
          .mockRejectedValue(new Error("(instance.invalid_id) Instance has invalid id")),
      },
    } as unknown as typeof env;
    await expect(
      startGdprStep(stepOf([]), fakeEnv, "37 18 * * SUN-1795977420000"),
    ).rejects.toBeInstanceOf(NonRetryableError);
  });

  it("keeps transient Workflow.create failures retryable", async () => {
    const transient = new Error("503 service unavailable");
    const fakeEnv = {
      GDPR_WORKFLOW: {
        get: vi.fn().mockRejectedValue(new Error("not found")),
        create: vi.fn().mockRejectedValue(transient),
      },
    } as unknown as typeof env;
    const err = await startGdprStep(stepOf([]), fakeEnv, "37 18 * * SUN-1795977420000").catch(
      (e: unknown) => e,
    );
    expect(err).toBe(transient);
    expect(err).not.toBeInstanceOf(NonRetryableError);
  });
});

describe("runJobStep output key ordering", () => {
  it("serializes fixed-size scalar telemetry before args and large reports", async () => {
    const largeReport = {
      ok: true,
      job: "gdpr",
      action: "commit",
      summary: { padding: "x".repeat(4_000) },
    };
    const runner = {
      runJob: vi.fn().mockResolvedValue({
        exitCode: 0,
        stdout: `${JSON.stringify(largeReport)}\n`,
        stderrTail: "",
        durationMs: 516_749,
        timedOut: false,
        reusedContainer: true,
      }),
      stop: vi.fn().mockResolvedValue({ wasRunning: false }),
    };

    const result = await runJobStep(stepOf([]), runner, "commit events", {
      job: "gdpr",
      args: ["commit", "--batch", "b1", "--table", "events", "--padding", "a".repeat(2_000)],
    });
    const preview = JSON.stringify(result).slice(0, 256);
    expect(preview).toContain('"durationMs":516749');
    expect(preview).toContain('"attempt":1');
    expect(preview).toContain('"reusedContainer":true');
    expect(preview).toContain('"reportTruncated":false');
    expect(preview.indexOf('"durationMs"')).toBeLessThan(preview.indexOf('"args":'));
    expect(preview.indexOf('"reportTruncated"')).toBeLessThan(preview.indexOf('"args":'));
  });
});
