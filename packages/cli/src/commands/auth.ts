/**
 * `hapsu auth`: manage local Cloudflare deploy-token authentication (`login`, `status`, `logout`).
 *
 * Explicit non-goal: there is NO `hapsu auth token` subcommand or any flag that prints a stored
 * secret. Credentials are stored in the OS keychain by default (`@napi-rs/keyring@2.1.2`), or in
 * `$XDG_STATE_HOME/hapsu/credentials.json` (`0600`) ONLY when POSIX users explicitly pass
 * `--insecure-storage`.
 */

import { parseArgs } from "node:util";
import {
  createStoredAuthManager,
  formatInsecureStorageWarning,
  formatLogoutFailures,
  formatShortAccountId,
  isStoredAuthBlockedByCi,
  isStoredAuthDisabled,
  lookupAccountName,
  NO_STORED_AUTH_ENV,
  USE_STORED_AUTH_ENV,
} from "../cf/auth-resolver.ts";
import type { TokenScope } from "../cf/blockers.ts";
import { emptyConfig } from "../cf/config-store.ts";
import {
  checkDeployTokenDetailed,
  deps,
  envValue,
  explicitAccountId,
  listAccounts,
  resolveAccount,
  verifyTokenDetailed,
} from "../cf/context.ts";
import { KeychainError } from "../cf/credentials.ts";
import { isNonInteractiveInit } from "../cf/init-args.ts";
import {
  deployTokenTemplateUrl,
  formatAccountOption,
  offerBrowserOpen,
  pasteAndVerify,
  validateTokenInput,
} from "../cf/tokens-guide.ts";
import { CancelledError, withSpinner } from "../cf/ui.ts";
import { TOKEN_ENV } from "../config.ts";
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, type Io, Redactor, UsageError } from "../io.ts";
import type { RetryDeps } from "../net.ts";

const CLOUDFLARE_REVOKE_URL = "https://dash.cloudflare.com/?to=/:account/api-tokens";

export const AUTH_HELP = `Usage:
  hapsu auth login [--account-id <id>] [--with-token] [--insecure-storage]
  hapsu auth status [--json]
  hapsu auth logout [--account-id <id> | --all] [--yes]

Manage the local Cloudflare Deploy token used by hapsu CLI commands.

By default, \`hapsu auth login\` verifies the full Deploy token permissions and stores it in your
OS keychain (macOS Keychain, Windows Credential Manager, or Linux Secret Service). Non-secret
account metadata is stored separately in ~/.config/hapsu/config.json.

Environment variables (CLOUDFLARE_API_TOKEN / CF_API_TOKEN) ALWAYS take precedence over stored
credentials. Irreversible commands (\`hapsu teardown\` without --dry-run) never execute
non-interactively from stored credentials.

Subcommands:
  login    Verify and save a Cloudflare Deploy token to your OS keychain.
  status   Show active authentication source, account, token validity, and storage health.
           Exits 0 when an active token is available, 1 when missing or invalid.
  logout   Remove stored deploy token(s) from your OS keychain and plaintext store.
           Does NOT revoke the token at Cloudflare.

Options:
  --account-id <id>      Target Cloudflare account ID.
  --with-token           Read the Cloudflare Deploy token from stdin (for scripts/pipes).
  --insecure-storage     (POSIX only) Store token in plaintext at
                         $XDG_STATE_HOME/hapsu/credentials.json (mode 0600) instead of OS keychain.
  --all                  (logout) Remove all stored accounts and sweep orphaned keychain entries.
  -y, --yes              (logout) Do not prompt for confirmation.
  --json                 (status) Print machine-readable JSON on stdout (no raw tokens or full IDs).
  -h, --help             Show this help.

Environment controls:
  HAPSU_NO_STORED_AUTH=1   Disable reading and writing stored credentials completely.
  HAPSU_USE_STORED_AUTH=1  Allow reading stored credentials when CI=true.
  HAPSU_CONFIG_DIR         Override both config and state directory paths.
`;

const OPTIONS = {
  "account-id": { type: "string" },
  "with-token": { type: "boolean" },
  "insecure-storage": { type: "boolean" },
  all: { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

type AuthSubcommand = "login" | "status" | "logout";

const ALLOWED: Readonly<Record<AuthSubcommand, readonly string[]>> = {
  login: ["account-id", "with-token", "insecure-storage"],
  status: ["account-id", "json"],
  logout: ["account-id", "all", "yes"],
};

export async function authCommand(args: readonly string[], rawIo: Io): Promise<number> {
  let parsed: ReturnType<
    typeof parseArgs<{ args: string[]; options: typeof OPTIONS; allowPositionals: true }>
  >;
  try {
    parsed = parseArgs({ args: [...args], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  const { values: flags, positionals } = parsed;
  if (flags.help || positionals.length === 0 || positionals[0] === "help") {
    rawIo.stdout(AUTH_HELP);
    return flags.help || positionals[0] === "help" ? EXIT_OK : EXIT_USAGE;
  }
  const sub = positionals[0];
  if (sub !== "login" && sub !== "status" && sub !== "logout") {
    throw new UsageError(`unknown auth subcommand "${sub}" (use login, status, or logout)`);
  }
  if (positionals.length > 1) {
    throw new UsageError(`unexpected argument "${positionals[1]}"`);
  }
  const allowed = ALLOWED[sub];
  for (const key of Object.keys(flags)) {
    if (!allowed.includes(key))
      throw new UsageError(`--${key} does not apply to hapsu auth ${sub}`);
  }

  if (sub === "login") return await runAuthLogin(flags, rawIo);
  if (sub === "status") return await runAuthStatus(flags, rawIo);
  return await runAuthLogout(flags, rawIo);
}

async function runAuthLogin(
  flags: {
    readonly "account-id"?: string;
    readonly "with-token"?: boolean;
    readonly "insecure-storage"?: boolean;
  },
  rawIo: Io,
): Promise<number> {
  if (isStoredAuthDisabled(rawIo.env)) {
    throw new UsageError(
      `cannot run \`hapsu auth login\` while ${NO_STORED_AUTH_ENV}=1 is set. Unset ${NO_STORED_AUTH_ENV} first.`,
    );
  }

  const d = deps(rawIo);
  const redactor = rawIo.redactor ?? new Redactor();
  const io = rawIo.redactor ? rawIo : redactor.wrap(rawIo);
  const retry: RetryDeps = { sleep: io.sleep, now: () => io.now().getTime() };
  const manager = createStoredAuthManager(io);
  const insecure = flags["insecure-storage"] === true;
  const withToken = flags["with-token"] === true;

  // Validate storage target BEFORE prompting or calling Cloudflare API.
  const loadedCfg = manager.loadConfig();
  if (loadedCfg.readOnly) {
    throw new UsageError(
      loadedCfg.warning ?? "local config.json uses a newer schema version; upgrade hapsu first.",
    );
  }
  if (insecure) {
    manager.insecureStore(loadedCfg).assertAllowedForWrite();
  } else {
    const probe = await manager.keychain.probe();
    if (!probe.ok) {
      const platform = d.platform ?? process.platform;
      const posixFallback =
        platform === "win32"
          ? ""
          : "\nOr, on headless POSIX hosts, pass `--insecure-storage` to write a 0600 plaintext file under $XDG_STATE_HOME/hapsu/credentials.json.";
      throw new UsageError(
        `${manager.keychain.name} is ${probe.kind === "locked_or_denied" ? "locked or access was denied" : "unavailable"} (${probe.detail}).\n` +
          `Set CLOUDFLARE_API_TOKEN in your environment instead.${posixFallback}`,
      );
    }
  }

  const envDeploy = envValue(io.env, TOKEN_ENV);
  const nonInteractive = withToken || isNonInteractiveInit(io, {});
  const ui = !nonInteractive ? d.ui(io, { scrub: (t) => redactor.scrub(t) }) : undefined;

  if (envDeploy) {
    const msg =
      "Note: CLOUDFLARE_API_TOKEN / CF_API_TOKEN is currently set in your shell environment and will continue overriding stored credentials until unset.";
    if (ui) ui.warn(msg);
    else io.stderr(`warning: ${msg}\n`);
  }

  if (insecure) {
    const warnText = formatInsecureStorageWarning(loadedCfg.paths.credentialsFile);
    if (ui) ui.note(warnText, "Insecure plaintext storage");
    else io.stderr(`WARNING: ${warnText}\n\n`);
  }

  let token: string;
  let accountId: string;
  let accountName: string | undefined;
  let tokenScope: TokenScope = "account";

  if (withToken) {
    if (io.interactive) {
      throw new UsageError(
        "`--with-token` reads the token from piped stdin (running it on a TTY would echo your token). Pipe the token on stdin or omit `--with-token` for hidden prompt input.",
      );
    }
    const raw = (await io.readStdin()).trim();
    const validationErr = validateTokenInput(raw, { kind: "deploy" });
    if (validationErr) throw new UsageError(validationErr);
    token = raw;
    redactor.add("deploy", token);

    accountId = await resolveAccount(flags["account-id"], io.env, token, io.fetch, retry);
    redactor.add("account", accountId);

    const detailed = await checkDeployTokenDetailed(token, accountId, io.fetch, retry);
    const nonAccountFails = detailed.checks.filter(
      (c) => !c.ok && c.blocker !== "r2_not_enabled" && c.blocker !== "email_unverified",
    );
    if (detailed.status !== "active" || nonAccountFails.length > 0) {
      const reasons = nonAccountFails.map((c) => `${c.name} (${c.fix})`).join("; ");
      throw new UsageError(
        detailed.status === "unreachable"
          ? "could not reach api.cloudflare.com to verify deploy token."
          : `deploy token verification failed (status: ${detailed.status})${reasons ? `: ${reasons}` : ""}. Only a full Deploy token can be stored.`,
      );
    }
    tokenScope = detailed.scope ?? "account";
    accountName = await lookupAccountName(token, accountId, io.fetch, retry);
  } else {
    if (!ui) {
      throw new UsageError(
        "`hapsu auth login` requires an interactive terminal, or pass `--with-token` to read the token from stdin.",
      );
    }
    try {
      ui.intro("hapsu auth login");
      const isSsh = Boolean(io.env.SSH_CONNECTION || io.env.SSH_TTY);
      await offerBrowserOpen(
        ui,
        d.openBrowser,
        deployTokenTemplateUrl(),
        "Create Cloudflare deploy token (CLOUDFLARE_API_TOKEN)",
        "Open the link below to create an Account API Token with the required permissions pre-selected\n" +
          "(or paste an existing Hapsu deploy token below).\n" +
          "Tip: Set a Token TTL in Cloudflare so the token expires automatically on your schedule.",
        { isSsh, reminder: null },
      );

      const verified = await pasteAndVerify<{
        readonly accountId: string;
        readonly accountName?: string;
        readonly scope: TokenScope;
      }>({
        ui,
        io,
        redactor,
        secretLabel: "deploy",
        tokenKind: "deploy",
        promptMessage: "Paste your Cloudflare deploy token (hidden)",
        retryMessage: "Try pasting a different deploy token?",
        failTitle: "Deploy token check failed",
        verify: async (candidate) => {
          const explicitAcct = explicitAccountId(flags["account-id"], io.env);
          let resolvedName: string | undefined;
          const resolvedAccount = await resolveAccount(
            flags["account-id"],
            io.env,
            candidate,
            io.fetch,
            {
              ...retry,
              pick: async (accounts) => {
                const picked = await ui.select({
                  message: "Select Cloudflare account",
                  options: accounts.map(formatAccountOption),
                });
                resolvedName = accounts.find((a) => a.id === picked)?.name;
                return picked;
              },
            },
          );
          redactor.add("account", resolvedAccount);
          if (!resolvedName && !explicitAcct) {
            const visible = await listAccounts(candidate, io.fetch, retry).catch(() => []);
            resolvedName = visible.find((a) => a.id === resolvedAccount)?.name;
          }
          const detailed = await withSpinner(
            ui,
            "Verifying deploy token permissions...",
            () => checkDeployTokenDetailed(candidate, resolvedAccount, io.fetch, retry),
            {
              onSuccess: (r) => {
                const fails = r.checks.filter(
                  (c) =>
                    !c.ok && c.blocker !== "r2_not_enabled" && c.blocker !== "email_unverified",
                );
                return r.status === "active" && fails.length === 0
                  ? "Deploy token verified"
                  : "Deploy token is invalid or missing required permissions";
              },
              onError: () => "Deploy token verification failed",
            },
          );
          const nonAccountFails = detailed.checks.filter(
            (c) => !c.ok && c.blocker !== "r2_not_enabled" && c.blocker !== "email_unverified",
          );
          if (detailed.status === "active" && nonAccountFails.length === 0) {
            return {
              ok: true,
              value: {
                accountId: resolvedAccount,
                ...(resolvedName ? { accountName: resolvedName } : {}),
                scope: detailed.scope ?? "account",
              },
            };
          }
          return { ok: false, checks: detailed.checks };
        },
      });

      token = verified.token;
      accountId = verified.value.accountId;
      accountName = verified.value.accountName;
      tokenScope = verified.value.scope;
    } catch (err) {
      if (err instanceof CancelledError) {
        ui.cancel("Login cancelled.");
        return EXIT_FAILED;
      }
      throw err;
    }
  }

  const acctDisplay = accountName
    ? `${accountName} (${formatShortAccountId(accountId)})`
    : formatShortAccountId(accountId);

  if (insecure) {
    const { configResult, credentialsFile } = manager.saveToInsecureFile(accountId, token, {
      ...(accountName ? { accountName } : {}),
      tokenScope,
      setAsDefaultAccount: true,
    });
    if (configResult.corruptBackupPath) {
      io.stderr(`warning: backed up corrupt config.json to ${configResult.corruptBackupPath}\n`);
    }
    const doneMsg = `Saved deploy token for ${acctDisplay} to plaintext file ${credentialsFile} (mode 0600).`;
    if (ui) ui.outro(doneMsg);
    else io.stdout(`${doneMsg}\n`);
  } else {
    let slowNotified = false;
    const { configResult, removedPlaintext } = await manager.saveToKeychain(
      accountId,
      token,
      {
        ...(accountName ? { accountName } : {}),
        tokenScope,
        setAsDefaultAccount: true,
      },
      {
        onSlow: () => {
          if (!slowNotified) {
            slowNotified = true;
            io.stderr(`Waiting for ${manager.keychain.name} approval...\n`);
          }
        },
      },
    );
    if (configResult.corruptBackupPath) {
      io.stderr(`warning: backed up corrupt config.json to ${configResult.corruptBackupPath}\n`);
    }
    const migrated = removedPlaintext ? " (removed previous plaintext copy)" : "";
    const doneMsg = `Saved deploy token for ${acctDisplay} to ${manager.keychain.name}${migrated}.`;
    if (ui) ui.outro(doneMsg);
    else io.stdout(`${doneMsg}\n`);
  }

  return EXIT_OK;
}

async function runAuthStatus(
  flags: { readonly "account-id"?: string; readonly json?: boolean },
  rawIo: Io,
): Promise<number> {
  const redactor = rawIo.redactor ?? new Redactor();
  const io = rawIo.redactor ? rawIo : redactor.wrap(rawIo);
  const retry: RetryDeps = { sleep: io.sleep, now: () => io.now().getTime() };
  const manager = createStoredAuthManager(io);
  const storedDisabled = isStoredAuthDisabled(io.env);
  const loadedCfg = storedDisabled ? undefined : manager.loadConfig();
  const activeConfig = loadedCfg?.config ?? emptyConfig();
  const storedAccounts = activeConfig.accounts;
  const storedIds = Object.keys(storedAccounts);
  const envDeploy = envValue(io.env, TOKEN_ENV);
  const envVarName = io.env.CLOUDFLARE_API_TOKEN?.trim()
    ? "CLOUDFLARE_API_TOKEN"
    : io.env.CF_API_TOKEN?.trim()
      ? "CF_API_TOKEN"
      : undefined;

  let activeSource: "env" | "keychain" | "insecure-file" | "none" = "none";
  let storageLabel = "none";
  let insecure = false;
  let activeAccountId: string | undefined;
  let activeAccountName: string | undefined;
  let tokenStatus: string = "none";
  let tokenScope: TokenScope | undefined;
  let expiresOn: string | undefined;
  let defaultInstance: string | undefined;
  let skippedReason: string | undefined;
  let storageError: string | undefined;

  if (envDeploy) {
    redactor.add("deploy", envDeploy);
    activeSource = "env";
    storageLabel = `environment (${envVarName ?? "CLOUDFLARE_API_TOKEN"})`;
    try {
      activeAccountId = await resolveAccount(
        flags["account-id"],
        io.env,
        envDeploy,
        io.fetch,
        retry,
      );
      redactor.add("account", activeAccountId);
      const acctMeta = storedAccounts[activeAccountId];
      activeAccountName =
        acctMeta?.name ?? (await lookupAccountName(envDeploy, activeAccountId, io.fetch, retry));
      defaultInstance = acctMeta?.defaultInstance;
      const v = await verifyTokenDetailed(envDeploy, activeAccountId, io.fetch, retry);
      tokenStatus = v.status;
      tokenScope = v.scope;
      expiresOn = v.expiresOn;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      tokenStatus = /HTTP 401|HTTP 403|rejected this token/i.test(msg) ? "invalid" : "unknown";
      storageError = msg;
    }
  } else if (storedDisabled) {
    skippedReason = `${NO_STORED_AUTH_ENV}=1 disables stored credentials`;
  } else if (isStoredAuthBlockedByCi(io.env)) {
    skippedReason = `CI=true skips stored credentials unless ${USE_STORED_AUTH_ENV}=1 is set`;
  } else {
    const targetAccountId =
      explicitAccountId(flags["account-id"], io.env) ??
      activeConfig.defaultAccountId ??
      (storedIds.length === 1 ? storedIds[0] : undefined);
    if (targetAccountId) {
      activeAccountId = targetAccountId;
      redactor.add("account", targetAccountId);
      const acctMeta = storedAccounts[targetAccountId];
      activeAccountName = acctMeta?.name;
      defaultInstance = acctMeta?.defaultInstance;
      try {
        const loaded = await manager.loadToken(targetAccountId);
        if (loaded) {
          redactor.add("deploy", loaded.token);
          activeSource = loaded.backend;
          storageLabel = loaded.backendLabel;
          insecure = loaded.backend === "insecure-file";
          const v = await verifyTokenDetailed(loaded.token, targetAccountId, io.fetch, retry);
          tokenStatus = v.status;
          tokenScope = v.scope ?? acctMeta?.tokenScope;
          expiresOn = v.expiresOn;
        }
      } catch (err) {
        storageError = err instanceof Error ? err.message : String(err);
        if (err instanceof KeychainError) {
          storageLabel = `${manager.keychain.name} (${err.kind})`;
        }
      }
    }
  }

  // Probe keychain health only if not already verified via keychain read and not disabled by CI/env.
  let keychainHealth: {
    readonly available: boolean;
    readonly name: string;
    readonly detail?: string;
  };
  if (activeSource === "keychain") {
    keychainHealth = { available: true, name: manager.keychain.name };
  } else if (isStoredAuthDisabled(io.env) || isStoredAuthBlockedByCi(io.env) || envDeploy) {
    keychainHealth = { available: false, name: manager.keychain.name, detail: "not probed" };
  } else {
    const probe = await manager.keychain.probe();
    keychainHealth = probe.ok
      ? { available: true, name: manager.keychain.name }
      : { available: false, name: manager.keychain.name, detail: probe.detail };
  }

  const ok = activeSource !== "none" && tokenStatus === "active";
  const payload = {
    ok,
    active_source: activeSource,
    storage: storageLabel,
    insecure_storage: insecure,
    env_overrides_stored: activeSource === "env" && storedIds.length > 0,
    ...(activeAccountId ? { account_id_short: formatShortAccountId(activeAccountId) } : {}),
    ...(activeAccountName ? { account_name: activeAccountName } : {}),
    token_status: tokenStatus,
    ...(tokenScope ? { token_scope: tokenScope } : {}),
    ...(expiresOn ? { expires_on: expiresOn } : {}),
    ...(defaultInstance ? { default_instance: defaultInstance } : {}),
    ...(skippedReason ? { skipped_reason: skippedReason } : {}),
    ...(storageError ? { storage_error: storageError } : {}),
    ...(loadedCfg?.warning ? { config_warning: loadedCfg.warning } : {}),
    keychain: keychainHealth,
    stored_accounts: storedIds.map((id) => ({
      account_id_short: formatShortAccountId(id),
      ...(storedAccounts[id]?.name ? { name: storedAccounts[id]?.name } : {}),
      backend: storedAccounts[id]?.credentialBackend ?? "none",
      default: id === activeConfig.defaultAccountId,
      ...(storedAccounts[id]?.defaultInstance
        ? { default_instance: storedAccounts[id]?.defaultInstance }
        : {}),
    })),
  };

  if (flags.json) {
    io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
    return ok ? EXIT_OK : EXIT_FAILED;
  }

  const lines: string[] = ["Cloudflare Auth"];
  const overrideTag = payload.env_overrides_stored ? " [overrides saved token]" : "";
  const insecureTag = insecure ? "  ⚠ insecure plaintext" : "";
  lines.push(`  Active source   ${storageLabel}${overrideTag}${insecureTag}`);
  if (activeAccountId) {
    const acctText = activeAccountName
      ? `${activeAccountName} (${formatShortAccountId(activeAccountId)})`
      : formatShortAccountId(activeAccountId);
    lines.push(`  Account         ${acctText}`);
  }
  const scopeTag = tokenScope ? ` (${tokenScope}-owned)` : "";
  lines.push(`  Token status    ${tokenStatus}${scopeTag}`);
  if (expiresOn) {
    lines.push(`  Expires on      ${expiresOn}`);
  }
  if (defaultInstance) {
    lines.push(`  Default inst.   ${defaultInstance}`);
  }
  if (skippedReason) {
    lines.push(`  Note            ${skippedReason}`);
  }
  if (storageError) {
    lines.push(`  Error           ${storageError}`);
  }
  if (loadedCfg?.warning) {
    lines.push(`  Config warning  ${loadedCfg.warning}`);
  }
  if (
    !keychainHealth.available &&
    keychainHealth.detail &&
    keychainHealth.detail !== "not probed"
  ) {
    lines.push(`  Keychain        ${keychainHealth.name} unavailable (${keychainHealth.detail})`);
  }
  if (insecure) {
    lines.push(
      "\nTip: Run `hapsu auth logout` to remove plaintext credentials, or `hapsu auth login` on a machine with OS keychain support to migrate automatically.",
    );
  } else if (activeSource === "none") {
    lines.push(
      "\nNot logged in. Run `hapsu auth login` (or `hapsu init`) or set CLOUDFLARE_API_TOKEN.",
    );
  }
  io.stdout(`${lines.join("\n")}\n`);
  return ok ? EXIT_OK : EXIT_FAILED;
}

async function runAuthLogout(
  flags: { readonly "account-id"?: string; readonly all?: boolean; readonly yes?: boolean },
  rawIo: Io,
): Promise<number> {
  if (isStoredAuthDisabled(rawIo.env)) {
    throw new UsageError(
      `cannot run \`hapsu auth logout\` while ${NO_STORED_AUTH_ENV}=1 is set. Unset ${NO_STORED_AUTH_ENV} first.`,
    );
  }
  const redactor = rawIo.redactor ?? new Redactor();
  const io = rawIo.redactor ? rawIo : redactor.wrap(rawIo);
  const manager = createStoredAuthManager(io);
  const loadedCfg = manager.loadConfig();
  const storedAccounts = loadedCfg.config.accounts;
  const storedIds = Object.keys(storedAccounts);
  const nonInteractive = isNonInteractiveInit(io, { yes: flags.yes === true });

  let target: string | "all";
  let sweepingOrphansWithoutConfig = false;
  if (flags.all) {
    target = "all";
  } else {
    const explicitAcct = explicitAccountId(flags["account-id"], io.env);
    if (explicitAcct) {
      target = explicitAcct;
    } else if (
      loadedCfg.config.defaultAccountId &&
      storedAccounts[loadedCfg.config.defaultAccountId]
    ) {
      target = loadedCfg.config.defaultAccountId;
    } else if (storedIds.length === 1 && storedIds[0]) {
      target = storedIds[0];
    } else if (storedIds.length > 1) {
      if (nonInteractive) {
        throw new UsageError(
          "multiple stored accounts exist; pass --account-id <id> or --all to logout.",
        );
      }
      const d = deps(io);
      const ui = d.ui(io, { scrub: (t) => redactor.scrub(t) });
      try {
        target = await ui.select<string | "all">({
          message: "Select stored account to log out",
          options: [
            ...storedIds.map((id) => ({
              value: id,
              label: storedAccounts[id]?.name ?? formatShortAccountId(id),
              ...(storedAccounts[id]?.name ? { hint: formatShortAccountId(id) } : {}),
            })),
            { value: "all", label: "All stored accounts" },
          ],
        });
      } catch (err) {
        if (err instanceof CancelledError) {
          io.stderr("Logout cancelled.\n");
          return EXIT_FAILED;
        }
        throw err;
      }
    } else {
      // No accounts in config.json: check whether orphaned credentials exist before sweeping.
      let orphanedKeychain: readonly string[];
      try {
        orphanedKeychain = await manager.keychain.listAccounts();
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        io.stderr(
          `error: ${formatLogoutFailures([{ location: manager.keychain.name, detail }])}\n`,
        );
        return EXIT_FAILED;
      }
      const hasPlaintext = manager.insecureStore(loadedCfg).exists();
      if (orphanedKeychain.length === 0 && !hasPlaintext) {
        io.stdout("No stored deploy credentials found.\n");
        return EXIT_OK;
      }
      if (nonInteractive && !flags.yes) {
        throw new UsageError(
          "found orphaned stored credentials without a local config entry; pass `hapsu auth logout --all --yes` to remove all stored entries.",
        );
      }
      target = "all";
      sweepingOrphansWithoutConfig = true;
    }
  }

  if (target === "all" && !flags.yes && !nonInteractive) {
    const d = deps(io);
    const ui = d.ui(io, { scrub: (t) => redactor.scrub(t) });
    try {
      const ok = await ui.confirm({
        message: sweepingOrphansWithoutConfig
          ? "Remove all orphaned Hapsu deploy credentials from this machine?"
          : "Remove all stored Hapsu deploy credentials from this machine?",
        initialValue: false,
      });
      if (!ok) {
        io.stderr("Logout cancelled.\n");
        return EXIT_FAILED;
      }
    } catch (err) {
      if (err instanceof CancelledError) {
        io.stderr("Logout cancelled.\n");
        return EXIT_FAILED;
      }
      throw err;
    }
  }

  const res = await manager.logout(target);
  if (res.configResult.skippedReason) {
    io.stderr(`warning: ${res.configResult.skippedReason}\n`);
  }
  const removedAny = res.removedKeychain.length > 0 || res.removedPlaintext;
  if (removedAny) {
    const parts: string[] = [];
    if (res.removedKeychain.length > 0) {
      parts.push(
        `${res.removedKeychain.length} ${manager.keychain.name} entr${res.removedKeychain.length === 1 ? "y" : "ies"}`,
      );
    }
    if (res.removedPlaintext) parts.push("plaintext credentials file");
    io.stdout(
      `Removed stored deploy credentials (${parts.join(", ")}).\n` +
        `Note: This does not revoke the API token at Cloudflare. To revoke it, open:\n` +
        `  ${CLOUDFLARE_REVOKE_URL}\n`,
    );
  } else if (res.failures.length === 0) {
    io.stdout("No stored deploy credentials found.\n");
  }
  if (res.failures.length > 0) {
    io.stderr(`error: ${formatLogoutFailures(res.failures)}\n`);
    return EXIT_FAILED;
  }
  return EXIT_OK;
}
