import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/cf/config-store.ts";
import { waitForPublicDns } from "../src/cf/dns.ts";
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
    expect(res.stdout).toContain("Custom Domains:\n  ingest   https://events.example.com\n");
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

  it("interactive hapsu domains add on a complete instance runs init's Custom Domain step", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);

    const res = await cf(fake, ["domains", "add", "--name", NAME], {
      interactive: true,
      answers: [
        "y", // attach Custom Domains (the default is No)
        "events.example.com",
        "mcp.example.com",
        "y", // disable workers.dev
      ],
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(`Custom Domains for ${NAME}:`);
    expect(res.stdout).toContain("Ingest URL  https://events.example.com");
    expect(res.stdout).toContain("MCP URL     https://mcp.example.com/mcp");
    expect(res.stdout).toContain(`hapsu snippets --name ${NAME}`);
    expect(fake.workers.get(N.worker.ingest)?.workersDev).toBe(false);
    expect(fake.workers.get(N.worker.mcp)?.workersDev).toBe(false);
  });

  it("a no-op rerun on a finished instance keeps the saved default instance (F10)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    const configDir = mkdtempSync(join(tmpdir(), "hapsu-default-"));
    const withConfig = { deps: { configDir } };
    expect((await cf(fake, ["init", "--name", "hapsu-first", "--yes"], withConfig)).code).toBe(0);
    expect((await cf(fake, ["init", "--name", "hapsu-second", "--yes"], withConfig)).code).toBe(0);
    const saved = () => loadConfig({}, { overrideDir: configDir }).config.accounts[CF_ACCOUNT];
    expect(saved()?.defaultInstance).toBe("hapsu-second");

    // Rerun on the first, finished instance; Enter declines Custom Domains: nothing changes.
    const rerun = await cf(fake, ["init", "--name", "hapsu-first"], {
      ...withConfig,
      interactive: true,
      answers: [""],
    });
    expect(rerun.code).toBe(0);
    expect(rerun.stderr).toContain("hapsu-first is already complete");
    expect(saved()?.defaultInstance).toBe("hapsu-second");
  });

  it("hapsu domains add: Enter at the nested workers.dev question keeps workers.dev (F7)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);
    const res = await cf(fake, ["domains", "add", "--name", NAME], {
      interactive: true,
      answers: ["y", "events.example.com", "mcp.example.com", ""],
    });
    expect(res.code).toBe(0);
    expect(res.prompts[3]).toContain(
      `Turn workers.dev off on ${N.worker.ingest}, ${N.worker.mcp} once events.example.com, mcp.example.com answer /healthz?`,
    );
    expect(fake.workers.get(N.worker.ingest)?.workersDev).toBe(true);
    expect(fake.workers.get(N.worker.mcp)?.workersDev).toBe(true);
  });

  it("a rerun of init on a finished instance asks nothing and points to domains add and cf-access enable", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = true;
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);
    const callsBefore = fake.calls.length;

    const res = await cf(fake, ["init", "--name", NAME], { interactive: true, answers: [] });
    expect(res.code).toBe(0);
    expect(res.prompts).toEqual([]);
    const t = res.transcript;
    // "already complete" is said once, and every note comes before the closing line.
    expect(t.split("is already complete").length - 1).toBe(1);
    expect(t).toContain(`${NAME} is already complete; nothing will be redeployed.`);
    const outro = t.indexOf("Already up to date.");
    expect(outro).toBeGreaterThan(-1);
    for (const text of [
      `Add Cloudflare Access: hapsu cf-access enable --name ${NAME}`,
      "The existing write keys and MCP token were kept. If one is lost:",
      `RevenueCat webhook: hapsu webhook add revenuecat --name ${NAME}`,
    ]) {
      expect(t).toContain(text);
      expect(t.lastIndexOf(text)).toBeLessThan(outro);
    }
    expect(t.slice(outro).trim()).toBe("Already up to date.");
    expect(res.stderr).toContain(`Inspect status: hapsu status --name ${NAME}`);
    expect(res.stderr).toContain(`Add Custom Domains: hapsu domains add --name ${NAME}`);
    expect(res.stderr).toContain(`Add Cloudflare Access: hapsu cf-access enable --name ${NAME}`);

    const plain = await cf(fake, ["init", "--name", NAME, "--yes"]);
    expect(plain.code).toBe(0);
    expect(plain.stderr).toContain(
      `${NAME} is already complete; nothing to do. See: hapsu status --name ${NAME}`,
    );
    expect(plain.stderr).toContain(`Add Custom Domains: hapsu domains add --name ${NAME}\n`);
    expect(plain.stderr).toContain(
      `Add Cloudflare Access: hapsu cf-access enable --name ${NAME}\n`,
    );
    expect(t).toContain(`RevenueCat webhook: hapsu webhook add revenuecat --name ${NAME}`);
    expect(res.stdout).not.toContain("Custom Domains configured");
    expect(fake.domains).toHaveLength(0);
    expect(fake.calls.length).toBe(callsBefore);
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
    expect(textRes.stdout).toContain("Next:\n");
    // The core deploy is complete, so the retry is hapsu domains add, naming only the failed host.
    expect(textRes.stderr).toContain(
      `Retry with: hapsu domains add --name ${NAME} --mcp mcp.example.com\n`,
    );
    expect(textRes.stderr).not.toContain("Retry with: hapsu init");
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

  it("guided hapsu domains add finishes verifying half-attached Custom Domains and disables workers.dev (P1-2)", async () => {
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

    const rerun = await cf(fake, ["domains", "add", "--name", NAME], {
      interactive: true,
      answers: ["y"], // confirm verifying & disabling workers.dev
    });
    expect(rerun.code).toBe(0);
    expect(fake.workers.get(N.worker.ingest)?.workersDev).toBe(false);
    expect(rerun.stdout).toContain(`Custom Domains for ${NAME}:`);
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
    expect(run1.out.join("")).toContain("Interrupted after deploy.\n  Write key   hk_");
    expect(run1.out.join("")).toMatch(
      /Interrupted after deploy\.\n {2}Write key {3}hk_[^\n]*\n[^\n]*\nSave this secret now:\n {2}MCP token {3}\S+\n/,
    );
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
    expect(run2.out.join("")).toContain("Interrupted after deploy.\n  Write key   hk_");
    expect(run2.out.join("")).toContain("Write key   hk_");
    expect(run2.err.join("")).toContain("\x1b[?25h");
  });

  it("guided mode asks the optional Custom Domains question before printing the credentials, which come last (F12)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: [
        "default", // project
        "", // standard quota
        "y", // confirm deploy
        "n", // decline Custom Domains
      ],
    });
    expect(res.code).toBe(0);
    const t = res.transcript;
    const question = t.indexOf("? Attach Custom Domains for ingest and MCP?");
    expect(question).toBeGreaterThan(-1);
    expect(
      t.indexOf("Deployed and verified. The credentials are printed at the end."),
    ).toBeLessThan(question);
    // Nothing is asked after the one-time MCP token is printed.
    expect(t.indexOf("MCP token   ")).toBeGreaterThan(question);
    expect(t.lastIndexOf("\n? ")).toBe(question - 1);
    expect(t.indexOf("RevenueCat webhook hapsu webhook add revenuecat --name")).toBeLessThan(
      t.indexOf("Save this secret now:"),
    );
    expect(t.indexOf("RevenueCat webhook ")).toBeGreaterThan(question);
    // The credentials block is printed once, and it is the last output of the run.
    expect(t.split("Save this secret now:\n")).toHaveLength(2);
    expect(t.split("Write key   hk_")).toHaveLength(2);
    expect(t.split("MCP token   ")).toHaveLength(2);
    const block = t.slice(t.indexOf("Save this secret now:\n"));
    expect(block).not.toContain("Claude Code:");
    expect(block).not.toContain("Remove this instance");
    expect(block).not.toContain("RevenueCat webhook");
    expect(block).toMatch(/MCP token {3}\S+[^\n]*\n(?:[^\n]*\n)*$/);
    expect(t).not.toContain("Claude Code:");
  });

  it("Ctrl+C at the Custom Domains question still prints the credentials (F12)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: ["default", "", "y", CANCEL_ANSWER],
    });
    expect(res.code).toBe(0);
    const t = res.transcript;
    const skipped = t.indexOf("Custom Domain setup skipped — your instance is still ready.");
    expect(skipped).toBeGreaterThan(t.lastIndexOf("\n? "));
    // One credentials block, after the cancelled question, at the end of the run.
    expect(t.split("Save this secret now:\n")).toHaveLength(2);
    expect(t.indexOf("Save this secret now:\n")).toBeGreaterThan(skipped);
    expect(t.split("Write key   hk_")).toHaveLength(2);
    expect(t.split("MCP token   ")).toHaveLength(2);
    expect(t.slice(t.indexOf("Save this secret now:\n"))).not.toContain("Claude Code:");
  });

  it("a repair that issues no credentials does not promise them, and still names the RevenueCat step (F12, F6)", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);
    fake.pipelines.clear();
    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: ["y", "n"],
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain(`Continuing ${NAME}:`);
    expect(res.stderr).toContain("Deployed and verified.");
    expect(res.stderr).not.toContain("credentials are printed at the end");
    expect(res.stdout).toContain(
      `RevenueCat webhook hapsu webhook add revenuecat --name ${NAME}\n`,
    );
    expect(res.stdout).toContain("The existing write keys and MCP token were kept.");

    // Plain (non-interactive) mode says it is continuing too.
    fake.pipelines.clear();
    const plain = await cf(fake, ["init", "--name", NAME, "--yes"]);
    expect(plain.code).toBe(0);
    expect(plain.stderr).toContain(`Continuing ${NAME}:`);
    expect(plain.stdout).toContain(
      `RevenueCat webhook hapsu webhook add revenuecat --name ${NAME}\n`,
    );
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

describe("DNS wait before the first local lookup of a new Custom Domain (issue #188)", () => {
  const HOST = "events.example.com";
  const ARGS = ["init", "--name", NAME, "--ingest-domain", HOST, "--yes"];
  const address = () =>
    Response.json({ Status: 0, Answer: [{ name: HOST, type: 1, TTL: 300, data: "104.16.0.1" }] });

  /** Runs the CLI with a clock that only `sleep` advances, recording events in order. */
  async function traced(
    argv: string[],
    fake: FakeCloudflare,
    options: { advanceClock?: boolean; healthz?: () => Response } = {},
  ) {
    const events: string[] = [];
    let clock = Date.parse("2026-12-10T00:00:00.000Z");
    const { io, out, err } = fakeIo({
      env: env(),
      fetch: async (input, init) => {
        const u = new URL(input instanceof Request ? input.url : String(input));
        if (u.hostname === HOST) events.push(`local ${u.pathname}`);
        if (u.hostname === "cloudflare-dns.com") events.push(`doh ${u.searchParams.get("type")}`);
        if (u.hostname === HOST && options.healthz) return options.healthz();
        return fake.fetch(input, init);
      },
      cf: deps(fake),
    });
    const code = await main(argv, {
      ...io,
      now: () => new Date(clock),
      sleep: async (ms) => {
        events.push(`sleep ${ms}`);
        if (options.advanceClock !== false) clock += ms;
      },
    });
    return { code, events, stdout: out.join(""), stderr: err.join("") };
  }

  function zoned(): FakeCloudflare {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    return fake;
  }

  it("does not request /healthz until DoH stops answering NXDOMAIN", async () => {
    const fake = zoned();
    let queries = 0;
    fake.doh = () => (++queries <= 2 ? Response.json({ Status: 3 }) : address());
    const res = await traced(ARGS, fake);
    expect(res.code).toBe(0);
    const firstLocal = res.events.indexOf("local /healthz");
    expect(res.events.slice(0, firstLocal)).toEqual([
      "sleep 5000", // before the first query: the DoH resolver caches NXDOMAIN too
      "doh A",
      "sleep 2000",
      "doh A",
      "sleep 3000",
      "doh A",
    ]);
    expect(fake.dohQueries.every((q) => q.name === HOST)).toBe(true);
  });

  it("treats NOERROR without an address as not ready, and accepts an AAAA-only name", async () => {
    const fake = zoned();
    let round = 0;
    fake.doh = (_name, type) => {
      if (type === "A") {
        round++;
        return Response.json({ Status: 0, Answer: [{ type: 5, data: "elsewhere.example.net" }] });
      }
      return round === 1
        ? Response.json({ Status: 0 })
        : Response.json({ Status: 0, Answer: [{ type: 28, data: "2606:4700::1" }] });
    };
    const res = await traced(ARGS, fake);
    expect(res.code).toBe(0);
    expect(res.events.slice(0, res.events.indexOf("local /healthz"))).toEqual([
      "sleep 5000",
      "doh A",
      "doh AAAA",
      "sleep 2000",
      "doh A",
      "doh AAAA",
    ]);
  });

  it("skips the wait for a Custom Domain that is already attached", async () => {
    const fake = zoned();
    expect((await traced(ARGS, fake)).code).toBe(0);
    fake.dohQueries.length = 0;
    const again = await traced(ARGS, fake);
    expect(again.code).toBe(0);
    expect(again.events).toEqual(["local /healthz"]);
    expect(fake.dohQueries).toEqual([]);
  });

  it.each<[string, () => Response]>([
    [
      "network failure",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
    [
      "request timeout",
      () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
    ],
    ["HTTP 403 from a proxy", () => new Response("blocked", { status: 403 })],
    ["HTML from a captive portal", () => new Response("<html>login</html>")],
    ["JSON null", () => Response.json(null)],
    ["SERVFAIL", () => Response.json({ Status: 2 })],
  ])("falls back to a fixed pause when DoH is unusable: %s", async (_label, doh) => {
    const fake = zoned();
    fake.doh = doh;
    const res = await traced([...ARGS, "--json"], fake);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: true });
    expect(res.events.slice(0, res.events.indexOf("local /healthz"))).toEqual([
      "sleep 5000",
      "doh A",
      "sleep 2000",
      "doh A",
      "sleep 10000",
    ]);
  });

  it.each([true, false])(
    "stops waiting after 60 s and still checks /healthz (clock advances: %s)",
    async (advanceClock) => {
      const fake = zoned();
      fake.doh = () => Response.json({ Status: 3 });
      const res = await traced(ARGS, fake, { advanceClock });
      expect(res.code).toBe(0);
      const before = res.events.slice(0, res.events.indexOf("local /healthz"));
      const slept = before
        .filter((e) => e.startsWith("sleep "))
        .reduce((sum, e) => sum + Number(e.slice(6)), 0);
      expect(slept).toBe(60_000);
    },
  );

  /**
   * Runs the wait alone on a clock moved only by pauses and by requests that take `requestMs`.
   * A request whose own time limit is shorter ends at that limit with a timeout.
   */
  async function timedWait(maxWaitMs: number, requestMs: number, answer: () => Response) {
    let clock = 0;
    let limit = 0;
    const starts: number[] = [];
    const sleeps: number[] = [];
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      limit = ms;
      return new AbortController().signal;
    });
    try {
      const { io } = fakeIo({
        fetch: async () => {
          starts.push(clock);
          clock += Math.min(requestMs, limit);
          if (limit < requestMs) throw new DOMException("timed out", "TimeoutError");
          return answer();
        },
      });
      const outcome = await waitForPublicDns(
        {
          ...io,
          now: () => new Date(clock),
          sleep: async (ms) => {
            sleeps.push(ms);
            clock += ms;
          },
        },
        HOST,
        maxWaitMs,
      );
      return { outcome, elapsed: clock, starts, sleeps };
    } finally {
      spy.mockRestore();
    }
  }
  const noData = () => Response.json({ Status: 0 });
  const fails = () => {
    throw new TypeError("fetch failed");
  };

  it.each([0, -1])("limit %i ms: no pause and no query", async (limit) => {
    expect(await timedWait(limit, 0, address)).toEqual({
      outcome: "not_checked",
      elapsed: 0,
      starts: [],
      sleeps: [],
    });
  });

  it("limit 1,000 ms: a shortened first pause and no query", async () => {
    expect(await timedWait(1_000, 0, address)).toEqual({
      outcome: "not_checked",
      elapsed: 1_000,
      starts: [],
      sleeps: [1_000],
    });
  });

  it("limit 60,000 ms with 4,999 ms A and AAAA answers: requests count toward the limit", async () => {
    const res = await timedWait(60_000, 4_999, noData);
    expect(res.outcome).toBe("not_visible");
    expect(res.elapsed).toBe(60_000);
    expect(res.starts.length).toBeGreaterThan(2);
    expect(Math.max(...res.starts)).toBeLessThan(60_000);
  });

  it("limit 8,000 ms with immediate DoH failures: the fallback pause is shortened", async () => {
    expect(await timedWait(8_000, 0, fails)).toEqual({
      outcome: "unavailable",
      elapsed: 8_000,
      starts: [5_000, 7_000],
      sleeps: [5_000, 2_000, 1_000],
    });
  });

  it("does not start the AAAA query once the A query has used up the limit", async () => {
    const res = await timedWait(6_000, 1_000, noData);
    expect(res).toMatchObject({ outcome: "not_visible", elapsed: 6_000, starts: [5_000] });
  });

  it("never exceeds the limit, whatever the limit and request time", async () => {
    for (const answer of [noData, fails, () => Response.json({ Status: 3 })]) {
      for (const requestMs of [0, 1, 700, 4_999, 5_000, 30_000]) {
        for (const limit of [1, 4_999, 5_000, 5_001, 7_500, 12_345, 59_999, 60_000]) {
          expect((await timedWait(limit, requestMs, answer)).elapsed).toBeLessThanOrEqual(limit);
        }
      }
    }
  });

  it("--verify-timeout 0 skips the wait and goes straight to /healthz", async () => {
    const fake = zoned();
    const res = await traced([...ARGS, "--verify-timeout", "0"], fake);
    expect(res.code).toBe(0);
    expect(res.events).toEqual(["local /healthz"]);
    expect(fake.dohQueries).toEqual([]);
  });

  it("names the DNS result when /healthz then fails", async () => {
    const argv = [...ARGS, "--verify-timeout", "8"];
    const healthz = () => {
      throw new TypeError("fetch failed");
    };
    const missing = zoned();
    missing.doh = () => Response.json({ Status: 3 });
    const a = await traced(argv, missing, { healthz });
    expect(a.code).toBe(1);
    expect(a.stderr).toContain("public DNS did not return an address for it yet)");
    expect(a.stderr).toContain("Retry with: hapsu domains add");
    expect(a.events.slice(0, 5)).toEqual([
      "sleep 5000",
      "doh A",
      "sleep 2000",
      "doh A",
      "sleep 1000",
    ]);
    expect(a.events[5]).toBe("local /healthz");

    const blocked = zoned();
    blocked.doh = () => {
      throw new TypeError("fetch failed");
    };
    const b = await traced(argv, blocked, { healthz });
    expect(b.code).toBe(1);
    expect(b.stderr).toContain("public DNS could not be checked over HTTPS from this network");

    const visible = await traced(argv, zoned(), { healthz });
    expect(visible.code).toBe(1);
    expect(visible.stderr).not.toContain("public DNS");

    const short = await traced([...ARGS, "--verify-timeout", "0"], zoned(), { healthz });
    expect(short.code).toBe(1);
    expect(short.stderr).toContain("public DNS was not checked because --verify-timeout");
  });

  it("does not query DoH or wait in --dry-run, or when no domain is requested", async () => {
    const fake = zoned();
    const dry = await traced([...ARGS, "--dry-run"], fake);
    expect(dry.code).toBe(0);
    expect(dry.events).toEqual([]);
    const plain = await traced(["init", "--name", NAME, "--yes"], fake);
    expect(plain.code).toBe(0);
    expect(fake.dohQueries).toEqual([]);
  });

  it("Ctrl+C during the DNS wait keeps the one-time credentials and exits 130", async () => {
    const fake = zoned();
    const exitCodes: unknown[] = [];
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      exitCodes.push(code);
      return undefined as never;
    });
    let sent = false;
    fake.doh = () => {
      if (!sent) {
        sent = true;
        process.emit("SIGINT");
      }
      return address();
    };
    try {
      const res = await traced(ARGS, fake);
      expect(exitCodes).toEqual([130]);
      expect(res.stdout).toContain("Interrupted after deploy.\n  Write key   hk_");
      expect(res.stdout).toContain("Write key   hk_");
    } finally {
      exitSpy.mockRestore();
    }
  });
});

describe("init: the RevenueCat hint only while no RevenueCat webhook is configured (N6)", () => {
  // The end screen's Next line and a no-op rerun's note word it differently; both name it.
  const HINT = `hapsu webhook add revenuecat --name ${NAME}`;
  const addWebhook = (fake: FakeCloudflare) => {
    const ingest = fake.workers.get(N.worker.ingest);
    if (!ingest) throw new Error("no ingest Worker");
    ingest.secrets.INGEST_WEBHOOK_REVENUECAT = "[]";
  };

  it("a first setup names the step", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: ["default", "", "y", "n"],
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(HINT);
    const plain = await cf(new FakeCloudflare(), ["init", "--name", NAME, "--yes"]);
    expect(plain.stdout).toContain(HINT);
  });

  it("a rerun on a finished instance names it without a webhook and leaves it out with one", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);
    const without = await cf(fake, ["init", "--name", NAME], { interactive: true, answers: [""] });
    expect(without.code).toBe(0);
    expect(without.transcript).toContain(HINT);

    addWebhook(fake);
    const withHook = await cf(fake, ["init", "--name", NAME], { interactive: true, answers: [""] });
    expect(withHook.code).toBe(0);
    expect(withHook.stderr).toContain(`${NAME} is already complete; nothing will be redeployed.`);
    expect(withHook.stderr).toContain("The existing write keys and MCP token were kept.");
    expect(withHook.transcript).not.toContain("webhook add revenuecat");

    const plain = await cf(fake, ["init", "--name", NAME, "--yes"]);
    expect(plain.code).toBe(0);
    expect(plain.stderr + plain.stdout).not.toContain("webhook add revenuecat");
  });

  it("tells a failed secret read from a confirmed empty list on a finished instance", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);
    addWebhook(fake);
    const secretsPath = `/workers/scripts/${N.worker.ingest}/secrets`;
    // The ingest Worker's secret list answers 404, or 200 with no result: unknown, not empty.
    const unreadable = (answer: () => Response): typeof fetch =>
      (async (input, init) => {
        const req = new Request(input, init);
        if (req.method === "GET" && new URL(req.url).pathname.endsWith(secretsPath)) {
          return answer();
        }
        return fake.fetch(input, init);
      }) as typeof fetch;
    for (const answer of [
      () => Response.json({ success: false, errors: [], result: null }, { status: 404 }),
      () => Response.json({ success: true, errors: [], result: null }),
    ]) {
      const guided = await cf(fake, ["init", "--name", NAME], {
        interactive: true,
        answers: [""],
        fetch: unreadable(answer),
      });
      expect(guided.code).toBe(0);
      expect(guided.stderr).toContain(`${NAME} is already complete; nothing will be redeployed.`);
      expect(guided.transcript).not.toContain("webhook add revenuecat");
      const plain = await cf(fake, ["init", "--name", NAME, "--yes"], {
        fetch: unreadable(answer),
      });
      expect(plain.code).toBe(0);
      expect(plain.stderr + plain.stdout).not.toContain("webhook add revenuecat");
    }

    // A successful empty list is confirmed absence: the hint shows.
    const emptied = await cf(fake, ["init", "--name", NAME, "--yes"], {
      fetch: (async (input, init) => {
        const req = new Request(input, init);
        if (req.method === "GET" && new URL(req.url).pathname.endsWith(secretsPath)) {
          return Response.json({ success: true, errors: [], result: [] });
        }
        return fake.fetch(input, init);
      }) as typeof fetch,
    });
    expect(emptied.code).toBe(0);
    expect(emptied.stderr + emptied.stdout).toContain(HINT);
  });

  it("leaves it out after hapsu domains add on a finished instance that has the webhook", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);
    addWebhook(fake);
    const res = await cf(fake, ["domains", "add", "--name", NAME], {
      interactive: true,
      answers: ["y", "events.example.com", "mcp.example.com", "y"],
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(`Custom Domains for ${NAME}:`);
    expect(res.transcript).not.toContain("webhook add revenuecat");
  });

  it("leaves it out of a repair of an instance that has the webhook", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);
    addWebhook(fake);
    fake.pipelines.clear();
    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: ["y", "n"],
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain(`Continuing ${NAME}:`);
    expect(res.stdout).toContain("The existing write keys and MCP token were kept.");
    expect(res.transcript).not.toContain("webhook add revenuecat");
    expect(fake.workers.get(N.worker.ingest)?.secrets.INGEST_WEBHOOK_REVENUECAT).toBe("[]");
  });
});
