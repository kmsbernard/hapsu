import { codePointLength, hasInvalidCharacters } from "./strings.ts";

/** Maximum identifier length in code points. Longer IDs are quarantined, never truncated. */
export const ID_MAX_LENGTH = 200;

/** Why an identifier was quarantined. */
export type IdQuarantineReason =
  /** An object or array where an ID was expected. */
  | "not_scalar"
  /** A boolean or any other non-string, non-number value. */
  | "unsupported_type"
  /** An integer beyond Number.MAX_SAFE_INTEGER: JSON parsing already lost digits. */
  | "unsafe_integer"
  /** A number with a fractional part (or NaN/Infinity). */
  | "non_integer_number"
  /** A non-empty string of whitespace only. */
  | "blank"
  /** Longer than `ID_MAX_LENGTH` code points. */
  | "too_long"
  /** Contains a lone surrogate or NUL. Replacing them could merge two different IDs. */
  | "invalid_characters";

/** Result of `normalizeId`. */
export type IdResult =
  | { readonly status: "ok"; readonly value: string }
  | { readonly status: "absent" }
  | { readonly status: "quarantine"; readonly reason: IdQuarantineReason };

/**
 * Normalizes a client-supplied identifier (user ID, anonymous ID, distinct ID) to a string.
 *
 * - null, undefined and "" are `absent`.
 * - Safe integers become their decimal string (`123` → `"123"`, `-0` → `"0"`).
 * - Strings are returned exactly as sent: case, leading zeros and surrounding whitespace kept.
 * - Everything that cannot be converted losslessly is quarantined, never coerced or truncated.
 */
export function normalizeId(value: unknown): IdResult {
  if (value === null || value === undefined || value === "") return { status: "absent" };
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      return { status: "quarantine", reason: "non_integer_number" };
    }
    if (!Number.isSafeInteger(value)) return { status: "quarantine", reason: "unsafe_integer" };
    return { status: "ok", value: String(value) };
  }
  if (typeof value === "string") {
    if (value.trim() === "") return { status: "quarantine", reason: "blank" };
    if (hasInvalidCharacters(value)) return { status: "quarantine", reason: "invalid_characters" };
    if (codePointLength(value) > ID_MAX_LENGTH) return { status: "quarantine", reason: "too_long" };
    return { status: "ok", value };
  }
  if (typeof value === "object") return { status: "quarantine", reason: "not_scalar" };
  return { status: "quarantine", reason: "unsupported_type" };
}

/**
 * Placeholder IDs from the brief's `identity_edges` discard filter. `isMeaninglessId` compares
 * case-insensitively after trimming, so "NULL" and " none " match too.
 */
export const MEANINGLESS_IDS: readonly string[] = [
  "anonymous",
  "guest",
  "distinct_id",
  "undefined",
  "null",
  "true",
  "false",
  "0",
  "[object Object]",
  "NaN",
  "None",
  "",
];

const MEANINGLESS_LOWER = new Set(MEANINGLESS_IDS.map((id) => id.toLowerCase()));

/**
 * True when an ID must never appear in an identity edge: null/undefined, empty or
 * whitespace-only, or one of `MEANINGLESS_IDS` (case-insensitive, trimmed).
 */
export function isMeaninglessId(id: string | null | undefined): boolean {
  if (id === null || id === undefined) return true;
  return MEANINGLESS_LOWER.has(id.trim().toLowerCase());
}

/** The `distinct_id` posthog-js sends for every visitor in `cookieless_mode` (#252). */
export const POSTHOG_COOKIELESS_ID = "$posthog_cookieless";

/**
 * The `distinct_id` Hapsu fills in for a Mixpanel event marked `$mp_exempt: true` that arrives
 * with no ID at all (mixpanel-browser `consent_mode: 'exempt'` before consent, #252).
 */
export const MIXPANEL_EXEMPT_ID = "$mp_exempt";

/**
 * `distinct_id` values many visitors share, stored with `distinct_id_kind = 'shared'`: they do
 * not identify one person, never appear in an identity edge, and are never an erase target.
 * Compared exactly, as IDs are stored exactly.
 */
export const SHARED_DISTINCT_IDS: readonly string[] = [POSTHOG_COOKIELESS_ID, MIXPANEL_EXEMPT_ID];

/** True when `id` is one of `SHARED_DISTINCT_IDS`. */
export function isSharedDistinctId(id: string | null | undefined): boolean {
  return id !== null && id !== undefined && SHARED_DISTINCT_IDS.includes(id);
}
