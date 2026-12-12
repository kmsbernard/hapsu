import { describe, expect, it } from "vitest";
import {
  ID_MAX_LENGTH,
  type IdQuarantineReason,
  isMeaninglessId,
  isSharedDistinctId,
  MEANINGLESS_IDS,
  MIXPANEL_EXEMPT_ID,
  normalizeId,
  POSTHOG_COOKIELESS_ID,
  SHARED_DISTINCT_IDS,
} from "../src/index.ts";

describe("normalizeId", () => {
  const ok: [string, unknown, string][] = [
    ["plain string", "user_1", "user_1"],
    ["case preserved", "UsEr_1", "UsEr_1"],
    ["leading zeros preserved", "007", "007"],
    ["surrounding whitespace preserved", " u1 ", " u1 "],
    ["number", 123, "123"],
    ["zero", 0, "0"],
    ["negative zero", -0, "0"],
    ["negative integer", -42, "-42"],
    ["max safe integer", Number.MAX_SAFE_INTEGER, "9007199254740991"],
    ["min safe integer", Number.MIN_SAFE_INTEGER, "-9007199254740991"],
    ["exactly 200 code points", "a".repeat(200), "a".repeat(200)],
    ["200 astral code points", "😀".repeat(200), "😀".repeat(200)],
    ["non-ASCII", "사용자-1", "사용자-1"],
    ["the string 'null' (only identity edges filter it)", "null", "null"],
  ];
  it.each(ok)("ok: %s", (_name, input, value) => {
    expect(normalizeId(input)).toEqual({ status: "ok", value });
  });

  it.each([undefined, null, ""])("absent: %j", (input) => {
    expect(normalizeId(input)).toEqual({ status: "absent" });
  });

  const quarantine: [string, unknown, IdQuarantineReason][] = [
    ["unsafe integer (2^53)", 2 ** 53, "unsafe_integer"],
    ["unsafe integer from JSON", JSON.parse("12345678901234567890"), "unsafe_integer"],
    ["negative unsafe integer", -(2 ** 53), "unsafe_integer"],
    ["fraction", 1.5, "non_integer_number"],
    ["NaN", Number.NaN, "non_integer_number"],
    ["Infinity", Number.POSITIVE_INFINITY, "non_integer_number"],
    ["object", { id: 1 }, "not_scalar"],
    ["empty object", {}, "not_scalar"],
    ["array", ["u1"], "not_scalar"],
    ["empty array", [], "not_scalar"],
    ["boolean true", true, "unsupported_type"],
    ["boolean false", false, "unsupported_type"],
    ["bigint", 10n, "unsupported_type"],
    ["single space", " ", "blank"],
    ["tabs and newlines", "\t\n ", "blank"],
    ["non-breaking and ideographic spaces", " 　", "blank"],
    ["201 code points (never truncated)", "a".repeat(ID_MAX_LENGTH + 1), "too_long"],
    ["201 astral code points", "😀".repeat(ID_MAX_LENGTH + 1), "too_long"],
    ["lone high surrogate", "u\ud800", "invalid_characters"],
    ["lone low surrogate", "\udc00u", "invalid_characters"],
    ["NUL", "u\u00001", "invalid_characters"],
  ];
  it.each(quarantine)("quarantine: %s", (_name, input, reason) => {
    expect(normalizeId(input)).toEqual({ status: "quarantine", reason });
  });
});

describe("isMeaninglessId", () => {
  it.each(MEANINGLESS_IDS.map((id) => [id]))("listed: %j", (id) => {
    expect(isMeaninglessId(id)).toBe(true);
  });
  it.each([
    ["anonymous"],
    ["guest"],
    ["distinct_id"],
    ["undefined"],
    ["null"],
    ["true"],
    ["false"],
    ["0"],
    ["[object Object]"],
    ["NaN"],
    ["None"],
    [""],
  ])("brief entry %j is covered", (id) => {
    expect(isMeaninglessId(id)).toBe(true);
  });
  it.each([["NULL"], ["Undefined"], ["nan"], ["none"], ["GUEST"], [" null "], ["   "], ["\t"]])(
    "case and whitespace variants: %j",
    (id) => {
      expect(isMeaninglessId(id)).toBe(true);
    },
  );
  it.each([null, undefined])("missing: %j", (id) => {
    expect(isMeaninglessId(id)).toBe(true);
  });
  it.each([["u1"], ["00"], ["anonymous-123"], ["guest_7"], ["nullable"], ["1"]])(
    "real ID: %j",
    (id) => {
      expect(isMeaninglessId(id)).toBe(false);
    },
  );
});

describe("isSharedDistinctId (#252)", () => {
  it("lists the PostHog cookieless sentinel and the Mixpanel exempt constant", () => {
    expect(POSTHOG_COOKIELESS_ID).toBe("$posthog_cookieless");
    expect(MIXPANEL_EXEMPT_ID).toBe("$mp_exempt");
    expect(SHARED_DISTINCT_IDS).toEqual(["$posthog_cookieless", "$mp_exempt"]);
  });

  it.each(["$posthog_cookieless", "$mp_exempt"])("%s is shared", (id) => {
    expect(isSharedDistinctId(id)).toBe(true);
  });

  // IDs are stored exactly, so only the exact value is shared.
  it.each([
    "$POSTHOG_COOKIELESS",
    " $posthog_cookieless",
    "$mp_exempt ",
    "$device:$mp_exempt",
    "guest",
    "",
    null,
    undefined,
  ])("%j is not shared", (id) => {
    expect(isSharedDistinctId(id)).toBe(false);
  });
});
