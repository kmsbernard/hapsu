/**
 * Key-path inference for list_property_keys: parses sampled JSON values in the Worker and
 * reports, per key path, the observed types, the Basin SQL getter to use, the approximate fill
 * rate and a few example values.
 *
 * PII rule for examples (types, getters and fill rates are always reported):
 *  1. Sensitive key: when any path segment names personal data or an identifier,
 *     no examples are shown for that key at all (`examples_redacted: "key"`). The segment is
 *     split into lowercase words (camelCase, snake_case, kebab-case, leading "$" dropped) and
 *     matched against SENSITIVE_WORDS (email, phone, address, ip, password, token, id, user,
 *     device, latitude, ...) or SENSITIVE_SEGMENTS (name, firstname, username, ...).
 *  2. traits column: every string example is replaced by "<redacted:traits>", because traits
 *     are user attributes by definition. Numbers and booleans are kept.
 *  3. Sensitive value: in any column, a string that looks like an email, phone number, IP
 *     address, card or account number (9+ digits), UUID, JWT or opaque token becomes
 *     "<redacted:KIND>"; an integer with 9 or more digits becomes "<redacted:number>"; a URL
 *     keeps scheme, host and path and loses its query and fragment.
 *  4. Remaining strings are cut to MAX_EXAMPLE_CHARS; arrays are shown as "[N items]" and
 *     objects as "{N keys}", never their contents.
 * The rule over-redacts on purpose: an agent needs a key's type far more than its values.
 */

import { isSqlSafe, sqlString } from "./sql-text.ts";

export type JsonType = "string" | "integer" | "float" | "boolean" | "array" | "object" | "null";
export type JsonColumn = "properties" | "traits" | "context";

export const MAX_DEPTH = 5;
export const MAX_KEYS = 300;
export const MAX_EXAMPLES = 3;
export const MAX_EXAMPLE_CHARS = 40;
/**
 * Only this much of a string is checked for URLs and PII. The regexes are quadratic on long
 * unbroken strings, and only the first MAX_EXAMPLE_CHARS characters are ever shown.
 */
const MAX_INSPECTED_CHARS = 1024;

const GETTERS: Partial<Record<JsonType, string>> = {
  string: "json_get_str",
  integer: "json_get_int",
  float: "json_get_float",
  boolean: "json_get_bool",
};

export interface KeyReport {
  readonly key: string;
  readonly path: readonly string[];
  /** "string:120,integer:3": observed non-missing types with counts, most frequent first. */
  readonly types: string;
  /** Getter call to copy, or null when no scalar getter fits (arrays, objects, only nulls). */
  readonly getter: string | null;
  /** Share of sampled rows where the key holds a non-null value, 0-1. */
  readonly fill_rate: number;
  readonly examples: readonly unknown[];
  readonly examples_redacted: "key" | null;
}

export interface Inference {
  readonly keys: readonly KeyReport[];
  readonly sampledRows: number;
  /** Rows whose value was not a JSON object (unparseable or another JSON type). */
  readonly unparseableRows: number;
  /** Rows where the column was NULL (traits is nullable). */
  readonly nullRows: number;
  /** True when more than MAX_KEYS distinct paths were seen; the rest are not reported. */
  readonly keyLimitReached: boolean;
}

interface Stats {
  readonly path: string[];
  readonly types: Map<JsonType, number>;
  filled: number;
  readonly examples: Set<string>;
  readonly exampleValues: unknown[];
  readonly sensitiveKey: boolean;
}

export function inferKeys(values: readonly unknown[], column: JsonColumn): Inference {
  const stats = new Map<string, Stats>();
  let unparseable = 0;
  let nulls = 0;
  let objects = 0;
  let limitReached = false;

  const visit = (path: string[], value: unknown, depth: number): void => {
    const type = jsonType(value);
    if (type === "object" && depth < MAX_DEPTH) {
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length > 0) {
        for (const [k, v] of entries) visit([...path, k], v, depth + 1);
        return;
      }
    }
    const id = JSON.stringify(path);
    let s = stats.get(id);
    if (!s) {
      if (stats.size >= MAX_KEYS) {
        limitReached = true;
        return;
      }
      s = {
        path,
        types: new Map(),
        filled: 0,
        examples: new Set(),
        exampleValues: [],
        sensitiveKey: isSensitivePath(path),
      };
      stats.set(id, s);
    }
    s.types.set(type, (s.types.get(type) ?? 0) + 1);
    if (type === "null") return;
    s.filled++;
    if (!s.sensitiveKey && s.exampleValues.length < MAX_EXAMPLES) {
      const shown = exampleValue(value, type, column);
      const keyOf = JSON.stringify(shown);
      if (!s.examples.has(keyOf)) {
        s.examples.add(keyOf);
        s.exampleValues.push(shown);
      }
    }
  };

  for (const raw of values) {
    if (raw === null || raw === undefined) {
      nulls++;
      continue;
    }
    let parsed: unknown = raw;
    if (typeof raw === "string") {
      try {
        parsed = JSON.parse(raw);
      } catch {
        unparseable++;
        continue;
      }
    }
    if (jsonType(parsed) !== "object") {
      unparseable++;
      continue;
    }
    objects++;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) visit([k], v, 1);
  }

  const keys = [...stats.values()]
    .map((s): KeyReport => {
      const ranked = [...s.types.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      return {
        key: s.path.join("."),
        path: s.path,
        types: ranked.map(([t, n]) => `${t}:${n}`).join(","),
        getter: getterCall(column, s.path, s.types),
        fill_rate: objects === 0 ? 0 : Math.round((s.filled / objects) * 1000) / 1000,
        examples: s.exampleValues,
        examples_redacted: s.sensitiveKey ? "key" : null,
      };
    })
    .sort((a, b) => b.fill_rate - a.fill_rate || a.key.localeCompare(b.key));

  return {
    keys,
    sampledRows: values.length,
    unparseableRows: unparseable,
    nullRows: nulls,
    keyLimitReached: limitReached,
  };
}

export function jsonType(value: unknown): JsonType {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "float";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return "object";
  return "null";
}

/**
 * The getter for the key's scalar type. Integers and floats together read as float. Mixed
 * scalar types take the most frequent one; `types` shows the mix so the caller can see it.
 */
function getterCall(column: JsonColumn, path: readonly string[], types: Map<JsonType, number>) {
  const counts = new Map(types);
  counts.delete("null");
  if (counts.has("integer") && counts.has("float")) {
    counts.set("float", (counts.get("float") ?? 0) + (counts.get("integer") ?? 0));
    counts.delete("integer");
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  const fn = top ? GETTERS[top[0]] : undefined;
  if (!fn || !path.every(isSqlSafe)) return null;
  return `${fn}(${column}, ${path.map(sqlString).join(", ")})`;
}

// --- PII ---------------------------------------------------------------------------------------

const SENSITIVE_WORDS = new Set([
  "email",
  "mail",
  "phone",
  "mobile",
  "tel",
  "msisdn",
  "address",
  "street",
  "zip",
  "postal",
  "postcode",
  "city",
  "ip",
  "ipv4",
  "ipv6",
  "ssn",
  "passport",
  "password",
  "passwd",
  "pwd",
  "secret",
  "token",
  "auth",
  "authorization",
  "cookie",
  "session",
  "birthday",
  "birthdate",
  "dob",
  "card",
  "cvv",
  "iban",
  "account",
  "lat",
  "latitude",
  "lng",
  "lon",
  "longitude",
  "user",
  "username",
  "anonymous",
  "distinct",
  "device",
  "advertising",
  "idfa",
  "idfv",
  "gaid",
  "adid",
  "id",
  "uuid",
]);

const SENSITIVE_SEGMENTS = new Set([
  "name",
  "firstname",
  "lastname",
  "fullname",
  "givenname",
  "familyname",
  "middlename",
  "displayname",
  "nickname",
  "surname",
]);

/** Lowercase words of a key segment: "$userEmail" -> ["user", "email"]. */
export function keyWords(segment: string): string[] {
  return (
    segment
      .replace(/^\$+/, "")
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      // One capital, not [A-Z]+: the split is the same, and a long all-caps key stays linear.
      .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 0)
  );
}

export function isSensitiveKey(segment: string): boolean {
  const words = keyWords(segment);
  if (words.some((w) => SENSITIVE_WORDS.has(w))) return true;
  return SENSITIVE_SEGMENTS.has(words.join(""));
}

// Exact non-personal context paths only; a sensitive ancestor or extra descendant still wins.
const SAFE_PATHS = new Set([
  "device.model",
  "device.manufacturer",
  "device.type",
  "hapsu.device_class",
  "os.name",
  "app.name",
  "library.name",
]);

function isSensitivePath(path: readonly string[]): boolean {
  return !(path.length === 2 && SAFE_PATHS.has(path.join("."))) && path.some(isSensitiveKey);
}

/** The KIND of sensitive data a string looks like, or null. */
export function sensitiveValueKind(value: string): string | null {
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(value)) return "email";
  if (/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(value)) return "jwt";
  if (/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(value))
    return "uuid";
  if (/\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(value)) return "ip";
  const v6 = /\b(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}\b/i.exec(value);
  // Clock times ("10:00:00") look like IPv6 too; real IPv6 has a hex letter or "::".
  if (v6 && (/[a-f]/i.test(v6[0]) || v6[0].includes("::"))) return "ip";
  // Card, account and most phone numbers: 9 or more digits with optional single separators.
  if (/\d(?:[\s.-]?\d){8,}/.test(value)) return "number";
  // Short phone numbers: the whole value is 7-8 digits with phone punctuation or a leading +.
  const digits = value.replace(/\D/g, "").length;
  if (/^\+?[\d\s().-]+$/.test(value) && digits >= 7 && /[+\s().-]/.test(value)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return "phone";
  }
  // Opaque tokens and keys: one long run of token characters mixing letters and digits.
  if (/^[A-Za-z0-9_+/=-]{24,}$/.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value)) {
    return "token";
  }
  return null;
}

function exampleValue(value: unknown, type: JsonType, column: JsonColumn): unknown {
  switch (type) {
    case "array":
      return `[${(value as unknown[]).length} items]`;
    case "object":
      return `{${Object.keys(value as object).length} keys}`;
    case "integer":
      return Math.abs(value as number) >= 1e8 ? "<redacted:number>" : value;
    case "string": {
      if (column === "traits") return "<redacted:traits>";
      let s = (value as string).slice(0, MAX_INSPECTED_CHARS);
      const url = /^([a-z][a-z0-9+.-]*:\/\/[^/?#\s]*[^?#\s]*)[?#]/i.exec(s);
      if (url?.[1]) s = `${url[1]}?…`;
      const kind = sensitiveValueKind(s);
      if (kind) return `<redacted:${kind}>`;
      return s.length > MAX_EXAMPLE_CHARS ? `${s.slice(0, MAX_EXAMPLE_CHARS)}…` : s;
    }
    default:
      return value;
  }
}
