// The ingest write-key map as a plain-text Worker variable (issue #320): parsing, location,
// the settings PATCH and its Durable Object exports, and the deploy guard.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

/** Representative non-var, non-secret bindings of the ingest Worker. */
const OTHER_BINDINGS = [
  { type: "pipelines", name: "EVENTS" },
  { type: "ratelimit", name: "KEY_LIMITER" },
  { type: "durable_object_namespace", name: "WRITE_KEY_QUOTA" },
] as const;

/** Every binding name the Worker has, sorted. */
function bindingNames(fake: FakeCloudflare): string[] {
  const w = fake.workers.get(N.worker.ingest);
  if (!w) throw new Error("no ingest Worker");
  return [
    ...Object.keys(w.config.vars as Record<string, string>),
    ...Object.keys(w.secrets),
    ...(w.others ?? []).map((b) => b.name),
  ].sort();
}

/** The PATCH payload's bindings, by name. */
function patchedBindings(fake: FakeCloudflare): { type: string; name: string }[] {
  const payload = fake.settingsPatches.at(-1)?.payload as
    | { bindings: { type: string; name: string }[] }
    | undefined;
  return payload?.bindings ?? [];
}

function api(fake: FakeCloudflare, fetch: typeof globalThis.fetch = fake.fetch) {
  return new CloudflareApi(DEPLOY_TOKEN, CF_ACCOUNT, fetch, {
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
    others: OTHER_BINDINGS.map((b) => ({ ...b })),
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
    expect(w?.others).toEqual(OTHER_BINDINGS);
    expect(fake.settingsPatches.at(-1)?.payload).toMatchObject({ exports: EXPORTS });
    // Every binding but the target is inherited by name, pipelines, limiters and DOs included.
    const others = patchedBindings(fake).filter((b) => b.name !== "INGEST_WRITE_KEYS");
    expect(others.every((b) => b.type === "inherit")).toBe(true);
    expect(others.map((b) => b.name).sort()).toEqual(
      bindingNames(fake).filter((n) => n !== "INGEST_WRITE_KEYS"),
    );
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
  const write = (fake: FakeCloudflare, fetch?: typeof globalThis.fetch) =>
    writeWriteKeyMap({
      api: api(fake, fetch),
      names: N,
      exports: EXPORTS,
      expected: { kind: "variable", text: '{"hk_a":"app"}' },
      priorNames: bindingNames(fake),
      next: { hk_a: "app", hk_b: "web" },
    });
  const isPatch = (input: string | URL | Request, init?: RequestInit) =>
    (init?.method ?? (input instanceof Request ? input.method : "GET")) === "PATCH";
  const isSettingsGet = (input: string | URL | Request, init?: RequestInit) =>
    String(input instanceof Request ? input.url : input).endsWith("/settings") &&
    (init?.method ?? "GET") === "GET";

  it("writes, reads back, and keeps every other binding", async () => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable");
    const before = bindingNames(fake);
    await write(fake);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ hk_a: "app", hk_b: "web" });
    expect(fake.workers.get(N.worker.ingest)?.secrets).toEqual({ INGEST_WEBHOOK_REVENUECAT: "[]" });
    expect(bindingNames(fake)).toEqual(before);
  });

  it("refuses when the map changed since it was read (two runs at once), writing nothing", async () => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable", '{"hk_a":"app","hk_other_run":"app"}');
    await expect(write(fake)).rejects.toThrow("changed while this command ran");
    expect(fake.settingsPatches).toEqual([]);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ hk_a: "app", hk_other_run: "app" });
  });

  it("builds the PATCH from the GET it compared: a single settings GET before the write", async () => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable");
    let getsBeforePatch = 0;
    let patched = false;
    await write(fake, async (input, init) => {
      if (isPatch(input, init)) patched = true;
      else if (!patched && isSettingsGet(input, init)) getsBeforePatch++;
      return fake.fetch(input, init);
    });
    expect(getsBeforePatch).toBe(1);
  });

  it.each([
    ["no bindings field", {}],
    ["empty bindings", { bindings: [] }],
    [
      "bindings without the HAPSU_INSTANCE marker",
      { bindings: [{ type: "plain_text", name: "INGEST_WRITE_KEYS", text: '{"hk_a":"app"}' }] },
    ],
  ])("refuses a partial settings answer (%s): no PATCH is sent", async (_, result) => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable");
    const before = structuredClone(fake.workers.get(N.worker.ingest));
    await expect(
      write(fake, async (input, init) =>
        isSettingsGet(input, init)
          ? Response.json({ success: true, errors: [], messages: [], result })
          : fake.fetch(input, init),
      ),
    ).rejects.toThrow("nothing was written");
    expect(fake.settingsPatches).toEqual([]);
    expect(fake.workers.get(N.worker.ingest)).toEqual(before);
  });

  it("a PATCH that landed but answered 503 is not resent; the re-read shows the new map: success", async () => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable");
    let patches = 0;
    await write(fake, async (input, init) => {
      if (!isPatch(input, init)) return fake.fetch(input, init);
      patches++;
      await fake.fetch(input, init);
      return Response.json(
        { success: false, errors: [{ code: 10013, message: "x" }] },
        { status: 503 },
      );
    });
    expect(patches).toBe(1);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ hk_a: "app", hk_b: "web" });
  });

  it("a PATCH that failed with 503 is not resent; the map is unchanged: fails and points to hapsu keys list", async () => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable");
    let patches = 0;
    await expect(
      write(fake, async (input, init) => {
        if (!isPatch(input, init)) return fake.fetch(input, init);
        patches++;
        return Response.json(
          { success: false, errors: [{ code: 10013, message: "x" }] },
          { status: 503 },
        );
      }),
    ).rejects.toThrow(`hapsu keys list --name ${N.instance}`);
    expect(patches).toBe(1);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ hk_a: "app" });
  });

  it("a dropped connection after the PATCH is sent is not resent either", async () => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable");
    let patches = 0;
    await expect(
      write(fake, async (input, init) => {
        if (!isPatch(input, init)) return fake.fetch(input, init);
        patches++;
        throw new TypeError("fetch failed: other side closed");
      }),
    ).rejects.toThrow("does not hold the new map");
    expect(patches).toBe(1);
  });

  it.each([
    ["the variable holds another map", { kind: "variable", text: '{"hk_x":"app"}' }],
    ["a secret of the same name survived", { kind: "secret" }],
  ] as const)("fails when the read-back does not match (%s)", async (_, after) => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable");
    await expect(
      write(fake, async (input, init) => {
        const res = await fake.fetch(input, init);
        if (isPatch(input, init)) {
          const w = fake.workers.get(N.worker.ingest);
          if (!w) throw new Error("no Worker");
          const vars = w.config.vars as Record<string, string>;
          if (after.kind === "variable") vars.INGEST_WRITE_KEYS = after.text;
          else w.secrets.INGEST_WRITE_KEYS = '{"hk_a":"app"}';
        }
        return res;
      }),
    ).rejects.toThrow("does not hold the map that was just written");
  });
});

describe("writeWriteKeyMap: round-2 review fixes (#322)", () => {
  const write = (fake: FakeCloudflare, fetch: typeof globalThis.fetch) =>
    writeWriteKeyMap({
      api: api(fake, fetch),
      names: N,
      exports: EXPORTS,
      expected: { kind: "variable", text: '{"hk_a":"app"}' },
      priorNames: bindingNames(fake),
      next: { hk_a: "app", hk_b: "web" },
    });
  const method = (input: string | URL | Request, init?: RequestInit) =>
    init?.method ?? (input instanceof Request ? input.method : "GET");
  const isSettings = (input: string | URL | Request) =>
    String(input instanceof Request ? input.url : input).endsWith("/settings");
  /** Answers settings GETs with `drop` applied to their bindings. */
  const dropping =
    (fake: FakeCloudflare, drop: (b: { name: string }) => boolean): typeof globalThis.fetch =>
    async (input, init) => {
      const res = await fake.fetch(input, init);
      if (!isSettings(input) || method(input, init) !== "GET") return res;
      const env = (await res.json()) as { result: { bindings: { name: string }[] } };
      env.result.bindings = env.result.bindings.filter((b) => !drop(b));
      return Response.json(env);
    };

  it.each([
    ["the webhook secret (the secrets endpoint still lists it)", "INGEST_WEBHOOK_REVENUECAT"],
    ["the pipeline binding", "EVENTS"],
  ])("refuses a settings list that lacks %s: no PATCH, nothing changes", async (_, name) => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable");
    const before = structuredClone(fake.workers.get(N.worker.ingest));
    await expect(
      write(
        fake,
        dropping(fake, (b) => b.name === name),
      ),
    ).rejects.toThrow(`came back without ${name}; nothing was written`);
    expect(fake.settingsPatches).toEqual([]);
    expect(fake.workers.get(N.worker.ingest)).toEqual(before);
  });

  it("does not report success when the map matches after a failure but a secret was dropped", async () => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable");
    await expect(
      write(fake, async (input, init) => {
        if (method(input, init) !== "PATCH") return fake.fetch(input, init);
        await fake.fetch(input, init);
        delete fake.workers.get(N.worker.ingest)?.secrets.INGEST_WEBHOOK_REVENUECAT;
        return Response.json(
          { success: false, errors: [{ code: 10013, message: "x" }] },
          { status: 503 },
        );
      }),
    ).rejects.toThrow(
      /holds the new map, but hapsu-[^ ]+-ingest no longer has the secret INGEST_WEBHOOK_REVENUECAT\. Set it again/,
    );
    expect(fake.settingsPatches).toHaveLength(1);
  });

  it("says the map could not be read back when the read after a failed PATCH fails too", async () => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable");
    let patched = false;
    await expect(
      write(fake, async (input, init) => {
        if (method(input, init) === "PATCH") {
          patched = true;
          throw new TypeError("fetch failed: other side closed");
        }
        if (patched) throw new TypeError("fetch failed: network down");
        return fake.fetch(input, init);
      }),
    ).rejects.toThrow("INGEST_WRITE_KEYS could not be read back");
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ hk_a: "app" });
  });

  it("a 429 gives one PATCH, then a read-back, then failure while the old map remains", async () => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable");
    const seq: string[] = [];
    await expect(
      write(fake, async (input, init) => {
        if (isSettings(input)) seq.push(method(input, init));
        if (method(input, init) === "PATCH")
          return Response.json(
            { success: false, errors: [{ code: 971, message: "rate limited" }] },
            { status: 429, headers: { "retry-after": "0" } },
          );
        return fake.fetch(input, init);
      }),
    ).rejects.toThrow(`hapsu keys list --name ${N.instance}`);
    expect(seq).toEqual(["GET", "PATCH", "GET"]);
    expect(fake.writeKeysText(N.worker.ingest)).toBe('{"hk_a":"app"}');
  });

  it("a connection refused before the PATCH reaches a server is not retried either", async () => {
    const fake = new FakeCloudflare();
    seedIngest(fake, "variable");
    let patches = 0;
    await expect(
      write(fake, async (input, init) => {
        if (method(input, init) !== "PATCH") return fake.fetch(input, init);
        patches++;
        throw Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
        });
      }),
    ).rejects.toThrow("does not hold the new map");
    expect(patches).toBe(1);
  });

  it("a present INGEST_WRITE_KEYS binding without its text is unreadable, never absent", () => {
    expect(writeKeysState([{ type: "plain_text", name: "INGEST_WRITE_KEYS" }], [])).toEqual({
      kind: "unreadable",
    });
    expect(writeKeysState([{ type: "json", name: "INGEST_WRITE_KEYS" }], [])).toEqual({
      kind: "unreadable",
    });
    expect(writeKeysState([{ type: "plain_text", name: "OTHER", text: "x" }], [])).toEqual({
      kind: "absent",
    });
  });
});

describe("parseWriteKeyMap keeps own entries only", () => {
  it("keeps a key named __proto__ (and constructor) as an ordinary entry", () => {
    const map = parseWriteKeyMap('{"__proto__":"app","constructor":"web","hk_a":"app"}');
    expect(Object.keys(map)).toEqual(["__proto__", "constructor", "hk_a"]);
    expect(Object.hasOwn(map, "__proto__")).toBe(true);
    expect(JSON.parse(serializeWriteKeyMap(map))).toEqual(
      JSON.parse('{"__proto__":"app","constructor":"web","hk_a":"app"}'),
    );
  });
});

describe("deploy guard: an ingest deploy never drops the write keys", () => {
  const config = (vars: Record<string, string>) => ({ name: N.worker.ingest, vars });

  it.each([
    ["ingest, --keep-vars", "ingest", {}, true, false],
    [
      "ingest, no --keep-vars, map in config (new Worker)",
      "ingest",
      { INGEST_WRITE_KEYS: '{"hk_a":"app"}' },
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

  it.each([
    ["empty string", ""],
    ["not JSON", "{hk_a"],
    ["an array", '["hk_a"]'],
    ["no keys", "{}"],
    ["an empty project", '{"hk_a":""}'],
    ["a non-string project", '{"hk_a":1}'],
  ])(
    "deployWorker refuses a map in the config that is %s, with or without --keep-vars, before Wrangler runs",
    async (_, map) => {
      for (const keepVars of [false, true]) {
        const fake = new FakeCloudflare();
        const { io } = fakeIo();
        await expect(
          deployWorker(
            fake.wrangler(),
            source,
            "ingest",
            config({ INGEST_WRITE_KEYS: map }),
            io,
            undefined,
            {
              keepVars,
            },
          ),
        ).rejects.toThrow("refusing to deploy");
        expect(fake.calls).toEqual([]);
      }
    },
  );

  it("the repo's own ingest deploy commands pass --keep-vars", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "apps/ingest/package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const deploys = Object.values(pkg.scripts).filter((c) => c.includes("wrangler deploy"));
    expect(deploys.length).toBeGreaterThan(0);
    for (const c of deploys) expect(c).toContain("--keep-vars");
    const comments = readFileSync(join(REPO, "apps/ingest/wrangler.jsonc"), "utf8")
      .split("\n")
      .filter((l) => l.includes("`wrangler deploy"));
    expect(comments.length).toBeGreaterThan(0);
    for (const l of comments) expect(l).toContain("--keep-vars");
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
