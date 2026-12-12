/**
 * Version of the adapter normalization rules. Written to every row as `normalization_version`.
 * Bump it whenever a mapping rule changes the output for the same input.
 */
export const NORMALIZATION_VERSION = 2;

// Pure normalization logic shared by the Segment and PostHog adapters. No Workers-only APIs:
// only ES2022 plus WebCrypto and TextEncoder, which Workers and Node 22 both provide.

export { canonicalJson } from "./canonical-json.ts";
export {
  CLIENT_EVENT_ID_MAX_LENGTH,
  DETERMINISTIC_ID_PREFIX,
  deterministicIdInput,
  type EventIdInput,
  type EventIdResult,
  type EventIdSource,
  HASHED_CLIENT_ID_PREFIX,
  RANDOM_ID_PREFIX,
  resolveEventId,
} from "./event-id.ts";
export { deriveIdentityEdge, type EdgeType, type IdentityEdgeOptions } from "./identity-edges.ts";
export {
  ID_MAX_LENGTH,
  type IdQuarantineReason,
  type IdResult,
  isMeaninglessId,
  isSharedDistinctId,
  MEANINGLESS_IDS,
  MIXPANEL_EXEMPT_ID,
  normalizeId,
  POSTHOG_COOKIELESS_ID,
  SHARED_DISTINCT_IDS,
} from "./ids.ts";
export {
  coerceJsonObject,
  JSON_MAX_BYTES,
  JSON_MAX_DEPTH,
  type JsonLimits,
  type JsonObjectResult,
  type JsonQuarantineReason,
} from "./json.ts";
export {
  cleanString,
  codePointLength,
  EVENT_KINDS,
  type EventKind,
  hasInvalidCharacters,
  normalizeEnumString,
  normalizeEventKind,
  normalizeOsName,
  normalizePlatform,
  normalizeSourceProtocol,
  PLATFORMS,
  type Platform,
  REPLACEMENT_CHARACTER,
  replaceInvalidCharacters,
  SOURCE_PROTOCOLS,
  type SourceProtocol,
  type TimeBasis,
} from "./strings.ts";
export {
  formatTimestamp,
  MAX_FUTURE_SKEW_US,
  MAX_PAST_SKEW_US,
  MAX_TIMESTAMP_US,
  MIN_TIMESTAMP_US,
  parseTimestamp,
  resolveTime,
  type TimeColumns,
  type TimeInput,
  type TimeResult,
  type TimestampResult,
} from "./time.ts";
