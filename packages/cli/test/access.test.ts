import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildAccessPolicies,
  formatAccessAllowFlag,
  parseAccessAllowRules,
  validateAccessAllowInput,
} from "../src/cf/access.ts";
import { CloudflareApi } from "../src/cf/api.ts";
import { isAccessChallengeResponse, verifyHealth } from "../src/cf/deploy.ts";
import { instanceNames } from "../src/cf/naming.ts";
import { deployTokenTemplateUrl } from "../src/cf/tokens-guide.ts";
import { CANCEL_ANSWER } from "../src/cf/ui.ts";
import type { CfDeps } from "../src/io.ts";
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
const NAME = "hapsu-d10abc123";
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

describe("D10 Cloudflare Access rule parsing, policies, and CLI flag validation", () => {
  it("parses and deduplicates emails, @domains, and bare domains", () => {
    const rules = parseAccessAllowRules("Alice@Acme.com, @acme.com, acme.com, bob@example.org");
    expect(rules).toEqual([
      { kind: "email", value: "alice@acme.com" },
      { kind: "email_domain", value: "acme.com" },
      { kind: "email", value: "bob@example.org" },
    ]);
    expect(formatAccessAllowFlag(rules)).toBe("alice@acme.com,@acme.com,bob@example.org");
  });

  it.each([
    ["", true],
    ["@acme.com", true],
    ["alice@acme.com, @partner.io", true],
    ["*@acme.com", false],
    ["bad@@acme.com", false],
    ["alice@localhost", false],
    ["https://acme.com", false],
    ["alice@1.2.3.4", false],
    ["bad entry@acme.com", false],
  ])("validateAccessAllowInput(%s) valid=%s", (input, valid) => {
    const err = validateAccessAllowInput(input);
    if (valid) expect(err).toBeUndefined();
    else expect(err).toBeTruthy();
  });

  it("builds Allow + Service Token policies when allow rules exist, or Service Token policy alone", () => {
    const withAllow = buildAccessPolicies([
      { kind: "email", value: "alice@acme.com" },
      { kind: "email_domain", value: "acme.com" },
    ]);
    expect(withAllow).toEqual([
      {
        name: "Allow team",
        decision: "allow",
        include: [{ email: { email: "alice@acme.com" } }, { email_domain: { domain: "acme.com" } }],
      },
      {
        name: "Allow Service Tokens",
        decision: "non_identity",
        include: [{ any_valid_service_token: {} }],
      },
    ]);

    const tokensOnly = buildAccessPolicies([]);
    expect(tokensOnly).toEqual([
      {
        name: "Allow Service Tokens",
        decision: "non_identity",
        include: [{ any_valid_service_token: {} }],
      },
    ]);
  });

  it("deployTokenTemplateUrl includes access edit key by default and allows opting out", () => {
    const defaultKeys = JSON.parse(
      new URL(deployTokenTemplateUrl()).searchParams.get("permissionGroupKeys") ?? "[]",
    ) as { key: string; type: string }[];
    expect(defaultKeys).toContainEqual({ key: "access", type: "edit" });

    const withoutAccess = JSON.parse(
      new URL(deployTokenTemplateUrl({ access: false })).searchParams.get("permissionGroupKeys") ??
        "[]",
    ) as { key: string }[];
    expect(withoutAccess.some((k) => k.key === "access")).toBe(false);
  });

  it("rejects conflicting or malformed Access CLI flags before any network call", async () => {
    const fake = new FakeCloudflare();

    const withKeep = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--mcp-domain",
      "mcp.example.com",
      "--keep-workers-dev",
      "--access",
      "--yes",
    ]);
    expect(withKeep.code).toBe(2);
    expect(withKeep.stderr).toContain("cannot be combined with --keep-workers-dev");
    expect(fake.api).toEqual([]);

    const noDomainNoName = await cf(fake, ["init", "--access", "--yes"]);
    expect(noDomainNoName.code).toBe(2);
    expect(noDomainNoName.stderr).toContain("requires --mcp-domain");
    expect(fake.api).toEqual([]);

    const badAllow = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--mcp-domain",
      "mcp.example.com",
      "--access-allow",
      "not@@valid",
      "--yes",
    ]);
    expect(badAllow.code).toBe(2);
    expect(fake.api).toEqual([]);
  });
});

describe("D10 Cloudflare Access in non-interactive / agent cf init", () => {
  it("preflights Zero Trust disabled, 403 permission, missing MCP domain, and foreign app before creating any resource", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    // 1. Zero Trust not enabled (default false)
    const noZt = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--mcp-domain",
      "mcp.example.com",
      "--access",
      "--yes",
    ]);
    expect(noZt.code).toBe(1);
    expect(noZt.stderr).toContain("Zero Trust is not enabled");
    expect(noZt.stderr).toContain("https://dash.cloudflare.com/?to=/:account/one");
    expect(fake.inventory()).toEqual([]);

    // 2. 403 missing Access permission
    fake.zeroTrustEnabled = true;
    fake.deny.add("/access/apps");
    const denied = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--mcp-domain",
      "mcp.example.com",
      "--access",
      "--yes",
    ]);
    expect(denied.code).toBe(1);
    expect(denied.stderr).toContain("Access: Apps and Policies");
    expect(fake.inventory()).toEqual([]);
    fake.deny.delete("/access/apps");

    // 3. No MCP Custom Domain on existing/new --name
    const noMcpDomain = await cf(fake, ["init", "--name", NAME, "--access", "--yes"]);
    expect(noMcpDomain.code).toBe(1);
    expect(noMcpDomain.stderr).toContain("requires an MCP Custom Domain");
    expect(fake.inventory()).toEqual([]);

    // 4. Foreign Access app already owns mcp.example.com (also blocks --dry-run)
    fake.accessApps.push({
      id: "app-foreign",
      name: "operator-manual-app",
      domain: "mcp.example.com",
      aud: "aud_foreign_123",
      type: "self_hosted",
      policies: [],
    });
    const foreign = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--mcp-domain",
      "mcp.example.com",
      "--access",
      "--dry-run",
      "--yes",
    ]);
    expect(foreign.code).toBe(1);
    expect(foreign.stderr).toContain('already covers "mcp.example.com"');
    expect(fake.inventory()).toEqual(["access mcp.example.com"]);
  });

  it("plans Cloudflare Access in --dry-run without creating anything", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = true;

    const res = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--mcp-domain",
      "mcp.example.com",
      "--access-allow",
      "@acme.com",
      "--dry-run",
      "--yes",
    ]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Cloudflare Access app (mcp.example.com)");
    expect(res.stdout).toContain("create self_hosted (Allow team, Allow Service Tokens)");
    expect(res.stdout).toContain(`set ACCESS_AUD on ${N.worker.mcp}`);
    expect(fake.accessApps).toEqual([]);
    expect(fake.inventory()).toEqual([]);
  });

  it("creates Self-hosted Access app, patches ACCESS_AUD preserving secrets/vars, verifies Access 302, and emits Service Token snippets", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = true;

    const res = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "events.example.com",
      "--mcp-domain",
      "mcp.example.com",
      "--access-allow",
      "@acme.com,alice@acme.com",
      "--yes",
      "--json",
    ]);
    expect(res.code).toBe(0);
    const body = JSON.parse(res.stdout) as {
      ok: boolean;
      urls: { ingest: string; mcp: string };
      access: {
        app_id: string;
        name: string;
        domain: string;
        aud: string;
        status: string;
        aud_set: boolean;
        policies: string[];
      };
      steps: { id: string; status: string }[];
      credentials: { write_key: string; mcp_token: string };
    };
    expect(body.ok).toBe(true);
    expect(body.urls).toEqual({
      ingest: "https://events.example.com",
      mcp: "https://mcp.example.com/mcp",
    });
    expect(body.access).toMatchObject({
      name: N.worker.mcp,
      domain: "mcp.example.com",
      status: "created",
      aud_set: true,
      policies: ["Allow team", "Allow Service Tokens"],
    });
    expect(body.steps.map((s) => s.id)).toEqual(
      expect.arrayContaining(["access_app", "access_aud", "access_verify"]),
    );
    // All existing MCP Worker secrets and plain vars MUST be preserved after PATCH /settings!
    const mcpWorker = fake.workers.get(N.worker.mcp);
    expect(mcpWorker?.workersDev).toBe(false);
    expect(Object.keys(mcpWorker?.secrets ?? {}).sort()).toEqual([
      "BASIN_ACCOUNT_ID",
      "BASIN_BUCKET",
      "BASIN_SQL_TOKEN",
      "MCP_AUTH_TOKENS",
    ]);
    const vars = (mcpWorker?.config.vars ?? {}) as Record<string, string>;
    expect(vars.ACCESS_AUD).toBe(body.access.aud);
    expect(vars.HAPSU_NAMESPACE).toBe("hapsu");
    expect(vars.MAX_SCAN_BYTES).toBe("200000000000");

    // Verify text output renders Access block and Service Token MCP snippets.
    const fake2 = new FakeCloudflare();
    fake2.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake2.zeroTrustEnabled = true;
    const textRes = await cf(fake2, [
      "init",
      "--name",
      NAME,
      "--ingest-domain",
      "events.example.com",
      "--mcp-domain",
      "mcp.example.com",
      "--access",
      "--yes",
    ]);
    expect(textRes.code).toBe(0);
    expect(textRes.stdout).toContain("Cloudflare Access:");
    expect(textRes.stdout).toContain("ACCESS_AUD");
    // Behind Access, "Connect an agent" points to the Access section, not the Bearer setup.
    expect(textRes.stdout).toContain(
      "  Connect an agent   https://kmsbernard.github.io/hapsu/operate/operations/#connecting-mcp-clients-behind-cloudflare-access\n",
    );
    // The MCP token note says how clients authenticate behind Access.
    expect(textRes.stdout).toMatch(
      /MCP token {3}\S+\n {14}\(shown only in this output: Hapsu stores no copy; keep it in a secret manager\.\n {15}Behind Cloudflare Access, clients authenticate with Access Service Tokens or Managed OAuth\.\)\n$/,
    );
  });

  it("can add Cloudflare Access to an already-complete instance (disabling lingering workers.dev) and is idempotent on re-run", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = true;

    // First deploy with --mcp-domain --keep-workers-dev (workers.dev still on).
    expect(
      (
        await cf(fake, [
          "init",
          "--name",
          NAME,
          "--mcp-domain",
          "mcp.example.com",
          "--keep-workers-dev",
          "--yes",
        ])
      ).code,
    ).toBe(0);
    expect(fake.workers.get(N.worker.mcp)?.workersDev).toBe(true);
    const beforeSecrets = { ...fake.workers.get(N.worker.mcp)?.secrets };

    // Add Access on the existing complete instance.
    const addAccess = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--access-allow",
      "@acme.com",
      "--yes",
      "--json",
    ]);
    expect(addAccess.code).toBe(0);
    const data = JSON.parse(addAccess.stdout) as {
      ok: boolean;
      status: string;
      access: { app_id: string; aud: string; status: string; aud_set: boolean };
    };
    expect(data.ok).toBe(true);
    expect(data.status).toBe("complete");
    expect(data.access.status).toBe("created");
    expect(data.access.aud_set).toBe(true);
    // workers.dev was automatically turned off to prevent bypassing Access!
    expect(fake.workers.get(N.worker.mcp)?.workersDev).toBe(false);
    expect(fake.workers.get(N.worker.mcp)?.secrets).toEqual(beforeSecrets);

    // Re-running with --access is idempotent: reports actual Cloudflare policies and skips no-op AUD step.
    const rerun = await cf(fake, ["init", "--name", NAME, "--access", "--yes", "--json"]);
    expect(rerun.code).toBe(0);
    const rerunData = JSON.parse(rerun.stdout) as {
      access: { app_id: string; status: string; policies: string[] };
      steps: { id: string; status: string }[];
    };
    expect(rerunData.access.app_id).toBe(data.access.app_id);
    expect(rerunData.access.status).toBe("exists");
    // Truthfully reports the existing app's policies from Cloudflare, not computed from --access alone (P1-3).
    expect(rerunData.access.policies).toEqual(["Allow team", "Allow Service Tokens"]);
    expect(rerunData.steps.find((s) => s.id === "access_aud")?.status).toBe("exists");
    expect(fake.accessApps).toHaveLength(1);

    // Passing --access-allow against an existing Access app fails closed rather than silently ignoring it (P1-3).
    const modify = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--access-allow",
      "@other.com",
      "--yes",
    ]);
    expect(modify.code).toBe(1);
    expect(modify.stderr).toContain("does not overwrite existing Access policies");
  });

  it("rolls back newly created Access app on PATCH failure (preserving credentials) and honors --teardown-on-failure (P2-4)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = true;

    const res = await cf(
      fake,
      [
        "init",
        "--name",
        NAME,
        "--mcp-domain",
        "mcp.example.com",
        "--access-allow",
        "@acme.com",
        "--yes",
        "--json",
      ],
      {
        fetch: async (input, init) => {
          const u =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.endsWith(`/workers/scripts/${N.worker.mcp}/settings`) && init?.method === "PATCH") {
            return Response.json(
              {
                success: false,
                result: null,
                errors: [{ code: 10000, message: "settings failed" }],
              },
              { status: 500 },
            );
          }
          return fake.fetch(input, init);
        },
      },
    );
    expect(res.code).toBe(1);
    const data = JSON.parse(res.stdout) as {
      ok: boolean;
      deployment_complete: boolean;
      verified: boolean;
      failed_step: string;
      error: string;
      credentials: { write_key: string; mcp_token: string };
      access?: { app_id: string; aud_set: boolean };
      torn_down: boolean;
    };
    expect(data.ok).toBe(false);
    expect(data.deployment_complete).toBe(true);
    expect(data.verified).toBe(true);
    expect(data.failed_step).toBe("cloudflare_access");
    expect(data.error).toContain("rolled back newly created Access app");
    expect(data.credentials.write_key).toMatch(/^hk_/);
    // Newly created app was rolled back so MCP is not locked without ACCESS_AUD.
    expect(data.access).toBeUndefined();
    expect(fake.accessApps).toEqual([]);
    expect(data.torn_down).toBe(false);

    // With --teardown-on-failure on a fresh deploy, everything including the Access app is torn down!
    const fake2 = new FakeCloudflare();
    fake2.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake2.zeroTrustEnabled = true;
    const tdRes = await cf(
      fake2,
      [
        "init",
        "--name",
        NAME,
        "--mcp-domain",
        "mcp.example.com",
        "--access",
        "--teardown-on-failure",
        "--yes",
        "--json",
      ],
      {
        fetch: async (input, init) => {
          const u =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.endsWith(`/workers/scripts/${N.worker.mcp}/settings`) && init?.method === "PATCH") {
            return Response.json(
              {
                success: false,
                result: null,
                errors: [{ code: 10000, message: "settings failed" }],
              },
              { status: 500 },
            );
          }
          return fake2.fetch(input, init);
        },
      },
    );
    expect(tdRes.code).toBe(1);
    const tdData = JSON.parse(tdRes.stdout) as { torn_down: boolean };
    expect(tdData.torn_down).toBe(true);
    expect(fake2.inventory()).toEqual([]);
  });
});

describe("D10 Cloudflare Access in guided interactive cf init", () => {
  it("guides Custom Domains -> Cloudflare Access end-to-end and updates MCP snippets", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = true;

    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: [
        "default", // project
        "", // standard quota
        "y", // confirm deployment
        "y", // attach Custom Domains
        "events.example.com", // ingest domain
        "mcp.example.com", // mcp domain
        "y", // disable workers.dev
        "y", // protect mcp.example.com with Cloudflare Access
        "@acme.com", // allowed email domain
      ],
    });
    expect(res.code).toBe(0);
    expect(fake.accessApps).toHaveLength(1);
    expect(fake.accessApps[0]?.name).toBe(N.worker.mcp);
    expect(res.stdout).toContain("Cloudflare Access:");
    expect(res.stdout).toContain("#connecting-mcp-clients-behind-cloudflare-access");
  });

  it("Ctrl+C during optional Access prompt skips Access without losing deployed credentials", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = true;

    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: [
        "default", // project
        "", // standard quota
        "y", // confirm deployment
        "y", // attach Custom Domains
        "events.example.com", // ingest domain
        "mcp.example.com", // mcp domain
        "y", // disable workers.dev
        CANCEL_ANSWER, // Ctrl+C at Cloudflare Access prompt
      ],
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Write key   hk_");
    expect(res.stderr).toContain("Cloudflare Access setup skipped");
    expect(fake.accessApps).toEqual([]);
  });
});

describe("D10 cf status, cf upgrade, and cf teardown with Cloudflare Access", () => {
  it("cf status shows Access row and Access-protected /healthz; cf upgrade succeeds against Access-protected MCP", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = true;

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
          "--access-allow",
          "@acme.com",
          "--yes",
        ])
      ).code,
    ).toBe(0);

    const stText = await cf(fake, ["status", "--name", NAME]);
    expect(stText.code).toBe(0);
    expect(stText.stdout).toContain("access");
    expect(stText.stdout).toContain("ACCESS_AUD matched");
    expect(stText.stdout).toContain("HTTP 302 (Access-protected)");
    // F9: the verdict states the statuses it saw; it never claims 200 for the Access challenge.
    expect(stText.stdout.trimEnd().split("\n").at(-1)).toBe(
      "Health: healthy (every resource present; ingest /healthz HTTP 200, mcp /healthz reachable (HTTP 302, Access))",
    );

    const stJson = await cf(fake, ["status", "--name", NAME, "--json"]);
    expect(stJson.code).toBe(0);
    const parsed = JSON.parse(stJson.stdout) as {
      access: { aud: string | null; readable: boolean; apps: { domain: string; aud: string }[] };
      workers: { mcp: { healthz: string } };
    };
    expect(parsed.access.readable).toBe(true);
    expect(parsed.access.apps).toHaveLength(1);
    expect(parsed.access.aud).toBe(parsed.access.apps[0]?.aud);
    expect(parsed.workers.mcp.healthz).toBe("HTTP 302 (Access-protected)");

    // cf upgrade must succeed when MCP returns 302 Access challenge!
    const up = await cf(fake, ["upgrade", "--name", NAME, "--json"]);
    expect(up.code).toBe(0);
    const upJson = JSON.parse(up.stdout) as {
      ok: boolean;
      verified: string[];
      health_skipped: string[];
    };
    expect(upJson.ok).toBe(true);
    expect(upJson.verified).toEqual(["ingest", "mcp", "jobs"]);
    expect(upJson.health_skipped).toEqual(["jobs"]);
  });

  it("service-token-only policy: init, status and upgrade accept the edge's 403 without a login redirect (issue #80 LC4)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = true;

    const init = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--mcp-domain",
      "mcp.example.com",
      "--access",
      "--yes",
      "--json",
    ]);
    expect(init.code).toBe(0);
    const { steps } = JSON.parse(init.stdout) as {
      steps: { id: string; status: string; detail?: string }[];
    };
    expect(steps.find((s) => s.id === "access_verify")).toMatchObject({
      status: "verified",
      detail: "HTTP 403 Access challenge",
    });
    const edge = await fake.fetch("https://mcp.example.com/mcp", { redirect: "manual" });
    expect(edge.status).toBe(403);
    expect(edge.headers.get("location")).toBeNull();

    const status = await cf(fake, ["status", "--name", NAME]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("HTTP 403 (Access-protected)");

    const upgrade = await cf(fake, ["upgrade", "--name", NAME, "--json"]);
    expect(upgrade.code).toBe(0);
  });

  it("cf teardown deletes instance Access app while preserving foreign Access apps, and warns if Access is unreadable", async () => {
    const fake = new FakeCloudflare();
    fake.seedForeign();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = true;
    fake.accessApps.push({
      id: "app-foreign",
      name: "hapsu-mcp-staging",
      domain: "mcp-staging.example.com",
      aud: "aud_foreign",
      type: "self_hosted",
      policies: [],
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
          "--access",
          "--yes",
        ])
      ).code,
    ).toBe(0);
    expect(fake.accessApps).toHaveLength(2);

    const td = await cf(fake, [
      "teardown",
      "--name",
      NAME,
      "--yes",
      "--allow-non-disposable",
      "--json",
    ]);
    expect(td.code).toBe(0);
    const tdData = JSON.parse(td.stdout) as { ok: boolean; deleted: string[]; leftovers: string[] };
    expect(tdData.ok).toBe(true);
    expect(tdData.leftovers).toEqual([]);
    expect(tdData.deleted.some((l) => l.includes("access") && l.includes("mcp.example.com"))).toBe(
      true,
    );
    expect(fake.accessApps.map((a) => a.name)).toEqual(["hapsu-mcp-staging"]);
    expect(fake.inventory()).toEqual(foreignInventory);

    // Warning when ACCESS_AUD is set on MCP Worker but teardown token lacks Access read permission.
    const fake2 = new FakeCloudflare();
    fake2.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake2.zeroTrustEnabled = true;
    expect(
      (
        await cf(fake2, [
          "init",
          "--name",
          NAME,
          "--mcp-domain",
          "mcp.example.com",
          "--access",
          "--yes",
        ])
      ).code,
    ).toBe(0);
    fake2.deny.add("/access/apps");
    const tdDenied = await cf(fake2, [
      "teardown",
      "--name",
      NAME,
      "--yes",
      "--allow-non-disposable",
    ]);
    expect(tdDenied.code).toBe(0);
    expect(tdDenied.stderr).toContain(
      "had ACCESS_AUD set, but Cloudflare Access applications could not be listed",
    );
    // Completion line must NOT claim "no ... Access application" when Access was unreadable (P2-3).
    expect(tdDenied.stdout).not.toContain("Access application");
  });

  it("discover() downgrades any /access/apps API error (500, 400, 401) so non-Access status/teardown never break (P1-2, P2-3)", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);

    for (const [status, body] of [
      [500, { success: false, result: null, errors: [{ code: 10000, message: "internal" }] }],
      [
        400,
        {
          success: false,
          result: null,
          errors: [{ code: 12130, message: "access.api.error.not_enabled" }],
        },
      ],
      [401, { success: false, result: null, errors: [{ code: 10000, message: "unauthorized" }] }],
    ] as const) {
      const st = await cf(fake, ["status", "--name", NAME, "--json"], {
        fetch: async (input, init) => {
          const u =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.includes("/access/apps")) return Response.json(body, { status });
          return fake.fetch(input, init);
        },
      });
      expect(st.code).toBe(0);
      const parsed = JSON.parse(st.stdout) as { access: { readable: boolean } };
      expect(parsed.access.readable).toBe(false);
    }

    // Teardown also succeeds and warns honestly when /access/apps returns 500.
    const td = await cf(
      fake,
      ["teardown", "--name", NAME, "--yes", "--allow-non-disposable", "--json"],
      {
        fetch: async (input, init) => {
          const u =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.includes("/access/apps")) {
            return Response.json(
              { success: false, result: null, errors: [{ code: 10000, message: "internal" }] },
              { status: 500 },
            );
          }
          return fake.fetch(input, init);
        },
      },
    );
    expect(td.code).toBe(0);
    const tdJson = JSON.parse(td.stdout) as {
      ok: boolean;
      access_checked: boolean;
      warnings: string[];
    };
    expect(tdJson.ok).toBe(true);
    expect(tdJson.access_checked).toBe(false);
    expect(
      tdJson.warnings.some((w) =>
        w.includes("Cloudflare Access applications could not be checked"),
      ),
    ).toBe(true);
  });

  it("detects wildcard and path-scoped foreign Access apps, validates challenge redirects, and preserves ACCESS_AUD on recovery redeploy (P2-1, P2-2, P2-6, P2-7)", async () => {
    // P2-7: reject spoofed redirect URL and mismatched kid
    expect(
      isAccessChallengeResponse(
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/?next=cloudflareaccess.com" },
        }),
      ),
    ).toBe(false);
    expect(
      isAccessChallengeResponse(
        new Response(null, {
          status: 302,
          headers: {
            location: "https://team.cloudflareaccess.com/cdn-cgi/access/login/x?kid=other",
          },
        }),
        "expected-aud",
      ),
    ).toBe(false);
    expect(
      isAccessChallengeResponse(
        new Response(null, {
          status: 302,
          headers: {
            location: "https://team.cloudflareaccess.com/cdn-cgi/access/login/x?kid=expected-aud",
          },
        }),
        "expected-aud",
      ),
    ).toBe(true);

    // P2-6: wildcard and path-scoped foreign apps are caught before deploy
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = true;
    fake.accessApps.push({
      id: "app-wild",
      name: "company-wildcard",
      domain: "*.example.com",
      aud: "aud_wild",
      type: "self_hosted",
      policies: [],
    });
    const wildRes = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--mcp-domain",
      "mcp.example.com",
      "--access",
      "--yes",
    ]);
    expect(wildRes.code).toBe(1);
    expect(wildRes.stderr).toContain("company-wildcard");
    fake.accessApps.length = 0;

    fake.accessApps.push({
      id: "app-path",
      name: "path-scoped",
      domain: "mcp.example.com/mcp",
      aud: "aud_path",
      type: "self_hosted",
      policies: [],
    });
    const pathRes = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--mcp-domain",
      "mcp.example.com",
      "--access",
      "--yes",
    ]);
    expect(pathRes.code).toBe(1);
    expect(pathRes.stderr).toContain("path-scoped");
    fake.accessApps.length = 0;

    // P2-1 + P2-2: deploy with Access, verify upgrade text says edge challenge only, then force
    // a recovery redeploy of MCP Worker and verify ACCESS_AUD is preserved and init succeeds!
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
          "--access",
          "--yes",
        ])
      ).code,
    ).toBe(0);
    const savedAud = (fake.workers.get(N.worker.mcp)?.config.vars as Record<string, string>)
      ?.ACCESS_AUD;
    expect(savedAud).toBeTruthy();

    const upText = await cf(fake, ["upgrade", "--name", NAME]);
    expect(upText.code).toBe(0);
    expect(upText.stdout).toContain("mcp (Access-protected: edge challenge only)");

    // Drop one MCP secret to force recovery redeploy of MCP Worker (workersComplete === false).
    const mcpW = fake.workers.get(N.worker.mcp);
    if (mcpW) delete mcpW.secrets.MCP_AUTH_TOKENS;
    const repair = await cf(fake, ["init", "--name", NAME, "--yes"]);
    expect(repair.code).toBe(0);
    expect(
      (fake.workers.get(N.worker.mcp)?.config.vars as Record<string, string>)?.ACCESS_AUD,
    ).toBe(savedAud);
  });

  it("includes Access edit permission in guided deploy token URL when --access flag is passed (P2-8)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = true;
    const opened: string[] = [];
    const res = await run(["init", "--name", NAME, "--mcp-domain", "mcp.example.com", "--access"], {
      env: {},
      interactive: true,
      fetch: fake.fetch,
      answers: [
        "y", // open browser for deploy token
        CANCEL_ANSWER, // cancel at password prompt
      ],
      cf: deps(fake, {
        openBrowser: async (u) => {
          opened.push(u);
          return true;
        },
      }),
    });
    expect(res.code).toBe(1);
    expect(opened).toHaveLength(1);
    const keys = JSON.parse(
      new URL(opened[0] as string).searchParams.get("permissionGroupKeys") ?? "[]",
    ) as { key: string; type: string }[];
    expect(keys).toContainEqual({ key: "access", type: "edit" });
    expect(res.stderr).toContain("Access: Apps and Policies");
  });

  it("switches Retry command from --access-allow to --access when the Access app remains after verify failure (P2-N1)", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = true;

    // Make /mcp return 200 instead of Access 302 so access_verify fails while app + ACCESS_AUD remain.
    const res = await cf(
      fake,
      [
        "init",
        "--name",
        NAME,
        "--mcp-domain",
        "mcp.example.com",
        "--access-allow",
        "@acme.com",
        "--verify-timeout",
        "0",
        "--yes",
      ],
      {
        fetch: async (input, init) => {
          const u =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u === "https://mcp.example.com/mcp")
            return new Response("not yet protected", { status: 200 });
          return fake.fetch(input, init);
        },
      },
    );
    expect(res.code).toBe(1);
    expect(fake.accessApps).toHaveLength(1);
    // The core deploy is complete: the retry is hapsu cf-access enable, without --allow once
    // the app exists.
    expect(res.stderr).toContain(
      `Retry with: hapsu cf-access enable --name ${NAME} --verify-timeout 0\n`,
    );
    expect(res.stderr).not.toContain("Retry with: hapsu init");

    // Re-running with `--access` succeeds!
    const retry = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--mcp-domain",
      "mcp.example.com",
      "--access",
      "--yes",
    ]);
    expect(retry.code).toBe(0);
  });
});

describe("Access API error payloads", () => {
  // Exact body of POST /access/apps with a token that can list Access apps but not create them
  // (live 2026-12-09, issue #80 LC4): the text is in `error`, there is no `message`.
  it("keeps the `error` text when Cloudflare sends no `message`", async () => {
    const api = new CloudflareApi(DEPLOY_TOKEN, CF_ACCOUNT, async () =>
      Response.json(
        { success: false, errors: [{ code: 1010, error: "auth.forbidden" }] },
        { status: 403 },
      ),
    );
    await expect(
      api.createAccessApp({
        name: N.worker.mcp,
        domain: "mcp.example.com",
        policies: buildAccessPolicies([]),
      }),
    ).rejects.toMatchObject({
      status: 403,
      codes: [1010],
      message: expect.stringMatching(
        /HTTP 403: 1010 auth\.forbidden.*Access: Apps and Policies > Edit/,
      ),
    });
    // The generic formatter reads the same field.
    await expect(api.listAccessApps()).rejects.toThrow(/HTTP 403 \(1010 auth\.forbidden\)/);
  });
});

describe("empty Access list from a token without Access permission (issue #188)", () => {
  const INIT = ["init", "--name", NAME, "--mcp-domain", "mcp.example.com", "--access", "--yes"];

  function zeroTrustAccount(): FakeCloudflare {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = true;
    return fake;
  }

  function apiAnswering(policy: { status: number; body: unknown }, requested: string[] = []) {
    return new CloudflareApi(
      DEPLOY_TOKEN,
      CF_ACCOUNT,
      async (input) => {
        const path = new URL(String(input)).pathname;
        requested.push(path.slice(path.indexOf("/access/")));
        return path.endsWith("/access/apps")
          ? Response.json({ success: true, result: [] })
          : Response.json(policy.body, { status: policy.status });
      },
      { maxAttempts: 1 },
    );
  }

  const failure = (code: number, message: string) => ({
    success: false,
    result: null,
    errors: [{ code, message }],
  });

  it("trusts an empty list only when reading a missing policy answers 404 or 200", async () => {
    const requested: string[] = [];
    await expect(
      apiAnswering(
        { status: 404, body: failure(12135, "access.api.error.not_found") },
        requested,
      ).listAccessApps(),
    ).resolves.toEqual([]);
    expect(requested).toEqual([
      "/access/apps",
      "/access/policies/00000000-0000-0000-0000-000000000000",
    ]);
    await expect(
      apiAnswering({ status: 200, body: { success: true, result: {} } }).listAccessApps(),
    ).resolves.toEqual([]);
  });

  it.each([
    [403, { success: false, errors: [{ code: 1010, error: "auth.forbidden" }] }, "1010"],
    [403, failure(10000, "Authentication error"), "10000"],
    [401, failure(10000, "Authentication error"), "10000"],
  ])("rejects an empty list when the policy read answers %i", async (status, body, code) => {
    await expect(apiAnswering({ status, body }).listAccessApps()).rejects.toMatchObject({
      status,
      codes: [Number(code)],
      message: expect.stringMatching(
        new RegExp(`HTTP ${status}: ${code} .*Access: Apps and Policies > Edit`),
      ),
    });
  });

  const html = (status: number) => () =>
    new Response("<html>blocked</html>", { status, headers: { "content-type": "text/html" } });
  const unrecognized: [string, () => Response][] = [
    ["404 HTML", html(404)],
    ["200 HTML", html(200)],
    [
      "404 with another error code",
      () => Response.json(failure(10000, "Not found"), { status: 404 }),
    ],
    ["404 with an empty body", () => new Response(null, { status: 404 })],
    [
      "404 without success: false",
      () => Response.json({ errors: [{ code: 12135 }] }, { status: 404 }),
    ],
    [
      "404 with errors that are not a list",
      () => Response.json({ success: false, errors: {} }, { status: 404 }),
    ],
    ["200 JSON null", () => Response.json(null)],
    ["200 without success", () => Response.json({ result: {} })],
  ];

  it("accepts the not-found message without the code", async () => {
    await expect(
      apiAnswering({
        status: 404,
        body: failure(1, "access.api.error.not_found"),
      }).listAccessApps(),
    ).resolves.toEqual([]);
  });

  it.each(unrecognized)(
    "does not take an unrecognized policy read as proof: %s",
    async (_l, read) => {
      const fake = zeroTrustAccount();
      fake.accessPolicyRead = read;
      const status = read().status;

      for (const extra of [["--dry-run"], []]) {
        const res = await cf(fake, [...INIT, ...extra]);
        expect(res.code).toBe(1);
        expect(res.stderr).toContain("Cloudflare Access preflight");
        expect(res.stderr).toContain("could not be confirmed");
        expect(res.stderr).toContain(`HTTP ${status}`);
        expect(fake.inventory()).toEqual([]);
        expect(fake.api.filter((a) => a.method !== "GET")).toEqual([]);
      }

      expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);
      const st = await cf(fake, ["status", "--name", NAME]);
      expect(st.code).toBe(0);
      expect(st.stdout).toContain("Access apps  could not be checked (");
      const td = await cf(fake, ["teardown", "--name", NAME, "--yes", "--allow-non-disposable"]);
      expect(td.code).toBe(0);
      expect(td.stderr).toContain("Cloudflare Access applications could not be checked");
    },
  );

  it("teardown does not ask for manual Access cleanup when Zero Trust is not set up", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);
    const td = await cf(fake, [
      "teardown",
      "--name",
      NAME,
      "--yes",
      "--allow-non-disposable",
      "--json",
    ]);
    expect(td.code).toBe(0);
    expect(JSON.parse(td.stdout)).toMatchObject({ ok: true, access_checked: false, warnings: [] });
  });

  it("rejects an empty list when the policy read fails, or reports Zero Trust as not set up", async () => {
    await expect(
      apiAnswering({ status: 500, body: failure(10001, "internal") }).listAccessApps(),
    ).rejects.toMatchObject({ status: 500 });
    await expect(
      apiAnswering({ status: 502, body: { success: false, errors: {} } }).listAccessApps(),
    ).rejects.toMatchObject({ name: "ApiError", status: 502 });
    await expect(
      apiAnswering({
        status: 404,
        body: failure(11021, "access.api.error.organization_not_found"),
      }).listAccessApps(),
    ).rejects.toThrow(/organization_not_found/);
  });

  it.each([[["--dry-run"]], [[]]])(
    "init --access %j stops before creating anything, with or without a hidden conflict",
    async (extra) => {
      for (const hidden of [true, false]) {
        const fake = zeroTrustAccount();
        fake.accessPermission = false;
        if (hidden) {
          fake.accessApps.push({
            id: "app-foreign",
            name: "operator-manual-app",
            domain: "mcp.example.com",
            aud: "aud_foreign_123",
            type: "self_hosted",
            policies: [],
          });
        }
        const before = fake.inventory();
        const res = await cf(fake, [...INIT, ...extra]);
        expect(res.code).toBe(1);
        expect(res.stderr).toContain("Cloudflare Access preflight");
        expect(res.stderr).toContain("Access: Apps and Policies > Edit");
        expect(res.stderr).toContain('covers "mcp.example.com" cannot be ruled out');
        expect(fake.inventory()).toEqual(before);
        expect(fake.calls.some((c) => c.args[0] === "deploy")).toBe(false);
        expect(fake.api.filter((a) => a.method !== "GET")).toEqual([]);
      }
    },
  );

  it("init --access works with zero applications and the documented permission only", async () => {
    const fake = zeroTrustAccount();
    expect((await cf(fake, INIT)).code).toBe(0);
    expect(fake.accessApps).toHaveLength(1);
    // This endpoint answers 403 to a correctly scoped token, so nothing may depend on it.
    expect(fake.api.some((a) => a.path.includes("/access/organizations"))).toBe(false);
  });

  it("guided init offers the permission fix instead of planning Access on an unread list", async () => {
    const fake = zeroTrustAccount();
    fake.accessPermission = false;
    const opened: string[] = [];
    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: [
        "default",
        "",
        "y",
        "y", // attach Custom Domains
        "events.example.com",
        "mcp.example.com",
        "y", // disable workers.dev
        "y", // fix the Access permission
        "1", // open API Tokens
        "@acme.com",
      ],
      deps: {
        openBrowser: async (url) => {
          opened.push(url);
          fake.accessPermission = true;
          return true;
        },
      },
    });
    expect(res.code).toBe(0);
    expect(opened).toEqual([`https://dash.cloudflare.com/${CF_ACCOUNT}/api-tokens`]);
    expect(fake.accessApps).toHaveLength(1);
  });

  it("status reports Access as not checked, and stays quiet when Zero Trust is off", async () => {
    const fake = zeroTrustAccount();
    expect((await cf(fake, INIT)).code).toBe(0);
    fake.accessPermission = false;
    const text = await cf(fake, ["status", "--name", NAME]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("Access apps not readable with this token");
    expect(text.stdout).not.toContain("external Access app");
    expect(text.stdout).toMatch(/Access apps {2}could not be checked \(.*Apps and Policies > Edit/);
    const json = await cf(fake, ["status", "--name", NAME, "--json"]);
    expect(JSON.parse(json.stdout).access).toMatchObject({
      readable: false,
      read_error: expect.stringContaining("1010 auth.forbidden"),
      apps: [],
    });

    const plain = new FakeCloudflare();
    expect((await cf(plain, ["init", "--name", NAME, "--yes"])).code).toBe(0);
    const off = await cf(plain, ["status", "--name", NAME]);
    expect(off.code).toBe(0);
    expect(off.stdout).not.toContain("could not be checked");
    plain.zeroTrustEnabled = true;
    const empty = await cf(plain, ["status", "--name", NAME, "--json"]);
    expect(JSON.parse(empty.stdout).access).toEqual({ aud: null, readable: true, apps: [] });
  });

  it("teardown warns that the Access application may remain, in every outcome", async () => {
    const fake = zeroTrustAccount();
    expect((await cf(fake, INIT)).code).toBe(0);
    fake.accessPermission = false;
    const base = ["teardown", "--name", NAME];

    const dry = await cf(fake, [...base, "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.stderr).toContain("Cloudflare Access applications could not be listed");

    const real = await cf(fake, [...base, "--yes", "--allow-non-disposable", "--json"]);
    expect(real.code).toBe(0);
    const body = JSON.parse(real.stdout);
    expect(body).toMatchObject({ ok: true, access_checked: false });
    expect(body.warnings.join("\n")).toContain("delete any Access app for this instance manually");
    expect(fake.inventory()).toEqual(["access mcp.example.com"]);

    // Everything but the application is gone now: "nothing exists" must not cover for it.
    const again = await cf(fake, [...base, "--yes", "--allow-non-disposable", "--json"]);
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout)).toMatchObject({
      ok: true,
      deleted: [],
      access_checked: false,
      warnings: [expect.stringContaining("could not be checked")],
    });

    fake.accessPermission = true;
    const fixed = await cf(fake, [...base, "--yes", "--allow-non-disposable", "--json"]);
    // With the permission it is visible again, but no ownership marker is left to prove it is
    // ours, so it is refused: the warning is right to ask for manual deletion.
    expect(fixed.code).toBe(1);
    expect(JSON.parse(fixed.stdout).found).toEqual([
      expect.stringContaining("mcp.example.com (hapsu-d10abc123-mcp)"),
    ]);
  });
});

describe("Cloudflare Access Managed OAuth 401 (issue #192)", () => {
  const HOST = "mcp.example.com";
  const PREFIX = "/.well-known/cloudflare-access-protected-resource";
  const META = `https://${HOST}${PREFIX}/healthz`;
  /** The `WWW-Authenticate` form observed live on 2026-12-10. */
  const MANAGED = `Bearer realm="OAuth", error="invalid_token", error_description="Missing, or invalid", resource_metadata="${META}"`;
  const WORKER = 'Bearer realm="hapsu-mcp"';
  const unauthorized = (header?: string) =>
    new Response(null, {
      status: 401,
      headers: header === undefined ? {} : { "www-authenticate": header },
    });
  const meta = (url: string) => `Bearer realm="OAuth", resource_metadata="${url}"`;

  it.each([
    ["the observed header", MANAGED],
    ["the /mcp path", meta(`https://${HOST}${PREFIX}/mcp`)],
    ["the metadata path without a suffix", meta(`https://${HOST}${PREFIX}`)],
    ["an uppercase host", meta(`https://MCP.Example.COM${PREFIX}/mcp`)],
    ["the default port", meta(`https://${HOST}:443${PREFIX}/mcp`)],
    ["scheme and parameter names in another case", `bEARER Resource_Metadata="${META}"`],
    ["spaces around =", `Bearer resource_metadata = "${META}"`],
    ["quoted-pair escapes", meta(META.replaceAll("/", "\\/"))],
    ["a second challenge after Basic", `Basic realm="a, b", ${MANAGED}`],
    ["a challenge before a token68 one", `${MANAGED}, Negotiate YWJj==`],
    ["a challenge after a token68 one", `Negotiate YWJj==, ${MANAGED}`],
    ["a challenge after a token68 one of the same scheme", `Bearer YWJj, ${MANAGED}`],
    ["an empty list element before the parameter", `Bearer , resource_metadata="${META}"`],
  ])("accepts %s", (_name, header) => {
    expect(isAccessChallengeResponse(unauthorized(header), undefined, HOST)).toBe(true);
    expect(isAccessChallengeResponse(unauthorized(header), "any-aud", HOST.toUpperCase())).toBe(
      true,
    );
    expect(isAccessChallengeResponse(unauthorized(header))).toBe(true);
  });

  it.each([
    ["the MCP Worker's own 401", WORKER],
    [
      "the MCP Worker's 401 for a wrong token",
      `${WORKER}, error="invalid_token", error_description="The access token is not valid"`,
    ],
    ["the MCP Worker's realm next to an Access URL", `${WORKER}, resource_metadata="${META}"`],
    ["the MCP Worker's challenge next to an Access one", `${WORKER}, ${MANAGED}`],
    ["no WWW-Authenticate", undefined],
    ["an empty WWW-Authenticate", ""],
    ["the Access realm without resource_metadata", 'Bearer realm="OAuth", error="invalid_token"'],
    ["an empty resource_metadata", meta("")],
    ["another well-known path", meta(`https://${HOST}/.well-known/oauth-protected-resource/mcp`)],
    ["a path that only shares the prefix text", meta(`https://${HOST}${PREFIX}-x/mcp`)],
    ["the Access path below another path", meta(`https://${HOST}/x${PREFIX}/mcp`)],
    ["the Access path in the query", meta(`https://${HOST}/?x=${PREFIX}/mcp`)],
    ["dot segments leaving the Access path", meta(`https://${HOST}${PREFIX}/../x`)],
    ["http", meta(`http://${HOST}${PREFIX}/mcp`)],
    ["an invalid URL", meta("https://")],
    ["a relative URL", meta(`${PREFIX}/mcp`)],
    ["userinfo in the URL", meta(`https://user:pw@${HOST}${PREFIX}/mcp`)],
    ["another scheme", `Basic realm="OAuth", resource_metadata="${META}"`],
    [
      "the parameter on a Basic challenge after Bearer",
      `Bearer, Basic resource_metadata="${META}"`,
    ],
    ["the parameter inside another quoted value", `Bearer realm="resource_metadata=${META}"`],
    ["a similarly named parameter", `Bearer x_resource_metadata="${META}"`],
    ["no scheme", `resource_metadata="${META}"`],
    ["an unclosed quote", `Bearer resource_metadata="${META}`],
    ["a missing opening quote", `Bearer resource_metadata=${META}"`],
    ["single quotes", `Bearer resource_metadata='${META}'`],
    ["an unquoted URL", `Bearer resource_metadata=${META}`],
    ["text after the closing quote", `Bearer resource_metadata="${META}"x`],
    ["a missing comma", `Bearer realm="OAuth" resource_metadata="${META}"`],
    ["a repeated parameter", `${MANAGED}, resource_metadata="${META}"`],
    ["the parameter after a token68 value", `Bearer YWJj, resource_metadata="${META}"`],
    ["the parameter after a padded token68 value", `Bearer YWJj==, resource_metadata="${META}"`],
    [
      "the parameter after a token68 value and an empty list element",
      `Bearer YWJj==, , resource_metadata="${META}"`,
    ],
    [
      "the parameter later in a list after a token68 value",
      `Bearer YWJj==, realm="OAuth", resource_metadata="${META}"`,
    ],
    [
      "the parameter after a token68 challenge that follows one with parameters",
      `Bearer realm="OAuth", Bearer YWJj==, resource_metadata="${META}"`,
    ],
    [
      "a token68 value with a parameter, next to an Access challenge",
      `Negotiate YWJj==, realm="x", ${MANAGED}`,
    ],
    ["a token68 value after a parameter", `Bearer resource_metadata="${META}", YWJj==`],
  ])("rejects %s", (_name, header) => {
    expect(isAccessChallengeResponse(unauthorized(header), undefined, HOST)).toBe(false);
    expect(isAccessChallengeResponse(unauthorized(header))).toBe(false);
  });

  it.each([
    `https://evil.example${PREFIX}/mcp`,
    `https://${HOST}.evil.example${PREFIX}/mcp`,
    `https://x.${HOST}${PREFIX}/mcp`,
    `https://${HOST}:8443${PREFIX}/mcp`,
  ])("rejects metadata on another host than the probed one: %s", (url) => {
    expect(isAccessChallengeResponse(unauthorized(meta(url)), undefined, HOST)).toBe(false);
  });

  it("verifyHealth accepts the Access 401 only for an Access-protected app on the probed host", async () => {
    const check = (header: string, base: string, accessProtected: boolean) =>
      verifyHealth(fakeIo({ fetch: async () => unauthorized(header) }).io, "mcp", base, 0, {
        accessProtected,
      });
    await expect(check(MANAGED, `https://${HOST}`, true)).resolves.toBeUndefined();
    for (const [header, base, accessProtected] of [
      [MANAGED, `https://${HOST}`, false],
      [MANAGED, "https://other.example.com", true],
      [WORKER, `https://${HOST}`, true],
    ] as const) {
      await expect(check(header, base, accessProtected)).rejects.toThrow("mcp /healthz: HTTP 401");
    }
  });

  const ACCESS_INIT = ["init", "--name", NAME, "--mcp-domain", HOST, "--access-allow", "@acme.com"];

  async function managedOAuthInstance(): Promise<FakeCloudflare> {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = true;
    expect((await cf(fake, [...ACCESS_INIT, "--yes"])).code).toBe(0);
    const app = fake.accessApps[0];
    if (!app) throw new Error("init created no Access app");
    app.oauth_configuration = { enabled: true };
    const edge = await fake.fetch(`https://${HOST}/healthz`, { redirect: "manual" });
    expect(edge.status).toBe(401);
    return fake;
  }

  /** The fake account, with the MCP host answering every request with the Worker's own 401. */
  const workerAnswers =
    (fake: FakeCloudflare): typeof fetch =>
    async (input, init) =>
      new URL(input instanceof Request ? input.url : String(input)).hostname === HOST
        ? unauthorized(WORKER)
        : fake.fetch(input, init);

  async function mcpHealth(fake: FakeCloudflare, options: FakeIoOptions = {}): Promise<string> {
    const res = await cf(fake, ["status", "--name", NAME, "--json"], options);
    return (JSON.parse(res.stdout) as { workers: { mcp: { healthz: string } } }).workers.mcp
      .healthz;
  }

  it("hapsu status reports Access-protected, but not for the MCP Worker's own 401", async () => {
    const fake = await managedOAuthInstance();
    const text = await cf(fake, ["status", "--name", NAME]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("/healthz HTTP 401 (Access-protected)");
    expect(await mcpHealth(fake)).toBe("HTTP 401 (Access-protected)");

    expect(await mcpHealth(fake, { fetch: workerAnswers(fake) })).toBe("HTTP 401");
  });

  it("hapsu upgrade succeeds, but fails on the MCP Worker's own 401", async () => {
    const fake = await managedOAuthInstance();
    const ok = await cf(fake, ["upgrade", "--name", NAME]);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain("mcp (Access-protected: edge challenge only)");

    const bad = await cf(fake, ["upgrade", "--name", NAME], { fetch: workerAnswers(fake) });
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("mcp /healthz: HTTP 401");
  });

  // A complete instance without flags is left alone; these are the repeated runs that verify.
  it.each([
    [
      "that redeploys the MCP Worker",
      (fake: FakeCloudflare) => {
        delete fake.workers.get(N.worker.mcp)?.secrets.MCP_AUTH_TOKENS;
      },
    ],
    [
      "that keeps the Workers",
      (fake: FakeCloudflare) => {
        const catalog = fake.catalogs.get(N.bucket);
        if (catalog) catalog.snapshot = "disabled";
      },
    ],
  ])(
    "repeated hapsu init %s succeeds, but fails on the MCP Worker's own 401",
    async (_n, damage) => {
      const argv = ["init", "--name", NAME, "--yes"];
      const fake = await managedOAuthInstance();
      damage(fake);
      const ok = await cf(fake, argv);
      expect(ok.code).toBe(0);
      expect(ok.stdout + ok.stderr).toContain("mcp /healthz (Access-protected)");

      damage(fake);
      const bad = await cf(fake, argv, { fetch: workerAnswers(fake) });
      expect(bad.code).toBe(1);
      expect(bad.stderr).toContain("mcp /healthz: HTTP 401");
    },
  );

  it("the Access step of a repeated init reports the 401 challenge, and refuses the Worker's", async () => {
    const fake = await managedOAuthInstance();
    const argv = ["init", "--name", NAME, "--access", "--yes", "--json"];
    const ok = await cf(fake, argv);
    expect(ok.code).toBe(0);
    const { steps } = JSON.parse(ok.stdout) as { steps: { id: string; detail?: string }[] };
    expect(steps.find((s) => s.id === "access_verify")).toMatchObject({
      status: "verified",
      detail: "HTTP 401 Access challenge",
    });

    const bad = await cf(fake, argv, { fetch: workerAnswers(fake) });
    expect(bad.code).toBe(1);
    expect(bad.stdout + bad.stderr).toContain("expected Cloudflare Access challenge");
  });
});
