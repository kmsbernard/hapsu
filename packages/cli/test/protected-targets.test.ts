import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { PROTECTED_INSTANCE_NAMES } from "../src/cf/naming.ts";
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
const VALID = "hapsu-t1-abc123";
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

function env(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
    HAPSU_DATA_TOKEN: DATA_TOKEN,
    HAPSU_SQL_TOKEN: SQL_TOKEN,
    ...extra,
  };
}

function suffixBytes(suffix: string): (n: number) => Uint8Array {
  const values = [...suffix].map((ch) => {
    const index = ALPHABET.indexOf(ch);
    if (index < 0) throw new Error(`suffix character ${ch} is not in the instance alphabet`);
    return index;
  });
  let cursor = 0;
  return (n: number) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = values[cursor++] ?? 0;
    return out;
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
    fake.workers.set(`${name}-${app}`, { secrets: {}, config: {}, workersDev: app !== "jobs" });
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
  it.each(PROTECTED_INSTANCE_NAMES)("init --name %s makes no network call", async (name) => {
    const bomb = networkBomb();
    const res = await runCf(["init", "--name", name, "--dry-run"], { fetch: bomb.fetch });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("protected account resources");
    expect(res.stderr).toContain(`refusing to init "${name}"`);
    expect(res.prompts).toEqual([]);
    expect(bomb.called()).toBe(false);
  });

  it.each(PROTECTED_INSTANCE_NAMES)("upgrade --name %s makes no network call", async (name) => {
    const bomb = networkBomb();
    const res = await runCf(["upgrade", "--name", name, "--dry-run", "--json"], {
      fetch: bomb.fetch,
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("protected account resources");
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
    const res = await runCf(["init", "--name", "hapsu-p6-q1upzm"], {
      interactive: true,
      fetch: bomb.fetch,
      answers: ["should-not-be-asked"],
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("protected account resources");
    expect(res.prompts).toEqual([]);
    expect(bomb.called()).toBe(false);
  });

  it("init --label that would land on a protected name is refused before the wizard", async () => {
    const bomb = networkBomb();
    const res = await runCf(["init", "--label", "p6"], {
      interactive: true,
      fetch: bomb.fetch,
      answers: ["should-not-be-asked"],
      deps: { randomBytes: suffixBytes("q1upzm") },
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('refusing to init "hapsu-p6-q1upzm"');
    expect(res.prompts).toEqual([]);
    expect(bomb.called()).toBe(false);
  });

  it("the interactive label prompt refuses a protected generated name before that instance is used", async () => {
    const fake = new FakeCloudflare();
    const targeted: string[] = [];
    const guardedFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("hapsu-p6-q1upzm") || url.includes("hapsu_p6_q1upzm")) {
        targeted.push(url);
      }
      return fake.fetch(input, init);
    };
    const res = await runCf(["init"], {
      interactive: true,
      fetch: guardedFetch,
      answers: ["p6"],
      deps: withFake(fake, { randomBytes: suffixBytes("q1upzm") }),
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('refusing to init "hapsu-p6-q1upzm"');
    expect(res.prompts.some((prompt) => prompt.includes("Instance label"))).toBe(true);
    expect(res.prompts.some((prompt) => prompt.includes("project_id"))).toBe(false);
    expect(fake.calls).toEqual([]);
    expect(fake.inventory()).toEqual([]);
    expect(targeted).toEqual([]);
  });

  it("HAPSU_INSTANCE is not a name source for init or upgrade", async () => {
    const fake = new FakeCloudflare();
    const dry = await runCf(["init", "--dry-run"], {
      env: env({ HAPSU_INSTANCE: "hapsu-p6-q1upzm" }),
      fetch: fake.fetch,
      deps: withFake(fake),
    });
    expect(dry.code).toBe(0);
    expect(dry.stderr).toMatch(/hapsu init hapsu-cf-[a-z0-9]{6}/);
    expect(dry.stderr).not.toContain("hapsu-p6-q1upzm");

    const bomb = networkBomb();
    const refused = await runCf(["upgrade", "--name", "hapsu-p2-wejnc9"], {
      env: env({ HAPSU_INSTANCE: VALID }),
      fetch: bomb.fetch,
    });
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("protected account resources");
    expect(bomb.called()).toBe(false);
  });

  it("a valid name still inits and upgrades", async () => {
    const fake = new FakeCloudflare();
    const created = await runCf(["init", "--name", VALID], {
      fetch: fake.fetch,
      deps: withFake(fake),
    });
    expect(created.code, created.stderr).toBe(0);
    const upgraded = await runCf(
      ["upgrade", "--name", VALID, "--dry-run", "--verify-timeout", "0"],
      { fetch: fake.fetch, deps: withFake(fake) },
    );
    expect(upgraded.code, upgraded.stderr).toBe(0);
  });

  it("upgrade refuses a discovered protected name before announcing or deploying it", async () => {
    const fake = new FakeCloudflare();
    seedInstance(fake, "hapsu-p6-q1upzm");
    const res = await runCf(["upgrade"], {
      interactive: true,
      fetch: fake.fetch,
      deps: withFake(fake),
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('refusing to upgrade "hapsu-p6-q1upzm"');
    expect(res.stderr).not.toContain("Using instance");
    expect(res.prompts).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it("upgrade refuses the config.json default when the picker accepts it", async () => {
    const fake = new FakeCloudflare();
    seedInstance(fake, "hapsu-p6-q1upzm");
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
            defaultInstance: "hapsu-p6-q1upzm",
            updatedAt: "2026-12-09T00:00:00.000Z",
          },
        },
      }),
    );
    const res = await runCf(["upgrade"], {
      interactive: true,
      fetch: fake.fetch,
      answers: [""],
      deps: withFake(fake, { configDir: dir }),
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('refusing to upgrade "hapsu-p6-q1upzm"');
    expect(res.prompts.some((prompt) => prompt.includes("Select Hapsu instance"))).toBe(true);
    expect(fake.calls).toEqual([]);

    const allowed = await runCf(["upgrade", "--dry-run", "--verify-timeout", "0"], {
      interactive: true,
      fetch: fake.fetch,
      answers: [VALID],
      deps: withFake(fake, { configDir: dir }),
    });
    expect(allowed.code, allowed.stderr).not.toBe(2);
    expect(allowed.stderr).not.toContain("protected account resources");
  });
});
