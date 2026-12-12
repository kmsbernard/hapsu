/**
 * The contract between the Workflow and the job image (apps/jobs/container).
 *
 * The image's CLI prints exactly one JSON report on stdout and exits 0 (ok), 1 (the job ran
 * and failed) or 2 (it could not start: configuration or usage). Everything here is pure so
 * it can be tested without a container.
 */

import { mixpanelSecretForms } from "../../../packages/cli/src/import/mixpanel-secret.ts";

/** Where an import reads from. Absent means PostHog, as in params written before Mixpanel. */
export type ImportSource = "posthog" | "mixpanel";

/** Which container executable runs a job command. Defaults to Python `hapsu-jobs`. */
export type JobRunnerKind = "python" | "node-stage";

/** One CLI invocation: `hapsu-jobs <job> <args...>` or `node stage.mjs <job> <args...>`. Holds no secrets. */
export interface JobCommand {
  job: string;
  args: string[];
  runner?: JobRunnerKind;
  /** Decides which vendor credential a `node-stage` process gets. */
  source?: ImportSource;
}

/** What the Workflow asks the container's Durable Object to run. */
export interface JobRunRequest {
  argv: string[];
  /** Kill the process after this long and report `timedOut`. */
  timeoutMs: number;
  /** Replace any running container first (set on retries, to kill a stray earlier attempt). */
  freshContainer: boolean;
  /** Container runtime binary: Python `hapsu-jobs` (default) or bundled Node `stage.mjs`. */
  runner?: JobRunnerKind;
  /** Import source of a `node-stage` command (default PostHog). */
  source?: ImportSource;
}

/** What came back from one process. Output is already redacted. */
export interface JobRun {
  exitCode: number;
  stdout: string;
  stderrTail: string;
  durationMs: number;
  timedOut: boolean;
  /** False when this run had to start the container. */
  reusedContainer: boolean;
}

/** A JSON value, as parsed from the job's stdout. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** A parsed job report. Only `ok` is relied on; the rest is the job's own shape. */
export type JobReport = { ok: boolean; [key: string]: Json };

/**
 * A job step's persisted result. Workflows stores this, so it must hold no secrets.
 * Fixed-size scalar metadata precedes `args` and `report` so the Workflows API's ~1 KiB
 * output preview truncation preserves timing and container-reuse telemetry even for large
 * argument lists or reports.
 */
export interface JobStepResult {
  job: string;
  exitCode: number;
  durationMs: number;
  attempt: number;
  reusedContainer: boolean;
  /** True when the report was too large to persist and only its summary is kept. */
  reportTruncated: boolean;
  args: string[];
  report: JobReport;
}

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_CONFIG = 2;

/**
 * How a finished process is treated.
 * - `ok`: exit 0 with a report whose `ok` is true.
 * - `terminal`: a permanent job failure, lease refusal/loss, or configuration failure.
 *   Stale preparations are handled explicitly by the GDPR workflow.
 * - `retryable`: a structured transient/unknown-commit error, or no usable report
 *   (killed, timed out, out of memory, container lost). GDPR reconciles unknown commits
 *   before retrying; replacement files remain quarantined until the outcome is known.
 */
export type Outcome =
  | { kind: "ok"; report: JobReport }
  | { kind: "terminal"; report: JobReport | undefined; reason: string; errorCode?: string }
  | { kind: "retryable"; reason: string; errorCode?: string };

export function classify(run: JobRun): Outcome {
  const report = parseReport(run.stdout);
  if (run.timedOut) return { kind: "retryable", reason: "timed out" };
  const errorCode = typeof report?.error_code === "string" ? report.error_code : undefined;
  if (run.exitCode === EXIT_CONFIG) {
    return {
      kind: "terminal",
      report,
      reason: reportError(report) ?? "configuration error",
      ...(errorCode ? { errorCode } : {}),
    };
  }
  if (run.exitCode === EXIT_FAILED && report) {
    if (errorCode === "transient" || errorCode === "commit_unknown") {
      return {
        kind: "retryable",
        reason: reportError(report) ?? "job temporarily unavailable",
        errorCode,
      };
    }
    return {
      kind: "terminal",
      report,
      reason: reportError(report) ?? "job failed",
      ...(errorCode ? { errorCode } : {}),
    };
  }
  if (run.exitCode === EXIT_OK && report?.ok === true) return { kind: "ok", report };
  return {
    kind: "retryable",
    reason: report ? `exit ${run.exitCode}` : `exit ${run.exitCode} without a JSON report`,
  };
}

/** The last non-empty stdout line as a report, or undefined. */
export function parseReport(stdout: string): JobReport | undefined {
  const line = stdout.trimEnd().split("\n").at(-1)?.trim();
  if (!line) return undefined;
  try {
    const value = JSON.parse(line) as Json;
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof value.ok === "boolean"
    ) {
      return value as JobReport;
    }
  } catch {
    // Not a report: treated as missing.
  }
  return undefined;
}

/** A short failure description from a report: its `error`, else the failed tables. */
export function reportError(report: JobReport | undefined): string | undefined {
  if (!report) return undefined;
  if (typeof report.error === "string") return report.error.slice(0, 500);
  if (Array.isArray(report.tables)) {
    const failed = report.tables
      .filter(isObject)
      .filter((t) => t.status === "error")
      .map((t) => `${String(t.table)}: ${String(t.error ?? "error")}`);
    if (failed.length > 0) return failed.join("; ").slice(0, 500);
  }
  return undefined;
}

/**
 * Keeps a report under `maxBytes` of JSON (Workflows persists at most 1 MiB per step).
 * An oversized report keeps only its summary fields; the full report is logged instead.
 */
export function fitReport(
  report: JobReport,
  maxBytes: number,
): { report: JobReport; truncated: boolean } {
  const bytes = new TextEncoder().encode(JSON.stringify(report)).byteLength;
  if (bytes <= maxBytes) return { report, truncated: false };
  const summary: JobReport = { ok: report.ok, report_bytes: bytes };
  Object.assign(
    summary,
    pick(report, ["job", "dry_run", "error", "error_code", "started_at", "finished_at"]),
  );
  if (Array.isArray(report.tables)) {
    summary.tables = report.tables.map((t) =>
      isObject(t) ? pick(t, ["table", "status", "error"]) : t,
    );
  }
  return { report: summary, truncated: true };
}

type JsonObject = { [key: string]: Json };

function isObject(value: Json | undefined): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function pick(value: JsonObject, keys: string[]): JsonObject {
  const out: JsonObject = {};
  for (const key of keys) {
    const v = value[key];
    if (v !== undefined) out[key] = v;
  }
  return out;
}

/** Values that must never leave the container's Durable Object, mapped to placeholders. */
export function redactions(env: {
  HAPSU_CATALOG_TOKEN?: string | undefined;
  HAPSU_CATALOG_URI?: string | undefined;
  HAPSU_CATALOG_WAREHOUSE?: string | undefined;
  POSTHOG_API_KEY?: string | undefined;
  MIXPANEL_SERVICE_ACCOUNT?: string | undefined;
}): [string, string][] {
  const pairs: [string, string][] = [];
  const add = (value: string | undefined, placeholder: string) => {
    const v = value?.trim();
    if (v) pairs.push([v, placeholder]);
  };
  add(env.POSTHOG_API_KEY, "<posthog-key>");
  for (const form of mixpanelSecretForms(env.MIXPANEL_SERVICE_ACCOUNT)) {
    add(form, "<mixpanel-service-account>");
  }
  add(env.HAPSU_CATALOG_TOKEN, "<token>");
  add(env.HAPSU_CATALOG_URI, "<catalog-uri>");
  add(env.HAPSU_CATALOG_WAREHOUSE, "<warehouse>");
  // Basin warehouses are "<account id>_<bucket>"; URIs are "https://<host>/<account>/<bucket>".
  const acct =
    /^([0-9a-f]{32})_/.exec(env.HAPSU_CATALOG_WAREHOUSE?.trim() ?? "")?.[1] ??
    /^https:\/\/[^/]+\/([0-9a-f]{32})\//.exec(env.HAPSU_CATALOG_URI?.trim() ?? "")?.[1];
  add(acct, "<account>");
  // Longest first, so a URI is replaced whole before the account ID inside it.
  return pairs.sort((a, b) => b[0].length - a[0].length);
}

export function redact(text: string, pairs: [string, string][]): string {
  let out = text;
  for (const [secret, placeholder] of pairs) out = out.replaceAll(secret, placeholder);
  return out;
}
