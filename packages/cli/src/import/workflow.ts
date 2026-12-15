/**
 * Triggers, follows, and formats progress for remote `hapsu-jobs` `ImportWorkflow` instances
 * via Cloudflare's Workflows REST API (brief 6.9, docs/designs/remote-posthog-import.md).
 *
 * - Never sends `POSTHOG_API_KEY`, `MIXPANEL_SERVICE_ACCOUNT` or any other secret in Workflow
 *   `params` (Workflows persists params; the Worker injects the selected source's secret only into
 *   `node-stage` container exec calls).
 * - Uses a fresh Workflow instance ID per run attempt so retries never hit HTTP 409 on an old
 *   errored instance.
 * - Supports `followImportWorkflow()` for non-TTY `--wait` / `--attach` polling and
 *   `formatWorkflowProgress()` for concise live progress updates in TTY spinners.
 */

import {
  type CloudflareApi,
  TERMINAL_WORKFLOW_STATUSES,
  type WorkflowInstanceInfo,
  type WorkflowStepInfo,
} from "../cf/api.ts";
import {
  type ImportPrivacySnapshot,
  type ImportSource,
  MIXPANEL_REGIONS,
  type MixpanelRegion,
} from "./scope.ts";

export const WORKFLOW_TERMINAL_STATUSES: ReadonlySet<string> = TERMINAL_WORKFLOW_STATUSES;

export const DEFAULT_WORKFLOW_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface PostHogWorkflowOrigin {
  /** Absent means PostHog, as in the params of every run before there was a second source. */
  readonly source?: undefined;
  readonly posthogHost: string;
  readonly posthogProjectId: string;
  readonly exportLookbackDays?: number;
}

export interface MixpanelWorkflowOrigin {
  readonly source: "mixpanel";
  readonly mixpanelRegion: MixpanelRegion;
  readonly mixpanelProjectId: string;
  readonly mixpanelTimezone: string;
  /** Absent imports user profiles. */
  readonly noProfiles?: true;
}

/** The params that name the source project. `hapsu-jobs` rejects a param of the other source. */
export type ImportWorkflowOrigin = PostHogWorkflowOrigin | MixpanelWorkflowOrigin;

/** Remote `ImportWorkflow` params matching `apps/jobs/src/import-commands.ts` (`ImportParams`). */
export type ImportWorkflowParams = ImportWorkflowOrigin & CommonWorkflowParams;

interface CommonWorkflowParams {
  readonly action?: "import" | "verify";
  readonly runId: string;
  readonly projectId: string;
  readonly privacy?: ImportPrivacySnapshot;
  readonly fromDay?: string;
  readonly toDay?: string;
  readonly batchDays?: number;
  readonly noWatermark?: boolean;
  readonly retentionDays?: number;
  readonly now?: string;
}

export interface FollowImportWorkflowOptions {
  readonly api: CloudflareApi;
  readonly workflowName: string;
  readonly instanceId: string;
  /** Hapsu instance name used in timeout / attach hints. */
  readonly instanceName?: string;
  /** Source of the run, for the same hints. Default: PostHog. */
  readonly source?: ImportSource;
  readonly sleep: (ms: number) => Promise<void>;
  readonly pollIntervalMs?: number;
  /** Max wait in ms (`0` disables timeout). Default: 24 hours. */
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly onPoll?: (info: WorkflowInstanceInfo, completedSteps: number) => void;
}

export interface RunImportWorkflowOptions extends FollowImportWorkflowOptions {
  readonly params: ImportWorkflowParams;
}

export interface RunImportWorkflowResult {
  readonly instanceId: string;
  readonly status: string;
  readonly output: unknown;
  readonly error: unknown;
  readonly params?: Record<string, unknown>;
  readonly steps: readonly WorkflowStepInfo[];
  readonly reattached: boolean;
}

export class ImportWorkflowError extends Error {
  override name = "ImportWorkflowError";
  readonly status: string;
  readonly detail: unknown;
  readonly errorCode: string | undefined;
  readonly timedOut: boolean;
  /** The instance's steps when it ended, so a failure can name the last one (#295). */
  readonly steps: readonly WorkflowStepInfo[] | undefined;
  /** The run's params, so a reattached run can still name its batch size (#295). */
  readonly params: Readonly<Record<string, unknown>> | undefined;

  constructor(
    message: string,
    status: string,
    detail?: unknown,
    options: {
      readonly timedOut?: boolean;
      readonly steps?: readonly WorkflowStepInfo[];
      readonly params?: Readonly<Record<string, unknown>>;
    } = {},
  ) {
    super(message);
    this.status = status;
    this.detail = detail;
    this.errorCode = extractWorkflowErrorCode(detail ?? message);
    this.timedOut = options.timedOut === true;
    this.steps = options.steps;
    this.params = options.params;
  }
}

export function buildImportWorkflowPayload(params: ImportWorkflowParams): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    action: params.action ?? "import",
    runId: params.runId,
    ...(params.source === "mixpanel"
      ? {
          source: params.source,
          mixpanelRegion: params.mixpanelRegion,
          mixpanelProjectId: params.mixpanelProjectId,
          mixpanelTimezone: params.mixpanelTimezone,
          ...(params.noProfiles ? { noProfiles: true } : {}),
        }
      : { posthogHost: params.posthogHost, posthogProjectId: params.posthogProjectId }),
    projectId: params.projectId,
  };
  if (params.privacy !== undefined) {
    payload.privacy = {
      collectIp: params.privacy.collectIp,
      collectUserAgent: params.privacy.collectUserAgent,
      stripUrlQuery: params.privacy.stripUrlQuery,
    };
  }
  if (params.fromDay !== undefined) payload.fromDay = params.fromDay;
  if (params.toDay !== undefined) payload.toDay = params.toDay;
  if (params.batchDays !== undefined) payload.batchDays = params.batchDays;
  if (params.source !== "mixpanel" && params.exportLookbackDays !== undefined) {
    payload.exportLookbackDays = params.exportLookbackDays;
  }
  if (params.noWatermark !== undefined) payload.noWatermark = params.noWatermark;
  if (params.retentionDays !== undefined) payload.retentionDays = params.retentionDays;
  if (params.now !== undefined) payload.now = params.now;
  return payload;
}

export async function runImportWorkflow(
  options: RunImportWorkflowOptions,
): Promise<RunImportWorkflowResult> {
  const payload = buildImportWorkflowPayload(options.params);
  const instanceId = await options.api.triggerWorkflow(
    options.workflowName,
    options.instanceId,
    payload,
  );
  return followImportWorkflow({ ...options, instanceId }, false);
}

/** Polls an already-triggered `ImportWorkflow` instance until it reaches a terminal state. */
export async function followImportWorkflow(
  options: FollowImportWorkflowOptions,
  reattached = true,
): Promise<RunImportWorkflowResult> {
  const fixedPollMs = options.pollIntervalMs;
  const backoffSchedule = [5_000, 10_000, 15_000] as const;
  const timeoutMs = options.timeoutMs ?? DEFAULT_WORKFLOW_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const deadline = timeoutMs > 0 ? now() + timeoutMs : Number.POSITIVE_INFINITY;
  let polls = 0;

  while (true) {
    const info = await options.api.getWorkflowInstance(options.workflowName, options.instanceId);
    const status = String(info.status ?? "unknown");
    const steps = info.steps ?? [];
    const completedSteps = steps.filter((s) => s.success === true).length;
    options.onPoll?.(info, completedSteps);

    if (WORKFLOW_TERMINAL_STATUSES.has(status)) {
      if (status !== "complete") {
        const errText = formatWorkflowError(info.error);
        throw new ImportWorkflowError(
          `ImportWorkflow ${options.workflowName}/${options.instanceId} ended with status "${status}"${errText ? `: ${errText}` : ""}`,
          status,
          info.error,
          { steps, ...(info.params ? { params: info.params } : {}) },
        );
      }
      return {
        instanceId: options.instanceId,
        status,
        output: info.output,
        error: info.error,
        ...(info.params ? { params: info.params } : {}),
        steps,
        reattached,
      };
    }

    if (now() >= deadline) {
      const command = `npx @hapsu/cli import ${options.source ?? "posthog"}`;
      const attachCmd = options.instanceName
        ? `${command} --name ${options.instanceName} --attach ${options.instanceId}`
        : `${command} --attach ${options.instanceId}`;
      throw new ImportWorkflowError(
        `ImportWorkflow ${options.workflowName}/${options.instanceId} did not finish within ${Math.round(timeoutMs / 1000)}s (last status: ${status}); re-attach with: ${attachCmd}`,
        status,
        undefined,
        { timedOut: true },
      );
    }
    const delayMs =
      fixedPollMs !== undefined
        ? fixedPollMs
        : (backoffSchedule[Math.min(polls, backoffSchedule.length - 1)] as number);
    polls++;
    await options.sleep(delayMs);
  }
}

export function formatWorkflowError(err: unknown): string {
  if (err === undefined || err === null) return "";
  if (typeof err === "string") return err;
  if (typeof err === "object") {
    const obj = err as Record<string, unknown>;
    if (typeof obj.message === "string" && obj.message) {
      return obj.name ? `${String(obj.name)}: ${obj.message}` : obj.message;
    }
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

/**
 * Extracts a structured `[error_code]` tag surfaced by `apps/jobs/src/run-job.ts` or
 * `apps/jobs/src/import-workflow.ts` (e.g. `[posthog_auth]`, `[run_locked]`,
 * `[verify_baseline_missing]`, `[nothing_imported]`, `[export_timeout]`).
 */
export function extractWorkflowErrorCode(err: unknown): string | undefined {
  const text = formatWorkflowError(err);
  // Only a code Hapsu emits: any other bracketed word can be vendor text (#295).
  for (const match of text.matchAll(/\[([a-z][a-z0-9_]{1,63})\]/g)) {
    const code = match[1] as string;
    if (KNOWN_WORKFLOW_ERROR_CODES.has(code)) return code;
  }
  return undefined;
}

/**
 * The `[code]` tags `apps/jobs` writes into a Workflow error: its own (`import-workflow.ts`,
 * `run-job.ts`) and the container's `error_code` values (`container/src/stage/cli.ts`, the Python
 * CLI).
 */
export const KNOWN_WORKFLOW_ERROR_CODES: ReadonlySet<string> = new Set([
  "commit_unknown",
  "config_error",
  "error",
  "export_failed",
  "export_restart_required",
  "export_timeout",
  "gdpr_batch_open",
  "lease_busy",
  "lease_lost",
  "mixpanel_auth",
  "mixpanel_host_unreachable",
  "nothing_imported",
  "posthog_auth",
  "posthog_host_unreachable",
  "profiles_incomplete",
  "profiles_restart",
  "rate_limited",
  "run_lock_lost",
  "run_locked",
  "stale_prepare",
  "step_budget_exceeded",
  "step_timeout",
  "store_error",
  "terminal",
  "timezone_mismatch",
  "transient",
  "verify_baseline_missing",
  "verify_failed",
]);

/**
 * Which source a run imports from. Both share one Workflow, so text about a run must come from the
 * run and not from the command that looks at it. Runs list without params; their IDs start with the
 * source unless the operator chose `--run-id`.
 */
export function importSourceOfRun(run: {
  readonly id?: string;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
}): ImportSource {
  if (run.params?.source === "mixpanel") return "mixpanel";
  if (typeof run.params?.posthogHost === "string") return "posthog";
  return run.id?.startsWith("mixpanel-") ? "mixpanel" : "posthog";
}

/**
 * Strips Cloudflare Workflows REST's optional `-<count>` step-name suffix (e.g. `prepare-run-1`,
 * `export-start b001-1`) while preserving YYYY-MM-DD dates in `load b001 2026-06-10`.
 */
export function stripWorkflowStepCounter(rawName: string): string {
  const trimmed = rawName.trim();
  const loadWithDate = /^(load b\d{3} \d{4}-\d{2}-\d{2})(?:-\d+)?$/.exec(trimmed);
  if (loadWithDate?.[1]) return loadWithDate[1];
  return trimmed.replace(/-\d+$/, "");
}

/**
 * Extracts a non-negative integer field from a Cloudflare Workflows step `output`.
 * Cloudflare's `GET /workflows/{name}/instances/{id}` returns each step's `output` as a
 * ~1 KiB truncated JSON string preview (e.g. `{"job":"prepare-run",...,"batch_count":73,...[truncated output]`),
 * whereas unit tests may pass a parsed object. Handles both safely.
 */
function extractPreviewInt(output: unknown, key: string): number | null {
  if (output && typeof output === "object" && !Array.isArray(output)) {
    const out = output as Record<string, unknown>;
    const report =
      out.report && typeof out.report === "object" && !Array.isArray(out.report)
        ? (out.report as Record<string, unknown>)
        : out;
    const val = report[key] ?? out[key];
    if (typeof val === "number" && Number.isSafeInteger(val) && val >= 0) return val;
    return null;
  }
  if (typeof output === "string" && output.length > 0) {
    if (!output.endsWith("[truncated output]")) {
      try {
        const parsed = JSON.parse(output) as unknown;
        const fromParsed = extractPreviewInt(parsed, key);
        if (fromParsed !== null) return fromParsed;
      } catch {
        // Fall through to truncated-preview regex match
      }
    }
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Require a JSON value delimiter after the digits so mid-number truncation or floats never match.
    const re = new RegExp(`"${escapedKey}"\\s*:\\s*(\\d+)(?=\\s*[,}\\]])`);
    const match = re.exec(output);
    if (match?.[1]) {
      const n = Number.parseInt(match[1], 10);
      if (Number.isSafeInteger(n) && n >= 0) return n;
    }
  }
  return null;
}

function extractTotalBatches(steps: readonly WorkflowStepInfo[]): number | null {
  for (const step of steps) {
    if (!step.name || stripWorkflowStepCounter(step.name) !== "prepare-run") continue;
    // Prefer scalar `batch_count` (placed near the start of prepare-run JSON so it survives ~1 KiB
    // Workflows output preview truncation) before falling back to `batches.length`.
    const batchCount = extractPreviewInt(step.output, "batch_count");
    if (batchCount !== null) return batchCount;
    if (step.output && typeof step.output === "object" && !Array.isArray(step.output)) {
      const out = step.output as Record<string, unknown>;
      const report =
        out.report && typeof out.report === "object"
          ? (out.report as Record<string, unknown>)
          : out;
      if (Array.isArray(report.batches)) return report.batches.length;
    }
  }
  return null;
}

function formatCompactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

/**
 * Builds a concise, single-line human progress summary from a `WorkflowInstanceInfo` snapshot
 * using the canonical step names emitted by `apps/jobs/src/import-workflow.ts`
 * (`<verb> b<NNN>[ r<k>][ p<n>| w<k>| d<k>| YYYY-MM-DD]`).
 */
export function formatWorkflowProgress(info: WorkflowInstanceInfo): string {
  const status = String(info.status ?? "unknown");
  if (status === "rollingBack") return "Rolling back active import on Cloudflare...";
  if (status === "queued") return "Queued on Cloudflare Workflows...";

  const steps = info.steps ?? [];
  if (steps.length === 0) return `Running on Cloudflare (${status})...`;

  const totalBatches = extractTotalBatches(steps);
  const latest = steps[steps.length - 1];
  const name = stripWorkflowStepCounter(latest?.name ?? "");

  if (name === "prepare-run") {
    if (totalBatches === 0 && importSourceOfRun(info) === "mixpanel") {
      return "Prepared · no new event days, user profiles only";
    }
    return totalBatches !== null
      ? `Prepared ${totalBatches} batch${totalBatches === 1 ? "" : "es"}`
      : "Preparing import plan on Cloudflare...";
  }
  if (name === "verify") {
    return importSourceOfRun(info) === "mixpanel"
      ? "Verifying staged counts against Basin SQL..."
      : "Verifying counts against PostHog & Basin SQL...";
  }
  if (name === "cleanup-run") {
    return "Cleaning up staging files and releasing run lock...";
  }
  if (name === "stop container") {
    return "Stopping import container...";
  }

  const profileStep = /^(fetch-profiles|stage-profiles|profile-marker) b\d{3}(?:\s+(.*))?$/.exec(
    name,
  );
  if (profileStep) {
    if (profileStep[1] === "stage-profiles") return "Profiles · normalizing";
    if (profileStep[1] === "profile-marker") return "Profiles · saving the snapshot marker";
    const page = /\bp(\d+)/.exec(profileStep[2] ?? "");
    return `Profiles · downloading${page ? ` (page ${page[1]})` : ""}`;
  }

  const batchVerb =
    /^(export-start|export-status|export-wait|stage|plan|refresh-lock|lease-wait|rate-limit-wait|load|finalize|watermark) b(\d{3})(?:\s+(.*))?$/.exec(
      name,
    );
  if (batchVerb) {
    const verb = batchVerb[1] as string;
    const batchNum = Number.parseInt(batchVerb[2] as string, 10);
    const tail = (batchVerb[3] ?? "").trim();
    // Profiles load as one more batch after the last event batch.
    const prefix =
      totalBatches === null
        ? `Batch ${batchNum}`
        : batchNum > totalBatches && importSourceOfRun(info) === "mixpanel"
          ? "Profiles"
          : `Batch ${batchNum}/${totalBatches}`;

    switch (verb) {
      case "export-start": {
        const retry = /^r(\d+)$/.exec(tail);
        return retry
          ? `${prefix} · restarting PostHog export (attempt ${Number(retry[1]) + 1})`
          : `${prefix} · starting PostHog export`;
      }
      case "export-status": {
        const poll = /p(\d+)$/.exec(tail);
        return poll
          ? `${prefix} · waiting for PostHog export (poll ${poll[1]})`
          : `${prefix} · waiting for PostHog export`;
      }
      case "export-wait": {
        const poll = /p(\d+)$/.exec(tail);
        return poll
          ? `${prefix} · waiting for PostHog export (poll ${poll[1]})`
          : `${prefix} · waiting for PostHog export`;
      }
      case "stage": {
        const rows = extractPreviewInt(latest?.output, "total_input_rows");
        if (rows !== null) {
          return `${prefix} · staged (${formatCompactCount(rows)} rows)`;
        }
        return `${prefix} · downloading & normalizing`;
      }
      case "plan": {
        const wait = /^w(\d+)$/.exec(tail);
        return wait
          ? `${prefix} · planning Iceberg load (lease retry ${wait[1]})`
          : `${prefix} · planning Iceberg load`;
      }
      case "load": {
        const day = /^(\d{4}-\d{2}-\d{2})$/.exec(tail);
        return day ? `${prefix} · loading ${day[1]}` : `${prefix} · loading Iceberg partition`;
      }
      case "finalize":
        return `${prefix} · finalizing batch`;
      case "watermark":
        return `${prefix} · advancing watermark`;
      case "refresh-lock":
        return `${prefix} · renewing run lock`;
      case "rate-limit-wait": {
        const wait = /^w(\d+)$/.exec(tail);
        return `${prefix} · waiting for the Mixpanel rate limit${wait ? ` (wait ${wait[1]})` : ""}`;
      }
      case "lease-wait": {
        const wait = /^w(\d+)$/.exec(tail);
        return wait
          ? `${prefix} · waiting for shared Iceberg lease (retry ${wait[1]})`
          : `${prefix} · waiting for shared Iceberg lease`;
      }
    }
  }

  const completed = steps.filter((s) => s.success === true).length;
  return `Running on Cloudflare (${status}, ${completed} step${completed === 1 ? "" : "s"} done)`;
}

export interface SavedImportSource {
  readonly posthogHost: string;
  readonly posthogProjectId: string;
  readonly projectId: string;
  readonly batchDays?: number;
  readonly exportLookbackDays?: number;
  readonly privacy?: ImportPrivacySnapshot;
  readonly source: "workflow" | "r2-profile";
}

/**
 * Recovers non-secret import source settings from a prior `ImportWorkflow` instance's `params`,
 * enabling zero-flag weekly incremental runs with ONLY `CLOUDFLARE_API_TOKEN` (no R2 token).
 */
export function extractSavedProfileFromWorkflow(
  info: WorkflowInstanceInfo,
): SavedImportSource | null {
  const params = info.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  const host = typeof params.posthogHost === "string" ? params.posthogHost.trim() : "";
  const posthogProjectId =
    typeof params.posthogProjectId === "string" ? params.posthogProjectId.trim() : "";
  const projectId = typeof params.projectId === "string" ? params.projectId.trim() : "";
  if (!host || !posthogProjectId || !projectId) return null;

  let privacy: ImportPrivacySnapshot | undefined;
  if (params.privacy && typeof params.privacy === "object" && !Array.isArray(params.privacy)) {
    const p = params.privacy as Record<string, unknown>;
    if (
      typeof p.collectIp === "boolean" &&
      typeof p.collectUserAgent === "boolean" &&
      typeof p.stripUrlQuery === "boolean"
    ) {
      privacy = {
        collectIp: p.collectIp,
        collectUserAgent: p.collectUserAgent,
        stripUrlQuery: p.stripUrlQuery,
      };
    }
  }

  return {
    posthogHost: host,
    posthogProjectId,
    projectId,
    ...(typeof params.batchDays === "number" && Number.isInteger(params.batchDays)
      ? { batchDays: params.batchDays }
      : {}),
    ...(typeof params.exportLookbackDays === "number" && Number.isInteger(params.exportLookbackDays)
      ? { exportLookbackDays: params.exportLookbackDays }
      : {}),
    ...(privacy ? { privacy } : {}),
    source: "workflow",
  };
}

export interface SavedMixpanelSource {
  readonly mixpanelRegion: MixpanelRegion;
  readonly mixpanelProjectId: string;
  readonly mixpanelTimezone: string;
  readonly noProfiles: boolean;
  readonly projectId: string;
  readonly batchDays?: number;
}

/** The Mixpanel counterpart of `extractSavedProfileFromWorkflow`. */
export function extractSavedMixpanelSource(info: WorkflowInstanceInfo): SavedMixpanelSource | null {
  const params = info.params;
  if (params?.source !== "mixpanel") return null;
  const region = MIXPANEL_REGIONS.find((r) => r === params.mixpanelRegion);
  const { mixpanelProjectId, mixpanelTimezone, projectId, batchDays } = params;
  if (!region || typeof mixpanelProjectId !== "string" || typeof projectId !== "string")
    return null;
  if (!mixpanelProjectId || !projectId) return null;
  return {
    mixpanelRegion: region,
    mixpanelProjectId,
    mixpanelTimezone: typeof mixpanelTimezone === "string" ? mixpanelTimezone : "UTC",
    noProfiles: params.noProfiles === true,
    projectId,
    ...(typeof batchDays === "number" && Number.isInteger(batchDays) ? { batchDays } : {}),
  };
}
