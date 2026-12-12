import { describe, expect, it } from "vitest";
import {
  CaptureRefused,
  LOCATION_KEYS,
  sanitizeRecord,
} from "../services/mixpanel/record-scratch-fixture.ts";

const SECRET = "scratch-secret-QQQQQQQQQQQQ";

describe("Mixpanel scratch fixture recorder sanitizer", () => {
  it("replaces location keys with typed placeholders and reports them", () => {
    const { record, replaced } = sanitizeRecord(
      {
        event: "e",
        properties: { mp_country_code: "KR", $city: "Seoul", $region: "Seoul", plan: "pro" },
      },
      "properties",
      [SECRET],
    );
    expect(replaced.sort()).toEqual(["$city", "$region", "mp_country_code"]);
    expect(record.properties).toEqual({
      mp_country_code: "ZZ",
      $city: "Synthetic",
      $region: "Synthetic",
      plan: "pro",
    });
    expect(LOCATION_KEYS).toContain("$timezone");
  });

  it("refuses a record that still holds a credential or an IP address", () => {
    expect(() =>
      sanitizeRecord({ $properties: { note: `x ${SECRET}` } }, "$properties", [SECRET]),
    ).toThrow(CaptureRefused);
    expect(() =>
      sanitizeRecord({ properties: { $ip: "203.0.113.7" } }, "properties", [SECRET]),
    ).toThrow(CaptureRefused);
    expect(() =>
      sanitizeRecord({ properties: { addr: "2001:db8::1" } }, "properties", [SECRET]),
    ).toThrow(CaptureRefused);
    expect(() =>
      sanitizeRecord({ properties: { at: "2026-12-12T02:35:00" } }, "properties", [SECRET]),
    ).not.toThrow();
  });
});
