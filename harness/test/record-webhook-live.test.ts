// Offline tests for the unattended live webhook recorder (H12, #129).
// Every delivery goes to 127.0.0.1. No tunnel, no RevenueCat call, no Cloudflare call.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  CREDENTIAL_NAMES,
  RECORDER_FAKE_BEARER_VALUE,
  writeApprovals,
  writePrivateCredentials,
  writeScratchProject,
} from "../../harness/recorders/rn/agent/revenuecat/lib.ts";
import {
  buildRecordDispatchPlan,
  parseRecordArgs,
  resolveRecordSender,
  runRecordCommand,
} from "../cli/record.ts";
import {
  decodedJsonStrings,
  type LiveSessionHandle,
  safeScenarioSlug,
  scanForSecrets,
  startLiveWebhookSession,
} from "../cli/record-webhook-live.ts";
import { base64ToBytes, type Format2FixtureFile, utf8ToBytes } from "../core/index.ts";
import credentials from "../credentials.json" with { type: "json" };
import { LIVE_WEBHOOK_PROFILES, revenuecatManifest } from "../protocols/index.ts";
import {
  revenueCatScenario,
  revenuecatLiveProfile,
  verifyRevenueCatSignature,
} from "../protocols/revenuecat/live.ts";
import { signRevenueCatPayload } from "../protocols/revenuecat/render.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const FAKE_TOKEN = credentials.webhooks.revenuecat[0]?.token ?? "";
const SIGNING_SECRET = "FAKE_throwaway_signing_secret_0123456789";
const SECRET_API_KEY = "sk_FAKEsecretapikey0123456789abcdef";
const PROJECT_ID = "projFAKE0123abcd";
const TEST_STORE_KEY = "test_FAKEpublicStoreKey0123456789";
const WEBHOOK_ID = "whFAKE0123456789";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface StateOptions {
  readonly actions?: readonly string[];
  readonly signingSecret?: boolean;
  readonly authorization?: string;
  readonly credentialsMode?: number;
  readonly registerProject?: boolean;
  readonly skipCredentials?: boolean;
}

function makeState(opts: StateOptions = {}): string {
  const dir = tempDir("hapsu-rc-live-state-");
  writeApprovals(dir, opts.actions ?? ["create_project", "keys", "tunnel", "webhook"]);
  if (opts.registerProject !== false) writeScratchProject(dir, PROJECT_ID);
  if (!opts.skipCredentials) {
    writePrivateCredentials(dir, {
      [CREDENTIAL_NAMES.projectId]: PROJECT_ID,
      [CREDENTIAL_NAMES.secretApiKey]: SECRET_API_KEY,
      [CREDENTIAL_NAMES.testStoreApiKey]: TEST_STORE_KEY,
      [CREDENTIAL_NAMES.webhookId]: WEBHOOK_ID,
      [CREDENTIAL_NAMES.webhookAuthorization]: opts.authorization ?? RECORDER_FAKE_BEARER_VALUE,
      ...(opts.signingSecret === false ? {} : { [CREDENTIAL_NAMES.signingSecret]: SIGNING_SECRET }),
    });
    if (opts.credentialsMode !== undefined) {
      fs.chmodSync(path.join(dir, "credentials.env"), opts.credentialsMode);
    }
  }
  return dir;
}

let eventCounter = 0;
function rcEvent(type: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  eventCounter++;
  return {
    id: `00000000-0000-4000-8000-${String(eventCounter).padStart(12, "0")}`,
    app_id: "app_hapsu_synthetic",
    type,
    event_timestamp_ms: 1_796_349_830_000,
    environment: "SANDBOX",
    store: "TEST_STORE",
    period_type: "NORMAL",
    app_user_id: "hapsu_l2_0a1b2c3d",
    original_app_user_id: "hapsu_l2_0a1b2c3d",
    ...extra,
  };
}

function envelope(event: Record<string, unknown>): string {
  return JSON.stringify({ api_version: "1.0", event });
}

interface DeliverOptions {
  readonly authorization?: string | null;
  readonly secret?: string | null;
  readonly signature?: string;
  readonly path?: string;
  readonly method?: string;
}

async function deliver(
  baseUrl: string,
  body: string,
  opts: DeliverOptions = {},
): Promise<{ status: number; json: unknown }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "RevenueCat-Webhook/1.0",
    "x-forwarded-for": "198.18.0.1",
  };
  if (opts.authorization !== null) {
    headers.authorization = opts.authorization ?? `Bearer ${FAKE_TOKEN}`;
  }
  if (opts.signature !== undefined) {
    headers["x-revenuecat-webhook-signature"] = opts.signature;
  } else if (opts.secret !== null) {
    headers["x-revenuecat-webhook-signature"] = await signRevenueCatPayload(
      utf8ToBytes(body),
      opts.secret ?? SIGNING_SECRET,
      Math.floor(Date.now() / 1000),
    );
  }
  const res = await fetch(`${baseUrl}${opts.path ?? "/webhooks/revenuecat"}`, {
    method: opts.method ?? "POST",
    headers,
    body,
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

/** Every byte the recorder wrote, for the "no secret reached disk" checks. */
function allWrittenText(dir: string): string {
  if (!fs.existsSync(dir)) return "";
  let out = "";
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) {
      out += fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8");
    }
  }
  return out;
}

function expectNoSecretsOnDisk(dir: string, logs: readonly string[] = []): void {
  const text = `${allWrittenText(dir)}\n${logs.join("\n")}`;
  for (const secret of [SIGNING_SECRET, SECRET_API_KEY, PROJECT_ID, TEST_STORE_KEY, WEBHOOK_ID]) {
    expect(text).not.toContain(secret);
  }
}

interface LiveRun {
  readonly exitCode: number;
  readonly logs: readonly string[];
  readonly outDir: string;
}

async function runLive(
  extraArgs: readonly string[],
  stateDir: string,
  drive: (handle: LiveSessionHandle, signals: EventEmitter) => Promise<void>,
  opts: { readonly timeoutMs?: number; readonly outDir?: string } = {},
): Promise<LiveRun> {
  const outDir = opts.outDir ?? path.join(tempDir("hapsu-rc-live-out-"), "run");
  const logs: string[] = [];
  const signals = new EventEmitter();
  let driving: Promise<void> | undefined;
  let driveError: unknown;
  const exitCode = await runRecordCommand(
    [
      "revenuecat",
      "webhook",
      "--unattended",
      "--confirm-live",
      "--port",
      "0",
      "--out",
      outDir,
      ...extraArgs,
    ],
    {
      repoRoot: REPO_ROOT,
      env: { HAPSU_HARNESS_STATE_DIR: stateDir },
      signals,
      timeoutMsOverride: opts.timeoutMs ?? 10_000,
      log: (line) => logs.push(line),
      errorLog: (line) => logs.push(line),
      onLiveReady: (handle) => {
        driving = drive(handle, signals).catch((err: unknown) => {
          driveError = err;
          handle.stop("failure");
        });
      },
    },
  );
  await driving;
  if (driveError) throw driveError;
  return { exitCode, logs, outDir };
}

describe("H12 live webhook recorder: argument parsing and the live guard", () => {
  it("parses the live flags and rejects them without --unattended", () => {
    const ok = parseRecordArgs([
      "revenuecat",
      "--unattended",
      "--confirm-live",
      "--port",
      "8787",
      "--out",
      "/tmp/x",
      "--max-deliveries",
      "12",
      "--until-types",
      "test,initial_purchase",
      "--require-signature",
    ]);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.confirmLive).toBe(true);
      expect(ok.maxDeliveries).toBe(12);
      expect(ok.untilTypes).toEqual(["TEST", "INITIAL_PURCHASE"]);
      expect(ok.requireSignature).toBe(true);
    }
    for (const flag of [
      ["--confirm-live"],
      ["--dry-run"],
      ["--require-signature"],
      ["--max-deliveries", "3"],
      ["--until-types", "TEST"],
    ]) {
      const res = parseRecordArgs(["revenuecat", ...flag]);
      expect(res.ok, flag.join(" ")).toBe(false);
      if (!res.ok) expect(res.error).toContain("requires --unattended");
    }
    const both = parseRecordArgs(["revenuecat", "--unattended", "--confirm-live", "--dry-run"]);
    expect(both.ok).toBe(false);
    for (const bad of ["0", "-1", "1.5", "abc", "501"]) {
      expect(parseRecordArgs(["revenuecat", "--unattended", `--max-deliveries=${bad}`]).ok).toBe(
        false,
      );
    }
    for (const bad of ["", ",", "TEST;rm", "1ABC"]) {
      expect(parseRecordArgs(["revenuecat", "--unattended", `--until-types=${bad}`]).ok).toBe(
        false,
      );
    }
  });

  it("plans every guard row: no profile, no port, no out, out in repo, no --confirm-live, dry run, live", () => {
    const sender = resolveRecordSender(revenuecatManifest);
    if (!sender) throw new Error("expected sender");
    const plan = (args: readonly string[], manifest = revenuecatManifest) => {
      const parsed = parseRecordArgs([manifest.protocol, ...args]);
      if (!parsed.ok) throw new Error(parsed.error);
      return buildRecordDispatchPlan(manifest, sender, parsed, "/repo");
    };
    const rows: readonly {
      readonly args: readonly string[];
      readonly manifest?: typeof revenuecatManifest;
      readonly kind: string;
      readonly verdict?: string;
      readonly contains?: string;
    }[] = [
      {
        args: ["--unattended", "--confirm-live", "--port", "1", "--out", "/tmp/o"],
        manifest: { ...revenuecatManifest, protocol: "otherhook" },
        kind: "blocked",
        verdict: "BLOCKED_ENV",
        contains: "no live webhook profile",
      },
      {
        args: ["--unattended", "--confirm-live", "--out", "/tmp/o"],
        kind: "blocked",
        verdict: "BLOCKED_ENV",
        contains: "--port",
      },
      {
        args: ["--unattended", "--confirm-live", "--port", "8787"],
        kind: "blocked",
        verdict: "BLOCKED_ENV",
        contains: "--out",
      },
      {
        args: ["--unattended", "--confirm-live", "--port", "8787", "--out", "/repo/fixtures/x"],
        kind: "blocked",
        verdict: "BLOCKED_ENV",
        contains: "outside the repository",
      },
      {
        args: ["--unattended", "--port", "8787", "--out", "/tmp/o"],
        kind: "blocked",
        verdict: "BLOCKED_APPROVAL",
        contains: "--confirm-live",
      },
      {
        args: ["--unattended", "--dry-run", "--port", "8787", "--out", "/tmp/o"],
        kind: "webhook-live",
      },
      {
        args: ["--unattended", "--confirm-live", "--port", "8787", "--out", "/tmp/o"],
        kind: "webhook-live",
      },
    ];
    for (const row of rows) {
      const p = plan(row.args, row.manifest);
      expect(p.kind, row.args.join(" ")).toBe(row.kind);
      if (p.kind === "blocked") {
        expect(p.verdict).toBe(row.verdict);
        if (row.contains) expect(p.message).toContain(row.contains);
      }
    }
    const live = plan(["--unattended", "--confirm-live", "--port", "8787", "--out", "/tmp/o"]);
    if (live.kind !== "webhook-live") throw new Error("expected live plan");
    expect(live.timeoutMs).toBe(600_000);
    expect(live.maxDeliveries).toBe(50);
    expect(live.dryRun).toBe(false);
    expect(live.profile).toBe(revenuecatLiveProfile);
    expect(LIVE_WEBHOOK_PROFILES).toContain(revenuecatLiveProfile);
  });

  it("--dry-run prints the plan, reads no state directory, and binds nothing", async () => {
    const outDir = path.join(tempDir("hapsu-rc-live-dry-"), "never-created");
    const logs: string[] = [];
    let ready = false;
    const code = await runRecordCommand(
      ["revenuecat", "--unattended", "--dry-run", "--port", "8787", "--out", outDir],
      {
        repoRoot: REPO_ROOT,
        env: { HAPSU_HARNESS_STATE_DIR: path.join(os.tmpdir(), "hapsu-does-not-exist-xyz") },
        log: (l) => logs.push(l),
        onLiveReady: () => {
          ready = true;
        },
      },
    );
    expect(code).toBe(0);
    expect(ready).toBe(false);
    expect(fs.existsSync(outDir)).toBe(false);
    expect(logs[0]).toContain("DRY_RUN");
    expect(logs.join("\n")).toContain("listen: http://127.0.0.1:8787/webhooks/revenuecat");
    expect(logs.join("\n")).toContain(`authorization: Bearer ${FAKE_TOKEN}`);
  });

  it("without --confirm-live returns BLOCKED_APPROVAL and binds nothing", async () => {
    const logs: string[] = [];
    let ready = false;
    const code = await runRecordCommand(
      ["revenuecat", "--unattended", "--port", "0", "--out", tempDir("hapsu-rc-live-guard-")],
      {
        repoRoot: REPO_ROOT,
        log: (l) => logs.push(l),
        onLiveReady: () => {
          ready = true;
        },
      },
    );
    expect(code).toBe(2);
    expect(ready).toBe(false);
    expect(logs.join("\n")).toMatch(/^BLOCKED_APPROVAL: /);
  });
});

describe("H12 live webhook recorder: state directory preflight", () => {
  const rows: readonly {
    readonly name: string;
    readonly state: () => string;
    readonly extra?: readonly string[];
    readonly verdict: string;
  }[] = [
    {
      name: "missing state directory",
      state: () => path.join(os.tmpdir(), `hapsu-missing-${process.pid}-${Date.now()}`),
      verdict: "BLOCKED_ENV",
    },
    {
      name: "no tunnel approval",
      state: () => makeState({ actions: ["create_project", "keys"] }),
      verdict: "BLOCKED_APPROVAL",
    },
    {
      name: "credentials.env missing",
      state: () => makeState({ skipCredentials: true }),
      verdict: "BLOCKED_CREDENTIALS",
    },
    {
      name: "credentials.env wider than 0600",
      state: () => makeState({ credentialsMode: 0o644 }),
      verdict: "BLOCKED_CREDENTIALS",
    },
    {
      name: "project not registered as scratch",
      state: () => makeState({ registerProject: false }),
      verdict: "BLOCKED_",
    },
    {
      name: "stored webhook authorization is not the recorder fake",
      state: () => makeState({ authorization: "Bearer some-other-token-value" }),
      verdict: "BLOCKED_ENV",
    },
    {
      name: "--require-signature without a stored signing secret",
      state: () => makeState({ signingSecret: false }),
      extra: ["--require-signature"],
      verdict: "BLOCKED_CREDENTIALS",
    },
  ];
  for (const row of rows) {
    it(`refuses before binding: ${row.name}`, async () => {
      let ready = false;
      const run = await runLive(row.extra ?? [], row.state(), async () => {
        ready = true;
      });
      expect(run.exitCode).toBe(2);
      expect(ready).toBe(false);
      expect(run.logs[0]).toMatch(new RegExp(`^${row.verdict}`));
      expect(fs.existsSync(run.outDir)).toBe(false);
      expectNoSecretsOnDisk(run.outDir, run.logs);
    });
  }

  it("refuses a non-empty output directory", async () => {
    const outDir = tempDir("hapsu-rc-live-dirty-");
    fs.writeFileSync(path.join(outDir, "old.json"), "{}\n");
    const run = await runLive([], makeState(), async () => {}, { outDir });
    expect(run.exitCode).toBe(2);
    expect(run.logs.join("\n")).toContain("BLOCKED_ENV");
    expect(run.logs.join("\n")).toContain("fresh directory");
  });
});

describe("H12 live webhook recorder: loopback deliveries", () => {
  it("records signed deliveries of every event type and refuses bad auth, bad signatures and malformed bodies", async () => {
    const state = makeState();
    const events = {
      test: rcEvent("TEST"),
      initial: rcEvent("INITIAL_PURCHASE", { price: 9.99 }),
      trial: rcEvent("INITIAL_PURCHASE", { period_type: "TRIAL", price: 0 }),
      renewal: rcEvent("RENEWAL"),
      trialConverted: rcEvent("RENEWAL", { is_trial_conversion: true }),
      cancellation: rcEvent("CANCELLATION", { cancel_reason: "UNSUBSCRIBE" }),
      refund: rcEvent("CANCELLATION", { cancel_reason: "CUSTOMER_SUPPORT", price: -9.99 }),
      trialCancelled: rcEvent("CANCELLATION", {
        period_type: "TRIAL",
        cancel_reason: "UNSUBSCRIBE",
      }),
      expiration: rcEvent("EXPIRATION", { expiration_reason: "UNSUBSCRIBE" }),
    };
    const statuses: Record<string, number> = {};
    const run = await runLive(
      ["--until-types", "TEST,INITIAL_PURCHASE,RENEWAL,CANCELLATION,EXPIRATION"],
      state,
      async (handle) => {
        const url = handle.url;
        // Refusals first, so the stop condition cannot end the session early.
        statuses.noAuth = (
          await deliver(url, envelope(events.test), { authorization: null })
        ).status;
        statuses.wrongBearer = (
          await deliver(url, envelope(events.test), { authorization: "Bearer not-the-fake-token" })
        ).status;
        statuses.missingSig = (await deliver(url, envelope(events.test), { secret: null })).status;
        statuses.wrongSig = (
          await deliver(url, envelope(events.test), { secret: "some-other-signing-secret" })
        ).status;
        statuses.malformedSig = (
          await deliver(url, envelope(events.test), { signature: "t=abc,v1=zz" })
        ).status;
        statuses.notJson = (await deliver(url, "{not json")).status;
        statuses.noType = (await deliver(url, envelope({ id: "x-1" }))).status;
        statuses.noEvent = (await deliver(url, JSON.stringify({ api_version: "1.0" }))).status;
        statuses.unknownRoute = (
          await deliver(url, envelope(events.test), { path: "/webhooks/other" })
        ).status;
        for (const [name, event] of Object.entries(events)) {
          statuses[name] = (await deliver(url, envelope(event))).status;
          if (name === "test") {
            // RevenueCat retries with the same event id: answered 200, recorded once.
            statuses.duplicate = (await deliver(url, envelope(event))).status;
          }
        }
      },
    );

    expect(statuses).toMatchObject({
      noAuth: 401,
      wrongBearer: 403,
      missingSig: 401,
      wrongSig: 401,
      malformedSig: 401,
      notJson: 400,
      noType: 400,
      noEvent: 400,
      unknownRoute: 404,
      duplicate: 200,
    });
    for (const name of Object.keys(events)) expect(statuses[name], name).toBe(200);
    expect(run.exitCode).toBe(0);
    const logText = run.logs.join("\n");
    expect(logText).toContain("VERDICT: PASS");
    expect(logText).toContain("end_reason: stop-condition");
    expectNoSecretsOnDisk(run.outDir, run.logs);

    const files = fs.readdirSync(run.outDir).sort();
    expect(files).toEqual(
      [
        "cancellation-01.json",
        "cancellation-refund-01.json",
        "cancellation-refund.calls.json",
        "cancellation.calls.json",
        "expiration-01.json",
        "expiration.calls.json",
        "initial-purchase-01.json",
        "initial-purchase.calls.json",
        "provenance.json",
        "renewal-01.json",
        "renewal.calls.json",
        "test-event-01.json",
        "test-event.calls.json",
        "trial-01.json",
        "trial-cancelled-01.json",
        "trial-cancelled.calls.json",
        "trial-converted-01.json",
        "trial-converted.calls.json",
        "trial.calls.json",
      ].sort(),
    );

    // Format 2 shape: original wire bytes, allowlisted headers only, signature verifiable.
    const fixture = readJson<Format2FixtureFile>(path.join(run.outDir, "test-event-01.json"));
    expect(fixture).toMatchObject({
      format: 2,
      scenario: "test-event",
      seq: 1,
      origin: "recorded",
      upstream: "stub",
      sender: { id: "webhook", version: "1.0" },
      client_ip: "192.0.2.10",
      request: { method: "POST", path: "/webhooks/revenuecat", query: "" },
      response: { status: 200, body: { ok: true } },
    });
    expect(Object.keys(fixture.request.headers).sort()).toEqual([
      "authorization",
      "content-type",
      "user-agent",
      "x-revenuecat-webhook-signature",
    ]);
    expect(fixture.request.headers.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    const bytes = base64ToBytes(fixture.request.body_base64);
    expect(new TextDecoder().decode(bytes)).toBe(envelope(events.test));
    expect(fixture.request.body_text).toBe(envelope(events.test));
    const sig = await verifyRevenueCatSignature(
      bytes,
      fixture.request.headers["x-revenuecat-webhook-signature"],
      SIGNING_SECRET,
    );
    expect(sig.status).toBe("valid");

    // calls.json drafts
    expect(readJson(path.join(run.outDir, "test-event.calls.json"))).toEqual({
      calls: [
        {
          kind: "track",
          name: "TEST",
          discarded: true,
          user: "hapsu_l2_0a1b2c3d",
          properties: { environment: "SANDBOX" },
        },
      ],
    });
    expect(readJson(path.join(run.outDir, "trial.calls.json"))).toEqual({
      calls: [
        {
          kind: "track",
          name: "INITIAL_PURCHASE",
          user: "hapsu_l2_0a1b2c3d",
          properties: { environment: "SANDBOX" },
        },
      ],
    });

    // Provenance: no secret, every delivery traced, refusals counted.
    const provenance = readJson<{
      schema: string;
      verdict: string;
      end_reason: string;
      signature_verification: string;
      types_seen: string[];
      deliveries: { file: string; signature: string; body_sha256: string; event_type: string }[];
      rejected: Record<string, number>;
    }>(path.join(run.outDir, "provenance.json"));
    expect(provenance.schema).toBe("hapsu.webhook-recording.v1");
    expect(provenance.verdict).toBe("PASS");
    expect(provenance.end_reason).toBe("stop-condition");
    expect(provenance.signature_verification).toBe("hmac");
    expect(provenance.types_seen).toEqual([
      "CANCELLATION",
      "EXPIRATION",
      "INITIAL_PURCHASE",
      "RENEWAL",
      "TEST",
    ]);
    expect(provenance.deliveries).toHaveLength(9);
    expect(provenance.deliveries.every((d) => d.signature === "valid")).toBe(true);
    expect(provenance.deliveries.every((d) => /^[0-9a-f]{64}$/.test(d.body_sha256))).toBe(true);
    expect(provenance.rejected).toMatchObject({
      bad_authorization: 2,
      bad_signature: 3,
      malformed_payload: 3,
      unknown_route: 1,
      duplicate_event: 1,
      secret_detected: 0,
    });
  });

  it("records unsigned deliveries as unverified when no signing secret is stored", async () => {
    const run = await runLive(
      ["--until-types", "TEST"],
      makeState({ signingSecret: false }),
      async (h) => {
        expect((await deliver(h.url, envelope(rcEvent("TEST")), { secret: null })).status).toBe(
          200,
        );
      },
    );
    expect(run.exitCode).toBe(0);
    expect(run.logs.join("\n")).toContain("signature_verification: none");
    const provenance = readJson<{
      signature_verification: string;
      deliveries: { signature: string }[];
    }>(path.join(run.outDir, "provenance.json"));
    expect(provenance.signature_verification).toBe("none");
    expect(provenance.deliveries[0]?.signature).toBe("unverified");
  });

  it("ends with FAIL and writes nothing when a delivery carries a stored credential value", async () => {
    const run = await runLive([], makeState(), async (h) => {
      const leaked = rcEvent("INITIAL_PURCHASE", { note: `key ${TEST_STORE_KEY}` });
      expect((await deliver(h.url, envelope(leaked))).status).toBe(200);
    });
    expect(run.exitCode).toBe(1);
    const logText = run.logs.join("\n");
    expect(logText).toContain("VERDICT: FAIL");
    expect(logText).toContain(CREDENTIAL_NAMES.testStoreApiKey);
    expect(fs.readdirSync(run.outDir)).toEqual(["provenance.json"]);
    expectNoSecretsOnDisk(run.outDir, run.logs);
  });

  it("ends with FAIL when a delivery matches a vendor secret-key pattern", async () => {
    const run = await runLive([], makeState(), async (h) => {
      const leaked = rcEvent("RENEWAL", { note: "sk_UNSTOREDsecretKEY0123456789" });
      expect((await deliver(h.url, envelope(leaked))).status).toBe(200);
    });
    expect(run.exitCode).toBe(1);
    expect(run.logs.join("\n")).toContain("revenuecat_secret_or_developer_key");
    expect(allWrittenText(run.outDir)).not.toContain("sk_UNSTORED");
  });

  it("files deliveries with real-looking personal data under needs-review", async () => {
    const run = await runLive(["--until-types", "INITIAL_PURCHASE"], makeState(), async (h) => {
      const personal = rcEvent("INITIAL_PURCHASE", {
        subscriber_attributes: {
          $email: { value: "someone@gmail.com", updated_at_ms: 1 },
          $ip: { value: "8.8.8.8", updated_at_ms: 1 },
        },
      });
      expect((await deliver(h.url, envelope(personal))).status).toBe(200);
    });
    expect(run.exitCode).toBe(0);
    expect(fs.existsSync(path.join(run.outDir, "initial-purchase-01.json"))).toBe(false);
    expect(fs.existsSync(path.join(run.outDir, "needs-review", "initial-purchase-01.json"))).toBe(
      true,
    );
    const provenance = readJson<{ deliveries: { file: string; needs_review: string[] }[] }>(
      path.join(run.outDir, "provenance.json"),
    );
    expect(provenance.deliveries[0]?.file).toBe(
      path.join("needs-review", "initial-purchase-01.json"),
    );
    expect(provenance.deliveries[0]?.needs_review).toEqual([
      "event.subscriber_attributes.$email",
      "event.subscriber_attributes.$ip",
    ]);
    expect(run.logs.join("\n")).toContain("needs_review: 1");
  });

  it("stops at --max-deliveries", async () => {
    const run = await runLive(["--max-deliveries", "2"], makeState(), async (h) => {
      expect((await deliver(h.url, envelope(rcEvent("RENEWAL")))).status).toBe(200);
      expect((await deliver(h.url, envelope(rcEvent("RENEWAL")))).status).toBe(200);
    });
    expect(run.exitCode).toBe(0);
    expect(run.logs.join("\n")).toContain("end_reason: max-deliveries");
    expect(fs.existsSync(path.join(run.outDir, "renewal-02.json"))).toBe(true);
    expect(
      readJson<{ calls: unknown[] }>(path.join(run.outDir, "renewal.calls.json")).calls,
    ).toHaveLength(2);
  });
});

describe("H12 live webhook recorder: bounded session end", () => {
  it("times out with INCOMPLETE when nothing arrives", async () => {
    const run = await runLive([], makeState(), async () => {}, { timeoutMs: 150 });
    expect(run.exitCode).toBe(2);
    const logText = run.logs.join("\n");
    expect(logText).toContain("VERDICT: INCOMPLETE");
    expect(logText).toContain("end_reason: timeout");
    expect(logText).toContain("deliveries: 0");
  });

  it("times out with INCOMPLETE and names the missing types", async () => {
    const run = await runLive(
      ["--until-types", "TEST,INITIAL_PURCHASE"],
      makeState(),
      async (h) => {
        expect((await deliver(h.url, envelope(rcEvent("TEST")))).status).toBe(200);
      },
      { timeoutMs: 400 },
    );
    expect(run.exitCode).toBe(2);
    expect(run.logs.join("\n")).toContain("missing_types: INITIAL_PURCHASE");
    expect(fs.existsSync(path.join(run.outDir, "test-event-01.json"))).toBe(true);
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    it(`${signal} ends the session cleanly, keeps recorded deliveries, and closes the port`, async () => {
      let url = "";
      const run = await runLive([], makeState(), async (h, signals) => {
        url = h.url;
        expect((await deliver(h.url, envelope(rcEvent("TEST")))).status).toBe(200);
        signals.emit(signal);
      });
      expect(run.exitCode).toBe(0);
      const logText = run.logs.join("\n");
      expect(logText).toContain("VERDICT: PASS");
      expect(logText).toContain("end_reason: signal");
      await expect(fetch(`${url}/webhooks/revenuecat`, { method: "POST" })).rejects.toThrow();
    });
  }

  it("answers the delivery that meets the stop condition before closing", async () => {
    const state = makeState();
    const live = revenuecatLiveProfile.loadLive(state);
    if (!live.ok) throw new Error(live.reason);
    const sender = resolveRecordSender(revenuecatManifest);
    if (!sender) throw new Error("expected sender");
    const outDir = path.join(tempDir("hapsu-rc-live-direct-"), "run");
    const handle = await startLiveWebhookSession({
      manifest: revenuecatManifest,
      sender,
      profile: revenuecatLiveProfile,
      outDir,
      port: 0,
      timeoutMs: 5_000,
      maxDeliveries: 5,
      untilTypes: ["TEST"],
      signingSecret: live.signingSecret,
      sensitiveValues: live.sensitiveValues,
    });
    const res = await deliver(handle.url, envelope(rcEvent("TEST")));
    expect(res).toEqual({ status: 200, json: { ok: true } });
    const result = await handle.done;
    expect(result.verdict).toBe("PASS");
    expect(result.endReason).toBe("stop-condition");
    handle.stop("signal");
    expect((await handle.done).verdict).toBe("PASS");
  });
});

describe("H12 RevenueCat live profile rows", () => {
  it("verifies the signature header row by row", async () => {
    const body = utf8ToBytes(envelope(rcEvent("TEST")));
    const ts = 1_796_349_840;
    const good = await signRevenueCatPayload(body, SIGNING_SECRET, ts);
    const goodHex = good.split("v1=")[1] ?? "";
    const otherHex = "0".repeat(64);
    const rows: readonly { header: string | undefined; status: string }[] = [
      { header: good, status: "valid" },
      { header: `t=${ts},v1=${goodHex.toUpperCase()}`, status: "valid" },
      { header: `t=${ts},v1=${otherHex},v1=${goodHex}`, status: "valid" },
      { header: undefined, status: "missing" },
      { header: "  ", status: "missing" },
      { header: `v1=${goodHex}`, status: "malformed" },
      { header: `t=${ts},v1=${goodHex.slice(2)}`, status: "malformed" },
      { header: `t=${ts};v1=${goodHex}`, status: "malformed" },
      { header: `t=${ts + 1},v1=${goodHex}`, status: "mismatch" },
      { header: `t=${ts},v1=${otherHex}`, status: "mismatch" },
    ];
    for (const row of rows) {
      expect(
        (await verifyRevenueCatSignature(body, row.header, SIGNING_SECRET)).status,
        String(row.header),
      ).toBe(row.status);
    }
    // The committed constructed fixture verifies with the committed throwaway fake secret.
    const constructed = readJson<Format2FixtureFile>(
      path.join(REPO_ROOT, "fixtures/revenuecat/webhook/1.0/constructed/test-event-01.json"),
    );
    const check = await verifyRevenueCatSignature(
      base64ToBytes(constructed.request.body_base64),
      constructed.request.headers["x-revenuecat-webhook-signature"],
      credentials.webhooks.revenuecat[0]?.signing_secret ?? "",
    );
    expect(check.status).toBe("valid");
  });

  it("maps event types to the constructed fixture scenario names row by row", () => {
    const rows: readonly [Record<string, unknown>, string][] = [
      [{ type: "TEST" }, "test-event"],
      [{ type: "INITIAL_PURCHASE", period_type: "NORMAL" }, "initial-purchase"],
      [{ type: "INITIAL_PURCHASE", period_type: "TRIAL" }, "trial"],
      [{ type: "RENEWAL" }, "renewal"],
      [{ type: "RENEWAL", is_trial_conversion: true }, "trial-converted"],
      [{ type: "CANCELLATION", cancel_reason: "UNSUBSCRIBE" }, "cancellation"],
      [{ type: "CANCELLATION", period_type: "TRIAL" }, "trial-cancelled"],
      [{ type: "CANCELLATION", cancel_reason: "CUSTOMER_SUPPORT" }, "cancellation-refund"],
      [{ type: "EXPIRATION" }, "expiration"],
      [{ type: "TRANSFER" }, "transfer"],
      [{ type: "PURCHASE_REDEEMED" }, "purchase-redeemed"],
      [{ type: "INVOICE_ISSUANCE" }, "invoice-issuance"],
      [{ type: "SOME_FUTURE_TYPE" }, "some-future-type"],
      [{}, "unknown-type"],
    ];
    for (const [event, scenario] of rows) {
      expect(revenueCatScenario(event), JSON.stringify(event)).toBe(scenario);
    }
    expect(safeScenarioSlug("../../etc/passwd")).toBe("etc-passwd");
    expect(safeScenarioSlug("")).toBe("delivery");
  });

  it("flags personal-data fields by path, never by value", () => {
    const decoded = (event: Record<string, unknown>) => ({
      text: null,
      json: { api_version: "1.0", event },
    });
    const rows: readonly [Record<string, unknown>, readonly string[]][] = [
      [rcEvent("TEST"), []],
      [
        rcEvent("TEST", {
          subscriber_attributes: {
            $email: { value: "synthetic@example.test" },
            $ip: { value: "203.0.113.42" },
            $apnsTokens: { value: "synthetic-apns-token" },
          },
        }),
        [],
      ],
      [rcEvent("TEST", { app_user_id: "real.person@gmail.com" }), ["event.app_user_id"]],
      [
        rcEvent("TEST", {
          subscriber_attributes: {
            $email: { value: "real@gmail.com" },
            $ip: { value: "10.1.2.3" },
            $phoneNumber: { value: "+15550100" },
            $displayName: { value: "Someone" },
            $fcmTokens: { value: "fcm-real-token" },
          },
        }),
        [
          "event.subscriber_attributes.$email",
          "event.subscriber_attributes.$ip",
          "event.subscriber_attributes.$phoneNumber",
          "event.subscriber_attributes.$displayName",
          "event.subscriber_attributes.$fcmTokens",
        ],
      ],
    ];
    for (const [event, expected] of rows) {
      expect(revenuecatLiveProfile.privacyFindings(decoded(event))).toEqual(expected);
    }
  });

  it("scans for secret values and patterns and reports names only", () => {
    const values = [{ name: "SECRET_A", value: "abcdef123456" }];
    const patterns = revenuecatLiveProfile.secretPatterns;
    expect(scanForSecrets("nothing here", values, patterns)).toEqual([]);
    expect(scanForSecrets("x abcdef123456 y", values, patterns)).toEqual(["SECRET_A"]);
    expect(scanForSecrets("dk_0123456789abc", values, patterns)).toEqual([
      "revenuecat_secret_or_developer_key",
    ]);
    expect(scanForSecrets("task_0123456789abc", values, patterns)).toEqual([]);
    expect(scanForSecrets("short abc", [{ name: "S", value: "abc" }], patterns)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Round 1 review regressions (PR #170): escaped secrets, quarantine isolation, body limits,
// nested output reuse, and listener cleanup on startup failure.
// ---------------------------------------------------------------------------

/** JSON-escapes every character of `text` as `\uXXXX`. */
function jsonEscapeAll(text: string): string {
  return [...text].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
}

/** Serializes `event`, then swaps the placeholder string for its fully `\uXXXX`-escaped form. */
function envelopeWithEscaped(event: Record<string, unknown>, placeholder: string, secret: string) {
  return envelope(event).split(placeholder).join(jsonEscapeAll(secret));
}

async function deliverBytes(
  baseUrl: string,
  body: Uint8Array,
  extraHeaders: Record<string, string> = {},
): Promise<number> {
  const signature = await signRevenueCatPayload(
    body,
    SIGNING_SECRET,
    Math.floor(Date.now() / 1000),
  );
  const res = await fetch(`${baseUrl}/webhooks/revenuecat`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${FAKE_TOKEN}`,
      "x-revenuecat-webhook-signature": signature,
      ...extraHeaders,
    },
    body,
  });
  await res.arrayBuffer();
  return res.status;
}

function listFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
    .sort();
}

describe("PR #170 review: escaped secrets never reach disk (P1)", () => {
  const PLACEHOLDER = "HAPSU_PLACEHOLDER_VALUE";
  const PATTERN_SECRET = "sk_UNSTOREDescapedKEY0123456789";
  const secrets = [
    { label: "stored credential", value: TEST_STORE_KEY },
    { label: "sk_ pattern", value: PATTERN_SECRET },
  ] as const;
  const positions = [
    { label: "app_user_id", event: () => rcEvent("RENEWAL", { app_user_id: PLACEHOLDER }) },
    { label: "ordinary property", event: () => rcEvent("RENEWAL", { note: PLACEHOLDER }) },
    { label: "event.id", event: () => ({ ...rcEvent("RENEWAL"), id: PLACEHOLDER }) },
    { label: "event.type", event: () => rcEvent(PLACEHOLDER) },
  ] as const;

  for (const secret of secrets) {
    for (const position of positions) {
      for (const gzip of [false, true]) {
        it(`refuses a \\uXXXX-escaped ${secret.label} in ${position.label}${gzip ? " (gzip)" : ""}`, async () => {
          const text = envelopeWithEscaped(position.event(), PLACEHOLDER, secret.value);
          expect(text).not.toContain(secret.value);
          expect(JSON.stringify(JSON.parse(text))).toContain(secret.value);
          const run = await runLive([], makeState(), async (h) => {
            const status = gzip
              ? await deliverBytes(h.url, new Uint8Array(zlib.gzipSync(text)), {
                  "content-encoding": "gzip",
                })
              : (await deliver(h.url, text)).status;
            expect(status).toBe(200);
          });
          expect(run.exitCode).toBe(1);
          expect(run.logs.join("\n")).toContain("VERDICT: FAIL");
          expect(listFiles(run.outDir)).toEqual(["provenance.json"]);
          const written = allWrittenText(run.outDir);
          expect(written).not.toContain(secret.value);
          expect(written).not.toContain(jsonEscapeAll(secret.value));
          expect(
            readJson<{ rejected: Record<string, number> }>(path.join(run.outDir, "provenance.json"))
              .rejected.secret_detected,
          ).toBe(1);
          expectNoSecretsOnDisk(run.outDir, run.logs);
        });
      }
    }
  }

  it("still records a clean gzip delivery", async () => {
    const run = await runLive(["--until-types", "RENEWAL"], makeState(), async (h) => {
      const text = envelope(rcEvent("RENEWAL"));
      expect(
        await deliverBytes(h.url, new Uint8Array(zlib.gzipSync(text)), {
          "content-encoding": "gzip",
        }),
      ).toBe(200);
    });
    expect(run.exitCode).toBe(0);
    const fixture = readJson<Format2FixtureFile>(path.join(run.outDir, "renewal-01.json"));
    expect(fixture.request.headers["content-encoding"]).toBe("gzip");
  });
});

describe("PR #170 review: quarantined and clean call drafts stay apart (P1)", () => {
  const PERSONAL_USER = "real.person@gmail.com";
  const flagged = () => rcEvent("RENEWAL", { app_user_id: PERSONAL_USER });
  const clean = () => rcEvent("RENEWAL");
  const sequences: readonly { label: string; events: readonly ("f" | "c")[] }[] = [
    { label: "flagged then clean", events: ["f", "c"] },
    { label: "clean, flagged, clean", events: ["c", "f", "c"] },
    { label: "mixed same-scenario deliveries", events: ["f", "c", "f", "c", "f"] },
  ];
  for (const seqCase of sequences) {
    it(seqCase.label, async () => {
      const run = await runLive(
        ["--max-deliveries", String(seqCase.events.length)],
        makeState(),
        async (h) => {
          for (const kind of seqCase.events) {
            expect(
              (await deliver(h.url, envelope(kind === "f" ? flagged() : clean()))).status,
            ).toBe(200);
          }
        },
      );
      expect(run.exitCode).toBe(0);
      const cleanCount = seqCase.events.filter((k) => k === "c").length;
      const flaggedCount = seqCase.events.length - cleanCount;
      const rootCalls = readJson<{ calls: { user?: string }[] }>(
        path.join(run.outDir, "renewal.calls.json"),
      );
      expect(rootCalls.calls).toHaveLength(cleanCount);
      expect(rootCalls.calls.every((c) => c.user === "hapsu_l2_0a1b2c3d")).toBe(true);
      const rootText = fs
        .readdirSync(run.outDir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => fs.readFileSync(path.join(run.outDir, f), "utf8"))
        .join("\n");
      expect(rootText).not.toContain(PERSONAL_USER);
      const reviewCalls = readJson<{ calls: { user?: string }[] }>(
        path.join(run.outDir, "needs-review", "renewal.calls.json"),
      );
      expect(reviewCalls.calls).toHaveLength(flaggedCount);
      expect(reviewCalls.calls.every((c) => c.user === PERSONAL_USER)).toBe(true);
      const rootFixtures = listFiles(run.outDir).filter((f) => /^renewal-\d+\.json$/.test(f));
      const reviewFixtures = listFiles(run.outDir).filter((f) =>
        /^needs-review\/renewal-\d+\.json$/.test(f),
      );
      expect(rootFixtures).toHaveLength(cleanCount);
      expect(reviewFixtures).toHaveLength(flaggedCount);
    });
  }
});

/** Sends a chunked request over a raw socket without ending it; resolves with the response head. */
function sendUnendedChunked(
  port: number,
  requestPath: string,
  authorization: string | null,
  totalBytes: number,
): Promise<{ readonly head: string; readonly closed: boolean; readonly sentBytes: number }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let response = "";
    let sentBytes = 0;
    let done = false;
    const finish = (closed: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ head: response.split("\r\n")[0] ?? "", closed, sentBytes });
    };
    const timer = setTimeout(() => finish(false), 5_000);
    socket.on("data", (d) => {
      response += d.toString("latin1");
    });
    socket.on("close", () => finish(true));
    socket.on("error", (err: NodeJS.ErrnoException) => {
      // EPIPE/ECONNRESET while still uploading is expected once the server stops reading.
      if (err.code === "EPIPE" || err.code === "ECONNRESET") return;
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    socket.on("connect", () => {
      socket.write(
        `POST ${requestPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n${authorization ? `Authorization: ${authorization}\r\n` : ""}Transfer-Encoding: chunked\r\n\r\n`,
      );
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      const pump = () => {
        while (sentBytes < totalBytes && !done) {
          const ok = socket.write(`${chunk.length.toString(16)}\r\n`);
          socket.write(chunk);
          socket.write("\r\n");
          sentBytes += chunk.length;
          if (!ok) {
            socket.once("drain", pump);
            return;
          }
        }
        // Never send the terminating chunk: the request stays open.
      };
      pump();
    });
  });
}

describe("PR #170 review: request size is capped before buffering and decoding (P2)", () => {
  for (const row of [
    { label: "unauthenticated ingest route", path: "/webhooks/revenuecat", auth: null },
    { label: "unknown route", path: "/not-a-webhook", auth: `Bearer ${FAKE_TOKEN}` },
    {
      label: "authenticated ingest route",
      path: "/webhooks/revenuecat",
      auth: `Bearer ${FAKE_TOKEN}`,
    },
  ]) {
    it(`answers 413 to an unended chunked body over 1 MiB on the ${row.label}`, async () => {
      let result: { head: string; closed: boolean; sentBytes: number } | undefined;
      const run = await runLive([], makeState(), async (h, signals) => {
        result = await sendUnendedChunked(h.port, row.path, row.auth, 2 * 1024 * 1024);
        signals.emit("SIGTERM");
      });
      expect(result?.head).toBe("HTTP/1.1 413 Payload Too Large");
      expect(result?.closed).toBe(true);
      expect(run.exitCode).toBe(2);
      expect(listFiles(run.outDir)).toEqual(["provenance.json"]);
      const provenance = readJson<{ rejected: Record<string, number> }>(
        path.join(run.outDir, "provenance.json"),
      );
      expect(provenance.rejected.body_too_large).toBe(1);
    });
  }

  it("refuses a declared content-length over 1 MiB without reading the body", async () => {
    let head = "";
    await runLive([], makeState(), async (h, signals) => {
      head = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(h.port, "127.0.0.1", () => {
          socket.write(
            "POST /webhooks/revenuecat HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2000000\r\n\r\n",
          );
        });
        let data = "";
        socket.on("data", (d) => {
          data += d.toString("latin1");
        });
        socket.on("close", () => resolve(data.split("\r\n")[0] ?? ""));
        socket.on("error", reject);
      });
      signals.emit("SIGTERM");
    });
    expect(head).toBe("HTTP/1.1 413 Payload Too Large");
  });

  it("answers 413 and records nothing when a signed gzip body inflates past 1 MiB", async () => {
    const big = envelope(rcEvent("RENEWAL", { padding: "x".repeat(1_100_000) }));
    const gz = new Uint8Array(zlib.gzipSync(big));
    expect(gz.byteLength).toBeLessThan(16 * 1024);
    const run = await runLive([], makeState(), async (h, signals) => {
      expect(await deliverBytes(h.url, gz, { "content-encoding": "gzip" })).toBe(413);
      signals.emit("SIGTERM");
    });
    expect(run.exitCode).toBe(2);
    expect(listFiles(run.outDir)).toEqual(["provenance.json"]);
    expect(
      readJson<{ rejected: Record<string, number> }>(path.join(run.outDir, "provenance.json"))
        .rejected.body_too_large,
    ).toBe(1);
  });
});

describe("PR #170 review: existing output is never reused or overwritten (P2)", () => {
  for (const nested of [
    path.join("needs-review", "renewal-01.json"),
    path.join("needs-review", "renewal.calls.json"),
    path.join("deeper", "dir", "notes.txt"),
  ]) {
    it(`refuses an out directory holding ${nested} before binding`, async () => {
      const outDir = tempDir("hapsu-rc-live-nested-");
      const file = path.join(outDir, nested);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "ORIGINAL EVIDENCE\n");
      const before = fs.statSync(file).mtimeMs;
      let ready = false;
      const run = await runLive(
        [],
        makeState(),
        async () => {
          ready = true;
        },
        { outDir },
      );
      expect(run.exitCode).toBe(2);
      expect(ready).toBe(false);
      expect(run.logs.join("\n")).toContain("BLOCKED_ENV");
      expect(run.logs.join("\n")).toContain("not empty");
      expect(fs.readFileSync(file, "utf8")).toBe("ORIGINAL EVIDENCE\n");
      expect(fs.statSync(file).mtimeMs).toBe(before);
      expect(fs.existsSync(path.join(outDir, "provenance.json"))).toBe(false);
    });
  }
});

describe("PR #170 review: a failed start closes the listener (P3)", () => {
  it("closes the bound port when the initial provenance write fails", async () => {
    if (process.getuid?.() === 0) return; // root ignores directory permissions
    const port = await new Promise<number>((resolve) => {
      const srv = net.createServer();
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        srv.close(() => resolve(typeof addr === "object" && addr ? addr.port : 0));
      });
    });
    const outDir = tempDir("hapsu-rc-live-ro-");
    fs.chmodSync(outDir, 0o500);
    cleanups.push(() => fs.chmodSync(outDir, 0o700));
    const sender = resolveRecordSender(revenuecatManifest);
    if (!sender) throw new Error("expected sender");
    await expect(
      startLiveWebhookSession({
        manifest: revenuecatManifest,
        sender,
        profile: revenuecatLiveProfile,
        outDir,
        port,
        timeoutMs: 60_000,
        maxDeliveries: 1,
      }),
    ).rejects.toThrow();
    // The port is free again: nothing is still listening on it.
    const rebound = await new Promise<boolean>((resolve) => {
      const srv = net.createServer();
      srv.once("error", () => resolve(false));
      srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
    });
    expect(rebound).toBe(true);
  });
});

describe("PR #170 review round 2: deep JSON is scanned completely or refused (P1)", () => {
  const PLACEHOLDER = "HAPSU_DEEP_PLACEHOLDER";
  const nestObject = (depth: number, leaf: unknown): unknown => {
    let v: unknown = leaf;
    for (let i = 0; i < depth; i++) v = { a: v };
    return v;
  };
  const nestArray = (depth: number, leaf: unknown): unknown => {
    let v: unknown = leaf;
    for (let i = 0; i < depth; i++) v = [v];
    return v;
  };
  // The deep wire JSON is built as text: JSON.stringify on a 5,000-deep tree
  // overflows the V8 stack on Linux CI runners (PR #170 review round 3).
  // Only the shallow envelope and the leaf go through JSON.stringify.
  const wrapObjectText = (depth: number, leafJson: string): string =>
    '{"a":'.repeat(depth) + leafJson + "}".repeat(depth);
  const wrapArrayText = (depth: number, leafJson: string): string =>
    "[".repeat(depth) + leafJson + "]".repeat(depth);
  const DEEP_SENTINEL = "HAPSU_DEEP_SENTINEL";
  const deepEnvelope = (deepJson: string): string => {
    const shallow = envelope(rcEvent("RENEWAL", { deep: DEEP_SENTINEL }));
    const marker = JSON.stringify(DEEP_SENTINEL);
    expect(shallow.split(marker)).toHaveLength(2);
    return shallow.replace(marker, () => deepJson);
  };
  const shapes = [
    {
      label: "nested objects",
      build: (d: number) => wrapObjectText(d, JSON.stringify({ note: PLACEHOLDER })),
    },
    { label: "nested arrays", build: (d: number) => wrapArrayText(d, JSON.stringify(PLACEHOLDER)) },
    {
      label: "deep object key",
      build: (d: number) => wrapObjectText(d, JSON.stringify({ [PLACEHOLDER]: 1 })),
    },
  ] as const;
  const secrets = [
    { label: "stored credential", value: TEST_STORE_KEY },
    { label: "sk_ pattern", value: "sk_DEEPunstoredKEY0123456789" },
    { label: "dk_ pattern", value: "dk_DEEPunstoredKEY0123456789" },
  ] as const;

  for (const depth of [65, 70]) {
    for (const shape of shapes) {
      for (const secret of secrets) {
        for (const gzip of [false, true]) {
          it(`refuses a \\uXXXX-escaped ${secret.label} under ${depth} ${shape.label}${gzip ? " (gzip)" : ""}`, async () => {
            const text = deepEnvelope(shape.build(depth))
              .split(PLACEHOLDER)
              .join(jsonEscapeAll(secret.value));
            expect(text).not.toContain(secret.value);
            expect(Buffer.byteLength(text)).toBeLessThan(4096);
            const run = await runLive([], makeState(), async (h) => {
              const status = gzip
                ? await deliverBytes(h.url, new Uint8Array(zlib.gzipSync(text)), {
                    "content-encoding": "gzip",
                  })
                : (await deliver(h.url, text)).status;
              expect(status).toBe(200);
            });
            expect(run.exitCode).toBe(1);
            expect(run.logs.join("\n")).toContain("VERDICT: FAIL");
            expect(listFiles(run.outDir)).toEqual(["provenance.json"]);
            const written = allWrittenText(run.outDir);
            expect(written).not.toContain(secret.value);
            expect(written).not.toContain(jsonEscapeAll(secret.value));
            expectNoSecretsOnDisk(run.outDir, run.logs);
          });
        }
      }
    }
  }

  for (const depth of [64, 65, 70, 5000, 20_000]) {
    for (const shape of shapes) {
      it(`records a clean payload under ${depth} ${shape.label}`, async () => {
        const text = deepEnvelope(shape.build(depth));
        expect(text).toContain(PLACEHOLDER);
        expect(
          text.split("[").length - 1 + (text.split('{"a":').length - 1),
        ).toBeGreaterThanOrEqual(depth);
        const run = await runLive(["--until-types", "RENEWAL"], makeState(), async (h) => {
          expect((await deliver(h.url, text)).status).toBe(200);
        });
        expect(run.exitCode).toBe(0);
        expect(run.logs.join("\n")).toContain("VERDICT: PASS");
        expect(listFiles(run.outDir)).toEqual([
          "provenance.json",
          "renewal-01.json",
          "renewal.calls.json",
        ]);
      });
    }
  }

  it("walks very deep values iteratively and fails closed past the node budget", () => {
    const deep = nestArray(100_000, "needle");
    const all = decodedJsonStrings(deep);
    expect(all.ok).toBe(true);
    if (all.ok) expect(all.strings).toEqual(["needle"]);
    const obj = decodedJsonStrings(nestObject(100_000, { k: "v" }));
    expect(obj.ok).toBe(true);
    if (obj.ok) {
      expect(obj.strings).toContain("k");
      expect(obj.strings).toContain("v");
      expect(obj.strings.filter((x) => x === "a")).toHaveLength(100_000);
    }
    expect(decodedJsonStrings(["a", "b", "c"], 4)).toEqual({ ok: true, strings: ["a", "b", "c"] });
    const over = decodedJsonStrings(["a", "b", "c", "d"], 4);
    expect(over.ok).toBe(false);
  });

  it("fails closed at the default node budget instead of returning a partial scan", () => {
    const result = decodedJsonStrings(new Array(2_000_001).fill(0));
    expect(result.ok).toBe(false);
  });
});
