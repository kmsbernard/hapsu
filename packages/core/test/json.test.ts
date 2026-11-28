import { describe, expect, it } from "vitest";
import { coerceJsonObject, JSON_MAX_BYTES, JSON_MAX_DEPTH } from "../src/index.ts";

// An object nested `depth` levels deep: nest(1) = {"a":1}, nest(2) = {"a":{"a":1}}.
function nest(depth: number): Record<string, unknown> {
  let value: unknown = 1;
  for (let i = 0; i < depth; i++) value = { a: value };
  return value as Record<string, unknown>;
}

describe("coerceJsonObject", () => {
  it("passes a plain object through", () => {
    expect(coerceJsonObject({ a: 1, b: { c: [1, "x"] } })).toEqual({
      status: "ok",
      value: { a: 1, b: { c: [1, "x"] } },
    });
  });

  it.each([
    ["array", [1, 2]],
    ["string", "hello"],
    ["number", 42],
    ["boolean", false],
    ["empty string", ""],
    ["empty array", []],
  ])("wraps %s as {value: ...}", (_name, input) => {
    expect(coerceJsonObject(input)).toEqual({ status: "ok", value: { value: input } });
  });

  it.each([null, undefined])("treats %j as absent", (input) => {
    expect(coerceJsonObject(input)).toEqual({ status: "absent" });
  });

  it("keeps an empty object", () => {
    expect(coerceJsonObject({})).toEqual({ status: "ok", value: {} });
  });

  it("replaces lone surrogates and NUL in nested values and keys", () => {
    const result = coerceJsonObject({ "k\u0000": ["a\ud800", { b: "\udc00" }], ok: "😀" });
    expect(result).toEqual({
      status: "ok",
      value: { "k�": ["a�", { b: "�" }], ok: "😀" },
    });
  });

  it("keeps a __proto__ key from JSON.parse as data", () => {
    const result = coerceJsonObject(JSON.parse('{"__proto__": {"polluted": true}, "a": 1}'));
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(Object.getPrototypeOf(result.value)).toBe(Object.prototype);
    expect(Object.keys(result.value)).toEqual(["__proto__", "a"]);
    expect(JSON.stringify(result.value)).toBe('{"__proto__":{"polluted":true},"a":1}');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("does not mutate its input", () => {
    const input = { a: "x\u0000" };
    coerceJsonObject(input);
    expect(input).toEqual({ a: "x\u0000" });
  });

  describe("depth limit", () => {
    it(`accepts exactly ${JSON_MAX_DEPTH} levels`, () => {
      expect(coerceJsonObject(nest(JSON_MAX_DEPTH)).status).toBe("ok");
    });
    it(`quarantines ${JSON_MAX_DEPTH + 1} levels`, () => {
      expect(coerceJsonObject(nest(JSON_MAX_DEPTH + 1))).toEqual({
        status: "quarantine",
        reason: "too_deep",
      });
    });
    it("counts arrays as levels", () => {
      expect(coerceJsonObject({ a: [[1]] }, { maxDepth: 3 }).status).toBe("ok");
      expect(coerceJsonObject({ a: [[[1]]] }, { maxDepth: 3 }).status).toBe("quarantine");
    });
    it("counts the {value} wrapper as a level", () => {
      expect(coerceJsonObject([[1]], { maxDepth: 3 }).status).toBe("ok");
      expect(coerceJsonObject([[[1]]], { maxDepth: 3 }).status).toBe("quarantine");
    });
    it("does not count scalars as levels", () => {
      expect(coerceJsonObject({ a: "x" }, { maxDepth: 1 }).status).toBe("ok");
    });
    it("handles adversarially deep input without a stack overflow", () => {
      expect(coerceJsonObject(nest(100_000)).status).toBe("quarantine");
    });
  });

  describe("size limit", () => {
    // {"value":"xxx..."} is 12 bytes plus the string.
    it(`accepts exactly ${JSON_MAX_BYTES} serialized bytes`, () => {
      const result = coerceJsonObject({ value: "x".repeat(JSON_MAX_BYTES - 12) });
      expect(result.status).toBe("ok");
    });
    it("quarantines one byte more", () => {
      expect(coerceJsonObject({ value: "x".repeat(JSON_MAX_BYTES - 11) })).toEqual({
        status: "quarantine",
        reason: "too_large",
      });
    });
    it("counts UTF-8 bytes, not characters", () => {
      // "가" is 3 bytes in UTF-8.
      expect(coerceJsonObject({ value: "가".repeat(4) }, { maxBytes: 24 }).status).toBe("ok");
      expect(coerceJsonObject({ value: "가".repeat(5) }, { maxBytes: 24 }).status).toBe(
        "quarantine",
      );
    });
    it("counts the {value} wrapper", () => {
      expect(coerceJsonObject("x".repeat(JSON_MAX_BYTES - 11)).status).toBe("quarantine");
    });
  });
});
