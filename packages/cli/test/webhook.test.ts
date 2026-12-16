import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { REQUIRED_SECRETS } from "../src/cf/instance.ts";
import { CANCEL_ANSWER } from "../src/cf/ui.ts";
import { WEBHOOK_SIGNING_SECRET_ENV } from "../src/cf/webhook.ts";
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
const INSTANCE = "hapsu-d11abc123";

function cfEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
    HAPSU_DATA_TOKEN: DATA_TOKEN,
    HAPSU_SQL_TOKEN: SQL_TOKEN,
    ...extra,
  };
}

function cfDeps(fake: FakeCloudflare): CfDeps {
  let counter = 0;
  return {
    wrangler: () => fake.wrangler(),
    dockerAvailable: async () => true,
    randomBytes: (n) => Uint8Array.from({ length: n }, () => (counter++ * 37 + 11) % 256),
    cwd: REPO,
    s3Endpoint: S3,
  };
}

function runCf(fake: FakeCloudflare, argv: string[], options: FakeIoOptions = {}) {
  return run(argv, {
    env: cfEnv(),
    fetch: fake.fetch,
    ...options,
    cf: cfDeps(fake),
  });
}

async function initInstance(fake: FakeCloudflare) {
  const res = await runCf(fake, ["init", "--name", INSTANCE, "--repo", REPO, "--yes"]);
  expect(res.code, res.stderr).toBe(0);
}

describe("hapsu webhook add revenuecat (D11)", () => {
  it("requires no ingest secret, so webhook secrets remain optional (write keys are a variable, #320)", () => {
    expect(REQUIRED_SECRETS.ingest).toEqual([]);
  });

  it("generates a token, prompts for hidden signing secret, writes INGEST_WEBHOOK_REVENUECAT in one call, and never echoes the signing secret", async () => {
    const cf = new FakeCloudflare();
    await initInstance(cf);

    const signingSecret = "rc_whsec_super_secret_98765";
    const res = await runCf(
      cf,
      ["webhook", "add", "revenuecat", "--name", INSTANCE, "--project", "mobile"],
      {
        interactive: true,
        stderrIsTty: true,
        answers: [signingSecret],
      },
    );

    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain(
      `https://${INSTANCE}-ingest.${cf.subdomain}.workers.dev/webhooks/revenuecat`,
    );
    expect(res.stdout).toContain("Authorization  Bearer hwh_");
    expect(res.stdout).toContain("HMAC signing   enabled");
    expect(res.stdout).toMatch(
      /^ {2}Propagation {4}wait ~5-15 seconds before sending a test event/m,
    );
    expect(res.stdout).not.toContain(signingSecret);
    expect(res.stderr).not.toContain(signingSecret);

    const ingestWorker = cf.workers.get(`${INSTANCE}-ingest`);
    expect(ingestWorker?.secrets.INGEST_WEBHOOK_REVENUECAT).toBeDefined();
    const stored = JSON.parse(ingestWorker?.secrets.INGEST_WEBHOOK_REVENUECAT ?? "[]");
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      project: "mobile",
      signing_secret: signingSecret,
    });
    expect(stored[0].token).toMatch(/^hwh_[0-9a-f]{48}$/);

    // Only one PUT /secrets call was made.
    const putCalls = cf.api.filter(
      (c) => c.method === "PUT" && c.path.endsWith(`/workers/scripts/${INSTANCE}-ingest/secrets`),
    );
    expect(putCalls).toHaveLength(1);
  });

  it("allows skipping the signing secret in interactive mode", async () => {
    const cf = new FakeCloudflare();
    await initInstance(cf);

    const res = await runCf(cf, ["webhook", "add", "revenuecat", "--name", INSTANCE], {
      interactive: true,
      stderrIsTty: true,
      answers: [""],
    });

    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("HMAC signing   disabled");
    const stored = JSON.parse(
      cf.workers.get(`${INSTANCE}-ingest`)?.secrets.INGEST_WEBHOOK_REVENUECAT ?? "[]",
    );
    expect(stored).toHaveLength(1);
    expect(stored[0].project).toBe("default");
    expect(stored[0].signing_secret).toBeUndefined();
  });

  it("supports non-interactive --json with HAPSU_WEBHOOK_SIGNING_SECRET and never prints signing_secret", async () => {
    const cf = new FakeCloudflare();
    await initInstance(cf);

    const signingSecret = "rc_env_signing_secret_xyz";
    const res = await runCf(
      cf,
      ["webhook", "add", "revenuecat", "--name", INSTANCE, "--project", "prod", "--json"],
      { env: cfEnv({ [WEBHOOK_SIGNING_SECRET_ENV]: signingSecret }) },
    );

    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).not.toContain(signingSecret);
    expect(res.stderr).not.toContain(signingSecret);
    const report = JSON.parse(res.stdout);
    expect(Object.keys(report).sort()).toEqual([
      "auth_source",
      "authorization_header",
      "dry_run",
      "hmac_enabled",
      "instance",
      "ok",
      "project",
      "replaced_existing",
      "secret_name",
      "source",
      "token",
      "webhook_url",
      "worker",
    ]);
    expect(report).toMatchObject({
      ok: true,
      instance: INSTANCE,
      source: "revenuecat",
      secret_name: "INGEST_WEBHOOK_REVENUECAT",
      project: "prod",
      hmac_enabled: true,
      replaced_existing: false,
      dry_run: false,
    });
    expect(report.token).toMatch(/^hwh_[0-9a-f]{48}$/);
    expect(report.authorization_header).toBe(`Bearer ${report.token}`);
    expect(report.webhook_url).toBe(
      `https://${INSTANCE}-ingest.${cf.subdomain}.workers.dev/webhooks/revenuecat`,
    );

    const stored = JSON.parse(
      cf.workers.get(`${INSTANCE}-ingest`)?.secrets.INGEST_WEBHOOK_REVENUECAT ?? "[]",
    );
    expect(stored).toEqual([
      { project: "prod", token: report.token, signing_secret: signingSecret },
    ]);
  });

  it("handles disabled workers.dev (custom domain) gracefully and --dry-run does not generate or print a token", async () => {
    const cf = new FakeCloudflare();
    await initInstance(cf);
    const w = cf.workers.get(`${INSTANCE}-ingest`);
    if (w) w.workersDev = false;

    const dry = await runCf(cf, [
      "webhook",
      "add",
      "revenuecat",
      "--name",
      INSTANCE,
      "--dry-run",
      "--json",
    ]);
    expect(dry.code, dry.stderr).toBe(0);
    const parsed = JSON.parse(dry.stdout);
    expect(parsed.dry_run).toBe(true);
    expect(parsed.webhook_url).toBeNull();
    expect(parsed.token).toBeUndefined();
    expect(parsed.authorization_header).toBeUndefined();
    expect(dry.stdout).not.toContain("hwh_");
    expect(cf.workers.get(`${INSTANCE}-ingest`)?.secrets.INGEST_WEBHOOK_REVENUECAT).toBeUndefined();

    // Text dry-run also omits any unused token and mentions disabled workers.dev.
    const dryText = await runCf(cf, [
      "webhook",
      "add",
      "revenuecat",
      "--name",
      INSTANCE,
      "--dry-run",
    ]);
    expect(dryText.code, dryText.stderr).toBe(0);
    expect(dryText.stdout).toContain("workers.dev is disabled");
    expect(dryText.stdout).not.toContain("hwh_");
    expect(dryText.stdout).not.toContain("Propagation");
  });

  it("prints the real URL of an ingest Custom Domain, with workers.dev off or on (UX-6)", async () => {
    const cf = new FakeCloudflare();
    await initInstance(cf);
    const domain = { zone_id: "z", zone_name: "example.com", environment: "production" };
    cf.domains.push(
      { ...domain, id: "d1", hostname: "mcp.example.com", service: `${INSTANCE}-mcp` },
      { ...domain, id: "d2", hostname: "events.example.com", service: `${INSTANCE}-ingest` },
    );
    const url = "https://events.example.com/webhooks/revenuecat";
    const add = ["webhook", "add", "revenuecat", "--name", INSTANCE, "--yes"];
    const worker = cf.workers.get(`${INSTANCE}-ingest`);
    if (!worker) throw new Error("missing ingest Worker");

    for (const workersDev of [true, false]) {
      worker.workersDev = workersDev;
      const dry = await runCf(cf, [...add, "--dry-run", "--json"]);
      expect(JSON.parse(dry.stdout).webhook_url).toBe(url);
      const json = await runCf(cf, [...add, "--json"]);
      expect(json.code, json.stderr).toBe(0);
      expect(JSON.parse(json.stdout).webhook_url).toBe(url);
      const text = await runCf(cf, add);
      expect(text.stdout).toContain(`Webhook URL    ${url}`);
      expect(text.stdout).not.toContain("<your-ingest-host>");
      expect(text.stdout).not.toContain("workers.dev is disabled");
      expect(text.stdout).toContain("npx wrangler secret put INGEST_WEBHOOK_REVENUECAT");
    }
  });

  it("requires confirmation interactively and --yes non-interactively before replacing an existing secret", async () => {
    const cf = new FakeCloudflare();
    await initInstance(cf);

    // Seed an existing secret (including a second rotation entry and HMAC secret).
    const initial = await runCf(
      cf,
      ["webhook", "add", "revenuecat", "--name", INSTANCE, "--project", "prod", "--yes"],
      { env: cfEnv({ [WEBHOOK_SIGNING_SECRET_ENV]: "rc_orig_hmac" }) },
    );
    expect(initial.code, initial.stderr).toBe(0);
    const beforeSecret = cf.workers.get(`${INSTANCE}-ingest`)?.secrets.INGEST_WEBHOOK_REVENUECAT;
    expect(beforeSecret).toBeDefined();

    // 1. Non-interactive without --yes: refused with exit 1, existing secret untouched.
    const refusedJson = await runCf(cf, [
      "webhook",
      "add",
      "revenuecat",
      "--name",
      INSTANCE,
      "--json",
    ]);
    expect(refusedJson.code).toBe(1);
    expect(refusedJson.stderr).toContain("--yes");
    expect(refusedJson.stderr).toContain("HMAC");
    expect(cf.workers.get(`${INSTANCE}-ingest`)?.secrets.INGEST_WEBHOOK_REVENUECAT).toBe(
      beforeSecret,
    );

    // 2. Interactive confirm declined: exit 1, existing secret untouched.
    const declined = await runCf(cf, ["webhook", "add", "revenuecat", "--name", INSTANCE], {
      interactive: true,
      stderrIsTty: true,
      answers: ["n"],
    });
    expect(declined.code).toBe(1);
    expect(declined.stderr).toContain("Cancelled");
    expect(cf.workers.get(`${INSTANCE}-ingest`)?.secrets.INGEST_WEBHOOK_REVENUECAT).toBe(
      beforeSecret,
    );

    // 3. Interactive confirm accepted: replaces secret with new token and entered signing secret.
    const accepted = await runCf(
      cf,
      ["webhook", "add", "revenuecat", "--name", INSTANCE, "--project", "prod2"],
      {
        interactive: true,
        stderrIsTty: true,
        answers: ["y", "rc_new_hmac"],
      },
    );
    expect(accepted.code, accepted.stderr).toBe(0);
    expect(accepted.stdout).toContain("Replaced");
    expect(accepted.stdout).not.toContain("rc_new_hmac");
    const afterInteractive = JSON.parse(
      cf.workers.get(`${INSTANCE}-ingest`)?.secrets.INGEST_WEBHOOK_REVENUECAT ?? "[]",
    );
    expect(afterInteractive).toHaveLength(1);
    expect(afterInteractive[0]).toMatchObject({
      project: "prod2",
      signing_secret: "rc_new_hmac",
    });

    // 4. Non-interactive with --yes --json: replaces secret and reports replaced_existing: true.
    const forced = await runCf(cf, [
      "webhook",
      "add",
      "revenuecat",
      "--name",
      INSTANCE,
      "--project",
      "prod3",
      "--yes",
      "--json",
    ]);
    expect(forced.code, forced.stderr).toBe(0);
    const forcedJson = JSON.parse(forced.stdout);
    expect(forcedJson).toMatchObject({
      ok: true,
      project: "prod3",
      hmac_enabled: false,
      replaced_existing: true,
    });
    const afterForced = JSON.parse(
      cf.workers.get(`${INSTANCE}-ingest`)?.secrets.INGEST_WEBHOOK_REVENUECAT ?? "[]",
    );
    expect(afterForced).toEqual([{ project: "prod3", token: forcedJson.token }]);
    // Matches Worker SecretWebhookResolver contract: bare token with no whitespace or Bearer prefix.
    expect(forcedJson.token).toBe(forcedJson.token.trim());
    expect(forcedJson.token).not.toMatch(/^bearer\s/i);
  });

  it("cancels cleanly without modifying secrets on Ctrl+C", async () => {
    const cf = new FakeCloudflare();
    await initInstance(cf);

    const res = await runCf(cf, ["webhook", "add", "revenuecat", "--name", INSTANCE], {
      interactive: true,
      stderrIsTty: true,
      answers: [CANCEL_ANSWER],
    });

    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Cancelled");
    expect(cf.workers.get(`${INSTANCE}-ingest`)?.secrets.INGEST_WEBHOOK_REVENUECAT).toBeUndefined();
  });

  it("shows configured webhook sources in cf status and preserves them across cf upgrade", async () => {
    const cf = new FakeCloudflare();
    await initInstance(cf);

    // Before adding webhook: status is still complete and reports webhooks: [] / none.
    const statusBefore = await runCf(cf, ["status", "--name", INSTANCE, "--json"]);
    expect(statusBefore.code, statusBefore.stderr).toBe(0);
    const beforeJson = JSON.parse(statusBefore.stdout);
    expect(beforeJson.complete).toBe(true);
    expect(beforeJson.webhooks).toEqual([]);

    // Add RevenueCat webhook.
    const addRes = await runCf(
      cf,
      ["webhook", "add", "revenuecat", "--name", INSTANCE, "--project", "app", "--yes"],
      { env: cfEnv({ [WEBHOOK_SIGNING_SECRET_ENV]: "rc_keep_me" }) },
    );
    expect(addRes.code, addRes.stderr).toBe(0);
    const originalSecret = cf.workers.get(`${INSTANCE}-ingest`)?.secrets.INGEST_WEBHOOK_REVENUECAT;
    expect(originalSecret).toBeDefined();

    // After adding webhook: status shows revenuecat (never secret values) in both text and JSON.
    const statusText = await runCf(cf, ["status", "--name", INSTANCE]);
    expect(statusText.code, statusText.stderr).toBe(0);
    expect(statusText.stdout).toContain("webhooks");
    expect(statusText.stdout).toContain("revenuecat");
    expect(statusText.stdout).not.toContain("rc_keep_me");
    expect(statusText.stdout).not.toContain("hwh_");

    const statusAfter = await runCf(cf, ["status", "--name", INSTANCE, "--json"]);
    expect(statusAfter.code).toBe(0);
    expect(JSON.parse(statusAfter.stdout).webhooks).toEqual(["revenuecat"]);

    // cf upgrade --only ingest preserves INGEST_WEBHOOK_REVENUECAT (deploys without --secrets-file).
    const upgradeRes = await runCf(cf, [
      "upgrade",
      "--name",
      INSTANCE,
      "--only",
      "ingest",
      "--repo",
      REPO,
    ]);
    expect(upgradeRes.code, upgradeRes.stderr).toBe(0);
    expect(cf.workers.get(`${INSTANCE}-ingest`)?.secrets.INGEST_WEBHOOK_REVENUECAT).toBe(
      originalSecret,
    );
    const upgradeDeploys = cf.calls.filter(
      (c) => c.args[0] === "deploy" && c.config?.name === `${INSTANCE}-ingest`,
    );
    expect(upgradeDeploys.at(-1)?.secrets).toBeUndefined();
    expect(upgradeDeploys.at(-1)?.args).toContain("--keep-vars");
  });

  it("handles bare webhook, missing source, wrong action, and extra positionals", async () => {
    const cf = new FakeCloudflare();
    const bare = await runCf(cf, ["webhook"]);
    expect(bare.code).toBe(2);
    expect(bare.stderr).toContain("hapsu webhook add <source>");

    const noSource = await runCf(cf, ["webhook", "add"]);
    expect(noSource.code).toBe(2);
    expect(noSource.stderr).toContain("usage: hapsu webhook add <source>");

    const wrongAction = await runCf(cf, ["webhook", "remove", "revenuecat", "--name", INSTANCE]);
    expect(wrongAction.code).toBe(2);
    expect(wrongAction.stderr).toContain("usage: hapsu webhook add <source>");

    const extraArg = await runCf(cf, ["webhook", "add", "revenuecat", "extra", "--name", INSTANCE]);
    expect(extraArg.code).toBe(2);
    expect(extraArg.stderr).toContain('unexpected argument "extra"');
  });

  it("rejects unknown webhook sources and rejects passing signing secret as a CLI flag", async () => {
    const cf = new FakeCloudflare();
    const badSource = await runCf(cf, ["webhook", "add", "stripe", "--name", INSTANCE]);
    expect(badSource.code).toBe(2);
    expect(badSource.stderr).toContain("unknown webhook source");

    const badFlag = await runCf(cf, [
      "webhook",
      "add",
      "revenuecat",
      "--name",
      INSTANCE,
      "--signing-secret",
      "nope",
    ]);
    expect(badFlag.code).toBe(2);
  });
});
