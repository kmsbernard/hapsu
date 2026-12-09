import type { EventsRow, IdentityEdgesRow } from "@hapsu/schema";
import type { ErrorCode } from "../shell/responses.ts";

/** What the HTTP shell knows about a request before any protocol-specific parsing. */
export interface RequestInfo {
  readonly method: string;
  /** URL path, e.g. "/v1/batch". */
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: Headers;
}

/** Geo from `request.cf`. The adapter applies it to client SDK events only. */
export interface Geo {
  readonly country: string | null;
  readonly region: string | null;
  readonly city: string | null;
}

/**
 * What personal data a deployment keeps, from the Worker's `PRIVACY_*` vars. The defaults
 * (`DEFAULT_PRIVACY` in hygiene.ts) are what the brief fixes: no IP address, everything else
 * as the SDK sends it.
 */
export interface PrivacySettings {
  /** Store an IP address in `context.ip`. Off by default (brief 6.7). */
  readonly collectIp: boolean;
  /** Store the browser's User-Agent string and client hints. On by default. */
  readonly collectUserAgent: boolean;
  /** Remove query strings and fragments from stored page and referrer URLs. Off by default. */
  readonly stripUrlQuery: boolean;
}

export interface NormalizeContext {
  /** Project resolved from the write key by the shell. */
  readonly projectId: string;
  /** When the Worker received the request. */
  readonly receivedAt: Date;
  /** Optional microsecond-precision receive time (historical import). */
  readonly receivedAtMicros?: number | undefined;
  readonly geo: Geo | null;
  /**
   * Address the request came from. Like `geo`, the adapter applies it to client SDK events
   * only, and only when `privacy.collectIp` is on. Absent means unknown.
   */
  readonly clientIp?: string | null;
  /** Absent means `DEFAULT_PRIVACY`. */
  readonly privacy?: PrivacySettings;
  /** Shell pre-validation hook, called once per normalized row before retaining it. */
  readonly onRow?: (
    row: EventsRow,
    edge: IdentityEdgesRow | null,
    eventIndex: number,
    edgeIndex: number,
  ) => void;
}

/** One input event that produced no row. `reason` is a stable, protocol-prefixed code. */
export interface RejectedEvent {
  /** Position in the request's event list. */
  readonly index: number;
  readonly reason: string;
}

export interface NormalizeResult {
  readonly events: EventsRow[];
  readonly identityEdges: IdentityEdgesRow[];
  /** Parent index in events for each edge, independent of duplicate event IDs. */
  readonly identityEdgeEventIndices: number[];
  /** Events quarantined one at a time; the rest of the batch continues. */
  readonly rejected: RejectedEvent[];
  /** Events dropped on purpose (for example PostHog `$snapshot`), counted by reason. */
  readonly discarded: Record<string, number>;
}

/**
 * How a request body is compressed. `detect` means the request does not say: the shell looks
 * at the body's first two bytes and treats the gzip magic number as gzip, anything else as
 * identity (posthog-js sends gzip bodies as `text/plain` with no `Content-Encoding`).
 */
export type BodyEncoding = "identity" | "gzip" | "detect";

/** A protocol-level failure of the whole request, before any event is looked at. */
export interface RequestError {
  readonly kind: "malformed_body" | "missing_write_key" | "unsupported";
  readonly detail: string;
}

export type ParsedRequest<Payload> =
  | { readonly ok: true; readonly writeKey?: string; readonly payload: Payload }
  | { readonly ok: false; readonly error: RequestError };

/** How a route authenticates requests: public SDK write key or per-source webhook token. */
export type CredentialKind = "write_key" | "webhook";

export type SignatureCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly detail: string };

export interface JsonResponse {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Record<string, string>;
}

/** A post-auth, route-level rejection of the whole request before normalization, quota, or sends. */
export interface RouteRejection {
  /** Machine-readable outcome code for the request log. */
  readonly code: "historical_migration_not_supported";
  /** Short log detail; must never contain request content or keys. */
  readonly detail: string;
  /** Protocol-shaped HTTP error response. */
  readonly response: JsonResponse;
}

export interface AuxRoute {
  readonly method: string;
  /** Hono-style path pattern, e.g. "/v1/projects/:writeKey/settings". */
  readonly path: string;
  /** Fixed response the SDK needs. Must not require a valid write key to stay cheap. */
  respond(request: RequestInfo, params: Record<string, string>): JsonResponse;
}

export interface IngestRoute<Payload> {
  readonly method: string;
  readonly path: string;
  /**
   * Which credential authenticates this route (`"write_key"` for SDK routes, `"webhook"` for
   * per-source `INGEST_WEBHOOK_<SOURCE>` routes). Required so no route defaults silently.
   */
  readonly credential: CredentialKind;
  /** How the body is compressed, from headers or query. The shell decompresses and enforces the size limit. */
  bodyEncoding(request: RequestInfo): BodyEncoding;
  /**
   * Optional signature verification for webhook routes, called over the raw body bytes
   * before `parse` whenever the matched token entry carries a `signing_secret`.
   */
  verifySignature?(
    request: RequestInfo,
    rawBody: Uint8Array,
    signingSecret: string,
    now: Date,
  ): Promise<SignatureCheckResult>;
  /** Decode the decompressed body and extract the write key (for write_key routes). Must not log or return keys in errors. */
  parse(request: RequestInfo, body: Uint8Array): ParsedRequest<Payload>;
  /**
   * Optional post-auth rejection of a parsed request, evaluated after credentials are verified
   * and before batch caps, normalization, quota, or pipeline sends. Return null to proceed.
   */
  reject?(payload: Payload): RouteRejection | null;
  /** Input events in a parsed payload. The shell enforces the per-batch cap with it before `normalize`. */
  eventCount(payload: Payload): number;
  normalize(payload: Payload, context: NormalizeContext): Promise<NormalizeResult>;
  /**
   * Optional per-route error formatter for shell-generated errors (brief 6.2 "Mixpanel responses").
   * Receives the stable `ErrorCode` and the shell's default status (`ERROR_STATUS[code]`), and
   * returns the status/body to send. Any shell headers (such as `retry-after`) are preserved.
   * When omitted, the shell sends `{ status: ERROR_STATUS[code], body: errorBody(code) }`.
   */
  errorResponse?(code: ErrorCode, defaultStatus: number): JsonResponse;
  /**
   * The success response this SDK or webhook source expects once rows were accepted.
   * Receives the request metadata and parsed payload (including parsed form flags such as
   * Mixpanel's `verbose`, since the shell has already consumed the request body).
   */
  success(request?: RequestInfo, payload?: Payload): JsonResponse;
}

export interface ProtocolAdapter {
  readonly protocol: EventsRow["source_protocol"];
  // biome-ignore lint/suspicious/noExplicitAny: each route has its own payload type
  readonly ingestRoutes: readonly IngestRoute<any>[];
  readonly auxRoutes: readonly AuxRoute[];
}
