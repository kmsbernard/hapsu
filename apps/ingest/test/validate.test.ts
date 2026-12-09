// spec: 6.7.requirements
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "../src/pipeline/limits.ts";
import { checkRow } from "../src/pipeline/validate.ts";
import { edgeRow, eventRow, utf8 } from "./helpers.ts";

function nested(depth: number): Record<string, unknown> {
  // depth 1 is the column's own object.
  let value: Record<string, unknown> = {};
  for (let i = 1; i < depth; i++) value = { child: value };
  return value;
}

describe("checkRow", () => {
  it("accepts a valid row and measures its UTF-8 JSON bytes", () => {
    const row = eventRow({ properties: { 상품: "커피" } });
    expect(checkRow("events", row, DEFAULT_LIMITS)).toEqual({
      ok: true,
      bytes: utf8(JSON.stringify(row)),
    });
    expect(checkRow("identity_edges", edgeRow(), DEFAULT_LIMITS).ok).toBe(true);
  });

  it.each([
    ["missing required column", { ...eventRow(), event_id: undefined }],
    ["value outside the enum", eventRow({ platform: "PlayStation" as never })],
    ["unknown key", { ...eventRow(), raw: "{}" }],
    ["JSON column that is an array", eventRow({ properties: [1, 2] as never })],
    ["non-UTC timestamp", eventRow({ occurred_at: "2026-11-29T09:00:00+09:00" })],
    ["int32 overflow", eventRow({ normalization_version: 2 ** 31 })],
  ])("quarantines a schema violation: %s", (_name, row) => {
    const check = checkRow("events", row, DEFAULT_LIMITS);
    expect(check).toMatchObject({ ok: false, reason: "schema_invalid" });
  });

  it("quarantines an invalid edge", () => {
    const check = checkRow(
      "identity_edges",
      edgeRow({ edge_type: "merge" as never }),
      DEFAULT_LIMITS,
    );
    expect(check).toMatchObject({
      ok: false,
      reason: "schema_invalid",
      detail: "edge_type: invalid_value",
    });
  });

  it("names fields in detail but never values", () => {
    const check = checkRow("events", eventRow({ distinct_id: 12345 as never }), DEFAULT_LIMITS);
    expect(check).toMatchObject({ ok: false, detail: "distinct_id: invalid_type" });
    expect(JSON.stringify(check)).not.toContain("12345");
  });

  it("enforces JSON depth with the column object as depth 1", () => {
    const limit = DEFAULT_LIMITS.maxJsonDepth;
    expect(checkRow("events", eventRow({ context: nested(limit) }), DEFAULT_LIMITS).ok).toBe(true);
    expect(checkRow("events", eventRow({ context: nested(limit + 1) }), DEFAULT_LIMITS)).toEqual({
      ok: false,
      reason: "json_too_deep",
      detail: "context",
    });
  });

  it("counts arrays toward JSON depth and rejects cycles as too deep", () => {
    const limits = { ...DEFAULT_LIMITS, maxJsonDepth: 3 };
    expect(checkRow("events", eventRow({ properties: { a: [[1]] } }), limits).ok).toBe(true);
    expect(checkRow("events", eventRow({ properties: { a: [[[1]]] } }), limits)).toMatchObject({
      reason: "json_too_deep",
    });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(checkRow("events", eventRow({ traits: cyclic }), limits)).toMatchObject({
      reason: "json_too_deep",
      detail: "traits",
    });
  });

  it("limits each JSON column in bytes, not characters", () => {
    const max = DEFAULT_LIMITS.maxJsonColumnBytes;
    // 3-byte characters: well under the limit in length, over it in bytes.
    const text = "가".repeat(Math.ceil(max / 3));
    expect(text.length).toBeLessThan(max);
    expect(checkRow("events", eventRow({ properties: { text } }), DEFAULT_LIMITS)).toEqual({
      ok: false,
      reason: "json_too_large",
      detail: "properties",
    });
    // Just under: {"text":"..."} is 11 bytes of framing.
    const fits = "a".repeat(max - 11);
    expect(checkRow("events", eventRow({ properties: { text: fits } }), DEFAULT_LIMITS).ok).toBe(
      true,
    );
    expect(
      checkRow("events", eventRow({ properties: { text: `${fits}a` } }), DEFAULT_LIMITS),
    ).toMatchObject({ reason: "json_too_large" });
  });

  it("quarantines a row JSON.stringify cannot serialize", () => {
    const row = eventRow({ properties: { amount: 10n } });
    expect(checkRow("events", row, DEFAULT_LIMITS)).toEqual({
      ok: false,
      reason: "unserializable",
      detail: "properties",
    });
  });

  it("limits the whole row in bytes", () => {
    // event_name has no column limit of its own; 3-byte characters push the row past 1 MB.
    const name = "가".repeat(Math.ceil(DEFAULT_LIMITS.maxRowBytes / 3));
    expect(name.length).toBeLessThan(DEFAULT_LIMITS.maxRowBytes);
    expect(checkRow("events", eventRow({ event_name: name }), DEFAULT_LIMITS)).toEqual({
      ok: false,
      reason: "row_too_large",
      detail: "(row)",
    });
    const limits = { ...DEFAULT_LIMITS, maxRowBytes: utf8(JSON.stringify(eventRow())) };
    expect(checkRow("events", eventRow(), limits).ok).toBe(true);
    expect(checkRow("events", eventRow({ event_id: "evt-10" }), limits)).toMatchObject({
      reason: "row_too_large",
    });
  });
});
