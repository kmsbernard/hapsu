import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CloudflareApi } from "../src/cf/api.ts";
import {
  formatShortAccountId,
  isStoredAuthBlockedByCi,
  isStoredAuthDisabled,
  resolveDeployAuth,
  SINGLE_TOKEN_RUNBOOK_URL,
} from "../src/cf/auth-resolver.ts";
import {
  isInsideGitWorkTree,
  loadConfig,
  resolveConfigPaths,
  saveConfig,
  upsertAccountInConfig,
} from "../src/cf/config-store.ts";
import {
  createOsKeychainBackend,
  InsecureFileStore,
  type KeychainBackend,
  KeychainError,
  type KeychainProbeResult,
  StoredAuthManager,
} from "../src/cf/credentials.ts";
import {
  discoverAccountInstances,
  filterEligibleInstances,
  resolveInstance,
} from "../src/cf/discovery.ts";
import { instanceNames } from "../src/cf/naming.ts";
import type { WizardUi } from "../src/cf/ui.ts";
import { Redactor, UsageError } from "../src/io.ts";
import {
  CF_ACCOUNT as ACCOUNT,
  DATA_TOKEN,
  FakeCloudflare,
  S3,
  SQL_TOKEN,
  DEPLOY_TOKEN as TOKEN,
} from "./fake-cloudflare.ts";
import { fakeIo, NOW, run } from "./helpers.ts";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));

/** The B3 warning for a recorded --single-token instance (#331), qualified and with the runbook link. */
function SINGLE_TOKEN_WARNING(instance: string): string {
  return (
    `Warning: ${instance} used --single-token. If created with this saved deploy token, its Pipelines sinks, catalog maintenance and jobs Worker hold it (and the MCP Worker, unless a separate SQL token was used) and are already failing. ` +
    `\`hapsu init\` does not replace it there; see ${SINGLE_TOKEN_RUNBOOK_URL}.`
  );
}

function addBucket(cf: FakeCloudflare, name: string, disposable = false): void {
  cf.buckets.set(name, new Set());
  cf.seedBucketMarker(name, name, disposable);
}

function addWorker(cf: FakeCloudflare, name: string, workersDev = true, marker?: string): void {
  const inferredInstance = marker ?? name.replace(/-(?:ingest|mcp|jobs)$/, "");
  cf.workers.set(name, {
    secrets: {},
    config: { vars: { HAPSU_INSTANCE: inferredInstance } },
    workersDev,
  });
}

const tempDirs: string[] = [];

function makeTempDir(prefix = "hapsu-auth-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

class MemoryKeychain implements KeychainBackend {
  readonly name: string;
  readonly entries = new Map<string, string>();
  probeResult: KeychainProbeResult = { ok: true };
  throwOnGet?: KeychainError;
  throwOnDelete?: KeychainError;
  throwOnList?: KeychainError;

  constructor(name = "Test Keychain") {
    this.name = name;
  }

  async probe(): Promise<KeychainProbeResult> {
    return this.probeResult;
  }

  async get(accountId: string): Promise<string | null> {
    if (this.throwOnGet) throw this.throwOnGet;
    if (!this.probeResult.ok) {
      throw new KeychainError(this.probeResult.kind, this.probeResult.detail);
    }
    return this.entries.get(accountId) ?? null;
  }

  async set(accountId: string, token: string): Promise<void> {
    if (!this.probeResult.ok) {
      throw new KeychainError(this.probeResult.kind, this.probeResult.detail);
    }
    this.entries.set(accountId, token);
  }

  async delete(accountId: string): Promise<boolean> {
    if (this.throwOnDelete) throw this.throwOnDelete;
    return this.entries.delete(accountId);
  }

  async listAccounts(): Promise<readonly string[]> {
    if (this.throwOnList) throw this.throwOnList;
    return [...this.entries.keys()];
  }
}

describe("config-store", () => {
  it("resolves XDG, Windows, and HAPSU_CONFIG_DIR paths", () => {
    const linux = resolveConfigPaths(
      {
        HOME: "/home/alice",
        XDG_CONFIG_HOME: "/home/alice/.cfg",
        XDG_STATE_HOME: "/home/alice/.st",
      },
      { platform: "linux" },
    );
    expect(linux.configFile).toBe("/home/alice/.cfg/hapsu/config.json");
    expect(linux.credentialsFile).toBe("/home/alice/.st/hapsu/credentials.json");

    const macDefault = resolveConfigPaths({ HOME: "/Users/alice" }, { platform: "darwin" });
    expect(macDefault.configFile).toBe("/Users/alice/.config/hapsu/config.json");
    expect(macDefault.credentialsFile).toBe("/Users/alice/.local/state/hapsu/credentials.json");

    const win = resolveConfigPaths(
      { APPDATA: "C:\\Users\\alice\\AppData\\Roaming" },
      { platform: "win32" },
    );
    expect(win.configDir).toContain("hapsu");

    const pinned = resolveConfigPaths({ HAPSU_CONFIG_DIR: "/tmp/custom-hapsu" });
    expect(pinned.configFile).toBe("/tmp/custom-hapsu/config.json");
    expect(pinned.credentialsFile).toBe("/tmp/custom-hapsu/credentials.json");
  });

  it("treats newer schema versions as read-only and never clobbers them (B7)", () => {
    const dir = makeTempDir();
    const cfgPath = join(dir, "config.json");
    const v2 = JSON.stringify({ version: 2, defaultAccountId: "acct-v2", accounts: {} });
    writeFileSync(cfgPath, v2, { mode: 0o600 });

    const loaded = loadConfig({}, { overrideDir: dir });
    expect(loaded.readOnly).toBe(true);
    expect(loaded.warning).toContain("schema version 2");

    const next = upsertAccountInConfig(loaded.config, ACCOUNT, { name: "Acme", now: NOW });
    const saved = saveConfig(loaded, next, { now: NOW });
    expect(saved.written).toBe(false);
    expect(readFileSync(cfgPath, "utf8")).toBe(v2);
  });

  it("backs up corrupt JSON before writing a fresh v1 config (B7)", () => {
    const dir = makeTempDir();
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, "{not valid json", { mode: 0o600 });

    const loaded = loadConfig({}, { overrideDir: dir });
    expect(loaded.corrupt).toBe(true);
    expect(loaded.readOnly).toBe(false);

    const next = upsertAccountInConfig(loaded.config, ACCOUNT, { name: "Acme", now: NOW });
    const saved = saveConfig(loaded, next, { now: NOW });
    expect(saved.written).toBe(true);
    expect(saved.corruptBackupPath).toBe(`${cfgPath}.corrupt-${NOW.getTime()}`);
    expect(existsSync(saved.corruptBackupPath as string)).toBe(true);
    expect(readFileSync(saved.corruptBackupPath as string, "utf8")).toBe("{not valid json");
    expect(loadConfig({}, { overrideDir: dir }).config.accounts[ACCOUNT]?.name).toBe("Acme");
  });
});

describe("credentials backend & insecure-storage guardrails", () => {
  it("pins Linux secret-service on AsyncEntry and wraps constructor errors in probe()", async () => {
    const seenOpts: unknown[] = [];
    const kc = createOsKeychainBackend({
      platform: "linux",
      loadModule: () => ({
        mod: {
          AsyncEntry: class {
            constructor(_s: string, _u: string, opts?: unknown) {
              seenOpts.push(opts);
              throw new Error("D-Bus secret service not available");
            }
            async getPassword() {
              return null;
            }
            async setPassword() {}
            async deleteCredential() {
              return false;
            }
          },
          findCredentialsAsync: async () => [],
        },
      }),
    });

    const probe = await kc.probe();
    expect(probe.ok).toBe(false);
    if (!probe.ok) {
      expect(probe.kind).toBe("unavailable");
      expect(probe.detail).toContain("secret service");
    }
    expect(seenOpts).toEqual([{ linux: { store: "secret-service" } }]);
  });

  it("maps AsyncEntry timeout to locked_or_denied and triggers onSlow hint", async () => {
    let slowFired = false;
    const kc = createOsKeychainBackend({
      platform: "darwin",
      timeoutMs: 60,
      slowHintMs: 10,
      loadModule: () => ({
        mod: {
          AsyncEntry: class {
            async getPassword() {
              return await new Promise<string | null>(() => {
                // never resolves (simulates hung ACL dialog)
              });
            }
            async setPassword() {}
            async deleteCredential() {
              return false;
            }
          },
          findCredentialsAsync: async () => [],
        },
      }),
    });

    await expect(
      kc.get(ACCOUNT, {
        onSlow: () => {
          slowFired = true;
        },
      }),
    ).rejects.toMatchObject({ kind: "locked_or_denied" });
    expect(slowFired).toBe(true);
  });

  it("handles missing optional native binding cleanly", async () => {
    const kc = createOsKeychainBackend({
      loadModule: () => ({ error: "Failed to load native binding for current platform" }),
    });
    const probe = await kc.probe();
    expect(probe).toEqual({
      ok: false,
      kind: "unavailable",
      detail: "Failed to load native binding for current platform",
    });
  });

  it("rejects --insecure-storage on Windows and inside a git work tree", () => {
    const dir = makeTempDir();
    const winStore = new InsecureFileStore(resolveConfigPaths({}, { overrideDir: dir }), "win32");
    expect(() => winStore.assertAllowedForWrite()).toThrow(UsageError);

    const gitDir = join(dir, "repo");
    mkdirSync(join(gitDir, ".git"), { recursive: true });
    const sub = join(gitDir, ".hapsu");
    mkdirSync(sub, { recursive: true });
    expect(isInsideGitWorkTree(sub)).toBe(true);
    const gitStore = new InsecureFileStore(resolveConfigPaths({}, { overrideDir: sub }), "linux");
    expect(() => gitStore.assertAllowedForWrite()).toThrow(/git repository/);
  });

  it("enforces 0600 permissions and rejects symlinks on POSIX credentials.json", () => {
    if (process.platform === "win32") return;
    const dir = makeTempDir();
    chmodSync(dir, 0o700);
    const store = new InsecureFileStore(resolveConfigPaths({}, { overrideDir: dir }), "darwin");
    store.set(ACCOUNT, TOKEN, NOW);

    const st = statSync(store.filePath);
    expect(st.mode & 0o777).toBe(0o600);
    expect(store.get(ACCOUNT)).toBe(TOKEN);

    // Looser permissions must be refused
    chmodSync(store.filePath, 0o644);
    expect(() => store.get(ACCOUNT)).toThrow(/permissions are 0644/);

    // Symlink must be refused
    const realTarget = join(dir, "real.json");
    writeFileSync(realTarget, "{}", { mode: 0o600 });
    rmSync(store.filePath);
    symlinkSync(realTarget, store.filePath);
    expect(() => store.get(ACCOUNT)).toThrow(/symbolic links/);
  });

  it("auto-cleans stale plaintext credentials when migrating to OS keychain and sweeps orphans on logout --all", async () => {
    if (process.platform === "win32") return;
    const dir = makeTempDir();
    chmodSync(dir, 0o700);
    const kc = new MemoryKeychain("macOS Keychain");
    const mgr = new StoredAuthManager({ env: {}, keychain: kc, configDir: dir, now: () => NOW });

    const { credentialsFile } = mgr.saveToInsecureFile(ACCOUNT, TOKEN, { accountName: "Acme" });
    expect(existsSync(credentialsFile)).toBe(true);

    const migrated = await mgr.saveToKeychain(ACCOUNT, TOKEN, { accountName: "Acme" });
    expect(migrated.removedPlaintext).toBe(true);
    expect(existsSync(credentialsFile)).toBe(false);

    // Orphan keychain entry not listed in config.json
    kc.entries.set("orphan-account-id-1234567890", "orphan-token-secret-value");
    const out = await mgr.logout("all");
    expect(out.removedKeychain.sort()).toEqual([ACCOUNT, "orphan-account-id-1234567890"].sort());
    expect(kc.entries.size).toBe(0);
    expect(readdirSync(dir)).toContain("config.json");
  });
});

describe("auth logout reports credentials it could not remove (SEC-2)", () => {
  const OTHER = "fedcba9876543210fedcba9876543210";
  const locked = new KeychainError("locked_or_denied", "User interaction is not allowed (-25308)");
  const unavailable = new KeychainError("unavailable", "no D-Bus");

  function setup() {
    const dir = makeTempDir();
    chmodSync(dir, 0o700);
    const kc = new MemoryKeychain("macOS Keychain");
    const mgr = new StoredAuthManager({ env: {}, keychain: kc, configDir: dir, now: () => NOW });
    const logout = (...args: string[]) =>
      run(["auth", "logout", ...args], { cf: { keychain: kc, configDir: dir } });
    const accounts = () => Object.keys(mgr.loadConfig().config.accounts);
    return { dir, kc, mgr, logout, accounts, file: join(dir, "credentials.json") };
  }

  it.each([[], ["--all", "--yes"]].map((args) => [args] as const))(
    "locked or denied keychain, logout %j: exit 1, names the keychain, keeps the config entry",
    async (args) => {
      const { kc, mgr, logout, accounts } = setup();
      await mgr.saveToKeychain(ACCOUNT, TOKEN, { accountName: "Acme" });
      kc.throwOnDelete = locked;

      const res = await logout(...args);
      expect(res.code).toBe(1);
      expect(res.stdout).not.toContain("Removed");
      expect(res.stderr).toContain("Could not remove every stored deploy credential");
      expect(res.stderr).toContain("macOS Keychain");
      expect(res.stderr).not.toContain(TOKEN);
      expect(res.stderr).not.toContain(ACCOUNT);
      expect(kc.entries.get(ACCOUNT)).toBe(TOKEN);
      expect(accounts()).toEqual([ACCOUNT]);

      delete kc.throwOnDelete;
      const again = await logout(...args);
      expect(again.code).toBe(0);
      expect(again.stdout).toContain("Removed stored deploy credentials (1 macOS Keychain entry)");
      expect(accounts()).toEqual([]);
    },
  );

  it("a keychain that cannot be listed is not reported as empty", async () => {
    const { kc, logout } = setup();
    kc.entries.set(ACCOUNT, TOKEN);
    kc.throwOnList = locked;
    for (const args of [[], ["--all", "--yes"]]) {
      const res = await logout(...args);
      expect(res.code).toBe(1);
      expect(res.stdout).not.toContain("No stored deploy credentials found");
      expect(res.stderr).toContain("macOS Keychain");
    }
  });

  it("ignores an unavailable keychain only for an insecure-file account", async () => {
    if (process.platform === "win32") return;
    const { kc, mgr, logout, accounts, file } = setup();
    await mgr.saveToKeychain(OTHER, TOKEN);
    mgr.saveToInsecureFile(ACCOUNT, TOKEN);
    kc.throwOnDelete = unavailable;

    const plain = await logout("--account-id", ACCOUNT);
    expect(plain.code, plain.stderr).toBe(0);
    expect(plain.stdout).toContain("(plaintext credentials file)");
    expect(existsSync(file)).toBe(false);
    expect(accounts()).toEqual([OTHER]);

    const stored = await logout("--account-id", OTHER);
    expect(stored.code).toBe(1);
    expect(stored.stderr).toContain("no D-Bus");
    expect(accounts()).toEqual([OTHER]);
  });

  it("--all removes what it can and keeps only the accounts that failed", async () => {
    if (process.platform === "win32") return;
    const { kc, mgr, logout, accounts, file } = setup();
    await mgr.saveToKeychain(OTHER, TOKEN);
    mgr.saveToInsecureFile(ACCOUNT, TOKEN);
    kc.throwOnDelete = unavailable;
    const res = await logout("--all", "--yes");
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("Removed stored deploy credentials (plaintext credentials file)");
    expect(existsSync(file)).toBe(false);
    expect(accounts()).toEqual([OTHER]);
  });

  it.each([[], ["--all", "--yes"]].map((args) => [args] as const))(
    "a 0644 credentials.json is removed, logout %j",
    async (args) => {
      if (process.platform === "win32") return;
      const { mgr, logout, accounts, file } = setup();
      mgr.saveToInsecureFile(ACCOUNT, TOKEN);
      chmodSync(file, 0o644);
      const res = await logout(...args);
      expect(res.code, res.stderr).toBe(0);
      expect(res.stdout).toContain("(plaintext credentials file)");
      expect(existsSync(file)).toBe(false);
      expect(accounts()).toEqual([]);
    },
  );

  it("a 0644 credentials.json keeps the other account's token, now at mode 0600", async () => {
    if (process.platform === "win32") return;
    const { mgr, logout, accounts, file } = setup();
    mgr.saveToInsecureFile(ACCOUNT, TOKEN);
    mgr.saveToInsecureFile(OTHER, "other-token-value");
    chmodSync(file, 0o644);
    const res = await logout("--account-id", ACCOUNT);
    expect(res.code, res.stderr).toBe(0);
    expect(readFileSync(file, "utf8")).not.toContain(TOKEN);
    expect(readFileSync(file, "utf8")).toContain("other-token-value");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(accounts()).toEqual([OTHER]);
  });

  it("names a credentials.json it cannot remove and keeps the config entry", async () => {
    if (process.platform === "win32") return;
    const { dir, mgr, logout, accounts, file } = setup();
    mgr.saveToInsecureFile(ACCOUNT, TOKEN);
    const target = join(dir, "real.json");
    writeFileSync(target, readFileSync(file), { mode: 0o600 });
    rmSync(file);
    symlinkSync(target, file);
    for (const args of [[], ["--all", "--yes"]]) {
      const res = await logout(...args);
      expect(res.code).toBe(1);
      expect(res.stdout).not.toContain("Removed");
      expect(res.stderr).toContain(file);
      expect(existsSync(target)).toBe(true);
      expect(accounts()).toEqual([ACCOUNT]);
    }
  });

  // The recorded backend does not prove that the token is absent from credentials.json.
  it.each(["keychain", "unknown"] as const)(
    "--all keeps an account with backend %s while credentials.json cannot be removed",
    async (backend) => {
      if (process.platform === "win32") return;
      const { dir, kc, mgr, logout, accounts, file } = setup();
      mgr.saveToInsecureFile(ACCOUNT, TOKEN);
      const target = join(dir, "real.json");
      writeFileSync(target, readFileSync(file), { mode: 0o600 });
      rmSync(file);
      symlinkSync(target, file);
      if (backend === "keychain") {
        // The migration stores the token in the keychain but cannot delete the old copy.
        await mgr.saveToKeychain(ACCOUNT, TOKEN);
      } else {
        // Metadata written before the backend was recorded.
        const path = join(dir, "config.json");
        const config = JSON.parse(readFileSync(path, "utf8"));
        delete config.accounts[ACCOUNT].credentialBackend;
        writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
      }
      expect(mgr.loadConfig().config.accounts[ACCOUNT]?.credentialBackend).toBe(
        backend === "keychain" ? "keychain" : undefined,
      );

      const res = await logout("--all", "--yes");
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(file);
      expect(res.stderr).not.toContain(TOKEN);
      expect(kc.entries.size).toBe(0);
      expect(readFileSync(target, "utf8")).toContain(TOKEN);
      expect(accounts()).toEqual([ACCOUNT]);

      // Once the file can be removed, the same command finishes the job.
      rmSync(file);
      writeFileSync(file, readFileSync(target), { mode: 0o600 });
      expect((await logout("--all", "--yes")).code).toBe(0);
      expect(existsSync(file)).toBe(false);
      expect(accounts()).toEqual([]);
    },
  );

  it("an account entry without a stored credential is not reported as a removed credential", async () => {
    const { mgr, logout, accounts } = setup();
    mgr.updateConfig((cfg, now) => upsertAccountInConfig(cfg, ACCOUNT, { now }));
    const res = await logout();
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("No stored deploy credentials found.\n");
    expect(accounts()).toEqual([]);
  });
});

describe("eligibility-aware instance discovery (B6)", () => {
  it("separates complete instances, partial instances, and bucket-only PoC stacks", async () => {
    const cf = new FakeCloudflare();
    const complete = instanceNames("hapsu-prod");
    const partial = instanceNames("hapsu-dev");
    addBucket(cf, complete.bucket);
    addWorker(cf, complete.worker.ingest);
    addWorker(cf, complete.worker.mcp);
    addWorker(cf, complete.worker.jobs);
    // Partial: bucket + ingest only
    addBucket(cf, partial.bucket);
    addWorker(cf, partial.worker.ingest);
    // PoC bucket-only stack matching INSTANCE_RE (unverified until data token reads marker)
    addBucket(cf, "hapsu-p2999999", true);
    // Unmarked Worker with matching name shape is NOT discovered (§3.3)
    cf.workers.set("hapsu-unmarked-ingest", { secrets: {}, config: {}, workersDev: true });

    const api = new CloudflareApi(TOKEN, ACCOUNT, cf.fetch);
    const all = await discoverAccountInstances(api);
    expect(all).toEqual([
      {
        name: "hapsu-dev",
        workers: { ingest: true, mcp: false, jobs: false },
        bucket: true,
        partial: true,
        unverified: false,
      },
      {
        name: "hapsu-p2999999",
        workers: { ingest: false, mcp: false, jobs: false },
        bucket: true,
        partial: true,
        unverified: true,
      },
      {
        name: "hapsu-prod",
        workers: { ingest: true, mcp: true, jobs: true },
        bucket: true,
        partial: false,
        unverified: false,
      },
    ]);

    expect(
      filterEligibleInstances(all, { kind: "workers", required: ["ingest", "mcp", "jobs"] }).map(
        (c) => c.name,
      ),
    ).toEqual(["hapsu-prod"]);
    expect(
      filterEligibleInstances(all, { kind: "workers", required: ["jobs"] }).map((c) => c.name),
    ).toEqual(["hapsu-prod"]);
    expect(
      filterEligibleInstances(all, { kind: "workers", required: ["ingest"] }).map((c) => c.name),
    ).toEqual(["hapsu-dev", "hapsu-prod"]);
  });

  it("tolerates 403 and 10042 (R2 not enabled) on listBuckets()", async () => {
    const cf = new FakeCloudflare();
    const complete = instanceNames("hapsu-prod");
    addWorker(cf, complete.worker.jobs, false);

    const fetch10042: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/r2/buckets")) {
        return new Response(
          JSON.stringify({ success: false, errors: [{ code: 10042, message: "R2 not enabled" }] }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      }
      return cf.fetch(input, init);
    };
    const api = new CloudflareApi(TOKEN, ACCOUNT, fetch10042);
    const all = await discoverAccountInstances(api);
    expect(all.map((c) => c.name)).toEqual(["hapsu-prod"]);
  });

  it("refuses non-interactive auto-select on mutating commands even with 1 eligible instance", async () => {
    const cf = new FakeCloudflare();
    const inst = instanceNames("hapsu-prod");
    addBucket(cf, inst.bucket);
    addWorker(cf, inst.worker.ingest);
    addWorker(cf, inst.worker.mcp);
    addWorker(cf, inst.worker.jobs);

    const api = new CloudflareApi(TOKEN, ACCOUNT, cf.fetch);
    const { io } = fakeIo();
    await expect(
      resolveInstance({
        command: "hapsu upgrade",
        api,
        eligibility: { kind: "workers", required: ["ingest", "mcp", "jobs"] },
        allowNonInteractiveAutoSelect: false,
        allowDefaultPreselect: true,
        nonInteractive: true,
        io,
      }),
    ).rejects.toThrow(/requires an explicit --name/);

    const readOnly = await resolveInstance({
      command: "hapsu status",
      api,
      eligibility: { kind: "any" },
      allowNonInteractiveAutoSelect: true,
      allowDefaultPreselect: true,
      nonInteractive: true,
      io,
    });
    expect(readOnly.name).toBe("hapsu-prod");
    expect(readOnly.source).toBe("auto");
  });
});

describe("auth-resolver & hapsu auth CLI (B1–B5)", () => {
  it("B1: scrubs stored keychain token from top-level main() errors", async () => {
    const dir = makeTempDir();
    const kc = new MemoryKeychain("macOS Keychain");
    const secretToken = "cf_secret_stored_keychain_token_999999";
    const mgr = new StoredAuthManager({ env: {}, keychain: kc, configDir: dir, now: () => NOW });
    await mgr.saveToKeychain(ACCOUNT, secretToken, { accountName: "Acme" });

    // Fetch returns a 200 payload whose body breaks JSON parsing or triggers an error outside
    // CloudflareApi's own error scrubber, proving main()'s root Redactor scrubs stored tokens.
    const leakingFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/tokens/verify")) {
        return new Response(JSON.stringify({ success: true, result: { status: "active" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/workers/scripts")) {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ id: "hapsu-prod-ingest" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`upstream boom with raw token ${secretToken} and account ${ACCOUNT}`);
    };

    const res = await run(["status"], {
      fetch: leakingFetch,
      cf: { keychain: kc, configDir: dir },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).not.toContain(secretToken);
    expect(res.stderr).not.toContain(ACCOUNT);
  });

  it("B1 (direct): error thrown outside CloudflareApi containing stored token is scrubbed to <deploy>", async () => {
    const dir = makeTempDir();
    const kc = new MemoryKeychain("macOS Keychain");
    const secretToken = "cf_secret_stored_keychain_token_777777";
    const mgr = new StoredAuthManager({ env: {}, keychain: kc, configDir: dir, now: () => NOW });
    await mgr.saveToKeychain(ACCOUNT, secretToken, { accountName: "Acme" });

    const { io, err } = fakeIo({
      fetch: async () =>
        new Response(JSON.stringify({ success: true, result: { status: "active" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      cf: { keychain: kc, configDir: dir },
    });
    const rootRedactor = new Redactor();
    const wrapped = rootRedactor.wrap(io);
    const resolved = await resolveDeployAuth({
      io: wrapped,
      nonInteractive: true,
      command: "hapsu status",
    });
    expect(resolved.tokens.deploy).toBe(secretToken);
    // Simulate main()'s top-level catch printing an error carrying the late-loaded token
    wrapped.stderr(`error: unexpected failure with ${secretToken} on ${ACCOUNT}\n`);
    const output = err.join("");
    expect(output).not.toContain(secretToken);
    expect(output).not.toContain(ACCOUNT);
    expect(output).toContain("<deploy>");
    expect(output).toContain("<account>");
  });

  it("B2: auth login --with-token rejects narrow tokens missing full deploy permissions", async () => {
    const dir = makeTempDir();
    const kc = new MemoryKeychain("macOS Keychain");
    const cf = new FakeCloudflare();
    const narrowToken = "narrow_import_only_token_1234567890";
    cf.tokens.add(narrowToken);
    // Reject R2/Pipelines probes with 403 while Workers Scripts succeeds
    const narrowFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/pipelines/")) {
        return new Response(
          JSON.stringify({ success: false, errors: [{ code: 10000, message: "Forbidden" }] }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      }
      return cf.fetch(input, init);
    };

    const res = await run(["auth", "login", "--with-token"], {
      stdin: `${narrowToken}\n`,
      fetch: narrowFetch,
      cf: { keychain: kc, configDir: dir },
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("Only a full Deploy token can be stored");
    expect(kc.entries.size).toBe(0);
  });

  it("B3: 403 on a specific endpoint does not trigger revocation; unreachable preserves stored state", async () => {
    const dir = makeTempDir();
    const kc = new MemoryKeychain("macOS Keychain");
    const mgr = new StoredAuthManager({ env: {}, keychain: kc, configDir: dir, now: () => NOW });
    await mgr.saveToKeychain(ACCOUNT, TOKEN, { accountName: "Acme" });

    // Network unreachable on verify -> must NOT delete or mark revoked
    const offlineFetch: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    const { io } = fakeIo({ fetch: offlineFetch, cf: { keychain: kc, configDir: dir } });
    const resolved = await resolveDeployAuth({
      io,
      nonInteractive: true,
      command: "hapsu status",
    });
    expect(resolved.tokens.deploy).toBe(TOKEN);
    expect(kc.entries.get(ACCOUNT)).toBe(TOKEN);
  });

  it("B3: revoked stored token emits --single-token rotation warning when recorded", async () => {
    const dir = makeTempDir();
    const kc = new MemoryKeychain("macOS Keychain");
    const mgr = new StoredAuthManager({ env: {}, keychain: kc, configDir: dir, now: () => NOW });
    await mgr.saveToKeychain(ACCOUNT, TOKEN, {
      accountName: "Acme",
      addSingleTokenInstance: "hapsu-eval123456",
    });

    const revokedFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ success: true, result: { status: "expired" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    const res = await run(["status", "--name", "hapsu-eval123456"], {
      fetch: revokedFetch,
      cf: { keychain: kc, configDir: dir },
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("--single-token");
    expect(res.stderr).toContain("hapsu-eval123456");
    // #331: config.json does not say which token an instance got, so the warning is qualified.
    expect(res.stderr).toContain(SINGLE_TOKEN_WARNING("hapsu-eval123456"));
    expect(SINGLE_TOKEN_RUNBOOK_URL).toBe(
      "https://kmsbernard.github.io/hapsu/operate/upgrades-and-rotation/#4-r2-data--catalog-token-hapsu_data_token--multi-location-update",
    );
    expect(res.stderr).not.toContain("hapsu init --name");
  });

  // #331 false positives: init recorded --single-token, but the saved token is not (all) what the
  // Workers hold. The warning must stay qualified rather than claim every place holds it.
  it.each([
    {
      setup: "saved deploy token with a separate HAPSU_SQL_TOKEN",
      env: { HAPSU_SQL_TOKEN: SQL_TOKEN },
      jobs: TOKEN,
      mcp: SQL_TOKEN,
    },
    {
      setup: "a different CLOUDFLARE_API_TOKEN at init",
      env: { CLOUDFLARE_API_TOKEN: DATA_TOKEN },
      jobs: DATA_TOKEN,
      mcp: DATA_TOKEN,
    },
  ])("B3: --single-token warning stays qualified after init with $setup", async (row) => {
    const dir = makeTempDir();
    const kc = new MemoryKeychain("macOS Keychain");
    const mgr = new StoredAuthManager({ env: {}, keychain: kc, configDir: dir, now: () => NOW });
    await mgr.saveToKeychain(ACCOUNT, TOKEN, { accountName: "Acme" });
    const cf = new FakeCloudflare();
    const name = "hapsu-t1abc123";
    const names = instanceNames(name);
    let counter = 0;
    const init = await run(["init", "--name", name, "--single-token"], {
      env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, ...row.env },
      fetch: cf.fetch,
      cf: {
        keychain: kc,
        configDir: dir,
        wrangler: () => cf.wrangler(),
        dockerAvailable: async () => true,
        randomBytes: (n) => Uint8Array.from({ length: n }, () => (counter++ * 37 + 11) % 256),
        cwd: REPO,
        s3Endpoint: S3,
      },
    });
    expect(init.code, init.stderr).toBe(0);
    expect(cf.workers.get(names.worker.jobs)?.secrets.HAPSU_CATALOG_TOKEN).toBe(row.jobs);
    expect(cf.workers.get(names.worker.mcp)?.secrets.BASIN_SQL_TOKEN).toBe(row.mcp);
    expect(
      loadConfig({}, { overrideDir: dir }).config.accounts[ACCOUNT]?.singleTokenInstances,
    ).toEqual([name]);

    const revokedFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ success: true, result: { status: "expired" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const res = await run(["status", "--name", name], {
      fetch: revokedFetch,
      cf: { keychain: kc, configDir: dir },
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(SINGLE_TOKEN_WARNING(name));
    expect(res.stderr).not.toContain("hapsu init --name");
  });

  it("B4: refuses non-interactive teardown with stored credentials, allows env token", async () => {
    const dir = makeTempDir();
    const kc = new MemoryKeychain("macOS Keychain");
    const cf = new FakeCloudflare();
    const mgr = new StoredAuthManager({ env: {}, keychain: kc, configDir: dir, now: () => NOW });
    await mgr.saveToKeychain(ACCOUNT, TOKEN, { accountName: "Acme" });

    // Non-interactive teardown with stored keychain token -> refused!
    const blocked = await run(["teardown", "--yes", "--name", "hapsu-prod"], {
      fetch: cf.fetch,
      cf: { keychain: kc, configDir: dir },
    });
    expect(blocked.code).toBe(2);
    expect(blocked.stderr).toContain(
      "refusing non-interactive hapsu teardown with stored credentials",
    );

    // Non-interactive --dry-run IS allowed (read-only)
    const dryRun = await run(["teardown", "--dry-run", "--name", "hapsu-prod"], {
      fetch: cf.fetch,
      cf: { keychain: kc, configDir: dir, wrangler: () => cf.wrangler() },
    });
    expect(dryRun.code).toBe(0);

    // Non-interactive teardown WITH env CLOUDFLARE_API_TOKEN is allowed
    const withEnv = await run(["teardown", "--yes", "--name", "hapsu-prod"], {
      env: { CLOUDFLARE_API_TOKEN: TOKEN },
      fetch: cf.fetch,
      cf: { keychain: kc, configDir: dir, wrangler: () => cf.wrangler() },
    });
    expect(withEnv.code).toBe(0);
  });

  it("env controls: HAPSU_NO_STORED_AUTH=1 and CI=true skip stored auth; HAPSU_USE_STORED_AUTH=1 opts in", async () => {
    expect(isStoredAuthDisabled({ HAPSU_NO_STORED_AUTH: "1" })).toBe(true);
    expect(isStoredAuthBlockedByCi({ CI: "true" })).toBe(true);
    expect(isStoredAuthBlockedByCi({ CI: "true", HAPSU_USE_STORED_AUTH: "1" })).toBe(false);

    const dir = makeTempDir();
    const kc = new MemoryKeychain("macOS Keychain");
    const cf = new FakeCloudflare();
    const mgr = new StoredAuthManager({ env: {}, keychain: kc, configDir: dir, now: () => NOW });
    await mgr.saveToKeychain(ACCOUNT, TOKEN, { accountName: "Acme" });

    const inCi = await run(["status", "--name", "hapsu-prod"], {
      env: { CI: "true" },
      fetch: cf.fetch,
      cf: { keychain: kc, configDir: dir },
    });
    expect(inCi.code).toBe(2);
    expect(inCi.stderr).toContain("stored credentials skipped in CI");

    const optedIn = await run(["status", "--name", "hapsu-prod", "--json"], {
      env: { CI: "true", HAPSU_USE_STORED_AUTH: "1" },
      fetch: cf.fetch,
      cf: { keychain: kc, configDir: dir },
    });
    expect(optedIn.code).toBe(1); // incomplete instance, but auth succeeded!
    const parsed = JSON.parse(optedIn.stdout) as { auth_source?: string };
    expect(parsed.auth_source).toBe("keychain");
  });

  it("full hapsu auth login -> status --json -> hapsu status (auto-discover) -> auth logout lifecycle", async () => {
    const dir = makeTempDir();
    const kc = new MemoryKeychain("macOS Keychain");
    const cf = new FakeCloudflare();
    const inst = instanceNames("hapsu-prod");
    addBucket(cf, inst.bucket);
    addWorker(cf, inst.worker.ingest);

    // 1. login --with-token
    const login = await run(["auth", "login", "--with-token"], {
      stdin: `${TOKEN}\n`,
      fetch: cf.fetch,
      cf: { keychain: kc, configDir: dir },
    });
    expect(login.code).toBe(0);
    expect(login.stdout).toContain("Saved deploy token");
    expect(kc.entries.get(ACCOUNT)).toBe(TOKEN);

    // 2. status --json (never prints raw token or full account ID)
    const statusAuth = await run(["auth", "status", "--json"], {
      fetch: cf.fetch,
      cf: { keychain: kc, configDir: dir },
    });
    expect(statusAuth.code).toBe(0);
    expect(statusAuth.stdout).not.toContain(TOKEN);
    expect(statusAuth.stdout).not.toContain(ACCOUNT);
    const json = JSON.parse(statusAuth.stdout) as {
      ok: boolean;
      active_source: string;
      account_id_short: string;
      token_status: string;
    };
    expect(json.ok).toBe(true);
    expect(json.active_source).toBe("keychain");
    expect(json.account_id_short).toBe(formatShortAccountId(ACCOUNT));
    expect(json.token_status).toBe("active");

    // 3. hapsu status without --name or env token -> auto-discovers hapsu-prod!
    const instStatus = await run(["status", "--json"], {
      fetch: cf.fetch,
      cf: { keychain: kc, configDir: dir },
    });
    expect(instStatus.stderr).toContain("Auth: macOS Keychain");
    expect(instStatus.stderr).toContain("Using instance hapsu-prod");
    const instJson = JSON.parse(instStatus.stdout) as { instance: string; auth_source: string };
    expect(instJson.instance).toBe("hapsu-prod");
    expect(instJson.auth_source).toBe("keychain");

    // 4. auth logout --all -> removes keychain entry and prints Cloudflare revoke reminder
    const logout = await run(["auth", "logout", "--all"], {
      fetch: cf.fetch,
      cf: { keychain: kc, configDir: dir },
    });
    expect(logout.code).toBe(0);
    expect(logout.stdout).toContain("does not revoke the API token at Cloudflare");
    expect(kc.entries.size).toBe(0);

    // 5. auth status after logout exits 1
    const afterLogout = await run(["auth", "status", "--json"], {
      fetch: cf.fetch,
      cf: { keychain: kc, configDir: dir },
    });
    expect(afterLogout.code).toBe(1);
    expect(JSON.parse(afterLogout.stdout).active_source).toBe("none");
  });

  it("supports explicit --insecure-storage on POSIX and flags it in auth status", async () => {
    if (process.platform === "win32") return;
    const dir = makeTempDir();
    chmodSync(dir, 0o700);
    const kc = new MemoryKeychain("Linux Secret Service");
    kc.probeResult = { ok: false, kind: "unavailable", detail: "no D-Bus" };
    const cf = new FakeCloudflare();

    const login = await run(["auth", "login", "--with-token", "--insecure-storage"], {
      stdin: `${TOKEN}\n`,
      fetch: cf.fetch,
      cf: { keychain: kc, configDir: dir, platform: "linux" },
    });
    expect(login.code).toBe(0);
    expect(login.stderr).toContain("unencrypted on disk");
    expect(existsSync(join(dir, "credentials.json"))).toBe(true);

    const st = await run(["auth", "status", "--json"], {
      fetch: cf.fetch,
      cf: { keychain: kc, configDir: dir, platform: "linux" },
    });
    expect(st.code).toBe(0);
    const parsed = JSON.parse(st.stdout) as { active_source: string; insecure_storage: boolean };
    expect(parsed.active_source).toBe("insecure-file");
    expect(parsed.insecure_storage).toBe(true);
  });

  it("warns when env CLOUDFLARE_API_TOKEN resolves to a different account than saved default", async () => {
    const dir = makeTempDir();
    const kc = new MemoryKeychain("macOS Keychain");
    const otherAccount = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const mgr = new StoredAuthManager({ env: {}, keychain: kc, configDir: dir, now: () => NOW });
    await mgr.saveToKeychain(otherAccount, "other_account_token_1234567890", {
      accountName: "Personal",
    });

    const cf = new FakeCloudflare();
    const res = await run(["status", "--name", "hapsu-prod"], {
      env: { CLOUDFLARE_API_TOKEN: TOKEN },
      fetch: cf.fetch,
      cf: { keychain: kc, configDir: dir },
    });
    // F11: the saved account's name (Cloudflare's default carries the login email) is not shown.
    expect(res.stderr).toContain("overrides saved token for account bbbbbb...bbbb");
    expect(res.stderr).toContain("differs from saved default account bbbbbb...bbbb");
    expect(res.stderr).not.toContain("Personal");
  });

  it("Redactor unit check: scrubs stored values registered after wrap()", () => {
    const out: string[] = [];
    const r = new Redactor();
    const { io } = fakeIo();
    const wrapped = r.wrap({ ...io, stderr: (t) => out.push(t) });
    expect(wrapped.redactor).toBe(r);
    wrapped.redactor?.add("deploy", "late_loaded_secret_token_abc123");
    wrapped.stderr("oops late_loaded_secret_token_abc123 leaked");
    expect(out.join("")).toBe("oops <deploy> leaked");
  });

  it("instance picker preselects only the default instance, never for teardown, and Enter on 'Choose' re-asks (F10)", async () => {
    const cf = new FakeCloudflare();
    for (const name of ["hapsu-alpha", "hapsu-prod"]) {
      const n = instanceNames(name);
      addBucket(cf, n.bucket);
      addWorker(cf, n.worker.ingest);
      addWorker(cf, n.worker.mcp);
      addWorker(cf, n.worker.jobs);
    }
    const api = new CloudflareApi(TOKEN, ACCOUNT, cf.fetch);
    const { io } = fakeIo({ interactive: true });

    type Seen = { initial: string | undefined; first: string; labels: string[] };
    const stub = (answers: (string | undefined)[]) => {
      const seen: Seen[] = [];
      const ui: WizardUi = {
        intro() {},
        outro() {},
        info() {},
        step() {},
        warn() {},
        error() {},
        success() {},
        note() {},
        link() {},
        cancel() {},
        spinner: () => ({ stop() {}, error() {}, cancel() {} }),
        async waitForCondition() {
          return { kind: "cancelled" as const };
        },
        async text() {
          return "";
        },
        async password() {
          return "";
        },
        async confirm() {
          return true;
        },
        async select<T>(opts: {
          initialValue?: T;
          options: readonly { value: T; label: string }[];
        }): Promise<T> {
          const first = opts.options[0] as { value: T; label: string };
          seen.push({
            initial: opts.initialValue as string | undefined,
            first: first.value as string,
            labels: opts.options.map((o) => o.label),
          });
          // undefined = the user presses Enter on the highlighted row.
          const answer = answers.shift();
          return (answer ?? opts.initialValue ?? first.value) as T;
        },
      };
      return { ui, seen };
    };
    const pick = (
      command: string,
      ui: WizardUi,
      opts: { teardown?: boolean; defaultInstance?: string } = {},
    ) =>
      resolveInstance({
        command,
        api,
        eligibility: { kind: "any" },
        allowNonInteractiveAutoSelect: !opts.teardown,
        allowDefaultPreselect: !opts.teardown,
        ...(opts.defaultInstance ? { defaultInstance: opts.defaultInstance } : {}),
        nonInteractive: false,
        ui,
        io,
      });

    // 1. The default (last set up from this machine) is a candidate: first and preselected.
    const withDefault = stub([undefined]);
    const a = await pick("hapsu snippets", withDefault.ui, { defaultInstance: "hapsu-prod" });
    expect(a.name).toBe("hapsu-prod");
    expect(withDefault.seen).toEqual([
      { initial: "hapsu-prod", first: "hapsu-prod", labels: ["hapsu-prod", "hapsu-alpha"] },
    ]);

    // 2. No default: the first row is "Choose an instance"; Enter on it asks again.
    const noDefault = stub([undefined, "hapsu-alpha"]);
    const b = await pick("hapsu snippets", noDefault.ui);
    expect(b.name).toBe("hapsu-alpha");
    expect(noDefault.seen).toHaveLength(2);
    for (const seen of noDefault.seen) {
      expect(seen.initial).toBeUndefined();
      expect(seen.first).toBe("");
      expect(seen.labels[0]).toBe("Choose an instance (arrow keys, then Enter)");
    }

    // 3. Teardown never preselects, even with a default; Enter on "Choose" asks again.
    const teardown = stub([undefined, undefined, "hapsu-prod"]);
    const c = await pick("hapsu teardown", teardown.ui, {
      teardown: true,
      defaultInstance: "hapsu-prod",
    });
    expect(c.name).toBe("hapsu-prod");
    expect(teardown.seen).toHaveLength(3);
    expect(teardown.seen.every((x) => x.initial === undefined && x.first === "")).toBe(true);
  });

  it("teardown removes deleted instance from config.json defaultInstance", async () => {
    const dir = makeTempDir();
    const kc = new MemoryKeychain("macOS Keychain");
    const cf = new FakeCloudflare();
    const inst = instanceNames("hapsu-prod");
    addBucket(cf, inst.bucket, true);
    addWorker(cf, inst.worker.ingest);
    const mgr = new StoredAuthManager({ env: {}, keychain: kc, configDir: dir, now: () => NOW });
    await mgr.saveToKeychain(ACCOUNT, TOKEN, {
      accountName: "Acme",
      defaultInstance: "hapsu-prod",
      addSingleTokenInstance: "hapsu-prod",
    });

    const res = await run(["teardown", "--yes", "--name", "hapsu-prod"], {
      env: { CLOUDFLARE_API_TOKEN: TOKEN },
      fetch: cf.fetch,
      cf: { keychain: kc, configDir: dir, wrangler: () => cf.wrangler(), s3Endpoint: S3 },
    });
    expect(res.code).toBe(0);

    const after = loadConfig({}, { overrideDir: dir }).config.accounts[ACCOUNT];
    expect(after?.defaultInstance).toBeUndefined();
    expect(after?.singleTokenInstances).toBeUndefined();
  });

  it("B3 regression: HTTP 503/429 from /tokens/verify maps to unreachable, NOT revoked", async () => {
    const dir = makeTempDir();
    const kc = new MemoryKeychain("macOS Keychain");
    const mgr = new StoredAuthManager({ env: {}, keychain: kc, configDir: dir, now: () => NOW });
    await mgr.saveToKeychain(ACCOUNT, TOKEN, { accountName: "Acme" });

    for (const status of [500, 503, 429]) {
      const fetchErr: typeof fetch = async () =>
        new Response(
          JSON.stringify({ success: false, errors: [{ code: 1000, message: "busy" }] }),
          {
            status,
            headers: { "content-type": "application/json" },
          },
        );
      const { io } = fakeIo({ fetch: fetchErr, cf: { keychain: kc, configDir: dir } });
      const resolved = await resolveDeployAuth({
        io,
        nonInteractive: true,
        command: "hapsu status",
      });
      expect(resolved.tokens.deploy).toBe(TOKEN);
      expect(kc.entries.get(ACCOUNT)).toBe(TOKEN);
    }
  });

  it("enforces auth logout HAPSU_NO_STORED_AUTH, orphan-sweep guard, and --with-token TTY rejection", async () => {
    const dir = makeTempDir();
    const kc = new MemoryKeychain("macOS Keychain");

    const disabledLogout = await run(["auth", "logout"], {
      env: { HAPSU_NO_STORED_AUTH: "1" },
      cf: { keychain: kc, configDir: dir },
    });
    expect(disabledLogout.code).toBe(2);
    expect(disabledLogout.stderr).toContain("HAPSU_NO_STORED_AUTH=1");

    // Orphaned keychain entry with empty config.json -> requires --all --yes non-interactively
    kc.entries.set(ACCOUNT, TOKEN);
    const orphanBlocked = await run(["auth", "logout"], {
      cf: { keychain: kc, configDir: dir },
    });
    expect(orphanBlocked.code).toBe(2);
    expect(orphanBlocked.stderr).toContain("orphaned stored credentials");
    expect(kc.entries.get(ACCOUNT)).toBe(TOKEN);

    // --with-token refused on TTY (would echo typed token)
    const ttyWithToken = await run(["auth", "login", "--with-token"], {
      interactive: true,
      cf: { keychain: kc, configDir: dir },
    });
    expect(ttyWithToken.code).toBe(2);
    expect(ttyWithToken.stderr).toContain("would echo");
  });

  it("isInsideGitWorkTree catches symlinks pointing into a git repository", () => {
    if (process.platform === "win32") return;
    const base = makeTempDir();
    const repo = join(base, "myrepo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const link = join(base, "sneaky-link");
    symlinkSync(repo, link);
    expect(isInsideGitWorkTree(join(link, "subdir"))).toBe(true);
  });

  it("hapsu import posthog reuses stored deploy token when env token is unset", async () => {
    const dir = makeTempDir();
    const kc = new MemoryKeychain("macOS Keychain");
    const cf = new FakeCloudflare();
    const inst = instanceNames("hapsu-prod");
    addBucket(cf, inst.bucket);
    addWorker(cf, inst.worker.ingest);
    addWorker(cf, inst.worker.mcp);
    addWorker(cf, inst.worker.jobs, false);
    const mgr = new StoredAuthManager({ env: {}, keychain: kc, configDir: dir, now: () => NOW });
    await mgr.saveToKeychain(ACCOUNT, TOKEN, { accountName: "Acme" });

    // `hapsu import posthog --cleanup-secret --json` needs ONLY Cloudflare auth + jobs worker!
    const res = await run(["import", "posthog", "--cleanup-secret", "--json"], {
      fetch: cf.fetch,
      cf: { keychain: kc, configDir: dir },
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("Auth: macOS Keychain");
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: true, instance: "hapsu-prod" });
  });
});
