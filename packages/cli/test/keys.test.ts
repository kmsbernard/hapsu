// `hapsu keys` (issue #320): list, add and remove on the plain-text INGEST_WRITE_KEYS variable,
// none of which loses another key; and `migrate`, the one-time move of a legacy secret to the
// variable, additive on an instance that already has the variable.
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
const MOBILE = "hk_mobile_fedcba9876543210fedcba9876543210";
const WEB = "hk_web_fedcba9876543210fedcba987654321001";
const EXTRA = "phc_extra_fedcba9876543210fedcba98765432";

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

function fakeIngest(fake: FakeCloudflare): string {
  return `https://${N.worker.ingest}.${fake.subdomain}.workers.dev`;
}

/** An empty Segment batch: authenticates the key, stores nothing. */
function batch(key: string): RequestInit {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}`,
    },
    body: JSON.stringify({ batch: [] }),
  };
}

function expectNoKey(text: string, keys = [MOBILE, WEB, EXTRA]) {
  for (const k of keys) expect(text).not.toContain(k);
}

describe("hapsu keys migrate: legacy secret to variable", () => {
  it("replaces the secret with the pasted map, keeps every other binding, and prints no key", async () => {
    const legacy = { [MOBILE]: "app", [WEB]: "web" };
    const fake = await instance("secret", legacy);
    const before = others(fake);
    const res = await cf(fake, ["keys", "migrate", "--name", NAME, "--yes"], {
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
    expect(res.stdout).toContain("Migrated 2 keys");
    expect(res.stdout).toContain("(was: secret)");
    expect(res.stdout).toContain(`${N.worker.ingest} now holds 2 keys:`);
    expect(res.stdout).toMatch(new RegExp(`hk_mobi…\\s+app\\s+key_id ${writeKeyId(MOBILE)}`));
    expect(res.stdout).toMatch(new RegExp(`hk_web_…\\s+web\\s+key_id ${writeKeyId(WEB)}`));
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
    const res = await cf(fake, ["keys", "migrate", "--name", NAME, "--yes"], {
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
    const res = await cf(fake, ["keys", "migrate", "--name", NAME], {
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
    const res = await cf(fake, ["keys", "migrate", "--name", NAME], {
      interactive: true,
      stderrIsTty: true,
      answers: [JSON.stringify({ [MOBILE]: "app" }), "n"],
    });
    expect(res.code).toBe(1);
    expect(res.prompts[0]).toContain("Paste every write key as one JSON map");
    expect(fake.workers.get(N.worker.ingest)).toEqual(before);
    expectNoKey(res.stdout + res.stderr);
  });

  it("interactive: a confirmed import writes the variable", async () => {
    const fake = await instance("secret", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "migrate", "--name", NAME], {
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
    const res = await cf(fake, ["keys", "migrate", "--name", NAME, "--dry-run", "--json"], {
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
    ["empty input (usage error)", "", 2, "no write-key map given"],
    ["not JSON", "hk_mobile", 1, "is not valid JSON"],
    ["an empty map", "{}", 1, "has no keys"],
  ])("refuses %s with exit %i and no write", async (_, stdin, code, message) => {
    const fake = await instance("secret", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "migrate", "--name", NAME, "--yes"], { stdin });
    expect(res.code).toBe(code);
    expect(fake.settingsPatches).toEqual([]);
    expect(res.stderr).toContain(message);
    expect(fake.workers.get(N.worker.ingest)?.secrets.INGEST_WRITE_KEYS).toBeDefined();
  });
});

describe("hapsu keys migrate: instance that already has the variable", () => {
  it("only adds: existing keys stay byte-identical, the pasted new key is added", async () => {
    const fake = await instance("variable", { [MOBILE]: "app", [WEB]: "web" });
    const res = await cf(fake, ["keys", "migrate", "--name", NAME, "--json"], {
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
    expect(JSON.parse(res.stdout).keys).toEqual([
      { key_id: writeKeyId(MOBILE), project: "app" },
      { key_id: writeKeyId(WEB), project: "web" },
      { key_id: writeKeyId(EXTRA), project: "web" },
    ]);
    expectNoKey(res.stdout + res.stderr);
  });

  it("writes nothing when every pasted key is already there", async () => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "migrate", "--name", NAME], {
      stdin: JSON.stringify({ [MOBILE]: "app" }),
    });
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("nothing to migrate");
    expect(fake.settingsPatches).toEqual([]);
  });

  it("refuses a key that maps to another project", async () => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "migrate", "--name", NAME], {
      stdin: JSON.stringify({ [MOBILE]: "web" }),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(
      `the key with key_id ${writeKeyId(MOBILE)} is already in INGEST_WRITE_KEYS`,
    );
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ [MOBILE]: "app" });
    expectNoKey(res.stdout + res.stderr);
  });
});

describe("hapsu keys: guards", () => {
  it("refuses a Worker whose HAPSU_INSTANCE marker belongs to another instance", async () => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    (fake.workers.get(N.worker.ingest)?.config.vars as Record<string, string>).HAPSU_INSTANCE =
      "hapsu-other";
    const res = await cf(fake, ["keys", "migrate", "--name", NAME], {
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
    const res = await cf(fake, ["keys", "migrate", "--name", NAME], {
      stdin: JSON.stringify({ [EXTRA]: "app" }),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("hapsu upgrade");
    expect(fake.settingsPatches).toEqual([]);
  });

  it.each([
    [["keys"], 2, "hapsu keys migrate"],
    [["keys", "rotate", "--name", NAME], 2, 'unknown hapsu keys action "rotate"'],
    [["keys", "migrate"], 2, "hapsu keys migrate requires an explicit --name"],
    [
      ["keys", "migrate", "--name", NAME, "--key", "x"],
      2,
      "--key does not apply to hapsu keys migrate",
    ],
    [["keys", "add", "--name", NAME], 2, "usage: hapsu keys add <project>"],
    [["keys", "remove", "--name", NAME], 2, "usage: hapsu keys remove <key | key_id>"],
    [["keys", "add", "bad project", "--name", NAME], 2, "1-64 letters"],
    [["keys", "add", "app", "--key", "short", "--name", NAME], 2, "--key: 8-128"],
    [["keys", "add", "app", "extra", "--name", NAME], 2, 'unexpected argument "extra"'],
    [["keys", "list", "extra", "--name", NAME], 2, 'unexpected argument "extra"'],
    [["keys", "add", "app"], 2, "hapsu keys add requires an explicit --name"],
    [["keys", "remove", "x"], 2, "hapsu keys remove requires an explicit --name"],
  ])("%j exits %i", async (argv, code, message) => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, argv as string[]);
    expect(res.code).toBe(code);
    expect(res.stderr).toContain(message);
  });
});

describe("hapsu keys import: renamed to migrate (#347)", () => {
  it.each([
    [["keys", "import"]],
    [["keys", "import", "--name", NAME, "--yes"]],
    [["keys", "import", "--name", NAME, "--dry-run", "--json"]],
    [["keys", "import", "--help"]],
    [["keys", "import", "-h"]],
    [["keys", "import", "--name", NAME, "--yes", "--help"]],
    [["keys", "--name", NAME, "import", "--help"]],
    [["keys", "import", "--name"]],
    [["keys", "import", "--bogus"]],
  ])("%j is a usage error naming hapsu keys migrate, before any request", async (argv) => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, argv as string[], { stdin: JSON.stringify({ [EXTRA]: "app" }) });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('unknown hapsu keys action "import"');
    expect(res.stderr).toContain("hapsu keys migrate");
    expect(fake.api).toEqual([]);
    expect(fake.settingsPatches).toEqual([]);
  });

  it("hapsu help keys lists migrate and not import", async () => {
    const res = await run(["help", "keys"]);
    expect(res.stdout).toContain("hapsu keys migrate [--name <instance>]");
    expect(res.stdout).toContain("required without a terminal for remove and migrate");
    expect(res.stdout).not.toMatch(/\bimport\b/);
  });

  it.each([
    [["keys", "--help"]],
    [["keys", "migrate", "--help"]],
    [["keys", "add", "import", "--help"]],
  ])("%j still prints the keys help", async (argv) => {
    const res = await run(argv as string[]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("hapsu keys migrate [--name <instance>]");
  });
});

describe("hapsu keys migrate: review fixes (#322)", () => {
  it("says the import replaces the secret with exactly the pasted map, also with --yes", async () => {
    const fake = await instance("secret", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "migrate", "--name", NAME, "--yes"], {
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
    const res = await cf(fake, ["keys", "migrate", "--name", NAME, "--yes"], {
      stdin: JSON.stringify({ [MOBILE]: "app" }),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("cannot be checked against it; nothing was changed");
    expect(fake.settingsPatches).toEqual([]);
    expect(fake.workers.get(N.worker.ingest)).toEqual(before);
  });

  it("probes each key exactly: a pasted key that only extends a live key past a colon is refused", async () => {
    const fake = await instance("secret", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "migrate", "--name", NAME, "--yes"], {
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
    const res = await cf(fake, ["keys", "migrate", "--name", NAME, "--yes", "--json"], {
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
    const res = await cf(fake, ["keys", "migrate", "--name", NAME, "--json"], {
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

describe("hapsu keys migrate: round-2 review fixes (#322)", () => {
  it("an additive import refuses a map binding whose text is missing: no PATCH, map byte-identical", async () => {
    const fake = await instance("variable", { [MOBILE]: "app", [WEB]: "web" });
    const before = fake.writeKeysText(N.worker.ingest);
    const res = await cf(fake, ["keys", "migrate", "--name", NAME, "--yes"], {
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
    const res = await cf(fake, ["keys", "migrate", "--name", NAME, "--yes"], {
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

describe("hapsu keys list", () => {
  it("prints every key in full with its project and key_id, and writes nothing", async () => {
    const fake = await instance("variable", { [MOBILE]: "app", [WEB]: "web" });
    const res = await cf(fake, ["keys", "list", "--name", NAME]);
    expect(res.code, res.stderr).toBe(0);
    for (const [key, project] of [
      [MOBILE, "app"],
      [WEB, "web"],
    ] as const) {
      expect(res.stdout).toMatch(new RegExp(`${key}\\s+${project}\\s+${writeKeyId(key)}`));
    }
    expect(res.stdout).toContain("Write keys on hapsu-k320abc1-ingest (2;");
    expect(fake.settingsPatches).toEqual([]);
  });

  it("--json lists key, key_id and project", async () => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "list", "--name", NAME, "--json"]);
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({
      ok: true,
      worker: N.worker.ingest,
      keys: [{ key: MOBILE, key_id: writeKeyId(MOBILE), project: "app" }],
    });
  });

  it("finds the only instance without --name and without a terminal (read-only)", async () => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "list", "--json"]);
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).keys).toHaveLength(1);
  });

  it("on a legacy secret, says to run hapsu keys migrate first", async () => {
    const fake = await instance("secret", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "list", "--name", NAME]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`hapsu keys migrate --name ${NAME}`);
    expectNoKey(res.stdout + res.stderr);
  });
});

describe("hapsu keys add", () => {
  it("issues a new key for the project, keeps every other key, and prints it with snippets", async () => {
    const fake = await instance("variable", { [MOBILE]: "app", [WEB]: "web" });
    const before = others(fake);
    const res = await cf(fake, ["keys", "add", "backend", "--name", NAME]);
    expect(res.code, res.stderr).toBe(0);
    const map = fake.writeKeys(N.worker.ingest);
    const added = Object.keys(map).find((k) => k !== MOBILE && k !== WEB) as string;
    expect(added).toMatch(/^hk_[0-9a-f]{40}$/);
    expect(map).toEqual({ [MOBILE]: "app", [WEB]: "web", [added]: "backend" });
    expect(others(fake)).toEqual(before);
    expect(res.stdout).toContain(`Write key   ${added}`);
    expect(res.stdout).toContain(`key_id      ${writeKeyId(added)}`);
    expect(res.stdout).toContain(`writeKey: "${added}"`);
    expect(res.stdout).toContain(`hapsu keys list --name ${NAME}`);
    expect(res.stdout).toContain(`${N.worker.ingest} now holds 3 keys:`);
    expect(res.stdout).toMatch(new RegExp(`\\s+backend\\s+key_id ${writeKeyId(added)}`));
    expect(res.stdout).toMatch(new RegExp(`\\s+web\\s+key_id ${writeKeyId(WEB)}`));
    // One settings call, with the Durable Object exports, and no redeploy.
    expect(fake.settingsPatches).toHaveLength(1);
    expect(fake.calls).toEqual([]);
    // The live Worker accepts the new key and still accepts the old ones.
    for (const k of [MOBILE, WEB, added]) {
      expect((await fake.fetch(`${fakeIngest(fake)}/v1/batch`, batch(k))).status).toBe(200);
    }
  });

  it("--key registers a given key; --json reports it", async () => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "add", "web", "--key", EXTRA, "--name", NAME, "--json"]);
    expect(res.code, res.stderr).toBe(0);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ [MOBILE]: "app", [EXTRA]: "web" });
    expect(JSON.parse(res.stdout)).toMatchObject({
      ok: true,
      project: "web",
      key: EXTRA,
      key_id: writeKeyId(EXTRA),
      total: 2,
      keys: [
        { key_id: writeKeyId(MOBILE), project: "app" },
        { key_id: writeKeyId(EXTRA), project: "web" },
      ],
      dry_run: false,
    });
  });

  it("adds a key named __proto__ as an ordinary entry, and refuses it the second time", async () => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "add", "web", "--key", "__proto__", "--name", NAME]);
    expect(res.code, res.stderr).toBe(0);
    const held = () => JSON.parse(fake.writeKeysText(N.worker.ingest) ?? "{}") as object;
    expect(Object.hasOwn(held(), "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(held(), "__proto__")?.value).toBe("web");
    expect(Object.keys(held())).toEqual([MOBILE, "__proto__"]);
    expect(fake.settingsPatches).toHaveLength(1);
    const text = fake.writeKeysText(N.worker.ingest);
    const again = await cf(fake, ["keys", "add", "app", "--key", "__proto__", "--name", NAME]);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain(
      `the key with key_id ${writeKeyId("__proto__")} is already in INGEST_WRITE_KEYS`,
    );
    expect(fake.settingsPatches).toHaveLength(1);
    expect(fake.writeKeysText(N.worker.ingest)).toBe(text);
    const rm = await cf(fake, ["keys", "remove", "__proto__", "--name", NAME, "--yes"]);
    expect(rm.code, rm.stderr).toBe(0);
    expect(Object.hasOwn(held(), "__proto__")).toBe(false);
    expect(Object.keys(held())).toEqual([MOBILE]);
  });

  it("a key that starts with a dash: added with --key=, removed after --", async () => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    const add = await cf(fake, ["keys", "add", "web", "--key=-example123", "--name", NAME]);
    expect(add.code, add.stderr).toBe(0);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ [MOBILE]: "app", "-example123": "web" });
    const rm = await cf(fake, ["keys", "remove", "--name", NAME, "--yes", "--", "-example123"]);
    expect(rm.code, rm.stderr).toBe(0);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ [MOBILE]: "app" });
  });

  it.each(["short", "x".repeat(129), "has space1", "bad*char1"])(
    "--key refuses %j (8 to 128 characters of A-Z a-z 0-9 . _ ~ + / = -)",
    async (key) => {
      const fake = await instance("variable", { [MOBILE]: "app" });
      const res = await cf(fake, ["keys", "add", "web", `--key=${key}`, "--name", NAME]);
      expect(res.code).not.toBe(0);
      expect(fake.settingsPatches).toEqual([]);
    },
  );

  it("refuses a key that is already there, whatever its project", async () => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "add", "web", "--key", MOBILE, "--name", NAME]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(
      `the key with key_id ${writeKeyId(MOBILE)} is already in INGEST_WRITE_KEYS`,
    );
    expect(fake.settingsPatches).toEqual([]);
  });

  it("creates the map when the Worker has none", async () => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    const vars = fake.workers.get(N.worker.ingest)?.config.vars as Record<string, string>;
    delete vars.INGEST_WRITE_KEYS;
    const res = await cf(fake, ["keys", "add", "app", "--key", EXTRA, "--name", NAME]);
    expect(res.code, res.stderr).toBe(0);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ [EXTRA]: "app" });
  });

  it("refuses on a legacy secret: it would drop the secret's keys", async () => {
    const fake = await instance("secret", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "add", "web", "--name", NAME]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`hapsu keys migrate --name ${NAME}`);
    expect(fake.settingsPatches).toEqual([]);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ [MOBILE]: "app" });
  });

  it("--dry-run writes nothing and prints no key", async () => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "add", "web", "--name", NAME, "--dry-run"]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("Would add a write key for project web");
    expect(res.stdout).not.toMatch(/hk_[0-9a-f]{40}/);
    expect(fake.settingsPatches).toEqual([]);
  });

  it("refuses when the map would pass the 5 KB variable limit", async () => {
    const big: Record<string, string> = {};
    // 98 entries: 5,097 bytes, so one more key (52 bytes) passes 5,120.
    for (let i = 0; i < 98; i++) big[`hk_${String(i).padStart(40, "0")}`] = "app";
    expect(JSON.stringify(big).length).toBeLessThanOrEqual(5120);
    const fake = await instance("variable", big);
    const res = await cf(fake, ["keys", "add", "app", "--name", NAME]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("at most 5120");
    expect(fake.settingsPatches).toEqual([]);
  });
});

describe("hapsu keys remove", () => {
  it("removes one key by key_id and keeps every other key and binding", async () => {
    const fake = await instance("variable", { [MOBILE]: "app", [WEB]: "web", [EXTRA]: "web" });
    const before = others(fake);
    const res = await cf(fake, ["keys", "remove", writeKeyId(WEB), "--name", NAME, "--yes"]);
    expect(res.code, res.stderr).toBe(0);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ [MOBILE]: "app", [EXTRA]: "web" });
    expect(others(fake)).toEqual(before);
    expect(res.stdout).toContain(`key_id ${writeKeyId(WEB)}, project web`);
    // After the read-back: the count, and each remaining key's project (masked, with key_id).
    expect(res.stdout).toContain(`${N.worker.ingest} now holds 2 keys:`);
    expect(res.stdout).toMatch(new RegExp(`hk_mobi…\\s+app\\s+key_id ${writeKeyId(MOBILE)}`));
    expect(res.stdout).toMatch(new RegExp(`phc_ext…\\s+web\\s+key_id ${writeKeyId(EXTRA)}`));
    expectNoKey(res.stdout + res.stderr);
    expect((await fake.fetch(`${fakeIngest(fake)}/v1/batch`, batch(WEB))).status).toBe(401);
    expect((await fake.fetch(`${fakeIngest(fake)}/v1/batch`, batch(MOBILE))).status).toBe(200);
  });

  it("removes one key given in full, without printing it", async () => {
    const fake = await instance("variable", { [MOBILE]: "app", [WEB]: "web" });
    const res = await cf(fake, ["keys", "remove", MOBILE, "--name", NAME, "--yes", "--json"]);
    expect(res.code, res.stderr).toBe(0);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ [WEB]: "web" });
    expect(JSON.parse(res.stdout)).toMatchObject({
      removed: { key_id: writeKeyId(MOBILE), project: "app" },
      total: 1,
      dry_run: false,
    });
    expect(JSON.parse(res.stdout).keys).toEqual([{ key_id: writeKeyId(WEB), project: "web" }]);
    expectNoKey(res.stdout + res.stderr);
  });

  it("needs --yes without a terminal", async () => {
    const fake = await instance("variable", { [MOBILE]: "app", [WEB]: "web" });
    const res = await cf(fake, ["keys", "remove", writeKeyId(WEB), "--name", NAME]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("--yes");
    expect(fake.settingsPatches).toEqual([]);
  });

  it("never removes the last key", async () => {
    const fake = await instance("variable", { [MOBILE]: "app" });
    const res = await cf(fake, ["keys", "remove", writeKeyId(MOBILE), "--name", NAME, "--yes"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`the key with key_id ${writeKeyId(MOBILE)} is the last write key`);
    expect(res.stderr).toContain(`hapsu keys add app --name ${NAME}`);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ [MOBILE]: "app" });
  });

  it("refuses an unknown key and writes nothing", async () => {
    const fake = await instance("variable", { [MOBILE]: "app", [WEB]: "web" });
    const res = await cf(fake, ["keys", "remove", "0".repeat(32), "--name", NAME, "--yes"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("no write key on");
    expect(fake.settingsPatches).toEqual([]);
  });

  it("--dry-run writes nothing", async () => {
    const fake = await instance("variable", { [MOBILE]: "app", [WEB]: "web" });
    const res = await cf(fake, ["keys", "remove", writeKeyId(WEB), "--name", NAME, "--dry-run"]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("Would remove");
    expect(fake.settingsPatches).toEqual([]);
  });

  it("refuses on a legacy secret", async () => {
    const fake = await instance("secret", { [MOBILE]: "app", [WEB]: "web" });
    const res = await cf(fake, ["keys", "remove", writeKeyId(WEB), "--name", NAME, "--yes"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`hapsu keys migrate --name ${NAME}`);
    expect(fake.settingsPatches).toEqual([]);
  });
});

describe("rotation: add, then remove", () => {
  it("ends with the new key alone for that project and every other key untouched", async () => {
    const fake = await instance("variable", { [MOBILE]: "app", [WEB]: "web" });
    const add = await cf(fake, ["keys", "add", "app", "--name", NAME, "--json"]);
    expect(add.code, add.stderr).toBe(0);
    const fresh = JSON.parse(add.stdout).key as string;
    const rm = await cf(fake, ["keys", "remove", writeKeyId(MOBILE), "--name", NAME, "--yes"]);
    expect(rm.code, rm.stderr).toBe(0);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ [WEB]: "web", [fresh]: "app" });
    expect(fake.settingsPatches).toHaveLength(2);
  });
});

describe("hapsu keys remove: exact, unambiguous matching (#323 review)", () => {
  const A = MOBILE;
  const B = writeKeyId(MOBILE); // a valid --key: 32 hex characters, equal to A's key_id
  it.each([
    ["A first", { [A]: "app", [B]: "backend", [WEB]: "web" }],
    ["B first", { [B]: "backend", [A]: "app", [WEB]: "web" }],
  ])(
    "refuses a value that is one key and another key's key_id (%s): map unchanged, 0 PATCHes",
    async (_order, map) => {
      const fake = await instance("variable", map);
      const text = fake.writeKeysText(N.worker.ingest);
      const res = await cf(fake, ["keys", "remove", B, "--name", NAME, "--yes"]);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("matches 2 write keys");
      expect(res.stderr).toContain(`key_id ${writeKeyId(A)}, project app`);
      expect(res.stderr).toContain(`key_id ${writeKeyId(B)}, project backend`);
      expect(res.stderr).toContain("a key_id that matches only one key");
      expect(fake.settingsPatches).toEqual([]);
      expect(fake.writeKeysText(N.worker.ingest)).toBe(text);
      // The unambiguous identifiers each remove only their own key.
      const byA = await cf(fake, ["keys", "remove", A, "--name", NAME, "--yes"]);
      expect(byA.code, byA.stderr).toBe(0);
      expect(fake.writeKeys(N.worker.ingest)).toEqual({ [B]: "backend", [WEB]: "web" });
    },
  );

  it("refuses the ambiguous value before asking in a terminal", async () => {
    const fake = await instance("variable", { [A]: "app", [WEB]: "web" });
    expect((await cf(fake, ["keys", "add", "backend", "--key", B, "--name", NAME])).code).toBe(0);
    fake.settingsPatches.length = 0;
    const res = await cf(fake, ["keys", "remove", B, "--name", NAME], {
      interactive: true,
      stderrIsTty: true,
      answers: ["y"],
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("matches 2 write keys");
    expect(res.prompts).toEqual([]);
    expect(fake.settingsPatches).toEqual([]);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ [A]: "app", [WEB]: "web", [B]: "backend" });
  });

  it("compares the exact value: a padded key removes only the padded entry", async () => {
    const fake = await instance("variable", { base_key_1234: "app", " base_key_1234 ": "backend" });
    const res = await cf(fake, ["keys", "remove", " base_key_1234 ", "--name", NAME, "--yes"]);
    expect(res.code, res.stderr).toBe(0);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ base_key_1234: "app" });
  });

  it("an unpadded value does not match a padded key", async () => {
    const fake = await instance("variable", { " base_key_1234 ": "backend", [WEB]: "web" });
    const text = fake.writeKeysText(N.worker.ingest);
    const res = await cf(fake, ["keys", "remove", "base_key_1234", "--name", NAME, "--yes"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("no write key on");
    expect(fake.settingsPatches).toEqual([]);
    expect(fake.writeKeysText(N.worker.ingest)).toBe(text);
  });

  it("a padded key_id matches nothing: map unchanged, 0 PATCHes", async () => {
    const fake = await instance("variable", { [MOBILE]: "app", [WEB]: "web" });
    const text = fake.writeKeysText(N.worker.ingest);
    const res = await cf(fake, ["keys", "remove", ` ${writeKeyId(WEB)} `, "--name", NAME, "--yes"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("no write key on");
    expect(fake.settingsPatches).toEqual([]);
    expect(fake.writeKeysText(N.worker.ingest)).toBe(text);
  });
});
