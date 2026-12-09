import { describe, expect, it } from "vitest";
import {
  capUiString,
  fitUiArray,
  MAX_UI_META_BYTES,
  MAX_UI_VALUE_CHARS,
  UI_META_VERSION,
  utf8ByteLength,
} from "../../src/tools/ui-meta.ts";

describe("ui-meta caps", () => {
  it("caps single strings past 32 KB with omitted-character count", () => {
    const ok = capUiString("hello");
    expect(ok).toEqual({ text: "hello", truncated: false });

    const big = "a".repeat(MAX_UI_VALUE_CHARS + 500);
    const capped = capUiString(big);
    expect(capped.truncated).toBe(true);
    expect(capped.text).toContain("[+500 chars]");
    expect(capped.text.length).toBeLessThan(big.length);
  });

  it("fits large arrays strictly within the 512 KB budget", () => {
    const items = Array.from({ length: 100 }, (_, i) => ({
      idx: i,
      blob: "x".repeat(10_000),
    }));
    const fitted = fitUiArray(items, (slice, truncated) => ({
      v: UI_META_VERSION,
      items: slice,
      ui_truncated: truncated,
    }));
    expect(fitted.ui_truncated).toBe(true);
    expect((fitted.items as unknown[]).length).toBeGreaterThan(30);
    expect((fitted.items as unknown[]).length).toBeLessThan(60);
    expect(utf8ByteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(MAX_UI_META_BYTES);
  });

  it("never exceeds maxBytes even if the empty base envelope is oversized", () => {
    const hugeBase = "z".repeat(4000);
    const fitted = fitUiArray(
      [1, 2, 3],
      (slice, truncated) => ({
        v: UI_META_VERSION,
        hugeBase,
        items: slice,
        ui_truncated: truncated,
      }),
      1024,
    );
    expect(fitted).toMatchObject({
      v: UI_META_VERSION,
      ui_truncated: true,
      ui_budget_exceeded: true,
    });
    expect(utf8ByteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(1024);
  });
});
