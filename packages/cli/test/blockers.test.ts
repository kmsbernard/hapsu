import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ApiError,
  CloudflareApi,
  extractEnvelopeErrorCodes,
  hasWorkersPaidSubscription,
  ZERO_TRUST_DASHBOARD_URL,
} from "../src/cf/api.ts";
import {
  accountDashboardLinks,
  buildPreflightBlocker,
  classifyProbeError,
  classifyStepFailure,
  dataTokenTemplateUrl,
  dnsRecordsLinks,
  extractCodesFromText,
  isAccountStateBlocker,
  tokenEditLinks,
  toRemediationJson,
  zeroTrustLinks,
} from "../src/cf/blockers.ts";
import {
  checkDataToken,
  checkDeployToken,
  checkDeployTokenDetailed,
  checkSqlToken,
  checkWorkersPaidPlan,
  checkWorkersSubdomain,
  formatChecks,
  preflight,
  probeSinglePath,
  probeWorkersPaidPlan,
  probeWorkersSubdomain,
  resolveTokens,
  verifyTokenDetailed,
} from "../src/cf/context.ts";
import {
  CF_ACCOUNT,
  DATA_TOKEN,
  DEPLOY_TOKEN,
  FakeCloudflare,
  SQL_TOKEN,
} from "./fake-cloudflare.ts";

describe("Stage 1: blockers & dashboard URLs", () => {
  it("keeps displayUrl account-free (:account) while targeting accountId in browserUrl", () => {
    const links = accountDashboardLinks("workers/plans", CF_ACCOUNT);
    expect(links.displayUrl).toBe("https://dash.cloudflare.com/?to=/:account/workers/plans");
    expect(links.browserUrl).toBe(`https://dash.cloudflare.com/${CF_ACCOUNT}/workers/plans`);
    expect(links.displayUrl).not.toContain(CF_ACCOUNT);

    const dns = dnsRecordsLinks("example.com", CF_ACCOUNT);
    expect(dns.displayUrl).toBe(
      "https://dash.cloudflare.com/?to=/:account/example.com/dns/records",
    );
    expect(dns.browserUrl).toBe(
      `https://dash.cloudflare.com/${CF_ACCOUNT}/example.com/dns/records`,
    );

    const zt = zeroTrustLinks(CF_ACCOUNT);
    expect(zt.displayUrl).toBe("https://dash.cloudflare.com/?to=/:account/one");
    expect(zt.browserUrl).toBe(`https://dash.cloudflare.com/${CF_ACCOUNT}/one`);
    expect(ZERO_TRUST_DASHBOARD_URL).toBe("https://dash.cloudflare.com/?to=/:account/one");

    expect(tokenEditLinks("account", CF_ACCOUNT).displayUrl).toBe(
      "https://dash.cloudflare.com/?to=/:account/api-tokens",
    );
    expect(tokenEditLinks("user", CF_ACCOUNT)).toEqual({
      displayUrl: "https://dash.cloudflare.com/profile/api-tokens",
      browserUrl: "https://dash.cloudflare.com/profile/api-tokens",
    });
  });

  it("data token fixes name both accepted tokens and label the R2 page link as the R2 Admin option", () => {
    const invalid = buildPreflightBlocker("data_token_invalid", { accountId: CF_ACCOUNT });
    const rejected = classifyStepFailure({
      stepId: "sink_events",
      stepLabel: "create events sink",
      output: "catalog token invalid",
      accountId: CF_ACCOUNT,
    });
    expect(rejected.code).toBe("data_token_write_denied");
    for (const blocker of [invalid, rejected]) {
      const steps = blocker.steps.join("\n");
      expect(steps).toContain(dataTokenTemplateUrl());
      expect(steps).toContain(
        "Workers R2 Storage Write, Workers R2 Data Catalog Write and Workers R2 SQL Read",
      );
      expect(steps).toMatch(/existing R2 Admin Read & Write token.*R2 > Manage R2 API Tokens/);
      expect(blocker.displayUrl).toBe("https://dash.cloudflare.com/?to=/:account/r2/api-tokens");
    }
  });

  it("toRemediationJson never exposes raw accountId or interactive-only prompts", () => {
    const blocker = buildPreflightBlocker("workers_paid_required", {
      accountId: CF_ACCOUNT,
      accountName: "Acme Corp",
    });
    const json = toRemediationJson(blocker);
    expect(json.code).toBe("workers_paid_required");
    expect(json.url).toBe("https://dash.cloudflare.com/?to=/:account/workers/plans");
    expect(json.fix).not.toMatch(/Return here|select '/i);
    expect(JSON.stringify(json)).not.toContain(CF_ACCOUNT);
  });

  it("classifies preflight probe failures accurately without conflating R2 10042 or 5xx with permissions", () => {
    expect(
      classifyProbeError({
        probePath: "/r2/buckets?per_page=1",
        status: 403,
        codes: [10042],
        message: "10042 Please enable R2 through the Cloudflare Dashboard.",
      }),
    ).toBe("r2_not_enabled");

    expect(
      classifyProbeError({
        probePath: "/workers/scripts",
        status: 403,
        codes: [10034],
        message: "10034 Please verify your email address",
      }),
    ).toBe("email_unverified");

    expect(
      classifyProbeError({
        probePath: "/pipelines/v1/streams?per_page=1",
        status: 403,
        codes: [10000],
        message: "10000 Authentication error",
      }),
    ).toBe("deploy_token_invalid");

    // 5xx / 429 return undefined (never falsely mapped to token_invalid).
    expect(
      classifyProbeError({
        probePath: "/r2/buckets?per_page=1",
        status: 503,
        codes: [],
        message: "Service Unavailable",
        authBlocker: "data_token_invalid",
      }),
    ).toBeUndefined();
  });

  it("classifies the Free-account Containers 401/1000 as Workers Paid, row by row", () => {
    const paidText =
      '1000 {"error":"Unauthorized: You do not have access to Cloudflare Containers. Deploying containers requires the Workers Paid plan. Upgrade your plan at https://dash.cloudflare.com/?to=/:account/workers/plans"}';
    const rows: [string, number, number[], string, string | undefined][] = [
      ["/containers/applications", 401, [1000], paidText, "workers_paid_required"],
      ["/containers/applications", 401, [1000], "1000 Unauthorized", "deploy_token_invalid"],
      ["/containers/applications", 401, [10000], paidText, "deploy_token_invalid"],
      ["/containers/applications", 403, [1000], paidText, "deploy_token_invalid"],
      ["/pipelines/v1/streams?per_page=1", 401, [1000], paidText, "deploy_token_invalid"],
      [
        "/r2/buckets?per_page=1",
        403,
        [10042],
        "10042 Please enable R2 through the Cloudflare Dashboard.",
        "r2_not_enabled",
      ],
    ];
    for (const [probePath, status, codes, message, expected] of rows) {
      expect(classifyProbeError({ probePath, status, codes, message }), probePath).toBe(expected);
    }
    for (const code of ["r2_not_enabled", "email_unverified", "workers_paid_required"] as const) {
      expect(isAccountStateBlocker(code)).toBe(true);
    }
    for (const code of ["deploy_token_invalid", "env_token_missing_perm", undefined] as const) {
      expect(isAccountStateBlocker(code)).toBe(false);
    }
  });

  it("classifies step failures from full unredacted output across all blocker types", () => {
    expect(extractCodesFromText("ERROR [code: 10042] something [code: 10000]")).toEqual([
      10042, 10000,
    ]);

    const noisyTail = Array.from({ length: 30 }, (_, i) => `log line ${i}`).join("\n");
    const r2 = classifyStepFailure({
      stepId: "bucket",
      stepLabel: "create R2 bucket",
      output: `✘ [ERROR] Please enable R2 through the Cloudflare Dashboard. [code: 10042]\n${noisyTail}`,
      accountId: CF_ACCOUNT,
    });
    expect(r2.code).toBe("r2_not_enabled");
    expect(r2.pollable).toBe(true);

    const email = classifyStepFailure({
      stepId: "deploy_ingest",
      stepLabel: "deploy Worker ingest",
      output: "✘ [ERROR] Verify your email address before deploying [code: 10034]",
    });
    expect(email.code).toBe("email_unverified");

    const subdomain = classifyStepFailure({
      stepId: "deploy_ingest",
      stepLabel: "deploy Worker ingest",
      output: "✘ [ERROR] You need a workers.dev subdomain [code: 10063]",
    });
    expect(subdomain.code).toBe("workers_dev_unregistered");
    expect(subdomain.mode).toBe("cli_direct");

    const paid = classifyStepFailure({
      stepId: "stream_events",
      stepLabel: "create stream for events",
      output: "✘ [ERROR] Pipelines requires a Workers Paid plan",
      accountId: CF_ACCOUNT,
    });
    expect(paid.code).toBe("deploy_paid_plan_required");
    expect(paid.entitlementLag).toBeUndefined();

    const paidLag = classifyStepFailure({
      stepId: "stream_events",
      stepLabel: "create stream for events",
      output: "✘ [ERROR] Pipelines requires a Workers Paid plan",
      upgradedPaidInSession: true,
    });
    expect(paidLag.code).toBe("deploy_paid_plan_required");
    expect(paidLag.entitlementLag).toBe(true);
    expect(paidLag.mode).toBe("retry");

    const limit = classifyStepFailure({
      stepId: "bucket",
      stepLabel: "create R2 bucket",
      output: "✘ [ERROR] Maximum number of buckets exceeded",
    });
    expect(limit.code).toBe("account_limit_reached");

    // Step ID alone does NOT force data_token_write_denied on generic 403 — marks ambiguousToken!
    const generic403OnSink = classifyStepFailure({
      stepId: "sink_events",
      stepLabel: "create sink for events",
      output: "✘ [ERROR] Authentication error [code: 10000] HTTP 403",
      tokenScope: "user",
    });
    expect(generic403OnSink.code).toBe("deploy_write_perm_denied");
    expect(generic403OnSink.ambiguousToken).toBe(true);
    expect(generic403OnSink.displayUrl).toBe("https://dash.cloudflare.com/profile/api-tokens");

    // Explicit catalog/R2 token error DOES classify as data_token_write_denied.
    const dataTokenErr = classifyStepFailure({
      stepId: "compaction",
      stepLabel: "enable compaction",
      output: "✘ [ERROR] Invalid catalog token provided",
    });
    expect(dataTokenErr.code).toBe("data_token_write_denied");

    const dockerNotRunning = classifyStepFailure({
      stepId: "deploy_cleanup",
      stepLabel: "deploy Worker cleanup",
      output:
        "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
    });
    expect(dockerNotRunning.code).toBe("docker_not_running");
    expect(dockerNotRunning.mode).toBe("local_autopoll");
    expect(toRemediationJson(dockerNotRunning, "hapsu-t1-abc123").fix).toContain(
      "hapsu init --name hapsu-t1-abc123",
    );
    expect(toRemediationJson(dockerNotRunning, "hapsu-t1-abc123").fix).not.toContain("<instance>");

    const unknown = classifyStepFailure({
      stepId: "deploy_cleanup",
      stepLabel: "deploy Worker cleanup",
      output: "✘ [ERROR] Dockerfile syntax error on line 4",
    });
    expect(unknown.code).toBe("unclassified");
  });

  it("handles tricky precedence edge cases in classifyStepFailure (P1-1 regressions)", () => {
    // 1. Verify step HTTP 401/403 must never be misrouted to deploy_write_perm_denied.
    expect(
      classifyStepFailure({
        stepId: "verify",
        stepLabel: "verify",
        output: "ingest POST /v1/track with the new write key: HTTP 401",
      }).code,
    ).toBe("transient_or_verify_timeout");
    expect(
      classifyStepFailure({
        stepId: "verify",
        stepLabel: "verify",
        output: "mcp tools/list with the new token: HTTP 403",
      }).code,
    ).toBe("transient_or_verify_timeout");

    // 2. Verify auth-bypass is a config/security error, not a timeout.
    const authBypass = classifyStepFailure({
      stepId: "verify",
      stepLabel: "verify",
      output: "mcp answered HTTP 200 without a token (expected 401)",
    });
    expect(authBypass.code).toBe("unclassified");
    expect(authBypass.title).toContain("authentication");

    // 3. Rate limits & retry-attempt messages must NOT match account_limit_reached.
    expect(
      classifyStepFailure({
        stepId: "stream_events",
        stepLabel: "create stream for events",
        output: "Rate limit exceeded (HTTP 429)",
      }).code,
    ).toBe("transient_or_verify_timeout");
    expect(
      classifyStepFailure({
        stepId: "stream_events",
        stepLabel: "create stream for events",
        output: "exceeded the maximum number of attempts",
      }).code,
    ).toBe("unclassified");

    // 4. Local Docker socket / OS EACCES must NOT match deploy_write_perm_denied.
    expect(
      classifyStepFailure({
        stepId: "deploy_cleanup",
        stepLabel: "deploy Worker cleanup",
        output: "got permission denied while trying to connect to the Docker daemon socket",
      }).code,
    ).toBe("docker_not_running");
    expect(
      classifyStepFailure({
        stepId: "deploy_ingest",
        stepLabel: "deploy Worker ingest",
        output: "EACCES: permission denied, mkdir '/tmp/foo'",
      }).code,
    ).toBe("unclassified");

    // 5. Code 10042 on a non-R2 step without R2 text must NOT become r2_not_enabled.
    expect(
      classifyStepFailure({
        stepId: "deploy_ingest",
        stepLabel: "deploy Worker ingest",
        output: "✘ [ERROR] Some unrelated worker error [code: 10042]",
      }).code,
    ).toBe("unclassified");

    // 6. Transient network error that also mentions "Workers Paid" stays transient.
    expect(
      classifyStepFailure({
        stepId: "stream_events",
        stepLabel: "create stream for events",
        output: "ECONNRESET while checking Workers Paid plan",
      }).code,
    ).toBe("transient_or_verify_timeout");
  });
});

describe("Stage 1: CloudflareApi extensions & separated preflight checks", () => {
  it("populates ApiError.codes (including error_chain) on generic and hand-built errors", async () => {
    expect(
      extractEnvelopeErrorCodes({
        errors: [{ code: 10000, error_chain: [{ code: 10042 }] }],
      }),
    ).toEqual([10000, 10042]);
    expect(extractEnvelopeErrorCodes({})).toEqual([]);

    const fake = new FakeCloudflare();
    fake.zones = [{ id: "z1", name: "example.com", status: "active" }];
    fake.conflictingHostnames.add("events.example.com");
    const api = new CloudflareApi(DEPLOY_TOKEN, CF_ACCOUNT, fake.fetch, { maxAttempts: 1 });

    await expect(
      api.attachWorkerDomain({
        zoneId: "z1",
        hostname: "events.example.com",
        service: "hapsu-a-123456-ingest",
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ApiError && err.status === 409 && err.codes.includes(100117),
    );

    await expect(
      api.createAccessApp({
        name: "hapsu-a-123456-mcp",
        domain: "mcp.example.com",
        policies: [],
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ApiError && err.status === 400 && err.codes.includes(11021),
    );
  });

  it("rethrows aborts in CloudflareApi.raw, verifyTokenDetailed, and tri-state probes", async () => {
    const ac = new AbortController();
    const slowFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      });
    const api = new CloudflareApi(DEPLOY_TOKEN, CF_ACCOUNT, slowFetch, { maxAttempts: 1 });
    const noSleep = { sleep: async () => {} };
    const p1 = api.raw("GET", "/subscriptions", undefined, { signal: ac.signal });
    const p2 = verifyTokenDetailed(DEPLOY_TOKEN, CF_ACCOUNT, slowFetch, noSleep, ac.signal);
    const p3 = probeWorkersPaidPlan(DEPLOY_TOKEN, CF_ACCOUNT, slowFetch, noSleep, ac.signal);
    const p4 = probeWorkersSubdomain(DEPLOY_TOKEN, CF_ACCOUNT, slowFetch, noSleep, ac.signal);
    const p5 = probeSinglePath(
      DEPLOY_TOKEN,
      CF_ACCOUNT,
      "/r2/buckets?per_page=1",
      slowFetch,
      noSleep,
      ac.signal,
    );
    ac.abort();
    await expect(p1).rejects.toBeInstanceOf(ApiError);
    await expect(p2).rejects.toThrow(/aborted/i);
    await expect(p3).rejects.toThrow(/aborted/i);
    await expect(p4).rejects.toThrow(/aborted/i);
    await expect(p5).rejects.toThrow(/aborted/i);
  });

  it("recognizes Paid, Provisioned, and Trial subscription states and rejects Cancelled", () => {
    expect(
      hasWorkersPaidSubscription([
        {
          id: "1",
          state: "Provisioned",
          ratePlanId: "workers_paid",
          ratePlanPublicName: "Workers Paid",
          componentNames: [],
        },
      ]),
    ).toBe(true);
    expect(
      hasWorkersPaidSubscription([
        {
          id: "2",
          state: "Cancelled",
          ratePlanId: "workers_paid",
          ratePlanPublicName: "Workers Paid",
          componentNames: [],
        },
      ]),
    ).toBe(false);
  });

  it("lists subscriptions and registers workers.dev subdomain via API", async () => {
    const fake = new FakeCloudflare();
    fake.subdomain = null;
    fake.takenSubdomains.add("taken-name");
    const api = new CloudflareApi(DEPLOY_TOKEN, CF_ACCOUNT, fake.fetch, { maxAttempts: 1 });

    const subs = await api.listSubscriptions();
    expect(hasWorkersPaidSubscription(subs)).toBe(true);

    await expect(api.registerWorkersSubdomain("taken-name")).rejects.toSatisfy(
      (err: unknown) => err instanceof ApiError && err.status === 409 && err.codes.includes(10036),
    );
    const registered = await api.registerWorkersSubdomain("acme-analytics");
    expect(registered).toBe("acme-analytics");
    expect(await api.workersSubdomain()).toBe("acme-analytics");
  });

  it("distinguishes account-owned, user-owned, invalid, and unreachable in verifyTokenDetailed", async () => {
    const fake = new FakeCloudflare();
    const userToken = "user-owned-token-0123456789abc";
    fake.tokens.add(userToken);
    fake.userOwnedTokens.add(userToken);

    expect(await verifyTokenDetailed(DEPLOY_TOKEN, CF_ACCOUNT, fake.fetch)).toEqual({
      status: "active",
      scope: "account",
    });
    expect(await verifyTokenDetailed(userToken, CF_ACCOUNT, fake.fetch)).toEqual({
      status: "active",
      scope: "user",
    });
    expect(await verifyTokenDetailed("bad-token-0123456789", CF_ACCOUNT, fake.fetch)).toEqual({
      status: "invalid",
    });

    const offlineFetch: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    expect(
      await verifyTokenDetailed(DEPLOY_TOKEN, CF_ACCOUNT, offlineFetch, { sleep: async () => {} }),
    ).toEqual({ status: "unreachable" });
  });

  it("distinguishes unknown vs unregistered in probeWorkersSubdomain and avoids false blockers", async () => {
    const fake = new FakeCloudflare();
    fake.subdomain = null;
    expect(await probeWorkersSubdomain(DEPLOY_TOKEN, CF_ACCOUNT, fake.fetch)).toEqual({
      status: "unregistered",
    });

    // 403 is "unknown", NOT "unregistered", so checkWorkersSubdomain does not tag workers_dev_unregistered.
    fake.deny.add("/workers/subdomain");
    const unknownProbe = await probeWorkersSubdomain(DEPLOY_TOKEN, CF_ACCOUNT, fake.fetch);
    expect(unknownProbe.status).toBe("unknown");
    const unknownCheck = await checkWorkersSubdomain(DEPLOY_TOKEN, CF_ACCOUNT, fake.fetch);
    expect(unknownCheck.ok).toBe(false);
    expect(unknownCheck.blocker).toBeUndefined();
  });

  it("keeps checkDeployToken separate from workers.dev and maps R2 10042 across deploy/data/sql", async () => {
    const fake = new FakeCloudflare();
    fake.subdomain = null;
    fake.r2Enabled = false;

    const detailed = await checkDeployTokenDetailed(DEPLOY_TOKEN, CF_ACCOUNT, fake.fetch);
    expect(detailed.scope).toBe("account");
    expect(detailed.workersScriptsOk).toBe(true);
    const deployChecks = await checkDeployToken(DEPLOY_TOKEN, CF_ACCOUNT, fake.fetch);
    expect(deployChecks.some((c) => c.name.includes("workers.dev"))).toBe(false);
    const r2Check = deployChecks.find((c) => c.name === "deploy token: R2 buckets");
    expect(r2Check?.ok).toBe(false);
    expect(r2Check?.blocker).toBe("r2_not_enabled");
    expect(r2Check?.errorCodes).toEqual([10042]);

    const r2Single = await probeSinglePath(
      DEPLOY_TOKEN,
      CF_ACCOUNT,
      "/r2/buckets?per_page=1",
      fake.fetch,
    );
    expect(r2Single).toMatchObject({
      status: "blocked",
      httpStatus: 403,
      blocker: "r2_not_enabled",
    });

    const dataChecks = await checkDataToken(DATA_TOKEN, CF_ACCOUNT, fake.fetch);
    expect(dataChecks.find((c) => c.name.includes("R2 storage"))?.blocker).toBe("r2_not_enabled");

    const sqlChecks = await checkSqlToken(SQL_TOKEN, CF_ACCOUNT, fake.fetch);
    expect(sqlChecks.find((c) => c.name.includes("R2 storage"))?.blocker).toBe("r2_not_enabled");
  });

  it("treats Workers Paid check as advisory when absent and skipped on any non-200", async () => {
    const fake = new FakeCloudflare();
    fake.workersPaid = false;

    expect(await probeWorkersPaidPlan(DEPLOY_TOKEN, CF_ACCOUNT, fake.fetch)).toEqual({
      status: "not_detected",
    });
    const freeCheck = await checkWorkersPaidPlan(DEPLOY_TOKEN, CF_ACCOUNT, fake.fetch);
    expect(freeCheck.ok).toBe(true);
    expect(freeCheck.advisory).toBe(true);
    expect(freeCheck.blocker).toBe("workers_paid_required");
    expect(formatChecks([freeCheck])).toContain("  warn Workers Paid plan");

    const preFree = await preflight({
      tokens: {
        deploy: DEPLOY_TOKEN,
        data: DATA_TOKEN,
        sql: SQL_TOKEN,
        analytics: DEPLOY_TOKEN,
        single: false,
      },
      accountId: CF_ACCOUNT,
      fetch: fake.fetch,
    });
    expect(preFree.ok).toBe(true);

    fake.deny.add("/subscriptions");
    expect(await probeWorkersPaidPlan(DEPLOY_TOKEN, CF_ACCOUNT, fake.fetch)).toEqual({
      status: "unknown",
      httpStatus: 403,
    });
    const deniedCheck = await checkWorkersPaidPlan(DEPLOY_TOKEN, CF_ACCOUNT, fake.fetch);
    expect(deniedCheck.ok).toBe(true);
    expect(deniedCheck.skipped).toBe(true);
    expect(formatChecks([deniedCheck])).toContain("  skip Workers Paid plan");
  });

  it("resolveTokens flags single=true when HAPSU_DATA_TOKEN equals CLOUDFLARE_API_TOKEN", () => {
    const resolved = resolveTokens(
      { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, HAPSU_DATA_TOKEN: DEPLOY_TOKEN },
      { singleToken: false, needData: true },
    );
    expect(resolved.single).toBe(true);
  });

  it("matches live-captured Cloudflare API probe envelopes (cloudflare-live-probes-20261205.json)", async () => {
    const fixture = JSON.parse(
      readFileSync(
        new URL("./fixtures/cloudflare-live-probes-20261205.json", import.meta.url),
        "utf8",
      ),
    ) as Record<string, { status: number; body: Record<string, unknown> }>;

    const must = (key: string) => {
      const entry = fixture[key];
      if (!entry) throw new Error(`missing fixture key ${key}`);
      return entry;
    };

    // 1. Live error_chain (6003 -> 6111) extraction on malformed Authorization header.
    expect(extractEnvelopeErrorCodes(must("malformed_token_header_error_chain").body)).toEqual([
      6003, 6111,
    ]);

    // 2. Live account-owned token verify (200 on /accounts/:id/tokens/verify, 401 code 1000 on /user/tokens/verify).
    const accountFetch: typeof fetch = async (input) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const entry =
        u.includes("/accounts/") && u.endsWith("/tokens/verify")
          ? must("account_token_verify_ok")
          : must("account_token_on_user_verify");
      return Response.json(entry.body, { status: entry.status });
    };
    const verified = await verifyTokenDetailed(DEPLOY_TOKEN, CF_ACCOUNT, accountFetch, {
      sleep: async () => {},
    });
    expect(verified).toEqual({ status: "active", scope: "account" });

    // 3. Live 40-char invalid token (401 code 1000 on both endpoints) -> status "invalid".
    const invalidFetch: typeof fetch = async () => {
      const entry = must("invalid_40char_token_verify");
      return Response.json(entry.body, { status: entry.status });
    };
    expect(
      await verifyTokenDetailed(
        "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789_-ab",
        CF_ACCOUNT,
        invalidFetch,
        {
          sleep: async () => {},
        },
      ),
    ).toEqual({ status: "invalid" });

    // 4. Live GET /subscriptions without Billing Read (403 code 10000) -> graceful skip.
    const subs403Fetch: typeof fetch = async () => {
      const entry = must("subscriptions_missing_billing_read");
      return Response.json(entry.body, { status: entry.status });
    };
    expect(
      await probeWorkersPaidPlan(DEPLOY_TOKEN, CF_ACCOUNT, subs403Fetch, {
        sleep: async () => {},
      }),
    ).toEqual({ status: "unknown", httpStatus: 403 });
    const paidCheck = await checkWorkersPaidPlan(DEPLOY_TOKEN, CF_ACCOUNT, subs403Fetch, {
      sleep: async () => {},
    });
    expect(paidCheck.ok).toBe(true);
    expect(paidCheck.skipped).toBe(true);

    // 5. Live GET /subscriptions 200 OK with Account > Billing > Read -> Paid detected (and R2-only is NOT Workers Paid).
    const subsOk = must("subscriptions_workers_paid_ok");
    const subsOkFetch: typeof fetch = async () =>
      Response.json(subsOk.body, { status: subsOk.status });
    expect(
      await probeWorkersPaidPlan(DEPLOY_TOKEN, CF_ACCOUNT, subsOkFetch, {
        sleep: async () => {},
      }),
    ).toEqual({ status: "paid" });
    const activePaidCheck = await checkWorkersPaidPlan(DEPLOY_TOKEN, CF_ACCOUNT, subsOkFetch, {
      sleep: async () => {},
    });
    expect(activePaidCheck).toMatchObject({
      name: "Workers Paid plan",
      ok: true,
      detail: "active",
    });
    expect(activePaidCheck.skipped).toBeUndefined();
    expect(activePaidCheck.advisory).toBeUndefined();

    // Stripping `workers_paid` while keeping `r2_paid` + `observability_paid` must NOT false-positive.
    const r2OnlyBody = {
      ...subsOk.body,
      result: (subsOk.body.result as { rate_plan?: { id?: string } }[]).filter(
        (item) => item.rate_plan?.id !== "workers_paid",
      ),
    };
    expect(
      await probeWorkersPaidPlan(
        DEPLOY_TOKEN,
        CF_ACCOUNT,
        async () => Response.json(r2OnlyBody, { status: 200 }),
        { sleep: async () => {} },
      ),
    ).toEqual({ status: "not_detected" });

    // 6. Live 403 code 9109 (Unauthorized to access requested resource) -> deploy_write_perm_denied.
    const perm9109 = must("permission_groups_missing_token_read");
    const codes9109 = extractEnvelopeErrorCodes(perm9109.body);
    expect(codes9109).toEqual([9109]);
    expect(
      classifyStepFailure({
        stepId: "stream_events",
        stepLabel: "create stream for events",
        output: "Unauthorized to access requested resource",
        status: perm9109.status,
        codes: codes9109,
        accountId: CF_ACCOUNT,
      }).code,
    ).toBe("deploy_write_perm_denied");
  });
});
