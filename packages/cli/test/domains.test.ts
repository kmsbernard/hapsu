import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { matchZoneForHostname, validateHostname } from "../src/cf/domains.ts";
import { instanceNames } from "../src/cf/naming.ts";
import { CANCEL_ANSWER, createClackUi } from "../src/cf/ui.ts";
import type { CfDeps } from "../src/io.ts";
import { main } from "../src/main.ts";
import {
  CF_ACCOUNT,
  DATA_TOKEN,
  DEPLOY_TOKEN,
  FakeCloudflare,
  S3,
  SQL_TOKEN,
} from "./fake-cloudflare.ts";
import { type FakeIoOptions, fakeIo, run } from "./helpers.ts";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const NAME = "hapsu-d9abc123";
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

describe("D9 hostname validation and zone matching", () => {
  it.each([
    ["events.example.com", true],
    ["events.example.com.", true],
    ["mcp.sub.example.co.uk", true],
    ["example.com", true],
    ["https://events.example.com", false],
    ["events.example.com/v1", false],
    ["*.example.com", false],
    ["1.2.3.4", false],
    ["my-worker.acme.workers.dev", false],
    ["localhost", false],
    ["", false],
  ])("validateHostname(%s) valid=%s", (host, valid) => {
    const err = validateHostname(host);
    if (valid) expect(err).toBeUndefined();
    else expect(err).toBeTruthy();
  });

  it("matches the longest active Cloudflare zone suffix", () => {
    const zones = [
      { id: "z-root", name: "example.com", status: "active" },
      { id: "z-sub", name: "app.example.com", status: "active" },
      { id: "z-pending", name: "pending.example.com", status: "pending" },
    ];
    expect(matchZoneForHostname("events.example.com", zones)?.id).toBe("z-root");
    expect(matchZoneForHostname("events.app.example.com", zones)?.id).toBe("z-sub");
    expect(matchZoneForHostname("example.com", zones)?.id).toBe("z-root");
    // Pending zone is ignored, falls back to active parent zone.
    expect(matchZoneForHostname("mcp.pending.example.com", zones)?.id).toBe("z-root");
    expect(matchZoneForHostname("other.org", zones)).toBeUndefined();
  });

  it("rejects bad or duplicate --ingest-domain / --mcp-domain flags before any network call", async () => {
    const fake = new FakeCloudflare();
    const same = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "same.example.com",
      "--mcp-domain",
      "same.example.com",
      "--yes",
    ]);
    expect(same.code).toBe(2);
    expect(same.stderr).toContain("different hostnames");
    expect(fake.api).toEqual([]);

    const badScheme = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "https://events.example.com",
      "--yes",
    ]);
    expect(badScheme.code).toBe(2);
    expect(fake.api).toEqual([]);

    const lonelyKeep = await cf(fake, ["init", "--name", NAME, "--keep-workers-dev", "--yes"]);
    expect(lonelyKeep.code).toBe(2);
    expect(lonelyKeep.stderr).toContain("--keep-workers-dev requires");
    expect(fake.api).toEqual([]);
  });
});

describe("D9 Custom Domains in non-interactive / agent cf init", () => {
  it("attaches Custom Domains, verifies /healthz, disables workers.dev, and outputs new URLs", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];

    const res = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "events.example.com",
      "--mcp-domain",
      "mcp.example.com",
      "--yes",
      "--json",
    ]);
    expect(res.code).toBe(0);
    const body = JSON.parse(res.stdout) as {
      ok: boolean;
      urls: { ingest: string; mcp: string };
      custom_domains: {
        app: string;
        hostname: string;
        zone_name: string | null;
        workers_dev_disabled: boolean;
      }[];
      steps: { id: string; status: string }[];
      credentials: { write_key: string; mcp_token: string };
    };
    expect(body.ok).toBe(true);
    expect(body.urls).toEqual({
      ingest: "https://events.example.com",
      mcp: "https://mcp.example.com/mcp",
    });
    expect(body.custom_domains).toMatchObject([
      {
        app: "ingest",
        hostname: "events.example.com",
        zone_name: "example.com",
        workers_dev_disabled: true,
      },
      {
        app: "mcp",
        hostname: "mcp.example.com",
        zone_name: "example.com",
        workers_dev_disabled: true,
      },
    ]);
    expect(body.steps.map((s) => s.id)).toEqual(
      expect.arrayContaining(["domain_ingest", "domain_mcp"]),
    );
    expect(fake.workers.get(N.worker.ingest)?.workersDev).toBe(false);
    expect(fake.workers.get(N.worker.mcp)?.workersDev).toBe(false);
    expect(fake.domains.map((d) => `${d.hostname}->${d.service}`).sort()).toEqual([
      `events.example.com->${N.worker.ingest}`,
      `mcp.example.com->${N.worker.mcp}`,
    ]);
  });

  it("keeps workers.dev enabled when --keep-workers-dev is passed", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];

    const res = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "events.example.com",
      "--keep-workers-dev",
      "--yes",
    ]);
    expect(res.code).toBe(0);
    expect(fake.workers.get(N.worker.ingest)?.workersDev).toBe(true);
    expect(res.stdout).toContain("Ingest URL  https://events.example.com");
    expect(res.stdout).toContain('proxy: "https://events.example.com/v1"');
  });

  it("plans Custom Domains in --dry-run without attaching anything", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];

    const res = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "events.example.com",
      "--mcp-domain",
      "mcp.example.com",
      "--dry-run",
      "--yes",
    ]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(
      "Custom Domain ingest (events.example.com) attach & disable workers.dev (zone example.com)",
    );
    expect(res.stdout).toContain(
      "Custom Domain mcp (mcp.example.com)    attach & disable workers.dev (zone example.com)",
    );
    expect(fake.domains).toEqual([]);
  });

  it("can attach Custom Domains to an already-complete instance via cf init --name", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];

    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);
    const beforeSecrets = { ...fake.workers.get(N.worker.ingest)?.secrets };

    const attach = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "events.example.com",
      "--mcp-domain",
      "mcp.example.com",
      "--yes",
      "--json",
    ]);
    expect(attach.code).toBe(0);
    const data = JSON.parse(attach.stdout) as {
      ok: boolean;
      status: string;
      urls: { ingest: string; mcp: string };
      custom_domains: { hostname: string }[];
    };
    expect(data.ok).toBe(true);
    expect(data.status).toBe("complete");
    expect(data.urls).toEqual({
      ingest: "https://events.example.com",
      mcp: "https://mcp.example.com/mcp",
    });
    expect(data.custom_domains).toHaveLength(2);
    // Existing Workers and secrets were not touched.
    expect(fake.workers.get(N.worker.ingest)?.secrets).toEqual(beforeSecrets);
    expect(fake.workers.get(N.worker.ingest)?.workersDev).toBe(false);
    expect(fake.workers.get(N.worker.mcp)?.workersDev).toBe(false);
  });

  it("reports conflicting DNS record (409 / 100117) clearly and preserves one-time credentials on fresh deploy", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.conflictingHostnames.add("events.example.com");

    const res = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "events.example.com",
      "--yes",
    ]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("conflicting DNS record");
    // Credentials from the completed deploy must NEVER be lost!
    expect(res.stdout).toContain("Write key   hk_");
    expect(res.stdout).toContain("MCP token");
    // workers.dev stays enabled because Custom Domain attach failed.
    expect(fake.workers.get(N.worker.ingest)?.workersDev).toBe(true);
  });

  it("refuses to hijack a Custom Domain already attached to another Worker", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.domains.push({
      id: "dom-foreign",
      zone_id: "zone-1",
      zone_name: "example.com",
      hostname: "events.example.com",
      service: "some-other-worker",
      environment: "production",
    });

    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);
    const res = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "events.example.com",
      "--yes",
    ]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('already attached to Worker "some-other-worker"');
    expect(fake.domains[0]?.service).toBe("some-other-worker");
  });
});

describe("D9 interactive Custom Domain wizard", () => {
  it("prompts for Custom Domains after deploy, validates zones & separation, and updates snippets", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];

    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: [
        "", // default project
        "standard", // default quota
        "y", // confirm deployment
        "y", // attach Custom Domains?
        "events.other.org", // rejected: not in active zone
        "events.example.com", // accepted ingest hostname
        "events.example.com", // rejected: same as ingest
        "mcp.example.com", // accepted mcp hostname
        "y", // disable workers.dev?
      ],
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("must belong to an active zone");
    expect(res.stderr).toContain("Ingest and MCP must use different hostnames");
    expect(res.stdout).toContain("Ingest URL  https://events.example.com");
    expect(res.stdout).toContain("MCP URL     https://mcp.example.com/mcp");
    expect(res.stdout).toContain("https://mcp.example.com/mcp");
    expect(fake.workers.get(N.worker.ingest)?.workersDev).toBe(false);
    expect(fake.workers.get(N.worker.mcp)?.workersDev).toBe(false);
  });

  it("Ctrl+C during optional Custom Domain prompt skips domains and still prints one-time credentials", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];

    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: [
        "", // project
        "standard", // quota
        "y", // confirm deploy
        CANCEL_ANSWER, // Ctrl+C at Custom Domain confirm
      ],
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("Custom Domain setup skipped");
    expect(res.stderr).not.toContain("Nothing was created");
    expect(res.stdout).toContain("Write key   hk_");
    expect(res.stdout).toContain("MCP token");
    expect(fake.domains).toEqual([]);
  });

  it("re-running interactive cf init --name on a complete instance opens the Custom Domain step", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);

    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: [
        "", // default Yes on already-complete instance!
        "events.example.com",
        "mcp.example.com",
        "y", // disable workers.dev
      ],
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Custom Domains configured for");
    expect(res.stdout).toContain("Ingest URL  https://events.example.com");
    expect(res.stdout).toContain("MCP URL     https://mcp.example.com/mcp");
  });

  it("skips Custom Domains gracefully when Zone Read permission is denied (403)", async () => {
    const fake = new FakeCloudflare();
    fake.deny.add("/zones");
    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: ["", "standard", "y"],
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("Skipping Custom Domains");
    expect(res.stdout).toContain("Write key   hk_");
  });
});

describe("D9 cf status & cf teardown with Custom Domains", () => {
  it("cf status shows attached Custom Domains and probes /healthz on them when workers.dev is off", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    expect(
      (
        await cf(fake, [
          "init",
          "--name",
          NAME,
          "--ingest-domain",
          "events.example.com",
          "--mcp-domain",
          "mcp.example.com",
          "--yes",
        ])
      ).code,
    ).toBe(0);

    const statusText = await cf(fake, ["status", "--name", NAME]);
    expect(statusText.code).toBe(0);
    expect(statusText.stdout).toContain("events.example.com");
    expect(statusText.stdout).toContain("mcp.example.com");
    expect(statusText.stdout).toContain("Ingest URL  https://events.example.com");
    expect(statusText.stdout).toContain("MCP URL     https://mcp.example.com/mcp");
    expect(statusText.stdout).toContain("/healthz HTTP 200");

    const statusJson = await cf(fake, ["status", "--name", NAME, "--json"]);
    expect(statusJson.code).toBe(0);
    const parsed = JSON.parse(statusJson.stdout) as {
      urls: { ingest: string; mcp: string };
      domains: { hostname: string; service: string }[];
      workers: {
        ingest: { workers_dev: boolean; custom_domains: string[]; healthz: string };
        mcp: { workers_dev: boolean; custom_domains: string[]; healthz: string };
      };
    };
    expect(parsed.urls).toEqual({
      ingest: "https://events.example.com",
      mcp: "https://mcp.example.com/mcp",
    });
    expect(parsed.domains).toHaveLength(2);
    expect(parsed.workers.ingest).toMatchObject({
      workers_dev: false,
      custom_domains: ["events.example.com"],
      healthz: "HTTP 200",
    });
    expect(parsed.workers.mcp).toMatchObject({
      workers_dev: false,
      custom_domains: ["mcp.example.com"],
      healthz: "HTTP 200",
    });
  });

  it("cf teardown removes instance Custom Domains and leaves foreign Custom Domains untouched", async () => {
    const fake = new FakeCloudflare();
    fake.seedForeign();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.domains.push({
      id: "dom-foreign",
      zone_id: "zone-1",
      zone_name: "example.com",
      hostname: "staging.example.com",
      service: "hapsu-ingest-staging",
      environment: "production",
    });
    const foreignInventory = fake.inventory();

    expect(
      (
        await cf(fake, [
          "init",
          "--name",
          NAME,
          "--ingest-domain",
          "events.example.com",
          "--mcp-domain",
          "mcp.example.com",
          "--yes",
        ])
      ).code,
    ).toBe(0);
    expect(fake.domains).toHaveLength(3);

    const td = await cf(fake, [
      "teardown",
      "--name",
      NAME,
      "--yes",
      "--allow-non-disposable",
      "--json",
    ]);
    expect(td.code).toBe(0);
    const parsed = JSON.parse(td.stdout) as {
      ok: boolean;
      deleted: string[];
      leftovers: string[];
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.leftovers).toEqual([]);
    expect(parsed.deleted.some((l) => l.includes("events.example.com"))).toBe(true);
    expect(parsed.deleted.some((l) => l.includes("mcp.example.com"))).toBe(true);
    expect(fake.domains.map((d) => d.hostname)).toEqual(["staging.example.com"]);
    expect(fake.inventory()).toEqual(foreignInventory);
  });

  it("preflights explicit domain typos and foreign ownership before creating any resource and in --dry-run (P1-3)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];

    // Typo hostname must fail BEFORE creating bucket/streams/Workers.
    const typo = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "events.exmaple.com",
      "--yes",
    ]);
    expect(typo.code).toBe(1);
    expect(typo.stderr).toContain(
      'no active Cloudflare zone in this account matches "events.exmaple.com"',
    );
    // Must not dump all account zone names into CI logs (P2-12).
    expect(typo.stderr).not.toContain("(active zones:");
    expect(fake.inventory()).toEqual([]);

    // --dry-run also catches the typo.
    const dryTypo = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "events.exmaple.com",
      "--dry-run",
      "--yes",
    ]);
    expect(dryTypo.code).toBe(1);
    expect(fake.inventory()).toEqual([]);

    // Foreign Worker ownership also fails before creating any resource.
    fake.domains.push({
      id: "dom-other",
      zone_id: "zone-1",
      zone_name: "example.com",
      hostname: "events.example.com",
      service: "other-worker",
      environment: "production",
    });
    const taken = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "events.example.com",
      "--yes",
    ]);
    expect(taken.code).toBe(1);
    expect(taken.stderr).toContain('already attached to Worker "other-worker"');
    // Only the pre-existing foreign domain exists; zero Hapsu resources were created.
    expect(fake.inventory()).toEqual(["domain events.example.com"]);
  });

  it("allows explicit domain flags even when GET /zones returns 403 because zone_id is optional (P1-5)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.deny.add("/zones");

    const res = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "events.example.com",
      "--yes",
      "--json",
    ]);
    expect(res.code).toBe(0);
    const body = JSON.parse(res.stdout) as {
      ok: boolean;
      urls: { ingest: string };
      custom_domains: { hostname: string; workers_dev_disabled: boolean }[];
    };
    expect(body.ok).toBe(true);
    expect(body.urls.ingest).toBe("https://events.example.com");
    expect(body.custom_domains[0]).toMatchObject({
      hostname: "events.example.com",
      workers_dev_disabled: true,
    });
  });

  it("preserves full summary, accurate JSON (verified:true, urls, partial custom_domains), and retry flags on partial domain failure (P1-1)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.conflictingHostnames.add("mcp.example.com");

    // JSON mode: ingest succeeds (workers.dev off), mcp fails with 409.
    const jsonRes = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "events.example.com",
      "--mcp-domain",
      "mcp.example.com",
      "--yes",
      "--json",
    ]);
    expect(jsonRes.code).toBe(1);
    const data = JSON.parse(jsonRes.stdout) as {
      ok: boolean;
      deployment_complete: boolean;
      verified: boolean;
      urls: { ingest: string; mcp: string };
      custom_domains: { app: string; hostname: string; workers_dev_disabled: boolean }[];
      credentials: { write_key: string; mcp_token: string };
      failed_step: string;
      torn_down: boolean;
    };
    expect(data.ok).toBe(false);
    expect(data.deployment_complete).toBe(true);
    expect(data.verified).toBe(true);
    expect(data.urls.ingest).toBe("https://events.example.com");
    expect(data.custom_domains).toMatchObject([
      { app: "ingest", hostname: "events.example.com", workers_dev_disabled: true },
    ]);
    expect(data.credentials.write_key).toMatch(/^hk_/);
    expect(data.failed_step).toBe("custom_domains");
    expect(data.torn_down).toBe(false);

    // Text mode on a fresh instance: full summary + snippets + retry command with domain flags!
    const fake2 = new FakeCloudflare();
    fake2.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake2.conflictingHostnames.add("mcp.example.com");
    const textRes = await cf(fake2, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "events.example.com",
      "--mcp-domain",
      "mcp.example.com",
      "--yes",
    ]);
    expect(textRes.code).toBe(1);
    expect(textRes.stdout).toContain("Ingest URL  https://events.example.com");
    expect(textRes.stdout).toContain("Write key   hk_");
    expect(textRes.stdout).toContain("Spend bound:");
    expect(textRes.stderr).toContain(
      "--ingest-domain events.example.com --mcp-domain mcp.example.com",
    );
  });

  it("honors --teardown-on-failure when explicit domain attachment fails on a fresh deploy (P2-4)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.conflictingHostnames.add("events.example.com");

    const res = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "events.example.com",
      "--teardown-on-failure",
      "--yes",
      "--json",
    ]);
    expect(res.code).toBe(1);
    const data = JSON.parse(res.stdout) as { ok: boolean; torn_down: boolean };
    expect(data.ok).toBe(false);
    expect(data.torn_down).toBe(true);
    expect(fake.inventory()).toEqual([]);
  });

  it("guided re-run finishes verifying half-attached Custom Domains and disables workers.dev (P1-2)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);
    // Simulate both Custom Domains attached while ingest still has workers.dev enabled.
    fake.domains.push(
      {
        id: "dom-1",
        zone_id: "zone-1",
        zone_name: "example.com",
        hostname: "events.example.com",
        service: N.worker.ingest,
        environment: "production",
      },
      {
        id: "dom-2",
        zone_id: "zone-1",
        zone_name: "example.com",
        hostname: "mcp.example.com",
        service: N.worker.mcp,
        environment: "production",
      },
    );
    const mcpW = fake.workers.get(N.worker.mcp);
    if (mcpW) mcpW.workersDev = false;
    expect(fake.workers.get(N.worker.ingest)?.workersDev).toBe(true);

    const rerun = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: ["y"], // confirm verifying & disabling workers.dev
    });
    expect(rerun.code).toBe(0);
    expect(fake.workers.get(N.worker.ingest)?.workersDev).toBe(false);
    expect(rerun.stdout).toContain("Custom Domains configured");
  });

  it("preserves workers_dev=false when recovery init redeploys a Worker that already has a Custom Domain (P2-5)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    expect(
      (await cf(fake, ["init", "--name", NAME, "--ingest-domain", "events.example.com", "--yes"]))
        .code,
    ).toBe(0);
    expect(fake.workers.get(N.worker.ingest)?.workersDev).toBe(false);
    // Delete mcp Worker to force a recovery deploy where workersComplete() is false.
    fake.workers.delete(N.worker.mcp);

    const repair = await cf(fake, ["init", "--name", NAME, "--yes"]);
    expect(repair.code).toBe(0);
    expect(fake.workers.get(N.worker.ingest)?.workersDev).toBe(false);
  });

  it("cf upgrade probes /healthz on Custom Domain when workers.dev is off, and teardown notes Advanced Certificates (P2-7, P2-11)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    expect(
      (
        await cf(fake, [
          "init",
          "--name",
          NAME,
          "--ingest-domain",
          "events.example.com",
          "--mcp-domain",
          "mcp.example.com",
          "--yes",
        ])
      ).code,
    ).toBe(0);

    const up = await cf(fake, ["upgrade", "--name", NAME, "--json"]);
    expect(up.code).toBe(0);
    const upJson = JSON.parse(up.stdout) as {
      ok: boolean;
      verified: string[];
      health_skipped: string[];
    };
    expect(upJson.ok).toBe(true);
    expect(upJson.verified).toEqual(["ingest", "mcp", "jobs"]);
    // Only jobs (private) skipped /healthz; ingest and mcp were probed via their Custom Domains!
    expect(upJson.health_skipped).toEqual(["jobs"]);

    const td = await cf(fake, ["teardown", "--name", NAME, "--yes", "--allow-non-disposable"]);
    expect(td.code).toBe(0);
    expect(td.stdout).toContain("Advanced Certificates");
  });

  it("paginates GET /zones across >50 active zones", async () => {
    const fake = new FakeCloudflare();
    fake.zones = Array.from({ length: 65 }, (_, i) => ({
      id: `zone-${i + 1}`,
      name: `domain-${i + 1}.example.test`,
      status: "active",
    }));

    const res = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "events.domain-65.example.test",
      "--dry-run",
      "--yes",
    ]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("(zone domain-65.example.test)");
    expect(fake.api.filter((a) => a.path.startsWith("/zones?"))).toHaveLength(2);
  });

  it("SIGINT during post-deploy Custom Domain /healthz spinner still emits one-time credentials, restores cursor, and exits 130 (P0-1)", async () => {
    // 1. Non-interactive (--yes) in a TTY: SIGINT during /healthz flushes one-time credentials.
    const fake1 = new FakeCloudflare();
    fake1.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    const exitCodes1: number[] = [];
    const exitSpy1 = vi.spyOn(process, "exit").mockImplementation((code) => {
      exitCodes1.push(typeof code === "number" ? code : 1);
      return undefined as never;
    });
    let sigintSent1 = false;
    const run1 = fakeIo({
      env: env(),
      interactive: true,
      stderrIsTty: true,
      fetch: async (input, init) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u === "https://events.example.com/healthz" && !sigintSent1) {
          sigintSent1 = true;
          process.emit("SIGINT");
        }
        return fake1.fetch(input, init);
      },
      cf: deps(fake1),
    });
    try {
      await main(
        ["init", "--name", NAME, "--ingest-domain", "events.example.com", "--yes"],
        run1.io,
      );
    } finally {
      exitSpy1.mockRestore();
    }
    expect(exitCodes1).toEqual([130]);
    expect(run1.out.join("")).toContain("Interrupted after deploy. Save these credentials");
    expect(run1.out.join("")).toContain("Write key   hk_");
    expect(run1.out.join("")).toContain("MCP token   ");
    expect(run1.err.join("")).toContain("--ingest-domain events.example.com");

    // 2. Guided Clack UI with rail spinner: SIGINT during /healthz cancels spinner (restoring
    //    cursor), flushes credentials, and exits 130.
    const fake2 = new FakeCloudflare();
    fake2.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    const exitCodes2: number[] = [];
    const exitSpy2 = vi.spyOn(process, "exit").mockImplementation((code) => {
      exitCodes2.push(typeof code === "number" ? code : 1);
      return undefined as never;
    });
    let sigintSent2 = false;
    const run2 = fakeIo({
      env: env(),
      interactive: true,
      stderrIsTty: true,
      answers: [
        "default", // project
        "", // standard quota
        "y", // confirm deployment
      ],
      fetch: async (input, init) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u === "https://events.example.com/healthz" && !sigintSent2) {
          sigintSent2 = true;
          process.emit("SIGINT");
        }
        return fake2.fetch(input, init);
      },
      cf: {
        ...deps(fake2),
        ui: (targetIo, opts) => {
          const clackUi = createClackUi(targetIo, opts);
          // Use real Clack rail spinner while driving pre-deploy prompts via fakeIo answers.
          return {
            ...clackUi,
            text: async (o) => {
              const raw = await targetIo.prompt(o.message);
              return raw === "" && o.defaultValue !== undefined ? o.defaultValue : raw;
            },
            select: async <T extends string>(o: {
              readonly message: string;
              readonly options: readonly { readonly value: T }[];
              readonly initialValue?: T;
            }) => {
              await targetIo.prompt(o.message);
              const first = o.options[0];
              if (!first) throw new Error("empty select");
              return o.initialValue ?? first.value;
            },
            confirm: async (o) => {
              const raw = await targetIo.prompt(o.message);
              return raw.toLowerCase() !== "n";
            },
          };
        },
      },
    });
    try {
      await main(["init", "--name", NAME, "--ingest-domain", "events.example.com"], run2.io);
    } finally {
      exitSpy2.mockRestore();
    }
    expect(exitCodes2).toEqual([130]);
    expect(run2.out.join("")).toContain("Interrupted after deploy. Save these credentials");
    expect(run2.out.join("")).toContain("Write key   hk_");
    expect(run2.err.join("")).toContain("\x1b[?25h");
  });

  it("guided mode emits full deploy summary and credentials BEFORE automatic post-deploy zone lookup (P0-1)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    let stdoutAtZoneCheck = "";
    const { io, out } = fakeIo({
      env: env(),
      interactive: true,
      answers: [
        "default", // project
        "", // standard quota
        "y", // confirm deploy
        "n", // decline Custom Domains
      ],
      fetch: async (input, init) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u.includes("/zones?")) {
          stdoutAtZoneCheck = out.join("");
        }
        return fake.fetch(input, init);
      },
      cf: deps(fake),
    });
    const code = await main(["init", "--name", NAME], io);
    expect(code).toBe(0);
    // By the time the automatic zone check runs, credentials AND summary are ALREADY on stdout!
    expect(stdoutAtZoneCheck).toContain("Write key   hk_");
    expect(stdoutAtZoneCheck).toContain("MCP token   ");
    expect(stdoutAtZoneCheck).toContain("Spend bound:");
  });

  it("does not tear down a live guided instance when an optional interactively chosen domain fails (P2-A)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.conflictingHostnames.add("events.example.com");

    const res = await cf(fake, ["init", "--name", NAME, "--teardown-on-failure"], {
      interactive: true,
      answers: [
        "default", // project
        "", // standard quota
        "y", // confirm deploy
        "y", // attach custom domains
        "events.example.com", // ingest domain (conflicts with 409)
        "", // skip mcp
        "y", // disable workers.dev
      ],
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Write key   hk_");
    expect(res.stderr).toContain("Your instance is live.");
    // Instance was NOT torn down despite --teardown-on-failure because core deploy succeeded.
    expect(fake.workers.has(N.worker.ingest)).toBe(true);
    expect(fake.workers.has(N.worker.mcp)).toBe(true);
  });

  it("keeps verified workers.dev URL in failure summary when an attached Custom Domain fails /healthz (P2-B)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    const res = await run(
      [
        "init",
        "--name",
        NAME,
        "--ingest-domain",
        "events.example.com",
        "--verify-timeout",
        "0",
        "--yes",
      ],
      {
        env: env(),
        fetch: async (input, init) => {
          const u =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u === "https://events.example.com/healthz")
            return new Response("ssl error", { status: 525 });
          return fake.fetch(input, init);
        },
        cf: deps(fake),
      },
    );
    expect(res.code).toBe(1);
    expect(res.stdout).toContain(`Ingest URL  https://${N.worker.ingest}.acme.workers.dev`);
    expect(res.stdout).not.toContain("Ingest URL  https://events.example.com");
  });
});
