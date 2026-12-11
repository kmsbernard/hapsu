import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { APPS, instanceNames, TABLES } from "../src/cf/naming.ts";
import { packageSource, repoSource, resolveSource, workerConfig } from "../src/cf/source.ts";
import { runUpgrade } from "../src/cf/upgrade.ts";
import { CF_ACCOUNT, DEPLOY_TOKEN, FakeCloudflare } from "./fake-cloudflare.ts";
import recorded from "./fixtures/stream-schemas-20261130.json" with { type: "json" };
import { fakeIo, run } from "./helpers.ts";

const cliDir = resolve(import.meta.dirname, "..");
const repo = resolve(cliDir, "../..");
const temp = mkdtempSync(join(tmpdir(), "hapsu-package-test-"));
const dist = join(temp, "dist");
const names = instanceNames("hapsu-packabc123");
const streamIds = { events: "e".repeat(32), identity_edges: "f".repeat(32) };
// An unreachable proxy and an environment without credentials exercise the offline release path.
const env = {
  PATH: process.env.PATH,
  CI: "true",
  WRANGLER_SEND_METRICS: "false",
  HTTPS_PROXY: "http://127.0.0.1:1",
  HTTP_PROXY: "http://127.0.0.1:1",
};

beforeAll(() => {
  execFileSync(process.execPath, ["build.mjs", "--with-workers"], {
    cwd: cliDir,
    env,
    stdio: "pipe",
  });
  cpSync(join(cliDir, "dist"), dist, { recursive: true });
}, 60000);
afterAll(() => rmSync(temp, { recursive: true, force: true }));

describe("packaged Workers", () => {
  it("compares against the selected package's schema, not the CLI checkout's schema", async () => {
    const fake = new FakeCloudflare();
    const options = {
      env: { CF_API_TOKEN: DEPLOY_TOKEN, CF_ACCOUNT_ID: CF_ACCOUNT },
      fetch: fake.fetch,
      cf: {
        cwd: repo,
        wrangler: () => fake.wrangler(),
        dockerAvailable: async () => true,
        s3Endpoint: "https://s3.fake.test",
        randomBytes: (n: number) => new Uint8Array(n),
      },
    };
    const initialized = await run(["init", "--single-token", "--name", names.instance], options);
    expect(initialized.code, initialized.stderr).toBe(0);
    fake.calls.length = 0;
    const selected = mkdtempSync(join(temp, "selected-"));
    cpSync(dist, selected, { recursive: true });
    const schemaPath = join(selected, "streams/events.schema.json");
    const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
    // Reconstruct the legacy release from generated fields, independently of the real API fixture.
    schema.fields = schema.fields.filter(
      (f: { name: string }) => !["page_host", "page_path", "referrer_host"].includes(f.name),
    );
    writeFileSync(schemaPath, JSON.stringify(schema));
    const upgrade = () => {
      const capture = fakeIo(options);
      return {
        capture,
        result: runUpgrade(
          {
            names,
            accountId: CF_ACCOUNT,
            source: packageSource(selected),
            tokens: {
              deploy: DEPLOY_TOKEN,
              data: DEPLOY_TOKEN,
              sql: DEPLOY_TOKEN,
              analytics: DEPLOY_TOKEN,
              single: true,
            },
            dryRun: false,
            json: true,
            skipVerify: false,
            verifyTimeoutSeconds: 0,
          },
          capture.io,
        ),
      };
    };
    const blocked = upgrade();
    expect(await blocked.result).toBe(1);
    expect(blocked.capture.out.join("")).toContain("unexpected field page_host");
    expect(fake.calls).toEqual([]);
    for (const table of TABLES)
      fake.streamSchemas.set(names.stream[table], recorded.schemas[table]);
    const matching = upgrade();
    expect(await matching.result, matching.capture.err.join("")).toBe(0);
    expect(fake.calls).toHaveLength(3);
    expect(JSON.parse(matching.capture.out.join(""))).toMatchObject({
      source: "package",
      deployed: APPS,
    });
  });

  it("selects the installed assets outside a checkout, and prefers discoverable or explicit checkouts", () => {
    const source = resolveSource(undefined, {}, temp, undefined, dist);
    const { version } = JSON.parse(
      readFileSync(join(repo, "node_modules/wrangler/package.json"), "utf8"),
    );
    expect(source).toMatchObject({
      kind: "package",
      needsDocker: false,
      wranglerCommand: ["npx", "--yes", `wrangler@${version}`],
    });
    expect(resolveSource(undefined, {}, cliDir, undefined, dist).kind).toBe("repo");
    expect(resolveSource(repo, {}, temp, undefined, dist).kind).toBe("repo");
    expect(resolveSource(undefined, { HAPSU_REPO: repo }, temp, undefined, dist).kind).toBe("repo");
    expect(resolveSource(undefined, {}, cliDir, "package", dist).kind).toBe("package");
    expect(() => resolveSource(temp, {}, temp, undefined, dist)).toThrow(/not a Hapsu checkout/);
    expect(() => resolveSource(undefined, {}, temp, "repo", dist)).toThrow(/--repo/);
    for (const t of TABLES)
      expect(readFileSync(source.schemaFile(t), "utf8")).toBe(
        readFileSync(join(repo, "packages/schema/streams", `${t}.schema.json`), "utf8"),
      );
  });

  it.each(APPS)(
    "the pinned Wrangler accepts the generated %s config from an external directory",
    (app) => {
      const source = packageSource(dist);
      const config = workerConfig(app, source, names, { streamIds });
      expect(config).toMatchObject({ name: names.worker[app], no_bundle: true });
      expect(existsSync(String(config.main))).toBe(true);
      expect(config.env).toBeUndefined();
      if (app === "ingest") {
        expect(config.pipelines).toEqual([
          { binding: "EVENTS_STREAM", stream: streamIds.events },
          { binding: "IDENTITY_EDGES_STREAM", stream: streamIds.identity_edges },
        ]);
        expect(config.exports).toHaveProperty("WriteKeyQuota");
        expect(config.exports).toHaveProperty("QuarantineCounters");
      }
      // MCP serverInfo.version, the same from a package and from a checkout.
      const packed = JSON.parse(readFileSync(join(dist, "workers", app, "wrangler.jsonc"), "utf8"));
      const fromRepo = workerConfig(app, repoSource(repo), names, { streamIds });
      for (const vars of [packed.vars, config.vars, fromRepo.vars]) {
        expect(vars?.HAPSU_VERSION).toBe(app === "mcp" ? pkg.version : undefined);
      }
      if (app === "mcp") {
        expect(readFileSync(String(config.main), "utf8")).toContain("HAPSU_VERSION");
        expect(config.exports).toHaveProperty("ToolResultCache");
        expect(config.durable_objects).toEqual({
          bindings: [
            {
              name: "QUARANTINE_COUNTERS",
              class_name: "QuarantineCounters",
              script_name: names.worker.ingest,
            },
          ],
        });
      }
      if (app === "jobs") {
        expect(config.workflows).toMatchObject([
          { name: names.ttlWorkflow },
          { name: names.gdprWorkflow },
          { name: names.importWorkflow },
        ]);
        expect(config.exports).toHaveProperty("JobsContainer");
        expect(config.exports).toHaveProperty("ImportContainer");
        expect(config.containers).toMatchObject(
          ["JobsContainer", "GdprContainer", "ImportContainer"].map((class_name) => ({
            class_name,
            image: `docker.io/kmsbernard/hapsu-jobs:${pkg.version}`,
          })),
        );
        expect(JSON.stringify(config)).not.toContain("Dockerfile");
      }
      const configPath = join(temp, `${app}.json`);
      writeFileSync(configPath, JSON.stringify(config));
      const out = join(temp, `output-${app}`);
      const log = execFileSync(
        join(repo, "node_modules/.bin/wrangler"),
        ["deploy", "--dry-run", "--config", configPath, "--outdir", out],
        { cwd: source.appDir(app), env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      expect(log).toContain("--dry-run: exiting now.");
      expect(readFileSync(join(out, "index.js"), "utf8")).toBe(
        readFileSync(String(config.main), "utf8"),
      );
    },
    30000,
  );

  it("uses an operator-selected registry image for all jobs container classes", () => {
    const image = "registry.cloudflare.com/acme/jobs:tag";
    const source = resolveSource(undefined, { HAPSU_JOBS_IMAGE: image }, temp, "package", dist);
    expect(workerConfig("jobs", source, names, { streamIds }).containers).toMatchObject([
      { image },
      { image },
      { image },
    ]);
    expect(() => packageSource(dist, "./container/Dockerfile")).toThrow(/registry image/);
  });

  it.each([
    ["package-manifest.json", null],
    ["package-manifest.json", '{"wranglerVersion":"latest"}'],
    ["streams/events.schema.json", "not JSON"],
    ["streams/identity_edges.schema.json", '{"fields":[]}'],
    ["workers/ingest/wrangler.jsonc", "{}"],
    ["workers/mcp/bundle/index.js", null],
    ["workers/jobs/bundle/index.js", ""],
  ] as const)("identifies an unusable release asset %s before any deployment", (file, contents) => {
    const broken = mkdtempSync(join(temp, "broken-"));
    cpSync(dist, broken, { recursive: true });
    if (contents === null) rmSync(join(broken, file));
    else writeFileSync(join(broken, file), contents);
    expect(() => packageSource(broken)).toThrow(/Cannot use packaged Workers.*--repo/);
  });

  it("auto-detects the assets next to the executable on a credential-free simulated init", () => {
    const preload = join(temp, "fake-api.mjs");
    writeFileSync(
      preload,
      `import { FakeCloudflare } from ${JSON.stringify(new URL("./fake-cloudflare.ts", import.meta.url).href)}; globalThis.fetch = new FakeCloudflare().fetch;`,
    );
    const output = execFileSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--import",
        preload,
        join(cliDir, "dist/hapsu.js"),
        "init",
        "--dry-run",
        "--json",
        "--single-token",
        "--name",
        names.instance,
      ],
      {
        cwd: temp,
        env: { ...env, CF_API_TOKEN: DEPLOY_TOKEN, CF_ACCOUNT_ID: CF_ACCOUNT },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    expect(JSON.parse(output)).toMatchObject({ instance: names.instance });
  });

  it.each([
    [["--help"], "Create or resume"],
    [["upgrade", "--help"], "hapsu upgrade [--name"],
    [["auth", "--help"], "hapsu auth login"],
  ] as const)("runs the built CLI %j", (args, expected) => {
    expect(
      execFileSync(process.execPath, [join(cliDir, "dist/hapsu.js"), ...args], {
        cwd: temp,
        env,
        encoding: "utf8",
      }),
    ).toContain(expected);
  });

  it("includes README.md and an up-to-date copy of root LICENSE in the npm package files", () => {
    expect(pkg.files).toEqual(expect.arrayContaining(["dist", "README.md", "LICENSE"]));
    expect(readFileSync(join(cliDir, "README.md"), "utf8")).toContain("npx @hapsu/cli init");
    expect(readFileSync(join(cliDir, "LICENSE"), "utf8")).toBe(
      readFileSync(join(repo, "LICENSE"), "utf8"),
    );
  });
});
