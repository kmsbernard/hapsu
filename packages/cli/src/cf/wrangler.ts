/**
 * Wrangler as a subprocess: how `hapsu init` creates the bucket, catalog, streams, sinks and
 * pipelines and deploys the three Workers. Wrangler is what Cloudflare documents for deploying
 * Workers (it bundles, uploads, builds and pushes the Container image, creates the Workflow
 * and Durable Object migrations), and the Pipelines and Basin Catalog commands are the
 * sequence harness/tools/provision/provision.py runs.
 *
 * Credentials reach Wrangler only through its environment (CLOUDFLARE_API_TOKEN), except the
 * catalog token, which `sinks create --catalog-token` and `catalog compaction enable --token`
 * take as a flag (the commands have no other input). Output is redacted before anyone sees it.
 */

import { spawn } from "node:child_process";
import { backoffDelayMs, type RetryDeps, withAutoSelectFamilyNodeOptions } from "../net.ts";

export interface WranglerResult {
  readonly code: number;
  /** stdout + stderr. Not yet redacted. */
  readonly output: string;
  /** True when the subprocess was killed after exceeding `timeoutMs`. */
  readonly timedOut?: boolean;
}

export interface WranglerRunner {
  /** Human-readable form of the command, for --dry-run and messages. */
  readonly display: string;
  run(
    args: readonly string[],
    options?: { cwd?: string; timeoutMs?: number },
  ): Promise<WranglerResult>;
}

export interface WranglerEnv {
  readonly token: string;
  readonly accountId: string;
}

/**
 * Runs `command[0] ...command[1..] ...args`. `command` is the Wrangler entry: in a checkout,
 * `<repo>/node_modules/.bin/wrangler`; for the published CLI, `npx --yes wrangler@<pinned>`.
 */
export function spawnWrangler(
  command: readonly string[],
  creds: WranglerEnv,
  baseEnv: Readonly<Record<string, string | undefined>>,
): WranglerRunner {
  const [bin, ...prefix] = command;
  if (!bin) throw new Error("empty wrangler command");
  return {
    display: command.join(" "),
    run(args, options = {}) {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(baseEnv)) if (v !== undefined) env[k] = v;
      // Never let a different credential in the caller's environment win.
      // Workers Builds can otherwise redirect a deploy away from its explicit instance name.
      delete env.WRANGLER_CI_OVERRIDE_NAME;
      delete env.CF_API_TOKEN;
      delete env.CLOUDFLARE_API_KEY;
      delete env.CLOUDFLARE_EMAIL;
      Object.assign(env, {
        CI: "true",
        NO_COLOR: "1",
        FORCE_COLOR: "0",
        WRANGLER_SEND_METRICS: "false",
        CLOUDFLARE_API_TOKEN: creds.token,
        CLOUDFLARE_ACCOUNT_ID: creds.accountId,
      });
      // Propagate the increased Happy Eyeballs connect timeout to Wrangler (unless user set it).
      const nodeOptions = withAutoSelectFamilyNodeOptions(env.NODE_OPTIONS);
      if (nodeOptions !== undefined) env.NODE_OPTIONS = nodeOptions;
      return new Promise((resolve) => {
        const child = spawn(bin, [...prefix, ...args], {
          cwd: options.cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const chunks: Buffer[] = [];
        let timedOut = false;
        child.stdout.on("data", (c: Buffer) => chunks.push(c));
        child.stderr.on("data", (c: Buffer) => chunks.push(c));
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
        }, options.timeoutMs ?? 600_000);
        child.on("error", (err) => {
          clearTimeout(timer);
          resolve({ code: 127, output: `could not start ${bin}: ${err.message}` });
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({
            code: code ?? 1,
            output: Buffer.concat(chunks).toString("utf8"),
            ...(timedOut ? { timedOut: true } : {}),
          });
        });
      });
    },
  };
}

const WRANGLER_NON_TRANSIENT = [
  /\b(?:HTTP|status(?:\s+code)?)\s*:?\s*(?:400|401|403|404|422)\b/i,
  /\b(?:Authentication error|Invalid access token|Unauthorized|Forbidden)\b/i,
  /\[code:\s*(?:9106|9109|10000|10001)\]/,
];

const WRANGLER_TRANSIENT = [
  /\bfetch failed\b/i,
  /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EHOSTDOWN|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b/,
  /\b(?:network error|socket hang up|TLS handshake timeout|client network socket disconnected)\b/i,
  /\b(?:HTTP|status(?:\s+code)?)\s*:?\s*(?:408|429|500|502|503|504|52[0-4])\b/i,
  /\b(?:Too Many Requests|Bad Gateway|Service Unavailable|Gateway Timeout|Internal Server Error)\b/i,
];

/**
 * True when a non-zero Wrangler exit looks like a transient network or Cloudflare upstream
 * failure rather than an auth, config, build or subprocess-timeout failure.
 */
export function isTransientWranglerError(result: WranglerResult): boolean {
  if (result.code === 0 || result.code === 127 || result.timedOut) return false;
  if (WRANGLER_NON_TRANSIENT.some((p) => p.test(result.output))) return false;
  return WRANGLER_TRANSIENT.some((p) => p.test(result.output));
}

export interface WranglerRetryOptions extends RetryDeps {
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly onRetry?: (attempt: number, delayMs: number, result: WranglerResult) => void;
}

/**
 * Runs a Wrangler command that is safe to re-execute (e.g. `deploy`, `containers images list`,
 * declarative catalog settings), retrying only on transient network/upstream failures.
 */
export async function runWranglerWithRetry(
  wrangler: WranglerRunner,
  args: readonly string[],
  options: WranglerRetryOptions = {},
): Promise<WranglerResult & { readonly attempts: number }> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const baseDelayMs = options.baseDelayMs ?? 1000;
  const maxDelayMs = options.maxDelayMs ?? 4000;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = options.random ?? Math.random;
  const runOpts = {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };

  for (let attempt = 1; ; attempt++) {
    const res = await wrangler.run(args, runOpts);
    if (res.code === 0 || attempt >= maxAttempts || !isTransientWranglerError(res)) {
      return { ...res, attempts: attempt };
    }
    const delayMs = backoffDelayMs(attempt - 1, { baseDelayMs, maxDelayMs, random });
    options.onRetry?.(attempt, delayMs, res);
    await sleep(delayMs);
  }
}

/** The last lines of Wrangler output that explain a failure (log noise trimmed). */
export function tail(output: string, lines = 12): string {
  return output
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l !== "" && !l.startsWith("🪵") && !/^[─-]+$/.test(l.trim()))
    .slice(-lines)
    .join("\n");
}
