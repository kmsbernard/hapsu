/**
 * The only way a tool puts a caller-supplied value into SQL.
 *
 * Three layers, each enough on its own for the inputs it covers:
 *  1. Validation (Zod): strings may not contain backslashes or control characters and have a
 *     length cap; numbers are bounded integers; enumerations come from TABLES; the namespace is
 *     a plain identifier checked against IDENTIFIER.
 *  2. Rendering: strings become standard SQL literals with '' as the only escape, numbers are
 *     printed from safe integers, timestamps are formatted by us from a Date.
 *  3. The finished SQL still goes through guardSql (runGuardedQuery), whose tokenizer agrees
 *     with this rendering ('' only, backslash rejected), so a value that somehow escaped its
 *     literal would have to also produce a query the guard accepts.
 */

import { z } from "zod";

/** Unquoted SQL identifier that needs no quoting in the engine (lowercase, as Basin folds). */
export const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

// Backslash: some SQL dialects treat it as an escape and the guard rejects it outright.
// Control characters: never part of a real event name or ID, and they hide content in logs.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const FORBIDDEN_CHARS = /[\\\u0000-\u001f\u007f]/;

/** A string that will be rendered as a SQL literal. */
export function sqlValue(maxLength: number) {
  return z
    .string()
    .min(1, "must not be empty")
    .max(maxLength, `must be at most ${maxLength} characters`)
    .refine((s) => !FORBIDDEN_CHARS.test(s), {
      message:
        "must not contain backslashes or control characters (they cannot be expressed safely as a SQL literal here)",
    });
}

export class SqlValueError extends Error {
  override readonly name = "SqlValueError";
}

/** Renders a validated string as a SQL string literal. Throws on values validation forbids. */
export function sqlString(value: string): string {
  if (FORBIDDEN_CHARS.test(value)) {
    throw new SqlValueError("value contains a backslash or control character");
  }
  return `'${value.replaceAll("'", "''")}'`;
}

/** True when sqlString would accept the value (used for IDs read back from the engine). */
export function isSqlSafe(value: string): boolean {
  return !FORBIDDEN_CHARS.test(value);
}

export function sqlInteger(value: number): string {
  if (!Number.isSafeInteger(value)) throw new SqlValueError(`not a safe integer: ${value}`);
  return String(value);
}

/** Validates a namespace before it is spliced into a table name. */
export function qualifiedTable(namespace: string, table: string): string {
  if (!IDENTIFIER.test(namespace)) {
    throw new SqlValueError(`namespace must match ${IDENTIFIER.source}`);
  }
  if (!IDENTIFIER.test(table)) throw new SqlValueError(`table must match ${IDENTIFIER.source}`);
  return `${namespace}.${table}`;
}

/**
 * TIMESTAMP 'YYYY-MM-DD HH:MM:SS' in UTC, the literal form Day 0 ran against Basin SQL.
 * Seconds are dropped (set to 00) so the SQL is stable within a minute.
 */
export function sqlTimestamp(date: Date): string {
  if (Number.isNaN(date.getTime())) throw new SqlValueError("invalid date");
  return `TIMESTAMP '${formatUtcMinute(date)}'`;
}

export function formatUtcMinute(date: Date): string {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:MM:SS.sssZ
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}:00`;
}

/**
 * Exact UTC timestamp with six fractional digits, for cursor pagination (`before`). A Date stops
 * at milliseconds, so `subMillisMicros` (0-999) carries the microseconds below it.
 */
export function sqlTimestampMicros(date: Date, subMillisMicros = 0): string {
  if (Number.isNaN(date.getTime())) throw new SqlValueError("invalid date");
  if (!Number.isInteger(subMillisMicros) || subMillisMicros < 0 || subMillisMicros > 999) {
    throw new SqlValueError(`microseconds must be an integer from 0 to 999: ${subMillisMicros}`);
  }
  const iso = date.toISOString(); // YYYY-MM-DDTHH:MM:SS.sssZ
  const micros = String(subMillisMicros).padStart(3, "0");
  return `TIMESTAMP '${iso.slice(0, 10)} ${iso.slice(11, 23)}${micros}'`;
}

export const MINUTE_MS = 60_000;
export const DAY_MS = 86_400_000;

/** Start of the UTC day containing `date`. */
export function startOfUtcDay(date: Date): Date {
  return new Date(Math.floor(date.getTime() / DAY_MS) * DAY_MS);
}
