import { type EventsRow, TABLES } from "@hapsu/schema";

/** Values of the `platform` column. */
export type Platform = EventsRow["platform"];
/** Values of the `event_kind` column. */
export type EventKind = EventsRow["event_kind"];
/** Values of the `source_protocol` column. */
export type SourceProtocol = EventsRow["source_protocol"];
/** Values of the `time_basis` column. */
export type TimeBasis = EventsRow["time_basis"];

function enumValues<T extends string>(name: string): readonly T[] {
  const field = TABLES.events.fields.find((f) => f.name === name);
  if (!field || !("enum" in field)) throw new Error(`events.${name} has no enum in @hapsu/schema`);
  return field.enum as readonly string[] as readonly T[];
}

/** Allowed `platform` values, read from `@hapsu/schema`. */
export const PLATFORMS = enumValues<Platform>("platform");
/** Allowed `event_kind` values, read from `@hapsu/schema`. */
export const EVENT_KINDS = enumValues<EventKind>("event_kind");
/** Allowed `source_protocol` values, read from `@hapsu/schema`. */
export const SOURCE_PROTOCOLS = enumValues<SourceProtocol>("source_protocol");

/** The character that replaces lone surrogates and NUL. */
export const REPLACEMENT_CHARACTER = "�";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** True when the string has a lone (unpaired) UTF-16 surrogate or a NUL character. */
export function hasInvalidCharacters(value: string): boolean {
  LONE_SURROGATE.lastIndex = 0;
  return value.includes("\u0000") || LONE_SURROGATE.test(value);
}

/**
 * Replaces lone surrogates (what invalid UTF-8 or a split surrogate pair leaves behind in a JS
 * string) and NUL with U+FFFD. Everything else, including other control characters and leading
 * or trailing whitespace, is kept.
 */
export function replaceInvalidCharacters(value: string): string {
  return value
    .replace(LONE_SURROGATE, REPLACEMENT_CHARACTER)
    .replaceAll("\u0000", REPLACEMENT_CHARACTER);
}

/**
 * Cleans a free-text column value: null/undefined/"" become null, invalid characters are
 * replaced (see `replaceInvalidCharacters`). Whitespace-only strings are kept as they are.
 * Do not use it for identifiers; use `normalizeId`, which quarantines instead of replacing.
 */
export function cleanString(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value === "") return null;
  return replaceInvalidCharacters(value);
}

/**
 * Lowercase normalization for enum-like columns: `cleanString`, then trim, then
 * locale-independent `toLowerCase`. Returns null when nothing is left.
 */
export function normalizeEnumString(value: string | null | undefined): string | null {
  const cleaned = cleanString(value)?.trim().toLowerCase();
  return cleaned ? cleaned : null;
}

function inList<T extends string>(list: readonly T[], value: string | null): T | null {
  return value !== null && (list as readonly string[]).includes(value) ? (value as T) : null;
}

/** `platform` column: lowercased; anything outside the enum (or missing) becomes "unknown". */
export function normalizePlatform(value: string | null | undefined): Platform {
  return inList(PLATFORMS, normalizeEnumString(value)) ?? "unknown";
}

/** `os_name` column: lowercased free text, null when missing. */
export function normalizeOsName(value: string | null | undefined): string | null {
  return normalizeEnumString(value);
}

/** `event_kind` column: lowercased; null when the value is not one of `EVENT_KINDS`. */
export function normalizeEventKind(value: string | null | undefined): EventKind | null {
  return inList(EVENT_KINDS, normalizeEnumString(value));
}

/** `source_protocol` column: lowercased; null when the value is not one of `SOURCE_PROTOCOLS`. */
export function normalizeSourceProtocol(value: string | null | undefined): SourceProtocol | null {
  return inList(SOURCE_PROTOCOLS, normalizeEnumString(value));
}

/** Length in Unicode code points (what the brief's "characters" limits count). */
export function codePointLength(value: string): number {
  let length = 0;
  for (const _ of value) length++;
  return length;
}
