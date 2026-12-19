/**
 * `hapsu import posthog` and `hapsu import mixpanel`: thin, resilient remote-only historical
 * backfill & incremental migration CLI (brief 6.9, Amendments 6 and 17,
 * docs/designs/remote-posthog-import.md, docs/designs/remote-mixpanel-import.md).
 *
 * One flow serves both sources; `import-source.ts` describes what differs between them.
 *
 * All export downloads, normalization, R2 staging, PyIceberg loading, watermark
 * advancement, and Basin SQL verification run remotely inside `<instance>-jobs`
 * (`ImportWorkflow` + `ImportContainer`). After the one-time setup of the source's
 * credential, every mode (`import`, `--attach`, `--verify`, `--cancel`, `--dry-run`, `--cleanup-secret`)
 * requires only `CLOUDFLARE_API_TOKEN` (`Workers Scripts Edit`).
 */

import { parseArgs } from "node:util";
import {
  ApiError,
  CloudflareApi,
  isWorkflowNonTerminal,
  TERMINAL_WORKFLOW_STATUSES,
  type WorkerBinding,
  type WorkflowInstanceInfo,
  type WorkflowInstanceSummary,
  type WorkflowStepInfo,
} from "../cf/api.ts";
import {
  createStoredAuthManager,
  formatShortAccountId,
  isStoredAuthBlockedByCi,
  isStoredAuthDisabled,
} from "../cf/auth-resolver.ts";
import {
  type Blocker,
  type BlockerCode,
  buildPreflightBlocker,
  toRemediationJson,
} from "../cf/blockers.ts";
import {
  checkImportTokenDetailed,
  envValue,
  openUrlInBrowser,
  resolveAccount,
} from "../cf/context.ts";
import { selectInstance } from "../cf/discovery.ts";
import { isNonInteractiveInit, shellQuote } from "../cf/init-args.ts";
import { extractWorkerMarker, WORKER_MARKER_VAR, workerMarkerProblem } from "../cf/marker.ts";
import { checkInstanceName, INSTANCE_RE, type InstanceNames, instanceNames } from "../cf/naming.ts";
import { isSshSession, renderBlockerNote } from "../cf/remediate.ts";
import {
  importTokenTemplateUrl,
  offerBrowserOpen,
  pasteAndVerify,
  resolveDeployTokenAndAccount,
} from "../cf/tokens-guide.ts";
import { CancelledError, createClackUi, type WizardUi, withSpinner } from "../cf/ui.ts";
import { MAX_WAIT_TIMEOUT_MS, type WaitProbeResult } from "../cf/wait-controller.ts";
import { missingError, TOKEN_ENV } from "../config.ts";
import { type ObjectStore, R2Store, r2CredentialsFromToken } from "../gdpr/store.ts";
import { MIXPANEL_SECRET_ENV, MIXPANEL_USERNAME_ENV } from "../import/mixpanel-secret.ts";
import { DEFAULT_POSTHOG_HOST } from "../import/posthog-client.ts";
import { POSTHOG_REQUIRED_SCOPES } from "../import/posthog-probe.ts";
import type { ImportPrivacySnapshot, ImportSource } from "../import/scope.ts";
import {
  allowedDayWindow,
  DEFAULT_BATCH_DAYS,
  DEFAULT_EXPORT_LOOKBACK_DAYS,
  DEFAULT_IMPORT_PREFIX,
  DEFAULT_RETENTION_DAYS,
  estimateImportRunSteps,
  MAX_ESTIMATED_IMPORT_STEPS,
  MAX_FUTURE_NOW_SKEW_MS,
  newImportRunId,
  newWorkflowInstanceId,
  parseUtcDay,
  splitIntoTargetBatches,
  validateImportProjectId,
  validateImportRunId,
  validateRequestedRange,
} from "../import/window.ts";
import {
  buildImportWorkflowPayload,
  DEFAULT_WORKFLOW_TIMEOUT_MS,
  extractWorkflowErrorCode,
  followImportWorkflow,
  formatWorkflowError,
  formatWorkflowProgress,
  ImportWorkflowError,
  type ImportWorkflowParams,
  importSourceOfRun,
  stripWorkflowStepCounter,
} from "../import/workflow.ts";
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, type Io, Redactor, UsageError } from "../io.ts";
import { NetworkRetryError } from "../net.ts";
import { table } from "../text.ts";
import { mixpanelImport } from "./import-mixpanel.ts";
import { posthogImport } from "./import-posthog.ts";
import {
  IMPORT_OPTIONS,
  type ImportFlags,
  type ImportMode,
  type ImportSourceDescriptor,
  parseNonNegativeInt,
  type SavedSource,
  SourceBlockedError,
  type SourceContext,
} from "./import-source.ts";

const MIN_REMOTE_IMPORT_SUBREQUESTS = 50_000;
const DEFAULT_HAPSU_PROJECT_ID = "default";
const MAX_RECENT_WORKFLOWS_FOR_PROFILE = 5;

const DEFAULT_PRIVACY: ImportPrivacySnapshot = {
  collectIp: false,
  collectUserAgent: true,
  stripUrlQuery: false,
};

type AnySource = ImportSourceDescriptor<unknown>;

const SOURCES: Readonly<Record<ImportSource, AnySource>> = {
  posthog: posthogImport,
  mixpanel: mixpanelImport,
};

/** How long the CLI waits after storing a source secret before it starts the Workflow (#279, #316). */
export const SECRET_PROPAGATION_WAIT_MS = 30_000;

export const IMPORT_HELP = `Usage:
  hapsu import posthog [options]
  hapsu import posthog --name <instance> --attach [instance-id]
  hapsu import posthog --name <instance> --verify [options]
  hapsu import posthog --name <instance> --cancel [instance-id]
  hapsu import posthog --name <instance> --cleanup-secret
  hapsu import mixpanel [options]   (same modes as posthog)

Copies stored PostHog events, or Mixpanel events and user profiles, into an existing Hapsu
instance remotely on Cloudflare (hapsu-jobs ImportWorkflow + ImportContainer, brief 6.9). Safe to
detach or close your terminal after starting — Cloudflare continues running and advancing the
watermark per batch.

Only closed UTC day partitions within [today(UTC) - retention, eligible_through(now)]
(UTC days that ended at least 48 hours ago) are imported; newer days wait for the next run.

Target & Discovery:
      --name <instance>        Hapsu instance name (or HAPSU_INSTANCE; auto-selected if only one
                               exists in your Cloudflare account; --instance is an alias).
      --account-id <id>        Cloudflare account ID (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).
  -p, --project <id>           Hapsu project_id for imported rows (default: saved profile or
                               "${DEFAULT_HAPSU_PROJECT_ID}").

PostHog Source:
      --posthog-project <id>   PostHog project ID (or paste a PostHog project URL interactively;
                               optional on repeat runs once a profile exists).
      --posthog-host <url>     Public HTTPS PostHog host (or POSTHOG_HOST; default
                               ${DEFAULT_POSTHOG_HOST}).
      --update-posthog-key     Prompt/read a new POSTHOG_API_KEY and update it on <instance>-jobs.
      --export-lookback-days <n>
                               Extra days before each batch included in PostHog exports for
                               late-delivered events, 0-30 (default ${DEFAULT_EXPORT_LOOKBACK_DAYS}).

Mixpanel Source:
      --mixpanel-project <id>  Mixpanel project ID (Project Settings; optional on repeat runs).
      --mixpanel-region <us|eu|in>
                               Where Mixpanel stores the project's data (default us).
      --mixpanel-timezone <name>
                               Project timezone as an IANA name such as Asia/Seoul (default UTC).
                               Needed for projects created before 2023, which store event times in
                               local time. The import refuses to start when recent events do not
                               match it.
      --no-profiles            Import events only. By default user profiles are imported too; they
                               usually contain names and email addresses.
      --update-mixpanel-credentials
                               Prompt/read a new service account and update it on <instance>-jobs.

Modes:
      --attach [id]            Watch an active or latest ImportWorkflow (ID optional).
      --verify                 Run remote count verification inside hapsu-jobs. PostHog: HogQL vs
                               Basin SQL with the stored key. Mixpanel: counts recorded while
                               importing vs Basin SQL, without contacting Mixpanel.
      --cancel [id]            Terminate an active ImportWorkflow with rollback (releases locks
                               and cleans up staging).
      --dry-run                Validate settings & display the import plan without writing
                               secrets or triggering a Workflow.
      --cleanup-secret         Delete the temporary POSTHOG_API_KEY or MIXPANEL_SERVICE_ACCOUNT from
                               <instance>-jobs after cutover.

Window, Batching & Execution:
      --from <YYYY-MM-DD>      Inclusive UTC start day (default: day after watermark, else
                               retention cutoff — resolved on Cloudflare).
      --to <YYYY-MM-DD>        Inclusive UTC end day (default: latest closed UTC day).
      --batch-days <n>         Target UTC days per remote batch, 1-30 (default ${DEFAULT_BATCH_DAYS}).
      --retention-days <n>     Retention window in days (default ${DEFAULT_RETENTION_DAYS}; forwarded
                               to ImportWorkflow only when explicitly passed).
      --no-watermark           Ignore and do not advance the R2 import watermark.
      --run-id <id>            Explicit run ID for staging & Workflow instance ID.
      --now <iso>              Fix the reference clock (UTC ISO 8601; cannot be in the future).
      --wait                   Block until ImportWorkflow finishes (default in interactive TTY;
                               non-TTY detaches unless --wait is passed).
      --detach                 Return immediately after triggering ImportWorkflow (exit 0).
      --workflow-timeout-minutes <n>
                               Max minutes to wait when tailing (0 = unlimited; default 1440).

Privacy Overrides (auto-read from <instance>-ingest by default):
      --collect-ip             Keep client SDK $ip in context.ip (PRIVACY_COLLECT_IP=true).
      --no-user-agent          Drop User-Agent headers (PRIVACY_COLLECT_USER_AGENT=false).
      --strip-query-string     Strip URL query strings (PRIVACY_STRIP_URL_QUERY=true).

Output & Prompts:
  -y, --yes                    Skip interactive prompts and confirmation (for scripts/CI).
      --json                   Print one JSON report to stdout.
  -h, --help                   Show this help.

Credentials (environment or guided TTY prompt — never pass tokens as flags):
  CLOUDFLARE_API_TOKEN / CF_API_TOKEN
                               Cloudflare token with Account > Workers Scripts > Edit.
  POSTHOG_API_KEY              PostHog Personal API Key (scopes: ${POSTHOG_REQUIRED_SCOPES.join(", ")};
                               only needed once — stored as a Worker secret on <instance>-jobs).
  ${MIXPANEL_USERNAME_ENV} / ${MIXPANEL_SECRET_ENV}
                               Mixpanel service account with the Consumer role in the project
                               (stored together once as MIXPANEL_SERVICE_ACCOUNT).
  HAPSU_SQL_TOKEN / BASIN_SQL_TOKEN
                               Optional. Lets the Mixpanel import warn about live rows that are
                               older than the profiles can be ordered against.

Exit status: 0 done or detached, 1 failed or verification mismatch, 2 usage error.
`;

interface ParsedImportArgs {
  readonly flags: ImportFlags;
  readonly positionals: string[];
  readonly attachRequested: boolean;
  readonly attachTarget?: string;
  readonly cancelRequested: boolean;
  readonly cancelTarget?: string;
}

function isImportSource(value: string): value is ImportSource {
  return Object.hasOwn(SOURCES, value);
}

/** The source in a generated run ID. Null when the operator chose the ID with `--run-id`. */
function sourceFromRunId(wfInstanceId: string): AnySource | null {
  return Object.values(SOURCES).find((s) => wfInstanceId.startsWith(`${s.id}-`)) ?? null;
}

/** Finds flags that mean nothing for this source, instead of silently ignoring them. */
function rejectOtherSourceFlags(source: AnySource, flags: ImportFlags): void {
  for (const other of Object.values(SOURCES)) {
    if (other.id === source.id) continue;
    const misplaced = other.ownFlags.find((flag) => flags[flag] !== undefined);
    if (misplaced) {
      throw new UsageError(
        `--${misplaced} is an option of \`hapsu import ${other.id}\`, not of \`hapsu import ${source.id}\``,
      );
    }
  }
}

function parseImportArgs(args: readonly string[]): ParsedImportArgs {
  const cleaned: string[] = [];
  let attachRequested = false;
  let attachTarget: string | undefined;
  let cancelRequested = false;
  let cancelTarget: string | undefined;
  let seenSource = false;
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (afterDoubleDash) {
      cleaned.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      cleaned.push(arg);
      continue;
    }

    const eqIdx = arg.indexOf("=");
    const flagName = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    if (flagName === "--attach" || flagName === "--cancel") {
      const isAttach = flagName === "--attach";
      if (isAttach) attachRequested = true;
      else cancelRequested = true;

      if (eqIdx >= 0) {
        const val = arg.slice(eqIdx + 1).trim();
        if (val) {
          if (isAttach) attachTarget = val;
          else cancelTarget = val;
        }
      } else {
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("-") && (seenSource || !isImportSource(next))) {
          if (isAttach) attachTarget = next.trim();
          else cancelTarget = next.trim();
          i++;
        }
      }
      continue;
    }

    if (!arg.startsWith("-") && !seenSource && isImportSource(arg)) {
      seenSource = true;
    }
    cleaned.push(arg);
  }

  try {
    const parsed = parseArgs({
      args: cleaned,
      options: IMPORT_OPTIONS,
      allowPositionals: true,
      strict: true,
    });
    return {
      flags: parsed.values,
      positionals: parsed.positionals,
      attachRequested,
      ...(attachTarget ? { attachTarget } : {}),
      cancelRequested,
      ...(cancelTarget ? { cancelTarget } : {}),
    };
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
}

export interface ImportCommandDeps {
  readonly ui?: WizardUi;
  readonly openBrowser?: (
    url: string,
    options?: { readonly allowedOrigins?: readonly string[] },
  ) => Promise<boolean>;
  readonly createCloudflareApi?: (token: string, accountId: string, io: Io) => CloudflareApi;
  readonly createStore?: (cfg: {
    accountId: string;
    bucket: string;
    prefix: string;
    env: Io["env"];
    fetch: typeof fetch;
  }) => Promise<ObjectStore>;
  readonly workflowPollIntervalMs?: number;
  readonly installSignalHandlers?: (onDetachSignal: () => void) => () => void;
  readonly exitOnSignal?: (code: number) => void;
}

export async function importCommand(
  args: readonly string[],
  rawIo: Io,
  deps: ImportCommandDeps = {},
): Promise<number> {
  const parsed = parseImportArgs(args);
  const [sub, ...extra] = parsed.positionals;
  if (parsed.flags.help || sub === undefined) {
    rawIo.stdout(IMPORT_HELP);
    return parsed.flags.help ? EXIT_OK : EXIT_USAGE;
  }
  if (!isImportSource(sub)) {
    throw new UsageError(
      `unknown import source "${sub}" (supported: ${Object.keys(SOURCES).join(", ")})`,
    );
  }
  if (extra.length > 0) {
    throw new UsageError(`unexpected positional argument "${extra[0]}"`);
  }

  rejectOtherSourceFlags(SOURCES[sub], parsed.flags);
  return runImport(SOURCES[sub], parsed, rawIo, deps);
}

function resolveMode(parsed: ParsedImportArgs): ImportMode {
  const modes: ImportMode[] = [];
  if (parsed.attachRequested) modes.push("attach");
  if (parsed.cancelRequested) modes.push("cancel");
  if (parsed.flags["cleanup-secret"]) modes.push("cleanup-secret");
  if (parsed.flags.verify) modes.push("verify");
  if (modes.length > 1) {
    throw new UsageError(
      `use only one mode flag at a time (got ${modes.map((m) => `--${m}`).join(", ")})`,
    );
  }
  return modes[0] ?? "import";
}

class PrivacyConfigError extends Error {
  override name = "PrivacyConfigError";
}

/** Matches `booleanVar` in `apps/ingest/src/shell/config.ts` identically. */
function parseIngestBooleanVar(name: string, value: unknown, defaultValue: boolean): boolean {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value === "boolean") return value;
  const text = String(value).trim().toLowerCase();
  if (text === "true") return true;
  if (text === "false") return false;
  throw new PrivacyConfigError(
    `${name} on ingest Worker has invalid value "${String(value)}" (expected "true" or "false")`,
  );
}

function parseIngestPrivacyBindings(bindings: readonly WorkerBinding[]): ImportPrivacySnapshot {
  const find = (name: string): unknown => {
    const b = bindings.find((item) => item.name === name);
    if (!b) return undefined;
    if (b.type === "plain_text") return b.text;
    if (b.type === "json") return "json" in b ? b.json : b.text;
    throw new PrivacyConfigError(
      `${name} on ingest Worker has unsupported binding type "${b.type}" (cannot read privacy setting safely)`,
    );
  };
  return {
    collectIp: parseIngestBooleanVar("PRIVACY_COLLECT_IP", find("PRIVACY_COLLECT_IP"), false),
    collectUserAgent: parseIngestBooleanVar(
      "PRIVACY_COLLECT_USER_AGENT",
      find("PRIVACY_COLLECT_USER_AGENT"),
      true,
    ),
    stripUrlQuery: parseIngestBooleanVar(
      "PRIVACY_STRIP_URL_QUERY",
      find("PRIVACY_STRIP_URL_QUERY"),
      false,
    ),
  };
}

function formatPrivacySummary(p: ImportPrivacySnapshot): string {
  return [
    p.collectIp ? "IP on" : "IP off",
    p.collectUserAgent ? "UA on" : "UA off",
    p.stripUrlQuery ? "query stripped" : "query kept",
  ].join(", ");
}

function isNearWeeklyJobsWindow(now: Date): boolean {
  // Weekly TTL/GDPR schedule runs Sunday 18:37 UTC; warn within [17:30, 21:00] UTC on Sunday.
  if (now.getUTCDay() !== 0) return false;
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  return mins >= 17 * 60 + 30 && mins <= 21 * 60;
}

async function discoverHapsuInstances(
  api: CloudflareApi,
  workers: readonly string[],
): Promise<string[]> {
  const candidates: { readonly name: string; readonly script: string }[] = [];
  for (const script of workers) {
    if (!script.endsWith("-jobs")) continue;
    const candidate = script.slice(0, -"-jobs".length);
    if (INSTANCE_RE.test(candidate)) candidates.push({ name: candidate, script });
  }
  const verified = await Promise.all(
    candidates.map(async ({ name, script }) => {
      const bindings = await api.workerSettingsBindings(script).catch(() => null);
      return extractWorkerMarker(bindings) === name ? name : null;
    }),
  );
  return [...new Set(verified.filter((n): n is string => n !== null))].sort();
}

function createScrubbedIo(rawIo: Io, redactor: Redactor): Io {
  return {
    ...rawIo,
    stdout: (text) => rawIo.stdout(redactor.scrub(text)),
    stderr: (text) => rawIo.stderr(redactor.scrub(text)),
  };
}

function emitOutput(io: Io, json: boolean, payload: unknown, formatText: () => string): void {
  if (json) {
    io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    io.stdout(formatText());
  }
}

/** The step an import was at when it failed, in the order the steps run (#295). */
export type ImportStep = "probe" | "busy_check" | "secret_put" | "instance_create" | "workflow";

/** What kind of thing went wrong. Only codes, never vendor text. */
export type ImportFailureCause =
  | "cloudflare_auth"
  | "cloudflare_api"
  | "network"
  | "source"
  | "busy"
  | "setup"
  | "usage"
  | "workflow"
  | "verify_mismatch"
  | "unexpected";

/** The last step of a Workflow instance, or `null` when no step ran. */
export interface LastWorkflowStep {
  readonly name: string;
  readonly status: "succeeded" | "failed" | "unfinished";
  /** A failed step's last attempt error, as a category (`stepErrorCategory`), never its text. */
  readonly error_category?: string;
}

/** Added to every failure JSON, and said in one stderr line without a terminal. */
export interface ImportFailure {
  readonly step: ImportStep;
  readonly cause: ImportFailureCause;
  readonly http_status?: number;
  readonly error_code?: string;
  readonly workflow_status?: string;
  readonly last_step?: LastWorkflowStep | null;
}

function causeOfBlocker(code: BlockerCode): ImportFailureCause {
  switch (code) {
    case "cf_token_missing_workers_edit":
      return "cloudflare_auth";
    case "import_already_running":
    case "jobs_workflow_busy_for_secret":
      return "busy";
    case "jobs_worker_outdated":
    case "verify_baseline_missing":
      return "setup";
    case "posthog_auth_failed":
    case "posthog_host_unreachable":
    case "mixpanel_auth_failed":
    case "mixpanel_check_failed":
    case "mixpanel_timezone_mismatch":
    case "mixpanel_profiles_incomplete":
      return "source";
    default:
      return "unexpected";
  }
}

/** Status codes and class names only: an error message can carry vendor text. */
function failureOfError(step: ImportStep, err: unknown): ImportFailure {
  if (err instanceof ApiError) {
    if (err.status === 0) return { step, cause: "network" };
    return {
      step,
      cause: err.status === 401 || err.status === 403 ? "cloudflare_auth" : "cloudflare_api",
      http_status: err.status,
    };
  }
  if (err instanceof NetworkRetryError || isDroppedResponse(err)) return { step, cause: "network" };
  // A usage error that wraps a Cloudflare error keeps the Cloudflare cause; the exit code stays 2.
  if (err instanceof UsageError) {
    return err.cause instanceof ApiError
      ? failureOfError(step, err.cause)
      : { step, cause: "usage" };
  }
  return { step, cause: "unexpected" };
}

/** `fetch()` failing, or a response body that stops while it is read (undici: "terminated"). */
function isDroppedResponse(err: unknown): boolean {
  return (
    err instanceof TypeError && (err.message === "terminated" || err.message === "fetch failed")
  );
}

/**
 * A Cloudflare error as Hapsu describes it: the request, the status and Cloudflare's numeric codes.
 * Never the response's message text, which can echo identifiers (#295).
 */
export function describeApiError(err: ApiError): string {
  const what = err.operation ?? "Cloudflare API";
  if (err.status === 0) return `${what}: network error`;
  const codes = err.codes.length > 0 ? ` (code ${err.codes.join(", ")})` : "";
  return `${what}: HTTP ${err.status}${codes}`;
}

function describeError(err: unknown): string {
  if (err instanceof ApiError) return describeApiError(err);
  return err instanceof Error ? err.message : String(err);
}

/** A Cloudflare 401/403 for a blocker: the description and the status of the failure report. */
function apiBlocker(err: ApiError): {
  readonly detail: string;
  readonly failure: Partial<ImportFailure>;
} {
  return { detail: describeApiError(err), failure: { http_status: err.status } };
}

/**
 * What a Mixpanel `stage` timeout tells the user: the same text as `mixpanelStageTimeoutHint` in
 * `apps/jobs/src/import-workflow.ts`, built here from the run's batch size (a test keeps them equal).
 */
export function mixpanelStageTimeoutHint(batchDays: number): string {
  if (batchDays <= 1) {
    return "The batch is already one day (--batch-days 1), so a smaller --batch-days cannot help.";
  }
  const smaller = Math.max(1, Math.floor(batchDays / 2));
  return `Rerun with --batch-days ${smaller} (this run used ${batchDays}).`;
}

/** Hapsu's description of a Workflow that did not complete: codes and step names only (#295). */
function describeWorkflowEnd(
  status: string,
  error: unknown,
  errorCode: string | undefined,
  last: LastWorkflowStep | null,
): string {
  const hasError = error !== undefined && error !== null && error !== "";
  const what = errorCode
    ? `status "${status}", error code ${errorCode}`
    : hasError
      ? `status "${status}" with an error of no known code`
      : `status "${status}" without an error`;
  return `${what}; ${describeLastStep(last)}`;
}

/** Steps that run after a failure to clean up: they never stand for the failure (#300). */
const CLEANUP_STEP_NAMES: ReadonlySet<string> = new Set(["stop container", "cleanup-run"]);

function isCleanupEntry(s: WorkflowStepInfo): boolean {
  if (s.type === "rollback") return true;
  return CLEANUP_STEP_NAMES.has(stripWorkflowStepCounter(s.name?.trim() ?? ""));
}

/**
 * The step to name for an instance: for an errored or failed instance, the last step that failed,
 * passing over rollback entries and the cleanup steps that run after it (#300); otherwise, and
 * when no step failed, the last entry (#295).
 */
export function lastWorkflowStep(
  steps: readonly WorkflowStepInfo[] | undefined,
  status?: string,
): LastWorkflowStep | null {
  const all = steps ?? [];
  let chosen = all[all.length - 1];
  if (!chosen) return null;
  if (status === "errored" || status === "failed") {
    const failed = all.filter((s) => s.success === false);
    const work = failed.filter((s) => !isCleanupEntry(s));
    chosen = work.at(-1) ?? failed.at(-1) ?? chosen;
  }
  const result: LastWorkflowStep = {
    name: chosen.name?.trim() || "(unnamed)",
    status:
      chosen.success === true ? "succeeded" : chosen.success === false ? "failed" : "unfinished",
  };
  if (result.status !== "failed") return result;
  const category = stepErrorCategory(chosen);
  return category ? { ...result, error_category: category } : result;
}

/**
 * The category of a failed step's last attempt error, from a fixed list: a `[code]` Hapsu writes,
 * or one of the Workflows platform errors seen in #244. Never the error text itself, which can
 * carry vendor responses (#295).
 */
export function stepErrorCategory(s: WorkflowStepInfo): string | undefined {
  const error = s.attempts?.at(-1)?.error;
  if (!error) return undefined;
  const code = extractWorkflowErrorCode(error);
  if (code) return code;
  const name = typeof error.name === "string" ? error.name : "";
  const message = typeof error.message === "string" ? error.message : "";
  if (/internal workflows? error/i.test(message)) return "platform_internal";
  if (/^network connection lost\.?$/i.test(message.trim())) return "network_lost";
  if (/timeout/i.test(name) || /\btimed out\b/i.test(message)) return "timeout";
  return "other";
}

function describeLastStep(last: LastWorkflowStep | null): string {
  if (!last) return "no step ran";
  const category = last.error_category ? ` (${last.error_category})` : "";
  return `last step "${last.name}" ${last.status}${category}`;
}

/** `[import] failed at step secret_put: cloudflare_api, HTTP 500` */
export function formatImportFailureLine(f: ImportFailure): string {
  const parts: string[] = [f.cause];
  if (f.http_status !== undefined) parts.push(`HTTP ${f.http_status}`);
  if (f.workflow_status !== undefined) parts.push(`status ${f.workflow_status}`);
  if (f.error_code !== undefined) parts.push(`error code ${f.error_code}`);
  if (f.last_step !== undefined) parts.push(describeLastStep(f.last_step));
  return `failed at step ${f.step}: ${parts.join(", ")}`;
}

function emitBlockerFailure(options: {
  readonly io: Io;
  readonly ui: WizardUi | null;
  readonly json: boolean;
  readonly blocker: Blocker;
  readonly instanceName?: string;
  readonly extraJson?: Record<string, unknown>;
  readonly exitCode?: number;
}): number {
  const { io, ui, json, blocker, instanceName, extraJson } = options;
  const remediation = toRemediationJson(blocker, instanceName);
  if (json) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: false,
          error: blocker.title,
          detail: blocker.detail ?? blocker.explanation,
          remediation,
          ...(extraJson ?? {}),
        },
        null,
        2,
      )}\n`,
    );
  } else if (ui) {
    renderBlockerNote(ui, blocker);
  } else {
    io.stderr(`error: ${blocker.title}\n`);
    if (blocker.detail && blocker.detail !== blocker.explanation) {
      io.stderr(`  ${blocker.detail}\n`);
    } else {
      io.stderr(`  ${blocker.explanation}\n`);
    }
    io.stderr(`  fix: ${remediation.fix}\n`);
    if (remediation.url) io.stderr(`  url: ${remediation.url}\n`);
  }
  return options.exitCode ?? EXIT_FAILED;
}

function parseNow(raw: string | undefined, fallback: () => Date): Date {
  if (!raw) return fallback();
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) {
    throw new UsageError(`invalid --now "${raw}": expected an ISO 8601 UTC timestamp`);
  }
  return dt;
}

function parsePositiveInt(raw: string | undefined, defaultVal: number, flag: string): number {
  if (raw === undefined) return defaultVal;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new UsageError(`invalid ${flag} "${raw}": expected a positive integer`);
  }
  return n;
}

async function listBusyJobsWorkflows(
  api: CloudflareApi,
  names: InstanceNames,
  signal?: AbortSignal,
): Promise<{ readonly workflow: string; readonly instance: WorkflowInstanceSummary }[]> {
  const results = await Promise.all(
    names.workflows.map(async (wf) => {
      try {
        const instances = await api.listWorkflowInstances(wf, signal ? { signal } : {});
        return instances
          .filter((inst) => isWorkflowNonTerminal(inst.status))
          .map((instance) => ({ workflow: wf, instance }));
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return [];
        throw err;
      }
    }),
  );
  return results.flat();
}

async function resolveIngestBaseUrl(
  api: CloudflareApi,
  names: InstanceNames,
): Promise<string | null> {
  try {
    const [domains, subdomain, workersDev] = await Promise.all([
      api.listWorkerDomains().catch(() => []),
      api.workersSubdomain().catch(() => null),
      api.workerSubdomainEnabled(names.worker.ingest).catch(() => null),
    ]);
    const custom = domains.find((d) => d.service === names.worker.ingest);
    if (custom) return `https://${custom.hostname}`;
    if (workersDev === false) return null;
    if (subdomain) return `https://${names.worker.ingest}.${subdomain}.workers.dev`;
    return null;
  } catch {
    return null;
  }
}

async function savedSourceFromR2(
  source: AnySource,
  accountId: string,
  names: InstanceNames,
  io: Io,
  deps: ImportCommandDeps,
): Promise<SavedSource<unknown> | null> {
  try {
    let store: ObjectStore | null = null;
    if (deps.createStore) {
      store = await deps.createStore({
        accountId,
        bucket: names.bucket,
        prefix: DEFAULT_IMPORT_PREFIX,
        env: io.env,
        fetch: io.fetch,
      });
    } else {
      const keyId = io.env.HAPSU_R2_ACCESS_KEY_ID?.trim();
      const secret = io.env.HAPSU_R2_SECRET_ACCESS_KEY?.trim();
      const dataToken = io.env.HAPSU_DATA_TOKEN?.trim();
      let credentials: { accessKeyId: string; secretAccessKey: string } | null = null;
      if (keyId && secret) {
        credentials = { accessKeyId: keyId, secretAccessKey: secret };
      } else if (dataToken) {
        credentials = await r2CredentialsFromToken(dataToken, accountId, io.fetch, {
          sleep: io.sleep,
        });
      }
      if (credentials) {
        store = new R2Store({
          accountId,
          bucket: names.bucket,
          prefix: DEFAULT_IMPORT_PREFIX,
          credentials,
          fetch: io.fetch,
          retry: { sleep: io.sleep, maxAttempts: 2, maxElapsedMs: 10_000 },
        });
      }
    }
    return store ? await source.savedFromStore(store) : null;
  } catch {
    return null;
  }
}

function buildEquivalentCommand(opts: {
  readonly source: AnySource;
  readonly origin: unknown;
  readonly mode: "import" | "verify";
  readonly instance: string;
  readonly projectId: string;
  readonly fromDay?: string;
  readonly toDay?: string;
  readonly batchDays: number;
  readonly retentionDays?: number;
  readonly noWatermark: boolean;
  readonly explicitPrivacyOverrides: {
    readonly collectIp: boolean;
    readonly noUserAgent: boolean;
    readonly stripQueryString: boolean;
  };
}): string {
  const { source, origin } = opts;
  const originFlags = source.commandFlags(origin);
  const quote = (args: readonly string[]) =>
    args.map((arg) => (arg.startsWith("--") ? arg : shellQuote(arg)));
  const parts = [`npx @hapsu/cli import ${source.id}`, `--name ${shellQuote(opts.instance)}`];
  if (opts.mode === "verify") parts.push("--verify");
  parts.push(...quote(originFlags.project));
  parts.push(`--project ${shellQuote(opts.projectId)}`);
  if (opts.fromDay) parts.push(`--from ${shellQuote(opts.fromDay)}`);
  if (opts.toDay) parts.push(`--to ${shellQuote(opts.toDay)}`);
  if (opts.mode === "import" && opts.batchDays !== DEFAULT_BATCH_DAYS) {
    parts.push(`--batch-days ${opts.batchDays}`);
  }
  if (opts.mode === "import") parts.push(...quote(originFlags.options));
  if (opts.retentionDays !== undefined) parts.push(`--retention-days ${opts.retentionDays}`);
  if (opts.noWatermark) parts.push("--no-watermark");
  if (opts.explicitPrivacyOverrides.collectIp) parts.push("--collect-ip");
  if (opts.explicitPrivacyOverrides.noUserAgent) parts.push("--no-user-agent");
  if (opts.explicitPrivacyOverrides.stripQueryString) parts.push("--strip-query-string");
  parts.push("--yes");
  return parts.join(" ");
}

function blockerCodeForWorkflowError(errorCode: string | undefined): BlockerCode | null {
  switch (errorCode) {
    case "posthog_auth":
      return "posthog_auth_failed";
    case "posthog_host_unreachable":
      return "posthog_host_unreachable";
    case "mixpanel_auth":
      return "mixpanel_auth_failed";
    case "mixpanel_host_unreachable":
      return "mixpanel_check_failed";
    case "timezone_mismatch":
      return "mixpanel_timezone_mismatch";
    case "profiles_incomplete":
      return "mixpanel_profiles_incomplete";
    case "run_locked":
      return "import_already_running";
    case "verify_baseline_missing":
      return "verify_baseline_missing";
    default:
      return null;
  }
}

async function runImport(
  source: AnySource,
  parsed: ParsedImportArgs,
  rawIo: Io,
  deps: ImportCommandDeps,
): Promise<number> {
  const { flags } = parsed;
  const mode = resolveMode(parsed);

  // Validate mutually exclusive & numeric flags before any network call.
  if (flags.wait && flags.detach) {
    throw new UsageError("use either --wait or --detach, not both");
  }
  if (mode === "attach" && flags.detach) {
    throw new UsageError("--attach cannot be combined with --detach");
  }
  if (flags["dry-run"] && (mode === "attach" || mode === "cancel" || mode === "cleanup-secret")) {
    throw new UsageError(`--dry-run cannot be combined with --${mode}`);
  }
  if (
    flags[source.updateFlag] &&
    (mode === "attach" || mode === "cancel" || mode === "cleanup-secret")
  ) {
    throw new UsageError(`--${source.updateFlag} cannot be combined with --${mode}`);
  }

  const now = parseNow(flags.now, rawIo.now);
  if (flags.now && now.getTime() > rawIo.now().getTime() + MAX_FUTURE_NOW_SKEW_MS) {
    throw new UsageError(
      `--now (${flags.now}) is in the future; reference clock cannot be ahead of current UTC time`,
    );
  }
  const retentionDays = parsePositiveInt(
    flags["retention-days"],
    DEFAULT_RETENTION_DAYS,
    "--retention-days",
  );
  const retentionDaysExplicit = flags["retention-days"] !== undefined;
  const batchDays = parsePositiveInt(flags["batch-days"], DEFAULT_BATCH_DAYS, "--batch-days");
  if (batchDays > 30) {
    throw new UsageError("--batch-days must be between 1 and 30");
  }
  source.checkFlags(flags, mode);
  const workflowTimeoutMin = parseNonNegativeInt(
    flags["workflow-timeout-minutes"],
    Math.round(DEFAULT_WORKFLOW_TIMEOUT_MS / 60_000),
    "--workflow-timeout-minutes",
  );
  const workflowTimeoutMs = workflowTimeoutMin * 60_000;
  const explicitFrom = flags.from ? parseUtcDay(flags.from, "--from") : undefined;
  const explicitTo = flags.to ? parseUtcDay(flags.to, "--to") : undefined;
  const explicitRunId = flags["run-id"]
    ? validateImportRunId(flags["run-id"], "--run-id")
    : undefined;
  const window = allowedDayWindow(now, retentionDays);
  if (explicitFrom && explicitTo) {
    validateRequestedRange(explicitFrom, explicitTo, window);
  } else if (explicitFrom) {
    validateRequestedRange(explicitFrom, window.latestClosedDay, window);
  } else if (explicitTo) {
    validateRequestedRange(window.earliestDay, explicitTo, window);
  }

  // Mutable value-keyed Redactor scrubbing all stdout/stderr/UI output for every secret + account ID.
  const redactor = new Redactor();
  for (const { environmentSecrets } of Object.values(SOURCES)) {
    for (const [label, value] of environmentSecrets(rawIo.env)) redactor.add(label, value);
  }
  for (const name of [
    ...TOKEN_ENV,
    "HAPSU_DATA_TOKEN",
    "HAPSU_R2_SECRET_ACCESS_KEY",
    "BASIN_SQL_TOKEN",
    "HAPSU_SQL_TOKEN",
  ]) {
    redactor.add(name, rawIo.env[name]);
  }
  const io = createScrubbedIo(rawIo, redactor);
  const json = flags.json === true;
  const yes = flags.yes === true;
  const dryRun = flags["dry-run"] === true;
  const nonInteractive = isNonInteractiveInit(io, { yes, json });
  const guided = !nonInteractive;
  const ui = deps.ui ?? (guided ? createClackUi(io, { scrub: (t) => redactor.scrub(t) }) : null);
  const openBrowser = deps.openBrowser ?? openUrlInBrowser;
  const retry = { sleep: io.sleep };
  const makeApi = (token: string, accountId: string) =>
    deps.createCloudflareApi
      ? deps.createCloudflareApi(token, accountId, io)
      : new CloudflareApi(token, accountId, io.fetch, retry);
  let lastProgressLine: string | null = null;
  const emitProgress = (msg: string) => {
    if (ui || json || msg === lastProgressLine) return;
    lastProgressLine = msg;
    io.stderr(`[import] ${msg}\n`);
  };

  let accountId: string;
  let accountName: string | undefined;
  let cfTokenScope: "account" | "user" = "account";
  /** Set once the instance is known to exist. */
  let confirmedInstance: string | undefined;
  type BlockerDetail = {
    readonly detail?: string;
    readonly fixOverride?: string;
    /** Source of the run the blocker is about, when that is not the source of this command. */
    readonly runSource?: ImportSource;
  };
  const describeBlocker = (code: BlockerCode, about: BlockerDetail = {}): Blocker =>
    buildPreflightBlocker(code, {
      accountId,
      ...(accountName ? { accountName } : {}),
      tokenScope: cfTokenScope,
      ...(confirmedInstance ? { instanceName: confirmedInstance } : {}),
      ...(about.detail !== undefined ? { detail: about.detail } : {}),
      ...(about.fixOverride ? { fixOverride: about.fixOverride } : {}),
      importSource: about.runSource ?? source.id,
    });
  /** The step the run is at (#295). Every failure names it, with a cause category. */
  let step: ImportStep = "probe";
  /** One stderr line per step without a terminal, also with `--json` (#295). */
  const reportStep = (msg: string) => {
    if (!ui) io.stderr(`[import] ${msg}\n`);
  };
  const noteFailure = (failure: ImportFailure) => {
    const line = formatImportFailureLine(failure);
    if (ui) ui.info(`${line.charAt(0).toUpperCase()}${line.slice(1)}`);
    else io.stderr(`[import] ${line}\n`);
  };
  const fail = (
    code: BlockerCode,
    about: BlockerDetail & {
      readonly extraJson?: Record<string, unknown>;
      readonly failure?: Partial<ImportFailure>;
    } = {},
  ): number => {
    const failure: ImportFailure = { step, cause: causeOfBlocker(code), ...about.failure };
    const exitCode = emitBlockerFailure({
      io,
      ui,
      json,
      blocker: describeBlocker(code, about),
      ...(confirmedInstance ? { instanceName: confirmedInstance } : {}),
      extraJson: { ...about.extraJson, ...failure },
    });
    noteFailure(failure);
    return exitCode;
  };
  /** A failure JSON or text that is not a blocker. */
  const failWith = (
    failure: ImportFailure,
    jsonPayload: Record<string, unknown>,
    text: () => void,
  ): number => {
    if (json) io.stdout(`${JSON.stringify({ ...jsonPayload, ...failure }, null, 2)}\n`);
    else text();
    noteFailure(failure);
    return EXIT_FAILED;
  };

  if (ui) ui.intro(`hapsu import ${source.id}`);

  try {
    // =========================================================================================
    // Phase A: Auth, Account & Instance Discovery + Active-Run Inspection
    // =========================================================================================
    const accountFlag = flags["account-id"]?.trim();
    let cfToken: string;

    // Check stored deploy credentials when env token is unset (B2: import reads stored deploy
    // tokens, but NEVER saves a narrow import-only token under cf-deploy:<accountId>).
    let storedImportAuth:
      | {
          readonly token: string;
          readonly accountId: string;
          readonly accountName?: string;
          readonly scope: "account" | "user";
          readonly backendLabel: string;
        }
      | undefined;

    if (
      !envValue(io.env, TOKEN_ENV) &&
      !isStoredAuthDisabled(io.env) &&
      !isStoredAuthBlockedByCi(io.env)
    ) {
      const authManager = createStoredAuthManager(io);
      const loadedCfg = authManager.loadConfig();
      const storedAccounts = loadedCfg.config.accounts;
      const storedIds = Object.keys(storedAccounts);
      const explicitAcct =
        accountFlag || io.env.CLOUDFLARE_ACCOUNT_ID?.trim() || io.env.CF_ACCOUNT_ID?.trim();
      const targetAcct =
        explicitAcct ??
        (loadedCfg.config.defaultAccountId && storedAccounts[loadedCfg.config.defaultAccountId]
          ? loadedCfg.config.defaultAccountId
          : storedIds.length === 1
            ? storedIds[0]
            : undefined);
      if (targetAcct && storedAccounts[targetAcct]) {
        const loaded = await authManager.loadToken(targetAcct).catch(() => null);
        if (loaded) {
          const acctMeta = storedAccounts[targetAcct];
          storedImportAuth = {
            token: loaded.token,
            accountId: targetAcct,
            ...(acctMeta?.name ? { accountName: acctMeta.name } : {}),
            scope: acctMeta?.tokenScope ?? "account",
            backendLabel: loaded.backendLabel,
          };
        }
      }
    }

    if (storedImportAuth) {
      cfToken = storedImportAuth.token;
      accountId = storedImportAuth.accountId;
      accountName = storedImportAuth.accountName;
      cfTokenScope = storedImportAuth.scope;
      redactor.add("cf-token", cfToken);
      redactor.add("account", accountId);
      io.redactor?.add("cf-token", cfToken);
      io.redactor?.add("account", accountId);
      const acctLabel = accountName
        ? `${accountName} (${formatShortAccountId(accountId)})`
        : formatShortAccountId(accountId);
      if (ui) ui.info(`Auth: ${storedImportAuth.backendLabel} · ${acctLabel}`);
      else io.stderr(`Auth: ${storedImportAuth.backendLabel} · ${acctLabel}\n`);
    } else if (ui) {
      const resolved = await resolveDeployTokenAndAccount({
        env: io.env,
        ...(accountFlag ? { accountIdFlag: accountFlag } : {}),
        io,
        ui,
        redactor,
        openBrowser,
        fetch: io.fetch,
        retry,
        purpose: "import",
      });
      cfToken = resolved.deploy;
      accountId = resolved.accountId;
      accountName = resolved.accountName;
      cfTokenScope = resolved.deployScope;
      redactor.add("cf-token", cfToken);
      redactor.add("account", accountId);
      io.redactor?.add("cf-token", cfToken);
      io.redactor?.add("account", accountId);

      // Env tokens bypass paste-time probing in resolveDeployTokenAndAccount — verify read access now.
      if (resolved.deployTokenFromEnv) {
        const detailed = await checkImportTokenDetailed(cfToken, accountId, io.fetch, retry);
        if (detailed.scope) cfTokenScope = detailed.scope;
        const failedAuth = detailed.checks.filter((c) => !c.ok);
        if (failedAuth.length > 0 && detailed.status !== "unreachable") {
          return fail("cf_token_missing_workers_edit", {
            detail: failedAuth.map((c) => `${c.name}: ${c.detail ?? "failed"}`).join("; "),
          });
        }
      }
    } else {
      const envToken = envValue(io.env, TOKEN_ENV);
      if (!envToken) {
        throw missingError([
          `Cloudflare API token: ${TOKEN_ENV.join(" / ")} (or run \`hapsu auth login\` locally)`,
        ]);
      }
      cfToken = envToken;
      redactor.add("cf-token", cfToken);
      io.redactor?.add("cf-token", cfToken);
      accountId = await resolveAccount(accountFlag, io.env, cfToken, io.fetch, retry);
      redactor.add("account", accountId);
      io.redactor?.add("account", accountId);
    }

    let api = makeApi(cfToken, accountId);

    // Discover `hapsu-*-jobs` instances in the account.
    let workers: string[];
    try {
      workers = ui
        ? await withSpinner(ui, "Discovering Hapsu instances...", () => api.listWorkers(), {
            onSuccess: () => "Connected to Cloudflare account",
            onError: () => "Could not list Cloudflare Workers",
          })
        : await api.listWorkers();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        return fail("cf_token_missing_workers_edit", apiBlocker(err));
      }
      throw err;
    }

    const explicitInstanceRaw =
      (flags.name ?? flags.instance)?.trim() || io.env.HAPSU_INSTANCE?.trim();
    let instanceName: string;

    if (explicitInstanceRaw) {
      instanceName = checkInstanceName(explicitInstanceRaw);
      const expectedJobs = instanceNames(instanceName).worker.jobs;
      if (!workers.includes(expectedJobs)) {
        throw new UsageError(
          `instance "${instanceName}" was not found in this Cloudflare account (missing Worker "${expectedJobs}")`,
        );
      }
      const jobsBindingsResult = await api
        .workerSettingsBindings(expectedJobs)
        .then((bindings) => ({ ok: true as const, bindings }))
        .catch(() => ({ ok: false as const, bindings: null }));
      const markerProblem = workerMarkerProblem(
        expectedJobs,
        {
          marker: extractWorkerMarker(jobsBindingsResult.bindings),
          markerReadable: jobsBindingsResult.ok,
        },
        instanceName,
      );
      if (markerProblem) {
        throw new Error(
          `refusing to run import on ${instanceName}: ${markerProblem}. Resources without a matching ${WORKER_MARKER_VAR} marker are never modified.`,
        );
      }
    } else {
      const discoveredInstances = await discoverHapsuInstances(api, workers);
      if (discoveredInstances.length === 1) {
        instanceName = discoveredInstances[0] as string;
        if (ui) ui.info(`Using Hapsu instance ${instanceName}`);
        else emitProgress(`using instance ${instanceName}`);
      } else if (discoveredInstances.length === 0) {
        throw new UsageError(
          "no Hapsu instances found in this Cloudflare account — run `npx @hapsu/cli init` first",
        );
      } else if (ui) {
        // Same rule as the other pickers: the instance last set up on this machine comes first.
        const saved = isStoredAuthDisabled(io.env)
          ? undefined
          : createStoredAuthManager(io).loadConfig().config.accounts[accountId];
        const preselect = discoveredInstances.find((inst) => inst === saved?.defaultInstance);
        instanceName = await selectInstance(
          ui,
          "Select Hapsu instance",
          [...discoveredInstances]
            .sort((a, b) => Number(b === preselect) - Number(a === preselect))
            .map((inst) => ({ value: inst, label: inst })),
          preselect,
        );
      } else {
        const msg = `multiple Hapsu instances found (${discoveredInstances.join(", ")}); specify one with --name <instance>`;
        if (json) {
          const failure: ImportFailure = { step, cause: "usage" };
          io.stdout(
            `${JSON.stringify(
              {
                ok: false,
                error: msg,
                instances: discoveredInstances,
                remediation: {
                  code: "ambiguous_instance",
                  title: "Multiple Hapsu instances found",
                  fix: `Re-run with --name <instance> (available: ${discoveredInstances.join(", ")})`,
                },
                ...failure,
              },
              null,
              2,
            )}\n`,
          );
          noteFailure(failure);
          return EXIT_USAGE;
        }
        throw new UsageError(msg);
      }
    }

    confirmedInstance = instanceName;
    const names = instanceNames(instanceName);

    // Fetch existing ImportWorkflow instances for active-run, --attach, --cancel, and profile recovery.
    let workflowInstances: WorkflowInstanceSummary[] = [];
    let importWorkflowMissing = false;
    try {
      workflowInstances = await api.listWorkflowInstances(names.importWorkflow);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        importWorkflowMissing = true;
      } else if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        return fail("cf_token_missing_workers_edit", apiBlocker(err));
      } else {
        throw err;
      }
    }

    const activeImports = workflowInstances.filter((w) => isWorkflowNonTerminal(w.status));

    /** Runs of both sources share one Workflow, so what is said about a run comes from the run. */
    const sourceOfRun = async (
      wfInstanceId: string,
      onInfo?: (info: WorkflowInstanceInfo) => void,
    ): Promise<AnySource> => {
      const named = sourceFromRunId(wfInstanceId);
      if (named) return named;
      const info = await api
        .getWorkflowInstance(names.importWorkflow, wfInstanceId)
        .catch(() => null);
      if (info) onInfo?.(info);
      return info ? SOURCES[importSourceOfRun(info)] : source;
    };

    // --- Helper: Tail any ImportWorkflow instance (Phase D + Phase E) ---
    const tailAndFinish = async (
      wfInstanceId: string,
      opts: {
        readonly source: AnySource;
        readonly reattached: boolean;
        readonly expectedAction?: "import" | "verify";
        readonly runId?: string;
        /** Params of a run this command started. */
        readonly params?: Readonly<Record<string, unknown>>;
        /** State of the run when already read, shown before the next poll. */
        readonly firstInfo?: WorkflowInstanceInfo;
      },
    ): Promise<number> => {
      const attachCmd = `npx @hapsu/cli import ${opts.source.id} --name ${instanceName} --attach ${wfInstanceId}`;
      const statusCmd = `npx @hapsu/cli status --name ${instanceName}`;
      const shouldDetachNow = flags.detach === true || (!ui && flags.wait !== true);
      step = "workflow";

      if (!opts.reattached) {
        if (ui) {
          ui.info(
            `Started remote ${opts.expectedAction ?? "import"} (${opts.runId ? `run_id: ${opts.runId} · ` : ""}instance_id: ${wfInstanceId})`,
          );
          ui.info(
            `Safe to detach or close your terminal — check anytime with \`${statusCmd}\` or \`${attachCmd}\``,
          );
        } else {
          emitProgress(
            `started ${names.importWorkflow}/${wfInstanceId} (status: ${statusCmd}; re-attach: ${attachCmd})`,
          );
        }
      } else if (ui) {
        ui.info(`Attached to ${names.importWorkflow}/${wfInstanceId}`);
      } else {
        emitProgress(`attached to ${names.importWorkflow}/${wfInstanceId}`);
      }

      if (shouldDetachNow && !opts.reattached) {
        const detachedReport = {
          ok: true,
          status: "detached",
          action: opts.expectedAction ?? "import",
          instance: instanceName,
          ...(opts.runId ? { run_id: opts.runId } : {}),
          workflow: names.importWorkflow,
          instance_id: wfInstanceId,
          status_command: statusCmd,
          attach_command: attachCmd,
        };
        emitOutput(
          io,
          json,
          detachedReport,
          () =>
            `Started remote ${opts.expectedAction ?? "import"} on Cloudflare (${wfInstanceId}).\n` +
            `  Quick status:   ${statusCmd}\n` +
            `  Watch live:     ${attachCmd}\n`,
        );
        return EXIT_OK;
      }

      let finalInfo: WorkflowInstanceInfo | null = null;

      if (ui) {
        const pollMs = deps.workflowPollIntervalMs ?? 5_000;
        const effectiveTimeout =
          workflowTimeoutMs > 0
            ? Math.min(workflowTimeoutMs, MAX_WAIT_TIMEOUT_MS)
            : MAX_WAIT_TIMEOUT_MS;

        let detachedBySignal = false;
        const onSignalDetach = () => {
          detachedBySignal = true;
          io.stderr(`\nDetached — import continues on Cloudflare.\n  Re-attach: ${attachCmd}\n`);
          if (deps.exitOnSignal) deps.exitOnSignal(EXIT_OK);
          else process.exit(EXIT_OK);
        };
        const uninstallSignals = deps.installSignalHandlers
          ? deps.installSignalHandlers(onSignalDetach)
          : (() => {
              process.once("SIGINT", onSignalDetach);
              process.once("SIGTERM", onSignalDetach);
              return () => {
                process.removeListener("SIGINT", onSignalDetach);
                process.removeListener("SIGTERM", onSignalDetach);
              };
            })();

        try {
          for (;;) {
            if (detachedBySignal) return EXIT_OK;
            const waited = await ui.waitForCondition({
              message: "Waiting for ImportWorkflow on Cloudflare...",
              hintLine: "Enter: refresh · d / Ctrl+C: detach (keeps running) · m: menu",
              allowDetach: true,
              cancelAsDetach: true,
              detachedMessage: "Detached — import continues on Cloudflare",
              intervalMs: pollMs,
              timeoutMs: effectiveTimeout,
              resolvedMessage: () => {
                const st = String(finalInfo?.status ?? "complete");
                return st === "complete"
                  ? "Remote ImportWorkflow completed"
                  : `Remote ImportWorkflow ended (${st})`;
              },
              probe: async (): Promise<WaitProbeResult> => {
                try {
                  const info =
                    (finalInfo === null ? opts.firstInfo : undefined) ??
                    (await api.getWorkflowInstance(names.importWorkflow, wfInstanceId));
                  finalInfo = info;
                  const status = String(info.status ?? "unknown");
                  if (TERMINAL_WORKFLOW_STATUSES.has(status)) {
                    return { ok: true, detail: status };
                  }
                  return { ok: false, detail: formatWorkflowProgress(info) };
                } catch (err) {
                  if (err instanceof ApiError && err.status === 429) {
                    return { ok: false, rateLimited: true };
                  }
                  throw err;
                }
              },
            });

            if (waited.kind === "resolved") break;
            if (waited.kind === "detached" || waited.kind === "cancelled") {
              ui.note(
                `Import continues running on Cloudflare.\nQuick status: ${statusCmd}\nWatch live:   ${attachCmd}`,
                "Detached",
              );
              return EXIT_OK;
            }
            if (waited.kind === "timeout") {
              ui.warn(`Wait window elapsed — import continues running on Cloudflare.`);
              ui.info(`Re-attach: ${attachCmd}`);
              return EXIT_OK;
            }
            // waited.kind === "menu"
            const choice = await ui.select<"refresh" | "detach" | "cancel">({
              message: "Import is running on Cloudflare — what would you like to do?",
              initialValue: "refresh",
              options: [
                { value: "refresh", label: "Refresh status now" },
                {
                  value: "detach",
                  label: "Detach (keep running on Cloudflare)",
                  hint: "exits 0; re-attach anytime",
                },
                {
                  value: "cancel",
                  label: "Cancel import on Cloudflare",
                  hint: "terminates Workflow and rolls back locks/staging",
                },
              ],
            });
            if (choice === "detach") {
              ui.note(
                `Import continues running on Cloudflare.\nQuick status: ${statusCmd}\nWatch live:   ${attachCmd}`,
                "Detached",
              );
              return EXIT_OK;
            }
            if (choice === "cancel") {
              const sure = await ui.confirm({
                message: `Cancel ${wfInstanceId} on Cloudflare? (Locks & staging will be cleaned up.)`,
                initialValue: false,
              });
              if (sure) {
                await terminateSafely(api, names.importWorkflow, wfInstanceId);
                ui.outro(`Cancelled ImportWorkflow ${wfInstanceId}.`);
                return EXIT_OK;
              }
            }
          }
        } finally {
          uninstallSignals();
        }
      } else {
        // Non-TTY `--wait` (or non-TTY `--attach`): timer-based polling via followImportWorkflow.
        try {
          const res = await followImportWorkflow(
            {
              api,
              workflowName: names.importWorkflow,
              instanceId: wfInstanceId,
              instanceName,
              source: opts.source.id,
              sleep: io.sleep,
              timeoutMs: workflowTimeoutMs,
              ...(deps.workflowPollIntervalMs !== undefined
                ? { pollIntervalMs: deps.workflowPollIntervalMs }
                : {}),
              onPoll: (info) => {
                emitProgress(formatWorkflowProgress(info));
              },
            },
            opts.reattached,
          );
          finalInfo = {
            id: res.instanceId,
            status: res.status,
            output: res.output,
            error: res.error,
            ...(res.params ? { params: res.params } : {}),
            steps: res.steps,
          };
        } catch (err) {
          if (err instanceof ImportWorkflowError) {
            if (err.timedOut) {
              const timeoutReport = {
                ok: true,
                status: "detached",
                timed_out: true,
                instance: instanceName,
                workflow: names.importWorkflow,
                instance_id: wfInstanceId,
                last_status: err.status,
                attach_command: attachCmd,
              };
              emitOutput(
                io,
                json,
                timeoutReport,
                () =>
                  `Wait window elapsed while ImportWorkflow ${wfInstanceId} is still ${err.status}.\n` +
                  `  Import continues running on Cloudflare — re-attach: ${attachCmd}\n`,
              );
              return EXIT_OK;
            }
            finalInfo = {
              id: wfInstanceId,
              status: err.status,
              // No message in place of a missing error: it would only repeat the status (#295).
              ...(err.detail !== undefined && err.detail !== null ? { error: err.detail } : {}),
              ...(err.steps ? { steps: err.steps } : {}),
              ...(err.params ? { params: err.params } : {}),
            };
          } else if (err instanceof ApiError) {
            const msg = `${describeApiError(err)} (import continues running on Cloudflare — re-attach with: ${attachCmd})`;
            return failWith(
              failureOfError(step, err),
              {
                ok: false,
                error: msg,
                instance: instanceName,
                instance_id: wfInstanceId,
                attach_command: attachCmd,
              },
              () => io.stderr(`error: ${msg}\n`),
            );
          } else {
            throw err;
          }
        }
      }

      if (!finalInfo) {
        finalInfo = await api.getWorkflowInstance(names.importWorkflow, wfInstanceId);
      }
      const runParams = opts.params ?? finalInfo.params ?? {};
      const runSource = finalInfo.params
        ? SOURCES[importSourceOfRun({ id: wfInstanceId, params: runParams })]
        : opts.source;

      const terminalStatus = String(finalInfo.status ?? "unknown");
      reportStep(`ImportWorkflow instance ${wfInstanceId} ended: ${terminalStatus}`);
      // Read as the poll reads them: no steps listed means no step ran.
      const lastStep = lastWorkflowStep(finalInfo.steps, terminalStatus);
      const workflowFailure = (
        errorCode?: string,
        cause: ImportFailureCause = "workflow",
      ): ImportFailure => ({
        step,
        cause,
        workflow_status: terminalStatus,
        ...(errorCode ? { error_code: errorCode } : {}),
        last_step: lastStep,
      });
      if (terminalStatus === "terminated") {
        const failure = workflowFailure();
        const payload = {
          ok: false,
          status: "terminated",
          instance: instanceName,
          workflow: names.importWorkflow,
          instance_id: wfInstanceId,
          ...failure,
        };
        emitOutput(io, json, payload, () => `ImportWorkflow ${wfInstanceId} was terminated.\n`);
        noteFailure(failure);
        return EXIT_FAILED;
      }

      if (terminalStatus !== "complete") {
        const errCode = extractWorkflowErrorCode(finalInfo.error);
        // Not the Workflow's error text: it can carry vendor responses (#295). A Mixpanel stage
        // timeout gets its advice back from the run's own batch size (spec 6.9, #278).
        const batchDays = runParams.batchDays;
        const timeoutHint =
          errCode === "step_timeout" &&
          runSource.id === "mixpanel" &&
          typeof batchDays === "number" &&
          Number.isSafeInteger(batchDays) &&
          batchDays > 0
            ? mixpanelStageTimeoutHint(batchDays)
            : undefined;
        const errText = `${describeWorkflowEnd(terminalStatus, finalInfo.error, errCode, lastStep)}${timeoutHint ? `. ${timeoutHint}` : ""}`;
        const mappedBlocker = blockerCodeForWorkflowError(errCode);
        if (mappedBlocker) {
          const { cause: _workflow, ...failure } = workflowFailure(errCode);
          // Hapsu's own "gave up after N waits" decides the advice (`blockers.ts`); nothing else
          // of the error text is shown.
          const waits = /\bgave up after \d+ waits\b/.exec(formatWorkflowError(finalInfo.error));
          return fail(mappedBlocker, {
            detail: waits ? `${errText}; ${waits[0]}` : errText,
            runSource: runSource.id,
            extraJson: {
              status: terminalStatus,
              instance: instanceName,
              instance_id: wfInstanceId,
            },
            failure,
          });
        }
        const failPayload = {
          ok: false,
          status: terminalStatus,
          instance: instanceName,
          workflow: names.importWorkflow,
          instance_id: wfInstanceId,
          error: errText,
        };
        return failWith(workflowFailure(errCode), failPayload, () => {
          if (ui) ui.error(`ImportWorkflow ${wfInstanceId} failed: ${errText}`);
          else io.stderr(`error: ImportWorkflow ${wfInstanceId} failed: ${errText}\n`);
        });
      }

      // Completed! Distinguish `verify` vs `import` output (consult both output & params).
      const outObj =
        finalInfo.output && typeof finalInfo.output === "object" && !Array.isArray(finalInfo.output)
          ? (finalInfo.output as Record<string, unknown>)
          : {};
      const outAction =
        outObj.action === "verify" ||
        runParams.action === "verify" ||
        opts.expectedAction === "verify"
          ? "verify"
          : "import";

      if (outAction === "verify") {
        const verifyObj =
          outObj.verify && typeof outObj.verify === "object"
            ? (outObj.verify as Record<string, unknown>)
            : outObj;
        const ok = outObj.ok === true || verifyObj.ok === true;
        const payload = {
          ok,
          status: ok ? "verified" : "verify_failed",
          action: "verify",
          instance: instanceName,
          workflow: names.importWorkflow,
          instance_id: wfInstanceId,
          run_id: typeof outObj.runId === "string" ? outObj.runId : opts.runId,
          verify: verifyObj,
          ...(runSource.verify.notes.length > 0 ? { notes: runSource.verify.notes } : {}),
          ...(ok ? {} : workflowFailure(undefined, "verify_mismatch")),
        };
        emitOutput(io, json, payload, () =>
          formatVerifyText(runSource, verifyObj, ok, names.bucket),
        );
        if (!ok) noteFailure(workflowFailure(undefined, "verify_mismatch"));
        if (ui) {
          if (ok) ui.outro("Verification PASSED.");
          else ui.error("Verification found count mismatches.");
        }
        return ok ? EXIT_OK : EXIT_FAILED;
      }

      // Import completion + Phase E Cutover Guidance.
      const summaryStatus = typeof outObj.status === "string" ? outObj.status : "loaded";
      const hasRevenueCat = outObj.hasRevenueCatEvents === true;
      const nextSteps = {
        source: runSource,
        params: runParams,
        instanceName,
        hasRevenueCat,
        projectId:
          typeof runParams.projectId === "string" ? runParams.projectId : DEFAULT_HAPSU_PROJECT_ID,
      };
      const ingestUrl = await resolveIngestBaseUrl(api, names);

      const report = {
        ok: true,
        status: summaryStatus,
        action: "import",
        instance: instanceName,
        ...(typeof outObj.runId === "string"
          ? { run_id: outObj.runId }
          : opts.runId
            ? { run_id: opts.runId }
            : {}),
        workflow: names.importWorkflow,
        instance_id: wfInstanceId,
        reattached: opts.reattached,
        output: outObj,
        ...(ingestUrl ? { ingest_url: ingestUrl } : {}),
      };

      emitOutput(io, json, report, () =>
        formatImportCompleteText({
          ...nextSteps,
          summaryStatus,
          outObj,
          ingestUrl,
          includeNextSteps: !ui,
        }),
      );

      if (ui) {
        if (summaryStatus === "empty") {
          ui.info(runSource.emptyNote);
        }
        ui.note(buildCutoverNextSteps({ ...nextSteps, ingestUrl }).join("\n"), "Next steps");
        ui.outro(`${runSource.label} import ${summaryStatus} (${wfInstanceId}).`);
      }
      return EXIT_OK;
    };

    // --- Mode: `--attach [id]` ---
    if (mode === "attach") {
      step = "workflow";
      if (importWorkflowMissing) {
        return fail("jobs_worker_outdated", {
          detail: `Workflow "${names.importWorkflow}" was not found`,
        });
      }
      const explicitTarget =
        parsed.attachTarget && parsed.attachTarget !== "latest" ? parsed.attachTarget : undefined;
      const targetId = explicitTarget ?? activeImports[0]?.id ?? workflowInstances[0]?.id;
      if (!targetId) {
        const msg = `no ImportWorkflow instances found for ${instanceName}`;
        if (json) {
          return failWith(
            { step, cause: "usage" },
            { ok: false, error: msg, instance: instanceName },
            () => {},
          );
        }
        throw new UsageError(msg);
      }
      let firstInfo: WorkflowInstanceInfo | undefined;
      const targetSource = await sourceOfRun(targetId, (info) => {
        firstInfo = info;
      });
      return await tailAndFinish(targetId, {
        source: targetSource,
        reattached: true,
        ...(firstInfo ? { firstInfo } : {}),
      });
    }

    // --- Mode: `--cancel [id]` ---
    if (mode === "cancel") {
      step = "workflow";
      if (importWorkflowMissing) {
        return fail("jobs_worker_outdated");
      }
      const explicitCancelTarget =
        parsed.cancelTarget && parsed.cancelTarget !== "latest" ? parsed.cancelTarget : undefined;
      const targetId = explicitCancelTarget ?? activeImports[0]?.id;
      if (!targetId) {
        const payload = { ok: true, status: "no_active_run", instance: instanceName };
        emitOutput(
          io,
          json,
          payload,
          () => `No active ${source.label} import running on ${instanceName}.\n`,
        );
        return EXIT_OK;
      }
      const targetSource = await sourceOfRun(targetId);
      if (!explicitCancelTarget && targetSource.id !== source.id) {
        throw new UsageError(
          `the active run ${targetId} on ${instanceName} is a ${targetSource.label} import; cancel it with \`npx @hapsu/cli import ${targetSource.id} --name ${instanceName} --cancel\``,
        );
      }
      if (ui && !yes) {
        const confirmed = await ui.confirm({
          message: `Cancel active ${targetSource.label} import (${targetId}) on ${instanceName}? Cloudflare will release locks and clean up staging.`,
          initialValue: true,
        });
        if (!confirmed) {
          ui.cancel("Cancel aborted.");
          return EXIT_FAILED;
        }
      }
      const cancelResult = await terminateSafely(api, names.importWorkflow, targetId);
      const payload = {
        ok: true,
        status: cancelResult.status,
        instance: instanceName,
        workflow: names.importWorkflow,
        instance_id: targetId,
        rollback: true,
      };
      emitOutput(io, json, payload, () =>
        cancelResult.alreadyFinished
          ? `ImportWorkflow ${targetId} was already ${cancelResult.status}.\n`
          : `Cancelled ImportWorkflow ${targetId} (rollback requested).\n`,
      );
      if (ui) ui.outro(`Cancelled ${targetId}.`);
      return EXIT_OK;
    }

    // --- Mode: `--cleanup-secret` ---
    if (mode === "cleanup-secret") {
      let secretNames: string[];
      try {
        secretNames = await api.workerSecretNames(names.worker.jobs);
      } catch (err) {
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          return fail("cf_token_missing_workers_edit", apiBlocker(err));
        }
        throw err;
      }
      if (!secretNames.includes(source.secretName)) {
        const payload = {
          ok: true,
          status: "already_absent",
          instance: instanceName,
          worker: names.worker.jobs,
          secret: source.secretName,
          reminder: source.cleanup.absentJson,
        };
        emitOutput(
          io,
          json,
          payload,
          () =>
            `${source.secretName} is already absent on ${names.worker.jobs}.\nReminder: ${source.cleanup.absent}\n`,
        );
        return EXIT_OK;
      }

      if (ui && !yes) {
        const confirmed = await ui.confirm({
          message: `Delete ${source.secretName} from ${names.worker.jobs}? (This deploys a new Worker version immediately.)`,
          initialValue: true,
        });
        if (!confirmed) {
          ui.cancel("Secret cleanup cancelled.");
          return EXIT_FAILED;
        }
      }

      step = "busy_check";
      const busyOk = await waitForJobsWorkflowsIdle({
        source,
        api,
        names,
        io,
        ui,
        json,
        accountId,
        ...(accountName ? { accountName } : {}),
        instanceName,
        now,
        ...(deps.workflowPollIntervalMs !== undefined
          ? { pollIntervalMs: deps.workflowPollIntervalMs }
          : {}),
        failure: { step, cause: "busy" },
      });
      if (!busyOk.ok) {
        if (!ui) noteFailure({ step, cause: "busy" });
        return busyOk.exitCode;
      }

      step = "secret_put";
      try {
        await api.deleteWorkerSecret(names.worker.jobs, source.secretName);
      } catch (err) {
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          return fail("cf_token_missing_workers_edit", apiBlocker(err));
        }
        throw err;
      }

      const payload = {
        ok: true,
        status: "deleted",
        instance: instanceName,
        worker: names.worker.jobs,
        secret: source.secretName,
        reminder: source.cleanup.deletedJson,
      };
      emitOutput(
        io,
        json,
        payload,
        () =>
          `Deleted ${source.secretName} from ${names.worker.jobs}.\nImportant: ${source.cleanup.deleted}\n`,
      );
      if (ui) {
        ui.outro(`Deleted ${source.secretName} from ${names.worker.jobs}. ${source.cleanup.outro}`);
      }
      return EXIT_OK;
    }

    // --- Active-run check for starting a new `import` or `--verify` ---
    if (!dryRun && activeImports.length > 0) {
      const running = activeImports[0] as WorkflowInstanceSummary;
      const runningSource = await sourceOfRun(running.id);
      if (ui) {
        const action = await ui.select<"attach" | "cancel" | "exit">({
          message: `An import is already ${running.status} on ${instanceName} (${running.id})`,
          initialValue: "attach",
          options: [
            { value: "attach", label: "Attach & watch progress (Recommended)" },
            {
              value: "cancel",
              label: "Cancel active run and start a new one",
              hint: "terminates active Workflow with rollback",
            },
            { value: "exit", label: "Exit without changes" },
          ],
        });
        if (action === "attach") {
          return await tailAndFinish(running.id, { source: runningSource, reattached: true });
        }
        if (action === "exit") {
          ui.outro(`Leaving ${running.id} running on Cloudflare.`);
          return EXIT_OK;
        }
        await terminateSafely(api, names.importWorkflow, running.id);
        await waitForInstanceTerminal(
          api,
          names.importWorkflow,
          running.id,
          io.sleep,
          ui,
          deps.workflowPollIntervalMs,
        );
        ui.info(`Cancelled active run ${running.id}.`);
      } else {
        return fail("import_already_running", {
          detail: `Active ImportWorkflow ${running.id} is currently "${running.status}".`,
          runSource: runningSource.id,
          extraJson: { active_instance_id: running.id, active_status: running.status },
        });
      }
    }

    // Read-only version-skew check upfront (surfaces in `--dry-run` and BEFORE asking for source credentials).
    if (importWorkflowMissing) {
      return fail("jobs_worker_outdated", {
        detail: `Workflow "${names.importWorkflow}" is missing on ${names.worker.jobs}.`,
      });
    }
    const jobSettings = await api.workerSettings(names.worker.jobs);
    if (
      jobSettings.limits?.subrequests === undefined ||
      jobSettings.limits.subrequests < MIN_REMOTE_IMPORT_SUBREQUESTS
    ) {
      return fail("jobs_worker_outdated", {
        detail: `${names.worker.jobs} does not report remote-import limits.subrequests >= ${MIN_REMOTE_IMPORT_SUBREQUESTS}.`,
      });
    }

    const unsupported = source.unsupported(jobSettings.bindings, flags, mode);
    if (unsupported) {
      return fail("jobs_worker_outdated", { detail: `${names.worker.jobs}: ${unsupported}.` });
    }

    // Inspect recent Workflow instances for (a) Last-run banner and (b) saved profile recovery.
    let savedProfile: SavedSource<unknown> | null = null;
    let lastRunInfo: WorkflowInstanceInfo | null = null;
    if (workflowInstances.length > 0) {
      for (const summary of workflowInstances.slice(0, MAX_RECENT_WORKFLOWS_FOR_PROFILE)) {
        const info = await api
          .getWorkflowInstance(names.importWorkflow, summary.id)
          .catch(() => null);
        if (!info) continue;
        if (!lastRunInfo) lastRunInfo = info;
        if (!savedProfile) {
          savedProfile = source.savedFromWorkflow(info);
        }
        if (lastRunInfo && savedProfile) break;
      }
    }
    if (!savedProfile) {
      savedProfile = await savedSourceFromR2(source, accountId, names, io, deps);
    }

    if (ui && lastRunInfo && workflowInstances[0]) {
      const lastSummary = workflowInstances[0];
      const errCode = extractWorkflowErrorCode(lastRunInfo.error);
      const failedStep = lastRunInfo.steps?.find((s) => s.success === false)?.name;
      const wm = (lastRunInfo.output as { watermark?: { last_completed_day?: string } } | undefined)
        ?.watermark?.last_completed_day;
      const details = [
        lastSummary.status,
        ...(failedStep ? [`step: ${failedStep}`] : []),
        ...(errCode ? [`error: ${errCode}`] : []),
        ...(wm ? [`watermark: ${wm}`] : []),
      ].join(" · ");
      ui.info(`Last run: ${lastSummary.id} (${details})`);
    }

    // Read `<instance>-ingest` PRIVACY_* bindings for `import` mode (`--verify` does not use privacy).
    const explicitPrivacyOverrides = {
      collectIp: flags["collect-ip"] === true,
      noUserAgent: flags["no-user-agent"] === true,
      stripQueryString: flags["strip-query-string"] === true,
    };
    const anyPrivacyFlag =
      explicitPrivacyOverrides.collectIp ||
      explicitPrivacyOverrides.noUserAgent ||
      explicitPrivacyOverrides.stripQueryString;
    let basePrivacy: ImportPrivacySnapshot = DEFAULT_PRIVACY;
    let privacySourceLabel =
      mode === "verify" ? "not used for verify" : `matches ${names.worker.ingest}`;

    if (mode === "import") {
      try {
        const ingestBindings = await api.workerSettingsBindings(names.worker.ingest);
        basePrivacy = parseIngestPrivacyBindings(ingestBindings);
      } catch (err) {
        if (err instanceof PrivacyConfigError) {
          throw new UsageError(err.message);
        }
        const detail = describeError(err);
        if (ui) {
          ui.warn(`Could not read PRIVACY_* settings from ${names.worker.ingest} (${detail}).`);
          const proceedDefaults = await ui.confirm({
            message: `Use default privacy settings (${formatPrivacySummary(DEFAULT_PRIVACY)})?`,
            initialValue: false,
          });
          if (!proceedDefaults) {
            ui.cancel("Import cancelled.");
            return EXIT_FAILED;
          }
          privacySourceLabel = "defaults (ingest settings unreadable)";
        } else if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          return fail("cf_token_missing_workers_edit", {
            detail: `Could not read PRIVACY_* settings from ${names.worker.ingest}: ${detail}`,
            failure: { http_status: err.status },
            fixOverride: `Grant Workers Scripts Read/Edit on CLOUDFLARE_API_TOKEN so Hapsu can read PRIVACY_* settings from ${names.worker.ingest}.`,
          });
        } else {
          throw new UsageError(
            `could not read PRIVACY_* settings from ${names.worker.ingest}: ${detail}`,
            { cause: err },
          );
        }
      }
    }

    const privacy: ImportPrivacySnapshot = {
      collectIp: explicitPrivacyOverrides.collectIp ? true : basePrivacy.collectIp,
      collectUserAgent: explicitPrivacyOverrides.noUserAgent ? false : basePrivacy.collectUserAgent,
      stripUrlQuery: explicitPrivacyOverrides.stripQueryString ? true : basePrivacy.stripUrlQuery,
    };
    if (anyPrivacyFlag && privacySourceLabel.startsWith("matches ")) {
      privacySourceLabel = `matches ${names.worker.ingest} + CLI override`;
    }

    // =========================================================================================
    // Phase B: Source, Target & Key Setup
    // =========================================================================================
    const sourceContext: SourceContext = {
      io,
      ui,
      redactor,
      openBrowser,
      flags,
      mode,
      dryRun,
      accountId,
      bucket: names.bucket,
      jobsWorker: names.worker.jobs,
      window,
      lastDay: explicitTo ?? window.latestClosedDay,
    };
    let hapsuProjectRaw = flags.project?.trim();

    // Saved settings apply when no source project is named, or when the flags name the same one.
    let inherited: SavedSource<unknown> | null = null;
    if (savedProfile) {
      if (flags[source.projectFlag]?.trim()) {
        if (source.matchesSaved(flags, io.env, savedProfile.origin)) inherited = savedProfile;
      } else if (
        !ui ||
        (await ui.confirm({
          message: `Continue ${mode === "verify" ? "verifying" : "importing"} ${source.describeSaved(savedProfile.origin)} → "${hapsuProjectRaw ?? savedProfile.projectId}"?`,
          initialValue: true,
        }))
      ) {
        inherited = savedProfile;
      }
    }
    hapsuProjectRaw ??= inherited?.projectId;
    const effectiveBatchDays =
      flags["batch-days"] === undefined ? (inherited?.batchDays ?? batchDays) : batchDays;
    const requestedOrigin = await source.resolveOrigin(sourceContext, inherited?.origin ?? null);

    if (
      !hapsuProjectRaw &&
      !ui &&
      savedProfile &&
      !inherited &&
      savedProfile.projectId !== DEFAULT_HAPSU_PROJECT_ID
    ) {
      throw new UsageError(
        `missing --project <id>: prior imports on ${instanceName} targeted project "${savedProfile.projectId}"; pass --project explicitly to avoid writing into "${DEFAULT_HAPSU_PROJECT_ID}"`,
      );
    }
    if (!hapsuProjectRaw && ui) {
      hapsuProjectRaw = await ui.text({
        message: "Hapsu project_id (must match the project in your write key)",
        defaultValue: savedProfile?.projectId ?? DEFAULT_HAPSU_PROJECT_ID,
        placeholder: savedProfile?.projectId ?? DEFAULT_HAPSU_PROJECT_ID,
        validate: (v) => {
          try {
            validateImportProjectId(v);
            return undefined;
          } catch (err) {
            return err instanceof Error ? err.message : String(err);
          }
        },
      });
    }
    const projectId = validateImportProjectId(hapsuProjectRaw ?? DEFAULT_HAPSU_PROJECT_ID);

    // Upfront step budget check when both --from and --to are explicit.
    const knownWindow =
      mode === "import" && explicitFrom && explicitTo
        ? { fromDay: explicitFrom, toDay: explicitTo }
        : null;
    const previewBatchesAt = (batchDays: number) =>
      knownWindow
        ? splitIntoTargetBatches(
            explicitRunId ?? "preview",
            knownWindow.fromDay,
            knownWindow.toDay,
            batchDays,
          )
        : [];
    const stepsAt = (batchDays: number) =>
      estimateImportRunSteps(
        source.id,
        previewBatchesAt(batchDays),
        source.importsProfiles(requestedOrigin),
      );
    if (knownWindow) {
      const estSteps = stepsAt(effectiveBatchDays);
      if (estSteps > MAX_ESTIMATED_IMPORT_STEPS) {
        throw new UsageError(
          `requested range ${explicitFrom}..${explicitTo} at --batch-days ${effectiveBatchDays} estimates ${estSteps} Workflow steps (cap: ${MAX_ESTIMATED_IMPORT_STEPS}); increase --batch-days or split the range with --from/--to`,
        );
      }
    }

    const existingJobSecrets = await api.workerSecretNames(names.worker.jobs);
    const secretStored = existingJobSecrets.includes(source.secretName);
    const credential = await source.resolveCredential(
      {
        ...sourceContext,
        hapsuProjectId: projectId,
        batchDays: effectiveBatchDays,
        ...(knownWindow
          ? {
              longestBatchDays: Math.max(
                ...previewBatchesAt(effectiveBatchDays).map((batch) => batch.dayCount),
              ),
              stepsAt,
            }
          : {}),
      },
      requestedOrigin,
      secretStored,
    );
    const { origin, secret: pendingSecret, notices = [], warnings = [] } = credential;

    // =========================================================================================
    // Phase C: Plan Box & Confirmation (Zero Mutations Before Confirm)
    // =========================================================================================
    const equivalentCmd = buildEquivalentCommand({
      source,
      origin,
      mode,
      instance: instanceName,
      projectId,
      ...(explicitFrom ? { fromDay: explicitFrom } : {}),
      ...(explicitTo ? { toDay: explicitTo } : {}),
      batchDays: effectiveBatchDays,
      ...(retentionDaysExplicit ? { retentionDays } : {}),
      noWatermark: flags["no-watermark"] === true,
      explicitPrivacyOverrides,
    });

    const secretLabel = pendingSecret
      ? `will ${secretStored ? "update" : "store"} on ${names.worker.jobs} after confirm`
      : (credential.storedLabel ??
        (secretStored
          ? `already stored on ${names.worker.jobs}`
          : `not yet stored on ${names.worker.jobs} (required on real run)`));

    const windowLabel =
      explicitFrom || explicitTo
        ? `${explicitFrom ?? window.earliestDay} .. ${explicitTo ?? window.latestClosedDay} (closed <= ${window.latestClosedDay})`
        : `resolved on Cloudflare from watermark (closed <= ${window.latestClosedDay})`;

    const planLines = [
      `Action:       ${source.actionLabel[mode]}`,
      `Source:       ${source.describeOrigin(origin)}`,
      `Target:       ${instanceName} -> project "${projectId}"`,
      ...(mode === "import"
        ? [`Privacy:      ${privacySourceLabel} (${formatPrivacySummary(privacy)})`]
        : []),
      `Window:       ${windowLabel}`,
      ...(mode === "import"
        ? [
            `Batching:     ${effectiveBatchDays} day(s)/batch${source.batchingNote(origin)}${flags["no-watermark"] ? " · watermark disabled" : ""}`,
          ]
        : []),
      `${source.credentialLabel.padEnd(13)} ${secretLabel}`,
      ...(credential.planLines ?? []),
      ...notices,
      `CLI command:  ${equivalentCmd}`,
    ];

    const showWarnings = () => {
      for (const warning of warnings) {
        if (ui) ui.warn(warning);
        else io.stderr(`warning: ${warning}\n`);
      }
    };

    if (dryRun) {
      const dryRunReport = {
        ok: true,
        status: "dry_run",
        action: mode,
        instance: instanceName,
        workflow: names.importWorkflow,
        source: source.reportSource(origin),
        target: { project_id: projectId },
        privacy,
        window: {
          earliest_day: window.earliestDay,
          latest_closed_day: window.latestClosedDay,
          ...(explicitFrom ? { from: explicitFrom } : {}),
          ...(explicitTo ? { to: explicitTo } : {}),
        },
        batch_days: effectiveBatchDays,
        ...source.reportOptions(origin),
        [source.storedReportField]: secretStored,
        ...(credential.report ?? {}),
        ...(warnings.length > 0 ? { warnings } : {}),
        equivalent_command: equivalentCmd,
      };
      emitOutput(
        io,
        json,
        dryRunReport,
        () => `Dry run (no changes made):\n${planLines.map((l) => `  ${l}`).join("\n")}\n`,
      );
      showWarnings();
      if (ui) ui.outro("Dry run complete — no secrets written and no Workflow started.");
      return EXIT_OK;
    }

    if (ui) {
      ui.note(planLines.join("\n"), mode === "verify" ? "Verification plan" : "Import plan");
      showWarnings();
      if (isNearWeeklyJobsWindow(now)) {
        ui.warn(
          "Weekly TTL/GDPR jobs run Sunday ~18:37 UTC — if they overlap, ImportWorkflow will wait automatically for the shared lease.",
        );
      }
      const proceed = await ui.confirm({
        message:
          mode === "verify"
            ? "Start remote verification on Cloudflare?"
            : `Start remote ${source.label} history import on Cloudflare?`,
        initialValue: true,
      });
      if (!proceed) {
        ui.cancel("Import cancelled — no secrets written and no Workflow started.");
        return EXIT_FAILED;
      }
    } else {
      // Nobody sees the plan here, so what it says about user data goes to the log.
      for (const notice of notices) io.stderr(`[import] ${notice}\n`);
      showWarnings();
    }

    // --- Post-Confirm Guard: Store/update the source's secret (immediate-deploy guard + 403 recovery) ---
    if (pendingSecret) {
      step = "busy_check";
      const busyOk = await waitForJobsWorkflowsIdle({
        source,
        api,
        names,
        io,
        ui,
        json,
        accountId,
        ...(accountName ? { accountName } : {}),
        instanceName,
        now,
        ...(deps.workflowPollIntervalMs !== undefined
          ? { pollIntervalMs: deps.workflowPollIntervalMs }
          : {}),
        failure: { step, cause: "busy" },
      });
      if (!busyOk.ok) {
        if (!ui) noteFailure({ step, cause: "busy" });
        return busyOk.exitCode;
      }

      step = "secret_put";
      for (;;) {
        try {
          const store = () =>
            api.putWorkerSecret(
              names.worker.jobs,
              source.secretName,
              pendingSecret,
              source.secretForms(pendingSecret),
            );
          if (ui) {
            await withSpinner(
              ui,
              `Storing ${source.secretName} on ${names.worker.jobs}...`,
              store,
              {
                onSuccess: () => `Stored ${source.secretName} on ${names.worker.jobs}`,
              },
            );
          } else {
            await store();
            reportStep(`Stored ${source.secretName} on ${names.worker.jobs}`);
          }
          break;
        } catch (err) {
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
            const missingEdit = apiBlocker(err);
            if (!ui) return fail("cf_token_missing_workers_edit", missingEdit);
            renderBlockerNote(ui, describeBlocker("cf_token_missing_workers_edit", missingEdit));
            const fixChoice = await ui.select<"paste" | "wrangler" | "cancel">({
              message: `How would you like to store ${source.secretName}?`,
              initialValue: "paste",
              options: [
                {
                  value: "paste",
                  label: "Paste an updated Cloudflare API token (Workers Scripts Edit)",
                },
                {
                  value: "wrangler",
                  label: "Print manual `npx wrangler secret put` command and exit",
                },
                { value: "cancel", label: "Cancel" },
              ],
            });
            if (fixChoice === "cancel") {
              ui.cancel("Import cancelled.");
              return EXIT_FAILED;
            }
            if (fixChoice === "wrangler") {
              ui.note(
                `npx wrangler secret put ${source.secretName} --name ${names.worker.jobs}${source.secretFormat ? `\n(enter the value as ${source.secretFormat})` : ""}\n\nThen re-run:\n${equivalentCmd}`,
                "Manual secret setup",
              );
              return EXIT_FAILED;
            }
            const templateUrl = importTokenTemplateUrl();
            await offerBrowserOpen(
              ui,
              openBrowser,
              templateUrl,
              "Cloudflare API token (Workers Scripts Edit)",
              "Grant Account > Workers Scripts > Edit and paste the token below.",
              { isSsh: isSshSession(io.env), ...(accountName ? { accountName } : {}) },
            );
            const updated = await pasteAndVerify<boolean>({
              ui,
              io,
              redactor,
              secretLabel: "cf-token",
              tokenKind: "deploy",
              promptMessage: "Paste your updated Cloudflare API token (hidden)",
              retryMessage: "Paste another Cloudflare API token?",
              failTitle: "Cloudflare token check failed",
              verify: async (candidate) => {
                const res = await checkImportTokenDetailed(candidate, accountId, io.fetch, retry);
                const failed = res.checks.filter((c) => !c.ok);
                if (res.status === "active" && failed.length === 0) {
                  return { ok: true, value: true };
                }
                return { ok: false, checks: res.checks };
              },
            });
            cfToken = updated.token;
            api = makeApi(cfToken, accountId);
            continue;
          }
          throw err;
        }
      }
      // Storing a secret creates a new hapsu-jobs version, and a Workflow instance keeps the
      // version it was created on. Waiting once gives the new version time to propagate before
      // the instance is created (#279 for Mixpanel, #316 for PostHog; every source). A
      // mitigation, not a guarantee: nothing here can tell which version the instance will get.
      const waitLine = `Waiting ${SECRET_PROPAGATION_WAIT_MS / 1000}s for ${source.secretName} to reach ${names.worker.jobs}...`;
      const wait = () => io.sleep(SECRET_PROPAGATION_WAIT_MS);
      if (ui) {
        await withSpinner(ui, waitLine, wait, {
          onSuccess: () => `${source.secretName} had time to reach ${names.worker.jobs}`,
        });
      } else {
        io.stderr(`[import] ${waitLine}\n`);
        await wait();
      }
    }

    if (!pendingSecret && secretStored && mode === "import") {
      reportStep(`${source.secretName} already stored on ${names.worker.jobs}; not written`);
    }

    // --- Trigger ImportWorkflow (NO secrets in params!) ---
    step = "instance_create";
    const runId = explicitRunId ?? newImportRunId(now, source.id);
    const wfInstanceId = newWorkflowInstanceId(runId);
    const wfParams: ImportWorkflowParams = {
      action: mode,
      runId,
      ...source.workflowOrigin(origin, jobSettings.bindings),
      projectId,
      privacy,
      ...(explicitFrom ? { fromDay: explicitFrom } : {}),
      ...(explicitTo ? { toDay: explicitTo } : {}),
      batchDays: effectiveBatchDays,
      ...(flags["no-watermark"] ? { noWatermark: true } : {}),
      ...(retentionDaysExplicit ? { retentionDays } : {}),
      ...(flags.now !== undefined ? { now: now.toISOString() } : {}),
    };

    const payload = buildImportWorkflowPayload(wfParams);
    let triggeredId: string;
    try {
      triggeredId = await api.triggerWorkflow(names.importWorkflow, wfInstanceId, payload);
      reportStep(`Created ImportWorkflow instance ${triggeredId}`);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        return fail("cf_token_missing_workers_edit", apiBlocker(err));
      }
      throw err;
    }

    // Phase D (+ Phase E on completion)
    return await tailAndFinish(triggeredId, {
      source,
      reattached: false,
      expectedAction: mode,
      runId,
      // Next steps repeat the flag also when the Worker had no param for it.
      params: { ...payload, ...(flags["no-profiles"] ? { noProfiles: true } : {}) },
    });
  } catch (err) {
    if (err instanceof CancelledError) {
      ui?.cancel(err.message);
      return EXIT_FAILED;
    }
    if (err instanceof SourceBlockedError) {
      return fail(err.code, {
        detail: err.detail,
        ...(err.fixOverride ? { fixOverride: err.fixOverride } : {}),
        ...(err.httpStatus !== undefined ? { failure: { http_status: err.httpStatus } } : {}),
      });
    }
    // Any other error: `main()` prints it, after the step it failed at (#295). With `--json`,
    // stdout gets the failure JSON instead of nothing.
    const failure = failureOfError(step, err);
    noteFailure(failure);
    if (json) {
      const message = describeError(err);
      io.stdout(`${JSON.stringify({ ok: false, error: message, ...failure }, null, 2)}\n`);
      return err instanceof UsageError ? EXIT_USAGE : EXIT_FAILED;
    }
    if (err instanceof ApiError) {
      // `main()` would print Cloudflare's message text.
      io.stderr(`error: ${describeApiError(err)}\n`);
      return EXIT_FAILED;
    }
    throw err;
  }
}

async function terminateSafely(
  api: CloudflareApi,
  workflowName: string,
  instanceId: string,
): Promise<{ readonly status: string; readonly alreadyFinished: boolean }> {
  try {
    await api.terminateWorkflowInstance(workflowName, instanceId, { rollback: true });
    return { status: "terminated", alreadyFinished: false };
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 404) {
        throw new UsageError(
          `ImportWorkflow instance "${instanceId}" was not found on ${workflowName}`,
        );
      }
      const current = await api.getWorkflowInstance(workflowName, instanceId).catch(() => null);
      const st = String(current?.status ?? "");
      if (st && (TERMINAL_WORKFLOW_STATUSES.has(st) || st === "rollingBack")) {
        return { status: st, alreadyFinished: true };
      }
    }
    throw err;
  }
}

async function waitForInstanceTerminal(
  api: CloudflareApi,
  workflowName: string,
  instanceId: string,
  sleep: (ms: number) => Promise<void>,
  ui: WizardUi,
  pollIntervalMs = 2_000,
): Promise<void> {
  const poll = async (): Promise<boolean> => {
    for (let attempt = 0; attempt < 30; attempt++) {
      const info = await api.getWorkflowInstance(workflowName, instanceId).catch(() => null);
      if (!info || TERMINAL_WORKFLOW_STATUSES.has(String(info.status ?? ""))) return true;
      await sleep(pollIntervalMs);
    }
    return false;
  };
  const settled = await withSpinner(ui, `Waiting for ${instanceId} rollback to finish...`, poll, {
    onSuccess: (done) =>
      done
        ? `Previous run ${instanceId} stopped`
        : `Previous run ${instanceId} is still rolling back`,
  });
  if (!settled) {
    ui.warn(
      `Previous run ${instanceId} is still rolling back on Cloudflare; if the new run reports run_locked, retry in a moment.`,
    );
  }
}

async function waitForJobsWorkflowsIdle(opts: {
  readonly source: AnySource;
  readonly api: CloudflareApi;
  readonly names: InstanceNames;
  readonly io: Io;
  readonly ui: WizardUi | null;
  readonly json: boolean;
  readonly accountId: string;
  readonly accountName?: string;
  readonly instanceName: string;
  readonly now: Date;
  readonly pollIntervalMs?: number;
  /** Fields of the failure JSON (#295). */
  readonly failure: ImportFailure;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly exitCode: number }> {
  const busy = await listBusyJobsWorkflows(opts.api, opts.names);
  if (busy.length === 0) return { ok: true };

  const summary = busy
    .map((b) => `${b.workflow}/${b.instance.id} (${b.instance.status})`)
    .join(", ");
  const blocker = buildPreflightBlocker("jobs_workflow_busy_for_secret", {
    accountId: opts.accountId,
    ...(opts.accountName ? { accountName: opts.accountName } : {}),
    instanceName: opts.instanceName,
    detail: `Active jobs Workflow(s): ${summary}`,
    importSource: opts.source.id,
  });

  if (!opts.ui) {
    const exitCode = emitBlockerFailure({
      io: opts.io,
      ui: null,
      json: opts.json,
      blocker,
      instanceName: opts.instanceName,
      extraJson: { ...opts.failure },
    });
    return { ok: false, exitCode };
  }

  renderBlockerNote(opts.ui, blocker);
  if (isNearWeeklyJobsWindow(opts.now)) {
    opts.ui.info("Note: weekly TTL/GDPR jobs run Sunday ~18:37 UTC.");
  }

  for (;;) {
    const waited = await opts.ui.waitForCondition({
      message: "Waiting for active hapsu-jobs Workflow(s) to finish...",
      resolvedMessage: () => "hapsu-jobs Workflows are idle",
      intervalMs: opts.pollIntervalMs ?? 5_000,
      probe: async (signal): Promise<WaitProbeResult> => {
        const stillBusy = await listBusyJobsWorkflows(opts.api, opts.names, signal);
        if (stillBusy.length === 0) return { ok: true };
        const namesList = stillBusy.map((b) => `${b.workflow} (${b.instance.status})`).join(", ");
        return { ok: false, detail: `Waiting for ${namesList}...` };
      },
    });
    if (waited.kind === "resolved") return { ok: true };
    if (waited.kind === "cancelled") throw new CancelledError();
    const choice = await opts.ui.select<"retry" | "stop">({
      message: "A hapsu-jobs Workflow is still running",
      initialValue: "retry",
      options: [
        { value: "retry", label: "Keep waiting until it finishes" },
        { value: "stop", label: `Stop without updating ${opts.source.secretName}` },
      ],
    });
    if (choice === "stop") {
      opts.ui.cancel("Stopped without modifying Worker secrets.");
      return { ok: false, exitCode: EXIT_FAILED };
    }
  }
}

interface NextSteps {
  readonly source: AnySource;
  /** Workflow params of the finished run. */
  readonly params: Readonly<Record<string, unknown>>;
  readonly instanceName: string;
  readonly ingestUrl: string | null;
  readonly hasRevenueCat: boolean;
  readonly projectId: string;
}

function buildCutoverNextSteps(opts: NextSteps): string[] {
  const { source } = opts;
  const command = `npx @hapsu/cli import ${source.id} --name ${opts.instanceName}`;
  const retire = source.retireStep(opts.params);
  const steps: string[] = [];
  let n = 1;
  steps.push(
    opts.ingestUrl
      ? `${n++}. Point your SDK host / api_host to: ${opts.ingestUrl}`
      : `${n++}. Point your SDK host / api_host to your ${opts.instanceName}-ingest URL (run \`npx @hapsu/cli status --name ${opts.instanceName}\` to view it)`,
  );
  if (opts.hasRevenueCat) {
    steps.push(
      `${n++}. RevenueCat events detected — connect live RevenueCat webhooks:\n   npx @hapsu/cli webhook add revenuecat --name ${opts.instanceName} --project ${shellQuote(opts.projectId)}`,
    );
  }
  steps.push(
    `${n++}. Run weekly incremental imports while old app versions still send to ${source.label}:\n   ${command}${source.repeatFlags(opts.params)} --yes`,
  );
  steps.push(`${n++}. ${source.verifyStep}:\n   ${command} --verify`);
  steps.push(`${n++}. ${retire.title}:\n   ${command} --cleanup-secret\n   ${retire.revoke}`);
  return steps;
}

function formatImportCompleteText(
  opts: NextSteps & {
    readonly summaryStatus: string;
    readonly outObj: Record<string, unknown>;
    readonly includeNextSteps: boolean;
  },
): string {
  const { outObj, summaryStatus } = opts;
  const lines: string[] = [
    `${opts.source.label} import: ${summaryStatus} (instance: ${opts.instanceName})`,
  ];
  if (typeof outObj.fromDay === "string" && typeof outObj.toDay === "string") {
    lines.push(`  Window:        ${outObj.fromDay} .. ${outObj.toDay}`);
  }
  if (typeof outObj.daysLoaded === "number") {
    lines.push(`  Days loaded:   ${outObj.daysLoaded}`);
  }
  if (typeof outObj.rowsLoaded === "number") {
    lines.push(`  Rows loaded:   ${outObj.rowsLoaded}`);
  }
  if (typeof outObj.totalInputRows === "number") {
    lines.push(`  Input rows:    ${outObj.totalInputRows}`);
  }
  const wm = (outObj.watermark as { last_completed_day?: string } | null | undefined)
    ?.last_completed_day;
  if (wm) lines.push(`  Watermark:     ${wm}`);
  lines.push(...opts.source.completionLines(outObj));
  if (summaryStatus === "empty") {
    lines.push(`  Note:          ${opts.source.emptyNote}`);
  }
  if (opts.includeNextSteps) {
    lines.push("", "Next steps:");
    for (const step of buildCutoverNextSteps(opts)) {
      lines.push(`  ${step.replaceAll("\n", "\n  ")}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function formatVerifyText(
  source: AnySource,
  verify: Record<string, unknown>,
  ok: boolean,
  bucketName?: string,
): string {
  const checkedPairs = Number(verify.checked_pairs ?? verify.checkedPairs ?? 0);
  const totalSource = Number(verify.total_source_events ?? verify.totalSourceEvents ?? 0);
  const totalExported = Number(
    verify.total_exported_distinct ??
      verify.totalExportedDistinct ??
      verify.total_expected_imported ??
      verify.totalExpectedImported ??
      0,
  );
  const totalHapsu = Number(verify.total_hapsu_events ?? verify.totalHapsuEvents ?? 0);
  const totalLoss = Number(verify.total_explained_loss ?? verify.totalExplainedLoss ?? 0);
  const totalOmissions = Number(verify.total_export_omissions ?? verify.totalExportOmissions ?? 0);
  const omissionRatio = Number(verify.export_omission_ratio ?? verify.exportOmissionRatio ?? 0);
  const surplusCount = Number(verify.surplus_count ?? 0);
  const fromDay = typeof verify.from_day === "string" ? verify.from_day : undefined;
  const toDay = typeof verify.to_day === "string" ? verify.to_day : undefined;
  const reportKey = typeof verify.report_key === "string" ? verify.report_key : undefined;
  const truncatedSlices = Array.isArray(verify.truncated_slices)
    ? verify.truncated_slices.map(String)
    : [];

  const rangeLabel = fromDay && toDay ? ` [${fromDay}..${toDay}]` : "";
  const lines: string[] = [
    `Verify (${source.verify.kind})${rangeLabel}: ${ok ? "PASS" : "FAIL"} (${checkedPairs} day/event pairs, ${source.verify.counts({ source: totalSource, exported: totalExported, hapsu: totalHapsu, loss: totalLoss })})`,
  ];
  if (totalOmissions > 0) {
    lines.push(
      `  ${source.label} export omissions: ${totalOmissions} (${(omissionRatio * 100).toFixed(2)}%)`,
    );
  }
  if (surplusCount > 0) {
    lines.push(`  Surplus day/event pairs (live or prior data in Hapsu): ${surplusCount}`);
  }
  if (truncatedSlices.length > 0) {
    lines.push(`  Truncated slices: ${truncatedSlices.join(", ")}`);
  }
  const copies = Array.isArray(verify.copies_sample) ? verify.copies_sample : [];
  if (Number(verify.copies_count ?? 0) > 0) {
    const days = copies.map((c) => {
      const d = (c ?? {}) as Record<string, unknown>;
      return `${String(d.day)} (${String(d.physical)} rows, ${String(d.distinct)} event_ids)`;
    });
    lines.push(
      `  Days storing an imported event_id more than once: ${String(verify.copies_count)}${days.length > 0 ? `: ${days.join(", ")}` : ""}`,
    );
  }
  if (reportKey) {
    const bucketPart = bucketName ?? "...";
    lines.push(`  Full report: r2://${bucketPart}/import/${reportKey}`);
  }

  const rawMismatches = Array.isArray(verify.mismatches_sample)
    ? verify.mismatches_sample
    : Array.isArray(verify.mismatches)
      ? verify.mismatches
      : [];
  const profiles =
    verify.profiles && typeof verify.profiles === "object"
      ? (verify.profiles as Record<string, unknown>)
      : null;
  // `mismatch_count` also counts snapshot days with missing profiles, which the profile lines
  // below report; this line is about event day/event pairs only.
  const profileMismatches = !profiles
    ? 0
    : typeof profiles.missing_count === "number"
      ? profiles.missing_count
      : Array.isArray(profiles.missing_sample)
        ? profiles.missing_sample.length
        : 0;
  const mismatchCount = Math.max(
    0,
    (typeof verify.mismatch_count === "number" ? verify.mismatch_count : rawMismatches.length) -
      profileMismatches,
  );
  if (rawMismatches.length > 0) {
    if (mismatchCount > rawMismatches.length) {
      lines.push(`  Showing first ${rawMismatches.length} of ${mismatchCount} mismatches:`);
    }
    const rows = rawMismatches.slice(0, 20).map((item) => {
      const m = (item ?? {}) as Record<string, unknown>;
      return [
        String(m.day ?? ""),
        String(m.eventName ?? m.event_name ?? ""),
        String(m.sourceCount ?? m.source_count ?? ""),
        String(m.explainedLoss ?? m.explained_loss ?? ""),
        String(m.expectedImported ?? m.expected_imported ?? ""),
        String(m.hapsuCount ?? m.hapsu_count ?? ""),
        String(m.reason ?? ""),
      ];
    });
    lines.push(table([["DAY", "EVENT", "SOURCE", "LOSS", "EXPECTED", "HAPSU", "REASON"], ...rows]));
  } else if (mismatchCount > 0) {
    lines.push(`  Mismatches: ${mismatchCount} (see full report in R2)`);
  }
  if (profiles) lines.push(...formatProfileVerifyLines(profiles, toDay));
  const notes = [
    ...source.verify.notes,
    ...(typeof profiles?.note === "string" ? [profiles.note] : []),
  ];
  for (const note of new Set(notes)) lines.push(`  Note: ${note}`);
  return `${lines.join("\n")}\n`;
}

/** The `profiles` part of a Mixpanel verify output. */
function formatProfileVerifyLines(
  profiles: Record<string, unknown>,
  toDay: string | undefined,
): string[] {
  const days = Number(profiles.days_checked ?? 0);
  const latest = typeof profiles.latest_day === "string" ? profiles.latest_day : null;
  const expected = Number(profiles.total_expected ?? 0);
  const hapsu = Number(profiles.total_hapsu ?? 0);
  const surplus = Number(profiles.surplus_count ?? 0);
  const through = latest ? ` through ${latest}` : "";
  const lines = [
    `  Profiles: ${profiles.ok === true ? "PASS" : "FAIL"} (${days} snapshot day${days === 1 ? "" : "s"}${through}, expected=${expected}, Hapsu=${hapsu})`,
  ];
  if (latest && toDay && latest > toDay) {
    lines.push(
      `  Profile snapshots after ${toDay} were checked through ${latest}, the latest closed day; the event range is unchanged.`,
    );
  }
  const missing = Array.isArray(profiles.missing_sample) ? profiles.missing_sample : [];
  if (missing.length > 0) {
    const rows = missing.map((item) => {
      const m = (item ?? {}) as Record<string, unknown>;
      return [
        String(m.day ?? ""),
        String(m.expected ?? ""),
        String(m.hapsuCount ?? m.hapsu_count ?? ""),
      ];
    });
    lines.push("  Snapshot days with missing profiles:");
    lines.push(table([["SNAPSHOT DAY", "EXPECTED", "HAPSU"], ...rows]));
  }
  if (surplus > 0) {
    lines.push(
      `  Snapshot days with more profiles than expected (for example a second import onto the same day): ${surplus}`,
    );
  }
  return lines;
}
