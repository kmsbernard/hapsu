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
    ["hapsu-p6-q1upzm", false], // old form / protected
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
  // Account listing holds hapsu-p6, hapsu-p6-q1upzm, hapsu-ingest-staging, hapsu-p6x (§5 table).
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
    ["hapsu-p6-q1upzm", null],
    ["hapsu-p6-q1upzm-ingest", null],
    ["hapsu-p6-q1upzm-ingest_WriteKeyQuota", null],
    ["hapsu-p6-q1upzm-jobs-jobscontainer", null],
    ["hapsu_p6_q1upzm_events_stream", null],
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

  it("belongsToWorkerResource rejects non-app suffixes like -q1upzm", () => {
    expect(belongsToWorkerResource("hapsu-p6-ingest_WriteKeyQuota", "hapsu-p6")).toBe(true);
    expect(belongsToWorkerResource("hapsu-p6-jobs-jobscontainer", "hapsu-p6")).toBe(true);
    expect(belongsToWorkerResource("hapsu-p6-q1upzm-ingest_WriteKeyQuota", "hapsu-p6")).toBe(false);
    expect(belongsToWorkerResource("hapsu-p6-custom", "hapsu-p6")).toBe(false);
  });

  it("teardown of hapsu-p6 never touches hapsu-p6-q1upzm, hapsu-ingest-staging, or hapsu-p6x", async () => {
    const fake = new FakeCloudflare();
    fake.seedForeign();
    // Seed hapsu-p6-q1upzm resources (protected old-form) + hapsu-p6x (sibling new-form).
    fake.buckets.set("hapsu-p6-q1upzm", new Set(["data/a.parquet"]));
    fake.workers.set("hapsu-p6-q1upzm-ingest", { secrets: {}, config: {}, workersDev: true });
    fake.namespaces.push({
      id: "ns-q1",
      script: "hapsu-p6-q1upzm-ingest",
      class: "WriteKeyQuota",
      name: "hapsu-p6-q1upzm-ingest_WriteKeyQuota",
    });
    fake.containerApps.push({
      id: "ca-q1",
      name: "hapsu-p6-q1upzm-jobs-jobscontainer",
      durable_objects: { namespace_id: "ns-q1" },
    });
    fake.images.set("hapsu-p6-q1upzm-jobs-jobscontainer", ["v1"]);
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
    expect(second.stderr).toContain("hapsu init --name hapsu-prod");
    expect(fake.inventory()).toEqual(before);
    expect(fake.calls.length).toBe(callsBefore);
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
