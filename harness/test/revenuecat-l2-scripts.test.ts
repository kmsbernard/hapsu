import { createHmac } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Browser, BrowserPage } from "playwright";
import { describe, expect, it } from "vitest";
import {
  API_ORIGIN,
  buildCreatePlan,
  CREDENTIAL_NAMES,
  evaluateApproval,
  isHttpsPublicUrl,
  matchSuccessButton,
  RECORDER_FAKE_BEARER_VALUE,
  redactJson,
  redactText,
  repoRoot,
  STATE_MARKER_FILENAME,
  safeAppUserId,
  secretValues,
  versionAtLeast,
  writeApprovals,
  writeOwnershipMarker,
  writePrivateCredentials,
  writeScratchProject,
} from "../../harness/recorders/rn/agent/revenuecat/lib.ts";
import {
  callBuy,
  loadChromium,
  playwrightSearchDirs,
  runPurchase,
} from "../../harness/recorders/rn/agent/revenuecat/purchase.ts";
import { runWebhook, type WebhookIo } from "../../harness/recorders/rn/agent/revenuecat/webhook.ts";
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

function webhookIo(
  fetchImpl: typeof fetch,
  stdin = "",
  overrides: Partial<WebhookIo> = {},
): WebhookIo {
  return {
    fetch: fetchImpl,
    readStdin: async () => stdin,
    now: () => new Date("2026-12-09T03:04:05Z"),
    env: {
      HAPSU_HARNESS_REVENUECAT_SECRET_API_KEY: "from-the-environment",
      HAPSU_HARNESS_REVENUECAT_PROJECT_ID: "env_project_should_be_ignored",
    },
    home: "/tmp",
    ...overrides,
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

describe("H12 RevenueCat L2 fail-closed project authorization (projects.json)", () => {
  const BAD_REGISTRY_CASES: readonly {
    readonly name: string;
    readonly projectsJson: string | undefined;
    readonly expectedStatus: "BLOCKED_ENV" | "BLOCKED_CREDENTIALS";
  }[] = [
    {
      name: "missing projects.json",
      projectsJson: undefined,
      expectedStatus: "BLOCKED_ENV",
    },
    {
      name: "malformed projects.json",
      projectsJson: "{not-json",
      expectedStatus: "BLOCKED_ENV",
    },
    {
      name: "missing projects array",
      projectsJson: JSON.stringify({ version: 1 }),
      expectedStatus: "BLOCKED_ENV",
    },
    {
      name: "non-array projects field",
      projectsJson: JSON.stringify({ version: 1, projects: {} }),
      expectedStatus: "BLOCKED_ENV",
    },
    {
      name: "unknown / unlisted project ID",
      projectsJson: JSON.stringify({
        version: 1,
        projects: [
          {
            service: "revenuecat",
            role: "scratch",
            host: API_ORIGIN,
            project_id: "proj_different_id",
          },
        ],
      }),
      expectedStatus: "BLOCKED_CREDENTIALS",
    },
    {
      name: "revenuecat seeded project",
      projectsJson: JSON.stringify({
        version: 1,
        projects: [
          {
            service: "revenuecat",
            role: "seeded",
            host: API_ORIGIN,
            project_id: PROJECT_ID,
          },
        ],
      }),
      expectedStatus: "BLOCKED_CREDENTIALS",
    },
    {
      name: "revenuecat sample project",
      projectsJson: JSON.stringify({
        version: 1,
        projects: [
          {
            service: "revenuecat",
            role: "sample",
            host: API_ORIGIN,
            project_id: PROJECT_ID,
          },
        ],
      }),
      expectedStatus: "BLOCKED_CREDENTIALS",
    },
  ];

  it.each(BAD_REGISTRY_CASES)(
    "refuses live create, list, delete, and purchase on $name with zero fetch or browser activity",
    async ({ projectsJson, expectedStatus }) => {
      await withTempDir(async (dir) => {
        writeApprovals(dir, ["webhook", "test_store_purchase"]);
        writePrivateCredentials(dir, {
          [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
          [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
          [CREDENTIAL_NAMES.testStoreApiKey]: TEST_STORE_KEY,
          [CREDENTIAL_NAMES.webhookAuthorization]: RECORDER_FAKE_BEARER_VALUE,
          [CREDENTIAL_NAMES.webhookId]: WEBHOOK_ID,
        });
        if (projectsJson !== undefined) {
          writeFileSync(path.join(dir, "projects.json"), projectsJson);
        }

        const net = neverFetch();
        const createRes = await runWebhook(
          ["create", "--state-dir", dir, "--url", WEBHOOK_URL],
          webhookIo(net.fetch),
        );
        expect(createRes.exitCode).toBe(2);
        expect(createRes.stdout).toContain(expectedStatus);

        const listRes = await runWebhook(["list", "--state-dir", dir], webhookIo(net.fetch));
        expect(listRes.exitCode).toBe(2);
        expect(listRes.stdout).toContain(expectedStatus);

        const deleteRes = await runWebhook(["delete", "--state-dir", dir], webhookIo(net.fetch));
        expect(deleteRes.exitCode).toBe(2);
        expect(deleteRes.stdout).toContain(expectedStatus);
        expect(net.count()).toBe(0);

        let browserLaunched = false;
        const sdkDir = writeStubSdk(dir, "1.15.0");
        const purchaseRes = await runPurchase(["--state-dir", dir, "--sdk-dir", sdkDir], {
          env: {},
          home: "/tmp",
          randomHex: () => "abcd1234",
          launch: async () => {
            browserLaunched = true;
            throw new Error("browser launched");
          },
        });
        expect(purchaseRes.exitCode).toBe(2);
        expect(purchaseRes.stdout).toContain(expectedStatus);
        expect(browserLaunched).toBe(false);
      });
    },
  );

  it("refuses purchase without HAPSU_HARNESS_REVENUECAT_PROJECT_ID even when projects.json is valid", async () => {
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["test_store_purchase"]);
      writeScratchProject(dir, PROJECT_ID);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.testStoreApiKey]: TEST_STORE_KEY,
      });
      const sdkDir = writeStubSdk(dir, "1.15.0");
      let browserLaunched = false;
      const res = await runPurchase(["--state-dir", dir, "--sdk-dir", sdkDir], {
        env: {},
        home: "/tmp",
        randomHex: () => "abcd1234",
        launch: async () => {
          browserLaunched = true;
          throw new Error("browser launched");
        },
      });
      expect(res.exitCode).toBe(2);
      expect(res.stdout).toContain("BLOCKED_CREDENTIALS");
      expect(res.stdout).toContain(CREDENTIAL_NAMES.projectId);
      expect(browserLaunched).toBe(false);
    });
  });

  it("allows live list when project is authorized as revenuecat scratch in projects.json", async () => {
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["webhook"]);
      writeScratchProject(dir, PROJECT_ID);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
      });
      const net = countingFetch(() => jsonResponse(200, { object: "list", items: [] }));
      const res = await runWebhook(["list", "--state-dir", dir], webhookIo(net.fetch));
      expect(res.exitCode).toBe(0);
      expect(net.count()).toBe(1);
    });
  });
});

describe("H12 RevenueCat L2 webhook trigger script (create, list, delete, store, check-approval)", () => {
  it("refuses state directories inside the repo and missing approvals with zero network calls", async () => {
    const net = neverFetch();
    const insideRepo = await runWebhook(
      [
        "check-approval",
        "--state-dir",
        path.join(repoRoot(), "harness/recorders/rn"),
        "--action",
        "tunnel",
      ],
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

  it("rejects store --dry-run and check-approval --dry-run without reading stdin or writing files", async () => {
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["keys", "tunnel"]);
      const net = neverFetch();
      let stdinRead = false;
      const storeDry = await runWebhook(
        ["store", "--dry-run", "--state-dir", dir, "--name", CREDENTIAL_NAMES.secretApiKey],
        webhookIo(net.fetch, "", {
          readStdin: async () => {
            stdinRead = true;
            return `${API_KEY}\n`;
          },
        }),
      );
      expect(storeDry.exitCode).toBe(2);
      expect(storeDry.stdout).toContain("BLOCKED_ENV");
      expect(storeDry.stdout).toContain("create, list, delete");
      expect(stdinRead).toBe(false);
      expect(existsSync(path.join(dir, "credentials.env"))).toBe(false);
      expect(net.count()).toBe(0);

      const checkDry = await runWebhook(
        ["check-approval", "--dry-run", "--state-dir", dir, "--action", "tunnel"],
        webhookIo(net.fetch),
      );
      expect(checkDry.exitCode).toBe(2);
      expect(checkDry.stdout).toContain("BLOCKED_ENV");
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

  it("creates, lists, blocks duplicate create, deletes stored webhook, and clears webhook id while keeping signing secret", async () => {
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["keys", "webhook", "tunnel"]);
      writeScratchProject(dir, PROJECT_ID);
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
      expect(dryCreate.stdout).toContain("project_authorized: yes");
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

      // Repeated create is refused while an outstanding webhook id is recorded.
      const repeatCreate = await runWebhook(
        ["create", "--state-dir", dir, "--url", WEBHOOK_URL],
        webhookIo(dryNet.fetch),
      );
      expect(repeatCreate.exitCode).toBe(2);
      expect(repeatCreate.stdout).toContain("BLOCKED_ENV");
      expect(repeatCreate.stdout).toContain("outstanding webhook id");
      expect(dryNet.count()).toBe(0);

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
      expect(deleteDry.stdout).toContain("stored_webhook_id_present: yes");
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

      // Live delete sends DELETE to the stored webhook id, accepts HTTP 200,
      // clears webhookId + state marker, and preserves signing_secret.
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
      expect(deleted200.stdout).toContain("webhook_id_cleared: yes");
      expect(deleted200.stdout).not.toContain(API_KEY);
      expect(deleted200.stdout).not.toContain(SIGNING);

      const postDeleteEnv = readFileSync(path.join(dir, "credentials.env"), "utf8");
      expect(postDeleteEnv).not.toContain(CREDENTIAL_NAMES.webhookId);
      expect(postDeleteEnv).toContain(`${CREDENTIAL_NAMES.signingSecret}=${SIGNING}`);
      expect(existsSync(path.join(dir, STATE_MARKER_FILENAME))).toBe(false);

      // After confirmed delete, a fresh create succeeds and HTTP 204 delete with matching --id succeeds.
      const createAgain = await runWebhook(
        ["create", "--state-dir", dir, "--url", WEBHOOK_URL],
        webhookIo(createNet.fetch),
      );
      expect(createAgain.exitCode).toBe(0);
      const deleteNet204 = countingFetch(() => new Response(null, { status: 204 }));
      const deleted204 = await runWebhook(
        ["delete", "--state-dir", dir, "--id", WEBHOOK_ID],
        webhookIo(deleteNet204.fetch),
      );
      expect(deleted204.exitCode).toBe(0);
      expect(deleteNet204.count()).toBe(1);
      expect(deleted204.stdout).toContain("http_status: 204");
      expect(deleted204.stdout).toContain("deleted: yes");
      expect(deleted204.stdout).toContain("webhook_id_cleared: yes");

      // check-approval works offline.
      const tunnel = await runWebhook(
        ["check-approval", "--state-dir", dir, "--action", "tunnel"],
        webhookIo(dryNet.fetch),
      );
      expect(tunnel.exitCode).toBe(0);
      expect(tunnel.stdout).toContain("action: tunnel");
    });
  });

  it("refuses delete --id when no stored webhook id exists (zero fetch calls)", async () => {
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["webhook"]);
      writeScratchProject(dir, PROJECT_ID);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
      });
      const net = neverFetch();

      const deleteNoFlag = await runWebhook(["delete", "--state-dir", dir], webhookIo(net.fetch));
      expect(deleteNoFlag.exitCode).toBe(2);
      expect(deleteNoFlag.stdout).toContain("BLOCKED_CREDENTIALS");
      expect(net.count()).toBe(0);

      const deleteUnrecorded = await runWebhook(
        ["delete", "--state-dir", dir, "--id", "wh_unrecorded_synthetic"],
        webhookIo(net.fetch),
      );
      expect(deleteUnrecorded.exitCode).toBe(2);
      expect(deleteUnrecorded.stdout).toContain("BLOCKED_CREDENTIALS");
      expect(deleteUnrecorded.stdout).toContain("no stored webhook id");
      expect(net.count()).toBe(0);
    });
  });

  it("escalates uncertain create (201 without valid id) and blocks subsequent create until resolved", async () => {
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["webhook"]);
      writeScratchProject(dir, PROJECT_ID);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
        [CREDENTIAL_NAMES.webhookAuthorization]: RECORDER_FAKE_BEARER_VALUE,
      });

      const badIdCreate = countingFetch(() =>
        jsonResponse(201, {
          object: "webhook_integration",
          signing_secret: SIGNING,
          status: "active",
        }),
      );
      const res = await runWebhook(
        ["create", "--state-dir", dir, "--url", WEBHOOK_URL],
        webhookIo(badIdCreate.fetch),
      );
      expect(res.exitCode).toBe(2);
      expect(badIdCreate.count()).toBe(1);
      expect(res.stdout).toContain("status: BLOCKED_NEEDS_HUMAN");
      expect(res.stdout).toContain("webhook_id_stored: no");
      expect(res.stdout).toContain("signing_secret_stored: no");
      expect(res.stdout).toContain("cleanup_required: yes");
      expect(res.stdout).toContain("do_not_revoke_secret_key: yes");
      expect(res.stdout).not.toContain(SIGNING);

      // Must NOT persist an orphaned signing secret without a webhook id.
      const envText = readFileSync(path.join(dir, "credentials.env"), "utf8");
      expect(envText).not.toContain(CREDENTIAL_NAMES.webhookId);
      expect(envText).not.toContain(CREDENTIAL_NAMES.signingSecret);

      // Must persist uncertain_create state marker and block a blind retry create.
      const marker = JSON.parse(
        readFileSync(path.join(dir, STATE_MARKER_FILENAME), "utf8"),
      ) as Record<string, unknown>;
      expect(marker.status).toBe("uncertain_create");

      const retryNet = neverFetch();
      const retry = await runWebhook(
        ["create", "--state-dir", dir, "--url", WEBHOOK_URL],
        webhookIo(retryNet.fetch),
      );
      expect(retry.exitCode).toBe(2);
      expect(retry.stdout).toContain("BLOCKED_NEEDS_HUMAN");
      expect(retry.stdout).toContain("cleanup_required: yes");
      expect(retryNet.count()).toBe(0);
    });
  });

  it("escalates credential persistence failure after 201 and blocks subsequent create", async () => {
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["webhook"]);
      writeScratchProject(dir, PROJECT_ID);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
        [CREDENTIAL_NAMES.webhookAuthorization]: RECORDER_FAKE_BEARER_VALUE,
      });

      const createNet = countingFetch(() =>
        jsonResponse(201, {
          object: "webhook_integration",
          id: WEBHOOK_ID,
          signing_secret: SIGNING,
          status: "active",
        }),
      );
      const res = await runWebhook(
        ["create", "--state-dir", dir, "--url", WEBHOOK_URL],
        webhookIo(createNet.fetch, "", {
          writeCredentials: () => ({ ok: false, detail: "simulated disk full" }),
        }),
      );
      expect(res.exitCode).toBe(2);
      expect(createNet.count()).toBe(1);
      expect(res.stdout).toContain("status: BLOCKED_NEEDS_HUMAN");
      expect(res.stdout).toContain("webhook_id_stored: no");
      expect(res.stdout).toContain("cleanup_required: yes");
      expect(res.stdout).toContain("do_not_revoke_secret_key: yes");
      expect(res.stdout).not.toContain(SIGNING);
      expect(res.stdout).not.toContain(API_KEY);

      const marker = JSON.parse(
        readFileSync(path.join(dir, STATE_MARKER_FILENAME), "utf8"),
      ) as Record<string, unknown>;
      expect(marker.status).toBe("uncertain_create");

      const retryNet = neverFetch();
      const retry = await runWebhook(
        ["create", "--state-dir", dir, "--url", WEBHOOK_URL],
        webhookIo(retryNet.fetch),
      );
      expect(retry.exitCode).toBe(2);
      expect(retry.stdout).toContain("BLOCKED_NEEDS_HUMAN");
      expect(retryNet.count()).toBe(0);
    });
  });

  it("blocks create on an active ownership marker without a stored webhook id and supports recovery via store + delete (R2-1)", async () => {
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["keys", "webhook"]);
      writeScratchProject(dir, PROJECT_ID);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
        [CREDENTIAL_NAMES.webhookAuthorization]: RECORDER_FAKE_BEARER_VALUE,
      });
      writeOwnershipMarker(dir, {
        version: 1,
        status: "active",
        name: "hapsu-l2-prior",
        created_at: "2026-12-08T00:00:00.000Z",
      });
      const markerPath = path.join(dir, STATE_MARKER_FILENAME);
      const originalMarker = readFileSync(markerPath, "utf8");

      const net = neverFetch();
      const blockedRes = await runWebhook(
        ["create", "--state-dir", dir, "--url", WEBHOOK_URL],
        webhookIo(net.fetch),
      );
      expect(blockedRes.exitCode).toBe(2);
      expect(blockedRes.stdout).toContain("status: BLOCKED_NEEDS_HUMAN");
      expect(blockedRes.stdout).toContain("cleanup_required: yes");
      expect(blockedRes.stdout).toContain("do_not_revoke_secret_key: yes");
      expect(blockedRes.stdout).toContain("hapsu-l2-prior");
      expect(net.count()).toBe(0);
      expect(readFileSync(markerPath, "utf8")).toBe(originalMarker);

      // Recovery transition: restore the verified webhook id via store, delete it remotely,
      // then confirm a fresh create is permitted again.
      const stored = await runWebhook(
        ["store", "--state-dir", dir, "--name", CREDENTIAL_NAMES.webhookId],
        webhookIo(net.fetch, `${WEBHOOK_ID}\n`),
      );
      expect(stored.exitCode).toBe(0);

      const deleteNet = countingFetch(() =>
        jsonResponse(200, { object: "webhook_integration", id: WEBHOOK_ID, deleted_at: 3 }),
      );
      const deleted = await runWebhook(["delete", "--state-dir", dir], webhookIo(deleteNet.fetch));
      expect(deleted.exitCode).toBe(0);
      expect(deleteNet.count()).toBe(1);
      expect(existsSync(markerPath)).toBe(false);

      const createNet = countingFetch(() =>
        jsonResponse(201, {
          object: "webhook_integration",
          id: "wh_recovered_new",
          status: "active",
        }),
      );
      const recreated = await runWebhook(
        ["create", "--state-dir", dir, "--url", WEBHOOK_URL],
        webhookIo(createNet.fetch),
      );
      expect(recreated.exitCode).toBe(0);
      expect(createNet.count()).toBe(1);
    });
  });

  it("reports confirmed remote DELETE separately when local credential or marker cleanup fails (R2-2)", async () => {
    // Case A: removeCredential throws after HTTP 200 DELETE.
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["webhook"]);
      writeScratchProject(dir, PROJECT_ID);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
        [CREDENTIAL_NAMES.webhookId]: WEBHOOK_ID,
      });
      writeOwnershipMarker(dir, {
        version: 1,
        status: "active",
        name: "hapsu-l2-2026-12-09",
        created_at: "2026-12-09T00:00:00.000Z",
      });

      const delNet = countingFetch(() =>
        jsonResponse(200, { object: "webhook_integration", id: WEBHOOK_ID, deleted_at: 2 }),
      );
      const res = await runWebhook(
        ["delete", "--state-dir", dir],
        webhookIo(delNet.fetch, "", {
          removeCredential: () => {
            throw new Error(`EACCES updating credentials.env for ${API_KEY}`);
          },
        }),
      );
      expect(res.exitCode).toBe(2);
      expect(delNet.count()).toBe(1);
      expect(res.stdout).toContain("remote_deleted: yes");
      expect(res.stdout).toContain("deleted: yes");
      expect(res.stdout).toContain("local_cleanup_complete: no");
      expect(res.stdout).toContain("webhook_id_removed: no");
      expect(res.stdout).toContain("ownership_marker_cleared: yes");
      expect(res.stdout).not.toContain(API_KEY);
    });

    // Case B: clearMarker returns { ok: false } after HTTP 204 DELETE.
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["webhook"]);
      writeScratchProject(dir, PROJECT_ID);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
        [CREDENTIAL_NAMES.webhookId]: WEBHOOK_ID,
      });
      writeOwnershipMarker(dir, {
        version: 1,
        status: "active",
        name: "hapsu-l2-2026-12-09",
        created_at: "2026-12-09T00:00:00.000Z",
      });

      const delNet = countingFetch(() => new Response(null, { status: 204 }));
      const res = await runWebhook(
        ["delete", "--state-dir", dir],
        webhookIo(delNet.fetch, "", {
          clearMarker: () => ({ ok: false, detail: "EPERM unlinking state marker" }),
        }),
      );
      expect(res.exitCode).toBe(2);
      expect(delNet.count()).toBe(1);
      expect(res.stdout).toContain("remote_deleted: yes");
      expect(res.stdout).toContain("deleted: yes");
      expect(res.stdout).toContain("local_cleanup_complete: no");
      expect(res.stdout).toContain("webhook_id_removed: yes");
      expect(res.stdout).toContain("ownership_marker_cleared: no");
      expect(existsSync(path.join(dir, STATE_MARKER_FILENAME))).toBe(true);
    });

    // Case C: both removeCredential returns { ok: false } and clearMarker throws.
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["webhook"]);
      writeScratchProject(dir, PROJECT_ID);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
        [CREDENTIAL_NAMES.webhookId]: WEBHOOK_ID,
      });

      const delNet = countingFetch(() => new Response(null, { status: 200 }));
      const res = await runWebhook(
        ["delete", "--state-dir", dir],
        webhookIo(delNet.fetch, "", {
          removeCredential: () => ({ ok: false, detail: "EROFS" }),
          clearMarker: () => {
            throw new Error("EROFS marker");
          },
        }),
      );
      expect(res.exitCode).toBe(2);
      expect(delNet.count()).toBe(1);
      expect(res.stdout).toContain("remote_deleted: yes");
      expect(res.stdout).toContain("local_cleanup_complete: no");
      expect(res.stdout).toContain("webhook_id_removed: no");
      expect(res.stdout).toContain("ownership_marker_cleared: no");
    });
  });

  it("handles response.text() failures, rejected fetch, and HTTP 500 inside structured error handling (R2-3)", async () => {
    const failingBodyResponse = (status: number, errMsg: string): Response =>
      ({
        status,
        ok: status >= 200 && status < 300,
        headers: new Headers(),
        text: async () => {
          throw new Error(errMsg);
        },
      }) as unknown as Response;

    // 1. create HTTP 201 whose response.text() rejects -> BLOCKED_NEEDS_HUMAN, uncertain_create retained, repeat blocked.
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["webhook"]);
      writeScratchProject(dir, PROJECT_ID);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
        [CREDENTIAL_NAMES.webhookAuthorization]: RECORDER_FAKE_BEARER_VALUE,
      });
      const postNet = countingFetch(() =>
        failingBodyResponse(201, `stream reset while reading ${API_KEY}`),
      );
      const res = await runWebhook(
        ["create", "--state-dir", dir, "--url", WEBHOOK_URL],
        webhookIo(postNet.fetch),
      );
      expect(res.exitCode).toBe(2);
      expect(postNet.count()).toBe(1);
      expect(res.stdout).toContain("status: BLOCKED_NEEDS_HUMAN");
      expect(res.stdout).toContain("http_status: 201");
      expect(res.stdout).toContain("cleanup_required: yes");
      expect(res.stdout).toContain("do_not_revoke_secret_key: yes");
      expect(res.stdout).not.toContain(API_KEY);
      const marker = JSON.parse(
        readFileSync(path.join(dir, STATE_MARKER_FILENAME), "utf8"),
      ) as Record<string, unknown>;
      expect(marker.status).toBe("uncertain_create");

      const repeatNet = neverFetch();
      const repeat = await runWebhook(
        ["create", "--state-dir", dir, "--url", WEBHOOK_URL],
        webhookIo(repeatNet.fetch),
      );
      expect(repeat.exitCode).toBe(2);
      expect(repeat.stdout).toContain("BLOCKED_NEEDS_HUMAN");
      expect(repeatNet.count()).toBe(0);
    });

    // 2. delete HTTP 200 and 204 whose response.text() rejects -> remote deletion still confirmed + local cleanup succeeds.
    for (const status of [200, 204]) {
      await withTempDir(async (dir) => {
        writeApprovals(dir, ["webhook"]);
        writeScratchProject(dir, PROJECT_ID);
        writePrivateCredentials(dir, {
          [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
          [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
          [CREDENTIAL_NAMES.webhookId]: WEBHOOK_ID,
        });
        writeOwnershipMarker(dir, {
          version: 1,
          status: "active",
          name: "hapsu-l2-2026-12-09",
          created_at: "2026-12-09T00:00:00.000Z",
        });
        const delNet = countingFetch(() => failingBodyResponse(status, "truncated trailing body"));
        const res = await runWebhook(["delete", "--state-dir", dir], webhookIo(delNet.fetch));
        expect(res.exitCode).toBe(0);
        expect(delNet.count()).toBe(1);
        expect(res.stdout).toContain("remote_deleted: yes");
        expect(res.stdout).toContain("local_cleanup_complete: yes");
        expect(res.stdout).toContain("body_unreadable: yes");
        expect(readFileSync(path.join(dir, "credentials.env"), "utf8")).not.toContain(WEBHOOK_ID);
        expect(existsSync(path.join(dir, STATE_MARKER_FILENAME))).toBe(false);
      });
    }

    // 3. list HTTP 200 whose response.text() rejects -> structured redacted BLOCKED_ENV (no uncaught throw).
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["webhook"]);
      writeScratchProject(dir, PROJECT_ID);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
      });
      const listNet = countingFetch(() => failingBodyResponse(200, `EOF leak ${API_KEY}`));
      const res = await runWebhook(["list", "--state-dir", dir], webhookIo(listNet.fetch));
      expect(res.exitCode).toBe(2);
      expect(listNet.count()).toBe(1);
      expect(res.stdout).toContain("status: BLOCKED_ENV");
      expect(res.stdout).not.toContain(API_KEY);
    });

    // 4. create rejected fetch and HTTP 500 -> both retain uncertain_create and block repeat create with 0 POST calls.
    for (const kind of ["fetch-reject", "http-500"] as const) {
      await withTempDir(async (dir) => {
        writeApprovals(dir, ["webhook"]);
        writeScratchProject(dir, PROJECT_ID);
        writePrivateCredentials(dir, {
          [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
          [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
          [CREDENTIAL_NAMES.webhookAuthorization]: RECORDER_FAKE_BEARER_VALUE,
        });
        let calls = 0;
        const fetchImpl: typeof fetch = async () => {
          calls += 1;
          if (kind === "fetch-reject") throw new Error(`socket hang up ${API_KEY}`);
          return jsonResponse(500, { message: "internal error" });
        };
        const res = await runWebhook(
          ["create", "--state-dir", dir, "--url", WEBHOOK_URL],
          webhookIo(fetchImpl),
        );
        expect(res.exitCode).toBe(2);
        expect(calls).toBe(1);
        expect(res.stdout).toContain("status: BLOCKED_NEEDS_HUMAN");
        expect(res.stdout).toContain("cleanup_required: yes");
        expect(res.stdout).toContain("do_not_revoke_secret_key: yes");
        expect(res.stdout).not.toContain(API_KEY);
        const marker = JSON.parse(
          readFileSync(path.join(dir, STATE_MARKER_FILENAME), "utf8"),
        ) as Record<string, unknown>;
        expect(marker.status).toBe("uncertain_create");

        const repeatNet = neverFetch();
        const repeat = await runWebhook(
          ["create", "--state-dir", dir, "--url", WEBHOOK_URL],
          webhookIo(repeatNet.fetch),
        );
        expect(repeat.exitCode).toBe(2);
        expect(repeat.stdout).toContain("BLOCKED_NEEDS_HUMAN");
        expect(repeatNet.count()).toBe(0);
      });
    }
  });

  it("stops without retrying on 429, keeps stored webhook id on failed delete, and rejects off-origin pagination and wide creds", async () => {
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["webhook"]);
      writeScratchProject(dir, PROJECT_ID);
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
        [CREDENTIAL_NAMES.webhookAuthorization]: RECORDER_FAKE_BEARER_VALUE,
      });

      // 429 on create -> BLOCKED_RATE_LIMIT, single call, redacted, clears pre-flight marker.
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
      expect(existsSync(path.join(dir, STATE_MARKER_FILENAME))).toBe(false);

      // Record a webhook id for failed-delete checks.
      writePrivateCredentials(dir, {
        [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
        [CREDENTIAL_NAMES.secretApiKey]: API_KEY,
        [CREDENTIAL_NAMES.webhookId]: WEBHOOK_ID,
        [CREDENTIAL_NAMES.webhookAuthorization]: RECORDER_FAKE_BEARER_VALUE,
      });

      // 429 on delete -> BLOCKED_RATE_LIMIT, single call, keeps webhook id intact.
      const rateDelete = countingFetch(() => jsonResponse(429, { message: "rate limited" }));
      const deleted429 = await runWebhook(
        ["delete", "--state-dir", dir],
        webhookIo(rateDelete.fetch),
      );
      expect(deleted429.exitCode).toBe(2);
      expect(rateDelete.count()).toBe(1);
      expect(deleted429.stdout).toContain("BLOCKED_RATE_LIMIT");
      expect(deleted429.stdout).toContain("do_not_revoke_secret_key: yes");
      expect(readFileSync(path.join(dir, "credentials.env"), "utf8")).toContain(WEBHOOK_ID);

      // 404 on delete -> BLOCKED_ENV, single call, keeps webhook id intact.
      const notFoundDelete = countingFetch(() => jsonResponse(404, { message: "not found" }));
      const deleted404 = await runWebhook(
        ["delete", "--state-dir", dir],
        webhookIo(notFoundDelete.fetch),
      );
      expect(deleted404.exitCode).toBe(2);
      expect(notFoundDelete.count()).toBe(1);
      expect(deleted404.stdout).toContain("BLOCKED_ENV");
      expect(deleted404.stdout).toContain("http_status: 404");
      expect(deleted404.stdout).toContain("do_not_revoke_secret_key: yes");
      expect(readFileSync(path.join(dir, "credentials.env"), "utf8")).toContain(WEBHOOK_ID);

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
    });
  });

  it("handles create responses without signing_secret cleanly", async () => {
    await withTempDir(async (dir) => {
      writeApprovals(dir, ["webhook"]);
      writeScratchProject(dir, PROJECT_ID);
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
      writeScratchProject(dir, PROJECT_ID);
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
      expect(dry.stdout).toContain("project_authorized: yes");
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
      writeScratchProject(dir, PROJECT_ID);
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

describe("H12 RevenueCat L2 purchase script resolves Playwright from the state directory", () => {
  function writeStubPlaywright(root: string, marker: string): void {
    const pkg = path.join(root, "node_modules", "playwright");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(
      path.join(pkg, "package.json"),
      JSON.stringify({ name: "playwright", version: "0.0.0-stub", main: "index.js" }),
    );
    writeFileSync(
      path.join(pkg, "index.js"),
      `module.exports = { chromium: { marker: ${JSON.stringify(marker)}, launch: async () => { throw new Error("stub launch"); } } };\n`,
    );
  }

  it("orders the SDK dir first, then $STATE_DIR/revenuecat-purchase, without duplicates", () => {
    expect(playwrightSearchDirs("/s/revenuecat-purchase", "/s")).toEqual([
      path.resolve("/s/revenuecat-purchase"),
    ]);
    expect(
      playwrightSearchDirs("/s/revenuecat-purchase/node_modules/@revenuecat/purchases-js", "/s"),
    ).toEqual([
      path.resolve("/s/revenuecat-purchase/node_modules/@revenuecat/purchases-js"),
      path.resolve("/s/revenuecat-purchase"),
    ]);
  });

  it("loads playwright installed under $STATE_DIR/revenuecat-purchase, from the default SDK dir and from the install root", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "hapsu-rc-pw-"));
    try {
      const installRoot = path.join(stateDir, "revenuecat-purchase");
      writeStubPlaywright(installRoot, "state-dir");
      const sdkDir = path.join(installRoot, "node_modules", "@revenuecat", "purchases-js");
      mkdirSync(sdkDir, { recursive: true });
      const bare = async () => {
        throw new Error("bare import must not be used");
      };
      const fromSdk = (await loadChromium(
        playwrightSearchDirs(sdkDir, stateDir),
        bare,
      )) as unknown as {
        marker: string;
      };
      expect(fromSdk.marker).toBe("state-dir");
      const custom = mkdtempSync(path.join(tmpdir(), "hapsu-rc-sdk-"));
      try {
        const fromRoot = (await loadChromium(
          playwrightSearchDirs(custom, stateDir),
          bare,
        )) as unknown as { marker: string };
        expect(fromRoot.marker).toBe("state-dir");
      } finally {
        rmSync(custom, { recursive: true, force: true });
      }
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("falls back to a bare import when no search directory has playwright", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "hapsu-rc-pw-none-"));
    try {
      const marker = { launch: async () => undefined as never };
      const got = await loadChromium(
        playwrightSearchDirs(path.join(stateDir, "sdk"), stateDir),
        async () => ({ chromium: marker as never }),
      );
      expect(got).toBe(marker);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
