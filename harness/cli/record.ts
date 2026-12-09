// Unified manifest-driven recorder CLI (`pnpm harness record <protocol> [sender]`) (H4, §5; H20).
// ZERO hardcoded protocol, vendor, or SDK names — dispatches strictly by `sender.runtime`.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProtocolHarness, Sender } from "../core/index.ts";
import { BUILTIN_PROTOCOLS } from "../protocols/index.ts";
import { startWebhookRecorder } from "./record-webhook.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

export const DEFAULT_UNATTENDED_TIMEOUT_SECONDS = 600;
export const MAX_TIMEOUT_MS = 2_147_483_647;
export const MAX_TIMEOUT_SECONDS = Math.floor(MAX_TIMEOUT_MS / 1000);
export const DEFAULT_ENV_PROBE_TIMEOUT_MS = 60_000;
export const DEFAULT_KILL_GRACE_MS = 5_000;
export const EXPECTED_ENV_CHECK_SCHEMA = "hapsu.mac-env-check.v1";

export interface ParsedRecordArgs {
  readonly ok: true;
  readonly protocol: string;
  readonly sender?: string | undefined;
  readonly mode: "payloads" | "faults";
  readonly upstream: "stub" | "worker";
  readonly upstreamExplicit?: boolean | undefined;
  readonly outDir?: string | undefined;
  readonly port: number;
  readonly portExplicit?: boolean | undefined;
  readonly scenario?: string | undefined;
  readonly profiles?: string | undefined;
  readonly tls: boolean;
  readonly noTls: boolean;
  readonly interactive: boolean;
  readonly unattended: boolean;
  readonly timeoutSeconds?: number | undefined;
}

export interface EnvCheckItem {
  readonly id: string;
  readonly area: string;
  readonly required: boolean;
  readonly status: string;
  readonly command?: string | undefined;
  readonly expected?: string | undefined;
  readonly actual?: string | undefined;
  readonly detail?: string | undefined;
}

export interface EnvCheckReport {
  readonly schema?: string | undefined;
  readonly os?: string | undefined;
  readonly required_ok?: boolean | undefined;
  readonly items?: readonly EnvCheckItem[] | undefined;
}

export type EnvProbeResult =
  | {
      readonly ok: true;
      readonly report: EnvCheckReport;
    }
  | {
      readonly ok: false;
      readonly missingTools: readonly string[];
      readonly reason: string;
      readonly report?: EnvCheckReport | undefined;
    };

export interface RecordDispatchContext {
  readonly platform?: NodeJS.Platform | undefined;
  readonly envProbe?: EnvProbeResult | undefined;
}

export type RecordDispatchPlan =
  | {
      readonly kind: "spawn";
      readonly runtime: string;
      readonly protocol: string;
      readonly sender: string;
      readonly command: string;
      readonly args: readonly string[];
      readonly env?: Readonly<Record<string, string>> | undefined;
      readonly timeoutMs?: number | undefined;
      readonly unattended?: boolean | undefined;
    }
  | {
      readonly kind: "webhook-server";
      readonly runtime: string;
      readonly protocol: string;
      readonly sender: string;
      readonly port: number;
      readonly outDir?: string | undefined;
      readonly scenario?: string | undefined;
    }
  | {
      readonly kind: "blocked";
      readonly verdict: "BLOCKED_ENV" | "BLOCKED_NEEDS_HUMAN";
      readonly runtime: string;
      readonly protocol: string;
      readonly sender: string;
      readonly message: string;
    };

export interface SpawnProcessOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly killGraceMs?: number | undefined;
  readonly stdio?: "inherit" | "ignore" | "pipe" | undefined;
}

export interface SpawnProcessResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly spawnError?: string | undefined;
  readonly stdout?: string | undefined;
  readonly stderr?: string | undefined;
}

export interface RunRecordDeps {
  readonly repoRoot?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly runEnvProbe?:
    | ((repoRoot: string, timeoutMs: number) => Promise<EnvProbeResult> | EnvProbeResult)
    | undefined;
  readonly spawnPlan?:
    | ((
        plan: Extract<RecordDispatchPlan, { kind: "spawn" }>,
        repoRoot: string,
      ) => Promise<SpawnProcessResult>)
    | undefined;
  readonly timeoutMsOverride?: number | undefined;
  readonly probeTimeoutMs?: number | undefined;
  readonly killGraceMs?: number | undefined;
  readonly log?: ((line: string) => void) | undefined;
  readonly errorLog?: ((line: string) => void) | undefined;
}

export function parseRecordArgs(
  args: readonly string[],
): ParsedRecordArgs | { readonly ok: false; readonly error: string } {
  const positionals: string[] = [];
  let mode: "payloads" | "faults" = "payloads";
  let upstream: "stub" | "worker" = "worker";
  let upstreamExplicit = false;
  let outDir: string | undefined;
  let port = 0;
  let portExplicit = false;
  let scenario: string | undefined;
  let profiles: string | undefined;
  let tls = false;
  let noTls = false;
  let interactive = false;
  let unattended = false;
  let timeoutSeconds: number | undefined;

  const takeValue = (arg: string, flag: string, idxRef: { i: number }): string | null => {
    const val = arg === flag ? args[++idxRef.i] : arg.slice(flag.length + 1);
    return val && !val.startsWith("-") ? val : null;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    const idxRef = { i };
    if (arg === "--mode" || arg.startsWith("--mode=")) {
      const val = takeValue(arg, "--mode", idxRef);
      i = idxRef.i;
      if (val !== "payloads" && val !== "faults") {
        return { ok: false, error: `Invalid --mode "${val ?? ""}" (expected payloads or faults)` };
      }
      mode = val;
    } else if (arg === "--upstream" || arg.startsWith("--upstream=")) {
      const val = takeValue(arg, "--upstream", idxRef);
      i = idxRef.i;
      if (val !== "stub" && val !== "worker") {
        return { ok: false, error: `Invalid --upstream "${val ?? ""}" (expected stub or worker)` };
      }
      upstream = val;
      upstreamExplicit = true;
    } else if (arg === "--out" || arg.startsWith("--out=")) {
      const val = takeValue(arg, "--out", idxRef);
      i = idxRef.i;
      if (!val) return { ok: false, error: "--out requires a directory path" };
      outDir = val;
    } else if (arg === "--port" || arg.startsWith("--port=")) {
      const val = takeValue(arg, "--port", idxRef);
      i = idxRef.i;
      const n = Number(val);
      if (!val || !Number.isInteger(n) || n < 0 || n > 65535) {
        return { ok: false, error: `Invalid --port "${val ?? ""}"` };
      }
      port = n;
      portExplicit = true;
    } else if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      const rawVal = arg === "--timeout" ? args[++idxRef.i] : arg.slice("--timeout=".length);
      i = idxRef.i;
      const n = Number(rawVal);
      if (
        !rawVal ||
        !/^[1-9]\d*$/.test(rawVal) ||
        !Number.isSafeInteger(n) ||
        n > MAX_TIMEOUT_SECONDS
      ) {
        return {
          ok: false,
          error: `Invalid --timeout "${rawVal ?? ""}" (expected integer seconds between 1 and ${MAX_TIMEOUT_SECONDS})`,
        };
      }
      timeoutSeconds = n;
    } else if (arg === "--scenario" || arg.startsWith("--scenario=")) {
      const val = takeValue(arg, "--scenario", idxRef);
      i = idxRef.i;
      if (!val) return { ok: false, error: "--scenario requires a value" };
      scenario = val;
    } else if (arg === "--profiles" || arg.startsWith("--profiles=")) {
      const val = takeValue(arg, "--profiles", idxRef);
      i = idxRef.i;
      if (!val) return { ok: false, error: "--profiles requires a value" };
      profiles = val;
    } else if (arg === "--tls") {
      tls = true;
    } else if (arg === "--no-tls") {
      noTls = true;
    } else if (arg === "--interactive") {
      interactive = true;
    } else if (arg === "--unattended") {
      unattended = true;
    } else if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown flag: ${arg}` };
    } else {
      positionals.push(arg);
    }
  }

  if (interactive && unattended) {
    return { ok: false, error: "Cannot combine --interactive and --unattended" };
  }

  const [protocol, sender] = positionals;
  if (!protocol || positionals.length > 2) {
    return {
      ok: false,
      error: `Usage: pnpm harness record <protocol> [sender] [--mode payloads|faults] [--upstream stub|worker] [--out DIR] [--port N] [--tls|--no-tls] [--interactive|--unattended] [--timeout SEC]`,
    };
  }

  return {
    ok: true,
    protocol,
    ...(sender ? { sender } : {}),
    mode,
    upstream,
    ...(upstreamExplicit ? { upstreamExplicit: true } : {}),
    ...(outDir ? { outDir } : {}),
    port,
    ...(portExplicit ? { portExplicit: true } : {}),
    ...(scenario ? { scenario } : {}),
    ...(profiles ? { profiles } : {}),
    tls,
    noTls,
    interactive,
    unattended,
    ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
  };
}

export function resolveRecordSender(
  manifest: ProtocolHarness,
  senderArg?: string,
): Sender | undefined {
  if (senderArg) {
    return manifest.senders.find((s) => s.id === senderArg);
  }
  return (
    manifest.senders.find((s) => s.kind === "vendor") ??
    manifest.senders.find((s) => s.automated) ??
    manifest.senders[0]
  );
}

function formatTimeoutMs(ms: number): string {
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  return `${ms}ms`;
}

function terminateProcessTree(
  pid: number | undefined,
  signal: NodeJS.Signals,
  detached: boolean,
): void {
  if (!pid) return;
  if (detached && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return;
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

function isProcessGroupAlive(pid: number | undefined, detached: boolean): boolean {
  if (!pid) return false;
  if (detached && process.platform !== "win32") {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code !== "ESRCH";
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitForGroupTeardown(
  pid: number | undefined,
  detached: boolean,
  killGraceMs: number,
  setWake: (wake: (() => void) | undefined) => void,
): Promise<void> {
  if (!pid) return;
  const pollIntervalMs = 20;
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        setWake(undefined);
        resolve();
      }, ms);
      setWake(() => {
        clearTimeout(timer);
        setWake(undefined);
        resolve();
      });
    });

  const graceDeadline = Date.now() + Math.max(0, killGraceMs);
  while (Date.now() < graceDeadline) {
    if (!isProcessGroupAlive(pid, detached)) return;
    const remaining = graceDeadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(pollIntervalMs, remaining));
  }

  if (!isProcessGroupAlive(pid, detached)) return;
  terminateProcessTree(pid, "SIGKILL", detached);

  const postKillDeadline = Date.now() + 1_000;
  while (Date.now() < postKillDeadline) {
    if (!isProcessGroupAlive(pid, detached)) return;
    await sleep(pollIntervalMs);
  }
}

/**
 * Spawns a child process with optional session timeout and clean process-group teardown
 * (SIGTERM followed by SIGKILL after `killGraceMs` whenever any group member survives,
 * even if the direct child leader already exited).
 */
export function spawnWithTimeout(
  command: string,
  args: readonly string[],
  options: SpawnProcessOptions,
): Promise<SpawnProcessResult> {
  if (
    options.timeoutMs !== undefined &&
    (!Number.isFinite(options.timeoutMs) ||
      options.timeoutMs < 0 ||
      options.timeoutMs > MAX_TIMEOUT_MS)
  ) {
    return Promise.reject(
      new RangeError(
        `Invalid timeoutMs ${String(options.timeoutMs)} (must be between 0 and ${MAX_TIMEOUT_MS})`,
      ),
    );
  }

  return new Promise((resolve) => {
    const detached = process.platform !== "win32";
    const stdio = options.stdio ?? "inherit";
    const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio,
      detached,
    });

    let settled = false;
    let closed = false;
    let timedOut = false;
    let teardownDone = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let wakeTeardown: (() => void) | undefined;
    let closeOutcome:
      | {
          readonly exitCode: number | null;
          readonly signal: NodeJS.Signals | null;
          readonly stdout?: string | undefined;
          readonly stderr?: string | undefined;
        }
      | undefined;

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    if (stdio === "pipe") {
      child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    }

    const onSigInt = () => terminateProcessTree(child.pid, "SIGINT", detached);
    const onSigTerm = () => terminateProcessTree(child.pid, "SIGTERM", detached);
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);

    const cleanup = () => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
    };

    const finish = (result: SpawnProcessResult) => {
      if (settled) return;
      settled = true;
      closed = true;
      cleanup();
      resolve(result);
    };

    const maybeFinish = () => {
      if (settled || !closed || !closeOutcome) return;
      if (timedOut && !teardownDone) return;
      finish({ ...closeOutcome, timedOut });
    };

    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (closed || settled) return;
        timedOut = true;
        terminateProcessTree(child.pid, "SIGTERM", detached);
        void waitForGroupTeardown(child.pid, detached, killGraceMs, (wake) => {
          wakeTeardown = wake;
        }).then(() => {
          teardownDone = true;
          maybeFinish();
        });
      }, options.timeoutMs);
    }

    child.once("error", (err) => {
      finish({
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError: err.message,
      });
    });

    child.once("close", (code, signal) => {
      closed = true;
      closeOutcome = {
        exitCode: code,
        signal,
        ...(stdio === "pipe"
          ? {
              stdout: Buffer.concat(stdoutChunks).toString("utf8"),
              stderr: Buffer.concat(stderrChunks).toString("utf8"),
            }
          : {}),
      };
      if (!timedOut) {
        finish({ ...closeOutcome, timedOut: false });
        return;
      }
      wakeTeardown?.();
      maybeFinish();
    });
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Evaluates a parsed JSON report from `poc/5/rn-recorder/agent/env-check.sh`.
 * Validates schema, OS, item array/entry structure, required tools, and `console_user`.
 */
export function evaluateEnvCheckReport(
  rawReport: unknown,
  exitCode: number | null,
): EnvProbeResult {
  if (!isPlainObject(rawReport)) {
    return {
      ok: false,
      missingTools: [],
      reason: "environment probe returned non-object JSON payload.",
    };
  }

  const report = rawReport as EnvCheckReport;
  if (typeof report.os === "string" && report.os.length > 0 && report.os !== "Darwin") {
    return {
      ok: false,
      missingTools: [],
      reason: `requires macOS (Darwin); environment probe reported os="${report.os}".`,
      report,
    };
  }

  if (report.schema !== EXPECTED_ENV_CHECK_SCHEMA) {
    return {
      ok: false,
      missingTools: [],
      reason: `environment probe report has missing or unsupported schema "${String(report.schema ?? "")}" (expected "${EXPECTED_ENV_CHECK_SCHEMA}").`,
      report,
    };
  }

  if (report.os !== "Darwin") {
    return {
      ok: false,
      missingTools: [],
      reason: 'environment probe report is missing required os="Darwin".',
      report,
    };
  }

  if (!Array.isArray(rawReport.items)) {
    return {
      ok: false,
      missingTools: [],
      reason: 'environment probe report has missing or non-array "items" field.',
      report,
    };
  }

  const validatedItems: EnvCheckItem[] = [];
  for (let i = 0; i < rawReport.items.length; i++) {
    const entry = rawReport.items[i];
    if (
      !isPlainObject(entry) ||
      typeof entry.id !== "string" ||
      entry.id.length === 0 ||
      typeof entry.required !== "boolean" ||
      typeof entry.status !== "string" ||
      entry.status.length === 0
    ) {
      return {
        ok: false,
        missingTools: [],
        reason: `environment probe report contains malformed item at index ${i}.`,
        report,
      };
    }
    validatedItems.push(entry as unknown as EnvCheckItem);
  }

  const failedRequired = validatedItems.filter(
    (item) => item.required === true && item.status !== "ok",
  );
  if (failedRequired.length > 0) {
    const missingTools = failedRequired.map((item) => item.id);
    const details = failedRequired.map((item) => {
      const detail = typeof item.detail === "string" ? item.detail.trim() : "";
      return detail ? `${item.id} (${item.status}: ${detail})` : `${item.id} (${item.status})`;
    });
    return {
      ok: false,
      missingTools,
      reason: `missing or mismatched required tool(s): ${details.join(", ")}.`,
      report,
    };
  }

  if (report.required_ok === false) {
    return {
      ok: false,
      missingTools: [],
      reason: "environment probe reported required_ok=false.",
      report,
    };
  }

  if (exitCode !== 0) {
    return {
      ok: false,
      missingTools: [],
      reason: `environment probe exited with status ${exitCode ?? "null"}.`,
      report,
    };
  }

  if (report.required_ok !== true) {
    return {
      ok: false,
      missingTools: [],
      reason: "environment probe output did not confirm required_ok=true.",
      report,
    };
  }

  const hasConsoleUser = validatedItems.some(
    (item) => item.id === "console_user" && item.required === true && item.status === "ok",
  );
  if (!hasConsoleUser) {
    return {
      ok: false,
      missingTools: ["console_user"],
      reason: 'environment probe report is missing required "console_user" check.',
      report,
    };
  }

  return { ok: true, report };
}

/**
 * Runs the read-only environment probe (`poc/5/rn-recorder/agent/env-check.sh`) and evaluates it.
 */
export async function runEnvCheckProbe(
  repoRoot: string = REPO_ROOT,
  options?: { readonly timeoutMs?: number | undefined; readonly killGraceMs?: number | undefined },
): Promise<EnvProbeResult> {
  const probeScript = path.join(repoRoot, "poc/5/rn-recorder/agent/env-check.sh");
  if (!fs.existsSync(probeScript)) {
    return {
      ok: false,
      missingTools: ["env-check.sh"],
      reason: `environment probe script missing at ${probeScript}.`,
    };
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_ENV_PROBE_TIMEOUT_MS;
  const res = await spawnWithTimeout("bash", [probeScript], {
    cwd: repoRoot,
    stdio: "pipe",
    timeoutMs,
    killGraceMs: options?.killGraceMs,
    env: {
      COREPACK_ENABLE_NETWORK: "0",
      GIT_TERMINAL_PROMPT: "0",
      GH_PROMPT_DISABLED: "1",
    },
  });

  if (res.timedOut) {
    return {
      ok: false,
      missingTools: [],
      reason: `environment probe timed out after ${formatTimeoutMs(timeoutMs)}.`,
    };
  }

  if (res.spawnError) {
    return {
      ok: false,
      missingTools: ["bash"],
      reason: `failed to run environment probe (bash): ${res.spawnError}.`,
    };
  }

  const stdout = res.stdout ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return {
      ok: false,
      missingTools: [],
      reason: `environment probe returned invalid JSON (exit ${res.exitCode ?? "null"}).`,
    };
  }

  return evaluateEnvCheckReport(parsed, res.exitCode);
}

/**
 * Pure dispatcher that maps `(manifest, sender, parsedArgs)` into a concrete execution plan
 * based strictly on `sender.runtime` (§5, §6.3; H20).
 */
export function buildRecordDispatchPlan(
  manifest: ProtocolHarness,
  sender: Sender,
  parsed: ParsedRecordArgs,
  repoRoot: string = REPO_ROOT,
  context?: RecordDispatchContext,
): RecordDispatchPlan {
  if (sender.runtime === "python-uv") {
    if (!sender.driverScript) {
      return {
        kind: "blocked",
        verdict: "BLOCKED_ENV",
        runtime: sender.runtime,
        protocol: manifest.protocol,
        sender: sender.id,
        message: `BLOCKED_ENV: ${manifest.protocol}/${sender.id} has no driverScript registered.`,
      };
    }
    return {
      kind: "spawn",
      runtime: sender.runtime,
      protocol: manifest.protocol,
      sender: sender.id,
      command: process.execPath,
      args: [
        "--experimental-strip-types",
        path.join(repoRoot, "apps/ingest/contract/run.ts"),
        manifest.protocol,
        "--sender",
        sender.id,
        "--mode",
        parsed.mode,
        "--upstream",
        parsed.upstream,
        ...(parsed.outDir ? ["--out", parsed.outDir] : []),
        ...(parsed.tls ? ["--tls"] : []),
        ...(parsed.noTls ? ["--no-tls"] : []),
      ],
      ...(parsed.timeoutSeconds !== undefined ? { timeoutMs: parsed.timeoutSeconds * 1000 } : {}),
    };
  }

  if (sender.runtime === "node") {
    if (!sender.driverScript) {
      return {
        kind: "blocked",
        verdict: "BLOCKED_ENV",
        runtime: sender.runtime,
        protocol: manifest.protocol,
        sender: sender.id,
        message: `BLOCKED_ENV: ${manifest.protocol}/${sender.id} has no driverScript registered.`,
      };
    }
    if (parsed.upstreamExplicit && parsed.upstream !== "stub") {
      return {
        kind: "blocked",
        verdict: "BLOCKED_ENV",
        runtime: sender.runtime,
        protocol: manifest.protocol,
        sender: sender.id,
        message: `BLOCKED_ENV: ${manifest.protocol}/${sender.id} (${sender.runtime}) only supports --upstream stub (got --upstream ${parsed.upstream}).`,
      };
    }
    return {
      kind: "spawn",
      runtime: sender.runtime,
      protocol: manifest.protocol,
      sender: sender.id,
      command: process.execPath,
      args: [
        "--experimental-strip-types",
        path.join(repoRoot, sender.driverScript),
        "--mode",
        parsed.mode,
        ...(parsed.outDir ? ["--out", parsed.outDir] : []),
      ],
    };
  }

  if (sender.runtime === "web-playwright") {
    if (!sender.webDriver) {
      return {
        kind: "blocked",
        verdict: "BLOCKED_ENV",
        runtime: sender.runtime,
        protocol: manifest.protocol,
        sender: sender.id,
        message: `BLOCKED_ENV: ${manifest.protocol}/${sender.id} has no webDriver registered.`,
      };
    }
    if (parsed.upstreamExplicit && parsed.upstream !== "stub") {
      return {
        kind: "blocked",
        verdict: "BLOCKED_ENV",
        runtime: sender.runtime,
        protocol: manifest.protocol,
        sender: sender.id,
        message: `BLOCKED_ENV: ${manifest.protocol}/${sender.id} (${sender.runtime}) only supports --upstream stub (got --upstream ${parsed.upstream}).`,
      };
    }
    return {
      kind: "spawn",
      runtime: sender.runtime,
      protocol: manifest.protocol,
      sender: sender.id,
      command: process.execPath,
      args: [
        "--experimental-strip-types",
        path.join(repoRoot, "poc/5/web-recorder/record.mjs"),
        "--protocol",
        manifest.protocol,
        "--mode",
        parsed.mode,
        ...(parsed.outDir ? ["--out", parsed.outDir] : []),
        ...(parsed.profiles ? ["--profiles", parsed.profiles] : []),
      ],
      ...(parsed.timeoutSeconds !== undefined ? { timeoutMs: parsed.timeoutSeconds * 1000 } : {}),
    };
  }

  if (sender.runtime === "rn-expo") {
    if (parsed.interactive && parsed.unattended) {
      return {
        kind: "blocked",
        verdict: "BLOCKED_ENV",
        runtime: sender.runtime,
        protocol: manifest.protocol,
        sender: sender.id,
        message: `BLOCKED_ENV: ${manifest.protocol}/${sender.id} (${sender.runtime}) cannot combine --interactive and --unattended.`,
      };
    }
    const rnArgs = [
      "--experimental-strip-types",
      path.join(repoRoot, "poc/5/rn-recorder/recorder/recorder.ts"),
      "--upstream",
      parsed.upstream,
      "--protocol",
      manifest.protocol,
      "--sender",
      sender.id,
      ...(parsed.scenario ? ["--scenario", parsed.scenario] : []),
      ...(parsed.outDir ? ["--format2-out", parsed.outDir] : []),
      ...(parsed.portExplicit ? ["--port", String(parsed.port)] : []),
    ];
    if (parsed.unattended) {
      const platform = context?.platform ?? process.platform;
      if (platform !== "darwin") {
        return {
          kind: "blocked",
          verdict: "BLOCKED_ENV",
          runtime: sender.runtime,
          protocol: manifest.protocol,
          sender: sender.id,
          message: `BLOCKED_ENV: ${manifest.protocol}/${sender.id} (${sender.runtime}) --unattended requires macOS (darwin); current host is ${platform}.`,
        };
      }
      if (context?.envProbe && !context.envProbe.ok) {
        return {
          kind: "blocked",
          verdict: "BLOCKED_ENV",
          runtime: sender.runtime,
          protocol: manifest.protocol,
          sender: sender.id,
          message: `BLOCKED_ENV: ${manifest.protocol}/${sender.id} (${sender.runtime}) ${context.envProbe.reason}`,
        };
      }
      return {
        kind: "spawn",
        runtime: sender.runtime,
        protocol: manifest.protocol,
        sender: sender.id,
        command: process.execPath,
        args: [...rnArgs, "--mode", parsed.mode, "--unattended", "--fail-closed-keys"],
        env: {
          HAPSU_RECORD_UNATTENDED: "1",
        },
        timeoutMs: (parsed.timeoutSeconds ?? DEFAULT_UNATTENDED_TIMEOUT_SECONDS) * 1000,
        unattended: true,
      };
    }
    if (parsed.interactive) {
      return {
        kind: "spawn",
        runtime: sender.runtime,
        protocol: manifest.protocol,
        sender: sender.id,
        command: process.execPath,
        args: rnArgs,
        ...(parsed.timeoutSeconds !== undefined ? { timeoutMs: parsed.timeoutSeconds * 1000 } : {}),
      };
    }
    return {
      kind: "blocked",
      verdict: "BLOCKED_NEEDS_HUMAN",
      runtime: sender.runtime,
      protocol: manifest.protocol,
      sender: sender.id,
      message: `BLOCKED_NEEDS_HUMAN: ${manifest.protocol}/${sender.id} (${sender.runtime}) requires a person with a device or emulator. Re-run with \`--interactive\`, \`--unattended\` (macOS), or start \`node --experimental-strip-types poc/5/rn-recorder/recorder/recorder.ts --upstream ${parsed.upstream} --protocol ${manifest.protocol} --sender ${sender.id} --format2-out ${parsed.outDir ?? "fixtures"}\`.`,
    };
  }

  if (sender.kind === "vendor") {
    if (parsed.unattended) {
      return {
        kind: "blocked",
        verdict: "BLOCKED_ENV",
        runtime: sender.runtime,
        protocol: manifest.protocol,
        sender: sender.id,
        message: `BLOCKED_ENV: --unattended is not supported for ${manifest.protocol}/${sender.id} (${sender.runtime}).`,
      };
    }
    return {
      kind: "webhook-server",
      runtime: sender.runtime,
      protocol: manifest.protocol,
      sender: sender.id,
      port: parsed.port,
      ...(parsed.outDir ? { outDir: parsed.outDir } : {}),
      ...(parsed.scenario ? { scenario: parsed.scenario } : {}),
    };
  }

  return {
    kind: "blocked",
    verdict: "BLOCKED_ENV",
    runtime: sender.runtime,
    protocol: manifest.protocol,
    sender: sender.id,
    message: `BLOCKED_ENV: unsupported recorder runtime "${sender.runtime}" for ${manifest.protocol}/${sender.id}.`,
  };
}

export async function runRecordCommand(
  args: readonly string[],
  deps?: RunRecordDeps,
): Promise<number> {
  const repoRoot = deps?.repoRoot ?? REPO_ROOT;
  const platform = deps?.platform ?? process.platform;
  const log = deps?.log ?? console.log;
  const errorLog = deps?.errorLog ?? console.error;

  const parsed = parseRecordArgs(args);
  if (!parsed.ok) {
    errorLog(
      `${parsed.error}\nAvailable protocols: ${BUILTIN_PROTOCOLS.map((p) => p.protocol).join(", ")}`,
    );
    return 1;
  }

  const manifest = BUILTIN_PROTOCOLS.find((p) => p.protocol === parsed.protocol);
  if (!manifest) {
    errorLog(
      `Unknown protocol "${parsed.protocol}". Available: ${BUILTIN_PROTOCOLS.map((p) => p.protocol).join(", ")}`,
    );
    return 1;
  }

  const sender = resolveRecordSender(manifest, parsed.sender);
  if (!sender) {
    errorLog(
      `Unknown sender "${parsed.sender ?? ""}" for "${manifest.protocol}". Available: ${manifest.senders.map((s) => s.id).join(", ")}`,
    );
    return 1;
  }

  let envProbe: EnvProbeResult | undefined;
  if (sender.runtime === "rn-expo" && parsed.unattended && platform === "darwin") {
    const cliTimeoutMs = (parsed.timeoutSeconds ?? DEFAULT_UNATTENDED_TIMEOUT_SECONDS) * 1000;
    const probeTimeoutMs =
      deps?.probeTimeoutMs ?? Math.min(DEFAULT_ENV_PROBE_TIMEOUT_MS, cliTimeoutMs);
    envProbe = deps?.runEnvProbe
      ? await deps.runEnvProbe(repoRoot, probeTimeoutMs)
      : await runEnvCheckProbe(repoRoot, {
          timeoutMs: probeTimeoutMs,
          killGraceMs: deps?.killGraceMs,
        });
  }

  const plan = buildRecordDispatchPlan(manifest, sender, parsed, repoRoot, {
    platform,
    ...(envProbe ? { envProbe } : {}),
  });
  if (plan.kind === "blocked") {
    log(plan.message);
    return 2;
  }
  if (plan.kind === "spawn") {
    const effectiveTimeoutMs =
      plan.timeoutMs !== undefined ? (deps?.timeoutMsOverride ?? plan.timeoutMs) : undefined;
    const effectivePlan =
      effectiveTimeoutMs !== undefined ? { ...plan, timeoutMs: effectiveTimeoutMs } : plan;
    const res = deps?.spawnPlan
      ? await deps.spawnPlan(effectivePlan, repoRoot)
      : await spawnWithTimeout(effectivePlan.command, effectivePlan.args, {
          cwd: repoRoot,
          env: effectivePlan.env,
          timeoutMs: effectivePlan.timeoutMs,
          killGraceMs: deps?.killGraceMs,
        });
    if (res.timedOut) {
      const timeoutDesc = formatTimeoutMs(
        effectivePlan.timeoutMs ?? DEFAULT_UNATTENDED_TIMEOUT_SECONDS * 1000,
      );
      log(
        `BLOCKED_ENV: ${plan.protocol}/${plan.sender} (${plan.runtime}) recording session timed out after ${timeoutDesc}; terminated hung session.`,
      );
      return 2;
    }
    if (res.spawnError) {
      if (plan.unattended) {
        log(
          `BLOCKED_ENV: ${plan.protocol}/${plan.sender} (${plan.runtime}) failed to start recorder: ${res.spawnError}`,
        );
        return 2;
      }
      errorLog(`Failed to start recorder for ${plan.protocol}/${plan.sender}: ${res.spawnError}`);
      return 1;
    }
    return res.exitCode ?? 1;
  }

  const outDir =
    plan.outDir ?? fs.mkdtempSync(path.join(os.tmpdir(), `hapsu-record-${manifest.protocol}-`));
  const handle = await startWebhookRecorder({
    manifest,
    sender,
    outDir,
    port: plan.port,
    scenario: plan.scenario,
  });

  const fakeToken = manifest.wire.fakeKeys[sender.id] ?? "<fake-token>";
  log(`=== Webhook Recorder Ready: ${manifest.protocol} ===`);
  log(`Listening on:   ${handle.url}`);
  log(`Output scratch: ${handle.outDir}`);
  log(`Expected token: Authorization: Bearer ${fakeToken}`);
  log("\nHuman checklist (brief §8 #8, design §6.1):");
  log("  1. Expose the listening URL via a tunnel (e.g. cloudflared tunnel --url ...)");
  log("  2. In a throwaway vendor project, set the webhook URL and Authorization token above.");
  log("  3. Trigger: dashboard test event, sandbox purchase, trial, and one signed delivery.");
  log("  4. Delete or rotate the throwaway webhook immediately after recording.");
  log(
    "  5. Put the throwaway signing secret in harness/credentials.json so signed deliveries verify in Level 1.",
  );
  log("  6. Press Ctrl+C to finish, then move verified Format 2 files into fixtures/.");

  await new Promise<void>((resolve) => {
    const stop = () => {
      handle.close().finally(resolve);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  log(`\nRecorded ${handle.recordedFiles.length} fixture(s) into ${handle.outDir}.`);
  return 0;
}
