// `hapsu data-token rotate` (issue #340): writes the data token into both sinks, the jobs and MCP
// Workers and the catalog maintenance credential, then verifies them. Fake Cloudflare only.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { instanceNames, TABLES } from "../src/cf/naming.ts";
import type { CfDeps } from "../src/io.ts";
import { CF_ACCOUNT, DEPLOY_TOKEN, FakeCloudflare, S3 } from "./fake-cloudflare.ts";
import { type FakeIoOptions, run } from "./helpers.ts";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const NAME = "hapsu-d340abc1";
const N = instanceNames(NAME);
const NEW = "new-token-value-0123456789abcdef";
const NEW_SQL = "new-sql-token-value-0123456789ab";
const REVOKE = "Revoke the old token now";
const ADVICE =
  "To confirm the MCP Worker, ask a connected agent to run a fresh run_sql query bounded to the last hour (get_status answers from a 5-minute cache).";
const DIRECT =
  "The SQL check ran directly against R2 SQL with the token written to BASIN_SQL_TOKEN, not through the MCP Worker.";

interface Extra {
  readonly fetch?: typeof fetch;
  readonly deps?: Partial<CfDeps>;
  readonly options?: FakeIoOptions;
}

function cf(
  fake: FakeCloudflare,
  argv: string[],
  env: Record<string, string | undefined>,
  extra: Extra = {},
) {
  let counter = 0;
  const deps: CfDeps = {
    wrangler: () => fake.wrangler(),
    dockerAvailable: async () => true,
    randomBytes: (n) => Uint8Array.from({ length: n }, () => (counter++ * 37 + 11) % 256),
    cwd: REPO,
    s3Endpoint: S3,
    ...extra.deps,
  };
  return run(argv, {
    fetch: extra.fetch ?? fake.fetch,
    env: { CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT, ...env },
    cf: deps,
    ...extra.options,
  });
}

/** A --single-token instance made with DEPLOY_TOKEN, and NEW / NEW_SQL as valid tokens. */
async function singleTokenInstance() {
  const fake = new FakeCloudflare();
  const init = await cf(fake, ["init", "--name", NAME, "--single-token"], {
    CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
  });
  expect(init.code).toBe(0);
  fake.tokens.add(NEW);
  fake.tokens.add(NEW_SQL);
  fake.calls.length = 0;
  fake.api.length = 0;
  return fake;
}

const rotate = (
  fake: FakeCloudflare,
  env: Record<string, string | undefined> = { CLOUDFLARE_API_TOKEN: NEW },
  args: string[] = [],
  extra: Extra = {},
) => cf(fake, ["data-token", "rotate", "--name", NAME, ...args], env, extra);

/** Every stored copy of the token. */
function copies(fake: FakeCloudflare) {
  return {
    sinks: TABLES.map((t) => fake.sinkTokens.get(N.sink[t])),
    jobs: fake.workers.get(N.worker.jobs)?.secrets.HAPSU_CATALOG_TOKEN,
    mcp: fake.workers.get(N.worker.mcp)?.secrets.BASIN_SQL_TOKEN,
    catalog: fake.catalogTokens.get(N.bucket),
  };
}
const ALL_OLD = {
  sinks: [DEPLOY_TOKEN, DEPLOY_TOKEN],
  jobs: DEPLOY_TOKEN,
  mcp: DEPLOY_TOKEN,
  catalog: DEPLOY_TOKEN,
};
const ALL_NEW = { sinks: [NEW, NEW], jobs: NEW, mcp: NEW, catalog: NEW };

const writes = (fake: FakeCloudflare) => fake.api.filter((c) => c.method !== "GET");
const short = (path: string) =>
  path.replace(/^\/accounts\/[^/]+/, "").replace(/[0-9a-f]{32}/g, "<id>");
const pipelineGets = (fake: FakeCloudflare, table: (typeof TABLES)[number]) =>
  fake.api.filter(
    (c) =>
      c.method === "GET" &&
      c.path.endsWith(`/pipelines/v1/pipelines/${fake.pipelines.get(N.pipeline[table])}`),
  ).length;

function expectNoTokenIn(text: string) {
  for (const t of [DEPLOY_TOKEN, NEW, NEW_SQL, CF_ACCOUNT]) expect(text).not.toContain(t);
}

/** A failed run: exit 1, never the revoke advice, no token in the output. */
function expectFailed(r: { code: number; stdout: string; stderr: string }) {
  expect(r.code).toBe(1);
  expect(r.stdout + r.stderr).not.toContain(REVOKE);
  expect(r.stderr).toContain("Do not revoke the old token yet.");
  expectNoTokenIn(r.stdout + r.stderr);
}

const envelope = (result: unknown, status = 200) =>
  Response.json({ success: status < 300, result, errors: [] }, { status });

describe("hapsu data-token rotate", () => {
  it("single-token: writes the deploy token into every copy and verifies each", async () => {
    const fake = await singleTokenInstance();
    expect(copies(fake)).toEqual(ALL_OLD);
    // Start the catalog from other settings, so the read-back proves the write.
    Object.assign(fake.catalogs.get(N.bucket) ?? {}, {
      compaction: "disabled",
      targetSizeMb: "256",
      snapshot: "disabled",
      age: "7d",
      minSnapshotsToKeep: 100,
    });
    const r = await rotate(fake);
    expect(r.stderr).toContain("Verified:");
    expect(r.code).toBe(0);
    expect(copies(fake)).toEqual(ALL_NEW);
    for (const t of TABLES) expect(fake.sinkVersions.get(N.sink[t])).toBe(2);
    expect(fake.outdatedPipelines.size).toBe(0);
    expect(fake.catalogs.get(N.bucket)).toMatchObject({
      compaction: "enabled",
      targetSizeMb: "128",
      snapshot: "enabled",
      age: "1d",
      minSnapshotsToKeep: 5,
    });
    // Each pipeline restarts after the roll: the first GET says starting, a later one running.
    for (const t of TABLES) expect(pipelineGets(fake, t)).toBeGreaterThanOrEqual(2);
    expect(fake.sqlQueries).toHaveLength(1);
    expect(fake.sqlQueries[0]?.token).toBe(NEW);
    expect(fake.sqlQueries[0]?.query).toMatch(
      /__ingest_ts >= TIMESTAMP '.*' AND event_id = 'hapsu-data-token-check-\d+'/,
    );
    expect(r.stderr).toContain(DIRECT);
    expect(r.stderr).toContain(ADVICE);
    expect(r.stdout).toBe(`${REVOKE} (Cloudflare dashboard > Account API Tokens).\n`);
    expect(fake.calls).toHaveLength(0);
    expectNoTokenIn(r.stdout + r.stderr);
  });

  it("writes in order (sinks first) on the current Basin routes, then verifies", async () => {
    const fake = await singleTokenInstance();
    expect((await rotate(fake)).code).toBe(0);
    expect(writes(fake).map((c) => `${c.method} ${short(c.path)}`)).toEqual([
      "PATCH /pipelines/v1/sinks/<id>",
      "POST /pipelines/v1/pipelines/<id>/update_tables",
      "PATCH /pipelines/v1/sinks/<id>",
      "POST /pipelines/v1/pipelines/<id>/update_tables",
      `PUT /workers/scripts/${N.worker.jobs}/secrets`,
      `PUT /workers/scripts/${N.worker.mcp}/secrets`,
      `POST /basin-catalog/${N.bucket}/credential`,
      `POST /basin-catalog/${N.bucket}/maintenance-configs`,
    ]);
    const gets = fake.api.map((c) => short(c.path));
    expect(gets).toContain(`/basin-catalog/${N.bucket}/credential/status`);
    expect(gets).toContain(`/basin-catalog/${N.bucket}/maintenance-configs`);
  });

  describe("BASIN_SQL_TOKEN rule: HAPSU_SQL_TOKEN if set, otherwise the data token", () => {
    it("separate data token, no HAPSU_SQL_TOKEN: the data token everywhere", async () => {
      const fake = await singleTokenInstance();
      const r = await rotate(fake, { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, HAPSU_DATA_TOKEN: NEW });
      expect(r.code).toBe(0);
      expect(copies(fake)).toEqual(ALL_NEW);
      expect(fake.sqlQueries[0]?.token).toBe(NEW);
    });

    it("HAPSU_SQL_TOKEN set: it goes into BASIN_SQL_TOKEN and is used for the check", async () => {
      const fake = await singleTokenInstance();
      const r = await rotate(fake, {
        CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
        HAPSU_DATA_TOKEN: NEW,
        HAPSU_SQL_TOKEN: NEW_SQL,
      });
      expect(r.code).toBe(0);
      expect(copies(fake)).toEqual({ ...ALL_NEW, mcp: NEW_SQL });
      expect(fake.sqlQueries[0]?.token).toBe(NEW_SQL);
      expectNoTokenIn(r.stdout + r.stderr);
    });

    it("a separate HAPSU_SQL_TOKEN that fails its initial check stops before any write", async () => {
      const fake = await singleTokenInstance();
      const r = await rotate(fake, {
        CLOUDFLARE_API_TOKEN: NEW,
        HAPSU_SQL_TOKEN: "sql-token-nobody-has-0123456789",
      });
      expectFailed(r);
      expect(r.stderr).toContain("HAPSU_SQL_TOKEN is valid");
      expect(r.stderr).toContain("Nothing was changed. Fix the token");
      expect(writes(fake)).toEqual([]);
    });

    it("the help states the rule, the checks and the MCP advice", async () => {
      const r = await cf(new FakeCloudflare(), ["data-token", "--help"], {});
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(
        "BASIN_SQL_TOKEN rule: HAPSU_SQL_TOKEN if it is set, otherwise the data token (as hapsu init).",
      );
      expect(r.stdout).toContain(DIRECT);
      expect(r.stdout).toContain(ADVICE);
      expect(r.stdout).toContain("If those initial checks fail, nothing is written.");
      expect(r.stdout).not.toContain("get_status).");
      const flat = r.stdout.replace(/\s+/g, " ");
      for (const line of [
        "If HAPSU_DATA_TOKEN is unset, the deploy token becomes the data token.",
        "If HAPSU_SQL_TOKEN is unset, the resolved data token overwrites BASIN_SQL_TOKEN, including a previously separate SQL secret.",
        "If both are unset, the deploy token is written everywhere.",
      ])
        expect(flat).toContain(line);
    });
  });

  it("a re-run re-syncs every place again (a new sink version), and nothing else changes", async () => {
    const fake = await singleTokenInstance();
    expect((await rotate(fake)).code).toBe(0);
    const before = structuredClone({ w: [...fake.workers.entries()], i: fake.inventory() });
    fake.api.length = 0;
    expect((await rotate(fake)).code).toBe(0);
    expect(writes(fake)).toHaveLength(8);
    expect(copies(fake)).toEqual(ALL_NEW);
    expect(structuredClone({ w: [...fake.workers.entries()], i: fake.inventory() })).toEqual(
      before,
    );
    for (const t of TABLES) expect(fake.sinkVersions.get(N.sink[t])).toBe(3);
  });

  it("recovery: the old token is already dead; the pipelines go from failed to running", async () => {
    const fake = await singleTokenInstance();
    fake.tokens.delete(DEPLOY_TOKEN);
    fake.restartGets = 4;
    const r = await rotate(fake);
    expect(r.code).toBe(0);
    expect(copies(fake)).toEqual(ALL_NEW);
    // The command itself kept reading both pipelines until they reported running.
    for (const t of TABLES) expect(pipelineGets(fake, t)).toBeGreaterThanOrEqual(5);
  });

  describe("verification failures never advise revoking", () => {
    it.each([
      [
        "persistently failed",
        { status: "failed", outdated: false, failure_reason: "auth failed" },
        "is failed, outdated false (auth failed)",
      ],
      ["persistently outdated", { status: "running", outdated: true }, "is running, outdated true"],
      ["without outdated", { status: "running" }, "is running, outdated unknown"],
      ["without any field", {}, "is without a status, outdated unknown"],
    ])("a pipeline %s", async (_case, body, message) => {
      const fake = await singleTokenInstance();
      fake.pipelineRead = (p) => (p === N.pipeline.identity_edges ? body : undefined);
      const r = await rotate(fake);
      expectFailed(r);
      expect(r.stderr).toContain(`${N.pipeline.identity_edges} ${message}`);
      expect(pipelineGets(fake, "identity_edges")).toBeGreaterThan(3);
    });

    it.each([
      ["invalid", { status: "invalid" }, 'is "invalid", not "valid"'],
      ["missing", {}, 'is null, not "valid"'],
    ])("the catalog credential status is %s", async (_case, result, message) => {
      const fake = await singleTokenInstance();
      fake.respond = (m, p) =>
        m === "GET" && p.endsWith("/credential/status") ? envelope(result) : undefined;
      const r = await rotate(fake);
      expectFailed(r);
      expect(r.stderr).toContain(`the catalog credential status ${message}`);
    });

    it("the maintenance settings read back differ", async () => {
      const fake = await singleTokenInstance();
      fake.respond = (m, p) =>
        m === "GET" && p.endsWith("/maintenance-configs")
          ? envelope({
              maintenance_config: {
                compaction: { state: "enabled", target_size_mb: "256" },
                snapshot_expiration: {
                  state: "enabled",
                  max_snapshot_age: "1d",
                  min_snapshots_to_keep: 5,
                },
              },
            })
          : undefined;
      expectFailed(await rotate(fake));
    });

    it.each([
      [401, "(auth)", "Give that token Workers R2 SQL Read"],
      [500, "(upstream)", "Run the command again."],
    ])("the R2 SQL check answers %i", async (status, kind, advice) => {
      const fake = await singleTokenInstance();
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const url = new Request(input, init).url;
        return url.includes("api.sql.cloudflarestorage.com")
          ? Response.json({ success: false, errors: [{ code: 1, message: "nope" }] }, { status })
          : fake.fetch(input, init);
      };
      const r = await rotate(fake, undefined, [], { fetch });
      expectFailed(r);
      expect(r.stderr).toContain(`the R2 SQL check with the BASIN_SQL_TOKEN value failed ${kind}`);
      expect(r.stderr).toContain(advice);
    });
  });

  describe("refused and unconfirmed writes", () => {
    const refusal = () =>
      Response.json(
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
      );

    it("a 422 from the first Update Sink: that sink unchanged, nothing else written", async () => {
      const fake = await singleTokenInstance();
      fake.sinkPatch = (sink) => (sink === N.sink.events ? refusal() : undefined);
      const r = await rotate(fake);
      expectFailed(r);
      expect(r.stderr).toContain(
        `Cloudflare refused Update Sink ${N.sink.events} (HTTP 422, 1012: could not authenticate against the catalog with the provided token); that sink was not changed.`,
      );
      expect(r.stderr).toContain("Fix the token or its permissions");
      expect(copies(fake)).toEqual(ALL_OLD);
      expect(fake.sinkVersions.get(N.sink.events)).toBe(1);
      expect(writes(fake).map((c) => c.method)).toEqual(["PATCH"]);
    });

    it("a 422 from the second Update Sink lists the first sink as acknowledged", async () => {
      const fake = await singleTokenInstance();
      fake.sinkPatch = (sink) => (sink === N.sink.identity_edges ? refusal() : undefined);
      const r = await rotate(fake, undefined, ["--json"]);
      expectFailed(r);
      expect(JSON.parse(r.stdout)).toMatchObject({
        ok: false,
        updated: [`sink ${N.sink.events}`],
        acknowledged: [
          `Update Sink ${N.sink.events}`,
          `Update Pipeline Tables ${N.pipeline.events}`,
        ],
        pending: [
          `Update Sink ${N.sink.identity_edges}`,
          `Update Pipeline Tables ${N.pipeline.identity_edges}`,
          `HAPSU_CATALOG_TOKEN on ${N.worker.jobs}`,
          `BASIN_SQL_TOKEN on ${N.worker.mcp}`,
          "catalog credential",
          "catalog maintenance settings",
        ],
      });
      expect(copies(fake).sinks).toEqual([NEW, DEPLOY_TOKEN]);
    });

    it.each([
      ["an empty 200", () => new Response("", { status: 200 })],
      ["malformed JSON", () => new Response("{", { status: 200 })],
      ["success without a result", () => envelope(null)],
      ["another sink's result", () => envelope({ id: "f".repeat(32), name: "other_sink" })],
      ["a 503", () => envelope(null, 503)],
      // The sink is identified by its ID; a conflicting name or a reported error is not a yes.
      ["its name but another ID", () => envelope({ id: "f".repeat(32), name: N.sink.events })],
      ["its ID but another name", (id: string) => envelope({ id, name: "other_sink" })],
      [
        "success and an error",
        (id: string) =>
          Response.json({
            success: true,
            result: { id, name: N.sink.events },
            errors: [{ code: 1012, message: "rejected" }],
          }),
      ],
      [
        "success and a malformed error list",
        (id: string) =>
          Response.json({ success: true, result: { id, name: N.sink.events }, errors: "x" }),
      ],
    ])("Update Sink answered with %s is unconfirmed", async (_case, answer) => {
      const fake = await singleTokenInstance();
      fake.sinkPatch = (sink) => answer(fake.sinks.get(sink) ?? "");
      const r = await rotate(fake);
      expectFailed(r);
      expect(r.stderr).toContain(`Update Sink ${N.sink.events} was not confirmed`);
      expect(r.stderr).toContain("its outcome is unknown");
      expect(r.stderr).toContain(
        `Unconfirmed (it may have been applied): Update Sink ${N.sink.events}.`,
      );
      expect(r.stderr).not.toContain("that sink was not changed");
      // No roll and no later write: only the one PATCH (retried, for the 503).
      expect(writes(fake).every((c) => c.method === "PATCH" && c.path.includes("/sinks/"))).toBe(
        true,
      );
    });

    it("a lost answer to Update Sink is unconfirmed, with the scrubbed reason", async () => {
      const fake = await singleTokenInstance();
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const req = new Request(input, init);
        if (req.method === "PATCH") throw new TypeError(`socket hang up (${CF_ACCOUNT})`);
        return fake.fetch(input, init);
      };
      const r = await rotate(fake, undefined, ["--json"], { fetch });
      expectFailed(r);
      expect(r.stderr).toMatch(
        new RegExp(`Update Sink ${N.sink.events} was not confirmed \\(no answer: .*socket hang up`),
      );
      expect(r.stderr).toContain("its outcome is unknown");
      expect(JSON.parse(r.stdout)).toMatchObject({
        acknowledged: [],
        unconfirmed: `Update Sink ${N.sink.events}`,
      });
      expect(r.stderr).toContain(`Not done: Update Pipeline Tables ${N.pipeline.events},`);
    });

    it("upstream text is scrubbed of bearer values the CLI does not know, and flattened", async () => {
      const OLD = "Bearer old-upstream-secret-0123456789";
      const fake = await singleTokenInstance();
      fake.sinkPatch = () =>
        Response.json(
          { success: false, result: null, errors: [{ code: 1012, message: `bad\n${OLD}` }] },
          { status: 422 },
        );
      const sink = await rotate(fake, undefined, ["--json"]);
      expectFailed(sink);
      const fake2 = await singleTokenInstance();
      fake2.pipelineRead = () => ({
        status: "failed",
        outdated: false,
        failure_reason: `x ${OLD}`,
      });
      const pipe = await rotate(fake2, undefined, ["--json"]);
      expectFailed(pipe);
      for (const r of [sink, pipe]) {
        expect(r.stdout + r.stderr).not.toContain("old-upstream-secret");
        expect(JSON.parse(r.stdout).error).toContain("Bearer <redacted>");
      }
      expect(JSON.parse(sink.stdout).error).toContain("1012: bad Bearer <redacted>");
    });

    it.each([
      ["an empty 200", () => new Response("", { status: 200 })],
      ["success: false", () => Response.json({ success: false, result: null, errors: [] })],
    ])("Update Pipeline Tables answered with %s is unconfirmed", async (_case, answer) => {
      const fake = await singleTokenInstance();
      fake.respond = (m, p) =>
        m === "POST" && p.endsWith("/update_tables") ? answer() : undefined;
      const r = await rotate(fake, undefined, ["--json"]);
      expectFailed(r);
      expect(JSON.parse(r.stdout)).toMatchObject({
        updated: [],
        acknowledged: [`Update Sink ${N.sink.events}`],
      });
      expect(r.stderr).toContain(`Update Pipeline Tables ${N.pipeline.events} was not confirmed`);
    });

    it("a mid-run failure lists what is done and pending; the next run completes", async () => {
      const fake = await singleTokenInstance();
      fake.respond = (m, p) =>
        m === "POST" && p.endsWith("/credential") ? envelope(null, 503) : undefined;
      const failed = await rotate(fake, undefined, ["--json"]);
      expectFailed(failed);
      expect(JSON.parse(failed.stdout)).toMatchObject({
        updated: [
          `sink ${N.sink.events}`,
          `sink ${N.sink.identity_edges}`,
          `${N.worker.jobs} HAPSU_CATALOG_TOKEN`,
          `${N.worker.mcp} BASIN_SQL_TOKEN`,
        ],
        pending: ["catalog credential", "catalog maintenance settings"],
      });
      expect(failed.stderr).toContain("catalog credential was not confirmed");
      fake.respond = undefined;
      const retried = await rotate(fake);
      expect(retried.code).toBe(0);
      expect(retried.stdout).toContain(REVOKE);
      expect(copies(fake)).toEqual(ALL_NEW);
    });

    it("a refused Worker secret write is a refusal, not unconfirmed", async () => {
      const fake = await singleTokenInstance();
      fake.respond = (m, p) =>
        m === "PUT" && p.includes(N.worker.mcp) ? envelope(null, 403) : undefined;
      const r = await rotate(fake);
      expectFailed(r);
      expect(r.stderr).toContain(`Cloudflare refused BASIN_SQL_TOKEN on ${N.worker.mcp} (HTTP 403`);
    });
  });

  it("a token that fails the initial checks changes nothing", async () => {
    const fake = await singleTokenInstance();
    fake.tokens.delete(NEW);
    const r = await rotate(fake, { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, HAPSU_DATA_TOKEN: NEW }, [
      "--json",
    ]);
    expectFailed(r);
    expect(JSON.parse(r.stdout)).toMatchObject({
      ok: false,
      instance: NAME,
      updated: [],
      acknowledged: [],
    });
    expect(r.stderr).toContain("the new token failed its initial checks");
    expect(writes(fake)).toEqual([]);
  });

  it.each(["jobs", "mcp"] as const)(
    "refuses a %s Worker without this instance's marker",
    async (app) => {
      const fake = await singleTokenInstance();
      const w = fake.workers.get(N.worker[app]);
      (w?.config.vars as Record<string, string>).HAPSU_INSTANCE = "hapsu-other1";
      const r = await rotate(fake);
      expectFailed(r);
      expect(r.stderr).toContain(`refusing to change ${N.worker[app]}`);
      expect(writes(fake)).toEqual([]);
    },
  );

  describe("protected instances are refused before auth, with no request", () => {
    const dirs: string[] = [];
    afterEach(() => {
      for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    });
    function configDir(content: string, mode = 0o600) {
      const dir = mkdtempSync(join(tmpdir(), "hapsu-protected-"));
      dirs.push(dir);
      const file = join(dir, "protected-instances.json");
      writeFileSync(file, content);
      chmodSync(file, mode);
      return dir;
    }

    it.each([
      [
        "the variable",
        { HAPSU_PROTECTED_INSTANCES: NAME },
        undefined,
        "listed in HAPSU_PROTECTED_INSTANCES",
      ],
      ["the file", {}, JSON.stringify({ protectedInstances: [NAME] }), "listed in"],
      ["a malformed file", {}, "{", "protected instances could not be checked"],
    ])("--name listed in %s", async (_case, env, file, message) => {
      const fake = await singleTokenInstance();
      const deps = file !== undefined ? { configDir: configDir(file) } : undefined;
      const r = await rotate(fake, { CLOUDFLARE_API_TOKEN: NEW, ...env }, [], deps ? { deps } : {});
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(message);
      expect(fake.api).toEqual([]);
      expect(copies(fake)).toEqual(ALL_OLD);
    });

    it.each([
      ["the sole instance (automatic)", false],
      ["the picker", true],
    ])("interactive, without --name: %s", async (_case, second) => {
      const fake = await singleTokenInstance();
      if (second)
        for (const app of ["ingest", "mcp", "jobs"] as const)
          fake.workers.set(`hapsu-other1-${app}`, {
            secrets: {},
            config: { vars: { HAPSU_INSTANCE: "hapsu-other1" } },
            workersDev: true,
          });
      const r = await cf(
        fake,
        ["data-token", "rotate"],
        { CLOUDFLARE_API_TOKEN: NEW, HAPSU_PROTECTED_INSTANCES: NAME },
        { options: { interactive: true, answers: [NAME, NAME] } },
      );
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(`refusing to rotate the data token of "${NAME}"`);
      expect(writes(fake)).toEqual([]);
      expect(copies(fake)).toEqual(ALL_OLD);
    });
  });

  it("--json prints one object on stdout", async () => {
    const fake = await singleTokenInstance();
    const r = await rotate(fake, undefined, ["--json"]);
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
    expect(r.stderr).toContain(REVOKE);
    expect(r.stderr).toContain(ADVICE);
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
