/**
 * Browser-guided Cloudflare API token creation for `hapsu init` (work plan D8).
 *
 * When a required token is not set in the environment and `hapsu init` runs in a guided
 * interactive terminal, this module prints an unwrapped Cloudflare dashboard URL with the
 * required permissions pre-selected (and optionally opens it in the browser), reads the pasted
 * token without echo (`ui.password`), registers every attempt in the shared value-keyed
 * `Redactor`, and verifies it read-only before anything is created.
 *
 * Canonical permission group IDs below were verified live against Cloudflare's
 * `GET /accounts/{account_id}/tokens/permission_groups` endpoint (2026-12-04).
 */

import { TOKEN_ENV } from "../config.ts";
import type { Io, Redactor } from "../io.ts";
import type { RetryDeps } from "../net.ts";
import {
  ANALYTICS_TOKEN_ENV,
  type Check,
  type CloudflareAccount,
  checkDataToken,
  checkDeployToken,
  checkSqlToken,
  DATA_TOKEN_ENV,
  envValue,
  explicitAccountId,
  type PreflightTokenChecks,
  resolveAccount,
  SQL_TOKEN_ENV,
  type Tokens,
} from "./context.ts";
import { CancelledError, paint, type SelectOption, type WizardUi, withSpinner } from "./ui.ts";

/** Live-verified Cloudflare Account API Token permission group IDs. */
export const PERMISSION_GROUP_IDS = {
  workersScriptsWrite: "e086da7e2179491d91ee5f35b3ca210a",
  workersR2StorageWrite: "bf7481a1826f439697cb59a20b22293e",
  workersR2StorageRead: "b4992e1108244f5d8bfbd5744320c2e1",
  workersR2DataCatalogWrite: "d229766a2f7f4d299f20eaa8c9b1fde9",
  workersR2DataCatalogRead: "45db74139a62490b9b60eb7c4f34994b",
  workersR2SqlRead: "f45430d92e2b4a6cb9f94f2594c141b8",
  pipelinesWrite: "e34111af393449539859485aa5ddd5bd",
  workersContainersWrite: "bdbcd690c763475a985e8641dddc09f7",
  zoneRead: "c8fed203ed3043cba015a93ad1616f1f",
  /** Account Billing Read (pending live verification against `/tokens/permission_groups`). */
  billingRead: "7cf72faf220841aabcfdfab81c43c4f6",
} as const;

export interface TemplatePermission {
  readonly key: string;
  readonly type: "read" | "edit";
}

export interface DeployTokenTemplateOptions {
  readonly name?: string;
  /** Include Zone: Read so guided `hapsu init` can list active zones for Custom Domains (default true). */
  readonly customDomains?: boolean;
  /** Include `Access: Apps and Policies` Edit (`access`) for Cloudflare Access setup (default true). */
  readonly access?: boolean;
  /** Include `Account > Billing > Read` so preflight can verify Workers Paid status (default true). */
  readonly billing?: boolean;
  /** Additional Cloudflare permission keys to include in the template URL. */
  readonly extraPermissions?: readonly TemplatePermission[];
}

/**
 * Builds a Cloudflare Account API Token template URL.
 * Account-token URLs accept both canonical 32-hex permission group IDs and documented short keys.
 */
export function accountTokenTemplateUrl(
  permissions: readonly TemplatePermission[],
  name: string,
): string {
  const encodedPermissions = encodeURIComponent(JSON.stringify(permissions));
  const encodedName = encodeURIComponent(name);
  return `https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=${encodedPermissions}&name=${encodedName}`;
}

/**
 * Pre-filled Account API Token template URL for `CLOUDFLARE_API_TOKEN` (deploy token).
 * Uses least-privilege permissions: Workers Custom Domains attach uses `Workers Scripts Write`
 * (and `Zone Read` only to list active zones in the interactive wizard); `account_analytics`
 * uses Cloudflare's documented short key.
 */
export function deployTokenTemplateUrl(
  nameOrOptions: string | DeployTokenTemplateOptions = {},
): string {
  const opts: DeployTokenTemplateOptions =
    typeof nameOrOptions === "string" ? { name: nameOrOptions } : nameOrOptions;
  const permissions: TemplatePermission[] = [
    { key: PERMISSION_GROUP_IDS.workersScriptsWrite, type: "edit" },
    { key: PERMISSION_GROUP_IDS.workersR2StorageWrite, type: "edit" },
    { key: PERMISSION_GROUP_IDS.workersR2DataCatalogWrite, type: "edit" },
    { key: PERMISSION_GROUP_IDS.pipelinesWrite, type: "edit" },
    { key: PERMISSION_GROUP_IDS.workersContainersWrite, type: "edit" },
    ...(opts.customDomains !== false
      ? [{ key: PERMISSION_GROUP_IDS.zoneRead, type: "read" as const }]
      : []),
    ...(opts.access !== false ? [{ key: "access", type: "edit" as const }] : []),
    ...(opts.billing !== false
      ? [{ key: PERMISSION_GROUP_IDS.billingRead, type: "read" as const }]
      : []),
    { key: "account_analytics", type: "read" },
    ...(opts.extraPermissions ?? []),
  ];
  return accountTokenTemplateUrl(permissions, opts.name ?? "Hapsu Deploy Token");
}

/**
 * Cloudflare's documented R2 API Tokens dashboard URL for `HAPSU_DATA_TOKEN` (Admin Read & Write).
 * Uses `:account` redirect so no raw account ID is ever printed or scrubbed into a broken URL.
 */
export function dataTokenDashboardUrl(): string {
  return "https://dash.cloudflare.com/?to=/:account/r2/api-tokens";
}

/** Pre-filled Account API Token template URL for `HAPSU_SQL_TOKEN` (least-privilege MCP read). */
export function sqlTokenTemplateUrl(name = "Hapsu SQL Read Token"): string {
  return accountTokenTemplateUrl(
    [
      { key: PERMISSION_GROUP_IDS.workersR2SqlRead, type: "read" },
      { key: PERMISSION_GROUP_IDS.workersR2DataCatalogRead, type: "read" },
      { key: PERMISSION_GROUP_IDS.workersR2StorageRead, type: "read" },
    ],
    name,
  );
}

export function validateTokenInput(
  raw: string,
  options: { readonly kind?: "deploy" | "data" | "sql" } = {},
): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 16) {
    return "Paste the full Cloudflare API token (at least 16 characters)";
  }
  if (/\s/.test(trimmed)) {
    return "Token must not contain spaces or line breaks";
  }
  if (options.kind === "data") {
    if (/^[0-9a-f]{32}$/.test(trimmed)) {
      return "That looks like an R2 S3 Access Key ID (32 hex chars) — copy the 'Token value' instead";
    }
    if (/^[0-9a-f]{64}$/.test(trimmed)) {
      return "That looks like an R2 S3 Secret Access Key (64 hex chars) — copy the 'Token value' instead";
    }
  }
  return undefined;
}

function formatAccountOption(account: CloudflareAccount): SelectOption<string> {
  if (account.name) {
    const shortId =
      account.id.length > 12 ? `${account.id.slice(0, 6)}...${account.id.slice(-4)}` : account.id;
    return { value: account.id, label: account.name, hint: shortId };
  }
  return { value: account.id, label: account.id };
}

function formatFailedChecks(io: Io, checks: readonly Check[]): string {
  return checks
    .filter((c) => !c.ok)
    .map(
      (c) =>
        `${paint(io, "red", "✗")} ${c.name}${c.detail ? paint(io, "dim", ` (${c.detail})`) : ""}\n  ${paint(io, "yellow", `fix: ${c.fix}`)}`,
    )
    .join("\n");
}

const SAVE_TOKEN_REMINDER =
  "Cloudflare shows the token value once — save it in your password manager (you will need it as an environment variable for hapsu status, hapsu upgrade, and hapsu teardown).";

async function offerBrowserOpen(
  ui: WizardUi,
  openBrowser: (url: string) => Promise<boolean>,
  url: string,
  title: string,
  instructions: string,
): Promise<void> {
  ui.note(`${instructions}\n\n${SAVE_TOKEN_REMINDER}`, title);
  // Print the bare URL outside Clack's box so terminal copy/click never splits or injects borders.
  ui.link(url);
  const openNow = await ui.confirm({
    message: "Open this link in your browser?",
    initialValue: true,
  });
  if (openNow) {
    const opened = await openBrowser(url);
    if (opened) {
      ui.info("Opened in your browser. Create the token and paste it below.");
    } else {
      ui.warn("Could not launch a browser automatically — open the URL above manually.");
    }
  }
}

async function pasteAndVerify<T>(opts: {
  readonly ui: WizardUi;
  readonly io: Io;
  readonly redactor: Redactor;
  readonly secretLabel: string;
  readonly tokenKind?: "deploy" | "data" | "sql";
  readonly promptMessage: string;
  readonly retryMessage: string;
  readonly failTitle: string;
  readonly verify: (
    candidate: string,
  ) => Promise<
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly checks?: readonly Check[]; readonly error?: string }
  >;
}): Promise<{ readonly token: string; readonly value: T }> {
  const { ui, io, redactor } = opts;
  for (;;) {
    const candidate = (
      await ui.password({
        message: opts.promptMessage,
        validate: (v) =>
          validateTokenInput(v, opts.tokenKind ? { kind: opts.tokenKind } : undefined),
      })
    ).trim();
    redactor.add(opts.secretLabel, candidate);

    let outcome:
      | { readonly ok: true; readonly value: T }
      | { readonly ok: false; readonly checks?: readonly Check[]; readonly error?: string };
    try {
      outcome = await opts.verify(candidate);
    } catch (err) {
      if (err instanceof CancelledError) throw err;
      outcome = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    if (outcome.ok) return { token: candidate, value: outcome.value };
    if (outcome.checks) {
      ui.note(formatFailedChecks(io, outcome.checks), opts.failTitle);
    } else if (outcome.error) {
      ui.error(outcome.error);
    }
    const tryAgain = await ui.confirm({
      message: opts.retryMessage,
      initialValue: true,
    });
    if (!tryAgain) throw new CancelledError();
  }
}

export interface GuidedTokensOptions {
  readonly env: Io["env"];
  readonly singleToken: boolean;
  readonly accountIdFlag?: string;
  readonly io: Io;
  readonly ui: WizardUi;
  readonly redactor: Redactor;
  readonly openBrowser: (url: string) => Promise<boolean>;
  readonly fetch: typeof fetch;
  readonly retry: RetryDeps;
}

export interface GuidedTokensResult {
  readonly tokens: Tokens;
  readonly accountId: string;
  readonly accountPicked: boolean;
  readonly pastedTokens: readonly string[];
  /** Already-executed token checks so `preflight` skips duplicate read-only API probes. */
  readonly preverified: PreflightTokenChecks;
}

/**
 * Ensures deploy, data, and (optionally) SQL tokens plus the Cloudflare account ID are ready
 * for guided `hapsu init`. Tokens present in the environment are used without prompting; missing
 * tokens guide the operator through Cloudflare's dashboard and verify immediately on paste.
 */
export async function resolveGuidedTokens(opts: GuidedTokensOptions): Promise<GuidedTokensResult> {
  const { env, ui, redactor, openBrowser, fetch: fetchImpl, retry, io } = opts;
  const pastedTokens: string[] = [];
  let accountPicked = false;
  let deployChecks: Check[] | undefined;
  let dataChecks: Check[] | undefined;
  let sqlChecks: Check[] | undefined;

  const hasAccount = Boolean(explicitAccountId(opts.accountIdFlag, env));
  const resolveAccountForToken = async (
    deployToken: string,
    useSpinner: boolean,
  ): Promise<string> => {
    const runPick = (onPickStart?: () => void) =>
      resolveAccount(opts.accountIdFlag, env, deployToken, fetchImpl, {
        ...retry,
        pick: async (accounts) => {
          onPickStart?.();
          accountPicked = true;
          return await ui.select({
            message: "Select Cloudflare account",
            options: accounts.map(formatAccountOption),
          });
        },
      });
    if (!useSpinner) return await runPick();
    return await withSpinner(
      ui,
      "Checking Cloudflare account...",
      (spin) => runPick(() => spin.stop("Multiple Cloudflare accounts found")),
      {
        onSuccess: () => "Cloudflare account ready",
        onError: () => "Cloudflare account resolution failed",
      },
    );
  };

  // --- 1. Deploy token (CLOUDFLARE_API_TOKEN / CF_API_TOKEN) + Account resolution ---
  let deploy = envValue(env, TOKEN_ENV);
  let accountId: string;

  if (deploy) {
    redactor.add("deploy", deploy);
    accountId = await resolveAccountForToken(deploy, !hasAccount);
    redactor.add("account", accountId);
  } else {
    await offerBrowserOpen(
      ui,
      openBrowser,
      deployTokenTemplateUrl(),
      "Create Cloudflare deploy token (CLOUDFLARE_API_TOKEN)",
      "No deploy token was found in CLOUDFLARE_API_TOKEN or CF_API_TOKEN.\n" +
        "Open the link below to create an Account API Token with the required permissions pre-selected:\n" +
        "  • Workers Scripts, R2 Storage, R2 Data Catalog, Pipelines, Containers (Edit)\n" +
        "  • Access: Apps and Policies (Edit, for optional Cloudflare Access setup)\n" +
        "  • Zone Read, Billing Read (Workers Paid check), Account Analytics Read\n" +
        "This token is used only by the CLI and Wrangler — it is never stored in a Worker.",
    );

    const verifiedDeploy = await pasteAndVerify<{ accountId: string; checks: Check[] }>({
      ui,
      io,
      redactor,
      secretLabel: "deploy",
      promptMessage: "Paste your Cloudflare deploy token (hidden)",
      retryMessage: "Try pasting a different deploy token?",
      failTitle: "Deploy token check failed",
      verify: async (candidate) => {
        const resolvedAccount = await resolveAccountForToken(candidate, !hasAccount);
        redactor.add("account", resolvedAccount);
        const checks = await withSpinner(
          ui,
          "Verifying deploy token permissions...",
          () => checkDeployToken(candidate, resolvedAccount, fetchImpl, retry),
          {
            onSuccess: (c) =>
              c.every((x) => x.ok)
                ? "Deploy token verified"
                : "Deploy token is missing required permissions",
            onError: () => "Deploy token verification failed",
          },
        );
        return checks.every((c) => c.ok)
          ? { ok: true, value: { accountId: resolvedAccount, checks } }
          : { ok: false, checks };
      },
    });
    deploy = verifiedDeploy.token;
    accountId = verifiedDeploy.value.accountId;
    deployChecks = verifiedDeploy.value.checks;
    pastedTokens.push("CLOUDFLARE_API_TOKEN");
  }

  // --- 2. Data token (HAPSU_DATA_TOKEN) ---
  let data = envValue(env, [DATA_TOKEN_ENV]);
  let single = opts.singleToken;

  if (data) {
    redactor.add("data", data);
    single = false;
  } else if (single) {
    data = deploy;
  } else {
    const mode = await ui.select<"create" | "single">({
      message: `${DATA_TOKEN_ENV} is not set — how should sinks and cleanup authenticate to R2?`,
      initialValue: "create",
      options: [
        {
          value: "create",
          label: "Create a dedicated R2 Admin Read & Write token (Recommended)",
          hint: "keeps your deploy token out of Workers and Pipelines sinks",
        },
        {
          value: "single",
          label: "Reuse the deploy token (--single-token, evaluation only)",
          hint: "stores deploy token (including Billing Read & account-wide Access Edit) in sinks, MCP & cleanup Workers",
        },
      ],
    });

    if (mode === "single") {
      single = true;
      data = deploy;
    } else {
      await offerBrowserOpen(
        ui,
        openBrowser,
        dataTokenDashboardUrl(),
        `Create R2 data token (${DATA_TOKEN_ENV})`,
        "1. Click 'Create Account API Token' (or 'Create API token' under Account API Tokens).\n" +
          "2. Select 'Admin Read & Write' permissions (includes Basin Catalog write + S3 credentials).\n" +
          "3. Copy the 'Token value' (not Access Key ID) and paste it below.",
      );

      const verifiedData = await pasteAndVerify<Check[]>({
        ui,
        io,
        redactor,
        secretLabel: "data",
        tokenKind: "data",
        promptMessage: `Paste your R2 Admin Read & Write token (${DATA_TOKEN_ENV}, hidden)`,
        retryMessage: `Try pasting a different ${DATA_TOKEN_ENV}?`,
        failTitle: `${DATA_TOKEN_ENV} check failed`,
        verify: async (candidate) => {
          if (candidate === deploy) {
            return {
              ok: false,
              error:
                "This is the same value as your deploy token. Paste a dedicated R2 Admin Read & Write token so your deploy token stays out of Workers, or re-run with --single-token for evaluation.",
            };
          }
          const checks = await withSpinner(
            ui,
            `Verifying ${DATA_TOKEN_ENV}...`,
            () => checkDataToken(candidate, accountId, fetchImpl, retry),
            {
              onSuccess: (c) =>
                c.every((x) => x.ok)
                  ? `${DATA_TOKEN_ENV} verified`
                  : `${DATA_TOKEN_ENV} is missing required permissions`,
              onError: () => `${DATA_TOKEN_ENV} verification failed`,
            },
          );
          return checks.every((c) => c.ok) ? { ok: true, value: checks } : { ok: false, checks };
        },
      });
      data = verifiedData.token;
      dataChecks = verifiedData.value;
      single = false;
      pastedTokens.push(DATA_TOKEN_ENV);
    }
  }

  // --- 3. Optional SQL token (HAPSU_SQL_TOKEN) ---
  // Only offer interactive creation when the user already created HAPSU_DATA_TOKEN interactively;
  // when tokens come from env or --single-token, keep the zero-extra-prompt default.
  let sql = envValue(env, [SQL_TOKEN_ENV]);
  if (sql) {
    redactor.add("sql", sql);
  } else if (!single && pastedTokens.includes(DATA_TOKEN_ENV)) {
    const sqlChoice = await ui.select<"reuse" | "create">({
      message: `${SQL_TOKEN_ENV} (optional read-only token for MCP SQL queries)`,
      initialValue: "reuse",
      options: [
        {
          value: "reuse",
          label: `Reuse ${DATA_TOKEN_ENV} (simplest)`,
          hint: "no extra token needed",
        },
        {
          value: "create",
          label: "Create a dedicated read-only Basin SQL token (recommended for production)",
          hint: "Basin SQL Read + Basin Catalog Read + R2 Storage Read only",
        },
      ],
    });
    if (sqlChoice === "create") {
      await offerBrowserOpen(
        ui,
        openBrowser,
        sqlTokenTemplateUrl(),
        `Create read-only SQL token (${SQL_TOKEN_ENV})`,
        "Open the link below to create a read-only Account API Token with pre-selected permissions:\n" +
          "  • Workers R2 SQL Read, Workers R2 Data Catalog Read, Workers R2 Storage Read",
      );
      const verifiedSql = await pasteAndVerify<Check[]>({
        ui,
        io,
        redactor,
        secretLabel: "sql",
        tokenKind: "sql",
        promptMessage: `Paste your read-only SQL token (${SQL_TOKEN_ENV}, hidden)`,
        retryMessage: `Try pasting a different ${SQL_TOKEN_ENV}?`,
        failTitle: `${SQL_TOKEN_ENV} check failed`,
        verify: async (candidate) => {
          if (candidate === deploy) {
            return {
              ok: false,
              error:
                "This is the same value as your deploy token. Paste a dedicated read-only SQL token so your deploy token stays out of the MCP Worker.",
            };
          }
          const checks = await withSpinner(
            ui,
            `Verifying ${SQL_TOKEN_ENV}...`,
            () => checkSqlToken(candidate, accountId, fetchImpl, retry),
            {
              onSuccess: (c) =>
                c.every((x) => x.ok)
                  ? `${SQL_TOKEN_ENV} verified`
                  : `${SQL_TOKEN_ENV} is missing required permissions`,
              onError: () => `${SQL_TOKEN_ENV} verification failed`,
            },
          );
          return checks.every((c) => c.ok) ? { ok: true, value: checks } : { ok: false, checks };
        },
      });
      sql = verifiedSql.token;
      sqlChecks = verifiedSql.value;
      pastedTokens.push(SQL_TOKEN_ENV);
    }
  }

  const resolvedData = data as string;
  const resolvedSql = sql ?? resolvedData;
  const analytics = envValue(env, [ANALYTICS_TOKEN_ENV]) ?? deploy;
  return {
    tokens: {
      deploy,
      data: resolvedData,
      sql: resolvedSql,
      analytics,
      single,
    },
    accountId,
    accountPicked,
    pastedTokens,
    preverified: {
      ...(deployChecks ? { deploy: deployChecks } : {}),
      ...(dataChecks ? { data: dataChecks } : {}),
      ...(sqlChecks ? { sql: sqlChecks } : {}),
    },
  };
}
