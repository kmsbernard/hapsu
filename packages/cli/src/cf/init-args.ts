/**
 * Shared flag parsing, validation, size formatting, and command builders for `hapsu init`.
 *
 * Kept separate from both `commands/cf.ts` and `cf/init-wizard.ts` so CLI parsing,
 * interactive validation, and non-interactive/resume command rendering share one source of truth.
 */

import { type Io, UsageError } from "../io.ts";
import {
  DISPOSABLE_TAG_RE,
  type InstanceNames,
  LABEL_RE,
  newInstanceName,
  RESERVED_LABELS,
} from "./naming.ts";
import { type DeploySource, type QuotaBudgets, quotaBudgets, workerConfig } from "./source.ts";

/** The Cloudflare Access command's name: code reads it here; help text, docs and tests spell it out. */
export const ACCESS_COMMAND = "cf-access";
/** `hapsu cf-access enable`, for messages and retries. */
export const ACCESS_ENABLE = `hapsu ${ACCESS_COMMAND} enable`;

export const PROJECT_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const DEFAULT_VERIFY_TIMEOUT_SECONDS = 120;
/** Pipelines price per uncompressed byte: $0.06/GB sink plus $0.04/GB SQL transform. */
export const PIPELINES_USD_PER_BYTE = 0.1e-9;

const SIZE_UNITS: Readonly<Record<string, number>> = {
  "": 1,
  b: 1,
  kb: 1e3,
  mb: 1e6,
  gb: 1e9,
  tb: 1e12,
};

/** A byte size: digits with an optional decimal unit (B, KB, MB, GB, TB). At least 1 KB. */
export function parseSize(flag: string, raw: string): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([a-z]*)\s*$/i.exec(raw);
  const unit = SIZE_UNITS[(m?.[2] ?? "").toLowerCase()];
  const bytes = m && unit !== undefined ? Math.round(Number(m[1]) * unit) : Number.NaN;
  if (!Number.isSafeInteger(bytes) || bytes < 1_000) {
    throw new UsageError(`--${flag}: a size of at least 1KB, e.g. 50MB or 100GB`);
  }
  return bytes;
}

/** Decimal size for human display: 100 GB, 12 GB, 50 MB. */
export function formatBytes(bytes: number): string {
  for (const [unit, size] of [
    ["TB", 1e12],
    ["GB", 1e9],
    ["MB", 1e6],
    ["KB", 1e3],
  ] as const) {
    if (bytes >= size) return `${Number((bytes / size).toFixed(2))} ${unit}`;
  }
  return `${bytes} B`;
}

/**
 * Lossless CLI flag representation of a byte size that always round-trips through `parseSize`.
 * Uses a decimal unit only when `bytes` is an exact multiple of that unit; otherwise emits raw
 * integer bytes so precision is never lost.
 */
export function formatFlagSize(bytes: number): string {
  for (const [unit, size] of [
    ["TB", 1e12],
    ["GB", 1e9],
    ["MB", 1e6],
    ["KB", 1e3],
  ] as const) {
    if (bytes >= size && bytes % size === 0) return `${bytes / size}${unit}`;
  }
  return String(bytes);
}

/** Returns an error message when invalid, or `undefined` when valid. */
export function validateLabel(raw: string, disposable = false): string | undefined {
  const trimmed = raw.trim();
  if (disposable) {
    if (!DISPOSABLE_TAG_RE.test(trimmed)) {
      return "Use 1-12 lowercase letters or digits (6 random characters are appended, e.g. e2e)";
    }
    return undefined;
  }
  if (!LABEL_RE.test(trimmed)) {
    return "Use 1-18 lowercase letters or digits, no hyphen or underscore (e.g. prod, staging, demo)";
  }
  if ((RESERVED_LABELS as readonly string[]).includes(trimmed)) {
    return `"${trimmed}" is reserved (cannot be ${RESERVED_LABELS.join(", ")})`;
  }
  return undefined;
}

/** Returns an error message when invalid, or `undefined` when valid. */
export function validateProject(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!PROJECT_RE.test(trimmed)) {
    return "Use 1-64 letters, digits, '.', '_' or '-'";
  }
  return undefined;
}

/** Returns an error message when invalid, or `undefined` when valid. */
export function validateQuotaSize(flag: string, raw: string): string | undefined {
  try {
    parseSize(flag, raw);
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_@%+=:,./<>-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
}

export function generateInstanceName(
  tag: string | undefined,
  randomBytes: (n: number) => Uint8Array,
): string {
  return newInstanceName(tag, (max) => (randomBytes(1)[0] as number) % max);
}

export function isCiEnv(env: Io["env"]): boolean {
  const ci = env.CI?.trim().toLowerCase();
  const nonInteractive = env.HAPSU_NON_INTERACTIVE?.trim().toLowerCase();
  return ci === "true" || ci === "1" || nonInteractive === "true" || nonInteractive === "1";
}

/** True when stderr is a terminal (defaults to `io.interactive` when omitted by test fakes). */
export function isStderrTty(io: Io): boolean {
  return io.stderrIsTty ?? io.interactive;
}

/**
 * Single source of truth for non-interactive execution on `hapsu init`.
 * True when any of: no stdin TTY, no stderr TTY, `--json`, `--yes`, or `CI`/`HAPSU_NON_INTERACTIVE`.
 */
export function isNonInteractiveInit(
  io: Io,
  flags: { readonly json?: boolean; readonly yes?: boolean },
): boolean {
  return (
    !io.interactive ||
    !isStderrTty(io) ||
    flags.json === true ||
    flags.yes === true ||
    isCiEnv(io.env)
  );
}

/** Worst-case USD/day per write key at Pipelines sink plus transform pricing. */
export function worstCaseUsdPerDay(dailyBytes: number): number {
  return Math.round(dailyBytes * PIPELINES_USD_PER_BYTE * 100) / 100;
}

/** Committed default per-key quota budgets from the ingest Worker config. */
export function defaultQuotaBudgets(
  source: DeploySource,
  names: InstanceNames,
): { readonly dailyBytes: number; readonly hourlyBytes: number } {
  return quotaBudgets(
    workerConfig("ingest", source, names, {
      streamIds: { events: "-", identity_edges: "-" },
    }),
  );
}

/** The per-key budgets one instance deploys, and the worst case they allow per key per day. */
export function quotaSummary(
  source: DeploySource,
  names: InstanceNames,
  quota?: QuotaBudgets,
): {
  daily_bytes: number;
  hourly_bytes: number;
  worst_case_usd_per_day: number;
  text: string;
} {
  const b = quotaBudgets(
    workerConfig("ingest", source, names, {
      streamIds: { events: "-", identity_edges: "-" },
      ...(quota ? { quota } : {}),
    }),
  );
  const usd = worstCaseUsdPerDay(b.dailyBytes);
  return {
    daily_bytes: b.dailyBytes,
    hourly_bytes: b.hourlyBytes,
    worst_case_usd_per_day: usd,
    text: `${formatBytes(b.dailyBytes)}/day, ${formatBytes(b.hourlyBytes)}/hour per key`,
  };
}

export interface CliCommandOptions {
  readonly instanceName?: string;
  readonly label?: string;
  readonly disposable?: boolean;
  readonly project: string;
  readonly quota?: QuotaBudgets;
  readonly defaultQuota: { readonly dailyBytes: number; readonly hourlyBytes: number };
  readonly singleToken: boolean;
  readonly ingestDomain?: string;
  readonly mcpDomain?: string;
  readonly keepWorkersDev?: boolean;
  readonly access?: boolean;
  readonly accessAllow?: string;
  readonly sourceKind?: "package" | "repo";
  readonly repo?: string;
  readonly verifyTimeoutSeconds: number;
  readonly teardownOnFailure: boolean;
  readonly dryRun: boolean;
  readonly yes: boolean;
}

/**
 * Builds an equivalent `hapsu init` CLI invocation (never includes tokens or account IDs).
 * Used both for the reproducible non-interactive command (`--yes`) and for failure resume hints
 * (preserving `--project` and `--quota-*` choices from the failed session).
 */
export function buildInitCommand(o: CliCommandOptions): string {
  const parts = ["hapsu", "init"];
  if (o.instanceName) {
    parts.push("--name", o.instanceName);
  } else if (o.label) {
    parts.push("--label", o.label);
  }
  if (o.disposable) parts.push("--disposable");
  if (o.project !== "default") parts.push("--project", o.project);
  if (o.quota?.dailyBytes !== undefined && o.quota.dailyBytes !== o.defaultQuota.dailyBytes) {
    parts.push("--quota-daily", formatFlagSize(o.quota.dailyBytes));
  }
  if (o.quota?.hourlyBytes !== undefined && o.quota.hourlyBytes !== o.defaultQuota.hourlyBytes) {
    parts.push("--quota-hourly", formatFlagSize(o.quota.hourlyBytes));
  }
  if (o.singleToken) parts.push("--single-token");
  if (o.ingestDomain) parts.push("--ingest-domain", o.ingestDomain);
  if (o.mcpDomain) parts.push("--mcp-domain", o.mcpDomain);
  if (o.keepWorkersDev && (o.ingestDomain || o.mcpDomain)) parts.push("--keep-workers-dev");
  if (o.accessAllow) parts.push("--access-allow", o.accessAllow);
  else if (o.access) parts.push("--access");
  if (o.sourceKind) parts.push("--source", o.sourceKind);
  if (o.repo) parts.push("--repo", shellQuote(o.repo));
  if (o.verifyTimeoutSeconds !== DEFAULT_VERIFY_TIMEOUT_SECONDS) {
    parts.push("--verify-timeout", String(o.verifyTimeoutSeconds));
  }
  if (o.teardownOnFailure) parts.push("--teardown-on-failure");
  if (o.dryRun) parts.push("--dry-run");
  if (o.yes) parts.push("--yes");
  return parts.join(" ");
}

/** `hapsu domains add …`: the retry printed after a failed or interrupted Custom Domain step. */
export function buildDomainsAddCommand(o: {
  readonly instanceName: string;
  readonly ingest?: string;
  readonly mcp?: string;
  readonly keepWorkersDev?: boolean;
  readonly verifyTimeoutSeconds: number;
}): string {
  const parts = ["hapsu", "domains", "add", "--name", o.instanceName];
  if (o.ingest) parts.push("--ingest", o.ingest);
  if (o.mcp) parts.push("--mcp", o.mcp);
  if (o.keepWorkersDev) parts.push("--keep-workers-dev");
  if (o.verifyTimeoutSeconds !== DEFAULT_VERIFY_TIMEOUT_SECONDS) {
    parts.push("--verify-timeout", String(o.verifyTimeoutSeconds));
  }
  return parts.join(" ");
}

/** `hapsu cf-access enable …`: the retry printed after a failed or interrupted Access step. */
export function buildAccessEnableCommand(o: {
  readonly instanceName: string;
  /** The formatted allow list; leave it out once the Access application exists. */
  readonly allow?: string;
  readonly verifyTimeoutSeconds: number;
}): string {
  const parts = [ACCESS_ENABLE, "--name", o.instanceName];
  if (o.allow) parts.push("--allow", o.allow);
  if (o.verifyTimeoutSeconds !== DEFAULT_VERIFY_TIMEOUT_SECONDS) {
    parts.push("--verify-timeout", String(o.verifyTimeoutSeconds));
  }
  return parts.join(" ");
}
