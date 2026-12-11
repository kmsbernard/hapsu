// RevenueCat profile for the unattended live webhook recorder (H12, #129).
// Approvals, project authorization and credentials come from the #74 L2 helpers
// (`harness/recorders/rn/agent/revenuecat/lib.ts`), so the recorder and the trigger scripts read the
// same state directory the same way. Nothing here calls the network.
import { timingSafeEqual } from "node:crypto";
import {
  bearerMatchesRecorder,
  CREDENTIAL_NAMES,
  evaluateApproval,
  INGEST_WEBHOOK_PATH,
  loadState,
} from "../../../harness/recorders/rn/agent/revenuecat/lib.ts";
import type { LiveWebhookProfile, SignatureCheck } from "../../cli/record-webhook-live.ts";
import type { Call, DecodedRequest } from "../../core/index.ts";
import { signRevenueCatPayload } from "./render.ts";

const SIGNATURE_HEADER = "x-revenuecat-webhook-signature";
const SIGNATURE_RE = /^t=(\d{1,12}),(v1=[0-9a-fA-F]{64}(?:,v1=[0-9a-fA-F]{64})*)$/;
/** RFC 5737 documentation ranges; anything else in `$ip` is treated as a real address. */
const DOC_IP_RE = /^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}$/;
const SYNTHETIC_EMAIL_RE = /@(example\.(com|net|org)|[a-z0-9-]+\.(test|example|invalid))$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function eventOf(decoded: DecodedRequest): Record<string, unknown> | undefined {
  if (!isRecord(decoded.json)) return undefined;
  const event = decoded.json.event;
  return isRecord(event) ? event : undefined;
}

/** Verifies `t=<unix>,v1=<hex>` over `"<t>." + raw body` with the throwaway signing secret. */
export async function verifyRevenueCatSignature(
  rawBody: Uint8Array,
  header: string | undefined,
  secret: string,
): Promise<SignatureCheck> {
  if (header === undefined || header.trim() === "") return { status: "missing" };
  const match = SIGNATURE_RE.exec(header.trim());
  if (!match?.[1] || !match[2]) return { status: "malformed" };
  const timestampSeconds = Number(match[1]);
  const expected = await signRevenueCatPayload(rawBody, secret, timestampSeconds);
  const expectedHex = Buffer.from(expected.slice(expected.indexOf("v1=") + 3).toLowerCase());
  const candidates = match[2].split(",").map((part) => part.slice(3).toLowerCase());
  const ok = candidates.some((hex) => {
    const got = Buffer.from(hex);
    return got.length === expectedHex.length && timingSafeEqual(got, expectedHex);
  });
  return ok ? { status: "valid", timestampSeconds } : { status: "mismatch", timestampSeconds };
}

/** Fixture scenario names, aligned with the constructed fixtures they replace. */
export function revenueCatScenario(event: Readonly<Record<string, unknown>>): string {
  const type = typeof event.type === "string" ? event.type.toUpperCase() : "";
  const trial = event.period_type === "TRIAL";
  if (type === "TEST") return "test-event";
  if (type === "INITIAL_PURCHASE" && trial) return "trial";
  if (type === "RENEWAL" && event.is_trial_conversion === true) return "trial-converted";
  if (type === "CANCELLATION" && trial) return "trial-cancelled";
  if (type === "CANCELLATION" && event.cancel_reason === "CUSTOMER_SUPPORT") {
    return "cancellation-refund";
  }
  return type.toLowerCase().replace(/_/g, "-") || "unknown-type";
}

export const revenuecatLiveProfile: LiveWebhookProfile = {
  protocol: "revenuecat",
  senderId: "webhook",
  ingestPath: INGEST_WEBHOOK_PATH,
  signatureHeader: SIGNATURE_HEADER,
  approvalAction: "tunnel",
  secretPatterns: [
    { name: "revenuecat_secret_or_developer_key", pattern: /\b(?:sk|dk)_[A-Za-z0-9_]{8,}/ },
  ],

  loadLive(stateDir) {
    const state = loadState(stateDir);
    if ("error" in state) return { ok: false, verdict: "BLOCKED_ENV", reason: state.error };
    const approval = evaluateApproval(state.approvalsRaw, "tunnel");
    if (!approval.ok) {
      return {
        ok: false,
        verdict: "BLOCKED_APPROVAL",
        reason: state.approvalsDetail ?? approval.detail,
      };
    }
    if (!state.credentials.exists) {
      return { ok: false, verdict: "BLOCKED_CREDENTIALS", reason: "credentials.env is missing" };
    }
    if (!state.credentials.privateOk) {
      return {
        ok: false,
        verdict: "BLOCKED_CREDENTIALS",
        reason: state.credentials.error ?? "credentials.env is not private",
      };
    }
    if (!state.projectAuth.ok) {
      return { ok: false, verdict: state.projectAuth.status, reason: state.projectAuth.detail };
    }
    const values = state.credentials.values;
    const authorization = values[CREDENTIAL_NAMES.webhookAuthorization];
    if (authorization !== undefined && !bearerMatchesRecorder(authorization)) {
      return {
        ok: false,
        verdict: "BLOCKED_ENV",
        reason: `${CREDENTIAL_NAMES.webhookAuthorization} is not the committed recorder fake bearer`,
      };
    }
    const sensitiveValues = Object.entries(values)
      .filter(
        ([name, value]) => name !== CREDENTIAL_NAMES.webhookAuthorization && value.length >= 6,
      )
      .map(([name, value]) => ({ name, value }));
    const signingSecret = values[CREDENTIAL_NAMES.signingSecret];
    return { ok: true, ...(signingSecret ? { signingSecret } : {}), sensitiveValues };
  },

  verifySignature: verifyRevenueCatSignature,

  describe(decoded) {
    if (decoded.parseError) return { error: "body is not JSON" };
    const event = eventOf(decoded);
    if (!event) return { error: "body has no event object" };
    if (typeof event.type !== "string" || event.type.trim() === "") {
      return { error: "event.type is missing" };
    }
    if (typeof event.id !== "string" || event.id.trim() === "") {
      return { error: "event.id is missing" };
    }
    return { eventType: event.type.trim(), eventId: event.id.trim() };
  },

  scenarioFor(decoded) {
    return revenueCatScenario(eventOf(decoded) ?? {});
  },

  callFor(decoded, summary) {
    const event = eventOf(decoded) ?? {};
    const properties: Record<string, unknown> = {};
    if (typeof event.environment === "string") properties.environment = event.environment;
    const call: Call = {
      kind: "track",
      name: summary.eventType,
      ...(summary.eventType.toUpperCase() === "TEST" ? { discarded: true } : {}),
      ...(typeof event.app_user_id === "string" ? { user: event.app_user_id } : {}),
      ...(Object.keys(properties).length > 0 ? { properties } : {}),
    };
    return call;
  },

  privacyFindings(decoded) {
    const event = eventOf(decoded);
    if (!event) return [];
    const findings: string[] = [];
    for (const key of ["app_user_id", "original_app_user_id"] as const) {
      const v = event[key];
      if (typeof v === "string" && v.includes("@") && !SYNTHETIC_EMAIL_RE.test(v)) {
        findings.push(`event.${key}`);
      }
    }
    const attrs = event.subscriber_attributes;
    if (isRecord(attrs)) {
      for (const [name, raw] of Object.entries(attrs)) {
        const value = isRecord(raw) ? raw.value : raw;
        if (typeof value !== "string" || value === "") continue;
        const at = `event.subscriber_attributes.${name}`;
        if (name === "$email" && !SYNTHETIC_EMAIL_RE.test(value)) findings.push(at);
        else if (name === "$ip" && !DOC_IP_RE.test(value)) findings.push(at);
        else if (name === "$phoneNumber" || name === "$displayName") findings.push(at);
        else if (
          (name === "$apnsTokens" || name === "$fcmTokens") &&
          !value.startsWith("synthetic")
        ) {
          findings.push(at);
        }
      }
    }
    return findings;
  },
};
