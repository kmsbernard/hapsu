/**
 * `hapsu init`: stand up one complete instance.
 *
 * Structured in three composable phases so guided setup (D7) and post-deploy extensions
 * (D9 custom domains, D10 Cloudflare Access) plug in without duplicating flow or mixing
 * terminal UI branches into core provisioning logic:
 *
 *   1. `planInit`        — read-only preflight (if not already run) + fresh account discovery.
 *   2. `applyInit`       — executes missing create/deploy/verify steps via an `InitReporter`.
 *   3. `renderInitResult` — renders JSON, plain, or guided final summary & snippets.
 *
 * Every step first checks the account (instance.ts) and is skipped when its resource already
 * exists, so re-running after a failure resumes where it stopped. Worker deploys are decided per
 * Worker: one that exists with its required secrets is kept as it is, and one that must be
 * repaired is redeployed in place with its other secrets and its variables kept. So the write key
 * and the MCP token are issued only to a Worker that has none, and whatever this run issued is
 * returned on any later failure, because no later run can read it back. Neither generated
 * credentials (`writeKey`, `mcpToken`) nor data/SQL tokens are ever stored locally (only the
 * Deploy token may be stored in the OS keychain via prompted opt-in or `hapsu auth login`).
 * A run against a complete instance changes nothing.
 */

import { EXIT_FAILED, EXIT_OK, type Io, Redactor } from "../io.ts";
import type { RetryDeps } from "../net.ts";
import {
  ACCESS_SERVICE_TOKENS_URL,
  AccessApplyError,
  type AccessConfig,
  type AccessOutcome,
  accessCommandFlags,
  applyAccess,
  buildAccessPolicies,
  type PlannedAccessConfig,
  preflightAccess,
  promptAccess,
} from "./access.ts";
import { ApiError, type CloudflareApi } from "./api.ts";
import { recordInstanceInLocalConfig } from "./auth-resolver.ts";
import {
  buildPreflightBlocker,
  classifyStepFailure,
  dnsRecordsLinks,
  type RemediationJson,
  type TokenScope,
  tokenEditLinks,
  toRemediationJson,
} from "./blockers.ts";
import { writeBucketMarker } from "./bucket.ts";
import { type Check, deps, formatChecks, preflight, type Tokens } from "./context.ts";
import {
  DeployWorkerError,
  deployWorker,
  existingStreamIds,
  poll,
  verifyHealth,
} from "./deploy.ts";
import {
  applyCustomDomains,
  type CustomDomainConfig,
  DomainApplyError,
  type DomainOutcome,
  type PlannedDomainTarget,
  preflightCustomDomains,
  promptCustomDomains,
  targetsFromConfig,
} from "./domains.ts";
import {
  buildInitCommand,
  defaultQuotaBudgets,
  formatBytes,
  quotaSummary,
  shellQuote,
} from "./init-args.ts";
import {
  discover,
  existing,
  isComplete,
  isMcpAccessProtected,
  missingSecrets,
  QUOTA_CLASS,
  quotaNamespace,
  REQUIRED_SECRETS,
  type Snapshot,
  workerIngressUrl,
} from "./instance.ts";
import { BUCKET_MARKER_KEY, WORKER_MARKER_VAR, workerMarkerProblem } from "./marker.ts";
import { APPS, type App, type InstanceNames, NAMESPACE, TABLES, type Table } from "./naming.ts";
import { isSshSession, launchDashboardUrl, remediateStepFailure } from "./remediate.ts";
import { InitSession } from "./session.ts";
import { snippets } from "./snippets.ts";
import {
  type DeploySource,
  type QuotaBudgets,
  RELEASE_VERSION_VAR,
  workerConfig,
} from "./source.ts";
import { runTeardown } from "./teardown.ts";
import { CancelledError, type SpinnerHandle, type WizardUi } from "./ui.ts";
import { webhookSecretName } from "./webhook.ts";
import { runWranglerWithRetry, tail } from "./wrangler.ts";
import {
  hasWriteKeys,
  serializeWriteKeyMap,
  WRITE_KEYS_BINDING,
  writeKeyId,
  writeKeysProblem,
  writeKeysState,
} from "./write-keys.ts";

export { formatBytes, quotaSummary };

export interface ReproduceHint {
  readonly label: string;
  readonly command: string;
  readonly note?: string;
}

export interface InitOptions {
  readonly names: InstanceNames;
  readonly tokens: Tokens;
  readonly accountId: string;
  readonly source: DeploySource;
  readonly project: string;
  readonly dryRun: boolean;
  readonly json: boolean;
  /** Suppress every interactive prompt (including teardown-on-failure). */
  readonly nonInteractive?: boolean;
  readonly teardownOnFailure: boolean;
  /** Seconds to wait for newly deployed Worker or Custom Domain URLs to answer. */
  readonly verifyTimeoutSeconds: number;
  /** Per-key byte budgets for the ingest quota; absent keeps the committed defaults. */
  readonly quota?: QuotaBudgets;
  /** Optional preflight result already run by the wizard (still checked for `ok`). */
  readonly preflightResult?: { readonly ok: boolean; readonly checks: Check[] };
  /** Shared mutable redactor from the wizard so late secrets are scrubbed everywhere. */
  readonly redactor?: Redactor;
  /** Interactive UI instance for guided rendering (when set, uses the guided reporter). */
  readonly ui?: WizardUi;
  /** Equivalent non-interactive CLI command to display in guided mode. */
  readonly reproduce?: ReproduceHint;
  /** Optional Custom Domain flags (`--ingest-domain`, `--mcp-domain`, `--keep-workers-dev`). */
  readonly domains?: CustomDomainConfig;
  /** Pre-validated domain targets from the wizard to avoid duplicate zone lookups. */
  readonly plannedDomains?: readonly PlannedDomainTarget[];
  /** Optional Cloudflare Access flags (`--access`, `--access-allow`). */
  readonly access?: AccessConfig;
  /** Pre-validated Cloudflare Access config from the wizard. */
  readonly plannedAccess?: PlannedAccessConfig;
  /** Explicit source flags preserved in failure resume hints. */
  readonly sourceKind?: "package" | "repo";
  readonly repoFlag?: string;
  /** Optional display name of the Cloudflare account (for browser launch confirmation copy). */
  readonly accountName?: string;
  /** Whether the deploy token is account-owned or user-owned (for token-edit deep links). */
  readonly deployTokenScope?: TokenScope;
  /** True if Workers Paid was upgraded earlier in this session (entitlement propagation hint). */
  readonly upgradedPaidInSession?: boolean;
  /** Env var names replaced mid-session so the final summary warns the shell env is stale. */
  readonly replacedEnvTokens?: readonly string[];
  /** Marks `_hapsu/instance.json` with `"disposable": true` (for automated runs). */
  readonly disposable?: boolean;
  /** True for `init --label` / `init --disposable` without `--name`: refuse if any resource exists. */
  readonly requireFresh?: boolean;
}

/**
 * The name of a write key's quota object: what the ingest Worker derives (32 hex characters of
 * the key's SHA-256, apps/ingest/src/shell/keys.ts) and logs as `key_id`. Not secret.
 */
export function quotaObjectName(writeKey: string): string {
  return writeKeyId(writeKey);
}

export interface Credentials {
  readonly writeKey: string;
  readonly mcpToken: string;
}

/** The credentials a run issued; a Worker that already had its own keeps it and is absent here. */
export interface IssuedCredentials {
  readonly write_key?: string;
  readonly mcp_token?: string;
}

type CredentialName = keyof IssuedCredentials;

/**
 * Where each credential lives, for upload, preservation and rotation hints. The write keys are
 * the plain-text variable INGEST_WRITE_KEYS (issue #320); the MCP token is a Worker secret.
 */
const CREDENTIAL = {
  write_key: { app: "ingest", binding: WRITE_KEYS_BINDING, label: "Write key" },
  mcp_token: { app: "mcp", binding: "MCP_AUTH_TOKENS", label: "MCP token" },
} as const satisfies Record<CredentialName, { app: App; binding: string; label: string }>;
const CREDENTIAL_NAMES = Object.keys(CREDENTIAL) as readonly CredentialName[];

/** True when a deploy of the credential's Worker would issue that credential. */
function credentialMissing(s: Snapshot, name: CredentialName): boolean {
  if (name === "write_key") return !hasWriteKeys(s.writeKeys);
  return missingSecrets(s, CREDENTIAL[name].app).includes(CREDENTIAL[name].binding);
}

interface Ctx {
  readonly o: InitOptions;
  /** Single mutable session owning tokens, CloudflareApi, WranglerRunner, and both Redactors. */
  readonly session: InitSession;
  readonly rawIo: Io;
  readonly creds: Credentials;
  /** The parts of `creds` this run uploaded and that are, or may be, live on a Worker. */
  readonly uploaded: Set<CredentialName>;
  /** Credentials a Worker already held when this run was planned. */
  readonly found: readonly CredentialName[];
  /** True ONLY after the `bucket` step (`r2 bucket create`) succeeds in this invocation. */
  createdBucketThisRun: boolean;
  snapshot: Snapshot;
}

function issuedCredentials(ctx: Ctx): IssuedCredentials | undefined {
  if (ctx.uploaded.size === 0) return undefined;
  return {
    ...(ctx.uploaded.has("write_key") ? { write_key: ctx.creds.writeKey } : {}),
    ...(ctx.uploaded.has("mcp_token") ? { mcp_token: ctx.creds.mcpToken } : {}),
  };
}

/** The credentials whose Worker exists in `s` and holds them. */
function credentialsIn(s: Snapshot): CredentialName[] {
  return CREDENTIAL_NAMES.filter((name) => !credentialMissing(s, name));
}

/** What a finished init kept. Only valid once every Worker exists; a failed run uses `found`. */
function keptCredentials(issued: IssuedCredentials | undefined): CredentialName[] {
  return CREDENTIAL_NAMES.filter((name) => issued?.[name] === undefined);
}

/**
 * The credential lines of an init summary. The write key stays readable in the ingest Worker's
 * variable, so `hapsu keys list` shows it again; the MCP token is a secret, shown only in this
 * run's output (the client snippets above it carry it too).
 */
function credentialLines(
  issued: IssuedCredentials,
  names: readonly CredentialName[],
  instanceNames: InstanceNames,
): string {
  return names
    .filter((name) => issued[name] !== undefined)
    .map(
      (name) =>
        `  ${CREDENTIAL[name].label}   ${issued[name]}\n` +
        (name === "write_key"
          ? `              (shown again any time: hapsu keys list --name ${instanceNames.instance})\n`
          : "              (shown only in this output: Hapsu stores no copy; keep it in a secret manager)\n"),
    )
    .join("");
}

/** Tells the operator that existing credentials were kept, and how to replace a lost one. */
function keptCredentialsNote(names: InstanceNames, kept: readonly CredentialName[]): string {
  if (kept.length === 0) return "";
  const what = kept
    .map((name) => (name === "write_key" ? "write keys" : "MCP token"))
    .join(" and ");
  const commands = kept.map((name) => {
    const { app, binding } = CREDENTIAL[name];
    return name === "write_key"
      ? `  write keys: hapsu keys list --name ${names.instance} shows them (the ${binding} variable on ${names.worker[app]}; instances made before 0.1.0-rc.6 hold a secret: run hapsu keys migrate --name ${names.instance} once)\n`
      : `  MCP token: hapsu mcp-token rotate --name ${names.instance} issues a new one (every client using the old one gets 401 until updated)\n`;
  });
  return (
    `The existing ${what} ${kept.includes("write_key") ? "were" : "was"} kept. If one is lost:\n` +
    commands.join("")
  );
}

function keptCredentialsJson(names: InstanceNames, kept: readonly CredentialName[]) {
  return kept.length > 0
    ? { credentials_preserved: kept, credentials_note: keptCredentialsNote(names, kept).trimEnd() }
    : {};
}

/**
 * True when a Worker exists with its required secrets and everything its own deploy creates.
 * Re-running `init` skips such a Worker, so a repair elsewhere never rotates live write keys or
 * MCP tokens, overwrites operator vars, or re-enables workers.dev.
 */
export function workerComplete(s: Snapshot, names: InstanceNames, app: App): boolean {
  if (s.workers[app] === undefined || missingSecrets(s, app).length > 0) return false;
  if (app === "ingest") return hasWriteKeys(s.writeKeys) && quotaNamespace(s, names) !== undefined;
  if (app === "jobs") return s.workflow && s.containerApps.length > 0;
  return true;
}

/** True when the ingest Worker exists now and holds a map (or its settings cannot be read). */
async function ingestMapAppeared(api: CloudflareApi, worker: string): Promise<boolean> {
  try {
    const [bindings, secrets] = await Promise.all([
      api.workerSettingsBindings(worker),
      api.workerSecretNames(worker),
    ]);
    return hasWriteKeys(writeKeysState(bindings, secrets));
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return false;
    throw err;
  }
}

/** True when a deploy of the ingest Worker would issue a new write key. */
export function issuesWriteKey(s: Snapshot): boolean {
  return credentialMissing(s, "write_key");
}

type StepKind = "create" | "deploy" | "verify";

export interface Step {
  readonly id: string;
  readonly label: string;
  readonly kind: StepKind;
  /** True when the account already has what this step makes. */
  done(s: Snapshot): boolean;
  /** Wrangler arguments, with tokens shown as placeholders when `display` is set. */
  args?(ctx: Ctx, display: boolean): string[];
  /** What a dry run says about a pending step, when more than its kind. */
  planned?(s: Snapshot): string;
  run(ctx: Ctx): Promise<string | undefined>;
}

export interface StepErrorMeta {
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly attempts?: number;
  readonly fullOutput?: string;
  readonly status?: number;
  readonly codes?: readonly number[];
}

export class StepError extends Error {
  override name = "StepError";
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly attempts?: number;
  readonly fullOutput?: string;
  readonly status?: number;
  readonly codes?: readonly number[];

  constructor(message: string, meta: StepErrorMeta = {}) {
    super(message);
    if (meta.exitCode !== undefined) this.exitCode = meta.exitCode;
    if (meta.timedOut !== undefined) this.timedOut = meta.timedOut;
    if (meta.attempts !== undefined) this.attempts = meta.attempts;
    if (meta.fullOutput !== undefined) this.fullOutput = meta.fullOutput;
    if (meta.status !== undefined) this.status = meta.status;
    if (meta.codes !== undefined) this.codes = meta.codes;
  }
}

const DATA = "<HAPSU_DATA_TOKEN>";

function wranglerStep(
  id: string,
  label: string,
  done: (s: Snapshot) => boolean,
  args: (ctx: Ctx, display: boolean) => string[],
  options: { readonly retryOnNetworkError?: boolean } = {},
): Step {
  return {
    id,
    label,
    kind: "create",
    done,
    args,
    async run(ctx) {
      const cmdArgs = args(ctx, false);
      if (options.retryOnNetworkError) {
        const res = await runWranglerWithRetry(ctx.session.wrangler, cmdArgs, {
          timeoutMs: 180_000,
          sleep: ctx.session.progressIo.sleep,
        });
        if (res.code !== 0) {
          const attempts = res.attempts > 1 ? ` (after ${res.attempts} attempts)` : "";
          throw new StepError(`wrangler exited ${res.code}${attempts}:\n${tail(res.output)}`, {
            exitCode: res.code,
            ...(res.timedOut ? { timedOut: true } : {}),
            attempts: res.attempts,
            fullOutput: res.output,
          });
        }
        return undefined;
      }
      const res = await ctx.session.wrangler.run(cmdArgs, { timeoutMs: 180_000 });
      if (res.code !== 0) {
        throw new StepError(`wrangler exited ${res.code}:\n${tail(res.output)}`, {
          exitCode: res.code,
          ...(res.timedOut ? { timedOut: true } : {}),
          fullOutput: res.output,
        });
      }
      return undefined;
    },
  };
}

function tableSteps(t: Table): Step[] {
  return [
    wranglerStep(
      `stream_${t}`,
      `create stream for ${t}`,
      (s) => s.streams[t] !== undefined,
      ({ o }) => [
        "basin",
        "pipelines",
        "streams",
        "create",
        o.names.stream[t],
        "--schema-file",
        o.source.schemaFile(t),
        // Workers write through bindings; the public HTTP endpoint stays off (it has no auth).
        "--http-enabled",
        "false",
        "--http-auth",
        "false",
      ],
    ),
    wranglerStep(
      `sink_${t}`,
      `create sink for ${t}`,
      (s) => s.sinks[t] !== undefined,
      ({ o, session }, display) => [
        "basin",
        "pipelines",
        "sinks",
        "create",
        o.names.sink[t],
        "--type",
        "r2-data-catalog",
        "--bucket",
        o.names.bucket,
        "--namespace",
        NAMESPACE,
        "--table",
        t,
        "--catalog-token",
        display ? DATA : session.tokens.data,
        "--roll-interval",
        "60",
      ],
    ),
    wranglerStep(
      `pipeline_${t}`,
      `create pipeline for ${t}`,
      (s) => s.pipelines[t] !== undefined,
      ({ o }) => [
        "basin",
        "pipelines",
        "create",
        o.names.pipeline[t],
        "--sql",
        `INSERT INTO ${o.names.sink[t]} SELECT * FROM ${o.names.stream[t]}`,
      ],
    ),
  ];
}

function deployStep(app: App, names: InstanceNames): Step {
  return {
    id: `deploy_${app}`,
    label: `deploy Worker ${app}`,
    kind: "deploy",
    done: (s) => workerComplete(s, names, app),
    planned: (s) => {
      if (s.workers[app] === undefined) return "deploy";
      const missing = [
        ...missingSecrets(s, app),
        ...(app === "ingest" && issuesWriteKey(s) ? [WRITE_KEYS_BINDING] : []),
      ];
      return `redeploy in place (${missing.length > 0 ? `sets missing ${missing.join(", ")}; ` : ""}other secrets and vars kept)`;
    },
    args: ({ snapshot }) => [
      "deploy",
      "-c",
      `<tmp>/${app}.wrangler.json`,
      ...(missingSecrets(snapshot, app).length > 0
        ? ["--secrets-file", `<tmp>/${app}.secrets.json`]
        : []),
      ...(snapshot.workers[app] !== undefined ? ["--keep-vars"] : []),
      ...(app === "jobs" ? ["--containers-rollout", "immediate"] : []),
    ],
    run: (ctx) => deploy(ctx, app),
  };
}

export function steps(names: InstanceNames): Step[] {
  return [
    wranglerStep(
      "bucket",
      "create R2 bucket",
      (s) => s.bucket,
      ({ o }) => ["r2", "bucket", "create", o.names.bucket],
    ),
    {
      id: "bucket_marker",
      label: "write bucket marker",
      kind: "create",
      done: (s) =>
        s.bucketMarker?.kind === "valid" && s.bucketMarker.marker.instance === names.instance,
      async run(ctx) {
        const d = deps(ctx.rawIo);
        await writeBucketMarker({
          accountId: ctx.o.accountId,
          bucket: ctx.o.names.bucket,
          storageToken: ctx.session.tokens.data,
          fetch: ctx.rawIo.fetch,
          retry: { sleep: ctx.rawIo.sleep, now: () => ctx.rawIo.now().getTime() },
          ...(d.s3Endpoint ? { endpoint: d.s3Endpoint } : {}),
          marker: {
            hapsu: 1,
            instance: ctx.o.names.instance,
            disposable: ctx.o.disposable === true,
            created_at: ctx.rawIo.now().toISOString(),
          },
        });
        return BUCKET_MARKER_KEY;
      },
    },
    wranglerStep(
      "catalog",
      "enable Basin Catalog",
      (s) => s.catalog?.status === "active",
      ({ o }) => ["basin", "catalog", "enable", o.names.bucket],
    ),
    wranglerStep(
      "compaction",
      "enable compaction",
      // Catalog enable may turn compaction on by itself; it only runs with a stored token.
      (s) => s.catalog?.compaction === "enabled" && s.catalog.credentialStatus === "present",
      ({ o, session }, display) => [
        "basin",
        "catalog",
        "compaction",
        "enable",
        o.names.bucket,
        "--target-size",
        "128",
        "--token",
        display ? DATA : session.tokens.data,
      ],
      { retryOnNetworkError: true },
    ),
    wranglerStep(
      "snapshot_expiration",
      "enable snapshot expiration (1 day)",
      (s) =>
        s.catalog?.snapshotExpiration === "enabled" &&
        s.catalog.maxSnapshotAge === "1d" &&
        (s.catalog.minSnapshotsToKeep === undefined || s.catalog.minSnapshotsToKeep === 5),
      ({ o, session }, display) => [
        "basin",
        "catalog",
        "snapshot-expiration",
        "enable",
        o.names.bucket,
        "--older-than-days",
        "1",
        "--retain-last",
        "5",
        "--token",
        display ? DATA : session.tokens.data,
      ],
      { retryOnNetworkError: true },
    ),
    ...TABLES.flatMap(tableSteps),
    deployStep("ingest", names),
    deployStep("mcp", names),
    deployStep("jobs", names),
    { id: "verify", label: "verify", kind: "verify", done: () => false, run: verify },
  ];
}

function secretsFor(ctx: Ctx, app: App): Record<string, string> {
  const { o, session, creds, snapshot } = ctx;
  switch (app) {
    case "ingest":
      // The write keys are a variable, not a secret (deploy() below, issue #320).
      return {};
    case "mcp":
      return {
        BASIN_ACCOUNT_ID: o.accountId,
        BASIN_BUCKET: o.names.bucket,
        BASIN_SQL_TOKEN: session.tokens.sql,
        MCP_AUTH_TOKENS: creds.mcpToken,
      };
    case "jobs": {
      const catalog = snapshot.catalog;
      if (!catalog?.catalogUri || !catalog.warehouse) {
        throw new StepError("the catalog has no URI or warehouse yet; re-run to resume");
      }
      return {
        HAPSU_CATALOG_TOKEN: session.tokens.data,
        HAPSU_CATALOG_URI: catalog.catalogUri,
        HAPSU_CATALOG_WAREHOUSE: catalog.warehouse,
      };
    }
  }
}

async function deploy(ctx: Ctx, app: App): Promise<string | undefined> {
  const { o } = ctx;
  const streamIds = existingStreamIds(ctx.snapshot, o.names);
  const config = workerConfig(app, o.source, o.names, {
    streamIds,
    ...(o.quota ? { quota: o.quota } : {}),
  });
  const worker = o.names.worker[app];
  const redeploy = ctx.snapshot.workers[app] !== undefined;
  // Redeploying an existing Worker keeps its remote workers.dev setting, so a repair never
  // silently re-enables workers.dev on a Worker locked behind a Custom Domain or Access.
  let workersDev: boolean | null = app !== "jobs";
  if (app !== "jobs" && redeploy) {
    workersDev = await ctx.session.api.workerSubdomainEnabled(worker);
    config.workers_dev = workersDev;
  }
  // Access stays active at the edge while its Worker is gone or lost the var, so set ACCESS_AUD.
  if (app === "mcp") {
    const existingAud = ctx.snapshot.mcpAccessAud ?? ctx.snapshot.accessApps[0]?.aud;
    if (existingAud) {
      const currentVars = (config.vars ?? {}) as Record<string, string>;
      config.vars = { ...currentVars, ACCESS_AUD: existingAud };
    }
  }
  if (redeploy) {
    // --keep-vars keeps only the vars the config does not name, so drop the defaults the Worker
    // already has a value for. Fails closed: without the current vars nothing is redeployed.
    const remote = new Set(
      (await ctx.session.api.workerSettingsBindings(worker)).map((b) => b.name),
    );
    const explicit = new Set([
      WORKER_MARKER_VAR,
      RELEASE_VERSION_VAR,
      ...(o.quota?.dailyBytes !== undefined ? ["QUOTA_DAILY_BYTES"] : []),
      ...(o.quota?.hourlyBytes !== undefined ? ["QUOTA_HOURLY_BYTES"] : []),
    ]);
    config.vars = Object.fromEntries(
      Object.entries((config.vars ?? {}) as Record<string, unknown>).filter(
        ([name]) => explicit.has(name) || !remote.has(name),
      ),
    );
  }
  // A Worker without a write-key map gets one, as a plain-text variable. A Worker that has one
  // (variable, legacy secret, or unreadable) is never given another: --keep-vars keeps the
  // variable and Wrangler keeps every secret, so live keys are never replaced.
  // The snapshot can be minutes old: read the map again right before issuing, and if one has
  // appeared since (another run, hapsu keys migrate), keep it and issue nothing. A 404 means the
  // Worker does not exist yet.
  const issueWriteKey =
    app === "ingest" &&
    issuesWriteKey(ctx.snapshot) &&
    !(await ingestMapAppeared(ctx.session.api, worker));
  if (issueWriteKey) {
    config.vars = {
      ...((config.vars ?? {}) as Record<string, unknown>),
      [WRITE_KEYS_BINDING]: serializeWriteKeyMap({ [ctx.creds.writeKey]: o.project }),
    };
  }
  const required = secretsFor(ctx, app);
  // Sanity: what we upload is exactly what the Worker needs, and the public Worker gets no token.
  if (Object.keys(required).sort().join() !== [...REQUIRED_SECRETS[app]].sort().join()) {
    throw new StepError(`internal: secrets for ${app} do not match its required list`);
  }
  // Wrangler keeps the secrets a deploy does not name, so upload only the missing ones.
  const missing = missingSecrets(ctx.snapshot, app);
  const secrets = Object.fromEntries(Object.entries(required).filter(([k]) => missing.includes(k)));
  const issued = issueWriteKey
    ? "write_key"
    : CREDENTIAL_NAMES.find((name) => CREDENTIAL[name].binding in secrets);
  // Marked before the deploy so that an interrupt during it still shows the credential.
  if (issued) ctx.uploaded.add(issued);
  try {
    await deployWorker(
      ctx.session.wrangler,
      o.source,
      app,
      config,
      ctx.session.progressIo,
      missing.length > 0 ? secrets : undefined,
      { keepVars: redeploy },
    );
  } catch (err) {
    // A failed or timed-out deploy may still have landed. The Worker lacked this credential
    // before, so finding it now means it is live; if that cannot be read, assume it is.
    if (issued) {
      const binding = CREDENTIAL[issued].binding;
      const landed = await ctx.session.api
        .workerSettingsBindings(worker)
        .then((found) => found.some((b) => b.name === binding))
        // 404: the Worker was never created, so nothing landed.
        .catch((e: unknown) => !(e instanceof ApiError && e.status === 404));
      if (!landed) ctx.uploaded.delete(issued);
    }
    throw err;
  }
  // jobs is private (workers_dev false): it has no URL to show.
  return app === "jobs"
    ? undefined
    : (workerIngressUrl(ctx.snapshot, o.names.worker[app], workersDev) ?? undefined);
}

// --- Verification ----------------------------------------------------------------------------

/** One MCP JSON-RPC call (JSON or SSE answer); `request` adds e.g. a timeout signal. */
export async function rpc(
  io: Io,
  url: string,
  token: string | undefined,
  body: unknown,
  request: Pick<RequestInit, "signal" | "redirect"> = {},
) {
  const res = await io.fetch(url, {
    ...request,
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const json = text.trimStart().startsWith("{")
    ? text
    : text
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5))
        .join("");
  let parsed: { result?: { tools?: { name?: string }[] } } | undefined;
  try {
    parsed = json ? JSON.parse(json) : undefined;
  } catch {
    parsed = undefined;
  }
  return { status: res.status, rpc: parsed };
}

async function verify(ctx: Ctx): Promise<string> {
  const { o, creds } = ctx;
  const io = ctx.session.progressIo;
  const [ingestDev, mcpDev] = await Promise.all([
    ctx.session.api.workerSubdomainEnabled(o.names.worker.ingest).catch(() => null),
    ctx.session.api.workerSubdomainEnabled(o.names.worker.mcp).catch(() => null),
  ]);
  const ingest = workerIngressUrl(ctx.snapshot, o.names.worker.ingest, ingestDev);
  const mcp = workerIngressUrl(ctx.snapshot, o.names.worker.mcp, mcpDev);
  const newWriteKey = ctx.uploaded.has("write_key");
  const newMcpToken = ctx.uploaded.has("mcp_token");
  if ((newWriteKey && !ingest) || (newMcpToken && !mcp))
    throw new StepError("the account has no reachable Worker URL (workers.dev or Custom Domain)");
  const timeout = ctx.session.registeredSubdomainInSession
    ? Math.max(o.verifyTimeoutSeconds, 300)
    : o.verifyTimeoutSeconds;
  const results: string[] = [];

  const mcpAccessProtected =
    isMcpAccessProtected(ctx.snapshot) && Boolean(mcp && !mcp.endsWith(".workers.dev"));
  for (const [app, base] of [
    ["ingest", ingest],
    ["mcp", mcp],
  ] as const) {
    if (base) {
      const accessProtected = app === "mcp" && mcpAccessProtected;
      await verifyHealth(io, app, base, timeout, { accessProtected });
      results.push(accessProtected ? `${app} /healthz (Access-protected)` : `${app} /healthz 200`);
    } else {
      results.push(`${app} workers.dev off (/healthz skipped)`);
    }
  }

  if (newWriteKey) {
    await poll(io, timeout, async () => {
      const res = await io.fetch(`${ingest}/v1/track`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Basic ${Buffer.from(`${creds.writeKey}:`).toString("base64")}`,
        },
        body: JSON.stringify({
          type: "track",
          event: "hapsu_init_check",
          anonymousId: "hapsu-init",
          messageId: crypto.randomUUID(),
          timestamp: io.now().toISOString(),
          properties: { source: "hapsu init" },
        }),
      });
      const body = (await res.json().catch(() => null)) as { success?: boolean } | null;
      return res.status === 200 && body?.success === true
        ? { ok: true, value: null }
        : { ok: false, why: `ingest POST /v1/track with the new write key: HTTP ${res.status}` };
    });
    // 200 means the key was accepted and the batch processed; a quarantined event also gets 200
    // (the ingest Worker's contract), so this proves the key and the route, not the row.
    results.push("ingest answered 200 to one event (hapsu_init_check) with the new write key");

    // Also send one PostHog `$identify` with `$anon_distinct_id` so Pipelines creates
    // `hapsu.identity_edges` alongside `hapsu.events` on first flush (required before running
    // `hapsu import posthog` on a brand-new instance before live traffic switches over).
    await poll(io, timeout, async () => {
      const res = await io.fetch(`${ingest}/capture/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          api_key: creds.writeKey,
          uuid: crypto.randomUUID(),
          event: "$identify",
          distinct_id: "hapsu-cf-init-user",
          timestamp: io.now().toISOString(),
          properties: {
            $anon_distinct_id: "hapsu-cf-init-anon",
            source: "hapsu init",
          },
        }),
      });
      const body = (await res.json().catch(() => null)) as { status?: number } | null;
      return res.status === 200 && body?.status === 1
        ? { ok: true, value: null }
        : {
            ok: false,
            why: `ingest POST /capture/ ($identify) with the new write key: HTTP ${res.status}`,
          };
    });
    results.push("ingest answered 200 to one $identify event (initializes identity_edges)");
  }

  if (newMcpToken) {
    if (mcpAccessProtected) {
      results.push(
        "mcp behind Cloudflare Access (unauthenticated Bearer tools/list check skipped)",
      );
    } else {
      const tools = await poll(io, timeout, async () => {
        const r = await rpc(io, `${mcp}/mcp`, creds.mcpToken, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        });
        const list = r.rpc?.result?.tools;
        return r.status === 200 && Array.isArray(list) && list.length > 0
          ? { ok: true, value: list.length }
          : { ok: false, why: `mcp tools/list with the new token: HTTP ${r.status}` };
      });
      results.push(`mcp tools/list returned ${tools} tools`);
      // Newly deployed workers.dev routes can return transient 404/5xx on another edge PoP right
      // after /healthz succeeds; poll retryable statuses, but fail fast on auth-bypass statuses
      // (such as 200) instead of waiting out the verification timeout.
      const anonStatus = await poll(io, timeout, async () => {
        const res = await io.fetch(`${mcp}/mcp`, {
          signal: AbortSignal.timeout(Math.max(1, Math.min(timeout, 10)) * 1000),
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
            params: {},
          }),
        });
        await res.body?.cancel();
        if (res.status === 404 || res.status === 429 || res.status >= 500) {
          return {
            ok: false,
            why: `mcp answered HTTP ${res.status} without a token (expected 401)`,
          };
        }
        return { ok: true, value: res.status };
      });
      if (anonStatus !== 401)
        throw new StepError(`mcp answered HTTP ${anonStatus} without a token (expected 401)`);
      results.push("mcp refuses requests without a token (401)");
    }
  }
  if (ctx.uploaded.size === 0) results.push("existing Workers and credentials preserved");
  else if (!newWriteKey) results.push("existing write keys preserved");
  else if (!newMcpToken) results.push("existing MCP token preserved");

  const s = await discover(ctx.session.api, o.names, {
    bucketS3: {
      accountId: o.accountId,
      storageToken: ctx.session.tokens.data,
      fetch: ctx.rawIo.fetch,
      retry: { sleep: ctx.rawIo.sleep, now: () => ctx.rawIo.now().getTime() },
      ...(deps(ctx.rawIo).s3Endpoint ? { endpoint: deps(ctx.rawIo).s3Endpoint } : {}),
    },
  });
  ctx.snapshot = s;
  const gaps: string[] = [];
  if (!isComplete(s, o.names.instance)) {
    if (s.catalog?.snapshotExpiration !== "enabled" || s.catalog.maxSnapshotAge !== "1d")
      gaps.push("catalog snapshot expiration is not 1d");
    if (s.catalog?.minSnapshotsToKeep !== undefined && s.catalog.minSnapshotsToKeep !== 5)
      gaps.push(`catalog min_snapshots_to_keep is ${s.catalog.minSnapshotsToKeep} (expected 5)`);
  }
  for (const app of APPS) {
    if (!s.workers[app]) gaps.push(`Worker ${o.names.worker[app]} missing`);
    else if (missingSecrets(s, app).length)
      gaps.push(`${o.names.worker[app]} lacks ${missingSecrets(s, app).join(", ")}`);
    else if (app === "ingest" && writeKeysProblem(s.writeKeys) !== null)
      gaps.push(
        `${o.names.worker[app]} ${writeKeysProblem(s.writeKeys) === "missing" ? "lacks" : "has an invalid"} ${WRITE_KEYS_BINDING}`,
      );
  }
  if (!s.workflow) gaps.push(`Workflows ${o.names.workflows.join(", ")} not all present`);
  if (s.containerApps.length === 0) gaps.push("no container application for the jobs Worker");
  if (!quotaNamespace(s, o.names))
    gaps.push(`no ${QUOTA_CLASS} Durable Object namespace for ${o.names.worker.ingest}`);
  if (gaps.length) throw new StepError(gaps.join("; "));
  results.push(`${QUOTA_CLASS} Durable Object namespace exists (per-key byte quota)`);
  results.push(
    `jobs Worker, Workflows ${o.names.workflows.join(", ")} and container applications exist`,
  );
  return results.join("; ");
}

// --- Reporters (plain vs. guided) ------------------------------------------------------------

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

export function generateCredentials(random: (n: number) => Uint8Array): Credentials {
  const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return { writeKey: `hk_${hex(random(20))}`, mcpToken: hex(random(32)) };
}

export interface StepRecord {
  id: string;
  label: string;
  status: "exists" | "created" | "deployed" | "verified" | "failed" | "planned";
  seconds: number;
  detail?: string;
}

/**
 * Progress and lifecycle presentation for `runInit`.
 * Two implementations — timestamped plain stderr (`createPlainReporter`) and guided terminal UI
 * (`createUiReporter`) — keep `applyInit` free of UI branching.
 */
interface InitReporter {
  banner(instance: string, dryRun: boolean, sourceDescription: string): void;
  preflight(
    pre: { readonly ok: boolean; readonly checks: Check[] },
    singleToken: boolean,
    elapsedMs: number,
  ): void;
  stepSkipped(label: string): void;
  stepStart(label: string): SpinnerHandle;
  stepDone(
    spin: SpinnerHandle,
    label: string,
    status: string,
    tookMs: number,
    detail?: string,
  ): void;
  stepFail(spin: SpinnerHandle, label: string, tookMs: number, message: string): void;
  recovery(instance: string, have: readonly string[], resumeCmd: string, teardownCmd: string): void;
  promptTeardown(instance: string): Promise<boolean>;
  tearingDown(instance: string): void;
  alreadyComplete(instance: string): void;
  finished(instance: string, totalMs: number): void;
  dryRunFinished(): void;
  interrupted(
    instance: string,
    have: readonly string[],
    stepInFlight: boolean,
    resumeCmd: string,
    teardownCmd: string,
  ): void;
  failedEnd(): void;
}

/** "Continuing <instance>: N of M setup steps already done (…)." for a resumed run. */
export function continuingLine(snapshot: Snapshot, names: InstanceNames): string {
  const all = steps(names).filter((s) => s.kind !== "verify");
  const done = all.filter((s) => s.done(snapshot));
  return `Continuing ${names.instance}: ${done.length} of ${all.length} setup steps already done${done.length > 0 ? ` (${done.map((s) => s.label).join(", ")})` : ""}.`;
}

/**
 * The rest of a "label is taken" message: a complete instance has nothing to continue, so it
 * points to `hapsu status`; a partial one can be continued with `hapsu init --name`.
 */
export function takenNextStep(instance: string, complete: boolean): string {
  return complete
    ? `: ${instance} is already set up. Choose another label, or run \`hapsu status --name ${instance}\` to see that instance.`
    : ` (${instance} already exists). Choose another label, or run \`hapsu init --name ${instance}\` to continue that instance.`;
}

/**
 * The `hapsu webhook add revenuecat` hint, only while no RevenueCat webhook is configured:
 * running it replaces the secret, so deliveries fail until the new header is pasted. The
 * ingest Worker's secret names tell (`status` reads the same). An unreadable list hides it;
 * with no ingest Worker state it shows only when `whenUnknown` is set (a first setup).
 */
function revenueCatLine(names: InstanceNames, snapshot: Snapshot, whenUnknown: boolean): string {
  const ingest = snapshot.workers.ingest;
  // An ingest Worker whose secret list could not be read may hold a working webhook.
  const show = ingest
    ? !ingest.secretsUnreadable && !ingest.secrets.includes(webhookSecretName("revenuecat"))
    : whenUnknown;
  return show
    ? `RevenueCat webhook: hapsu webhook add revenuecat --name ${names.instance} (prints the URL and Authorization header for RevenueCat)\n`
    : "";
}

/** What was confirmed to exist when a run is interrupted, for the resume/teardown note. */
function createdSoFar(have: readonly string[], stepInFlight: boolean): string {
  return (
    (have.length > 0
      ? `Confirmed so far (${have.length}):\n${have.map((l) => `  ${l}`).join("\n")}\n`
      : "No resource was confirmed yet.\n") +
    (stepInFlight ? "The step in progress may also have completed.\n" : "")
  );
}

function createPlainReporter(io: Io, elapsed: () => number): InitReporter {
  const say = (line: string) => io.stderr(`[${seconds(elapsed()).padStart(7)}] ${line}\n`);
  return {
    banner(instance, dryRun, sourceDescription) {
      say(`hapsu init ${instance}${dryRun ? " (dry run)" : ""} from ${sourceDescription}`);
    },
    preflight(pre, singleToken, elapsedMs) {
      io.stderr(`${formatChecks(pre.checks)}\n`);
      if (singleToken) {
        say(
          "warning: --single-token (evaluation only): the deploy token (including Billing Read and Access Edit if granted) is stored in the sinks, the MCP Worker and the jobs Worker",
        );
      }
      if (!pre.ok) {
        io.stderr(
          "error: preflight failed; nothing was created. Fix the items marked FAIL and re-run.\n",
        );
      } else {
        say(`preflight ok (${seconds(elapsedMs)})`);
      }
    },
    stepSkipped(label) {
      say(`${label}: exists, skipped`);
    },
    stepStart(label) {
      say(`${label} ...`);
      return { stop() {}, error() {}, cancel() {} };
    },
    stepDone(_spin, label, status, tookMs, detail) {
      say(`${label}: ${status} (${seconds(tookMs)})${detail ? ` ${detail}` : ""}`);
    },
    stepFail(_spin, label, _tookMs, message) {
      io.stderr(`error: step "${label}" failed:\n${message.replace(/^/gm, "  ")}\n`);
    },
    recovery(instance, have, resumeCmd, teardownCmd) {
      io.stderr(
        `\nWhat exists of ${instance} now:\n${have.length ? have.map((l) => `  ${l}`).join("\n") : "  nothing"}\n` +
          `\nRe-run the same command to resume:  ${resumeCmd}\n` +
          `Or remove everything:               ${teardownCmd}\n`,
      );
    },
    async promptTeardown(instance) {
      const answer = await io.prompt(
        `Tear down ${instance} now? Type the instance name to delete it, or press Enter to keep it for a resume: `,
      );
      return answer.trim() === instance;
    },
    tearingDown(instance) {
      io.stderr(`Tearing down ${instance} ...\n`);
    },
    alreadyComplete(instance) {
      say(`${instance} is already complete; nothing to do. See: hapsu status --name ${instance}`);
    },
    finished() {},
    dryRunFinished() {},
    interrupted(_instance, have, stepInFlight, resumeCmd, teardownCmd) {
      io.stderr(
        `\nInterrupted. ${createdSoFar(have, stepInFlight)}Resume with:       ${resumeCmd}\nOr tear down with: ${teardownCmd}\n`,
      );
    },
    failedEnd() {},
  };
}

function createUiReporter(ui: WizardUi): InitReporter {
  return {
    banner() {},
    preflight(pre) {
      if (!pre.ok) {
        ui.error("Preflight failed; nothing was created. Fix the failed checks and re-run.");
        ui.cancel("Setup stopped.");
      }
    },
    stepSkipped(label) {
      ui.step(`${label}: exists, skipped`);
    },
    stepStart(label) {
      return ui.spinner(`${label}...`);
    },
    stepDone(spin, label, status, tookMs, detail) {
      spin.stop(`${label}: ${status} (${seconds(tookMs)})${detail ? ` — ${detail}` : ""}`);
    },
    stepFail(spin, label, tookMs, message) {
      spin.error(`${label}: failed (${seconds(tookMs)})`);
      ui.error(`Step "${label}" failed:\n${message.replace(/^/gm, "  ")}`);
    },
    recovery(instance, have, resumeCmd, teardownCmd) {
      ui.note(
        `What exists of ${instance} now:\n` +
          `${have.length ? have.map((l) => `  ${l}`).join("\n") : "  nothing"}\n\n` +
          `Resume:    ${resumeCmd}\n` +
          `Tear down: ${teardownCmd}`,
        "Recovery",
      );
    },
    async promptTeardown(instance) {
      try {
        const answer = await ui.text({
          message: `Tear down ${instance} now? Type the instance name to delete it, or press Enter to keep it for a resume`,
          placeholder: "Press Enter to keep",
          defaultValue: "",
        });
        return answer.trim() === instance;
      } catch (err) {
        if (err instanceof CancelledError) return false;
        throw err;
      }
    },
    tearingDown(instance) {
      ui.info(`Tearing down ${instance}...`);
    },
    alreadyComplete(instance) {
      ui.success(`${instance} is already complete — nothing to do.`);
      ui.info(`Inspect status: hapsu status --name ${instance}`);
      ui.outro("Already up to date.");
    },
    finished(instance, totalMs) {
      ui.outro(`Hapsu instance ${instance} is ready (${seconds(totalMs)}).`);
    },
    dryRunFinished() {
      ui.outro("Dry run complete — nothing was created.");
    },
    interrupted(_instance, have, stepInFlight, resumeCmd, teardownCmd) {
      ui.note(
        `${createdSoFar(have, stepInFlight)}Resume:    ${resumeCmd}\nTear down: ${teardownCmd}`,
        "Interrupted",
      );
      ui.cancel("Interrupted before deployment completed.");
    },
    failedEnd() {
      ui.cancel("Init did not complete.");
    },
  };
}

// --- Plan / Apply / Render Phases ------------------------------------------------------------

export type InitPlan =
  | { readonly kind: "preflight_failed"; readonly checks: Check[] }
  | {
      readonly kind: "ready";
      readonly snapshot: Snapshot;
      /** The ingest Worker exists, so its QUOTA_* vars stay as they are. */
      readonly quotaKept: boolean;
      readonly steps: Step[];
      readonly quota: ReturnType<typeof quotaSummary>;
      readonly alreadyComplete: boolean;
      readonly freshInstance: boolean;
      readonly existingDisposable: boolean;
      readonly plannedDomains: readonly PlannedDomainTarget[];
      readonly zonesUnavailable: boolean;
      readonly plannedAccess?: PlannedAccessConfig;
    };

export interface PostDeployFailure {
  readonly stepId: string;
  readonly stepLabel: string;
  readonly error: string;
  readonly retryCommand: string;
  readonly tornDown: boolean;
  readonly failExit: boolean;
}

export type InitResult =
  | { readonly kind: "preflight_failed"; readonly checks: Check[] }
  | {
      readonly kind: "complete";
      readonly instance: string;
      readonly snapshot: Snapshot;
      readonly urls?: { readonly ingest: string | null; readonly mcp: string | null };
      readonly customDomains?: readonly DomainOutcome[];
      readonly access?: AccessOutcome;
      readonly records?: StepRecord[];
      readonly totalSeconds?: number;
      readonly postDeployFailure?: PostDeployFailure;
    }
  | {
      readonly kind: "dry_run";
      readonly records: StepRecord[];
      readonly lines: string[];
      readonly quota: ReturnType<typeof quotaSummary>;
      readonly quotaKept: boolean;
      /** Credentials a real run would issue; the others are kept. */
      readonly issues: readonly CredentialName[];
    }
  | {
      readonly kind: "applied";
      readonly snapshot: Snapshot;
      readonly urls: { readonly ingest: string | null; readonly mcp: string | null };
      readonly credentials?: IssuedCredentials;
      readonly quota: ReturnType<typeof quotaSummary>;
      readonly quotaKept: boolean;
      readonly records: StepRecord[];
      readonly totalSeconds: number;
      readonly customDomains?: readonly DomainOutcome[];
      readonly access?: AccessOutcome;
      readonly postDeployFailure?: PostDeployFailure;
    }
  | {
      readonly kind: "failed";
      readonly deployed: boolean;
      readonly credentials?: IssuedCredentials;
      /** Existing credentials this run left in place; empty once a teardown was started. */
      readonly preserved: readonly CredentialName[];
      readonly failedStepId: string;
      readonly error?: string;
      readonly remediation?: RemediationJson;
      readonly records: StepRecord[];
      readonly totalSeconds: number;
      readonly tornDown: boolean;
    };

function resumeCommandFor(
  o: InitOptions,
  domainOverride?: CustomDomainConfig,
  accessOverride?: AccessConfig,
  singleTokenOverride?: boolean,
): string {
  const defaultQuota = defaultQuotaBudgets(o.source, o.names);
  const domains = domainOverride ?? o.domains;
  const access = accessOverride ?? o.access;
  return buildInitCommand({
    instanceName: o.names.instance,
    project: o.project,
    ...(o.quota ? { quota: o.quota } : {}),
    defaultQuota,
    singleToken: singleTokenOverride ?? o.tokens.single,
    ...(domains?.ingest ? { ingestDomain: domains.ingest } : {}),
    ...(domains?.mcp ? { mcpDomain: domains.mcp } : {}),
    ...(domains?.keepWorkersDev ? { keepWorkersDev: true } : {}),
    ...accessCommandFlags(access),
    ...(o.sourceKind !== undefined ? { sourceKind: o.sourceKind } : {}),
    ...(o.repoFlag !== undefined ? { repo: o.repoFlag } : {}),
    verifyTimeoutSeconds: o.verifyTimeoutSeconds,
    teardownOnFailure: o.teardownOnFailure,
    dryRun: false,
    yes: false,
  });
}

/** Replaces an existing `StepRecord` with the same `id` on retry, or appends if new (P1-12). */
function upsertStepRecord(records: StepRecord[], rec: StepRecord): void {
  const idx = records.findIndex((r) => r.id === rec.id);
  if (idx >= 0) records[idx] = rec;
  else records.push(rec);
}

export function resumeMarkerProblems(snapshot: Snapshot, names: InstanceNames): string[] {
  const problems: string[] = [];
  for (const app of APPS) {
    const state = snapshot.workers[app];
    if (!state) continue;
    const problem = workerMarkerProblem(names.worker[app], state, names.instance);
    if (problem) problems.push(problem);
  }
  let hasValidBucketMarker = false;
  let hasEmptyBucket = false;
  if (snapshot.bucket) {
    const m = snapshot.bucketMarker;
    if (!m) {
      problems.push(`bucket ${names.bucket} marker (${BUCKET_MARKER_KEY}) was not inspected`);
    } else if (m.kind === "unreadable") {
      problems.push(
        `bucket ${names.bucket} marker (${BUCKET_MARKER_KEY}) could not be read: ${m.error}`,
      );
    } else if (m.kind === "invalid") {
      problems.push(`bucket ${names.bucket}: ${m.reason}`);
    } else if (m.kind === "valid") {
      if (m.marker.instance !== names.instance) {
        problems.push(
          `bucket ${names.bucket} carries ${BUCKET_MARKER_KEY} for "${m.marker.instance}" (expected "${names.instance}")`,
        );
      } else {
        hasValidBucketMarker = true;
      }
    } else if (m.kind === "absent") {
      if (m.empty) {
        hasEmptyBucket = true;
      } else {
        problems.push(`bucket ${names.bucket} is not empty and has no ${BUCKET_MARKER_KEY} marker`);
      }
    }
  }
  const hasValidWorkerMarker = APPS.some(
    (app) =>
      snapshot.workers[app]?.markerReadable === true &&
      snapshot.workers[app]?.marker === names.instance,
  );
  const found = existing(snapshot, names);
  const emptyBucketOnly = hasEmptyBucket && found.length === 1;
  if (
    problems.length === 0 &&
    found.length > 0 &&
    !hasValidBucketMarker &&
    !hasValidWorkerMarker &&
    !emptyBucketOnly
  ) {
    problems.push(
      `existing resources (${found.join(", ")}) have no ${BUCKET_MARKER_KEY} or ${WORKER_MARKER_VAR} marker for ${names.instance}`,
    );
  }
  return problems;
}

function hasQuotaFlags(o: InitOptions): boolean {
  return o.quota?.dailyBytes !== undefined || o.quota?.hourlyBytes !== undefined;
}

async function planInit(
  o: InitOptions,
  rawIo: Io,
  api: CloudflareApi,
  retry: RetryDeps,
  reporter: InitReporter,
  elapsed: () => number,
): Promise<InitPlan> {
  const d = deps(rawIo);
  let checks: Check[];
  if (o.preflightResult) {
    checks = [...o.preflightResult.checks];
    if (!o.preflightResult.ok) {
      reporter.preflight(o.preflightResult, o.tokens.single, elapsed());
      return { kind: "preflight_failed", checks };
    }
  } else {
    reporter.banner(o.names.instance, o.dryRun, o.source.description);
    const pre = await preflight({
      tokens: o.tokens,
      accountId: o.accountId,
      fetch: rawIo.fetch,
      source: o.source,
      dockerAvailable: d.dockerAvailable,
      retry,
    });
    checks = [...pre.checks];
    reporter.preflight(pre, o.tokens.single, elapsed());
    if (!pre.ok) return { kind: "preflight_failed", checks };
  }

  // Validate explicit Custom Domain flags BEFORE creating any resources (and in --dry-run).
  let plannedDomains: readonly PlannedDomainTarget[] = o.plannedDomains ?? [];
  let zonesUnavailable = false;
  const explicitTargets = targetsFromConfig(o.domains);
  if (explicitTargets.length > 0 && !o.plannedDomains) {
    try {
      const checked = await preflightCustomDomains({
        api,
        names: o.names,
        targets: explicitTargets,
      });
      plannedDomains = checked.targets;
      zonesUnavailable = checked.zonesUnavailable;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const domainCheck: Check = {
        name: "Custom Domain preflight",
        ok: false,
        detail: msg,
        fix: "verify the hostname belongs to an active Cloudflare zone in this account and is not attached to another Worker",
      };
      checks.push(domainCheck);
      reporter.preflight({ ok: false, checks: [domainCheck] }, o.tokens.single, elapsed());
      return { kind: "preflight_failed", checks };
    }
  }

  const bucketS3 = {
    accountId: o.accountId,
    storageToken: o.tokens.data,
    fetch: rawIo.fetch,
    retry,
    ...(d.s3Endpoint ? { endpoint: d.s3Endpoint } : {}),
  };
  const snapshot = await discover(api, o.names, { bucketS3 });

  const foundResources = existing(snapshot, o.names);
  if (foundResources.length > 0) {
    if (o.requireFresh) {
      const label = o.names.instance.slice("hapsu-".length);
      // A complete instance has nothing to continue.
      const complete = isComplete(snapshot, o.names.instance);
      const check: Check = {
        name: "instance label available",
        ok: false,
        detail:
          `the label "${label}" is taken (${o.names.instance} already has: ${foundResources.join(", ")}); ` +
          (complete
            ? `it is already set up: choose another, or run \`hapsu status --name ${o.names.instance}\` to see it`
            : `choose another, or run \`hapsu init --name ${o.names.instance}\` to continue that instance`),
        fix: complete
          ? `choose another --label, or run hapsu status --name ${o.names.instance}`
          : `choose another --label, or run hapsu init --name ${o.names.instance}`,
      };
      checks.push(check);
      reporter.preflight({ ok: false, checks: [check] }, o.tokens.single, elapsed());
      return { kind: "preflight_failed", checks };
    }
    const markerProblems = resumeMarkerProblems(snapshot, o.names);
    if (markerProblems.length > 0) {
      const check: Check = {
        name: "instance ownership markers",
        ok: false,
        detail:
          `refusing to continue ${o.names.instance}: ${markerProblems.join("; ")}. ` +
          "A resource with the right name and no matching Hapsu marker is never changed.",
        fix: "choose a different label or remove the conflicting non-Hapsu resource in the Cloudflare dashboard",
      };
      checks.push(check);
      reporter.preflight({ ok: false, checks: [check] }, o.tokens.single, elapsed());
      return { kind: "preflight_failed", checks };
    }
  }

  // Validate explicit Cloudflare Access flags BEFORE creating any resources (and in --dry-run).
  let plannedAccess: PlannedAccessConfig | undefined = o.plannedAccess;
  if (o.access?.enabled && !plannedAccess) {
    try {
      plannedAccess = await preflightAccess({
        api,
        names: o.names,
        snapshot,
        ...(o.domains?.mcp ? { mcpDomainFlag: o.domains.mcp } : {}),
        config: o.access,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const accessCheck: Check = {
        name: "Cloudflare Access preflight",
        ok: false,
        detail: msg,
        fix: "enable Cloudflare Zero Trust, ensure an MCP Custom Domain is attached, and grant Account > Access: Apps and Policies > Edit",
      };
      checks.push(accessCheck);
      reporter.preflight({ ok: false, checks: [accessCheck] }, o.tokens.single, elapsed());
      return { kind: "preflight_failed", checks };
    }
  }

  const freshInstance = foundResources.length === 0;
  const existingDisposable =
    !freshInstance &&
    snapshot.bucketMarker?.kind === "valid" &&
    snapshot.bucketMarker.marker.instance === o.names.instance &&
    snapshot.bucketMarker.marker.disposable === true;
  return {
    kind: "ready",
    snapshot,
    quotaKept:
      snapshot.workers.ingest !== undefined &&
      (workerComplete(snapshot, o.names, "ingest") || !hasQuotaFlags(o)),
    steps: steps(o.names),
    quota: quotaSummary(o.source, o.names, o.quota),
    alreadyComplete: isComplete(snapshot, o.names.instance),
    freshInstance,
    existingDisposable,
    plannedDomains,
    zonesUnavailable,
    ...(plannedAccess ? { plannedAccess } : {}),
  };
}

async function applyInit(
  plan: Extract<InitPlan, { kind: "ready" }>,
  ctx: Ctx,
  rawIo: Io,
  reporter: InitReporter,
  elapsed: () => number,
  setActiveSpin: (spin: SpinnerHandle | undefined) => void,
  hooks: {
    readonly setResumeCmd: (cmd: string) => void;
    readonly emitCredentials: (banner: string) => void;
    readonly onInterrupt: () => void;
  },
): Promise<InitResult> {
  const { o } = ctx;
  const d = deps(rawIo);
  const retry: RetryDeps = { sleep: rawIo.sleep, now: () => rawIo.now().getTime() };
  ctx.snapshot = plan.snapshot;
  ctx.session.syncFromSnapshot(plan.snapshot);

  if (plan.quotaKept && hasQuotaFlags(o)) {
    const note = `--quota-daily / --quota-hourly do not apply: ${o.names.worker.ingest} already exists and keeps its variables; change them with hapsu quota set --daily <size> --hourly <size> --name ${o.names.instance}.`;
    if (o.ui) o.ui.warn(note);
    else ctx.session.progressIo.stderr(`note: ${note}\n`);
  }

  if (plan.alreadyComplete && !o.dryRun) {
    return { kind: "complete", instance: o.names.instance, snapshot: plan.snapshot };
  }

  const records: StepRecord[] = [];
  if (o.dryRun) {
    const lines = plan.steps.map((s) => {
      const state = s.done(ctx.snapshot)
        ? "exists, skip"
        : s.kind === "verify"
          ? "run"
          : (s.planned?.(ctx.snapshot) ?? s.kind);
      const cmd = s.args
        ? `\n           ${ctx.session.wrangler.display.split("/").pop()} ${s.args(ctx, true).map(shellQuote).join(" ")}`
        : "";
      records.push({ id: s.id, label: s.label, status: "planned", seconds: 0, detail: state });
      return `  ${s.label.padEnd(38)} ${state}${cmd}`;
    });
    for (const target of plan.plannedDomains) {
      const label = `Custom Domain ${target.app} (${target.hostname})`;
      const zoneNote = target.zone
        ? ` (zone ${target.zone.name})`
        : plan.zonesUnavailable
          ? " (zone lookup skipped without Zone Read)"
          : "";
      const detail = target.alreadyAttached
        ? `exists, verify${o.domains?.keepWorkersDev ? "" : " & disable workers.dev"}${zoneNote}`
        : `attach${o.domains?.keepWorkersDev ? "" : " & disable workers.dev"}${zoneNote}`;
      records.push({
        id: `domain_${target.app}`,
        label,
        status: "planned",
        seconds: 0,
        detail,
      });
      lines.push(`  ${label.padEnd(38)} ${detail}`);
    }
    if (plan.plannedAccess) {
      const p = plan.plannedAccess;
      const policySummary = buildAccessPolicies(p.allowRules)
        .map((pol) => pol.name)
        .join(", ");
      const appLabel = `Cloudflare Access app (${p.domain})`;
      const appDetail = p.existingApp
        ? `exists (${p.existingApp.id}; policies unchanged: ${p.existingApp.policies.join(", ") || "none"})`
        : `create self_hosted (${policySummary})`;
      records.push({
        id: "access_app",
        label: appLabel,
        status: "planned",
        seconds: 0,
        detail: appDetail,
      });
      lines.push(`  ${appLabel.padEnd(38)} ${appDetail}`);
      const audLabel = `set ACCESS_AUD on ${o.names.worker.mcp}`;
      const audDetail =
        p.existingApp && ctx.snapshot.mcpAccessAud === p.existingApp.aud
          ? "exists, skip"
          : "patch plain var & disable workers.dev";
      records.push({
        id: "access_aud",
        label: audLabel,
        status: "planned",
        seconds: 0,
        detail: audDetail,
      });
      lines.push(`  ${audLabel.padEnd(38)} ${audDetail}`);
    }
    return {
      kind: "dry_run",
      records,
      lines,
      quota: plan.quota,
      quotaKept: plan.quotaKept,
      issues: CREDENTIAL_NAMES.filter((name) => credentialMissing(ctx.snapshot, name)),
    };
  }

  const teardownCmd = `hapsu teardown --name ${o.names.instance}`;
  const currentResumeCmd = () =>
    resumeCommandFor(o, undefined, undefined, ctx.session.tokens.single);

  for (const step of plan.steps) {
    let lastBlockerCode: string | undefined;
    let consecutiveSameCode = 0;

    for (;;) {
      const start = elapsed();
      if (step.done(ctx.snapshot)) {
        ctx.session.markStepCompleted(step.id);
        upsertStepRecord(records, { id: step.id, label: step.label, status: "exists", seconds: 0 });
        reporter.stepSkipped(step.label);
        break;
      }
      const spin = reporter.stepStart(step.label);
      setActiveSpin(spin);
      try {
        const detail = await step.run(ctx);
        if (step.id === "bucket") {
          ctx.createdBucketThisRun = true;
        }
        if (step.kind !== "verify") {
          ctx.snapshot = await discover(ctx.session.api, o.names, {
            bucketS3: {
              accountId: o.accountId,
              storageToken: ctx.session.tokens.data,
              fetch: rawIo.fetch,
              retry,
              ...(d.s3Endpoint ? { endpoint: d.s3Endpoint } : {}),
            },
          });
          ctx.session.syncFromSnapshot(ctx.snapshot);
        }
        ctx.session.markStepCompleted(step.id);
        const took = elapsed() - start;
        const status =
          step.kind === "create" ? "created" : step.kind === "deploy" ? "deployed" : "verified";
        upsertStepRecord(records, {
          id: step.id,
          label: step.label,
          status,
          seconds: took / 1000,
          ...(detail ? { detail } : {}),
        });
        setActiveSpin(undefined);
        reporter.stepDone(spin, step.label, status, took, detail);
        break;
      } catch (err) {
        setActiveSpin(undefined);
        const took = elapsed() - start;
        const message = err instanceof Error ? err.message : String(err);
        const fullOutput =
          err instanceof StepError && err.fullOutput !== undefined
            ? err.fullOutput
            : err instanceof DeployWorkerError
              ? err.fullOutput
              : message;
        const exitCode =
          err instanceof StepError || err instanceof DeployWorkerError ? err.exitCode : undefined;
        const timedOut =
          err instanceof StepError || err instanceof DeployWorkerError ? err.timedOut : undefined;
        const status =
          err instanceof StepError ? err.status : err instanceof ApiError ? err.status : undefined;
        const codes =
          err instanceof StepError ? err.codes : err instanceof ApiError ? err.codes : undefined;

        upsertStepRecord(records, {
          id: step.id,
          label: step.label,
          status: "failed",
          seconds: took / 1000,
          detail: message,
        });

        const blocker = classifyStepFailure({
          stepId: step.id,
          stepLabel: step.label,
          output: fullOutput,
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(timedOut ? { timedOut } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(codes ? { codes } : {}),
          accountId: o.accountId,
          tokenScope: ctx.session.deployTokenScope,
          upgradedPaidInSession: ctx.session.upgradedPaidInSession,
        });
        const remediation = toRemediationJson(blocker, o.names.instance);

        // P0-4: Once a Worker holds a new credential, emit it BEFORE entering any interactive
        // recovery menu, wait or teardown so a crash/SIGKILL/laptop sleep can never lose it.
        hooks.emitCredentials(
          step.kind === "verify"
            ? "Deployment completed; verification failed. Save these credentials:"
            : "Setup stopped after a Worker was deployed. Save these credentials (a re-run keeps them and does not print them again):",
        );

        if (o.ui && !o.nonInteractive && !o.json) {
          reporter.stepFail(spin, step.label, took, message);
          // P2 #1: Refresh snapshot BEFORE building the recovery menu so Option A's swap guard
          // observes any token-bearing resource that succeeded server-side right before failing.
          ctx.snapshot = await discover(ctx.session.api, o.names).catch(() => ctx.snapshot);
          ctx.session.syncFromSnapshot(ctx.snapshot);
          if (blocker.code === lastBlockerCode) consecutiveSameCode += 1;
          else {
            lastBlockerCode = blocker.code;
            consecutiveSameCode = 1;
          }
          const action = await remediateStepFailure({
            ui: o.ui,
            env: rawIo.env,
            openBrowser: d.openBrowser,
            fetch: rawIo.fetch,
            retry,
            dockerAvailable: d.dockerAvailable,
            session: ctx.session,
            blocker,
            consecutiveSameCode,
            teardownOnFailure: o.teardownOnFailure,
            onSpinner: setActiveSpin,
            onInterrupt: hooks.onInterrupt,
          });
          hooks.setResumeCmd(currentResumeCmd());

          if (action.kind === "retry") {
            // Re-run discover() before retrying so server-side successes are skipped cleanly (P1-12).
            ctx.snapshot = await discover(ctx.session.api, o.names).catch(() => ctx.snapshot);
            ctx.session.syncFromSnapshot(ctx.snapshot);
            continue;
          }
          return await handleFailure(
            ctx,
            reporter,
            spin,
            step,
            took,
            message,
            records,
            elapsed(),
            currentResumeCmd(),
            teardownCmd,
            {
              remediation,
              stepFailAlreadyReported: true,
              skipTeardownPrompt: action.kind === "stop",
              explicitStop: action.kind === "stop" && action.explicit,
              forceTeardownPrompt: action.kind === "teardown",
              freshInstance: plan.freshInstance,
              existingDisposable: plan.existingDisposable,
            },
          );
        }

        return await handleFailure(
          ctx,
          reporter,
          spin,
          step,
          took,
          message,
          records,
          elapsed(),
          currentResumeCmd(),
          teardownCmd,
          {
            remediation,
            freshInstance: plan.freshInstance,
            existingDisposable: plan.existingDisposable,
          },
        );
      }
    }
  }

  const urls = await resolveEffectiveUrls(ctx.session.api, ctx.snapshot, o.names);
  const credentials = issuedCredentials(ctx);
  return {
    kind: "applied",
    snapshot: ctx.snapshot,
    urls,
    ...(credentials ? { credentials } : {}),
    quota: plan.quota,
    quotaKept: plan.quotaKept,
    records,
    totalSeconds: elapsed() / 1000,
  };
}

function formatDomainLines(outcomes: readonly DomainOutcome[]): string {
  return outcomes
    .map(
      (d) =>
        `  ${d.app.padEnd(8)} https://${d.hostname}${d.workers_dev_disabled ? " (workers.dev disabled)" : ""}`,
    )
    .join("\n");
}

function formatAccessBlock(access: AccessOutcome): string {
  const hasServiceTokens = access.policies.some((p) => /service\s*token/i.test(p));
  const scopeNote = hasServiceTokens
    ? "  Note        Service Token policy accepts any valid Service Token in this Zero Trust account; narrow to specific tokens in Zero Trust if needed.\n"
    : "";
  return (
    "Cloudflare Access:\n" +
    `  Domain      https://${access.domain}\n` +
    `  App         ${access.name} (${access.status})\n` +
    `  ACCESS_AUD  ${access.aud}${access.aud_set ? " (set on MCP Worker)" : " (not set)"}\n` +
    `  Policies    ${access.policies.join(", ") || "(unchanged)"}\n` +
    `  Service Tokens  ${ACCESS_SERVICE_TOKENS_URL}\n` +
    scopeNote +
    "\n"
  );
}

function formatStaleEnvNote(
  replacedEnvTokens: readonly string[] = [],
  oReplaced: readonly string[] = [],
): string {
  const all = [...new Set([...oReplaced, ...replacedEnvTokens])];
  if (all.length === 0) return "";
  return `Note: your shell environment still holds the old ${all.join(", ")} — update it before running hapsu status, upgrade, or teardown.`;
}

function deriveReproduceBlock(
  reproduce: InitOptions["reproduce"],
  singleToken: boolean,
  pastedTokens: readonly string[],
): string {
  if (!reproduce) return "";
  const command = singleToken
    ? reproduce.command
    : reproduce.command.replace(/\s+--single-token\b/g, "");
  const notes: string[] = [];
  if (reproduce.note) notes.push(reproduce.note);
  const extraPasted = pastedTokens.filter((name) => !reproduce.note?.includes(name));
  if (extraPasted.length > 0) {
    notes.push(`Set ${extraPasted.join(", ")} in your environment for non-interactive runs.`);
  }
  const noteLine = notes.length > 0 ? `  (${notes.join(" ")})\n` : "";
  return `\n${reproduce.label}:\n  ${command}\n${noteLine}`;
}

function renderAppliedTextSummary(
  result: Extract<InitResult, { kind: "applied" }>,
  o: InitOptions,
  out: Io,
  reporter: InitReporter,
  options: {
    readonly printedCredentials?: ReadonlySet<CredentialName>;
    readonly replacedEnvTokens?: readonly string[];
    readonly singleToken?: boolean;
    readonly pastedTokens?: readonly string[];
  } = {},
): void {
  const { text: quotaText } = result.quota;
  reporter.finished(o.names.instance, result.totalSeconds * 1000);
  const staleLine = formatStaleEnvNote(options.replacedEnvTokens, o.replacedEnvTokens);
  const staleEnvNote = staleLine ? `\n${staleLine}\n` : "";
  const revenueCat = revenueCatLine(o.names, result.snapshot, true);
  if (result.credentials) {
    const reproBlock = deriveReproduceBlock(
      o.reproduce,
      options.singleToken ?? o.tokens.single,
      options.pastedTokens ?? [],
    );
    const domainBlock =
      result.customDomains && result.customDomains.length > 0
        ? `Custom Domains:\n${formatDomainLines(result.customDomains)}\n\n`
        : "";
    const accessBlock = result.access ? formatAccessBlock(result.access) : "";
    const accessProtected = Boolean(result.access) || isMcpAccessProtected(result.snapshot);
    const { credentials } = result;
    const unprinted = CREDENTIAL_NAMES.filter(
      (name) => credentials[name] !== undefined && !options.printedCredentials?.has(name),
    );
    const anyPrinted = CREDENTIAL_NAMES.some(
      (name) => credentials[name] !== undefined && options.printedCredentials?.has(name),
    );
    const keptNote = keptCredentialsNote(o.names, keptCredentials(credentials));
    const credBlock =
      (unprinted.length > 0
        ? "Credentials:\n" + `${credentialLines(credentials, unprinted, o.names)}\n`
        : "") +
      (anyPrinted
        ? `${unprinted.length > 0 ? "Other new credentials" : "Credentials"} were already printed above (keep them in a secret manager).\n\n`
        : "") +
      (keptNote ? `${keptNote}\n` : "");
    const spendBlock = credentials.write_key
      ? `Spend bound: ${result.quotaKept ? "kept from the existing ingest Worker" : quotaText}. Over it, ingest answers 429 quota_exceeded.\n` +
        "  Per deployment: the QUOTA_DAILY_BYTES / QUOTA_HOURLY_BYTES vars of the ingest Worker.\n" +
        `  Per key: dashboard > Durable Objects > ${quotaNamespace(result.snapshot, o.names)?.name || `${o.names.worker.ingest}_${QUOTA_CLASS}`} > Data Studio,\n` +
        `  object ${quotaObjectName(credentials.write_key)} (tables usage, budget).\n`
      : "";
    const off = "(workers.dev off and no Custom Domain)";
    out.stdout(
      `\nHapsu instance ${o.names.instance} is ready (${seconds(result.totalSeconds * 1000)} total).\n\n` +
        `  Ingest URL  ${result.urls.ingest ?? off}\n  MCP URL     ${result.urls.mcp ?? off}\n` +
        `${credentials.write_key ? `  Project     ${o.project}\n` : ""}\n` +
        domainBlock +
        accessBlock +
        spendBlock +
        staleEnvNote +
        reproBlock +
        (result.urls.ingest && result.urls.mcp
          ? `\n${snippets({
              ingest: result.urls.ingest,
              mcp: result.urls.mcp,
              writeKey: credentials.write_key ?? "<WRITE_KEY>",
              mcpToken: credentials.mcp_token ?? "<MCP_TOKEN>",
              names: o.names,
              accessProtected,
            })}`
          : "") +
        `\n${revenueCat}${revenueCat ? "\n" : ""}` +
        // The credentials block is the last output of the setup.
        credBlock,
    );
  } else {
    const accessBlock = result.access ? `\n${formatAccessBlock(result.access)}` : "";
    out.stdout(
      `\nHapsu instance ${o.names.instance} is ready (${seconds(result.totalSeconds * 1000)} total).\n` +
        (result.customDomains && result.customDomains.length > 0
          ? `  Ingest URL  ${result.urls.ingest}\n  MCP URL     ${result.urls.mcp}\n`
          : "") +
        accessBlock +
        staleEnvNote +
        revenueCat +
        "Existing Workers, variables, workers.dev settings and credentials were left unchanged.\n" +
        keptCredentialsNote(o.names, CREDENTIAL_NAMES),
    );
  }
}

async function handleFailure(
  ctx: Ctx,
  reporter: InitReporter,
  spin: SpinnerHandle,
  step: Step,
  stepTookMs: number,
  message: string,
  records: StepRecord[],
  elapsedMs: number,
  resumeCmd: string,
  teardownCmd: string,
  options: {
    readonly remediation?: RemediationJson;
    readonly stepFailAlreadyReported?: boolean;
    readonly skipTeardownPrompt?: boolean;
    readonly explicitStop?: boolean;
    readonly forceTeardownPrompt?: boolean;
    readonly freshInstance?: boolean;
    readonly existingDisposable?: boolean;
  } = {},
): Promise<Extract<InitResult, { kind: "failed" }>> {
  const { o, session } = ctx;
  const io = session.progressIo;
  const deployed = step.kind === "verify";
  const credentials = issuedCredentials(ctx);
  if (!options.stepFailAlreadyReported) {
    reporter.stepFail(spin, step.label, stepTookMs, message);
  }
  const d = deps(ctx.rawIo);
  const retry: RetryDeps = { sleep: ctx.rawIo.sleep, now: () => ctx.rawIo.now().getTime() };
  const snapshot = await discover(session.api, o.names, {
    bucketS3: {
      accountId: o.accountId,
      storageToken: session.tokens.data,
      fetch: ctx.rawIo.fetch,
      retry,
      ...(d.s3Endpoint ? { endpoint: d.s3Endpoint } : {}),
    },
  }).catch(() => ctx.snapshot);
  const have = existing(snapshot, o.names);
  reporter.recovery(o.names.instance, have, resumeCmd, teardownCmd);
  if (!o.json) {
    const staleLine = formatStaleEnvNote(session.replacedEnvTokens, o.replacedEnvTokens);
    if (staleLine) {
      if (o.ui) o.ui.warn(staleLine);
      else io.stderr(`${staleLine}\n`);
    }
  }

  // Held before this run, not replaced by it, and still there.
  const stillThere = credentialsIn(snapshot);
  let preserved = ctx.found.filter((name) => !ctx.uploaded.has(name) && stillThere.includes(name));
  let tornDown = false;
  if (have.length > 0) {
    // P0-1: In guided mode, never auto-teardown on Ctrl+C / implicit stop / Enter default.
    // Only an explicit "Stop & tear down (--teardown-on-failure)" choice (or non-interactive mode)
    // skips the typed-name confirmation.
    // N1 safety: automatic --teardown-on-failure may delete a non-disposable instance ONLY when
    // this invocation provably created the bucket (not merely observed an empty account at
    // planning time). A concurrent-create collision or a resumed existing non-disposable instance
    // keeps its data and resources untouched.
    const autoRequested = options.forceTeardownPrompt
      ? false
      : options.skipTeardownPrompt
        ? o.teardownOnFailure && options.explicitStop === true
        : o.teardownOnFailure;
    const ownedFreshInstance = options.freshInstance === true && ctx.createdBucketThisRun === true;
    const isResumedDisposable =
      options.freshInstance !== true &&
      (options.existingDisposable === true ||
        (snapshot.bucketMarker?.kind === "valid" &&
          snapshot.bucketMarker.marker.instance === o.names.instance &&
          snapshot.bucketMarker.marker.disposable === true));
    let go = false;
    let allowNonDisposable = false;
    if (autoRequested) {
      if (ownedFreshInstance) {
        go = true;
        allowNonDisposable = true;
      } else if (options.freshInstance === true) {
        io.stderr(
          `note: --teardown-on-failure skipped because this run did not create ${o.names.instance}; existing resources were kept untouched.\n`,
        );
      } else if (isResumedDisposable) {
        go = true;
        allowNonDisposable = false;
      } else {
        io.stderr(
          `note: --teardown-on-failure skipped because ${o.names.instance} is an existing non-disposable instance; its resources and data were kept.\n` +
            `To delete it explicitly, run: hapsu teardown --name ${o.names.instance} (or pass --allow-non-disposable --yes non-interactively).\n`,
        );
      }
    }
    if (
      options.forceTeardownPrompt ||
      (!autoRequested &&
        !options.skipTeardownPrompt &&
        !o.nonInteractive &&
        io.interactive &&
        !o.json)
    ) {
      // P0-5: Teardown ALWAYS requires typing the exact instance name interactively.
      go = await reporter.promptTeardown(o.names.instance);
      allowNonDisposable = go;
    }
    if (go) {
      // Even a teardown that fails may have deleted the Workers that held them.
      preserved = [];
      reporter.tearingDown(o.names.instance);
      const code = await runTeardown(
        {
          names: o.names,
          tokens: session.tokens,
          accountId: o.accountId,
          source: o.source,
          json: false,
        },
        // Its report goes to stderr: stdout carries init's own result (maybe JSON).
        { ...io, stdout: io.stderr },
        true,
        { allowNonDisposable },
      ).catch((err: unknown) => {
        io.stderr(`teardown failed: ${err instanceof Error ? err.message : String(err)}\n`);
        return EXIT_FAILED;
      });
      tornDown = code === EXIT_OK;
    }
  }
  reporter.failedEnd();
  return {
    kind: "failed",
    deployed,
    ...(credentials ? { credentials } : {}),
    preserved,
    failedStepId: step.id,
    error: message,
    ...(options.remediation ? { remediation: options.remediation } : {}),
    records,
    totalSeconds: elapsedMs / 1000,
    tornDown,
  };
}

function renderInitResult(
  result: InitResult,
  o: InitOptions,
  io: Io,
  out: Io,
  reporter: InitReporter,
  options: {
    readonly printedCredentials?: ReadonlySet<CredentialName>;
    readonly replacedEnvTokens?: readonly string[];
    readonly singleToken?: boolean;
    readonly pastedTokens?: readonly string[];
  } = {},
): number {
  switch (result.kind) {
    case "preflight_failed":
      if (o.json) {
        const firstBlocker = result.checks.find((c) => !c.ok && c.blocker);
        const remediation = firstBlocker?.blocker
          ? toRemediationJson(
              buildPreflightBlocker(firstBlocker.blocker, {
                accountId: o.accountId,
                ...(o.deployTokenScope ? { tokenScope: o.deployTokenScope } : {}),
                ...(firstBlocker.detail ? { detail: firstBlocker.detail } : {}),
              }),
              o.names.instance,
            )
          : undefined;
        out.stdout(
          `${JSON.stringify(
            {
              ok: false,
              stage: "preflight",
              checks: result.checks,
              ...(remediation ? { remediation } : {}),
            },
            null,
            2,
          )}\n`,
        );
      }
      return EXIT_FAILED;

    case "complete": {
      const fail = result.postDeployFailure;
      if (fail) {
        if (o.json) {
          out.stdout(
            `${JSON.stringify(
              {
                ok: false,
                deployment_complete: true,
                verified: true,
                instance: result.instance,
                status: "complete",
                ...(result.urls ? { urls: result.urls } : {}),
                ...(result.customDomains && result.customDomains.length > 0
                  ? { custom_domains: result.customDomains }
                  : {}),
                ...(result.access ? { access: result.access } : {}),
                ...keptCredentialsJson(o.names, CREDENTIAL_NAMES),
                failed_step: fail.stepId,
                error: fail.error,
                ...(result.records ? { steps: result.records } : {}),
                ...(result.totalSeconds !== undefined
                  ? { total_seconds: result.totalSeconds }
                  : {}),
                torn_down: fail.tornDown,
              },
              null,
              2,
            )}\n`,
          );
        } else {
          if (result.customDomains && result.customDomains.length > 0) {
            out.stdout(
              `\nCustom Domains configured before error:\n${formatDomainLines(result.customDomains)}\n`,
            );
          }
          if (result.access) out.stdout(`\n${formatAccessBlock(result.access)}`);
          if (result.urls && (result.urls.ingest || result.urls.mcp)) {
            out.stdout(
              (result.urls.ingest ? `  Ingest URL  ${result.urls.ingest}\n` : "") +
                (result.urls.mcp ? `  MCP URL     ${result.urls.mcp}\n` : ""),
            );
          }
          if (o.ui) {
            o.ui.error(`${fail.stepLabel} failed: ${fail.error}`);
            o.ui.info(`Retry with: ${fail.retryCommand}`);
            const staleLine = formatStaleEnvNote(options.replacedEnvTokens, o.replacedEnvTokens);
            if (staleLine) o.ui.warn(staleLine);
            o.ui.cancel(`${fail.stepLabel} did not complete.`);
          } else {
            io.stderr(`error: ${fail.stepLabel} failed: ${fail.error}\n`);
            io.stderr(`Retry with: ${fail.retryCommand}\n`);
            const staleLine = formatStaleEnvNote(options.replacedEnvTokens, o.replacedEnvTokens);
            if (staleLine) io.stderr(`${staleLine}\n`);
          }
        }
        return fail.failExit ? EXIT_FAILED : EXIT_OK;
      }
      if ((result.customDomains && result.customDomains.length > 0) || result.access) {
        if (o.json) {
          out.stdout(
            `${JSON.stringify(
              {
                ok: true,
                instance: result.instance,
                status: "complete",
                urls: result.urls,
                ...(result.customDomains && result.customDomains.length > 0
                  ? { custom_domains: result.customDomains }
                  : {}),
                ...(result.access ? { access: result.access } : {}),
                ...keptCredentialsJson(o.names, CREDENTIAL_NAMES),
                ...(result.records ? { steps: result.records } : {}),
                ...(result.totalSeconds !== undefined
                  ? { total_seconds: result.totalSeconds }
                  : {}),
              },
              null,
              2,
            )}\n`,
          );
        } else {
          reporter.finished(result.instance, (result.totalSeconds ?? 0) * 1000);
          const parts: string[] = [];
          if (result.customDomains && result.customDomains.length > 0) {
            parts.push(
              `Custom Domains configured for ${result.instance}:\n${formatDomainLines(result.customDomains)}\n`,
            );
          }
          if (result.access) {
            parts.push(formatAccessBlock(result.access).trimEnd());
          }
          const urlLines =
            (result.urls?.ingest ? `  Ingest URL  ${result.urls.ingest}\n` : "") +
            (result.urls?.mcp ? `  MCP URL     ${result.urls.mcp}\n` : "");
          const staleLine = formatStaleEnvNote(options.replacedEnvTokens, o.replacedEnvTokens);
          const staleBlock = staleLine ? `\n${staleLine}\n` : "";
          out.stdout(
            `\n${parts.join("\n")}\n${urlLines ? `\n${urlLines}` : ""}${staleBlock}\nExisting Workers, secrets, and credentials were left unchanged.\n${keptCredentialsNote(o.names, CREDENTIAL_NAMES)}\n${revenueCatLine(o.names, result.snapshot, false)}`,
          );
        }
        return EXIT_OK;
      }
      reporter.alreadyComplete(result.instance);
      if (!o.json) {
        const keptNote = keptCredentialsNote(o.names, CREDENTIAL_NAMES);
        const revenueCat = revenueCatLine(o.names, result.snapshot, false);
        if (o.ui) o.ui.info(`${keptNote}${revenueCat}`.trimEnd());
        else io.stderr(`${keptNote}${revenueCat}`);
        const staleLine = formatStaleEnvNote(options.replacedEnvTokens, o.replacedEnvTokens);
        if (staleLine) {
          if (o.ui) o.ui.warn(staleLine);
          else io.stderr(`${staleLine}\n`);
        }
      }
      if (o.json) {
        out.stdout(
          `${JSON.stringify({ ok: true, instance: result.instance, status: "complete", ...keptCredentialsJson(o.names, CREDENTIAL_NAMES) }, null, 2)}\n`,
        );
      }
      return EXIT_OK;
    }

    case "dry_run": {
      const { text: quotaText, ...quotaJson } = result.quota;
      const keeps = CREDENTIAL_NAMES.filter((name) => !result.issues.includes(name));
      if (o.json) {
        out.stdout(
          `${JSON.stringify({ ok: true, dry_run: true, instance: o.names.instance, steps: result.records, credentials_issued: result.issues, credentials_preserved: keeps, quota: result.quotaKept ? { preserved: true } : quotaJson }, null, 2)}\n`,
        );
      } else {
        const reproBlock = o.reproduce
          ? `\n${o.reproduce.label}:\n  ${o.reproduce.command}\n${o.reproduce.note ? `  (${o.reproduce.note})\n` : ""}`
          : "";
        out.stdout(
          `Plan for ${o.names.instance} (nothing is created in a dry run):\n${result.lines.join("\n")}\n\n` +
            `Workers: ${APPS.map((a) => o.names.worker[a]).join(", ")}; Workflows ${o.names.workflows.join(", ")}.\n` +
            "Secrets: ingest gets none (its write keys are the plain-text variable INGEST_WRITE_KEYS); mcp gets BASIN_ACCOUNT_ID, BASIN_BUCKET, BASIN_SQL_TOKEN, " +
            "MCP_AUTH_TOKENS; jobs gets HAPSU_CATALOG_TOKEN, HAPSU_CATALOG_URI, HAPSU_CATALOG_WAREHOUSE.\n" +
            (keeps.length > 0
              ? "A Worker marked `exists, skip` is not changed; one redeployed in place gets only its missing secrets.\n"
              : "") +
            `Credentials: ${[
              ...result.issues.map((name) => `${CREDENTIAL[name].label} new`),
              ...keeps.map((name) => `${CREDENTIAL[name].label} kept`),
            ].join(", ")}.\n` +
            `Byte quota (${QUOTA_CLASS} Durable Object in ${o.names.worker.ingest}): ${result.quotaKept ? "kept as deployed" : quotaText}.\n` +
            reproBlock,
        );
        reporter.dryRunFinished();
      }
      return EXIT_OK;
    }

    case "failed":
      if (o.json) {
        out.stdout(
          `${JSON.stringify(
            {
              ok: false,
              deployment_complete: result.deployed,
              verified: false,
              credentials: result.credentials,
              ...keptCredentialsJson(o.names, result.preserved),
              instance: o.names.instance,
              failed_step: result.failedStepId,
              ...(result.error ? { error: result.error } : {}),
              ...(result.remediation ? { remediation: result.remediation } : {}),
              steps: result.records,
              total_seconds: result.totalSeconds,
              torn_down: result.tornDown,
            },
            null,
            2,
          )}\n`,
        );
      } else if (result.preserved.length > 0) {
        const keptNote = keptCredentialsNote(o.names, result.preserved);
        if (o.ui) o.ui.info(keptNote.trimEnd());
        else io.stderr(keptNote);
      }
      return EXIT_FAILED;

    case "applied": {
      const { text: _quotaText, ...quotaJson } = result.quota;
      const fail = result.postDeployFailure;
      if (o.json) {
        const basePayload = {
          ok: !fail,
          ...(fail ? { deployment_complete: true, verified: true } : {}),
          instance: o.names.instance,
          project: o.project,
          urls: result.urls,
          ...(result.customDomains && result.customDomains.length > 0
            ? { custom_domains: result.customDomains }
            : {}),
          ...(result.access ? { access: result.access } : {}),
          ...(result.credentials
            ? { credentials: result.credentials }
            : { credentials_unchanged: true }),
          ...(result.credentials?.write_key
            ? {
                quota: {
                  ...(result.quotaKept ? { preserved: true } : quotaJson),
                  object_name: quotaObjectName(result.credentials.write_key),
                },
              }
            : {}),
          ...keptCredentialsJson(o.names, keptCredentials(result.credentials)),
          ...(fail
            ? {
                failed_step: fail.stepId,
                error: fail.error,
                torn_down: fail.tornDown,
              }
            : {}),
          steps: result.records,
          total_seconds: result.totalSeconds,
        };
        out.stdout(`${JSON.stringify(basePayload, null, 2)}\n`);
        return fail?.failExit ? EXIT_FAILED : EXIT_OK;
      }

      // An optional guided step that failed is reported before the summary, which stays last.
      if (fail && !fail.failExit && o.ui) {
        o.ui.warn(`${fail.stepLabel} did not complete: ${fail.error}`);
        o.ui.info(`Your instance is live. Retry with: ${fail.retryCommand}`);
      }
      if (!fail?.tornDown) {
        renderAppliedTextSummary(result, o, out, reporter, {
          ...(options.printedCredentials ? { printedCredentials: options.printedCredentials } : {}),
          ...(options.replacedEnvTokens ? { replacedEnvTokens: options.replacedEnvTokens } : {}),
          ...(options.singleToken !== undefined ? { singleToken: options.singleToken } : {}),
          ...(options.pastedTokens ? { pastedTokens: options.pastedTokens } : {}),
        });
      }
      if (fail) {
        if (o.ui && !fail.failExit) return EXIT_OK;
        if (o.ui) {
          o.ui.error(`${fail.stepLabel} failed: ${fail.error}`);
          if (!fail.tornDown) o.ui.info(`Retry with: ${fail.retryCommand}`);
          o.ui.cancel(`${fail.stepLabel} did not complete.`);
        } else {
          io.stderr(`error: ${fail.stepLabel} failed: ${fail.error}\n`);
          if (!fail.tornDown) io.stderr(`Retry with: ${fail.retryCommand}\n`);
        }
        return fail.failExit ? EXIT_FAILED : EXIT_OK;
      }
      return EXIT_OK;
    }
  }
}

export async function runInit(o: InitOptions, rawIo: Io): Promise<number> {
  const d = deps(rawIo);
  const creds = generateCredentials(d.randomBytes);
  const baseSecrets = {
    deploy: o.tokens.deploy,
    data: o.tokens.data,
    sql: o.tokens.sql,
    account: o.accountId,
  };
  // Progress and errors never show the new credentials; only the final summary (`out`) does.
  const progressRedactor = o.redactor ?? new Redactor(baseSecrets);
  progressRedactor.add("deploy", o.tokens.deploy);
  progressRedactor.add("data", o.tokens.data);
  progressRedactor.add("sql", o.tokens.sql);
  progressRedactor.add("account", o.accountId);
  progressRedactor.add("write-key", creds.writeKey);
  progressRedactor.add("mcp-token", creds.mcpToken);

  const outRedactor = new Redactor(baseSecrets);
  const retry: RetryDeps = { sleep: rawIo.sleep, now: () => rawIo.now().getTime() };
  const initialEnvTokens = new Set(
    ["CLOUDFLARE_API_TOKEN", "CF_API_TOKEN", "HAPSU_DATA_TOKEN", "HAPSU_SQL_TOKEN"].filter((k) =>
      Boolean(rawIo.env[k]?.trim()),
    ),
  );
  const session = new InitSession({
    accountId: o.accountId,
    ...(o.accountName ? { accountName: o.accountName } : {}),
    tokens: o.tokens,
    ...(o.deployTokenScope ? { deployTokenScope: o.deployTokenScope } : {}),
    rawIo,
    progressRedactor,
    outRedactor,
    retry,
    wranglerFactory: (c) => d.wrangler(o.source.wranglerCommand, c),
    initialEnvTokens,
  });
  if (o.upgradedPaidInSession) session.markUpgradedPaid();

  const t0 = rawIo.now().getTime();
  const elapsed = () => rawIo.now().getTime() - t0;
  const reporter = o.ui ? createUiReporter(o.ui) : createPlainReporter(session.progressIo, elapsed);

  const plan = await planInit(o, rawIo, session.api, retry, reporter, elapsed);
  if (plan.kind === "preflight_failed") {
    return renderInitResult(plan, o, session.progressIo, session.outIo, reporter);
  }
  session.syncFromSnapshot(plan.snapshot);
  // The guided wizard prints this line itself, before its questions.
  if (!o.ui && !o.json && !plan.freshInstance && !plan.alreadyComplete) {
    session.progressIo.stderr(`${continuingLine(plan.snapshot, o.names)}\n`);
  }
  const ctx: Ctx = {
    o,
    session,
    rawIo,
    creds,
    uploaded: new Set(),
    found: credentialsIn(plan.snapshot),
    createdBucketThisRun: false,
    snapshot: plan.snapshot,
  };

  // Single unified SIGINT guard spanning BOTH core deploy AND post-deploy steps (D9/D10),
  // installed for every real (non-dry-run) run so Ctrl+C during any spinner never loses keys.
  let resumeCmd = resumeCommandFor(o, undefined, undefined, session.tokens.single);
  const setResumeCmd = (next: string) => {
    resumeCmd = next;
  };
  const teardownCmd = `hapsu teardown --name ${o.names.instance}`;
  let activeSpin: SpinnerHandle | undefined;
  const printedCredentials = new Set<CredentialName>();
  const setActiveSpin = (spin: SpinnerHandle | undefined) => {
    activeSpin = spin;
  };
  const markPrinted = () => {
    for (const name of ctx.uploaded) printedCredentials.add(name);
  };
  /** Prints the credentials this run issued and has not printed yet (text mode only). */
  const emitCredentials = (banner: string): void => {
    const issued = issuedCredentials(ctx);
    const unprinted = [...ctx.uploaded].filter((name) => !printedCredentials.has(name));
    if (!issued || unprinted.length === 0 || o.json) return;
    session.outIo.stdout(`${banner}\n${credentialLines(issued, unprinted, o.names)}`);
    markPrinted();
  };
  // `process.on`, not `once`: npm (npx) forwards a second SIGINT, and with no listener left
  // Node's default action would kill the process before this note is printed.
  let interrupted = false;
  const onSignal = (code: number) => () => {
    if (interrupted) return;
    interrupted = true;
    const stepInFlight = activeSpin !== undefined;
    activeSpin?.cancel("Interrupted");
    activeSpin = undefined;
    const issued = issuedCredentials(ctx);
    if (issued && o.json) {
      session.outIo.stdout(
        `${JSON.stringify(
          {
            ok: false,
            interrupted: true,
            deployment_complete: APPS.every((app) => workerComplete(ctx.snapshot, o.names, app)),
            instance: o.names.instance,
            credentials: issued,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      emitCredentials("Interrupted after deploy. Save these credentials:");
    }
    const have = existing(ctx.snapshot, o.names);
    reporter.interrupted(o.names.instance, have, stepInFlight, resumeCmd, teardownCmd);
    process.exit(code);
  };
  const onSigint = onSignal(130);
  const signalHandlers: readonly [NodeJS.Signals, () => void][] = [
    ["SIGINT", onSigint],
    ["SIGTERM", onSignal(143)],
    ["SIGHUP", onSignal(129)],
  ];
  const installSignals = !o.dryRun;
  if (installSignals) {
    for (const [sig, fn] of signalHandlers) process.on(sig, fn);
  }

  try {
    const result = await applyInit(plan, ctx, rawIo, reporter, elapsed, setActiveSpin, {
      setResumeCmd,
      emitCredentials,
      onInterrupt: onSigint,
    });

    // The summary and credentials print last, after the optional post-deploy questions, so no
    // question follows the one-time MCP token. Signals and thrown errors still print them
    // (emitCredentials above and in the catch below).
    if (result.kind === "applied" && o.ui && !o.json) {
      o.ui.success(
        result.credentials
          ? "Deployed and verified. The credentials are printed at the end."
          : "Deployed and verified.",
      );
    }

    const finalResult = await runPostDeploySteps(
      result,
      {
        o,
        session,
        rawIo,
        reporter,
        elapsed,
        plannedDomains: plan.plannedDomains,
        ...(plan.plannedAccess ? { plannedAccess: plan.plannedAccess } : {}),
        freshInstance: plan.freshInstance,
        createdBucketThisRun: ctx.createdBucketThisRun,
        existingDisposable: plan.existingDisposable,
        setActiveSpin,
        setResumeCmd,
        onInterrupt: onSigint,
      },
      [customDomainsPostDeployStep, cloudflareAccessPostDeployStep],
    );
    // A rerun on a complete instance that changed nothing keeps the saved default instance.
    const changedComplete =
      finalResult.kind === "complete" &&
      (Boolean(finalResult.customDomains?.length) || Boolean(finalResult.access));
    if (!o.dryRun && (finalResult.kind === "applied" || changedComplete)) {
      recordInstanceInLocalConfig(rawIo, {
        accountId: o.accountId,
        ...(o.accountName ? { accountName: o.accountName } : {}),
        tokenScope: session.deployTokenScope,
        instanceName: o.names.instance,
        singleToken: session.tokens.single,
      });
    }
    return renderInitResult(finalResult, o, session.progressIo, session.outIo, reporter, {
      printedCredentials,
      replacedEnvTokens: session.replacedEnvTokens,
      singleToken: session.tokens.single,
      pastedTokens: session.pastedTokens,
    });
  } catch (err) {
    // An unexpected error after a deploy must not lose the credentials either.
    const issued = issuedCredentials(ctx);
    if (issued && o.json) {
      const error = session.progressRedactor.scrub(
        err instanceof Error ? err.message : String(err),
      );
      session.outIo.stdout(
        `${JSON.stringify({ ok: false, instance: o.names.instance, error, credentials: issued }, null, 2)}\n`,
      );
    } else {
      emitCredentials("Setup stopped unexpectedly. Save these credentials:");
    }
    throw err;
  } finally {
    if (installSignals) {
      for (const [sig, fn] of signalHandlers) process.removeListener(sig, fn);
    }
  }
}

/**
 * Resolves the effective ingest and MCP URLs from a snapshot using the shared `workerIngressUrl`
 * logic (preferring newly attached Custom Domains, then existing Custom Domains, then `workers.dev`
 * only when enabled).
 */
async function resolveEffectiveUrls(
  api: CloudflareApi,
  snapshot: Snapshot,
  names: InstanceNames,
  preferred?: { readonly ingest?: string; readonly mcp?: string },
): Promise<{ readonly ingest: string | null; readonly mcp: string | null }> {
  const [ingestDev, mcpDev] = await Promise.all([
    snapshot.workers.ingest
      ? api.workerSubdomainEnabled(names.worker.ingest).catch(() => null)
      : Promise.resolve(null),
    snapshot.workers.mcp
      ? api.workerSubdomainEnabled(names.worker.mcp).catch(() => null)
      : Promise.resolve(null),
  ]);
  const ingest = workerIngressUrl(snapshot, names.worker.ingest, ingestDev, preferred?.ingest);
  const mcpBase = workerIngressUrl(snapshot, names.worker.mcp, mcpDev, preferred?.mcp);
  return {
    ingest,
    mcp: mcpBase ? `${mcpBase}/mcp` : null,
  };
}

// --- Post-Deploy Step Framework (D9 Custom Domains, D10 Cloudflare Access) ------------------

interface PostDeployContext {
  readonly o: InitOptions;
  readonly session: InitSession;
  readonly rawIo: Io;
  readonly reporter: InitReporter;
  readonly elapsed: () => number;
  readonly plannedDomains: readonly PlannedDomainTarget[];
  readonly plannedAccess?: PlannedAccessConfig;
  readonly freshInstance: boolean;
  readonly createdBucketThisRun: boolean;
  readonly existingDisposable: boolean;
  readonly setActiveSpin: (spin: SpinnerHandle | undefined) => void;
  readonly setResumeCmd: (cmd: string) => void;
  readonly onInterrupt: () => void;
}

interface PostDeployState {
  snapshot: Snapshot;
  urls: { readonly ingest: string | null; readonly mcp: string | null };
  records: StepRecord[];
  customDomains: DomainOutcome[];
  access?: AccessOutcome;
  /** Tracks whether interactive Custom Domain setup kept workers.dev enabled (blocks Access). */
  keptWorkersDev?: boolean;
  failure?: PostDeployFailure;
}

interface PostDeployStep {
  readonly id: string;
  run(
    ctx: PostDeployContext,
    state: PostDeployState,
    baseKind: "applied" | "complete",
  ): Promise<void>;
}

async function runPostDeploySteps(
  result: InitResult,
  ctx: PostDeployContext,
  postSteps: readonly PostDeployStep[],
): Promise<InitResult> {
  if (result.kind !== "applied" && result.kind !== "complete") return result;

  const state: PostDeployState = {
    snapshot: result.snapshot,
    urls: result.kind === "applied" ? result.urls : { ingest: null, mcp: null },
    records: result.kind === "applied" ? [...result.records] : [],
    customDomains: [],
  };

  for (const step of postSteps) {
    if (state.failure) break;
    await step.run(ctx, state, result.kind);
  }

  // If a required (explicit-flag) post-deploy step failed on a provably fresh-created or resumed
  // disposable deploy with --teardown-on-failure, clean up. Never auto-delete a bucket this run
  // did not create or an existing resumed non-disposable instance, and never tear down on an
  // optional interactively chosen step whose core deploy summary was already emitted as live (P2-A).
  if (state.failure?.failExit && result.kind === "applied" && ctx.o.teardownOnFailure) {
    const ownedFreshInstance = ctx.freshInstance && ctx.createdBucketThisRun;
    if (!ownedFreshInstance && !ctx.existingDisposable) {
      ctx.session.progressIo.stderr(
        ctx.freshInstance && !ctx.createdBucketThisRun
          ? `note: --teardown-on-failure skipped because this run did not create ${ctx.o.names.instance}; existing resources were kept untouched.\n`
          : `note: --teardown-on-failure skipped because ${ctx.o.names.instance} is an existing non-disposable instance; its resources and data were kept.\n` +
              `To delete it explicitly, run: hapsu teardown --name ${ctx.o.names.instance} (or pass --allow-non-disposable --yes non-interactively).\n`,
      );
    } else {
      ctx.reporter.tearingDown(ctx.o.names.instance);
      const code = await runTeardown(
        {
          names: ctx.o.names,
          tokens: ctx.session.tokens,
          accountId: ctx.o.accountId,
          source: ctx.o.source,
          json: false,
        },
        { ...ctx.session.progressIo, stdout: ctx.session.progressIo.stderr },
        true,
        { allowNonDisposable: ownedFreshInstance },
      ).catch((err: unknown) => {
        ctx.session.progressIo.stderr(
          `teardown failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        return EXIT_FAILED;
      });
      state.failure = { ...state.failure, tornDown: code === EXIT_OK };
    }
  }

  if (result.kind === "applied") {
    return {
      ...result,
      snapshot: state.snapshot,
      urls: state.urls,
      records: state.records,
      ...(state.customDomains.length > 0 ? { customDomains: state.customDomains } : {}),
      ...(state.access ? { access: state.access } : {}),
      ...(state.failure ? { postDeployFailure: state.failure } : {}),
      totalSeconds: ctx.elapsed() / 1000,
    };
  }
  return {
    ...result,
    snapshot: state.snapshot,
    ...(state.customDomains.length > 0 || state.access || state.failure
      ? { urls: state.urls }
      : {}),
    ...(state.customDomains.length > 0 ? { customDomains: state.customDomains } : {}),
    ...(state.access ? { access: state.access } : {}),
    ...(state.records.length > 0 ? { records: state.records } : {}),
    ...(state.failure ? { postDeployFailure: state.failure } : {}),
    totalSeconds: ctx.elapsed() / 1000,
  };
}

const customDomainsPostDeployStep: PostDeployStep = {
  id: "custom_domains",
  async run(ctx, state, baseKind) {
    const { o, session, rawIo, reporter, elapsed, setActiveSpin } = ctx;
    const d = deps(rawIo);
    const explicitMode = ctx.plannedDomains.length > 0;
    let targets: readonly PlannedDomainTarget[];
    let disableWorkersDev: boolean;

    if (explicitMode) {
      targets = ctx.plannedDomains;
      disableWorkersDev = o.domains?.keepWorkersDev !== true;
    } else if (o.ui) {
      try {
        const choice = await promptCustomDomains({
          ...(baseKind === "complete" ? { alreadyComplete: true } : {}),
          api: session.api,
          session,
          openBrowser: d.openBrowser,
          env: rawIo.env,
          onInterrupt: ctx.onInterrupt,
          ui: o.ui,
          names: o.names,
          snapshot: state.snapshot,
          ...(o.domains?.keepWorkersDev ? { keepWorkersDev: true } : {}),
          onSpinner: setActiveSpin,
        });
        targets = choice.targets;
        disableWorkersDev = choice.disableWorkersDev;
      } catch (err) {
        if (err instanceof CancelledError) {
          o.ui.info("Custom Domain setup skipped — your instance is still ready.");
          return;
        }
        throw err;
      }
    } else {
      return;
    }

    if (targets.length === 0) return;

    const chosenIngest = targets.find((t) => t.app === "ingest")?.hostname;
    const chosenMcp = targets.find((t) => t.app === "mcp")?.hostname;
    const chosenConfig: CustomDomainConfig = {
      ...(chosenIngest ? { ingest: chosenIngest } : {}),
      ...(chosenMcp ? { mcp: chosenMcp } : {}),
      ...(!disableWorkersDev ? { keepWorkersDev: true } : {}),
    };
    const retryCommand = resumeCommandFor(o, chosenConfig, undefined, session.tokens.single);
    let remainingTargets = targets;

    for (;;) {
      try {
        const applied = await applyCustomDomains({
          api: session.api,
          io: session.progressIo,
          names: o.names,
          snapshot: state.snapshot,
          targets: remainingTargets,
          disableWorkersDev,
          verifyTimeoutSeconds: o.verifyTimeoutSeconds,
          reporter,
          elapsed,
          resumeCommand: retryCommand,
          onSpinner: setActiveSpin,
        });
        state.snapshot = applied.snapshot;
        state.customDomains.push(...applied.outcomes);
        for (const rec of applied.records) upsertStepRecord(state.records, rec);
        if (!disableWorkersDev) state.keptWorkersDev = true;
        state.urls = await resolveEffectiveUrls(session.api, applied.snapshot, o.names, {
          ...(chosenConfig.ingest ? { ingest: chosenConfig.ingest } : {}),
          ...(chosenConfig.mcp ? { mcp: chosenConfig.mcp } : {}),
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof DomainApplyError) {
          state.snapshot = err.snapshot;
          state.customDomains.push(...err.outcomes);
          for (const rec of err.records) upsertStepRecord(state.records, rec);
        }
        const verifiedHosts = new Set(state.customDomains.map((x) => x.hostname));
        remainingTargets = targets.filter((t) => !verifiedHosts.has(t.hostname));

        // In guided interactive mode (without explicit flags), offer inline recovery for DNS
        // conflicts (409 / 100117) or TLS/DNS propagation timeouts without losing the session.
        if (o.ui && !explicitMode && !o.nonInteractive && !o.json && remainingTargets.length > 0) {
          const isDnsConflict = /100117|conflicting DNS record/i.test(message);
          const failedTarget = remainingTargets[0];
          const dnsLinks =
            isDnsConflict && failedTarget?.zone?.name
              ? dnsRecordsLinks(failedTarget.zone.name, session.accountId)
              : undefined;
          if (dnsLinks) o.ui.link(dnsLinks.displayUrl);
          try {
            const act = await o.ui.select<"browser" | "retry" | "skip">({
              message: isDnsConflict
                ? `DNS record conflict on "${failedTarget?.hostname ?? ""}" — how would you like to proceed?`
                : "Custom Domain step did not complete — retry now or skip?",
              initialValue: "skip",
              options: [
                ...(dnsLinks
                  ? [
                      {
                        value: "browser" as const,
                        label: isSshSession(rawIo.env)
                          ? "I removed the conflicting DNS record — retry now"
                          : "Open Cloudflare DNS Records to remove the conflict, then retry",
                      },
                    ]
                  : []),
                { value: "retry", label: "Retry Custom Domain setup now" },
                {
                  value: "skip",
                  label: "Skip remaining Custom Domain setup (instance stays live)",
                },
              ],
            });
            if (act === "browser" && dnsLinks) {
              if (!isSshSession(rawIo.env)) {
                await launchDashboardUrl({
                  ui: o.ui,
                  openBrowser: d.openBrowser,
                  displayUrl: dnsLinks.displayUrl,
                  browserUrl: dnsLinks.browserUrl,
                  ...(session.accountName ? { accountName: session.accountName } : {}),
                });
              }
              const ready = await o.ui.confirm({
                message: "Ready to retry attaching the Custom Domain?",
                initialValue: true,
              });
              if (ready) continue;
            } else if (act === "retry") {
              continue;
            }
          } catch (promptErr) {
            if (!(promptErr instanceof CancelledError)) throw promptErr;
          }
        }

        const partialIngest = state.customDomains.find((x) => x.app === "ingest")?.hostname;
        const partialMcp = state.customDomains.find((x) => x.app === "mcp")?.hostname;
        // Do not prefer an attached-but-unverified Custom Domain over a still-live workers.dev URL
        // in failure summaries/snippets (P2-B).
        const failedHosts = new Set(
          targets.map((t) => t.hostname).filter((h) => !verifiedHosts.has(h)),
        );
        const urlSnapshot: Snapshot =
          failedHosts.size > 0
            ? {
                ...state.snapshot,
                domains: state.snapshot.domains.filter((x) => !failedHosts.has(x.hostname)),
              }
            : state.snapshot;
        state.urls = await resolveEffectiveUrls(session.api, urlSnapshot, o.names, {
          ...(partialIngest ? { ingest: partialIngest } : {}),
          ...(partialMcp ? { mcp: partialMcp } : {}),
        });
        state.failure = {
          stepId: "custom_domains",
          stepLabel: "Custom Domain setup",
          error: message,
          retryCommand,
          tornDown: false,
          // Exit 1 when explicit flags failed or when running against an already-complete instance;
          // on a fresh interactive deploy where core deploy succeeded, keep exit 0 after warning.
          failExit: explicitMode || baseKind === "complete",
        };
        return;
      }
    }
  },
};

const cloudflareAccessPostDeployStep: PostDeployStep = {
  id: "cloudflare_access",
  async run(ctx, state, baseKind) {
    const { o, session, rawIo, reporter, elapsed, setActiveSpin } = ctx;
    const d = deps(rawIo);
    const explicitMode = ctx.plannedAccess !== undefined;
    let planned: PlannedAccessConfig | null;

    if (explicitMode) {
      planned = ctx.plannedAccess ?? null;
    } else if (o.ui) {
      try {
        planned = await promptAccess({
          api: session.api,
          session,
          openBrowser: d.openBrowser,
          env: rawIo.env,
          onInterrupt: ctx.onInterrupt,
          ui: o.ui,
          names: o.names,
          snapshot: state.snapshot,
          ...(o.domains?.keepWorkersDev || state.keptWorkersDev ? { keepWorkersDev: true } : {}),
          onSpinner: setActiveSpin,
        });
      } catch (err) {
        if (err instanceof CancelledError) {
          o.ui.info("Cloudflare Access setup skipped — your instance is still ready.");
          return;
        }
        throw err;
      }
    } else {
      return;
    }

    if (!planned) return;

    const chosenAccess: AccessConfig = { enabled: true, allowRules: planned.allowRules };
    const existingAppAccess: AccessConfig = { enabled: true, allowRules: [] };
    if (planned.existingApp) {
      ctx.setResumeCmd(resumeCommandFor(o, undefined, existingAppAccess, session.tokens.single));
    }

    for (;;) {
      try {
        const applied = await applyAccess({
          api: session.api,
          io: session.progressIo,
          names: o.names,
          snapshot: state.snapshot,
          planned,
          verifyTimeoutSeconds: o.verifyTimeoutSeconds,
          reporter,
          elapsed,
          onSpinner: setActiveSpin,
          onAppReady: () =>
            ctx.setResumeCmd(
              resumeCommandFor(o, undefined, existingAppAccess, session.tokens.single),
            ),
        });
        state.snapshot = applied.snapshot;
        state.access = applied.outcome;
        for (const rec of applied.records) upsertStepRecord(state.records, rec);
        if (state.urls.ingest === null && state.urls.mcp === null) {
          state.urls = await resolveEffectiveUrls(session.api, applied.snapshot, o.names, {
            mcp: applied.outcome.domain,
          });
        }
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        let appRemains = Boolean(planned.existingApp);
        if (err instanceof AccessApplyError) {
          state.snapshot = err.snapshot;
          if (err.outcome) {
            state.access = err.outcome;
            appRemains = true;
            planned = {
              domain: planned.domain,
              allowRules: [],
              existingApp: {
                id: err.outcome.app_id,
                name: err.outcome.name,
                domain: err.outcome.domain,
                aud: err.outcome.aud,
                type: "self_hosted",
                policies: err.outcome.policies,
                selfHostedDomains: [],
              },
            };
          }
          for (const rec of err.records) upsertStepRecord(state.records, rec);
        }

        // In guided interactive mode (without explicit flags), offer inline recovery for write 403
        // (read-only Access token or Workers Scripts Edit on ACCESS_AUD) or verify timeouts.
        if (o.ui && !explicitMode && !o.nonInteractive && !o.json) {
          const isPerm403 =
            (err instanceof ApiError && err.status === 403) ||
            /->\s*403\b|\bHTTP\s*403\b|permission denied|Authentication error/i.test(message);
          const missingPermName = appRemains
            ? "Workers Scripts Edit"
            : "Access: Apps and Policies Edit";
          const editLinks = isPerm403
            ? tokenEditLinks(session.deployTokenScope, session.accountId)
            : undefined;
          if (editLinks) o.ui.link(editLinks.displayUrl);
          try {
            const act = await o.ui.select<"browser" | "retry" | "skip">({
              message: isPerm403
                ? `Deploy token lacks ${missingPermName} — edit permissions & retry?`
                : "Cloudflare Access setup did not complete — retry now or skip?",
              initialValue: "skip",
              options: [
                ...(editLinks
                  ? [
                      {
                        value: "browser" as const,
                        label: isSshSession(rawIo.env)
                          ? `I added ${missingPermName} — retry now`
                          : `Open API Tokens to grant ${missingPermName}, then retry`,
                        hint: "Edit keeps the same token value",
                      },
                    ]
                  : []),
                { value: "retry", label: "Retry Cloudflare Access setup now" },
                { value: "skip", label: "Skip Cloudflare Access for now (instance stays live)" },
              ],
            });
            if (act === "browser" && editLinks) {
              if (!isSshSession(rawIo.env)) {
                await launchDashboardUrl({
                  ui: o.ui,
                  openBrowser: d.openBrowser,
                  displayUrl: editLinks.displayUrl,
                  browserUrl: editLinks.browserUrl,
                  ...(session.accountName ? { accountName: session.accountName } : {}),
                });
              }
              const ready = await o.ui.confirm({
                message: "Ready to retry Cloudflare Access setup?",
                initialValue: true,
              });
              if (ready) continue;
            } else if (act === "retry") {
              continue;
            }
          } catch (promptErr) {
            if (!(promptErr instanceof CancelledError)) throw promptErr;
          }
        }

        if (state.urls.ingest === null && state.urls.mcp === null) {
          state.urls = await resolveEffectiveUrls(session.api, state.snapshot, o.names);
        }
        // Once the Access app exists on Cloudflare, retry with `--access` (not `--access-allow`)
        // so preflight does not reject the retry command for trying to overwrite policies (P2-N1).
        const retryCommand = resumeCommandFor(
          o,
          undefined,
          appRemains ? existingAppAccess : chosenAccess,
          session.tokens.single,
        );
        state.failure = {
          stepId: "cloudflare_access",
          stepLabel: "Cloudflare Access setup",
          error: message,
          retryCommand,
          tornDown: false,
          failExit: explicitMode || baseKind === "complete",
        };
        return;
      }
    }
  },
};
