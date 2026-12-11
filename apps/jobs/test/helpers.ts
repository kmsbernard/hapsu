import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { ContainerLike, JobsContainer } from "../src/container.ts";

export const TOKEN = "test-token-5f2c9a7e";
export const ACCOUNT = "0123456789abcdef0123456789abcdef";
export const POSTHOG_KEY = "phx_test_secret_9a8b7c6d";
export const MIXPANEL_SECRET = "mp_test_secret_4f3e2d1c";
export const MIXPANEL_PAIR = `importer.test.mp-service-account:${MIXPANEL_SECRET}`;

/** One scripted job process: its output, or an error thrown by exec(), or a hang until killed. */
export type FakeExec = { exitCode: number; stdout?: string; stderr?: string } | Error | "hang";

/**
 * Stands in for `ctx.container`. The no-op readiness probe (`true`) always succeeds on a
 * running container; job commands consume `script` in order, then ask `respond` (given the
 * CLI arguments), and default to a TTL noop.
 */
export class FakeContainer implements ContainerLike {
  running = false;
  readonly events: string[] = [];
  readonly starts: ContainerStartupOptions[] = [];
  readonly jobs: { cmd: string[]; options: ContainerExecOptions | undefined }[] = [];
  /** Inactivity timeouts set, in ms. */
  readonly inactivity: number[] = [];

  constructor(
    readonly script: FakeExec[] = [],
    readonly respond?: (args: string[]) => FakeExec | undefined,
  ) {}

  start(options?: ContainerStartupOptions): void {
    if (this.running) throw new Error("container is already running");
    this.running = true;
    this.starts.push(options ?? {});
    this.events.push("start");
  }

  async destroy(): Promise<void> {
    this.running = false;
    this.events.push("destroy");
  }

  async setInactivityTimeout(durationMs: number | bigint): Promise<void> {
    this.inactivity.push(Number(durationMs));
  }

  async exec(cmd: string[], options?: ContainerExecOptions): Promise<ExecProcess> {
    if (!this.running) throw new Error("container is not running");
    if (cmd[0] === "true") return fakeProcess({ exitCode: 0 });
    this.events.push(`exec ${cmd.slice(1).join(" ")}`);
    this.jobs.push({ cmd, options });
    const next = this.script.shift() ??
      this.respond?.(cmd.slice(1)) ?? { exitCode: 0, stdout: report({ ok: true }) };
    if (next instanceof Error) throw next;
    if (next === "hang") return hangingProcess();
    return fakeProcess(next);
  }
}

const encode = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

function fakeProcess(result: { exitCode: number; stdout?: string; stderr?: string }): ExecProcess {
  return {
    stdin: null,
    stdout: null,
    stderr: null,
    pid: 1,
    isPty: false,
    exitCode: Promise.resolve(result.exitCode),
    output: async () => ({
      exitCode: result.exitCode,
      stdout: encode(result.stdout ?? ""),
      stderr: encode(result.stderr ?? ""),
    }),
    kill: () => {},
    resize: () => {},
  };
}

/** A process that runs until kill(), then exits 137 like a SIGKILLed process. */
function hangingProcess(): ExecProcess {
  let killed: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    killed = resolve;
  });
  return {
    ...fakeProcess({ exitCode: 137 }),
    exitCode: done.then(() => 137),
    output: async () => {
      await done;
      return { exitCode: 137, stdout: encode(""), stderr: encode("") };
    },
    kill: () => killed(),
  };
}

/** A one-line JSON report as the job prints it. */
export function report(fields: Record<string, unknown>): string {
  return `${JSON.stringify({ job: "ttl", ...fields })}\n`;
}

/**
 * Attaches `fake` to the Durable Object that the Workflow instance `instanceId` will use:
 * JOBS_CONTAINER (TTL) by default, GDPR_CONTAINER for the GDPR Workflow.
 */
export async function attachFake(
  instanceId: string,
  fake: FakeContainer,
  namespace: DurableObjectNamespace<JobsContainer> = env.JOBS_CONTAINER,
): Promise<void> {
  await runInDurableObject(namespace.getByName(instanceId), (instance: JobsContainer) => {
    instance.containerForTesting = fake;
    instance.readyPollMsForTesting = 1;
  });
}
