/**
 * Pure Web-Standard logic for the Segment H13 webhook receiver Worker.
 * Runs identically in Cloudflare Workers and Node 24 unit tests.
 */

export const MAX_RECEIVER_BODY_BYTES = 256 * 1024; // 256 KiB
export const RECEIVER_EVENT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const RECEIVER_MAX_STORED_ROWS = 5_000;

const RUN_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const PROBE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const HEX_SHA1_RE = /^[0-9a-f]{40}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Constant-time byte comparison for fixed/variable length strings.
 * Avoids short-circuiting on content mismatch while still rejecting length mismatches.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const maxLen = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Streams a Request body while enforcing a hard byte limit BEFORE buffering.
 * Rejects early on `Content-Length > maxBytes` and cancels the reader immediately if streamed
 * bytes exceed `maxBytes`.
 */
export async function readBodyBounded(
  request: Request,
  maxBytes: number = MAX_RECEIVER_BODY_BYTES,
): Promise<
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly reason: "too_large" }
> {
  const clHeader = request.headers.get("content-length");
  if (clHeader !== null) {
    const parsed = Number(clHeader.trim());
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      try {
        await request.body?.cancel();
      } catch {
        // ignore cancel errors
      }
      return { ok: false, reason: "too_large" };
    }
  }

  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancel errors
        }
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: out };
}

/**
 * Computes lowercase hex HMAC-SHA1 over raw bytes (Segment Webhooks `X-Signature`).
 */
export async function computeSegmentSignatureHex(
  secret: string,
  rawBody: Uint8Array,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  // Copy into a clean ArrayBuffer-backed view for strict Web Crypto BufferSource compatibility.
  const copy = new Uint8Array(rawBody.byteLength);
  copy.set(rawBody);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, copy));
  let hex = "";
  for (const byte of sig) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Verifies Segment's `X-Signature` header (hex HMAC-SHA1 of raw request body bytes).
 */
export async function verifySegmentSignature(
  secret: string | undefined,
  signatureHeader: string | null,
  rawBody: Uint8Array,
): Promise<boolean> {
  if (!secret || secret.length === 0 || !signatureHeader) return false;
  const provided = signatureHeader.trim().toLowerCase();
  if (!HEX_SHA1_RE.test(provided)) return false;
  const expected = await computeSegmentSignatureHex(secret, rawBody);
  return constantTimeEqual(expected, provided);
}

/**
 * Verifies `Authorization: Bearer <token>` in constant time.
 */
export function verifyBearerToken(
  expectedToken: string | undefined,
  authorizationHeader: string | null,
): boolean {
  if (!expectedToken || expectedToken.length === 0 || !authorizationHeader) return false;
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  if (!match?.[1]) return false;
  return constantTimeEqual(expectedToken, match[1]);
}

export function isValidRunId(value: unknown): value is string {
  return typeof value === "string" && RUN_ID_RE.test(value);
}

export function isValidProbeId(value: unknown): value is string {
  return typeof value === "string" && PROBE_ID_RE.test(value);
}

/**
 * Minimal allowlisted projection of a Segment webhook event persisted for Check A read-back.
 * Arbitrary properties, traits, context, IPs, and headers are never stored or returned.
 */
export interface ProjectedSegmentEvent {
  readonly type?: string | undefined;
  readonly event?: string | undefined;
  readonly messageId?: string | undefined;
  readonly userId?: string | undefined;
  readonly anonymousId?: string | undefined;
  readonly timestamp?: string | undefined;
  readonly originalTimestamp?: string | undefined;
  readonly receivedAt?: string | undefined;
}

export interface ExtractedSegmentWebhookEvent {
  readonly runId: string;
  readonly probeId: string | null;
  readonly messageId: string | null;
  readonly payload: ProjectedSegmentEvent;
}

function readTag(obj: Record<string, unknown>, key: string): string | null {
  const sources: unknown[] = [obj.properties, obj.traits, obj.context, obj];
  for (const src of sources) {
    if (!isRecord(src)) continue;
    const val = src[key];
    if (typeof val === "string" && val.length > 0) return val;
  }
  return null;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Projects a raw or legacy stored Segment event object onto the minimal allowlisted Check A fields.
 * Safe to call on both ingest and read-back so pre-upgrade rows never expose extra properties.
 */
export function projectSegmentEvent(item: unknown): ProjectedSegmentEvent {
  if (!isRecord(item)) return {};
  const type = nonEmptyString(item.type);
  const event = nonEmptyString(item.event);
  const messageId = nonEmptyString(item.messageId);
  const userId = nonEmptyString(item.userId);
  const anonymousId = nonEmptyString(item.anonymousId);
  const timestamp = nonEmptyString(item.timestamp);
  const originalTimestamp = nonEmptyString(item.originalTimestamp);
  const receivedAt = nonEmptyString(item.receivedAt);

  return {
    ...(type ? { type } : {}),
    ...(event ? { event } : {}),
    ...(messageId ? { messageId } : {}),
    ...(userId ? { userId } : {}),
    ...(anonymousId ? { anonymousId } : {}),
    ...(timestamp ? { timestamp } : {}),
    ...(originalTimestamp ? { originalTimestamp } : {}),
    ...(receivedAt ? { receivedAt } : {}),
  };
}

/**
 * Extracts probe-tagged Segment events from an incoming webhook JSON body and projects ONLY
 * the minimal allowlisted fields required by Check A (`summarizeStored`).
 * Untracked/non-probe events (e.g., Segment dashboard "Send Test Event") are returned in `ignored`.
 */
export function extractTaggedSegmentEvents(body: unknown): {
  readonly tagged: readonly ExtractedSegmentWebhookEvent[];
  readonly ignored: number;
} {
  let rawEvents: unknown[];
  if (Array.isArray(body)) {
    rawEvents = body;
  } else if (isRecord(body) && Array.isArray(body.batch)) {
    rawEvents = body.batch;
  } else if (isRecord(body)) {
    rawEvents = [body];
  } else {
    return { tagged: [], ignored: 0 };
  }

  const tagged: ExtractedSegmentWebhookEvent[] = [];
  let ignored = 0;

  for (const item of rawEvents) {
    if (!isRecord(item)) {
      ignored++;
      continue;
    }
    const runId = readTag(item, "hapsu_harness_run_id");
    if (!isValidRunId(runId)) {
      ignored++;
      continue;
    }
    const rawProbeId = readTag(item, "hapsu_probe_id");
    const probeId = isValidProbeId(rawProbeId) ? rawProbeId : null;
    const messageId = nonEmptyString(item.messageId) ?? null;
    const payload = projectSegmentEvent(item);

    tagged.push({ runId, probeId, messageId, payload });
  }

  return { tagged, ignored };
}
