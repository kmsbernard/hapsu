// Unattended live webhook recorder session (`pnpm harness record <protocol> --unattended`) (H12, #129).
// ZERO hardcoded protocol, vendor, or SDK names: everything vendor-specific comes from the
// `LiveWebhookProfile` registered next to the protocol manifest in `harness/protocols/`.
//
// The session binds `127.0.0.1` only. It never opens a tunnel, never calls a vendor API, and
// never reads credentials itself: the CLI passes the signing secret and the values that must
// never reach disk, which the profile loads from the external harness state directory.
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  bytesToBase64,
  type Call,
  type DecodedRequest,
  type Format2FixtureFile,
  findStubResponseFor,
  type ProtocolHarness,
  type RawRequest,
  type Sender,
} from "../core/index.ts";
import {
  type CustomUpstreamRequest,
  type CustomUpstreamResponse,
  createRecorderProxy,
  filterRecordedHeaders,
} from "./recorder-proxy.ts";

export const LIVE_WEBHOOK_PROVENANCE_SCHEMA = "hapsu.webhook-recording.v1";
export const LIVE_WEBHOOK_PROVENANCE_FILE = "provenance.json";
export const LIVE_WEBHOOK_NEEDS_REVIEW_DIR = "needs-review";
export const DEFAULT_LIVE_MAX_DELIVERIES = 50;
export const MAX_LIVE_MAX_DELIVERIES = 500;
export const MAX_LIVE_BODY_BYTES = 1_048_576;
const DRAIN_GRACE_MS = 5_000;
/** Documentation address (RFC 5737), the same placeholder the shared recorder proxy writes. */
const RECORDED_CLIENT_IP = "192.0.2.10";

export type SignatureCheck =
  | { readonly status: "valid"; readonly timestampSeconds: number }
  | {
      readonly status: "missing" | "malformed" | "mismatch";
      readonly timestampSeconds?: number | undefined;
    };

export interface LiveDeliverySummary {
  readonly eventType: string;
  readonly eventId: string;
}

export type LiveLoadResult =
  | {
      readonly ok: true;
      /** HMAC signing secret for the throwaway webhook, when one is stored. Never printed. */
      readonly signingSecret?: string | undefined;
      /** Credential values that must never appear in a persisted delivery. Never printed. */
      readonly sensitiveValues: readonly { readonly name: string; readonly value: string }[];
    }
  | {
      readonly ok: false;
      readonly verdict: "BLOCKED_ENV" | "BLOCKED_CREDENTIALS" | "BLOCKED_APPROVAL";
      readonly reason: string;
    };

/** Vendor-specific behavior for one live webhook source. Registered in `harness/protocols/`. */
export interface LiveWebhookProfile {
  readonly protocol: string;
  readonly senderId: string;
  readonly ingestPath: string;
  /** Lower-case signature header name. */
  readonly signatureHeader: string;
  /** Approval action the session requires before it binds a port meant for a tunnel. */
  readonly approvalAction: string;
  /** Patterns of vendor secrets that must never be persisted (in addition to `sensitiveValues`). */
  readonly secretPatterns: readonly { readonly name: string; readonly pattern: RegExp }[];
  /** Loads approvals and credentials from the external harness state directory. */
  loadLive(stateDir: string): LiveLoadResult;
  verifySignature(
    rawBody: Uint8Array,
    header: string | undefined,
    secret: string,
  ): Promise<SignatureCheck>;
  /** Parses a decoded delivery into its event type and id, or returns why it is malformed. */
  describe(decoded: DecodedRequest): LiveDeliverySummary | { readonly error: string };
  /** Fixture scenario slug for one delivery (e.g. a trial is not an ordinary first purchase). */
  scenarioFor(decoded: DecodedRequest, summary: LiveDeliverySummary): string;
  /** Draft neutral call for `<scenario>.calls.json`. The integrator reviews it before commit. */
  callFor(decoded: DecodedRequest, summary: LiveDeliverySummary): Call;
  /** JSON paths (never values) of fields that look like real personal data. */
  privacyFindings(decoded: DecodedRequest): readonly string[];
}

export type LiveEndReason = "stop-condition" | "max-deliveries" | "timeout" | "signal" | "failure";
export type LiveVerdict = "PASS" | "INCOMPLETE" | "FAIL";

export type RejectReason =
  | "unknown_route"
  | "bad_authorization"
  | "bad_signature"
  | "malformed_payload"
  | "body_too_large"
  | "duplicate_event"
  | "over_limit"
  | "secret_detected";

export interface LiveDeliveryRecord {
  readonly file: string;
  readonly scenario: string;
  readonly seq: number;
  readonly event_type: string;
  readonly event_id: string;
  readonly received_at: string;
  readonly body_sha256: string;
  readonly body_bytes: number;
  readonly signature: "valid" | "unverified";
  readonly signature_skew_seconds?: number | undefined;
  readonly needs_review?: readonly string[] | undefined;
}

export interface LiveSessionResult {
  readonly verdict: LiveVerdict;
  readonly exitCode: 0 | 1 | 2;
  readonly endReason: LiveEndReason;
  readonly deliveries: readonly LiveDeliveryRecord[];
  readonly rejected: Readonly<Record<RejectReason, number>>;
  readonly missingTypes: readonly string[];
  readonly failure?: string | undefined;
  readonly provenancePath: string;
}

export interface LiveSessionOptions {
  readonly manifest: ProtocolHarness;
  readonly sender: Sender;
  readonly profile: LiveWebhookProfile;
  readonly outDir: string;
  readonly port: number;
  readonly timeoutMs: number;
  readonly maxDeliveries: number;
  readonly untilTypes?: readonly string[] | undefined;
  readonly signingSecret?: string | undefined;
  readonly sensitiveValues?: readonly { readonly name: string; readonly value: string }[];
  readonly now?: (() => Date) | undefined;
}

export interface LiveSessionHandle {
  readonly url: string;
  readonly port: number;
  readonly webhookUrl: string;
  /** Ends the session (idempotent). `signal` is used by SIGINT/SIGTERM handlers. */
  stop(reason?: LiveEndReason): void;
  readonly done: Promise<LiveSessionResult>;
}

function headerCI(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function emptyRejected(): Record<RejectReason, number> {
  return {
    unknown_route: 0,
    bad_authorization: 0,
    bad_signature: 0,
    malformed_payload: 0,
    body_too_large: 0,
    duplicate_event: 0,
    over_limit: 0,
    secret_detected: 0,
  };
}

/**
 * Returns the names (never the values) of every secret found in the delivery's headers or body.
 * Exact credential values come from the state directory; patterns come from the profile.
 */
export function scanForSecrets(
  text: string,
  sensitiveValues: readonly { readonly name: string; readonly value: string }[],
  patterns: readonly { readonly name: string; readonly pattern: RegExp }[],
): string[] {
  const hits = new Set<string>();
  for (const { name, value } of sensitiveValues) {
    if (value.length >= 6 && text.includes(value)) hits.add(name);
  }
  for (const { name, pattern } of patterns) {
    const re = new RegExp(pattern.source, pattern.flags.replace("g", ""));
    if (re.test(text)) hits.add(name);
  }
  return [...hits].sort();
}

/** Node budget for one decoded document. A 1 MiB JSON body has far fewer nodes than this. */
export const MAX_DECODED_JSON_NODES = 2_000_000;

export type DecodedJsonStrings =
  | { readonly ok: true; readonly strings: readonly string[] }
  | { readonly ok: false; readonly reason: string };

/**
 * Collects every object key and string value of a decoded JSON document, so the secret scan
 * sees values after JSON unescaping (`\u0073k_...` is `sk_...` once decoded). Iterative (an
 * explicit stack, no recursion), with no depth limit. It never returns a partial result: if the
 * document has more than `maxNodes` nodes it fails closed and the caller refuses the delivery.
 */
export function decodedJsonStrings(
  value: unknown,
  maxNodes: number = MAX_DECODED_JSON_NODES,
): DecodedJsonStrings {
  const strings: string[] = [];
  const stack: unknown[] = [value];
  let nodes = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    nodes++;
    if (nodes > maxNodes) {
      return { ok: false, reason: `decoded JSON has more than ${maxNodes} nodes` };
    }
    if (typeof current === "string") {
      strings.push(current);
    } else if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i--) stack.push(current[i]);
    } else if (typeof current === "object" && current !== null) {
      for (const [key, item] of Object.entries(current)) {
        strings.push(key);
        stack.push(item);
      }
    }
  }
  return { ok: true, strings };
}

/** Slug safe for a fixture file name. */
export function safeScenarioSlug(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug.length > 0 ? slug : "delivery";
}

/**
 * Starts an unattended live webhook session on `127.0.0.1`. Valid deliveries are written as
 * Format 2 `origin: "recorded"` fixtures plus `<scenario>.calls.json` drafts and a
 * `provenance.json` that holds no secret. The session ends on its stop condition, on
 * `maxDeliveries`, on `timeoutMs`, on `stop()`, or on the first secret-hygiene failure.
 */
export async function startLiveWebhookSession(
  options: LiveSessionOptions,
): Promise<LiveSessionHandle> {
  const { manifest, sender, profile, outDir } = options;
  const now = options.now ?? (() => new Date());
  const untilTypes = [...new Set((options.untilTypes ?? []).map((t) => t.toUpperCase()))];
  const sensitiveValues = options.sensitiveValues ?? [];
  const fakeKeys = new Set(
    Object.entries(manifest.wire.fakeKeys)
      .filter(([senderId, key]) => senderId === sender.id && key)
      .map(([, key]) => key),
  );

  fs.mkdirSync(outDir, { recursive: true });
  // Any entry (a file, or a directory such as an earlier needs-review/) means an earlier run's
  // evidence could be overwritten, so the run directory must be empty before anything binds.
  const existing = fs.readdirSync(outDir);
  if (existing.length > 0) {
    throw new Error(
      `output directory ${outDir} is not empty (${existing.length} entr${existing.length === 1 ? "y" : "ies"}); use a fresh directory per run`,
    );
  }

  const startedAt = now();
  const deliveries: LiveDeliveryRecord[] = [];
  const rejected = emptyRejected();
  const seenEventIds = new Set<string>();
  const seenTypes = new Set<string>();
  const seqByScenario = new Map<string, number>();
  /** Keyed by output directory and scenario, so quarantined and clean drafts never mix. */
  const callsByBucket = new Map<string, Call[]>();
  const provenancePath = path.join(outDir, LIVE_WEBHOOK_PROVENANCE_FILE);
  let ended = false;
  let endReason: LiveEndReason = "timeout";
  let failure: string | undefined;
  let resolveEnd: (() => void) | undefined;
  const endPromise = new Promise<void>((resolve) => {
    resolveEnd = resolve;
  });

  const stop = (reason: LiveEndReason = "signal") => {
    if (ended) return;
    ended = true;
    endReason = reason;
    resolveEnd?.();
  };

  const fail = (reason: string) => {
    if (failure === undefined) failure = reason;
    stop("failure");
  };

  const writeProvenance = (finishedAt?: Date, verdict?: LiveVerdict, exclusive = false) => {
    const provenance = {
      schema: LIVE_WEBHOOK_PROVENANCE_SCHEMA,
      protocol: manifest.protocol,
      sender: { id: sender.id, version: sender.version },
      recorder: "pnpm harness record --unattended",
      started_at: startedAt.toISOString(),
      ...(finishedAt ? { finished_at: finishedAt.toISOString() } : {}),
      ...(verdict ? { verdict, end_reason: endReason } : { in_progress: true }),
      ...(failure ? { failure } : {}),
      signature_verification: options.signingSecret ? "hmac" : "none",
      options: {
        timeout_seconds: Math.round(options.timeoutMs / 1000),
        max_deliveries: options.maxDeliveries,
        until_types: untilTypes,
      },
      types_seen: [...seenTypes].sort(),
      deliveries,
      rejected,
    };
    fs.writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`, {
      encoding: "utf8",
      ...(exclusive ? { flag: "wx" } : {}),
    });
  };

  const reject = (reason: RejectReason, status: number, error: string): CustomUpstreamResponse => {
    rejected[reason]++;
    return {
      status,
      headers: { "content-type": "application/json" },
      body: { error },
      answeredBy: "stub",
    };
  };

  const handle = async (req: CustomUpstreamRequest): Promise<CustomUpstreamResponse> => {
    if (ended) return reject("over_limit", 503, "recorder_closed");
    const rawReq: RawRequest = {
      method: req.method,
      path: req.path,
      query: req.query,
      headers: req.rawHeaders,
      body: req.rawBody.length > 0 ? new Uint8Array(req.rawBody) : null,
    };
    if (req.manifest !== manifest || req.path !== profile.ingestPath) {
      return reject("unknown_route", 404, "unknown_route");
    }
    if (req.routeKind === "aux") {
      const stub = findStubResponseFor(manifest.wire, rawReq);
      return {
        status: stub?.status ?? 204,
        headers: { ...(stub?.headers ?? {}) },
        body: stub?.body ?? null,
        answeredBy: "stub",
      };
    }
    if (req.routeKind !== "ingest") return reject("unknown_route", 404, "unknown_route");

    // Token first (spec 6.2.webhooks): the shared proxy already refused non-fake keys with 403;
    // here a missing or different Authorization is refused too.
    const auth = headerCI(req.rawHeaders, "authorization")
      ?.trim()
      .replace(/^bearer\s+/i, "")
      .trim();
    if (!auth || ![...fakeKeys].some((k) => constantTimeEqual(k, auth))) {
      return reject("bad_authorization", 401, "unauthorized");
    }
    // The proxy already refuses larger wire bodies and gzip bodies that inflate past the cap
    // before buffering or decoding them; this is a second check on the same limit.
    if (req.rawBody.length > MAX_LIVE_BODY_BYTES) {
      return reject("body_too_large", 413, "body_too_large");
    }

    const body = new Uint8Array(req.rawBody);
    let signature: LiveDeliveryRecord["signature"] = "unverified";
    let skew: number | undefined;
    if (options.signingSecret) {
      const check = await profile.verifySignature(
        body,
        headerCI(req.rawHeaders, profile.signatureHeader),
        options.signingSecret,
      );
      if (check.status !== "valid") return reject("bad_signature", 401, "bad_signature");
      signature = "valid";
      skew = Math.round(now().getTime() / 1000) - check.timestampSeconds;
    }

    let decoded: DecodedRequest;
    try {
      decoded = await manifest.wire.decode(rawReq);
    } catch {
      return reject("malformed_payload", 400, "malformed_payload");
    }
    const summary = profile.describe(decoded);
    if ("error" in summary) return reject("malformed_payload", 400, "malformed_payload");
    if (ended) return reject("over_limit", 503, "recorder_closed");

    const recordedHeaders = filterRecordedHeaders(req.rawHeaders, [
      ...(manifest.wire.recordedHeaders ?? []),
    ]);
    const secretFailure = (hits: readonly string[]): CustomUpstreamResponse => {
      const res = reject("secret_detected", 200, "not_recorded");
      fail(`secret hygiene: delivery carried ${hits.join(", ")}; nothing was written`);
      return res;
    };
    // Wire bytes, headers and query, plus every decoded JSON key and string value (so JSON
    // escapes cannot hide a credential from the scan).
    const decodedStrings = decodedJsonStrings(decoded.json);
    if (!decodedStrings.ok) {
      // Fail closed: a document that cannot be scanned completely is never written.
      return secretFailure([`unscannable payload (${decodedStrings.reason})`]);
    }
    const scanText = [
      JSON.stringify(recordedHeaders),
      req.query,
      req.rawBody.toString("utf8"),
      decoded.text ?? "",
      ...decodedStrings.strings,
    ].join("\n");
    const wireHits = scanForSecrets(scanText, sensitiveValues, profile.secretPatterns);
    if (wireHits.length > 0) return secretFailure(wireHits);

    // Synchronous from here on, so concurrent deliveries cannot share a seq or event id.
    if (seenEventIds.has(summary.eventId)) {
      return {
        ...reject("duplicate_event", 200, "duplicate"),
        body: { ok: true },
      };
    }
    if (deliveries.length >= options.maxDeliveries) {
      return reject("over_limit", 503, "recorder_full");
    }

    const scenario = safeScenarioSlug(profile.scenarioFor(decoded, summary));
    const seq = (seqByScenario.get(scenario) ?? 0) + 1;
    const findings = profile.privacyFindings(decoded);
    const quarantined = findings.length > 0;
    const targetDir = quarantined ? path.join(outDir, LIVE_WEBHOOK_NEEDS_REVIEW_DIR) : outDir;
    const fileName = `${scenario}-${String(seq).padStart(2, "0")}.json`;
    const fixturePath = path.join(targetDir, fileName);
    const stub = findStubResponseFor(manifest.wire, rawReq);
    const responseStatus = stub?.status ?? 200;
    const responseBody = stub?.body ?? { ok: true };
    const receivedAt = now().toISOString();
    const fixture: Format2FixtureFile = {
      format: 2,
      scenario,
      seq,
      origin: "recorded",
      upstream: "stub",
      sender: { id: sender.id, version: sender.version },
      received_at: receivedAt,
      client_ip: RECORDED_CLIENT_IP,
      request: {
        method: req.method,
        path: req.path,
        query: req.query,
        headers: recordedHeaders,
        body_base64: bytesToBase64(body),
        body_text: decoded.text,
      },
      response: { status: responseStatus, body: responseBody },
    };
    const call = profile.callFor(decoded, summary);
    const record: LiveDeliveryRecord = {
      file: path.relative(outDir, fixturePath),
      scenario,
      seq,
      event_type: summary.eventType,
      event_id: summary.eventId,
      received_at: receivedAt,
      body_sha256: sha256Hex(body),
      body_bytes: body.byteLength,
      signature,
      ...(skew !== undefined ? { signature_skew_seconds: skew } : {}),
      ...(quarantined ? { needs_review: findings } : {}),
    };
    // Everything derived from the delivery is scanned in its persisted form before any write.
    const callStrings = decodedJsonStrings(call);
    if (!callStrings.ok) {
      return secretFailure([`unscannable call draft (${callStrings.reason})`]);
    }
    const derivedHits = scanForSecrets(
      [JSON.stringify(call), JSON.stringify(record), ...callStrings.strings].join("\n"),
      sensitiveValues,
      profile.secretPatterns,
    );
    if (derivedHits.length > 0) return secretFailure(derivedHits);

    seenEventIds.add(summary.eventId);
    seqByScenario.set(scenario, seq);
    const bucketKey = `${quarantined ? LIVE_WEBHOOK_NEEDS_REVIEW_DIR : "."}/${scenario}`;
    try {
      fs.mkdirSync(targetDir, { recursive: true });
      // Exclusive create: an existing capture is never truncated.
      fs.writeFileSync(fixturePath, `${JSON.stringify(fixture, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx",
      });
      const calls = callsByBucket.get(bucketKey) ?? [];
      const firstCall = calls.length === 0;
      calls.push(call);
      callsByBucket.set(bucketKey, calls);
      fs.writeFileSync(
        path.join(targetDir, `${scenario}.calls.json`),
        `${JSON.stringify({ calls }, null, 2)}\n`,
        { encoding: "utf8", ...(firstCall ? { flag: "wx" } : {}) },
      );
      deliveries.push(record);
      seenTypes.add(summary.eventType.toUpperCase());
      writeProvenance();
    } catch (err) {
      fail(`write failed: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }

    if (untilTypes.length > 0 && untilTypes.every((t) => seenTypes.has(t))) {
      stop("stop-condition");
    } else if (deliveries.length >= options.maxDeliveries) {
      stop("max-deliveries");
    }
    return {
      status: responseStatus,
      headers: { "content-type": "application/json" },
      body: responseBody,
      answeredBy: "stub",
    };
  };

  let activeHandles = 0;
  const trackedHandle = async (req: CustomUpstreamRequest): Promise<CustomUpstreamResponse> => {
    activeHandles++;
    try {
      return await handle(req);
    } finally {
      activeHandles--;
    }
  };

  const proxy = await createRecorderProxy({
    manifests: [manifest],
    defaultSender: sender,
    port: options.port,
    host: "127.0.0.1",
    upstream: { handle: trackedHandle },
    retainExchanges: false,
    maxRequestBytes: MAX_LIVE_BODY_BYTES,
    maxDecodedBytes: MAX_LIVE_BODY_BYTES,
    onBodyTooLarge: () => {
      rejected.body_too_large++;
    },
    onRefusedKey: () => {
      rejected.bad_authorization++;
    },
  });
  try {
    writeProvenance(undefined, undefined, true);
  } catch (err) {
    // The port is bound already: close it so a failed start never leaves a listener behind.
    await proxy.close().catch(() => undefined);
    throw err;
  }

  const timer = setTimeout(() => stop("timeout"), Math.max(1, options.timeoutMs));

  const done = (async (): Promise<LiveSessionResult> => {
    await endPromise;
    clearTimeout(timer);
    // Let the delivery that ended the session get its HTTP answer before the proxy closes:
    // closing drops responses that are not written yet, and the vendor would then retry.
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const drainDeadline = Date.now() + DRAIN_GRACE_MS;
    while (activeHandles > 0 && Date.now() < drainDeadline) await sleep(10);
    await sleep(25);
    await proxy.close();
    const missingTypes = untilTypes.filter((t) => !seenTypes.has(t));
    let verdict: LiveVerdict;
    let exitCode: 0 | 1 | 2;
    if (failure !== undefined) {
      verdict = "FAIL";
      exitCode = 1;
    } else if (deliveries.length === 0 || missingTypes.length > 0) {
      verdict = "INCOMPLETE";
      exitCode = 2;
    } else {
      verdict = "PASS";
      exitCode = 0;
    }
    try {
      writeProvenance(now(), verdict);
    } catch (err) {
      failure ??= `provenance write failed: ${err instanceof Error ? err.message : String(err)}`;
      verdict = "FAIL";
      exitCode = 1;
    }
    return {
      verdict,
      exitCode,
      endReason,
      deliveries: [...deliveries],
      rejected: { ...rejected },
      missingTypes,
      ...(failure !== undefined ? { failure } : {}),
      provenancePath,
    };
  })();

  return {
    url: proxy.url,
    port: proxy.port,
    webhookUrl: `${proxy.url}${profile.ingestPath}`,
    stop,
    done,
  };
}
