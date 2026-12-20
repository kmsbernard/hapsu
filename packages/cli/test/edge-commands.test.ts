/**
 * `hapsu domains add` and `hapsu cf-access enable`: init's optional Custom Domain and Cloudflare
 * Access steps on a finished instance. Fake Cloudflare API only; no live service.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/cf/config-store.ts";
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
const NAME = "hapsu-edge12345";
const N = instanceNames(NAME);
const ZONE = { id: "zone-1", name: "example.com", status: "active" };

/** The deploy token only: these commands never need a data or SQL token. */
const DEPLOY_ONLY = { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT };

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
    ...options,
    env: { ...DEPLOY_ONLY, ...options.env },
    fetch: options.fetch ?? fake.fetch,
    cf: deps(fake, options.deps),
  });
}

/** A finished instance, made by init with both tokens. */
async function finished(setup?: (fake: FakeCloudflare) => void): Promise<FakeCloudflare> {
  const fake = new FakeCloudflare();
  fake.zones = [ZONE];
  setup?.(fake);
  const res = await cf(fake, ["init", "--name", NAME, "--yes"], {
    env: { HAPSU_DATA_TOKEN: DATA_TOKEN, HAPSU_SQL_TOKEN: SQL_TOKEN },
  });
  expect(res.code).toBe(0);
  return fake;
}

const writes = (fake: FakeCloudflare) => fake.api.filter((c) => c.method !== "GET");

const domainsAdd = (...args: string[]) => ["domains", "add", "--name", NAME, ...args];
const accessEnable = (...args: string[]) => ["cf-access", "enable", "--name", NAME, ...args];

/** A finished instance with an MCP Custom Domain and Zero Trust on. */
async function withMcpDomain(setup?: (fake: FakeCloudflare) => void): Promise<FakeCloudflare> {
  const fake = await finished((f) => {
    f.zeroTrustEnabled = true;
    setup?.(f);
  });
  const added = await cf(fake, domainsAdd("--mcp", "mcp.example.com", "--yes"));
  expect(added.code).toBe(0);
  return fake;
}

describe("hapsu domains add / cf-access enable: usage", () => {
  it.each([
    [["domains", "add", "--ingest-domain", "events.example.com"], "use --ingest <host>"],
    [["domains", "add", "--mcp-domain", "mcp.example.com"], "use --mcp <host>"],
    [["cf-access", "enable", "--access-allow", "@example.com"], "use --allow <rules>"],
  ])("init's old flag name is a usage error naming the new one: %j", async (argv, hint) => {
    const res = await run(argv, { env: DEPLOY_ONLY });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("does not apply to hapsu");
    expect(res.stderr).toContain(hint);
  });

  it.each([["domains"], ["cf-access"]])(
    "the help of %s says a refusal exits 1 and a usage or configuration error exits 2",
    async (command) => {
      const res = await run([command, "--help"], { env: DEPLOY_ONLY });
      expect(res.code).toBe(0);
      expect(res.stdout).toContain(
        "Exit status: 0 done (status: complete), 1 failed, incomplete or refused (a blocked operation),\n2 usage or configuration error (a protected instance is refused with 2).",
      );
    },
  );

  it.each([
    [["domains", "remove"], 'unknown hapsu domains action "remove" (add)'],
    [["cf-access", "disable"], 'unknown hapsu cf-access action "disable" (enable)'],
    [["cf-access", "enable", "--access"], "--access does not apply to hapsu cf-access enable\n"],
    [
      ["domains", "add", "--allow", "x@example.com"],
      "--allow does not apply to hapsu domains add\n",
    ],
    [domainsAdd("--yes"), "needs --ingest <host> or --mcp <host> without a terminal"],
    [
      domainsAdd("--ingest", "events.example.com", "--dry-run"),
      "--dry-run does not apply to hapsu domains add\n",
    ],
    [accessEnable("--dry-run"), "--dry-run does not apply to hapsu cf-access enable\n"],
    [domainsAdd("--ingest", "events.example.com", "--json"), "needs --yes without a terminal"],
    [accessEnable("--json"), "needs --yes without a terminal"],
    [["domains", "add", "--ingest", "events.example.com", "--yes"], "requires an explicit --name"],
    [["cf-access", "enable", "--yes"], "requires an explicit --name"],
    [domainsAdd("--ingest", "https://x", "--yes"), "--ingest:"],
    [domainsAdd("--ingest", "a.example.com", "--mcp", "a.example.com", "--yes"), "differ"],
  ])("refuses %j before any call", async (argv, text) => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, argv);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(text);
    expect(fake.api).toEqual([]);
  });

  it("refuses a protected instance (exit 2), with --name and when picked in a terminal", async () => {
    const fake = await finished();
    const env = { HAPSU_PROTECTED_INSTANCES: NAME };
    for (const argv of [
      domainsAdd("--ingest", "events.example.com", "--yes"),
      accessEnable("--yes"),
    ]) {
      const res = await cf(fake, argv, { env });
      expect(res.code).toBe(2);
      expect(res.stderr).toMatch(
        /refusing to (attach Custom Domains to|enable Cloudflare Access on)/,
      );
      expect(res.stderr).toContain("HAPSU_PROTECTED_INSTANCES");
    }
    const picked = await cf(fake, ["domains", "add"], { env, interactive: true, answers: [""] });
    expect(picked.code).not.toBe(0);
    expect(picked.stderr).toContain("HAPSU_PROTECTED_INSTANCES");
    expect(writes(fake).filter((c) => !c.path.startsWith("/client"))).toHaveLength(0);
  });
});

describe("hapsu domains add", () => {
  it("attaches both hosts, turns workers.dev off, and needs no data token (--json shape)", async () => {
    const fake = await finished();
    const wranglerBefore = fake.calls.length;
    const configDir = mkdtempSync(join(tmpdir(), "hapsu-edge-"));
    const res = await cf(
      fake,
      domainsAdd("--ingest", "events.example.com", "--mcp", "mcp.example.com", "--yes", "--json"),
      { deps: { configDir } },
    );
    expect(res.code).toBe(0);
    const body = JSON.parse(res.stdout) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["ok", "instance", "custom_domains", "urls"]);
    expect(body).toMatchObject({
      ok: true,
      instance: NAME,
      custom_domains: [
        { app: "ingest", hostname: "events.example.com", workers_dev_disabled: true },
        { app: "mcp", hostname: "mcp.example.com", workers_dev_disabled: true },
      ],
      urls: { ingest: "https://events.example.com", mcp: "https://mcp.example.com/mcp" },
    });
    expect(fake.workers.get(N.worker.ingest)?.workersDev).toBe(false);
    expect(fake.workers.get(N.worker.mcp)?.workersDev).toBe(false);
    // Recorded as the local default instance, as init does.
    const saved = loadConfig({}, { overrideDir: configDir }).config.accounts[CF_ACCOUNT];
    expect(saved?.defaultInstance).toBe(NAME);
    // No Worker was redeployed and no secret was written.
    expect(fake.calls).toHaveLength(wranglerBefore);
  });

  it("--keep-workers-dev keeps workers.dev on; the text output names the URLs", async () => {
    const fake = await finished();
    const res = await cf(
      fake,
      domainsAdd("--ingest", "events.example.com", "--keep-workers-dev", "--yes"),
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(
      `Custom Domains for ${NAME}:\n  ingest   https://events.example.com\n`,
    );
    expect(res.stdout).toContain("Ingest URL  https://events.example.com");
    expect(res.stdout).toContain(`hapsu snippets --name ${NAME}`);
    expect(fake.workers.get(N.worker.ingest)?.workersDev).toBe(true);
    expect(fake.workers.get(N.worker.mcp)?.workersDev).toBe(true);
  });

  it("with flags in a terminal, the confirmation lists the hosts and workers.dev off; No changes nothing, Yes applies", async () => {
    const fake = await finished();
    const before = writes(fake).length;
    const no = await cf(
      fake,
      domainsAdd("--ingest", "events.example.com", "--mcp", "mcp.example.com"),
      {
        interactive: true,
        answers: ["n"],
      },
    );
    expect(no.code).toBe(0);
    expect(no.prompts).toHaveLength(1);
    expect(no.prompts[0]).toContain("Apply this change?");
    // The confirmation lists exactly what changes: each host to attach and workers.dev off.
    expect(no.stderr).toContain(`ingest   https://events.example.com on ${N.worker.ingest}`);
    expect(no.stderr).toContain(`mcp      https://mcp.example.com on ${N.worker.mcp}`);
    expect(no.stderr).toContain(
      "workers.dev is turned off on each Worker whose Custom Domain answers",
    );
    expect(no.transcript.indexOf("workers.dev is turned off")).toBeLessThan(
      no.transcript.indexOf("? Apply this change?"),
    );
    expect(writes(fake)).toHaveLength(before);
    const yes = await cf(fake, domainsAdd("--ingest", "events.example.com"), {
      interactive: true,
      answers: ["y"],
    });
    expect(yes.code).toBe(0);
    expect(fake.domains.map((d) => d.hostname)).toEqual(["events.example.com"]);
  });

  it("partial failure keeps the verified host and retries only the other (exit 1)", async () => {
    const fake = await finished();
    fake.conflictingHostnames.add("mcp.example.com");
    const args = domainsAdd("--ingest", "events.example.com", "--mcp", "mcp.example.com", "--yes");
    const text = await cf(fake, args);
    expect(text.code).toBe(1);
    expect(text.stdout).toContain("ingest   https://events.example.com (workers.dev disabled)");
    expect(text.stderr).toContain(
      `Retry with: hapsu domains add --name ${NAME} --mcp mcp.example.com\n`,
    );
    expect(fake.domains.map((d) => d.hostname)).toEqual(["events.example.com"]);
    // The instance stays live: nothing was torn down.
    expect(fake.workers.has(N.worker.mcp)).toBe(true);

    const json = await cf(fake, [...args, "--json"]);
    expect(json.code).toBe(1);
    const body = JSON.parse(json.stdout) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual([
      "ok",
      "instance",
      "error",
      "retry_command",
      "custom_domains",
    ]);
    expect(body.ok).toBe(false);
    expect(body.retry_command).toBe(`hapsu domains add --name ${NAME} --mcp mcp.example.com`);
  });

  it.each([
    ["a host outside the account's zones", "events.other.org", "no active Cloudflare zone"],
    [
      "a host attached to another Worker",
      "taken.example.com",
      'already attached to Worker "someone-else"',
    ],
  ])("refuses %s before any write", async (_what, host, text) => {
    const fake = await finished();
    fake.domains.push({
      id: "dom-x",
      zone_id: "zone-1",
      zone_name: "example.com",
      hostname: "taken.example.com",
      service: "someone-else",
      environment: "production",
    });
    const before = writes(fake).length;
    const res = await cf(fake, domainsAdd("--ingest", host, "--yes"));
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(text);
    expect(writes(fake)).toHaveLength(before);
  });

  it("refuses an instance that is not complete, pointing to hapsu init (resume)", async () => {
    const fake = await finished();
    fake.pipelines.clear();
    const res = await cf(fake, domainsAdd("--ingest", "events.example.com", "--yes"));
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`finish it first with hapsu init --name ${NAME}`);
    expect(fake.domains).toEqual([]);
  });

  it("refuses a Worker whose HAPSU_INSTANCE marker is missing or another instance's", async () => {
    for (const marker of [undefined, "hapsu-other"]) {
      const fake = await finished();
      const vars = fake.workers.get(N.worker.mcp)?.config.vars as Record<string, string>;
      if (marker === undefined) delete vars.HAPSU_INSTANCE;
      else vars.HAPSU_INSTANCE = marker;
      for (const argv of [
        domainsAdd("--ingest", "events.example.com", "--yes"),
        accessEnable("--yes"),
      ]) {
        const res = await cf(fake, argv);
        expect(res.code).toBe(1);
        expect(res.stderr).toContain(`refusing to change ${N.worker.mcp}`);
        expect(res.stderr).toContain("Cloudflare dashboard");
      }
      expect(fake.domains).toEqual([]);
      expect(fake.accessApps).toEqual([]);
    }
  });
});

describe("hapsu cf-access enable", () => {
  it("refuses without an MCP Custom Domain, pointing to hapsu domains add --mcp", async () => {
    const fake = await finished((f) => {
      f.zeroTrustEnabled = true;
    });
    const res = await cf(fake, accessEnable("--yes"));
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`run hapsu domains add --name ${NAME} --mcp <host> first`);
    expect(fake.accessApps).toEqual([]);
  });

  it("creates the app with --allow, sets ACCESS_AUD, needs no data token (--json shape)", async () => {
    const fake = await withMcpDomain();
    const wranglerBefore = fake.calls.length;
    const res = await cf(fake, accessEnable("--allow", "@example.com", "--yes", "--json"));
    expect(res.code).toBe(0);
    const body = JSON.parse(res.stdout) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["ok", "instance", "access", "urls"]);
    expect(body).toMatchObject({
      ok: true,
      instance: NAME,
      access: {
        domain: "mcp.example.com",
        status: "created",
        aud_set: true,
        policies: ["Allow team", "Allow Service Tokens"],
      },
    });
    expect(fake.accessApps).toHaveLength(1);
    expect(fake.workers.get(N.worker.mcp)?.workersDev).toBe(false);
    expect(fake.calls).toHaveLength(wranglerBefore);
  });

  it("without --allow makes a Service-Token-only app; then --allow is refused, and a plain rerun keeps it", async () => {
    const fake = await withMcpDomain();
    const first = await cf(fake, accessEnable("--yes"));
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("Cloudflare Access:\n  Domain      https://mcp.example.com\n");
    expect(first.stdout).toContain("Policies    Allow Service Tokens\n");
    expect(fake.accessApps).toHaveLength(1);

    const before = writes(fake).length;
    const refused = await cf(fake, accessEnable("--allow", "@example.com", "--yes"));
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("Hapsu does not overwrite existing Access policies");
    expect(refused.stderr).toContain(
      `run \`hapsu cf-access enable --name ${NAME}\` without \`--allow\``,
    );
    expect(refused.stderr).not.toContain("hapsu init");
    expect(writes(fake)).toHaveLength(before);

    const rerun = await cf(fake, accessEnable("--yes", "--json"));
    expect(rerun.code).toBe(0);
    expect((JSON.parse(rerun.stdout) as { access: { status: string } }).access.status).toBe(
      "exists",
    );
    expect(fake.accessApps).toHaveLength(1);
  });

  it("with --allow in a terminal, the confirmation lists the app, its policies and ACCESS_AUD", async () => {
    const fake = await withMcpDomain();
    const before = writes(fake).length;
    const no = await cf(fake, accessEnable("--allow", "@example.com"), {
      interactive: true,
      answers: ["n"],
    });
    expect(no.code).toBe(0);
    expect(no.prompts).toHaveLength(1);
    expect(no.stderr).toContain(
      `Access app ${N.worker.mcp} on https://mcp.example.com is created with policies: Allow team (@example.com), Allow Service Tokens.`,
    );
    expect(no.stderr).toContain(
      `ACCESS_AUD is set on ${N.worker.mcp} and its workers.dev URL is turned off`,
    );
    expect(writes(fake)).toHaveLength(before);
    expect(fake.accessApps).toEqual([]);
  });

  it("refuses when Zero Trust is off, with the dashboard link", async () => {
    const fake = await withMcpDomain();
    fake.zeroTrustEnabled = false;
    const res = await cf(fake, accessEnable("--yes"));
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Cloudflare Zero Trust is not enabled on this account");
    expect(res.stderr).toContain("Enable Zero Trust at https://dash.cloudflare.com/");
    expect(fake.accessApps).toEqual([]);
  });

  it("refuses a token without Access Edit (403), naming the permission", async () => {
    const fake = await withMcpDomain();
    fake.deny.add("/access/apps");
    const res = await cf(fake, accessEnable("--yes"));
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(
      "permission denied reading Cloudflare Access applications (HTTP 403)",
    );
    expect(res.stderr).toContain("Access: Apps and Policies > Edit");
    expect(fake.accessApps).toEqual([]);
  });

  it("in a terminal without --allow asks init's Access question; Zero Trust still off exits 1", async () => {
    const fake = await withMcpDomain();
    fake.zeroTrustEnabled = false;
    const res = await cf(fake, ["cf-access", "enable", "--name", NAME], {
      interactive: true,
      answers: ["y", "", "", "", ""],
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Cloudflare Zero Trust is not enabled on this account");
    expect(res.stderr).toContain(`run \`hapsu cf-access enable --name ${NAME}\` later`);
    expect(fake.accessApps).toEqual([]);
  });
});

describe("review fixes (PR #393)", () => {
  const BOTH = ["--ingest", "events.example.com", "--mcp", "mcp.example.com"];

  it("domains add refuses host flags before any write when Zone Read is denied (403)", async () => {
    const fake = await finished();
    fake.deny.add("/zones");
    const before = writes(fake).length;
    const res = await cf(fake, domainsAdd(...BOTH, "--yes"));
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("the deploy token lacks Zone > Zone > Read");
    expect(writes(fake)).toHaveLength(before);
    expect(fake.domains).toEqual([]);
    expect(fake.workers.get(N.worker.ingest)?.workersDev).toBe(true);
  });

  it("domains add in a terminal without host flags refuses before any question when Zone Read is denied", async () => {
    const fake = await finished();
    fake.deny.add("/zones");
    const before = writes(fake).length;
    // Answers for manual entry, should any question be asked: they must not be used.
    const res = await cf(fake, ["domains", "add", "--name", NAME], {
      interactive: true,
      answers: ["manual", "events.example.com", "mcp.other.org", "y", "y"],
    });
    expect(res.code).toBe(1);
    expect(res.prompts).toEqual([]);
    expect(res.stderr).toContain("the deploy token lacks Zone > Zone > Read");
    expect(writes(fake)).toHaveLength(before);
    expect(fake.domains).toEqual([]);
    expect(fake.workers.get(N.worker.ingest)?.workersDev).toBe(true);
  });

  it("a /healthz failure after one host verified names only the remaining host everywhere", async () => {
    const fake = await finished();
    const fetch = (async (input, init) => {
      const u = new Request(input, init).url;
      if (u === "https://mcp.example.com/healthz") return new Response("busy", { status: 503 });
      return fake.fetch(input, init);
    }) as typeof globalThis.fetch;
    const args = domainsAdd(...BOTH, "--verify-timeout", "0", "--yes");
    const text = await cf(fake, args, { fetch });
    expect(text.code).toBe(1);
    expect(text.stderr).toContain(
      `Retry with: hapsu domains add --name ${NAME} --mcp mcp.example.com --verify-timeout 0\n`,
    );
    expect(text.stderr).not.toMatch(/(retry|Retry)[^\n]*events\.example\.com/);
    const json = await cf(fake, [...args, "--json"], { fetch });
    const body = JSON.parse(json.stdout) as { error: string; retry_command: string };
    expect(body.retry_command).toBe(
      `hapsu domains add --name ${NAME} --mcp mcp.example.com --verify-timeout 0`,
    );
    expect(body.error).not.toContain("events.example.com");
  });

  it("--json failures are one object: no MCP domain, a discovery 403, an Access creation 403", async () => {
    const noDomain = await finished((f) => {
      f.zeroTrustEnabled = true;
    });
    const a = await cf(noDomain, accessEnable("--yes", "--json"));
    expect(a.code).toBe(1);
    expect(Object.keys(JSON.parse(a.stdout))).toEqual(["ok", "instance", "error"]);

    const denied = await finished();
    denied.deny.add("/workers/domains");
    const b = await cf(denied, domainsAdd("--ingest", "events.example.com", "--yes", "--json"));
    expect(b.code).toBe(1);
    expect(JSON.parse(b.stdout)).toMatchObject({ ok: false, instance: NAME });
    expect(Object.keys(JSON.parse(b.stdout))).toEqual(["ok", "instance", "error"]);

    const create = await withMcpDomain();
    // Listing works; only the create answers 403 (a read-only Access token).
    const denyCreate = (async (input, init) => {
      const req = new Request(input, init);
      if (req.method === "POST" && new URL(req.url).pathname.endsWith("/access/apps"))
        return Response.json(
          { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
          { status: 403 },
        );
      return create.fetch(input, init);
    }) as typeof globalThis.fetch;
    const c = await cf(create, accessEnable("--allow", "@example.com", "--yes", "--json"), {
      fetch: denyCreate,
    });
    expect(c.code).toBe(1);
    const body = JSON.parse(c.stdout) as Record<string, unknown>;
    expect(Object.keys(body).slice(0, 4)).toEqual(["ok", "instance", "error", "retry_command"]);
    expect(body.retry_command).toBe(`hapsu cf-access enable --name ${NAME} --allow @example.com`);
    expect(create.accessApps).toEqual([]);
  });

  it("another Access app on the host exits 1 in a terminal and with --yes; declining is 0", async () => {
    const fake = await withMcpDomain();
    fake.accessApps.push({
      id: "app-x",
      name: "someone-else",
      domain: "mcp.example.com",
      aud: "aud-x",
      type: "self_hosted",
      policies: [],
    });
    const tty = await cf(fake, ["cf-access", "enable", "--name", NAME], { interactive: true });
    expect(tty.code).toBe(1);
    expect(tty.stderr).toContain('"someone-else"');
    expect((await cf(fake, accessEnable("--yes"))).code).toBe(1);

    const free = await withMcpDomain();
    const declined = await cf(free, ["cf-access", "enable", "--name", NAME], {
      interactive: true,
      answers: ["n"],
    });
    expect(declined.code).toBe(0);
    expect(free.accessApps).toEqual([]);
  });

  it("the --keep-workers-dev confirmation says the setting is left unchanged", async () => {
    const fake = await finished();
    const res = await cf(fake, domainsAdd("--ingest", "events.example.com", "--keep-workers-dev"), {
      interactive: true,
      answers: ["n"],
    });
    expect(res.stderr).toContain("The workers.dev setting of each Worker is left unchanged");
    expect(res.stderr).not.toContain("stays on");
  });

  it("validation names the new flags", async () => {
    const fake = new FakeCloudflare();
    const bad = await cf(fake, accessEnable("--allow", "*@x.com", "--yes"));
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("--allow");
    expect(bad.stderr).not.toContain("--access-allow");
    const same = await cf(
      fake,
      domainsAdd("--ingest", "a.example.com", "--mcp", "a.example.com", "--yes"),
    );
    expect(same.stderr).toContain("--ingest and --mcp must be different hostnames");
  });
});

describe("hapsu init: retry hints and the finished-instance rerun", () => {
  it("a failed domain step on first setup names hapsu domains add, then cf-access enable for --access-allow", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [ZONE];
    fake.zeroTrustEnabled = true;
    fake.conflictingHostnames.add("mcp.example.com");
    const res = await cf(
      fake,
      [
        "init",
        "--name",
        NAME,
        "--mcp-domain",
        "mcp.example.com",
        "--access-allow",
        "@example.com",
        "--yes",
      ],
      { env: { HAPSU_DATA_TOKEN: DATA_TOKEN, HAPSU_SQL_TOKEN: SQL_TOKEN } },
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(
      `Retry with: hapsu domains add --name ${NAME} --mcp mcp.example.com && hapsu cf-access enable --name ${NAME} --allow @example.com\n`,
    );
  });

  it("init --json names the retry when MCP /healthz answers 503: first setup and a finished rerun", async () => {
    const env = { HAPSU_DATA_TOKEN: DATA_TOKEN, HAPSU_SQL_TOKEN: SQL_TOKEN };
    const domainFlags = [
      "--ingest-domain",
      "events.example.com",
      "--mcp-domain",
      "mcp.example.com",
      "--access-allow",
      "@example.com",
      "--verify-timeout",
      "0",
      "--yes",
      "--json",
    ];
    const expected = `hapsu domains add --name ${NAME} --mcp mcp.example.com --verify-timeout 0 && hapsu cf-access enable --name ${NAME} --allow @example.com --verify-timeout 0`;
    const withBusyMcp = (fake: FakeCloudflare) =>
      (async (input, init) => {
        const u = input instanceof Request ? input.url : String(input);
        if (u === "https://mcp.example.com/healthz") return new Response("busy", { status: 503 });
        return fake.fetch(input, init);
      }) as typeof globalThis.fetch;

    const first = new FakeCloudflare();
    first.zones = [ZONE];
    first.zeroTrustEnabled = true;
    const a = await cf(first, ["init", "--name", NAME, ...domainFlags], {
      env,
      fetch: withBusyMcp(first),
    });
    const bodyA = JSON.parse(a.stdout) as { failed_step: string; retry_command: string };
    expect(bodyA.failed_step).toBeTruthy();
    expect(bodyA.retry_command).toBe(expected);

    const rerun = await finished((f) => {
      f.zeroTrustEnabled = true;
    });
    const b = await cf(rerun, ["init", "--name", NAME, ...domainFlags], {
      env,
      fetch: withBusyMcp(rerun),
    });
    const bodyB = JSON.parse(b.stdout) as { failed_step: string; retry_command: string };
    expect(bodyB.failed_step).toBeTruthy();
    expect(bodyB.retry_command).toBe(expected);
  });

  it("a rerun of init with the domain and Access flags on a finished instance still applies them", async () => {
    const fake = await finished((f) => {
      f.zeroTrustEnabled = true;
    });
    const res = await cf(
      fake,
      ["init", "--name", NAME, "--mcp-domain", "mcp.example.com", "--access", "--yes", "--json"],
      { env: { HAPSU_DATA_TOKEN: DATA_TOKEN, HAPSU_SQL_TOKEN: SQL_TOKEN } },
    );
    expect(res.code).toBe(0);
    const body = JSON.parse(res.stdout) as {
      custom_domains: unknown[];
      access: { aud_set: boolean };
    };
    expect(body.custom_domains).toHaveLength(1);
    expect(body.access.aud_set).toBe(true);
  });

  it("a rerun of init in a terminal on a finished instance asks nothing, even with only --mcp-domain", async () => {
    const fake = await finished((f) => {
      f.zeroTrustEnabled = true;
    });
    const res = await cf(fake, ["init", "--name", NAME, "--mcp-domain", "mcp.example.com"], {
      env: { HAPSU_DATA_TOKEN: DATA_TOKEN, HAPSU_SQL_TOKEN: SQL_TOKEN },
      interactive: true,
      answers: [],
    });
    expect(res.code).toBe(0);
    expect(res.prompts).toEqual([]);
    expect(fake.domains.map((d) => d.hostname)).toEqual(["mcp.example.com"]);
    expect(fake.accessApps).toEqual([]);
  });
});
