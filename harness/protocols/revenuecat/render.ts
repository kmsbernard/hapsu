import { type Call, type RawRequest, type RenderContext, utf8ToBytes } from "../../core/index.ts";
import credentials from "../../credentials.json" with { type: "json" };

const DEFAULT_WEBHOOK_ENTRY = credentials.webhooks.revenuecat[0];

/** Computes RevenueCat's `t=<unix>,v1=<hmac-sha256-hex>` header over exact raw body bytes. */
export async function signRevenueCatPayload(
  rawBody: Uint8Array,
  signingSecret: string,
  timestampSeconds: number,
): Promise<string> {
  const encoder = new TextEncoder();
  const ts = String(Math.floor(timestampSeconds));
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(signingSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const prefix = encoder.encode(`${ts}.`);
  const message = new Uint8Array(prefix.byteLength + rawBody.byteLength);
  message.set(prefix, 0);
  message.set(rawBody, prefix.byteLength);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
  const hex = Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
  return `t=${ts},v1=${hex}`;
}

/**
 * Renders one neutral `Call` into a signed RevenueCat webhook delivery (`POST /webhooks/revenuecat`)
 * from RevenueCat's published v1.0 event envelope (§6.1, §6.4).
 */
export async function renderRevenueCatWebhook(
  calls: readonly Call[],
  ctx: RenderContext,
): Promise<RawRequest> {
  if (calls.length !== 1) {
    throw new Error(
      `RevenueCat webhook delivers exactly 1 event per request (received ${calls.length} calls)`,
    );
  }
  const call = calls[0] as Call;
  const eventId = ctx.eventIds[0] ?? "rc-render-0001";
  const nowMs = ctx.now.getTime();
  const eventTsMs = call.timestamp ? Date.parse(call.timestamp) : nowMs - 10_000;
  const rcType =
    call.name
      ?.trim()
      .replace(/[^A-Za-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .toUpperCase() || "INITIAL_PURCHASE";
  const extraProps = (call.properties ?? {}) as Record<string, unknown>;

  const eventTs = Number.isNaN(eventTsMs) ? nowMs - 10_000 : eventTsMs;
  let baseEvent: Record<string, unknown>;
  if (rcType === "TRANSFER") {
    baseEvent = {
      id: eventId,
      app_id: "app_hapsu_synthetic",
      type: rcType,
      event_timestamp_ms: eventTs,
      store: "APP_STORE",
      environment: "PRODUCTION",
      transferred_from: ["$RCAnonymousID:00005a1c60914f81be77f0a83a271ab6"],
      transferred_to: [call.user ?? "rc_user_001"],
      ...extraProps,
    };
  } else if (rcType === "PURCHASE_REDEEMED") {
    baseEvent = {
      id: eventId,
      app_id: "app_hapsu_synthetic",
      type: rcType,
      event_timestamp_ms: eventTs,
      store: "RC_BILLING",
      environment: "PRODUCTION",
      redeemed_from: ["$RCAnonymousID:abc123def4564789ab12345fedcba321"],
      redeemed_by: [call.user ?? "rc_user_001"],
      redemption_outcome: "alias",
      redemption_platform: "ios",
      product_id: "com.hapsu.pro.monthly",
      entitlement_ids: ["pro"],
      ...extraProps,
    };
  } else if (rcType === "INVOICE_ISSUANCE") {
    baseEvent = {
      id: eventId,
      app_id: "app_hapsu_synthetic",
      type: rcType,
      event_timestamp_ms: eventTs,
      product_id: "com.hapsu.pro.monthly",
      period_type: null,
      purchased_at_ms: eventTs - 1_000,
      expiration_at_ms: null,
      environment: "PRODUCTION",
      entitlement_id: null,
      entitlement_ids: null,
      presented_offering_id: null,
      transaction_id: null,
      original_transaction_id: null,
      is_family_share: false,
      country_code: "US",
      app_user_id: call.user ?? "rc_user_001",
      original_app_user_id: call.user ?? "rc_user_001",
      aliases: ["$RCAnonymousID:87c6049c58069238dce29853916d624c"],
      currency: "USD",
      price_in_purchased_currency: 9,
      store: "RC_BILLING",
      takehome_percentage: null,
      tax_percentage: null,
      commission_percentage: null,
      offer_code: null,
      metadata: null,
      renewal_number: null,
      subscriber_attributes: {
        $email: { value: "synthetic@example.test", updated_at_ms: nowMs - 60_000 },
        $ip: { value: "203.0.113.42", updated_at_ms: nowMs - 60_000 },
        $apnsTokens: { value: "synthetic-apns-token", updated_at_ms: nowMs - 60_000 },
        $fcmTokens: { value: "synthetic-fcm-token", updated_at_ms: nowMs - 60_000 },
        ...(call.traits
          ? Object.fromEntries(
              Object.entries(call.traits).map(([k, v]) => [
                k,
                { value: String(v), updated_at_ms: nowMs - 60_000 },
              ]),
            )
          : {}),
      },
      ...extraProps,
    };
  } else {
    baseEvent = {
      id: eventId,
      app_id: "app_hapsu_synthetic",
      type: rcType,
      event_timestamp_ms: eventTs,
      product_id: "com.hapsu.pro.monthly",
      period_type: "NORMAL",
      purchased_at_ms: eventTs - 4_000,
      expiration_at_ms: eventTs + 2_592_000_000,
      environment: "PRODUCTION",
      entitlement_id: "pro",
      entitlement_ids: ["pro"],
      presented_offering_id: "default_offering",
      transaction_id: `tx_${eventId}`,
      original_transaction_id: `tx_${eventId}`,
      is_family_share: false,
      country_code: "US",
      app_user_id: call.user ?? "rc_user_001",
      original_app_user_id: "$RCAnonymousID:87c6049c58069238dce29853916d624c",
      aliases: ["$RCAnonymousID:87c6049c58069238dce29853916d624c"],
      currency: "USD",
      price: 9.99,
      price_in_purchased_currency: 9.99,
      store: "APP_STORE",
      takehome_percentage: 0.7,
      tax_percentage: 0.0,
      commission_percentage: 0.3,
      offer_code: null,
      subscriber_attributes: {
        $email: { value: "synthetic@example.test", updated_at_ms: nowMs - 60_000 },
        $ip: { value: "203.0.113.42", updated_at_ms: nowMs - 60_000 },
        $apnsTokens: { value: "synthetic-apns-token", updated_at_ms: nowMs - 60_000 },
        $fcmTokens: { value: "synthetic-fcm-token", updated_at_ms: nowMs - 60_000 },
        ...(call.traits
          ? Object.fromEntries(
              Object.entries(call.traits).map(([k, v]) => [
                k,
                { value: String(v), updated_at_ms: nowMs - 60_000 },
              ]),
            )
          : {}),
      },
      ...extraProps,
    };
  }

  if (call.marker !== undefined) {
    baseEvent.hapsu_step = call.marker;
  }

  const envelope = {
    api_version: "1.0",
    event: baseEvent,
  };
  const body = utf8ToBytes(JSON.stringify(envelope));
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${ctx.key}`,
    "user-agent": "RevenueCat-Webhook/1.0",
  };

  const signingSecret =
    ctx.signingSecret ??
    (ctx.key === DEFAULT_WEBHOOK_ENTRY?.token ? DEFAULT_WEBHOOK_ENTRY.signing_secret : undefined);
  if (signingSecret) {
    headers["x-revenuecat-webhook-signature"] = await signRevenueCatPayload(
      body,
      signingSecret,
      Math.floor(nowMs / 1000),
    );
  }

  return {
    method: "POST",
    path: "/webhooks/revenuecat",
    query: "",
    headers,
    body,
  };
}
