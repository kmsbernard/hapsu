import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import {
  type CleanupContainer,
  INACTIVITY_TIMEOUT_MS,
  type RestoreState,
  restoreInactivityTimeout,
} from "../src/container.ts";
import { attachFake, FakeContainer, report } from "./helpers.ts";

const stub = (name: string) => env.CLEANUP_CONTAINER.getByName(name);

describe("CleanupContainer", () => {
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
          service: "hapsu-cleanup",
          event: "cleanup.container.inactivity_timeout_failed",
          error: "Error: container is gone",
        },
      ]);
    });
  });

  it("fails runJob when no container is attached", async () => {
    await runInDurableObject(stub("do-missing"), (instance: CleanupContainer) => {
      instance.containerForTesting = undefined;
    });
    const error = await stub("do-missing")
      .runJob({ argv: ["ttl"], timeoutMs: 1_000, freshContainer: false })
      .catch((e: unknown) => e);
    expect(String(error)).toContain("no container");
  });
});
