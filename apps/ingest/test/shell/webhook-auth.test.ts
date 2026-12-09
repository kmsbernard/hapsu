// spec: 6.7.requirements
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { EventsRow } from "@hapsu/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IngestRoute, NormalizeContext } from "../../src/adapters/types.ts";
import type { Env } from "../../src/env.ts";
import type { WriteKeyQuota } from "../../src/quota/object.ts";
import { handleIngest } from "../../src/shell/ingest.ts";
import {
  extractWebhookToken,
  SecretKeyResolver,
  SecretWebhookResolver,
} from "../../src/shell/keys.ts";
import {
  captureLogs,
  fakeStreams,
  json,
  ORIGIN,
  post,
  SEGMENT_KEY,
  segmentBatch,
} from "./helpers.ts";

// biome-ignore lint/suspicious/noExportsInTest: the row checker reads this literal; no test file imports it
export const COVERED_ROWS = [
  "6.2.webhooks#credentials",
  "6.2.webhooks#authentication",
  "6.2.webhooks#limits-and-quota",
  "6.2.webhooks#responses",
] as const;

const WEBHOOK_TOKEN = "wh_tok_secret_value_001";
const ROTATED_TOKEN = "wh_tok_secret_value_002";
const SIGNING_SECRET = "rc_signing_secret_001";

function fakeWebhookRoute(
  overrides: Partial<IngestRoute<{ text: string }>> = {},
): IngestRoute<{ text: string }> {
  return {
    method: "POST",
    path: "/webhooks/revenuecat",
    credential: "webhook",
    bodyEncoding: () => "identity",
    parse: (_req, body) => {
      try {
        const parsed = JSON.parse(new TextDecoder().decode(body)) as { text?: unknown };
        if (typeof parsed.text !== "string") {
          return { ok: false, error: { kind: "malformed_body", detail: "missing text" } };
        }
        return { ok: true, payload: { text: parsed.text } };
      } catch {
        return { ok: false, error: { kind: "malformed_body", detail: "invalid json" } };
      }
    },
    eventCount: () => 1,
    normalize: async (payload, ctx) => {
      const row: EventsRow = {
        project_id: ctx.projectId,
        event_id: `ev-${payload.text}`,
        received_at: ctx.receivedAt.toISOString().replace("Z", "000Z"),
        occurred_at: ctx.receivedAt.toISOString().replace("Z", "000Z"),
        time_basis: "received",
        event_kind: "track",
        event_name: "rc_initial_purchase_event",
        distinct_id: "user-1",
        distinct_id_kind: "user",
        user_id: "user-1",
        platform: "server",
        properties: { text: payload.text },
        context: { library: { name: "revenuecat-webhook", version: "1.0" } },
        source_protocol: "revenuecat",
        sdk_name: "revenuecat-webhook",
        sdk_version: "1.0",
        normalization_version: 2,
      };
      ctx.onRow?.(row, null, 0, -1);
      return {
        events: [row],
        identityEdges: [],
        identityEdgeEventIndices: [],
        rejected: [],
        discarded: {},
      };
    },
    success: () => ({ status: 200, body: { ok: true } }),
    ...overrides,
  };
}

function webhookRequest(body: BodyInit | null, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}/webhooks/revenuecat`, {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": "198.51.100.10",
      ...headers,
    },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("extractWebhookToken", () => {
  it.each([
    [null, null],
    ["", null],
    ["   ", null],
    ["Bearer ", null],
    ["Bearer   ", null],
    ["my-token", "my-token"],
    ["  my-token  ", "my-token"],
    ["Bearer my-token", "my-token"],
    ["bearer my-token", "my-token"],
    ["BEARER   my-token ", "my-token"],
    ["Basic abc123", "Basic abc123"],
  ] as const)("Authorization %j → %j", (header, expected) => {
    const headers = new Headers();
    if (header !== null) headers.set("authorization", header);
    expect(extractWebhookToken(headers)).toBe(expected);
  });
});

describe("SecretWebhookResolver", () => {
  it("treats absent or empty secret as zero tokens (never throws)", async () => {
    const empty1 = await SecretWebhookResolver.fromSecret("revenuecat", undefined);
    const empty2 = await SecretWebhookResolver.fromSecret("revenuecat", "   ");
    const empty3 = await SecretWebhookResolver.fromSecret("revenuecat", "[]");
    expect(await empty1.resolve(WEBHOOK_TOKEN)).toBeNull();
    expect(await empty2.resolve(WEBHOOK_TOKEN)).toBeNull();
    expect(await empty3.resolve(WEBHOOK_TOKEN)).toBeNull();
  });

  it("6.2.webhooks#credentials resolves multiple tokens for rotation and preserves optional signing_secret", async () => {
    const raw = JSON.stringify([
      { project: "proj-a", token: WEBHOOK_TOKEN, signing_secret: SIGNING_SECRET },
      { project: "proj-a", token: ROTATED_TOKEN },
    ]);
    const resolver = await SecretWebhookResolver.fromSecret("revenuecat", raw);

    const first = await resolver.resolve(WEBHOOK_TOKEN);
    expect(first).toMatchObject({ projectId: "proj-a", signingSecret: SIGNING_SECRET });
    expect(first?.limiterKey).toMatch(/^[0-9a-f]{32}$/);

    const second = await resolver.resolve(ROTATED_TOKEN);
    expect(second).toMatchObject({ projectId: "proj-a" });
    expect(second?.signingSecret).toBeUndefined();
    expect(second?.limiterKey).not.toBe(first?.limiterKey);

    expect(await resolver.resolve("unknown")).toBeNull();
  });

  it("domain-separates webhook limiterKey from write keys and other sources", async () => {
    const sharedString = "same-secret-string";
    const writeResolver = await SecretKeyResolver.fromSecret(
      JSON.stringify({ [sharedString]: "proj-a" }),
    );
    const rcResolver = await SecretWebhookResolver.fromSecret(
      "revenuecat",
      JSON.stringify([{ project: "proj-a", token: sharedString }]),
    );
    const stripeResolver = await SecretWebhookResolver.fromSecret(
      "stripe",
      JSON.stringify([{ project: "proj-a", token: sharedString }]),
    );

    const writeKey = await writeResolver.resolve(sharedString);
    const rcKey = await rcResolver.resolve(sharedString);
    const stripeKey = await stripeResolver.resolve(sharedString);

    expect(writeKey?.limiterKey).not.toBe(rcKey?.limiterKey);
    expect(rcKey?.limiterKey).not.toBe(stripeKey?.limiterKey);
    expect(writeKey?.limiterKey).not.toBe(stripeKey?.limiterKey);
  });

  it.each([
    ["invalid JSON", '{"leaky-token":'],
    ["not an array", JSON.stringify({ [WEBHOOK_TOKEN]: "proj-a" })],
    ["non-object entry", JSON.stringify(["leaky-token"])],
    ["missing project", JSON.stringify([{ token: "leaky-token" }])],
    ["empty token", JSON.stringify([{ project: "proj-a", token: "  " }])],
    [
      "leading/trailing whitespace token",
      JSON.stringify([{ project: "proj-a", token: " leaky " }]),
    ],
    ["Bearer-prefixed token", JSON.stringify([{ project: "proj-a", token: "Bearer leaky" }])],
    [
      "empty signing_secret",
      JSON.stringify([{ project: "proj-a", token: "t1", signing_secret: "" }]),
    ],
    [
      "non-string signing_secret",
      JSON.stringify([{ project: "proj-a", token: "t1", signing_secret: 123 }]),
    ],
    [
      "duplicate tokens",
      JSON.stringify([
        { project: "proj-a", token: "dup-leaky-token" },
        { project: "proj-b", token: "dup-leaky-token" },
      ]),
    ],
  ] as const)("rejects %s without echoing secret content", async (_label, raw) => {
    await expect(SecretWebhookResolver.fromSecret("revenuecat", raw)).rejects.toThrow(
      /INGEST_WEBHOOK_REVENUECAT/,
    );
    try {
      await SecretWebhookResolver.fromSecret("revenuecat", raw);
    } catch (err) {
      expect(String(err)).not.toContain("leaky");
    }
  });
});

describe("handleIngest webhook credential flow (I9)", () => {
  it("6.2.webhooks#credentials 6.2.webhooks#authentication returns 401 without reading the body when secret is unset, and SDK routes still work", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const ipSpy = vi.spyOn(env.IP_RATE_LIMITER, "limit");
    const parseSpy = vi.fn();
    const route = fakeWebhookRoute({ parse: parseSpy });
    const testEnv: Env = { ...env, INGEST_WEBHOOK_REVENUECAT: undefined };

    const req = webhookRequest(json({ text: "hello" }), {
      authorization: `Bearer ${WEBHOOK_TOKEN}`,
    });
    const res = await handleIngest(req, testEnv, "revenuecat", route);

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unknown_webhook_token" });
    expect(req.bodyUsed).toBe(false);
    expect(parseSpy).not.toHaveBeenCalled();
    expect(ipSpy).toHaveBeenCalledTimes(1);
    expect(logs.requestLines()[0]).toMatchObject({
      protocol: "revenuecat",
      status: 401,
      outcome: "unknown_webhook_token",
      wire_bytes: 0,
      body_bytes: 0,
    });
    expect(logs.text()).not.toContain(WEBHOOK_TOKEN);

    // SDK routes remain unaffected when webhook secret is absent.
    const sdkRes = await post("/v1/batch", json(segmentBatch(1)), {
      headers: { authorization: `Basic ${btoa(`${SEGMENT_KEY}:`)}` },
    });
    expect(sdkRes.status).toBe(200);
    expect(streams.eventRows).toHaveLength(1);
  });

  it("6.2.webhooks#authentication rejects missing Authorization header with 401 before body read and charges IP limiter", async () => {
    fakeStreams();
    captureLogs();
    const ipSpy = vi.spyOn(env.IP_RATE_LIMITER, "limit");
    const testEnv: Env = {
      ...env,
      INGEST_WEBHOOK_REVENUECAT: JSON.stringify([{ project: "proj-a", token: WEBHOOK_TOKEN }]),
    };

    const res = await handleIngest(
      webhookRequest(json({ text: "hello" })),
      testEnv,
      "revenuecat",
      fakeWebhookRoute(),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "missing_webhook_token" });
    expect(ipSpy).toHaveBeenCalledTimes(1);
  });

  it("6.2.webhooks#limits-and-quota 6.2.webhooks#responses returns 429 with Retry-After when failed token auth trips IP rate limit", async () => {
    fakeStreams();
    captureLogs();
    vi.spyOn(env.IP_RATE_LIMITER, "limit").mockResolvedValue({ success: false });
    const testEnv: Env = {
      ...env,
      INGEST_WEBHOOK_REVENUECAT: JSON.stringify([{ project: "proj-a", token: WEBHOOK_TOKEN }]),
    };

    const res = await handleIngest(
      webhookRequest(json({ text: "hello" }), { authorization: "Bearer wrong" }),
      testEnv,
      "revenuecat",
      fakeWebhookRoute(),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("10");
    expect(await res.json()).toEqual({ error: "rate_limited" });
  });

  it("6.2.webhooks#limits-and-quota never invokes IP limiter on authenticated webhook deliveries, and enforces per-token limits and quota", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const ipSpy = vi.spyOn(env.IP_RATE_LIMITER, "limit");
    const keySpy = vi.spyOn(env.KEY_RATE_LIMITER, "limit");
    const bytesSpy = vi.spyOn(env.KEY_BYTES_LIMITER, "limit");

    let seenCtx: NormalizeContext | undefined;
    const baseRoute = fakeWebhookRoute();
    const route = fakeWebhookRoute({
      normalize: async (payload, ctx) => {
        seenCtx = ctx;
        return baseRoute.normalize(payload, ctx);
      },
    });
    const testEnv: Env = {
      ...env,
      INGEST_WEBHOOK_REVENUECAT: JSON.stringify([{ project: "proj-rc", token: WEBHOOK_TOKEN }]),
    };

    // Accepts both bare token and Bearer prefix.
    const res = await handleIngest(
      webhookRequest(json({ text: "ok1" }), { authorization: WEBHOOK_TOKEN }),
      testEnv,
      "revenuecat",
      route,
    );
    expect(res.status).toBe(200);
    expect(ipSpy).not.toHaveBeenCalled();
    expect(keySpy).toHaveBeenCalledTimes(1);
    expect(bytesSpy).toHaveBeenCalledTimes(1);
    expect(seenCtx?.projectId).toBe("proj-rc");
    // Webhooks never receive request.cf Geo or request IP.
    expect(seenCtx?.geo).toBeNull();
    expect(seenCtx?.clientIp).toBeNull();
    expect(streams.eventRows).toHaveLength(1);
    expect(logs.text()).not.toContain(WEBHOOK_TOKEN);
  });

  it("6.2.webhooks#credentials rejects a public write key on a webhook route and a webhook token on an SDK route", async () => {
    fakeStreams();
    captureLogs();
    const testEnv: Env = {
      ...env,
      INGEST_WEBHOOK_REVENUECAT: JSON.stringify([{ project: "proj-rc", token: WEBHOOK_TOKEN }]),
    };

    // Write key sent to webhook route → 401
    const res1 = await handleIngest(
      webhookRequest(json({ text: "forged" }), { authorization: `Bearer ${SEGMENT_KEY}` }),
      testEnv,
      "revenuecat",
      fakeWebhookRoute(),
    );
    expect(res1.status).toBe(401);

    // Webhook token sent to Segment SDK route → 401
    const res2 = await post("/v1/batch", json(segmentBatch(1)), {
      headers: { authorization: `Basic ${btoa(`${WEBHOOK_TOKEN}:`)}` },
    });
    expect(res2.status).toBe(401);
  });

  it("6.2.webhooks#authentication verifies signature over raw body bytes before parse when signing_secret is set", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const rawText = '{"text":  "signed"}';
    let capturedRaw: string | null = null;
    let capturedSecret: string | null = null;
    const parseSpy = vi.fn(fakeWebhookRoute().parse);

    const route = fakeWebhookRoute({
      parse: parseSpy,
      verifySignature: async (req, rawBody, secret) => {
        capturedRaw = new TextDecoder().decode(rawBody);
        capturedSecret = secret;
        return req.headers.get("x-test-sig") === "valid"
          ? { ok: true }
          : { ok: false, detail: "bad signature" };
      },
    });
    const testEnv: Env = {
      ...env,
      INGEST_WEBHOOK_REVENUECAT: JSON.stringify([
        { project: "proj-rc", token: WEBHOOK_TOKEN, signing_secret: SIGNING_SECRET },
      ]),
    };

    // Bad signature: 401 and parse is never called.
    const badRes = await handleIngest(
      webhookRequest(rawText, {
        authorization: `Bearer ${WEBHOOK_TOKEN}`,
        "x-test-sig": "wrong",
      }),
      testEnv,
      "revenuecat",
      route,
    );
    expect(badRes.status).toBe(401);
    expect(await badRes.json()).toEqual({ error: "invalid_webhook_signature" });
    expect(parseSpy).not.toHaveBeenCalled();
    expect(capturedRaw).toBe(rawText);
    expect(capturedSecret).toBe(SIGNING_SECRET);
    expect(logs.text()).not.toContain(SIGNING_SECRET);

    // Valid signature: 200 and event stored.
    const goodRes = await handleIngest(
      webhookRequest(rawText, {
        authorization: `Bearer ${WEBHOOK_TOKEN}`,
        "x-test-sig": "valid",
      }),
      testEnv,
      "revenuecat",
      route,
    );
    expect(goodRes.status).toBe(200);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(streams.eventRows).toHaveLength(1);
  });

  it("6.2.webhooks#responses returns 503 config_error when INGEST_WEBHOOK_REVENUECAT is malformed JSON without leaking it", async () => {
    fakeStreams();
    const logs = captureLogs();
    const testEnv: Env = {
      ...env,
      INGEST_WEBHOOK_REVENUECAT: '[{"token":"super-leaky-webhook-token"',
    };

    const res = await handleIngest(
      webhookRequest(json({ text: "x" }), { authorization: `Bearer ${WEBHOOK_TOKEN}` }),
      testEnv,
      "revenuecat",
      fakeWebhookRoute(),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "config_error" });
    expect(logs.text()).not.toContain("super-leaky-webhook-token");
  });

  it("6.2.webhooks#limits-and-quota 6.2.webhooks#responses enforces per-token rate limit (429) before body read and per-token byte limit (429) after", async () => {
    fakeStreams();
    captureLogs();
    const testEnv: Env = {
      ...env,
      INGEST_WEBHOOK_REVENUECAT: JSON.stringify([{ project: "proj-rc", token: WEBHOOK_TOKEN }]),
    };

    vi.spyOn(env.KEY_RATE_LIMITER, "limit").mockResolvedValueOnce({ success: false });
    const r1 = await handleIngest(
      webhookRequest(json({ text: "x" }), { authorization: `Bearer ${WEBHOOK_TOKEN}` }),
      testEnv,
      "revenuecat",
      fakeWebhookRoute(),
    );
    expect(r1.status).toBe(429);
    expect(await r1.json()).toEqual({ error: "rate_limited" });

    vi.spyOn(env.KEY_BYTES_LIMITER, "limit").mockResolvedValueOnce({ success: false });
    const r2 = await handleIngest(
      webhookRequest(json({ text: "x" }), { authorization: `Bearer ${WEBHOOK_TOKEN}` }),
      testEnv,
      "revenuecat",
      fakeWebhookRoute(),
    );
    expect(r2.status).toBe(429);
    expect(await r2.json()).toEqual({ error: "byte_limited" });
  });

  it("6.2.webhooks#limits-and-quota 6.2.webhooks#responses enforces WriteKeyQuota (429 quota_exceeded) keyed by the domain-separated webhook token hash", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const quotaToken = "wh_quota_exhausted_token_unique";
    const resolver = await SecretWebhookResolver.fromSecret(
      "revenuecat",
      JSON.stringify([{ project: "proj-rc", token: quotaToken }]),
    );
    const resolved = await resolver.resolve(quotaToken);
    expect(resolved).not.toBeNull();
    const ns = env.WRITE_KEY_QUOTA as NonNullable<Env["WRITE_KEY_QUOTA"]>;
    const limiterKey = resolved?.limiterKey as string;
    // Set a 1-byte daily budget directly on the webhook token's Durable Object.
    await runInDurableObject(ns.getByName(limiterKey), (_: WriteKeyQuota, state) => {
      state.storage.sql.exec("DELETE FROM budget");
      state.storage.sql.exec("INSERT INTO budget VALUES ('day', 1)");
    });
    const getByNameSpy = vi.spyOn(ns, "getByName");
    const testEnv: Env = {
      ...env,
      INGEST_WEBHOOK_REVENUECAT: JSON.stringify([{ project: "proj-rc", token: quotaToken }]),
    };

    const res = await handleIngest(
      webhookRequest(json({ text: "over-budget" }), { authorization: `Bearer ${quotaToken}` }),
      testEnv,
      "revenuecat",
      fakeWebhookRoute(),
    );
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "quota_exceeded" });
    expect(res.headers.get("retry-after")).toBeTruthy();
    expect(getByNameSpy).toHaveBeenCalledWith(limiterKey);
    expect(streams.eventRows).toHaveLength(0);
    expect(logs.requestLines()[0]?.key_id).toBe(limiterKey);
  });

  it("6.2.webhooks#responses returns 503 config_error when signing_secret is configured on a route without verifySignature", async () => {
    fakeStreams();
    const logs = captureLogs();
    const testEnv: Env = {
      ...env,
      INGEST_WEBHOOK_REVENUECAT: JSON.stringify([
        { project: "proj-rc", token: WEBHOOK_TOKEN, signing_secret: SIGNING_SECRET },
      ]),
    };

    const res = await handleIngest(
      webhookRequest(json({ text: "hello" }), { authorization: `Bearer ${WEBHOOK_TOKEN}` }),
      testEnv,
      "revenuecat",
      fakeWebhookRoute(), // no verifySignature defined
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "config_error" });
    expect(logs.text()).not.toContain(SIGNING_SECRET);
  });
});
