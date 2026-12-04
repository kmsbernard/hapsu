/**
 * `hapsu import posthog`: export stored PostHog events (via PostHog's File Download Batch
 * Export API or local `--from-files`), normalize through `@hapsu/ingest`'s stored-event
 * adapter, spool & globally sort per day into deterministic chunks under `import/` in the
 * instance's R2 bucket, run `ImportWorkflow` in `hapsu-jobs`, advance the watermark, and
 * optionally `--verify` counts against Basin SQL (brief 6.9, work plan X3).
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { BasinSqlClient } from "@hapsu/mcp/src/sql/basin.ts";
import type { QueryEngine } from "@hapsu/mcp/src/sql/engine.ts";
import { ApiError, CloudflareApi } from "../cf/api.ts";
import { isCiEnv } from "../cf/init-args.ts";
import { instanceNames } from "../cf/naming.ts";
import { CancelledError, createClackUi, type WizardUi, withSpinner } from "../cf/ui.ts";
import { ACCOUNT_ENV, BUCKET_ENV, missingError, resolveToken, TOKEN_ENV } from "../config.ts";
import { type ObjectStore, R2Store, r2CredentialsFromToken } from "../gdpr/store.ts";
import {
  DEFAULT_POSTHOG_HOST,
  normalizePostHogHost,
  POSTHOG_API_KEY_ENV,
  PostHogClient,
  validatePostHogProjectId,
} from "../import/posthog-client.ts";
import { IMPORT_STAGING_SUBPREFIX } from "../import/scope.ts";
import { ImportStager, resolveInputFiles, type StagingResult } from "../import/stage.ts";
import {
  queryHapsuEventCountsByDay,
  reconcileCounts,
  type VerifyReport,
} from "../import/verify.ts";
import {
  advanceWatermark,
  type ImportWatermark,
  readWatermark,
  type WatermarkScope,
} from "../import/watermark.ts";
import {
  addUtcDays,
  allowedDayWindow,
  DEFAULT_EXPORT_LOOKBACK_DAYS,
  DEFAULT_IMPORT_PREFIX,
  DEFAULT_RETENTION_DAYS,
  exportSupersetRange,
  MAX_EXPORT_WINDOW_DAYS,
  MAX_FUTURE_NOW_SKEW_MS,
  maxUtcDay,
  newImportRunId,
  newWorkflowInstanceId,
  normalizePrefix,
  parseUtcDay,
  splitIntoExportWindows,
  validateImportProjectId,
  validateImportRunId,
  validateRequestedRange,
} from "../import/window.ts";
import {
  DEFAULT_WORKFLOW_TIMEOUT_MS,
  followImportWorkflow,
  type RunImportWorkflowResult,
  runImportWorkflow,
} from "../import/workflow.ts";
import {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_USAGE,
  type Io,
  Redactor,
  redacting,
  UsageError,
} from "../io.ts";
import { table } from "../text.ts";

export const IMPORT_HELP = `Usage:
  hapsu import posthog [options]
  hapsu import posthog --load-staged <run-id> --instance <name> [options]
  hapsu import posthog --attach <instance-id> --instance <name> [options]

Copies stored PostHog events into an existing Hapsu instance through the live PostHog
adapter's normalization rules and hapsu-jobs's ImportWorkflow (brief 6.9).

Only closed UTC day partitions within [today(UTC) - retention, eligible_through(now)]
(UTC days that ended at least 48 hours ago) are imported; newer days wait for the next run.

Source (choose one):
      --posthog-project <id>   PostHog project ID to export via File Download Batch Exports.
      --posthog-host <url>     PostHog host (or POSTHOG_HOST; default ${DEFAULT_POSTHOG_HOST}).
      --from-files <path>      Read local .jsonl / .jsonl.gz files or a directory instead of
                               calling the PostHog API (repeatable).
      --load-staged <run-id>   Trigger and follow ImportWorkflow for an already-staged run.
      --attach <instance-id>   Re-attach to an already-running ImportWorkflow instance.

Target:
  -p, --project <id>           Hapsu project_id for the imported rows (required for staging).
      --instance <name>        Hapsu instance name (derives --bucket and --workflow; or
                               HAPSU_INSTANCE).
      --account-id <id>        Cloudflare account ID (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).
      --bucket <name>          R2 data bucket (or HAPSU_BUCKET; default <instance>).
      --workflow <name>        Import Workflow name (or HAPSU_IMPORT_WORKFLOW; default
                               <instance>-jobs-import).
      --prefix <prefix>        R2 staging prefix (or HAPSU_IMPORT_PREFIX; default ${DEFAULT_IMPORT_PREFIX};
                               must match the container's HAPSU_IMPORT_STORE prefix).
      --namespace <ns>         Catalog namespace for --verify (or HAPSU_NAMESPACE; default hapsu).

Window & Execution:
      --from <YYYY-MM-DD>      Inclusive UTC start day (default: day after watermark, else
                               retention cutoff).
      --to <YYYY-MM-DD>        Inclusive UTC end day (default: latest closed UTC day).
      --retention-days <n>     Retention window in days (default ${DEFAULT_RETENTION_DAYS}; only forwarded
                               to ImportWorkflow when explicitly passed).
      --window-days <n>        Days per PostHog export run, 1-${MAX_EXPORT_WINDOW_DAYS} (default ${MAX_EXPORT_WINDOW_DAYS}).
      --export-lookback-days <n>
                               Extra days before --from included in PostHog export requests so
                               boundary/late-delivered events are captured before filtering by
                               created_at UTC day (0-30, default ${DEFAULT_EXPORT_LOOKBACK_DAYS}).
      --run-id <id>            Explicit run ID for staging & Workflow instance ID.
      --work-dir <dir>         Directory for downloaded export parts, resume state, and
                               compressed per-day sort spool files (default: system temp dir;
                               kept on disk when explicitly specified; plan ~300 MB/1M events
                               of scratch space).
      --keep-downloads         Keep downloaded export files in the temp work directory.
      --no-watermark           Ignore and do not advance the R2 import watermark.
      --keep-chunks            Keep staged chunks and manifest in R2 after loading.
      --stage-only             Upload normalized chunks & manifest to R2 without starting
                               ImportWorkflow (load later with --load-staged <run-id>).
      --dry-run                Normalize and report counts without writing to R2 or loading.
      --verify                 Compare per-day, per-event-name counts against Hapsu via Basin SQL.
      --workflow-timeout-minutes <n>
                               Max minutes to wait for ImportWorkflow (0 = unlimited; default 1440).
      --collect-ip             Keep client SDK $ip in context.ip (matches ingest PRIVACY_COLLECT_IP=true).
      --no-user-agent          Drop User-Agent headers (matches ingest PRIVACY_COLLECT_USER_AGENT=false).
      --strip-query-string     Strip URL query strings (matches ingest PRIVACY_STRIP_URL_QUERY=true).
      --now <iso>              Fix the reference clock (UTC ISO 8601; cannot be in the future).
  -y, --yes                    Skip interactive prompts and confirmation (for scripts).
      --json                   Print one JSON report to stdout.
  -h, --help                   Show this help.

Credentials (environment only — never pass tokens as flags):
  POSTHOG_API_KEY              PostHog Personal API Key (only needed without --from-files).
  CLOUDFLARE_API_TOKEN / CF_API_TOKEN
                               Cloudflare token for Workflows, R2 staging and Basin SQL.
  HAPSU_DATA_TOKEN             Optional separate token for R2 / Basin SQL.
  HAPSU_R2_ACCESS_KEY_ID + HAPSU_R2_SECRET_ACCESS_KEY
                               Optional R2 S3 keys instead of deriving from token.
  BASIN_SQL_TOKEN / HAPSU_SQL_TOKEN
                               Optional separate token for --verify Basin SQL queries.

Exit status: 0 done, 1 failed or verification mismatch, 2 usage or configuration error.
`;

const OPTIONS = {
  "posthog-project": { type: "string" },
  "posthog-host": { type: "string" },
  "from-files": { type: "string", multiple: true },
  "load-staged": { type: "string" },
  attach: { type: "string" },
  "run-id": { type: "string" },
  project: { type: "string", short: "p" },
  instance: { type: "string" },
  name: { type: "string" },
  "account-id": { type: "string" },
  bucket: { type: "string" },
  workflow: { type: "string" },
  prefix: { type: "string" },
  namespace: { type: "string" },
  from: { type: "string" },
  to: { type: "string" },
  "retention-days": { type: "string" },
  "window-days": { type: "string" },
  "export-lookback-days": { type: "string" },
  "workflow-timeout-minutes": { type: "string" },
  "work-dir": { type: "string" },
  "keep-downloads": { type: "boolean" },
  "no-watermark": { type: "boolean" },
  "keep-chunks": { type: "boolean" },
  "stage-only": { type: "boolean" },
  "dry-run": { type: "boolean" },
  verify: { type: "boolean" },
  "collect-ip": { type: "boolean" },
  "no-user-agent": { type: "boolean" },
  "strip-query-string": { type: "boolean" },
  now: { type: "string" },
  yes: { type: "boolean", short: "y" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

type Flags = ReturnType<typeof parseImportArgs>["values"];

function parseImportArgs(args: readonly string[]) {
  try {
    return parseArgs({ args: [...args], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
}

export interface ImportCommandDeps {
  readonly ui?: WizardUi;
  readonly createStore?: (cfg: {
    accountId: string;
    bucket: string;
    prefix: string;
    env: Io["env"];
    fetch: typeof fetch;
  }) => Promise<ObjectStore>;
  readonly createCloudflareApi?: (token: string, accountId: string, io: Io) => CloudflareApi;
  readonly createPostHogClient?: (cfg: {
    host: string;
    projectId: string;
    apiKey: string;
    io: Io;
  }) => PostHogClient;
  readonly createQueryEngine?: (cfg: {
    accountId: string;
    bucket: string;
    token: string;
    fetch: typeof fetch;
  }) => QueryEngine;
  readonly workflowPollIntervalMs?: number;
}

export async function importCommand(
  args: readonly string[],
  rawIo: Io,
  deps: ImportCommandDeps = {},
): Promise<number> {
  const { values: flags, positionals } = parseImportArgs(args);
  const [sub, ...extra] = positionals;
  if (flags.help || sub === undefined) {
    rawIo.stdout(IMPORT_HELP);
    return flags.help ? EXIT_OK : EXIT_USAGE;
  }
  if (sub !== "posthog") {
    throw new UsageError(`unknown import source "${sub}" (supported: posthog)`);
  }
  if (extra.length > 0) {
    throw new UsageError(`unexpected positional argument "${extra[0]}"`);
  }

  return runImportPostHog(flags, rawIo, deps);
}

interface ResolvedConfig {
  readonly mode: "api" | "files" | "load-staged" | "attach";
  readonly posthogHost: string;
  readonly posthogProjectId?: string;
  readonly posthogApiKey?: string;
  readonly fromFiles: readonly string[];
  readonly projectId?: string;
  readonly explicitRunId?: string;
  readonly instance?: string;
  readonly accountId?: string;
  readonly bucket?: string;
  readonly workflowName: string;
  readonly prefix: string;
  readonly namespace: string;
  readonly retentionDays: number;
  readonly retentionDaysExplicit: boolean;
  readonly windowDays: number;
  readonly exportLookbackDays: number;
  readonly workflowTimeoutMs: number;
  readonly explicitFrom?: string;
  readonly explicitTo?: string;
  readonly workDir?: string;
  readonly keepDownloads: boolean;
  readonly useWatermark: boolean;
  readonly keepChunks: boolean;
  readonly stageOnly: boolean;
  readonly dryRun: boolean;
  readonly verify: boolean;
  readonly collectIp: boolean;
  readonly collectUserAgent: boolean;
  readonly stripQueryString: boolean;
  readonly now: Date;
  readonly nowExplicit: boolean;
  readonly json: boolean;
  readonly yes: boolean;
}

async function runImportPostHog(flags: Flags, rawIo: Io, deps: ImportCommandDeps): Promise<number> {
  const secretEnvNames = [
    ...POSTHOG_API_KEY_ENV,
    ...TOKEN_ENV,
    "HAPSU_DATA_TOKEN",
    "HAPSU_R2_SECRET_ACCESS_KEY",
    "BASIN_SQL_TOKEN",
    "HAPSU_SQL_TOKEN",
  ];
  const io = redacting(rawIo, Object.fromEntries(secretEnvNames.map((n) => [n, rawIo.env[n]])));
  const redactor = new Redactor();
  for (const name of secretEnvNames) redactor.add(name, io.env[name]);

  const guided = io.interactive && flags.yes !== true && flags.json !== true && !isCiEnv(io.env);
  const ui = deps.ui ?? (guided ? createClackUi(io, { scrub: (t) => redactor.scrub(t) }) : null);
  const emitProgress = (msg: string) => {
    if (!ui && !flags.json) io.stderr(`[import] ${msg}\n`);
  };

  let cfg: ResolvedConfig;
  try {
    cfg = await resolveConfig(flags, io, ui);
  } catch (err) {
    if (err instanceof CancelledError) {
      ui?.cancel(err.message);
      return EXIT_FAILED;
    }
    throw err;
  }

  // Handle `--attach <run-id>` and `--load-staged <run-id>` before staging logic.
  if (cfg.mode === "attach" || cfg.mode === "load-staged") {
    return runWorkflowOnlyMode(cfg, io, ui, deps, emitProgress);
  }

  const projectId = cfg.projectId as string;
  const window = allowedDayWindow(cfg.now, cfg.retentionDays);

  // --- Upfront preflight: validate ALL credentials & Workflow BEFORE exporting or staging (H5) ---
  const needsStore =
    !cfg.dryRun || (cfg.mode === "api" && cfg.useWatermark && Boolean(cfg.accountId && cfg.bucket));
  const needsWorkflow = !cfg.dryRun && !cfg.stageOnly;
  const needsVerifySql = cfg.verify && !cfg.dryRun && !cfg.stageOnly;

  const missingCreds: string[] = [];
  if (cfg.mode === "api" && !cfg.posthogApiKey) {
    missingCreds.push(`PostHog API key: ${POSTHOG_API_KEY_ENV.join(" / ")} (env only)`);
  }
  if ((needsStore || needsWorkflow || needsVerifySql) && !cfg.accountId) {
    missingCreds.push(`account: --account-id or ${ACCOUNT_ENV.join(" / ")}`);
  }
  if ((needsStore || needsVerifySql) && !cfg.bucket) {
    missingCreds.push(`bucket: --instance <name>, --bucket, or ${BUCKET_ENV.join(" / ")}`);
  }
  const cfToken = resolveToken(io.env);
  if (needsWorkflow && !cfToken) {
    missingCreds.push(`Cloudflare API token: ${TOKEN_ENV.join(" / ")} (env only)`);
  }
  const sqlToken = resolveToken(io.env, ["BASIN_SQL_TOKEN", "HAPSU_SQL_TOKEN", "HAPSU_DATA_TOKEN"]);
  if (needsVerifySql && !sqlToken) {
    missingCreds.push(
      "SQL token: BASIN_SQL_TOKEN / HAPSU_SQL_TOKEN / HAPSU_DATA_TOKEN / CLOUDFLARE_API_TOKEN",
    );
  }
  if (missingCreds.length > 0) {
    throw missingError(missingCreds);
  }

  let store: ObjectStore | null = null;
  let stagingStore: ObjectStore | null = null;
  const stagingPrefix = cfg.prefix.endsWith(IMPORT_STAGING_SUBPREFIX)
    ? cfg.prefix
    : `${cfg.prefix}${IMPORT_STAGING_SUBPREFIX}`;
  if (needsStore) {
    store = deps.createStore
      ? await deps.createStore({
          accountId: cfg.accountId as string,
          bucket: cfg.bucket as string,
          prefix: cfg.prefix,
          env: io.env,
          fetch: io.fetch,
        })
      : await openR2ImportStore(cfg.accountId as string, cfg.bucket as string, cfg.prefix, io);
    stagingStore = deps.createStore
      ? await deps.createStore({
          accountId: cfg.accountId as string,
          bucket: cfg.bucket as string,
          prefix: stagingPrefix,
          env: io.env,
          fetch: io.fetch,
        })
      : await openR2ImportStore(cfg.accountId as string, cfg.bucket as string, stagingPrefix, io);
  }

  let cfApi: CloudflareApi | null = null;
  if (needsWorkflow) {
    cfApi = deps.createCloudflareApi
      ? deps.createCloudflareApi(cfToken as string, cfg.accountId as string, io)
      : new CloudflareApi(cfToken as string, cfg.accountId as string, io.fetch, {
          sleep: io.sleep,
        });
    // Fail fast if the target Workflow does not exist or token lacks Workflows permission.
    try {
      await cfApi.getWorkflow(cfg.workflowName);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        throw new UsageError(
          `ImportWorkflow "${cfg.workflowName}" not found in Cloudflare account (check --instance / --workflow)`,
        );
      }
      throw err;
    }
  }

  // Determine active [fromDay, toDay] range (checking watermark in API mode if --from omitted).
  const wmScope: WatermarkScope | null =
    cfg.mode === "api" && cfg.posthogProjectId
      ? {
          posthogHost: cfg.posthogHost,
          posthogProjectId: cfg.posthogProjectId,
          hapsuProjectId: projectId,
        }
      : null;

  let existingWatermark: ImportWatermark | null = null;
  if (wmScope && cfg.useWatermark && store) {
    const snap = await readWatermark(store, wmScope);
    existingWatermark = snap?.watermark ?? null;
  }

  let fromDay = cfg.explicitFrom;
  let toDay = cfg.explicitTo;
  if (cfg.mode === "api") {
    if (!fromDay) {
      if (existingWatermark) {
        const nextAfterWatermark = addUtcDays(existingWatermark.last_completed_day, 1);
        fromDay = maxUtcDay(nextAfterWatermark, window.earliestDay);
      } else {
        fromDay = window.earliestDay;
      }
    }
    if (!toDay) toDay = window.latestClosedDay;

    if (!cfg.explicitFrom && existingWatermark && fromDay > toDay) {
      const noopReport = {
        ok: true,
        status: "up_to_date",
        source: "posthog",
        project_id: projectId,
        posthog_project_id: cfg.posthogProjectId,
        watermark: existingWatermark,
        window,
      };
      emitReport(
        io,
        cfg.json,
        noopReport,
        () =>
          `Already up to date through ${existingWatermark.last_completed_day} (latest closed UTC day: ${window.latestClosedDay}).\n`,
      );
      return EXIT_OK;
    }
    validateRequestedRange(fromDay, toDay, window);
  } else if (fromDay || toDay) {
    fromDay = fromDay ?? window.earliestDay;
    toDay = toDay ?? window.latestClosedDay;
    validateRequestedRange(fromDay, toDay, window);
  }

  const runId = cfg.explicitRunId ?? newImportRunId(cfg.now);

  // Guided confirmation before touching PostHog / R2 / Workflows.
  if (ui && !cfg.yes) {
    const summaryLines = [
      `Source:      ${cfg.mode === "api" ? `PostHog project ${cfg.posthogProjectId} (${cfg.posthogHost})` : `${cfg.fromFiles.length} local path(s)`}`,
      `Target:      project "${projectId}"${cfg.bucket ? ` -> r2://${cfg.bucket}/${cfg.prefix}` : ""}`,
      `Window:      ${fromDay ?? window.earliestDay} .. ${toDay ?? window.latestClosedDay} (closed <= ${window.latestClosedDay})`,
      `Mode:        ${cfg.dryRun ? "dry-run (no writes)" : cfg.stageOnly ? "stage only (no workflow)" : `stage + ${cfg.workflowName}${cfg.verify ? " + verify" : ""}`}`,
    ];
    ui.note(summaryLines.join("\n"), "Import plan");
    const proceed = await ui.confirm({
      message: cfg.dryRun ? "Run dry-run normalization?" : "Start PostHog history import?",
      initialValue: true,
    });
    if (!proceed) {
      ui.cancel("Import cancelled.");
      return EXIT_FAILED;
    }
  }

  // --- Export & normalize/stage ---
  let tempWorkDir: string | null = null;
  let stagingSucceeded = false;
  let staging: StagingResult;
  let posthogClient: PostHogClient | null = null;
  let exportedWindows = 0;

  const stager = new ImportStager({
    runId,
    projectId,
    allowedWindow: window,
    ...(fromDay && toDay ? { filterRange: { fromDay, toDay } } : {}),
    ...(cfg.workDir ? { spoolParentDir: cfg.workDir } : {}),
    privacy: {
      collectIp: cfg.collectIp,
      collectUserAgent: cfg.collectUserAgent,
      stripUrlQuery: cfg.stripQueryString,
    },
    store: stagingStore,
    dryRun: cfg.dryRun,
    trackVerifyCounts: cfg.verify,
    onChunkUploaded: (info) => {
      emitProgress(
        `staged ${info.table}/${info.day} chunk ${info.chunkId} (${info.rows} rows, ${info.compressedBytes} B)`,
      );
    },
  });

  try {
    if (cfg.mode === "files") {
      const files = await resolveInputFiles(cfg.fromFiles);
      const runFiles = async () => {
        for (let i = 0; i < files.length; i++) {
          const file = files[i] as string;
          emitProgress(`reading file ${i + 1}/${files.length}: ${file}`);
          await stager.addFile(file);
        }
      };
      if (ui) {
        await withSpinner(ui, `Normalizing ${files.length} local file(s)`, async () => {
          await runFiles();
        });
      } else {
        await runFiles();
      }
    } else {
      posthogClient = deps.createPostHogClient
        ? deps.createPostHogClient({
            host: cfg.posthogHost,
            projectId: cfg.posthogProjectId as string,
            apiKey: cfg.posthogApiKey as string,
            io,
          })
        : new PostHogClient({
            host: cfg.posthogHost,
            projectId: cfg.posthogProjectId as string,
            apiKey: cfg.posthogApiKey as string,
            fetch: io.fetch,
            sleep: io.sleep,
          });

      let workDir = cfg.workDir;
      if (!workDir) {
        tempWorkDir = await mkdtemp(join(tmpdir(), "hapsu-import-"));
        workDir = tempWorkDir;
      }

      // H1: Request a superset interval [from - lookback, to + 1] from PostHog and let the
      // stager select rows strictly by created_at UTC day in [from, to].
      const { exportFromDay, exportToDay } = exportSupersetRange(
        fromDay as string,
        toDay as string,
        cfg.exportLookbackDays,
        1,
      );
      const exportWindows = splitIntoExportWindows(exportFromDay, exportToDay, cfg.windowDays);
      exportedWindows = exportWindows.length;
      const client = posthogClient;

      for (let i = 0; i < exportWindows.length; i++) {
        const win = exportWindows[i] as (typeof exportWindows)[number];
        const label = `Exporting window ${i + 1}/${exportWindows.length} (${win.fromDay}..${win.toDay})`;
        const res = ui
          ? await withSpinner(ui, label, () =>
              client.exportWindowToDir(win, workDir, (m) => emitProgress(m)),
            )
          : await client.exportWindowToDir(win, workDir, (m) => emitProgress(m));

        let windowRowsRead = 0;
        for (const partFile of res.localFiles) {
          windowRowsRead += await stager.addFile(partFile);
        }
        // L3: Guard against truncated downloads when PostHog reported records_completed.
        if (res.recordsCompleted !== null && windowRowsRead < res.recordsCompleted) {
          throw new Error(
            `PostHog export ${res.exportRunId} (${win.fromDay}..${win.toDay}) reported ${res.recordsCompleted} rows but only ${windowRowsRead} were read from downloaded parts`,
          );
        }
        await stager.flushSpoolBuffers();

        // M5: In temp-dir mode, delete raw downloaded parts right after spooling to keep disk bounded.
        if (tempWorkDir && !cfg.keepDownloads) {
          for (const partFile of res.localFiles) {
            await rm(partFile, { force: true }).catch(() => {});
          }
        }
      }
    }

    staging = await stager.finalize();
    stagingSucceeded = true;
  } catch (err) {
    await stager.disposeSpool();
    // H5: Never leave orphaned staged user-event chunks in R2 if staging fails before handoff.
    if (!cfg.keepChunks) {
      const cleaned = await stager.cleanupUploaded();
      if (cleaned > 0) emitProgress(`cleaned up ${cleaned} staged object(s) after failure`);
    }
    // M5: Preserve temp work directory on failure so the operator can inspect or resume via --work-dir.
    if (tempWorkDir) {
      io.stderr(`note: preserved export work directory for resume: ${tempWorkDir}\n`);
    }
    throw err;
  } finally {
    if (stagingSucceeded && tempWorkDir && !cfg.keepDownloads) {
      await rm(tempWorkDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // --- Trigger and follow ImportWorkflow (unless --dry-run, --stage-only, or 0 chunks) ---
  let workflowResult: RunImportWorkflowResult | null = null;
  if (needsWorkflow && staging.totalChunks > 0 && cfApi) {
    const wfInstanceId = newWorkflowInstanceId(runId);
    if (ui) {
      ui.info(`run_id: ${runId} · workflow instance: ${wfInstanceId}`);
    } else {
      emitProgress(
        `starting workflow ${cfg.workflowName} (run_id: ${runId}, instance_id: ${wfInstanceId})`,
      );
    }
    const runWf = () =>
      runImportWorkflow({
        api: cfApi,
        workflowName: cfg.workflowName,
        instanceId: wfInstanceId,
        params: {
          runId,
          // L7: Only forward retentionDays when explicitly passed so the container's setting is respected.
          ...(cfg.retentionDaysExplicit ? { retentionDays: cfg.retentionDays } : {}),
          now: cfg.now.toISOString(),
          keepChunks: cfg.keepChunks,
        },
        sleep: io.sleep,
        timeoutMs: cfg.workflowTimeoutMs,
        ...(deps.workflowPollIntervalMs !== undefined
          ? { pollIntervalMs: deps.workflowPollIntervalMs }
          : {}),
        onPoll: (info, completed) => {
          emitProgress(
            `workflow ${cfg.workflowName}/${wfInstanceId}: ${info.status ?? "unknown"} (${completed} step(s) done)`,
          );
        },
      });

    workflowResult = ui
      ? await withSpinner(
          ui,
          `Loading ${staging.days.length} day partition(s) via ${cfg.workflowName}`,
          runWf,
          {
            onSuccess: (r) =>
              `Loaded ${staging.days.length} day(s) via ${cfg.workflowName} (${r.status})`,
          },
        )
      : await runWf();
  }

  // --- Advance watermark monotonically & contiguously (M3) ---
  let updatedWatermark: ImportWatermark | null = existingWatermark;
  let watermarkNote: string | undefined;
  if (!cfg.dryRun && !cfg.stageOnly && wmScope && cfg.useWatermark && store && fromDay && toDay) {
    if (staging.counts.totalInputRows === 0) {
      watermarkNote = "skipped: export returned 0 rows";
    } else {
      const adv = await advanceWatermark(store, {
        ...wmScope,
        coveredFromDay: fromDay,
        completedThroughDay: toDay,
        runId,
        now: cfg.now,
      });
      updatedWatermark = adv.watermark;
      if (!adv.advanced && adv.skippedReason === "non_contiguous_gap") {
        watermarkNote = `kept at ${adv.watermark?.last_completed_day} (gap before ${fromDay})`;
      }
    }
  }

  // --- Optional `--verify` ---
  let verifyReport: VerifyReport | null = null;
  if (needsVerifySql) {
    const verifyFrom = fromDay ?? staging.days[0];
    const verifyTo = toDay ?? staging.days[staging.days.length - 1];
    if (verifyFrom && verifyTo) {
      const engine = deps.createQueryEngine
        ? deps.createQueryEngine({
            accountId: cfg.accountId as string,
            bucket: cfg.bucket as string,
            token: sqlToken as string,
            fetch: io.fetch,
          })
        : new BasinSqlClient({
            accountId: cfg.accountId as string,
            bucket: cfg.bucket as string,
            token: sqlToken as string,
            fetch: io.fetch,
          });

      const runVerify = async (): Promise<VerifyReport> => {
        let sourceCounts = staging.sourceCountsByDayEvent;
        let sourceKind: "posthog-hogql" | "local-files" = "local-files";
        const truncatedSlices: string[] = [];
        if (cfg.mode === "api" && posthogClient) {
          const ph = await posthogClient.queryEventCountsByDay(verifyFrom, verifyTo);
          sourceCounts = ph.counts;
          truncatedSlices.push(...ph.truncatedSlices);
          sourceKind = "posthog-hogql";
        }
        const basin = await queryHapsuEventCountsByDay({
          engine,
          namespace: cfg.namespace,
          projectId,
          fromDay: verifyFrom,
          toDay: verifyTo,
        });
        truncatedSlices.push(...basin.truncatedSlices);
        return reconcileCounts({
          sourceKind,
          fromDay: verifyFrom,
          toDay: verifyTo,
          sourceCounts,
          explainedLoss: staging.explainedLossByDayEvent,
          expectedDistinct: staging.expectedDistinctByDayEvent,
          hapsuCounts: basin.counts,
          truncatedSlices,
        });
      };

      verifyReport = ui
        ? await withSpinner(ui, "Verifying counts against Basin SQL", runVerify, {
            onSuccess: (r) =>
              r.ok
                ? `Verified ${r.checkedPairs} (day, event) pairs: ${r.totalHapsuEvents} events in Hapsu`
                : `Verification found ${r.mismatches.length} mismatch(es)`,
          })
        : await runVerify();
    }
  }

  const ok = verifyReport === null || verifyReport.ok;
  const status = cfg.dryRun
    ? "dry_run"
    : staging.totalChunks === 0
      ? "empty"
      : cfg.stageOnly
        ? "staged"
        : ok
          ? "imported"
          : "verify_failed";

  const report = {
    ok,
    status,
    run_id: runId,
    source: "posthog",
    mode: cfg.mode,
    project_id: projectId,
    ...(cfg.posthogProjectId ? { posthog_project_id: cfg.posthogProjectId } : {}),
    window: {
      earliest_day: window.earliestDay,
      latest_closed_day: window.latestClosedDay,
      ...(fromDay ? { from: fromDay } : {}),
      ...(toDay ? { to: toDay } : {}),
    },
    exported_windows: exportedWindows,
    staging: {
      manifest_key: staging.manifestKey,
      days: staging.days,
      day_count: staging.days.length,
      chunks: staging.totalChunks,
      uploaded_bytes: staging.uploadedBytes,
      counts: staging.counts,
    },
    ...(workflowResult
      ? {
          workflow: {
            name: cfg.workflowName,
            instance_id: workflowResult.instanceId,
            status: workflowResult.status,
            reattached: workflowResult.reattached,
            output: workflowResult.output,
          },
        }
      : {}),
    ...(updatedWatermark ? { watermark: updatedWatermark } : {}),
    ...(watermarkNote ? { watermark_note: watermarkNote } : {}),
    ...(verifyReport ? { verify: verifyReport } : {}),
  };

  emitReport(io, cfg.json, report, () => formatHumanReport(report, verifyReport, watermarkNote));
  if (ui) {
    if (ok) {
      ui.outro(`PostHog import ${status} (run_id: ${runId}).`);
    } else {
      ui.error("Import loaded, but --verify found count mismatches.");
    }
  }
  return ok ? EXIT_OK : EXIT_FAILED;
}

/** Handles `--load-staged <run-id>` and `--attach <run-id>` without re-staging. */
async function runWorkflowOnlyMode(
  cfg: ResolvedConfig,
  io: Io,
  ui: WizardUi | null,
  deps: ImportCommandDeps,
  emitProgress: (msg: string) => void,
): Promise<number> {
  const runId = cfg.explicitRunId as string;
  const cfToken = resolveToken(io.env);
  const missing: string[] = [];
  if (!cfg.accountId) missing.push(`account: --account-id or ${ACCOUNT_ENV.join(" / ")}`);
  if (!cfToken) missing.push(`Cloudflare API token: ${TOKEN_ENV.join(" / ")} (env only)`);
  if (missing.length > 0) throw missingError(missing);

  const cfApi = deps.createCloudflareApi
    ? deps.createCloudflareApi(cfToken as string, cfg.accountId as string, io)
    : new CloudflareApi(cfToken as string, cfg.accountId as string, io.fetch, {
        sleep: io.sleep,
      });

  const wfInstanceId = cfg.mode === "attach" ? runId : newWorkflowInstanceId(runId);
  const action = () =>
    cfg.mode === "attach"
      ? followImportWorkflow({
          api: cfApi,
          workflowName: cfg.workflowName,
          instanceId: wfInstanceId,
          sleep: io.sleep,
          timeoutMs: cfg.workflowTimeoutMs,
          ...(deps.workflowPollIntervalMs !== undefined
            ? { pollIntervalMs: deps.workflowPollIntervalMs }
            : {}),
          onPoll: (info, completed) => {
            emitProgress(
              `workflow ${cfg.workflowName}/${wfInstanceId}: ${info.status ?? "unknown"} (${completed} step(s) done)`,
            );
          },
        })
      : runImportWorkflow({
          api: cfApi,
          workflowName: cfg.workflowName,
          instanceId: wfInstanceId,
          params: {
            runId,
            ...(cfg.retentionDaysExplicit ? { retentionDays: cfg.retentionDays } : {}),
            ...(cfg.nowExplicit ? { now: cfg.now.toISOString() } : {}),
            keepChunks: cfg.keepChunks,
          },
          sleep: io.sleep,
          timeoutMs: cfg.workflowTimeoutMs,
          ...(deps.workflowPollIntervalMs !== undefined
            ? { pollIntervalMs: deps.workflowPollIntervalMs }
            : {}),
          onPoll: (info, completed) => {
            emitProgress(
              `workflow ${cfg.workflowName}/${wfInstanceId}: ${info.status ?? "unknown"} (${completed} step(s) done)`,
            );
          },
        });

  const wf = ui
    ? await withSpinner(
        ui,
        `${cfg.mode === "attach" ? "Following" : "Loading staged"} run ${runId} via ${cfg.workflowName}`,
        action,
      )
    : await action();

  const report = {
    ok: true,
    status: "imported",
    mode: cfg.mode,
    run_id: runId,
    workflow: {
      name: cfg.workflowName,
      instance_id: wf.instanceId,
      status: wf.status,
      reattached: wf.reattached,
      output: wf.output,
    },
  };
  emitReport(
    io,
    cfg.json,
    report,
    () => `ImportWorkflow ${cfg.workflowName}/${wf.instanceId}: ${wf.status}\n`,
  );
  return EXIT_OK;
}

async function resolveConfig(flags: Flags, io: Io, ui: WizardUi | null): Promise<ResolvedConfig> {
  if (ui) ui.intro("hapsu import posthog");

  const now = parseNow(flags.now, io.now);
  // L5: Reject future --now upfront (matching X2's MAX_FUTURE_NOW_SKEW).
  if (flags.now && now.getTime() > io.now().getTime() + MAX_FUTURE_NOW_SKEW_MS) {
    throw new UsageError(
      `--now (${flags.now}) is in the future; reference clock cannot be ahead of current UTC time`,
    );
  }

  // L4: Reject conflicting flag combinations upfront.
  if (flags.verify && (flags["dry-run"] || flags["stage-only"])) {
    throw new UsageError("--verify cannot be combined with --dry-run or --stage-only");
  }
  if (flags["load-staged"] && flags.attach) {
    throw new UsageError("use either --load-staged or --attach, not both");
  }
  if (flags["dry-run"] && flags["stage-only"]) {
    throw new UsageError("use either --dry-run or --stage-only, not both");
  }

  const retentionDays = parsePositiveInt(
    flags["retention-days"],
    DEFAULT_RETENTION_DAYS,
    "--retention-days",
  );
  const windowDays = parsePositiveInt(
    flags["window-days"],
    MAX_EXPORT_WINDOW_DAYS,
    "--window-days",
  );
  if (windowDays > MAX_EXPORT_WINDOW_DAYS) {
    throw new UsageError(
      `--window-days (${windowDays}) exceeds PostHog's ${MAX_EXPORT_WINDOW_DAYS}-day maximum per export`,
    );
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

  const instance = (flags.instance ?? flags.name)?.trim() || io.env.HAPSU_INSTANCE?.trim();
  const derivedNames = instance ? instanceNames(instance) : null;
  const accountId = flags["account-id"]?.trim() || firstEnv(io.env, ACCOUNT_ENV);
  const workflowName =
    flags.workflow?.trim() ||
    io.env.HAPSU_IMPORT_WORKFLOW?.trim() ||
    derivedNames?.importWorkflow ||
    "hapsu-jobs-import";
  const prefix = normalizePrefix(flags.prefix ?? io.env.HAPSU_IMPORT_PREFIX);
  const namespace = flags.namespace?.trim() || io.env.HAPSU_NAMESPACE?.trim() || "hapsu";

  // Workflow-only modes (`--load-staged <run-id>` / `--attach <run-id>`)
  if (flags["load-staged"] || flags.attach) {
    const mode = flags.attach ? "attach" : "load-staged";
    const runIdRaw = (flags.attach ?? flags["load-staged"]) as string;
    if (
      flags["dry-run"] ||
      flags["stage-only"] ||
      (flags["from-files"]?.length ?? 0) > 0 ||
      flags["posthog-project"]
    ) {
      throw new UsageError(
        `--${mode} cannot be combined with --dry-run, --stage-only, --from-files, or --posthog-project`,
      );
    }
    const explicitRunId = validateImportRunId(runIdRaw, `--${mode}`);
    return {
      mode,
      posthogHost: DEFAULT_POSTHOG_HOST,
      fromFiles: [],
      explicitRunId,
      ...(instance ? { instance } : {}),
      ...(accountId ? { accountId } : {}),
      workflowName,
      prefix,
      namespace,
      retentionDays,
      retentionDaysExplicit: flags["retention-days"] !== undefined,
      windowDays,
      exportLookbackDays,
      workflowTimeoutMs: workflowTimeoutMin * 60_000,
      keepDownloads: false,
      useWatermark: false,
      keepChunks: flags["keep-chunks"] === true,
      stageOnly: false,
      dryRun: false,
      verify: false,
      collectIp: false,
      collectUserAgent: true,
      stripQueryString: false,
      now,
      nowExplicit: flags.now !== undefined,
      json: flags.json === true,
      yes: flags.yes === true,
    };
  }

  const fromFilesFlag = flags["from-files"] ?? [];
  let mode: "api" | "files" = fromFilesFlag.length > 0 ? "files" : "api";
  if (fromFilesFlag.length > 0 && flags["posthog-project"]) {
    throw new UsageError("use either --from-files or --posthog-project, not both");
  }

  let fromFiles: string[] = [...fromFilesFlag];
  let posthogProjectId = flags["posthog-project"]?.trim();
  let posthogHostRaw = flags["posthog-host"]?.trim() || io.env.POSTHOG_HOST?.trim();

  if (ui && fromFiles.length === 0 && !posthogProjectId) {
    mode = await ui.select({
      message: "Where should events be read from?",
      options: [
        {
          value: "api",
          label: "PostHog API (File Download Batch Export)",
          hint: "uses POSTHOG_API_KEY from env",
        },
        {
          value: "files",
          label: "Local files (--from-files)",
          hint: ".jsonl or .jsonl.gz from disk",
        },
      ],
      initialValue: "api",
    });
  }

  if (mode === "api") {
    if (!posthogHostRaw && ui) {
      posthogHostRaw = await ui.text({
        message: "PostHog host URL",
        defaultValue: DEFAULT_POSTHOG_HOST,
        placeholder: DEFAULT_POSTHOG_HOST,
      });
    }
    if (!posthogProjectId && ui) {
      posthogProjectId = await ui.text({
        message: "PostHog project ID",
        placeholder: "12345",
        validate: (v) => (v.trim() ? undefined : "PostHog project ID is required"),
      });
    }
    if (!posthogProjectId) {
      throw new UsageError(
        "missing --posthog-project <id> (or pass --from-files <path> to import local export files)",
      );
    }
    posthogProjectId = validatePostHogProjectId(posthogProjectId);
  } else {
    if (fromFiles.length === 0 && ui) {
      const rawPaths = await ui.text({
        message: "Path to .jsonl / .jsonl.gz file or directory",
        validate: (v) => (v.trim() ? undefined : "at least one path is required"),
      });
      fromFiles = [rawPaths.trim()];
    }
    if (fromFiles.length === 0) {
      throw new UsageError("missing --from-files <path>");
    }
  }

  const posthogHost = normalizePostHogHost(posthogHostRaw);

  let rawProject = flags.project?.trim();
  if (!rawProject && ui) {
    rawProject = await ui.text({
      message: "Hapsu project_id for imported rows",
      placeholder: "my-app",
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
  if (!rawProject) {
    throw new UsageError("missing --project <id>: imported rows require a Hapsu project_id");
  }
  const projectId = validateImportProjectId(rawProject);

  let resolvedInstance = instance;
  let bucket = flags.bucket?.trim() || firstEnv(io.env, BUCKET_ENV);
  if (!resolvedInstance && !bucket && ui && !flags["dry-run"]) {
    resolvedInstance = (
      await ui.text({
        message: "Hapsu instance name (derives bucket & ImportWorkflow)",
        placeholder: "hapsu-prod-abc123",
      })
    ).trim();
  }
  const finalDerived = resolvedInstance ? instanceNames(resolvedInstance) : null;
  if (!bucket && finalDerived) bucket = finalDerived.bucket;
  const finalWorkflowName =
    flags.workflow?.trim() ||
    io.env.HAPSU_IMPORT_WORKFLOW?.trim() ||
    finalDerived?.importWorkflow ||
    "hapsu-jobs-import";

  const explicitRunId = flags["run-id"]
    ? validateImportRunId(flags["run-id"], "--run-id")
    : undefined;
  const explicitFrom = flags.from ? parseUtcDay(flags.from, "--from") : undefined;
  const explicitTo = flags.to ? parseUtcDay(flags.to, "--to") : undefined;
  const posthogApiKey = firstEnv(io.env, POSTHOG_API_KEY_ENV);

  return {
    mode,
    posthogHost,
    ...(posthogProjectId ? { posthogProjectId } : {}),
    ...(posthogApiKey ? { posthogApiKey } : {}),
    fromFiles,
    projectId,
    ...(explicitRunId ? { explicitRunId } : {}),
    ...(resolvedInstance ? { instance: resolvedInstance } : {}),
    ...(accountId ? { accountId } : {}),
    ...(bucket ? { bucket } : {}),
    workflowName: finalWorkflowName,
    prefix,
    namespace,
    retentionDays,
    retentionDaysExplicit: flags["retention-days"] !== undefined,
    windowDays,
    exportLookbackDays,
    workflowTimeoutMs: workflowTimeoutMin * 60_000,
    ...(explicitFrom ? { explicitFrom } : {}),
    ...(explicitTo ? { explicitTo } : {}),
    ...(flags["work-dir"] ? { workDir: flags["work-dir"] } : {}),
    keepDownloads: flags["keep-downloads"] === true,
    useWatermark: flags["no-watermark"] !== true,
    keepChunks: flags["keep-chunks"] === true,
    stageOnly: flags["stage-only"] === true,
    dryRun: flags["dry-run"] === true,
    verify: flags.verify === true,
    collectIp: flags["collect-ip"] === true,
    collectUserAgent: flags["no-user-agent"] !== true,
    stripQueryString: flags["strip-query-string"] === true,
    now,
    nowExplicit: flags.now !== undefined,
    json: flags.json === true,
    yes: flags.yes === true,
  };
}

async function openR2ImportStore(
  accountId: string,
  bucket: string,
  prefix: string,
  io: Io,
): Promise<ObjectStore> {
  const keyId = io.env.HAPSU_R2_ACCESS_KEY_ID?.trim();
  const secret = io.env.HAPSU_R2_SECRET_ACCESS_KEY?.trim();
  if ((keyId && !secret) || (!keyId && secret)) {
    throw new UsageError(
      "set both HAPSU_R2_ACCESS_KEY_ID and HAPSU_R2_SECRET_ACCESS_KEY, or neither",
    );
  }
  let credentials: { accessKeyId: string; secretAccessKey: string };
  if (keyId && secret) {
    credentials = { accessKeyId: keyId, secretAccessKey: secret };
  } else {
    const token = resolveToken(io.env, ["HAPSU_DATA_TOKEN"]);
    if (!token) {
      throw missingError([
        `R2 credentials: HAPSU_DATA_TOKEN / ${TOKEN_ENV.join(" / ")} or HAPSU_R2_ACCESS_KEY_ID + HAPSU_R2_SECRET_ACCESS_KEY`,
      ]);
    }
    credentials = await r2CredentialsFromToken(token, accountId, io.fetch, { sleep: io.sleep });
  }
  return new R2Store({
    accountId,
    bucket,
    prefix,
    credentials,
    fetch: io.fetch,
    retry: { sleep: io.sleep, maxAttempts: 4, maxElapsedMs: 60_000 },
  });
}

function firstEnv(env: Io["env"], names: readonly string[]): string | undefined {
  for (const name of names) {
    const v = env[name]?.trim();
    if (v) return v;
  }
  return undefined;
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

function emitReport(io: Io, json: boolean, report: unknown, formatText: () => string): void {
  if (json) {
    io.stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    io.stdout(formatText());
  }
}

function formatHumanReport(
  report: {
    status: string;
    run_id: string;
    project_id: string;
    staging: {
      day_count: number;
      chunks: number;
      counts: StagingResult["counts"];
    };
  },
  verify: VerifyReport | null,
  watermarkNote?: string,
): string {
  const c = report.staging.counts;
  const lines: string[] = [
    `PostHog import: ${report.status} (run_id: ${report.run_id}, project: ${report.project_id})`,
    `  Input rows:    ${c.totalInputRows}`,
    `  Events staged: ${c.acceptedEvents} across ${report.staging.day_count} closed UTC day(s) (${report.staging.chunks} chunk(s))`,
    `  Edges staged:  ${c.acceptedEdges}`,
  ];
  const formatBucket = (label: string, rec: Record<string, number>) => {
    const entries = Object.entries(rec).sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) return;
    lines.push(`  ${label}: ${entries.map(([k, v]) => `${k}=${v}`).join(", ")}`);
  };
  formatBucket("Discarded", c.discarded);
  formatBucket("Rejected", c.rejected);
  formatBucket("Out-of-window", c.outOfWindow);
  formatBucket("Dropped edges", c.droppedEdges);
  if (watermarkNote) {
    lines.push(`  Watermark:     ${watermarkNote}`);
  }

  if (verify) {
    lines.push(
      `  Verify (${verify.sourceKind}): ${verify.ok ? "PASS" : "FAIL"} (${verify.checkedPairs} day/event pairs, Hapsu=${verify.totalHapsuEvents}, expected=${verify.totalExpectedImported}, explained_loss=${verify.totalExplainedLoss})`,
    );
    if (verify.totalExportOmissions > 0) {
      const pct = (verify.exportOmissionRatio * 100).toFixed(2);
      lines.push(
        `  PostHog export omissions: ${verify.totalExportOmissions} (${pct}%, e.g. >7d offline-lag cutoff or cross-day duplicate UUIDs)`,
      );
    }
    if (verify.truncatedSlices.length > 0) {
      lines.push(`  Truncated slices: ${verify.truncatedSlices.join(", ")}`);
    }
    if (verify.mismatches.length > 0) {
      const rows = verify.mismatches
        .slice(0, 20)
        .map((m) => [
          m.day,
          m.eventName,
          String(m.sourceCount),
          String(m.explainedLoss),
          String(m.expectedImported),
          String(m.hapsuCount),
          m.reason,
        ]);
      lines.push(
        table([["DAY", "EVENT", "SOURCE", "LOSS", "EXPECTED", "HAPSU", "REASON"], ...rows]),
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
