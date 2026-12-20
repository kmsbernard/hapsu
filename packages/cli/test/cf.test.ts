// spec: 6.7.requirements
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { dataTokenTemplateUrl } from "../src/cf/blockers.ts";
import { formatBytes, quotaObjectName } from "../src/cf/init.ts";
import { parseJsonc } from "../src/cf/jsonc.ts";
import {
  APPS,
  belongsTo,
  checkInstanceName,
  instanceNames,
  newInstanceName,
  TABLES,
} from "../src/cf/naming.ts";
import { quotaBudgets, repoSource, workerConfig } from "../src/cf/source.ts";
import { tail } from "../src/cf/wrangler.ts";
import { parseSize } from "../src/commands/cf.ts";
import type { CfDeps } from "../src/io.ts";
import {
  ANALYTICS_TOKEN,
  CF_ACCOUNT,
  DATA_TOKEN,
  DEPLOY_TOKEN,
  FakeCloudflare,
  S3,
  SQL_TOKEN,
  SUBDOMAIN,
} from "./fake-cloudflare.ts";
import recorded from "./fixtures/stream-schemas-20261130.json" with { type: "json" };
import { type FakeIoOptions, run } from "./helpers.ts";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const NAME = "hapsu-t1abc123";
const N = instanceNames(NAME);

function env(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
    HAPSU_DATA_TOKEN: DATA_TOKEN,
    HAPSU_SQL_TOKEN: SQL_TOKEN,
    ...extra,
  };
}

function deps(fake: FakeCloudflare, extra: Partial<CfDeps> = {}): CfDeps {
  let counter = 0;
  return {
    wrangler: () => fake.wrangler(),
    dockerAvailable: async () => true,
    randomBytes: (n) => Uint8Array.from({ length: n }, () => (counter++ * 37 + 11) % 256),
    cwd: REPO,
    s3Endpoint: S3,
    ...extra,
  };
}

function cf(
  fake: FakeCloudflare,
  argv: string[],
  options: FakeIoOptions & { deps?: Partial<CfDeps> } = {},
) {
  return run(argv, {
    env: env(),
    fetch: fake.fetch,
    ...options,
    cf: deps(fake, options.deps),
  });
}

/** The subcommand words of each Wrangler call, e.g. "basin pipelines sinks create". */
function verbs(fake: FakeCloudflare): string[] {
  return fake.calls.map((c) => {
    if (c.args[0] === "deploy") return `deploy ${String(c.config?.name)}`;
    const end = c.args.findIndex((a) => a.startsWith("hapsu") || a.startsWith("--"));
    return c.args.slice(0, end < 0 ? undefined : end + 1).join(" ");
  });
}

const STEP_ORDER = [
  `r2 bucket create ${N.bucket}`,
  `basin catalog enable ${N.bucket}`,
  `basin catalog compaction enable ${N.bucket}`,
  `basin catalog snapshot-expiration enable ${N.bucket}`,
  `basin pipelines streams create ${N.stream.events}`,
  `basin pipelines sinks create ${N.sink.events}`,
  `basin pipelines create ${N.pipeline.events}`,
  `basin pipelines streams create ${N.stream.identity_edges}`,
  `basin pipelines sinks create ${N.sink.identity_edges}`,
  `basin pipelines create ${N.pipeline.identity_edges}`,
  `deploy ${N.worker.ingest}`,
  `deploy ${N.worker.mcp}`,
  `deploy ${N.worker.jobs}`,
];

describe("instance naming", () => {
  it.each([
    ["hapsu-prod", true],
    ["hapsu-d1", true],
    ["hapsu-e2ek3x9qa", true],
    ["hapsu-abcdefghijklmnopqr", true], // 18 chars
    ["hapsu-abcdefghijklmnopqrs", false], // 19 chars
    ["hapsu-d1-k3x9qa", false], // old form (second hyphen)
    ["hapsu-p2-abc123", false], // old form
    ["hapsu-Prod", false], // uppercase
    ["hapsu-ingest", false], // reserved
    ["hapsu-mcp", false], // reserved
    ["hapsu-jobs", false], // reserved
    ["hapsu-staging", true],
    ["hapsu-ingest-staging", false],
    ["hapsu-mcp-staging", false],
    ["events_stream", false],
    ["identity_edges_stream", false],
    ["hapsu", false],
    ["hapsu-", false],
    ["my-app", false],
    ["hapsu-d1abc123-ingest", false],
    ["hapsu-d_1", false],
  ])("%s allowed: %s", (name, ok) => {
    if (ok) expect(checkInstanceName(name)).toBe(name);
    else expect(() => checkInstanceName(name)).toThrow(/refusing instance name/);
  });

  it("derives every resource name from the instance", () => {
    expect(N).toMatchObject({
      bucket: NAME,
      stream: {
        events: "hapsu_t1abc123_events_stream",
        identity_edges: "hapsu_t1abc123_identity_edges_stream",
      },
      sink: { events: "hapsu_t1abc123_events_sink" },
      pipeline: { identity_edges: "hapsu_t1abc123_identity_edges_pipeline" },
      worker: { ingest: `${NAME}-ingest`, mcp: `${NAME}-mcp`, jobs: `${NAME}-jobs` },
      ttlWorkflow: `${NAME}-jobs-ttl`,
      gdprWorkflow: `${NAME}-jobs-gdpr`,
      importWorkflow: `${NAME}-jobs-import`,
      workflows: [`${NAME}-jobs-ttl`, `${NAME}-jobs-gdpr`, `${NAME}-jobs-import`],
    });
    const ids = Object.values(N.rateLimitNamespaces).map(Number);
    expect(ids[1]).toBe((ids[0] as number) + 1);
    expect(Math.min(...ids)).toBeGreaterThan(1_000_000);
    expect(Math.max(...ids)).toBeLessThan(2 ** 31);
    expect(instanceNames("hapsu-t1abc124").rateLimitNamespaces.key).not.toBe(
      N.rateLimitNamespaces.key,
    );
  });

  it("generates disposable names of the allowed shape", () => {
    const name = newInstanceName("d1", () => 0);
    expect(name).toBe("hapsu-d1aaaaaa");
    expect(() => newInstanceName("D1")).toThrow(/--label/);
    expect(checkInstanceName(newInstanceName("ci"))).toMatch(/^hapsu-ci[a-z0-9]{6}$/);
    expect(checkInstanceName(newInstanceName(undefined, () => 1))).toBe("hapsu-bbbbbbbb");
  });

  it.each([
    [`${NAME}-ingest`, true],
    [`${NAME}-jobs-jobscontainer`, true],
    [`${NAME}-ingest_WriteKeyQuota`, true],
    ["hapsu_t1abc123_events_stream", true],
    [NAME, true],
    ["hapsu-t1abc1234", false],
    ["hapsu-t1abc123-other", false],
    ["hapsu-ingest-staging", false],
    ["hapsu_t1abc12_events_stream", false],
  ])("belongsTo(%s) = %s", (resource, expected) => {
    expect(belongsTo(resource, NAME)).toBe(expected);
  });

  it.each([
    [["status", "--name", "hapsu-ingest-staging"]],
    [["teardown", "--name", "events_stream", "--yes"]],
    [["teardown", "--name", "hapsu-d1-k3x9qa", "--yes"]],
    [["init", "--name", "hapsu-ingest"]],
    [["init"]], // no default label in non-interactive mode
    [["upgrade"]],
    [["upgrade", "--name", "hapsu-ingest"]],
    [["upgrade", "--name", NAME, "--only", "all"]],
    [["upgrade", "--name", NAME, "--source", "npm"]],
    [["upgrade", "--name", NAME, "--single-token"]],
    [["teardown", "--yes"]],
  ])("refuses %j before any request", async (argv) => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, argv);
    expect(res.code).toBe(2);
    expect(fake.api).toEqual([]);
    expect(fake.calls).toEqual([]);
  });
});

describe("deploy-time Wrangler config", () => {
  const source = repoSource(REPO);
  const ids = { events: "e".repeat(32), identity_edges: "f".repeat(32) };

  it("ingest: real stream IDs, per-instance limiters, absolute main, no env or secrets", () => {
    const c = workerConfig("ingest", source, N, { streamIds: ids });
    expect(c.name).toBe(N.worker.ingest);
    expect(c.env).toBeUndefined();
    expect(String(c.main).startsWith(REPO)).toBe(true);
    expect(c.pipelines).toEqual([
      { binding: "EVENTS_STREAM", stream: ids.events },
      { binding: "IDENTITY_EDGES_STREAM", stream: ids.identity_edges },
    ]);
    const limiters = c.ratelimits as { name: string; namespace_id: string }[];
    expect(Object.fromEntries(limiters.map((l) => [l.name, l.namespace_id]))).toEqual({
      KEY_RATE_LIMITER: N.rateLimitNamespaces.key,
      IP_RATE_LIMITER: N.rateLimitNamespaces.ip,
      KEY_BYTES_LIMITER: N.rateLimitNamespaces.bytes,
    });
    expect(JSON.stringify(c)).not.toMatch(/PLACEHOLDER|staging/);
  });

  it("ingest: keeps the quota and quarantine Durable Object bindings and SQLite exports, default budgets", () => {
    const c = workerConfig("ingest", source, N, { streamIds: ids });
    expect(c.durable_objects).toEqual({
      bindings: [
        { name: "WRITE_KEY_QUOTA", class_name: "WriteKeyQuota" },
        { name: "QUARANTINE_COUNTERS", class_name: "QuarantineCounters" },
      ],
    });
    expect(c.exports).toEqual({
      WriteKeyQuota: { type: "durable-object", storage: "sqlite" },
      QuarantineCounters: { type: "durable-object", storage: "sqlite" },
    });
    expect(c.migrations).toBeUndefined();
    expect(quotaBudgets(c)).toEqual({ dailyBytes: 100_000_000_000, hourlyBytes: 12_000_000_000 });
    expect((c.vars as Record<string, string>).QUOTA_CHUNK_BYTES).toBe("8000000");
  });

  it("ingest: --quota-* budgets replace the committed vars, nothing else", () => {
    const c = workerConfig("ingest", source, N, {
      streamIds: ids,
      quota: { dailyBytes: 200_000_000 },
    });
    expect(c.vars).toMatchObject({
      QUOTA_DAILY_BYTES: "200000000",
      QUOTA_HOURLY_BYTES: "12000000000",
      MAX_BATCH_EVENTS: "1000",
    });
  });

  it("ingest: refuses to deploy a config without the quota binding", () => {
    for (const strip of [
      (c: Record<string, unknown>) => delete c.durable_objects,
      (c: Record<string, unknown>) => delete c.exports,
      (c: Record<string, unknown>) => {
        c.exports = { WriteKeyQuota: { type: "durable-object", storage: "legacy-kv" } };
      },
    ]) {
      const broken = {
        ...source,
        baseConfig: (app: "ingest" | "mcp" | "jobs") => {
          const c = source.baseConfig(app);
          strip(c);
          return c;
        },
      };
      expect(() => workerConfig("ingest", broken, N, { streamIds: ids })).toThrow(
        /WRITE_KEY_QUOTA Durable Object binding/,
      );
    }
  });

  it("jobs: instance Workflow name and absolute Dockerfile path", () => {
    const c = workerConfig("jobs", source, N, { streamIds: ids });
    expect((c.workflows as { name: string }[]).map((w) => w.name)).toEqual([
      N.ttlWorkflow,
      N.gdprWorkflow,
      N.importWorkflow,
    ]);
    const image = (c.containers as { image: string }[])[0]?.image as string;
    expect(image).toBe(`${REPO}apps/jobs/container/Dockerfile`.replace("//", "/"));
    expect(existsSync(image)).toBe(true);
    expect(c.workers_dev).toBe(false);
  });

  it("mcp keeps its cache entrypoints, vars, and parameterizes the cross-script QUARANTINE_COUNTERS binding", () => {
    const c = workerConfig("mcp", source, N, { streamIds: ids });
    expect(c.name).toBe(N.worker.mcp);
    expect(c.exports).toBeDefined();
    expect(c.vars).toEqual({
      HAPSU_INSTANCE: N.instance,
      HAPSU_VERSION: pkg.version,
      MAX_SCAN_BYTES: "200000000000",
      HAPSU_NAMESPACE: "hapsu",
    });
    expect(c.durable_objects).toEqual({
      bindings: [
        {
          name: "QUARANTINE_COUNTERS",
          class_name: "QuarantineCounters",
          script_name: N.worker.ingest,
        },
      ],
    });
  });

  it("mcp refuses to deploy a config without the QUARANTINE_COUNTERS cross-script binding", () => {
    const broken = {
      ...source,
      baseConfig: (app: "ingest" | "mcp" | "jobs") => {
        const c = source.baseConfig(app);
        if (app === "mcp") delete c.durable_objects;
        return c;
      },
    };
    expect(() => workerConfig("mcp", broken, N, { streamIds: ids })).toThrow(
      /QUARANTINE_COUNTERS cross-script Durable Object binding/,
    );
  });

  it("parses JSONC comments and trailing commas but not inside strings", () => {
    expect(parseJsonc('{\n // c\n "a": "x // y", /* b */ "b": [1, 2,],\n}')).toEqual({
      a: "x // y",
      b: [1, 2],
    });
    expect(parseJsonc('{"a": "q\\"/*", "b": 1}')).toEqual({ a: 'q"/*', b: 1 });
  });
});

describe("cf init", () => {
  it("--help documents the naming rule and token separation", async () => {
    const res = await run(["init", "--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("hapsu-<label>");
    expect(res.stdout).toContain("--disposable");
    expect(res.stdout).toContain("The ingest Worker never receives a token");
  });

  it("creates, deploys and verifies in order, and prints the credentials once", async () => {
    const fake = new FakeCloudflare();
    fake.seedForeign();
    const res = await cf(fake, ["init", "--name", NAME]);
    expect(res.stderr).not.toContain("error");
    expect(res.code).toBe(0);
    expect(verbs(fake)).toEqual(STEP_ORDER);
    expect(res.stdout).toContain(`Ingest URL  https://${N.worker.ingest}.${SUBDOMAIN}.workers.dev`);
    expect(res.stdout).toContain(
      `MCP URL     https://${N.worker.mcp}.${SUBDOMAIN}.workers.dev/mcp`,
    );
    const ingest = fake.workers.get(N.worker.ingest);
    const writeKey = Object.keys(fake.writeKeys(N.worker.ingest))[0] as string;
    // The map is the plain-text variable, not a secret (issue #320).
    expect(ingest?.secrets).toEqual({});
    expect(
      typeof (ingest?.config.vars as Record<string, unknown> | undefined)?.INGEST_WRITE_KEYS,
    ).toBe("string");
    const mcpToken = fake.workers.get(N.worker.mcp)?.secrets.MCP_AUTH_TOKENS as string;
    expect(writeKey).toMatch(/^hk_[0-9a-f]{40}$/);
    expect(mcpToken).toMatch(/^[0-9a-f]{64}$/);
    expect(res.stdout).toContain(`Write key   ${writeKey}`);
    expect(res.stdout).toContain(`MCP token   ${mcpToken}`);
    // The write key can be shown again; the MCP token only in this output (#320), and only in
    // the credentials block: the end screen carries no client snippets.
    expect(res.stdout).toContain(
      `Write key   ${writeKey}\n              (project: default; shown again any time: hapsu keys list --name ${NAME})`,
    );
    expect(res.stdout).toContain(
      `MCP token   ${mcpToken}\n              (shown only in this output: Hapsu stores no copy; keep it in a secret manager)`,
    );
    expect(res.stdout.split(mcpToken).length).toBe(2);
    expect(res.stdout).not.toContain("shown once");
    expect(res.stdout).toContain(`SDK setup          hapsu snippets --name ${NAME}`);
    expect(res.stdout).not.toContain("Credentials, shown once");
    expect(res.stdout).not.toContain("claude mcp add");
    // Progress output never shows the credentials, and nothing shows a token or the account.
    expect(res.stderr).not.toContain(writeKey);
    expect(res.stderr).not.toContain(mcpToken);
    for (const secret of [DEPLOY_TOKEN, DATA_TOKEN, SQL_TOKEN, CF_ACCOUNT]) {
      expect(res.stdout).not.toContain(secret);
      expect(res.stderr).not.toContain(secret);
    }
    // The verification sent one track event (events) and one $identify event (identity_edges).
    expect(fake.ingestEvents).toHaveLength(2);
    expect(fake.ingestEvents[0]).toMatchObject({
      type: "track",
      event: "hapsu_init_check",
      anonymousId: "hapsu-init",
    });
    expect(fake.ingestEvents[1]).toMatchObject({
      api_key: writeKey,
      event: "$identify",
      distinct_id: "hapsu-cf-init-user",
      properties: {
        $anon_distinct_id: "hapsu-cf-init-anon",
        source: "hapsu init",
      },
    });
    // Timing per step and total.
    expect(res.stderr).toMatch(/create R2 bucket: created \(\d+\.\ds\)/);
    expect(res.stdout).toMatch(/is ready \(\d+\.\ds total\)/);
  });

  it("gives each Worker exactly its secrets; the public ingest Worker holds no token", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    const secrets = (w: string) => fake.workers.get(w)?.secrets ?? {};
    expect(secrets(N.worker.ingest)).toEqual({});
    const ingestValues = JSON.stringify(fake.workers.get(N.worker.ingest)?.config);
    for (const t of [DEPLOY_TOKEN, DATA_TOKEN, SQL_TOKEN, CF_ACCOUNT])
      expect(ingestValues).not.toContain(t);
    expect(Object.values(fake.writeKeys(N.worker.ingest))).toEqual(["default"]);
    expect(secrets(N.worker.mcp)).toMatchObject({
      BASIN_ACCOUNT_ID: CF_ACCOUNT,
      BASIN_BUCKET: N.bucket,
      BASIN_SQL_TOKEN: SQL_TOKEN,
    });
    expect(secrets(N.worker.jobs)).toEqual({
      HAPSU_CATALOG_TOKEN: DATA_TOKEN,
      HAPSU_CATALOG_URI: `https://catalog.fake.test/${CF_ACCOUNT}/${N.bucket}`,
      HAPSU_CATALOG_WAREHOUSE: `${CF_ACCOUNT}_${N.bucket}`,
    });
    // Sinks and catalog maintenance get the data token, never the deploy token.
    for (const call of fake.calls) {
      const joined = call.args.join(" ");
      expect(joined).not.toContain(DEPLOY_TOKEN);
      if (joined.includes("--catalog-token") || joined.includes("--token"))
        expect(joined).toContain(DATA_TOKEN);
    }
  });

  it("writes deploy config and secrets only to a temporary directory, removed afterwards", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    const deploys = fake.calls.filter((c) => c.args[0] === "deploy");
    expect(deploys).toHaveLength(3);
    for (const d of deploys) {
      // The ingest Worker gets no secrets file: its write keys are a variable (#320).
      expect(d.secretsPath === undefined).toBe(String(d.config?.name).endsWith("-ingest"));
      for (const p of [d.configPath, d.secretsPath].filter((x) => x !== undefined)) {
        expect(p.startsWith(tmpdir())).toBe(true);
        expect(p.startsWith(REPO)).toBe(false);
        expect(existsSync(p)).toBe(false);
      }
      const config = JSON.stringify(d.config);
      for (const t of [DEPLOY_TOKEN, DATA_TOKEN, SQL_TOKEN, CF_ACCOUNT])
        expect(config).not.toContain(t);
      expect(d.cwd).toBe(
        `${REPO}apps/${String(d.config?.name).split("-").pop()}`.replace("//", "/"),
      );
      // No Worker of a new instance gets preview URLs, which would expose every version.
      expect(d.config?.preview_urls, String(d.config?.name)).toBe(false);
    }
    const ingestConfig = deploys[0]?.config as { pipelines: { stream: string }[] };
    expect(ingestConfig.pipelines.map((p) => p.stream)).toEqual([
      fake.streams.get(N.stream.events),
      fake.streams.get(N.stream.identity_edges),
    ]);
    // The committed configs still hold their placeholders.
    expect(readFileSync(`${REPO}apps/ingest/wrangler.jsonc`, "utf8")).toContain(
      "PLACEHOLDER-local-events-stream",
    );
  });

  it("a complete instance is left unchanged on re-run", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    const before = fake.calls.length;
    const res = await cf(fake, ["init", "--name", NAME]);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("already complete; nothing to do");
    expect(fake.calls.length).toBe(before);
    expect(res.stdout).not.toContain("Write key");
  });

  it.each([false, true])(
    "returns freshly deployed credentials on verification failure (json: %s)",
    async (json) => {
      const fake = new FakeCloudflare();
      const res = await cf(
        fake,
        ["init", "--name", NAME, "--verify-timeout", "1", ...(json ? ["--json"] : [])],
        {
          fetch: async (input, init) =>
            new URL(input instanceof Request ? input.url : String(input)).pathname === "/healthz"
              ? new Response("unavailable", { status: 503 })
              : fake.fetch(input, init),
        },
      );
      expect(res.code).toBe(1);
      const writeKeys = JSON.parse(fake.writeKeysText(N.worker.ingest) ?? "{}");
      const writeKey = Object.keys(writeKeys)[0];
      const mcpToken = fake.workers.get(N.worker.mcp)?.secrets.MCP_AUTH_TOKENS;
      expect(writeKey).toBeTruthy();
      expect(mcpToken).toBeTruthy();
      expect(res.stdout).toContain(writeKey as string);
      expect(res.stdout).toContain(mcpToken as string);
      expect(res.stderr).not.toContain(writeKey as string);
      if (json)
        expect(JSON.parse(res.stdout)).toMatchObject({
          ok: false,
          deployment_complete: true,
          verified: false,
          failed_step: "verify",
          credentials: { write_key: writeKey, mcp_token: mcpToken },
        });
      const rerun = await cf(fake, ["init", "--name", NAME]);
      expect(rerun.stderr).toContain("already complete");
    },
  );

  it("retries transient 404 on unauthenticated MCP verify check while routes propagate", async () => {
    const fake = new FakeCloudflare();
    let anonCalls = 0;
    const res = await cf(fake, ["init", "--name", NAME, "--verify-timeout", "10", "--json"], {
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const headers = new Headers(
          input instanceof Request ? input.headers : (init?.headers ?? {}),
        );
        if (url.pathname === "/mcp" && !headers.has("authorization")) {
          anonCalls++;
          if (anonCalls <= 2) return new Response("Not Found", { status: 404 });
        }
        return fake.fetch(input, init);
      },
    });
    expect(res.code, res.stderr).toBe(0);
    expect(anonCalls).toBe(3);
  });

  it("fails fast without retrying when unauthenticated MCP check returns 200", async () => {
    const fake = new FakeCloudflare();
    let anonCalls = 0;
    const res = await cf(fake, ["init", "--name", NAME, "--verify-timeout", "30", "--json"], {
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const headers = new Headers(
          input instanceof Request ? input.headers : (init?.headers ?? {}),
        );
        if (url.pathname === "/mcp" && !headers.has("authorization")) {
          anonCalls++;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return fake.fetch(input, init);
      },
    });
    expect(res.code).toBe(1);
    expect(anonCalls).toBe(1);
    expect(res.stderr).toContain("mcp answered HTTP 200 without a token (expected 401)");
  });

  it("repairs snapshot expiration age before treating an instance as complete", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    const catalog = fake.catalogs.get(N.bucket);
    if (!catalog) throw new Error("missing catalog");
    catalog.age = "7d";
    const status = await cf(fake, ["status", "--name", NAME, "--json"]);
    expect(JSON.parse(status.stdout).complete).toBe(false);
    const result = await cf(fake, ["init", "--name", NAME]);
    expect(result.code).toBe(0);
    expect(catalog.age).toBe("1d");
  });

  it("--dry-run prints the plan in order and changes nothing", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--name", NAME, "--dry-run"]);
    expect(res.code).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(fake.api.every((c) => c.method === "GET")).toBe(true);
    const order = STEP_ORDER.map((s) =>
      res.stdout.indexOf(s.startsWith("deploy") ? `deploy -c <tmp>/${s.split("-").pop()}` : s),
    );
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(res.stdout).toContain("--catalog-token <HAPSU_DATA_TOKEN>");
    expect(res.stdout).toContain("'INSERT INTO");
    expect(res.stdout).not.toContain(DATA_TOKEN);
  });

  it("--dry-run marks what already exists", async () => {
    const fake = new FakeCloudflare();
    fake.buckets.set(N.bucket, new Set());
    const res = await cf(fake, ["init", "--name", NAME, "--dry-run", "--json"]);
    const plan = JSON.parse(res.stdout) as { steps: { id: string; detail: string }[] };
    expect(plan.steps.find((s) => s.id === "bucket")?.detail).toBe("exists, skip");
    expect(plan.steps.find((s) => s.id === "catalog")?.detail).toBe("create");
  });

  it("deploys the quota namespace, verifies it, and tells the operator how to adjust it", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--name", NAME, "--quota-daily", "200MB", "--json"]);
    expect(res.code).toBe(0);
    expect(fake.namespaces.map((n) => `${n.script} ${n.class}`)).toContain(
      `${N.worker.ingest} WriteKeyQuota`,
    );
    const ingest = fake.workers.get(N.worker.ingest)?.config as { vars: Record<string, string> };
    expect(ingest.vars.QUOTA_DAILY_BYTES).toBe("200000000");
    const out = JSON.parse(res.stdout) as {
      credentials: { write_key: string };
      quota: Record<string, unknown>;
      steps: { id: string; detail?: string }[];
    };
    expect(out.quota).toEqual({
      daily_bytes: 200_000_000,
      hourly_bytes: 12_000_000_000,
      worst_case_usd_per_day: 0.02,
      object_name: quotaObjectName(out.credentials.write_key),
    });
    expect(out.steps.find((s) => s.id === "verify")?.detail).toContain(
      "WriteKeyQuota Durable Object namespace exists",
    );
  });

  it("leaves the ingest cap and the key's quota object to hapsu quota show and --json", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--name", NAME]);
    expect(res.code).toBe(0);
    const writeKey = Object.keys(fake.writeKeys(N.worker.ingest))[0] as string;
    expect(res.stdout).not.toContain("100 GB/day");
    expect(res.stdout).not.toContain("Data Studio");
    expect(res.stdout).not.toContain(quotaObjectName(writeKey));
    // The object name is a hash, never the key.
    expect(quotaObjectName(writeKey)).not.toContain(writeKey.slice(3, 12));
  });

  it("names the quota object as the ingest Worker does (pinned vector)", () => {
    // apps/ingest/test/shell/worker.test.ts pins the same value for this key.
    expect(quotaObjectName("FAKE_QUOTA_KEY_over")).toBe("4204c8154c7e9b1cded7e36a786452bc");
  });

  it("parses --quota-* sizes and refuses bad ones", async () => {
    expect(parseSize("q", "50MB")).toBe(50_000_000);
    expect(parseSize("q", "1.5 gb")).toBe(1_500_000_000);
    expect(parseSize("q", "123456")).toBe(123_456);
    expect(parseSize("q", "2TB")).toBe(2e12);
    for (const bad of ["", "0", "999", "10 MiB", "-5MB", "lots"])
      expect(() => parseSize("q", bad)).toThrow(/--q: a size/);
    expect(formatBytes(12_000_000_000)).toBe("12 GB");
    expect(formatBytes(150_000_000)).toBe("150 MB");
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--name", NAME, "--quota-hourly", "1MiB"]);
    expect(res.code).toBe(2);
    expect(fake.calls).toEqual([]);
    const dry = await cf(fake, ["init", "--name", NAME, "--dry-run", "--quota-hourly", "50MB"]);
    expect(dry.stdout).toContain("Ingest cap (WriteKeyQuota Durable Object");
    expect(dry.stdout).toContain("100 GB/day, 50 MB/hour per key.\n");
    expect(dry.stdout).not.toContain("~$");
    // The --quota-daily help keeps the worst-case figure.
    const help = await cf(fake, ["init", "--help"]);
    expect(help.stdout.replace(/\s+/g, " ")).toContain(
      "--quota-daily <size> Per-write-key ingest cap per UTC day, decompressed (default 100GB, at most ~$10/day per key",
    );
    expect((await cf(fake, ["status", "--name", NAME, "--quota-daily", "1GB"])).stderr).toContain(
      "--quota-daily does not apply to hapsu status",
    );
  });

  it("an ingest Worker without its quota namespace is not complete; init redeploys it", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    const i = fake.namespaces.findIndex((n) => n.class === "WriteKeyQuota");
    fake.namespaces.splice(i, 1);
    const status = await cf(fake, ["status", "--name", NAME]);
    expect(status.code).toBe(1);
    expect(status.stdout).toMatch(/quota\s+.*WriteKeyQuota\s+MISSING/);
    const again = await cf(fake, ["init", "--name", NAME]);
    expect(again.code).toBe(0);
    expect(fake.namespaces.some((n) => n.class === "WriteKeyQuota")).toBe(true);
  });

  it("derives an exact instance name from --label and a random name with --disposable", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--label", "ci", "--dry-run"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("hapsu init hapsu-ci (dry run)");

    const disp = await cf(fake, ["init", "--disposable", "--label", "ci", "--dry-run"]);
    expect(disp.code).toBe(0);
    expect(disp.stderr).toMatch(/hapsu init hapsu-ci[a-z0-9]{6} \(dry run\)/);
  });
});

describe("cf init preflight", () => {
  it.each([
    ["/containers", "Containers > Edit"],
    ["/pipelines", "Pipelines > Edit"],
    ["/r2-catalog", "Basin Catalog) > Edit"],
    ["/workers/scripts", "Workers Scripts > Edit"],
    ["/r2/buckets", "Workers R2 Storage > Edit"],
    ["/workflows", "covers Workflows"],
  ])(
    "a token without %s is refused naming %s, before anything is created",
    async (path, permission) => {
      const fake = new FakeCloudflare();
      fake.deny.add(path);
      const res = await cf(fake, ["init", "--name", NAME]);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(permission);
      expect(res.stderr).toContain("nothing was created");
      expect(fake.calls).toEqual([]);
      expect(fake.api.every((c) => c.method === "GET")).toBe(true);
    },
  );

  it("an invalid deploy token fails preflight", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--name", NAME], {
      env: env({ CLOUDFLARE_API_TOKEN: "not-a-valid-token-0000" }),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("FAIL deploy token is valid");
    expect(fake.calls).toEqual([]);
  });

  it("an invalid data token fails preflight", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--name", NAME], {
      env: env({ HAPSU_DATA_TOKEN: "revoked-data-token-000" }),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("FAIL HAPSU_DATA_TOKEN is valid");
    // The fix names both accepted tokens: the pre-filled account token and an R2 Admin token.
    expect(res.stderr).toContain(dataTokenTemplateUrl());
    expect(res.stderr).toContain("or to an existing active R2 Admin Read & Write token");
    expect(res.stderr).not.toContain("revoked-data-token-000");
  });

  it("no workers.dev subdomain fails preflight with the fix", async () => {
    const fake = new FakeCloudflare();
    fake.subdomain = null;
    const res = await cf(fake, ["init", "--name", NAME]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("register the account's workers.dev subdomain");
  });

  it("Docker not running fails preflight", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--name", NAME], {
      deps: { dockerAvailable: async () => false },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("FAIL Docker is running");
    expect(fake.calls).toEqual([]);
  });

  it("without HAPSU_DATA_TOKEN init needs --single-token", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--name", NAME], {
      env: env({ HAPSU_DATA_TOKEN: undefined, HAPSU_SQL_TOKEN: undefined }),
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("missing HAPSU_DATA_TOKEN");
    expect(fake.api).toEqual([]);
  });

  it("--single-token reuses the deploy token and says so", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--name", NAME, "--single-token"], {
      env: env({ HAPSU_DATA_TOKEN: undefined, HAPSU_SQL_TOKEN: undefined }),
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("warning: --single-token");
    expect(fake.workers.get(N.worker.jobs)?.secrets.HAPSU_CATALOG_TOKEN).toBe(DEPLOY_TOKEN);
    expect(fake.workers.get(N.worker.ingest)?.secrets).toEqual({});
    expect(res.stderr).not.toContain(DEPLOY_TOKEN);
  });

  it("missing deploy token is a usage error", async () => {
    const res = await run(["status", "--name", NAME], { env: {} });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("missing deploy token");
  });
});

describe("cf init resume", () => {
  // Fail at each Wrangler step in turn, then resume: every create runs exactly once overall.
  it.each(STEP_ORDER.map((s, i) => [i, s] as const))(
    "failure at step %i (%s) resumes cleanly",
    async (index, step) => {
      const fake = new FakeCloudflare();
      let n = 0;
      fake.failWrangler = () => (n++ === index ? `boom: token ${DATA_TOKEN} rejected` : undefined);
      const first = await cf(fake, ["init", "--name", NAME]);
      expect(first.code).toBe(1);
      expect(first.stderr).toContain("failed:");
      expect(first.stderr).toContain(`hapsu init --name ${NAME}`);
      expect(first.stderr).toContain(`hapsu teardown --name ${NAME}`);
      // Wrangler's output is redacted. Only credentials a Worker already holds are shown.
      expect(first.stderr).not.toContain(DATA_TOKEN);
      expect(first.stderr).toContain("<data>");
      const live = () => ({
        writeKeys: fake.writeKeysText(N.worker.ingest),
        mcpToken: fake.workers.get(N.worker.mcp)?.secrets.MCP_AUTH_TOKENS,
      });
      const shown = (stdout: string) => ({
        writeKey: /Write key {3}(\S+)/.exec(stdout)?.[1],
        mcpToken: /MCP token {3}(\S+)/.exec(stdout)?.[1],
      });
      const before = live();
      const keyOf = (json: string | undefined) => json && Object.keys(JSON.parse(json))[0];
      const firstShown = shown(first.stdout);
      expect(firstShown).toEqual({
        writeKey: keyOf(before.writeKeys),
        mcpToken: before.mcpToken,
      });

      fake.failWrangler = undefined;
      const second = await cf(fake, ["init", "--name", NAME]);
      expect(second.stderr).not.toContain("error:");
      expect(second.code).toBe(0);
      const creates = verbs(fake).filter((v) => !v.startsWith("deploy"));
      // The failed call plus one successful call per create step: no create was repeated.
      expect(creates.length).toBe(10 + (step.startsWith("deploy") ? 0 : 1));
      expect(new Set(creates).size).toBe(10);
      // The resumed run keeps what the first one deployed and prints only what it adds.
      const after = live();
      if (before.writeKeys) expect(after.writeKeys).toBe(before.writeKeys);
      if (before.mcpToken) expect(after.mcpToken).toBe(before.mcpToken);
      const secondShown = shown(second.stdout);
      expect(secondShown).toEqual({
        writeKey: before.writeKeys ? undefined : keyOf(after.writeKeys),
        mcpToken: before.mcpToken ? undefined : after.mcpToken,
      });
    },
  );

  it("a complete jobs Worker is not redeployed on resume", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    // Break the instance after the fact: drop the mcp Worker.
    fake.workers.delete(N.worker.mcp);
    const before = fake.calls.length;
    const res = await cf(fake, ["init", "--name", NAME]);
    expect(res.code).toBe(0);
    expect(verbs(fake).slice(before)).toEqual([`deploy ${N.worker.mcp}`]);
    expect(res.stdout).toContain(
      `MCP token   ${fake.workers.get(N.worker.mcp)?.secrets.MCP_AUTH_TOKENS}`,
    );
    expect(res.stdout).not.toMatch(/Write key {3}/);
    expect(res.stdout).toContain("The existing write keys were kept");
    expect(res.stdout).toContain(`the INGEST_WRITE_KEYS variable on ${N.worker.ingest}`);
  });

  /** A live instance whose operator added write keys, an MCP token and variables by hand. */
  async function operated() {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--name", NAME])).code).toBe(0);
    const ingest = fake.workers.get(N.worker.ingest);
    const mcp = fake.workers.get(N.worker.mcp);
    const jobs = fake.workers.get(N.worker.jobs);
    if (!ingest || !mcp || !jobs) throw new Error("missing Worker");
    ingest.secrets.INGEST_WEBHOOK_REVENUECAT = "[]";
    ingest.config.vars = {
      ...(ingest.config.vars as object),
      INGEST_WRITE_KEYS: JSON.stringify({ hk_prod_mobile: "app", hk_prod_web: "web" }),
      PRIVACY_STRIP_URL_QUERY: "true",
      QUOTA_DAILY_BYTES: "5000000",
    };
    mcp.secrets.MCP_AUTH_TOKENS = "operator-token-1,operator-token-2";
    mcp.config.vars = { ...(mcp.config.vars as object), CUSTOM: "operator-set" };
    mcp.workersDev = false;
    const state = (name: string) => {
      const w = fake.workers.get(name);
      return structuredClone({ secrets: w?.secrets, vars: w?.config.vars, dev: w?.workersDev });
    };
    fake.calls.length = 0;
    fake.ingestEvents.length = 0;
    return { fake, state };
  }

  it.each(["container app", "workflow", "jobs Worker"])(
    "REL-1: repairing a missing %s leaves live ingest and mcp keys and vars untouched",
    async (piece) => {
      const { fake, state } = await operated();
      if (piece === "container app") fake.containerApps.length = 0;
      if (piece === "workflow") fake.workflows.delete(N.ttlWorkflow);
      if (piece === "jobs Worker") fake.workers.delete(N.worker.jobs);
      const before = [state(N.worker.ingest), state(N.worker.mcp)];
      const status = await cf(fake, ["status", "--name", NAME]);
      expect(status.stdout + status.stderr).toContain(`init --name ${NAME}`);

      const dry = await cf(fake, ["init", "--name", NAME, "--dry-run", "--json"]);
      const plan = JSON.parse(dry.stdout);
      const detail = Object.fromEntries(
        plan.steps.map((s: { id: string; detail: string }) => [s.id, s.detail]),
      );
      expect(detail).toMatchObject({ deploy_ingest: "exists, skip", deploy_mcp: "exists, skip" });
      expect(detail.deploy_jobs).toMatch(
        piece === "jobs Worker" ? /^deploy$/ : /^redeploy in place/,
      );
      expect(plan).toMatchObject({
        credentials_issued: [],
        credentials_preserved: ["write_key", "mcp_token"],
      });
      expect(fake.calls).toEqual([]);

      const res = await cf(fake, ["init", "--name", NAME]);
      expect(res.code, res.stderr).toBe(0);
      expect(verbs(fake)).toEqual([`deploy ${N.worker.jobs}`]);
      expect([state(N.worker.ingest), state(N.worker.mcp)]).toEqual(before);
      expect(fake.containerApps).toHaveLength(1);
      expect(fake.ingestEvents).toEqual([]);
      expect(res.stdout).not.toMatch(/(Write key|MCP token) {3}/);
      expect(res.stdout).toContain("The existing write keys and MCP token were kept");
      expect((await cf(fake, ["status", "--name", NAME])).code).toBe(0);
    },
  );

  it("REL-1: a Worker missing one secret gets only that secret and keeps its vars and workers.dev", async () => {
    const { fake, state } = await operated();
    delete fake.workers.get(N.worker.mcp)?.secrets.BASIN_SQL_TOKEN;
    const ingest = state(N.worker.ingest);
    const mcp = state(N.worker.mcp);
    const dry = await cf(fake, ["init", "--name", NAME, "--dry-run"]);
    expect(dry.stdout).toContain("redeploy in place (sets missing BASIN_SQL_TOKEN");

    const res = await cf(fake, ["init", "--name", NAME, "--json"]);
    expect(res.code, res.stderr).toBe(0);
    expect(verbs(fake)).toEqual([`deploy ${N.worker.mcp}`]);
    expect(fake.calls[0]?.secrets).toEqual({ BASIN_SQL_TOKEN: SQL_TOKEN });
    expect(state(N.worker.ingest)).toEqual(ingest);
    expect(state(N.worker.mcp)).toEqual({
      ...mcp,
      secrets: { ...mcp.secrets, BASIN_SQL_TOKEN: SQL_TOKEN },
    });
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: true, credentials_unchanged: true });
    expect(JSON.parse(res.stdout).credentials).toBeUndefined();
  });

  it("REL-1: restoring the quota namespace redeploys ingest in place with its keys and vars", async () => {
    const { fake, state } = await operated();
    fake.namespaces.splice(
      fake.namespaces.findIndex((n) => n.class === "WriteKeyQuota"),
      1,
    );
    const before = state(N.worker.ingest);
    const res = await cf(fake, ["init", "--name", NAME]);
    expect(res.code, res.stderr).toBe(0);
    expect(verbs(fake)).toEqual([`deploy ${N.worker.ingest}`]);
    expect(fake.calls[0]?.args).toContain("--keep-vars");
    expect(fake.calls[0]?.args).not.toContain("--secrets-file");
    expect(state(N.worker.ingest)).toEqual(before);
  });

  it("says that --quota-* does not apply to a kept ingest Worker", async () => {
    const { fake, state } = await operated();
    fake.containerApps.length = 0;
    const before = state(N.worker.ingest);
    const res = await cf(fake, ["init", "--name", NAME, "--quota-daily", "1GB"]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr).toContain("--quota-daily / --quota-hourly do not apply");
    expect(state(N.worker.ingest)).toEqual(before);
  });

  it.each([false, true])(
    "REL-2: a 503 in the read after the last deploy still returns the credentials (json: %s)",
    async (json) => {
      const fake = new FakeCloudflare();
      const argv = ["init", "--name", NAME, ...(json ? ["--json"] : [])];
      const res = await cf(fake, argv, {
        fetch: async (input, init) => {
          const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
          return path.endsWith("/containers/applications") && fake.workers.has(N.worker.jobs)
            ? new Response("unavailable", { status: 503 })
            : fake.fetch(input, init);
        },
      });
      expect(res.code).toBe(1);
      const key = Object.keys(fake.writeKeys(N.worker.ingest))[0] as string;
      const token = fake.workers.get(N.worker.mcp)?.secrets.MCP_AUTH_TOKENS as string;
      expect(res.stderr).not.toContain(key);
      expect(res.stderr).not.toContain(token);
      if (json) {
        expect(JSON.parse(res.stdout)).toMatchObject({
          ok: false,
          deployment_complete: false,
          failed_step: "deploy_jobs",
          credentials: { write_key: key, mcp_token: token },
        });
      } else {
        expect(res.stdout).toContain(`Write key   ${key}`);
        expect(res.stdout).toContain(`MCP token   ${token}`);
      }

      // The re-run keeps them, and says so instead of reporting a bare success.
      const rerun = await cf(fake, argv);
      expect(rerun.code).toBe(0);
      expect(rerun.stdout + rerun.stderr).not.toContain(key);
      const rotate = `the INGEST_WRITE_KEYS variable on ${N.worker.ingest}`;
      if (json) {
        const out = JSON.parse(rerun.stdout);
        expect(out).toMatchObject({
          ok: true,
          status: "complete",
          credentials_preserved: ["write_key", "mcp_token"],
        });
        expect(out.credentials_note).toContain(rotate);
      } else {
        expect(rerun.stderr).toContain("The existing write keys and MCP token were kept");
        expect(rerun.stderr).toContain(rotate);
        expect(rerun.stderr).toContain(`hapsu keys list --name ${NAME} shows them`);
      }
    },
  );

  const ROTATE = {
    write_key: `the INGEST_WRITE_KEYS variable on ${N.worker.ingest}`,
    mcp_token: `hapsu mcp-token rotate --name ${NAME}`,
  };
  const failDeployOf = (fake: FakeCloudflare, worker: string) => {
    fake.failWrangler = (args) =>
      args[0] === "deploy" && verbs(fake).at(-1) === `deploy ${worker}` ? "boom" : undefined;
  };

  describe.each([false, true])("REL-2: a failed init (json: %s)", (json) => {
    const argv = ["init", "--name", NAME, ...(json ? ["--json"] : [])];
    /** Checks exactly which credentials a failed run reports as kept, and how to rotate them. */
    const expectKept = (
      res: { code: number; stdout: string; stderr: string },
      step: string,
      kept: readonly (keyof typeof ROTATE)[],
    ) => {
      expect(res.code).toBe(1);
      const out = json ? JSON.parse(res.stdout) : undefined;
      if (out) {
        expect(out.failed_step).toBe(step);
        expect(out.credentials_preserved).toEqual(kept.length > 0 ? kept : undefined);
      } else {
        expect(res.stderr).toContain("failed:");
      }
      const note = out ? (out.credentials_note ?? "") : res.stdout + res.stderr;
      for (const name of ["write_key", "mcp_token"] as const) {
        if (kept.includes(name)) expect(note).toContain(ROTATE[name]);
        else expect(note).not.toContain(ROTATE[name]);
      }
      if (kept.length === 0) expect(note).not.toContain("cannot be shown again");
    };

    it("says both credentials were kept when a jobs repair fails", async () => {
      const { fake, state } = await operated();
      fake.containerApps.length = 0;
      const before = [state(N.worker.ingest), state(N.worker.mcp)];
      failDeployOf(fake, N.worker.jobs);
      const res = await cf(fake, argv);
      expectKept(res, "deploy_jobs", ["write_key", "mcp_token"]);
      expect([state(N.worker.ingest), state(N.worker.mcp)]).toEqual(before);
      expect(res.stdout + res.stderr).not.toContain("hk_prod_web");
      expect(res.stdout + res.stderr).not.toContain("operator-token-1");
    });

    it("separates a kept credential from one it issued before failing", async () => {
      const { fake } = await operated();
      fake.workers.delete(N.worker.mcp);
      fake.containerApps.length = 0;
      failDeployOf(fake, N.worker.jobs);
      const res = await cf(fake, argv);
      expectKept(res, "deploy_jobs", ["write_key"]);
      const token = fake.workers.get(N.worker.mcp)?.secrets.MCP_AUTH_TOKENS as string;
      if (json) expect(JSON.parse(res.stdout).credentials).toEqual({ mcp_token: token });
      else expect(res.stdout).toContain(`MCP token   ${token}`);
    });

    it.each([
      ["deploy_ingest", N.worker.ingest],
      ["deploy_mcp", N.worker.mcp],
    ])("does not claim a credential was kept when a fresh %s fails", async (step, worker) => {
      const fake = new FakeCloudflare();
      failDeployOf(fake, worker);
      expectKept(await cf(fake, argv), step, []);
      expect(fake.workers.has(worker)).toBe(false);
    });

    it("claims nothing was kept after --teardown-on-failure removed the instance", async () => {
      const fake = new FakeCloudflare();
      const disposable = [...argv, "--disposable"];
      expect((await cf(fake, disposable)).code).toBe(0);
      fake.containerApps.length = 0;
      failDeployOf(fake, N.worker.jobs);
      expectKept(await cf(fake, [...disposable, "--teardown-on-failure"]), "deploy_jobs", []);
      expect(fake.workers.size).toBe(0);
    });
  });

  it.each([true, false])(
    "REL-2: a deploy that fails shows its credential only if it landed (landed: %s)",
    async (landed) => {
      const fake = new FakeCloudflare();
      const res = await cf(fake, ["init", "--name", NAME, "--json"], {
        deps: {
          wrangler: () => {
            const inner = fake.wrangler();
            return {
              display: inner.display,
              run: async (args, options) => {
                if (args[0] !== "deploy") return inner.run(args, options);
                if (landed) await inner.run(args, options);
                return { code: 1, output: "timed out", timedOut: true };
              },
            };
          },
        },
      });
      expect(res.code).toBe(1);
      const out = JSON.parse(res.stdout);
      expect(out.failed_step).toBe("deploy_ingest");
      const keys = fake.writeKeysText(N.worker.ingest);
      if (landed) {
        expect(out.credentials).toEqual({ write_key: Object.keys(JSON.parse(keys as string))[0] });
      } else {
        expect(out.credentials).toBeUndefined();
      }
    },
  );

  it.each([false, true])(
    "REL-2: Ctrl+C while a Worker deploy is running shows the credential it may have set (json: %s)",
    async (json) => {
      const fake = new FakeCloudflare();
      const exitCodes: unknown[] = [];
      const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
        exitCodes.push(code);
        throw new Error("exited");
      });
      try {
        const out = await cf(fake, ["init", "--name", NAME, ...(json ? ["--json"] : [])], {
          deps: {
            wrangler: () => {
              const inner = fake.wrangler();
              return {
                display: inner.display,
                run: async (args, options) => {
                  const res = await inner.run(args, options);
                  if (args[0] === "deploy" && exitCodes.length === 0) {
                    try {
                      process.emit("SIGINT");
                    } catch {
                      // The real process is gone here; the fake one fails this step.
                    }
                    return { code: 130, output: "interrupted" };
                  }
                  return res;
                },
              };
            },
          },
        });
        expect(exitCodes).toEqual([130]);
        const keys = fake.writeKeysText(N.worker.ingest) as string;
        const key = Object.keys(JSON.parse(keys))[0] as string;
        expect(out.stdout).toContain(
          json ? `"interrupted": true` : "Interrupted after deploy.\n  Write key   ",
        );
        expect(out.stdout).toContain(json ? `"write_key": "${key}"` : `Write key   ${key}`);
        expect(out.stdout).not.toMatch(/mcp_token": |MCP token {3}/);
      } finally {
        exit.mockRestore();
      }
    },
  );

  it("REL-2: after an inline retry the summary prints only the credential not shown yet", async () => {
    const fake = new FakeCloudflare();
    let failed = false;
    fake.failWrangler = (args) => {
      if (args[0] !== "deploy" || failed || !fake.workers.has(N.worker.ingest)) return undefined;
      failed = true;
      return "HTTP 503 service unavailable";
    };
    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: ["", "", "y", "1"],
    });
    expect(res.code, res.stderr).toBe(0);
    expect(failed).toBe(true);
    expect(res.stdout.match(/Write key {3}hk_/g)).toHaveLength(1);
    expect(res.stdout).toContain(
      `MCP token   ${fake.workers.get(N.worker.mcp)?.secrets.MCP_AUTH_TOKENS}`,
    );
  });

  it("interactive: a failed init offers teardown and runs it when the name is typed", async () => {
    const fake = new FakeCloudflare();
    fake.failWrangler = (args) => (args[0] === "deploy" ? "deploy failed" : undefined);
    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      // Accept default project, standard quota, confirm deployment, choose teardown in recovery menu,
      // then type exact instance name to confirm tearing down.
      answers: ["", "", "y", "3", NAME],
    });
    expect(res.code).toBe(1);
    expect(res.prompts.at(-1)).toContain(`Tear down ${NAME} now?`);
    expect(fake.inventory().filter((r) => r.includes("abc123"))).toEqual([]);
  });

  it("interactive: pressing Enter keeps the partial instance", async () => {
    const fake = new FakeCloudflare();
    fake.failWrangler = (args) => (args[0] === "deploy" ? "deploy failed" : undefined);
    await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: ["", "", "y", ""],
    });
    expect(fake.buckets.has(N.bucket)).toBe(true);
  });

  it("--teardown-on-failure removes the instance without asking", async () => {
    const fake = new FakeCloudflare();
    fake.seedForeign();
    const foreign = fake.inventory();
    fake.failWrangler = (args) =>
      args.includes(N.sink.identity_edges) ? "sink failed" : undefined;
    const res = await cf(fake, ["init", "--name", NAME, "--teardown-on-failure", "--json"]);
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({
      ok: false,
      failed_step: "sink_identity_edges",
      torn_down: true,
    });
    expect(fake.inventory()).toEqual(foreign);
  });
});

describe("cf teardown", () => {
  it.each([false, true])(
    "image list 403 never reports clean (resources present: %s)",
    async (present) => {
      const fake = new FakeCloudflare();
      if (present) await cf(fake, ["init", "--disposable", "--name", NAME]);
      fake.failWrangler = (args) =>
        args.slice(0, 3).join(" ") === "containers images list" ? "HTTP 403 forbidden" : undefined;
      const res = await cf(fake, ["teardown", "--name", NAME, "--yes", "--json"]);
      expect(res.code).toBe(1);
      const out = JSON.parse(res.stdout);
      expect(out.ok).toBe(false);
      expect(out.verificationErrors).toEqual([expect.stringContaining("403")]);
    },
  );
  async function initialized(disposable = true) {
    const fake = new FakeCloudflare();
    fake.seedForeign();
    const foreign = fake.inventory();
    await cf(fake, ["init", ...(disposable ? ["--disposable"] : []), "--name", NAME]);
    fake.buckets.get(N.bucket)?.add("__r2_data_catalog/x/data/1.parquet").add("meta/2.json");
    fake.multipart.set(N.bucket, 1);
    fake.api.length = 0;
    fake.calls.length = 0;
    return { fake, foreign };
  }

  it("deletes everything of the instance in order and leaves foreign resources", async () => {
    const { fake, foreign } = await initialized();
    const res = await cf(fake, ["teardown", "--name", NAME, "--yes"]);
    expect(res.stderr).not.toContain("FAILED");
    expect(res.code).toBe(0);
    expect(fake.inventory()).toEqual(foreign);
    expect(res.stdout).toContain(`Teardown of ${NAME} complete`);
    const deletes = fake.api
      .filter((c) => c.method !== "GET")
      .map((c) => c.path.replace(`/accounts/${CF_ACCOUNT}`, ""));
    const at = (pred: (p: string) => boolean) => deletes.findIndex(pred);
    const container = at((p) => p.startsWith("/containers/applications/"));
    const ingest = at((p) => p.includes(`/workers/scripts/${N.worker.ingest}`));
    const cleanup = at((p) => p.includes(`/workers/scripts/${N.worker.jobs}`));
    const pipeline = at((p) => p.startsWith("/pipelines/v1/pipelines/"));
    const sink = at((p) => p.startsWith("/pipelines/v1/sinks/"));
    const stream = at((p) => p.startsWith("/pipelines/v1/streams/"));
    const disable = at((p) => p.endsWith("/disable"));
    const catalogDelete = at((p) => p === `/basin-catalog/${N.bucket}/delete?force=true`);
    const bucket = at((p) => p.startsWith(`/r2/buckets/${N.bucket}`));
    expect(
      [container, ingest, cleanup, pipeline, sink, stream, disable, catalogDelete, bucket].every(
        (i) => i >= 0,
      ),
    ).toBe(true);
    expect(disable).toBeLessThan(catalogDelete);
    expect(catalogDelete).toBeLessThan(bucket);
    expect(fake.catalogs.has(N.bucket)).toBe(false);
    expect(container).toBeLessThan(cleanup);
    expect(ingest).toBeLessThan(cleanup);
    expect(cleanup).toBeLessThan(pipeline);
    expect(pipeline).toBeLessThan(sink);
    expect(sink).toBeLessThan(stream);
    expect(stream).toBeLessThan(disable);
    expect(disable).toBeLessThan(bucket);
    // Only resources of this instance were deleted.
    for (const p of deletes) expect(p).not.toMatch(/staging|p2_abc123|hapsu-p2/);
    // The Durable Object namespaces went with their Workers; staging's are untouched.
    expect(res.stderr).toContain(`do-namespace ${N.worker.ingest}_WriteKeyQuota`);
    expect(fake.namespaces.map((n) => n.script)).toEqual([
      "hapsu-jobs-staging",
      "hapsu-ingest-staging",
    ]);
    // Registry image deleted through Wrangler.
    expect(fake.calls.map((c) => c.args.slice(0, 3).join(" "))).toContain(
      "containers images delete",
    );
  });

  describe("R2 Data Catalog record (#351)", () => {
    const catalogDeletes = (fake: FakeCloudflare) =>
      fake.api.filter((c) => c.path.includes(`/basin-catalog/${N.bucket}/delete`));

    it("drops the tables, disables, deletes the record with force, then empties and deletes the bucket", async () => {
      const { fake } = await initialized();
      const seen: { tables: number; status?: string; keysDeleted: number; bucket: boolean }[] = [];
      fake.catalogDelete = (bucket) => {
        const cat = fake.catalogs.get(bucket);
        seen.push({
          tables: cat?.tables.size ?? -1,
          ...(cat ? { status: cat.status } : {}),
          keysDeleted: fake.deletedBucketKeys.length,
          bucket: fake.buckets.has(bucket),
        });
        return undefined;
      };
      const res = await cf(fake, ["teardown", "--name", NAME, "--yes", "--json"]);
      expect(res.code, res.stderr).toBe(0);
      // Tables dropped and catalog disabled before; nothing emptied and the bucket still there.
      expect(seen).toEqual([{ tables: 0, status: "inactive", keysDeleted: 0, bucket: true }]);
      expect(catalogDeletes(fake).map((c) => c.method)).toEqual(["POST"]);
      expect(catalogDeletes(fake)[0]?.path).toBe(
        `/accounts/${CF_ACCOUNT}/basin-catalog/${N.bucket}/delete?force=true`,
      );
      expect(fake.catalogs.has(N.bucket)).toBe(false);
      expect(fake.deletedBucketKeys.length).toBeGreaterThan(0);
      expect(fake.buckets.has(N.bucket)).toBe(false);
      const out = JSON.parse(res.stdout);
      expect(out.warnings).toEqual([]);
      expect(out.deleted).toContain(`catalog     ${N.bucket} (R2 Data Catalog record)`);
    });

    it("force removes a record whose tables were not dropped", async () => {
      const { fake } = await initialized();
      const cat = fake.catalogs.get(N.bucket);
      expect(cat?.tables.size).toBeGreaterThan(0);
      // An inactive catalog skips the table drop, so the tables are still registered.
      if (cat) cat.status = "inactive";
      const res = await cf(fake, ["teardown", "--name", NAME, "--yes", "--json"]);
      expect(res.code, res.stderr).toBe(0);
      expect(JSON.parse(res.stdout).warnings).toEqual([]);
      expect(fake.catalogs.has(N.bucket)).toBe(false);
    });

    it("a 404 counts as gone", async () => {
      const { fake } = await initialized();
      fake.catalogDelete = (bucket) => {
        fake.catalogs.delete(bucket);
        return Response.json({ success: false, result: null, errors: [] }, { status: 404 });
      };
      const res = await cf(fake, ["teardown", "--name", NAME, "--yes", "--json"]);
      expect(res.code, res.stderr).toBe(0);
      expect(JSON.parse(res.stdout).warnings).toEqual([]);
      expect(fake.buckets.has(N.bucket)).toBe(false);
    });

    it.each([
      [409, "catalog record delete: HTTP 409 catalog is busy"],
      [500, "catalog record delete: HTTP 500 catalog is busy"],
      [429, "catalog record delete: HTTP 429 catalog is busy"],
    ])(
      "a %i stays a warning after one POST, the rest of teardown runs, and the record left is reported",
      async (status, warning) => {
        const { fake } = await initialized();
        fake.catalogDelete = () =>
          Response.json(
            { success: false, result: null, errors: [{ code: 1, message: "catalog is busy" }] },
            { status },
          );
        const res = await cf(fake, ["teardown", "--name", NAME, "--yes", "--json"]);
        expect(res.code, res.stderr).toBe(0);
        const out = JSON.parse(res.stdout);
        expect(out.warnings).toEqual([
          warning,
          `R2 Data Catalog record of ${N.bucket} is still there (status inactive)`,
        ]);
        expect(res.stderr).toContain(`is still there`);
        expect(catalogDeletes(fake)).toHaveLength(1);
        expect(out.deleted.join("\n")).not.toContain("R2 Data Catalog record");
        expect(out.deleted).toContain(
          `bucket      ${N.bucket} (catalog active, tables hapsu.events, hapsu.identity_edges)`,
        );
        expect(fake.catalogs.get(N.bucket)?.status).toBe("inactive");
        expect(fake.buckets.has(N.bucket)).toBe(false);
      },
    );

    it.each([
      ["a 409 error envelope", 409],
      ["a 200 with success false", 200],
    ])(
      "a failed confirming read (%s) is reported as could not confirm, never as removed",
      async (_label, status) => {
        const { fake } = await initialized();
        fake.catalogDelete = () =>
          Response.json({ success: false, result: null, errors: [] }, { status: 500 });
        let reads = 0;
        fake.catalogRead = () =>
          ++reads === 1
            ? undefined // discovery
            : Response.json(
                { success: false, result: null, errors: [{ code: 1, message: "busy" }] },
                { status },
              );
        const res = await cf(fake, ["teardown", "--name", NAME, "--yes", "--json"]);
        expect(res.code, res.stderr).toBe(0);
        const out = JSON.parse(res.stdout);
        expect(out.warnings).toEqual([
          "catalog record delete: HTTP 500",
          `could not confirm that the R2 Data Catalog record of ${N.bucket} is gone: HTTP ${status} busy`,
        ]);
        expect(out.deleted.join("\n")).not.toContain("R2 Data Catalog record");
        expect(catalogDeletes(fake)).toHaveLength(1);
      },
    );

    it("a preserved bucket is kept without any catalog change (catalog calls are read-only)", async () => {
      const { fake } = await initialized();
      fake.failWrangler = (args) =>
        args.slice(0, 3).join(" ") === "containers images list" ? "HTTP 403 forbidden" : undefined;
      const res = await cf(fake, ["teardown", "--name", NAME, "--yes", "--json"]);
      expect(res.code).toBe(1);
      const out = JSON.parse(res.stdout);
      expect(out.deleted.join("\n")).not.toContain("R2 Data Catalog record");
      expect(fake.buckets.has(N.bucket)).toBe(true);
      const catalogCalls = fake.api.filter((c) => /\/(r2|basin)-catalog\//.test(c.path));
      expect(catalogCalls.length).toBeGreaterThan(0);
      expect(catalogCalls.every((c) => c.method === "GET")).toBe(true);
      expect(fake.catalogs.get(N.bucket)?.status).toBe("active");
    });

    it("a delete answering 200 with success false is a warning, confirmed by a strict read", async () => {
      const { fake } = await initialized();
      fake.catalogDelete = () =>
        Response.json(
          { success: false, result: null, errors: [{ code: 1, message: "busy" }] },
          { status: 200 },
        );
      const res = await cf(fake, ["teardown", "--name", NAME, "--yes", "--json"]);
      expect(res.code, res.stderr).toBe(0);
      const out = JSON.parse(res.stdout);
      expect(out.warnings).toEqual([
        "catalog record delete: HTTP 200 busy",
        `R2 Data Catalog record of ${N.bucket} is still there (status inactive)`,
      ]);
      expect(out.deleted.join("\n")).not.toContain("R2 Data Catalog record");
      expect(catalogDeletes(fake)).toHaveLength(1);
    });

    it.each([
      [409, "always"],
      [200, "always"],
      [409, "first"],
      [200, "first"],
    ] as const)(
      "a failed discovery read (HTTP %i, %s read) is not taken as no catalog: the record is still deleted",
      async (status, mode) => {
        const { fake } = await initialized();
        const atDelete: { tables: number | undefined; status: string | undefined }[] = [];
        fake.catalogDelete = (bucket) => {
          const cat = fake.catalogs.get(bucket);
          atDelete.push({ tables: cat?.tables.size, status: cat?.status });
          return undefined;
        };
        let reads = 0;
        fake.catalogRead = () =>
          mode === "always" || ++reads === 1
            ? Response.json(
                { success: false, result: null, errors: [{ code: 1, message: "busy" }] },
                { status },
              )
            : undefined;
        const res = await cf(fake, ["teardown", "--name", NAME, "--yes", "--json"]);
        expect(res.code, res.stderr).toBe(0);
        const out = JSON.parse(res.stdout);
        expect(out.warnings).toEqual(
          mode === "always" ? [`catalog read: HTTP ${status} busy`] : [],
        );
        expect(catalogDeletes(fake)).toHaveLength(1);
        // Disable precedes the delete; a recovered read also drops the tables first.
        const paths = fake.api.map((c) => c.path);
        const disable = paths.findIndex((p) => p.endsWith(`/r2-catalog/${N.bucket}/disable`));
        const del = paths.findIndex((p) => p.includes(`/basin-catalog/${N.bucket}/delete`));
        expect(disable).toBeGreaterThanOrEqual(0);
        expect(disable).toBeLessThan(del);
        expect(atDelete).toEqual([{ tables: mode === "first" ? 0 : 2, status: "inactive" }]);
        expect(fake.catalogs.has(N.bucket)).toBe(false);
        expect(fake.buckets.has(N.bucket)).toBe(false);
        expect(out.deleted).toContain(`catalog     ${N.bucket} (R2 Data Catalog record)`);
      },
    );

    it("a recovered discovery read followed by a refused delete leaves a disabled, emptied catalog", async () => {
      const { fake } = await initialized();
      let reads = 0;
      fake.catalogRead = () =>
        ++reads === 1
          ? Response.json(
              { success: false, result: null, errors: [{ code: 1, message: "busy" }] },
              { status: 409 },
            )
          : undefined;
      fake.catalogDelete = () =>
        Response.json(
          { success: false, result: null, errors: [{ code: 1, message: "refused" }] },
          { status: 409 },
        );
      const res = await cf(fake, ["teardown", "--name", NAME, "--yes", "--json"]);
      expect(res.code, res.stderr).toBe(0);
      const out = JSON.parse(res.stdout);
      expect(out.warnings).toEqual([
        "catalog record delete: HTTP 409 refused",
        `R2 Data Catalog record of ${N.bucket} is still there (status inactive)`,
      ]);
      expect(fake.catalogs.get(N.bucket)).toMatchObject({ status: "inactive" });
      expect(fake.catalogs.get(N.bucket)?.tables.size).toBe(0);
      expect(catalogDeletes(fake)).toHaveLength(1);
      expect(out.deleted.join("\n")).not.toContain("R2 Data Catalog record");
    });

    it("makes no delete call when the bucket has no catalog", async () => {
      const { fake } = await initialized();
      fake.catalogs.delete(N.bucket);
      const res = await cf(fake, ["teardown", "--name", NAME, "--yes", "--json"]);
      expect(res.code, res.stderr).toBe(0);
      expect(catalogDeletes(fake)).toEqual([]);
      expect(fake.api.some((c) => c.path.endsWith("/disable"))).toBe(false);
      expect(JSON.parse(res.stdout).deleted.join("\n")).not.toContain("R2 Data Catalog record");
    });

    it("--dry-run lists the record and makes no delete call", async () => {
      const { fake } = await initialized();
      const res = await cf(fake, ["teardown", "--name", NAME, "--dry-run"]);
      expect(res.code).toBe(0);
      expect(res.stderr).toContain(`  catalog     ${N.bucket} (R2 Data Catalog record)\n`);
      expect(catalogDeletes(fake)).toEqual([]);
      expect(fake.catalogs.get(N.bucket)?.status).toBe("active");
    });

    it("a protected instance is refused before any catalog call", async () => {
      const { fake } = await initialized();
      const res = await cf(fake, ["teardown", "--name", NAME, "--yes"], {
        env: env({ HAPSU_PROTECTED_INSTANCES: NAME }),
      });
      expect(res.code).toBe(2);
      expect(fake.api).toEqual([]);
      expect(fake.catalogs.get(N.bucket)?.status).toBe("active");
    });

    it("a bucket without a valid ownership marker is refused before any catalog change (discovery only reads)", async () => {
      const { fake } = await initialized();
      fake.setBucketObject(N.bucket, "_hapsu/instance.json", "not json");
      const res = await cf(fake, ["teardown", "--name", NAME, "--yes"]);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(`refusing to tear down ${NAME}`);
      const catalogCalls = fake.api.filter((c) => /\/(r2|basin)-catalog\//.test(c.path));
      expect(catalogCalls).toEqual([
        { method: "GET", path: `/accounts/${CF_ACCOUNT}/r2-catalog/${N.bucket}` },
      ]);
      expect(fake.catalogs.get(N.bucket)?.status).toBe("active");
    });
  });

  it("asks for the instance name on a terminal for a non-disposable instance; a wrong answer deletes nothing", async () => {
    const { fake } = await initialized(false);
    const before = fake.inventory();
    const res = await cf(fake, ["teardown", "--name", NAME], {
      interactive: true,
      answers: ["yes"],
    });
    expect(res.code).toBe(1);
    expect(res.prompts[0]).toContain(`Type the instance name (${NAME})`);
    expect(res.stderr).toContain("This permanently deletes");
    expect(res.stderr).toContain(`worker      ${N.worker.ingest}`);
    expect(fake.inventory()).toEqual(before);
  });

  it("asks again after a wrong name; Enter then cancels and deletes nothing (F8)", async () => {
    const { fake, foreign } = await initialized(false);
    const before = fake.inventory();
    const cancelled = await cf(fake, ["teardown", "--name", NAME], {
      interactive: true,
      answers: ["prod", ""],
    });
    expect(cancelled.code).toBe(1);
    expect(cancelled.prompts).toHaveLength(2);
    expect(cancelled.prompts[1]).toBe(
      `That is not ${NAME}. Type it exactly, or press Enter to cancel: `,
    );
    expect(cancelled.stderr).toContain("Not confirmed: nothing was deleted.");
    expect(fake.inventory()).toEqual(before);

    const retried = await cf(fake, ["teardown", "--name", NAME], {
      interactive: true,
      answers: ["prod", NAME],
    });
    expect(retried.code).toBe(0);
    expect(fake.inventory()).toEqual(foreign);
  });

  it("typing the name deletes a non-disposable instance", async () => {
    const { fake, foreign } = await initialized(false);
    const res = await cf(fake, ["teardown", "--name", NAME], {
      interactive: true,
      answers: [NAME],
    });
    expect(res.code).toBe(0);
    expect(fake.inventory()).toEqual(foreign);
  });

  it("refuses without --yes when there is no terminal", async () => {
    const { fake } = await initialized();
    const before = fake.inventory();
    const res = await cf(fake, ["teardown", "--name", NAME]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("pass --yes");
    expect(fake.inventory()).toEqual(before);
  });

  it("--dry-run lists and deletes nothing", async () => {
    const { fake } = await initialized();
    const before = fake.inventory();
    const res = await cf(fake, ["teardown", "--name", NAME, "--dry-run"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Dry run");
    expect(fake.inventory()).toEqual(before);
  });

  it("an instance that does not exist is a no-op", async () => {
    const fake = new FakeCloudflare();
    fake.seedForeign();
    const before = fake.inventory();
    const res = await cf(fake, ["teardown", "--name", "hapsu-p2zzzzzz", "--yes"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("nothing of hapsu-p2zzzzzz exists");
    expect(fake.inventory()).toEqual(before);
  });

  it("a Durable Object namespace left after its Worker is reported as a leftover", async () => {
    const { fake } = await initialized();
    fake.namespaces.push({
      id: "f".repeat(32),
      script: "gone",
      class: "WriteKeyQuota",
      name: `${N.worker.ingest}_Orphan`,
    });
    const res = await cf(fake, ["teardown", "--name", NAME, "--yes", "--json"]);
    expect(res.code).toBe(1);
    const out = JSON.parse(res.stdout) as { leftovers: string[] };
    expect(out.leftovers).toEqual([`do-namespace ${N.worker.ingest}_Orphan`]);
  });

  it("reports what is left and exits 1 when a delete fails", async () => {
    const { fake } = await initialized();
    fake.deny.add("/pipelines/v1/streams/");
    const res = await cf(fake, ["teardown", "--name", NAME, "--yes", "--json"]);
    expect(res.code).toBe(1);
    const out = JSON.parse(res.stdout) as { ok: boolean; leftovers: string[] };
    expect(out.ok).toBe(false);
    expect(out.leftovers.some((l) => l.includes(N.stream.events))).toBe(true);
  });
});

describe("cf status", () => {
  it("reports a complete instance with URLs and no secret values", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    const res = await cf(fake, ["status", "--name", NAME]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Config: complete");
    expect(res.stdout).toContain(`https://${N.worker.ingest}.${SUBDOMAIN}.workers.dev`);
    expect(res.stdout).toContain("/healthz HTTP 200");
    expect(res.stdout).toMatch(
      new RegExp(
        `quota\\s+${N.worker.ingest}_WriteKeyQuota\\s+yes \\(Durable Object, per write key\\)`,
      ),
    );
    const mcp = fake.workers.get(N.worker.mcp)?.secrets ?? {};
    // BASIN_BUCKET is stored as a secret but is the bucket name, shown on purpose.
    const secretValues = [
      mcp.BASIN_SQL_TOKEN,
      mcp.MCP_AUTH_TOKENS,
      mcp.BASIN_ACCOUNT_ID,
    ] as string[];
    for (const v of [...secretValues, DEPLOY_TOKEN, DATA_TOKEN])
      expect(res.stdout).not.toContain(v);
  });

  it("ends with one plain health line and keeps each container on its own row (F9)", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    // A real jobs Worker has three container applications (jobs, import, gdpr).
    const jobsApp = fake.containerApps[0];
    if (!jobsApp) throw new Error("no container app");
    for (const kind of ["import", "gdpr"]) {
      fake.containerApps.push({
        ...jobsApp,
        id: `c-${kind}`,
        name: `${N.worker.jobs}-${kind}container`,
      });
    }
    const res = await cf(fake, ["status", "--name", NAME]);
    expect(res.code).toBe(0);
    expect(res.stdout.trimEnd().split("\n").at(-1)).toBe(
      "Health: healthy (every resource present; ingest /healthz HTTP 200, mcp /healthz HTTP 200)",
    );
    const containerRows = res.stdout.split("\n").filter((l) => l.startsWith("container"));
    expect(containerRows).toHaveLength(3);
    const tableLines = (res.stdout.split("\n\n")[0] ?? "").split("\n");
    expect(tableLines.some((l) => l.startsWith("container"))).toBe(true);
    // Only the catalog row's own long state text can pass 120 columns; no row widens NAME.
    for (const line of tableLines.filter((l) => !l.startsWith("catalog")))
      expect(line.length).toBeLessThanOrEqual(120);
    // JSON keeps one container resource.
    const json = JSON.parse((await cf(fake, ["status", "--name", NAME, "--json"])).stdout) as {
      resources: { kind: string }[];
    };
    expect(json.resources.filter((r) => r.kind === "container")).toHaveLength(1);

    const down = await run(["status", "--name", NAME], {
      env: env(),
      fetch: async (input, init) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u === `https://${N.worker.ingest}.${SUBDOMAIN}.workers.dev/healthz`)
          return new Response("down", { status: 500 });
        return fake.fetch(input, init);
      },
      cf: deps(fake),
    });
    expect(down.stdout.trimEnd().split("\n").at(-1)).toBe(
      "Health: not healthy (ingest /healthz HTTP 500)",
    );
  });

  it("reads each pipeline's run state and keeps the healthy output when both run (#411)", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    const res = await cf(fake, ["status", "--name", NAME]);
    expect(res.code).toBe(0);
    for (const t of ["events", "identity_edges"] as const) {
      const id = fake.pipelines.get(N.pipeline[t]);
      expect(
        fake.api.some(
          (c) => c.method === "GET" && c.path.endsWith(`/pipelines/v1/pipelines/${id}`),
        ),
      ).toBe(true);
      expect(res.stdout).toMatch(new RegExp(`pipeline\\s+${N.pipeline[t]}\\s+yes\n`));
    }
    expect(res.stdout.trimEnd().split("\n").at(-1)).toBe(
      "Health: healthy (every resource present; ingest /healthz HTTP 200, mcp /healthz HTTP 200)",
    );
    const json = JSON.parse((await cf(fake, ["status", "--name", NAME, "--json"])).stdout) as {
      resources: { kind: string; state: string }[];
    };
    expect(json.resources.filter((r) => r.kind === "pipeline").map((r) => r.state)).toEqual([
      "yes",
      "yes",
    ]);
  });

  it("reports a failed pipeline with its reason and not as healthy (#411)", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    const reason = "Basin Catalog: failed to authenticate catalog (Forbidden).";
    fake.pipelineStatus.set(N.pipeline.events, { status: "failed", failure_reason: reason });
    const res = await cf(fake, ["status", "--name", NAME]);
    expect(res.stdout).toContain(`yes (FAILED: ${reason})`);
    expect(res.stdout).toMatch(new RegExp(`pipeline\\s+${N.pipeline.identity_edges}\\s+yes\n`));
    expect(res.stdout.trimEnd().split("\n").at(-1)).toBe(
      `Health: not healthy (pipeline ${N.pipeline.events} failed: ${reason})`,
    );
    const json = JSON.parse((await cf(fake, ["status", "--name", NAME, "--json"])).stdout) as {
      resources: { kind: string; name: string; state: string }[];
    };
    expect(json.resources.find((r) => r.name === N.pipeline.events)?.state).toBe(
      `yes (FAILED: ${reason})`,
    );
  });

  it("says a pipeline's state is unknown, not healthy, when it cannot be read (#411)", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    fake.deny.add(`/pipelines/v1/pipelines/${fake.pipelines.get(N.pipeline.identity_edges)}`);
    const res = await cf(fake, ["status", "--name", NAME]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Config: complete");
    expect(res.stdout).toMatch(
      new RegExp(
        `pipeline\\s+${N.pipeline.identity_edges}\\s+yes \\(status unknown: could not read it\\)`,
      ),
    );
    expect(res.stdout.trimEnd().split("\n").at(-1)).toBe(
      `Health: not healthy (pipeline ${N.pipeline.identity_edges} status unknown)`,
    );
  });

  it.each([
    ["blank", "", "unknown"],
    ["whitespace-only", "   ", "unknown"],
    ["padded failed", " failed ", "failed"],
    ["padded running", " running ", "running"],
  ])("trims a %s pipeline state before judging it (#411)", async (_label, status, expected) => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    fake.pipelineStatus.set(N.pipeline.events, { status, failure_reason: "sink down" });
    const res = await cf(fake, ["status", "--name", NAME, "--json"]);
    const json = JSON.parse(res.stdout) as {
      resources: { name: string; state: string }[];
    };
    const health = (await cf(fake, ["status", "--name", NAME])).stdout.trimEnd().split("\n").at(-1);
    const state = json.resources.find((r) => r.name === N.pipeline.events)?.state;
    if (expected === "unknown") {
      expect(state).toBe("yes (status unknown: could not read it)");
      expect(health).toBe(`Health: not healthy (pipeline ${N.pipeline.events} status unknown)`);
    } else if (expected === "failed") {
      expect(state).toBe("yes (FAILED: sink down)");
      expect(health).toBe(`Health: not healthy (pipeline ${N.pipeline.events} failed: sink down)`);
    } else {
      expect(state).toBe("yes");
      expect(health).toMatch(/^Health: healthy /);
    }
  });

  it("redacts, flattens and caps a failure reason before showing it (#411)", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    const bearer = "synthetic-unregistered-sink-credential-0123456789";
    const reason = `sink rejected Bearer ${bearer}\nsecond line\t${"x".repeat(600)}`;
    fake.pipelineStatus.set(N.pipeline.events, { status: "failed", failure_reason: reason });
    const text = (await cf(fake, ["status", "--name", NAME])).stdout;
    const json = JSON.parse((await cf(fake, ["status", "--name", NAME, "--json"])).stdout) as {
      resources: { name: string; state: string }[];
    };
    const state = json.resources.find((r) => r.name === N.pipeline.events)?.state ?? "";
    const shown = state.replace(/^yes \(FAILED: /, "").replace(/\)$/, "");
    expect(shown.startsWith("sink rejected Bearer <redacted> second line x")).toBe(true);
    expect(shown).toHaveLength(512);
    expect(shown).not.toMatch(/[\n\t]/);
    for (const out of [text, JSON.stringify(json)]) expect(out).not.toContain(bearer);
    expect(text.trimEnd().split("\n").at(-1)).toBe(
      `Health: not healthy (pipeline ${N.pipeline.events} failed: ${shown})`,
    );
  });

  it("shows the deployed version beside the CLI version (#330)", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    const mcpVars = fake.workers.get(N.worker.mcp)?.config.vars as Record<string, string>;
    mcpVars.HAPSU_VERSION = "0.0.1";
    const res = await cf(fake, ["status", "--name", NAME]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(`Version     deployed 0.0.1, CLI ${pkg.version}\n`);
    const json = await cf(fake, ["status", "--name", NAME, "--json"]);
    expect(json.code).toBe(0);
    expect((JSON.parse(json.stdout) as { version: unknown }).version).toEqual({
      deployed: "0.0.1",
      cli: pkg.version,
    });
  });

  it("shows an unknown deployed version and still succeeds when the mcp Worker has none (#330)", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    const mcpVars = fake.workers.get(N.worker.mcp)?.config.vars as Record<string, string>;
    delete mcpVars.HAPSU_VERSION;
    const res = await cf(fake, ["status", "--name", NAME]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(`Version     deployed unknown, CLI ${pkg.version}\n`);
    expect(res.stdout).toContain("Config: complete");
    const json = await cf(fake, ["status", "--name", NAME, "--json"]);
    expect(json.code).toBe(0);
    expect((JSON.parse(json.stdout) as { version: unknown }).version).toEqual({
      deployed: null,
      cli: pkg.version,
    });
  });

  it("names what is missing and exits 1", async () => {
    const fake = new FakeCloudflare();
    fake.failWrangler = (args) =>
      args[0] === "deploy" && fake.calls.filter((c) => c.args[0] === "deploy").length === 2
        ? "x"
        : undefined;
    await cf(fake, ["init", "--name", NAME]);
    const res = await cf(fake, ["status", "--name", NAME, "--json"]);
    expect(res.code).toBe(1);
    const s = JSON.parse(res.stdout) as {
      complete: boolean;
      workers: Record<string, { exists: boolean }>;
    };
    expect(s.complete).toBe(false);
    expect(s.workers.ingest?.exists).toBe(true);
    expect(s.workers.mcp?.exists).toBe(false);
  });

  it("prints Pipelines drop metrics from GraphQL using HAPSU_ANALYTICS_TOKEN and --hours", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    const eventsPipeId = fake.pipelines.get(N.pipeline.events);
    fake.graphql = (body) =>
      Response.json({
        data: {
          viewer: {
            accounts: [
              body.variables.pipelineId === eventsPipeId
                ? {
                    pipelinesOperatorAdaptiveGroups: [
                      { sum: { bytesIn: 1000, recordsIn: 50, decodeErrors: 2 } },
                    ],
                    pipelinesUserErrorsAdaptiveGroups: [
                      {
                        count: 2,
                        dimensions: {
                          date: "2026-11-29",
                          errorFamily: "deserialization",
                          errorType: "type_mismatch",
                        },
                      },
                    ],
                  }
                : {
                    pipelinesOperatorAdaptiveGroups: [
                      { sum: { bytesIn: 200, recordsIn: 4, decodeErrors: 0 } },
                    ],
                    pipelinesUserErrorsAdaptiveGroups: [],
                  },
            ],
          },
        },
        errors: null,
      });

    const res = await cf(fake, ["status", "--name", NAME, "--hours", "6"], {
      env: env({ HAPSU_ANALYTICS_TOKEN: ANALYTICS_TOKEN }),
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(
      "Pipeline drops (6h): events 2 (deserialization/type_mismatch=2; records_in 50, decode_errors 2); identity_edges 0 (records_in 4, decode_errors 0)\nNote: Cloudflare Pipelines counts are sampled estimates and may read 0 at low volume",
    );
    expect(fake.graphqlCalls).toHaveLength(2);
    expect(fake.graphqlCalls.every((c) => c.token === ANALYTICS_TOKEN)).toBe(true);
    expect(res.stdout).not.toContain(ANALYTICS_TOKEN);
    expect(res.stderr).not.toContain(ANALYTICS_TOKEN);

    const json = await cf(fake, ["status", "--name", NAME, "--hours", "6", "--json"], {
      env: env({ HAPSU_ANALYTICS_TOKEN: ANALYTICS_TOKEN }),
    });
    expect(json.stdout).not.toContain("sampled");
    expect(JSON.parse(json.stdout).pipeline_drops.pipelines.events).toEqual({
      pipeline_id: eventsPipeId,
      available: true,
      dropped: 2,
      decode_errors: 2,
      records_in: 50,
      truncated: false,
      by_error: { "deserialization/type_mismatch": 2 },
    });
  });

  it("keeps exit 0 on a complete instance when Account Analytics: Read is unavailable", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    fake.graphql = () => new Response("forbidden", { status: 403 });

    const res = await cf(fake, ["status", "--name", NAME]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Pipeline drops (24h): unavailable");
    expect(res.stdout).not.toContain("sampled");
    expect(res.stdout).toContain("HAPSU_ANALYTICS_TOKEN");
    expect(res.stdout).toContain("Config: complete");

    const jsonRes = await cf(fake, ["status", "--name", NAME, "--json"]);
    expect(jsonRes.code).toBe(0);
    const out = JSON.parse(jsonRes.stdout) as {
      complete: boolean;
      pipeline_drops: { available: boolean; reason: string };
    };
    expect(out.complete).toBe(true);
    expect(out.pipeline_drops.available).toBe(false);
    expect(out.pipeline_drops.reason).toContain("HTTP 403");
  });

  it("rejects out-of-range --hours on cf status", async () => {
    const fake = new FakeCloudflare();
    for (const bad of ["0", "721", "abc", "1.5"]) {
      const res = await cf(fake, ["status", "--name", NAME, "--hours", bad]);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("--hours");
    }
  });

  it("reports workers.dev off without probing dead URLs or emitting null/mcp", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    (fake.workers.get(N.worker.mcp) as { workersDev: boolean }).workersDev = false;
    fake.workerRequests.length = 0;

    const textRes = await cf(fake, ["status", "--name", NAME]);
    expect(textRes.code).toBe(0);
    expect(textRes.stdout).toContain("workers.dev off");
    expect(textRes.stdout).not.toContain(`https://${N.worker.mcp}.${SUBDOMAIN}.workers.dev`);
    expect(fake.workerRequests.map((r) => r.url)).toEqual([
      `https://${N.worker.ingest}.${SUBDOMAIN}.workers.dev/healthz`,
    ]);

    const jsonRes = await cf(fake, ["status", "--name", NAME, "--json"]);
    expect(jsonRes.code).toBe(0);
    const out = JSON.parse(jsonRes.stdout) as {
      complete: boolean;
      urls: { ingest: string | null; mcp: string | null };
      workers: Record<
        string,
        { name: string; workers_dev: boolean | null; url: string | null; healthz: string }
      >;
    };
    expect(out.complete).toBe(true);
    expect(out.urls.mcp).toBeNull();
    expect(out.workers.mcp).toMatchObject({
      name: N.worker.mcp,
      workers_dev: false,
      url: null,
      healthz: "-",
    });
    expect(out.workers.ingest?.workers_dev).toBe(true);

    // Also prove missing account subdomain never produces "null/mcp".
    fake.subdomain = null;
    const noSub = JSON.parse((await cf(fake, ["status", "--name", NAME, "--json"])).stdout) as {
      urls: { ingest: string | null; mcp: string | null };
    };
    expect(noSub.urls).toEqual({ ingest: null, mcp: null });
  });

  it("flags catalog maintenance drift on min_snapshots_to_keep without clobbering Workers on repair, and warns on target_size_mb", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    const cat = fake.catalogs.get(NAME);
    expect(cat?.targetSizeMb).toBe("128");
    expect(cat?.minSnapshotsToKeep).toBe(5);

    const ingestWorker = fake.workers.get(N.worker.ingest);
    const mcpWorker = fake.workers.get(N.worker.mcp);
    if (!ingestWorker || !mcpWorker) throw new Error("missing workers");
    const originalWriteKeys = fake.writeKeysText(N.worker.ingest) as string;
    const originalWriteKey = Object.keys(JSON.parse(originalWriteKeys))[0] as string;
    const originalMcpToken = mcpWorker.secrets.MCP_AUTH_TOKENS as string;
    mcpWorker.config.vars = { ...(mcpWorker.config.vars as object), ACCESS_AUD: "aud-tag" };
    mcpWorker.workersDev = false;

    // target_size_mb drift is shown as an advisory warning, not an incomplete instance.
    if (cat) cat.targetSizeMb = "512";
    const targetWarn = await cf(fake, ["status", "--name", NAME]);
    expect(targetWarn.code).toBe(0);
    expect(targetWarn.stdout).toContain("512MB, expected 128MB");

    // min_snapshots_to_keep drift fails completeness (GDPR invariant).
    if (cat) cat.minSnapshotsToKeep = 100;
    const drifted = await cf(fake, ["status", "--name", NAME]);
    expect(drifted.code).toBe(1);
    expect(drifted.stdout).toContain("retain 100, expected 5");

    // Re-running init repairs ONLY snapshot-expiration: 0 Worker deploys, keys/vars/workers.dev intact.
    const callsBefore = fake.calls.length;
    const repaired = await cf(fake, ["init", "--name", NAME]);
    expect(repaired.code, repaired.stderr).toBe(0);
    expect(verbs(fake).slice(callsBefore)).toEqual([
      `basin catalog snapshot-expiration enable ${N.bucket}`,
    ]);
    expect(fake.catalogs.get(NAME)?.minSnapshotsToKeep).toBe(5);
    expect(fake.writeKeysText(N.worker.ingest)).toBe(originalWriteKeys);
    expect(mcpWorker.secrets.MCP_AUTH_TOKENS).toBe(originalMcpToken);
    expect((mcpWorker.config.vars as Record<string, string>).ACCESS_AUD).toBe("aud-tag");
    expect(mcpWorker.workersDev).toBe(false);
    expect(repaired.stdout).not.toMatch(/(Write key|MCP token) {3}/);

    // Prove the original write key still works live against ingest.
    const ingestRes = await fake.fetch(
      `https://${N.worker.ingest}.${SUBDOMAIN}.workers.dev/v1/track`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Basic ${Buffer.from(`${originalWriteKey}:`).toString("base64")}`,
        },
        body: JSON.stringify({ type: "track", event: "still_works", anonymousId: "a1" }),
      },
    );
    expect(ingestRes.status).toBe(200);
  });

  it("falls back cleanly in cf status when /subdomain is denied", async () => {
    const fake = new FakeCloudflare();
    await cf(fake, ["init", "--name", NAME]);
    fake.deny.add(`/workers/scripts/${N.worker.mcp}/subdomain`);
    const res = await cf(fake, ["status", "--name", NAME, "--json"]);
    expect(res.code).toBe(0);
    const out = JSON.parse(res.stdout) as {
      complete: boolean;
      workers: Record<string, { workers_dev: boolean | null }>;
    };
    expect(out.complete).toBe(true);
    expect(out.workers.mcp?.workers_dev).toBeNull();
    expect(out.workers.ingest?.workers_dev).toBe(true);
  });
});

describe("wrangler output", () => {
  it("tail keeps the explanatory last lines", () => {
    expect(tail("a\n\n🪵 Logs were written\nb\n─────\nc", 2)).toBe("b\nc");
  });
});

describe("cf upgrade", () => {
  async function installed() {
    const fake = new FakeCloudflare();
    fake.seedForeign();
    expect((await cf(fake, ["init", "--name", NAME, "--quota-daily", "10MB"])).code).toBe(0);
    fake.calls.length = fake.api.length = fake.workerRequests.length = 0;
    return fake;
  }
  const args = ["upgrade", "--name", NAME, "--json", "--verify-timeout", "0"];

  type Schema = { fields: { name: string; type: string; required?: boolean; sql_name?: string }[] };

  it.each(TABLES)("reads %s details instead of trusting the resource listing", async (table) => {
    const fake = await installed();
    const schema = fake.streamSchemas.get(N.stream[table]) as Schema;
    // JSON key/field ordering and omitted optional defaults do not change the contract.
    schema.fields.reverse();
    for (const field of schema.fields) {
      field.sql_name = field.name;
      if (!field.required) delete field.required;
    }
    const result = await cf(fake, args);
    expect(result.code, result.stderr).toBe(0);
    expect(fake.api).toContainEqual({
      method: "GET",
      path: `/accounts/${CF_ACCOUNT}/pipelines/v1/streams/${fake.streams.get(N.stream[table])}`,
    });
  });

  it.each([
    ["missing", "missing field project_id"],
    ["extra", "unexpected field unexpected_column"],
    ["type", "project_id.type"],
    ["required", "project_id.required"],
    ["sql_name", "project_id.sql_name"],
    ["duplicate", "duplicate field project_id"],
  ])("rejects %s fields in either stream before any deployment", async (mode, message) => {
    for (const table of TABLES) {
      const fake = await installed();
      const schema = fake.streamSchemas.get(N.stream[table]) as Schema;
      const first = schema.fields[0];
      if (!first) throw new Error("missing test schema");
      if (mode === "missing") schema.fields.shift();
      if (mode === "extra") schema.fields.push({ name: "unexpected_column", type: "string" });
      if (mode === "type") first.type = "int32";
      if (mode === "required") first.required = false;
      if (mode === "sql_name") first.sql_name = "renamed_column";
      if (mode === "duplicate") schema.fields.push({ ...first });
      const before = structuredClone([...fake.workers]);
      const result = await cf(fake, args);
      expect(result.code, result.stderr).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        deployed: [],
        error: expect.stringContaining(message),
      });
      expect(fake.calls).toEqual([]);
      expect(fake.workerRequests).toEqual([]);
      expect(fake.api.every((c) => c.method === "GET")).toBe(true);
      expect([...fake.workers]).toEqual(before);
    }
  });

  it.each([[], ["--dry-run"], ["--skip-verify"], ...APPS.map((app) => ["--only", app])])(
    "refuses a legacy 27-column stream with options %j",
    async (...options) => {
      const fake = await installed();
      const schema = structuredClone(recorded.schemas.events);
      fake.streamSchemas.set(N.stream.events, schema);
      expect(schema.fields).toHaveLength(27);
      const result = await cf(fake, [...args, ...options]);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        deployed: [],
        error: expect.stringContaining("Stream schema mismatch for events"),
      });
      for (const field of ["page_host", "page_path", "referrer_host"])
        expect(result.stderr).toContain(`missing field ${field}`);
      expect(result.stderr).toContain("hapsu init");
      expect(fake.calls).toEqual([]);
    },
  );

  it.each([
    undefined,
    null,
    {},
    { fields: [] },
    { fields: "bad" },
    { fields: [null] },
    { fields: [{ name: "x", type: "string", required: "false" }] },
  ])("fails closed for an unreadable schema %j", async (schema) => {
    const fake = await installed();
    fake.streamSchemas.set(N.stream.identity_edges, schema);
    const result = await cf(fake, args);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      deployed: [],
      error: expect.stringContaining("identity_edges remote stream"),
    });
    expect(fake.calls).toEqual([]);
  });

  it.each(["inferred", "unknown-option", "metadata_key", "unit"])(
    "refuses a changed %s schema attribute",
    async (attribute) => {
      const fake = await installed();
      const schema = fake.streamSchemas.get(N.stream.events) as {
        fields: Record<string, unknown>[];
        inferred?: boolean;
      };
      if (attribute === "inferred") schema.inferred = true;
      else {
        const field = schema.fields.find((f) => f.type === "timestamp");
        if (!field) throw new Error("missing timestamp field in test schema");
        field[attribute] = attribute === "unit" ? "second" : "changed";
      }
      const result = await cf(fake, args);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, deployed: [] });
      expect(fake.calls).toEqual([]);
    },
  );

  it.each([403, 404, 503, 200])("fails closed on HTTP %s stream lookup failure", async (status) => {
    const fake = await installed();
    const path = `/pipelines/v1/streams/${fake.streams.get(N.stream.identity_edges)}`;
    const result = await cf(fake, args, {
      fetch: (input, init) =>
        String(input).endsWith(path)
          ? Promise.resolve(
              Response.json(
                status === 200
                  ? { success: true }
                  : {
                      success: false,
                      errors: [{ message: `denied ${DEPLOY_TOKEN} ${CF_ACCOUNT}` }],
                    },
                { status },
              ),
            )
          : fake.fetch(input, init),
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, deployed: [] });
    expect(fake.calls).toEqual([]);
    expect(fake.workerRequests).toEqual([]);
    expect(result.stderr).toContain("Cannot verify identity_edges remote stream schema");
    expect(result.stderr).toContain("No Workers were deployed");
    for (const secret of [DEPLOY_TOKEN, CF_ACCOUNT])
      expect(result.stderr + result.stdout).not.toContain(secret);
  });

  it("redeploys all three in place with the existing data path, variables and secret values", async () => {
    const fake = await installed();
    for (const worker of fake.workers.values()) {
      worker.secrets.EXTRA = "operator-set-value";
      worker.config.vars = { ...(worker.config.vars as object), CUSTOM: "operator-set" };
    }
    // An instance deployed by an older release: the upgrade moves the reported version forward.
    const mcpVars = fake.workers.get(N.worker.mcp)?.config.vars as Record<string, string>;
    expect(mcpVars.HAPSU_VERSION).toBe(pkg.version);
    mcpVars.HAPSU_VERSION = "0.0.1";
    const before = [...fake.workers].map(([name, w]) => [
      name,
      structuredClone(w.secrets),
      structuredClone(w.config.vars),
    ]);
    const inventory = fake.inventory();
    const events = fake.ingestEvents.length;
    const result = await cf(fake, args, { env: { CF_API_TOKEN: DEPLOY_TOKEN } });
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, deployed: APPS, verified: APPS });
    expect(verbs(fake)).toEqual(APPS.map((app) => `deploy ${N.worker[app]}`));
    expect(
      fake.calls.every(
        (c) =>
          c.args.includes("--keep-vars") &&
          !c.args.includes("--secrets-file") &&
          !existsSync(c.configPath as string),
      ),
    ).toBe(true);
    expect(fake.calls.map((c) => c.config?.vars)).toEqual(
      APPS.map((app) => ({
        HAPSU_INSTANCE: NAME,
        ...(app === "mcp" ? { HAPSU_VERSION: pkg.version } : {}),
      })),
    );
    expect(fake.calls[0]?.config?.pipelines).toEqual([
      { binding: "EVENTS_STREAM", stream: fake.streams.get(N.stream.events) },
      { binding: "IDENTITY_EDGES_STREAM", stream: fake.streams.get(N.stream.identity_edges) },
    ]);
    expect([...fake.workers].map(([name, w]) => [name, w.secrets, w.config.vars])).toEqual(
      before.map(([name, secrets, vars]) => [
        name,
        secrets,
        name === N.worker.mcp ? { ...(vars as object), HAPSU_VERSION: pkg.version } : vars,
      ]),
    );
    expect(fake.inventory()).toEqual(inventory);
    expect(fake.api.every((c) => c.method === "GET")).toBe(true);
    expect(
      fake.workerRequests.map((r) => [r.url, r.method, r.headers.get("authorization")]),
    ).toEqual(
      ["ingest", "mcp"].map((app) => [
        `https://${NAME}-${app}.${SUBDOMAIN}.workers.dev/healthz`,
        "GET",
        null,
      ]),
    );
    expect(fake.api.filter((c) => c.path.endsWith("/deployments"))).toHaveLength(3);
    expect(fake.ingestEvents.length).toBe(events);
  });

  it.each(APPS)("upgrades only %s", async (app) => {
    const fake = await installed();
    const result = await cf(fake, [...args, "--only", app, "--account-id", CF_ACCOUNT], {
      deps: { dockerAvailable: async () => app === "jobs" },
    });
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ deployed: [app], verified: [app] });
    expect(verbs(fake)).toEqual([`deploy ${N.worker[app]}`]);
    expect(fake.workerRequests).toHaveLength(app === "jobs" ? 0 : 1);
  });

  // 0.1.0-rc.1 jobs Workers have no HAPSU_IMPORT_SOURCES, so `hapsu import mixpanel` refuses
  // them (jobs_worker_outdated). The upgrade adds the var from the current jobs config.
  const JOBS_SOURCES = (
    parseJsonc(
      readFileSync(new URL("../../../apps/jobs/wrangler.jsonc", import.meta.url), "utf8"),
    ) as {
      vars: Record<string, string>;
    }
  ).vars.HAPSU_IMPORT_SOURCES;
  it.each([[[]], [["--only", "jobs"]]])(
    "adds HAPSU_IMPORT_SOURCES to a jobs Worker that lacks it (options %j)",
    async (options) => {
      expect(JOBS_SOURCES).toBe("posthog,mixpanel,mixpanel-profiles");
      const fake = await installed();
      const jobs = fake.workers.get(N.worker.jobs);
      const vars = jobs?.config.vars as Record<string, string>;
      delete vars.HAPSU_IMPORT_SOURCES;
      vars.CUSTOM = "operator-set";
      const before = structuredClone(vars);
      const result = await cf(fake, [...args, ...options], {
        deps: { dockerAvailable: async () => true },
      });
      expect(result.code, result.stderr).toBe(0);
      const deploy = fake.calls.find((c) => c.config?.name === N.worker.jobs);
      expect(deploy?.args).toContain("--keep-vars");
      expect(deploy?.config?.vars).toEqual({
        HAPSU_INSTANCE: NAME,
        HAPSU_IMPORT_SOURCES: JOBS_SOURCES,
      });
      expect(fake.workers.get(N.worker.jobs)?.config.vars).toEqual({
        ...before,
        HAPSU_IMPORT_SOURCES: JOBS_SOURCES,
      });
    },
  );

  it.each(["posthog", ""])(
    "keeps an existing HAPSU_IMPORT_SOURCES value %j on the jobs Worker",
    async (existing) => {
      const fake = await installed();
      const vars = fake.workers.get(N.worker.jobs)?.config.vars as Record<string, string>;
      vars.HAPSU_IMPORT_SOURCES = existing;
      const result = await cf(fake, [...args, "--only", "jobs"], {
        deps: { dockerAvailable: async () => true },
      });
      expect(result.code, result.stderr).toBe(0);
      expect(fake.calls.map((c) => c.config?.vars)).toEqual([{ HAPSU_INSTANCE: NAME }]);
      expect(fake.workers.get(N.worker.jobs)?.config.vars).toMatchObject({
        HAPSU_IMPORT_SOURCES: existing,
      });
    },
  );

  it("keeps a HAPSU_IMPORT_SOURCES Secret that /secrets lists but /settings omits", async () => {
    const fake = await installed();
    const jobs = fake.workers.get(N.worker.jobs);
    if (!jobs) throw new Error("missing jobs Worker");
    delete (jobs.config.vars as Record<string, string>).HAPSU_IMPORT_SOURCES;
    jobs.secrets.HAPSU_IMPORT_SOURCES = "operator-secret";
    const settingsPath = `/workers/scripts/${N.worker.jobs}/settings`;
    const result = await cf(fake, [...args, "--only", "jobs"], {
      deps: { dockerAvailable: async () => true },
      fetch: async (input, init) => {
        const res = await fake.fetch(input, init);
        if (!new URL(String(input)).pathname.endsWith(settingsPath) || init?.method === "PATCH")
          return res;
        const body = (await res.json()) as { result: { bindings: { name: string }[] } };
        body.result.bindings = body.result.bindings.filter(
          (b) => b.name !== "HAPSU_IMPORT_SOURCES",
        );
        return Response.json(body, { status: res.status });
      },
    });
    expect(result.code, result.stderr).toBe(0);
    expect(fake.calls.map((c) => c.config?.vars)).toEqual([{ HAPSU_INSTANCE: NAME }]);
    expect(fake.workers.get(N.worker.jobs)?.secrets.HAPSU_IMPORT_SOURCES).toBe("operator-secret");
  });

  // #372: a Worker whose deployed vars predate the release (each row drops one release var the
  // Worker never had and changes another one the operator set). The upgrade sends only the
  // missing var with the release value, plus the marker and version; the changed one is kept.
  it.each([
    ["ingest", "MAX_BATCH_EVENTS", "QUOTA_DAILY_BYTES"],
    ["mcp", "MAX_SCAN_BYTES", "HAPSU_NAMESPACE"],
    ["jobs", "HAPSU_NAMESPACE", "HAPSU_IMPORT_SOURCES"],
  ] as const)(
    "adds a release var %s lacks (%s) and keeps a set one (%s)",
    async (app, added, kept) => {
      const fake = await installed();
      const vars = fake.workers.get(N.worker[app])?.config.vars as Record<string, string>;
      const release = vars[added];
      expect(release).toBeTruthy();
      delete vars[added];
      vars[kept] = "operator-set";
      const before = structuredClone(vars);
      const result = await cf(fake, [...args, "--only", app], {
        deps: { dockerAvailable: async () => app === "jobs" },
      });
      expect(result.code, result.stderr).toBe(0);
      expect(fake.calls.map((c) => c.config?.vars)).toEqual([
        {
          HAPSU_INSTANCE: NAME,
          ...(app === "mcp" ? { HAPSU_VERSION: pkg.version } : {}),
          [added]: release,
        },
      ]);
      expect(fake.calls[0]?.args).toContain("--keep-vars");
      expect(fake.workers.get(N.worker[app])?.config.vars).toEqual({ ...before, [added]: release });
    },
  );

  it("sends no release var that the Worker holds as a Secret", async () => {
    const fake = await installed();
    const ingest = fake.workers.get(N.worker.ingest);
    if (!ingest) throw new Error("missing ingest Worker");
    delete (ingest.config.vars as Record<string, string>).PRIVACY_COLLECT_IP;
    ingest.secrets.PRIVACY_COLLECT_IP = "operator-secret";
    const result = await cf(fake, [...args, "--only", "ingest"]);
    expect(result.code, result.stderr).toBe(0);
    expect(fake.calls.map((c) => c.config?.vars)).toEqual([{ HAPSU_INSTANCE: NAME }]);
    // The fake replaces the Worker object on deploy: read the deployed one back.
    expect(fake.workers.get(N.worker.ingest)?.secrets.PRIVACY_COLLECT_IP).toBe("operator-secret");
  });

  /** A fetch that rewrites one Worker's GET /settings or /secrets answer. */
  const rewrite =
    (
      fake: Awaited<ReturnType<typeof installed>>,
      worker: string,
      edit: { settingsStatus?: number; bindings?: (b: { name: string }[]) => unknown[] },
      secrets404 = false,
    ) =>
    async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? "GET";
      if (secrets404 && method === "GET" && path.endsWith(`/workers/scripts/${worker}/secrets`))
        return Response.json(
          { success: false, errors: [{ message: "not found" }] },
          { status: 404 },
        );
      const res = await fake.fetch(input, init);
      if (method !== "GET" || !path.endsWith(`/workers/scripts/${worker}/settings`)) return res;
      if (edit.settingsStatus)
        return Response.json(
          { success: false, errors: [{ message: "forbidden" }] },
          { status: edit.settingsStatus },
        );
      const body = (await res.json()) as { result: { bindings: { name: string }[] } };
      if (edit.bindings) body.result.bindings = edit.bindings(body.result.bindings) as never;
      return Response.json(body, { status: res.status });
    };

  it("refuses before any deploy to add a var while the ingest secret list is unreadable", async () => {
    const fake = await installed();
    const ingest = fake.workers.get(N.worker.ingest);
    if (!ingest) throw new Error("missing ingest Worker");
    // A Secret that /settings omits (partial read) and a 404 from /secrets.
    delete (ingest.config.vars as Record<string, string>).PRIVACY_COLLECT_USER_AGENT;
    ingest.secrets.PRIVACY_COLLECT_USER_AGENT = "false";
    const result = await cf(fake, [...args, "--json"], {
      deps: { dockerAvailable: async () => true },
      fetch: rewrite(
        fake,
        N.worker.ingest,
        { bindings: (b) => b.filter((x) => x.name !== "PRIVACY_COLLECT_USER_AGENT") },
        true,
      ),
    });
    expect(result.code).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, deployed: [] });
    expect(result.stderr).toContain("PRIVACY_COLLECT_USER_AGENT");
    expect(fake.workers.get(N.worker.ingest)?.secrets.PRIVACY_COLLECT_USER_AGENT).toBe("false");
  });

  it("still upgrades ingest with an unreadable secret list when no var needs adding", async () => {
    const fake = await installed();
    const result = await cf(fake, [...args, "--only", "ingest"], {
      fetch: rewrite(fake, N.worker.ingest, {}, true),
    });
    expect(result.code, result.stderr).toBe(0);
    expect(fake.calls.map((c) => c.config?.vars)).toEqual([{ HAPSU_INSTANCE: NAME }]);
  });

  it.each(APPS)("an HTTP 403 on %s settings stops the whole plan", async (app) => {
    const fake = await installed();
    const result = await cf(fake, [...args, "--json"], {
      deps: { dockerAvailable: async () => true },
      fetch: rewrite(fake, N.worker[app], { settingsStatus: 403 }),
    });
    expect(result.code).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, deployed: [] });
  });

  it.each([
    ["ingest", "MAX_BATCH_EVENTS"],
    ["mcp", "MAX_SCAN_BYTES"],
    ["jobs", "HAPSU_NAMESPACE"],
  ] as const)("a non-var %s binding named %s suppresses the release default", async (app, name) => {
    const fake = await installed();
    const vars = fake.workers.get(N.worker[app])?.config.vars as Record<string, string>;
    delete vars[name];
    const result = await cf(fake, [...args, "--only", app], {
      deps: { dockerAvailable: async () => app === "jobs" },
      fetch: rewrite(fake, N.worker[app], {
        bindings: (b) => [...b, { type: "kv_namespace", name, namespace_id: "0".repeat(32) }],
      }),
    });
    expect(result.code, result.stderr).toBe(0);
    expect(fake.calls.map((c) => c.config?.vars)).toEqual([
      { HAPSU_INSTANCE: NAME, ...(app === "mcp" ? { HAPSU_VERSION: pkg.version } : {}) },
    ]);
  });

  it("dry-run validates the entire plan without any deployment or health traffic", async () => {
    const fake = await installed();
    (fake.workers.get(N.worker.mcp) as { workersDev: boolean }).workersDev = false;
    const result = await cf(fake, [...args, "--dry-run"], {
      deps: { dockerAvailable: async () => false },
    });
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      dry_run: true,
      workers: APPS,
      workers_dev: { ingest: true, mcp: false, jobs: false },
      deployed: [],
      verified: [],
    });
    expect(fake.calls).toEqual([]);
    expect(fake.workerRequests).toEqual([]);
    expect(fake.api.every((c) => c.method === "GET")).toBe(true);
  });

  it.each(["instance", "bucket", "catalog", "stream", "pipeline", "sink", "worker", "secret"])(
    "refuses a missing %s before deploying any Worker",
    async (missing) => {
      const fake = missing === "instance" ? new FakeCloudflare() : await installed();
      if (missing === "bucket") fake.buckets.delete(NAME);
      if (missing === "catalog") fake.catalogs.delete(NAME);
      if (missing === "stream") fake.streams.delete(N.stream.identity_edges);
      if (missing === "sink") fake.sinks.delete(N.sink.events);
      if (missing === "pipeline") fake.pipelines.delete(N.pipeline.events);
      if (missing === "worker") fake.workers.delete(N.worker.jobs);
      if (missing === "secret") delete fake.workers.get(N.worker.mcp)?.secrets.MCP_AUTH_TOKENS;
      const result = await cf(fake, args);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        deployed: [],
        error: expect.stringContaining("hapsu status"),
      });
      expect(fake.calls).toEqual([]);
    },
  );

  it("reports a failed health check after an applied deploy and stops before the next Worker", async () => {
    const fake = await installed();
    const result = await cf(fake, args, {
      fetch: (input, init) =>
        String(input).endsWith("/healthz")
          ? Promise.resolve(new Response(null, { status: 503 }))
          : fake.fetch(input, init),
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      deployed: ["ingest"],
      verified: [],
      error: expect.stringContaining("/healthz: HTTP 503"),
    });
    expect(fake.calls).toHaveLength(1);
  });

  it("checks the private cleanup deployment and supports explicitly skipping verification", async () => {
    const fake = await installed();
    fake.deny.add(`/workers/scripts/${N.worker.jobs}/deployments`);
    const result = await cf(fake, [...args, "--only", "jobs"]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      deployed: ["jobs"],
      verified: [],
    });
    const skip = await cf(fake, [...args, "--skip-verify", "--only", "jobs"]);
    expect(skip.code).toBe(0);
    expect(JSON.parse(skip.stdout)).toMatchObject({
      ok: true,
      deployed: ["jobs"],
      verified: [],
    });
  });

  it("retries a transient deploy and redacts credentials from a terminal failure", async () => {
    const fake = await installed();
    fake.failWrangler = () =>
      fake.calls.length === 1 ? "HTTP 503" : `Forbidden ${DEPLOY_TOKEN} ${CF_ACCOUNT}`;
    const result = await cf(fake, args);
    expect(result.code).toBe(1);
    expect(fake.calls).toHaveLength(2);
    expect(result.stdout).toContain("Forbidden");
    for (const value of [DEPLOY_TOKEN, CF_ACCOUNT])
      expect(result.stderr + result.stdout).not.toContain(value);
  });

  it("preserves operator-disabled workers.dev on ingest and mcp and skips workers.dev health checks", async () => {
    const fake = await installed();
    (fake.workers.get(N.worker.mcp) as { workersDev: boolean }).workersDev = false;
    (fake.workers.get(N.worker.ingest) as { workersDev: boolean }).workersDev = false;
    fake.subdomain = null;

    const result = await cf(fake, args);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, deployed: APPS, verified: APPS });
    expect(fake.calls.map((c) => [c.config?.name, c.config?.workers_dev])).toEqual(
      APPS.map((app) => [N.worker[app], false]),
    );
    expect(fake.calls.map((c) => c.config?.preview_urls)).toEqual([false, false, false]);
    expect(fake.workers.get(N.worker.ingest)?.workersDev).toBe(false);
    expect(fake.workers.get(N.worker.mcp)?.workersDev).toBe(false);
    expect(fake.workers.get(N.worker.jobs)?.workersDev).toBe(false);
    expect(fake.workerRequests).toEqual([]);
    expect(fake.api.filter((c) => c.path.endsWith("/deployments"))).toHaveLength(3);
  });

  it("checks ingest health while preserving mcp workers.dev disabled in a mixed hardening setup", async () => {
    const fake = await installed();
    (fake.workers.get(N.worker.mcp) as { workersDev: boolean }).workersDev = false;

    const result = await cf(fake, ["upgrade", "--name", NAME, "--verify-timeout", "0"]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("mcp (workers.dev off: /healthz skipped)");
    expect(result.stdout).toContain("jobs (private)");
    expect(fake.calls.map((c) => [c.config?.name, c.config?.workers_dev])).toEqual([
      [N.worker.ingest, true],
      [N.worker.mcp, false],
      [N.worker.jobs, false],
    ]);
    expect(fake.workerRequests.map((r) => r.url)).toEqual([
      `https://${N.worker.ingest}.${SUBDOMAIN}.workers.dev/healthz`,
    ]);

    // Also verify --only mcp skips /healthz cleanly while preserving workers_dev: false.
    fake.calls.length = fake.workerRequests.length = 0;
    const onlyMcp = await cf(fake, [...args, "--only", "mcp"]);
    expect(onlyMcp.code, onlyMcp.stderr).toBe(0);
    expect(JSON.parse(onlyMcp.stdout)).toMatchObject({
      ok: true,
      workers_dev: { mcp: false },
      deployed: ["mcp"],
      verified: ["mcp"],
      health_skipped: ["mcp"],
    });
    expect(fake.workerRequests).toEqual([]);
  });

  it("forces cleanup workers_dev to false even if remotely enabled", async () => {
    const fake = await installed();
    (fake.workers.get(N.worker.jobs) as { workersDev: boolean }).workersDev = true;

    const result = await cf(fake, [...args, "--only", "jobs"]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      workers_dev: { jobs: false },
      deployed: ["jobs"],
      verified: ["jobs"],
      health_skipped: ["jobs"],
    });
    expect(fake.calls[0]?.config?.workers_dev).toBe(false);
    expect(fake.workers.get(N.worker.jobs)?.workersDev).toBe(false);
  });

  it("requires --skip-verify when subdomain is absent and an upgraded Worker has workers.dev enabled", async () => {
    const fake = await installed();
    fake.subdomain = null;

    const blocked = await cf(fake, [...args, "--only", "ingest"]);
    expect(blocked.code).toBe(1);
    expect(JSON.parse(blocked.stdout)).toMatchObject({
      ok: false,
      deployed: [],
      error: expect.stringContaining("--skip-verify"),
    });
    expect(fake.calls).toEqual([]);

    const skipped = await cf(fake, [...args, "--only", "ingest", "--skip-verify"]);
    expect(skipped.code, skipped.stderr).toBe(0);
    expect(JSON.parse(skipped.stdout)).toMatchObject({
      ok: true,
      deployed: ["ingest"],
      verified: [],
    });
  });

  it.each(["forbidden", "not-found", "missing-enabled"] as const)(
    "fails closed before deploying when /subdomain responds with %s",
    async (mode) => {
      const fake = await installed();
      if (mode === "forbidden") {
        fake.deny.add(`/workers/scripts/${N.worker.mcp}/subdomain`);
      }
      const customFetch: typeof fetch = (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/scripts/${N.worker.mcp}/subdomain`)) {
          if (mode === "not-found")
            return Promise.resolve(
              Response.json(
                { success: false, result: null, errors: [{ code: 404 }] },
                { status: 404 },
              ),
            );
          if (mode === "missing-enabled")
            return Promise.resolve(Response.json({ success: true, result: {} }, { status: 200 }));
        }
        return fake.fetch(input, init);
      };

      const result = await cf(fake, args, { fetch: customFetch });
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        deployed: [],
        verified: [],
        error: expect.stringContaining("/subdomain"),
      });
      expect(fake.calls).toEqual([]);
    },
  );
});

// Issue #320: the write keys are the plain-text variable INGEST_WRITE_KEYS, which a
// `wrangler deploy` without --keep-vars deletes (live 2026-12-16: 503 config_error within
// seconds). One test per ingest deploy path; each fails if the keys would be dropped.
describe("write keys survive every ingest deploy path (#320)", () => {
  const ingestDeploys = (fake: FakeCloudflare) =>
    fake.calls.filter((c) => c.args[0] === "deploy" && c.config?.name === N.worker.ingest);
  const vars = (c: { config?: Record<string, unknown> } | undefined) =>
    (c?.config?.vars ?? {}) as Record<string, string>;
  const OPERATOR = JSON.stringify({ hk_prod_mobile: "app", hk_prod_web: "web" });

  /** A complete instance whose ingest map is `where`, set by the operator. */
  async function live(where: "variable" | "secret") {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--name", NAME])).code).toBe(0);
    const w = fake.workers.get(N.worker.ingest);
    if (!w) throw new Error("no ingest Worker");
    const v = w.config.vars as Record<string, string>;
    delete v.INGEST_WRITE_KEYS;
    if (where === "variable") v.INGEST_WRITE_KEYS = OPERATOR;
    else w.secrets.INGEST_WRITE_KEYS = OPERATOR;
    v.QUOTA_DAILY_BYTES = "5000000";
    fake.calls.length = 0;
    return { fake, ingest: () => structuredClone(fake.workers.get(N.worker.ingest)) };
  }
  const dropMap = (fake: FakeCloudflare) => {
    const v = (fake.workers.get(N.worker.ingest)?.config.vars ?? {}) as Record<string, string>;
    delete v.INGEST_WRITE_KEYS;
  };
  const dropQuota = (fake: FakeCloudflare) =>
    fake.namespaces.splice(
      fake.namespaces.findIndex((n) => n.class === "WriteKeyQuota"),
      1,
    );

  it("init, new Worker: the map is a var in the config, no secrets file, key never in progress output", async () => {
    const fake = new FakeCloudflare();
    let leaked = "";
    fake.failWrangler = (args) => {
      // Real Wrangler prints every var the config names; show it in a failed deploy's output.
      if (args[0] !== "deploy") return undefined;
      const config = readFileSync(args[args.indexOf("-c") + 1] as string, "utf8");
      if (!config.includes("INGEST_WRITE_KEYS") || leaked) return undefined;
      leaked = config;
      const map = JSON.parse(config).vars.INGEST_WRITE_KEYS as string;
      return `env.INGEST_WRITE_KEYS (${JSON.stringify(map)})   Environment Variable\nboom`;
    };
    const first = await cf(fake, ["init", "--name", NAME]);
    expect(first.code).toBe(1);
    const key = Object.keys(JSON.parse(JSON.parse(leaked).vars.INGEST_WRITE_KEYS))[0] as string;
    expect(first.stderr).toContain("boom");
    expect(first.stderr).not.toContain(key);
    fake.failWrangler = undefined;
    const res = await cf(fake, ["init", "--name", NAME]);
    expect(res.code, res.stderr).toBe(0);
    const [d] = ingestDeploys(fake).slice(-1);
    expect(d?.args).not.toContain("--keep-vars");
    expect(d?.args).not.toContain("--secrets-file");
    expect(Object.values(JSON.parse(vars(d).INGEST_WRITE_KEYS as string))).toEqual(["default"]);
    expect(fake.writeKeysText(N.worker.ingest)).toBe(vars(d).INGEST_WRITE_KEYS);
    expect(res.stderr).not.toContain(Object.keys(fake.writeKeys(N.worker.ingest))[0] as string);
    // No other Worker ever gets the map.
    for (const c of fake.calls.filter((x) => x.config?.name !== N.worker.ingest))
      expect(JSON.stringify(c.config ?? {})).not.toContain("INGEST_WRITE_KEYS");
  });

  it.each(["variable", "secret"] as const)(
    "init repair (resume) of an existing ingest Worker with a %s map: --keep-vars, map never in the config, kept byte-identical",
    async (where) => {
      const { fake, ingest } = await live(where);
      dropQuota(fake);
      const before = ingest();
      const res = await cf(fake, ["init", "--name", NAME, "--json"]);
      expect(res.code, res.stderr).toBe(0);
      const [d] = ingestDeploys(fake);
      expect(ingestDeploys(fake)).toHaveLength(1);
      expect(d?.args).toContain("--keep-vars");
      expect(d?.args).not.toContain("--secrets-file");
      expect(vars(d).INGEST_WRITE_KEYS).toBeUndefined();
      expect(ingest()?.secrets).toEqual(before?.secrets);
      expect(ingest()?.config.vars).toEqual(before?.config.vars);
      expect(fake.writeKeysText(N.worker.ingest)).toBe(OPERATOR);
      const out = JSON.parse(res.stdout);
      expect(out.credentials?.write_key).toBeUndefined();
      expect(out.credentials_preserved).toContain("write_key");
    },
  );

  it("init repair of an ingest Worker that lost its map: issues one as a var, with --keep-vars, other vars kept", async () => {
    const { fake } = await live("variable");
    const v = fake.workers.get(N.worker.ingest)?.config.vars as Record<string, string>;
    delete v.INGEST_WRITE_KEYS;
    const dry = await cf(fake, ["init", "--name", NAME, "--dry-run"]);
    expect(dry.stdout).toContain("sets missing INGEST_WRITE_KEYS");
    fake.calls.length = 0;
    const res = await cf(fake, ["init", "--name", NAME, "--json"]);
    expect(res.code, res.stderr).toBe(0);
    const [d] = ingestDeploys(fake);
    expect(d?.args).toContain("--keep-vars");
    const issued = JSON.parse(res.stdout).credentials.write_key as string;
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ [issued]: "default" });
    // The deploy replaced the Worker record, so read it again.
    const after = fake.workers.get(N.worker.ingest)?.config.vars as Record<string, string>;
    expect(after.QUOTA_DAILY_BYTES).toBe("5000000");
    expect((await cf(fake, ["status", "--name", NAME])).code).toBe(0);
  });

  it("init with a map binding whose text is missing on settings GETs 1 and 3 keeps the map: no deploy, no PATCH", async () => {
    const { fake } = await live("variable");
    let gets = 0;
    const res = await cf(fake, ["init", "--name", NAME, "--json"], {
      fetch: async (input, init) => {
        const u = String(input instanceof Request ? input.url : input);
        const res = await fake.fetch(input, init);
        if (
          !u.endsWith(`/scripts/${N.worker.ingest}/settings`) ||
          (init?.method ?? "GET") !== "GET"
        )
          return res;
        gets++;
        if (gets !== 1 && gets !== 3) return res;
        const env = (await res.json()) as {
          result: { bindings: { name: string; text?: string }[] };
        };
        for (const b of env.result.bindings) if (b.name === "INGEST_WRITE_KEYS") delete b.text;
        return Response.json(env);
      },
    });
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).credentials?.write_key).toBeUndefined();
    expect(fake.writeKeysText(N.worker.ingest)).toBe(OPERATOR);
    expect(ingestDeploys(fake)).toEqual([]);
    expect(fake.settingsPatches).toEqual([]);
  });

  it("init repair with no map on settings GET 1 and an unreadable map on the pre-issue GET 3 issues no key", async () => {
    const { fake } = await live("variable");
    dropMap(fake);
    let gets = 0;
    const res = await cf(fake, ["init", "--name", NAME, "--json"], {
      fetch: async (input, init) => {
        const u = String(input instanceof Request ? input.url : input);
        if (
          !u.endsWith(`/scripts/${N.worker.ingest}/settings`) ||
          (init?.method ?? "GET") !== "GET"
        )
          return fake.fetch(input, init);
        // GET 3 is the re-read right before a key would be issued: the map is back, text unreadable.
        if (++gets === 3) {
          const v = fake.workers.get(N.worker.ingest)?.config.vars as Record<string, string>;
          v.INGEST_WRITE_KEYS = OPERATOR;
        }
        const res = await fake.fetch(input, init);
        if (gets !== 3) return res;
        const env = (await res.json()) as {
          result: { bindings: { name: string; text?: string }[] };
        };
        for (const b of env.result.bindings) if (b.name === "INGEST_WRITE_KEYS") delete b.text;
        return Response.json(env);
      },
    });
    expect(res.code, res.stderr).toBe(0);
    expect(gets).toBeGreaterThanOrEqual(3);
    expect(JSON.parse(res.stdout).credentials?.write_key).toBeUndefined();
    expect(fake.writeKeysText(N.worker.ingest)).toBe(OPERATOR);
    expect(ingestDeploys(fake).length).toBeGreaterThan(0);
    for (const d of ingestDeploys(fake)) {
      expect(d.args).toContain("--keep-vars");
      expect(vars(d).INGEST_WRITE_KEYS).toBeUndefined();
    }
  });

  it("init repair keeps a map that appears after discovery (hapsu keys migrate ran meanwhile) and issues no key", async () => {
    const { fake } = await live("variable");
    dropMap(fake);
    let settingsGets = 0;
    const res = await cf(fake, ["init", "--name", NAME, "--json"], {
      fetch: async (input, init) => {
        const u = String(input instanceof Request ? input.url : input);
        if (
          u.endsWith(`/scripts/${N.worker.ingest}/settings`) &&
          (init?.method ?? "GET") === "GET"
        ) {
          // The 2nd read is the repair's, after discovery found no map: the map is back now.
          if (++settingsGets === 2) {
            const v = fake.workers.get(N.worker.ingest)?.config.vars as Record<string, string>;
            v.INGEST_WRITE_KEYS = OPERATOR;
          }
        }
        return fake.fetch(input, init);
      },
    });
    expect(res.code, res.stderr).toBe(0);
    expect(settingsGets).toBeGreaterThanOrEqual(2);
    expect(fake.writeKeysText(N.worker.ingest)).toBe(OPERATOR);
    expect(JSON.parse(res.stdout).credentials?.write_key).toBeUndefined();
    for (const d of ingestDeploys(fake)) {
      expect(d.args).toContain("--keep-vars");
      expect(
        (d.config?.vars as Record<string, string> | undefined)?.INGEST_WRITE_KEYS,
      ).toBeUndefined();
      expect(d.config?.vars).toBeDefined();
    }
  });

  it.each([
    ["variable", []],
    ["variable", ["--only", "ingest"]],
    ["secret", []],
    ["secret", ["--only", "ingest"]],
  ] as const)(
    "upgrade (%s map, %j): --keep-vars, only marker and version vars sent, map byte-identical",
    async (where, extra) => {
      const { fake, ingest } = await live(where);
      const before = ingest();
      const res = await cf(fake, [
        "upgrade",
        "--name",
        NAME,
        "--json",
        "--verify-timeout",
        "0",
        ...extra,
      ]);
      expect(res.code, res.stderr).toBe(0);
      const [d] = ingestDeploys(fake);
      expect(ingestDeploys(fake)).toHaveLength(1);
      expect(d?.args).toContain("--keep-vars");
      expect(Object.keys(vars(d)).sort()).toEqual(
        Object.keys(vars(d))
          .filter((k) => k === "HAPSU_INSTANCE" || k === "HAPSU_RELEASE_VERSION")
          .sort(),
      );
      expect(fake.writeKeysText(N.worker.ingest)).toBe(OPERATOR);
      expect(ingest()?.secrets).toEqual(before?.secrets);
    },
  );

  it("upgrade refuses an ingest Worker without a map instead of deploying it", async () => {
    const { fake } = await live("variable");
    dropMap(fake);
    const res = await cf(fake, ["upgrade", "--name", NAME, "--json", "--verify-timeout", "0"]);
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).error).toContain("ingest variable INGEST_WRITE_KEYS");
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ["variable", "2 keys (app: 1, web: 1)", { location: "variable", count: 2 }],
    ["secret", "stored as a secret (not readable; run hapsu keys migrate", { location: "secret" }],
  ] as const)("status shows the %s map as a count, never a key", async (where, text, json) => {
    const { fake } = await live(where);
    const plain = await cf(fake, ["status", "--name", NAME]);
    expect(plain.code, plain.stderr).toBe(0);
    expect(plain.stdout).toContain(text);
    const out = await cf(fake, ["status", "--name", NAME, "--json"]);
    expect(JSON.parse(out.stdout).write_keys).toMatchObject(json);
    for (const r of [plain, out]) expect(r.stdout).not.toContain("hk_prod_");
  });

  it("status reports a missing map and the instance as incomplete", async () => {
    const { fake } = await live("variable");
    dropMap(fake);
    const res = await cf(fake, ["status", "--name", NAME]);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("MISSING (ingest answers 503)");
  });
});
