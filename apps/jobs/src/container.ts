import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";
import {
  type ImportSource,
  type JobRun,
  type JobRunnerKind,
  type JobRunRequest,
  redact,
  redactions,
} from "./jobs.ts";
import { log } from "./log.ts";

/**
 * Owns one container for one Workflow instance (addressed by the instance ID).
 *
 * Delivery: the container is started with an idle main process instead of the image's
 * `hapsu-jobs` entrypoint, and each job command runs with `exec()`, which returns the
 * process's stdout, stderr and exit code. This keeps the image unchanged (no HTTP server)
 * and lets later steps of the same run reuse a warm container. Secrets go only into the
 * exec'd job's environment; exec does not inherit `start()`'s environment, so the idle
 * process never holds them.
 */

/** The parts of `ctx.container` this class uses. Tests substitute a fake. */
export type ContainerLike = Pick<
  Container,
  "running" | "start" | "destroy" | "exec" | "setInactivityTimeout"
>;

/** Replaces the image's entrypoint so the container stays up for exec(). */
export const IDLE_ENTRYPOINT = ["sleep", "infinity"];
/** Absolute, so the command does not depend on the exec'd process's PATH. */
export const CLI_PATH = "/app/.venv/bin/hapsu-jobs";
/** Bundled Node binary and standalone stager script for remote history imports. */
export const NODE_PATH = "/usr/local/bin/node";
export const STAGE_SCRIPT_PATH = "/app/stage/stage.mjs";
/**
 * How long the container outlives an idle Durable Object. Long enough to bridge the gap
 * between steps (and retry delays) so a run reuses one container; short enough that a
 * container whose Workflow died without its stop step goes away by itself.
 */
export const INACTIVITY_TIMEOUT_MS = 5 * 60_000;
/** How long to wait for a just-started (or just-destroyed) container to accept exec. */
export const READY_TIMEOUT_MS = 120_000;
const READY_POLL_MS = 1_000;
const STDERR_TAIL_CHARS = 4_000;
const SIGKILL = 9;

/** Variables the job reads (container/README.md). HAPSU_CATALOG_TYPE stays at its `rest` default. */
const JOB_ENV_NAMES = [
  "HAPSU_CATALOG_URI",
  "HAPSU_CATALOG_WAREHOUSE",
  "HAPSU_CATALOG_TOKEN",
  "HAPSU_NAMESPACE",
] as const;

/** The parts of the Durable Object's `ctx` that restoreInactivityTimeout() uses. */
export type RestoreState = Pick<DurableObjectState, "blockConcurrencyWhile"> & {
  container?: ContainerLike | undefined;
};

/**
 * Called from the constructor. The inactivity timeout belongs to the Durable Object instance,
 * not the container: an instance that restarts (a deploy, a runtime update) starts without
 * one, and Cloudflare then stops a still-running container shortly after the instance goes
 * idle. runJob() sets it again, but only on the next step; this covers the gap, as
 * Cloudflare's container API reference recommends. A separate function because the base
 * class accepts only a real `ctx`, so tests cannot construct the class with a fake one.
 *
 * A failure is logged, not thrown: throwing inside blockConcurrencyWhile() would reset the
 * instance, and runJob() sets the timeout anyway.
 */
export function restoreInactivityTimeout(ctx: RestoreState): void {
  const container = ctx.container;
  if (!container?.running) return;
  void ctx.blockConcurrencyWhile(async () => {
    try {
      await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    } catch (error) {
      log("jobs.container.inactivity_timeout_failed", { error: String(error) });
    }
  });
}

export class JobsContainer extends DurableObject<Env> {
  /** Only `ImportContainer` is permitted to execute `node-stage` or receive a vendor credential. */
  protected readonly allowNodeStage: boolean = false;
  /** Test seam: when set, used instead of `ctx.container`. */
  containerForTesting: ContainerLike | undefined;
  /** Test seam: shortens the readiness polling interval. */
  readyPollMsForTesting: number | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    restoreInactivityTimeout(ctx);
  }

  private container(): ContainerLike {
    const container = this.containerForTesting ?? this.ctx.container;
    if (!container) throw new Error("no container is attached to this Durable Object");
    return container;
  }

  /**
   * Starts (or reuses) the container, runs one job command, and returns its redacted output.
   * `request.timeoutMs` counts from this call, so a slow start shortens the job instead of
   * pushing it past the Workflows step timeout. The job learns what is left from
   * `HAPSU_JOB_TIME_LEFT_MS` (#292).
   */
  async runJob(request: JobRunRequest): Promise<JobRun> {
    const entered = Date.now();
    const runnerKind: JobRunnerKind = request.runner ?? "python";
    if (runnerKind === "node-stage" && !this.allowNodeStage) {
      throw new Error("node-stage runner is only permitted on ImportContainer");
    }
    const container = this.container();
    const jobEnv = this.jobEnv(runnerKind, request.source ?? "posthog");
    // A process that never got the Mixpanel credential cannot print it. Redacting it there anyway
    // would let a malformed value rewrite the reports of TTL, GDPR and PostHog jobs.
    const pairs = redactions({
      ...this.env,
      MIXPANEL_SERVICE_ACCOUNT: jobEnv.MIXPANEL_SERVICE_ACCOUNT,
    });
    if (request.freshContainer && container.running) await container.destroy();
    const reusedContainer = container.running;
    if (!reusedContainer) await this.startIdle(container);
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    await this.waitUntilReady(container);

    const started = Date.now();
    const timeLeftMs = Math.max(request.timeoutMs - (started - entered), 1_000);
    const cmd =
      runnerKind === "node-stage"
        ? [NODE_PATH, STAGE_SCRIPT_PATH, ...request.argv]
        : [CLI_PATH, ...request.argv];
    const process = await container.exec(cmd, {
      env: { ...jobEnv, HAPSU_JOB_TIME_LEFT_MS: String(timeLeftMs) },
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      process.kill(SIGKILL);
    }, timeLeftMs);
    try {
      const output = await process.output();
      const decode = (buffer: ArrayBuffer) => redact(new TextDecoder().decode(buffer), pairs);
      return {
        exitCode: output.exitCode,
        stdout: decode(output.stdout),
        stderrTail: decode(output.stderr).slice(-STDERR_TAIL_CHARS),
        durationMs: Date.now() - started,
        timedOut,
        reusedContainer,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Stops the container if it is running. Safe to call any number of times. */
  async stop(): Promise<{ wasRunning: boolean }> {
    const container = this.containerForTesting ?? this.ctx.container;
    if (!container?.running) return { wasRunning: false };
    await container.destroy();
    return { wasRunning: true };
  }

  private async startIdle(container: ContainerLike): Promise<void> {
    // start() can throw while a destroyed container is still being released; retry briefly.
    await this.untilReady(() => {
      container.start({ entrypoint: IDLE_ENTRYPOINT, enableInternet: true });
      return Promise.resolve();
    });
  }

  /** start() returns before the container accepts work; probe with a no-op exec. */
  private async waitUntilReady(container: ContainerLike): Promise<void> {
    await this.untilReady(async () => {
      const probe = await container.exec(["true"], { stdout: "ignore", stderr: "ignore" });
      await probe.exitCode;
    });
  }

  private async untilReady(attempt: () => Promise<void>): Promise<void> {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    for (;;) {
      try {
        return await attempt();
      } catch (error) {
        if (Date.now() >= deadline) throw error;
        await new Promise((resolve) =>
          setTimeout(resolve, this.readyPollMsForTesting ?? READY_POLL_MS),
        );
      }
    }
  }

  private jobEnv(runnerKind: JobRunnerKind, source: ImportSource): Record<string, string> {
    // Set TMPDIR and HOME explicitly so non-home uid 10001 works even if exec() omits image ENV.
    const env: Record<string, string> = { TMPDIR: "/tmp", HOME: "/tmp" };
    for (const name of JOB_ENV_NAMES) {
      const value = this.env[name];
      if (value) env[name] = value;
    }
    // Least privilege: a vendor credential goes ONLY into node-stage exec() on ImportContainer,
    // and only the one of the import's own source. Never into start(), TTL, GDPR, or Python jobs.
    if (runnerKind === "node-stage" && this.allowNodeStage) {
      const name = source === "mixpanel" ? "MIXPANEL_SERVICE_ACCOUNT" : "POSTHOG_API_KEY";
      const credential = this.env[name];
      if (credential) env[name] = credential;
    }
    return env;
  }
}

/**
 * The same container owner for the GDPR Workflow. A separate class only because, under the
 * `default` scheduling policy, the instance type is set per container application and an
 * application belongs to one Durable Object class (wrangler.jsonc: standard-1, not basic).
 * The GDPR job reads nothing beyond JOB_ENV_NAMES: its R2 store, S3 credentials and
 * compaction token all derive from the catalog URI and token (container/README.md).
 */
export class GdprContainer extends JobsContainer {}

/**
 * Dedicated container owner for the remote history import Workflow (brief 6.9).
 * Separate class so `instance_type` (`standard-2`: 1 vCPU, 6 GiB RAM, 12 GB disk),
 * `max_instances`, `node-stage` access, and container metrics stay isolated from TTL
 * (`JobsContainer`, `basic`) and GDPR (`GdprContainer`, `standard-1`).
 */
export class ImportContainer extends JobsContainer {
  protected override readonly allowNodeStage = true;
}
