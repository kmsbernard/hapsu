import { parseArgs } from "node:util";
import { type AccessConfig, parseAccessAllowRules } from "../cf/access.ts";
import { deps, resolveAccount, resolveTokens } from "../cf/context.ts";
import { type CustomDomainConfig, checkHostnameFlag, targetsFromConfig } from "../cf/domains.ts";
import { runInit } from "../cf/init.ts";
import {
  DEFAULT_VERIFY_TIMEOUT_SECONDS,
  generateInstanceName,
  isNonInteractiveInit,
  PROJECT_RE,
  parseSize,
} from "../cf/init-args.ts";
import { runGuidedInit } from "../cf/init-wizard.ts";
import { DEFAULT_METRICS_HOURS, MAX_METRICS_HOURS } from "../cf/metrics.ts";
import { checkInstanceName, checkLabel, instanceNames, NAMING_RULE } from "../cf/naming.ts";
import { type DeploySource, resolveSource } from "../cf/source.ts";
import { runStatus } from "../cf/status.ts";
import { runTeardown } from "../cf/teardown.ts";
import { runUpgrade } from "../cf/upgrade.ts";
import {
  isWebhookSource,
  runWebhookAdd,
  WEBHOOK_SIGNING_SECRET_ENV,
  WEBHOOK_SOURCES,
  type WebhookSource,
} from "../cf/webhook.ts";
import { EXIT_OK, type Io, UsageError } from "../io.ts";

export { parseSize };

export const CF_HELP = `Usage:
  hapsu cf init [--name <instance> | --label <label>] [options]
  hapsu cf upgrade --name <instance> [--only ingest|mcp|cleanup] [options]
  hapsu cf status --name <instance> [--hours <n>] [--json]
  hapsu cf webhook add <source> --name <instance> [--project <id>] [--yes] [--dry-run] [--json]
  hapsu cf teardown --name <instance> [--yes] [--dry-run] [--json]

Creates, upgrades, inspects or removes one complete Hapsu deployment in your Cloudflare account:
an R2 bucket with the Basin Catalog (compaction on, snapshot expiration 1 day), two streams,
sinks and pipelines (events, identity_edges), and the Workers <instance>-ingest (with its
per-write-key byte quota Durable Object, the spend bound), <instance>-mcp and
<instance>-cleanup (with its Workflow and container).

Instance names:
  Every resource name is derived from the instance name, so several instances can share an
  account. Until the stream schema freeze only disposable names are allowed:
    ${NAMING_RULE}
  init generates one from --label when --name is not given. teardown and status refuse any
  other name, so they can never touch production or hand-made resources.

init:
  In an interactive terminal (stdin and stderr TTY, without --yes, --json, or CI), guides
  missing token creation via pre-filled Cloudflare dashboard links (hidden paste, verified
  immediately), runs read-only preflight first, asks for any unspecified options (label,
  project, spend-bound quotas) with defaults, confirms before creating anything, and after
  verification optionally attaches Custom Domains and disables workers.dev. Without a
  terminal on stdin and stderr, with --json, with --yes, or when CI / HAPSU_NON_INTERACTIVE
  is set, it never prompts and uses flags/env vars directly (every choice has a flag below).

  Creates what is missing, deploys the three Workers with the real stream IDs and their
  secrets, and verifies them (health, one event through ingest with the new write key, an
  authenticated MCP tools/list). It prints the ingest and MCP URLs and, once, the new write
  key and MCP token with client snippets. Re-running with --name resumes after a failure or
  attaches Custom Domains on an existing complete instance. One event named
  hapsu_cf_init_check is written by verification.

  --name <instance>        Instance to create or resume.
  --label <label>          Generate hapsu-<label>-<6 chars> (default label: cf).
  --project <id>           project_id the first write key maps to (default: default).
  --single-token           Reuse the deploy token as data and SQL token (stored in the
                           sinks, MCP and cleanup Workers). Without it HAPSU_DATA_TOKEN is
                           required (or created interactively in a terminal).
  --ingest-domain <host>   Attach a Worker Custom Domain to <instance>-ingest (e.g.
                           events.example.com). Verifies /healthz then disables workers.dev
                           unless --keep-workers-dev is set.
  --mcp-domain <host>      Attach a Worker Custom Domain to <instance>-mcp (e.g.
                           mcp.example.com). Must differ from --ingest-domain.
  --keep-workers-dev       Keep workers.dev enabled after Custom Domains verify.
  --access                 Protect the MCP Custom Domain with a Self-hosted Cloudflare Access
                           application (Service Token policy) and set ACCESS_AUD on the MCP
                           Worker. Requires Zero Trust enabled and an MCP Custom Domain, and
                           disables workers.dev on the MCP Worker.
  --access-allow <rules>   Comma-separated emails or email domains for the Access Allow policy
                           (e.g. @example.com,alice@example.com). Implies --access.
  --teardown-on-failure    If a step fails, delete the whole instance (for CI).
  --verify-timeout <s>     Seconds to wait for new URLs to answer (default 120).
  --quota-daily <size>     Per-write-key byte budget per UTC day, decompressed (default
                           100GB, at most ~$6/day per key at the Pipelines sink price).
  --quota-hourly <size>    Per-write-key byte budget per UTC hour (default 12GB). Sizes are
                           bytes or decimal KB/MB/GB/TB, e.g. 50MB. Over budget, ingest
                           answers 429 quota_exceeded.
  -y, --yes                Do not prompt; use defaults for omitted options and proceed
                           immediately (for scripts and AI agents in a TTY).
  --dry-run                Print the plan (what exists, what would be created); change nothing.
  --json                   Print one JSON object on stdout (progress stays on stderr); never prompts.
  --repo <path>            Hapsu checkout to deploy from (or HAPSU_REPO).
  --source package|repo    Select deployment assets. Default: checkout when found, else
                           Worker bundles shipped in the npm package. HAPSU_CLEANUP_IMAGE
                           overrides the packaged cleanup image (registry URL with tag/digest).
  --account-id <id>        Cloudflare account (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID;
                           default: the only account the token sees; interactive picker when
                           multiple accounts are visible in a terminal).

upgrade:
  Redeploys all three existing Workers, or just --only <app>. Requires the deploy token.
  Preserves existing secrets, plain variables (including quotas, namespace and Access config),
  and each Worker's remote workers.dev setting (fails closed if unreadable).
  Before any deploy, both stream schemas must match the selected repo/package assets.
  Schema lookup failures or differences also block --dry-run, --only and --skip-verify.
  New release defaults for variables must be applied explicitly in the dashboard.
  Checks the active deployment and probes /healthz on each public Worker's Custom Domain or workers.dev URL.
  --verify-timeout <s>     Seconds to wait per check (default 120).
  --skip-verify            Skip post-deploy checks (e.g. Cloudflare Access or private ingress).
  --dry-run                Inspect the instance and print the plan.
  --json, --repo, --source and --account-id work as for init.

teardown:
  Lists everything of the instance, asks you to type its name, then deletes container
  applications, Cloudflare Access applications, Custom Domains, Workers (with their Durable
  Object namespaces), the Workflow, registry images, pipelines, sinks, streams, the tables
  and every object in the bucket, and the bucket, and lists the account again to show nothing
  is left. (Cloudflare does not auto-delete Advanced Certificates on your zone.) This deletes
  all collected events and cannot be undone.
  -y, --yes                Do not ask (required without a terminal).

Tokens (environment variables, or pasted without echo in guided \`cf init\`; never flags):
  CLOUDFLARE_API_TOKEN / CF_API_TOKEN
      Deploy token, used only by this command and Wrangler, never stored in a Worker. Account
      permissions: Workers Scripts Edit, Workers R2 Storage Edit, Workers R2 Data Catalog
      (Basin Catalog) Edit, Pipelines Edit, Containers Edit (plus optional Zone Read for
      interactive Custom Domain zone listing, optional Access: Apps and Policies Edit for
      Cloudflare Access, and optional Account Analytics Read).
  HAPSU_DATA_TOKEN
      R2 Admin Read & Write token (R2 > Manage API tokens), also with Basin Catalog write.
      Stored in the sinks, the catalog maintenance settings and the cleanup Worker.
  HAPSU_SQL_TOKEN (optional, recommended)
      Token with Basin SQL Read, Basin Catalog Read and R2 storage access, for the MCP Worker.
      Default: HAPSU_DATA_TOKEN.
  HAPSU_ANALYTICS_TOKEN (optional)
      Token with Account Analytics Read for Pipelines drop metrics in \`cf status\`.
      Default: CLOUDFLARE_API_TOKEN. Never stored in a Worker.
  The ingest Worker never receives a token: only its write keys.

status:
  --hours <n>              Lookback window in hours for Pipelines drop metrics
                           (1-${MAX_METRICS_HOURS}, default ${DEFAULT_METRICS_HOURS}).

webhook add <source>:
  Connects a webhook source (${WEBHOOK_SOURCES.join(", ")}) to <instance>-ingest.
  Generates a fresh webhook token, prints the endpoint URL and Authorization header to paste
  into the service dashboard, optionally asks for the HMAC signing secret (hidden prompt or
  ${WEBHOOK_SIGNING_SECRET_ENV}, never a flag), and writes INGEST_WEBHOOK_<SOURCE> in one step.
  Worker secrets cannot be read back, so running this command again replaces the whole secret.
  --name <instance>        Instance to configure.
  --project <id>           project_id events from this webhook map to (default: default).
  -y, --yes                Do not prompt (uses ${WEBHOOK_SIGNING_SECRET_ENV} if set, else skips HMAC);
                           required in non-interactive runs to replace an existing secret.
  --dry-run                Inspect the instance and print the plan without writing or generating a token.
  --json                   Print one JSON object on stdout; never prompts.
  --account-id <id>        Cloudflare account (same as init).

Exit status: 0 done (status: complete), 1 failed or incomplete, 2 usage or configuration error.
`;

const OPTIONS = {
  name: { type: "string" },
  label: { type: "string" },
  project: { type: "string" },
  "single-token": { type: "boolean" },
  "teardown-on-failure": { type: "boolean" },
  "verify-timeout": { type: "string" },
  "quota-daily": { type: "string" },
  "quota-hourly": { type: "string" },
  "ingest-domain": { type: "string" },
  "mcp-domain": { type: "string" },
  "keep-workers-dev": { type: "boolean" },
  access: { type: "boolean" },
  "access-allow": { type: "string" },
  "dry-run": { type: "boolean" },
  json: { type: "boolean" },
  repo: { type: "string" },
  source: { type: "string" },
  only: { type: "string" },
  "skip-verify": { type: "boolean" },
  "account-id": { type: "string" },
  hours: { type: "string" },
  yes: { type: "boolean", short: "y" },
  help: { type: "boolean", short: "h" },
} as const;

const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  init: [
    "name",
    "label",
    "project",
    "single-token",
    "teardown-on-failure",
    "verify-timeout",
    "quota-daily",
    "quota-hourly",
    "ingest-domain",
    "mcp-domain",
    "keep-workers-dev",
    "access",
    "access-allow",
    "dry-run",
    "json",
    "yes",
    "repo",
    "source",
    "account-id",
  ],
  upgrade: [
    "name",
    "only",
    "skip-verify",
    "verify-timeout",
    "dry-run",
    "json",
    "source",
    "repo",
    "account-id",
  ],
  status: ["name", "hours", "json", "account-id"],
  webhook: ["name", "project", "yes", "dry-run", "json", "account-id"],
  teardown: ["name", "yes", "dry-run", "json", "repo", "account-id"],
};

export async function cf(args: readonly string[], io: Io): Promise<number> {
  let parsed: ReturnType<
    typeof parseArgs<{ args: string[]; options: typeof OPTIONS; allowPositionals: true }>
  >;
  try {
    parsed = parseArgs({ args: [...args], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  const { values: flags, positionals } = parsed;
  const sub = positionals[0];
  if (flags.help || sub === undefined || sub === "help") {
    (sub === undefined && !flags.help ? io.stderr : io.stdout)(CF_HELP);
    return sub === undefined && !flags.help ? 2 : EXIT_OK;
  }
  const allowed = Object.hasOwn(ALLOWED, sub) && ALLOWED[sub];
  if (!allowed)
    throw new UsageError(
      `unknown cf command "${sub}": use init, upgrade, status, webhook or teardown`,
    );
  let webhookSource: WebhookSource | undefined;
  if (sub === "webhook") {
    const action = positionals[1];
    const sourceArg = positionals[2];
    if (action !== "add" || sourceArg === undefined) {
      throw new UsageError(
        `usage: hapsu cf webhook add <source> --name <instance> (sources: ${WEBHOOK_SOURCES.join(", ")})`,
      );
    }
    if (positionals.length > 3) throw new UsageError(`unexpected argument "${positionals[3]}"`);
    if (!isWebhookSource(sourceArg)) {
      throw new UsageError(
        `unknown webhook source "${sourceArg}": supported sources are ${WEBHOOK_SOURCES.join(", ")}`,
      );
    }
    webhookSource = sourceArg;
  } else if (positionals.length > 1) {
    throw new UsageError(`unexpected argument "${positionals[1]}"`);
  }
  for (const key of Object.keys(flags)) {
    if (!allowed.includes(key)) throw new UsageError(`--${key} does not apply to cf ${sub}`);
  }

  const sourceKind = flags.source;
  if (sourceKind !== undefined && sourceKind !== "package" && sourceKind !== "repo")
    throw new UsageError("--source must be package or repo");
  const only = flags.only;
  if (only !== undefined && only !== "ingest" && only !== "mcp" && only !== "cleanup")
    throw new UsageError("--only must be ingest, mcp or cleanup");

  let explicitName: string | undefined;
  let explicitLabel: string | undefined;
  if (flags.name !== undefined) {
    if (flags.label !== undefined) throw new UsageError("use --name or --label, not both");
    explicitName = checkInstanceName(flags.name);
  } else if (sub === "init") {
    if (flags.label !== undefined) {
      explicitLabel = checkLabel(flags.label);
    }
  } else {
    throw new UsageError(`cf ${sub} needs --name <instance> (${NAMING_RULE})`);
  }

  let verifyTimeoutSeconds = DEFAULT_VERIFY_TIMEOUT_SECONDS;
  if (flags["verify-timeout"] !== undefined) {
    verifyTimeoutSeconds = Number(flags["verify-timeout"]);
    if (
      !Number.isInteger(verifyTimeoutSeconds) ||
      verifyTimeoutSeconds < 0 ||
      verifyTimeoutSeconds > 3600
    ) {
      throw new UsageError("--verify-timeout: whole seconds from 0 to 3600");
    }
  }
  let explicitProject: string | undefined;
  if (flags.project !== undefined) {
    const trimmed = flags.project.trim();
    if (!PROJECT_RE.test(trimmed)) {
      throw new UsageError("--project: 1-64 letters, digits, '.', '_' or '-'");
    }
    explicitProject = trimmed;
  }

  const quotaDailyBytes =
    flags["quota-daily"] !== undefined ? parseSize("quota-daily", flags["quota-daily"]) : undefined;
  const quotaHourlyBytes =
    flags["quota-hourly"] !== undefined
      ? parseSize("quota-hourly", flags["quota-hourly"])
      : undefined;

  const ingestDomain =
    flags["ingest-domain"] !== undefined
      ? checkHostnameFlag("ingest-domain", flags["ingest-domain"])
      : undefined;
  const mcpDomain =
    flags["mcp-domain"] !== undefined
      ? checkHostnameFlag("mcp-domain", flags["mcp-domain"])
      : undefined;
  const domains: CustomDomainConfig | undefined =
    ingestDomain || mcpDomain || flags["keep-workers-dev"]
      ? {
          ...(ingestDomain ? { ingest: ingestDomain } : {}),
          ...(mcpDomain ? { mcp: mcpDomain } : {}),
          ...(flags["keep-workers-dev"] ? { keepWorkersDev: true } : {}),
        }
      : undefined;
  // Validates distinct ingest/mcp hostnames in one place (domains.ts).
  targetsFromConfig(domains);

  const accessAllowRules =
    flags["access-allow"] !== undefined ? parseAccessAllowRules(flags["access-allow"]) : [];
  const access: AccessConfig | undefined =
    flags.access === true || accessAllowRules.length > 0
      ? { enabled: true, allowRules: accessAllowRules }
      : undefined;
  if (access && flags["keep-workers-dev"]) {
    throw new UsageError(
      "--access / --access-allow cannot be combined with --keep-workers-dev: leaving workers.dev enabled bypasses hostname Access",
    );
  }

  let hours: number | undefined;
  if (flags.hours !== undefined) {
    hours = Number(flags.hours);
    if (!Number.isInteger(hours) || hours < 1 || hours > MAX_METRICS_HOURS) {
      throw new UsageError(`--hours: whole hours from 1 to ${MAX_METRICS_HOURS}`);
    }
  }

  const cwd = deps(io).cwd;
  const nonInteractive = isNonInteractiveInit(io, {
    json: flags.json === true,
    yes: flags.yes === true,
  });
  if (
    sub === "init" &&
    nonInteractive &&
    flags["keep-workers-dev"] &&
    !ingestDomain &&
    !mcpDomain
  ) {
    throw new UsageError(
      "--keep-workers-dev requires --ingest-domain or --mcp-domain in non-interactive mode",
    );
  }
  if (sub === "init" && access && !mcpDomain && explicitName === undefined) {
    throw new UsageError(
      "--access / --access-allow requires --mcp-domain <host> (or --name <instance> with an existing MCP Custom Domain)",
    );
  }

  if (sub === "init" && !nonInteractive) {
    const source = resolveSource(flags.repo, io.env, cwd, sourceKind);
    return runGuidedInit(
      {
        ...(flags["account-id"] !== undefined ? { accountIdFlag: flags["account-id"] } : {}),
        source,
        ...(sourceKind !== undefined ? { sourceKind } : {}),
        ...(flags.repo !== undefined ? { repoFlag: flags.repo } : {}),
        ...(explicitName !== undefined ? { nameFlag: explicitName } : {}),
        ...(explicitLabel !== undefined ? { labelFlag: explicitLabel } : {}),
        ...(explicitProject !== undefined ? { projectFlag: explicitProject } : {}),
        ...(quotaDailyBytes !== undefined ? { quotaDailyFlag: quotaDailyBytes } : {}),
        ...(quotaHourlyBytes !== undefined ? { quotaHourlyFlag: quotaHourlyBytes } : {}),
        ...(domains ? { domains } : {}),
        ...(access ? { access } : {}),
        singleToken: flags["single-token"] === true,
        dryRun: flags["dry-run"] === true,
        teardownOnFailure: flags["teardown-on-failure"] === true,
        verifyTimeoutSeconds,
      },
      io,
    );
  }

  const tokens = resolveTokens(io.env, {
    singleToken: flags["single-token"] === true,
    needData: sub === "init",
  });
  const name = explicitName ?? generateInstanceName(explicitLabel ?? "cf", deps(io).randomBytes);
  const names = instanceNames(name);
  const accountId = await resolveAccount(flags["account-id"], io.env, tokens.deploy, io.fetch, {
    sleep: io.sleep,
    now: () => io.now().getTime(),
  });

  if (sub === "status")
    return runStatus(
      {
        names,
        tokens,
        accountId,
        json: flags.json === true,
        ...(hours !== undefined ? { hours } : {}),
      },
      io,
    );
  if (sub === "webhook" && webhookSource !== undefined)
    return runWebhookAdd(
      {
        source: webhookSource,
        names,
        tokens,
        accountId,
        project: explicitProject ?? "default",
        dryRun: flags["dry-run"] === true,
        json: flags.json === true,
        yes: flags.yes === true,
        nonInteractive,
      },
      io,
    );
  if (sub === "teardown") {
    let source: DeploySource | undefined;
    try {
      source = resolveSource(flags.repo, io.env, cwd);
    } catch {
      source = undefined;
    }
    return runTeardown({ names, tokens, accountId, source, json: flags.json === true }, io, false, {
      yes: flags.yes === true,
      dryRun: flags["dry-run"] === true,
    });
  }
  const source = resolveSource(flags.repo, io.env, cwd, sourceKind);
  if (sub === "upgrade")
    return runUpgrade(
      {
        names,
        tokens,
        accountId,
        source,
        verifyTimeoutSeconds,
        ...(only !== undefined ? { only } : {}),
        skipVerify: flags["skip-verify"] === true,
        dryRun: flags["dry-run"] === true,
        json: flags.json === true,
      },
      io,
    );
  const quota = {
    ...(quotaDailyBytes !== undefined ? { dailyBytes: quotaDailyBytes } : {}),
    ...(quotaHourlyBytes !== undefined ? { hourlyBytes: quotaHourlyBytes } : {}),
  };
  return runInit(
    {
      names,
      tokens,
      accountId,
      source,
      project: explicitProject ?? "default",
      dryRun: flags["dry-run"] === true,
      json: flags.json === true,
      nonInteractive,
      teardownOnFailure: flags["teardown-on-failure"] === true,
      verifyTimeoutSeconds,
      quota,
      ...(domains ? { domains } : {}),
      ...(access ? { access } : {}),
      ...(sourceKind !== undefined ? { sourceKind } : {}),
      ...(flags.repo !== undefined ? { repoFlag: flags.repo } : {}),
    },
    io,
  );
}
