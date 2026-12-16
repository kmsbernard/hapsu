/**
 * Container-side Node stager CLI (`stage.mjs`) executed inside `ImportContainer` by
 * `ImportWorkflow` (brief 6.9, docs/designs/remote-posthog-import.md and
 * docs/designs/remote-mixpanel-import.md).
 *
 * Contract (identical to Python `hapsu-jobs` in `apps/jobs/src/jobs.ts`):
 * - Prints exactly ONE single-line JSON report on stdout (`{ ok: boolean, ... }`).
 * - Exits 0 on success (`ok: true`), 1 on job failure (`ok: false, error_code`), or
 *   2 on configuration / usage errors.
 * - Keeps stdout/stderr compact (no per-part or per-chunk progress spam) because
 *   `container.exec().output()` buffers both streams in Durable Object memory.
 * - Scrubs all secrets (`POSTHOG_API_KEY`, every form of `MIXPANEL_SERVICE_ACCOUNT`,
 *   `HAPSU_CATALOG_TOKEN`, R2 keys, URIs, account ID) before writing stdout.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { parseArgs } from "node:util";
import { createGunzip, gzipSync } from "node:zlib";
import { NORMALIZATION_VERSION } from "@hapsu/core";
import {
  type ObjectStore,
  R2Store,
  r2CredentialsFromToken,
  StoreError,
} from "../../../../../packages/cli/src/gdpr/store.ts";
import {
  MixpanelClient,
  MixpanelExportError,
  validateMixpanelProjectId,
} from "../../../../../packages/cli/src/import/mixpanel-client.ts";
import { mixpanelStampWhere } from "../../../../../packages/cli/src/import/mixpanel-filter.ts";
import {
  FIRST_PROFILE_PAGE,
  fetchProfilePages,
  mixpanelProfileStageSource,
  PROFILE_IDLE_TIMEOUT_MS,
  PROFILE_STAGING_RESERVE_MS,
  type ProfileFetchResult,
  type ProfilePosition,
  type ProfileRowRecord,
} from "../../../../../packages/cli/src/import/mixpanel-profiles.ts";
import {
  mixpanelSecretForms,
  parseMixpanelServiceAccount,
} from "../../../../../packages/cli/src/import/mixpanel-secret.ts";
import {
  MIXPANEL_STREAM_OPTIONS,
  mixpanelStageSource,
  TimezoneMismatchError,
} from "../../../../../packages/cli/src/import/mixpanel-source.ts";
import {
  assertPublicPostHogHost,
  normalizePostHogHost,
  PENDING_EXPORT_STATUSES,
  PostHogClient,
  PostHogExportError,
  PostHogHostUnreachableError,
  validatePostHogProjectId,
} from "../../../../../packages/cli/src/import/posthog-client.ts";
import {
  beginProfileSnapshot,
  completeProfileSnapshot,
  listProfileBaselineDays,
  planProfiles,
  readProfileBaseline,
  readProfileMarker,
  readProfilePending,
  writeProfileBaseline,
} from "../../../../../packages/cli/src/import/profile-state.ts";
import {
  acquireRunLock,
  IMPORT_STAGING_SUBPREFIX,
  type ImportPrivacySnapshot,
  type ImportScope,
  isRevenueCatEventName,
  MIXPANEL_REGIONS,
  type MixpanelImportScope,
  readVerifyDayBaseline,
  refreshRunLock,
  releaseRunLock,
  scopeHash,
  verifyDayPrefix,
  verifyReportKey,
  writeImportProfile,
  writeMixpanelImportProfile,
  writeVerifyDayBaseline,
} from "../../../../../packages/cli/src/import/scope.ts";
import { ImportStager } from "../../../../../packages/cli/src/import/stage.ts";
import {
  queryHapsuEventCountsByDay,
  queryHapsuImportedCopies,
  queryHapsuProfileCounts,
  reconcileCounts,
  reconcileProfiles,
  VerifyQueryError,
} from "../../../../../packages/cli/src/import/verify.ts";
import {
  advanceWatermark,
  readWatermark,
} from "../../../../../packages/cli/src/import/watermark.ts";
import {
  addUtcDays,
  allowedDayWindow,
  DEFAULT_BATCH_DAYS,
  DEFAULT_EXPORT_LOOKBACK_DAYS,
  DEFAULT_IMPORT_PREFIX,
  DEFAULT_RETENTION_DAYS,
  estimateImportRunSteps,
  exportSupersetRange,
  isStagingKeyForRun,
  MAX_ESTIMATED_IMPORT_STEPS,
  MAX_EXPORT_WINDOW_DAYS,
  MAX_FUTURE_NOW_SKEW_MS,
  MIXPANEL_EXPORT_LOOKAHEAD_DAYS,
  MIXPANEL_EXPORT_LOOKBACK_DAYS,
  maxUtcDay,
  minUtcDay,
  parseUtcDay,
  splitIntoExportWindows,
  splitIntoTargetBatches,
  targetBatchRunId,
  validateImportProjectId,
  validateImportRunId,
  validateRequestedRange,
} from "../../../../../packages/cli/src/import/window.ts";
import { UsageError } from "../../../../../packages/cli/src/io.ts";
import {
  describeNetworkError,
  NetworkRetryError,
  redactSecrets,
} from "../../../../../packages/cli/src/net.ts";
import {
  INSERT_ID_MISSING_NOTE,
  isKnownTimezone,
  MixpanelProjectTimezone,
} from "../../../../ingest/src/adapters/mixpanel/stored.ts";
import { normalizeStoredMixpanelProfile } from "../../../../ingest/src/adapters/mixpanel/stored-profile.ts";
import { BasinSqlClient } from "../../../../mcp/src/sql/basin.ts";
import type { QueryEngine } from "../../../../mcp/src/sql/engine.ts";
import { FileObjectStore } from "./file-store.ts";

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_CONFIG = 2;

const BASIN_CATALOG_URI_RE =
  /^https:\/\/[^/]+\/([0-9a-f]{32})\/([a-z0-9][a-z0-9-]{1,61}[a-z0-9])\/?$/;
const BASIN_WAREHOUSE_RE = /^([0-9a-f]{32})_([a-z0-9][a-z0-9-]{1,61}[a-z0-9])$/;
const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const AUTH_HTTP_STATUSES = new Set([401, 403]);

export const STAGE_HELP = `Usage:
  stage <subcommand> [options]

Subcommands:
  prepare-run        Validate args, acquire run lock, sweep stale staging orphans, save profile
  refresh-lock       Verify lock ownership and extend the server-side run lock TTL
  cleanup-run        Sweep staged objects for a run and release its run lock
  export-start       Start PostHog file download batch export(s) for one target batch
  export-status      Check status of PostHog export run ID(s) (exit 0 while pending)
  stage              Stream the export, normalize/sort, upload staging chunks & per-day verify files
  fetch-profiles     Read the next pages of Mixpanel user profiles into staged row files
  stage-profiles     Sort those rows, upload staging chunks & the profile verify file
  advance-profile-marker  Record that a profile snapshot is loaded
  advance-watermark  Contiguously advance the R2 import watermark
  verify             Compare source counts vs Basin SQL using per-day R2 baselines

Every subcommand that names a source project takes --source posthog (default) with
--posthog-host and --posthog-project, or --source mixpanel with --mixpanel-region and
--mixpanel-project. Mixpanel has no export-start or export-status: stage requests and
streams the export itself.
`;

export interface StageStores {
  readonly root: ObjectStore;
  readonly staging: ObjectStore;
  readonly accountId: string;
  readonly bucket: string;
}

export interface StageCliDeps {
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => Date;
  readonly openStores?: (env: Record<string, string | undefined>) => Promise<StageStores>;
  readonly createPostHogClient?: (cfg: {
    host: string;
    projectId: string;
    apiKey: string;
    fetch: typeof fetch;
    sleep: (ms: number) => Promise<void>;
  }) => PostHogClient;
  readonly createQueryEngine?: (cfg: {
    accountId: string;
    bucket: string;
    token: string;
    fetch: typeof fetch;
  }) => QueryEngine;
  readonly stdout?: (text: string) => void;
}

class StageJobError extends Error {
  override name = "StageJobError";
  readonly errorCode: string;
  readonly exitCode: number;
  readonly extra: Record<string, unknown>;

  constructor(
    message: string,
    errorCode: string,
    options: { readonly exitCode?: number; readonly extra?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.errorCode = errorCode;
    this.exitCode = options.exitCode ?? EXIT_FAILED;
    this.extra = options.extra ?? {};
  }
}

export function collectEnvSecrets(env: Record<string, string | undefined>): string[] {
  const secrets: string[] = [];
  for (const name of [
    "POSTHOG_API_KEY",
    "HAPSU_CATALOG_TOKEN",
    "HAPSU_CATALOG_URI",
    "HAPSU_CATALOG_WAREHOUSE",
    "HAPSU_R2_ACCESS_KEY_ID",
    "HAPSU_R2_SECRET_ACCESS_KEY",
  ]) {
    const v = env[name]?.trim();
    if (v) secrets.push(v);
  }
  const warehouse = env.HAPSU_CATALOG_WAREHOUSE?.trim() ?? "";
  const acctFromWarehouse = /^([0-9a-f]{32})_/.exec(warehouse)?.[1];
  if (acctFromWarehouse) secrets.push(acctFromWarehouse);
  const uri = env.HAPSU_CATALOG_URI?.trim() ?? "";
  const acctFromUri = BASIN_CATALOG_URI_RE.exec(uri)?.[1];
  if (acctFromUri) secrets.push(acctFromUri);
  secrets.push(...mixpanelSecretForms(env.MIXPANEL_SERVICE_ACCOUNT));
  return secrets;
}

export function parseCatalogCoords(env: Record<string, string | undefined>): {
  readonly accountId: string;
  readonly bucket: string;
} {
  const uri = (env.HAPSU_CATALOG_URI ?? "").trim();
  const uriMatch = BASIN_CATALOG_URI_RE.exec(uri);
  if (uriMatch?.[1] && uriMatch[2]) {
    return { accountId: uriMatch[1], bucket: uriMatch[2] };
  }
  const warehouse = (env.HAPSU_CATALOG_WAREHOUSE ?? "").trim();
  const whMatch = BASIN_WAREHOUSE_RE.exec(warehouse);
  if (whMatch?.[1] && whMatch[2]) {
    return { accountId: whMatch[1], bucket: whMatch[2] };
  }
  throw new StageJobError(
    "HAPSU_CATALOG_URI (https://<host>/<account>/<bucket>) or HAPSU_CATALOG_WAREHOUSE (<account>_<bucket>) is required",
    "config_error",
    { exitCode: EXIT_CONFIG },
  );
}

async function defaultOpenStores(
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch,
  sleepFn: (ms: number) => Promise<void>,
  secrets: string[],
): Promise<StageStores> {
  const baseDir = env.HAPSU_IMPORT_BASE_DIR?.trim();
  if (baseDir) {
    return {
      root: new FileObjectStore(baseDir),
      staging: new FileObjectStore(join(baseDir, "staging")),
      accountId: "00000000000000000000000000000000",
      bucket: "local-test-bucket",
    };
  }

  const { accountId, bucket } = parseCatalogCoords(env);
  const explicitKeyId = env.HAPSU_R2_ACCESS_KEY_ID?.trim();
  const explicitSecret = env.HAPSU_R2_SECRET_ACCESS_KEY?.trim();
  if (Boolean(explicitKeyId) !== Boolean(explicitSecret)) {
    throw new StageJobError(
      "set both HAPSU_R2_ACCESS_KEY_ID and HAPSU_R2_SECRET_ACCESS_KEY, or neither",
      "config_error",
      { exitCode: EXIT_CONFIG },
    );
  }
  let credentials: { readonly accessKeyId: string; readonly secretAccessKey: string };
  if (explicitKeyId && explicitSecret) {
    credentials = { accessKeyId: explicitKeyId, secretAccessKey: explicitSecret };
  } else {
    const token = env.HAPSU_CATALOG_TOKEN?.trim();
    if (!token) {
      throw new StageJobError("HAPSU_CATALOG_TOKEN is not set", "config_error", {
        exitCode: EXIT_CONFIG,
      });
    }
    credentials = await r2CredentialsFromToken(token, accountId, fetchImpl, { sleep: sleepFn });
    secrets.push(credentials.accessKeyId, credentials.secretAccessKey);
  }

  const retry = { sleep: sleepFn };
  const root = new R2Store({
    accountId,
    bucket,
    prefix: DEFAULT_IMPORT_PREFIX,
    credentials,
    fetch: fetchImpl,
    retry,
  });
  const staging = new R2Store({
    accountId,
    bucket,
    prefix: `${DEFAULT_IMPORT_PREFIX}${IMPORT_STAGING_SUBPREFIX}`,
    credentials,
    fetch: fetchImpl,
    retry,
  });
  return { root, staging, accountId, bucket };
}

function resolvePostHogHost(
  raw: string | undefined,
  env: Record<string, string | undefined>,
): string {
  const allowLocal = env.HAPSU_ALLOW_LOCAL_POSTHOG === "1";
  return allowLocal ? normalizePostHogHost(raw) : assertPublicPostHogHost(raw);
}

/** The flags that name the project an import reads from. */
const SOURCE_FLAGS = {
  source: { type: "string" },
  "posthog-host": { type: "string" },
  "posthog-project": { type: "string" },
  "mixpanel-region": { type: "string" },
  "mixpanel-project": { type: "string" },
} as const;

/** The import scope of one command. A flag of the other source is an error, never ignored. */
function parseScope(
  flags: { readonly [K in keyof typeof SOURCE_FLAGS]?: string | undefined },
  hapsuProjectId: string,
  env: Record<string, string | undefined>,
): ImportScope {
  const source = flags.source ?? "posthog";
  if (source !== "posthog" && source !== "mixpanel") {
    throw new UsageError(`invalid --source "${source}": expected "posthog" or "mixpanel"`);
  }
  const foreign = Object.keys(flags).find((name) =>
    name.startsWith(source === "mixpanel" ? "posthog-" : "mixpanel-"),
  );
  if (foreign) throw new UsageError(`--${foreign} does not apply to --source ${source}`);
  if (source === "mixpanel") {
    const region = MIXPANEL_REGIONS.find((r) => r === flags["mixpanel-region"]);
    if (!region) {
      throw new UsageError(
        `invalid --mixpanel-region "${flags["mixpanel-region"] ?? ""}": expected ${MIXPANEL_REGIONS.join(", ")}`,
      );
    }
    return {
      source,
      mixpanelRegion: region,
      mixpanelProjectId: validateMixpanelProjectId(
        requireStringFlag(flags["mixpanel-project"], "--mixpanel-project"),
      ),
      hapsuProjectId,
    };
  }
  return {
    posthogHost: resolvePostHogHost(flags["posthog-host"], env),
    posthogProjectId: validatePostHogProjectId(
      requireStringFlag(flags["posthog-project"], "--posthog-project"),
    ),
    hapsuProjectId,
  };
}

/** `--mixpanel-timezone`, checked against the zones this Node build knows. */
function parseMixpanelTimezone(raw: string | undefined): string {
  const zone = raw?.trim() || "UTC";
  if (!isKnownTimezone(zone)) {
    throw new UsageError(`invalid --mixpanel-timezone "${zone}": expected an IANA timezone name`);
  }
  return zone;
}

async function assertRunLockHeld(root: ObjectStore, owner: string, nowFn: () => Date) {
  const res = await refreshRunLock(root, { owner, now: nowFn() });
  if (!res.refreshed) {
    const detail = res.holder
      ? `now held by ${res.holder.run_id} (owner ${res.holder.owner}) until ${res.holder.expires_at}`
      : `reason: ${res.reason}`;
    throw new StageJobError(
      `import run lock for owner "${owner}" was lost (${detail})`,
      "run_lock_lost",
      {
        extra: {
          lock_reason: res.reason,
          ...(res.holder ? { lock: res.holder } : {}),
        },
      },
    );
  }
  return res.lock;
}

function requirePostHogApiKey(env: Record<string, string | undefined>): string {
  const key = env.POSTHOG_API_KEY?.trim();
  if (!key) {
    throw new StageJobError(
      "POSTHOG_API_KEY secret is not configured on hapsu-jobs",
      "config_error",
      { exitCode: EXIT_CONFIG },
    );
  }
  return key;
}

function requireMixpanelServiceAccount(env: Record<string, string | undefined>): string {
  const raw = env.MIXPANEL_SERVICE_ACCOUNT?.trim();
  if (!raw) {
    throw new StageJobError(
      "MIXPANEL_SERVICE_ACCOUNT secret is not configured on hapsu-jobs",
      "config_error",
      { exitCode: EXIT_CONFIG },
    );
  }
  try {
    return parseMixpanelServiceAccount(raw);
  } catch (err) {
    throw new StageJobError((err as Error).message, "config_error", { exitCode: EXIT_CONFIG });
  }
}

function parseReferenceNow(raw: string | undefined, nowFn: () => Date): Date {
  const wallNow = nowFn();
  if (!raw) return wallNow;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new StageJobError(
      `invalid --now "${raw}": expected ISO 8601 UTC timestamp`,
      "config_error",
      {
        exitCode: EXIT_CONFIG,
      },
    );
  }
  if (parsed.getTime() > wallNow.getTime() + MAX_FUTURE_NOW_SKEW_MS) {
    throw new StageJobError(
      `--now (${raw}) is in the future; reference clock cannot be ahead of current UTC time`,
      "config_error",
      { exitCode: EXIT_CONFIG },
    );
  }
  return parsed;
}

function parsePositiveIntFlag(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new StageJobError(`invalid ${name} "${raw}": expected positive integer`, "config_error", {
      exitCode: EXIT_CONFIG,
    });
  }
  return n;
}

function parseNonNegativeIntFlag(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new StageJobError(
      `invalid ${name} "${raw}": expected non-negative integer`,
      "config_error",
      { exitCode: EXIT_CONFIG },
    );
  }
  return n;
}

function requireStringFlag(raw: string | undefined, name: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) {
    throw new StageJobError(`missing required flag ${name}`, "config_error", {
      exitCode: EXIT_CONFIG,
    });
  }
  return trimmed;
}

function parseExportIds(raw: string | undefined): string[] {
  const value = requireStringFlag(raw, "--export-ids");
  const ids = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length === 0) {
    throw new StageJobError("--export-ids must contain at least one export ID", "config_error", {
      exitCode: EXIT_CONFIG,
    });
  }
  return ids;
}

function parsePrivacyFlags(flags: {
  readonly "collect-ip"?: boolean;
  readonly "no-user-agent"?: boolean;
  readonly "strip-query-string"?: boolean;
}): ImportPrivacySnapshot {
  return {
    collectIp: flags["collect-ip"] === true,
    collectUserAgent: flags["no-user-agent"] !== true,
    stripUrlQuery: flags["strip-query-string"] === true,
  };
}

function extractDayCounts(
  dayEventMap: ReadonlyMap<string, number>,
  day: string,
): Record<string, number> {
  const prefix = `${day}\0`;
  const out: Record<string, number> = {};
  for (const [k, v] of dayEventMap) {
    if (k.startsWith(prefix)) {
      out[k.slice(prefix.length)] = v;
    }
  }
  return out;
}

function enumerateDays(fromDay: string, toDay: string): string[] {
  const days: string[] = [];
  let cursor = fromDay;
  while (cursor <= toDay) {
    days.push(cursor);
    cursor = addUtcDays(cursor, 1);
  }
  return days;
}

/** No connection was made. In `prepare-run` the host is most likely wrong. */
const CONNECT_FAILURE = /ENOTFOUND|ECONNREFUSED|EHOSTUNREACH/i;
const TLS_FAILURE = /ERR_TLS|certificate/i;
const NETWORK_FAILURE =
  /network|timeout|timed out|fetch failed|terminated|socket hang up|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_/i;

/**
 * REL-5: a connection failure is final only in `prepare-run`, where it points at a wrong host.
 * Every later step runs after the hosts have answered once, so there it is an outage.
 */
function isTransientNetworkText(message: string, sub: string | undefined): boolean {
  if (TLS_FAILURE.test(message)) return false;
  if (CONNECT_FAILURE.test(message)) return sub !== "prepare-run";
  return NETWORK_FAILURE.test(message);
}

const MIXPANEL_ERROR_CODES = {
  transient: "transient",
  rate_limited: "rate_limited",
  auth: "mixpanel_auth",
  unreachable: "mixpanel_host_unreachable",
  session_lost: "profiles_restart",
  failed: "export_failed",
} as const;

function classifyThrownError(
  err: unknown,
  sub: string | undefined,
): {
  readonly exitCode: number;
  readonly errorCode: string;
  readonly message: string;
  readonly extra: Record<string, unknown>;
} {
  if (err instanceof StageJobError) {
    return {
      exitCode: err.exitCode,
      errorCode: err.errorCode,
      message: err.message,
      extra: err.extra,
    };
  }
  if (err instanceof PostHogHostUnreachableError) {
    return {
      exitCode: EXIT_FAILED,
      errorCode: "posthog_host_unreachable",
      message: err.message,
      extra: {},
    };
  }
  if (
    err instanceof TypeError &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string" &&
    (err as { code: string }).code.startsWith("ERR_PARSE_ARGS_")
  ) {
    return { exitCode: EXIT_CONFIG, errorCode: "config_error", message: err.message, extra: {} };
  }
  if (err instanceof UsageError) {
    return { exitCode: EXIT_CONFIG, errorCode: "config_error", message: err.message, extra: {} };
  }
  if (err instanceof MixpanelExportError) {
    return {
      exitCode: EXIT_FAILED,
      errorCode: MIXPANEL_ERROR_CODES[err.kind],
      message: err.message,
      extra: {
        ...(err.status !== undefined ? { http_status: err.status } : {}),
        ...(err.retryAfterMs !== undefined
          ? { retry_after_seconds: Math.ceil(err.retryAfterMs / 1_000) }
          : {}),
      },
    };
  }
  if (err instanceof TimezoneMismatchError) {
    return {
      exitCode: EXIT_FAILED,
      errorCode: "timezone_mismatch",
      message: err.message,
      extra: { rows_ahead: err.rowsAhead, rows_checked: err.rowsWithBothStamps },
    };
  }
  if (err instanceof PostHogExportError) {
    if (err.status !== undefined && AUTH_HTTP_STATUSES.has(err.status)) {
      return {
        exitCode: EXIT_FAILED,
        errorCode: "posthog_auth",
        message: err.message,
        extra: { http_status: err.status },
      };
    }
    if (err.restartRequired) {
      return {
        exitCode: EXIT_FAILED,
        errorCode: "export_restart_required",
        message: err.message,
        extra: {
          ...(err.status !== undefined ? { http_status: err.status } : {}),
          ...(err.exportStatus ? { export_status: err.exportStatus } : {}),
        },
      };
    }
    if (err.exportStatus) {
      return {
        exitCode: EXIT_FAILED,
        errorCode: "export_failed",
        message: err.message,
        extra: {
          ...(err.status !== undefined ? { http_status: err.status } : {}),
          export_status: err.exportStatus,
        },
      };
    }
    if (
      (err.status !== undefined && TRANSIENT_HTTP_STATUSES.has(err.status)) ||
      err.status === undefined
    ) {
      const unreachable =
        TLS_FAILURE.test(err.message) ||
        (sub === "prepare-run" && CONNECT_FAILURE.test(err.message));
      return {
        exitCode: EXIT_FAILED,
        errorCode: unreachable ? "posthog_host_unreachable" : "transient",
        message: err.message,
        extra: {
          ...(err.status !== undefined ? { http_status: err.status } : {}),
        },
      };
    }
    return {
      exitCode: EXIT_FAILED,
      errorCode: "export_failed",
      message: err.message,
      extra: { http_status: err.status },
    };
  }
  if (err instanceof NetworkRetryError) {
    return { exitCode: EXIT_FAILED, errorCode: "transient", message: err.message, extra: {} };
  }
  if (err instanceof StoreError) {
    const transient =
      /HTTP (408|429|5\d\d)/i.test(err.message) || isTransientNetworkText(err.message, sub);
    return {
      exitCode: EXIT_FAILED,
      errorCode: transient ? "transient" : "store_error",
      message: err.message,
      extra: {},
    };
  }
  if (err instanceof VerifyQueryError) {
    return {
      exitCode: EXIT_FAILED,
      errorCode: err.retryable ? "transient" : "error",
      message: err.message,
      extra: {},
    };
  }
  // `fetch` reports every network failure, including a connection lost mid-body, as a TypeError.
  if (err instanceof TypeError && /^(fetch failed|terminated)$/.test(err.message)) {
    const detail = describeNetworkError(err);
    return {
      exitCode: EXIT_FAILED,
      errorCode: isTransientNetworkText(detail, sub) ? "transient" : "error",
      message: detail,
      extra: {},
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : "";
  if (
    code === "Z_DATA_ERROR" ||
    code === "Z_BUF_ERROR" ||
    /incorrect header check|unexpected end of file|invalid block type/i.test(message)
  ) {
    return { exitCode: EXIT_FAILED, errorCode: "transient", message, extra: {} };
  }
  return { exitCode: EXIT_FAILED, errorCode: "error", message, extra: {} };
}

/** Staged files of finished profile rows. They never hold a profile as Mixpanel sent it. */
function profileRowsPrefix(batchRunId: string): string {
  return `${batchRunId}/profiles/`;
}

/** `scope`, for a command that only a Mixpanel import has. */
function requireMixpanelScope(scope: ImportScope, sub: string): MixpanelImportScope {
  if (scope.source !== "mixpanel") throw new UsageError(`${sub} needs --source mixpanel`);
  return scope;
}

/** The position flags of `fetch-profiles`, as the previous `fetch-profiles` reported it. */
const PROFILE_POSITION_FLAGS = {
  page: { type: "string" },
  "session-id": { type: "string" },
  "page-size": { type: "string" },
  total: { type: "string" },
  fetched: { type: "string" },
} as const;

function parseProfilePosition(
  flags: {
    readonly [K in keyof typeof PROFILE_POSITION_FLAGS]?: string | undefined;
  },
): ProfilePosition {
  const page = parseNonNegativeIntFlag(flags.page, 0, "--page");
  if (page === 0) return FIRST_PROFILE_PAGE;
  return {
    page,
    sessionId: requireStringFlag(flags["session-id"], "--session-id"),
    pageSize: parsePositiveIntFlag(
      requireStringFlag(flags["page-size"], "--page-size"),
      1,
      "--page-size",
    ),
    total: parsePositiveIntFlag(requireStringFlag(flags.total, "--total"), 1, "--total"),
    fetched: parsePositiveIntFlag(requireStringFlag(flags.fetched, "--fetched"), 1, "--fetched"),
  };
}

function sumCounts(counts: Readonly<Record<string, number>>): number {
  return Object.values(counts).reduce((a, b) => a + b, 0);
}

async function sweepStagingPrefix(
  stagingStore: ObjectStore,
  filter: (key: string) => boolean,
): Promise<number> {
  if (!stagingStore.list || !stagingStore.delete) return 0;
  const keys = await stagingStore.list("");
  let deleted = 0;
  for (const key of keys) {
    if (!filter(key)) continue;
    try {
      await stagingStore.delete(key);
      deleted++;
    } catch {
      // Best-effort orphan sweep
    }
  }
  return deleted;
}

/**
 * The container passes how much of the step attempt was left when it started this process
 * (`HAPSU_JOB_TIME_LEFT_MS`, src/container.ts), so the profile fetch can end its last request
 * in time to write its pages and report them (#292). Without it, only the step budget applies.
 */
export function profileDeadline(
  env: Record<string, string | undefined>,
  startedAt: number,
): { deadline?: number } {
  const raw = env.HAPSU_JOB_TIME_LEFT_MS;
  if (raw === undefined || !/^\d{1,12}$/.test(raw)) return {};
  return { deadline: startedAt + Number(raw) - PROFILE_STAGING_RESERVE_MS };
}

export async function runStageCli(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  deps: StageCliDeps = {},
): Promise<number> {
  const fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
  const sleepFn =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const nowFn = deps.now ?? (() => new Date());
  const startedAt = nowFn().getTime();
  const writeStdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const secrets = collectEnvSecrets(env);

  const emitJson = (payload: Record<string, unknown>) => {
    const raw = JSON.stringify(payload);
    writeStdout(`${redactSecrets(raw, secrets)}\n`);
  };

  const [sub, ...rest] = argv;
  if (!sub || sub === "-h" || sub === "--help") {
    writeStdout(STAGE_HELP);
    return EXIT_OK;
  }

  const openStores = () =>
    deps.openStores ? deps.openStores(env) : defaultOpenStores(env, fetchImpl, sleepFn, secrets);

  const makePostHogClient = (host: string, projectId: string): PostHogClient => {
    const apiKey = requirePostHogApiKey(env);
    return deps.createPostHogClient
      ? deps.createPostHogClient({ host, projectId, apiKey, fetch: fetchImpl, sleep: sleepFn })
      : new PostHogClient({ host, projectId, apiKey, fetch: fetchImpl, sleep: sleepFn });
  };

  const makeMixpanelClient = (
    scope: MixpanelImportScope,
    options: { readonly idleTimeoutMs?: number } = {},
  ): MixpanelClient =>
    new MixpanelClient({
      ...options,
      region: scope.mixpanelRegion,
      projectId: scope.mixpanelProjectId,
      serviceAccount: requireMixpanelServiceAccount(env),
      // Not `fetchImpl`: the global `fetch` hides a truncated gzip body (raw-http.ts).
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });

  try {
    switch (sub) {
      case "prepare-run": {
        const { values: flags } = parseArgs({
          args: rest,
          strict: true,
          options: {
            mode: { type: "string" },
            "run-id": { type: "string" },
            owner: { type: "string" },
            ...SOURCE_FLAGS,
            "mixpanel-timezone": { type: "string" },
            project: { type: "string" },
            from: { type: "string" },
            to: { type: "string" },
            "retention-days": { type: "string" },
            "batch-days": { type: "string" },
            "export-lookback-days": { type: "string" },
            "no-watermark": { type: "boolean" },
            "no-profiles": { type: "boolean" },
            now: { type: "string" },
            "collect-ip": { type: "boolean" },
            "no-user-agent": { type: "boolean" },
            "strip-query-string": { type: "boolean" },
          },
        });
        const mode = (flags.mode ?? "import").trim();
        if (mode !== "import" && mode !== "verify") {
          throw new UsageError(`invalid --mode "${mode}": expected "import" or "verify"`);
        }
        const runId = validateImportRunId(
          requireStringFlag(flags["run-id"], "--run-id"),
          "--run-id",
        );
        const owner = requireStringFlag(flags.owner, "--owner");
        const projectId = validateImportProjectId(requireStringFlag(flags.project, "--project"));
        const scope = parseScope(flags, projectId, env);
        const timezone = parseMixpanelTimezone(flags["mixpanel-timezone"]);
        const retentionDays = parsePositiveIntFlag(
          flags["retention-days"],
          DEFAULT_RETENTION_DAYS,
          "--retention-days",
        );
        const batchDays = parsePositiveIntFlag(
          flags["batch-days"],
          DEFAULT_BATCH_DAYS,
          "--batch-days",
        );
        if (mode === "import" && batchDays > 30) {
          throw new UsageError("--batch-days must be an integer between 1 and 30");
        }
        if (scope.source === "mixpanel" && flags["export-lookback-days"] !== undefined) {
          throw new UsageError("--export-lookback-days does not apply to --source mixpanel");
        }
        if (scope.source !== "mixpanel" && flags["no-profiles"]) {
          throw new UsageError("--no-profiles does not apply to --source posthog");
        }
        const exportLookbackDays = parseNonNegativeIntFlag(
          flags["export-lookback-days"],
          DEFAULT_EXPORT_LOOKBACK_DAYS,
          "--export-lookback-days",
        );
        if (exportLookbackDays > 30) {
          throw new UsageError("--export-lookback-days must be between 0 and 30");
        }
        const wallNow = nowFn();
        const refNow = parseReferenceNow(flags.now, () => wallNow);
        const window = allowedDayWindow(refNow, retentionDays);
        const privacy = parsePrivacyFlags(flags);
        const explicitFrom = flags.from ? parseUtcDay(flags.from, "--from") : undefined;
        const explicitTo = flags.to ? parseUtcDay(flags.to, "--to") : undefined;

        const stores = await openStores();
        const useWatermark = flags["no-watermark"] !== true;
        const wmSnap =
          useWatermark || mode === "verify" ? await readWatermark(stores.root, scope) : null;
        const existingWatermark = wmSnap?.watermark ?? null;

        if (mode === "verify") {
          if (explicitFrom && explicitTo) {
            validateRequestedRange(explicitFrom, explicitTo, window);
          } else if (explicitFrom) {
            validateRequestedRange(explicitFrom, window.latestClosedDay, window);
          } else if (explicitTo) {
            validateRequestedRange(window.earliestDay, explicitTo, window);
          }
          const lockResult = await acquireRunLock(stores.root, { owner, runId, now: wallNow });
          if (!lockResult.acquired) {
            throw new StageJobError(
              `another import run (${lockResult.holder.run_id}, owner ${lockResult.holder.owner}) holds the active run lock until ${lockResult.holder.expires_at}`,
              "run_locked",
              { extra: { lock: lockResult.holder } },
            );
          }
          emitJson({
            ok: true,
            job: "prepare-run",
            mode: "verify",
            status: "ready",
            run_id: runId,
            scope_hash: scopeHash(scope),
            window,
            watermark: existingWatermark,
          });
          return EXIT_OK;
        }

        // Validate range, batch plan, and step budget BEFORE acquiring lock or mutating R2.
        let fromDay = explicitFrom;
        let toDay = explicitTo;
        if (!fromDay) {
          if (existingWatermark) {
            fromDay = maxUtcDay(
              addUtcDays(existingWatermark.last_completed_day, 1),
              window.earliestDay,
            );
          } else {
            fromDay = window.earliestDay;
          }
        }
        if (!toDay) toDay = window.latestClosedDay;

        const hasEventDays = Boolean(explicitFrom) || !existingWatermark || fromDay <= toDay;
        const profilePlan =
          scope.source === "mixpanel" && !flags["no-profiles"]
            ? planProfiles({
                marker: await readProfileMarker(stores.root, scope),
                pending: await readProfilePending(stores.root, scope),
                hasEventDays,
                everything: Boolean(explicitFrom) || !useWatermark,
              })
            : null;

        if (!hasEventDays && !profilePlan) {
          emitJson({
            ok: true,
            job: "prepare-run",
            mode: "import",
            status: "up_to_date",
            run_id: runId,
            scope_hash: scopeHash(scope),
            swept_orphans: 0,
            window,
            watermark: existingWatermark,
            batches: [],
          });
          return EXIT_OK;
        }

        // Without event days only the snapshot day has to be a closed one.
        validateRequestedRange(hasEventDays ? fromDay : toDay, toDay, window);
        const batches = hasEventDays
          ? splitIntoTargetBatches(runId, fromDay, toDay, batchDays)
          : [];
        const profiles = profilePlan && {
          index: batches.length + 1,
          batchRunId: targetBatchRunId(runId, batches.length + 1),
          ...profilePlan,
        };
        // The one estimate the CLI also checks before it starts a run.
        const estimatedSteps = estimateImportRunSteps(
          scope.source === "mixpanel" ? "mixpanel" : "posthog",
          batches,
          Boolean(profiles),
        );
        if (estimatedSteps > MAX_ESTIMATED_IMPORT_STEPS) {
          throw new StageJobError(
            `estimated worst-case step count (${estimatedSteps}) exceeds ${MAX_ESTIMATED_IMPORT_STEPS} for ${batches.length} batches (${fromDay}..${toDay} at --batch-days ${batchDays}); increase --batch-days or split the range with --from/--to`,
            "step_budget_exceeded",
            {
              extra: {
                estimated_steps: estimatedSteps,
                max_steps: MAX_ESTIMATED_IMPORT_STEPS,
                batch_count: batches.length,
              },
            },
          );
        }

        const lockResult = await acquireRunLock(stores.root, { owner, runId, now: wallNow });
        if (!lockResult.acquired) {
          throw new StageJobError(
            `another import run (${lockResult.holder.run_id}, owner ${lockResult.holder.owner}) holds the active run lock until ${lockResult.holder.expires_at}`,
            "run_locked",
            { extra: { lock: lockResult.holder } },
          );
        }

        let sweptOrphans = 0;
        try {
          sweptOrphans = await sweepStagingPrefix(
            stores.staging,
            (key) => !isStagingKeyForRun(key, runId),
          );

          if (scope.source === "mixpanel") {
            await writeMixpanelImportProfile(stores.root, scope, {
              privacy,
              batch_days: batchDays,
              mixpanel_timezone: timezone,
              last_run_id: runId,
              updated_at: wallNow.toISOString(),
            });
            // From here on the watermark can pass this run's days, so the snapshot has to be
            // marked as owed before the first batch and not only when its own requests start.
            if (profiles) {
              await beginProfileSnapshot(stores.root, scope, {
                run_id: profiles.batchRunId,
                snapshot_day: toDay,
                full: profiles.sinceDay === null,
                started_at: wallNow.toISOString(),
              });
            }
          } else {
            await writeImportProfile(stores.root, scope, {
              privacy,
              batch_days: batchDays,
              export_lookback_days: exportLookbackDays,
              last_run_id: runId,
              updated_at: wallNow.toISOString(),
            });
          }
        } catch (err) {
          await releaseRunLock(stores.root, owner).catch(() => {});
          throw err;
        }

        emitJson({
          ok: true,
          job: "prepare-run",
          mode: "import",
          status: "ready",
          run_id: runId,
          batch_count: batches.length,
          from_day: hasEventDays ? fromDay : null,
          to_day: hasEventDays ? toDay : null,
          scope_hash: scopeHash(scope),
          swept_orphans: sweptOrphans,
          estimated_worst_case_steps: estimatedSteps,
          window,
          watermark: existingWatermark,
          batches: batches.map((b) => ({
            index: b.index,
            batch_run_id: b.batchRunId,
            from_day: b.fromDay,
            to_day: b.toDay,
            day_count: b.dayCount,
          })),
          ...(profiles
            ? {
                profiles: {
                  index: profiles.index,
                  batch_run_id: profiles.batchRunId,
                  snapshot_day: toDay,
                  since_day: profiles.sinceDay,
                },
              }
            : {}),
        });
        return EXIT_OK;
      }

      case "refresh-lock": {
        const { values: flags } = parseArgs({
          args: rest,
          strict: true,
          options: {
            owner: { type: "string" },
          },
        });
        const owner = requireStringFlag(flags.owner, "--owner");
        const stores = await openStores();
        const lock = await assertRunLockHeld(stores.root, owner, nowFn);
        emitJson({
          ok: true,
          job: "refresh-lock",
          status: "refreshed",
          lock,
        });
        return EXIT_OK;
      }

      case "cleanup-run": {
        const { values: flags } = parseArgs({
          args: rest,
          strict: true,
          options: {
            "run-id": { type: "string" },
            owner: { type: "string" },
            "lock-only": { type: "boolean" },
          },
        });
        const runId = validateImportRunId(
          requireStringFlag(flags["run-id"], "--run-id"),
          "--run-id",
        );
        const owner = requireStringFlag(flags.owner, "--owner");
        const lockOnly = flags["lock-only"] === true;
        const stores = await openStores();
        const sweptObjects = lockOnly
          ? 0
          : await sweepStagingPrefix(stores.staging, (key) => isStagingKeyForRun(key, runId));
        const lock = await releaseRunLock(stores.root, owner);
        emitJson({
          ok: true,
          job: "cleanup-run",
          status: "cleaned",
          run_id: runId,
          lock_only: lockOnly,
          swept_objects: sweptObjects,
          lock_released: lock.released,
          lock_reason: lock.reason,
        });
        return EXIT_OK;
      }

      case "export-start": {
        const { values: flags } = parseArgs({
          args: rest,
          strict: true,
          options: {
            "posthog-host": { type: "string" },
            "posthog-project": { type: "string" },
            from: { type: "string" },
            to: { type: "string" },
            "export-lookback-days": { type: "string" },
            "window-days": { type: "string" },
          },
        });
        const posthogHost = resolvePostHogHost(flags["posthog-host"], env);
        const posthogProjectId = validatePostHogProjectId(
          requireStringFlag(flags["posthog-project"], "--posthog-project"),
        );
        const fromDay = parseUtcDay(requireStringFlag(flags.from, "--from"), "--from");
        const toDay = parseUtcDay(requireStringFlag(flags.to, "--to"), "--to");
        const lookback = parseNonNegativeIntFlag(
          flags["export-lookback-days"],
          DEFAULT_EXPORT_LOOKBACK_DAYS,
          "--export-lookback-days",
        );
        const windowDays = parsePositiveIntFlag(
          flags["window-days"],
          MAX_EXPORT_WINDOW_DAYS,
          "--window-days",
        );
        const { exportFromDay, exportToDay } = exportSupersetRange(fromDay, toDay, lookback, 1);
        const windows = splitIntoExportWindows(exportFromDay, exportToDay, windowDays);
        const client = makePostHogClient(posthogHost, posthogProjectId);

        const exportRuns: {
          readonly id: string;
          readonly from_day: string;
          readonly to_day: string;
          readonly status: string;
        }[] = [];
        for (const win of windows) {
          const started = await client.startExport(win);
          exportRuns.push({
            id: started.id,
            from_day: win.fromDay,
            to_day: win.toDay,
            status: started.status,
          });
        }

        emitJson({
          ok: true,
          job: "export-start",
          status: "started",
          from_day: fromDay,
          to_day: toDay,
          export_ids: exportRuns.map((r) => r.id),
          export_runs: exportRuns,
        });
        return EXIT_OK;
      }

      case "export-status": {
        const { values: flags } = parseArgs({
          args: rest,
          strict: true,
          options: {
            "posthog-host": { type: "string" },
            "posthog-project": { type: "string" },
            "export-ids": { type: "string" },
            owner: { type: "string" },
          },
        });
        const posthogHost = resolvePostHogHost(flags["posthog-host"], env);
        const posthogProjectId = validatePostHogProjectId(
          requireStringFlag(flags["posthog-project"], "--posthog-project"),
        );
        const exportIds = parseExportIds(flags["export-ids"]);
        const owner = flags.owner?.trim();
        if (owner) {
          const stores = await openStores();
          await assertRunLockHeld(stores.root, owner, nowFn);
        }
        const client = makePostHogClient(posthogHost, posthogProjectId);

        const runs: {
          readonly id: string;
          readonly status: string;
          readonly files: number;
          readonly records_completed: number | null;
        }[] = [];
        let anyPending = false;

        for (const id of exportIds) {
          const run = await client.getExport(id);
          runs.push({
            id: run.id,
            status: run.status,
            files: run.files.length,
            records_completed: run.recordsCompleted,
          });
          if (run.status === "Completed") continue;
          if (PENDING_EXPORT_STATUSES.has(run.status)) {
            anyPending = true;
            continue;
          }
          const detail = run.errorDetail ? `: ${run.errorDetail}` : "";
          const restartable =
            run.status === "FailedRetryable" ||
            run.status === "Expired" ||
            run.status === "TimedOut";
          throw new StageJobError(
            `PostHog export ${run.id} ended with status "${run.status}"${detail}`,
            restartable ? "export_restart_required" : "export_failed",
            { extra: { export_id: run.id, export_status: run.status } },
          );
        }

        emitJson({
          ok: true,
          job: "export-status",
          status: anyPending ? "pending" : "completed",
          runs,
        });
        return EXIT_OK;
      }

      case "stage": {
        const { values: flags } = parseArgs({
          args: rest,
          strict: true,
          options: {
            "run-id": { type: "string" },
            owner: { type: "string" },
            ...SOURCE_FLAGS,
            "mixpanel-timezone": { type: "string" },
            project: { type: "string" },
            from: { type: "string" },
            to: { type: "string" },
            "export-ids": { type: "string" },
            now: { type: "string" },
            "retention-days": { type: "string" },
            "collect-ip": { type: "boolean" },
            "no-user-agent": { type: "boolean" },
            "strip-query-string": { type: "boolean" },
          },
        });
        const batchRunId = validateImportRunId(
          requireStringFlag(flags["run-id"], "--run-id"),
          "--run-id",
        );
        const owner = requireStringFlag(flags.owner, "--owner");
        const projectId = validateImportProjectId(requireStringFlag(flags.project, "--project"));
        const scope = parseScope(flags, projectId, env);
        const timezone = parseMixpanelTimezone(flags["mixpanel-timezone"]);
        const fromDay = parseUtcDay(requireStringFlag(flags.from, "--from"), "--from");
        const toDay = parseUtcDay(requireStringFlag(flags.to, "--to"), "--to");
        if (scope.source === "mixpanel" && flags["export-ids"] !== undefined) {
          throw new UsageError("--export-ids does not apply to --source mixpanel");
        }
        const exportIds = scope.source === "mixpanel" ? [] : parseExportIds(flags["export-ids"]);
        const retentionDays = parsePositiveIntFlag(
          flags["retention-days"],
          DEFAULT_RETENTION_DAYS,
          "--retention-days",
        );
        const now = parseReferenceNow(flags.now, nowFn);
        const window = allowedDayWindow(now, retentionDays);
        validateRequestedRange(fromDay, toDay, window);
        const privacy = parsePrivacyFlags(flags);

        const stores = await openStores();
        await assertRunLockHeld(stores.root, owner, nowFn);
        // Built before any work, so a missing credential fails at once.
        const exporter =
          scope.source === "mixpanel"
            ? { source: scope.source, client: makeMixpanelClient(scope) }
            : {
                source: "posthog" as const,
                client: makePostHogClient(scope.posthogHost, scope.posthogProjectId),
              };
        const workDir = await mkdtemp(join(tmpdir(), "hapsu-stage-"));

        const stager = new ImportStager({
          runId: batchRunId,
          projectId,
          allowedWindow: window,
          filterRange: { fromDay, toDay },
          spoolParentDir: workDir,
          privacy,
          store: stores.staging,
          trackVerifyCounts: true,
          ...(exporter.source === "mixpanel"
            ? { source: mixpanelStageSource(timezone, new MixpanelProjectTimezone(timezone)) }
            : {}),
        });

        let totalParts = 0;
        let totalStreamedRows = 0;
        let stagingResult: Awaited<ReturnType<ImportStager["finalize"]>>;
        try {
          if (exporter.source === "mixpanel") {
            const range = exportSupersetRange(
              fromDay,
              toDay,
              MIXPANEL_EXPORT_LOOKBACK_DAYS,
              MIXPANEL_EXPORT_LOOKAHEAD_DAYS,
            );
            totalStreamedRows = await stager.addStream(
              // Only rows the batch can keep cross the wire; the stager still picks them (#268).
              exporter.client.exportEvents(
                range.exportFromDay,
                range.exportToDay,
                mixpanelStampWhere(fromDay, toDay),
              ),
              MIXPANEL_STREAM_OPTIONS,
            );
            totalParts = 1;
          } else {
            for (const exportId of exportIds) {
              const streamed = await exporter.client.streamExportParts(
                exportId,
                join(workDir, "parts"),
                async (localPath) => {
                  const rows = await stager.addFile(localPath);
                  await stager.flushSpoolBuffers();
                  return rows;
                },
              );
              totalParts += streamed.partsProcessed;
              totalStreamedRows += streamed.rowsRead;
            }
          }
          // Re-verify and extend lock right before finalizing manifest & verify baselines.
          await assertRunLockHeld(stores.root, owner, nowFn);
          stagingResult = await stager.finalize();
        } catch (err) {
          await stager.disposeSpool();
          await stager.cleanupUploaded().catch(() => {});
          throw err;
        } finally {
          await rm(workDir, { recursive: true, force: true }).catch(() => {});
        }

        // Write per-day verification baselines LAST (after manifest.json), for EVERY day in
        // `[fromDay, toDay]` including empty days so `--verify` coverage is unambiguous.
        let hasRevenueCatEvents = false;
        for (const key of stagingResult.acceptedCountsByDayEvent.keys()) {
          const sep = key.indexOf("\0");
          const evName = sep === -1 ? key : key.slice(sep + 1);
          if (isRevenueCatEventName(evName)) {
            hasRevenueCatEvents = true;
            break;
          }
        }

        const stagedAt = nowFn().toISOString();
        const targetDays = enumerateDays(fromDay, toDay);
        for (const day of targetDays) {
          await writeVerifyDayBaseline(stores.root, scope, {
            day,
            run_id: batchRunId,
            staged_at: stagedAt,
            normalizer_version: NORMALIZATION_VERSION,
            privacy,
            source_counts: extractDayCounts(stagingResult.sourceCountsByDayEvent, day),
            explained_loss: extractDayCounts(stagingResult.explainedLossByDayEvent, day),
            expected_distinct: extractDayCounts(stagingResult.expectedDistinctByDayEvent, day),
          });
        }

        const discardedTotal = sumCounts(stagingResult.counts.discarded);
        const rejectedTotal = sumCounts(stagingResult.counts.rejected);

        emitJson({
          ok: true,
          job: "stage",
          status: stagingResult.totalChunks > 0 ? "staged" : "empty",
          run_id: batchRunId,
          from_day: fromDay,
          to_day: toDay,
          parts_processed: totalParts,
          rows_streamed: totalStreamedRows,
          days: stagingResult.days,
          chunks: stagingResult.totalChunks,
          uploaded_bytes: stagingResult.uploadedBytes,
          total_input_rows: stagingResult.counts.totalInputRows,
          accepted_events: stagingResult.counts.acceptedEvents,
          accepted_edges: stagingResult.counts.acceptedEdges,
          discarded_total: discardedTotal,
          rejected_total: rejectedTotal,
          verify_days_written: targetDays.length,
          has_revenuecat_events: hasRevenueCatEvents,
          normalizer_version: NORMALIZATION_VERSION,
          ...(exporter.source === "mixpanel"
            ? {
                discarded: stagingResult.counts.discarded,
                rejected: stagingResult.counts.rejected,
                out_of_window: stagingResult.counts.outOfWindow,
                dropped_edges: stagingResult.counts.droppedEdges,
                deduplicated_edges: stagingResult.counts.deduplicatedEdges,
                repeated_rows: stagingResult.counts.repeatedRows,
                insert_id_missing: stagingResult.counts.notes[INSERT_ID_MISSING_NOTE] ?? 0,
              }
            : {}),
        });
        return EXIT_OK;
      }

      case "fetch-profiles": {
        const { values: flags } = parseArgs({
          args: rest,
          strict: true,
          options: {
            "run-id": { type: "string" },
            owner: { type: "string" },
            ...SOURCE_FLAGS,
            ...PROFILE_POSITION_FLAGS,
            "mixpanel-timezone": { type: "string" },
            project: { type: "string" },
            "snapshot-day": { type: "string" },
            since: { type: "string" },
            "collect-ip": { type: "boolean" },
            "no-user-agent": { type: "boolean" },
            "strip-query-string": { type: "boolean" },
          },
        });
        const batchRunId = validateImportRunId(
          requireStringFlag(flags["run-id"], "--run-id"),
          "--run-id",
        );
        const owner = requireStringFlag(flags.owner, "--owner");
        const projectId = validateImportProjectId(requireStringFlag(flags.project, "--project"));
        const scope = requireMixpanelScope(parseScope(flags, projectId, env), sub);
        const snapshotDay = parseUtcDay(
          requireStringFlag(flags["snapshot-day"], "--snapshot-day"),
          "--snapshot-day",
        );
        const from = parseProfilePosition(flags);
        const options = {
          projectId,
          snapshotDay,
          timezone: new MixpanelProjectTimezone(parseMixpanelTimezone(flags["mixpanel-timezone"])),
          privacy: parsePrivacyFlags(flags),
        };

        const client = makeMixpanelClient(scope, { idleTimeoutMs: PROFILE_IDLE_TIMEOUT_MS });
        const stores = await openStores();
        await assertRunLockHeld(stores.root, owner, nowFn);
        const prefix = profileRowsPrefix(batchRunId);
        if (from.page === 0) {
          // A new result never mixes with rows of an abandoned one, so this must not fail quietly.
          for (const key of (await stores.staging.list?.(prefix)) ?? []) {
            await stores.staging.delete?.(key);
          }
        }

        // One gzip member per page: only compressed, finished rows stay in memory.
        const pages: Buffer[] = [];
        const result: ProfileFetchResult = await fetchProfilePages({
          client,
          from,
          ...profileDeadline(env, startedAt),
          sinceDay: flags.since ? parseUtcDay(flags.since, "--since") : null,
          sleep: sleepFn,
          now: () => nowFn().getTime(),
          async onPage(profiles) {
            let lines = "";
            for (const profile of profiles) {
              const outcome = await normalizeStoredMixpanelProfile(profile, options);
              const record: ProfileRowRecord =
                outcome.kind === "row"
                  ? { row: outcome.row }
                  : outcome.kind === "rejected"
                    ? { rejected: outcome.reason }
                    : { discarded: outcome.reason };
              lines += `${JSON.stringify(record)}\n`;
            }
            if (lines) pages.push(gzipSync(lines));
          },
        });
        if (pages.length > 0) {
          await stores.staging.put(
            `${prefix}p${String(from.page).padStart(6, "0")}.jsonl.gz`,
            Buffer.concat(pages),
            { contentType: "application/gzip" },
          );
        }

        const { position, rateLimited } = result;
        const progress = {
          run_id: batchRunId,
          next_page: position.page,
          session_id: position.sessionId,
          page_size: position.pageSize,
          total: position.total,
          fetched: position.fetched,
        };
        if (rateLimited) {
          const { errorCode, extra } = classifyThrownError(rateLimited, sub);
          throw new StageJobError(rateLimited.message, errorCode, {
            extra: { ...extra, ...progress },
          });
        }
        emitJson({
          ok: true,
          job: sub,
          status: result.done ? "complete" : "partial",
          ...progress,
        });
        return EXIT_OK;
      }

      case "stage-profiles": {
        const { values: flags } = parseArgs({
          args: rest,
          strict: true,
          options: {
            "run-id": { type: "string" },
            owner: { type: "string" },
            ...SOURCE_FLAGS,
            project: { type: "string" },
            "snapshot-day": { type: "string" },
            fetched: { type: "string" },
            now: { type: "string" },
            "retention-days": { type: "string" },
            "collect-ip": { type: "boolean" },
            "no-user-agent": { type: "boolean" },
            "strip-query-string": { type: "boolean" },
          },
        });
        const batchRunId = validateImportRunId(
          requireStringFlag(flags["run-id"], "--run-id"),
          "--run-id",
        );
        const owner = requireStringFlag(flags.owner, "--owner");
        const projectId = validateImportProjectId(requireStringFlag(flags.project, "--project"));
        const scope = requireMixpanelScope(parseScope(flags, projectId, env), sub);
        const snapshotDay = parseUtcDay(
          requireStringFlag(flags["snapshot-day"], "--snapshot-day"),
          "--snapshot-day",
        );
        const fetched = parseNonNegativeIntFlag(
          requireStringFlag(flags.fetched, "--fetched"),
          0,
          "--fetched",
        );
        const window = allowedDayWindow(
          parseReferenceNow(flags.now, nowFn),
          parsePositiveIntFlag(flags["retention-days"], DEFAULT_RETENTION_DAYS, "--retention-days"),
        );
        validateRequestedRange(snapshotDay, snapshotDay, window);

        const stores = await openStores();
        await assertRunLockHeld(stores.root, owner, nowFn);
        const workDir = await mkdtemp(join(tmpdir(), "hapsu-stage-"));
        const stager = new ImportStager({
          runId: batchRunId,
          projectId,
          allowedWindow: window,
          filterRange: { fromDay: snapshotDay, toDay: snapshotDay },
          spoolParentDir: workDir,
          store: stores.staging,
          trackVerifyCounts: true,
          source: mixpanelProfileStageSource(snapshotDay),
        });
        let staged: Awaited<ReturnType<ImportStager["finalize"]>>;
        try {
          for (const key of (await stores.staging.list?.(profileRowsPrefix(batchRunId))) ?? []) {
            const file = await stores.staging.get(key);
            if (!file) continue;
            await stager.addStream(Readable.from([Buffer.from(file.data)]).pipe(createGunzip()), {
              invalidLine: (lineNo) => new Error(`${key}:${lineNo}: not a profile row`),
            });
          }
          if (stager.counts.totalInputRows !== fetched) {
            throw new StageJobError(
              `found ${stager.counts.totalInputRows} staged profiles, expected ${fetched}`,
              "profiles_incomplete",
            );
          }
          await assertRunLockHeld(stores.root, owner, nowFn);
          staged = await stager.finalize();
        } catch (err) {
          await stager.disposeSpool();
          await stager.cleanupUploaded().catch(() => {});
          throw err;
        } finally {
          await rm(workDir, { recursive: true, force: true }).catch(() => {});
        }

        await writeProfileBaseline(stores.root, scope, {
          day: snapshotDay,
          run_id: batchRunId,
          staged_at: nowFn().toISOString(),
          normalizer_version: NORMALIZATION_VERSION,
          privacy: parsePrivacyFlags(flags),
          source_counts: extractDayCounts(staged.sourceCountsByDayEvent, snapshotDay),
          explained_loss: extractDayCounts(staged.explainedLossByDayEvent, snapshotDay),
          expected_distinct: extractDayCounts(staged.expectedDistinctByDayEvent, snapshotDay),
        });
        emitJson({
          ok: true,
          job: sub,
          status: staged.totalChunks > 0 ? "staged" : "empty",
          run_id: batchRunId,
          snapshot_day: snapshotDay,
          chunks: staged.totalChunks,
          uploaded_bytes: staged.uploadedBytes,
          total_input_rows: staged.counts.totalInputRows,
          accepted_events: staged.counts.acceptedEvents,
          rejected: staged.counts.rejected,
          discarded: staged.counts.discarded,
          duplicate_profiles: staged.counts.collapsedRows,
          normalizer_version: NORMALIZATION_VERSION,
        });
        return EXIT_OK;
      }

      case "advance-profile-marker": {
        const { values: flags } = parseArgs({
          args: rest,
          strict: true,
          options: {
            "run-id": { type: "string" },
            owner: { type: "string" },
            ...SOURCE_FLAGS,
            project: { type: "string" },
            "snapshot-day": { type: "string" },
            now: { type: "string" },
          },
        });
        const runId = validateImportRunId(
          requireStringFlag(flags["run-id"], "--run-id"),
          "--run-id",
        );
        const owner = requireStringFlag(flags.owner, "--owner");
        const projectId = validateImportProjectId(requireStringFlag(flags.project, "--project"));
        const scope = requireMixpanelScope(parseScope(flags, projectId, env), sub);
        const snapshotDay = parseUtcDay(
          requireStringFlag(flags["snapshot-day"], "--snapshot-day"),
          "--snapshot-day",
        );
        const now = parseReferenceNow(flags.now, nowFn);
        const stores = await openStores();
        await assertRunLockHeld(stores.root, owner, nowFn);
        const marker = await completeProfileSnapshot(stores.root, scope, {
          snapshotDay,
          runId,
          now,
        });
        emitJson({ ok: true, job: sub, status: "advanced", marker });
        return EXIT_OK;
      }

      case "advance-watermark": {
        const { values: flags } = parseArgs({
          args: rest,
          strict: true,
          options: {
            "run-id": { type: "string" },
            owner: { type: "string" },
            ...SOURCE_FLAGS,
            project: { type: "string" },
            "covered-from": { type: "string" },
            "completed-through": { type: "string" },
            now: { type: "string" },
          },
        });
        const runId = validateImportRunId(
          requireStringFlag(flags["run-id"], "--run-id"),
          "--run-id",
        );
        const owner = requireStringFlag(flags.owner, "--owner");
        const projectId = validateImportProjectId(requireStringFlag(flags.project, "--project"));
        const scope = parseScope(flags, projectId, env);
        const coveredFromDay = parseUtcDay(
          requireStringFlag(flags["covered-from"], "--covered-from"),
          "--covered-from",
        );
        const completedThroughDay = parseUtcDay(
          requireStringFlag(flags["completed-through"], "--completed-through"),
          "--completed-through",
        );
        const now = parseReferenceNow(flags.now, nowFn);
        const stores = await openStores();
        await assertRunLockHeld(stores.root, owner, nowFn);
        const adv = await advanceWatermark(stores.root, {
          ...scope,
          coveredFromDay,
          completedThroughDay,
          runId,
          now,
        });
        emitJson({
          ok: true,
          job: "advance-watermark",
          status: adv.advanced ? "advanced" : "unchanged",
          advanced: adv.advanced,
          ...(adv.skippedReason ? { skipped_reason: adv.skippedReason } : {}),
          watermark: adv.watermark,
        });
        return EXIT_OK;
      }

      case "verify": {
        const { values: flags } = parseArgs({
          args: rest,
          strict: true,
          options: {
            "run-id": { type: "string" },
            owner: { type: "string" },
            ...SOURCE_FLAGS,
            project: { type: "string" },
            from: { type: "string" },
            to: { type: "string" },
            "retention-days": { type: "string" },
            namespace: { type: "string" },
            now: { type: "string" },
          },
        });
        const runId = validateImportRunId(
          requireStringFlag(flags["run-id"], "--run-id"),
          "--run-id",
        );
        const owner = flags.owner?.trim();
        const projectId = validateImportProjectId(requireStringFlag(flags.project, "--project"));
        const scope = parseScope(flags, projectId, env);
        const retentionDays = parsePositiveIntFlag(
          flags["retention-days"],
          DEFAULT_RETENTION_DAYS,
          "--retention-days",
        );
        const namespace = flags.namespace?.trim() || env.HAPSU_NAMESPACE?.trim() || "hapsu";
        const now = parseReferenceNow(flags.now, nowFn);
        const window = allowedDayWindow(now, retentionDays);

        const stores = await openStores();
        if (owner) {
          await assertRunLockHeld(stores.root, owner, nowFn);
        }
        const wmSnap = await readWatermark(stores.root, scope);
        const hash = scopeHash(scope);

        let fromDay = flags.from ? parseUtcDay(flags.from, "--from") : undefined;
        let toDay = flags.to ? parseUtcDay(flags.to, "--to") : undefined;

        const existingKeys =
          !fromDay || !toDay
            ? stores.root.list
              ? await stores.root.list(verifyDayPrefix(scope))
              : []
            : [];
        const existingDays = existingKeys
          .map((k) => /\/(\d{4}-\d{2}-\d{2})\.json$/.exec(k)?.[1])
          .filter((d): d is string => Boolean(d))
          .filter((d) => d >= window.earliestDay && d <= window.latestClosedDay)
          .sort();

        if (!flags.from && !flags.to && !wmSnap?.watermark && existingDays.length === 0) {
          throw new StageJobError(
            "nothing imported yet for this project scope (no watermark or per-day verify baselines found in the current retention window)",
            "nothing_imported",
            { extra: { scope_hash: hash, window } },
          );
        }

        if (!toDay) {
          if (wmSnap?.watermark) {
            toDay = minUtcDay(wmSnap.watermark.last_completed_day, window.latestClosedDay);
          } else if (existingDays.length > 0) {
            toDay = existingDays[existingDays.length - 1] as string;
          } else {
            toDay = window.latestClosedDay;
          }
        }
        if (!fromDay) {
          const eligibleDays = existingDays.filter((d) => d <= (toDay as string));
          fromDay = eligibleDays[0] ?? window.earliestDay;
        }

        // Clamp default range to active closed retention window so TTL-dropped days do not fail.
        if (!flags.from) fromDay = maxUtcDay(fromDay, window.earliestDay);
        if (!flags.to) toDay = minUtcDay(toDay, window.latestClosedDay);
        if (!flags.from && !flags.to && (toDay < window.earliestDay || fromDay > toDay)) {
          throw new StageJobError(
            "nothing imported within the active closed retention window to verify",
            "nothing_imported",
            { extra: { scope_hash: hash, window, watermark: wmSnap?.watermark ?? null } },
          );
        }
        validateRequestedRange(fromDay, toDay, window);

        const targetDays = enumerateDays(fromDay, toDay);
        const missingDays: string[] = [];
        const explainedLoss = new Map<string, number>();
        const expectedDistinct = new Map<string, number>();
        const stagedCounts = new Map<string, number>();

        for (const day of targetDays) {
          const baseline = await readVerifyDayBaseline(stores.root, scope, day);
          if (!baseline) {
            missingDays.push(day);
            continue;
          }
          for (const [ev, cnt] of Object.entries(baseline.source_counts)) {
            const k = `${day}\0${ev}`;
            stagedCounts.set(k, (stagedCounts.get(k) ?? 0) + cnt);
          }
          for (const [ev, cnt] of Object.entries(baseline.explained_loss)) {
            const k = `${day}\0${ev}`;
            explainedLoss.set(k, (explainedLoss.get(k) ?? 0) + cnt);
          }
          for (const [ev, cnt] of Object.entries(baseline.expected_distinct)) {
            const k = `${day}\0${ev}`;
            expectedDistinct.set(k, (expectedDistinct.get(k) ?? 0) + cnt);
          }
        }

        if (missingDays.length > 0) {
          throw new StageJobError(
            `missing per-day verify baseline(s) for ${missingDays.length} day(s) in ${fromDay}..${toDay} (first missing: ${missingDays[0]})`,
            "verify_baseline_missing",
            {
              extra: {
                from_day: fromDay,
                to_day: toDay,
                missing_days_count: missingDays.length,
                missing_days_sample: missingDays.slice(0, 30),
              },
            },
          );
        }

        // Mixpanel has no second API to count with, so its check needs no Mixpanel credential and
        // also works after the stored one was deleted.
        const client =
          scope.source === "mixpanel"
            ? null
            : makePostHogClient(scope.posthogHost, scope.posthogProjectId);
        const sqlToken = (env.HAPSU_CATALOG_TOKEN ?? "").trim();
        if (!deps.createQueryEngine && !sqlToken) {
          throw new StageJobError("HAPSU_CATALOG_TOKEN is not set", "config_error", {
            exitCode: EXIT_CONFIG,
          });
        }
        const engine = deps.createQueryEngine
          ? deps.createQueryEngine({
              accountId: stores.accountId,
              bucket: stores.bucket,
              token: sqlToken,
              fetch: fetchImpl,
            })
          : new BasinSqlClient({
              accountId: stores.accountId,
              bucket: stores.bucket,
              token: sqlToken,
              fetch: fetchImpl,
            });

        const origin = client
          ? await client.queryEventCountsByDay(fromDay, toDay)
          : { counts: stagedCounts, truncatedSlices: [] };
        const basin = await queryHapsuEventCountsByDay({
          engine,
          namespace,
          projectId,
          fromDay,
          toDay,
        });
        // Imported profiles have their own baselines. Their rows, and live `$identify` rows of the
        // same day, stay out of the event comparison. Without `--to`, snapshots newer than the event
        // watermark count too: it stands still once Mixpanel receives no more events. `toDay` itself
        // must not move, because the days in between need not have event baselines.
        const profileDays =
          scope.source === "mixpanel"
            ? await listProfileBaselineDays(
                stores.root,
                scope,
                fromDay,
                flags.to ? toDay : window.latestClosedDay,
              )
            : [];
        const expectedProfiles = new Map<string, number>();
        for (const day of profileDays) {
          const baseline =
            scope.source === "mixpanel" ? await readProfileBaseline(stores.root, scope, day) : null;
          expectedProfiles.set(day, baseline?.expected_distinct.$identify ?? 0);
          const key = `${day}\0$identify`;
          for (const counts of [origin.counts, explainedLoss, expectedDistinct, basin.counts]) {
            counts.delete(key);
          }
        }
        const profiles =
          profileDays.length > 0
            ? reconcileProfiles(
                expectedProfiles,
                await queryHapsuProfileCounts({ engine, namespace, projectId, days: profileDays }),
              )
            : null;
        const events = reconcileCounts({
          sourceKind: client ? "posthog-hogql" : "staged-export",
          fromDay,
          toDay,
          sourceCounts: origin.counts,
          explainedLoss,
          expectedDistinct,
          hapsuCounts: basin.counts,
          truncatedSlices: [...origin.truncatedSlices, ...basin.truncatedSlices],
        });

        // The event window, plus each selected snapshot day after it (default Mixpanel run), one
        // day at a time so the gap days in between are not read.
        const copies = [];
        for (const [from, to] of [
          [fromDay, toDay],
          ...profileDays.filter((day) => day > toDay).map((day) => [day, day]),
        ] as const) {
          copies.push(
            ...(await queryHapsuImportedCopies({
              engine,
              namespace,
              projectId,
              fromDay: from,
              toDay: to,
            })),
          );
        }
        const withProfiles = profiles
          ? { ...events, ok: events.ok && profiles.ok, profiles }
          : events;
        const report = { ...withProfiles, ok: withProfiles.ok && copies.length === 0, copies };
        const mismatchCount = events.mismatches.length + (profiles?.missing.length ?? 0);
        const copiesNote =
          copies.length > 0 ? `, ${copies.length} day(s) storing an imported event_id twice` : "";

        const reportKey = verifyReportKey(runId);
        await stores.root.put(reportKey, `${JSON.stringify(report, null, 2)}\n`, {
          contentType: "application/json",
        });

        const summary = {
          ok: report.ok,
          job: "verify",
          status: report.ok ? "verified" : "verify_failed",
          ...(report.ok
            ? {}
            : {
                error_code: "verify_failed",
                error: `${mismatchCount} mismatch(es) found${copiesNote}`,
              }),
          run_id: runId,
          report_key: reportKey,
          from_day: fromDay,
          to_day: toDay,
          checked_pairs: report.checkedPairs,
          total_source_events: report.totalSourceEvents,
          total_explained_loss: report.totalExplainedLoss,
          total_exported_distinct: report.totalExportedDistinct,
          total_hapsu_events: report.totalHapsuEvents,
          total_export_omissions: report.totalExportOmissions,
          export_omission_ratio: report.exportOmissionRatio,
          mismatch_count: mismatchCount,
          mismatches_sample: report.mismatches.slice(0, 20),
          surplus_count: report.surpluses.length,
          copies_count: copies.length,
          copies_sample: copies.slice(0, 20),
          truncated_slices: report.truncatedSlices,
          ...(profiles
            ? {
                profiles: {
                  ok: profiles.ok,
                  days_checked: profiles.days.length,
                  latest_day: profileDays.at(-1) ?? null,
                  total_expected: profiles.totalExpected,
                  total_hapsu: profiles.totalHapsu,
                  missing_count: profiles.missing.length,
                  missing_sample: profiles.missing.slice(0, 20),
                  surplus_count: profiles.surpluses.length,
                  note: profiles.note,
                },
              }
            : {}),
        };
        emitJson(summary);
        return report.ok ? EXIT_OK : EXIT_FAILED;
      }

      default:
        throw new StageJobError(`unknown stage subcommand "${sub}"`, "config_error", {
          exitCode: EXIT_CONFIG,
        });
    }
  } catch (err) {
    const classified = classifyThrownError(err, sub);
    emitJson({
      ok: false,
      job: sub,
      error: classified.message,
      error_code: classified.errorCode,
      ...classified.extra,
    });
    return classified.exitCode;
  }
}
