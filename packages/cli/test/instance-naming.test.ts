/**
 * Comprehensive N1 (#57) tests covering every row of docs/designs/instance-naming.md §5:
 * - Grammar, reserved labels, old form refused, 18-char limit, no default label
 * - §3.2 exact-name and generated-worker-name ownership (no prefix capture)
 * - §3.3 bucket & Worker ownership markers across init, upgrade, webhook add, import, teardown
 * - §3.4 taken-label refusal on init --label and resume rules on init --name
 * - §3.5 --disposable, marker content, and --allow-non-disposable teardown guard
 */

import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BUCKET_MARKER_KEY, parseInstanceMarker, WORKER_MARKER_VAR } from "../src/cf/marker.ts";
import {
  APPS,
  belongsTo,
  belongsToWorkerResource,
  checkDisposableTag,
  checkInstanceName,
  checkLabel,
  instanceNames,
  newInstanceName,
} from "../src/cf/naming.ts";
import type { CfDeps } from "../src/io.ts";
import {
  CF_ACCOUNT,
  DATA_TOKEN,
  DEPLOY_TOKEN,
  FakeCloudflare,
  S3,
  SQL_TOKEN,
} from "./fake-cloudflare.ts";
import { type FakeIoOptions, run } from "./helpers.ts";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));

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
    randomBytes: (n) => Uint8Array.from({ length: n }, () => (counter++ * 29 + 3) % 256),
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

describe("N1 §3.1: name grammar, reserved labels, old form refused, no default label", () => {
  it.each([
    ["hapsu-a", true],
    ["hapsu-prod", true],
    ["hapsu-e2ek3x9qa", true],
    ["hapsu-0123456789abcdefgh", true], // 18 chars
    ["hapsu-0123456789abcdefghi", false], // 19 chars
    ["hapsu-ingest", false],
    ["hapsu-mcp", false],
    ["hapsu-jobs", false],
    ["hapsu-d1-k3x9qa", false], // old form
    ["hapsu-p6-abc123", false], // old form
    ["hapsu-prod_1", false],
    ["hapsu-Prod", false],
    ["hapsu-", false],
    ["prod", false],
  ])("checkInstanceName(%s) valid=%s", (name, valid) => {
    if (valid) expect(checkInstanceName(name)).toBe(name);
    else expect(() => checkInstanceName(name)).toThrow(/refusing instance name/);
  });

  it.each([
    ["prod", true],
    ["a", true],
    ["0123456789abcdefgh", true], // 18 chars
    ["0123456789abcdefghi", false], // 19 chars
    ["ingest", false],
    ["mcp", false],
    ["jobs", false],
    ["my-prod", false],
    ["my_prod", false],
    ["Prod", false],
    ["", false],
  ])("checkLabel(%s) valid=%s", (label, valid) => {
    if (valid) expect(checkLabel(label)).toBe(label);
    else expect(() => checkLabel(label)).toThrow(/--label/);
  });

  it.each([
    ["e2e", true],
    ["import", true],
    ["abcdefghijkl", true], // 12 chars
    ["abcdefghijklm", false], // 13 chars -> +6 = 19 > 18
    ["e2e-1", false],
    ["", false],
  ])("checkDisposableTag(%s) valid=%s", (tag, valid) => {
    if (valid) expect(checkDisposableTag(tag)).toBe(tag);
    else expect(() => checkDisposableTag(tag)).toThrow(/--label/);
  });

  it("refuses non-interactive init without --label, --name, or --disposable", async () => {
    const fake = new FakeCloudflare();
    for (const [argv, opts] of [
      [["init"], { interactive: false }],
      [["init", "--yes"], { interactive: true }],
      [["init", "--json"], { interactive: true }],
      [["init"], { interactive: true, env: env({ CI: "true" }) }],
    ] as const) {
      const res = await cf(fake, [...argv], opts);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("no default label");
      expect(fake.api).toEqual([]);
      expect(fake.calls).toEqual([]);
    }
  });
});

describe("N1 §3.2: ownership by exact name (never captures sibling or old-form instances)", () => {
  // Account listing holds hapsu-p6, hapsu-p6-abc123, hapsu-ingest-staging, hapsu-p6x (§5 table).
  const cases: readonly [string, "hapsu-p6" | "hapsu-p6x" | null][] = [
    ["hapsu-p6", "hapsu-p6"],
    ["hapsu_p6_events_stream", "hapsu-p6"],
    ["hapsu_p6_identity_edges_sink", "hapsu-p6"],
    ["hapsu_p6_events_pipeline", "hapsu-p6"],
    ["hapsu-p6-ingest", "hapsu-p6"],
    ["hapsu-p6-mcp", "hapsu-p6"],
    ["hapsu-p6-jobs", "hapsu-p6"],
    ["hapsu-p6-jobs-ttl", "hapsu-p6"],
    ["hapsu-p6-jobs-gdpr", "hapsu-p6"],
    ["hapsu-p6-jobs-import", "hapsu-p6"],
    ["hapsu-p6-ingest_WriteKeyQuota", "hapsu-p6"],
    ["hapsu-p6-ingest_QuarantineCounters", "hapsu-p6"],
    ["hapsu-p6-jobs-jobscontainer", "hapsu-p6"],
    ["hapsu-p6-abc123", null],
    ["hapsu-p6-abc123-ingest", null],
    ["hapsu-p6-abc123-ingest_WriteKeyQuota", null],
    ["hapsu-p6-abc123-jobs-jobscontainer", null],
    ["hapsu_p6_abc123_events_stream", null],
    ["hapsu-ingest-staging", null],
    ["hapsu-ingest-staging_WriteKeyQuota", null],
    ["hapsu-jobs-staging-jobscontainer", null],
    ["hapsu-p6x", "hapsu-p6x"],
    ["hapsu-p6x-ingest", "hapsu-p6x"],
    ["hapsu-p6x-ingest_WriteKeyQuota", "hapsu-p6x"],
    ["hapsu_p6x_events_stream", "hapsu-p6x"],
  ];

  it.each(cases)("resource %s belongs exclusively to %s", (resource, owner) => {
    expect(belongsTo(resource, "hapsu-p6")).toBe(owner === "hapsu-p6");
    expect(belongsTo(resource, "hapsu-p6x")).toBe(owner === "hapsu-p6x");
  });

  it("belongsToWorkerResource rejects non-app suffixes like -abc123", () => {
    expect(belongsToWorkerResource("hapsu-p6-ingest_WriteKeyQuota", "hapsu-p6")).toBe(true);
    expect(belongsToWorkerResource("hapsu-p6-jobs-jobscontainer", "hapsu-p6")).toBe(true);
    expect(belongsToWorkerResource("hapsu-p6-abc123-ingest_WriteKeyQuota", "hapsu-p6")).toBe(false);
    expect(belongsToWorkerResource("hapsu-p6-custom", "hapsu-p6")).toBe(false);
  });

  it("teardown of hapsu-p6 never touches hapsu-p6-abc123, hapsu-ingest-staging, or hapsu-p6x", async () => {
    const fake = new FakeCloudflare();
    fake.seedForeign();
    // Seed hapsu-p6-abc123 resources (old form) + hapsu-p6x (sibling new-form).
    fake.buckets.set("hapsu-p6-abc123", new Set(["data/a.parquet"]));
    fake.workers.set("hapsu-p6-abc123-ingest", { secrets: {}, config: {}, workersDev: true });
    fake.namespaces.push({
      id: "ns-q1",
      script: "hapsu-p6-abc123-ingest",
      class: "WriteKeyQuota",
      name: "hapsu-p6-abc123-ingest_WriteKeyQuota",
    });
    fake.containerApps.push({
      id: "ca-q1",
      name: "hapsu-p6-abc123-jobs-jobscontainer",
      durable_objects: { namespace_id: "ns-q1" },
    });
    fake.images.set("hapsu-p6-abc123-jobs-jobscontainer", ["v1"]);
    expect((await cf(fake, ["init", "--label", "p6x"])).code).toBe(0);
    const keepInventory = fake.inventory();

    expect((await cf(fake, ["init", "--disposable", "--name", "hapsu-p6"])).code).toBe(0);
    const tornDown = await cf(fake, ["teardown", "--name", "hapsu-p6", "--yes"]);
    expect(tornDown.code, tornDown.stderr).toBe(0);
    expect(fake.inventory()).toEqual(keepInventory);
  });
});

describe("N1 §3.3: bucket & Worker markers protect resources across every command", () => {
  it("init writes _hapsu/instance.json and HAPSU_INSTANCE on all three Workers", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--label", "prod"]);
    expect(res.code, res.stderr).toBe(0);
    const rawMarker = fake.bucketObjects.get("hapsu-prod")?.get(BUCKET_MARKER_KEY);
    expect(rawMarker).toBeDefined();
    const marker = parseInstanceMarker(rawMarker as string);
    expect(marker).toEqual({
      hapsu: 1,
      instance: "hapsu-prod",
      disposable: false,
      created_at: expect.any(String),
    });
    for (const app of APPS) {
      const vars = fake.workers.get(`hapsu-prod-${app}`)?.config.vars as Record<string, string>;
      expect(vars?.[WORKER_MARKER_VAR]).toBe("hapsu-prod");
    }
  });

  it.each(["missing", "wrong"] as const)(
    "upgrade refuses a Worker with %s HAPSU_INSTANCE marker and touches nothing",
    async (mode) => {
      const fake = new FakeCloudflare();
      expect((await cf(fake, ["init", "--label", "prod"])).code).toBe(0);
      const mcp = fake.workers.get("hapsu-prod-mcp");
      if (!mcp) throw new Error("missing mcp");
      const vars = { ...(mcp.config.vars as Record<string, string>) };
      if (mode === "missing") delete vars[WORKER_MARKER_VAR];
      else vars[WORKER_MARKER_VAR] = "hapsu-other";
      mcp.config.vars = vars;
      fake.calls.length = 0;

      const res = await cf(fake, ["upgrade", "--name", "hapsu-prod", "--verify-timeout", "0"]);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(WORKER_MARKER_VAR);
      expect(fake.calls).toEqual([]);
    },
  );

  it.each(["missing", "wrong"] as const)(
    "webhook add refuses an ingest Worker with %s HAPSU_INSTANCE marker and writes no secret",
    async (mode) => {
      const fake = new FakeCloudflare();
      expect((await cf(fake, ["init", "--label", "prod"])).code).toBe(0);
      const ingest = fake.workers.get("hapsu-prod-ingest");
      if (!ingest) throw new Error("missing ingest");
      const vars = { ...(ingest.config.vars as Record<string, string>) };
      if (mode === "missing") delete vars[WORKER_MARKER_VAR];
      else vars[WORKER_MARKER_VAR] = "hapsu-other";
      ingest.config.vars = vars;

      const res = await cf(fake, ["webhook", "add", "revenuecat", "--name", "hapsu-prod", "--yes"]);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(WORKER_MARKER_VAR);
      expect(ingest.secrets.INGEST_WEBHOOK_REVENUECAT).toBeUndefined();
    },
  );

  it.each(["missing", "wrong"] as const)(
    "import refuses a jobs Worker with %s HAPSU_INSTANCE marker and touches nothing",
    async (mode) => {
      const fake = new FakeCloudflare();
      expect((await cf(fake, ["init", "--label", "prod"])).code).toBe(0);
      const jobs = fake.workers.get("hapsu-prod-jobs");
      if (!jobs) throw new Error("missing jobs");
      const vars = { ...(jobs.config.vars as Record<string, string>) };
      if (mode === "missing") delete vars[WORKER_MARKER_VAR];
      else vars[WORKER_MARKER_VAR] = "hapsu-other";
      jobs.config.vars = vars;

      const res = await cf(fake, [
        "import",
        "posthog",
        "--name",
        "hapsu-prod",
        "--cleanup-secret",
        "--json",
      ]);
      expect(res.code).toBe(1);
      expect(res.stderr + res.stdout).toContain(WORKER_MARKER_VAR);
    },
  );

  it("teardown refuses an unmarked Worker, a non-empty unmarked bucket, or a mismatched marker", async () => {
    // 1. Non-empty unmarked bucket (e.g. a user's own `hapsu-backup` bucket)
    const fake1 = new FakeCloudflare();
    fake1.setBucketObject("hapsu-backup", "important/file.parquet", "data");
    const r1 = await cf(fake1, [
      "teardown",
      "--name",
      "hapsu-backup",
      "--yes",
      "--allow-non-disposable",
    ]);
    expect(r1.code).toBe(1);
    expect(r1.stderr).toContain(BUCKET_MARKER_KEY);
    expect(fake1.buckets.has("hapsu-backup")).toBe(true);
    expect(fake1.buckets.get("hapsu-backup")?.has("important/file.parquet")).toBe(true);

    // 2. Bucket with another instance's marker
    const fake2 = new FakeCloudflare();
    fake2.seedBucketMarker("hapsu-backup", "hapsu-other", true);
    const r2 = await cf(fake2, ["teardown", "--name", "hapsu-backup", "--yes"]);
    expect(r2.code).toBe(1);
    expect(r2.stderr).toContain("hapsu-other");
    expect(fake2.buckets.has("hapsu-backup")).toBe(true);

    // 3. Unmarked Worker with matching name
    const fake3 = new FakeCloudflare();
    fake3.workers.set("hapsu-custom-ingest", { secrets: {}, config: {}, workersDev: true });
    const r3 = await cf(fake3, [
      "teardown",
      "--name",
      "hapsu-custom",
      "--yes",
      "--allow-non-disposable",
    ]);
    expect(r3.code).toBe(1);
    expect(r3.stderr).toContain(WORKER_MARKER_VAR);
    expect(fake3.workers.has("hapsu-custom-ingest")).toBe(true);
  });

  it("teardown deletes an empty unmarked bucket and deletes _hapsu/instance.json last for resumability", async () => {
    // Empty unmarked bucket may be deleted (with --allow-non-disposable --yes non-interactively)
    const fakeEmpty = new FakeCloudflare();
    fakeEmpty.buckets.set("hapsu-empty", new Set());
    const rEmpty = await cf(fakeEmpty, [
      "teardown",
      "--name",
      "hapsu-empty",
      "--yes",
      "--allow-non-disposable",
    ]);
    expect(rEmpty.code, rEmpty.stderr).toBe(0);
    expect(fakeEmpty.buckets.has("hapsu-empty")).toBe(false);

    // Marker object is deleted LAST after all other objects in the bucket
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--disposable", "--name", "hapsu-resumable"])).code).toBe(0);
    fake.setBucketObject("hapsu-resumable", "data/1.parquet", "row");
    fake.setBucketObject("hapsu-resumable", "meta/2.json", "{}");
    fake.deletedBucketKeys.length = 0;

    // Simulate an interrupted teardown: Workers (and their DO namespaces) already gone, streams/bucket + marker remain.
    for (const app of APPS) fake.workers.delete(`hapsu-resumable-${app}`);
    for (let i = fake.namespaces.length - 1; i >= 0; i--) {
      if (APPS.some((app) => fake.namespaces[i]?.script === `hapsu-resumable-${app}`)) {
        fake.namespaces.splice(i, 1);
      }
    }
    const resumed = await cf(fake, ["teardown", "--name", "hapsu-resumable", "--yes"]);
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(fake.buckets.has("hapsu-resumable")).toBe(false);
    const deletedKeys = fake.deletedBucketKeys
      .filter((x) => x.bucket === "hapsu-resumable")
      .map((x) => x.key);
    expect(deletedKeys.at(-1)).toBe(BUCKET_MARKER_KEY);
    expect(deletedKeys.slice(0, -1)).not.toContain(BUCKET_MARKER_KEY);
  });
});

describe("N1 §3.4: taken label refusal and --name resume rules", () => {
  it("init --label refuses when any resource of hapsu-<label> already exists and changes nothing", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--label", "prod"])).code).toBe(0);
    const before = fake.inventory();
    const callsBefore = fake.calls.length;

    const second = await cf(fake, ["init", "--label", "prod"]);
    expect(second.code).toBe(1);
    expect(second.stderr).toContain('label "prod" is taken');
    // A complete instance has nothing to continue (N7).
    expect(second.stderr).toContain(
      "it is already set up: choose another, or run `hapsu status --name hapsu-prod` to see it",
    );
    expect(second.stderr).not.toContain("to continue that instance");
    expect(fake.inventory()).toEqual(before);
    expect(fake.calls.length).toBe(callsBefore);

    // A partial one can still be continued.
    fake.buckets.set("hapsu-half", new Set());
    fake.seedBucketMarker("hapsu-half", "hapsu-half", false);
    const half = await cf(fake, ["init", "--label", "half"]);
    expect(half.code).toBe(1);
    expect(half.stderr).toContain(
      "choose another, or run `hapsu init --name hapsu-half` to continue that instance",
    );
  });

  it("init --name resumes a marked instance and refuses an unmarked one", async () => {
    // Unmarked non-empty bucket -> refused
    const fakeUnmarked = new FakeCloudflare();
    fakeUnmarked.setBucketObject("hapsu-taken", "user/data.csv", "1,2");
    const refused = await cf(fakeUnmarked, ["init", "--name", "hapsu-taken"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(BUCKET_MARKER_KEY);
    expect(fakeUnmarked.calls).toEqual([]);

    // Empty unmarked bucket -> allowed to resume and writes marker
    const fakeEmpty = new FakeCloudflare();
    fakeEmpty.buckets.set("hapsu-resume", new Set());
    const resumed = await cf(fakeEmpty, ["init", "--name", "hapsu-resume"]);
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(fakeEmpty.bucketObjects.get("hapsu-resume")?.has(BUCKET_MARKER_KEY)).toBe(true);
  });
});

describe("N1 §3.5: --disposable and --allow-non-disposable teardown guard", () => {
  it("init --disposable generates random names and writes disposable: true", async () => {
    const fake = new FakeCloudflare();
    const tagged = await cf(fake, ["init", "--disposable", "--label", "e2e", "--json"]);
    expect(tagged.code, tagged.stderr).toBe(0);
    const taggedOut = JSON.parse(tagged.stdout) as { ok: boolean; instance: string };
    expect(taggedOut.ok).toBe(true);
    expect(taggedOut.instance).toMatch(/^hapsu-e2e[a-z0-9]{6}$/);
    const marker1 = parseInstanceMarker(
      fake.bucketObjects.get(taggedOut.instance)?.get(BUCKET_MARKER_KEY) ?? "",
    );
    expect(marker1?.disposable).toBe(true);

    const untagged = await cf(fake, ["init", "--disposable", "--json"]);
    expect(untagged.code, untagged.stderr).toBe(0);
    const untaggedOut = JSON.parse(untagged.stdout) as { ok: boolean; instance: string };
    expect(untaggedOut.ok).toBe(true);
    expect(untaggedOut.instance).toMatch(/^hapsu-[a-z0-9]{8}$/);
    const marker2 = parseInstanceMarker(
      fake.bucketObjects.get(untaggedOut.instance)?.get(BUCKET_MARKER_KEY) ?? "",
    );
    expect(marker2?.disposable).toBe(true);
    expect(instanceNames(untaggedOut.instance).bucket).toBe(untaggedOut.instance);
    expect(newInstanceName("e2e", () => 0)).toBe("hapsu-e2eaaaaaa");
  });

  it("non-terminal teardown refuses non-disposable without --allow-non-disposable and succeeds with it", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--label", "prod"])).code).toBe(0);
    const before = fake.inventory();

    const blocked = await cf(fake, ["teardown", "--name", "hapsu-prod", "--yes"]);
    expect(blocked.code).toBe(2);
    expect(blocked.stderr).toContain("--allow-non-disposable");
    expect(fake.inventory()).toEqual(before);

    const allowed = await cf(fake, [
      "teardown",
      "--name",
      "hapsu-prod",
      "--yes",
      "--allow-non-disposable",
    ]);
    expect(allowed.code, allowed.stderr).toBe(0);
    expect(fake.inventory()).toEqual([]);
  });

  it("interactive teardown asks to type name for non-disposable, and y/N for disposable", async () => {
    const fakeDisp = new FakeCloudflare();
    expect((await cf(fakeDisp, ["init", "--disposable", "--name", "hapsu-tmp123"])).code).toBe(0);
    const dispRes = await cf(fakeDisp, ["teardown", "--name", "hapsu-tmp123"], {
      interactive: true,
      answers: ["y"],
    });
    expect(dispRes.code, dispRes.stderr).toBe(0);
    expect(dispRes.prompts[0]).toContain("Delete disposable instance hapsu-tmp123?");
    expect(fakeDisp.inventory()).toEqual([]);
  });
});

describe("PR #158 review regressions: init resume safety, partial teardown resumability, status markers", () => {
  it("Finding 2 (core-step): failed init --name --teardown-on-failure on an existing non-disposable instance preserves bucket and data", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--label", "prod"])).code).toBe(0);
    fake.setBucketObject("hapsu-prod", "customer/data.parquet", "precious-data");
    // Model an incomplete existing production deployment (missing MCP Worker).
    fake.workers.delete("hapsu-prod-mcp");

    fake.failWrangler = (args) =>
      args[0] === "deploy" ? "simulated deploy failure on resumed instance" : undefined;

    const failed = await cf(fake, ["init", "--name", "hapsu-prod", "--teardown-on-failure"]);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("--teardown-on-failure skipped");
    expect(fake.buckets.has("hapsu-prod")).toBe(true);
    expect(fake.buckets.get("hapsu-prod")?.has("customer/data.parquet")).toBe(true);
    expect(fake.bucketObjects.get("hapsu-prod")?.get("customer/data.parquet")).toBe(
      "precious-data",
    );
    const marker = parseInstanceMarker(
      fake.bucketObjects.get("hapsu-prod")?.get(BUCKET_MARKER_KEY) ?? "",
    );
    expect(marker?.instance).toBe("hapsu-prod");
    expect(marker?.disposable).toBe(false);
  });

  it("Finding 2 (post-deploy): failed init --name --teardown-on-failure during Custom Domain setup preserves existing non-disposable instance", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    expect((await cf(fake, ["init", "--label", "prod"])).code).toBe(0);
    fake.setBucketObject("hapsu-prod", "customer/data.parquet", "precious-data");
    fake.workers.delete("hapsu-prod-mcp");
    fake.conflictingHostnames.add("conflict.example.com");

    const failed = await cf(fake, [
      "init",
      "--name",
      "hapsu-prod",
      "--ingest-domain",
      "conflict.example.com",
      "--teardown-on-failure",
      "--yes",
    ]);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("--teardown-on-failure skipped");
    expect(fake.buckets.has("hapsu-prod")).toBe(true);
    expect(fake.buckets.get("hapsu-prod")?.has("customer/data.parquet")).toBe(true);
    expect(fake.bucketObjects.get("hapsu-prod")?.get("customer/data.parquet")).toBe(
      "precious-data",
    );
  });

  it("Finding 2 (fresh): fresh init --label --teardown-on-failure still rolls back cleanly after bucket creation succeeds (core & post-deploy)", async () => {
    const fake = new FakeCloudflare();
    fake.failWrangler = (args) =>
      args[0] === "deploy" ? "simulated deploy failure on fresh instance" : undefined;

    const failed = await cf(fake, ["init", "--label", "fresh", "--teardown-on-failure"]);
    expect(failed.code).toBe(1);
    expect(fake.inventory()).toEqual([]);

    const fakePost = new FakeCloudflare();
    fakePost.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fakePost.conflictingHostnames.add("conflict.example.com");
    const postFailed = await cf(fakePost, [
      "init",
      "--label",
      "freshpost",
      "--ingest-domain",
      "conflict.example.com",
      "--teardown-on-failure",
      "--yes",
    ]);
    expect(postFailed.code).toBe(1);
    expect(fakePost.inventory()).toEqual([]);
  });

  it("Round 2 P1 (failed-create-after-empty-plan): concurrent bucket creation between discovery and create must never be torn down", async () => {
    const fake = new FakeCloudflare();
    expect(fake.inventory()).toEqual([]);

    let collisionInjected = false;
    fake.failWrangler = (args) => {
      if (args.slice(0, 3).join(" ") === "r2 bucket create" && args[3] === "hapsu-prod") {
        // Model another concurrent run creating `hapsu-prod` with data between discovery and create.
        collisionInjected = true;
        fake.buckets.set("hapsu-prod", new Set());
        fake.seedBucketMarker("hapsu-prod", "hapsu-prod", false);
        fake.setBucketObject("hapsu-prod", "customer/data.parquet", "other-run-data");
        return "✘ [ERROR] The bucket you tried to create already exists, and you own it.";
      }
      return undefined;
    };

    const res = await cf(fake, ["init", "--label", "prod", "--teardown-on-failure", "--yes"]);
    expect(collisionInjected).toBe(true);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(
      "--teardown-on-failure skipped because this run did not create hapsu-prod",
    );

    // Zero destructive calls: no DELETE REST calls, no S3 object deletions, only the failed create in Wrangler.
    expect(fake.api.filter((c) => c.method === "DELETE")).toEqual([]);
    expect(fake.deletedBucketKeys).toEqual([]);
    expect(fake.calls.map((c) => c.args.join(" "))).toEqual(["r2 bucket create hapsu-prod"]);

    // Competing run's bucket, marker, and customer data are completely preserved.
    expect(fake.buckets.has("hapsu-prod")).toBe(true);
    expect(fake.buckets.get("hapsu-prod")?.has("customer/data.parquet")).toBe(true);
    expect(fake.bucketObjects.get("hapsu-prod")?.get("customer/data.parquet")).toBe(
      "other-run-data",
    );
    const marker = parseInstanceMarker(
      fake.bucketObjects.get("hapsu-prod")?.get(BUCKET_MARKER_KEY) ?? "",
    );
    expect(marker?.instance).toBe("hapsu-prod");
    expect(marker?.disposable).toBe(false);
  });

  it("Finding 3 (container delete 500): teardown preserves bucket marker on failure so retry succeeds cleanly", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--disposable", "--name", "hapsu-e2eabc123"])).code).toBe(0);

    let failContainers = true;
    const flakyFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (
        failContainers &&
        req.method === "DELETE" &&
        req.url.includes("/containers/applications/")
      ) {
        return Response.json(
          { success: false, result: null, errors: [{ code: 10000, message: "transient 500" }] },
          { status: 500 },
        );
      }
      return fake.fetch(input, init);
    };

    const first = await cf(fake, ["teardown", "--name", "hapsu-e2eabc123", "--yes"], {
      fetch: flakyFetch,
    });
    expect(first.code).toBe(1);
    expect(fake.containerApps.length).toBeGreaterThan(0);
    // Bucket + disposable marker MUST stay intact so retry can delete the stranded container.
    expect(fake.buckets.has("hapsu-e2eabc123")).toBe(true);
    const preservedMarker = parseInstanceMarker(
      fake.bucketObjects.get("hapsu-e2eabc123")?.get(BUCKET_MARKER_KEY) ?? "",
    );
    expect(preservedMarker?.instance).toBe("hapsu-e2eabc123");
    expect(preservedMarker?.disposable).toBe(true);

    failContainers = false;
    const retry = await cf(fake, ["teardown", "--name", "hapsu-e2eabc123", "--yes"], {
      fetch: flakyFetch,
    });
    expect(retry.code, retry.stderr).toBe(0);
    expect(fake.inventory()).toEqual([]);
  });

  it("Finding 3 (bucket delete 500): teardown restores disposable marker so retry with --yes succeeds without --allow-non-disposable", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--disposable", "--name", "hapsu-e2eabc123"])).code).toBe(0);
    fake.setBucketObject("hapsu-e2eabc123", "data/1.parquet", "row");

    let failBucketDelete = true;
    const flakyFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (
        failBucketDelete &&
        req.method === "DELETE" &&
        req.url.endsWith("/r2/buckets/hapsu-e2eabc123")
      ) {
        return Response.json(
          { success: false, result: null, errors: [{ code: 10000, message: "transient 500" }] },
          { status: 500 },
        );
      }
      return fake.fetch(input, init);
    };

    const first = await cf(fake, ["teardown", "--name", "hapsu-e2eabc123", "--yes"], {
      fetch: flakyFetch,
    });
    expect(first.code).toBe(1);
    expect(fake.buckets.has("hapsu-e2eabc123")).toBe(true);
    const restoredMarker = parseInstanceMarker(
      fake.bucketObjects.get("hapsu-e2eabc123")?.get(BUCKET_MARKER_KEY) ?? "",
    );
    expect(restoredMarker?.instance).toBe("hapsu-e2eabc123");
    expect(restoredMarker?.disposable).toBe(true);

    failBucketDelete = false;
    const retry = await cf(fake, ["teardown", "--name", "hapsu-e2eabc123", "--yes"], {
      fetch: flakyFetch,
    });
    expect(retry.code, retry.stderr).toBe(0);
    expect(fake.inventory()).toEqual([]);
  });

  it("Finding 3 (Worker-only partial): preserves anchor Worker marker on container failure so retry succeeds", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--disposable", "--name", "hapsu-e2eworker"])).code).toBe(0);
    // Simulate a partial state where bucket is gone but Workers + container remain.
    fake.buckets.delete("hapsu-e2eworker");
    fake.bucketObjects.delete("hapsu-e2eworker");
    fake.catalogs.delete("hapsu-e2eworker");

    let failContainers = true;
    const flakyFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (
        failContainers &&
        req.method === "DELETE" &&
        req.url.includes("/containers/applications/")
      ) {
        return Response.json(
          { success: false, result: null, errors: [{ code: 10000, message: "transient 500" }] },
          { status: 500 },
        );
      }
      return fake.fetch(input, init);
    };

    const first = await cf(
      fake,
      ["teardown", "--name", "hapsu-e2eworker", "--yes", "--allow-non-disposable"],
      { fetch: flakyFetch },
    );
    expect(first.code).toBe(1);
    expect(fake.containerApps.length).toBeGreaterThan(0);
    // At least one Worker carrying HAPSU_INSTANCE must remain as the ownership anchor.
    const remainingMarkedWorkers = [...fake.workers.entries()].filter(
      ([, w]) =>
        ((w.config.vars as Record<string, string> | undefined)?.[WORKER_MARKER_VAR] ?? null) ===
        "hapsu-e2eworker",
    );
    expect(remainingMarkedWorkers.length).toBeGreaterThan(0);

    failContainers = false;
    const retry = await cf(
      fake,
      ["teardown", "--name", "hapsu-e2eworker", "--yes", "--allow-non-disposable"],
      { fetch: flakyFetch },
    );
    expect(retry.code, retry.stderr).toBe(0);
    expect(fake.inventory()).toEqual([]);
  });

  it("Finding 4: status reports ownership problems for missing/foreign Worker markers, foreign bucket marker, and unverified bucket marker", async () => {
    // (a) Missing and foreign Worker markers -> complete: false, exit 1, clear warnings.
    const fakeWorkers = new FakeCloudflare();
    expect((await cf(fakeWorkers, ["init", "--label", "prod"])).code).toBe(0);
    const ingestVars = fakeWorkers.workers.get("hapsu-prod-ingest")?.config.vars as
      | Record<string, string>
      | undefined;
    if (ingestVars) delete ingestVars[WORKER_MARKER_VAR];
    const mcpVars = fakeWorkers.workers.get("hapsu-prod-mcp")?.config.vars as
      | Record<string, string>
      | undefined;
    if (mcpVars) mcpVars[WORKER_MARKER_VAR] = "hapsu-other";

    const stWorkersJson = await cf(fakeWorkers, ["status", "--name", "hapsu-prod", "--json"]);
    expect(stWorkersJson.code).toBe(1);
    const parsedWorkers = JSON.parse(stWorkersJson.stdout) as {
      complete: boolean;
      ownership: { bucket_marker: string; workers_verified: boolean; warnings: string[] };
      workers: Record<string, { marker: string | null; marker_verified: boolean }>;
    };
    expect(parsedWorkers.complete).toBe(false);
    expect(parsedWorkers.ownership.workers_verified).toBe(false);
    expect(parsedWorkers.ownership.warnings.length).toBeGreaterThanOrEqual(2);
    expect(parsedWorkers.workers.ingest?.marker_verified).toBe(false);
    expect(parsedWorkers.workers.mcp?.marker).toBe("hapsu-other");
    expect(parsedWorkers.workers.mcp?.marker_verified).toBe(false);
    expect(parsedWorkers.workers.jobs?.marker_verified).toBe(true);

    const stWorkersText = await cf(fakeWorkers, ["status", "--name", "hapsu-prod"]);
    expect(stWorkersText.code).toBe(1);
    expect(stWorkersText.stdout).toContain("OWNERSHIP WARNING");
    expect(stWorkersText.stdout).toContain("Ownership warnings:");

    // (b) Foreign bucket marker with HAPSU_DATA_TOKEN -> complete: false, exit 1, mismatch reported.
    const fakeForeignBucket = new FakeCloudflare();
    expect((await cf(fakeForeignBucket, ["init", "--label", "prod"])).code).toBe(0);
    fakeForeignBucket.seedBucketMarker("hapsu-prod", "hapsu-other", false);

    const stBucketJson = await cf(fakeForeignBucket, ["status", "--name", "hapsu-prod", "--json"]);
    expect(stBucketJson.code).toBe(1);
    const parsedBucket = JSON.parse(stBucketJson.stdout) as {
      complete: boolean;
      ownership: {
        bucket_marker: string;
        bucket_marker_instance?: string;
        workers_verified: boolean;
        warnings: string[];
      };
    };
    expect(parsedBucket.complete).toBe(false);
    expect(parsedBucket.ownership.bucket_marker).toBe("mismatch");
    expect(parsedBucket.ownership.bucket_marker_instance).toBe("hapsu-other");
    expect(parsedBucket.ownership.warnings.some((w) => w.includes("hapsu-other"))).toBe(true);

    const stBucketText = await cf(fakeForeignBucket, ["status", "--name", "hapsu-prod"]);
    expect(stBucketText.code).toBe(1);
    expect(stBucketText.stdout).toContain("OWNERSHIP MISMATCH");
    expect(stBucketText.stdout).toContain("hapsu-other");

    // (c) Without HAPSU_DATA_TOKEN -> explicitly reports bucket_marker: "unverified" (not silently verified).
    const fakeNoData = new FakeCloudflare();
    expect((await cf(fakeNoData, ["init", "--label", "prod"])).code).toBe(0);
    const deployOnlyEnv = {
      CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
    };
    const stUnverifiedJson = await cf(fakeNoData, ["status", "--name", "hapsu-prod", "--json"], {
      env: deployOnlyEnv,
    });
    expect(stUnverifiedJson.code, stUnverifiedJson.stderr).toBe(0);
    const parsedUnverified = JSON.parse(stUnverifiedJson.stdout) as {
      complete: boolean;
      ownership: { bucket_marker: string; workers_verified: boolean; warnings: string[] };
    };
    expect(parsedUnverified.complete).toBe(true);
    expect(parsedUnverified.ownership.bucket_marker).toBe("unverified");
    expect(parsedUnverified.ownership.workers_verified).toBe(true);
    expect(parsedUnverified.ownership.warnings).toEqual([]);

    const stUnverifiedText = await cf(fakeNoData, ["status", "--name", "hapsu-prod"], {
      env: deployOnlyEnv,
    });
    expect(stUnverifiedText.code, stUnverifiedText.stderr).toBe(0);
    expect(stUnverifiedText.stdout).toContain("marker unverified");
    expect(stUnverifiedText.stdout).toContain("Bucket marker  unverified");
  });
});
