/**
 * Non-secret local CLI metadata (`config.json`) and XDG directory resolution.
 *
 * Security invariants:
 * - `config.json` NEVER stores tokens or secrets (only account IDs/names, backend hints,
 *   `defaultInstance`, and `singleTokenInstances`). It still contains account IDs/names,
 *   so it is not meant to be shared publicly.
 * - Plaintext `--insecure-storage` credentials (when explicitly requested on POSIX) live in
 *   the separate XDG state directory (`$XDG_STATE_HOME/hapsu/credentials.json`), NOT in
 *   `~/.config/hapsu`, to stay out of dotfile repositories.
 * - Forward compatibility (B7): if `config.json` has `version > CONFIG_SCHEMA_VERSION`,
 *   this CLI treats it as read-only for the run (never clobbers newer config). Corrupt JSON
 *   is backed up to `config.json.corrupt-<timestamp>` before a fresh file is written.
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import type { TokenScope } from "./blockers.ts";

export const CONFIG_SCHEMA_VERSION = 1;
export const CONFIG_DIR_ENV = "HAPSU_CONFIG_DIR";

export type CredentialBackendHint = "keychain" | "insecure-file" | "none";

const AccountConfigSchema = z.object({
  name: z.string().min(1).optional(),
  tokenScope: z.enum(["account", "user"]).optional(),
  credentialBackend: z.enum(["keychain", "insecure-file", "none"]).optional(),
  defaultInstance: z.string().min(1).optional(),
  singleTokenInstances: z.array(z.string().min(1)).optional(),
  updatedAt: z.string(),
});

const ConfigV1Schema = z.object({
  version: z.literal(1),
  defaultAccountId: z.string().min(1).optional(),
  accounts: z.record(z.string(), AccountConfigSchema).default({}),
});

export interface AccountConfig {
  readonly name?: string;
  readonly tokenScope?: TokenScope;
  readonly credentialBackend?: CredentialBackendHint;
  readonly defaultInstance?: string;
  readonly singleTokenInstances?: readonly string[];
  readonly updatedAt: string;
}

export interface HapsuConfig {
  readonly version: 1;
  readonly defaultAccountId?: string;
  readonly accounts: Readonly<Record<string, AccountConfig>>;
}

export interface ConfigPaths {
  readonly configDir: string;
  readonly stateDir: string;
  readonly configFile: string;
  readonly credentialsFile: string;
}

export interface LoadedConfig {
  readonly config: HapsuConfig;
  readonly paths: ConfigPaths;
  /** True when on-disk config has a newer schema version; callers must not overwrite it. */
  readonly readOnly: boolean;
  /** True when the on-disk file was corrupt and should be backed up before next write. */
  readonly corrupt: boolean;
  /** Optional single-line warning to surface once on stderr. */
  readonly warning?: string;
}

type Env = Readonly<Record<string, string | undefined>>;

export function emptyConfig(): HapsuConfig {
  return { version: CONFIG_SCHEMA_VERSION, accounts: {} };
}

/**
 * Resolves config (`config.json`) and state (`credentials.json`) directories following XDG
 * conventions (macOS & Linux) and `%APPDATA%` (Windows). `HAPSU_CONFIG_DIR` or `overrideDir`
 * pins both to one directory for isolated sandboxes and tests.
 */
export function resolveConfigPaths(
  env: Env,
  options: { readonly overrideDir?: string; readonly platform?: NodeJS.Platform } = {},
): ConfigPaths {
  const platform = options.platform ?? process.platform;
  const pinned = options.overrideDir?.trim() || env[CONFIG_DIR_ENV]?.trim();
  if (pinned) {
    const base = resolve(pinned);
    return {
      configDir: base,
      stateDir: base,
      configFile: join(base, "config.json"),
      credentialsFile: join(base, "credentials.json"),
    };
  }

  const home = env.HOME?.trim() || homedir();
  let configDir: string;
  let stateDir: string;

  if (platform === "win32") {
    const appData =
      env.APPDATA?.trim() || join(env.USERPROFILE?.trim() || home, "AppData", "Roaming");
    configDir = join(appData, "hapsu");
    stateDir = configDir;
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME?.trim();
    const xdgState = env.XDG_STATE_HOME?.trim();
    configDir =
      xdgConfig && isAbsolute(xdgConfig)
        ? join(xdgConfig, "hapsu")
        : join(home, ".config", "hapsu");
    stateDir =
      xdgState && isAbsolute(xdgState)
        ? join(xdgState, "hapsu")
        : join(home, ".local", "state", "hapsu");
  }

  return {
    configDir,
    stateDir,
    configFile: join(configDir, "config.json"),
    credentialsFile: join(stateDir, "credentials.json"),
  };
}

/**
 * Returns true if `targetDir` or any of its ancestor directories contains a `.git` entry.
 * Resolves symlinks on the nearest existing ancestor first so symlinked paths into a repo are caught.
 */
export function isInsideGitWorkTree(targetDir: string): boolean {
  let probe = resolve(targetDir);
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  let current = probe;
  if (existsSync(probe)) {
    try {
      current = realpathSync(probe);
    } catch {
      current = probe;
    }
  }
  for (;;) {
    if (existsSync(join(current, ".git"))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Atomically writes UTF-8 content to `filePath` with `0o600` permissions using `O_CREAT | O_EXCL`
 * (never follows symlinks, never exposes a pre-chmod window).
 */
export function writeFileAtomic0600(
  filePath: string,
  content: string,
  options: { readonly platform?: NodeJS.Platform } = {},
): void {
  const platform = options.platform ?? process.platform;
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const suffix = randomBytes(6).toString("hex");
  const tmpPath = `${filePath}.tmp-${process.pid}-${suffix}`;
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number"
      ? fsConstants.O_NOFOLLOW
      : 0);
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, flags, 0o600);
    writeSync(fd, content, 0, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error during cleanup
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore unlink error during cleanup
    }
    throw err;
  }
}

/**
 * Checks POSIX directory permissions for a sensitive directory (e.g. stateDir for plaintext
 * credentials). Returns an error description if group/other bits are set, or `null` if ok.
 */
export function checkSecureDirPermissions(
  dirPath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform === "win32") return null;
  if (!existsSync(dirPath)) return null;
  const st = statSync(dirPath);
  if (!st.isDirectory()) return `${dirPath} is not a directory`;
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    return `${dirPath} is not owned by the current user`;
  }
  if ((st.mode & 0o077) !== 0) {
    const modeOctal = (st.mode & 0o777).toString(8).padStart(4, "0");
    return `${dirPath} has overly broad permissions (${modeOctal}); run: chmod 700 ${dirPath}`;
  }
  return null;
}

/**
 * Reads a file with TOCTOU-safe POSIX checks: opens once with `O_NOFOLLOW`, validates `fstat`
 * (`isFile`, owner UID, mode `0600` / no group or world bits), then reads from the same fd.
 */
export function readPrivateFileStrict(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): { readonly exists: false } | { readonly exists: true; readonly content: string } {
  const flags =
    fsConstants.O_RDONLY |
    (platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number"
      ? fsConstants.O_NOFOLLOW
      : 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { exists: false };
    if (code === "ELOOP") {
      throw new Error(`refusing to read ${filePath}: symbolic links are not allowed`);
    }
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`refusing to read ${filePath}: not a regular file`);
    }
    if (platform !== "win32") {
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
        throw new Error(`refusing to read ${filePath}: file is not owned by the current user`);
      }
      if ((st.mode & 0o077) !== 0) {
        const modeOctal = (st.mode & 0o777).toString(8).padStart(4, "0");
        const wslHint = filePath.startsWith("/mnt/")
          ? " (on WSL /mnt/* Windows mounts, POSIX chmod is ignored — store credentials on the Linux filesystem or set HAPSU_CONFIG_DIR under $HOME)"
          : "";
        const logoutHint =
          basename(filePath) === "credentials.json" ? " or `hapsu auth logout`" : "";
        throw new Error(
          `refusing to read ${filePath}: permissions are ${modeOctal} (must be 0600); run \`chmod 600 ${filePath}\`${logoutHint}${wslHint}`,
        );
      }
    }
    const content = readFileSync(fd, "utf8");
    return { exists: true, content };
  } finally {
    closeSync(fd);
  }
}

export function loadConfig(
  env: Env,
  options: { readonly overrideDir?: string; readonly platform?: NodeJS.Platform } = {},
): LoadedConfig {
  const paths = resolveConfigPaths(env, options);
  if (!existsSync(paths.configFile)) {
    return { config: emptyConfig(), paths, readOnly: false, corrupt: false };
  }
  let rawText: string;
  try {
    rawText = readFileSync(paths.configFile, "utf8");
  } catch (err) {
    return {
      config: emptyConfig(),
      paths,
      readOnly: true,
      corrupt: false,
      warning: `could not read ${paths.configFile}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return {
      config: emptyConfig(),
      paths,
      readOnly: false,
      corrupt: true,
      warning: `${paths.configFile} contains invalid JSON; ignoring local config (a backup will be saved before writing).`,
    };
  }
  if (
    parsedJson &&
    typeof parsedJson === "object" &&
    "version" in parsedJson &&
    typeof (parsedJson as { version?: unknown }).version === "number" &&
    (parsedJson as { version: number }).version > CONFIG_SCHEMA_VERSION
  ) {
    const ver = (parsedJson as { version: number }).version;
    return {
      config: emptyConfig(),
      paths,
      readOnly: true,
      corrupt: false,
      warning: `${paths.configFile} uses schema version ${ver} (this CLI supports up to ${CONFIG_SCHEMA_VERSION}); upgrade hapsu — treating local config as read-only.`,
    };
  }

  const result = ConfigV1Schema.safeParse(parsedJson);
  if (!result.success) {
    return {
      config: emptyConfig(),
      paths,
      readOnly: false,
      corrupt: true,
      warning: `${paths.configFile} does not match expected schema; ignoring local config (a backup will be saved before writing).`,
    };
  }

  const normalizedAccounts: Record<string, AccountConfig> = {};
  for (const [acctId, acct] of Object.entries(result.data.accounts)) {
    normalizedAccounts[acctId] = {
      ...(acct.name !== undefined ? { name: acct.name } : {}),
      ...(acct.tokenScope !== undefined ? { tokenScope: acct.tokenScope } : {}),
      ...(acct.credentialBackend !== undefined
        ? { credentialBackend: acct.credentialBackend }
        : {}),
      ...(acct.defaultInstance !== undefined ? { defaultInstance: acct.defaultInstance } : {}),
      ...(acct.singleTokenInstances !== undefined
        ? { singleTokenInstances: acct.singleTokenInstances }
        : {}),
      updatedAt: acct.updatedAt,
    };
  }

  return {
    config: {
      version: 1,
      ...(result.data.defaultAccountId !== undefined
        ? { defaultAccountId: result.data.defaultAccountId }
        : {}),
      accounts: normalizedAccounts,
    },
    paths,
    readOnly: false,
    corrupt: false,
  };
}

export interface SaveConfigResult {
  readonly written: boolean;
  readonly skippedReason?: string;
  readonly corruptBackupPath?: string;
}

export function saveConfig(
  loaded: LoadedConfig,
  next: HapsuConfig,
  options: { readonly now?: Date; readonly platform?: NodeJS.Platform } = {},
): SaveConfigResult {
  if (loaded.readOnly) {
    return {
      written: false,
      skippedReason: loaded.warning ?? "config is read-only",
    };
  }
  let corruptBackupPath: string | undefined;
  if (loaded.corrupt && existsSync(loaded.paths.configFile)) {
    const ts = (options.now ?? new Date()).getTime();
    corruptBackupPath = `${loaded.paths.configFile}.corrupt-${ts}`;
    try {
      renameSync(loaded.paths.configFile, corruptBackupPath);
    } catch {
      corruptBackupPath = undefined;
    }
  }
  writeFileAtomic0600(loaded.paths.configFile, `${JSON.stringify(next, null, 2)}\n`, options);
  return {
    written: true,
    ...(corruptBackupPath ? { corruptBackupPath } : {}),
  };
}

export function upsertAccountInConfig(
  config: HapsuConfig,
  accountId: string,
  patch: {
    readonly name?: string;
    readonly tokenScope?: TokenScope;
    readonly credentialBackend?: CredentialBackendHint;
    readonly defaultInstance?: string;
    readonly addSingleTokenInstance?: string;
    readonly removeSingleTokenInstance?: string;
    readonly setAsDefaultAccount?: boolean;
    readonly now: Date;
  },
): HapsuConfig {
  const prev = config.accounts[accountId];
  let singleTokenInstances = prev?.singleTokenInstances
    ? [...prev.singleTokenInstances]
    : undefined;
  if (patch.addSingleTokenInstance) {
    const set = new Set(singleTokenInstances ?? []);
    set.add(patch.addSingleTokenInstance);
    singleTokenInstances = [...set].sort();
  }
  if (patch.removeSingleTokenInstance && singleTokenInstances) {
    singleTokenInstances = singleTokenInstances.filter(
      (i) => i !== patch.removeSingleTokenInstance,
    );
    if (singleTokenInstances.length === 0) singleTokenInstances = undefined;
  }

  const nextName = patch.name ?? prev?.name;
  const nextScope = patch.tokenScope ?? prev?.tokenScope;
  const nextBackend = patch.credentialBackend ?? prev?.credentialBackend;
  const nextDefaultInst = patch.defaultInstance ?? prev?.defaultInstance;

  const updated: AccountConfig = {
    ...(nextName !== undefined ? { name: nextName } : {}),
    ...(nextScope !== undefined ? { tokenScope: nextScope } : {}),
    ...(nextBackend !== undefined ? { credentialBackend: nextBackend } : {}),
    ...(nextDefaultInst !== undefined ? { defaultInstance: nextDefaultInst } : {}),
    ...(singleTokenInstances !== undefined ? { singleTokenInstances } : {}),
    updatedAt: patch.now.toISOString(),
  };

  const nextDefaultAccountId =
    patch.setAsDefaultAccount || !config.defaultAccountId ? accountId : config.defaultAccountId;

  return {
    version: 1,
    defaultAccountId: nextDefaultAccountId,
    accounts: {
      ...config.accounts,
      [accountId]: updated,
    },
  };
}

export function removeInstanceFromConfig(
  config: HapsuConfig,
  accountId: string,
  instanceName: string,
  now: Date,
): HapsuConfig {
  const prev = config.accounts[accountId];
  if (!prev) return config;
  const remainingSingle = prev.singleTokenInstances?.filter((i) => i !== instanceName);
  const nextDefaultInst = prev.defaultInstance === instanceName ? undefined : prev.defaultInstance;
  const updated: AccountConfig = {
    ...(prev.name !== undefined ? { name: prev.name } : {}),
    ...(prev.tokenScope !== undefined ? { tokenScope: prev.tokenScope } : {}),
    ...(prev.credentialBackend !== undefined ? { credentialBackend: prev.credentialBackend } : {}),
    ...(nextDefaultInst !== undefined ? { defaultInstance: nextDefaultInst } : {}),
    ...(remainingSingle && remainingSingle.length > 0
      ? { singleTokenInstances: remainingSingle }
      : {}),
    updatedAt: now.toISOString(),
  };
  return {
    version: 1,
    ...(config.defaultAccountId !== undefined ? { defaultAccountId: config.defaultAccountId } : {}),
    accounts: {
      ...config.accounts,
      [accountId]: updated,
    },
  };
}

export function clearAccountAuthInConfig(
  config: HapsuConfig,
  accountId: string | "all",
): HapsuConfig {
  if (accountId === "all") {
    return emptyConfig();
  }
  const nextAccounts: Record<string, AccountConfig> = {};
  for (const [id, acct] of Object.entries(config.accounts)) {
    if (id !== accountId) nextAccounts[id] = acct;
  }
  const remainingIds = Object.keys(nextAccounts);
  const nextDefault =
    config.defaultAccountId === accountId ? remainingIds[0] : config.defaultAccountId;
  return {
    version: 1,
    ...(nextDefault !== undefined ? { defaultAccountId: nextDefault } : {}),
    accounts: nextAccounts,
  };
}
