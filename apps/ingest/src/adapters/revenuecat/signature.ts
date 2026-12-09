import type { RequestInfo, SignatureCheckResult } from "../types.ts";

/** RevenueCat HMAC signature header: `t=<unix seconds>,v1=<hex>` (brief 6.2). */
export const REVENUECAT_SIGNATURE_HEADER = "x-revenuecat-webhook-signature";

/** Maximum clock skew allowed between `t` and the Worker's clock (seconds). */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

const encoder = new TextEncoder();

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function computeHmacSha256(
  secret: string,
  timestamp: string,
  rawBody: Uint8Array,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const prefix = encoder.encode(`${timestamp}.`);
  const message = new Uint8Array(prefix.byteLength + rawBody.byteLength);
  message.set(prefix, 0);
  message.set(rawBody, prefix.byteLength);
  const sig = await crypto.subtle.sign("HMAC", key, message);
  return new Uint8Array(sig);
}

interface ParsedSignatureHeader {
  readonly timestamp: string;
  readonly timestampSeconds: number;
  readonly signatures: readonly Uint8Array[];
}

function parseSignatureHeader(header: string): ParsedSignatureHeader | null {
  let timestamp: string | null = null;
  const signatures: Uint8Array[] = [];
  for (const part of header.split(",")) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return null;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (key === "t") {
      if (timestamp !== null || !/^\d+$/.test(value)) return null;
      timestamp = value;
    } else if (key === "v1") {
      const decoded = hexToBytes(value);
      if (decoded === null) return null;
      signatures.push(decoded);
    }
  }
  if (timestamp === null || signatures.length === 0) return null;
  const timestampSeconds = Number(timestamp);
  if (!Number.isSafeInteger(timestampSeconds)) return null;
  return { timestamp, timestampSeconds, signatures };
}

/**
 * Verifies RevenueCat's `X-RevenueCat-Webhook-Signature: t=<unix seconds>,v1=<hex>` over the
 * exact raw body bytes (`"<t>.<raw body>"`), using constant-time digest comparison and a
 * ±300 s timestamp tolerance against the Worker's clock (brief 6.2).
 */
export async function verifyRevenueCatSignature(
  request: RequestInfo,
  rawBody: Uint8Array,
  signingSecret: string,
  now: Date,
): Promise<SignatureCheckResult> {
  const header = request.headers.get(REVENUECAT_SIGNATURE_HEADER);
  if (header === null || header.trim() === "") {
    return { ok: false, detail: "missing signature header" };
  }
  const parsed = parseSignatureHeader(header);
  if (parsed === null) {
    return { ok: false, detail: "malformed signature header" };
  }
  const nowSeconds = Math.floor(now.getTime() / 1000);
  if (Math.abs(nowSeconds - parsed.timestampSeconds) > SIGNATURE_TOLERANCE_SECONDS) {
    return { ok: false, detail: "signature timestamp outside 300 s tolerance" };
  }
  const expected = await computeHmacSha256(signingSecret, parsed.timestamp, rawBody);
  let matched = false;
  // Constant-time compare against every v1 signature without early exit.
  for (const candidate of parsed.signatures) {
    if (crypto.subtle.timingSafeEqual(expected, candidate)) matched = true;
  }
  return matched ? { ok: true } : { ok: false, detail: "signature mismatch" };
}
