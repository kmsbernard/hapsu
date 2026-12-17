// `hapsu instances` (issue #335): lists the account's Hapsu instances read-only, from the same
// discovery as the instance picker, and never prints the full account id.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CfDeps } from "../src/io.ts";
import { CF_ACCOUNT, DEPLOY_TOKEN, FakeCloudflare, S3 } from "./fake-cloudflare.ts";
import { type FakeIoOptions, run } from "./helpers.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function cf(fake: FakeCloudflare, argv: string[], options: FakeIoOptions & { dir?: string } = {}) {
  const deps: CfDeps = {
    wrangler: () => fake.wrangler(),
    dockerAvailable: async () => true,
    randomBytes: (n) => new Uint8Array(n),
    cwd: tmpdir(),
    s3Endpoint: S3,
    ...(options.dir ? { configDir: options.dir } : {}),
  };
  return run(argv, {
    env: { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT },
    fetch: fake.fetch,
    ...options,
    cf: deps,
  });
}

function seed(fake: FakeCloudflare, name: string, apps: readonly string[], bucket: boolean) {
  for (const app of apps) {
    fake.workers.set(`${name}-${app}`, {
      secrets: {},
      config: { vars: { HAPSU_INSTANCE: name } },
      workersDev: app !== "jobs",
    });
  }
  if (bucket) fake.buckets.set(name, new Set());
}

/** A config.json whose stored account names the default instance. */
function configWithDefault(defaultInstance: string): string {
  const dir = mkdtempSync(join(tmpdir(), "hapsu-instances-"));
  tempDirs.push(dir);
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      version: 1,
      defaultAccountId: CF_ACCOUNT,
      accounts: {
        [CF_ACCOUNT]: { name: "Acme", defaultInstance, updatedAt: "2026-12-18T00:00:00.000Z" },
      },
    }),
  );
  return dir;
}

/** Complete (default), partial (no jobs), bucket only, and a Worker marked for another name. */
function account() {
  const fake = new FakeCloudflare();
  seed(fake, "hapsu-prod", ["ingest", "mcp", "jobs"], true);
  seed(fake, "hapsu-ci1a2b3c", ["ingest", "mcp"], true);
  seed(fake, "hapsu-stack", [], true);
  fake.workers.set("hapsu-foreign-ingest", {
    secrets: {},
    config: { vars: { HAPSU_INSTANCE: "hapsu-prod" } },
    workersDev: true,
  });
  return fake;
}

describe("hapsu instances", () => {
  it("lists name and state, labels partial and unverified ones, and points to hapsu status", async () => {
    const fake = account();
    const res = await cf(fake, ["instances"], { dir: configWithDefault("hapsu-prod") });
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toBe(
      [
        "Hapsu instances in Acme (012345...cdef):",
        "  NAME            STATE",
        "  hapsu-ci1a2b3c  partial — missing jobs",
        "  hapsu-prod      complete · default",
        "  hapsu-stack     partial — bucket only, unverified",
        "Inspect one: hapsu status --name <instance>",
        "",
      ].join("\n"),
    );
    expect(res.stdout).not.toContain("hapsu-foreign");
  });

  it("--json prints account_id_short and every instance's parts", async () => {
    const fake = account();
    const res = await cf(fake, ["instances", "--json"], { dir: configWithDefault("hapsu-prod") });
    expect(res.code, res.stderr).toBe(0);
    const all = { ingest: true, mcp: true, jobs: true };
    expect(JSON.parse(res.stdout)).toEqual({
      ok: true,
      account_id_short: "012345...cdef",
      instances: [
        {
          name: "hapsu-ci1a2b3c",
          workers: { ingest: true, mcp: true, jobs: false },
          bucket: true,
          partial: true,
          unverified: false,
          default: false,
        },
        {
          name: "hapsu-prod",
          workers: all,
          bucket: true,
          partial: false,
          unverified: false,
          default: true,
        },
        {
          name: "hapsu-stack",
          workers: { ingest: false, mcp: false, jobs: false },
          bucket: true,
          partial: true,
          unverified: true,
          default: false,
        },
      ],
    });
  });

  it.each([[["instances"]], [["instances", "--json"]]])(
    "never prints the full account id (%j)",
    async (argv) => {
      const fake = account();
      const res = await cf(fake, argv, { dir: configWithDefault("hapsu-prod") });
      expect(res.code).toBe(0);
      expect(res.stdout + res.stderr).not.toContain(CF_ACCOUNT);
    },
  );

  it("an empty account says so and changes nothing", async () => {
    const fake = new FakeCloudflare();
    const before = fake.inventory();
    const res = await cf(fake, ["instances"]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toBe(
      "No Hapsu instances in account 012345...cdef. Create one: hapsu init\n",
    );
    expect(fake.inventory()).toEqual(before);
    expect(fake.api.every((c) => c.method === "GET")).toBe(true);
  });

  it("is read-only and needs no --name without a terminal, even with several instances", async () => {
    const fake = account();
    const res = await cf(fake, ["instances"]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("  hapsu-prod      complete\n");
    expect(fake.api.every((c) => c.method === "GET")).toBe(true);
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ["bucket listing denied", "/r2/buckets", "may not list R2 buckets"],
    [
      "a Worker's settings denied",
      "/workers/scripts/hapsu-prod-ingest/settings",
      "the settings of Worker hapsu-prod-ingest could not be read",
    ],
  ])("fails instead of reporting unreadable parts as missing (%s)", async (_, path, message) => {
    const fake = account();
    fake.deny.add(path);
    const res = await cf(fake, ["instances", "--json"]);
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: false });
    expect(res.stderr).toContain(message);
    expect(res.stdout).not.toContain("partial");
  });

  it("R2 not enabled on the account still lists the Workers (there are no buckets)", async () => {
    const fake = account();
    fake.r2Enabled = false;
    const res = await cf(fake, ["instances"]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("hapsu-prod      partial — missing bucket");
  });

  it("the instance picker keeps tolerating a token that may not list buckets", async () => {
    const fake = account();
    fake.deny.add("/r2/buckets");
    const res = await cf(fake, ["status"]);
    // Discovery still ran (and found the several instances) instead of failing.
    expect(res.stderr).toContain("multiple Hapsu instances found");
    expect(res.stderr).not.toContain("may not list R2 buckets");
  });

  it.each([
    [["instances", "--name", "hapsu-prod"], "--name does not apply to hapsu instances"],
    [["instances", "extra"], 'unexpected argument "extra"'],
  ])("%j exits 2", async (argv, message) => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, argv as string[]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(message);
  });

  it("is listed in hapsu --help", async () => {
    const res = await cf(new FakeCloudflare(), ["--help"]);
    expect(res.stdout).toContain("instances");
    expect(res.stdout).toContain("quota");
  });
});
