import type { QueryEngine } from "@hapsu/mcp/src/sql/engine.ts";
import type { CfDeps, EngineConfig, Io } from "../src/io.ts";
import { main } from "../src/main.ts";
import { ACCOUNT, BUCKET, type FakeR2, TOKEN } from "./fake-r2.ts";

export const NOW = new Date("2026-11-29T10:00:00.000Z");

export interface FakeIoOptions {
  readonly env?: Record<string, string | undefined>;
  readonly interactive?: boolean;
  readonly stderrIsTty?: boolean;
  readonly answers?: string[];
  readonly stdin?: string;
  readonly fetch?: typeof fetch;
  readonly now?: Date;
  readonly createEngine?: (config: EngineConfig) => QueryEngine;
  readonly cf?: CfDeps;
}

export interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly prompts: string[];
  /** stdout, stderr and prompts interleaved in order (prompts as `? <question>`), for screen-order tests. */
  readonly transcript: string;
}

export function fakeIo(options: FakeIoOptions = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const prompts: string[] = [];
  const log: string[] = [];
  const answers = [...(options.answers ?? [])];
  // Isolate tests from the developer's host OS keychain / ~/.config/hapsu unless the test
  // explicitly injects a fake keychain, configDir, or HAPSU_NO_STORED_AUTH override.
  const usesExplicitStoredAuth =
    options.cf?.keychain !== undefined ||
    options.cf?.configDir !== undefined ||
    options.env?.HAPSU_CONFIG_DIR !== undefined ||
    (options.env !== undefined && "HAPSU_NO_STORED_AUTH" in options.env);
  // Protected instances are read from the config directory even when stored auth is off.
  const env: Record<string, string | undefined> = usesExplicitStoredAuth
    ? { ...(options.env ?? {}) }
    : {
        HAPSU_NO_STORED_AUTH: "1",
        HAPSU_CONFIG_DIR: "/nonexistent/hapsu-test-config",
        ...(options.env ?? {}),
      };
  const io: Io = {
    env,
    stdout: (t) => {
      out.push(t);
      log.push(t);
    },
    stderr: (t) => {
      err.push(t);
      log.push(t);
    },
    interactive: options.interactive ?? false,
    ...(options.stderrIsTty !== undefined ? { stderrIsTty: options.stderrIsTty } : {}),
    prompt: async (q) => {
      prompts.push(q);
      log.push(`? ${q}\n`);
      return answers.shift() ?? "";
    },
    readStdin: async () => options.stdin ?? "",
    now: () => options.now ?? NOW,
    sleep: async () => {},
    fetch: options.fetch ?? (() => Promise.reject(new Error("no network in tests"))),
    ...(options.createEngine ? { createEngine: options.createEngine } : {}),
    ...(options.cf ? { cf: options.cf } : {}),
  };
  return { io, out, err, prompts, log };
}

export async function run(argv: string[], options: FakeIoOptions = {}): Promise<Run> {
  const { io, out, err, prompts, log } = fakeIo(options);
  const code = await main(argv, io);
  return {
    code,
    stdout: out.join(""),
    stderr: err.join(""),
    prompts,
    transcript: log.join(""),
  };
}

/** Environment pointing the CLI at the fake R2 with a token. */
export function r2Env(extra: Record<string, string> = {}): Record<string, string> {
  return {
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    HAPSU_BUCKET: BUCKET,
    CLOUDFLARE_API_TOKEN: TOKEN,
    ...extra,
  };
}

export function runQueue(r2: FakeR2, argv: string[], options: FakeIoOptions = {}): Promise<Run> {
  return run(["queue-delete-user", ...argv], { env: r2Env(), fetch: r2.fetch, ...options });
}
