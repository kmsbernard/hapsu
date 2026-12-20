// `hapsu data-token rotate` (issue #340): writes the data token into both sinks, the jobs and MCP
// Workers and the catalog maintenance credential, then verifies each. Fake Cloudflare only.
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { instanceNames, TABLES } from "../src/cf/naming.ts";
import type { CfDeps } from "../src/io.ts";
import { CF_ACCOUNT, DEPLOY_TOKEN, FakeCloudflare, S3 } from "./fake-cloudflare.ts";
import { type FakeIoOptions, run } from "./helpers.ts";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const NAME = "hapsu-d340abc1";
const N = instanceNames(NAME);
const NEW = "new-token-value-0123456789abcdef";
const NEW_SQL = "new-sql-token-value-0123456789ab";

function cf(fake: FakeCloudflare, argv: string[], env: Record<string, string | undefined>) {
  let counter = 0;
  const deps: CfDeps = {
    wrangler: () => fake.wrangler(),
    dockerAvailable: async () => true,
    randomBytes: (n) => Uint8Array.from({ length: n }, () => (counter++ * 37 + 11) % 256),
    cwd: REPO,
    s3Endpoint: S3,
  };
  const options: FakeIoOptions = {
    fetch: fake.fetch,
    env: { CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT, ...env },
    cf: deps,
  };
  return run(argv, options);
}

/** A --single-token instance made with DEPLOY_TOKEN, and NEW as a valid replacement token. */
async function singleTokenInstance() {
  const fake = new FakeCloudflare();
  const init = await cf(fake, ["init", "--name", NAME, "--single-token"], {
    CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
  });
  expect(init.code).toBe(0);
  fake.tokens.add(NEW);
  fake.tokens.add(NEW_SQL);
  fake.calls.length = 0;
  return fake;
}

const rotate = (
  fake: FakeCloudflare,
  env: Record<string, string | undefined>,
  extra: string[] = [],
) => cf(fake, ["data-token", "rotate", "--name", NAME, ...extra], env);

/** Every stored copy of the token. */
function copies(fake: FakeCloudflare) {
  return {
    sinks: TABLES.map((t) => fake.sinkTokens.get(N.sink[t])),
    jobs: fake.workers.get(N.worker.jobs)?.secrets.HAPSU_CATALOG_TOKEN,
    mcp: fake.workers.get(N.worker.mcp)?.secrets.BASIN_SQL_TOKEN,
    catalog: fake.catalogTokens.get(N.bucket),
  };
}

const writes = (fake: FakeCloudflare) => fake.api.filter((c) => c.method !== "GET");

function expectNoTokenIn(text: string) {
  for (const t of [DEPLOY_TOKEN, NEW, NEW_SQL, CF_ACCOUNT]) expect(text).not.toContain(t);
}

describe("hapsu data-token rotate", () => {
  it("single-token: writes the deploy token into every copy and verifies each", async () => {
    const fake = await singleTokenInstance();
    expect(copies(fake)).toEqual({
      sinks: [DEPLOY_TOKEN, DEPLOY_TOKEN],
      jobs: DEPLOY_TOKEN,
      mcp: DEPLOY_TOKEN,
      catalog: DEPLOY_TOKEN,
    });
    fake.api.length = 0;
    const r = await rotate(fake, { CLOUDFLARE_API_TOKEN: NEW });
    expect(r.stderr).toContain("Verified:");
    expect(r.code).toBe(0);
    expect(copies(fake)).toEqual({ sinks: [NEW, NEW], jobs: NEW, mcp: NEW, catalog: NEW });
    // Each sink was updated in place, then its pipeline moved to the new sink version.
    for (const t of TABLES) expect(fake.sinkVersions.get(N.sink[t])).toBe(2);
    expect(fake.outdatedPipelines.size).toBe(0);
    expect(writes(fake).filter((c) => c.path.endsWith("/update_tables"))).toHaveLength(2);
    // Maintenance stays on with init's settings.
    const cat = fake.catalogs.get(N.bucket);
    expect(cat).toMatchObject({
      compaction: "enabled",
      targetSizeMb: "128",
      snapshot: "enabled",
      age: "1d",
      minSnapshotsToKeep: 5,
    });
    // Verification: credential status, both pipelines, one uncached R2 SQL query with the SQL token.
    expect(
      fake.api.some((c) => c.path.endsWith(`/basin-catalog/${N.bucket}/credential/status`)),
    ).toBe(true);
    expect(fake.sqlQueries).toHaveLength(1);
    expect(fake.sqlQueries[0]?.token).toBe(NEW);
    expect(fake.sqlQueries[0]?.query).toMatch(
      /__ingest_ts >= TIMESTAMP '.*' AND event_id = 'hapsu-data-token-check-\d+'/,
    );
    // The check is direct, and the operator is told how to confirm the MCP Worker and to revoke.
    expect(r.stderr).toContain("not through the MCP Worker");
    expect(r.stderr).toContain("run one query from a connected agent");
    expect(r.stdout).toBe(
      "Revoke the old token now (Cloudflare dashboard > Account API Tokens).\n",
    );
    // No token in any argument (no Wrangler at all) or output.
    expect(fake.calls).toHaveLength(0);
    expectNoTokenIn(r.stdout + r.stderr);
  });

  it("sinks go first, then the Workers, then the catalog", async () => {
    const fake = await singleTokenInstance();
    fake.api.length = 0;
    expect((await rotate(fake, { CLOUDFLARE_API_TOKEN: NEW })).code).toBe(0);
    const order = writes(fake).map((c) =>
      c.path.replace(/^\/accounts\/[^/]+/, "").replace(/[0-9a-f]{32}/g, "<id>"),
    );
    expect(order).toEqual([
      "/pipelines/v1/sinks/<id>",
      "/pipelines/v1/pipelines/<id>/update_tables",
      "/pipelines/v1/sinks/<id>",
      "/pipelines/v1/pipelines/<id>/update_tables",
      `/workers/scripts/${N.worker.jobs}/secrets`,
      `/workers/scripts/${N.worker.mcp}/secrets`,
      `/r2-catalog/${N.bucket}/credential`,
      `/r2-catalog/${N.bucket}/maintenance-configs`,
      `/r2-catalog/${N.bucket}/maintenance-configs`,
    ]);
  });

  describe("BASIN_SQL_TOKEN rule: HAPSU_SQL_TOKEN if set, otherwise the data token", () => {
    it("separate data token, no HAPSU_SQL_TOKEN: the data token everywhere", async () => {
      const fake = await singleTokenInstance();
      const r = await rotate(fake, { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, HAPSU_DATA_TOKEN: NEW });
      expect(r.code).toBe(0);
      expect(copies(fake)).toEqual({ sinks: [NEW, NEW], jobs: NEW, mcp: NEW, catalog: NEW });
      expect(fake.sqlQueries[0]?.token).toBe(NEW);
      expectNoTokenIn(r.stdout + r.stderr);
    });

    it("HAPSU_SQL_TOKEN set: it goes into BASIN_SQL_TOKEN and is probed and used for the check", async () => {
      const fake = await singleTokenInstance();
      fake.api.length = 0;
      const r = await rotate(fake, {
        CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
        HAPSU_DATA_TOKEN: NEW,
        HAPSU_SQL_TOKEN: NEW_SQL,
      });
      expect(r.code).toBe(0);
      expect(copies(fake)).toEqual({ sinks: [NEW, NEW], jobs: NEW, mcp: NEW_SQL, catalog: NEW });
      expect(fake.sqlQueries[0]?.token).toBe(NEW_SQL);
      expectNoTokenIn(r.stdout + r.stderr);
    });

    it("the help states the rule in one line", async () => {
      const r = await cf(new FakeCloudflare(), ["data-token", "--help"], {});
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(
        "BASIN_SQL_TOKEN rule: HAPSU_SQL_TOKEN if it is set, otherwise the data token (as hapsu init).",
      );
      expect(r.stdout).toContain("not through the MCP Worker");
    });
  });

  it("running it again is safe and changes nothing else", async () => {
    const fake = await singleTokenInstance();
    expect((await rotate(fake, { CLOUDFLARE_API_TOKEN: NEW })).code).toBe(0);
    const before = structuredClone({
      workers: [...fake.workers.entries()],
      inventory: fake.inventory(),
    });
    const again = await rotate(fake, { CLOUDFLARE_API_TOKEN: NEW });
    expect(again.code).toBe(0);
    expect(copies(fake)).toEqual({ sinks: [NEW, NEW], jobs: NEW, mcp: NEW, catalog: NEW });
    expect(
      structuredClone({ workers: [...fake.workers.entries()], inventory: fake.inventory() }),
    ).toEqual(before);
    for (const t of TABLES) expect(fake.sinkVersions.get(N.sink[t])).toBe(3);
  });

  it("recovery: the old token is already dead and the pipelines failed", async () => {
    const fake = await singleTokenInstance();
    fake.tokens.delete(DEPLOY_TOKEN);
    const pipelineStatus = async () => {
      const ids = TABLES.map((t) => fake.pipelines.get(N.pipeline[t]));
      return Promise.all(
        ids.map(async (id) => {
          const res = await fake.fetch(
            `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/pipelines/v1/pipelines/${id}`,
            { headers: { authorization: `Bearer ${NEW}` } },
          );
          return ((await res.json()) as { result: { status: string } }).result.status;
        }),
      );
    };
    expect(await pipelineStatus()).toEqual(["failed", "failed"]);
    const r = await rotate(fake, { CLOUDFLARE_API_TOKEN: NEW });
    expect(r.code).toBe(0);
    expect(await pipelineStatus()).toEqual(["running", "running"]);
    expect(copies(fake)).toEqual({ sinks: [NEW, NEW], jobs: NEW, mcp: NEW, catalog: NEW });
  });

  it("a 422 from Update Sink stops the run, that sink unchanged, nothing else written", async () => {
    const fake = await singleTokenInstance();
    fake.sinkPatch = (sink) =>
      sink === N.sink.events
        ? Response.json(
            {
              success: false,
              result: null,
              errors: [
                {
                  code: 1012,
                  message: "could not authenticate against the catalog with the provided token",
                },
              ],
            },
            { status: 422 },
          )
        : undefined;
    fake.api.length = 0;
    const r = await rotate(fake, { CLOUDFLARE_API_TOKEN: NEW });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      `Cloudflare refused the new token for sink ${N.sink.events} (HTTP 422, 1012: could not authenticate against the catalog with the provided token); that sink was not changed.`,
    );
    expect(r.stderr).toContain("Running the command again is safe.");
    expect(copies(fake)).toEqual({
      sinks: [DEPLOY_TOKEN, DEPLOY_TOKEN],
      jobs: DEPLOY_TOKEN,
      mcp: DEPLOY_TOKEN,
      catalog: DEPLOY_TOKEN,
    });
    expect(fake.sinkVersions.get(N.sink.events)).toBe(1);
    expect(writes(fake).map((c) => c.method)).toEqual(["PATCH"]);
    expectNoTokenIn(r.stdout + r.stderr);
  });

  it("a token that fails the permission probes changes nothing", async () => {
    const fake = await singleTokenInstance();
    fake.tokens.delete(NEW);
    fake.api.length = 0;
    const r = await rotate(fake, { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, HAPSU_DATA_TOKEN: NEW }, [
      "--json",
    ]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, instance: NAME, updated: [] });
    expect(r.stderr).toContain("the new token failed its checks; nothing was changed");
    expect(writes(fake)).toEqual([]);
    expectNoTokenIn(r.stdout + r.stderr);
  });

  it("refuses an MCP Worker without this instance's marker", async () => {
    const fake = await singleTokenInstance();
    const mcp = fake.workers.get(N.worker.mcp);
    (mcp?.config.vars as Record<string, string>).HAPSU_INSTANCE = "hapsu-other1";
    fake.api.length = 0;
    const r = await rotate(fake, { CLOUDFLARE_API_TOKEN: NEW });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`refusing to change ${N.worker.mcp}`);
    expect(writes(fake)).toEqual([]);
  });

  it("--json prints one object on stdout", async () => {
    const fake = await singleTokenInstance();
    const r = await rotate(fake, { CLOUDFLARE_API_TOKEN: NEW }, ["--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      ok: true,
      instance: NAME,
      updated: [
        `sink ${N.sink.events}`,
        `sink ${N.sink.identity_edges}`,
        `${N.worker.jobs} HAPSU_CATALOG_TOKEN`,
        `${N.worker.mcp} BASIN_SQL_TOKEN`,
        "catalog maintenance credential",
      ],
      verified: true,
    });
    expect(r.stderr).toContain("Revoke the old token now");
  });

  it("usage: needs --name without a terminal, one known action, and no other flags", async () => {
    const fake = await singleTokenInstance();
    const env = { CLOUDFLARE_API_TOKEN: NEW };
    const noName = await cf(fake, ["data-token", "rotate"], env);
    expect(noName.code).toBe(2);
    expect(noName.stderr).toContain(
      "hapsu data-token rotate requires an explicit --name <instance>",
    );
    const bad = await cf(fake, ["data-token", "renew", "--name", NAME], env);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('unknown hapsu data-token action "renew" (rotate)');
    const flag = await cf(fake, ["data-token", "rotate", "--name", NAME, "--dry-run"], env);
    expect(flag.code).toBe(2);
    expect(flag.stderr).toContain("--dry-run does not apply to hapsu data-token");
  });
});
