/**
 * Canonical JSON for hashing. Two inputs that parse to the same JSON value always give the same
 * string, whatever their key order or formatting:
 *
 * - Object keys are sorted by UTF-16 code unit (`Array.prototype.sort` default). Keys whose value
 *   is `undefined` are dropped, as in `JSON.stringify`.
 * - Arrays keep their order.
 * - No whitespace anywhere.
 * - Numbers use the ECMAScript shortest round-trip form (`JSON.stringify`), so `1`, `1.0` and
 *   `1e0` in the source all become `1`, and `-0` becomes `0`. Non-finite numbers become `null`.
 * - Strings use `JSON.stringify` escaping (lone surrogates come out as `\udXXX` escapes).
 *   No Unicode normalization is applied: "é" precomposed and decomposed hash differently.
 *
 * Throws TypeError for values JSON cannot hold (bigint, functions, symbols, non-plain objects).
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      return Number.isFinite(value) ? JSON.stringify(value) : "null";
    case "object":
      break;
    default:
      throw new TypeError(`canonicalJson: unsupported ${typeof value}`);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError("canonicalJson: only plain objects are supported");
  }
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(record).sort()) {
    const item = record[key];
    if (item === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
  }
  return `{${parts.join(",")}}`;
}
