import { replaceInvalidCharacters } from "./strings.ts";
import { utf8 } from "./webcrypto.ts";

/**
 * Maximum nesting depth of a `properties` / `context` / `traits` object. The top-level object
 * is depth 1 and every nested object or array adds one, so `{"a":{"b":[1]}}` has depth 3.
 */
export const JSON_MAX_DEPTH = 32;

/**
 * Maximum UTF-8 size, in bytes, of one `properties` / `context` / `traits` value as JSON.
 * Exceeding it quarantines the event, which is data loss, so the limit is generous: SDK events
 * are 1-3 KB. The ingest send layer uses the same constant.
 */
export const JSON_MAX_BYTES = 256 * 1024;

/** Why a JSON field was quarantined. */
export type JsonQuarantineReason = "too_deep" | "too_large";

/** Result of `coerceJsonObject`. */
export type JsonObjectResult =
  | { readonly status: "ok"; readonly value: Record<string, unknown> }
  | { readonly status: "absent" }
  | { readonly status: "quarantine"; readonly reason: JsonQuarantineReason };

/** Optional overrides for the limits; defaults are `JSON_MAX_DEPTH` and `JSON_MAX_BYTES`. */
export interface JsonLimits {
  readonly maxDepth?: number | undefined;
  readonly maxBytes?: number | undefined;
}

const TOO_DEEP = Symbol("too_deep");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Copies a parsed JSON value, cleaning every string and key. `depth` is the depth this value
// would have if it is a container. Returns TOO_DEEP as soon as the limit is crossed.
function sanitize(value: unknown, depth: number, maxDepth: number): unknown {
  if (typeof value === "string") return replaceInvalidCharacters(value);
  if (typeof value !== "object" || value === null) return value;
  if (depth > maxDepth) return TOO_DEEP;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const clean = sanitize(item, depth + 1, maxDepth);
      if (clean === TOO_DEEP) return TOO_DEEP;
      out.push(clean);
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const clean = sanitize(item, depth + 1, maxDepth);
    if (clean === TOO_DEEP) return TOO_DEEP;
    // defineProperty, not assignment: a "__proto__" key from JSON.parse must stay a plain key.
    Object.defineProperty(out, replaceInvalidCharacters(key), {
      value: clean,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * Coerces a parsed JSON value into the object a `json` column requires.
 *
 * - null/undefined are `absent` (callers write `{}` for `properties`/`context`, null for `traits`).
 * - Plain objects pass; arrays and scalars are wrapped as `{"value": ...}`.
 * - Every string and key, at any depth, has lone surrogates and NUL replaced with U+FFFD.
 * - Depth beyond `maxDepth` or serialized size beyond `maxBytes` (counted after wrapping) is
 *   quarantined, never truncated.
 */
export function coerceJsonObject(value: unknown, limits: JsonLimits = {}): JsonObjectResult {
  if (value === null || value === undefined) return { status: "absent" };
  const maxDepth = limits.maxDepth ?? JSON_MAX_DEPTH;
  const maxBytes = limits.maxBytes ?? JSON_MAX_BYTES;
  const wrapped = isRecord(value) ? value : { value };
  const clean = sanitize(wrapped, 1, maxDepth);
  if (clean === TOO_DEEP) return { status: "quarantine", reason: "too_deep" };
  const record = clean as Record<string, unknown>;
  if (utf8(JSON.stringify(record)).length > maxBytes) {
    return { status: "quarantine", reason: "too_large" };
  }
  return { status: "ok", value: record };
}
