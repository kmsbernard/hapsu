// spec: 6.2.webhooks
// spec: 6.7.requirements
import { env } from "cloudflare:workers";
import { NORMALIZATION_VERSION, SHARED_DISTINCT_IDS } from "@hapsu/core";
import { eventsRowSchema } from "@hapsu/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import recordedPurchase from "../../../../../fixtures/revenuecat/webhook/1.0/recorded/initial-purchase-01.json";
import recordedSignedPurchase from "../../../../../fixtures/revenuecat/webhook/1.0/recorded/initial-purchase-signed-01.json";
import recordedTestEvent from "../../../../../fixtures/revenuecat/webhook/1.0/recorded/test-event-01.json";
import {
  mapRevenueCatEventName,
  normalizeRevenueCat,
  parseRevenueCatBody,
  REVENUECAT_REJECT_REASONS,
  REVENUECAT_SDK_NAME,
  REVENUECAT_SIGNATURE_HEADER,
  REVENUECAT_TEST_DISCARD_REASON,
  verifyRevenueCatSignature,
} from "../../../src/adapters/revenuecat/index.ts";
import type { NormalizeContext, RequestInfo } from "../../../src/adapters/types.ts";
import { captureLogs, fakeStreams, gzip, post, SEOUL_CF } from "../../shell/helpers.ts";

// biome-ignore lint/suspicious/noExportsInTest: the row checker reads this literal; no test file imports it
export const COVERED_ROWS = [
  "6.2.webhooks#route",
  "6.2.webhooks#authentication",
  "6.2.webhooks#sender-class",
  "6.2.webhooks#responses",
  "6.2.webhooks#discarded-on-purpose",
  "6.2.webhooks#forward-compatibility",
  "6.2.webhooks#environment",
  "6.2.webhooks#no-outbound-calls",
  "6.2.webhooks#contract-tests-proposed",
  "6.3.revenuecat#event-id",
  "6.3.revenuecat#event-kind-event-name",
  "6.3.revenuecat#original-at-sent-at",
  "6.3.revenuecat#distinct-id",
  "6.3.revenuecat#distinct-id-kind",
  "6.3.revenuecat#user-id-anonymous-id",
  "6.3.revenuecat#platform-os-app-version-session-id-view-name-page-referrer-host",
  "6.3.revenuecat#country-code",
  "6.3.revenuecat#properties",
  "6.3.revenuecat#traits",
  "6.3.revenuecat#context",
  "6.3.revenuecat#source-protocol-normalization-version",
  "6.3.revenuecat#dropped",
  "6.3.revenuecat-names#initial-purchase",
  "6.3.revenuecat-names#initial-purchase-2",
  "6.3.revenuecat-names#renewal",
  "6.3.revenuecat-names#renewal-2",
  "6.3.revenuecat-names#cancellation",
  "6.3.revenuecat-names#cancellation-2",
  "6.3.revenuecat-names#non-renewing-purchase",
  "6.3.revenuecat-names#test",
  "6.3.revenuecat-names#any-other-type-known-or-not",
] as const;

/** Test-only helper mirroring RevenueCat's `t=<ts>,v1=<hex>` HMAC-SHA256 header. */
async function signRevenueCatPayload(
  rawBody: Uint8Array | string,
  signingSecret: string,
  timestampSeconds: number,
): Promise<string> {
  const encoder = new TextEncoder();
  const bytes = typeof rawBody === "string" ? encoder.encode(rawBody) : rawBody;
  const ts = String(Math.floor(timestampSeconds));
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(signingSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const prefix = encoder.encode(`${ts}.`);
  const message = new Uint8Array(prefix.byteLength + bytes.byteLength);
  message.set(prefix, 0);
  message.set(bytes, prefix.byteLength);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
  const hex = Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
  return `t=${ts},v1=${hex}`;
}

const RECEIVED_AT = new Date("2026-12-04T02:00:00.000Z");
const EVENT_TS_MS = Date.parse("2026-12-04T01:59:50.000Z");

function makeReq(headers: Record<string, string> = {}): RequestInfo {
  return {
    method: "POST",
    path: "/webhooks/revenuecat",
    query: new URLSearchParams(),
    headers: new Headers(headers),
  };
}

function baseCtx(overrides: Partial<NormalizeContext> = {}): NormalizeContext {
  return {
    projectId: "proj-rc",
    receivedAt: RECEIVED_AT,
    geo: null,
    clientIp: null,
    ...overrides,
  };
}

/** Representative published RevenueCat INITIAL_PURCHASE sample event. */
function sampleInitialPurchase(overrides: Record<string, unknown> = {}) {
  return {
    api_version: "1.0",
    event: {
      id: "12345678-1234-1234-1234-123456789012",
      app_id: "app123456",
      type: "INITIAL_PURCHASE",
      event_timestamp_ms: EVENT_TS_MS,
      product_id: "com.subscription.weekly",
      period_type: "NORMAL",
      purchased_at_ms: EVENT_TS_MS - 4000,
      expiration_at_ms: EVENT_TS_MS + 604_800_000,
      environment: "PRODUCTION",
      entitlement_id: "pro",
      entitlement_ids: ["pro"],
      presented_offering_id: "default_offering",
      transaction_id: "123456789012345",
      original_transaction_id: "123456789012345",
      is_family_share: false,
      country_code: "US",
      app_user_id: "user_12345",
      original_app_user_id: "$RCAnonymousID:87c6049c58069238dce29853916d624c",
      aliases: ["$RCAnonymousID:8069238d6049ce87cc529853916d624c"],
      currency: "USD",
      price: 4.99,
      price_in_purchased_currency: 4.99,
      subscriber_attributes: {
        $email: { value: "firstlast@gmail.com", updated_at_ms: 1662955084635 },
        $phoneNumber: { value: "+15551234567", updated_at_ms: 1662955084635 },
        $ip: { value: "203.0.113.42", updated_at_ms: 1662955084635 },
        $apnsTokens: { value: "secret-apns-token", updated_at_ms: 1662955084635 },
        $fcmTokens: { value: "secret-fcm-token", updated_at_ms: 1662955084635 },
        plan_tier: { value: "pro", updated_at_ms: 1662955084635 },
      },
      store: "APP_STORE",
      takehome_percentage: 0.7,
      tax_percentage: 0.0,
      commission_percentage: 0.3,
      offer_code: null,
      ...overrides,
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("RevenueCat envelope parsing", () => {
  it("parses valid envelope with api_version and event", () => {
    const raw = new TextEncoder().encode(JSON.stringify(sampleInitialPurchase()));
    const parsed = parseRevenueCatBody(makeReq(), raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.payload.apiVersion).toBe("1.0");
    expect(parsed.payload.event.type).toBe("INITIAL_PURCHASE");
  });

  it("allows missing or null api_version", () => {
    const raw = new TextEncoder().encode(JSON.stringify({ event: { id: "e1", type: "TEST" } }));
    const parsed = parseRevenueCatBody(makeReq(), raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.payload.apiVersion).toBeNull();
  });

  it.each([
    ["empty body", ""],
    ["invalid JSON", "{not-json"],
    ["JSON array", "[]"],
    ["JSON primitive", '"hello"'],
    ["missing event", '{"api_version":"1.0"}'],
    ["null event", '{"api_version":"1.0","event":null}'],
    ["array event", '{"api_version":"1.0","event":[]}'],
  ] as const)("rejects %s as malformed_body", (_label, text) => {
    const parsed = parseRevenueCatBody(makeReq(), new TextEncoder().encode(text));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.kind).toBe("malformed_body");
  });
});

describe("RevenueCat HMAC signature verification (brief 6.2)", () => {
  const SECRET = "rc_whsec_test_secret_12345";
  const RAW_BODY = '{"api_version":"1.0","event":  {"id":"e1","type":"INITIAL_PURCHASE"}}';
  const RAW_BYTES = new TextEncoder().encode(RAW_BODY);
  const NOW = new Date("2026-12-04T02:00:00.000Z");
  const NOW_SEC = Math.floor(NOW.getTime() / 1000);

  it("accepts a valid signature computed over raw body bytes", async () => {
    const header = await signRevenueCatPayload(RAW_BYTES, SECRET, NOW_SEC);
    const res = await verifyRevenueCatSignature(
      makeReq({ [REVENUECAT_SIGNATURE_HEADER]: header }),
      RAW_BYTES,
      SECRET,
      NOW,
    );
    expect(res).toEqual({ ok: true });
  });

  it("6.2.webhooks#authentication 6.2.webhooks#contract-tests-proposed matches an independent HMAC-SHA256 vector from RevenueCat's official Python docs (UTF-8 + whitespace)", async () => {
    // Generated with RevenueCat's published Python snippet (webhooks.md):
    // hmac.new(secret.encode("utf-8"), f"{ts}.".encode("utf-8") + payload, hashlib.sha256).hexdigest()
    const refSecret = "rc_whsec_official_ref_secret_2026";
    const refTs = 1796349600; // 2026-12-04T02:00:00Z
    const refBody = new TextEncoder().encode(
      '{\n  "api_version": "1.0",\n  "event": {\n    "id": "ref-py-01",\n    "type": "INITIAL_PURCHASE",\n    "subscriber_attributes": {"$displayName": {"value": "민식 🚀"}}\n  }\n}\n',
    );
    const refHeader = `t=${refTs},v1=6a940e786c37106c58daf6233e8c5822010def59ef1a413c05986e71c930bdbb`;
    const res = await verifyRevenueCatSignature(
      makeReq({ [REVENUECAT_SIGNATURE_HEADER]: refHeader }),
      refBody,
      refSecret,
      new Date(refTs * 1000),
    );
    expect(res).toEqual({ ok: true });
  });

  // The vendor signing secret is not committed, so the live `v1` cannot verify here. What CI can
  // hold: the live header parses (a mismatch, not a malformed header), and the live raw bytes
  // verify at the live timestamp once signed with a test secret.
  it.each([
    ["INITIAL_PURCHASE", recordedSignedPurchase],
    ["TEST", recordedTestEvent],
  ] as const)(
    "6.2.webhooks#authentication 6.2.webhooks#contract-tests-proposed parses the live %s signature header and verifies its raw bytes",
    async (_type, recorded) => {
      const raw = new TextEncoder().encode(recorded.request.body_text);
      const liveHeader = recorded.request.headers[REVENUECAT_SIGNATURE_HEADER];
      const at = new Date(recorded.received_at);
      const verify = (header: string, body: Uint8Array) =>
        verifyRevenueCatSignature(
          makeReq({ [REVENUECAT_SIGNATURE_HEADER]: header }),
          body,
          SECRET,
          at,
        );
      expect(await verify(liveHeader, raw)).toEqual({ ok: false, detail: "signature mismatch" });

      const liveTimestamp = Number(/^t=(\d+),/.exec(liveHeader)?.[1]);
      const resigned = await signRevenueCatPayload(raw, SECRET, liveTimestamp);
      expect(await verify(resigned, raw)).toEqual({ ok: true });
      const reserialized = new TextEncoder().encode(
        JSON.stringify(JSON.parse(recorded.request.body_text)),
      );
      expect(await verify(resigned, reserialized)).toEqual({
        ok: false,
        detail: "signature mismatch",
      });
    },
  );

  it("accepts timestamps at the exact ±300 s boundary and rejects ±301 s", async () => {
    for (const delta of [-300, 0, 300]) {
      const header = await signRevenueCatPayload(RAW_BYTES, SECRET, NOW_SEC + delta);
      const res = await verifyRevenueCatSignature(
        makeReq({ [REVENUECAT_SIGNATURE_HEADER]: header }),
        RAW_BYTES,
        SECRET,
        NOW,
      );
      expect(res.ok, `delta=${delta}`).toBe(true);
    }
    for (const delta of [-301, 301]) {
      const header = await signRevenueCatPayload(RAW_BYTES, SECRET, NOW_SEC + delta);
      const res = await verifyRevenueCatSignature(
        makeReq({ [REVENUECAT_SIGNATURE_HEADER]: header }),
        RAW_BYTES,
        SECRET,
        NOW,
      );
      expect(res.ok, `delta=${delta}`).toBe(false);
    }
  });

  it("accepts header when one of multiple v1 signatures matches", async () => {
    const valid = await signRevenueCatPayload(RAW_BYTES, SECRET, NOW_SEC);
    const fakeHex = "0".repeat(64);
    const combined = `${valid},v1=${fakeHex}`;
    const res = await verifyRevenueCatSignature(
      makeReq({ [REVENUECAT_SIGNATURE_HEADER]: combined }),
      RAW_BYTES,
      SECRET,
      NOW,
    );
    expect(res).toEqual({ ok: true });
  });

  it("rejects tampered body bytes even if semantically identical JSON", async () => {
    const header = await signRevenueCatPayload(RAW_BYTES, SECRET, NOW_SEC);
    // Re-serialized JSON removes the double space after `"event":`
    const reserialized = new TextEncoder().encode(JSON.stringify(JSON.parse(RAW_BODY)));
    const res = await verifyRevenueCatSignature(
      makeReq({ [REVENUECAT_SIGNATURE_HEADER]: header }),
      reserialized,
      SECRET,
      NOW,
    );
    expect(res.ok).toBe(false);
  });

  it.each([
    ["missing header", undefined],
    ["empty header", ""],
    ["missing v1", `t=${NOW_SEC}`],
    ["missing t", `v1=${"a".repeat(64)}`],
    ["non-hex v1", `t=${NOW_SEC},v1=${"z".repeat(64)}`],
    ["short v1", `t=${NOW_SEC},v1=deadbeef`],
    ["non-numeric t", `t=abc,v1=${"a".repeat(64)}`],
    ["wrong secret", "WRONG_SECRET"],
  ] as const)("6.2.webhooks#authentication rejects %s", async (_label, headerOrFlag) => {
    const header =
      headerOrFlag === "WRONG_SECRET"
        ? await signRevenueCatPayload(RAW_BYTES, "other-secret", NOW_SEC)
        : headerOrFlag;
    const headers: Record<string, string> =
      header !== undefined ? { [REVENUECAT_SIGNATURE_HEADER]: header } : {};
    const res = await verifyRevenueCatSignature(makeReq(headers), RAW_BYTES, SECRET, NOW);
    expect(res.ok).toBe(false);
  });
});

// spec: 6.3.revenuecat-names
describe("RevenueCat event name mapping table (brief 6.3, row by row)", () => {
  it.each([
    [
      "6.3.revenuecat-names#initial-purchase",
      "INITIAL_PURCHASE",
      { period_type: "TRIAL" },
      "rc_trial_started_event",
    ],
    [
      "6.3.revenuecat-names#initial-purchase-2",
      "INITIAL_PURCHASE",
      { period_type: "NORMAL" },
      "rc_initial_purchase_event",
    ],
    [
      "6.3.revenuecat-names#initial-purchase-2",
      "INITIAL_PURCHASE",
      { period_type: "INTRO" },
      "rc_initial_purchase_event",
    ],
    [
      "6.3.revenuecat-names#initial-purchase-2",
      "INITIAL_PURCHASE",
      {},
      "rc_initial_purchase_event",
    ],
    [
      "6.3.revenuecat-names#renewal",
      "RENEWAL",
      { is_trial_conversion: true },
      "rc_trial_converted_event",
    ],
    [
      "6.3.revenuecat-names#renewal-2",
      "RENEWAL",
      { is_trial_conversion: false },
      "rc_renewal_event",
    ],
    ["6.3.revenuecat-names#renewal-2", "RENEWAL", {}, "rc_renewal_event"],
    [
      "6.3.revenuecat-names#cancellation",
      "CANCELLATION",
      { period_type: "TRIAL" },
      "rc_trial_cancelled_event",
    ],
    [
      "6.3.revenuecat-names#cancellation-2",
      "CANCELLATION",
      { period_type: "NORMAL" },
      "rc_cancellation_event",
    ],
    [
      "6.3.revenuecat-names#cancellation-2",
      "CANCELLATION",
      { period_type: "NORMAL", cancel_reason: "CUSTOMER_SUPPORT", price: -4.99 },
      "rc_cancellation_event",
    ],
    [
      "6.3.revenuecat-names#non-renewing-purchase",
      "NON_RENEWING_PURCHASE",
      {},
      "rc_non_subscription_purchase_event",
    ],
    ["6.3.revenuecat-names#any-other-type-known-or-not", "EXPIRATION", {}, "rc_expiration_event"],
    [
      "6.3.revenuecat-names#any-other-type-known-or-not",
      "BILLING_ISSUE",
      {},
      "rc_billing_issue_event",
    ],
    [
      "6.3.revenuecat-names#any-other-type-known-or-not",
      "PRODUCT_CHANGE",
      {},
      "rc_product_change_event",
    ],
    [
      "6.3.revenuecat-names#any-other-type-known-or-not",
      "UNCANCELLATION",
      {},
      "rc_uncancellation_event",
    ],
    [
      "6.3.revenuecat-names#any-other-type-known-or-not",
      "SUBSCRIPTION_PAUSED",
      {},
      "rc_subscription_paused_event",
    ],
    ["6.3.revenuecat-names#any-other-type-known-or-not", "TRANSFER", {}, "rc_transfer_event"],
    [
      "6.3.revenuecat-names#any-other-type-known-or-not",
      "SUBSCRIPTION_EXTENDED",
      {},
      "rc_subscription_extended_event",
    ],
    [
      "6.3.revenuecat-names#any-other-type-known-or-not",
      "REFUND_REVERSED",
      {},
      "rc_refund_reversed_event",
    ],
    [
      "6.3.revenuecat-names#any-other-type-known-or-not",
      "INVOICE_ISSUANCE",
      {},
      "rc_invoice_issuance_event",
    ],
    [
      "6.3.revenuecat-names#any-other-type-known-or-not",
      "VIRTUAL_CURRENCY_TRANSACTION",
      {},
      "rc_virtual_currency_transaction_event",
    ],
    [
      "6.3.revenuecat-names#any-other-type-known-or-not",
      "EXPERIMENT_ENROLLMENT",
      {},
      "rc_experiment_enrollment_event",
    ],
    [
      "6.3.revenuecat-names#any-other-type-known-or-not",
      "PURCHASE_REDEEMED",
      {},
      "rc_purchase_redeemed_event",
    ],
    [
      "6.3.revenuecat-names#any-other-type-known-or-not",
      "FUTURE_V2_EVENT_2027",
      {},
      "rc_future_v2_event_2027_event",
    ],
  ] as const)("%s %s with %j → %s", (row, type, extra, expected) => {
    expect(mapRevenueCatEventName({ type, ...extra }, type), row).toBe(expected);
  });

  it.each(["lowercase", "HAS-DASH", "HAS SPACE", "BAD.TYPE", "TYPE$1"])(
    "6.3.revenuecat-names#any-other-type-known-or-not rejects invalid type %j",
    (bad) => {
      expect(mapRevenueCatEventName({ type: bad }, bad)).toBeNull();
    },
  );
});

// spec: 6.3.revenuecat
describe("RevenueCat row-level mapping table (brief 6.3)", () => {
  it(`${[
    "6.3.revenuecat#event-id",
    "6.3.revenuecat#event-kind-event-name",
    "6.3.revenuecat#original-at-sent-at",
    "6.3.revenuecat#distinct-id",
    "6.3.revenuecat#distinct-id-kind",
    "6.3.revenuecat#user-id-anonymous-id",
    "6.3.revenuecat#platform-os-app-version-session-id-view-name-page-referrer-host",
    "6.3.revenuecat#country-code",
    "6.3.revenuecat#properties",
    "6.3.revenuecat#traits",
    "6.3.revenuecat#context",
    "6.3.revenuecat#source-protocol-normalization-version",
    "6.3.revenuecat#dropped",
    "6.2.webhooks#environment",
  ].join(
    " ",
  )} maps a full INITIAL_PURCHASE sample event into a schema-valid EventsRow`, async () => {
    const sample = sampleInitialPurchase();
    const res = await normalizeRevenueCat(
      { apiVersion: sample.api_version, event: sample.event },
      baseCtx(),
    );

    expect(res.rejected).toEqual([]);
    expect(res.discarded).toEqual({});
    expect(res.identityEdges).toEqual([]);
    expect(res.events).toHaveLength(1);

    const row = res.events[0];
    expect(row).toBeDefined();
    if (!row) return;
    expect(eventsRowSchema.safeParse(row).success).toBe(true);
    expect(row).toMatchObject({
      project_id: "proj-rc",
      event_id: "12345678-1234-1234-1234-123456789012",
      received_at: "2026-12-04T02:00:00.000000Z",
      occurred_at: "2026-12-04T01:59:50.000000Z",
      original_at: "2026-12-04T01:59:50.000000Z",
      time_basis: "client",
      event_kind: "track",
      event_name: "rc_initial_purchase_event",
      distinct_id: "user_12345",
      distinct_id_kind: "user",
      user_id: "user_12345",
      platform: "server",
      country_code: "US",
      source_protocol: "revenuecat",
      sdk_name: REVENUECAT_SDK_NAME,
      sdk_version: "1.0",
      normalization_version: NORMALIZATION_VERSION,
    });
    // Nullable columns not applicable to RevenueCat server events are omitted (NULL).
    expect(row.sent_at).toBeUndefined();
    expect(row.anonymous_id).toBeUndefined();
    expect(row.os_name).toBeUndefined();
    expect(row.os_version).toBeUndefined();
    expect(row.app_version).toBeUndefined();
    expect(row.session_id).toBeUndefined();
    expect(row.view_name).toBeUndefined();
    expect(row.page_host).toBeUndefined();
    expect(row.page_path).toBeUndefined();
    expect(row.referrer_host).toBeUndefined();

    // properties: event without id, event_timestamp_ms, subscriber_attributes; keeps type, money, deprecated, unknown.
    expect(row.properties).not.toHaveProperty("id");
    expect(row.properties).not.toHaveProperty("event_timestamp_ms");
    expect(row.properties).not.toHaveProperty("subscriber_attributes");
    expect(row.properties).toMatchObject({
      type: "INITIAL_PURCHASE",
      app_user_id: "user_12345",
      original_app_user_id: "$RCAnonymousID:87c6049c58069238dce29853916d624c",
      aliases: ["$RCAnonymousID:8069238d6049ce87cc529853916d624c"],
      country_code: "US",
      entitlement_id: "pro",
      takehome_percentage: 0.7,
      price: 4.99,
      currency: "USD",
      purchased_at_ms: EVENT_TS_MS - 4000,
    });

    // traits: flattened {name: value}, stripped $ip, $apnsTokens, $fcmTokens.
    expect(row.traits).toEqual({
      $email: "firstlast@gmail.com",
      $phoneNumber: "+15551234567",
      plan_tier: "pro",
    });

    // context: library only (PRIVACY_COLLECT_IP default false → no ip).
    expect(row.context).toEqual({
      library: { name: "revenuecat-webhook", version: "1.0" },
    });
    expect(row.properties).toMatchObject({ environment: "PRODUCTION" });

    const sandbox = await normalizeRevenueCat(
      { apiVersion: "1.0", event: sampleInitialPurchase({ environment: "SANDBOX" }).event },
      baseCtx(),
    );
    expect(sandbox.events[0]?.properties).toMatchObject({ environment: "SANDBOX" });
  });

  it("6.2.webhooks#no-outbound-calls does not call fetch while normalizing", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("outbound"));
    try {
      const sample = sampleInitialPurchase();
      const res = await normalizeRevenueCat(
        { apiVersion: sample.api_version, event: sample.event },
        baseCtx(),
      );
      expect(res.events).toHaveLength(1);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("6.3.revenuecat-names#test 6.2.webhooks#discarded-on-purpose 6.3.revenuecat#dropped discards TEST events without storing and counts discarded.revenuecat_test", async () => {
    const res = await normalizeRevenueCat(
      {
        apiVersion: "1.0",
        event: {
          id: "test-event-id",
          type: "TEST",
          event_timestamp_ms: EVENT_TS_MS,
          environment: "SANDBOX",
        },
      },
      baseCtx(),
    );
    expect(res.events).toEqual([]);
    expect(res.rejected).toEqual([]);
    expect(res.identityEdges).toEqual([]);
    expect(res.discarded).toEqual({ [REVENUECAT_TEST_DISCARD_REASON]: 1 });
  });

  it("6.3.revenuecat#distinct-id 6.3.revenuecat#distinct-id-kind 6.3.revenuecat#user-id-anonymous-id prefers $posthogUserId for distinct_id (kind=unknown) while keeping RC ID in user_id / anonymous_id", async () => {
    // 1. $posthogUserId + named app_user_id → distinct_id = ph id (unknown), user_id = app_user_id
    const named = sampleInitialPurchase({
      app_user_id: "rc-account-42",
      subscriber_attributes: {
        $posthogUserId: { value: "ph-user-99", updated_at_ms: EVENT_TS_MS },
      },
    });
    const r1 = await normalizeRevenueCat({ apiVersion: "1.0", event: named.event }, baseCtx());
    expect(r1.events[0]).toMatchObject({
      distinct_id: "ph-user-99",
      distinct_id_kind: "unknown",
      user_id: "rc-account-42",
    });
    expect(r1.events[0]?.anonymous_id).toBeUndefined();

    // 2. $posthogUserId + $RCAnonymousID: → distinct_id = ph id (unknown), anonymous_id = RC anon ID
    const anonRc = "$RCAnonymousID:87c6049c58069238dce29853916d624c";
    const anon = sampleInitialPurchase({
      app_user_id: anonRc,
      subscriber_attributes: {
        $posthogUserId: { value: "ph-anon-88", updated_at_ms: EVENT_TS_MS },
      },
    });
    const r2 = await normalizeRevenueCat({ apiVersion: "1.0", event: anon.event }, baseCtx());
    expect(r2.events[0]).toMatchObject({
      distinct_id: "ph-anon-88",
      distinct_id_kind: "unknown",
      anonymous_id: anonRc,
    });
    expect(r2.events[0]?.user_id).toBeUndefined();

    // 3. Empty $posthogUserId falls back to $RCAnonymousID: (kind=anonymous)
    const emptyPh = sampleInitialPurchase({
      app_user_id: anonRc,
      subscriber_attributes: {
        $posthogUserId: { value: "", updated_at_ms: EVENT_TS_MS },
      },
    });
    const r3 = await normalizeRevenueCat({ apiVersion: "1.0", event: emptyPh.event }, baseCtx());
    expect(r3.events[0]).toMatchObject({
      distinct_id: anonRc,
      distinct_id_kind: "anonymous",
      anonymous_id: anonRc,
    });
    expect(r3.events[0]?.user_id).toBeUndefined();
  });

  // #258: a shared ID (#252) is many visitors, never one person. Row by row: where the shared ID
  // is sent → what is stored. A shared $posthogUserId is ignored as if absent.
  const SHARED_ID_ROWS: ReadonlyArray<{
    readonly name: string;
    readonly appUserId: string | undefined;
    readonly phId: "shared" | undefined;
    readonly expected:
      | { distinct_id: string; distinct_id_kind: string; user_id?: string; anonymous_id?: string }
      | "missing";
  }> = [
    {
      name: "app_user_id is shared",
      appUserId: "shared",
      phId: undefined,
      expected: { distinct_id: "shared", distinct_id_kind: "shared" },
    },
    {
      name: "shared $posthogUserId, named app_user_id",
      appUserId: "rc-account-42",
      phId: "shared",
      expected: {
        distinct_id: "rc-account-42",
        distinct_id_kind: "user",
        user_id: "rc-account-42",
      },
    },
    {
      name: "shared $posthogUserId, $RCAnonymousID: app_user_id",
      appUserId: "$RCAnonymousID:87c6049c58069238dce29853916d624c",
      phId: "shared",
      expected: {
        distinct_id: "$RCAnonymousID:87c6049c58069238dce29853916d624c",
        distinct_id_kind: "anonymous",
        anonymous_id: "$RCAnonymousID:87c6049c58069238dce29853916d624c",
      },
    },
    {
      name: "shared $posthogUserId and shared app_user_id",
      appUserId: "shared",
      phId: "shared",
      expected: { distinct_id: "shared", distinct_id_kind: "shared" },
    },
    {
      name: "shared $posthogUserId, no app_user_id",
      appUserId: undefined,
      phId: "shared",
      expected: "missing",
    },
  ];

  for (const sharedId of SHARED_DISTINCT_IDS) {
    for (const row of SHARED_ID_ROWS) {
      it(`6.3.revenuecat#distinct-id 6.3.revenuecat#distinct-id-kind 6.3.revenuecat#user-id-anonymous-id shared ID ${sharedId}: ${row.name}`, async () => {
        const sub = (v: string | undefined) => (v === "shared" ? sharedId : v);
        const { event } = sampleInitialPurchase({
          app_user_id: sub(row.appUserId),
          subscriber_attributes:
            row.phId === undefined
              ? { plan_tier: { value: "pro", updated_at_ms: EVENT_TS_MS } }
              : { $posthogUserId: { value: sharedId, updated_at_ms: EVENT_TS_MS } },
        });
        const res = await normalizeRevenueCat({ apiVersion: "1.0", event }, baseCtx());
        expect(res.identityEdges).toEqual([]);
        if (row.expected === "missing") {
          expect(res.events).toEqual([]);
          expect(res.rejected).toEqual([
            { index: 0, reason: REVENUECAT_REJECT_REASONS.missingDistinctId },
          ]);
          return;
        }
        const expected = row.expected;
        const stored = res.events[0];
        expect(eventsRowSchema.safeParse(stored).success).toBe(true);
        expect(stored).toMatchObject({
          distinct_id: sub(expected.distinct_id),
          distinct_id_kind: expected.distinct_id_kind,
          event_id: event.id,
          event_name: "rc_initial_purchase_event",
        });
        expect(stored?.user_id).toBe(expected.user_id);
        expect(stored?.anonymous_id).toBe(expected.anonymous_id);
        expect(stored?.properties).toMatchObject({ price: 4.99, currency: "USD" });
      });
    }
  }

  it("6.3.revenuecat#distinct-id-kind 6.3.revenuecat#user-id-anonymous-id a shared app_user_id with a real $posthogUserId: PostHog ID wins, kind unknown, no person column", async () => {
    for (const sharedId of SHARED_DISTINCT_IDS) {
      const { event } = sampleInitialPurchase({
        app_user_id: sharedId,
        subscriber_attributes: {
          $posthogUserId: { value: "real-ph", updated_at_ms: EVENT_TS_MS },
        },
      });
      const res = await normalizeRevenueCat({ apiVersion: "1.0", event }, baseCtx());
      expect(res.identityEdges).toEqual([]);
      expect(res.events[0]).toMatchObject({ distinct_id: "real-ph", distinct_id_kind: "unknown" });
      expect(res.events[0]?.user_id).toBeUndefined();
      expect(res.events[0]?.anonymous_id).toBeUndefined();
    }
  });

  it("6.3.revenuecat#distinct-id-kind a shared ID in transferred_to[0] is stored as shared", async () => {
    for (const sharedId of SHARED_DISTINCT_IDS) {
      const res = await normalizeRevenueCat(
        {
          apiVersion: "1.0",
          event: {
            id: "transfer-shared-1",
            type: "TRANSFER",
            event_timestamp_ms: EVENT_TS_MS,
            transferred_from: ["old-user"],
            transferred_to: [sharedId],
          },
        },
        baseCtx(),
      );
      expect(res.events[0]).toMatchObject({ distinct_id: sharedId, distinct_id_kind: "shared" });
      expect(res.events[0]?.user_id).toBeUndefined();
      expect(res.events[0]?.anonymous_id).toBeUndefined();
    }
  });

  it("6.3.revenuecat#distinct-id 6.3.revenuecat#user-id-anonymous-id uses transferred_to[0] for TRANSFER and redeemed_by[0] for PURCHASE_REDEEMED when app_user_id is absent", async () => {
    const transfer = await normalizeRevenueCat(
      {
        apiVersion: "1.0",
        event: {
          id: "tr-1",
          type: "TRANSFER",
          event_timestamp_ms: EVENT_TS_MS,
          transferred_from: ["$RCAnonymousID:old"],
          transferred_to: ["acct-new", "acct-second"],
          subscriber_attributes: {},
        },
      },
      baseCtx(),
    );
    expect(transfer.events[0]).toMatchObject({
      event_name: "rc_transfer_event",
      distinct_id: "acct-new",
      distinct_id_kind: "user",
      user_id: "acct-new",
    });
    expect(transfer.events[0]?.traits).toBeUndefined();
    expect(transfer.identityEdges).toEqual([]);

    const redeemed = await normalizeRevenueCat(
      {
        apiVersion: "1.0",
        event: {
          id: "pr-1",
          type: "PURCHASE_REDEEMED",
          event_timestamp_ms: EVENT_TS_MS,
          redeemed_by: ["$RCAnonymousID:redeemer"],
        },
      },
      baseCtx(),
    );
    expect(redeemed.events[0]).toMatchObject({
      event_name: "rc_purchase_redeemed_event",
      distinct_id: "$RCAnonymousID:redeemer",
      distinct_id_kind: "anonymous",
      anonymous_id: "$RCAnonymousID:redeemer",
    });
  });

  it("6.3.revenuecat#dropped stores $ip in context.ip only when PRIVACY_COLLECT_IP is true, never in traits", async () => {
    const sample = sampleInitialPurchase();
    const res = await normalizeRevenueCat(
      { apiVersion: "1.0", event: sample.event },
      baseCtx({
        privacy: { collectIp: true, collectUserAgent: true, stripUrlQuery: false },
      }),
    );
    expect(res.events[0]?.context).toEqual({
      library: { name: "revenuecat-webhook", version: "1.0" },
      ip: "203.0.113.42",
    });
    expect(res.events[0]?.traits).not.toHaveProperty("$ip");
  });

  it("6.3.revenuecat#country-code normalizes country_code to two uppercase letters or NULL", async () => {
    const lower = await normalizeRevenueCat(
      { apiVersion: "1.0", event: sampleInitialPurchase({ country_code: "kr" }).event },
      baseCtx(),
    );
    expect(lower.events[0]?.country_code).toBe("KR");

    for (const bad of ["USA", "X", "12", "", null, 42]) {
      const res = await normalizeRevenueCat(
        { apiVersion: "1.0", event: sampleInitialPurchase({ country_code: bad }).event },
        baseCtx(),
      );
      expect(res.events[0]?.country_code, `country_code=${JSON.stringify(bad)}`).toBeUndefined();
    }
  });

  it("6.3.revenuecat#original-at-sent-at applies the time invariant to event_timestamp_ms (including >30d manual resends)", async () => {
    // Manual resend of an event 45 days old → reset_past, original_at preserved
    const oldMs = RECEIVED_AT.getTime() - 45 * 86_400_000;
    const oldRes = await normalizeRevenueCat(
      { apiVersion: "1.0", event: sampleInitialPurchase({ event_timestamp_ms: oldMs }).event },
      baseCtx(),
    );
    expect(oldRes.events[0]).toMatchObject({
      time_basis: "reset_past",
      occurred_at: "2026-12-04T02:00:00.000000Z",
      original_at: new Date(oldMs).toISOString().replace("Z", "000Z"),
    });

    // Absent event_timestamp_ms → received
    const absentRes = await normalizeRevenueCat(
      { apiVersion: "1.0", event: sampleInitialPurchase({ event_timestamp_ms: undefined }).event },
      baseCtx(),
    );
    expect(absentRes.events[0]?.time_basis).toBe("received");
    expect(absentRes.events[0]?.original_at).toBeUndefined();

    // Non-numeric event_timestamp_ms → invalid
    const invalidRes = await normalizeRevenueCat(
      { apiVersion: "1.0", event: sampleInitialPurchase({ event_timestamp_ms: "not-ms" }).event },
      baseCtx(),
    );
    expect(invalidRes.events[0]?.time_basis).toBe("invalid");
    expect(invalidRes.events[0]?.original_at).toBeUndefined();
  });

  it("6.2.webhooks#forward-compatibility 6.3.revenuecat#event-id 6.3.revenuecat-names#any-other-type-known-or-not keeps unknown forward-compatible fields in properties and hashes event.id > 128 chars with c1:", async () => {
    const longId = "a".repeat(150);
    const sample = sampleInitialPurchase({
      id: longId,
      type: "NEW_REVENUECAT_TYPE",
      brand_new_field: { nested: 42 },
    });
    const res = await normalizeRevenueCat({ apiVersion: "1.0", event: sample.event }, baseCtx());
    expect(res.events[0]?.event_name).toBe("rc_new_revenuecat_type_event");
    expect(res.events[0]?.event_id).toMatch(/^c1:[0-9a-f]{64}$/);
    expect(res.events[0]?.properties).toMatchObject({ brand_new_field: { nested: 42 } });
  });

  it("6.3.revenuecat#event-id quarantines missing/invalid id, type, and actor", async () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ["missing id", { id: undefined }, REVENUECAT_REJECT_REASONS.missingEventId],
      ["numeric id", { id: 12345 }, REVENUECAT_REJECT_REASONS.invalidEventId],
      ["blank id", { id: "   " }, REVENUECAT_REJECT_REASONS.invalidEventId],
      ["missing type", { type: undefined }, REVENUECAT_REJECT_REASONS.missingEventType],
      ["invalid type chars", { type: "bad-type" }, REVENUECAT_REJECT_REASONS.invalidEventType],
      [
        "missing actor",
        { app_user_id: undefined, subscriber_attributes: {} },
        REVENUECAT_REJECT_REASONS.missingDistinctId,
      ],
      [
        "TRANSFER with empty transferred_to",
        { type: "TRANSFER", app_user_id: undefined, transferred_to: [], subscriber_attributes: {} },
        REVENUECAT_REJECT_REASONS.missingDistinctId,
      ],
    ];
    for (const [label, overrides, expectedReason] of cases) {
      const sample = sampleInitialPurchase(overrides);
      const res = await normalizeRevenueCat({ apiVersion: "1.0", event: sample.event }, baseCtx());
      expect(res.events, label).toEqual([]);
      expect(res.rejected, label).toEqual([{ index: 0, reason: expectedReason }]);
    }
  });

  it("falls back to app_user_id when optional $posthogUserId is unusable, and quarantines if no fallback exists", async () => {
    for (const badPh of ["   ", "x".repeat(201), { nested: true }]) {
      const withFallback = sampleInitialPurchase({
        app_user_id: "rc-fallback-user",
        subscriber_attributes: {
          $posthogUserId: { value: badPh, updated_at_ms: EVENT_TS_MS },
        },
      });
      const r1 = await normalizeRevenueCat(
        { apiVersion: "1.0", event: withFallback.event },
        baseCtx(),
      );
      expect(r1.rejected).toEqual([]);
      expect(r1.events[0]).toMatchObject({
        distinct_id: "rc-fallback-user",
        distinct_id_kind: "user",
        user_id: "rc-fallback-user",
      });

      const noFallback = sampleInitialPurchase({
        app_user_id: undefined,
        subscriber_attributes: {
          $posthogUserId: { value: badPh, updated_at_ms: EVENT_TS_MS },
        },
      });
      const r2 = await normalizeRevenueCat(
        { apiVersion: "1.0", event: noFallback.event },
        baseCtx(),
      );
      expect(r2.events).toEqual([]);
      expect(r2.rejected).toEqual([
        { index: 0, reason: REVENUECAT_REJECT_REASONS.missingDistinctId },
      ]);
    }
  });

  it("quarantines invalid app_user_id and oversized/overdeep properties or traits", async () => {
    const wsUser = await normalizeRevenueCat(
      { apiVersion: "1.0", event: sampleInitialPurchase({ app_user_id: "   " }).event },
      baseCtx(),
    );
    expect(wsUser.rejected).toEqual([{ index: 0, reason: "revenuecat.invalid_app_user_id.blank" }]);

    const longUser = await normalizeRevenueCat(
      { apiVersion: "1.0", event: sampleInitialPurchase({ app_user_id: "u".repeat(201) }).event },
      baseCtx(),
    );
    expect(longUser.rejected).toEqual([
      { index: 0, reason: "revenuecat.invalid_app_user_id.too_long" },
    ]);

    const objUser = await normalizeRevenueCat(
      { apiVersion: "1.0", event: sampleInitialPurchase({ app_user_id: { a: 1 } }).event },
      baseCtx(),
    );
    expect(objUser.rejected).toEqual([
      { index: 0, reason: "revenuecat.invalid_app_user_id.not_scalar" },
    ]);

    const hugeProps = await normalizeRevenueCat(
      {
        apiVersion: "1.0",
        event: sampleInitialPurchase({ huge: "x".repeat(300_000) }).event,
      },
      baseCtx(),
    );
    expect(hugeProps.rejected).toEqual([{ index: 0, reason: "revenuecat.properties_too_large" }]);

    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 35; i++) deep = { nested: deep };
    const deepProps = await normalizeRevenueCat(
      { apiVersion: "1.0", event: sampleInitialPurchase({ deep }).event },
      baseCtx(),
    );
    expect(deepProps.rejected).toEqual([{ index: 0, reason: "revenuecat.properties_too_deep" }]);

    const hugeTraits = await normalizeRevenueCat(
      {
        apiVersion: "1.0",
        event: sampleInitialPurchase({
          subscriber_attributes: {
            big: { value: "y".repeat(300_000), updated_at_ms: EVENT_TS_MS },
          },
        }).event,
      },
      baseCtx(),
    );
    expect(hugeTraits.rejected).toEqual([{ index: 0, reason: "revenuecat.traits_too_large" }]);
  });

  it("handles non-object subscriber_attributes, null attribute values, numeric app_user_id, and numeric api_version", async () => {
    const parsed = parseRevenueCatBody(
      makeReq(),
      new TextEncoder().encode(
        JSON.stringify({
          api_version: 2,
          event: sampleInitialPurchase({
            app_user_id: 987654,
            subscriber_attributes: ["not", "an", "object"],
          }).event,
        }),
      ),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.payload.apiVersion).toBe("2");

    const r1 = await normalizeRevenueCat(parsed.payload, baseCtx());
    expect(r1.rejected).toEqual([]);
    expect(r1.events[0]).toMatchObject({
      distinct_id: "987654",
      distinct_id_kind: "user",
      user_id: "987654",
      sdk_version: "2",
    });
    expect(r1.events[0]?.traits).toBeUndefined();

    const r2 = await normalizeRevenueCat(
      {
        apiVersion: "1.0",
        event: sampleInitialPurchase({
          subscriber_attributes: {
            $email: { value: null, updated_at_ms: EVENT_TS_MS },
            tier: { value: "gold", updated_at_ms: EVENT_TS_MS },
          },
        }).event,
      },
      baseCtx(),
    );
    expect(r2.events[0]?.traits).toEqual({ $email: null, tier: "gold" });
  });
});

describe("POST /webhooks/revenuecat end-to-end through hapsu-ingest Worker", () => {
  const RC_TOKEN = "rc_live_webhook_tok_999";
  const RC_SECRET = "rc_hmac_signing_secret_999";

  it("6.2.webhooks#route 6.2.webhooks#sender-class 6.2.webhooks#responses verifies token + HMAC signature, stores the row, ignores request.cf Geo, and returns 200", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const original = env.INGEST_WEBHOOK_REVENUECAT;
    env.INGEST_WEBHOOK_REVENUECAT = JSON.stringify([
      { project: "mobile-prod", token: RC_TOKEN, signing_secret: RC_SECRET },
    ]);
    try {
      const rawBody = JSON.stringify(
        sampleInitialPurchase({
          event_timestamp_ms: Date.now() - 2000,
          country_code: "JP",
        }),
      );
      const sigHeader = await signRevenueCatPayload(
        rawBody,
        RC_SECRET,
        Math.floor(Date.now() / 1000),
      );

      // Even though request.cf says Seoul (KR), RevenueCat row must use storefront country JP and no hapsu.geo.
      const res = await post("/webhooks/revenuecat", rawBody, {
        headers: {
          authorization: `Bearer ${RC_TOKEN}`,
          [REVENUECAT_SIGNATURE_HEADER]: sigHeader,
        },
        cf: SEOUL_CF,
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(streams.eventRows).toHaveLength(1);
      expect(streams.edgeRows).toHaveLength(0);
      const stored = streams.eventRows[0] as Record<string, unknown>;
      expect(stored).toMatchObject({
        project_id: "mobile-prod",
        source_protocol: "revenuecat",
        event_name: "rc_initial_purchase_event",
        country_code: "JP",
        platform: "server",
      });
      expect(stored.context).toEqual({
        library: { name: "revenuecat-webhook", version: "1.0" },
      });
      expect(logs.text()).not.toContain(RC_TOKEN);
      expect(logs.text()).not.toContain(RC_SECRET);
    } finally {
      env.INGEST_WEBHOOK_REVENUECAT = original;
    }
  });

  it("6.2.webhooks#authentication 6.2.webhooks#contract-tests-proposed stores the recorded live delivery by token, and refuses it with 401 once a signing_secret is set", async () => {
    const streams = fakeStreams();
    captureLogs();
    const original = env.INGEST_WEBHOOK_REVENUECAT;
    const deliver = () =>
      post("/webhooks/revenuecat", recordedPurchase.request.body_text, {
        headers: { ...recordedPurchase.request.headers },
        cf: SEOUL_CF,
      });
    const token = recordedPurchase.request.headers.authorization.replace("Bearer ", "");
    try {
      env.INGEST_WEBHOOK_REVENUECAT = JSON.stringify([
        { project: "mobile-prod", token, signing_secret: RC_SECRET },
      ]);
      expect((await deliver()).status).toBe(401);
      expect(streams.eventRows).toHaveLength(0);

      env.INGEST_WEBHOOK_REVENUECAT = JSON.stringify([{ project: "mobile-prod", token }]);
      expect((await deliver()).status).toBe(200);
      expect(streams.eventRows).toHaveLength(1);
      expect(streams.eventRows[0]).toMatchObject({
        event_id: "E128872B-5498-4F49-9C38-EB2C0A09B850",
        event_name: "rc_initial_purchase_event",
        distinct_id: "hapsu_l2_3a221b4a",
        source_protocol: "revenuecat",
        platform: "server",
      });
    } finally {
      env.INGEST_WEBHOOK_REVENUECAT = original;
    }
  });

  it("6.2.webhooks#discarded-on-purpose 6.2.webhooks#responses answers 200 for TEST event without writing to Pipelines and logs discarded.revenuecat_test", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();
    const original = env.INGEST_WEBHOOK_REVENUECAT;
    env.INGEST_WEBHOOK_REVENUECAT = JSON.stringify([{ project: "mobile-prod", token: RC_TOKEN }]);
    try {
      const res = await post(
        "/webhooks/revenuecat",
        JSON.stringify({
          api_version: "1.0",
          event: { id: "test-1", type: "TEST", event_timestamp_ms: Date.now() },
        }),
        { headers: { authorization: `Bearer ${RC_TOKEN}` } },
      );
      expect(res.status).toBe(200);
      expect(streams.eventRows).toHaveLength(0);
      expect(logs.requestLines()[0]?.discarded).toEqual({ revenuecat_test: 1 });
    } finally {
      env.INGEST_WEBHOOK_REVENUECAT = original;
    }
  });

  it("6.2.webhooks#route a trailing slash is the same route: token and signature still required", async () => {
    const streams = fakeStreams();
    captureLogs();
    const original = env.INGEST_WEBHOOK_REVENUECAT;
    env.INGEST_WEBHOOK_REVENUECAT = JSON.stringify([
      { project: "mobile-prod", token: RC_TOKEN, signing_secret: RC_SECRET },
    ]);
    try {
      const body = JSON.stringify(sampleInitialPurchase({ event_timestamp_ms: Date.now() - 2000 }));
      const signature = await signRevenueCatPayload(body, RC_SECRET, Math.floor(Date.now() / 1000));
      const deliver = (headers: Record<string, string>) =>
        post("/webhooks/revenuecat/", body, { headers });
      const authorization = `Bearer ${RC_TOKEN}`;

      expect((await deliver({})).status).toBe(401);
      expect((await deliver({ authorization })).status).toBe(401);
      expect(streams.eventRows).toHaveLength(0);

      const signed = { authorization, [REVENUECAT_SIGNATURE_HEADER]: signature };
      expect((await deliver(signed)).status).toBe(200);
      expect(streams.eventRows).toHaveLength(1);
    } finally {
      env.INGEST_WEBHOOK_REVENUECAT = original;
    }
  });

  it("6.2.webhooks#responses returns 200 and quarantines invalid event payloads, 400 for non-envelope JSON, 401 for bad signature, 415 for gzip", async () => {
    const streams = fakeStreams();
    captureLogs();
    const original = env.INGEST_WEBHOOK_REVENUECAT;
    env.INGEST_WEBHOOK_REVENUECAT = JSON.stringify([
      { project: "mobile-prod", token: RC_TOKEN, signing_secret: RC_SECRET },
    ]);
    try {
      const nowSec = Math.floor(Date.now() / 1000);

      // Missing id → quarantined, 200
      const badEvent = JSON.stringify({
        api_version: "1.0",
        event: { type: "INITIAL_PURCHASE", app_user_id: "u1" },
      });
      const r1 = await post("/webhooks/revenuecat", badEvent, {
        headers: {
          authorization: `Bearer ${RC_TOKEN}`,
          [REVENUECAT_SIGNATURE_HEADER]: await signRevenueCatPayload(badEvent, RC_SECRET, nowSec),
        },
      });
      expect(r1.status).toBe(200);
      expect(streams.eventRows).toHaveLength(0);

      // Not the documented envelope → 400
      const notEnvelope = JSON.stringify({ hello: "world" });
      const r2 = await post("/webhooks/revenuecat", notEnvelope, {
        headers: {
          authorization: `Bearer ${RC_TOKEN}`,
          [REVENUECAT_SIGNATURE_HEADER]: await signRevenueCatPayload(
            notEnvelope,
            RC_SECRET,
            nowSec,
          ),
        },
      });
      expect(r2.status).toBe(400);

      // Bad HMAC signature → 401
      const r3 = await post("/webhooks/revenuecat", notEnvelope, {
        headers: {
          authorization: `Bearer ${RC_TOKEN}`,
          [REVENUECAT_SIGNATURE_HEADER]: `t=${nowSec},v1=${"0".repeat(64)}`,
        },
      });
      expect(r3.status).toBe(401);

      // Gzip encoding → 415
      const r4 = await post("/webhooks/revenuecat", await gzip(badEvent), {
        headers: {
          authorization: `Bearer ${RC_TOKEN}`,
          "content-encoding": "gzip",
        },
      });
      expect(r4.status).toBe(415);
    } finally {
      env.INGEST_WEBHOOK_REVENUECAT = original;
    }
  });
});
