import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { CleanupContainer } from "../src/container.ts";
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
