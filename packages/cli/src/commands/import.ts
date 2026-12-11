/**
 * `hapsu import posthog`: thin, resilient remote-only PostHog historical backfill & incremental
 * migration CLI (brief 6.9, Amendment 6, docs/designs/remote-posthog-import.md).
 *
 * All PostHog export downloads, normalization, R2 staging, PyIceberg loading, watermark
 * advancement, and Basin SQL verification run remotely inside `<instance>-jobs`
 * (`ImportWorkflow` + `ImportContainer`). After the one-time PostHog Personal API Key setup,
 * every mode (`import`, `--attach`, `--verify`, `--cancel`, `--dry-run`, `--cleanup-secret`)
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
import {
  assertPublicPostHogHost,
  DEFAULT_POSTHOG_HOST,
  normalizePostHogHost,
  POSTHOG_API_KEY_ENV,
  PostHogHostUnreachableError,
  validatePostHogProjectId,
} from "../import/posthog-client.ts";
import {
  POSTHOG_CLOUD_EU_HOST,
  POSTHOG_CLOUD_US_HOST,
  POSTHOG_REQUIRED_SCOPES,
  parsePostHogProjectInput,
  validatePostHogKey,
  validatePostHogKeyInput,
} from "../import/posthog-probe.ts";
import { type ImportPrivacySnapshot, listImportProfiles } from "../import/scope.ts";
import {
  allowedDayWindow,
  DEFAULT_BATCH_DAYS,
  DEFAULT_EXPORT_LOOKBACK_DAYS,
  DEFAULT_IMPORT_PREFIX,
  DEFAULT_RETENTION_DAYS,
  estimateWorstCaseImportSteps,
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
  extractSavedProfileFromWorkflow,
  extractWorkflowErrorCode,
  followImportWorkflow,
  formatWorkflowError,
  formatWorkflowProgress,
  ImportWorkflowError,
  type ImportWorkflowParams,
  type SavedImportSource,
} from "../import/workflow.ts";
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, type Io, Redactor, UsageError } from "../io.ts";
import { table } from "../text.ts";

const MIN_REMOTE_IMPORT_SUBREQUESTS = 50_000;
const DEFAULT_HAPSU_PROJECT_ID = "default";
const MAX_RECENT_WORKFLOWS_FOR_PROFILE = 5;

const DEFAULT_PRIVACY: ImportPrivacySnapshot = {
  collectIp: false,
  collectUserAgent: true,
  stripUrlQuery: false,
};

const REMOVED_LOCAL_FLAGS: Readonly<Record<string, string>> = {
  "--from-files":
    "v0 PostHog imports run remotely on Cloudflare (`hapsu-jobs`); local file staging (`--from-files`) was removed",
  "--stage-only":
    "v0 PostHog imports run remotely on Cloudflare (`hapsu-jobs`); `--stage-only` was removed (use `--dry-run` to preview)",
  "--load-staged":
    "v0 PostHog imports run remotely on Cloudflare (`hapsu-jobs`); `--load-staged` was removed (re-run `hapsu import posthog --name <instance>` — committed chunks are skipped automatically)",
  "--work-dir":
    "v0 PostHog imports run remotely on Cloudflare (`hapsu-jobs`); local `--work-dir` staging was removed",
  "--keep-downloads":
    "v0 PostHog imports run remotely on Cloudflare (`hapsu-jobs`); `--keep-downloads` was removed",
  "--keep-chunks":
    "v0 PostHog imports always clean up ephemeral staging chunks after loading; `--keep-chunks` was removed",
  "--local": "v0 PostHog imports run remotely on Cloudflare (`hapsu-jobs`); `--local` was removed",
  "--window-days": "renamed to `--batch-days <n>` (target UTC days per remote batch, 1-30)",
  "--bucket":
    "pass `--name <instance>` instead of `--bucket` (remote imports derive the instance bucket automatically)",
  "--workflow":
    "pass `--name <instance>` instead of `--workflow` (remote imports derive `<instance>-jobs-import` automatically)",
  "--prefix": "remote imports always use the standard `import/` prefix on the instance bucket",
  "--namespace": "remote imports always use the instance's configured catalog namespace (`hapsu`)",
};

export const IMPORT_HELP = `Usage:
  hapsu import posthog [options]
  hapsu import posthog --name <instance> --attach [instance-id]
  hapsu import posthog --name <instance> --verify [options]
  hapsu import posthog --name <instance> --cancel [instance-id]
  hapsu import posthog --name <instance> --cleanup-secret

Copies stored PostHog events into an existing Hapsu instance remotely on Cloudflare
(hapsu-jobs ImportWorkflow + ImportContainer, brief 6.9). Safe to detach or close your
terminal after starting — Cloudflare continues running and advancing the watermark per batch.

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

Modes:
      --attach [id]            Watch an active or latest ImportWorkflow (ID optional).
      --verify                 Run remote count verification (PostHog HogQL vs Basin SQL) inside
                               hapsu-jobs using stored credentials.
      --cancel [id]            Terminate an active ImportWorkflow with rollback (releases locks
                               and cleans up staging).
      --dry-run                Validate settings & display the import plan without writing
                               secrets or triggering a Workflow.
      --cleanup-secret         Delete temporary POSTHOG_API_KEY from <instance>-jobs after cutover.

Window, Batching & Execution:
      --from <YYYY-MM-DD>      Inclusive UTC start day (default: day after watermark, else
                               retention cutoff — resolved on Cloudflare).
      --to <YYYY-MM-DD>        Inclusive UTC end day (default: latest closed UTC day).
      --batch-days <n>         Target UTC days per remote batch, 1-30 (default ${DEFAULT_BATCH_DAYS}).
      --export-lookback-days <n>
                               Extra days before each batch included in PostHog exports for
                               late-delivered events, 0-30 (default ${DEFAULT_EXPORT_LOOKBACK_DAYS}).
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

Exit status: 0 done or detached, 1 failed or verification mismatch, 2 usage error.
`;

const OPTIONS = {
  name: { type: "string" },
  instance: { type: "string" },
  "account-id": { type: "string" },
  project: { type: "string", short: "p" },
  "posthog-project": { type: "string" },
  "posthog-host": { type: "string" },
  "update-posthog-key": { type: "boolean" },
  verify: { type: "boolean" },
  "dry-run": { type: "boolean" },
  "cleanup-secret": { type: "boolean" },
  from: { type: "string" },
  to: { type: "string" },
  "batch-days": { type: "string" },
  "export-lookback-days": { type: "string" },
  "retention-days": { type: "string" },
  "no-watermark": { type: "boolean" },
  "run-id": { type: "string" },
  now: { type: "string" },
  wait: { type: "boolean" },
  detach: { type: "boolean" },
  "workflow-timeout-minutes": { type: "string" },
  "collect-ip": { type: "boolean" },
  "no-user-agent": { type: "boolean" },
  "strip-query-string": { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

interface ParsedImportArgs {
  readonly flags: ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>["values"];
  readonly positionals: string[];
  readonly attachRequested: boolean;
  readonly attachTarget?: string;
  readonly cancelRequested: boolean;
  readonly cancelTarget?: string;
}

function parseImportArgs(args: readonly string[]): ParsedImportArgs {
  const cleaned: string[] = [];
  let attachRequested = false;
  let attachTarget: string | undefined;
  let cancelRequested = false;
  let cancelTarget: string | undefined;
  let seenPosthog = false;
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
    if (Object.hasOwn(REMOVED_LOCAL_FLAGS, flagName)) {
      throw new UsageError(`${flagName} is not supported: ${REMOVED_LOCAL_FLAGS[flagName]}`);
    }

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
        if (next !== undefined && !next.startsWith("-") && (seenPosthog || next !== "posthog")) {
          if (isAttach) attachTarget = next.trim();
          else cancelTarget = next.trim();
          i++;
        }
      }
      continue;
    }

    if (!arg.startsWith("-") && !seenPosthog && arg === "posthog") {
      seenPosthog = true;
    }
    cleaned.push(arg);
  }

  try {
    const parsed = parseArgs({
      args: cleaned,
      options: OPTIONS,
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
  if (sub !== "posthog") {
    throw new UsageError(`unknown import source "${sub}" (supported: posthog)`);
  }
  if (extra.length > 0) {
    throw new UsageError(`unexpected positional argument "${extra[0]}"`);
  }

  return runImportPostHog(parsed, rawIo, deps);
}

type ImportMode = "import" | "verify" | "attach" | "cancel" | "cleanup-secret";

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

function parseNonNegativeInt(raw: string | undefined, defaultVal: number, flag: string): number {
  if (raw === undefined) return defaultVal;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new UsageError(`invalid ${flag} "${raw}": expected a non-negative integer`);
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

async function bestEffortSavedR2Profile(
  accountId: string,
  names: InstanceNames,
  io: Io,
  deps: ImportCommandDeps,
): Promise<SavedImportSource | null> {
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
    if (!store) return null;
    const profiles = await listImportProfiles(store);
    const newest = profiles[0];
    if (!newest) return null;
    return {
      posthogHost: newest.posthog_host,
      posthogProjectId: newest.posthog_project_id,
      projectId: newest.project_id,
      batchDays: newest.batch_days,
      exportLookbackDays: newest.export_lookback_days,
      privacy: newest.privacy,
      source: "r2-profile",
    };
  } catch {
    return null;
  }
}

function buildEquivalentCommand(opts: {
  readonly mode: "import" | "verify";
  readonly instance: string;
  readonly posthogHost: string;
  readonly posthogProjectId: string;
  readonly projectId: string;
  readonly fromDay?: string;
  readonly toDay?: string;
  readonly batchDays: number;
  readonly exportLookbackDays: number;
  readonly retentionDays?: number;
  readonly noWatermark: boolean;
  readonly explicitPrivacyOverrides: {
    readonly collectIp: boolean;
    readonly noUserAgent: boolean;
    readonly stripQueryString: boolean;
  };
}): string {
  const parts = ["npx @hapsu/cli import posthog", `--name ${shellQuote(opts.instance)}`];
  if (opts.mode === "verify") parts.push("--verify");
  parts.push(`--posthog-project ${shellQuote(opts.posthogProjectId)}`);
  if (opts.posthogHost !== DEFAULT_POSTHOG_HOST) {
    parts.push(`--posthog-host ${shellQuote(opts.posthogHost)}`);
  }
  parts.push(`--project ${shellQuote(opts.projectId)}`);
  if (opts.fromDay) parts.push(`--from ${shellQuote(opts.fromDay)}`);
  if (opts.toDay) parts.push(`--to ${shellQuote(opts.toDay)}`);
  if (opts.mode === "import" && opts.batchDays !== DEFAULT_BATCH_DAYS) {
    parts.push(`--batch-days ${opts.batchDays}`);
  }
  if (opts.mode === "import" && opts.exportLookbackDays !== DEFAULT_EXPORT_LOOKBACK_DAYS) {
    parts.push(`--export-lookback-days ${opts.exportLookbackDays}`);
  }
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
    case "run_locked":
      return "import_already_running";
    case "verify_baseline_missing":
      return "verify_baseline_missing";
    default:
      return null;
  }
}

async function runImportPostHog(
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
    flags["update-posthog-key"] &&
    (mode === "attach" || mode === "cancel" || mode === "cleanup-secret")
  ) {
    throw new UsageError(`--update-posthog-key cannot be combined with --${mode}`);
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
  const exportLookbackDays = parseNonNegativeInt(
    flags["export-lookback-days"],
    DEFAULT_EXPORT_LOOKBACK_DAYS,
    "--export-lookback-days",
  );
  if (exportLookbackDays > 30) {
    throw new UsageError("--export-lookback-days must be between 0 and 30");
  }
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
  for (const name of [
    ...POSTHOG_API_KEY_ENV,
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

  if (ui) ui.intro("hapsu import posthog");

  try {
    // =========================================================================================
    // Phase A: Auth, Account & Instance Discovery + Active-Run Inspection
    // =========================================================================================
    const accountFlag = flags["account-id"]?.trim();
    let cfToken: string;
    let accountId: string;
    let accountName: string | undefined;
    let cfTokenScope: "account" | "user" = "account";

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
          const blocker = buildPreflightBlocker("cf_token_missing_workers_edit", {
            accountId,
            ...(accountName ? { accountName } : {}),
            tokenScope: cfTokenScope,
            detail: failedAuth.map((c) => `${c.name}: ${c.detail ?? "failed"}`).join("; "),
          });
          return emitBlockerFailure({ io, ui, json, blocker });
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
        const blocker = buildPreflightBlocker("cf_token_missing_workers_edit", {
          accountId,
          ...(accountName ? { accountName } : {}),
          tokenScope: cfTokenScope,
          detail: err.message,
        });
        return emitBlockerFailure({ io, ui, json, blocker });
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
        instanceName = await ui.select({
          message: "Select Hapsu instance",
          options: discoveredInstances.map((inst) => ({ value: inst, label: inst })),
        });
      } else {
        const msg = `multiple Hapsu instances found (${discoveredInstances.join(", ")}); specify one with --name <instance>`;
        if (json) {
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
              },
              null,
              2,
            )}\n`,
          );
          return EXIT_USAGE;
        }
        throw new UsageError(msg);
      }
    }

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
        const blocker = buildPreflightBlocker("cf_token_missing_workers_edit", {
          accountId,
          ...(accountName ? { accountName } : {}),
          tokenScope: cfTokenScope,
          instanceName,
          detail: err.message,
        });
        return emitBlockerFailure({ io, ui, json, blocker, instanceName });
      } else {
        throw err;
      }
    }

    const activeImports = workflowInstances.filter((w) => isWorkflowNonTerminal(w.status));

    // --- Helper: Tail any ImportWorkflow instance (Phase D + Phase E) ---
    const tailAndFinish = async (
      wfInstanceId: string,
      opts: {
        readonly reattached: boolean;
        readonly expectedAction?: "import" | "verify";
        readonly runId?: string;
        readonly posthogHost?: string;
        readonly projectId?: string;
      },
    ): Promise<number> => {
      const attachCmd = `npx @hapsu/cli import posthog --name ${instanceName} --attach ${wfInstanceId}`;
      const statusCmd = `npx @hapsu/cli status --name ${instanceName}`;
      const shouldDetachNow = flags.detach === true || (!ui && flags.wait !== true);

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
                  const info = await api.getWorkflowInstance(names.importWorkflow, wfInstanceId);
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
              error: err.detail ?? err.message,
            };
          } else if (err instanceof ApiError) {
            const msg = `${err.message} (import continues running on Cloudflare — re-attach with: ${attachCmd})`;
            if (json) {
              io.stdout(
                `${JSON.stringify(
                  {
                    ok: false,
                    error: msg,
                    instance: instanceName,
                    instance_id: wfInstanceId,
                    attach_command: attachCmd,
                  },
                  null,
                  2,
                )}\n`,
              );
            } else {
              io.stderr(`error: ${msg}\n`);
            }
            return EXIT_FAILED;
          } else {
            throw err;
          }
        }
      }

      if (!finalInfo) {
        finalInfo = await api.getWorkflowInstance(names.importWorkflow, wfInstanceId);
      }

      const terminalStatus = String(finalInfo.status ?? "unknown");
      if (terminalStatus === "terminated") {
        const payload = {
          ok: false,
          status: "terminated",
          instance: instanceName,
          workflow: names.importWorkflow,
          instance_id: wfInstanceId,
        };
        emitOutput(io, json, payload, () => `ImportWorkflow ${wfInstanceId} was terminated.\n`);
        return EXIT_FAILED;
      }

      if (terminalStatus !== "complete") {
        const errCode = extractWorkflowErrorCode(finalInfo.error);
        const errText = formatWorkflowError(finalInfo.error) || `status "${terminalStatus}"`;
        const mappedBlocker = blockerCodeForWorkflowError(errCode);
        if (mappedBlocker) {
          const blocker = buildPreflightBlocker(mappedBlocker, {
            accountId,
            ...(accountName ? { accountName } : {}),
            instanceName,
            detail: errText,
          });
          return emitBlockerFailure({
            io,
            ui,
            json,
            blocker,
            instanceName,
            extraJson: {
              status: terminalStatus,
              instance: instanceName,
              instance_id: wfInstanceId,
              ...(errCode ? { error_code: errCode } : {}),
            },
          });
        }
        const failPayload = {
          ok: false,
          status: terminalStatus,
          instance: instanceName,
          workflow: names.importWorkflow,
          instance_id: wfInstanceId,
          ...(errCode ? { error_code: errCode } : {}),
          error: errText,
        };
        if (json) {
          io.stdout(`${JSON.stringify(failPayload, null, 2)}\n`);
        } else if (ui) {
          ui.error(`ImportWorkflow ${wfInstanceId} failed: ${errText}`);
        } else {
          io.stderr(`error: ImportWorkflow ${wfInstanceId} failed: ${errText}\n`);
        }
        return EXIT_FAILED;
      }

      // Completed! Distinguish `verify` vs `import` output (consult both output & params).
      const outObj =
        finalInfo.output && typeof finalInfo.output === "object" && !Array.isArray(finalInfo.output)
          ? (finalInfo.output as Record<string, unknown>)
          : {};
      const outAction =
        outObj.action === "verify" ||
        finalInfo.params?.action === "verify" ||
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
        };
        emitOutput(io, json, payload, () => formatVerifyText(verifyObj, ok, names.bucket));
        if (ui) {
          if (ok) ui.outro("Verification PASSED.");
          else ui.error("Verification found count mismatches.");
        }
        return ok ? EXIT_OK : EXIT_FAILED;
      }

      // Import completion + Phase E Cutover Guidance.
      const summaryStatus = typeof outObj.status === "string" ? outObj.status : "loaded";
      const hasRevenueCat = outObj.hasRevenueCatEvents === true;
      const resolvedHost =
        opts.posthogHost ??
        (typeof finalInfo.params?.posthogHost === "string"
          ? finalInfo.params.posthogHost
          : DEFAULT_POSTHOG_HOST);
      const resolvedProject =
        opts.projectId ??
        (typeof finalInfo.params?.projectId === "string"
          ? finalInfo.params.projectId
          : DEFAULT_HAPSU_PROJECT_ID);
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
          instanceName,
          summaryStatus,
          outObj,
          ingestUrl,
          hasRevenueCat,
          posthogHost: resolvedHost,
          projectId: resolvedProject,
          includeNextSteps: !ui,
        }),
      );

      if (ui) {
        if (summaryStatus === "empty") {
          ui.info(
            "PostHog returned 0 events in this window — old app traffic appears finished; run --verify and retire PostHog.",
          );
        }
        ui.note(
          buildCutoverNextSteps({
            instanceName,
            ingestUrl,
            hasRevenueCat,
            posthogHost: resolvedHost,
            projectId: resolvedProject,
          }).join("\n"),
          "Next steps",
        );
        ui.outro(`PostHog import ${summaryStatus} (${wfInstanceId}).`);
      }
      return EXIT_OK;
    };

    // --- Mode: `--attach [id]` ---
    if (mode === "attach") {
      if (importWorkflowMissing) {
        const blocker = buildPreflightBlocker("jobs_worker_outdated", {
          accountId,
          ...(accountName ? { accountName } : {}),
          instanceName,
          detail: `Workflow "${names.importWorkflow}" was not found`,
        });
        return emitBlockerFailure({ io, ui, json, blocker, instanceName });
      }
      const explicitTarget =
        parsed.attachTarget && parsed.attachTarget !== "latest" ? parsed.attachTarget : undefined;
      const targetId = explicitTarget ?? activeImports[0]?.id ?? workflowInstances[0]?.id;
      if (!targetId) {
        const msg = `no ImportWorkflow instances found for ${instanceName}`;
        if (json) {
          io.stdout(
            `${JSON.stringify({ ok: false, error: msg, instance: instanceName }, null, 2)}\n`,
          );
          return EXIT_FAILED;
        }
        throw new UsageError(msg);
      }
      return tailAndFinish(targetId, { reattached: true });
    }

    // --- Mode: `--cancel [id]` ---
    if (mode === "cancel") {
      if (importWorkflowMissing) {
        const blocker = buildPreflightBlocker("jobs_worker_outdated", {
          accountId,
          ...(accountName ? { accountName } : {}),
          instanceName,
        });
        return emitBlockerFailure({ io, ui, json, blocker, instanceName });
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
          () => `No active PostHog import running on ${instanceName}.\n`,
        );
        return EXIT_OK;
      }
      if (ui && !yes) {
        const confirmed = await ui.confirm({
          message: `Cancel active PostHog import (${targetId}) on ${instanceName}? Cloudflare will release locks and clean up staging.`,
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
          const blocker = buildPreflightBlocker("cf_token_missing_workers_edit", {
            accountId,
            ...(accountName ? { accountName } : {}),
            tokenScope: cfTokenScope,
            instanceName,
            detail: err.message,
          });
          return emitBlockerFailure({ io, ui, json, blocker, instanceName });
        }
        throw err;
      }
      if (!secretNames.includes("POSTHOG_API_KEY")) {
        const payload = {
          ok: true,
          status: "already_absent",
          instance: instanceName,
          worker: names.worker.jobs,
          secret: "POSTHOG_API_KEY",
          reminder:
            "Also revoke the Personal API Key in PostHog Settings > Personal API Keys if you have not already.",
        };
        emitOutput(
          io,
          json,
          payload,
          () =>
            `POSTHOG_API_KEY is already absent on ${names.worker.jobs}.\n` +
            "Reminder: also revoke the Personal API Key in PostHog (Settings > Personal API Keys).\n",
        );
        return EXIT_OK;
      }

      if (ui && !yes) {
        const confirmed = await ui.confirm({
          message: `Delete POSTHOG_API_KEY from ${names.worker.jobs}? (This deploys a new Worker version immediately.)`,
          initialValue: true,
        });
        if (!confirmed) {
          ui.cancel("Secret cleanup cancelled.");
          return EXIT_FAILED;
        }
      }

      const busyOk = await waitForJobsWorkflowsIdle({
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
      });
      if (!busyOk.ok) return busyOk.exitCode;

      try {
        await api.deleteWorkerSecret(names.worker.jobs, "POSTHOG_API_KEY");
      } catch (err) {
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          const blocker = buildPreflightBlocker("cf_token_missing_workers_edit", {
            accountId,
            ...(accountName ? { accountName } : {}),
            tokenScope: cfTokenScope,
            instanceName,
            detail: err.message,
          });
          return emitBlockerFailure({ io, ui, json, blocker, instanceName });
        }
        throw err;
      }

      const payload = {
        ok: true,
        status: "deleted",
        instance: instanceName,
        worker: names.worker.jobs,
        secret: "POSTHOG_API_KEY",
        reminder:
          "Deleting the Cloudflare Worker secret does NOT revoke the key in PostHog — also revoke it under PostHog Settings > Personal API Keys.",
      };
      emitOutput(
        io,
        json,
        payload,
        () =>
          `Deleted POSTHOG_API_KEY from ${names.worker.jobs}.\n` +
          "Important: deleting this Worker secret does NOT revoke the key in PostHog — revoke it in PostHog (Settings > Personal API Keys) too.\n",
      );
      if (ui) {
        ui.outro(
          `Deleted POSTHOG_API_KEY from ${names.worker.jobs}. Remember to revoke the key in PostHog too.`,
        );
      }
      return EXIT_OK;
    }

    // --- Active-run check for starting a new `import` or `--verify` ---
    if (!dryRun && activeImports.length > 0) {
      const running = activeImports[0] as WorkflowInstanceSummary;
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
          return tailAndFinish(running.id, { reattached: true });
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
        const blocker = buildPreflightBlocker("import_already_running", {
          accountId,
          ...(accountName ? { accountName } : {}),
          instanceName,
          detail: `Active ImportWorkflow ${running.id} is currently "${running.status}".`,
        });
        return emitBlockerFailure({
          io,
          ui,
          json,
          blocker,
          instanceName,
          extraJson: { active_instance_id: running.id, active_status: running.status },
        });
      }
    }

    // Read-only version-skew check upfront (surfaces in `--dry-run` and BEFORE asking for PostHog keys).
    if (importWorkflowMissing) {
      const blocker = buildPreflightBlocker("jobs_worker_outdated", {
        accountId,
        ...(accountName ? { accountName } : {}),
        instanceName,
        detail: `Workflow "${names.importWorkflow}" is missing on ${names.worker.jobs}.`,
      });
      return emitBlockerFailure({ io, ui, json, blocker, instanceName });
    }
    const jobSettings = await api.workerSettings(names.worker.jobs);
    if (
      jobSettings.limits?.subrequests === undefined ||
      jobSettings.limits.subrequests < MIN_REMOTE_IMPORT_SUBREQUESTS
    ) {
      const blocker = buildPreflightBlocker("jobs_worker_outdated", {
        accountId,
        ...(accountName ? { accountName } : {}),
        instanceName,
        detail: `${names.worker.jobs} does not report remote-import limits.subrequests >= ${MIN_REMOTE_IMPORT_SUBREQUESTS}.`,
      });
      return emitBlockerFailure({ io, ui, json, blocker, instanceName });
    }

    // Inspect recent Workflow instances for (a) Last-run banner and (b) saved profile recovery.
    let savedProfile: SavedImportSource | null = null;
    let lastRunInfo: WorkflowInstanceInfo | null = null;
    if (workflowInstances.length > 0) {
      for (const summary of workflowInstances.slice(0, MAX_RECENT_WORKFLOWS_FOR_PROFILE)) {
        const info = await api
          .getWorkflowInstance(names.importWorkflow, summary.id)
          .catch(() => null);
        if (!info) continue;
        if (!lastRunInfo) lastRunInfo = info;
        if (!savedProfile) {
          savedProfile = extractSavedProfileFromWorkflow(info);
        }
        if (lastRunInfo && savedProfile) break;
      }
    }
    if (!savedProfile) {
      savedProfile = await bestEffortSavedR2Profile(accountId, names, io, deps);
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
        const detail = err instanceof Error ? err.message : String(err);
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
          const blocker = buildPreflightBlocker("cf_token_missing_workers_edit", {
            accountId,
            ...(accountName ? { accountName } : {}),
            tokenScope: cfTokenScope,
            instanceName,
            detail: `Could not read PRIVACY_* settings from ${names.worker.ingest}: ${detail}`,
            fixOverride: `Grant Workers Scripts Read/Edit on CLOUDFLARE_API_TOKEN so Hapsu can read PRIVACY_* settings from ${names.worker.ingest}.`,
          });
          return emitBlockerFailure({ io, ui, json, blocker, instanceName });
        } else {
          throw new UsageError(
            `could not read PRIVACY_* settings from ${names.worker.ingest}: ${detail}`,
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
    let posthogHostRaw = flags["posthog-host"]?.trim() || io.env.POSTHOG_HOST?.trim();
    let posthogProjectRaw = flags["posthog-project"]?.trim();
    let hapsuProjectRaw = flags.project?.trim();
    let effectiveBatchDays = batchDays;
    let effectiveLookbackDays = exportLookbackDays;

    let inheritedFromSavedProfile = false;
    if (savedProfile && !posthogProjectRaw) {
      let useSaved = true;
      if (ui) {
        const hostLabel =
          savedProfile.posthogHost === POSTHOG_CLOUD_US_HOST
            ? "US Cloud"
            : savedProfile.posthogHost === POSTHOG_CLOUD_EU_HOST
              ? "EU Cloud"
              : savedProfile.posthogHost;
        useSaved = await ui.confirm({
          message: `Continue ${mode === "verify" ? "verifying" : "importing"} PostHog ${savedProfile.posthogProjectId} (${hostLabel}) → "${hapsuProjectRaw ?? savedProfile.projectId}"?`,
          initialValue: true,
        });
      }
      if (useSaved) {
        posthogHostRaw = posthogHostRaw ?? savedProfile.posthogHost;
        posthogProjectRaw = savedProfile.posthogProjectId;
        hapsuProjectRaw = hapsuProjectRaw ?? savedProfile.projectId;
        if (flags["batch-days"] === undefined && savedProfile.batchDays !== undefined) {
          effectiveBatchDays = savedProfile.batchDays;
        }
        if (
          flags["export-lookback-days"] === undefined &&
          savedProfile.exportLookbackDays !== undefined
        ) {
          effectiveLookbackDays = savedProfile.exportLookbackDays;
        }
        inheritedFromSavedProfile = true;
      }
    } else if (savedProfile && posthogProjectRaw) {
      // Partial flags (e.g. `--posthog-project 777` without `--project` / `--posthog-host`):
      // inherit saved settings when targeting the same PostHog project, and refuse silent
      // fallback to `"default"` when a saved profile targets a different Hapsu project.
      const parsedPartial = parsePostHogProjectInput(posthogProjectRaw);
      const candidateHost =
        flags["posthog-host"]?.trim() || parsedPartial.host || io.env.POSTHOG_HOST?.trim();
      const hostMatches =
        !candidateHost || normalizePostHogHost(candidateHost) === savedProfile.posthogHost;
      if (parsedPartial.projectId === savedProfile.posthogProjectId && hostMatches) {
        posthogHostRaw = posthogHostRaw ?? savedProfile.posthogHost;
        hapsuProjectRaw = hapsuProjectRaw ?? savedProfile.projectId;
        if (flags["batch-days"] === undefined && savedProfile.batchDays !== undefined) {
          effectiveBatchDays = savedProfile.batchDays;
        }
        if (
          flags["export-lookback-days"] === undefined &&
          savedProfile.exportLookbackDays !== undefined
        ) {
          effectiveLookbackDays = savedProfile.exportLookbackDays;
        }
        inheritedFromSavedProfile = true;
      }
    }

    // Interactive source/target prompts when not supplied via flags or saved profile.
    if (!posthogProjectRaw && ui) {
      if (!posthogHostRaw) {
        const hostChoice = await ui.select<"us" | "eu" | "self">({
          message: "Where is your PostHog project hosted?",
          initialValue: "us",
          options: [
            { value: "us", label: "PostHog Cloud — US", hint: POSTHOG_CLOUD_US_HOST },
            { value: "eu", label: "PostHog Cloud — EU", hint: POSTHOG_CLOUD_EU_HOST },
            { value: "self", label: "Self-hosted PostHog (public HTTPS URL)" },
          ],
        });
        if (hostChoice === "us") posthogHostRaw = POSTHOG_CLOUD_US_HOST;
        else if (hostChoice === "eu") posthogHostRaw = POSTHOG_CLOUD_EU_HOST;
        else {
          posthogHostRaw = await ui.text({
            message: "Self-hosted PostHog HTTPS URL",
            placeholder: "https://posthog.example.com",
            validate: (v) => {
              try {
                assertPublicPostHogHost(v);
                return undefined;
              } catch (err) {
                return err instanceof Error ? err.message : String(err);
              }
            },
          });
        }
      }

      const projInput = await ui.text({
        message: "PostHog project ID (or paste any PostHog project URL)",
        placeholder: "12345 or https://us.posthog.com/project/12345/...",
        validate: (v) => {
          try {
            parsePostHogProjectInput(v);
            return undefined;
          } catch (err) {
            return err instanceof Error ? err.message : String(err);
          }
        },
      });
      const parsedProj = parsePostHogProjectInput(projInput);
      posthogProjectRaw = parsedProj.projectId;
      if (parsedProj.host) {
        posthogHostRaw = parsedProj.host;
      }
    }

    if (!posthogProjectRaw) {
      throw new UsageError(
        "missing --posthog-project <id> (no saved import profile found for this instance)",
      );
    }

    const parsedProjectInput = parsePostHogProjectInput(posthogProjectRaw);
    const posthogProjectId = validatePostHogProjectId(parsedProjectInput.projectId);
    let posthogHost = normalizePostHogHost(
      flags["posthog-host"]?.trim() || parsedProjectInput.host || posthogHostRaw,
    );

    try {
      posthogHost = assertPublicPostHogHost(posthogHost);
    } catch (err) {
      if (err instanceof PostHogHostUnreachableError) {
        const blocker = buildPreflightBlocker("posthog_host_unreachable", {
          accountId,
          ...(accountName ? { accountName } : {}),
          instanceName,
          detail: err.message,
        });
        return emitBlockerFailure({ io, ui, json, blocker, instanceName });
      }
      throw err;
    }

    if (
      !hapsuProjectRaw &&
      !ui &&
      savedProfile &&
      !inheritedFromSavedProfile &&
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
    if (mode === "import" && explicitFrom && explicitTo) {
      const previewBatches = splitIntoTargetBatches(
        explicitRunId ?? "preview",
        explicitFrom,
        explicitTo,
        effectiveBatchDays,
      );
      const estSteps = estimateWorstCaseImportSteps(previewBatches);
      if (estSteps > MAX_ESTIMATED_IMPORT_STEPS) {
        throw new UsageError(
          `requested range ${explicitFrom}..${explicitTo} at --batch-days ${effectiveBatchDays} estimates ${estSteps} Workflow steps (cap: ${MAX_ESTIMATED_IMPORT_STEPS}); increase --batch-days or split the range with --from/--to`,
        );
      }
    }

    // Check whether POSTHOG_API_KEY is already stored on <instance>-jobs.
    const existingJobSecrets = await api.workerSecretNames(names.worker.jobs);
    const hasStoredPostHogKey = existingJobSecrets.includes("POSTHOG_API_KEY");
    const needsPostHogKey = !hasStoredPostHogKey || flags["update-posthog-key"] === true;
    const envPostHogKey = envValue(io.env, POSTHOG_API_KEY_ENV);
    let pendingPostHogKey: string | undefined;

    if (needsPostHogKey && !dryRun) {
      if (envPostHogKey) {
        redactor.add("posthog-key", envPostHogKey);
        const inputErr = validatePostHogKeyInput(envPostHogKey);
        if (inputErr) {
          const blocker = buildPreflightBlocker("posthog_auth_failed", {
            accountId,
            ...(accountName ? { accountName } : {}),
            instanceName,
            detail: inputErr,
            fixOverride:
              "Set POSTHOG_API_KEY to a PostHog Personal API Key (phx_...) with batch_export:read, batch_export:write, and query:read scopes.",
          });
          return emitBlockerFailure({ io, ui, json, blocker, instanceName });
        }
        const probe = ui
          ? await withSpinner(ui, "Validating POSTHOG_API_KEY against PostHog...", () =>
              validatePostHogKey({
                host: posthogHost,
                projectId: posthogProjectId,
                apiKey: envPostHogKey,
                fetch: io.fetch,
                sleep: io.sleep,
              }),
            )
          : await validatePostHogKey({
              host: posthogHost,
              projectId: posthogProjectId,
              apiKey: envPostHogKey,
              fetch: io.fetch,
              sleep: io.sleep,
            });

        if (probe.ok) {
          pendingPostHogKey = envPostHogKey;
        } else if (probe.reason === "wrong_region" && probe.suggestedHost && ui) {
          ui.warn(probe.detail);
          const switchHost = await ui.confirm({
            message: `Switch PostHog host to ${probe.suggestedHost} and re-verify?`,
            initialValue: true,
          });
          if (!switchHost) {
            ui.cancel("Import cancelled.");
            return EXIT_FAILED;
          }
          posthogHost = probe.suggestedHost;
          const retryProbe = await validatePostHogKey({
            host: posthogHost,
            projectId: posthogProjectId,
            apiKey: envPostHogKey,
            fetch: io.fetch,
            sleep: io.sleep,
          });
          if (!retryProbe.ok) {
            const code =
              retryProbe.reason === "host_unreachable"
                ? "posthog_host_unreachable"
                : "posthog_auth_failed";
            const blocker = buildPreflightBlocker(code, {
              accountId,
              ...(accountName ? { accountName } : {}),
              instanceName,
              detail: retryProbe.detail,
            });
            return emitBlockerFailure({ io, ui, json, blocker, instanceName });
          }
          pendingPostHogKey = envPostHogKey;
        } else {
          const code =
            probe.reason === "host_unreachable"
              ? "posthog_host_unreachable"
              : "posthog_auth_failed";
          const blocker = buildPreflightBlocker(code, {
            accountId,
            ...(accountName ? { accountName } : {}),
            instanceName,
            detail: probe.detail,
            ...(probe.suggestedHost
              ? {
                  fixOverride: `Re-run with --posthog-host ${probe.suggestedHost} (your PostHog key belongs to that region).`,
                }
              : {}),
          });
          return emitBlockerFailure({ io, ui, json, blocker, instanceName });
        }
      } else if (ui) {
        const keysUrl = `${posthogHost}/settings/user-api-keys`;
        await offerBrowserOpen(
          ui,
          openBrowser,
          keysUrl,
          "PostHog Personal API Key",
          [
            `Create a Personal API Key on ${posthogHost} with these scopes:`,
            `  • ${POSTHOG_REQUIRED_SCOPES.join("\n  • ")}`,
            "",
            `Hapsu stores this key once as a Worker secret on ${names.worker.jobs} (after you confirm the plan below).`,
            "Future weekly incremental runs and --verify will reuse it without asking again.",
          ].join("\n"),
          {
            isSsh: isSshSession(io.env),
            reminder: null,
            allowedOrigins: [new URL(posthogHost).origin],
            openedMessage:
              "Opened PostHog Personal API Keys in your browser. Create the key and paste it below.",
          },
        );

        const pasted = await pasteAndVerify<string>({
          ui,
          io,
          redactor,
          secretLabel: "posthog-key",
          validate: validatePostHogKeyInput,
          promptMessage: "Paste your PostHog Personal API Key (hidden)",
          retryMessage: "Paste a different PostHog Personal API Key?",
          failTitle: "PostHog API key check failed",
          verify: async (candidate) => {
            const probe = await withSpinner(
              ui,
              "Checking PostHog API key scopes...",
              () =>
                validatePostHogKey({
                  host: posthogHost,
                  projectId: posthogProjectId,
                  apiKey: candidate,
                  fetch: io.fetch,
                  sleep: io.sleep,
                }),
              {
                onSuccess: (r) => (r.ok ? "PostHog API key verified" : "PostHog API key rejected"),
              },
            );
            if (probe.ok) return { ok: true, value: posthogHost };
            if (probe.reason === "wrong_region" && probe.suggestedHost) {
              ui.warn(probe.detail);
              const switchHost = await ui.confirm({
                message: `Switch PostHog host to ${probe.suggestedHost} and re-verify?`,
                initialValue: true,
              });
              if (switchHost) {
                const retryProbe = await validatePostHogKey({
                  host: probe.suggestedHost,
                  projectId: posthogProjectId,
                  apiKey: candidate,
                  fetch: io.fetch,
                  sleep: io.sleep,
                });
                if (retryProbe.ok) {
                  return { ok: true, value: probe.suggestedHost };
                }
                return { ok: false, error: retryProbe.detail };
              }
            }
            return { ok: false, error: probe.detail };
          },
        });
        pendingPostHogKey = pasted.token;
        posthogHost = pasted.value;
      } else {
        const blocker = buildPreflightBlocker("posthog_auth_failed", {
          accountId,
          ...(accountName ? { accountName } : {}),
          instanceName,
          detail: `POSTHOG_API_KEY is not stored on ${names.worker.jobs} and POSTHOG_API_KEY env is not set.`,
          fixOverride: `Set POSTHOG_API_KEY in the environment (scopes: ${POSTHOG_REQUIRED_SCOPES.join(", ")}) and re-run, or run interactively in a terminal.`,
        });
        return emitBlockerFailure({ io, ui, json, blocker, instanceName });
      }
    }

    // =========================================================================================
    // Phase C: Plan Box & Confirmation (Zero Mutations Before Confirm)
    // =========================================================================================
    const equivalentCmd = buildEquivalentCommand({
      mode,
      instance: instanceName,
      posthogHost,
      posthogProjectId,
      projectId,
      ...(explicitFrom ? { fromDay: explicitFrom } : {}),
      ...(explicitTo ? { toDay: explicitTo } : {}),
      batchDays: effectiveBatchDays,
      exportLookbackDays: effectiveLookbackDays,
      ...(retentionDaysExplicit ? { retentionDays } : {}),
      noWatermark: flags["no-watermark"] === true,
      explicitPrivacyOverrides,
    });

    const keyPlanLabel = pendingPostHogKey
      ? hasStoredPostHogKey
        ? `will update on ${names.worker.jobs} after confirm`
        : `will store on ${names.worker.jobs} after confirm`
      : hasStoredPostHogKey
        ? `already stored on ${names.worker.jobs}`
        : `not yet stored on ${names.worker.jobs} (required on real run)`;

    const windowLabel =
      explicitFrom || explicitTo
        ? `${explicitFrom ?? window.earliestDay} .. ${explicitTo ?? window.latestClosedDay} (closed <= ${window.latestClosedDay})`
        : `resolved on Cloudflare from watermark (closed <= ${window.latestClosedDay})`;

    const staleEnvNotice =
      hasStoredPostHogKey && envPostHogKey && !flags["update-posthog-key"]
        ? `POSTHOG_API_KEY in env is ignored (using secret stored on ${names.worker.jobs}; pass --update-posthog-key to replace)`
        : undefined;

    const planLines = [
      `Action:       ${mode === "verify" ? "remote verify (PostHog HogQL vs Basin SQL)" : "remote import (PostHog -> R2 -> Iceberg)"}`,
      `Source:       PostHog project ${posthogProjectId} (${posthogHost})`,
      `Target:       ${instanceName} -> project "${projectId}"`,
      ...(mode === "import"
        ? [`Privacy:      ${privacySourceLabel} (${formatPrivacySummary(privacy)})`]
        : []),
      `Window:       ${windowLabel}`,
      ...(mode === "import"
        ? [
            `Batching:     ${effectiveBatchDays} day(s)/batch · ${effectiveLookbackDays}d lookback${flags["no-watermark"] ? " · watermark disabled" : ""}`,
          ]
        : []),
      `PostHog key:  ${keyPlanLabel}`,
      ...(staleEnvNotice ? [`Env notice:   ${staleEnvNotice}`] : []),
      `CLI command:  ${equivalentCmd}`,
    ];

    if (dryRun) {
      const dryRunReport = {
        ok: true,
        status: "dry_run",
        action: mode,
        instance: instanceName,
        workflow: names.importWorkflow,
        source: { posthog_host: posthogHost, posthog_project_id: posthogProjectId },
        target: { project_id: projectId },
        privacy,
        window: {
          earliest_day: window.earliestDay,
          latest_closed_day: window.latestClosedDay,
          ...(explicitFrom ? { from: explicitFrom } : {}),
          ...(explicitTo ? { to: explicitTo } : {}),
        },
        batch_days: effectiveBatchDays,
        export_lookback_days: effectiveLookbackDays,
        posthog_key_stored: hasStoredPostHogKey,
        equivalent_command: equivalentCmd,
      };
      emitOutput(
        io,
        json,
        dryRunReport,
        () => `Dry run (no changes made):\n${planLines.map((l) => `  ${l}`).join("\n")}\n`,
      );
      if (ui) ui.outro("Dry run complete — no secrets written and no Workflow started.");
      return EXIT_OK;
    }

    if (ui) {
      ui.note(planLines.join("\n"), mode === "verify" ? "Verification plan" : "Import plan");
      if (isNearWeeklyJobsWindow(now)) {
        ui.warn(
          "Weekly TTL/GDPR jobs run Sunday ~18:37 UTC — if they overlap, ImportWorkflow will wait automatically for the shared lease.",
        );
      }
      const proceed = await ui.confirm({
        message:
          mode === "verify"
            ? "Start remote verification on Cloudflare?"
            : "Start remote PostHog history import on Cloudflare?",
        initialValue: true,
      });
      if (!proceed) {
        ui.cancel("Import cancelled — no secrets written and no Workflow started.");
        return EXIT_FAILED;
      }
    }

    // --- Post-Confirm Guard: Store/update POSTHOG_API_KEY (immediate-deploy guard + 403 recovery) ---
    if (pendingPostHogKey) {
      const busyOk = await waitForJobsWorkflowsIdle({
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
      });
      if (!busyOk.ok) return busyOk.exitCode;

      for (;;) {
        try {
          if (ui) {
            await withSpinner(
              ui,
              `Storing POSTHOG_API_KEY on ${names.worker.jobs}...`,
              () =>
                api.putWorkerSecret(
                  names.worker.jobs,
                  "POSTHOG_API_KEY",
                  pendingPostHogKey as string,
                  [pendingPostHogKey as string],
                ),
              { onSuccess: () => `Stored POSTHOG_API_KEY on ${names.worker.jobs}` },
            );
          } else {
            await api.putWorkerSecret(names.worker.jobs, "POSTHOG_API_KEY", pendingPostHogKey, [
              pendingPostHogKey,
            ]);
          }
          break;
        } catch (err) {
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
            const blocker = buildPreflightBlocker("cf_token_missing_workers_edit", {
              accountId,
              ...(accountName ? { accountName } : {}),
              tokenScope: cfTokenScope,
              instanceName,
              detail: err.message,
            });
            if (!ui) {
              return emitBlockerFailure({ io, ui, json, blocker, instanceName });
            }
            renderBlockerNote(ui, blocker);
            const fixChoice = await ui.select<"paste" | "wrangler" | "cancel">({
              message: "How would you like to store POSTHOG_API_KEY?",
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
                `npx wrangler secret put POSTHOG_API_KEY --name ${names.worker.jobs}\n\nThen re-run:\n${equivalentCmd}`,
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
    }

    // --- Trigger ImportWorkflow (NO secrets in params!) ---
    const runId = explicitRunId ?? newImportRunId(now);
    const wfInstanceId = newWorkflowInstanceId(runId);
    const wfParams: ImportWorkflowParams = {
      action: mode,
      runId,
      posthogHost,
      posthogProjectId,
      projectId,
      privacy,
      ...(explicitFrom ? { fromDay: explicitFrom } : {}),
      ...(explicitTo ? { toDay: explicitTo } : {}),
      batchDays: effectiveBatchDays,
      exportLookbackDays: effectiveLookbackDays,
      ...(flags["no-watermark"] ? { noWatermark: true } : {}),
      ...(retentionDaysExplicit ? { retentionDays } : {}),
      ...(flags.now !== undefined ? { now: now.toISOString() } : {}),
    };

    let triggeredId: string;
    try {
      const payload = buildImportWorkflowPayload(wfParams);
      triggeredId = await api.triggerWorkflow(names.importWorkflow, wfInstanceId, payload);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        const blocker = buildPreflightBlocker("cf_token_missing_workers_edit", {
          accountId,
          ...(accountName ? { accountName } : {}),
          tokenScope: cfTokenScope,
          instanceName,
          detail: err.message,
        });
        return emitBlockerFailure({ io, ui, json, blocker, instanceName });
      }
      throw err;
    }

    // Phase D (+ Phase E on completion)
    return tailAndFinish(triggeredId, {
      reattached: false,
      expectedAction: mode,
      runId,
      posthogHost,
      projectId,
    });
  } catch (err) {
    if (err instanceof CancelledError) {
      ui?.cancel(err.message);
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
  });

  if (!opts.ui) {
    const exitCode = emitBlockerFailure({
      io: opts.io,
      ui: null,
      json: opts.json,
      blocker,
      instanceName: opts.instanceName,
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
        { value: "stop", label: "Stop without updating POSTHOG_API_KEY" },
      ],
    });
    if (choice === "stop") {
      opts.ui.cancel("Stopped without modifying Worker secrets.");
      return { ok: false, exitCode: EXIT_FAILED };
    }
  }
}

function buildCutoverNextSteps(opts: {
  readonly instanceName: string;
  readonly ingestUrl: string | null;
  readonly hasRevenueCat: boolean;
  readonly posthogHost: string;
  readonly projectId: string;
}): string[] {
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
    `${n++}. Run weekly incremental imports while old app versions still send to PostHog:\n   npx @hapsu/cli import posthog --name ${opts.instanceName} --yes`,
  );
  steps.push(
    `${n++}. Verify imported event counts against PostHog:\n   npx @hapsu/cli import posthog --name ${opts.instanceName} --verify`,
  );
  steps.push(
    `${n++}. After retiring PostHog, remove the temporary secret AND revoke the key in PostHog:\n   npx @hapsu/cli import posthog --name ${opts.instanceName} --cleanup-secret\n   Revoke in PostHog: ${opts.posthogHost}/settings/user-api-keys`,
  );
  return steps;
}

function formatImportCompleteText(opts: {
  readonly instanceName: string;
  readonly summaryStatus: string;
  readonly outObj: Record<string, unknown>;
  readonly ingestUrl: string | null;
  readonly hasRevenueCat: boolean;
  readonly posthogHost: string;
  readonly projectId: string;
  readonly includeNextSteps: boolean;
}): string {
  const { outObj, summaryStatus } = opts;
  const lines: string[] = [`PostHog import: ${summaryStatus} (instance: ${opts.instanceName})`];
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
  if (summaryStatus === "empty") {
    lines.push(
      "  Note:          PostHog returned 0 events in this window — old app traffic appears finished; run --verify and retire PostHog.",
    );
  }
  if (opts.includeNextSteps) {
    lines.push("", "Next steps:");
    for (const step of buildCutoverNextSteps({
      instanceName: opts.instanceName,
      ingestUrl: opts.ingestUrl,
      hasRevenueCat: opts.hasRevenueCat,
      posthogHost: opts.posthogHost,
      projectId: opts.projectId,
    })) {
      lines.push(`  ${step.replaceAll("\n", "\n  ")}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function formatVerifyText(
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
    `Verify (posthog-hogql)${rangeLabel}: ${ok ? "PASS" : "FAIL"} (${checkedPairs} day/event pairs, PostHog=${totalSource}, exported=${totalExported}, Hapsu=${totalHapsu}, explained_loss=${totalLoss})`,
  ];
  if (totalOmissions > 0) {
    lines.push(
      `  PostHog export omissions: ${totalOmissions} (${(omissionRatio * 100).toFixed(2)}%)`,
    );
  }
  if (surplusCount > 0) {
    lines.push(`  Surplus day/event pairs (live or prior data in Hapsu): ${surplusCount}`);
  }
  if (truncatedSlices.length > 0) {
    lines.push(`  Truncated slices: ${truncatedSlices.join(", ")}`);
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
  const mismatchCount =
    typeof verify.mismatch_count === "number" ? verify.mismatch_count : rawMismatches.length;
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
  return `${lines.join("\n")}\n`;
}
