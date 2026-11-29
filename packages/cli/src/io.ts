/**
 * Everything a command touches outside its own logic, so tests can drive the CLI without a
 * terminal, a network or a clock.
 */

import { createInterface } from "node:readline/promises";
import type { QueryEngine } from "@hapsu/mcp/src/sql/engine.ts";
import type { WranglerEnv, WranglerRunner } from "./cf/wrangler.ts";

export interface EngineConfig {
  readonly accountId: string;
  readonly bucket: string;
  readonly token: string;
}

export interface Io {
  readonly env: Readonly<Record<string, string | undefined>>;
  stdout(text: string): void;
  stderr(text: string): void;
  /** True when stdin is a terminal (a confirmation prompt can be answered). */
  readonly interactive: boolean;
  /** Asks one question on the terminal and returns the answer line. */
  prompt(question: string): Promise<string>;
  readStdin(): Promise<string>;
  now(): Date;
  sleep(ms: number): Promise<void>;
  readonly fetch: typeof fetch;
  /** Builds the query engine for `tool call`. Default: BasinSqlClient. */
  readonly createEngine?: (config: EngineConfig) => QueryEngine;
  /** Process, filesystem and Wrangler access for `hapsu cf`. Default: the real ones. */
  readonly cf?: CfDeps;
}

export interface CfDeps {
  /** Runs Wrangler (`command` is its entry, e.g. `<repo>/node_modules/.bin/wrangler`). */
  readonly wrangler?: (command: readonly string[], creds: WranglerEnv) => WranglerRunner;
  /** True when `docker info` succeeds. */
  readonly dockerAvailable?: () => Promise<boolean>;
  readonly randomBytes?: (n: number) => Uint8Array;
  /** Directory the checkout is searched from. Default: process.cwd(). */
  readonly cwd?: string;
  /** R2 S3 endpoint override (tests). */
  readonly s3Endpoint?: string;
}

/** Exit codes: 0 ok; 1 the operation failed or was refused; 2 usage or configuration error. */
export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

/** A usage or configuration error: printed without a stack trace, exit 2. */
export class UsageError extends Error {
  override name = "UsageError";
}

export function nodeIo(): Io {
  return {
    env: process.env,
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    interactive: process.stdin.isTTY === true,
    async prompt(question) {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
    async readStdin() {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString("utf8");
    },
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    fetch: (input, init) => fetch(input, init),
  };
}

/**
 * Wraps `io` so that no secret value reaches stdout or stderr, whatever message carries it
 * (an upstream error body, an exception). Values shorter than 8 characters are not scrubbed.
 */
export function redacting(io: Io, secrets: Readonly<Record<string, string | undefined>>): Io {
  const pairs = Object.entries(secrets)
    .filter((e): e is [string, string] => typeof e[1] === "string" && e[1].length >= 8)
    .sort((a, b) => b[1].length - a[1].length);
  const scrub = (text: string) =>
    pairs.reduce((t, [label, value]) => t.split(value).join(`<${label}>`), text);
  return { ...io, stdout: (t) => io.stdout(scrub(t)), stderr: (t) => io.stderr(scrub(t)) };
}
