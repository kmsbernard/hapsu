#!/usr/bin/env -S node --experimental-strip-types

// Offline self-test. No RevenueCat, no cloudflared, no browser, no vendor call.
//
//   node --experimental-strip-types harness/recorders/rn/agent/revenuecat/selftest.ts

import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildCreatePlan,
  CREDENTIAL_NAMES,
  evaluateApproval,
  matchSuccessButton,
  RECORDER_FAKE_BEARER_VALUE,
  redactJson,
  redactText,
  repoRoot,
  versionAtLeast,
  writeApprovals,
  writePrivateCredentials,
  writeScratchProject,
} from "./lib.ts";
import { callBuy, runPurchase } from "./purchase.ts";
import { runWebhook, type WebhookIo } from "./webhook.ts";

let failed = 0;

function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    console.log(`ok   ${name}`);
    return;
  }
  failed += 1;
  console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
}

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "hapsu-rc-l2-"));
}

const apiKey = ["sk", "example", "NOT", "A", "SECRET", "value"].join("_");
const signing = `sign-${"abc".repeat(6)}`;
const projectId = "proj_example_l2";
const webhookUrl = "https://tunnel.example.test/webhooks/revenuecat";

function webhookIo(fetchImpl: typeof fetch, stdin = ""): WebhookIo {
  return {
    fetch: fetchImpl,
    readStdin: async () => stdin,
    now: () => new Date("2026-12-09T03:04:05Z"),
    env: { HAPSU_HARNESS_REVENUECAT_SECRET_API_KEY: "from-the-environment" },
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

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function main(): Promise<void> {
  const tsc = spawnSync(
    "pnpm",
    ["exec", "tsc", "-p", "harness/recorders/rn/agent/revenuecat", "--pretty", "false"],
    { cwd: repoRoot(), encoding: "utf8" },
  );
  check("tsc", tsc.status === 0, tsc.stdout + tsc.stderr);

  const callbackSource = callBuy.toString();
  check(
    "browser callback source has no type annotations",
    !callbackSource.includes("PageArg") && !callbackSource.includes(" as "),
    callbackSource,
  );

  check(
    "version floor",
    versionAtLeast("1.15.0", "1.15.0") && versionAtLeast("1.16.0-beta", "1.15.0"),
  );
  check(
    "version below floor",
    !versionAtLeast("1.14.9", "1.15.0") && !versionAtLeast("1.15.0-beta", "1.15.0"),
  );
  check(
    "success label",
    matchSuccessButton(["Cancel", "Test valid purchase"]) === "Test valid purchase",
  );
  check("unknown label", matchSuccessButton(["Pay now"]) === undefined);

  const plan = buildCreatePlan({
    projectId,
    secretApiKey: apiKey,
    webhookUrl,
    authorizationHeader: RECORDER_FAKE_BEARER_VALUE,
    name: "hapsu-l2-2026-12-09",
  });
  check(
    "create method",
    plan.method === "POST" && plan.url.endsWith(`/projects/${projectId}/integrations/webhooks`),
  );
  const body = plan.body as { environment: null; status: string; event_types?: unknown };
  check(
    "create body omits event filter and sets environment null",
    body.environment === null && body.status === "active" && !("event_types" in body),
  );
  const redacted = redactText(JSON.stringify(redactJson(plan, [apiKey, projectId])), [apiKey]);
  check(
    "redaction hides the api key",
    !redacted.includes(apiKey) && redacted.includes("<redacted>"),
  );

  const creds = JSON.parse(
    readFileSync(path.join(repoRoot(), "harness/credentials.json"), "utf8"),
  ) as {
    webhooks: { revenuecat: { token: string }[] };
  };
  check(
    "recorder bearer matches the committed fake",
    RECORDER_FAKE_BEARER_VALUE === `Bearer ${creds.webhooks.revenuecat[0]?.token}`,
  );

  const bodyBytes = new TextEncoder().encode('{"event":{"type":"TEST"}}');
  const secret = "docs-example-secret";
  const timestamp = 1_700_000_000;
  const localHex = createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(bodyBytes)
    .digest("hex");
  const renderHref = pathToFileURL(
    path.join(repoRoot(), "harness/protocols/revenuecat/render.ts"),
  ).href;
  const render = (await import(renderHref)) as {
    signRevenueCatPayload: (
      raw: Uint8Array,
      signingSecret: string,
      timestampSeconds: number,
    ) => Promise<string>;
  };
  const header = await render.signRevenueCatPayload(bodyBytes, secret, timestamp);
  check(
    "hmac matches harness signer and the public node example",
    header === `t=${timestamp},v1=${localHex}`,
  );

  check("missing approval", !evaluateApproval(undefined, "webhook").ok);
  check(
    "pm cannot approve above 100",
    !evaluateApproval(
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
  );
  check(
    "maintainer can approve above 100",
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
  );

  const absent = tempDir();
  try {
    const missed = countingFetch(() => {
      throw new Error("network");
    });
    const dryMissing = await runWebhook(
      ["create", "--dry-run", "--state-dir", absent, "--url", webhookUrl],
      webhookIo(missed.fetch),
    );
    check(
      "dry-run without approval makes no call",
      dryMissing.exitCode === 2 &&
        missed.count() === 0 &&
        dryMissing.stdout.includes("BLOCKED_APPROVAL"),
    );
    const liveMissing = await runWebhook(
      ["create", "--state-dir", absent, "--url", webhookUrl],
      webhookIo(missed.fetch),
    );
    check(
      "live create without approval makes no call",
      liveMissing.exitCode === 2 && missed.count() === 0,
    );
    const purchaseMissing = await runPurchase(["--state-dir", absent], {
      env: {},
      home: "/tmp",
      randomHex: () => "abcd1234",
      launch: async () => {
        throw new Error("browser launched");
      },
    });
    check(
      "purchase without approval launches nothing",
      purchaseMissing.exitCode === 2 && purchaseMissing.stdout.includes("BLOCKED_APPROVAL"),
    );
  } finally {
    rmSync(absent, { recursive: true, force: true });
  }

  const dir = tempDir();
  try {
    writeApprovals(dir, ["keys", "webhook", "test_store_purchase", "tunnel"]);
    writeScratchProject(dir, projectId);
    writePrivateCredentials(dir, {
      [CREDENTIAL_NAMES.projectId]: projectId,
      [CREDENTIAL_NAMES.secretApiKey]: apiKey,
      [CREDENTIAL_NAMES.testStoreApiKey]: apiKey,
      [CREDENTIAL_NAMES.webhookAuthorization]: RECORDER_FAKE_BEARER_VALUE,
    });
    const dryFetch = countingFetch(() => {
      throw new Error("network");
    });
    const dry = await runWebhook(
      ["create", "--dry-run", "--state-dir", dir, "--url", webhookUrl],
      webhookIo(dryFetch.fetch),
    );
    check(
      "dry-run create makes no call and hides secrets",
      dry.exitCode === 0 &&
        dryFetch.count() === 0 &&
        dry.stdout.includes("POST") &&
        dry.stdout.includes("<redacted>") &&
        !dry.stdout.includes(apiKey) &&
        !dry.stdout.includes(RECORDER_FAKE_BEARER_VALUE.split(" ")[1] ?? ""),
    );

    const liveFetch = countingFetch((url, init) => {
      check("live create url", url.endsWith(`/projects/${projectId}/integrations/webhooks`));
      check("live create does not follow redirects", init?.redirect === "error");
      const sent = JSON.parse(String(init?.body)) as { environment: null; event_types?: unknown };
      check("live body", sent.environment === null && !("event_types" in sent));
      const auth = new Headers(init?.headers).get("authorization");
      check("live authorization is the file key", auth === `Bearer ${apiKey}`);
      return jsonResponse(201, {
        object: "webhook_integration",
        id: "wh_example_l2",
        project_id: projectId,
        signing_secret: signing,
        name: "hapsu-l2-2026-12-09",
        url: webhookUrl,
        environment: null,
        status: "active",
        created_at: 1,
      });
    });
    const live = await runWebhook(
      ["create", "--state-dir", dir, "--url", webhookUrl],
      webhookIo(liveFetch.fetch),
    );
    const stored = readFileSync(path.join(dir, "credentials.env"), "utf8");
    check(
      "live create stores the signing secret and does not print it",
      live.exitCode === 0 &&
        liveFetch.count() === 1 &&
        live.stdout.includes("signing_secret_present: yes") &&
        !live.stdout.includes(signing) &&
        !live.stdout.includes(apiKey) &&
        stored.includes(signing),
    );

    const listFetch = countingFetch(() =>
      jsonResponse(200, {
        object: "list",
        items: [
          {
            id: "wh_example_l2",
            name: "hapsu-l2-2026-12-09",
            url: webhookUrl,
            signing_secret: signing,
            status: "active",
          },
        ],
        url: "/v2/projects/proj_example_l2/integrations/webhooks",
      }),
    );
    const listed = await runWebhook(["list", "--state-dir", dir], webhookIo(listFetch.fetch));
    check(
      "list prints no signing secret",
      listed.exitCode === 0 &&
        listed.stdout.includes("hapsu-l2-2026-12-09") &&
        listed.stdout.includes("<redacted>") &&
        !listed.stdout.includes("signing_secret") &&
        !listed.stdout.includes(signing) &&
        !listed.stdout.includes(apiKey),
    );

    const deleteDry = countingFetch(() => {
      throw new Error("network");
    });
    const deletedDry = await runWebhook(
      ["delete", "--dry-run", "--state-dir", dir],
      webhookIo(deleteDry.fetch),
    );
    check(
      "dry-run delete makes no call",
      deletedDry.exitCode === 0 && deleteDry.count() === 0 && deletedDry.stdout.includes("DELETE"),
    );

    const deleteLiveFetch = countingFetch((url, init) => {
      check("live delete method", init?.method === "DELETE");
      check(
        "live delete url targets stored webhook id",
        url.endsWith(`/projects/${projectId}/integrations/webhooks/wh_example_l2`),
      );
      check("live delete does not follow redirects", init?.redirect === "error");
      return jsonResponse(200, {
        object: "webhook_integration",
        id: "wh_example_l2",
        deleted_at: 2,
      });
    });
    const deletedLive = await runWebhook(
      ["delete", "--state-dir", dir],
      webhookIo(deleteLiveFetch.fetch),
    );
    check(
      "live delete removes stored webhook id and hides secrets",
      deletedLive.exitCode === 0 &&
        deleteLiveFetch.count() === 1 &&
        deletedLive.stdout.includes("deleted: yes") &&
        deletedLive.stdout.includes("webhook_id_cleared: yes") &&
        !deletedLive.stdout.includes(apiKey) &&
        !deletedLive.stdout.includes(signing),
    );

    const deleteUnrecordedFetch = countingFetch(() => {
      throw new Error("network");
    });
    const deleteUnrecorded = await runWebhook(
      ["delete", "--state-dir", dir, "--id", "wh_unrecorded_synthetic"],
      webhookIo(deleteUnrecordedFetch.fetch),
    );
    check(
      "delete --id without stored webhook id is refused with zero calls",
      deleteUnrecorded.exitCode === 2 &&
        deleteUnrecordedFetch.count() === 0 &&
        deleteUnrecorded.stdout.includes("BLOCKED_CREDENTIALS"),
    );

    chmodSync(path.join(dir, "credentials.env"), 0o644);
    const wideFetch = countingFetch(() => {
      throw new Error("network");
    });
    const wide = await runWebhook(
      ["create", "--state-dir", dir, "--url", webhookUrl],
      webhookIo(wideFetch.fetch),
    );
    check(
      "wide credentials file makes no call",
      wide.exitCode === 2 && wideFetch.count() === 0 && wide.stdout.includes("0600"),
    );
    chmodSync(path.join(dir, "credentials.env"), 0o600);

    writeFileSync(
      path.join(dir, "projects.json"),
      `${JSON.stringify({ version: 1, projects: [{ service: "revenuecat", role: "sample", host: "https://api.revenuecat.com", project_id: projectId }] })}\n`,
    );
    const sampleFetch = countingFetch(() => {
      throw new Error("network");
    });
    const sample = await runWebhook(["list", "--state-dir", dir], webhookIo(sampleFetch.fetch));
    check(
      "sample project is refused",
      sample.exitCode === 2 && sampleFetch.count() === 0 && sample.stdout.includes("sample"),
    );
    writeScratchProject(dir, projectId);

    const purchaseDry = await runPurchase(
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
    check(
      "purchase dry-run makes no call and hides the key",
      purchaseDry.exitCode === 0 &&
        purchaseDry.stdout.includes("1.15.0") &&
        purchaseDry.stdout.includes("<redacted>") &&
        purchaseDry.stdout.includes("network: none") &&
        !purchaseDry.stdout.includes(apiKey),
    );

    const previousDebug = process.env.DEBUG;
    process.env.DEBUG = "pw:api,other";
    let purchaseLive: Awaited<ReturnType<typeof runPurchase>>;
    let debugDuring = "";
    try {
      purchaseLive = await runPurchase(
        ["--state-dir", dir, "--sdk-dir", path.join(dir, "missing-sdk")],
        {
          env: { HAPSU_HARNESS_REVENUECAT_TEST_STORE_API_KEY: apiKey },
          home: "/tmp",
          randomHex: () => "abcd1234",
          launch: async () => {
            throw new Error("browser launched");
          },
        },
      );
      debugDuring = process.env.DEBUG ?? "";
    } finally {
      if (previousDebug === undefined) delete process.env.DEBUG;
      else process.env.DEBUG = previousDebug;
    }
    check(
      "purchase live without the sdk does not launch or read the environment",
      purchaseLive.exitCode === 2 &&
        purchaseLive.stdout.includes("BLOCKED_APPROVAL") &&
        !purchaseLive.stdout.includes(apiKey) &&
        debugDuring === "other",
    );

    const noFile = tempDir();
    try {
      writeApprovals(noFile, ["test_store_purchase"]);
      writeScratchProject(noFile, projectId);
      writePrivateCredentials(noFile, { [CREDENTIAL_NAMES.projectId]: projectId });
      const envOnly = await runPurchase(["--state-dir", noFile], {
        env: { HAPSU_HARNESS_REVENUECAT_TEST_STORE_API_KEY: apiKey },
        home: "/tmp",
        randomHex: () => "abcd1234",
        launch: async () => {
          throw new Error("browser launched");
        },
      });
      check(
        "purchase ignores an environment key",
        envOnly.exitCode === 2 &&
          envOnly.stdout.includes(CREDENTIAL_NAMES.testStoreApiKey) &&
          !envOnly.stdout.includes(apiKey),
      );
    } finally {
      rmSync(noFile, { recursive: true, force: true });
    }

    const storeDir = tempDir();
    try {
      const refused = await runWebhook(
        ["store", "--state-dir", storeDir, "--name", CREDENTIAL_NAMES.secretApiKey],
        webhookIo(countingFetch(() => jsonResponse(500, {})).fetch, `${apiKey}\n`),
      );
      check(
        "store without approval writes nothing",
        refused.exitCode === 2 && refused.stdout.includes("BLOCKED_APPROVAL"),
      );
      writeApprovals(storeDir, ["keys"]);
      let stdinCalled = false;
      const storeDry = await runWebhook(
        ["store", "--dry-run", "--state-dir", storeDir, "--name", CREDENTIAL_NAMES.secretApiKey],
        {
          ...webhookIo(countingFetch(() => jsonResponse(500, {})).fetch),
          readStdin: async () => {
            stdinCalled = true;
            return `${apiKey}\n`;
          },
        },
      );
      check(
        "store --dry-run refuses without reading stdin or writing files",
        storeDry.exitCode === 2 && !stdinCalled && storeDry.stdout.includes("BLOCKED_ENV"),
      );
      const storedKey = await runWebhook(
        ["store", "--state-dir", storeDir, "--name", CREDENTIAL_NAMES.secretApiKey],
        webhookIo(countingFetch(() => jsonResponse(500, {})).fetch, `${apiKey}\n`),
      );
      const mode = readFileSync(path.join(storeDir, "credentials.env"));
      check(
        "store writes mode 0600 and does not print the value",
        storedKey.exitCode === 0 &&
          storedKey.stdout.includes("mode: 600") &&
          !storedKey.stdout.includes(apiKey) &&
          mode.includes(apiKey),
      );
      const storedBearer = await runWebhook(
        ["store", "--state-dir", storeDir, "--name", CREDENTIAL_NAMES.webhookAuthorization],
        webhookIo(
          countingFetch(() => jsonResponse(500, {})).fetch,
          `${RECORDER_FAKE_BEARER_VALUE}\n`,
        ),
      );
      const bearerFile = readFileSync(path.join(storeDir, "credentials.env"), "utf8");
      check(
        "store accepts the recorder bearer and does not print it",
        storedBearer.exitCode === 0 &&
          !storedBearer.stdout.includes(RECORDER_FAKE_BEARER_VALUE) &&
          bearerFile.includes(RECORDER_FAKE_BEARER_VALUE),
      );
    } finally {
      rmSync(storeDir, { recursive: true, force: true });
    }

    const tunnel = await runWebhook(
      ["check-approval", "--state-dir", dir, "--action", "tunnel"],
      webhookIo(dryFetch.fetch),
    );
    check(
      "tunnel approval is recorded",
      tunnel.exitCode === 0 && tunnel.stdout.includes("action: tunnel"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  if (failed > 0) {
    console.log(`${failed} failed`);
    process.exit(1);
  }
  console.log("pass");
}

await main();
