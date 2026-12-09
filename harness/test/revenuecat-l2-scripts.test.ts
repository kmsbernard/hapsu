import { createHmac } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Browser, BrowserPage } from "playwright";
import { describe, expect, it } from "vitest";
import {
  buildCreatePlan,
  CREDENTIAL_NAMES,
  evaluateApproval,
  isHttpsPublicUrl,
  matchSuccessButton,
  RECORDER_FAKE_BEARER_VALUE,
  redactJson,
  redactText,
  repoRoot,
  safeAppUserId,
  secretValues,
  versionAtLeast,
  writeApprovals,
  writePrivateCredentials,
} from "../../poc/5/rn-recorder/agent/revenuecat/lib.ts";
import { callBuy, runPurchase } from "../../poc/5/rn-recorder/agent/revenuecat/purchase.ts";
import { runWebhook, type WebhookIo } from "../../poc/5/rn-recorder/agent/revenuecat/webhook.ts";
import credentials from "../credentials.json" with { type: "json" };
import { signRevenueCatPayload } from "../protocols/revenuecat/render.ts";

const API_KEY = ["sk", "example", "NOT", "A", "SECRET", "value"].join("_");
const DEV_KEY = ["dk", "example", "NOT", "A", "SECRET", "value"].join("_");
const TEST_STORE_KEY = ["test", "example", "NOT", "A", "SECRET", "key"].join("_");
const SIGNING = `sign-${"abc".repeat(6)}`;
const PROJECT_ID = "proj_example_l2";
const WEBHOOK_ID = "wh_example_l2";
const WEBHOOK_URL = "https://tunnel.example.test/webhooks/revenuecat";

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), "hapsu-rc-l2-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function webhookIo(fetchImpl: typeof fetch, stdin = ""): WebhookIo {
  return {
    fetch: fetchImpl,
    readStdin: async () => stdin,
    now: () => new Date("2026-12-09T03:04:05Z"),
    env: {
      HAPSU_HARNESS_REVENUECAT_SECRET_API_KEY: "from-the-environment",
      HAPSU_HARNESS_REVENUECAT_PROJECT_ID: "env_project_should_be_ignored",
    },
    home: "/tmp",
  };
}

function countingFetch(handler: (url: string, init: RequestInit | undefined) => Response): {
  fetch: typeof fetch;
  count: () => number;
} {
  let calls = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    calls += 1;
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  };
  return { fetch: fetchImpl, count: () => calls };
}

function neverFetch(): { fetch: typeof fetch; count: () => number } {
  return countingFetch(() => {
    throw new Error("unexpected network call");
  });
}

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function writeStubSdk(dir: string, version: string): string {
  const sdkDir = path.join(dir, "sdk");
  mkdirSync(sdkDir, { recursive: true });
  writeFileSync(
    path.join(sdkDir, "package.json"),
    JSON.stringify({ version, exports: { ".": { import: "./index.mjs" } } }),
  );
  writeFileSync(path.join(sdkDir, "index.mjs"), "export const Purchases = {};\n");
  return sdkDir;
}

describe("H12 RevenueCat L2 shared helpers, approvals, and redaction", () => {
  it("enforces version floor, Test Store labels, URL rules, and synthetic app user IDs", () => {
    expect(versionAtLeast("1.15.0", "1.15.0")).toBe(true);
    expect(versionAtLeast("1.16.0-beta", "1.15.0")).toBe(true);
    expect(versionAtLeast("1.14.9", "1.15.0")).toBe(false);
    expect(versionAtLeast("1.15.0-beta", "1.15.0")).toBe(false);

    expect(matchSuccessButton(["Cancel", "Test valid purchase"])).toBe("Test valid purchase");
    expect(matchSuccessButton(["Successful purchase"])).toBe("Successful purchase");
    expect(matchSuccessButton(["Pay now"])).toBeUndefined();

    expect(isHttpsPublicUrl(WEBHOOK_URL).ok).toBe(true);
    expect(isHttpsPublicUrl("http://tunnel.example.test/webhooks/revenuecat").ok).toBe(false);
    expect(isHttpsPublicUrl("https://localhost/webhooks/revenuecat").ok).toBe(false);
    expect(isHttpsPublicUrl("https://127.0.0.1/webhooks/revenuecat").ok).toBe(false);
    expect(isHttpsPublicUrl("https://user:pass@tunnel.example.test/webhooks/revenuecat").ok).toBe(
      false,
    );
    expect(isHttpsPublicUrl("https://tunnel.example.test/other").ok).toBe(false);

    expect(safeAppUserId(undefined, () => "deadbeef")).toBe("hapsu_l2_deadbeef");
    expect(safeAppUserId("hapsu_l2_custom", () => "00000000")).toBe("hapsu_l2_custom");
    expect(typeof safeAppUserId("user@example.com", () => "00000000")).toBe("object");
    expect(typeof safeAppUserId("bad space", () => "00000000")).toBe("object");
  });

  it("matches the committed recorder fake bearer and harness HMAC signer", async () => {
    expect(RECORDER_FAKE_BEARER_VALUE).toBe(`Bearer ${credentials.webhooks.revenuecat[0]?.token}`);

    const bodyBytes = new TextEncoder().encode('{"event":{"type":"TEST"}}');
    const secret = "docs-example-secret";
    const timestamp = 1_700_000_000;
    const localHex = createHmac("sha256", secret)
      .update(`${timestamp}.`)
      .update(bodyBytes)
      .digest("hex");
    const header = await signRevenueCatPayload(bodyBytes, secret, timestamp);
    expect(header).toBe(`t=${timestamp},v1=${localHex}`);
  });

  it("enforces PM <= $100/month and maintainer > $100/month approval boundaries", () => {
    expect(evaluateApproval(undefined, "webhook").ok).toBe(false);
    expect(evaluateApproval({ version: 2 }, "webhook").ok).toBe(false);
    expect(
      evaluateApproval(
        {
          version: 1,
          revenuecat_l2: {
            approved_by: "PM",
            approved_at: "2026-12-09",
            max_cost_usd_per_month: 0,
            running_total_usd_per_month: 100,
            actions: ["webhook"],
          },
        },
        "webhook",
      ).ok,
    ).toBe(true);
    expect(
      evaluateApproval(
        {
          version: 1,
          revenuecat_l2: {
            approved_by: "PM",
            approved_at: "2026-12-09",
            max_cost_usd_per_month: 0,
            running_total_usd_per_month: 100.01,
            actions: ["webhook"],
          },
        },
        "webhook",
      ).ok,
    ).toBe(false);
    expect(
      evaluateApproval(
        {
          version: 1,
          revenuecat_l2: {
            approved_by: "maintainer",
            approved_at: "2026-12-09",
            max_cost_usd_per_month: 26,
            running_total_usd_per_month: 126,
            actions: ["webhook"],
          },
        },
        "webhook",
      ).ok,
    ).toBe(true);
    expect(
      evaluateApproval(
        {
          version: 1,
          revenuecat_l2: {
            approved_by: "PM",
            approved_at: "2026-12-09",
            max_cost_usd_per_month: 0,
            running_total_usd_per_month: 0,
            actions: ["create_project"],
          },
        },
        "webhook",
      ).ok,
    ).toBe(false);
  });

  it("redacts sk_, dk_, Bearer headers, bare bearer tokens, and secret JSON keys", () => {
    const plan = buildCreatePlan({
      projectId: PROJECT_ID,
      secretApiKey: API_KEY,
      webhookUrl: WEBHOOK_URL,
      authorizationHeader: RECORDER_FAKE_BEARER_VALUE,
      name: "hapsu-l2-2026-12-09",
    });
    expect(plan.method).toBe("POST");
    expect(plan.url).toContain(`/projects/${PROJECT_ID}/integrations/webhooks`);
    expect(plan.body).toMatchObject({ environment: null, status: "active" });
    expect(plan.body).not.toHaveProperty("event_types");

    const secrets = secretValues({
      apiKey: API_KEY,
      auth: RECORDER_FAKE_BEARER_VALUE,
      projectId: PROJECT_ID,
    });
    const bareToken = RECORDER_FAKE_BEARER_VALUE.split(" ")[1] ?? "";
    expect(secrets).toContain(bareToken);

    const redacted = JSON.stringify(redactJson(plan, secrets));
    expect(redacted).not.toContain(API_KEY);
    expect(redacted).not.toContain(bareToken);
    expect(redacted).toContain("<redacted>");

    const errText = redactText(`failed for ${DEV_KEY} and ${bareToken}`, secrets);
    expect(errText).not.toContain(DEV_KEY);
    expect(errText).not.toContain(bareToken);
  });
});

describe("H12 RevenueCat L2 webhook trigger script (create, list, delete, store, check-approval)", () => {
  it("refuses state directories inside the repo and missing approvals with zero network calls", async () => {
    const net = neverFetch();
    const insideRepo = await runWebhook(
      ["check-approval", "--state-dir", path.join(repoRoot(), "poc/5"), "--action", "tunnel"],
      webhookIo(net.fetch),
    );
    expect(insideRepo.exitCode).toBe(2);
    expect(insideRepo.stdout).toContain("BLOCKED_ENV");
    expect(net.count()).toBe(0);

    await withTempDir(async (absent) => {
      const dryMissing = await runWebhook(
        ["create", "--dry-run", "--state-dir", absent, "--url", WEBHOOK_URL],
        webhookIo(net.fetch),
      );
      expect(dryMissing.exitCode).toBe(2);
      expect(dryMissing.stdout).toContain("BLOCKED_APPROVAL");
      expect(net.count()).toBe(0);

      const liveCreateMissing = await runWebhook(
        ["create", "--state-dir", absent, "--url", WEBHOOK_URL],
        webhookIo(net.fetch),
      );
      expect(liveCreateMissing.exitCode).toBe(2);
      expect(liveCreateMissing.stdout).toContain("BLOCKED_APPROVAL");

      const liveDeleteMissing = await runWebhook(
        ["delete", "--state-dir", absent],
        webhookIo(net.fetch),
      );
      expect(liveDeleteMissing.exitCode).toBe(2);
      expect(liveDeleteMissing.stdout).toContain("BLOCKED_APPROVAL");
      expect(net.count()).toBe(0);
    });
  });

  it("gates store on keys approval, writes mode 0600, rejects dk_ keys, and never prints secrets", async () => {
    await withTempDir(async (dir) => {
      const net = neverFetch();
      const refused = await runWebhook(
        ["store", "--state-dir", dir, "--name", CREDENTIAL_NAMES.secretApiKey],
        webhookIo(net.fetch, `${API_KEY}\n`),
      );
      expect(refused.exitCode).toBe(2);
      expect(refused.stdout).toContain("BLOCKED_APPROVAL");

      writeApprovals(dir, ["keys"]);

      const devRefused = await runWebhook(
        ["store", "--state-dir", dir, "--name", CREDENTIAL_NAMES.secretApiKey],
        webhookIo(net.fetch, `${DEV_KEY}\n`),
      );
      expect(devRefused.exitCode).toBe(2);
      expect(devRefused.stdout).toContain("BLOCKED_CREDENTIALS");

      const storedKey = await runWebhook(
        ["store", "--state-dir", dir, "--name", CREDENTIAL_NAMES.secretApiKey],
        webhookIo(net.fetch, `${API_KEY}\n`),
      );
      expect(storedKey.exitCode).toBe(0);
      expect(storedKey.stdout).toContain("mode: 600");
      expect(storedKey.stdout).not.toContain(API_KEY);

      const storedBearer = await runWebhook(
        ["store", "--state-dir", dir, "--name", CREDENTIAL_NAMES.webhookAuthorization],
        webhookIo(net.fetch, `${RECORDER_FAKE_BEARER_VALUE}\n`),
      );
      expect(storedBearer.exitCode).toBe(0);
      expect(storedBearer.stdout).not.toContain(RECORDER_FAKE_BEARER_VALUE);

      const badBearer = await runWebhook(
        ["store", "--state-dir", dir, "--name", CREDENTIAL_NAMES.webhookAuthorization],
        webhookIo(net.fetch, "Bearer WRONG_TOKEN_VALUE\n"),
      );
      expect(badBearer.exitCode).toBe(2);
      expect(badBearer.stdout).toContain("BLOCKED_CREDENTIALS");

      const content = readFileSync(path.join(dir, "credentials.env"), "utf8");
      expect(content).toContain(`${CREDENTIAL_NAMES.secretApiKey}=${API_KEY}`);
      expect(content).toContain(
        `${CREDENTIAL_NAMES.webhookAuthorization}=${RECORDER_FAKE_BEARER_VALUE}`,
      );
      expect(net.count()).toBe(0);
    });
  });

  it("creates, lists, and deletes a webhook cleanly while redacting all secrets", async () => {
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["keys", "webhook", "tunnel"]);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
        [CREDENTIAL_NAMES.webhookAuthorization]: RECORDER_FAKE_BEARER_VALUE,
      });

      const bareToken = RECORDER_FAKE_BEARER_VALUE.split(" ")[1] ?? "";
      const dryNet = neverFetch();
      const dryCreate = await runWebhook(
        ["create", "--dry-run", "--state-dir", dir, "--url", WEBHOOK_URL],
        webhookIo(dryNet.fetch),
      );
      expect(dryCreate.exitCode).toBe(0);
      expect(dryCreate.stdout).toContain("POST");
      expect(dryCreate.stdout).toContain("<redacted>");
      expect(dryCreate.stdout).not.toContain(API_KEY);
      expect(dryCreate.stdout).not.toContain(bareToken);
      expect(dryNet.count()).toBe(0);

      // Live create stores webhook id and signing secret at mode 0600 without printing them.
      const createNet = countingFetch((url, init) => {
        expect(url).toBe(
          `https://api.revenuecat.com/v2/projects/${PROJECT_ID}/integrations/webhooks`,
        );
        expect(init?.method).toBe("POST");
        expect(init?.redirect).toBe("error");
        expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${API_KEY}`);
        const sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(sent.environment).toBeNull();
        expect(sent.status).toBe("active");
        expect(sent).not.toHaveProperty("event_types");
        return jsonResponse(201, {
          object: "webhook_integration",
          id: WEBHOOK_ID,
          project_id: PROJECT_ID,
          signing_secret: SIGNING,
          name: "hapsu-l2-2026-12-09",
          url: WEBHOOK_URL,
          environment: null,
          status: "active",
          created_at: 1,
        });
      });
      const created = await runWebhook(
        ["create", "--state-dir", dir, "--url", WEBHOOK_URL],
        webhookIo(createNet.fetch),
      );
      expect(created.exitCode).toBe(0);
      expect(createNet.count()).toBe(1);
      expect(created.stdout).toContain("webhook_id_stored: yes");
      expect(created.stdout).toContain("signing_secret_present: yes");
      expect(created.stdout).toContain("signing_secret_stored: yes");
      expect(created.stdout).not.toContain(SIGNING);
      expect(created.stdout).not.toContain(API_KEY);
      const storedEnv = readFileSync(path.join(dir, "credentials.env"), "utf8");
      expect(storedEnv).toContain(`${CREDENTIAL_NAMES.webhookId}=${WEBHOOK_ID}`);
      expect(storedEnv).toContain(`${CREDENTIAL_NAMES.signingSecret}=${SIGNING}`);

      // List strips signing_secret and follows same-origin next_page.
      let listPage = 0;
      const listNet = countingFetch((url) => {
        listPage += 1;
        if (listPage === 1) {
          return jsonResponse(200, {
            object: "list",
            items: [
              {
                id: WEBHOOK_ID,
                name: "hapsu-l2-2026-12-09",
                url: WEBHOOK_URL,
                signing_secret: SIGNING,
                status: "active",
              },
            ],
            next_page: `/v2/projects/${PROJECT_ID}/integrations/webhooks?starting_after=${WEBHOOK_ID}`,
          });
        }
        expect(url).toContain(`starting_after=${WEBHOOK_ID}`);
        return jsonResponse(200, { object: "list", items: [] });
      });
      const listed = await runWebhook(["list", "--state-dir", dir], webhookIo(listNet.fetch));
      expect(listed.exitCode).toBe(0);
      expect(listNet.count()).toBe(2);
      expect(listed.stdout).toContain("hapsu-l2-2026-12-09");
      expect(listed.stdout).not.toContain("signing_secret");
      expect(listed.stdout).not.toContain(SIGNING);
      expect(listed.stdout).not.toContain(API_KEY);

      // Delete dry-run makes no call and hides secrets.
      const deleteDry = await runWebhook(
        ["delete", "--dry-run", "--state-dir", dir],
        webhookIo(dryNet.fetch),
      );
      expect(deleteDry.exitCode).toBe(0);
      expect(deleteDry.stdout).toContain("DELETE");
      expect(deleteDry.stdout).not.toContain(API_KEY);
      expect(deleteDry.stdout).not.toContain(WEBHOOK_ID);
      expect(dryNet.count()).toBe(0);

      // Delete refuses a mismatched --id when credentials.env has a stored webhook id.
      const mismatch = await runWebhook(
        ["delete", "--state-dir", dir, "--id", "wh_someone_elses"],
        webhookIo(dryNet.fetch),
      );
      expect(mismatch.exitCode).toBe(2);
      expect(mismatch.stdout).toContain("BLOCKED_ENV");
      expect(dryNet.count()).toBe(0);

      // Live delete sends DELETE to the stored webhook id and accepts HTTP 200.
      const deleteNet200 = countingFetch((url, init) => {
        expect(init?.method).toBe("DELETE");
        expect(init?.redirect).toBe("error");
        expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${API_KEY}`);
        expect(url).toBe(
          `https://api.revenuecat.com/v2/projects/${PROJECT_ID}/integrations/webhooks/${WEBHOOK_ID}`,
        );
        return jsonResponse(200, {
          object: "webhook_integration",
          id: WEBHOOK_ID,
          deleted_at: 2,
        });
      });
      const deleted200 = await runWebhook(
        ["delete", "--state-dir", dir],
        webhookIo(deleteNet200.fetch),
      );
      expect(deleted200.exitCode).toBe(0);
      expect(deleteNet200.count()).toBe(1);
      expect(deleted200.stdout).toContain("status: ok");
      expect(deleted200.stdout).toContain("deleted: yes");
      expect(deleted200.stdout).not.toContain(API_KEY);
      expect(deleted200.stdout).not.toContain(SIGNING);

      // Live delete also accepts HTTP 204 when --id matches the stored id.
      const deleteNet204 = countingFetch(() => new Response(null, { status: 204 }));
      const deleted204 = await runWebhook(
        ["delete", "--state-dir", dir, "--id", WEBHOOK_ID],
        webhookIo(deleteNet204.fetch),
      );
      expect(deleted204.exitCode).toBe(0);
      expect(deleteNet204.count()).toBe(1);
      expect(deleted204.stdout).toContain("http_status: 204");
      expect(deleted204.stdout).toContain("deleted: yes");

      // check-approval works offline.
      const tunnel = await runWebhook(
        ["check-approval", "--state-dir", dir, "--action", "tunnel"],
        webhookIo(dryNet.fetch),
      );
      expect(tunnel.exitCode).toBe(0);
      expect(tunnel.stdout).toContain("action: tunnel");
    });
  });

  it("refuses missing project_id or webhook_id on live list/delete without sending a 'missing' request", async () => {
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["webhook"]);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
      });
      const net = neverFetch();

      const listNoProject = await runWebhook(["list", "--state-dir", dir], webhookIo(net.fetch));
      expect(listNoProject.exitCode).toBe(2);
      expect(listNoProject.stdout).toContain("BLOCKED_CREDENTIALS");
      expect(net.count()).toBe(0);

      const deleteNoProject = await runWebhook(
        ["delete", "--state-dir", dir],
        webhookIo(net.fetch),
      );
      expect(deleteNoProject.exitCode).toBe(2);
      expect(deleteNoProject.stdout).toContain("BLOCKED_CREDENTIALS");
      expect(net.count()).toBe(0);

      // Add projectId, but still no webhookId -> delete must refuse with 0 network calls.
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
      });
      const deleteNoWebhookId = await runWebhook(
        ["delete", "--state-dir", dir],
        webhookIo(net.fetch),
      );
      expect(deleteNoWebhookId.exitCode).toBe(2);
      expect(deleteNoWebhookId.stdout).toContain("BLOCKED_CREDENTIALS");
      expect(net.count()).toBe(0);
    });
  });

  it("stops without retrying on 429, rejects off-origin pagination, wide creds, and sample/seeded projects", async () => {
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["webhook"]);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
        [CREDENTIAL_NAMES.webhookId]: WEBHOOK_ID,
        [CREDENTIAL_NAMES.webhookAuthorization]: RECORDER_FAKE_BEARER_VALUE,
      });

      // 429 on create -> BLOCKED_RATE_LIMIT, single call, redacted.
      const rateCreate = countingFetch(() =>
        jsonResponse(429, { message: `slow down ${API_KEY}` }, { "retry-after": "30" }),
      );
      const created429 = await runWebhook(
        ["create", "--state-dir", dir, "--url", WEBHOOK_URL],
        webhookIo(rateCreate.fetch),
      );
      expect(created429.exitCode).toBe(2);
      expect(rateCreate.count()).toBe(1);
      expect(created429.stdout).toContain("BLOCKED_RATE_LIMIT");
      expect(created429.stdout).not.toContain(API_KEY);

      // 429 on delete -> BLOCKED_RATE_LIMIT, single call.
      const rateDelete = countingFetch(() => jsonResponse(429, { message: "rate limited" }));
      const deleted429 = await runWebhook(
        ["delete", "--state-dir", dir],
        webhookIo(rateDelete.fetch),
      );
      expect(deleted429.exitCode).toBe(2);
      expect(rateDelete.count()).toBe(1);
      expect(deleted429.stdout).toContain("BLOCKED_RATE_LIMIT");

      // 404 on delete -> BLOCKED_ENV, single call.
      const notFoundDelete = countingFetch(() => jsonResponse(404, { message: "not found" }));
      const deleted404 = await runWebhook(
        ["delete", "--state-dir", dir],
        webhookIo(notFoundDelete.fetch),
      );
      expect(deleted404.exitCode).toBe(2);
      expect(notFoundDelete.count()).toBe(1);
      expect(deleted404.stdout).toContain("BLOCKED_ENV");
      expect(deleted404.stdout).toContain("http_status: 404");

      // Off-origin next_page on list -> BLOCKED_ENV.
      const evilList = countingFetch(() =>
        jsonResponse(200, {
          object: "list",
          items: [],
          next_page: "https://evil.example/v2/projects/other/integrations/webhooks",
        }),
      );
      const badPage = await runWebhook(["list", "--state-dir", dir], webhookIo(evilList.fetch));
      expect(badPage.exitCode).toBe(2);
      expect(evilList.count()).toBe(1);
      expect(badPage.stdout).toContain("BLOCKED_ENV");

      // Wide credentials.env mode (0644) -> 0 network calls.
      const net = neverFetch();
      chmodSync(path.join(dir, "credentials.env"), 0o644);
      const wide = await runWebhook(["delete", "--state-dir", dir], webhookIo(net.fetch));
      expect(wide.exitCode).toBe(2);
      expect(wide.stdout).toContain("0600");
      expect(net.count()).toBe(0);
      chmodSync(path.join(dir, "credentials.env"), 0o600);

      // Project listed as sample or seeded in projects.json -> refused with 0 network calls.
      for (const role of ["sample", "seeded"]) {
        writeFileSync(
          path.join(dir, "projects.json"),
          JSON.stringify({
            version: 1,
            projects: [{ service: "revenuecat", role, project_id: PROJECT_ID }],
          }),
        );
        const refused = await runWebhook(["list", "--state-dir", dir], webhookIo(net.fetch));
        expect(refused.exitCode).toBe(2);
        expect(refused.stdout).toContain(role);
        expect(net.count()).toBe(0);
      }
    });
  });

  it("handles create responses without signing_secret cleanly", async () => {
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["webhook"]);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
        [CREDENTIAL_NAMES.webhookAuthorization]: RECORDER_FAKE_BEARER_VALUE,
      });
      const createNet = countingFetch(() =>
        jsonResponse(201, {
          object: "webhook_integration",
          id: WEBHOOK_ID,
          project_id: PROJECT_ID,
          name: "hapsu-l2-2026-12-09",
          url: WEBHOOK_URL,
          environment: null,
          status: "active",
        }),
      );
      const res = await runWebhook(
        ["create", "--state-dir", dir, "--url", WEBHOOK_URL],
        webhookIo(createNet.fetch),
      );
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("webhook_id_stored: yes");
      expect(res.stdout).toContain("signing_secret_present: no");
      expect(res.stdout).toContain("signing_secret_stored: no");
    });
  });
});

describe("H12 RevenueCat L2 Test Store purchase script (offline & mock browser)", () => {
  it("keeps browser callback free of TS annotations and enforces dry-run, approval, and env-key isolation", async () => {
    const callbackSource = callBuy.toString();
    expect(callbackSource).not.toContain("PageArg");
    expect(callbackSource).not.toContain(" as ");

    await withTempDir(async (dir) => {
      const noApproval = await runPurchase(["--state-dir", dir], {
        env: {},
        home: "/tmp",
        randomHex: () => "abcd1234",
        launch: async () => {
          throw new Error("browser launched");
        },
      });
      expect(noApproval.exitCode).toBe(2);
      expect(noApproval.stdout).toContain("BLOCKED_APPROVAL");

      writeApprovals(dir, ["test_store_purchase"]);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.testStoreApiKey]: TEST_STORE_KEY,
      });

      const dry = await runPurchase(
        ["--dry-run", "--state-dir", dir, "--app-user-id", "hapsu_l2_tester"],
        {
          env: {},
          home: "/tmp",
          randomHex: () => "abcd1234",
          launch: async () => {
            throw new Error("browser launched");
          },
        },
      );
      expect(dry.exitCode).toBe(0);
      expect(dry.stdout).toContain("1.15.0");
      expect(dry.stdout).toContain("<redacted>");
      expect(dry.stdout).toContain("network: none");
      expect(dry.stdout).not.toContain(TEST_STORE_KEY);

      // Missing SDK -> BLOCKED_APPROVAL and strips pw: from DEBUG.
      const prevDebug = process.env.DEBUG;
      process.env.DEBUG = "pw:api,other";
      let debugAfter = "";
      try {
        const noSdk = await runPurchase(
          ["--state-dir", dir, "--sdk-dir", path.join(dir, "missing-sdk")],
          {
            env: { HAPSU_HARNESS_REVENUECAT_TEST_STORE_API_KEY: TEST_STORE_KEY },
            home: "/tmp",
            randomHex: () => "abcd1234",
            launch: async () => {
              throw new Error("browser launched");
            },
          },
        );
        debugAfter = process.env.DEBUG ?? "";
        expect(noSdk.exitCode).toBe(2);
        expect(noSdk.stdout).toContain("BLOCKED_APPROVAL");
        expect(noSdk.stdout).not.toContain(TEST_STORE_KEY);
      } finally {
        if (prevDebug === undefined) delete process.env.DEBUG;
        else process.env.DEBUG = prevDebug;
      }
      expect(debugAfter).toBe("other");

      // Ignores environment key when credentials.env lacks testStoreApiKey.
      writePrivateCredentials(dir, { [CREDENTIAL_NAMES.projectId]: PROJECT_ID });
      const envOnly = await runPurchase(["--state-dir", dir], {
        env: { HAPSU_HARNESS_REVENUECAT_TEST_STORE_API_KEY: TEST_STORE_KEY },
        home: "/tmp",
        randomHex: () => "abcd1234",
        launch: async () => {
          throw new Error("browser launched");
        },
      });
      expect(envOnly.exitCode).toBe(2);
      expect(envOnly.stdout).toContain(CREDENTIAL_NAMES.testStoreApiKey);
      expect(envOnly.stdout).not.toContain(TEST_STORE_KEY);
    });
  });

  it("completes a mocked Test Store purchase, rejects Stripe frames, and reports missing Playwright as BLOCKED_APPROVAL", async () => {
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["test_store_purchase"]);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.testStoreApiKey]: TEST_STORE_KEY,
      });

      // SDK version below floor -> BLOCKED_ENV, browser never launched.
      const oldSdk = writeStubSdk(path.join(dir, "old"), "1.14.9");
      const tooOld = await runPurchase(["--state-dir", dir, "--sdk-dir", oldSdk], {
        env: {},
        home: "/tmp",
        randomHex: () => "abcd1234",
        launch: async () => {
          throw new Error("browser launched");
        },
      });
      expect(tooOld.exitCode).toBe(2);
      expect(tooOld.stdout).toContain("BLOCKED_ENV");

      const sdkDir = writeStubSdk(path.join(dir, "ok"), "1.15.0");

      // Happy path with mocked Playwright Browser clicking "Test valid purchase".
      let clickedButton = false;
      let resolveBuy: ((value: unknown) => void) | undefined;
      let closed = false;
      const happyBrowser: Browser = {
        async newPage(): Promise<BrowserPage> {
          return {
            async goto() {
              return undefined;
            },
            async evaluate(_fn: unknown, arg?: unknown): Promise<never> {
              if (arg === undefined) return true as never;
              return new Promise((resolve) => {
                resolveBuy = resolve;
              }) as never;
            },
            getByRole(_role, options) {
              return {
                async allInnerTexts() {
                  return ["Cancel", "Test valid purchase"];
                },
                async click() {
                  expect(options?.name).toBe("Test valid purchase");
                  clickedButton = true;
                  resolveBuy?.({
                    ok: true,
                    packageId: "$rc_monthly",
                    entitlementCount: 1,
                  });
                },
              };
            },
            frames() {
              return [{ url: () => "http://127.0.0.1:1234/" }];
            },
            async close() {},
          };
        },
        async close() {
          closed = true;
        },
      };
      const ok = await runPurchase(
        ["--state-dir", dir, "--sdk-dir", sdkDir, "--app-user-id", "hapsu_l2_mock"],
        {
          env: {},
          home: "/tmp",
          randomHex: () => "abcd1234",
          launch: async () => happyBrowser,
        },
      );
      expect(ok.exitCode).toBe(0);
      expect(clickedButton).toBe(true);
      expect(closed).toBe(true);
      expect(ok.stdout).toContain("status: ok");
      expect(ok.stdout).toContain("button: Test valid purchase");
      expect(ok.stdout).toContain("package: $rc_monthly");
      expect(ok.stdout).not.toContain(TEST_STORE_KEY);

      // Card checkout frame detected -> BLOCKED_NEEDS_HUMAN and no unhandled rejection on close.
      let rejectPending: ((reason: Error) => void) | undefined;
      const stripeBrowser: Browser = {
        async newPage(): Promise<BrowserPage> {
          let calls = 0;
          return {
            async goto() {
              return undefined;
            },
            async evaluate(_fn: unknown, arg?: unknown): Promise<never> {
              if (arg === undefined) return true as never;
              return new Promise((_resolve, reject) => {
                rejectPending = reject;
              }) as never;
            },
            getByRole() {
              return {
                async allInnerTexts() {
                  return [];
                },
                async click() {
                  throw new Error("should not click");
                },
              };
            },
            frames() {
              calls += 1;
              return calls >= 2
                ? [{ url: () => "https://js.stripe.com/v3/elements" }]
                : [{ url: () => "http://127.0.0.1:1234/" }];
            },
            async close() {},
          };
        },
        async close() {
          rejectPending?.(new Error("Target browser has been closed"));
        },
      };
      const stripeBlocked = await runPurchase(["--state-dir", dir, "--sdk-dir", sdkDir], {
        env: {},
        home: "/tmp",
        randomHex: () => "abcd1234",
        launch: async () => stripeBrowser,
      });
      expect(stripeBlocked.exitCode).toBe(2);
      expect(stripeBlocked.stdout).toContain("BLOCKED_NEEDS_HUMAN");
      expect(stripeBlocked.stdout).toContain("card checkout frame");

      // Missing Playwright package -> BLOCKED_APPROVAL.
      const missingPkg = await runPurchase(["--state-dir", dir, "--sdk-dir", sdkDir], {
        env: {},
        home: "/tmp",
        randomHex: () => "abcd1234",
        launch: async () => {
          const err = new Error(
            "Cannot find package 'playwright' imported from purchase.ts",
          ) as Error & {
            code: string;
          };
          err.code = "ERR_MODULE_NOT_FOUND";
          throw err;
        },
      });
      expect(missingPkg.exitCode).toBe(2);
      expect(missingPkg.stdout).toContain("BLOCKED_APPROVAL");

      // Missing Playwright browser binary -> BLOCKED_APPROVAL.
      const missingBrowser = await runPurchase(["--state-dir", dir, "--sdk-dir", sdkDir], {
        env: {},
        home: "/tmp",
        randomHex: () => "abcd1234",
        launch: async () => {
          throw new Error("browserType.launch: Executable doesn't exist at /path");
        },
      });
      expect(missingBrowser.exitCode).toBe(2);
      expect(missingBrowser.stdout).toContain("BLOCKED_APPROVAL");
    });
  });
});
