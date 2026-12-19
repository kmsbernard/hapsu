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
import { isAccountStateBlocker, type TokenScope } from "./blockers.ts";
import {
  ANALYTICS_TOKEN_ENV,
  type Check,
  type CloudflareAccount,
  checkDataToken,
  checkDeployTokenDetailed,
  checkImportTokenDetailed,
  checkSqlToken,
  DATA_TOKEN_ENV,
  envValue,
  explicitAccountId,
  listAccounts,
  type PreflightTokenChecks,
  resolveAccount,
  SQL_TOKEN_ENV,
  type Tokens,
  verifyTokenDetailed,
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
  /** Account > Billing > Read (verified against live Account API token + Cloudflare permission catalog). */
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
 * Pre-filled Account API Token template URL for `HAPSU_DATA_TOKEN`. Hapsu derives S3 credentials
 * from any account token (id + sha256(value)), so this replaces the R2 page's Admin Read & Write
 * preset. SQL Read keeps the default "reuse the data token as HAPSU_SQL_TOKEN" working.
 */
export function dataTokenTemplateUrl(name = "Hapsu Data Token"): string {
  return accountTokenTemplateUrl(
    [
      { key: PERMISSION_GROUP_IDS.workersR2StorageWrite, type: "edit" },
      { key: PERMISSION_GROUP_IDS.workersR2DataCatalogWrite, type: "edit" },
      { key: PERMISSION_GROUP_IDS.workersR2SqlRead, type: "read" },
    ],
    name,
  );
}

const DATA_TOKEN_PERMISSIONS =
  "Workers R2 Storage Write, Workers R2 Data Catalog Write and Workers R2 SQL Read";

/** Pre-filled Account API Token template URL for `hapsu import posthog` (Workers Scripts Edit only). */
export function importTokenTemplateUrl(name = "Hapsu Import Token"): string {
  return accountTokenTemplateUrl(
    [{ key: PERMISSION_GROUP_IDS.workersScriptsWrite, type: "edit" }],
    name,
  );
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

export function formatAccountOption(account: CloudflareAccount): SelectOption<string> {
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
  "Cloudflare shows the token value once — save it in your password manager (you will need it as an environment variable for hapsu status, hapsu upgrade, hapsu import, and hapsu teardown).";

export async function offerBrowserOpen(
  ui: WizardUi,
  openBrowser: (
    url: string,
    options?: { readonly allowedOrigins?: readonly string[] },
  ) => Promise<boolean>,
  displayUrl: string,
  title: string,
  instructions: string,
  options: {
    readonly browserUrl?: string;
    readonly accountName?: string;
    readonly isSsh?: boolean;
    /** Override the default save reminder (pass `null` to omit). */
    readonly reminder?: string | null;
    /** Message printed after the browser opens successfully. */
    readonly openedMessage?: string;
    /** Explicit extra HTTPS origins permitted for self-hosted PostHog key settings. */
    readonly allowedOrigins?: readonly string[];
  } = {},
): Promise<void> {
  const reminder = options.reminder === undefined ? SAVE_TOKEN_REMINDER : options.reminder;
  ui.note(reminder ? `${instructions}\n\n${reminder}` : instructions, title);
  // Print the bare URL outside Clack's box so terminal copy/click never splits or injects borders.
  ui.link(displayUrl);
  const acctSuffix = options.accountName ? ` for "${options.accountName}"` : "";
  const openNow = await ui.confirm({
    message: `Open this link${acctSuffix} in your browser?`,
    initialValue: !options.isSsh,
  });
  if (openNow) {
    const opened = await openBrowser(
      options.browserUrl ?? displayUrl,
      options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : undefined,
    );
    if (opened) {
      ui.info(
        options.openedMessage ?? "Opened in your browser. Create the token and paste it below.",
      );
    } else {
      ui.warn("Could not launch a browser automatically — open the URL above manually.");
    }
  }
}

export async function pasteAndVerify<T>(opts: {
  readonly ui: WizardUi;
  readonly io: Io;
  readonly redactor: Redactor;
  readonly secretLabel: string;
  readonly tokenKind?: "deploy" | "data" | "sql";
  /** Optional custom input validator (defaults to Cloudflare `validateTokenInput`). */
  readonly validate?: (raw: string) => string | undefined;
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
          opts.validate
            ? opts.validate(v)
            : validateTokenInput(v, opts.tokenKind ? { kind: opts.tokenKind } : undefined),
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
  readonly openBrowser: (
    url: string,
    options?: { readonly allowedOrigins?: readonly string[] },
  ) => Promise<boolean>;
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

export interface DeployTokenPhaseResult {
  readonly deploy: string;
  readonly accountId: string;
  readonly accountName?: string;
  readonly accountPicked: boolean;
  readonly deployScope: TokenScope;
  readonly deployChecks?: readonly Check[];
  readonly pastedDeploy: boolean;
  readonly deployTokenFromEnv: boolean;
  /** True when an invalid env deploy token was replaced interactively during Phase 1A. */
  readonly replacedEnvDeployToken?: boolean;
}

/**
 * Phase 1A: Resolves the deploy token (`CLOUDFLARE_API_TOKEN` / `CF_API_TOKEN`) and target
 * Cloudflare account before account-state preflight (Paid / R2 / `workers.dev`) and before
 * asking for `HAPSU_DATA_TOKEN` (which requires R2 to be enabled first).
 *
 * Handles:
 * - Explicit `--account-id` / `CLOUDFLARE_ACCOUNT_ID` mismatch against token's visible accounts.
 * - Fresh accounts where R2 is not yet enabled (`10042`): accepts a valid deploy token so Phase
 *   1B can walk the user through enabling R2 rather than rejecting the token.
 */
export async function resolveDeployTokenAndAccount(
  opts: Omit<GuidedTokensOptions, "singleToken"> & {
    /** `"init"` (default, full deploy template) or `"import"` (Workers Scripts Edit only). */
    readonly purpose?: "init" | "import";
  },
): Promise<DeployTokenPhaseResult> {
  const { env, ui, redactor, openBrowser, fetch: fetchImpl, retry, io } = opts;
  const purpose = opts.purpose ?? "init";
  const isImport = purpose === "import";
  const isSsh = Boolean(env.SSH_CONNECTION || env.SSH_TTY);
  const explicitAcct = explicitAccountId(opts.accountIdFlag, env);
  let accountPicked = false;
  let accountName: string | undefined;
  let deployScope: TokenScope = "account";

  const resolveAccountForToken = async (
    deployToken: string,
    useSpinner: boolean,
  ): Promise<string> => {
    // Reset stale account name from any prior failed token attempt.
    accountName = undefined;
    const runPick = (onPickStart?: () => void) =>
      resolveAccount(opts.accountIdFlag, env, deployToken, fetchImpl, {
        ...retry,
        pick: async (accounts) => {
          onPickStart?.();
          accountPicked = true;
          const picked = await ui.select({
            message: "Select Cloudflare account",
            options: accounts.map(formatAccountOption),
          });
          accountName = accounts.find((a) => a.id === picked)?.name;
          return picked;
        },
      });
    const resolved = !useSpinner
      ? await runPick()
      : await withSpinner(
          ui,
          "Checking Cloudflare account...",
          (spin) => runPick(() => spin.stop("Multiple Cloudflare accounts found")),
          {
            onSuccess: () => "Cloudflare account ready",
            onError: () => "Cloudflare account resolution failed",
          },
        );
    // Capture account display name when single-account resolution succeeded without picker.
    if (!accountName && !explicitAcct) {
      const visible = await listAccounts(deployToken, fetchImpl, retry).catch(() => []);
      accountName = visible.find((a) => a.id === resolved)?.name;
    }
    return resolved;
  };

  /**
   * When an explicit `--account-id` / `CLOUDFLARE_ACCOUNT_ID` fails token verification, check
   * whether the token is actually valid for another account and offer to switch in-place.
   */
  const recoverAccountMismatch = async (
    deployToken: string,
    currentAccountId: string,
  ): Promise<string> => {
    if (!explicitAcct) return currentAccountId;
    const verification = await verifyTokenDetailed(deployToken, currentAccountId, fetchImpl, retry);
    if (verification.scope) deployScope = verification.scope;
    if (verification.status === "unreachable") return currentAccountId;
    const visible = await listAccounts(deployToken, fetchImpl, retry).catch(() => []);
    // Even if a user-owned token passes /user/tokens/verify, it may still not belong to explicitAcct.
    const accountVisible = visible.some((a) => a.id === currentAccountId);
    if (verification.status === "active" && (visible.length === 0 || accountVisible)) {
      if (!accountName) accountName = visible.find((a) => a.id === currentAccountId)?.name;
      return currentAccountId;
    }
    const alternatives = visible.filter((a) => a.id !== currentAccountId);
    if (alternatives.length === 0) return currentAccountId;
    ui.warn(
      "The configured CLOUDFLARE_ACCOUNT_ID / --account-id did not verify with this deploy token, " +
        `but the token can access ${alternatives.length} other Cloudflare account${alternatives.length === 1 ? "" : "s"}.`,
    );
    const useAlt = await ui.confirm({
      message: "Switch to an account accessible by this token?",
      initialValue: true,
    });
    if (!useAlt) return currentAccountId;
    if (alternatives.length === 1 && alternatives[0]) {
      accountPicked = true;
      accountName = alternatives[0].name;
      redactor.add("account", alternatives[0].id);
      return alternatives[0].id;
    }
    accountPicked = true;
    const picked = await ui.select({
      message: "Select Cloudflare account",
      options: alternatives.map(formatAccountOption),
    });
    accountName = alternatives.find((a) => a.id === picked)?.name;
    redactor.add("account", picked);
    return picked;
  };

  const envDeploy = envValue(env, TOKEN_ENV);
  let replacedEnvDeploy = false;
  if (envDeploy) {
    redactor.add("deploy", envDeploy);
    try {
      let accountId = await resolveAccountForToken(envDeploy, !explicitAcct);
      redactor.add("account", accountId);
      accountId = await recoverAccountMismatch(envDeploy, accountId);
      return {
        deploy: envDeploy,
        accountId,
        ...(accountName ? { accountName } : {}),
        accountPicked,
        deployScope,
        pastedDeploy: false,
        deployTokenFromEnv: true,
      };
    } catch (err) {
      if (err instanceof CancelledError) throw err;
      // P1-3: An expired/invalid env deploy token without --account-id throws UsageError on
      // GET /accounts. Fall through to browser-guided replacement instead of hard-exiting!
      ui.error(err instanceof Error ? err.message : String(err));
      const replaceNow = await ui.confirm({
        message: "Replace your invalid CLOUDFLARE_API_TOKEN interactively now?",
        initialValue: true,
      });
      if (!replaceNow) throw new CancelledError();
      replacedEnvDeploy = true;
    }
  }

  await offerBrowserOpen(
    ui,
    openBrowser,
    isImport ? importTokenTemplateUrl() : deployTokenTemplateUrl(),
    isImport
      ? "Create Cloudflare token for import (CLOUDFLARE_API_TOKEN)"
      : "Create Cloudflare deploy token (CLOUDFLARE_API_TOKEN)",
    isImport
      ? "No Cloudflare token was found in CLOUDFLARE_API_TOKEN or CF_API_TOKEN.\n" +
          "Open the link below to create an Account API Token with the single required permission pre-selected:\n" +
          "  • Account > Workers Scripts > Edit (covers Workers, secrets, and Workflows)\n" +
          "If you already have a Hapsu deploy token from `hapsu init`, you can paste that instead."
      : "No deploy token was found in CLOUDFLARE_API_TOKEN or CF_API_TOKEN.\n" +
          "Open the link below to create an Account API Token with the required permissions pre-selected:\n" +
          "  • Workers Scripts, R2 Storage, R2 Data Catalog, Pipelines, Containers (Edit)\n" +
          "  • Access: Apps and Policies (Edit, for optional Cloudflare Access setup)\n" +
          "  • Zone Read, Billing Read (Workers Paid check), Account Analytics Read\n" +
          "This token is used only by the CLI and Wrangler — it is never stored in a Worker.",
    { isSsh },
  );

  const verifiedDeploy = await pasteAndVerify<{
    accountId: string;
    checks: Check[];
    scope: TokenScope;
  }>({
    ui,
    io,
    redactor,
    secretLabel: "deploy",
    tokenKind: "deploy",
    promptMessage: isImport
      ? "Paste your Cloudflare API token (hidden)"
      : "Paste your Cloudflare deploy token (hidden)",
    retryMessage: isImport
      ? "Try pasting a different Cloudflare token?"
      : "Try pasting a different deploy token?",
    failTitle: isImport ? "Cloudflare token check failed" : "Deploy token check failed",
    verify: async (candidate) => {
      let resolvedAccount = await resolveAccountForToken(candidate, !explicitAcct);
      redactor.add("account", resolvedAccount);
      resolvedAccount = await recoverAccountMismatch(candidate, resolvedAccount);
      const detailed = await withSpinner(
        ui,
        isImport
          ? "Verifying Cloudflare token permissions..."
          : "Verifying deploy token permissions...",
        () =>
          isImport
            ? checkImportTokenDetailed(candidate, resolvedAccount, fetchImpl, retry)
            : checkDeployTokenDetailed(candidate, resolvedAccount, fetchImpl, retry),
        {
          onSuccess: (d) => {
            const nonAccountFails = d.checks.filter(
              (x) => !x.ok && !isAccountStateBlocker(x.blocker),
            );
            return d.status === "active" && nonAccountFails.length === 0
              ? isImport
                ? "Cloudflare token verified"
                : "Deploy token verified"
              : isImport
                ? "Cloudflare token is missing Workers Scripts permission"
                : "Deploy token is missing required permissions";
          },
          onError: () =>
            isImport ? "Cloudflare token verification failed" : "Deploy token verification failed",
        },
      );
      // Account-state blockers (R2 not yet enabled 10042, unverified email 10034, no Workers Paid
      // 1000 on Containers) are cleared in Phase 1B right after this step — do not reject the token.
      const tokenPermFailures = detailed.checks.filter(
        (c) => !c.ok && !isAccountStateBlocker(c.blocker),
      );
      if (detailed.status === "active" && tokenPermFailures.length === 0) {
        return {
          ok: true,
          value: {
            accountId: resolvedAccount,
            checks: detailed.checks,
            scope: detailed.scope ?? "account",
          },
        };
      }
      return { ok: false, checks: detailed.checks };
    },
  });

  deployScope = verifiedDeploy.value.scope;
  const deployChecks = verifiedDeploy.value.checks;
  return {
    deploy: verifiedDeploy.token,
    accountId: verifiedDeploy.value.accountId,
    ...(accountName ? { accountName } : {}),
    accountPicked,
    deployScope,
    deployChecks,
    pastedDeploy: true,
    deployTokenFromEnv: false,
    ...(replacedEnvDeploy ? { replacedEnvDeployToken: true } : {}),
  };
}

export interface DataAndSqlTokensOptions {
  readonly env: Io["env"];
  readonly singleToken: boolean;
  readonly deploy: string;
  readonly accountId: string;
  readonly accountName?: string;
  readonly io: Io;
  readonly ui: WizardUi;
  readonly redactor: Redactor;
  readonly openBrowser: (
    url: string,
    options?: { readonly allowedOrigins?: readonly string[] },
  ) => Promise<boolean>;
  readonly fetch: typeof fetch;
  readonly retry: RetryDeps;
  readonly dryRun?: boolean;
}

export interface DataAndSqlTokensResult {
  readonly tokens: Tokens;
  readonly pastedTokens: readonly string[];
  readonly replacedEnvTokens: readonly string[];
  readonly dataChecks?: readonly Check[];
  readonly sqlChecks?: readonly Check[];
}

/**
 * Phase 1C: Resolves `HAPSU_DATA_TOKEN` and optional `HAPSU_SQL_TOKEN` AFTER Phase 1B has
 * confirmed R2 is enabled on the account.
 */
export async function resolveDataAndSqlTokens(
  opts: DataAndSqlTokensOptions,
): Promise<DataAndSqlTokensResult> {
  const { env, ui, redactor, openBrowser, fetch: fetchImpl, retry, io, deploy, accountId } = opts;
  const isSsh = Boolean(env.SSH_CONNECTION || env.SSH_TTY);
  const pastedTokens: string[] = [];
  const replacedEnvTokens: string[] = [];
  let dataChecks: Check[] | undefined;
  let sqlChecks: Check[] | undefined;

  // --- Data token (HAPSU_DATA_TOKEN) ---
  let data = envValue(env, [DATA_TOKEN_ENV]);
  let single = opts.singleToken;

  if (data) {
    redactor.add("data", data);
    single = data === deploy;
  } else if (single) {
    data = deploy;
  } else {
    const mode = await ui.select<"create" | "single">({
      message: `${DATA_TOKEN_ENV} is not set — how should sinks and cleanup authenticate to R2?`,
      initialValue: "create",
      options: [
        {
          value: "create",
          label: "Create a dedicated data token (Recommended)",
          hint: "keeps your deploy token out of Workers and Pipelines sinks",
        },
        {
          value: "single",
          label: "Reuse the deploy token (--single-token, evaluation only)",
          hint: "stores deploy token (including Billing Read & account-wide Access Edit) in sinks, MCP & jobs Workers",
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
        dataTokenTemplateUrl(),
        `Create R2 data token (${DATA_TOKEN_ENV})`,
        `1. Review the pre-selected permissions: ${DATA_TOKEN_PERMISSIONS}.\n` +
          "2. Click 'Continue to summary', then 'Create Token'.\n" +
          "3. Copy the token value and paste it below.",
        {
          ...(opts.accountName ? { accountName: opts.accountName } : {}),
          isSsh,
        },
      );

      const verifiedData = await pasteAndVerify<Check[]>({
        ui,
        io,
        redactor,
        secretLabel: "data",
        tokenKind: "data",
        promptMessage: `Paste your data token (${DATA_TOKEN_ENV}, hidden)`,
        retryMessage: `Try pasting a different ${DATA_TOKEN_ENV}?`,
        failTitle: `${DATA_TOKEN_ENV} check failed`,
        verify: async (candidate) => {
          if (candidate === deploy) {
            return {
              ok: false,
              error:
                "This is the same value as your deploy token. Paste a dedicated data token so your deploy token stays out of Workers, or re-run with --single-token for evaluation.",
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

  // If HAPSU_DATA_TOKEN came from env (not pasted/single) and not dry-run, verify & allow inline fix.
  if (!single && !dataChecks && data) {
    const envDataChecks = await checkDataToken(data, accountId, fetchImpl, retry);
    if (envDataChecks.every((c) => c.ok)) {
      dataChecks = envDataChecks;
    } else if (!opts.dryRun) {
      ui.note(formatFailedChecks(io, envDataChecks), `${DATA_TOKEN_ENV} check failed`);
      const act = await ui.select<"paste" | "single" | "stop">({
        message: `${DATA_TOKEN_ENV} from your environment failed verification`,
        initialValue: "paste",
        options: [
          {
            value: "paste",
            label: `Paste a replacement ${DATA_TOKEN_ENV}`,
            hint: "opens a pre-filled Cloudflare token page",
          },
          {
            value: "single",
            label: "Reuse the deploy token (--single-token, evaluation only)",
            hint: "stores deploy token (including Billing Read & Access Edit) in Workers",
          },
          { value: "stop", label: "Stop setup here" },
        ],
      });
      if (act === "stop") throw new CancelledError();
      if (act === "single") {
        single = true;
        data = deploy;
        dataChecks = undefined;
        replacedEnvTokens.push(DATA_TOKEN_ENV);
      } else {
        await offerBrowserOpen(
          ui,
          openBrowser,
          dataTokenTemplateUrl(),
          `Create R2 data token (${DATA_TOKEN_ENV})`,
          `Review the pre-selected permissions (${DATA_TOKEN_PERMISSIONS}), click 'Continue to summary' → 'Create Token', and copy the token value.`,
          {
            ...(opts.accountName ? { accountName: opts.accountName } : {}),
            isSsh,
          },
        );
        const verifiedData = await pasteAndVerify<Check[]>({
          ui,
          io,
          redactor,
          secretLabel: "data",
          tokenKind: "data",
          promptMessage: `Paste your replacement ${DATA_TOKEN_ENV} (hidden)`,
          retryMessage: `Try pasting a different ${DATA_TOKEN_ENV}?`,
          failTitle: `${DATA_TOKEN_ENV} check failed`,
          verify: async (candidate) => {
            if (candidate === deploy) {
              return {
                ok: false,
                error: "This is the same value as your deploy token. Paste a dedicated R2 token.",
              };
            }
            const checks = await checkDataToken(candidate, accountId, fetchImpl, retry);
            return checks.every((c) => c.ok) ? { ok: true, value: checks } : { ok: false, checks };
          },
        });
        data = verifiedData.token;
        dataChecks = verifiedData.value;
        pastedTokens.push(DATA_TOKEN_ENV);
        replacedEnvTokens.push(DATA_TOKEN_ENV);
      }
    } else {
      dataChecks = envDataChecks;
    }
  }

  // --- Optional SQL token (HAPSU_SQL_TOKEN) ---
  let sql = envValue(env, [SQL_TOKEN_ENV]);
  if (sql) {
    redactor.add("sql", sql);
    if (sql !== data) {
      const envSqlChecks = await checkSqlToken(sql, accountId, fetchImpl, retry);
      if (envSqlChecks.every((c) => c.ok) || opts.dryRun) {
        sqlChecks = envSqlChecks;
      } else {
        ui.note(formatFailedChecks(io, envSqlChecks), `${SQL_TOKEN_ENV} check failed`);
        const act = await ui.select<"paste" | "reuse" | "stop">({
          message: `${SQL_TOKEN_ENV} from your environment failed verification`,
          initialValue: "paste",
          options: [
            { value: "paste", label: `Paste a replacement ${SQL_TOKEN_ENV}` },
            { value: "reuse", label: `Reuse ${DATA_TOKEN_ENV} instead` },
            { value: "stop", label: "Stop setup here" },
          ],
        });
        if (act === "stop") throw new CancelledError();
        if (act === "reuse") {
          sql = undefined;
          replacedEnvTokens.push(SQL_TOKEN_ENV);
        } else {
          const verifiedSql = await pasteAndVerify<Check[]>({
            ui,
            io,
            redactor,
            secretLabel: "sql",
            tokenKind: "sql",
            promptMessage: `Paste your replacement ${SQL_TOKEN_ENV} (hidden)`,
            retryMessage: `Try pasting a different ${SQL_TOKEN_ENV}?`,
            failTitle: `${SQL_TOKEN_ENV} check failed`,
            verify: async (candidate) => {
              if (candidate === deploy) {
                return {
                  ok: false,
                  error:
                    "This is the same value as your deploy token. Paste a dedicated read-only SQL token.",
                };
              }
              const checks = await checkSqlToken(candidate, accountId, fetchImpl, retry);
              return checks.every((c) => c.ok)
                ? { ok: true, value: checks }
                : { ok: false, checks };
            },
          });
          sql = verifiedSql.token;
          sqlChecks = verifiedSql.value;
          pastedTokens.push(SQL_TOKEN_ENV);
          replacedEnvTokens.push(SQL_TOKEN_ENV);
        }
      }
    }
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
        { isSsh },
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
    pastedTokens,
    replacedEnvTokens,
    ...(dataChecks ? { dataChecks } : {}),
    ...(sqlChecks ? { sqlChecks } : {}),
  };
}

/**
 * Convenience wrapper combining Phase 1A (deploy token + account) and Phase 1C (data + SQL tokens).
 * `init-wizard.ts` calls the two phases separately with Phase 1B account-state preflight in between.
 */
export async function resolveGuidedTokens(opts: GuidedTokensOptions): Promise<GuidedTokensResult> {
  const phase1a = await resolveDeployTokenAndAccount(opts);
  const phase1c = await resolveDataAndSqlTokens({
    env: opts.env,
    singleToken: opts.singleToken,
    deploy: phase1a.deploy,
    accountId: phase1a.accountId,
    ...(phase1a.accountName ? { accountName: phase1a.accountName } : {}),
    io: opts.io,
    ui: opts.ui,
    redactor: opts.redactor,
    openBrowser: opts.openBrowser,
    fetch: opts.fetch,
    retry: opts.retry,
  });
  return {
    tokens: phase1c.tokens,
    accountId: phase1a.accountId,
    accountPicked: phase1a.accountPicked,
    pastedTokens: [
      ...(phase1a.pastedDeploy ? ["CLOUDFLARE_API_TOKEN"] : []),
      ...phase1c.pastedTokens,
    ],
    preverified: {
      ...(phase1a.deployChecks ? { deploy: phase1a.deployChecks } : {}),
      ...(phase1c.dataChecks ? { data: phase1c.dataChecks } : {}),
      ...(phase1c.sqlChecks ? { sql: phase1c.sqlChecks } : {}),
    },
  };
}
