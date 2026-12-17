/**
 * Unified Cloudflare deploy-token resolution across CLI commands.
 *
 * Precedence (§4.2):
 *   1. Environment (`CLOUDFLARE_API_TOKEN` / `CF_API_TOKEN`) — always wins, never auto-saved.
 *   2. Stored credential (OS Keychain or explicit POSIX `--insecure-storage`) — skipped when
 *      `HAPSU_NO_STORED_AUTH=1`, when `CI=true` (without `HAPSU_USE_STORED_AUTH=1`), or when
 *      a non-interactive irreversible command (`teardown`, B4) is invoked.
 *   3. Interactive TTY prompt (reuses browser-guided `resolveDeployTokenAndAccount`), offering
 *      keychain save ONLY when the token passed full `checkDeployTokenDetailed` (B2).
 *   4. Non-interactive without usable token -> fail closed (`UsageError`).
 *
 * Security invariants:
 * - B1: Registers every loaded token & account ID in `io.redactor` immediately upon read.
 * - B2: Never saves a narrow `import`-only token under `cf-deploy:<accountId>`.
 * - B3: Only `/tokens/verify` returning `invalid`/`expired`/`disabled` triggers revocation
 *   recovery; 403 on a specific endpoint goes to normal permission remediation; `unreachable`
 *   never mutates stored state.
 * - B4: Irreversible commands (`teardown` without `--dry-run`) refuse non-interactive execution
 *   from stored credentials (require TTY + typed confirm OR env `CLOUDFLARE_API_TOKEN`).
 */

import { TOKEN_ENV } from "../config.ts";
import { type Io, Redactor, UsageError } from "../io.ts";
import type { RetryDeps } from "../net.ts";
import type { TokenScope } from "./blockers.ts";
import { emptyConfig, upsertAccountInConfig } from "./config-store.ts";
import {
  checkDeployTokenDetailed,
  deps,
  envValue,
  explicitAccountId,
  listAccounts,
  resolveAccount,
  resolveTokens,
  type Tokens,
  verifyTokenDetailed,
} from "./context.ts";
import { KeychainError, type LogoutFailure, StoredAuthManager } from "./credentials.ts";
import {
  deployTokenTemplateUrl,
  formatAccountOption,
  offerBrowserOpen,
  pasteAndVerify,
  resolveDeployTokenAndAccount,
} from "./tokens-guide.ts";
import { CancelledError, type WizardUi, withSpinner } from "./ui.ts";

export const NO_STORED_AUTH_ENV = "HAPSU_NO_STORED_AUTH";
/** Manual runbook for the token an instance made with --single-token holds in several places. */
export const SINGLE_TOKEN_RUNBOOK_URL =
  "https://github.com/kmsbernard/hapsu/blob/main/docs/guides/operations.md#4-r2-data--catalog-token-hapsu_data_token--multi-location-update";
export const USE_STORED_AUTH_ENV = "HAPSU_USE_STORED_AUTH";

type Env = Readonly<Record<string, string | undefined>>;

function isTruthyFlag(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  return v === "true" || v === "1";
}

/** True when `HAPSU_NO_STORED_AUTH=1` / `true` hard-disables stored credentials & config writes. */
export function isStoredAuthDisabled(env: Env): boolean {
  return isTruthyFlag(env[NO_STORED_AUTH_ENV]);
}

/** True when `CI=true` / `CI=1` (distinct from `HAPSU_NON_INTERACTIVE=1`). */
export function isCiOnly(env: Env): boolean {
  return isTruthyFlag(env.CI);
}

/** True when stored credentials should be skipped because of CI without `HAPSU_USE_STORED_AUTH=1`. */
export function isStoredAuthBlockedByCi(env: Env): boolean {
  return isCiOnly(env) && !isTruthyFlag(env[USE_STORED_AUTH_ENV]);
}

/** True when local config writes should be skipped (`CI`, `HAPSU_NO_STORED_AUTH=1`). */
export function shouldSkipConfigWrite(env: Env): boolean {
  return isStoredAuthDisabled(env) || isCiOnly(env);
}

/** Truncates a Cloudflare account ID for human display without exposing the full identifier. */
export function formatShortAccountId(accountId: string): string {
  if (accountId.length <= 12) return `${accountId.slice(0, 4)}...`;
  return `${accountId.slice(0, 6)}...${accountId.slice(-4)}`;
}

/** Says which stored credentials `logout` could not remove, where they are, and what to do. */
export function formatLogoutFailures(failures: readonly LogoutFailure[]): string {
  const lines = failures.map(
    (f) =>
      `  ${f.location}${f.accountId ? ` (account ${formatShortAccountId(f.accountId)})` : ""}: ${f.detail}`,
  );
  return (
    "Could not remove every stored deploy credential. A token is, or may still be, stored in:\n" +
    `${lines.join("\n")}\n` +
    "Unlock the keychain and allow access, or delete the file yourself, then run `hapsu auth logout` again."
  );
}

export function createStoredAuthManager(io: Io): StoredAuthManager {
  const d = deps(io);
  return new StoredAuthManager({
    env: io.env,
    ...(d.keychain ? { keychain: d.keychain } : {}),
    ...(d.configDir !== undefined ? { configDir: d.configDir } : {}),
    ...(d.platform !== undefined ? { platform: d.platform } : {}),
    now: () => io.now(),
  });
}

export type AuthSourceKind = "env" | "keychain" | "insecure-file" | "prompt";

export interface ResolvedDeployAuth {
  readonly tokens: Tokens;
  readonly accountId: string;
  readonly accountName?: string;
  readonly tokenScope?: TokenScope;
  readonly authSource: AuthSourceKind;
  readonly authSourceLabel: string;
  readonly defaultInstance?: string;
  readonly otherStoredAccountCount: number;
}

export interface ResolveDeployAuthOptions {
  readonly io: Io;
  readonly accountIdFlag?: string;
  readonly singleToken?: boolean;
  readonly needData?: boolean;
  /** True for `teardown` (without `--dry-run`) — blocks non-interactive stored credentials (B4). */
  readonly irreversible?: boolean;
  readonly nonInteractive: boolean;
  /** Command name for helpful error messages (e.g. `hapsu status`). */
  readonly command: string;
  /** `"deploy"` (default, full deploy token) or `"import"` (Workers Scripts Edit only; never saved). */
  readonly purpose?: "deploy" | "import";
  readonly ui?: WizardUi;
}

function registerSecrets(
  io: Io,
  redactor: Redactor | undefined,
  tokens: Tokens,
  accountId: string,
): void {
  const targets = [io.redactor, redactor].filter((r): r is Redactor => r !== undefined);
  for (const r of targets) {
    r.add("account", accountId);
    r.add("deploy", tokens.deploy);
    r.add("data", tokens.data);
    r.add("sql", tokens.sql);
    r.add("analytics", tokens.analytics);
  }
}

export function tokensFromDeploy(
  env: Env,
  deploy: string,
  options: { readonly singleToken?: boolean; readonly needData?: boolean } = {},
): Tokens {
  const syntheticEnv: Record<string, string | undefined> = {
    ...env,
    CLOUDFLARE_API_TOKEN: deploy,
  };
  return resolveTokens(syntheticEnv, {
    singleToken: options.singleToken === true,
    needData: options.needData === true,
  });
}

export const INSECURE_STORAGE_WARNING =
  "Plaintext credential storage (--insecure-storage)\n" +
  "Your Cloudflare deploy token will be written in plaintext to:\n" +
  "  <path> (permissions: 0600)\n" +
  "Unlike an OS keychain, this file is stored unencrypted on disk and can be\n" +
  "exposed through backups, dotfile sync, or accidental reads/commits.\n" +
  "Prefer an OS keychain or pass CLOUDFLARE_API_TOKEN from a secret manager.";

export function formatInsecureStorageWarning(credentialsFile: string): string {
  return INSECURE_STORAGE_WARNING.replace("<path>", credentialsFile);
}

/**
 * Prompts an interactive user to save a newly verified full Deploy token into the OS keychain.
 * Never prompts to write plaintext inside `init` or operational commands — users who want
 * plaintext on a headless POSIX machine use `hapsu auth login --insecure-storage`.
 */
export async function offerSaveDeployTokenToKeychain(opts: {
  readonly io: Io;
  readonly ui: WizardUi;
  readonly manager: StoredAuthManager;
  readonly accountId: string;
  readonly accountName?: string;
  readonly token: string;
  readonly tokenScope?: TokenScope;
  readonly singleToken?: boolean;
}): Promise<{ readonly saved: boolean; readonly backend?: "keychain" }> {
  if (shouldSkipConfigWrite(opts.io.env)) {
    return { saved: false };
  }
  const probe = await opts.manager.keychain.probe();
  if (!probe.ok) {
    const why =
      probe.kind === "locked_or_denied"
        ? `${opts.manager.keychain.name} is locked or denied (${probe.detail})`
        : `${opts.manager.keychain.name} is unavailable on this machine`;
    opts.ui.info(
      `${why} — deploy token will not be saved locally. Save it in your password manager (or on POSIX headless hosts, run \`hapsu auth login --insecure-storage\`).`,
    );
    return { saved: false };
  }
  if (opts.singleToken) {
    opts.ui.warn(
      "--single-token note: saving this deploy token in your OS keychain creates a third copy alongside the sinks and Workers.",
    );
  }
  const save = await opts.ui.confirm({
    message: `Save deploy token to ${opts.manager.keychain.name} for future hapsu commands?`,
    initialValue: true,
  });
  if (!save) return { saved: false };

  let slowNotified = false;
  try {
    const { configResult, removedPlaintext } = await opts.manager.saveToKeychain(
      opts.accountId,
      opts.token,
      {
        ...(opts.accountName ? { accountName: opts.accountName } : {}),
        ...(opts.tokenScope ? { tokenScope: opts.tokenScope } : {}),
        setAsDefaultAccount: true,
      },
      {
        onSlow: () => {
          if (!slowNotified) {
            slowNotified = true;
            opts.io.stderr(`Waiting for ${opts.manager.keychain.name} approval...\n`);
          }
        },
      },
    );
    if (configResult.corruptBackupPath) {
      opts.ui.warn(`Backed up corrupt config.json to ${configResult.corruptBackupPath}`);
    }
    if (!configResult.written && configResult.skippedReason) {
      opts.ui.warn(configResult.skippedReason);
    }
    const migratedNote = removedPlaintext ? " (removed previous plaintext copy)" : "";
    opts.ui.success(
      `Deploy token saved to ${opts.manager.keychain.name}${migratedNote}. Manage anytime with \`hapsu auth status\` / \`hapsu auth logout\`.`,
    );
    return { saved: true, backend: "keychain" };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    opts.ui.warn(
      `Could not save deploy token to ${opts.manager.keychain.name}: ${detail}. Continuing without saving.`,
    );
    return { saved: false };
  }
}

/**
 * Checks whether a stored deploy token is genuinely revoked/expired via `/tokens/verify` (B3).
 * Never triggers on 403 permission failures or `unreachable` network errors.
 */
async function verifyAndRecoverStoredToken(opts: {
  readonly io: Io;
  readonly ui?: WizardUi;
  readonly manager: StoredAuthManager;
  readonly accountId: string;
  readonly accountName?: string;
  readonly storedToken: string;
  readonly backend: "keychain" | "insecure-file";
  readonly singleTokenInstances?: readonly string[];
  readonly nonInteractive: boolean;
  readonly retry: RetryDeps;
}): Promise<{ readonly token: string; readonly tokenScope?: TokenScope }> {
  const verification = await verifyTokenDetailed(
    opts.storedToken,
    opts.accountId,
    opts.io.fetch,
    opts.retry,
  );
  // B3: `unreachable` (network error) or `active` leaves stored state untouched.
  const isRevoked =
    verification.status === "invalid" ||
    verification.status === "expired" ||
    verification.status === "disabled";
  if (!isRevoked) {
    return {
      token: opts.storedToken,
      ...(verification.scope ? { tokenScope: verification.scope } : {}),
    };
  }

  const acctDisplay = opts.accountName
    ? `${opts.accountName} (${formatShortAccountId(opts.accountId)})`
    : formatShortAccountId(opts.accountId);
  const hasSingleToken = (opts.singleTokenInstances?.length ?? 0) > 0;
  const rotationNote = hasSingleToken
    ? // config.json records only the instance names, not which token each one got at init.
      `Warning: ${opts.singleTokenInstances?.join(", ")} used --single-token. If created with this saved deploy token, its Pipelines sinks, catalog maintenance and jobs Worker hold it (and the MCP Worker, unless a separate SQL token was used) and are already failing. \`hapsu init\` does not replace it there; see ${SINGLE_TOKEN_RUNBOOK_URL}.`
    : "Replacing your deploy token does not interrupt live Workers or data ingestion (separate-token mode).";

  if (opts.nonInteractive || !opts.ui) {
    throw new UsageError(
      `saved deploy token for ${acctDisplay} is no longer valid (status: ${verification.status}). ${rotationNote} Run \`hapsu auth login\` or set CLOUDFLARE_API_TOKEN.`,
    );
  }

  const d = deps(opts.io);
  const ui = opts.ui;
  ui.warn(
    `Your saved deploy token for ${acctDisplay} is no longer valid (status: ${verification.status}).`,
  );
  ui.info(rotationNote);

  const action = await ui.select<"paste" | "create" | "logout" | "cancel">({
    message: "How would you like to proceed?",
    initialValue: "paste",
    options: [
      {
        value: "paste",
        label: "Paste a replacement deploy token (Recommended)",
        hint: "verifies and updates your saved credential",
      },
      {
        value: "create",
        label: "Open Cloudflare dashboard to create a new deploy token",
        hint: "pre-filled permissions template",
      },
      {
        value: "logout",
        label: "Remove the invalid stored token (logout)",
      },
      {
        value: "cancel",
        label: "Cancel",
      },
    ],
  });

  if (action === "cancel") throw new CancelledError();
  if (action === "logout") {
    const { failures } = await opts.manager.logout(opts.accountId);
    if (failures.length > 0) ui.error(formatLogoutFailures(failures));
    else ui.info(`Removed stored deploy token for ${acctDisplay}.`);
    throw new CancelledError();
  }
  if (action === "create") {
    const isSsh = Boolean(opts.io.env.SSH_CONNECTION || opts.io.env.SSH_TTY);
    await offerBrowserOpen(
      ui,
      d.openBrowser,
      deployTokenTemplateUrl(),
      "Create replacement Cloudflare deploy token",
      "Create an Account API Token with the pre-selected permissions and paste it below.",
      {
        ...(opts.accountName ? { accountName: opts.accountName } : {}),
        isSsh,
        reminder: null,
      },
    );
  }

  const redactor = opts.io.redactor ?? new Redactor();
  const replaced = await pasteAndVerify<{ readonly scope: TokenScope }>({
    ui,
    io: opts.io,
    redactor,
    secretLabel: "deploy",
    tokenKind: "deploy",
    promptMessage: "Paste your replacement Cloudflare deploy token (hidden)",
    retryMessage: "Try pasting a different deploy token?",
    failTitle: "Replacement deploy token check failed",
    verify: async (candidate) => {
      const detailed = await withSpinner(
        ui,
        "Verifying replacement deploy token...",
        () => checkDeployTokenDetailed(candidate, opts.accountId, opts.io.fetch, opts.retry),
        {
          onSuccess: (r) =>
            r.status === "active"
              ? "Replacement deploy token verified"
              : "Replacement deploy token is invalid or missing permissions",
          onError: () => "Replacement deploy token verification failed",
        },
      );
      const nonAccountFails = detailed.checks.filter(
        (c) => !c.ok && c.blocker !== "r2_not_enabled" && c.blocker !== "email_unverified",
      );
      if (detailed.status === "active" && nonAccountFails.length === 0) {
        return { ok: true, value: { scope: detailed.scope ?? "account" } };
      }
      return { ok: false, checks: detailed.checks };
    },
  });

  opts.io.redactor?.add("deploy", replaced.token);
  if (opts.backend === "keychain") {
    await opts.manager.saveToKeychain(opts.accountId, replaced.token, {
      ...(opts.accountName ? { accountName: opts.accountName } : {}),
      tokenScope: replaced.value.scope,
      setAsDefaultAccount: true,
    });
    ui.success(`Updated deploy token in ${opts.manager.keychain.name}.`);
  } else {
    opts.manager.saveToInsecureFile(opts.accountId, replaced.token, {
      ...(opts.accountName ? { accountName: opts.accountName } : {}),
      tokenScope: replaced.value.scope,
      setAsDefaultAccount: true,
    });
    ui.success("Updated deploy token in plaintext credentials file.");
  }
  return { token: replaced.token, tokenScope: replaced.value.scope };
}

/**
 * Resolves the Cloudflare deploy token and account ID following the v2 precedence rules.
 * Emits a concise `Auth: ...` stderr line and registers loaded secrets in `io.redactor`.
 */
export async function resolveDeployAuth(
  opts: ResolveDeployAuthOptions,
): Promise<ResolvedDeployAuth> {
  const { io } = opts;
  const purpose = opts.purpose ?? "deploy";
  const retry: RetryDeps = { sleep: io.sleep, now: () => io.now().getTime() };
  const manager = createStoredAuthManager(io);
  const storedDisabled = isStoredAuthDisabled(io.env);
  const loadedCfg = storedDisabled ? undefined : manager.loadConfig();
  if (loadedCfg?.warning) {
    io.stderr(`warning: ${loadedCfg.warning}\n`);
  }
  const activeConfig = loadedCfg?.config ?? emptyConfig();
  const storedAccounts = activeConfig.accounts;
  const storedAccountIds = Object.keys(storedAccounts);

  // 1. Environment variable (always highest priority; never auto-saved).
  const envDeploy = envValue(io.env, TOKEN_ENV);
  if (envDeploy) {
    const envVarName = io.env.CLOUDFLARE_API_TOKEN?.trim()
      ? "CLOUDFLARE_API_TOKEN"
      : "CF_API_TOKEN";
    io.redactor?.add("deploy", envDeploy);
    const tokens = resolveTokens(io.env, {
      singleToken: opts.singleToken === true,
      needData: opts.needData === true,
    });
    const accountId = await resolveAccount(opts.accountIdFlag, io.env, tokens.deploy, io.fetch, {
      ...retry,
      ...(!opts.nonInteractive && opts.ui
        ? {
            pick: async (accounts) =>
              await (opts.ui as WizardUi).select({
                message: "Select Cloudflare account",
                options: accounts.map(formatAccountOption),
              }),
          }
        : {}),
    });
    registerSecrets(io, undefined, tokens, accountId);

    const savedDefaultId = activeConfig.defaultAccountId;
    const savedDefault = savedDefaultId ? storedAccounts[savedDefaultId] : undefined;
    const overrideSuffix =
      savedDefaultId && savedDefault
        ? ` (overrides saved token for ${savedDefault.name ?? formatShortAccountId(savedDefaultId)})`
        : "";
    io.stderr(`Auth: environment (${envVarName})${overrideSuffix}\n`);
    if (
      savedDefaultId &&
      savedDefaultId !== accountId &&
      !explicitAccountId(opts.accountIdFlag, io.env)
    ) {
      io.stderr(
        `warning: ${envVarName} resolved to account ${formatShortAccountId(accountId)}, which differs from saved default account ${savedDefault?.name ?? formatShortAccountId(savedDefaultId)}. Unset ${envVarName} or pass --account-id to be explicit.\n`,
      );
    }

    const acctMeta = storedAccounts[accountId];
    return {
      tokens,
      accountId,
      ...(acctMeta?.name ? { accountName: acctMeta.name } : {}),
      authSource: "env",
      authSourceLabel: `environment (${envVarName})`,
      ...(acctMeta?.defaultInstance ? { defaultInstance: acctMeta.defaultInstance } : {}),
      otherStoredAccountCount: storedAccountIds.filter((id) => id !== accountId).length,
    };
  }

  // 2. Stored credentials (OS Keychain or explicit POSIX insecure-file).
  let skippedStoredReason: string | undefined;
  const hasAnyStoredConfig = storedAccountIds.length > 0;

  if (storedDisabled) {
    skippedStoredReason = `stored credentials disabled by ${NO_STORED_AUTH_ENV}=1`;
  } else if (isStoredAuthBlockedByCi(io.env)) {
    if (hasAnyStoredConfig) {
      skippedStoredReason = `stored credentials skipped in CI (set ${USE_STORED_AUTH_ENV}=1 to opt in, or pass CLOUDFLARE_API_TOKEN)`;
    }
  } else {
    // Select target stored account.
    const explicitAcct = explicitAccountId(opts.accountIdFlag, io.env);
    let targetAccountId: string | undefined;
    if (explicitAcct) {
      targetAccountId = explicitAcct;
    } else if (activeConfig.defaultAccountId && storedAccounts[activeConfig.defaultAccountId]) {
      targetAccountId = activeConfig.defaultAccountId;
    } else if (storedAccountIds.length === 1) {
      targetAccountId = storedAccountIds[0];
    } else if (storedAccountIds.length > 1) {
      if (!opts.nonInteractive && opts.ui) {
        targetAccountId = await opts.ui.select({
          message: "Select stored Cloudflare account",
          options: storedAccountIds.map((id) => {
            const a = storedAccounts[id];
            return {
              value: id,
              label: a?.name ?? formatShortAccountId(id),
              ...(a?.name ? { hint: formatShortAccountId(id) } : {}),
            };
          }),
        });
      } else {
        throw new UsageError(
          `multiple stored Cloudflare accounts exist; pass --account-id <id> or set CLOUDFLARE_ACCOUNT_ID.`,
        );
      }
    }

    if (targetAccountId) {
      // B4: Irreversible commands cannot execute non-interactively using stored credentials.
      if (opts.irreversible && opts.nonInteractive) {
        throw new UsageError(
          `refusing non-interactive ${opts.command} with stored credentials (irreversible operation). Pass CLOUDFLARE_API_TOKEN in the environment, or run interactively in a terminal.`,
        );
      }

      let slowNotified = false;
      let loaded: Awaited<ReturnType<StoredAuthManager["loadToken"]>> = null;
      try {
        loaded = await manager.loadToken(targetAccountId, {
          onSlow: () => {
            if (!slowNotified) {
              slowNotified = true;
              io.stderr(`Waiting for ${manager.keychain.name} approval...\n`);
            }
          },
        });
      } catch (err) {
        if (err instanceof KeychainError && err.kind === "locked_or_denied") {
          throw new UsageError(
            `${manager.keychain.name} is locked or access was denied (${err.message}). Unlock your keychain or pass CLOUDFLARE_API_TOKEN in the environment.`,
          );
        }
        throw err;
      }

      if (loaded) {
        // B1: Register immediately BEFORE any network call or error path!
        io.redactor?.add("account", targetAccountId);
        io.redactor?.add("deploy", loaded.token);

        const acctMeta = storedAccounts[targetAccountId];
        const recovered = await verifyAndRecoverStoredToken({
          io,
          ...(opts.ui ? { ui: opts.ui } : {}),
          manager,
          accountId: targetAccountId,
          ...(acctMeta?.name ? { accountName: acctMeta.name } : {}),
          storedToken: loaded.token,
          backend: loaded.backend,
          ...(acctMeta?.singleTokenInstances
            ? { singleTokenInstances: acctMeta.singleTokenInstances }
            : {}),
          nonInteractive: opts.nonInteractive,
          retry,
        });

        const tokens = tokensFromDeploy(io.env, recovered.token, {
          ...(opts.singleToken !== undefined ? { singleToken: opts.singleToken } : {}),
          ...(opts.needData !== undefined ? { needData: opts.needData } : {}),
        });
        registerSecrets(io, undefined, tokens, targetAccountId);

        const acctLabel = acctMeta?.name
          ? `${acctMeta.name} (${formatShortAccountId(targetAccountId)})`
          : formatShortAccountId(targetAccountId);
        const insecureTag = loaded.backend === "insecure-file" ? " [insecure plaintext]" : "";
        io.stderr(`Auth: ${loaded.backendLabel} · ${acctLabel}${insecureTag}\n`);

        const resolvedScope = recovered.tokenScope ?? acctMeta?.tokenScope;
        return {
          tokens,
          accountId: targetAccountId,
          ...(acctMeta?.name ? { accountName: acctMeta.name } : {}),
          ...(resolvedScope ? { tokenScope: resolvedScope } : {}),
          authSource: loaded.backend,
          authSourceLabel: loaded.backendLabel,
          ...(acctMeta?.defaultInstance ? { defaultInstance: acctMeta.defaultInstance } : {}),
          otherStoredAccountCount: storedAccountIds.filter((id) => id !== targetAccountId).length,
        };
      }
    }
  }

  // 3. Interactive TTY prompt (reuses browser-guided flow).
  if (!opts.nonInteractive && opts.ui) {
    const d = deps(io);
    const redactor = io.redactor ?? new Redactor();
    const phase1a = await resolveDeployTokenAndAccount({
      env: io.env,
      ...(opts.accountIdFlag !== undefined ? { accountIdFlag: opts.accountIdFlag } : {}),
      io,
      ui: opts.ui,
      redactor,
      openBrowser: d.openBrowser,
      fetch: io.fetch,
      retry,
      purpose: purpose === "import" ? "import" : "init",
    });

    const tokens = tokensFromDeploy(io.env, phase1a.deploy, {
      ...(opts.singleToken !== undefined ? { singleToken: opts.singleToken } : {}),
      ...(opts.needData !== undefined ? { needData: opts.needData } : {}),
    });
    registerSecrets(io, redactor, tokens, phase1a.accountId);

    // B2: Only offer to save under cf-deploy:<accountId> when full deploy checks passed!
    if (purpose === "deploy" && phase1a.pastedDeploy) {
      await offerSaveDeployTokenToKeychain({
        io,
        ui: opts.ui,
        manager,
        accountId: phase1a.accountId,
        ...(phase1a.accountName ? { accountName: phase1a.accountName } : {}),
        token: phase1a.deploy,
        tokenScope: phase1a.deployScope,
        ...(opts.singleToken ? { singleToken: true } : {}),
      });
    }

    const acctMeta = storedAccounts[phase1a.accountId];
    return {
      tokens,
      accountId: phase1a.accountId,
      ...(phase1a.accountName ? { accountName: phase1a.accountName } : {}),
      tokenScope: phase1a.deployScope,
      authSource: "prompt",
      authSourceLabel: "interactive prompt",
      ...(acctMeta?.defaultInstance ? { defaultInstance: acctMeta.defaultInstance } : {}),
      otherStoredAccountCount: storedAccountIds.filter((id) => id !== phase1a.accountId).length,
    };
  }

  // 4. Non-interactive without usable token -> fail fast.
  const skipNote = skippedStoredReason ? ` (${skippedStoredReason})` : "";
  throw new UsageError(
    `missing deploy token${skipNote}: set ${TOKEN_ENV.join(" or ")} in the environment, or run \`hapsu auth login\` locally.`,
  );
}

/** Records non-secret `defaultInstance` (and `--single-token` marker) in `config.json` after init. */
export function recordInstanceInLocalConfig(
  io: Io,
  params: {
    readonly accountId: string;
    readonly accountName?: string;
    readonly tokenScope?: TokenScope;
    readonly instanceName: string;
    readonly singleToken?: boolean;
    readonly dryRun?: boolean;
  },
): void {
  if (params.dryRun || shouldSkipConfigWrite(io.env)) return;
  try {
    const manager = createStoredAuthManager(io);
    const res = manager.updateConfig((cfg, now) =>
      upsertAccountInConfig(cfg, params.accountId, {
        ...(params.accountName ? { name: params.accountName } : {}),
        ...(params.tokenScope ? { tokenScope: params.tokenScope } : {}),
        defaultInstance: params.instanceName,
        ...(params.singleToken ? { addSingleTokenInstance: params.instanceName } : {}),
        setAsDefaultAccount: true,
        now,
      }),
    );
    if (!res.written && res.skippedReason) {
      io.stderr(`warning: ${res.skippedReason}\n`);
    }
  } catch {
    // Non-secret config persistence must never fail a completed deployment.
  }
}

/** Fetches account display name best-effort for `auth login` / `auth status`. */
export async function lookupAccountName(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch,
  retry: RetryDeps,
): Promise<string | undefined> {
  const accounts = await listAccounts(token, fetchImpl, retry).catch(() => []);
  return accounts.find((a) => a.id === accountId)?.name;
}
