import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import {
  CLI_PATH,
  INACTIVITY_TIMEOUT_MS,
  type JobsContainer,
  NODE_PATH,
  type RestoreState,
  restoreInactivityTimeout,
  STAGE_SCRIPT_PATH,
} from "../src/container.ts";
import { attachFake, FakeContainer, POSTHOG_KEY, report } from "./helpers.ts";

const stub = (name: string) => env.JOBS_CONTAINER.getByName(name);

describe("JobsContainer", () => {
  it("reuses a running container for the next command", async () => {
    const fake = new FakeContainer();
    await attachFake("do-reuse", fake);
    const first = await stub("do-reuse").runJob({
      argv: ["ttl"],
      timeoutMs: 60_000,
      freshContainer: false,
    });
    const second = await stub("do-reuse").runJob({
      argv: ["ttl"],
      timeoutMs: 60_000,
      freshContainer: false,
    });
    expect([first.reusedContainer, second.reusedContainer]).toEqual([false, true]);
    expect(fake.events).toEqual(["start", "exec ttl", "exec ttl"]);
  });

  it("replaces a running container when asked for a fresh one", async () => {
    const fake = new FakeContainer();
    await attachFake("do-fresh", fake);
    await stub("do-fresh").runJob({ argv: ["ttl"], timeoutMs: 60_000, freshContainer: false });
    await stub("do-fresh").runJob({ argv: ["ttl"], timeoutMs: 60_000, freshContainer: true });
    expect(fake.events).toEqual(["start", "exec ttl", "destroy", "start", "exec ttl"]);
  });

  it("kills a command that outlives its timeout and reports it", async () => {
    const fake = new FakeContainer(["hang"]);
    await attachFake("do-timeout", fake);
    const run = await stub("do-timeout").runJob({
      argv: ["ttl"],
      timeoutMs: 20,
      freshContainer: false,
    });
    expect(run).toMatchObject({ timedOut: true, exitCode: 137 });
  });

  it("counts a slow start against the timeout and tells the job what is left (#292)", async () => {
    const fake = new FakeContainer(["hang"]);
    const exec = fake.exec.bind(fake);
    const called = Date.now();
    fake.exec = async (cmd, options) => {
      if (cmd[0] === "true" && Date.now() - called < 1_500)
        throw new Error("container is starting");
      return exec(cmd, options);
    };
    await attachFake("do-slow-start", fake);
    const run = await stub("do-slow-start").runJob({
      argv: ["ttl"],
      timeoutMs: 3_000,
      freshContainer: false,
    });
    const total = Date.now() - called;
    expect(run).toMatchObject({ timedOut: true, exitCode: 137 });
    const left = Number(fake.jobs[0]?.options?.env?.HAPSU_JOB_TIME_LEFT_MS);
    expect(left).toBeGreaterThanOrEqual(1_000);
    expect(left).toBeLessThanOrEqual(1_600);
    // Killed about 3 s after the call, not 3 s after the job started.
    expect(total).toBeLessThan(4_000);
    expect(run.durationMs).toBeLessThanOrEqual(left + 200);
  }, 10_000);

  it("waits for a starting container to accept exec", async () => {
    const fake = new FakeContainer([{ exitCode: 0, stdout: report({ ok: true }) }]);
    let probes = 0;
    const exec = fake.exec.bind(fake);
    fake.exec = async (cmd, options) => {
      if (cmd[0] === "true" && ++probes < 3) throw new Error("container is starting");
      return exec(cmd, options);
    };
    await attachFake("do-ready", fake);
    const run = await stub("do-ready").runJob({
      argv: ["ttl"],
      timeoutMs: 60_000,
      freshContainer: false,
    });
    expect(probes).toBe(3);
    expect(run.exitCode).toBe(0);
  });

  it("stop() is idempotent and works with no container attached", async () => {
    const fake = new FakeContainer();
    await attachFake("do-stop", fake);
    await stub("do-stop").runJob({ argv: ["ttl"], timeoutMs: 60_000, freshContainer: false });
    expect(await stub("do-stop").stop()).toEqual({ wasRunning: true });
    expect(await stub("do-stop").stop()).toEqual({ wasRunning: false });
    expect(await stub("do-none").stop()).toEqual({ wasRunning: false });
  });

  describe("on construction (a restarted Durable Object)", () => {
    /** A `ctx` with only what the restore reads; records what it was asked to block on. */
    function fakeState(container: FakeContainer | undefined) {
      const blocked: Promise<unknown>[] = [];
      const ctx: RestoreState = {
        container,
        blockConcurrencyWhile: <T>(callback: () => Promise<T>): Promise<T> => {
          const done = callback();
          blocked.push(done);
          return done;
        },
      };
      return { ctx, blocked };
    }

    it("sets the inactivity timeout again when its container is already running", async () => {
      const fake = new FakeContainer();
      fake.running = true;
      const { ctx, blocked } = fakeState(fake);
      restoreInactivityTimeout(ctx);
      expect(blocked).toHaveLength(1);
      await Promise.all(blocked);
      expect(fake.inactivity).toEqual([INACTIVITY_TIMEOUT_MS]);
    });

    it("leaves a stopped container alone", () => {
      const fake = new FakeContainer();
      const { ctx, blocked } = fakeState(fake);
      restoreInactivityTimeout(ctx);
      expect(blocked).toEqual([]);
      expect(fake.inactivity).toEqual([]);
    });

    it("does nothing when no container is attached", () => {
      const { ctx, blocked } = fakeState(undefined);
      restoreInactivityTimeout(ctx);
      expect(blocked).toEqual([]);
    });

    it("logs a failure instead of rejecting, which would reset the Durable Object", async () => {
      const fake = new FakeContainer();
      fake.running = true;
      fake.setInactivityTimeout = () => Promise.reject(new Error("container is gone"));
      const lines: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((line: string) => {
        lines.push(line);
      });
      try {
        const { ctx, blocked } = fakeState(fake);
        restoreInactivityTimeout(ctx);
        await expect(Promise.all(blocked)).resolves.toEqual([undefined]);
      } finally {
        spy.mockRestore();
      }
      expect(lines.map((line) => JSON.parse(line))).toEqual([
        {
          service: "hapsu-jobs",
          event: "jobs.container.inactivity_timeout_failed",
          error: "Error: container is gone",
        },
      ]);
    });
  });

  it("fails runJob when no container is attached", async () => {
    await runInDurableObject(stub("do-missing"), (instance: JobsContainer) => {
      instance.containerForTesting = undefined;
    });
    const error = await stub("do-missing")
      .runJob({ argv: ["ttl"], timeoutMs: 1_000, freshContainer: false })
      .catch((e: unknown) => e);
    expect(String(error)).toContain("no container");
  });

  it("enforces least-privilege POSTHOG_API_KEY and node-stage runner isolation", async () => {
    // 1. JobsContainer and GdprContainer reject node-stage and never pass POSTHOG_API_KEY.
    const ttlFake = new FakeContainer();
    await attachFake("do-ttl-iso", ttlFake, env.JOBS_CONTAINER);
    await env.JOBS_CONTAINER.getByName("do-ttl-iso").runJob({
      argv: ["ttl"],
      timeoutMs: 60_000,
      freshContainer: false,
    });
    expect(ttlFake.jobs[0]?.options?.env?.POSTHOG_API_KEY).toBeUndefined();
    const ttlErr = await env.JOBS_CONTAINER.getByName("do-ttl-iso")
      .runJob({
        argv: ["prepare-run"],
        timeoutMs: 60_000,
        freshContainer: false,
        runner: "node-stage",
      })
      .catch((e: unknown) => e);
    expect(String(ttlErr)).toMatch(/only permitted on ImportContainer/);

    const gdprFake = new FakeContainer();
    await attachFake("do-gdpr-iso", gdprFake, env.GDPR_CONTAINER);
    const gdprErr = await env.GDPR_CONTAINER.getByName("do-gdpr-iso")
      .runJob({
        argv: ["prepare-run"],
        timeoutMs: 60_000,
        freshContainer: false,
        runner: "node-stage",
      })
      .catch((e: unknown) => e);
    expect(String(gdprErr)).toMatch(/only permitted on ImportContainer/);

    // 2. ImportContainer injects POSTHOG_API_KEY ONLY for node-stage (not python, not start)
    //    and redacts POSTHOG_API_KEY from stdout and stderr.
    const impFake = new FakeContainer([
      {
        exitCode: 0,
        stdout: report({ ok: true, leak: `stdout ${POSTHOG_KEY}` }),
        stderr: `stderr ${POSTHOG_KEY}`,
      },
      { exitCode: 0, stdout: report({ ok: true }) },
    ]);
    await attachFake("do-imp-iso", impFake, env.IMPORT_CONTAINER);
    const nodeRun = await env.IMPORT_CONTAINER.getByName("do-imp-iso").runJob({
      argv: ["export-start", "--from", "2026-06-10"],
      timeoutMs: 60_000,
      freshContainer: false,
      runner: "node-stage",
    });
    const pyRun = await env.IMPORT_CONTAINER.getByName("do-imp-iso").runJob({
      argv: ["import", "plan"],
      timeoutMs: 60_000,
      freshContainer: false,
      runner: "python",
    });

    expect(impFake.starts[0]?.env).toBeUndefined();
    expect(impFake.jobs[0]?.cmd).toEqual([
      NODE_PATH,
      STAGE_SCRIPT_PATH,
      "export-start",
      "--from",
      "2026-06-10",
    ]);
    expect(impFake.jobs[0]?.options?.env?.POSTHOG_API_KEY).toBe(POSTHOG_KEY);
    expect(nodeRun.stdout).not.toContain(POSTHOG_KEY);
    expect(nodeRun.stdout).toContain("<posthog-key>");
    expect(nodeRun.stderrTail).not.toContain(POSTHOG_KEY);
    expect(nodeRun.stderrTail).toContain("<posthog-key>");

    expect(impFake.jobs[1]?.cmd).toEqual([CLI_PATH, "import", "plan"]);
    expect(impFake.jobs[1]?.options?.env?.POSTHOG_API_KEY).toBeUndefined();
    expect(pyRun.exitCode).toBe(0);
  });
});
