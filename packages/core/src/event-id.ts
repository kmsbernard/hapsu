import { canonicalJson } from "./canonical-json.ts";
import type { EventKind, SourceProtocol } from "./strings.ts";
import { codePointLength, hasInvalidCharacters } from "./strings.ts";
import { randomUuid, sha256Hex } from "./webcrypto.ts";

/** Client event IDs longer than this many code points are replaced by `c1:` + SHA-256. */
export const CLIENT_EVENT_ID_MAX_LENGTH = 128;

/** Prefix of a hashed over-long client ID: `c1:` + 64 lowercase hex chars of SHA-256. */
export const HASHED_CLIENT_ID_PREFIX = "c1:";
/** Prefix of a deterministic event ID: `h1:` + 64 lowercase hex chars of SHA-256. */
export const DETERMINISTIC_ID_PREFIX = "h1:";
/** Prefix of a random event ID: `r1:` + a version 4 UUID. */
export const RANDOM_ID_PREFIX = "r1:";

/** Inputs to `resolveEventId`. */
export interface EventIdInput {
  /** Raw client ID (Segment `messageId`, PostHog `uuid`). */
  readonly clientId: unknown;
  readonly projectId: string;
  readonly sourceProtocol: SourceProtocol;
  /** Normalized `distinct_id`. */
  readonly distinctId: string;
  readonly eventKind: EventKind;
  /** Event name as the client sent it (Segment/PostHog `event`); null when the payload has none. */
  readonly rawEventName: string | null;
  /** `TimeResult.hashTimestamp`. Null forces an `r1:` ID. */
  readonly hashTimestamp: string | null;
  /** The row's `properties`, before any privacy setting is applied to them. */
  readonly properties: Record<string, unknown>;
  /** The row's `traits` (null when absent), before any privacy setting is applied. */
  readonly traits: Record<string, unknown> | null;
  /**
   * What the event is about that the row stores outside `properties` and `traits`: the page,
   * the campaign, the group, the other ID of an identify or alias. Kept apart from
   * `properties` so no property name can collide with it. Device, library and location
   * context does not belong here: it does not tell two events apart. Empty or absent: none.
   */
  readonly about?: Readonly<Record<string, unknown>> | null;
}

/** Where the event ID came from. */
export type EventIdSource = "client" | "client_hashed" | "deterministic" | "random";

/** Result of `resolveEventId`. */
export interface EventIdResult {
  readonly eventId: string;
  readonly source: EventIdSource;
}

/**
 * The exact string hashed for an `h1:` ID: canonical JSON of an object with these keys, sorted.
 * Changing this input set or encoding after release breaks deduplication of retried events.
 * Excluded by the brief: received_at, sent_at, occurred_at, geo, and context other than the
 * event-defining values an adapter passes as `about`.
 */
export function deterministicIdInput(input: Omit<EventIdInput, "clientId">): string {
  const about = input.about && Object.keys(input.about).length > 0 ? input.about : null;
  return canonicalJson({
    // Its own key beside `properties`: an event without any hashes as it always did.
    ...(about !== null && { about }),
    distinct_id: input.distinctId,
    event_kind: input.eventKind,
    event_name: input.rawEventName,
    original_at: input.hashTimestamp,
    project_id: input.projectId,
    properties: input.properties,
    source_protocol: input.sourceProtocol,
    traits: input.traits,
  });
}

// A usable client ID: a non-blank string without lone surrogates or NUL, or a safe integer.
// Anything else counts as absent and falls through to a generated ID rather than quarantining the event.
function clientIdString(value: unknown): string | null {
  if (typeof value === "number") return Number.isSafeInteger(value) ? String(value) : null;
  if (typeof value !== "string" || value.trim() === "" || hasInvalidCharacters(value)) return null;
  return value;
}

/**
 * Resolves `event_id` (brief 6.3, idempotency model):
 *
 * 1. Client ID present (non-blank string or safe integer; a string with lone surrogates or NUL
 *    counts as absent) → used as is; longer than 128 code points → `c1:` + SHA-256 of its UTF-8.
 * 2. Else, a valid original time (`hashTimestamp`) → `h1:` + SHA-256 of `deterministicIdInput`.
 * 3. Else → `r1:` + random UUID, so legitimate repeated events are not collapsed.
 */
export async function resolveEventId(input: EventIdInput): Promise<EventIdResult> {
  const client = clientIdString(input.clientId);
  if (client !== null) {
    if (codePointLength(client) <= CLIENT_EVENT_ID_MAX_LENGTH) {
      return { eventId: client, source: "client" };
    }
    const hash = await sha256Hex(client);
    return { eventId: `${HASHED_CLIENT_ID_PREFIX}${hash}`, source: "client_hashed" };
  }
  if (input.hashTimestamp !== null) {
    const hash = await sha256Hex(deterministicIdInput(input));
    return { eventId: `${DETERMINISTIC_ID_PREFIX}${hash}`, source: "deterministic" };
  }
  return { eventId: `${RANDOM_ID_PREFIX}${randomUuid()}`, source: "random" };
}
