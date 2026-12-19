// `hapsu quota show|set` (issue #332): the ingest Worker's QUOTA_DAILY_BYTES and
// QUOTA_HOURLY_BYTES, changed with one guarded settings PATCH (the #320 guard) that keeps the
// write keys, every other variable, every secret and the marker, and redeploys nothing.
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { instanceNames } from "../src/cf/naming.ts";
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
const NAME = "hapsu-q332abc1";
const N = instanceNames(NAME);
const KEY = "hk_mobile_fedcba9876543210fedcba9876543210";

function cf(fake: FakeCloudflare, argv: string[], options: FakeIoOptions = {}) {
  const deps: CfDeps = {
    wrangler: () => fake.wrangler(),
    dockerAvailable: async () => true,
    randomBytes: (n) => Uint8Array.from({ length: n }, (_, i) => (i * 37 + 11) % 256),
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

const OTHER_BINDINGS = [
  { type: "pipelines", name: "EVENTS_PIPELINE" },
  { type: "ratelimit", name: "INGEST_LIMITER" },
  { type: "durable_object_namespace", name: "WRITE_KEY_QUOTA" },
];

/** A complete instance with one write key, a webhook secret and the default budgets. */
async function instance() {
  const fake = new FakeCloudflare();
  expect((await cf(fake, ["init", "--name", NAME])).code).toBe(0);
  const w = fake.workers.get(N.worker.ingest);
  if (!w) throw new Error("no ingest Worker");
  const vars = w.config.vars as Record<string, string>;
  vars.INGEST_WRITE_KEYS = JSON.stringify({ [KEY]: "app" });
  vars.QUOTA_DAILY_BYTES = "100000000000";
  vars.QUOTA_HOURLY_BYTES = "12000000000";
  w.secrets.INGEST_WEBHOOK_REVENUECAT = "[]";
  // Bindings the fake's deploy does not model: each must be inherited by the PATCH.
  w.others = [...OTHER_BINDINGS];
  fake.settingsPatches.length = 0;
  fake.calls.length = 0;
  return fake;
}

/** The live variables object of the ingest Worker, to change it in place. */
function liveVars(fake: FakeCloudflare): Record<string, string> {
  const w = fake.workers.get(N.worker.ingest);
  if (!w) throw new Error("no ingest Worker");
  return w.config.vars as Record<string, string>;
}

function ingest(fake: FakeCloudflare) {
  const w = fake.workers.get(N.worker.ingest);
  if (!w) throw new Error("no ingest Worker");
  return structuredClone({
    vars: w.config.vars as Record<string, string>,
    secrets: w.secrets,
    others: w.others,
  });
}

/** Everything of the ingest Worker except the two quota variables. */
function others(fake: FakeCloudflare) {
  const { vars, secrets, others } = ingest(fake);
  const { QUOTA_DAILY_BYTES: _d, QUOTA_HOURLY_BYTES: _h, ...rest } = vars;
  return { vars: rest, secrets, others };
}

const isPatch = (input: string | URL | Request, init?: RequestInit) =>
  (init?.method ?? (input instanceof Request ? input.method : "GET")) === "PATCH";
const isSettingsGet = (input: string | URL | Request, init?: RequestInit) =>
  String(input instanceof Request ? input.url : input).endsWith(`${N.worker.ingest}/settings`) &&
  (init?.method ?? "GET") === "GET";

describe("hapsu quota set", () => {
  it("changes the daily budget in one PATCH and keeps the write keys, every other binding and secret", async () => {
    const fake = await instance();
    const before = others(fake);
    const res = await cf(fake, ["quota", "set", "--daily", "50GB", "--name", NAME]);
    expect(res.code, res.stderr).toBe(0);
    expect(ingest(fake).vars.QUOTA_DAILY_BYTES).toBe("50000000000");
    expect(ingest(fake).vars.QUOTA_HOURLY_BYTES).toBe("12000000000");
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ [KEY]: "app" });
    expect(others(fake)).toEqual(before);
    expect(fake.settingsPatches).toHaveLength(1);
    // Nothing is redeployed: no Wrangler call.
    expect(fake.calls).toEqual([]);
    expect(res.stdout).toContain(`Ingest cap of ${N.worker.ingest} (per write key, decompressed):`);
    expect(res.stdout).toContain("  daily   100 GB -> 50 GB");
    expect(res.stdout).toContain("  hourly  12 GB (unchanged)");
    expect(res.stdout).toContain("New isolates use it within seconds");
    expect(res.stdout).toContain(`dashboard > Durable Objects > ${N.worker.ingest}_WriteKeyQuota`);
  });

  it("sends the Durable Object exports and only the changed variables as plain_text", async () => {
    const fake = await instance();
    await cf(fake, ["quota", "set", "--hourly", "13GB", "--name", NAME]);
    const payload = fake.settingsPatches[0]?.payload as {
      bindings: { type: string; name: string; text?: string }[];
      exports: Record<string, unknown>;
    };
    expect(Object.keys(payload.exports).sort()).toEqual(["QuarantineCounters", "WriteKeyQuota"]);
    expect(payload.bindings.filter((b) => b.type !== "inherit")).toEqual([
      { type: "plain_text", name: "QUOTA_HOURLY_BYTES", text: "13000000000" },
    ]);
    expect(payload.bindings.map((b) => b.name)).toContain("INGEST_WRITE_KEYS");
    const inherited = payload.bindings.filter((b) => b.type === "inherit").map((b) => b.name);
    for (const name of ["HAPSU_INSTANCE", "INGEST_WRITE_KEYS", "INGEST_WEBHOOK_REVENUECAT"])
      expect(inherited).toContain(name);
    for (const b of OTHER_BINDINGS) expect(inherited).toContain(b.name);
  });

  it("--json reports before, after and dry_run; both flags in one PATCH", async () => {
    const fake = await instance();
    const res = await cf(fake, [
      "quota",
      "set",
      "--daily",
      "10GB",
      "--hourly",
      "2GB",
      "--name",
      NAME,
      "--json",
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({
      ok: true,
      instance: NAME,
      before: { daily_bytes: 100_000_000_000, hourly_bytes: 12_000_000_000 },
      after: { daily_bytes: 10_000_000_000, hourly_bytes: 2_000_000_000 },
      dry_run: false,
    });
    expect(fake.settingsPatches).toHaveLength(1);
    expect(ingest(fake).vars.QUOTA_DAILY_BYTES).toBe("10000000000");
    expect(ingest(fake).vars.QUOTA_HOURLY_BYTES).toBe("2000000000");
  });

  it("--dry-run writes nothing, also without --name when only one instance exists", async () => {
    const fake = await instance();
    const before = ingest(fake);
    const res = await cf(fake, ["quota", "set", "--daily", "1GB", "--dry-run", "--json"]);
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({
      after: { daily_bytes: 1_000_000_000, hourly_bytes: 12_000_000_000 },
      dry_run: true,
    });
    expect(fake.settingsPatches).toEqual([]);
    expect(ingest(fake)).toEqual(before);
    const text = await cf(fake, ["quota", "set", "--daily", "1GB", "--dry-run"]);
    expect(text.stdout).toContain("Dry run (not written).");
    expect(text.stdout).toContain("  daily   100 GB -> 1 GB");
  });

  it("lowering needs no confirmation, also without a terminal", async () => {
    const fake = await instance();
    const res = await cf(fake, ["quota", "set", "--daily", "1KB", "--name", NAME]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.prompts).toEqual([]);
    expect(ingest(fake).vars.QUOTA_DAILY_BYTES).toBe("1000");
  });

  it("writes nothing when the values are already set", async () => {
    const fake = await instance();
    const res = await cf(fake, ["quota", "set", "--daily", "100GB", "--name", NAME]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("Nothing to change");
    expect(fake.settingsPatches).toEqual([]);
  });

  it("adds a variable the Worker does not have yet", async () => {
    const fake = await instance();
    delete liveVars(fake).QUOTA_HOURLY_BYTES;
    const res = await cf(fake, ["quota", "set", "--hourly", "5GB", "--name", NAME, "--json"]);
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).before.hourly_bytes).toBeNull();
    expect(ingest(fake).vars.QUOTA_HOURLY_BYTES).toBe("5000000000");
  });

  it.each([
    ["50MB", 50_000_000],
    ["1.5GB", 1_500_000_000],
    ["2tb", 2_000_000_000_000],
    ["1000", 1_000],
    ["1KB", 1_000],
  ])("size %s is %i bytes (init's parser)", async (size, bytes) => {
    const fake = await instance();
    const res = await cf(fake, ["quota", "set", "--daily", size, "--dry-run", "--json"]);
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).after.daily_bytes).toBe(bytes);
  });

  it.each(["999", "0", "abc", "-5GB", "5 PB", ""])(
    "size %j is refused before any call",
    async (size) => {
      const fake = new FakeCloudflare();
      const res = await cf(fake, ["quota", "set", `--hourly=${size}`, "--name", NAME]);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("--hourly: a size of at least 1KB");
      expect(fake.api).toEqual([]);
    },
  );
});

describe("hapsu quota set: the shared #320 guard", () => {
  it("refuses a Worker whose HAPSU_INSTANCE marker belongs to another instance", async () => {
    const fake = await instance();
    liveVars(fake).HAPSU_INSTANCE = "hapsu-other";
    const res = await cf(fake, ["quota", "set", "--daily", "1GB", "--name", NAME]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Refusing to change the quotas");
    expect(fake.settingsPatches).toEqual([]);
  });

  it("refuses when the Worker's Durable Object classes differ from this CLI's config", async () => {
    const fake = await instance();
    fake.namespaces.splice(
      fake.namespaces.findIndex((n) => n.class === "QuarantineCounters"),
      1,
    );
    const res = await cf(fake, ["quota", "set", "--daily", "1GB", "--name", NAME]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("hapsu upgrade");
    expect(fake.settingsPatches).toEqual([]);
  });

  it("refuses when the quotas changed between the first read and the write", async () => {
    const fake = await instance();
    let gets = 0;
    const res = await cf(fake, ["quota", "set", "--daily", "1GB", "--name", NAME], {
      fetch: async (input, init) => {
        if (isSettingsGet(input, init) && ++gets === 2)
          liveVars(fake).QUOTA_DAILY_BYTES = "7000000000";
        return fake.fetch(input, init);
      },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("changed while this command ran");
    expect(fake.settingsPatches).toEqual([]);
  });

  it("refuses a settings answer without the marker: no PATCH", async () => {
    const fake = await instance();
    let gets = 0;
    const res = await cf(fake, ["quota", "set", "--daily", "1GB", "--name", NAME], {
      fetch: async (input, init) =>
        isSettingsGet(input, init) && ++gets === 2
          ? Response.json({ success: true, errors: [], messages: [], result: { bindings: [] } })
          : fake.fetch(input, init),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("nothing was written");
    expect(fake.settingsPatches).toEqual([]);
  });

  it("a failed PATCH is not resent; the values are unchanged: fails and points to hapsu quota show", async () => {
    const fake = await instance();
    let patches = 0;
    const res = await cf(fake, ["quota", "set", "--daily", "1GB", "--name", NAME], {
      fetch: async (input, init) => {
        if (!isPatch(input, init)) return fake.fetch(input, init);
        patches++;
        return Response.json(
          { success: false, errors: [{ code: 10013, message: "x" }] },
          { status: 503 },
        );
      },
    });
    expect(res.code).toBe(1);
    expect(patches).toBe(1);
    expect(res.stderr).toContain("do not hold the new values with the write keys kept");
    expect(res.stderr).toContain(`hapsu quota show --name ${NAME}`);
    expect(ingest(fake).vars.QUOTA_DAILY_BYTES).toBe("100000000000");
  });

  it("a PATCH that answered success but did not land fails the read-back", async () => {
    const fake = await instance();
    const res = await cf(fake, ["quota", "set", "--daily", "1GB", "--name", NAME], {
      fetch: async (input, init) =>
        isPatch(input, init)
          ? Response.json({ success: true, errors: [], messages: [], result: {} })
          : fake.fetch(input, init),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("do not hold the values that were just written");
  });

  /** Serves settings GETs of the ingest Worker without the write-key map from GET `from` on. */
  const withoutMap = (fake: FakeCloudflare, from: number, until = Number.POSITIVE_INFINITY) => {
    let gets = 0;
    return async (input: string | URL | Request, init?: RequestInit) => {
      const res = await fake.fetch(input, init);
      if (!isSettingsGet(input, init)) return res;
      gets++;
      if (gets < from || gets > until) return res;
      const body = (await res.json()) as { result: { bindings: { name: string }[] } };
      body.result.bindings = body.result.bindings.filter((b) => b.name !== "INGEST_WRITE_KEYS");
      return Response.json(body);
    };
  };

  it("refuses when both reads before the write lack the write-key map: no PATCH, keys kept", async () => {
    const fake = await instance();
    const res = await cf(fake, ["quota", "set", "--daily", "1GB", "--name", NAME], {
      fetch: withoutMap(fake, 1, 2),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("no readable INGEST_WRITE_KEYS; nothing was written");
    expect(fake.settingsPatches).toEqual([]);
    expect(fake.writeKeys(N.worker.ingest)).toEqual({ [KEY]: "app" });
    expect(res.stdout + res.stderr).not.toContain(KEY);
  });

  it("refuses when only the fresh read before the write lacks the map: no PATCH", async () => {
    const fake = await instance();
    const res = await cf(fake, ["quota", "set", "--daily", "1GB", "--name", NAME], {
      fetch: withoutMap(fake, 2, 2),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("nothing was written");
    expect(fake.settingsPatches).toEqual([]);
  });

  it("fails when the read-back after the write lacks the map (partial read-back)", async () => {
    const fake = await instance();
    const res = await cf(fake, ["quota", "set", "--daily", "1GB", "--name", NAME], {
      fetch: withoutMap(fake, 3),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("do not hold the values that were just written");
    expect(res.stderr).toContain(`hapsu keys list --name ${NAME}`);
    expect(res.stdout + res.stderr).not.toContain(KEY);
  });

  it.each([
    ["the map", (v: Record<string, string>) => delete v.INGEST_WRITE_KEYS],
    ["the marker", (v: Record<string, string>) => delete v.HAPSU_INSTANCE],
  ])(
    "an ambiguous 503 whose PATCH lost %s fails, even though the quota landed",
    async (_, lose) => {
      const fake = await instance();
      const res = await cf(fake, ["quota", "set", "--daily", "1GB", "--name", NAME], {
        fetch: async (input, init) => {
          if (!isPatch(input, init)) return fake.fetch(input, init);
          await fake.fetch(input, init);
          lose(liveVars(fake));
          return Response.json(
            { success: false, errors: [{ code: 10013, message: "x" }] },
            { status: 503 },
          );
        },
      });
      expect(res.code).toBe(1);
      expect(liveVars(fake).QUOTA_DAILY_BYTES).toBe("1000000000");
      expect(res.stderr).toContain("do not hold the new values with the write keys kept");
    },
  );

  it("a successful PATCH that lost the map fails the read-back", async () => {
    const fake = await instance();
    const res = await cf(fake, ["quota", "set", "--daily", "1GB", "--name", NAME], {
      fetch: async (input, init) => {
        const r = await fake.fetch(input, init);
        if (isPatch(input, init)) delete liveVars(fake).INGEST_WRITE_KEYS;
        return r;
      },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("do not hold the values that were just written");
  });

  it("works with a legacy write-key secret, which it keeps", async () => {
    const fake = await instance();
    const w = fake.workers.get(N.worker.ingest);
    if (!w) throw new Error("no ingest Worker");
    w.secrets.INGEST_WRITE_KEYS = liveVars(fake).INGEST_WRITE_KEYS as string;
    delete liveVars(fake).INGEST_WRITE_KEYS;
    const res = await cf(fake, ["quota", "set", "--daily", "1GB", "--name", NAME]);
    expect(res.code, res.stderr).toBe(0);
    expect(w.secrets.INGEST_WRITE_KEYS).toBe(JSON.stringify({ [KEY]: "app" }));
  });

  it.each([
    [
      "a secret",
      (fake: FakeCloudflare) => {
        const w = fake.workers.get(N.worker.ingest);
        if (!w) throw new Error("no ingest Worker");
        delete liveVars(fake).QUOTA_DAILY_BYTES;
        w.secrets.QUOTA_DAILY_BYTES = "9000000000";
      },
    ],
    [
      "a JSON binding",
      (fake: FakeCloudflare) => {
        const w = fake.workers.get(N.worker.ingest);
        if (!w) throw new Error("no ingest Worker");
        delete liveVars(fake).QUOTA_DAILY_BYTES;
        w.others = [...(w.others ?? []), { type: "json", name: "QUOTA_DAILY_BYTES" }];
      },
    ],
  ])("refuses a quota target bound as %s, before any PATCH", async (_, bind) => {
    const fake = await instance();
    bind(fake);
    const before = structuredClone(fake.workers.get(N.worker.ingest));
    const res = await cf(fake, ["quota", "set", "--daily", "1GB", "--name", NAME]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("not a plain-text variable; nothing was written");
    expect(fake.settingsPatches).toEqual([]);
    expect(fake.workers.get(N.worker.ingest)).toEqual(before);
  });
});

describe("hapsu quota show", () => {
  it("prints both budgets and the per-key dashboard pointer, read-only, without --name", async () => {
    const fake = await instance();
    const res = await cf(fake, ["quota", "show"]);
    expect(res.code, res.stderr).toBe(0);
    // The worst-case dollar figure lives here, not on the wizard screens.
    expect(res.stdout).toContain("  daily   100 GB (at most ~$10.00/day per key)\n");
    expect(res.stdout).toContain("  hourly  12 GB\n");
    expect(res.stdout).toContain(
      `dashboard > Durable Objects > ${N.worker.ingest}_WriteKeyQuota > Data Studio`,
    );
    expect(res.stdout).toContain("tables budget, usage");
    expect(fake.settingsPatches).toEqual([]);
    expect(res.stdout).not.toContain(KEY);
  });

  it("--json prints the two values", async () => {
    const fake = await instance();
    const res = await cf(fake, ["quota", "show", "--name", NAME, "--json"]);
    expect(JSON.parse(res.stdout)).toEqual({
      ok: true,
      instance: NAME,
      daily_bytes: 100_000_000_000,
      hourly_bytes: 12_000_000_000,
    });
  });

  it("hapsu status does not show the quotas", async () => {
    const fake = await instance();
    const res = await cf(fake, ["status", "--name", NAME]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).not.toContain("QUOTA_DAILY_BYTES");
    expect(res.stdout).not.toContain("Ingest cap of");
  });
});

describe("hapsu quota: usage", () => {
  it.each([
    [["quota"], "hapsu quota show"],
    [["quota", "bump", "--name", NAME], 'unknown hapsu quota action "bump"'],
    [["quota", "set", "--name", NAME], "needs --daily <size> or --hourly <size>"],
    [["quota", "set", "--daily", "1GB"], "hapsu quota set requires an explicit --name"],
    [["quota", "show", "--daily", "1GB"], "--daily does not apply to hapsu quota show"],
    [
      ["quota", "set", "--quota-daily", "1GB", "--name", NAME],
      "--quota-daily does not apply to hapsu quota; use --daily <size>",
    ],
    [
      ["quota", "set", "--quota-hourly", "1GB", "--name", NAME],
      "--quota-hourly does not apply to hapsu quota; use --hourly <size>",
    ],
    [["init", "--name", NAME, "--daily", "1GB"], "--daily does not apply to hapsu init"],
    [["quota", "show", "--dry-run"], "--dry-run does not apply to hapsu quota show"],
    [["quota", "show", "extra"], 'unexpected argument "extra"'],
    [["quota", "set", "--yes", "--daily", "1GB"], "--yes does not apply to hapsu quota"],
  ])("%j exits 2", async (argv, message) => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, argv as string[]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(message);
    expect(fake.api).toEqual([]);
  });
});

describe("hapsu init on an existing instance", () => {
  it("a complete instance also gets the note, and nothing changes", async () => {
    const fake = await instance();
    const before = ingest(fake);
    const res = await cf(fake, ["init", "--name", NAME, "--quota-daily", "1GB"]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr).toContain(
      `change them with hapsu quota set --daily <size> --hourly <size> --name ${NAME}.`,
    );
    expect(ingest(fake)).toEqual(before);
  });

  it("the quota-flags note points to hapsu quota set", async () => {
    const fake = await instance();
    // An incomplete instance (the jobs container is gone): init resumes it and keeps the
    // existing ingest Worker's variables.
    fake.containerApps.length = 0;
    const res = await cf(fake, ["init", "--name", NAME, "--quota-daily", "1GB"]);
    expect(res.stderr).toContain(
      `--quota-daily / --quota-hourly do not apply: ${N.worker.ingest} already exists and keeps its variables; change them with hapsu quota set --daily <size> --hourly <size> --name ${NAME}.`,
    );
  });
});
