import { describe, expect, it } from "vitest";
import {
  cleanString,
  EVENT_KINDS,
  hasInvalidCharacters,
  normalizeEventKind,
  normalizeOsName,
  normalizePlatform,
  normalizeSourceProtocol,
  PLATFORMS,
  replaceInvalidCharacters,
  SOURCE_PROTOCOLS,
} from "../src/index.ts";

describe("cleanString", () => {
  it.each([
    ["empty string → null", "", null],
    ["null → null", null, null],
    ["undefined → null", undefined, null],
    ["plain text kept", "Home", "Home"],
    ["whitespace-only kept", "  ", "  "],
    ["surrounding whitespace kept", " a ", " a "],
    ["valid surrogate pair kept", "😀", "😀"],
    ["lone high surrogate replaced", "a\ud800b", "a�b"],
    ["lone low surrogate replaced", "a\udc00b", "a�b"],
    ["reversed pair replaced twice", "\udc00\ud800", "��"],
    ["trailing high surrogate replaced", "a\ud83d", "a�"],
    ["NUL replaced", "a\u0000b", "a�b"],
    ["existing U+FFFD kept", "a�b", "a�b"],
    ["other control characters kept", "a\tb\n", "a\tb\n"],
  ] as const)("%s", (_name, input, expected) => {
    expect(cleanString(input)).toBe(expected);
  });

  it("hasInvalidCharacters agrees with replaceInvalidCharacters", () => {
    for (const s of ["ok", "😀", "a\ud800", "\udc00", "a\u0000", ""]) {
      expect(hasInvalidCharacters(s)).toBe(replaceInvalidCharacters(s) !== s);
    }
  });
});

describe("enum normalization", () => {
  it("reads the enums from @hapsu/schema", () => {
    expect(PLATFORMS).toEqual(["ios", "android", "web", "server", "unknown"]);
    expect(EVENT_KINDS).toEqual(["track", "screen", "page", "identify", "group", "alias"]);
    expect(SOURCE_PROTOCOLS).toEqual(["segment", "posthog", "mixpanel", "revenuecat"]);
  });

  it.each([
    ["iOS", "ios"],
    ["ANDROID", "android"],
    [" Web ", "web"],
    ["server", "server"],
    ["Unknown", "unknown"],
    ["windows", "unknown"],
    ["", "unknown"],
    [null, "unknown"],
    [undefined, "unknown"],
  ] as const)("platform %j → %j", (input, expected) => {
    expect(normalizePlatform(input)).toBe(expected);
  });

  it.each([
    ["iOS", "ios"],
    ["Android", "android"],
    ["iPadOS", "ipados"],
    [" Mac OS X ", "mac os x"],
    ["", null],
    ["  ", null],
    [null, null],
  ] as const)("os_name %j → %j", (input, expected) => {
    expect(normalizeOsName(input)).toBe(expected);
  });

  it.each([
    ["Track", "track"],
    ["SCREEN", "screen"],
    ["page", "page"],
    ["Identify", "identify"],
    ["group", "group"],
    ["ALIAS", "alias"],
    ["$identify", null],
    ["", null],
    [null, null],
  ] as const)("event_kind %j → %j", (input, expected) => {
    expect(normalizeEventKind(input)).toBe(expected);
  });

  it.each([
    ["Segment", "segment"],
    ["POSTHOG", "posthog"],
    ["Mixpanel", "mixpanel"],
    ["RevenueCat", "revenuecat"],
    ["amplitude", null],
    [undefined, null],
  ] as const)("source_protocol %j → %j", (input, expected) => {
    expect(normalizeSourceProtocol(input)).toBe(expected);
  });
});
