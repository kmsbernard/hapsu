/**
 * Wrangler as a subprocess: how `hapsu cf init` creates the bucket, catalog, streams, sinks and
 * pipelines and deploys the three Workers. Wrangler is what Cloudflare documents for deploying
 * Workers (it bundles, uploads, builds and pushes the Container image, creates the Workflow
 * and Durable Object migrations), and the Pipelines and Basin Catalog commands are the
 * sequence poc/lib/provision/provision.py runs.
 *
 * Credentials reach Wrangler only through its environment (CLOUDFLARE_API_TOKEN), except the
 * catalog token, which `sinks create --catalog-token` and `catalog compaction enable --token`
 * take as a flag (the commands have no other input). Output is redacted before anyone sees it.
 */

import { spawn } from "node:child_process";

export interface WranglerResult {
  readonly code: number;
  /** stdout + stderr. Not yet redacted. */
  readonly output: string;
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
      return new Promise((resolve) => {
        const child = spawn(bin, [...prefix, ...args], {
          cwd: options.cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const chunks: Buffer[] = [];
        child.stdout.on("data", (c: Buffer) => chunks.push(c));
        child.stderr.on("data", (c: Buffer) => chunks.push(c));
        const timer = setTimeout(() => child.kill("SIGTERM"), options.timeoutMs ?? 600_000);
        child.on("error", (err) => {
          clearTimeout(timer);
          resolve({ code: 127, output: `could not start ${bin}: ${err.message}` });
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code: code ?? 1, output: Buffer.concat(chunks).toString("utf8") });
        });
      });
    },
  };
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
