// `hapsu keys import` (issue #320): the one-time move of a legacy INGEST_WRITE_KEYS secret to
// the plain-text variable, and additive import on an instance that already has the variable.
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { instanceNames } from "../src/cf/naming.ts";
import { writeKeyId } from "../src/cf/write-keys.ts";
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
const NAME = "hapsu-k320abc1";
const N = instanceNames(NAME);
const MOBILE = "hk_mobile_0123456789abcdef0123456789abcdef";
const WEB = "hk_web_0123456789abcdef0123456789abcdef01";
const EXTRA = "phc_extra_0123456789abcdef0123456789abcd";

function cf(fake: FakeCloudflare, argv: string[], options: FakeIoOptions = {}) {
  let counter = 0;
  const deps: CfDeps = {
    wrangler: () => fake.wrangler(),
    dockerAvailable: async () => true,
    randomBytes: (n) => Uint8Array.from({ length: n }, () => (counter++ * 37 + 11) % 256),
    cwd: REPO,
    s3Endpoint: S3,
  };
  return run(argv, {
    env: {
      CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
      HAPSU_DATA_TOKEN: DATA_TOKEN,
      HAPSU_SQL_TOKEN: SQL_TOKEN,
    },
    fetch: fake.fetch,
    ...options,
    cf: deps,
  });
}

/** A complete instance whose ingest Worker holds `map` the way `where` says. */
async function instance(where: "secret" | "variable", map: Record<string, string>) {
  const fake = new FakeCloudflare();
  expect((await cf(fake, ["init", "--name", NAME])).code).toBe(0);
  const w = fake.workers.get(N.worker.ingest);
  if (!w) throw new Error("no ingest Worker");
  const vars = w.config.vars as Record<string, string>;
  delete vars.INGEST_WRITE_KEYS;
  if (where === "secret") w.secrets.INGEST_WRITE_KEYS = JSON.stringify(map);
  else vars.INGEST_WRITE_KEYS = JSON.stringify(map);
  w.secrets.INGEST_WEBHOOK_REVENUECAT = "[]";
  vars.QUOTA_DAILY_BYTES = "5000000";
  fake.ingestEvents.length = 0;
  fake.settingsPatches.length = 0;
  fake.calls.length = 0;
  return fake;
}

/** Everything of the ingest Worker except the write-key map. */
function others(fake: FakeCloudflare) {
  const w = structuredClone(fake.workers.get(N.worker.ingest));
  if (!w) throw new Error("no ingest Worker");
  const { INGEST_WRITE_KEYS: _v, ...vars } = w.config.vars as Record<string, string>;
  const { INGEST_WRITE_KEYS: _s, ...secrets } = w.secrets;
  return { vars, secrets, dev: w.workersDev };
}

function expectNoKey(text: string, keys = [MOBILE, WEB, EXTRA]) {
  for (const k of keys) expect(text).not.toContain(k);
}

describe("hapsu keys import: legacy secret to variable", () => {
  it("replaces the secret with the pasted map, keeps every other binding, and prints no key", async () => {
    const legacy = { [MOBILE]: "app", [WEB]: "web" };
    const fake = await instance("secret", legacy);
    const before = others(fake);
    const res = await cf(fake, ["keys", "import", "--name", NAME, "--yes"], {
      stdin: `${JSON.stringify(legacy)}\n`,
    });
    expect(res.code, res.stderr).toBe(0);
    const w = fake.workers.get(N.worker.ingest);
    expect(w?.secrets.INGEST_WRITE_KEYS).toBeUndefined();
    expect(fake.writeKeys(N.worker.ingest)).toEqual(legacy);
    expect(others(fake)).toEqual(before);
    // One settings PATCH, with the Durable Object exports Cloudflare requires.
    expect(fake.settingsPatches).toHaveLength(1);
    expect(fake.settingsPatches[0]?.payload).toMatchObject({
      exports: {
        WriteKeyQuota: { type: "durable-object", storage: "sqlite" },
        QuarantineCounters: { type: "durable-object", storage: "sqlite" },
      },
    });
    // Each pasted key was checked with an empty batch: nothing was stored.
    expect(fake.ingestEvents).toEqual([]);
    expect(res.stdout).toContain("Imported 2 keys");
    expect(res.stdout).toContain("(was: secret)");
    expect(res.stdout).toContain(`key_id ${writeKeyId(MOBILE)}`);
    expectNoKey(res.stdout + res.stderr);
    // Nothing was redeployed.
    expect(fake.calls).toEqual([]);
    expect((await cf(fake, ["status", "--name", NAME])).stdout).toMatch(
      /write keys\s+\S+\s+2 keys \(app: 1, web: 1\)/,
    );
  });

  it("refuses a pasted key the live Worker does not accept, and changes nothing", async () => {
    const fake = await instance("secret", { [MOBILE]: "app" });
    const before = structuredClone(fake.workers.get(N.worker.ingest));
    const res = await cf(fake, ["keys", "import", "--name", NAME, "--yes"], {
      stdin: JSON.stringify({ [MOBILE]: "app", [WEB]: "web" }),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("pasted key 2");
    expect(res.stderr).toContain(writeKeyId(WEB));
    expect(fake.workers.get(N.worker.ingest)).toEqual(before);
    expect(fake.settingsPatches).toEqual([]);
    expectNoKey(res.stdout + res.stderr);
  });

  it("needs --yes without a terminal, because keys left out of the paste stop working", async () => {
    const fake = await instance("secret", { [MOBILE]: "app" });
    const before = structuredClone(fake.workers.get(N.worker.ingest));
    const res = await cf(fake, ["keys", "import", "--name", NAME], {
      stdin: JSON.stringify({ [MOBILE]: "app" }),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("cannot be read back");
    expect(res.stderr).toContain("--yes");
    expect(fake.workers.get(N.worker.ingest)).toEqual(before);
  });

  it("interactive: hidden prompt, then a declined confirmation changes nothing", async () => {
    const fake = await instance("secret", { [MOBILE]: "app" });
    const before = structuredClone(fake.workers.get(N.worker.ingest));
    const res = await cf(fake, ["keys", "import", "--name", NAME], {
      interactive: true,
      stderrIsTty: true,
      answers: [JSON.stringify({ [MOBILE]: "app" }), "n"],
    });
    expect(res.code).toBe(1);
    expect(res.prompts[0]).toContain("Paste the INGEST_WRITE_KEYS JSON");
    expect(fake.workers.get(N.worker.ingest)).toEqual(before);
    expectNoKey(res.stdout + res.stderr);
  });

  it("interactive: a confirmed import writes the variable", async () => {
    const fake = await instance("secret", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "import", "--name", NAME], {
      interactive: true,
      stderrIsTty: true,
      answers: [JSON.stringify({ [MOBILE]: "app" }), "y"],
    });
    expect(res.code, res.stderr).toBe(0);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ [MOBILE]: "app" });
    expect(fake.workers.get(N.worker.ingest)?.secrets.INGEST_WRITE_KEYS).toBeUndefined();
  });

  it("--dry-run writes nothing and sends no probe", async () => {
    const fake = await instance("secret", { [MOBILE]: "app" });
    const before = structuredClone(fake.workers.get(N.worker.ingest));
    const res = await cf(fake, ["keys", "import", "--name", NAME, "--dry-run", "--json"], {
      stdin: JSON.stringify({ [MOBILE]: "app" }),
    });
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({
      previous: "secret",
      imported: 1,
      dry_run: true,
    });
    expect(fake.workers.get(N.worker.ingest)).toEqual(before);
    expect(fake.workerRequests.filter((r) => r.url.endsWith("/v1/batch"))).toEqual([]);
  });

  it.each([
    ["empty input", "", "no write-key map given"],
    ["not JSON", "hk_mobile", "is not valid JSON"],
    ["empty map", "{}", "has no keys"],
  ])("refuses %s as a usage error", async (_, stdin, message) => {
    const fake = await instance("secret", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "import", "--name", NAME, "--yes"], { stdin });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain(message);
    expect(fake.workers.get(N.worker.ingest)?.secrets.INGEST_WRITE_KEYS).toBeDefined();
  });
});

describe("hapsu keys import: instance that already has the variable", () => {
  it("only adds: existing keys stay byte-identical, the pasted new key is added", async () => {
    const fake = await instance("variable", { [MOBILE]: "app", [WEB]: "web" });
    const res = await cf(fake, ["keys", "import", "--name", NAME, "--json"], {
      stdin: JSON.stringify({ [MOBILE]: "app", [EXTRA]: "web" }),
    });
    expect(res.code, res.stderr).toBe(0);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({
      [MOBILE]: "app",
      [WEB]: "web",
      [EXTRA]: "web",
    });
    expect(JSON.parse(res.stdout)).toMatchObject({
      ok: true,
      previous: "variable",
      imported: 1,
      total: 3,
    });
    expectNoKey(res.stdout + res.stderr);
  });

  it("writes nothing when every pasted key is already there", async () => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "import", "--name", NAME], {
      stdin: JSON.stringify({ [MOBILE]: "app" }),
    });
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("nothing to import");
    expect(fake.settingsPatches).toEqual([]);
  });

  it("refuses a key that maps to another project", async () => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "import", "--name", NAME], {
      stdin: JSON.stringify({ [MOBILE]: "web" }),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`key ${writeKeyId(MOBILE)} is already in INGEST_WRITE_KEYS`);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ [MOBILE]: "app" });
    expectNoKey(res.stdout + res.stderr);
  });
});

describe("hapsu keys: guards", () => {
  it("refuses a Worker whose HAPSU_INSTANCE marker belongs to another instance", async () => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    (fake.workers.get(N.worker.ingest)?.config.vars as Record<string, string>).HAPSU_INSTANCE =
      "hapsu-other";
    const res = await cf(fake, ["keys", "import", "--name", NAME], {
      stdin: JSON.stringify({ [EXTRA]: "app" }),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Refusing to change write keys");
    expect(fake.settingsPatches).toEqual([]);
  });

  it("refuses when the Worker's Durable Object classes differ from this CLI's config", async () => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    fake.namespaces.splice(
      fake.namespaces.findIndex((n) => n.class === "QuarantineCounters"),
      1,
    );
    const res = await cf(fake, ["keys", "import", "--name", NAME], {
      stdin: JSON.stringify({ [EXTRA]: "app" }),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("hapsu upgrade");
    expect(fake.settingsPatches).toEqual([]);
  });

  it.each([
    [["keys"], 2, "hapsu keys import"],
    [["keys", "rotate", "--name", NAME], 2, 'unknown hapsu keys action "rotate"'],
    [["keys", "import"], 2, "hapsu keys import requires an explicit --name"],
    [["keys", "import", "--name", NAME, "--key", "x"], 2, "Unknown option"],
  ])("%j exits %i", async (argv, code, message) => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, argv as string[]);
    expect(res.code).toBe(code);
    expect(res.stderr).toContain(message);
  });
});

describe("hapsu keys import: review fixes (#322)", () => {
  it("says the import replaces the secret with exactly the pasted map, also with --yes", async () => {
    const fake = await instance("secret", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "import", "--name", NAME, "--yes"], {
      stdin: JSON.stringify({ [MOBILE]: "app" }),
    });
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr).toContain("replaces it with exactly the pasted map");
    expect(res.stderr).toContain("any key left out of the paste stops working");
    expect(res.stderr).toContain("does not prove the paste holds every key");
  });

  it("fails closed without a URL to check the keys against, even with --yes", async () => {
    const fake = await instance("secret", { [MOBILE]: "app" });
    const w = fake.workers.get(N.worker.ingest);
    if (!w) throw new Error("no ingest Worker");
    w.workersDev = false;
    const before = structuredClone(w);
    const res = await cf(fake, ["keys", "import", "--name", NAME, "--yes"], {
      stdin: JSON.stringify({ [MOBILE]: "app" }),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("cannot be checked against it; nothing was changed");
    expect(fake.settingsPatches).toEqual([]);
    expect(fake.workers.get(N.worker.ingest)).toEqual(before);
  });

  it("probes each key exactly: a pasted key that only extends a live key past a colon is refused", async () => {
    const fake = await instance("secret", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "import", "--name", NAME, "--yes"], {
      stdin: JSON.stringify({ [`${MOBILE}:extra`]: "app" }),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("pasted key 1");
    expect(fake.settingsPatches).toEqual([]);
    const probes = fake.workerRequests.filter((r) => r.url.endsWith("/v1/batch"));
    expect(probes).toHaveLength(1);
    expect(probes[0]?.headers.get("authorization")).toBeNull();
  });

  it("keeps a key named __proto__ when replacing a legacy secret", async () => {
    const legacy = JSON.parse(`{"__proto__":"app",${JSON.stringify(WEB)}:"web"}`) as Record<
      string,
      string
    >;
    const fake = await instance("secret", legacy);
    const res = await cf(fake, ["keys", "import", "--name", NAME, "--yes", "--json"], {
      stdin: `{"__proto__":"app",${JSON.stringify(WEB)}:"web"}`,
    });
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ imported: 2, total: 2 });
    expect(Object.keys(JSON.parse(fake.writeKeysText(N.worker.ingest) ?? "{}"))).toEqual([
      "__proto__",
      WEB,
    ]);
  });

  it("keeps and adds keys named like inherited properties in an additive import", async () => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "import", "--name", NAME, "--json"], {
      stdin: '{"__proto__":"web","constructor":"web"}',
    });
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ imported: 2, total: 3 });
    expect(Object.keys(JSON.parse(fake.writeKeysText(N.worker.ingest) ?? "{}"))).toEqual([
      MOBILE,
      "__proto__",
      "constructor",
    ]);
  });

  it.each([
    ["no keys", "{}"],
    ["not JSON", "{oops"],
  ])("hapsu status is not complete with a map that has %s", async (_, text) => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    (fake.workers.get(N.worker.ingest)?.config.vars as Record<string, string>).INGEST_WRITE_KEYS =
      text;
    const res = await cf(fake, ["status", "--name", NAME, "--json"]);
    expect(JSON.parse(res.stdout).complete).toBe(false);
    const up = await cf(fake, ["upgrade", "--name", NAME]);
    expect(up.code).not.toBe(0);
    expect(up.stderr).toContain("a valid ingest INGEST_WRITE_KEYS");
    expect(fake.calls).toEqual([]);
  });
});

describe("hapsu keys import: round-2 review fixes (#322)", () => {
  it("an additive import refuses a map binding whose text is missing: no PATCH, map byte-identical", async () => {
    const fake = await instance("variable", { [MOBILE]: "app", [WEB]: "web" });
    const before = fake.writeKeysText(N.worker.ingest);
    const res = await cf(fake, ["keys", "import", "--name", NAME, "--yes"], {
      stdin: JSON.stringify({ [EXTRA]: "app" }),
      fetch: async (input, init) => {
        const u = String(input instanceof Request ? input.url : input);
        const r = await fake.fetch(input, init);
        if (!u.endsWith("/settings") || (init?.method ?? "GET") !== "GET") return r;
        const env = (await r.json()) as {
          result: { bindings: { name: string; text?: string }[] };
        };
        for (const b of env.result.bindings) if (b.name === "INGEST_WRITE_KEYS") delete b.text;
        return Response.json(env);
      },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("could not be read; nothing was changed");
    expect(fake.settingsPatches).toEqual([]);
    expect(fake.writeKeysText(N.worker.ingest)).toBe(before);
  });

  it.each([
    [
      "a 200 HTML page",
      () =>
        new Response("<html>Sign in</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    ],
    [
      "a redirect",
      () =>
        new Response(null, { status: 302, headers: { location: "https://login.example.com/" } }),
    ],
  ])("a probe answered with %s does not count as accepted: no PATCH", async (_, answer) => {
    const fake = await instance("secret", { [MOBILE]: "app" });
    const before = structuredClone(fake.workers.get(N.worker.ingest));
    const res = await cf(fake, ["keys", "import", "--name", NAME, "--yes"], {
      stdin: JSON.stringify({ [MOBILE]: "app" }),
      fetch: async (input, init) => {
        const u = String(input instanceof Request ? input.url : input);
        if (u.endsWith("/v1/batch")) {
          expect(init?.redirect).toBe("manual");
          return answer();
        }
        return fake.fetch(input, init);
      },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("nothing was changed");
    expect(fake.settingsPatches).toEqual([]);
    expect(fake.workers.get(N.worker.ingest)).toEqual(before);
  });
});
