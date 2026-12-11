import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { fallbackTeardownTarget, teardownNameDecision } from "../src/cf/instance-guard.ts";
import type { CfDeps } from "../src/io.ts";
import {
  CF_ACCOUNT,
  DATA_TOKEN,
  DEPLOY_TOKEN,
  FakeCloudflare,
  SQL_TOKEN,
} from "./fake-cloudflare.ts";
import { type FakeIoOptions, run } from "./helpers.ts";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const VALID = "hapsu-t1abc123";
/** One name in the current form and one in the older, longer form. */
const PROTECTED = ["hapsu-prod", "hapsu-p6-abc123"];

function env(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
    HAPSU_DATA_TOKEN: DATA_TOKEN,
    HAPSU_SQL_TOKEN: SQL_TOKEN,
    HAPSU_PROTECTED_INSTANCES: PROTECTED.join(","),
    ...extra,
  };
}

function networkBomb(): { fetch: typeof fetch; called: () => boolean } {
  let hits = 0;
  return {
    called: () => hits > 0,
    fetch: () => {
      hits += 1;
      return Promise.reject(new Error("network must not be called"));
    },
  };
}

function baseDeps(extra: Partial<CfDeps> = {}): CfDeps {
  return {
    wrangler: () => {
      throw new Error("wrangler must not be called");
    },
    dockerAvailable: async () => true,
    randomBytes: (n) => new Uint8Array(n),
    cwd: REPO,
    ...extra,
  };
}

function runCf(argv: string[], options: FakeIoOptions & { deps?: Partial<CfDeps> } = {}) {
  return run(argv, {
    env: env(),
    fetch: networkBomb().fetch,
    ...options,
    cf: baseDeps(options.deps),
  });
}

function withFake(fake: FakeCloudflare, extra: Partial<CfDeps> = {}): Partial<CfDeps> {
  return { wrangler: () => fake.wrangler(), ...extra };
}

function seedInstance(fake: FakeCloudflare, name: string): void {
  for (const app of ["ingest", "mcp", "jobs"] as const) {
    fake.workers.set(`${name}-${app}`, {
      secrets: {},
      config: { vars: { HAPSU_INSTANCE: name } },
      workersDev: app !== "jobs",
    });
  }
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("init and upgrade refuse protected and invalid names", () => {
  it.each(PROTECTED)("init --name %s makes no network call", async (name) => {
    const bomb = networkBomb();
    const res = await runCf(["init", "--name", name, "--dry-run"], { fetch: bomb.fetch });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("listed in HAPSU_PROTECTED_INSTANCES");
    expect(res.stderr).toContain(`refusing to init "${name}"`);
    expect(res.prompts).toEqual([]);
    expect(bomb.called()).toBe(false);
  });

  it.each(PROTECTED)("upgrade --name %s makes no network call", async (name) => {
    const bomb = networkBomb();
    const res = await runCf(["upgrade", "--name", name, "--dry-run", "--json"], {
      fetch: bomb.fetch,
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("listed in HAPSU_PROTECTED_INSTANCES");
    expect(res.stderr).toContain(`refusing to upgrade "${name}"`);
    expect(res.prompts).toEqual([]);
    expect(bomb.called()).toBe(false);
  });

  it.each(["init", "upgrade"] as const)(
    "%s refuses an invalid name before any network call",
    async (command) => {
      const bomb = networkBomb();
      const res = await runCf([command, "--name", "events_stream"], { fetch: bomb.fetch });
      expect(res.code).toBe(2);
      expect(res.stderr).toContain('refusing instance name "events_stream"');
      expect(res.prompts).toEqual([]);
      expect(bomb.called()).toBe(false);
    },
  );

  it("interactive init --name of a protected instance does not prompt", async () => {
    const bomb = networkBomb();
    const res = await runCf(["init", "--name", "hapsu-p6-abc123"], {
      interactive: true,
      fetch: bomb.fetch,
      answers: ["should-not-be-asked"],
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("listed in HAPSU_PROTECTED_INSTANCES");
    expect(res.prompts).toEqual([]);
    expect(bomb.called()).toBe(false);
  });

  it("init --label with a reserved label is refused before the wizard", async () => {
    const bomb = networkBomb();
    const res = await runCf(["init", "--label", "ingest"], {
      interactive: true,
      fetch: bomb.fetch,
      answers: ["should-not-be-asked"],
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('"ingest" is reserved');
    expect(res.prompts).toEqual([]);
    expect(bomb.called()).toBe(false);
  });

  it("the interactive label prompt rejects reserved labels before any instance is used", async () => {
    const fake = new FakeCloudflare();
    const res = await runCf(["init"], {
      interactive: true,
      fetch: fake.fetch,
      answers: ["ingest", "valid1", "default", "standard", "n"],
      deps: withFake(fake),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('"ingest" is reserved');
    expect(res.prompts.some((prompt) => prompt.includes("Instance label"))).toBe(true);
    expect(fake.calls).toEqual([]);
    expect(fake.inventory()).toEqual([]);
  });

  it("HAPSU_INSTANCE is not a name source for init or upgrade", async () => {
    const fake = new FakeCloudflare();
    const dry = await runCf(["init", "--label", "demo", "--dry-run"], {
      env: env({ HAPSU_INSTANCE: "hapsu-p6-abc123" }),
      fetch: fake.fetch,
      deps: withFake(fake),
    });
    expect(dry.code).toBe(0);
    expect(dry.stderr).toContain("hapsu init hapsu-demo");
    expect(dry.stderr).not.toContain("hapsu-p6-abc123");

    const bomb = networkBomb();
    const refused = await runCf(["upgrade", "--name", "hapsu-prod"], {
      env: env({ HAPSU_INSTANCE: VALID }),
      fetch: bomb.fetch,
    });
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("listed in HAPSU_PROTECTED_INSTANCES");
    expect(bomb.called()).toBe(false);
  });

  it("a valid name still inits and upgrades", async () => {
    const fake = new FakeCloudflare();
    const created = await runCf(["init", "--name", VALID], {
      fetch: fake.fetch,
      deps: withFake(fake, { s3Endpoint: "https://s3.fake.test" }),
    });
    expect(created.code, created.stderr).toBe(0);
    const upgraded = await runCf(
      ["upgrade", "--name", VALID, "--dry-run", "--verify-timeout", "0"],
      { fetch: fake.fetch, deps: withFake(fake, { s3Endpoint: "https://s3.fake.test" }) },
    );
    expect(upgraded.code, upgraded.stderr).toBe(0);
  });

  it("upgrade never discovers or touches protected old-form instances", async () => {
    const fake = new FakeCloudflare();
    seedInstance(fake, "hapsu-p6-abc123");
    const res = await runCf(["upgrade"], {
      interactive: true,
      fetch: fake.fetch,
      deps: withFake(fake),
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("no eligible Hapsu instance found");
    expect(res.stderr).not.toContain("Using instance");
    expect(res.prompts).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it("upgrade ignores a protected old-form config.json default and still targets a valid instance", async () => {
    const fake = new FakeCloudflare();
    seedInstance(fake, "hapsu-p6-abc123");
    seedInstance(fake, VALID);
    const dir = mkdtempSync(join(tmpdir(), "hapsu-protected-config-"));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        version: 1,
        defaultAccountId: CF_ACCOUNT,
        accounts: {
          [CF_ACCOUNT]: {
            name: "Acme",
            defaultInstance: "hapsu-p6-abc123",
            updatedAt: "2026-12-09T00:00:00.000Z",
          },
        },
      }),
    );
    const allowed = await runCf(["upgrade", "--dry-run", "--verify-timeout", "0"], {
      interactive: true,
      fetch: fake.fetch,
      deps: withFake(fake, { configDir: dir }),
    });
    expect(allowed.code, allowed.stderr).not.toBe(2);
    expect(allowed.stderr).not.toContain("hapsu-p6-abc123");
  });
});

describe("operator-configured protection", () => {
  function configDir(content?: string, mode = 0o600): { dir: string; file: string } {
    const dir = mkdtempSync(join(tmpdir(), "hapsu-protected-"));
    tempDirs.push(dir);
    const file = join(dir, "protected-instances.json");
    if (content !== undefined) {
      writeFileSync(file, content);
      chmodSync(file, mode);
    }
    return { dir, file };
  }
  const list = (...names: string[]) => JSON.stringify({ protectedInstances: names });

  it("protects nothing when neither source is configured", () => {
    const { dir } = configDir();
    expect(teardownNameDecision("hapsu-prod", { env: { HAPSU_CONFIG_DIR: dir } })).toEqual({
      ok: true,
      name: "hapsu-prod",
    });
  });

  it("trims and lowercases the variable and ignores empty tokens", () => {
    const { dir } = configDir();
    const context = {
      env: { HAPSU_CONFIG_DIR: dir, HAPSU_PROTECTED_INSTANCES: " HAPSU-Prod ,, hapsu-a-b-c1 ," },
    };
    for (const name of ["hapsu-prod", " Hapsu-PROD ", "hapsu-a-b-c1"]) {
      expect(teardownNameDecision(name, context)).toMatchObject({ reason: "protected" });
    }
    expect(teardownNameDecision("hapsu-prod2", context).ok).toBe(true);
  });

  it("reads the file from the default config directory", () => {
    const { dir: home } = configDir();
    const dir = join(home, ".config", "hapsu");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "protected-instances.json");
    writeFileSync(file, list("Hapsu-Prod"), { mode: 0o600 });
    const decision = teardownNameDecision("hapsu-prod", {
      env: { HOME: home },
      cf: { platform: "darwin" },
    });
    expect(decision).toMatchObject({ reason: "protected" });
    expect(decision).toHaveProperty("detail", expect.stringContaining(file));
  });

  it("names both sources when both list the instance, and keeps the union", () => {
    const { dir, file } = configDir(list("hapsu-prod", "hapsu-eu"));
    const context = { env: { HAPSU_CONFIG_DIR: dir, HAPSU_PROTECTED_INSTANCES: "hapsu-prod" } };
    expect(teardownNameDecision("hapsu-prod", context)).toHaveProperty(
      "detail",
      `it is a protected instance, listed in HAPSU_PROTECTED_INSTANCES and ${file}`,
    );
    expect(teardownNameDecision("hapsu-eu", context)).toHaveProperty(
      "detail",
      `it is a protected instance, listed in ${file}`,
    );
  });

  it.each(["teardown", "init", "upgrade"])(
    "%s refuses a name from the file before any request",
    async (command) => {
      const { dir, file } = configDir(list("hapsu-prod"));
      const bomb = networkBomb();
      const extra = command === "teardown" ? ["--yes", "--allow-non-disposable"] : ["--dry-run"];
      const res = await runCf([command, "--name", "hapsu-prod", ...extra], {
        // Turning stored credentials off does not turn protection off.
        env: env({ HAPSU_NO_STORED_AUTH: "1", HAPSU_PROTECTED_INSTANCES: undefined }),
        fetch: bomb.fetch,
        deps: { configDir: dir },
      });
      expect(res.code).toBe(2);
      expect(res.stderr).toContain(`listed in ${file}`);
      expect(bomb.called()).toBe(false);
    },
  );

  it.each(PROTECTED)("teardown --name %s from the variable makes no request", async (name) => {
    const bomb = networkBomb();
    const res = await runCf(["teardown", "--name", name, "--yes", "--allow-non-disposable"], {
      fetch: bomb.fetch,
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(`refusing to tear down "${name}"`);
    expect(res.stderr).toContain("listed in HAPSU_PROTECTED_INSTANCES");
    expect(bomb.called()).toBe(false);
  });

  it.each(["teardown", "upgrade"])(
    "interactive %s without --name refuses a discovered protected instance",
    async (command) => {
      const fake = new FakeCloudflare();
      seedInstance(fake, "hapsu-prod");
      const before = fake.inventory();
      const res = await runCf([command], {
        interactive: true,
        fetch: fake.fetch,
        answers: ["hapsu-prod"],
        deps: withFake(fake),
      });
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("listed in HAPSU_PROTECTED_INSTANCES");
      expect(fake.inventory()).toEqual(before);
      expect(fake.calls).toEqual([]);
    },
  );

  it("the interactive init prompt refuses a protected label", async () => {
    const fake = new FakeCloudflare();
    const res = await runCf(["init"], {
      interactive: true,
      fetch: fake.fetch,
      answers: ["prod"],
      deps: withFake(fake),
    });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("listed in HAPSU_PROTECTED_INSTANCES");
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ["empty file", "", 0o600],
    ["invalid JSON", "{", 0o600],
    ["bare array", '["hapsu-prod"]', 0o600],
    ["null", "null", 0o600],
    ["misspelled key", '{"protectedInstance":["hapsu-prod"]}', 0o600],
    ["unknown extra key", '{"protectedInstances":[],"more":["hapsu-prod"]}', 0o600],
    ["label instead of a full name", list("prod"), 0o600],
    ["non-string entry", '{"protectedInstances":[1]}', 0o600],
    ["readable by others", list("hapsu-prod"), 0o644],
  ])("fails closed for every name: %s", async (_case, content, mode) => {
    const { dir, file } = configDir(content, mode);
    const bomb = networkBomb();
    const res = await runCf(["teardown", "--name", VALID, "--yes"], {
      fetch: bomb.fetch,
      deps: { configDir: dir },
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("protected instances could not be checked");
    expect(res.stderr).toContain(file);
    expect(res.stderr).not.toContain("hapsu auth logout");
    expect(bomb.called()).toBe(false);
  });

  it("fails closed on a symbolic link, dangling or not, on every platform", () => {
    const { file: target } = configDir(list("hapsu-prod"));
    for (const to of [target, "/nonexistent/protected-instances.json"]) {
      const { dir, file } = configDir();
      symlinkSync(to, file);
      for (const platform of ["darwin", "linux", "win32"] as const) {
        const context = { env: {}, cf: { configDir: dir, platform } };
        expect(teardownNameDecision(VALID, context)).toMatchObject({
          reason: "unverified",
          detail: expect.stringContaining("symbolic links are not allowed"),
        });
      }
    }
  });

  it("fails closed on a directory in place of the file, and on a file in place of the directory", () => {
    const { dir, file } = configDir();
    mkdirSync(file);
    const blocked = join(dir, "plain");
    writeFileSync(blocked, "");
    for (const configured of [dir, blocked]) {
      expect(teardownNameDecision(VALID, { env: { HAPSU_CONFIG_DIR: configured } })).toMatchObject({
        reason: "unverified",
      });
    }
  });

  it("fails closed on an invalid entry in the variable", () => {
    const { dir } = configDir();
    expect(
      teardownNameDecision(VALID, {
        env: { HAPSU_CONFIG_DIR: dir, HAPSU_PROTECTED_INSTANCES: "prod" },
      }),
    ).toMatchObject({
      reason: "unverified",
      detail: expect.stringContaining("HAPSU_PROTECTED_INSTANCES"),
    });
  });

  it("the CI fallback skips a protected name and throws when protection is unreadable", () => {
    const name = "hapsu-e2eabc123";
    const ok = { env: { HAPSU_CONFIG_DIR: configDir().dir } };
    expect(fallbackTeardownTarget(name, "e2e", ok)).toBe(name);
    const listed = { env: { HAPSU_CONFIG_DIR: configDir(list(name)).dir } };
    expect(fallbackTeardownTarget(name, "e2e", listed)).toBeNull();
    const broken = { env: { HAPSU_CONFIG_DIR: configDir("{").dir } };
    expect(() => fallbackTeardownTarget(name, "e2e", broken)).toThrow("could not be checked");
  });
});
