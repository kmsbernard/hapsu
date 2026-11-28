import { isMeaninglessId } from "@hapsu/core";
import { describe, expect, it } from "vitest";
import { chunkBySize, jsonArrayBytes } from "../src/pipeline/chunk.ts";
import { edgeDiscardReason } from "../src/pipeline/edges.ts";
import { resolveLimits } from "../src/pipeline/limits.ts";
import { LruSet } from "../src/pipeline/lru.ts";
import { edgeRow, utf8 } from "./helpers.ts";

describe("jsonArrayBytes", () => {
  it("matches the UTF-8 size of the serialized array", () => {
    const items = [{ a: "가나" }, { b: 1 }, { c: "😀" }];
    const sizes = items.map((i) => utf8(JSON.stringify(i)));
    expect(jsonArrayBytes(sizes)).toBe(utf8(JSON.stringify(items)));
    expect(jsonArrayBytes([])).toBe(utf8("[]"));
  });
});

describe("chunkBySize", () => {
  const items = (sizes: number[]) => sizes.map((bytes, id) => ({ id, bytes }));

  it("fills a chunk up to exactly the limit and starts a new one one byte later", () => {
    // [10,10,10] -> 2 + 30 + 2 = 34 bytes.
    expect(chunkBySize(items([10, 10, 10]), 34).map((c) => c.map((i) => i.id))).toEqual([
      [0, 1, 2],
    ]);
    expect(chunkBySize(items([10, 10, 10]), 33).map((c) => c.map((i) => i.id))).toEqual([
      [0, 1],
      [2],
    ]);
  });

  it("keeps input order and never exceeds the limit", () => {
    const sizes = [5, 40, 3, 3, 30, 1, 47, 2];
    const chunks = chunkBySize(items(sizes), 50);
    expect(chunks.flat().map((i) => i.id)).toEqual(sizes.map((_, i) => i));
    for (const chunk of chunks) {
      expect(jsonArrayBytes(chunk.map((i) => i.bytes))).toBeLessThanOrEqual(50);
    }
  });

  it("returns no chunks for no items and rejects an item that cannot fit", () => {
    expect(chunkBySize([], 10)).toEqual([]);
    expect(() => chunkBySize(items([9]), 10)).toThrow(RangeError);
  });
});

describe("resolveLimits", () => {
  it("rejects a row limit that would not fit a send", () => {
    expect(() => resolveLimits({ maxSendBytes: 100, maxRowBytes: 99 })).toThrow(RangeError);
    expect(() => resolveLimits({ maxJsonDepth: 0 })).toThrow(RangeError);
    expect(resolveLimits({ maxSendBytes: 100, maxRowBytes: 98 }).maxRowBytes).toBe(98);
  });
});

describe("LruSet", () => {
  it("evicts the least recently used key", () => {
    const lru = new LruSet(2);
    lru.add("a");
    lru.add("b");
    lru.add("c");
    expect(lru.size).toBe(2);
    expect(lru.has("a")).toBe(false);
    expect(lru.has("b")).toBe(true);
    expect(lru.has("c")).toBe(true);
  });

  it("treats a hit as a use", () => {
    const lru = new LruSet(2);
    lru.add("a");
    lru.add("b");
    expect(lru.has("a")).toBe(true);
    lru.add("c");
    expect(lru.has("b")).toBe(false);
    expect(lru.has("a")).toBe(true);
  });

  it("rejects a non-positive capacity", () => {
    expect(() => new LruSet(0)).toThrow(RangeError);
  });
});

describe("edge discard filter", () => {
  it("discards self references", () => {
    expect(edgeDiscardReason(edgeRow({ from_id: "u1", to_id: "u1" }))).toBe("self_reference");
    // IDs are case-sensitive, so these are different IDs.
    expect(edgeDiscardReason(edgeRow({ from_id: "U1", to_id: "u1" }))).toBeNull();
  });

  it.each([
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
  ])("discards the brief's placeholder ID %j on either side", (id) => {
    expect(isMeaninglessId(id)).toBe(true);
    expect(edgeDiscardReason(edgeRow({ from_id: id, to_id: "user-1" }))).toBe("placeholder_id");
    expect(edgeDiscardReason(edgeRow({ from_id: "anon-1", to_id: id }))).toBe("placeholder_id");
  });

  it("matches placeholders ignoring case and surrounding whitespace", () => {
    expect(isMeaninglessId("  UNDEFINED ")).toBe(true);
    expect(isMeaninglessId("   ")).toBe(true);
    expect(isMeaninglessId("null-user")).toBe(false);
    expect(isMeaninglessId("00")).toBe(false);
  });

  it("passes a normal edge", () => {
    expect(edgeDiscardReason(edgeRow())).toBeNull();
  });
});
