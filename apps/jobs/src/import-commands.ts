/**
 * Pure, runtime-independent param validation, command builders, and report parsers for
 * remote `ImportWorkflow` (brief 6.9, docs/designs/remote-posthog-import.md and
 * docs/designs/remote-mixpanel-import.md).
 *
 * Kept free of `cloudflare:workers` imports so both `apps/jobs` and `packages/cli` tests can
 * verify flag parity against `apps/jobs/container/src/stage/cli.ts` directly under Node.
 */

import { parseMixpanelServiceAccount } from "../../../packages/cli/src/import/mixpanel-secret.ts";
import type { ImportSource, JobCommand, JobReport, JobStepResult, Json } from "./jobs.ts";

/**
 * Explicit privacy settings matching `<instance>-ingest` (brief 6.9).
 * Persisted in Workflow params and recorded in per-day verify baselines & R2 import profiles.
 */
export interface ImportPrivacyParams {
  collectIp: boolean;
  collectUserAgent: boolean;
  stripUrlQuery: boolean;
}

export const MIXPANEL_REGIONS = ["us", "eu", "in"] as const;
export type MixpanelRegion = (typeof MIXPANEL_REGIONS)[number];

/** Params both sources share. */
interface CommonImportParams {
  /** Action: `"import"` (default) or `"verify"`. */
  action?: "import" | "verify";
  /** Run ID (1-100 safe chars). Used for staging sub-run prefixes, profile, and verify report. */
  runId: string;
  /** Hapsu target `project_id` (1-64 safe chars). */
  projectId: string;
  /** Explicit privacy snapshot matching `<instance>-ingest` (default: IP off, UA on, query kept). */
  privacy?: ImportPrivacyParams;
  /** Optional inclusive UTC start day (`YYYY-MM-DD`). Omit to derive from watermark / retention. */
  fromDay?: string;
  /** Optional inclusive UTC end day (`YYYY-MM-DD`). Omit to use latest closed UTC day. */
  toDay?: string;
  /** Target UTC days per stateless batch (1-30, default 5). */
  batchDays?: number;
  /** Ignore watermark when resolving range & skip watermark advancement. */
  noWatermark?: boolean;
  /** Override retention days (default: container's `HAPSU_TTL_RETENTION_DAYS`, 365). */
  retentionDays?: number;
  /** Optional reference instant (ISO 8601 UTC) used to fix the closed-partition line. */
  now?: string;
}

export interface PostHogImportParams extends CommonImportParams {
  /** Absent means `"posthog"`. */
  source?: "posthog";
  /** Public HTTPS PostHog host URL (e.g. `"https://us.posthog.com"`). */
  posthogHost: string;
  /** PostHog project ID (1-64 safe chars). */
  posthogProjectId: string;
  /** Extra days before each batch's `fromDay` requested from PostHog (0-30, default 1). */
  exportLookbackDays?: number;
}

export interface MixpanelImportParams extends CommonImportParams {
  source: "mixpanel";
  /** Data residency region, which fixes the export host. */
  mixpanelRegion: MixpanelRegion;
  /** Numeric Mixpanel project ID. */
  mixpanelProjectId: string;
  /** IANA timezone of a project created before 2023 (default `UTC`). */
  mixpanelTimezone?: string;
  /** Import events only. No effect on `action: "verify"`. */
  noProfiles?: boolean;
}

/**
 * Instance params for remote `hapsu-jobs-import` (brief 6.9). Nothing secret goes here: Workflows
 * persists params. `POSTHOG_API_KEY` and `MIXPANEL_SERVICE_ACCOUNT` are read from the Worker's
 * secret bindings ONLY inside `ImportContainer` `node-stage` exec() calls.
 */
export type ImportParams = PostHogImportParams | MixpanelImportParams;

interface CommonValidatedParams {
  action: "import" | "verify";
  runId: string;
  projectId: string;
  privacy: ImportPrivacyParams;
  fromDay?: string;
  toDay?: string;
  batchDays: number;
  noWatermark: boolean;
  retentionDays?: number;
  now: string;
}

export interface ValidatedPostHogImportParams extends CommonValidatedParams {
  /** Never set, so validated PostHog params look as they did before there was a second source. */
  source?: undefined;
  posthogHost: string;
  posthogProjectId: string;
  exportLookbackDays: number;
}

export interface ValidatedMixpanelImportParams extends CommonValidatedParams {
  source: "mixpanel";
  mixpanelRegion: MixpanelRegion;
  mixpanelProjectId: string;
  mixpanelTimezone: string;
  noProfiles: boolean;
}

export type ValidatedImportParams = ValidatedPostHogImportParams | ValidatedMixpanelImportParams;

export interface PreparedBatch {
  index: number;
  batchRunId: string;
  fromDay: string;
  toDay: string;
  dayCount: number;
}

/** The profile phase of a Mixpanel run, after its event batches. */
export interface PreparedProfiles {
  index: number;
  batchRunId: string;
  /** Last day of the run, where every profile row goes. */
  snapshotDay: string;
  /** Fetch only profiles seen on or after this day. Null: all of them. */
  sinceDay: string | null;
}

/** Where the paging of one profile result stands, as `fetch-profiles` reports it. */
export interface ProfileFetchProgress {
  nextPage: number;
  sessionId: string | null;
  pageSize: number;
  total: number;
  fetched: number;
}

export interface ParsedStageReport {
  status: "staged" | "empty";
  chunks: number;
  totalInputRows: number;
  acceptedEdges: number;
  hasRevenueCatEvents: boolean;
  /** Per-reason counts of what did not become a row or an edge. Mixpanel reports carry them. */
  details?: StageDetails;
}

export interface StageDetails {
  discarded: Record<string, number>;
  rejected: Record<string, number>;
  droppedEdges: Record<string, number>;
  deduplicatedEdges: number;
  /** Event rows dropped as identical repeats inside a batch (#265). */
  repeatedRows: number;
  insertIdMissing: number;
}

export interface ImportPlan {
  status: "planned" | "noop";
  runId: string;
  days: string[];
  pendingChunks: number;
  skippedChunks: number;
}

const COMMON_PARAM_KEYS = [
  "action",
  "source",
  "runId",
  "projectId",
  "privacy",
  "fromDay",
  "toDay",
  "batchDays",
  "noWatermark",
  "retentionDays",
  "now",
];
/** A param of the other source is unknown, not ignored. */
const PARAM_KEYS: Record<ImportSource, ReadonlySet<string>> = {
  posthog: new Set([...COMMON_PARAM_KEYS, "posthogHost", "posthogProjectId", "exportLookbackDays"]),
  mixpanel: new Set([
    ...COMMON_PARAM_KEYS,
    "mixpanelRegion",
    "mixpanelProjectId",
    "mixpanelTimezone",
    "noProfiles",
  ]),
};
const PRIVACY_KEYS = new Set(["collectIp", "collectUserAgent", "stripUrlQuery"]);
const RUN_ID = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const SCOPE_TOKEN = /^[A-Za-z0-9_.-]{1,64}$/;
const MIXPANEL_PROJECT_ID = /^\d{1,20}$/;
/** Shape only. `prepare-run` checks the name against the container's timezone data. */
const TIMEZONE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A single batch spans at most 30 target UTC days. */
export const MAX_BATCH_PLAN_DAYS = 31;
export const DEFAULT_BATCH_DAYS = 5;
export const DEFAULT_EXPORT_LOOKBACK_DAYS = 1;

/**
 * HTTP 429 from Mixpanel is a wait, not a failure: 60 exports per hour is less than a year of
 * 5-day batches. The sleep is never shorter than this, however small `Retry-After` is.
 */
export const RATE_LIMIT_SLEEP_SECONDS = 15 * 60;
/** Cap on `Retry-After`. Half the 2-hour run lock, which is refreshed before every sleep. */
export const MAX_RATE_LIMIT_SLEEP_SECONDS = 60 * 60;
/** Max rate-limit waits per batch. For profiles, per page: reading one resets the count. */
export const MAX_RATE_LIMIT_WAITS = 8;
/** Times the profile phase starts over with a new Mixpanel session before it gives up. */
export const MAX_PROFILE_RESTARTS = 2;

/** Canonical step-name builders shared by `ImportWorkflow` and CLI progress parsing/tests. */
export const IMPORT_STEP_NAMES = {
  prepareRun: "prepare-run",
  verify: "verify",
  cleanupRun: "cleanup-run",
  stopContainer: "stop container",
} as const;

export function batchTag(index: number): string {
  return `b${String(index).padStart(3, "0")}`;
}

export function exportStartStepName(tag: string, restart = 0): string {
  return restart === 0 ? `export-start ${tag}` : `export-start ${tag} r${restart}`;
}

export function exportStatusStepName(tag: string, restart: number, poll: number): string {
  const suffix = restart === 0 ? "" : ` r${restart}`;
  return `export-status ${tag}${suffix} p${poll}`;
}

export function exportWaitStepName(tag: string, restart: number, poll: number): string {
  const suffix = restart === 0 ? "" : ` r${restart}`;
  return `export-wait ${tag}${suffix} p${poll}`;
}

export function stageStepName(tag: string, restart = 0): string {
  return restart === 0 ? `stage ${tag}` : `stage ${tag} r${restart}`;
}

export function mixpanelStageStepName(tag: string, wait = 0): string {
  return wait === 0 ? `stage ${tag}` : `stage ${tag} w${wait}`;
}

export function rateLimitWaitStepName(tag: string, wait: number): string {
  return `rate-limit-wait ${tag} w${wait}`;
}

export function fetchProfilesStepName(
  tag: string,
  restart: number,
  page: number,
  wait = 0,
): string {
  const attempt = restart === 0 ? "" : ` r${restart}`;
  return `fetch-profiles ${tag}${attempt} p${page}${wait === 0 ? "" : ` w${wait}`}`;
}

export function stageProfilesStepName(tag: string): string {
  return `stage-profiles ${tag}`;
}

export function profileMarkerStepName(tag: string): string {
  return `profile-marker ${tag}`;
}

export function planStepName(tag: string, wait = 0): string {
  return wait === 0 ? `plan ${tag}` : `plan ${tag} w${wait}`;
}

export function refreshLockStepName(tag: string, suffix: string): string {
  return `refresh-lock ${tag} ${suffix}`;
}

export function leaseWaitStepName(tag: string, wait: number): string {
  return `lease-wait ${tag} w${wait}`;
}

export function loadStepName(tag: string, day: string): string {
  return `load ${tag} ${day}`;
}

export function finalizeStepName(tag: string): string {
  return `finalize ${tag}`;
}

export function watermarkStepName(tag: string): string {
  return `watermark ${tag}`;
}

function isRealCalendarDay(raw: unknown): raw is string {
  if (typeof raw !== "string" || !DAY.test(raw)) return false;
  const [y, m, d] = raw.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function validatePostHogHostParam(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error("posthogHost must be a non-empty https:// URL");
  }
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("posthogHost must be a valid https:// URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("posthogHost must use https://");
  }
  if (parsed.username || parsed.password) {
    throw new Error("posthogHost must not contain embedded credentials");
  }
  return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname);
}

function validatePostHogOrigin(
  p: Record<string, unknown>,
): Pick<ValidatedPostHogImportParams, "posthogHost" | "posthogProjectId" | "exportLookbackDays"> {
  const posthogHost = validatePostHogHostParam(p.posthogHost);
  if (typeof p.posthogProjectId !== "string" || !SCOPE_TOKEN.test(p.posthogProjectId)) {
    throw new Error("posthogProjectId must be 1-64 safe characters");
  }
  const exportLookbackDays = p.exportLookbackDays ?? DEFAULT_EXPORT_LOOKBACK_DAYS;
  if (
    typeof exportLookbackDays !== "number" ||
    !Number.isInteger(exportLookbackDays) ||
    exportLookbackDays < 0 ||
    exportLookbackDays > 30
  ) {
    throw new Error("exportLookbackDays must be an integer between 0 and 30");
  }
  return { posthogHost, posthogProjectId: p.posthogProjectId, exportLookbackDays };
}

function validateMixpanelOrigin(
  p: Record<string, unknown>,
): Pick<
  ValidatedMixpanelImportParams,
  "source" | "mixpanelRegion" | "mixpanelProjectId" | "mixpanelTimezone" | "noProfiles"
> {
  const mixpanelRegion = MIXPANEL_REGIONS.find((r) => r === p.mixpanelRegion);
  if (!mixpanelRegion) {
    throw new Error(`mixpanelRegion must be one of: ${MIXPANEL_REGIONS.join(", ")}`);
  }
  if (typeof p.mixpanelProjectId !== "string" || !MIXPANEL_PROJECT_ID.test(p.mixpanelProjectId)) {
    throw new Error("mixpanelProjectId must be a string of digits");
  }
  const mixpanelTimezone = p.mixpanelTimezone ?? "UTC";
  if (
    typeof mixpanelTimezone !== "string" ||
    mixpanelTimezone.length > 64 ||
    !TIMEZONE.test(mixpanelTimezone)
  ) {
    throw new Error("mixpanelTimezone must be an IANA timezone name");
  }
  if (p.noProfiles !== undefined && typeof p.noProfiles !== "boolean") {
    throw new Error("noProfiles must be a boolean");
  }
  return {
    source: "mixpanel",
    mixpanelRegion,
    mixpanelProjectId: p.mixpanelProjectId,
    mixpanelTimezone,
    noProfiles: p.noProfiles === true,
  };
}

export function validateImportParams(params: unknown, eventTimestamp: Date): ValidatedImportParams {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw new Error("params must be an object");
  }
  const p = params as Record<string, unknown>;
  const source = p.source ?? "posthog";
  if (source !== "posthog" && source !== "mixpanel") {
    throw new Error('source must be "posthog" or "mixpanel"');
  }
  const unknown = Object.keys(p).filter((k) => !PARAM_KEYS[source].has(k));
  if (unknown.length > 0) throw new Error(`unknown params: ${unknown.join(", ")}`);

  const action = p.action ?? "import";
  if (action !== "import" && action !== "verify") {
    throw new Error('action must be "import" or "verify"');
  }
  if (typeof p.runId !== "string" || !RUN_ID.test(p.runId) || p.runId.includes("..")) {
    throw new Error("runId must be 1-100 safe characters (letters, digits, '_', '.', '-')");
  }
  const origin = source === "mixpanel" ? validateMixpanelOrigin(p) : validatePostHogOrigin(p);
  if (typeof p.projectId !== "string" || !SCOPE_TOKEN.test(p.projectId)) {
    throw new Error("projectId must be 1-64 safe characters");
  }

  let privacy: ImportPrivacyParams = {
    collectIp: false,
    collectUserAgent: true,
    stripUrlQuery: false,
  };
  if (p.privacy !== undefined) {
    if (typeof p.privacy !== "object" || p.privacy === null || Array.isArray(p.privacy)) {
      throw new Error("privacy must be an object");
    }
    const pr = p.privacy as Record<string, unknown>;
    const badKeys = Object.keys(pr).filter((k) => !PRIVACY_KEYS.has(k));
    if (badKeys.length > 0) throw new Error(`unknown privacy keys: ${badKeys.join(", ")}`);
    for (const key of PRIVACY_KEYS) {
      if (pr[key] !== undefined && typeof pr[key] !== "boolean") {
        throw new Error(`privacy.${key} must be a boolean`);
      }
    }
    privacy = {
      collectIp: pr.collectIp === true,
      collectUserAgent: pr.collectUserAgent !== false,
      stripUrlQuery: pr.stripUrlQuery === true,
    };
  }

  if (p.fromDay !== undefined && !isRealCalendarDay(p.fromDay)) {
    throw new Error("fromDay must be a valid YYYY-MM-DD UTC date");
  }
  if (p.toDay !== undefined && !isRealCalendarDay(p.toDay)) {
    throw new Error("toDay must be a valid YYYY-MM-DD UTC date");
  }
  if (typeof p.fromDay === "string" && typeof p.toDay === "string" && p.fromDay > p.toDay) {
    throw new Error("fromDay must be on or before toDay");
  }

  const batchDays = p.batchDays ?? DEFAULT_BATCH_DAYS;
  if (!Number.isInteger(batchDays) || (batchDays as number) < 1 || (batchDays as number) > 30) {
    throw new Error("batchDays must be an integer between 1 and 30");
  }
  if (p.noWatermark !== undefined && typeof p.noWatermark !== "boolean") {
    throw new Error("noWatermark must be a boolean");
  }
  if (p.retentionDays !== undefined) {
    if (!Number.isInteger(p.retentionDays) || (p.retentionDays as number) < 1) {
      throw new Error("retentionDays must be an integer of at least 1");
    }
  }
  const rawNow = p.now ?? eventTimestamp.toISOString();
  if (typeof rawNow !== "string" || Number.isNaN(Date.parse(rawNow))) {
    throw new Error("now must be a valid ISO 8601 timestamp");
  }
  // Normalize to full UTC ISO 8601 (`...Z`) so Python's strict timezone-aware parser accepts it.
  const now = new Date(rawNow).toISOString();

  return {
    action,
    runId: p.runId,
    ...origin,
    projectId: p.projectId,
    privacy,
    ...(typeof p.fromDay === "string" ? { fromDay: p.fromDay } : {}),
    ...(typeof p.toDay === "string" ? { toDay: p.toDay } : {}),
    batchDays: batchDays as number,
    noWatermark: p.noWatermark === true,
    ...(p.retentionDays !== undefined ? { retentionDays: p.retentionDays as number } : {}),
    now,
  };
}

/**
 * Why this run cannot start with the secrets the Worker has, or null. Never quotes a secret.
 * Checking a Mixpanel import needs none.
 */
export function importSecretProblem(
  params: ValidatedImportParams,
  env: {
    readonly POSTHOG_API_KEY?: string | undefined;
    readonly MIXPANEL_SERVICE_ACCOUNT?: string | undefined;
  },
): string | null {
  const missing = (name: string) => `${name} secret is not configured on hapsu-jobs`;
  if (params.source !== "mixpanel") {
    return env.POSTHOG_API_KEY?.trim() ? null : missing("POSTHOG_API_KEY");
  }
  if (params.action === "verify") return null;
  const pair = env.MIXPANEL_SERVICE_ACCOUNT?.trim();
  if (!pair) return missing("MIXPANEL_SERVICE_ACCOUNT");
  try {
    parseMixpanelServiceAccount(pair);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

function appendPrivacyFlags(args: string[], privacy: ImportPrivacyParams): void {
  if (privacy.collectIp) args.push("--collect-ip");
  if (!privacy.collectUserAgent) args.push("--no-user-agent");
  if (privacy.stripUrlQuery) args.push("--strip-query-string");
}

/** The flags that name the source project, as `stage/cli.ts` `parseScope` reads them. */
function originFlags(params: ValidatedImportParams): string[] {
  return params.source === "mixpanel"
    ? [
        "--source",
        "mixpanel",
        "--mixpanel-region",
        params.mixpanelRegion,
        "--mixpanel-project",
        params.mixpanelProjectId,
      ]
    : ["--posthog-host", params.posthogHost, "--posthog-project", params.posthogProjectId];
}

/** Marks a command so the container passes it the credential of the import's own source. */
function nodeStage(source: ImportSource | undefined, job: string, args: string[]): JobCommand {
  return { runner: "node-stage", job, args, ...(source === "mixpanel" ? { source } : {}) };
}

/** PostHog exports run as a job on PostHog's side. Mixpanel streams its export inside `stage`. */
function requirePostHog(params: ValidatedImportParams, job: string): ValidatedPostHogImportParams {
  if (params.source === "mixpanel") throw new Error(`${job} does not apply to a Mixpanel import`);
  return params;
}

export function stagePrepareRunCommand(params: ValidatedImportParams, owner: string): JobCommand {
  const args = [
    "--mode",
    params.action,
    "--run-id",
    params.runId,
    "--owner",
    owner,
    ...originFlags(params),
    "--project",
    params.projectId,
    "--now",
    params.now,
  ];
  if (params.fromDay) args.push("--from", params.fromDay);
  if (params.toDay) args.push("--to", params.toDay);
  if (params.retentionDays !== undefined) {
    args.push("--retention-days", String(params.retentionDays));
  }
  if (params.source === "mixpanel") args.push("--mixpanel-timezone", params.mixpanelTimezone);
  if (params.action === "import") {
    args.push("--batch-days", String(params.batchDays));
    if (params.source !== "mixpanel") {
      args.push("--export-lookback-days", String(params.exportLookbackDays));
    }
    if (params.noWatermark) args.push("--no-watermark");
    if (params.source === "mixpanel" && params.noProfiles) args.push("--no-profiles");
    appendPrivacyFlags(args, params.privacy);
  }
  return nodeStage(params.source, "prepare-run", args);
}

export function stageRefreshLockCommand(owner: string, source?: ImportSource): JobCommand {
  return nodeStage(source, "refresh-lock", ["--owner", owner]);
}

export function stageCleanupRunCommand(
  runId: string,
  owner: string,
  options: { lockOnly?: boolean; source?: ImportSource | undefined } = {},
): JobCommand {
  const args = ["--run-id", runId, "--owner", owner];
  if (options.lockOnly) args.push("--lock-only");
  return nodeStage(options.source, "cleanup-run", args);
}

export function stageExportStartCommand(
  params: ValidatedImportParams,
  batch: Pick<PreparedBatch, "fromDay" | "toDay">,
): JobCommand {
  const posthog = requirePostHog(params, "export-start");
  return nodeStage(undefined, "export-start", [
    ...originFlags(posthog),
    "--from",
    batch.fromDay,
    "--to",
    batch.toDay,
    "--export-lookback-days",
    String(posthog.exportLookbackDays),
  ]);
}

export function stageExportStatusCommand(
  params: ValidatedImportParams,
  exportIds: readonly string[],
  owner: string,
): JobCommand {
  return nodeStage(undefined, "export-status", [
    ...originFlags(requirePostHog(params, "export-status")),
    "--export-ids",
    exportIds.join(","),
    "--owner",
    owner,
  ]);
}

/** Stages one batch. `exportIds` are the finished PostHog exports; Mixpanel has none. */
export function stageBatchCommand(
  params: ValidatedImportParams,
  batch: Pick<PreparedBatch, "batchRunId" | "fromDay" | "toDay">,
  exportIds: readonly string[],
  owner: string,
): JobCommand {
  const args = [
    "--run-id",
    batch.batchRunId,
    "--owner",
    owner,
    ...originFlags(params),
    "--project",
    params.projectId,
    "--from",
    batch.fromDay,
    "--to",
    batch.toDay,
    ...(params.source === "mixpanel"
      ? ["--mixpanel-timezone", params.mixpanelTimezone]
      : ["--export-ids", exportIds.join(",")]),
    "--now",
    params.now,
  ];
  if (params.retentionDays !== undefined) {
    args.push("--retention-days", String(params.retentionDays));
  }
  appendPrivacyFlags(args, params.privacy);
  return nodeStage(params.source, "stage", args);
}

/** Mixpanel's profile API has no PostHog counterpart. */
function requireMixpanel(
  params: ValidatedImportParams,
  job: string,
): ValidatedMixpanelImportParams {
  if (params.source !== "mixpanel") throw new Error(`${job} applies only to a Mixpanel import`);
  return params;
}

/** Reads the next pages. Without `from`, starts a new result at page 0. */
export function stageFetchProfilesCommand(
  params: ValidatedImportParams,
  profiles: PreparedProfiles,
  from: ProfileFetchProgress | null,
  owner: string,
): JobCommand {
  const mixpanel = requireMixpanel(params, "fetch-profiles");
  const args = [
    "--run-id",
    profiles.batchRunId,
    "--owner",
    owner,
    ...originFlags(mixpanel),
    "--mixpanel-timezone",
    mixpanel.mixpanelTimezone,
    "--project",
    mixpanel.projectId,
    "--snapshot-day",
    profiles.snapshotDay,
  ];
  if (profiles.sinceDay) args.push("--since", profiles.sinceDay);
  if (from) {
    args.push(
      "--page",
      String(from.nextPage),
      // One argument, because Mixpanel chooses the ID and it could start with a dash.
      `--session-id=${from.sessionId ?? ""}`,
      "--page-size",
      String(from.pageSize),
      "--total",
      String(from.total),
      "--fetched",
      String(from.fetched),
    );
  }
  appendPrivacyFlags(args, mixpanel.privacy);
  return nodeStage("mixpanel", "fetch-profiles", args);
}

export function stageProfilesCommand(
  params: ValidatedImportParams,
  profiles: PreparedProfiles,
  fetched: number,
  owner: string,
): JobCommand {
  const mixpanel = requireMixpanel(params, "stage-profiles");
  const args = [
    "--run-id",
    profiles.batchRunId,
    "--owner",
    owner,
    ...originFlags(mixpanel),
    "--project",
    mixpanel.projectId,
    "--snapshot-day",
    profiles.snapshotDay,
    "--fetched",
    String(fetched),
    "--now",
    mixpanel.now,
  ];
  if (mixpanel.retentionDays !== undefined) {
    args.push("--retention-days", String(mixpanel.retentionDays));
  }
  appendPrivacyFlags(args, mixpanel.privacy);
  return nodeStage("mixpanel", "stage-profiles", args);
}

export function stageAdvanceProfileMarkerCommand(
  params: ValidatedImportParams,
  profiles: PreparedProfiles,
  owner: string,
): JobCommand {
  const mixpanel = requireMixpanel(params, "advance-profile-marker");
  return nodeStage("mixpanel", "advance-profile-marker", [
    "--run-id",
    mixpanel.runId,
    "--owner",
    owner,
    ...originFlags(mixpanel),
    "--project",
    mixpanel.projectId,
    "--snapshot-day",
    profiles.snapshotDay,
    "--now",
    mixpanel.now,
  ]);
}

export function stageAdvanceWatermarkCommand(
  params: ValidatedImportParams,
  coveredFromDay: string,
  completedThroughDay: string,
  owner: string,
): JobCommand {
  return nodeStage(params.source, "advance-watermark", [
    "--run-id",
    params.runId,
    "--owner",
    owner,
    ...originFlags(params),
    "--project",
    params.projectId,
    "--covered-from",
    coveredFromDay,
    "--completed-through",
    completedThroughDay,
    "--now",
    params.now,
  ]);
}

export function stageVerifyCommand(params: ValidatedImportParams, owner: string): JobCommand {
  const args = [
    "--run-id",
    params.runId,
    "--owner",
    owner,
    ...originFlags(params),
    "--project",
    params.projectId,
    "--now",
    params.now,
  ];
  if (params.fromDay) args.push("--from", params.fromDay);
  if (params.toDay) args.push("--to", params.toDay);
  if (params.retentionDays !== undefined) {
    args.push("--retention-days", String(params.retentionDays));
  }
  return nodeStage(params.source, "verify", args);
}

export function importPlanCommand(
  batchRunId: string,
  params: Pick<ValidatedImportParams, "retentionDays" | "now">,
  owner: string,
): JobCommand {
  const args = [
    "plan",
    "--run-id",
    batchRunId,
    "--owner",
    owner,
    "--now",
    params.now,
    "--keep-lease-on-noop",
  ];
  if (params.retentionDays !== undefined) {
    args.push("--retention-days", String(params.retentionDays));
  }
  return { job: "import", args };
}

export function importLoadCommand(
  batchRunId: string,
  params: Pick<ValidatedImportParams, "retentionDays" | "now">,
  day: string,
  owner: string,
): JobCommand {
  const args = [
    "load",
    "--run-id",
    batchRunId,
    "--day",
    day,
    "--owner",
    owner,
    "--now",
    params.now,
  ];
  if (params.retentionDays !== undefined) {
    args.push("--retention-days", String(params.retentionDays));
  }
  return { job: "import", args };
}

export function importFinalizeCommand(batchRunId: string, owner: string): JobCommand {
  return { job: "import", args: ["finalize", "--run-id", batchRunId, "--owner", owner] };
}

export function importReleaseCommand(owner: string): JobCommand {
  return { job: "import", args: ["release", "--owner", owner] };
}

export function parsePreparedBatches(report: JobReport): {
  status: "ready" | "up_to_date";
  fromDay: string | null;
  toDay: string | null;
  batches: PreparedBatch[];
  /** Absent when the run imports no profiles. Without it, `ready` always has a batch. */
  profiles?: PreparedProfiles;
  watermark: Json | null;
} {
  const status = report.status;
  if (status !== "ready" && status !== "up_to_date") {
    throw new Error(`unexpected prepare-run status: ${String(status)}`);
  }
  const watermark = report.watermark ?? null;
  if (status === "up_to_date") {
    return { status: "up_to_date", fromDay: null, toDay: null, batches: [], watermark };
  }
  const profiles = report.profiles === undefined ? null : parsePreparedProfiles(report.profiles);
  const fromDay =
    typeof report.from_day === "string" && DAY.test(report.from_day) ? report.from_day : null;
  const toDay = typeof report.to_day === "string" && DAY.test(report.to_day) ? report.to_day : null;
  const rawBatches = report.batches;
  if (!Array.isArray(rawBatches) || (rawBatches.length === 0 && !profiles)) {
    throw new Error("prepare-run ready report is missing batches array");
  }
  const batches: PreparedBatch[] = [];
  for (const item of rawBatches) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("prepare-run batch entry must be an object");
    }
    const obj = item as Record<string, Json>;
    if (
      typeof obj.index !== "number" ||
      !Number.isInteger(obj.index) ||
      obj.index < 1 ||
      typeof obj.batch_run_id !== "string" ||
      !RUN_ID.test(obj.batch_run_id) ||
      typeof obj.from_day !== "string" ||
      !DAY.test(obj.from_day) ||
      typeof obj.to_day !== "string" ||
      !DAY.test(obj.to_day) ||
      typeof obj.day_count !== "number" ||
      !Number.isInteger(obj.day_count) ||
      obj.day_count < 1
    ) {
      throw new Error("prepare-run batch entry has invalid fields");
    }
    batches.push({
      index: obj.index,
      batchRunId: obj.batch_run_id,
      fromDay: obj.from_day,
      toDay: obj.to_day,
      dayCount: obj.day_count,
    });
  }
  return {
    status: "ready",
    fromDay,
    toDay,
    batches,
    ...(profiles ? { profiles } : {}),
    watermark,
  };
}

function parsePreparedProfiles(raw: Json | undefined): PreparedProfiles {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const { index, batch_run_id: batchRunId, snapshot_day: snapshotDay, since_day: since } = obj;
  const sinceDay = since ?? null;
  if (
    typeof index !== "number" ||
    !Number.isInteger(index) ||
    index < 1 ||
    typeof batchRunId !== "string" ||
    !RUN_ID.test(batchRunId) ||
    typeof snapshotDay !== "string" ||
    !DAY.test(snapshotDay) ||
    (sinceDay !== null && (typeof sinceDay !== "string" || !DAY.test(sinceDay)))
  ) {
    throw new Error("prepare-run profiles entry has invalid fields");
  }
  return { index, batchRunId, snapshotDay, sinceDay };
}

/**
 * Reads the position out of a `fetch-profiles` report, successful or `rate_limited`. Strict, since
 * a wrong one would skip profiles. Null: no page has been read yet.
 */
export function parseProfileProgress(report: JobReport): ProfileFetchProgress | null {
  const count = (key: string): number => {
    const value = report[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw new Error(`fetch-profiles report has invalid ${key}: ${String(value)}`);
    }
    return value;
  };
  const nextPage = count("next_page");
  if (nextPage === 0) return null;
  const sessionId = report.session_id ?? null;
  if (sessionId !== null && typeof sessionId !== "string") {
    throw new Error("fetch-profiles report has an invalid session_id");
  }
  return {
    nextPage,
    sessionId,
    pageSize: count("page_size"),
    total: count("total"),
    fetched: count("fetched"),
  };
}

/**
 * Strictly validates a `stage` step result so a malformed or truncated report can never be
 * misclassified as an empty batch and silently advance the watermark past unloaded days.
 */
export function parseStageReport(
  stepResult: Pick<JobStepResult, "report" | "reportTruncated">,
): ParsedStageReport {
  if (stepResult.reportTruncated) {
    throw new Error("stage report was truncated; cannot determine staged chunks safely");
  }
  const { report } = stepResult;
  const status = report.status;
  if (status !== "staged" && status !== "empty") {
    throw new Error(`unexpected stage report status: ${String(status)}`);
  }
  const chunks = report.chunks;
  if (typeof chunks !== "number" || !Number.isInteger(chunks) || chunks < 0) {
    throw new Error(`stage report has invalid chunks count: ${String(chunks)}`);
  }
  const totalInputRows = report.total_input_rows;
  if (
    typeof totalInputRows !== "number" ||
    !Number.isInteger(totalInputRows) ||
    totalInputRows < 0
  ) {
    throw new Error(`stage report has invalid total_input_rows: ${String(totalInputRows)}`);
  }
  if (status === "staged" && chunks === 0) {
    throw new Error('stage report has status "staged" with 0 chunks');
  }
  if (status === "empty" && chunks !== 0) {
    throw new Error(`stage report has status "empty" with ${chunks} chunk(s)`);
  }
  if (
    report.has_revenuecat_events !== undefined &&
    typeof report.has_revenuecat_events !== "boolean"
  ) {
    throw new Error("stage report has invalid has_revenuecat_events flag");
  }
  if (
    report.accepted_edges !== undefined &&
    (typeof report.accepted_edges !== "number" ||
      !Number.isInteger(report.accepted_edges) ||
      report.accepted_edges < 0)
  ) {
    throw new Error(
      `stage report has invalid accepted_edges count: ${String(report.accepted_edges)}`,
    );
  }
  return {
    status,
    chunks,
    totalInputRows,
    acceptedEdges: typeof report.accepted_edges === "number" ? report.accepted_edges : 0,
    hasRevenueCatEvents: report.has_revenuecat_events === true,
    ...(report.rejected !== undefined ? { details: parseStageDetails(report) } : {}),
  };
}

function parseStageDetails(report: JobReport): StageDetails {
  const counts = (value: Json | undefined): Record<string, number> =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).filter((e): e is [string, number] => typeof e[1] === "number"),
        )
      : {};
  const count = (value: Json | undefined) => (typeof value === "number" ? value : 0);
  return {
    discarded: counts(report.discarded),
    rejected: counts(report.rejected),
    droppedEdges: counts(report.dropped_edges),
    deduplicatedEdges: count(report.deduplicated_edges),
    repeatedRows: count(report.repeated_rows),
    insertIdMissing: count(report.insert_id_missing),
  };
}

/** What became of the profiles that were fetched. */
export function parseProfileStageReport(
  stepResult: Pick<JobStepResult, "report" | "reportTruncated">,
): {
  status: "staged" | "empty";
  duplicates: number;
  rejected: Record<string, number>;
  discarded: Record<string, number>;
} {
  const { status } = parseStageReport(stepResult);
  const { rejected, discarded } = parseStageDetails(stepResult.report);
  const duplicates = stepResult.report.duplicate_profiles;
  return {
    status,
    duplicates: typeof duplicates === "number" ? duplicates : 0,
    rejected,
    discarded,
  };
}

/** Adds one batch's details to the run's totals. */
export function addStageDetails(a: StageDetails | undefined, b: StageDetails): StageDetails {
  if (!a) return b;
  const sum = (x: Record<string, number>, y: Record<string, number>) => {
    const out = { ...x };
    for (const [key, n] of Object.entries(y)) out[key] = (out[key] ?? 0) + n;
    return out;
  };
  return {
    discarded: sum(a.discarded, b.discarded),
    rejected: sum(a.rejected, b.rejected),
    droppedEdges: sum(a.droppedEdges, b.droppedEdges),
    deduplicatedEdges: a.deduplicatedEdges + b.deduplicatedEdges,
    repeatedRows: a.repeatedRows + b.repeatedRows,
    insertIdMissing: a.insertIdMissing + b.insertIdMissing,
  };
}

/** Seconds to sleep after a `rate_limited` report: `Retry-After`, within the bounds above. */
export function rateLimitSleepSeconds(report: JobReport): number {
  const asked = typeof report.retry_after_seconds === "number" ? report.retry_after_seconds : 0;
  return Math.min(Math.max(asked, RATE_LIMIT_SLEEP_SECONDS), MAX_RATE_LIMIT_SLEEP_SECONDS);
}

export function parseImportPlan(
  report: JobReport,
  batch?: Pick<PreparedBatch, "fromDay" | "toDay">,
): ImportPlan {
  const status = report.status;
  if (status !== "planned" && status !== "noop") {
    throw new Error(`unexpected import plan status: ${String(status)}`);
  }
  const runId = typeof report.run_id === "string" ? report.run_id : "";
  const rawDays = report.days;
  if (!Array.isArray(rawDays) || !rawDays.every((d) => typeof d === "string" && DAY.test(d))) {
    throw new Error("import plan report has invalid days array");
  }
  const days = rawDays as string[];
  if (days.length > MAX_BATCH_PLAN_DAYS) {
    throw new Error(
      `import plan has ${days.length} days, exceeding batch limit ${MAX_BATCH_PLAN_DAYS}`,
    );
  }
  if (batch) {
    for (const day of days) {
      if (day < batch.fromDay || day > batch.toDay) {
        throw new Error(
          `import plan day ${day} falls outside batch range ${batch.fromDay}..${batch.toDay}`,
        );
      }
    }
  }
  return {
    status,
    runId,
    days,
    pendingChunks: typeof report.pending_chunks === "number" ? report.pending_chunks : 0,
    skippedChunks: typeof report.skipped_chunks === "number" ? report.skipped_chunks : 0,
  };
}

export function parseExportIds(report: JobReport): string[] {
  const raw = report.export_ids;
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    !raw.every((id) => typeof id === "string" && id.trim().length > 0)
  ) {
    throw new Error("export-start report is missing export_ids");
  }
  return raw as string[];
}
