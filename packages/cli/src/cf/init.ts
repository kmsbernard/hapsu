/**
 * `hapsu cf init`: stand up one complete instance.
 *
 * Every step first checks the account (instance.ts) and is skipped when its resource already
 * exists, so re-running after a failure resumes where it stopped. The write key and the MCP
 * token are generated fresh on every run that deploys, and returned even if post-deploy
 * verification fails so they cannot be lost on a transient health error. No credential
 * is ever stored on disk. A run against a complete instance changes nothing.
 */

import { createHash } from "node:crypto";
import { EXIT_FAILED, EXIT_OK, type Io, redacting } from "../io.ts";
import { fetchWithRetry, type RetryDeps } from "../net.ts";
import { CloudflareApi } from "./api.ts";
import { deps, formatChecks, preflight, type Tokens } from "./context.ts";
import { deployWorker, existingStreamIds, poll, verifyHealth } from "./deploy.ts";
import {
  discover,
  existing,
  isComplete,
  missingSecrets,
  QUOTA_CLASS,
  quotaNamespace,
  REQUIRED_SECRETS,
  type Snapshot,
  workerUrl,
} from "./instance.ts";
import { APPS, type App, type InstanceNames, NAMESPACE, TABLES, type Table } from "./naming.ts";
import { snippets } from "./snippets.ts";
import { type DeploySource, type QuotaBudgets, quotaBudgets, workerConfig } from "./source.ts";
import { runTeardown } from "./teardown.ts";
import { runWranglerWithRetry, tail, type WranglerRunner } from "./wrangler.ts";

export interface InitOptions {
  readonly names: InstanceNames;
  readonly tokens: Tokens;
  readonly accountId: string;
  readonly source: DeploySource;
  readonly project: string;
  readonly dryRun: boolean;
  readonly json: boolean;
  readonly teardownOnFailure: boolean;
  /** Seconds to wait for a new workers.dev URL to answer. */
  readonly verifyTimeoutSeconds: number;
  /** Per-key byte budgets for the ingest quota; absent keeps the committed defaults. */
  readonly quota?: QuotaBudgets;
}

/**
 * The name of a write key's quota object: what the ingest Worker derives (32 hex characters of
 * the key's SHA-256, apps/ingest/src/shell/keys.ts) and logs as `key_id`. Not secret.
 */
export function quotaObjectName(writeKey: string): string {
  return createHash("sha256").update(writeKey).digest("hex").slice(0, 32);
}

/** Decimal size for messages: 100 GB, 12 GB, 50 MB. */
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

/** The per-key budgets one instance deploys, and the worst case they allow per key per day. */
function quotaSummary(o: InitOptions): {
  daily_bytes: number;
  hourly_bytes: number;
  worst_case_usd_per_day: number;
  text: string;
} {
  const b = quotaBudgets(
    workerConfig("ingest", o.source, o.names, {
      streamIds: { events: "-", identity_edges: "-" },
      ...(o.quota ? { quota: o.quota } : {}),
    }),
  );
  // The Pipelines sink price per uncompressed GB.
  const usd = Math.round(b.dailyBytes * 0.06e-9 * 100) / 100;
  return {
    daily_bytes: b.dailyBytes,
    hourly_bytes: b.hourlyBytes,
    worst_case_usd_per_day: usd,
    text: `${formatBytes(b.dailyBytes)}/day and ${formatBytes(b.hourlyBytes)}/hour per write key (~$${usd.toFixed(2)}/day per key at most)`,
  };
}

export interface Credentials {
  readonly writeKey: string;
  readonly mcpToken: string;
}

interface Ctx {
  readonly o: InitOptions;
  readonly api: CloudflareApi;
  readonly wrangler: WranglerRunner;
  readonly io: Io;
  readonly creds: Credentials;
  /** True once this run deploys ingest or mcp with `creds`; false when existing Workers are kept. */
  deployedCredentials: boolean;
  snapshot: Snapshot;
}

/**
 * True when all three Workers already exist with their required secrets, quota Durable Object
 * namespace, Workflows and container apps. Re-running `init` to repair a non-Worker step (such
 * as catalog snapshot expiration) must skip all deploys so it never rotates live write keys /
 * MCP tokens, overwrites operator vars, or re-enables workers.dev.
 */
function workersComplete(s: Snapshot, names: InstanceNames): boolean {
  return (
    APPS.every((app) => s.workers[app] !== undefined && missingSecrets(s, app).length === 0) &&
    quotaNamespace(s, names) !== undefined &&
    s.workflow &&
    s.containerApps.length > 0
  );
}

type StepKind = "create" | "deploy" | "verify";

interface Step {
  readonly id: string;
  readonly label: string;
  readonly kind: StepKind;
  /** True when the account already has what this step makes. */
  done(s: Snapshot): boolean;
  /** Wrangler arguments, with tokens shown as placeholders when `display` is set. */
  args?(ctx: Ctx, display: boolean): string[];
  run(ctx: Ctx): Promise<string | undefined>;
}

export class StepError extends Error {
  override name = "StepError";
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
        const res = await runWranglerWithRetry(ctx.wrangler, cmdArgs, {
          timeoutMs: 180_000,
          sleep: ctx.io.sleep,
        });
        if (res.code !== 0) {
          const attempts = res.attempts > 1 ? ` (after ${res.attempts} attempts)` : "";
          throw new StepError(`wrangler exited ${res.code}${attempts}:\n${tail(res.output)}`);
        }
        return undefined;
      }
      const res = await ctx.wrangler.run(cmdArgs, { timeoutMs: 180_000 });
      if (res.code !== 0) throw new StepError(`wrangler exited ${res.code}:\n${tail(res.output)}`);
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
      ({ o }, display) => [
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
        display ? DATA : o.tokens.data,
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

function deployStep(app: App, preserveExistingWorkers: boolean): Step {
  return {
    id: `deploy_${app}`,
    label: `deploy Worker ${app}`,
    kind: "deploy",
    // During an incomplete first-time init, ingest and mcp deploy with fresh credentials so the
    // operator receives a working pair once the run finishes; cleanup is skipped when already
    // complete because its image build is slowest. Once all Workers are complete (repairing a
    // catalog drift on a live instance), every Worker deploy is skipped to preserve live keys,
    // vars and workers.dev settings.
    done: (s) =>
      (preserveExistingWorkers &&
        s.workers[app] !== undefined &&
        missingSecrets(s, app).length === 0) ||
      (app === "cleanup" &&
        s.workers.cleanup !== undefined &&
        missingSecrets(s, "cleanup").length === 0 &&
        s.workflow &&
        s.containerApps.length > 0),
    args: () => [
      "deploy",
      "-c",
      `<tmp>/${app}.wrangler.json`,
      "--secrets-file",
      `<tmp>/${app}.secrets.json`,
      ...(app === "cleanup" ? ["--containers-rollout", "immediate"] : []),
    ],
    run: (ctx) => deploy(ctx, app),
  };
}

export function steps(preserveExistingWorkers = false): Step[] {
  return [
    wranglerStep(
      "bucket",
      "create R2 bucket",
      (s) => s.bucket,
      ({ o }) => ["r2", "bucket", "create", o.names.bucket],
    ),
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
      ({ o }, display) => [
        "basin",
        "catalog",
        "compaction",
        "enable",
        o.names.bucket,
        "--target-size",
        "128",
        "--token",
        display ? DATA : o.tokens.data,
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
      ({ o }, display) => [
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
        display ? DATA : o.tokens.data,
      ],
      { retryOnNetworkError: true },
    ),
    ...TABLES.flatMap(tableSteps),
    deployStep("ingest", preserveExistingWorkers),
    deployStep("mcp", preserveExistingWorkers),
    deployStep("cleanup", preserveExistingWorkers),
    { id: "verify", label: "verify", kind: "verify", done: () => false, run: verify },
  ];
}

function secretsFor(ctx: Ctx, app: App): Record<string, string> {
  const { o, creds, snapshot } = ctx;
  switch (app) {
    case "ingest":
      return { INGEST_WRITE_KEYS: JSON.stringify({ [creds.writeKey]: o.project }) };
    case "mcp":
      return {
        BASIN_ACCOUNT_ID: o.accountId,
        BASIN_BUCKET: o.names.bucket,
        BASIN_SQL_TOKEN: o.tokens.sql,
        MCP_AUTH_TOKENS: creds.mcpToken,
      };
    case "cleanup": {
      const catalog = snapshot.catalog;
      if (!catalog?.catalogUri || !catalog.warehouse) {
        throw new StepError("the catalog has no URI or warehouse yet; re-run to resume");
      }
      return {
        HAPSU_CATALOG_TOKEN: o.tokens.data,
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
  const secrets = secretsFor(ctx, app);
  // Sanity: what we upload is exactly what the Worker needs, and the public Worker gets no token.
  const names = Object.keys(secrets).sort();
  if (names.join() !== [...REQUIRED_SECRETS[app]].sort().join()) {
    throw new StepError(`internal: secrets for ${app} do not match its required list`);
  }
  await deployWorker(ctx.wrangler, o.source, app, config, ctx.io, secrets);
  if (app === "ingest" || app === "mcp") ctx.deployedCredentials = true;
  // cleanup is private (workers_dev false): it has no URL to show.
  return app === "cleanup"
    ? undefined
    : (workerUrl(ctx.snapshot.subdomain, o.names.worker[app]) ?? undefined);
}

// --- Verification ----------------------------------------------------------------------------

async function rpc(io: Io, url: string, token: string | undefined, body: unknown) {
  const res = await io.fetch(url, {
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
  const { o, io, creds } = ctx;
  const ingest = workerUrl(ctx.snapshot.subdomain, o.names.worker.ingest);
  const mcp = workerUrl(ctx.snapshot.subdomain, o.names.worker.mcp);
  if (ctx.deployedCredentials && (!ingest || !mcp))
    throw new StepError("the account has no workers.dev subdomain");
  const timeout = o.verifyTimeoutSeconds;
  const results: string[] = [];

  if (ctx.deployedCredentials) {
    for (const [app, base] of [
      ["ingest", ingest as string],
      ["mcp", mcp as string],
    ] as const) {
      await verifyHealth(io, app, base, timeout);
      results.push(`${app} /healthz 200`);
    }

    await poll(io, timeout, async () => {
      const res = await io.fetch(`${ingest}/v1/track`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Basic ${Buffer.from(`${creds.writeKey}:`).toString("base64")}`,
        },
        body: JSON.stringify({
          type: "track",
          event: "hapsu_cf_init_check",
          anonymousId: "hapsu-cf-init",
          messageId: crypto.randomUUID(),
          timestamp: io.now().toISOString(),
          properties: { source: "hapsu cf init" },
        }),
      });
      const body = (await res.json().catch(() => null)) as { success?: boolean } | null;
      return res.status === 200 && body?.success === true
        ? { ok: true, value: null }
        : { ok: false, why: `ingest POST /v1/track with the new write key: HTTP ${res.status}` };
    });
    // 200 means the key was accepted and the batch processed; a quarantined event also gets 200
    // (the ingest Worker's contract), so this proves the key and the route, not the row.
    results.push("ingest answered 200 to one event (hapsu_cf_init_check) with the new write key");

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
    const { response: anonRes } = await fetchWithRetry(
      (signal) =>
        io.fetch(`${mcp}/mcp`, {
          signal,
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
        }),
      { idempotent: true, sleep: io.sleep, now: () => io.now().getTime() },
    );
    await anonRes.body?.cancel();
    if (anonRes.status !== 401)
      throw new StepError(`mcp answered HTTP ${anonRes.status} without a token (expected 401)`);
    results.push("mcp refuses requests without a token (401)");
  } else {
    for (const [app, base] of [
      ["ingest", ingest],
      ["mcp", mcp],
    ] as const) {
      const enabled = await ctx.api.workerSubdomainEnabled(o.names.worker[app]).catch(() => false);
      if (enabled && base) {
        await verifyHealth(io, app, base, timeout);
        results.push(`${app} /healthz 200`);
      } else {
        results.push(`${app} workers.dev off (/healthz skipped)`);
      }
    }
    results.push("existing Workers and credentials preserved");
  }

  const s = await discover(ctx.api, o.names);
  ctx.snapshot = s;
  const gaps: string[] = [];
  if (!isComplete(s)) {
    if (s.catalog?.snapshotExpiration !== "enabled" || s.catalog.maxSnapshotAge !== "1d")
      gaps.push("catalog snapshot expiration is not 1d");
    if (s.catalog?.minSnapshotsToKeep !== undefined && s.catalog.minSnapshotsToKeep !== 5)
      gaps.push(`catalog min_snapshots_to_keep is ${s.catalog.minSnapshotsToKeep} (expected 5)`);
  }
  for (const app of APPS) {
    if (!s.workers[app]) gaps.push(`Worker ${o.names.worker[app]} missing`);
    else if (missingSecrets(s, app).length)
      gaps.push(`${o.names.worker[app]} lacks ${missingSecrets(s, app).join(", ")}`);
  }
  if (!s.workflow) gaps.push(`Workflows ${o.names.workflows.join(", ")} not all present`);
  if (s.containerApps.length === 0) gaps.push("no container application for the cleanup Worker");
  if (!quotaNamespace(s, o.names))
    gaps.push(`no ${QUOTA_CLASS} Durable Object namespace for ${o.names.worker.ingest}`);
  if (gaps.length) throw new StepError(gaps.join("; "));
  results.push(`${QUOTA_CLASS} Durable Object namespace exists (per-key byte quota)`);
  results.push(
    `cleanup Worker, Workflows ${o.names.workflows.join(", ")} and container applications exist`,
  );
  return results.join("; ");
}

// --- Driver ----------------------------------------------------------------------------------

function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_@%+=:,./<>-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
}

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

export async function runInit(o: InitOptions, rawIo: Io): Promise<number> {
  const d = deps(rawIo);
  const creds = generateCredentials(d.randomBytes);
  const scrub = {
    deploy: o.tokens.deploy,
    data: o.tokens.data,
    sql: o.tokens.sql,
    account: o.accountId,
  };
  // Progress and errors never show the new credentials; only the final summary does.
  const io = redacting(rawIo, {
    ...scrub,
    "write-key": creds.writeKey,
    "mcp-token": creds.mcpToken,
  });
  const out = redacting(rawIo, scrub);
  const retry: RetryDeps = { sleep: rawIo.sleep, now: () => rawIo.now().getTime() };
  const api = new CloudflareApi(o.tokens.deploy, o.accountId, rawIo.fetch, retry);
  const wrangler = d.wrangler(o.source.wranglerCommand, {
    token: o.tokens.deploy,
    accountId: o.accountId,
  });
  const t0 = rawIo.now().getTime();
  const elapsed = () => rawIo.now().getTime() - t0;
  const say = (line: string) => io.stderr(`[${seconds(elapsed()).padStart(7)}] ${line}\n`);

  say(
    `hapsu cf init ${o.names.instance}${o.dryRun ? " (dry run)" : ""} from ${o.source.description}`,
  );
  const pre = await preflight({
    tokens: o.tokens,
    accountId: o.accountId,
    fetch: rawIo.fetch,
    source: o.source,
    dockerAvailable: d.dockerAvailable,
    retry,
  });
  io.stderr(`${formatChecks(pre.checks)}\n`);
  if (o.tokens.single) {
    say(
      "warning: --single-token: the deploy token is stored in the sinks, the MCP Worker and the cleanup Worker",
    );
  }
  if (!pre.ok) {
    io.stderr(
      "error: preflight failed; nothing was created. Fix the items marked FAIL and re-run.\n",
    );
    if (o.json)
      out.stdout(
        `${JSON.stringify({ ok: false, stage: "preflight", checks: pre.checks }, null, 2)}\n`,
      );
    return EXIT_FAILED;
  }
  say(`preflight ok (${seconds(elapsed())})`);

  const initialSnapshot = await discover(api, o.names);
  const preserveExistingWorkers = workersComplete(initialSnapshot, o.names);
  const ctx: Ctx = {
    o,
    api,
    wrangler,
    io,
    creds,
    deployedCredentials: false,
    snapshot: initialSnapshot,
  };
  const all = steps(preserveExistingWorkers);
  const records: StepRecord[] = [];

  if (isComplete(ctx.snapshot) && !o.dryRun) {
    say(
      `${o.names.instance} is already complete; nothing to do. See: hapsu cf status --name ${o.names.instance}`,
    );
    if (o.json)
      out.stdout(
        `${JSON.stringify({ ok: true, instance: o.names.instance, status: "complete" }, null, 2)}\n`,
      );
    return EXIT_OK;
  }

  const quota = quotaSummary(o);
  const { text: quotaText, ...quotaJson } = quota;

  if (o.dryRun) {
    const lines = all.map((s) => {
      const state = s.done(ctx.snapshot) ? "exists, skip" : s.kind === "verify" ? "run" : s.kind;
      const cmd = s.args
        ? `\n           ${wrangler.display.split("/").pop()} ${s.args(ctx, true).map(shellQuote).join(" ")}`
        : "";
      records.push({ id: s.id, label: s.label, status: "planned", seconds: 0, detail: state });
      return `  ${s.label.padEnd(38)} ${state}${cmd}`;
    });
    if (o.json) {
      out.stdout(
        `${JSON.stringify({ ok: true, dry_run: true, instance: o.names.instance, steps: records, quota: quotaJson }, null, 2)}\n`,
      );
    } else {
      out.stdout(
        `Plan for ${o.names.instance} (nothing is created in a dry run):\n${lines.join("\n")}\n\n` +
          `Workers: ${APPS.map((a) => o.names.worker[a]).join(", ")}; Workflows ${o.names.workflows.join(", ")}.\n` +
          "Secrets: ingest gets INGEST_WRITE_KEYS only; mcp gets BASIN_ACCOUNT_ID, BASIN_BUCKET, BASIN_SQL_TOKEN, " +
          "MCP_AUTH_TOKENS; cleanup gets HAPSU_CATALOG_TOKEN, HAPSU_CATALOG_URI, HAPSU_CATALOG_WAREHOUSE.\n" +
          `Byte quota (${QUOTA_CLASS} Durable Object in ${o.names.worker.ingest}): ${quotaText}.\n`,
      );
    }
    return EXIT_OK;
  }

  for (const step of all) {
    const start = elapsed();
    if (step.done(ctx.snapshot)) {
      records.push({ id: step.id, label: step.label, status: "exists", seconds: 0 });
      say(`${step.label}: exists, skipped`);
      continue;
    }
    say(`${step.label} ...`);
    try {
      const detail = await step.run(ctx);
      if (step.kind !== "verify") ctx.snapshot = await discover(api, o.names);
      const took = elapsed() - start;
      const status =
        step.kind === "create" ? "created" : step.kind === "deploy" ? "deployed" : "verified";
      records.push({
        id: step.id,
        label: step.label,
        status,
        seconds: took / 1000,
        ...(detail ? { detail } : {}),
      });
      say(`${step.label}: ${status} (${seconds(took)})${detail ? ` ${detail}` : ""}`);
    } catch (err) {
      const took = elapsed() - start;
      const message = err instanceof Error ? err.message : String(err);
      records.push({
        id: step.id,
        label: step.label,
        status: "failed",
        seconds: took / 1000,
        detail: message,
      });
      return await failed(ctx, out, step, message, records, elapsed());
    }
  }

  const ingestUrl = workerUrl(ctx.snapshot.subdomain, o.names.worker.ingest);
  const mcpBaseUrl = workerUrl(ctx.snapshot.subdomain, o.names.worker.mcp);
  const urls = {
    ingest: ingestUrl,
    mcp: mcpBaseUrl ? `${mcpBaseUrl}/mcp` : null,
  };
  const total = elapsed() / 1000;
  if (o.json) {
    out.stdout(
      `${JSON.stringify(
        ctx.deployedCredentials
          ? {
              ok: true,
              instance: o.names.instance,
              project: o.project,
              urls,
              credentials: { write_key: creds.writeKey, mcp_token: creds.mcpToken },
              quota: { ...quotaJson, object_name: quotaObjectName(creds.writeKey) },
              steps: records,
              total_seconds: total,
            }
          : {
              ok: true,
              instance: o.names.instance,
              project: o.project,
              urls,
              credentials_unchanged: true,
              steps: records,
              total_seconds: total,
            },
        null,
        2,
      )}\n`,
    );
  } else if (ctx.deployedCredentials) {
    out.stdout(
      `\nHapsu instance ${o.names.instance} is ready (${seconds(total * 1000)} total).\n\n` +
        `  Ingest URL  ${urls.ingest}\n  MCP URL     ${urls.mcp}\n  Project     ${o.project}\n\n` +
        "Credentials, shown once (Hapsu stores no copy; keep them in a secret manager):\n" +
        `  Write key   ${creds.writeKey}\n  MCP token   ${creds.mcpToken}\n\n` +
        `Spend bound: ${quotaText}. Over it, ingest answers 429 quota_exceeded.\n` +
        "  Per deployment: the QUOTA_DAILY_BYTES / QUOTA_HOURLY_BYTES vars of the ingest Worker.\n" +
        `  Per key: dashboard > Durable Objects > ${quotaNamespace(ctx.snapshot, o.names)?.name || `${o.names.worker.ingest}_${QUOTA_CLASS}`} > Data Studio,\n` +
        `  object ${quotaObjectName(creds.writeKey)} (tables usage, budget).\n\n` +
        snippets({
          ingest: urls.ingest as string,
          mcp: urls.mcp as string,
          writeKey: creds.writeKey,
          mcpToken: creds.mcpToken,
          names: o.names,
        }),
    );
  } else {
    out.stdout(
      `\nHapsu instance ${o.names.instance} is ready (${seconds(total * 1000)} total).\n` +
        "Existing Workers, variables, workers.dev settings and credentials were left unchanged.\n",
    );
  }
  return EXIT_OK;
}

async function failed(
  ctx: Ctx,
  out: Io,
  step: Step,
  message: string,
  records: StepRecord[],
  elapsedMs: number,
): Promise<number> {
  const { o, io } = ctx;
  const deployed = step.kind === "verify";
  const credentials =
    deployed && ctx.deployedCredentials
      ? { write_key: ctx.creds.writeKey, mcp_token: ctx.creds.mcpToken }
      : undefined;
  // Emit before optional teardown: even a failure of teardown must not lose the keys.
  if (credentials && !o.json) {
    out.stdout(
      `Deployment completed; verification failed. Save these credentials (shown once):\n` +
        `  Write key   ${credentials.write_key}\n  MCP token   ${credentials.mcp_token}\n`,
    );
  }
  io.stderr(`error: step "${step.label}" failed:\n${message.replace(/^/gm, "  ")}\n`);
  const snapshot = await discover(ctx.api, o.names).catch(() => ctx.snapshot);
  const have = existing(snapshot, o.names);
  io.stderr(
    `\nWhat exists of ${o.names.instance} now:\n${have.length ? have.map((l) => `  ${l}`).join("\n") : "  nothing"}\n` +
      `\nRe-run the same command to resume:  hapsu cf init --name ${o.names.instance}\n` +
      `Or remove everything:               hapsu cf teardown --name ${o.names.instance}\n`,
  );
  let tornDown: boolean | undefined;
  if (have.length > 0) {
    let go = o.teardownOnFailure;
    if (!go && ctx.io.interactive && !o.json) {
      const answer = await ctx.io.prompt(
        `Tear down ${o.names.instance} now? Type the instance name to delete it, or press Enter to keep it for a resume: `,
      );
      go = answer.trim() === o.names.instance;
    }
    if (go) {
      io.stderr(`Tearing down ${o.names.instance} ...\n`);
      const code = await runTeardown(
        { names: o.names, tokens: o.tokens, accountId: o.accountId, source: o.source, json: false },
        // Its report goes to stderr: stdout carries init's own result (maybe JSON).
        { ...ctx.io, stdout: ctx.io.stderr },
        true,
      ).catch((err: unknown) => {
        io.stderr(`teardown failed: ${err instanceof Error ? err.message : String(err)}\n`);
        return EXIT_FAILED;
      });
      tornDown = code === EXIT_OK;
    }
  }
  if (o.json) {
    out.stdout(
      `${JSON.stringify({ ok: false, deployment_complete: deployed, verified: false, credentials, instance: o.names.instance, failed_step: step.id, steps: records, total_seconds: elapsedMs / 1000, torn_down: tornDown ?? false }, null, 2)}\n`,
    );
  }
  return EXIT_FAILED;
}
