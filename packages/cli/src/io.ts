/**
 * Everything a command touches outside its own logic, so tests can drive the CLI without a
 * terminal, a network or a clock.
 */

import { createInterface } from "node:readline/promises";
import type { QueryEngine } from "@hapsu/mcp/src/sql/engine.ts";
import type { KeychainBackend } from "./cf/credentials.ts";
import { createClackUi, createPromptUi, type UiOptions, type WizardUi } from "./cf/ui.ts";
import type { WranglerEnv, WranglerRunner } from "./cf/wrangler.ts";
import { rawFetch } from "./import/raw-http.ts";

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
  /** True when stderr is a terminal (guided TUI output is visible). Defaults to `interactive` in tests. */
  readonly stderrIsTty?: boolean;
  /** Asks one question on the terminal and returns the answer line. */
  prompt(question: string): Promise<string>;
  readStdin(): Promise<string>;
  now(): Date;
  sleep(ms: number): Promise<void>;
  readonly fetch: typeof fetch;
  /** Leaves response bodies compressed, so that a cut-off export is noticed. Default: `fetch`. */
  readonly rawFetch?: typeof fetch;
  /** Builds the query engine for `tool call`. Default: BasinSqlClient. */
  readonly createEngine?: (config: EngineConfig) => QueryEngine;
  /** Process, filesystem and Wrangler access for Cloudflare deployment commands. Default: the real ones. */
  readonly cf?: CfDeps;
  /** Shared mutable secret redactor owned by `main()` so late-loaded tokens are scrubbed everywhere. */
  readonly redactor?: Redactor;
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
  /** Interactive terminal UI factory for guided commands. */
  readonly ui?: (io: Io, options?: UiOptions) => WizardUi;
  /** Opens a URL in the user's browser; returns true if launched (tests inject a stub). */
  readonly openBrowser?: (
    url: string,
    options?: { readonly allowedOrigins?: readonly string[] },
  ) => Promise<boolean>;
  /** Injectable OS keychain backend (tests inject an in-memory fake). */
  readonly keychain?: KeychainBackend;
  /** Injectable config/state directory override (tests inject a temp dir). */
  readonly configDir?: string;
  /** Injectable OS platform override (tests). */
  readonly platform?: NodeJS.Platform;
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
    stderrIsTty: process.stderr.isTTY === true,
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
    rawFetch,
    cf: {
      ui: (targetIo, options) =>
        process.stdin.isTTY === true && process.stderr.isTTY === true
          ? createClackUi(targetIo, options)
          : createPromptUi(targetIo, options),
    },
  };
}

/**
 * Mutable secret redactor shared by `Io` wrappers and `WizardUi`.
 * Secrets discovered mid-flow (account ID, pasted tokens in D8, newly generated credentials)
 * are added via `add()` and immediately scrubbed from every subsequent write and UI call
 * without recreating streams or UI instances. Values shorter than 8 characters are ignored.
 */
export class Redactor {
  /** Maps secret value -> label so registering a new value under the same label never unmasks an earlier attempt. */
  private readonly byValue = new Map<string, string>();
  private pairs: [string, string][] = [];

  constructor(initial: Readonly<Record<string, string | undefined>> = {}) {
    for (const [label, value] of Object.entries(initial)) {
      this.add(label, value);
    }
  }

  add(label: string, value: string | undefined): void {
    if (typeof value !== "string" || value.length < 8) return;
    if (!this.byValue.has(value)) {
      this.byValue.set(value, label);
      this.pairs = [...this.byValue.entries()].sort((a, b) => b[0].length - a[0].length);
    }
  }

  scrub(text: string): string {
    return this.pairs.reduce((t, [value, label]) => t.split(value).join(`<${label}>`), text);
  }

  wrap(io: Io): Io {
    return {
      ...io,
      redactor: this,
      stdout: (t) => io.stdout(this.scrub(t)),
      stderr: (t) => io.stderr(this.scrub(t)),
    };
  }
}

/**
 * Wraps `io` so that no secret value reaches stdout or stderr, whatever message carries it
 * (an upstream error body, an exception). Values shorter than 8 characters are not scrubbed.
 */
export function redacting(io: Io, secrets: Readonly<Record<string, string | undefined>>): Io {
  return new Redactor(secrets).wrap(io);
}
