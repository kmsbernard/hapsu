import type { EventsRow, IdentityEdgesRow } from "@hapsu/schema";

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
  | { readonly ok: true; readonly writeKey: string; readonly payload: Payload }
  | { readonly ok: false; readonly error: RequestError };

export interface JsonResponse {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Record<string, string>;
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
  /** How the body is compressed, from headers or query. The shell decompresses and enforces the size limit. */
  bodyEncoding(request: RequestInfo): BodyEncoding;
  /** Decode the decompressed body and extract the write key. Must not log or return the key in errors. */
  parse(request: RequestInfo, body: Uint8Array): ParsedRequest<Payload>;
  /** Input events in a parsed payload. The shell enforces the per-batch cap with it before `normalize`. */
  eventCount(payload: Payload): number;
  normalize(payload: Payload, context: NormalizeContext): Promise<NormalizeResult>;
  /** The success response this SDK expects once rows were accepted. */
  success(): JsonResponse;
}

export interface ProtocolAdapter {
  readonly protocol: EventsRow["source_protocol"];
  // biome-ignore lint/suspicious/noExplicitAny: each route has its own payload type
  readonly ingestRoutes: readonly IngestRoute<any>[];
  readonly auxRoutes: readonly AuxRoute[];
}
