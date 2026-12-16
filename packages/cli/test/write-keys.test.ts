// The ingest write-key map as a plain-text Worker variable (issue #320): parsing, location,
// the settings PATCH and its Durable Object exports, and the deploy guard.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CloudflareApi } from "../src/cf/api.ts";
import { assertIngestKeysKept, deployWorker } from "../src/cf/deploy.ts";
import { instanceNames } from "../src/cf/naming.ts";
import { repoSource } from "../src/cf/source.ts";
import {
  ingestDurableObjectExports,
  keysPerProject,
  MAX_WRITE_KEYS_BYTES,
  maskWriteKey,
  parseWriteKeyMap,
  serializeWriteKeyMap,
  writeKeyId,
  writeKeysState,
  writeWriteKeyMap,
} from "../src/cf/write-keys.ts";
import { CF_ACCOUNT, DEPLOY_TOKEN, FakeCloudflare } from "./fake-cloudflare.ts";
import { fakeIo } from "./helpers.ts";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const N = instanceNames("hapsu-wk1abc23");
const source = repoSource(REPO);
const EXPORTS = {
  WriteKeyQuota: { type: "durable-object", storage: "sqlite" },
  QuarantineCounters: { type: "durable-object", storage: "sqlite" },
} as const;

function api(fake: FakeCloudflare) {
  return new CloudflareApi(DEPLOY_TOKEN, CF_ACCOUNT, fake.fetch, {
    sleep: async () => {},
    now: () => 0,
  });
}

/** An ingest Worker as `hapsu init` leaves it, with the given map location. */
function seedIngest(
  fake: FakeCloudflare,
  where: "variable" | "secret" | "absent",
  map = '{"hk_a":"app"}',
) {
  fake.workers.set(N.worker.ingest, {
    secrets: {
      INGEST_WEBHOOK_REVENUECAT: "[]",
      ...(where === "secret" ? { INGEST_WRITE_KEYS: map } : {}),
    },
    config: {
      name: N.worker.ingest,
      vars: {
        HAPSU_INSTANCE: N.instance,
        QUOTA_DAILY_BYTES: "5000000",
        ...(where === "variable" ? { INGEST_WRITE_KEYS: map } : {}),
      },
    },
    workersDev: true,
  });
  for (const cls of Object.keys(EXPORTS)) {
    fake.namespaces.push({
      id: `${cls}-id`,
      script: N.worker.ingest,
      class: cls,
      name: `${N.worker.ingest}_${cls}`,
    });
  }
}

describe("parseWriteKeyMap mirrors the Worker's validation (apps/ingest/src/shell/keys.ts)", () => {
  it.each([
    ['{"hk_a":"app"}', { hk_a: "app" }],
    ['{"hk_a":"app","hk_b":"app","phc_c":"web"}', { hk_a: "app", hk_b: "app", phc_c: "web" }],
  ])("accepts %s", (raw, expected) => {
    expect(parseWriteKeyMap(raw)).toEqual(expected);
  });

  it.each([
    ["not json", "{hk_secret_1:", "is not valid JSON"],
    ["an array", '["hk_secret_1"]', "must be a JSON object"],
    ["null", "null", "must be a JSON object"],
    ["a string", '"hk_secret_1"', "must be a JSON object"],
    ["an empty object", "{}", "has no keys"],
    ["an empty key", '{"hk_secret_1":"app"," ":"app"}', "entry 2 needs a non-empty key"],
    ["a numeric project", '{"hk_secret_1":7}', "entry 1 needs a non-empty key"],
    ["an empty project", '{"hk_secret_1":" "}', "entry 1 needs a non-empty key"],
  ])("refuses %s, naming the position and never the key", (_, raw, message) => {
    expect(() => parseWriteKeyMap(raw)).toThrow(message);
    try {
      parseWriteKeyMap(raw);
    } catch (err) {
      expect(String(err)).not.toContain("hk_secret_1");
    }
  });
});

describe("serializeWriteKeyMap", () => {
  it("writes compact JSON and refuses past Cloudflare's 5 KB variable limit", () => {
    expect(serializeWriteKeyMap({ hk_a: "app" })).toBe('{"hk_a":"app"}');
    const keys = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`hk_${"0".repeat(36)}${i}`, "app"]));
    expect(() => serializeWriteKeyMap(keys(50))).not.toThrow();
    expect(() => serializeWriteKeyMap(keys(120))).toThrow(String(MAX_WRITE_KEYS_BYTES));
  });
});

describe("writeKeysState: where the map lives", () => {
  it.each([
    ["listed secret", [], ["INGEST_WRITE_KEYS"], { kind: "secret" }],
    [
      "secret_text binding",
      [{ type: "secret_text", name: "INGEST_WRITE_KEYS" }],
      [],
      { kind: "secret" },
    ],
    [
      "plain_text variable",
      [{ type: "plain_text", name: "INGEST_WRITE_KEYS", text: "{}" }],
      [],
      { kind: "variable", text: "{}" },
    ],
    [
      "no binding",
      [{ type: "plain_text", name: "HAPSU_INSTANCE", text: "x" }],
      [],
      { kind: "absent" },
    ],
    ["settings unreadable", null, [], { kind: "unreadable" }],
    ["unreadable but secret listed", null, ["INGEST_WRITE_KEYS"], { kind: "secret" }],
  ] as const)("%s", (_, bindings, secrets, expected) => {
    expect(writeKeysState(bindings, secrets)).toEqual(expected);
  });
});

describe("key ids and display", () => {
  it("key_id is the Worker's quota object name: 32 hex of the SHA-256", () => {
    expect(writeKeyId("hk_a")).toMatch(/^[0-9a-f]{32}$/);
    expect(writeKeyId("hk_a")).not.toBe(writeKeyId("hk_b"));
    expect(maskWriteKey("hk_0123456789abcdef")).toBe("hk_0123…");
    expect(maskWriteKey("short")).toBe("…");
    expect(keysPerProject({ b: "web", a: "app", c: "app" })).toEqual([
      ["app", 2],
      ["web", 1],
    ]);
  });
});

describe("setWorkerPlainVar on a Worker with Durable Objects (live 2026-12-16)", () => {
  it("is refused without the exports, and nothing changes", async () => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable");
    const before = structuredClone(fake.workers.get(N.worker.ingest));
    await expect(
      api(fake).setWorkerPlainVar(N.worker.ingest, "INGEST_WRITE_KEYS", '{"hk_new":"app"}'),
    ).rejects.toThrow("100402");
    expect(fake.workers.get(N.worker.ingest)).toEqual(before);
  });

  it("with the exports it sets the variable and keeps every other var and secret", async () => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable");
    await api(fake).setWorkerPlainVar(N.worker.ingest, "INGEST_WRITE_KEYS", '{"hk_new":"app"}', {
      exports: EXPORTS,
    });
    const w = fake.workers.get(N.worker.ingest);
    expect(w?.config.vars).toEqual({
      HAPSU_INSTANCE: N.instance,
      QUOTA_DAILY_BYTES: "5000000",
      INGEST_WRITE_KEYS: '{"hk_new":"app"}',
    });
    expect(w?.secrets).toEqual({ INGEST_WEBHOOK_REVENUECAT: "[]" });
    expect(fake.settingsPatches.at(-1)?.payload).toMatchObject({ exports: EXPORTS });
  });

  it("replaces a legacy secret of the same name with the variable", async () => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "secret");
    await api(fake).setWorkerPlainVar(N.worker.ingest, "INGEST_WRITE_KEYS", '{"hk_a":"app"}', {
      exports: EXPORTS,
    });
    const w = fake.workers.get(N.worker.ingest);
    expect(w?.secrets).toEqual({ INGEST_WEBHOOK_REVENUECAT: "[]" });
    expect(fake.writeKeysText(N.worker.ingest)).toBe('{"hk_a":"app"}');
  });
});

describe("ingestDurableObjectExports", () => {
  it("are the DO exports of apps/ingest/wrangler.jsonc when the Worker has the same classes", () => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable");
    const namespaces = fake.namespaces.map((n) => ({
      id: n.id,
      name: n.name,
      script: n.script,
      className: n.class,
    }));
    expect(ingestDurableObjectExports(source, N, namespaces)).toEqual(EXPORTS);
  });

  it("refuses when the Worker runs another release (other classes)", () => {
    const only = [{ id: "1", name: "x", script: N.worker.ingest, className: "WriteKeyQuota" }];
    expect(() => ingestDurableObjectExports(source, N, only)).toThrow("hapsu upgrade");
  });
});

describe("writeWriteKeyMap", () => {
  it("writes, reads back, and keeps every other binding", async () => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable");
    await writeWriteKeyMap({
      api: api(fake),
      names: N,
      exports: EXPORTS,
      expected: { kind: "variable", text: '{"hk_a":"app"}' },
      next: { hk_a: "app", hk_b: "web" },
    });
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ hk_a: "app", hk_b: "web" });
    expect(fake.workers.get(N.worker.ingest)?.secrets).toEqual({ INGEST_WEBHOOK_REVENUECAT: "[]" });
  });

  it("refuses when the map changed since it was read (two runs at once), writing nothing", async () => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable", '{"hk_a":"app","hk_other_run":"app"}');
    await expect(
      writeWriteKeyMap({
        api: api(fake),
        names: N,
        exports: EXPORTS,
        expected: { kind: "variable", text: '{"hk_a":"app"}' },
        next: { hk_a: "app", hk_b: "web" },
      }),
    ).rejects.toThrow("changed while this command ran");
    expect(fake.settingsPatches).toEqual([]);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ hk_a: "app", hk_other_run: "app" });
  });
});

describe("deploy guard: an ingest deploy never drops the write keys", () => {
  const config = (vars: Record<string, string>) => ({ name: N.worker.ingest, vars });

  it.each([
    ["ingest, --keep-vars", "ingest", {}, true, false],
    [
      "ingest, no --keep-vars, map in config (new Worker)",
      "ingest",
      { INGEST_WRITE_KEYS: "{}" },
      false,
      false,
    ],
    ["ingest, no --keep-vars, no map", "ingest", { HAPSU_INSTANCE: "x" }, false, true],
    ["mcp, no --keep-vars", "mcp", {}, false, false],
  ] as const)("%s", (_, app, vars, keepVars, refused) => {
    const check = () => assertIngestKeysKept(app, config(vars), keepVars);
    if (refused) expect(check).toThrow("would delete INGEST_WRITE_KEYS");
    else expect(check).not.toThrow();
  });

  it("deployWorker refuses before Wrangler runs", async () => {
    const fake = new FakeCloudflare();
    const { io } = fakeIo();
    await expect(
      deployWorker(fake.wrangler(), source, "ingest", config({}), io, undefined, {
        keepVars: false,
      }),
    ).rejects.toThrow("without --keep-vars");
    expect(fake.calls).toEqual([]);
  });

  it("deployWorker passes --keep-vars by default when no secrets are given", async () => {
    const fake = new FakeCloudflare();
    const { io } = fakeIo();
    await deployWorker(fake.wrangler(), source, "ingest", config({}), io);
    expect(fake.calls[0]?.args).toContain("--keep-vars");
  });

  it("the fake models Wrangler: a deploy without --keep-vars deletes the variable", async () => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable");
    // Bypasses the guard on purpose, as a bare `wrangler deploy` would.
    await fake.wrangler().run(["deploy", "-c", writeConfig(config({ HAPSU_INSTANCE: "x" }))], {});
    expect(fake.writeKeysText(N.worker.ingest)).toBeUndefined();
  });
});

function writeConfig(config: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "hapsu-wk-"));
  const path = join(dir, "ingest.json");
  writeFileSync(path, JSON.stringify(config));
  return path;
}
