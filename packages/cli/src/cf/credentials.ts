/**
 * Stored deploy-token backends: OS Keychain (`@napi-rs/keyring@2.1.2`, via `optionalDependencies`
 * and lazy loading) + explicit POSIX-only plaintext fallback (`$XDG_STATE_HOME/hapsu/credentials.json`).
 *
 * Security & reliability invariants:
 * - Linux pins `{ linux: { store: "secret-service" } }` so `@napi-rs/keyring` NEVER silently falls
 *   back to ephemeral in-memory kernel `keyutils` (which vanishes on reboot).
 * - Uses `AsyncEntry` with a bounded timeout (`KEYCHAIN_TIMEOUT_MS`) so an unseen macOS Keychain
 *   ACL dialog or locked Linux Secret Service prompt cannot freeze the CLI indefinitely.
 * - Plaintext `credentials.json` is POSIX-only (rejected on Windows), refused inside git work trees,
 *   written with `O_CREAT | O_EXCL` mode `0o600`, and read with TOCTOU-safe `O_NOFOLLOW` + `fstat`.
 * - Saving a token to OS Keychain automatically removes any stale plaintext copy for that account
 *   and unlinks `credentials.json` when empty.
 */

import {
  closeSync,
  existsSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  unlinkSync,
} from "node:fs";
import { createRequire } from "node:module";
import { z } from "zod";
import { UsageError } from "../io.ts";
import type { TokenScope } from "./blockers.ts";
import {
  type ConfigPaths,
  checkSecureDirPermissions,
  clearAccountAuthInConfig,
  type HapsuConfig,
  isInsideGitWorkTree,
  type LoadedConfig,
  loadConfig,
  readPrivateFileStrict,
  type SaveConfigResult,
  saveConfig,
  upsertAccountInConfig,
  writeFileAtomic0600,
} from "./config-store.ts";

export const KEYCHAIN_SERVICE = "hapsu";
export const KEYCHAIN_ACCOUNT_PREFIX = "cf-deploy:";
export const KEYCHAIN_TIMEOUT_MS = 30_000;
export const KEYCHAIN_SLOW_HINT_MS = 1_500;

export type KeychainFailureKind = "unavailable" | "locked_or_denied";

export type KeychainProbeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly kind: KeychainFailureKind; readonly detail: string };

export interface KeychainBackend {
  readonly name: string;
  probe(): Promise<KeychainProbeResult>;
  get(accountId: string, options?: { readonly onSlow?: () => void }): Promise<string | null>;
  set(accountId: string, token: string, options?: { readonly onSlow?: () => void }): Promise<void>;
  delete(accountId: string, options?: { readonly onSlow?: () => void }): Promise<boolean>;
  /**
   * Lists Cloudflare account IDs currently stored under `KEYCHAIN_SERVICE` (for `logout --all`).
   * Empty when there is no usable keychain; throws when it is locked or access is denied.
   */
  listAccounts(options?: { readonly onSlow?: () => void }): Promise<readonly string[]>;
}

interface KeyringModule {
  readonly AsyncEntry: new (
    service: string,
    username: string,
    options?: { readonly linux?: { readonly store?: "secret-service" | "keyutils" } },
  ) => {
    getPassword(signal?: AbortSignal | null): Promise<string | null>;
    setPassword(password: string, signal?: AbortSignal | null): Promise<void>;
    deleteCredential(signal?: AbortSignal | null): Promise<boolean>;
  };
  readonly findCredentialsAsync: (
    service: string,
    target?: string | null,
    signal?: AbortSignal | null,
  ) => Promise<Array<{ account: string; password: string }>>;
}

function platformKeychainName(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "macOS Keychain";
  if (platform === "win32") return "Windows Credential Manager";
  if (platform === "linux") return "Linux Secret Service";
  return "OS Keychain";
}

function classifyKeychainError(err: unknown): {
  readonly kind: KeychainFailureKind;
  readonly detail: string;
} {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();
  if (
    lower.includes("aborted") ||
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("interaction not allowed") ||
    lower.includes("errsecinteractionnotallowed") ||
    lower.includes("-25308") ||
    lower.includes("user canceled") ||
    lower.includes("user cancelled") ||
    lower.includes("-128") ||
    lower.includes("denied") ||
    lower.includes("locked") ||
    lower.includes("prompt dismissed")
  ) {
    return { kind: "locked_or_denied", detail: raw };
  }
  return { kind: "unavailable", detail: raw };
}

export class KeychainError extends Error {
  override name = "KeychainError";
  readonly kind: KeychainFailureKind;

  constructor(kind: KeychainFailureKind, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.kind = kind;
  }
}

async function withTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  options: {
    readonly timeoutMs: number;
    readonly slowHintMs: number;
    readonly onSlow?: () => void;
  },
): Promise<T> {
  const controller = new AbortController();
  const slowTimer = options.onSlow
    ? setTimeout(() => {
        options.onSlow?.();
      }, options.slowHintMs)
    : undefined;
  let timedOut = false;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("OS keychain request timed out"));
      reject(
        new KeychainError(
          "locked_or_denied",
          `OS keychain did not respond within ${Math.round(options.timeoutMs / 1000)}s (keychain locked or approval prompt unanswered)`,
        ),
      );
    }, options.timeoutMs);
  });
  try {
    return await Promise.race([fn(controller.signal), timeoutPromise]);
  } catch (err) {
    if (err instanceof KeychainError) throw err;
    if (timedOut) {
      throw new KeychainError(
        "locked_or_denied",
        `OS keychain did not respond within ${Math.round(options.timeoutMs / 1000)}s (keychain locked or approval prompt unanswered)`,
        { cause: err },
      );
    }
    const { kind, detail } = classifyKeychainError(err);
    throw new KeychainError(kind, detail, { cause: err });
  } finally {
    if (slowTimer) clearTimeout(slowTimer);
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }
}

function loadKeyringModuleSync(): { readonly mod: KeyringModule } | { readonly error: string } {
  try {
    const req = createRequire(import.meta.url);
    const loaded = req("@napi-rs/keyring") as Partial<KeyringModule> & {
      default?: Partial<KeyringModule>;
    };
    const api = (loaded.AsyncEntry ? loaded : loaded.default) as Partial<KeyringModule> | undefined;
    if (!api?.AsyncEntry || !api?.findCredentialsAsync) {
      return { error: "@napi-rs/keyring loaded without expected AsyncEntry exports" };
    }
    return { mod: api as KeyringModule };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export interface OsKeychainOptions {
  readonly service?: string;
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly slowHintMs?: number;
  /** Test seam to inject a mock `@napi-rs/keyring` module loader. */
  readonly loadModule?: () => { readonly mod: KeyringModule } | { readonly error: string };
}

/**
 * Creates the default OS keychain backend powered by `@napi-rs/keyring@2.1.2`.
 * Lazy-loads the native binding on first use so `--help`, `--version`, and env-token CI runs
 * incur zero native module load cost.
 */
export function createOsKeychainBackend(options: OsKeychainOptions = {}): KeychainBackend {
  const service = options.service ?? KEYCHAIN_SERVICE;
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? KEYCHAIN_TIMEOUT_MS;
  const slowHintMs = options.slowHintMs ?? KEYCHAIN_SLOW_HINT_MS;
  const loader = options.loadModule ?? loadKeyringModuleSync;
  const name = platformKeychainName(platform);

  let cachedModule: { readonly mod: KeyringModule } | { readonly error: string } | undefined;
  const getModule = () => {
    if (!cachedModule) cachedModule = loader();
    return cachedModule;
  };

  const entryOpts =
    platform === "linux" ? ({ linux: { store: "secret-service" } } as const) : undefined;

  const makeEntry = (username: string) => {
    const loaded = getModule();
    if ("error" in loaded) {
      throw new KeychainError("unavailable", loaded.error);
    }
    try {
      return new loaded.mod.AsyncEntry(service, username, entryOpts);
    } catch (err) {
      const { kind, detail } = classifyKeychainError(err);
      throw new KeychainError(kind, detail, { cause: err });
    }
  };

  return {
    name,
    async probe(): Promise<KeychainProbeResult> {
      try {
        // Wrap construction (throws immediately on Linux when secret-service is absent) AND a
        // harmless lookup for a sentinel entry to detect locked/unresponsive keyrings.
        const entry = makeEntry("__hapsu_probe__");
        await withTimeout((signal) => entry.getPassword(signal), {
          timeoutMs,
          slowHintMs,
        });
        return { ok: true };
      } catch (err) {
        if (err instanceof KeychainError) {
          return { ok: false, kind: err.kind, detail: err.message };
        }
        const { kind, detail } = classifyKeychainError(err);
        return { ok: false, kind, detail };
      }
    },
    async get(accountId, opts) {
      const entry = makeEntry(`${KEYCHAIN_ACCOUNT_PREFIX}${accountId}`);
      return await withTimeout((signal) => entry.getPassword(signal), {
        timeoutMs,
        slowHintMs,
        ...(opts?.onSlow ? { onSlow: opts.onSlow } : {}),
      });
    },
    async set(accountId, token, opts) {
      const entry = makeEntry(`${KEYCHAIN_ACCOUNT_PREFIX}${accountId}`);
      await withTimeout((signal) => entry.setPassword(token, signal), {
        timeoutMs,
        slowHintMs,
        ...(opts?.onSlow ? { onSlow: opts.onSlow } : {}),
      });
    },
    async delete(accountId, opts) {
      const entry = makeEntry(`${KEYCHAIN_ACCOUNT_PREFIX}${accountId}`);
      return await withTimeout((signal) => entry.deleteCredential(signal), {
        timeoutMs,
        slowHintMs,
        ...(opts?.onSlow ? { onSlow: opts.onSlow } : {}),
      });
    },
    async listAccounts(opts) {
      const loaded = getModule();
      if ("error" in loaded) return [];
      try {
        const creds = await withTimeout(
          (signal) => loaded.mod.findCredentialsAsync(service, undefined, signal),
          {
            timeoutMs,
            slowHintMs,
            ...(opts?.onSlow ? { onSlow: opts.onSlow } : {}),
          },
        );
        return creds
          .map((c) => c.account)
          .filter((a) => a.startsWith(KEYCHAIN_ACCOUNT_PREFIX))
          .map((a) => a.slice(KEYCHAIN_ACCOUNT_PREFIX.length))
          .filter((id) => id.length > 0);
      } catch (err) {
        if (err instanceof KeychainError && err.kind === "locked_or_denied") throw err;
        return [];
      }
    },
  };
}

// --- Plaintext Fallback Store (`--insecure-storage`, POSIX only) ----------------------------

const CredentialsFileSchema = z.object({
  version: z.literal(1),
  tokens: z.record(
    z.string(),
    z.object({
      deploy: z.string().min(1),
      updatedAt: z.string(),
    }),
  ),
});

interface CredentialsFileData {
  readonly version: 1;
  readonly tokens: Record<string, { readonly deploy: string; readonly updatedAt: string }>;
}

export class InsecureFileStore {
  readonly filePath: string;
  readonly stateDir: string;
  private readonly platform: NodeJS.Platform;

  constructor(paths: ConfigPaths, platform: NodeJS.Platform = process.platform) {
    this.filePath = paths.credentialsFile;
    this.stateDir = paths.stateDir;
    this.platform = platform;
  }

  assertAllowedForWrite(): void {
    if (this.platform === "win32") {
      throw new UsageError(
        "--insecure-storage is not supported on Windows (Windows Credential Manager is built-in and POSIX 0600 file permissions do not apply). Omit --insecure-storage or pass CLOUDFLARE_API_TOKEN in the environment.",
      );
    }
    if (isInsideGitWorkTree(this.stateDir)) {
      throw new UsageError(
        `refusing --insecure-storage inside a git repository (${this.stateDir}). Unset HAPSU_CONFIG_DIR or point it outside any git working tree.`,
      );
    }
    const dirProblem = checkSecureDirPermissions(this.stateDir, this.platform);
    if (dirProblem) {
      throw new UsageError(`refusing --insecure-storage: ${dirProblem}`);
    }
  }

  private readAll(): CredentialsFileData {
    const res = readPrivateFileStrict(this.filePath, this.platform);
    if (!res.exists) return { version: 1, tokens: {} };
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.content);
    } catch {
      throw new Error(
        `${this.filePath} contains invalid JSON; run \`hapsu auth logout\` or fix the file.`,
      );
    }
    const valid = CredentialsFileSchema.safeParse(parsed);
    if (!valid.success) {
      throw new Error(
        `${this.filePath} does not match expected credentials schema; run \`hapsu auth logout\`.`,
      );
    }
    return { version: 1, tokens: { ...valid.data.tokens } };
  }

  exists(): boolean {
    return existsSync(this.filePath);
  }

  get(accountId: string): string | null {
    if (!this.exists()) return null;
    const data = this.readAll();
    return data.tokens[accountId]?.deploy ?? null;
  }

  listAccounts(): string[] {
    if (!this.exists()) return [];
    return Object.keys(this.readAll().tokens);
  }

  set(accountId: string, token: string, now: Date): void {
    this.assertAllowedForWrite();
    const data = this.exists() ? this.readAll() : { version: 1 as const, tokens: {} };
    data.tokens[accountId] = { deploy: token, updatedAt: now.toISOString() };
    writeFileAtomic0600(this.filePath, `${JSON.stringify(data, null, 2)}\n`, {
      platform: this.platform,
    });
  }

  private unlink(): boolean {
    try {
      unlinkSync(this.filePath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  }

  /**
   * Restores mode 0600 on our own regular file, so logout can rewrite a file the strict read
   * refuses for loose permissions. Anything else is left for that read to refuse.
   */
  private tightenPermissions(): void {
    if (this.platform === "win32") return;
    let fd: number;
    try {
      fd = openSync(this.filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    } catch {
      return;
    }
    try {
      const st = fstatSync(fd);
      if (st.isFile() && st.uid === process.getuid?.() && (st.mode & 0o077) !== 0) {
        fchmodSync(fd, 0o600);
      }
    } finally {
      closeSync(fd);
    }
  }

  /** Returns true when a stored token was removed; throws when one could not be. */
  delete(accountId: string | "all"): boolean {
    if (!this.exists()) return false;
    if (accountId === "all") {
      if (lstatSync(this.filePath).isSymbolicLink()) {
        throw new Error(
          `${this.filePath} is a symbolic link; delete the link and the file it points to`,
        );
      }
      return this.unlink();
    }
    this.tightenPermissions();
    const data = this.readAll();
    if (!(accountId in data.tokens)) return false;
    delete data.tokens[accountId];
    if (Object.keys(data.tokens).length === 0) {
      this.unlink();
    } else {
      writeFileAtomic0600(this.filePath, `${JSON.stringify(data, null, 2)}\n`, {
        platform: this.platform,
      });
    }
    return true;
  }
}

// --- Unified StoredAuthManager --------------------------------------------------------------

export interface LoadedStoredToken {
  readonly token: string;
  readonly backend: "keychain" | "insecure-file";
  readonly backendLabel: string;
}

export interface SaveTokenMetadata {
  readonly accountName?: string;
  readonly tokenScope?: TokenScope;
  readonly defaultInstance?: string;
  readonly addSingleTokenInstance?: string;
  readonly setAsDefaultAccount?: boolean;
}

/** A stored credential that `logout` could not remove, and where it is (or may be). */
export interface LogoutFailure {
  /** Absent when it is not tied to one account (the whole file, or listing the keychain). */
  readonly accountId?: string;
  readonly location: string;
  readonly detail: string;
}

export interface LogoutResult {
  readonly removedKeychain: string[];
  readonly removedPlaintext: boolean;
  readonly failures: readonly LogoutFailure[];
  readonly configResult: SaveConfigResult;
}

export class StoredAuthManager {
  readonly keychain: KeychainBackend;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly overrideDir?: string;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => Date;

  constructor(options: {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly keychain?: KeychainBackend;
    readonly configDir?: string;
    readonly platform?: NodeJS.Platform;
    readonly now?: () => Date;
  }) {
    this.env = options.env;
    this.platform = options.platform ?? process.platform;
    if (options.configDir !== undefined) this.overrideDir = options.configDir;
    this.keychain = options.keychain ?? createOsKeychainBackend({ platform: this.platform });
    this.now = options.now ?? (() => new Date());
  }

  loadConfig(): LoadedConfig {
    return loadConfig(this.env, {
      ...(this.overrideDir !== undefined ? { overrideDir: this.overrideDir } : {}),
      platform: this.platform,
    });
  }

  insecureStore(loaded?: LoadedConfig): InsecureFileStore {
    const cfg = loaded ?? this.loadConfig();
    return new InsecureFileStore(cfg.paths, this.platform);
  }

  async saveToKeychain(
    accountId: string,
    token: string,
    meta: SaveTokenMetadata = {},
    options: { readonly onSlow?: () => void } = {},
  ): Promise<{ readonly configResult: SaveConfigResult; readonly removedPlaintext: boolean }> {
    await this.keychain.set(accountId, token, options);
    const loaded = this.loadConfig();
    // Auto-clean any stale plaintext credential for this account on upgrade to keychain.
    let removedPlaintext = false;
    try {
      removedPlaintext = this.insecureStore(loaded).delete(accountId);
    } catch {
      // Do not fail a successful keychain write if an old plaintext file was unreadable.
    }
    const next = upsertAccountInConfig(loaded.config, accountId, {
      ...(meta.accountName !== undefined ? { name: meta.accountName } : {}),
      ...(meta.tokenScope !== undefined ? { tokenScope: meta.tokenScope } : {}),
      credentialBackend: "keychain",
      ...(meta.defaultInstance !== undefined ? { defaultInstance: meta.defaultInstance } : {}),
      ...(meta.addSingleTokenInstance !== undefined
        ? { addSingleTokenInstance: meta.addSingleTokenInstance }
        : {}),
      ...(meta.setAsDefaultAccount !== undefined
        ? { setAsDefaultAccount: meta.setAsDefaultAccount }
        : {}),
      now: this.now(),
    });
    const configResult = saveConfig(loaded, next, {
      now: this.now(),
      platform: this.platform,
    });
    return { configResult, removedPlaintext };
  }

  saveToInsecureFile(
    accountId: string,
    token: string,
    meta: SaveTokenMetadata = {},
  ): { readonly configResult: SaveConfigResult; readonly credentialsFile: string } {
    const loaded = this.loadConfig();
    const store = this.insecureStore(loaded);
    store.set(accountId, token, this.now());
    const next = upsertAccountInConfig(loaded.config, accountId, {
      ...(meta.accountName !== undefined ? { name: meta.accountName } : {}),
      ...(meta.tokenScope !== undefined ? { tokenScope: meta.tokenScope } : {}),
      credentialBackend: "insecure-file",
      ...(meta.defaultInstance !== undefined ? { defaultInstance: meta.defaultInstance } : {}),
      ...(meta.addSingleTokenInstance !== undefined
        ? { addSingleTokenInstance: meta.addSingleTokenInstance }
        : {}),
      ...(meta.setAsDefaultAccount !== undefined
        ? { setAsDefaultAccount: meta.setAsDefaultAccount }
        : {}),
      now: this.now(),
    });
    const configResult = saveConfig(loaded, next, {
      now: this.now(),
      platform: this.platform,
    });
    return { configResult, credentialsFile: store.filePath };
  }

  /**
   * Loads the stored deploy token for `accountId`, preferring OS Keychain unless the account's
   * hint explicitly records `"insecure-file"` (still checking keychain first if available, then
   * falling back to `credentials.json` if present).
   */
  async loadToken(
    accountId: string,
    options: { readonly onSlow?: () => void } = {},
  ): Promise<LoadedStoredToken | null> {
    const loaded = this.loadConfig();
    const hint = loaded.config.accounts[accountId]?.credentialBackend;
    const insecure = this.insecureStore(loaded);

    if (hint !== "insecure-file") {
      try {
        const kcToken = await this.keychain.get(accountId, options);
        if (kcToken) {
          return {
            token: kcToken,
            backend: "keychain",
            backendLabel: this.keychain.name,
          };
        }
      } catch (err) {
        // If hint explicitly says keychain and there is no plaintext file, surface locked/denied.
        if (err instanceof KeychainError && err.kind === "locked_or_denied" && !insecure.exists()) {
          throw err;
        }
      }
    }

    if (insecure.exists()) {
      const fileToken = insecure.get(accountId);
      if (fileToken) {
        return {
          token: fileToken,
          backend: "insecure-file",
          backendLabel: `plaintext file (${insecure.filePath})`,
        };
      }
    }

    // If hint was insecure-file but file entry was gone, still check keychain as recovery.
    if (hint === "insecure-file") {
      try {
        const kcToken = await this.keychain.get(accountId, options);
        if (kcToken) {
          return {
            token: kcToken,
            backend: "keychain",
            backendLabel: this.keychain.name,
          };
        }
      } catch {
        // ignore
      }
    }

    return null;
  }

  /**
   * Updates non-secret metadata in `config.json` (e.g. `defaultInstance` after `init`).
   * Never creates a credential entry.
   */
  updateConfig(mutator: (config: HapsuConfig, now: Date) => HapsuConfig): SaveConfigResult {
    const loaded = this.loadConfig();
    if (loaded.readOnly) {
      return {
        written: false,
        ...(loaded.warning ? { skippedReason: loaded.warning } : {}),
      };
    }
    const next = mutator(loaded.config, this.now());
    return saveConfig(loaded, next, { now: this.now(), platform: this.platform });
  }

  /**
   * Removes stored deploy token(s) from BOTH OS keychain and `credentials.json` (idempotent).
   * When `target === "all"`, also sweeps orphaned keychain entries via `listAccounts()`.
   *
   * A credential that could not be removed is returned in `failures` and its account stays in
   * `config.json`, so the leftover is not orphaned. An unavailable keychain is ignored only for
   * an account recorded as `insecure-file`, whose token was never in it.
   */
  async logout(
    target: string | "all",
    options: { readonly onSlow?: () => void } = {},
  ): Promise<LogoutResult> {
    const loaded = this.loadConfig();
    const { accounts } = loaded.config;
    const insecure = this.insecureStore(loaded);
    const removedKeychain: string[] = [];
    const failures: LogoutFailure[] = [];
    const detailOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

    const candidateIds = new Set(target === "all" ? Object.keys(accounts) : [target]);
    if (target === "all") {
      try {
        for (const id of await this.keychain.listAccounts(options)) candidateIds.add(id);
      } catch (err) {
        failures.push({ location: this.keychain.name, detail: detailOf(err) });
      }
    }
    const keep = new Set<string>();
    for (const id of candidateIds) {
      try {
        if (await this.keychain.delete(id, options)) removedKeychain.push(id);
      } catch (err) {
        const neverThere =
          err instanceof KeychainError &&
          err.kind === "unavailable" &&
          accounts[id]?.credentialBackend === "insecure-file";
        if (neverThere) continue;
        keep.add(id);
        failures.push({ accountId: id, location: this.keychain.name, detail: detailOf(err) });
      }
    }

    let removedPlaintext = false;
    try {
      removedPlaintext = insecure.delete(target);
    } catch (err) {
      failures.push({
        ...(target !== "all" ? { accountId: target } : {}),
        location: insecure.filePath,
        detail: detailOf(err),
      });
      // Any account may still have its token in the file. The recorded backend does not rule that
      // out: `saveToKeychain()` records `keychain` even when it could not delete the old copy.
      for (const id of candidateIds) keep.add(id);
    }

    if (keep.size === 0) {
      const configResult = saveConfig(loaded, clearAccountAuthInConfig(loaded.config, target), {
        now: this.now(),
        platform: this.platform,
      });
      return { removedKeychain, removedPlaintext, failures, configResult };
    }
    let next = loaded.config;
    for (const id of Object.keys(accounts)) {
      if (candidateIds.has(id) && !keep.has(id)) next = clearAccountAuthInConfig(next, id);
    }
    const configResult: SaveConfigResult =
      next === loaded.config
        ? { written: false }
        : saveConfig(loaded, next, { now: this.now(), platform: this.platform });
    return { removedKeychain, removedPlaintext, failures, configResult };
  }
}
