// spec: 6.2.mixpanel
// spec: 6.2.common.1
import { describe, expect, it } from "vitest";
import {
  bodyEncoding,
  type MixpanelRouteKind,
  parseMixpanelBody,
} from "../../../src/adapters/mixpanel/parse.ts";
import type { RequestInfo } from "../../../src/adapters/types.ts";

// biome-ignore lint/suspicious/noExportsInTest: the row checker reads this literal; no test file imports it
export const COVERED_ROWS = ["6.2.mixpanel#body", "6.2.mixpanel#write-key"] as const;

const enc = new TextEncoder();

function reqInfo(
  options: { path?: string; query?: string; headers?: Record<string, string> } = {},
): RequestInfo {
  return {
    method: "POST",
    path: options.path ?? "/track",
    query: new URLSearchParams(options.query ?? ""),
    headers: new Headers(options.headers ?? {}),
  };
}

function toBase64Utf8(text: string): string {
  const bytes = enc.encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

describe("Mixpanel bodyEncoding (spec 6.2.mixpanel)", () => {
  it("detects gzip and x-gzip Content-Encoding case-insensitively", () => {
    expect(bodyEncoding(reqInfo({ headers: { "content-encoding": "gzip" } }))).toBe("gzip");
    expect(bodyEncoding(reqInfo({ headers: { "content-encoding": " X-GZIP " } }))).toBe("gzip");
    expect(bodyEncoding(reqInfo({ headers: { "content-encoding": "identity" } }))).toBe("identity");
    expect(bodyEncoding(reqInfo())).toBe("identity");
  });
});

describe("Mixpanel body decoding by content (spec 6.2.mixpanel)", () => {
  const trackEvent = {
    event: "order_completed",
    properties: { token: "tok-1", distinct_id: "u1", note: "한글 😀" },
  };

  it("6.2.mixpanel#body decodes (1) direct JSON array or object with leading whitespace regardless of Content-Type", () => {
    const arr = parseMixpanelBody(
      "track",
      reqInfo({ headers: { "content-type": "text/plain" } }),
      enc.encode(`  \n ${JSON.stringify([trackEvent])}`),
    );
    expect(arr.ok).toBe(true);
    if (arr.ok) {
      expect(arr.writeKey).toBe("tok-1");
      expect(arr.payload.records).toHaveLength(1);
      expect(arr.payload.records[0]?.tokenStatus).toBe("ok");
      // Token is stripped from the record in parse.
      expect(JSON.stringify(arr.payload.records)).not.toContain("tok-1");
    }

    const single = parseMixpanelBody("track", reqInfo(), enc.encode(JSON.stringify(trackEvent)));
    expect(single.ok).toBe(true);
    if (single.ok) {
      expect(single.writeKey).toBe("tok-1");
      expect(single.payload.records).toHaveLength(1);
    }
  });

  it("decodes (2a) form-encoded plain JSON data= (Python & RN JS mode)", () => {
    const body = new URLSearchParams({
      data: JSON.stringify([trackEvent]),
      verbose: "1",
      ip: "0",
    }).toString();
    const res = parseMixpanelBody(
      "track",
      reqInfo({ headers: { "content-type": "application/x-www-form-urlencoded" } }),
      enc.encode(body),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.writeKey).toBe("tok-1");
      expect(res.payload.verbose).toBe(true);
      expect(res.payload.disableRequestGeo).toBe(true);
      expect(res.payload.records).toHaveLength(1);
    }
  });

  it("decodes (2b) form-encoded base64 UTF-8 JSON data= (Web sendBeacon text/plain & RN Android)", () => {
    const b64 = toBase64Utf8(JSON.stringify([trackEvent]));
    const body = new URLSearchParams({ data: b64 }).toString();
    const res = parseMixpanelBody(
      "track",
      reqInfo({
        query: "ip=1&verbose=1",
        headers: { "content-type": "text/plain" },
      }),
      enc.encode(body),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.writeKey).toBe("tok-1");
      expect(res.payload.verbose).toBe(true);
      expect(res.payload.disableRequestGeo).toBe(false);
      const rec = res.payload.records[0]?.record as { properties: { note: string } };
      expect(rec.properties.note).toBe("한글 😀");
    }
  });

  it("rejects (3) invalid JSON, missing data=, invalid base64, and primitive JSON as malformed_body", () => {
    const cases: Uint8Array[] = [
      enc.encode(""),
      enc.encode("{not-json"),
      enc.encode("foo=bar"),
      enc.encode("data="),
      enc.encode("data=!!!not_base64!!!"),
      enc.encode(`data=${encodeURIComponent(toBase64Utf8("12345"))}`),
      enc.encode(`data=${encodeURIComponent(toBase64Utf8('"hello"'))}`),
      enc.encode(`data=${encodeURIComponent(toBase64Utf8("null"))}`),
    ];
    for (const body of cases) {
      const res = parseMixpanelBody("track", reqInfo(), body);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("malformed_body");
    }
  });
});

describe("Mixpanel write key extraction and order (spec 6.2.mixpanel)", () => {
  it("6.2.mixpanel#write-key resolves project from first record only: [] and [null, valid] fail missing_write_key", () => {
    const valid = { event: "e", properties: { token: "tok-1", distinct_id: "u1" } };

    for (const payload of [[], [null, valid], [{ event: "e", properties: {} }, valid]]) {
      const res = parseMixpanelBody("track", reqInfo(), enc.encode(JSON.stringify(payload)));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("missing_write_key");
    }
  });

  it("accepts [valid, null] and tags later records with missing or mismatched tokens", () => {
    const valid = { event: "e1", properties: { token: "tok-1", distinct_id: "u1" } };
    const missingTok = { event: "e2", properties: { distinct_id: "u2" } };
    const wrongTok = { event: "e3", properties: { token: "tok-other", distinct_id: "u3" } };

    const res = parseMixpanelBody(
      "track",
      reqInfo(),
      enc.encode(JSON.stringify([valid, null, missingTok, wrongTok])),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.writeKey).toBe("tok-1");
      expect(res.payload.records.map((r) => r.tokenStatus)).toEqual([
        "ok",
        "ok",
        "missing",
        "mismatch",
      ]);
      // Neither token leaks into parsed records.
      expect(JSON.stringify(res.payload.records)).not.toContain("tok-1");
      expect(JSON.stringify(res.payload.records)).not.toContain("tok-other");
    }
  });

  it("reads top-level $token on /engage and /groups and ignores Authorization / query token", () => {
    for (const routeKind of ["engage", "groups"] as readonly MixpanelRouteKind[]) {
      const noBodyTok = parseMixpanelBody(
        routeKind,
        reqInfo({
          path: `/${routeKind}`,
          query: "token=tok-query",
          headers: { authorization: `Basic ${btoa("tok-header:")}` },
        }),
        enc.encode(JSON.stringify([{ $distinct_id: "u1", $set: { a: 1 } }])),
      );
      expect(noBodyTok.ok).toBe(false);
      if (!noBodyTok.ok) expect(noBodyTok.error.kind).toBe("missing_write_key");

      const ok = parseMixpanelBody(
        routeKind,
        reqInfo({ path: `/${routeKind}` }),
        enc.encode(JSON.stringify([{ $token: "tok-eng", $distinct_id: "u1", $set: { a: 1 } }])),
      );
      expect(ok.ok).toBe(true);
      if (ok.ok) {
        expect(ok.writeKey).toBe("tok-eng");
        expect(JSON.stringify(ok.payload.records)).not.toContain("tok-eng");
      }
    }
  });

  it("tracks verbose=1 and ip=0 flags from either query string or form body", () => {
    const rec = JSON.stringify([{ event: "e", properties: { token: "t", distinct_id: "u" } }]);

    const queryFlags = parseMixpanelBody(
      "track",
      reqInfo({ query: "verbose=1&ip=0" }),
      enc.encode(rec),
    );
    expect(queryFlags.ok && queryFlags.payload.verbose).toBe(true);
    expect(queryFlags.ok && queryFlags.payload.disableRequestGeo).toBe(true);

    const noFlags = parseMixpanelBody(
      "track",
      reqInfo({ query: "verbose=0&ip=1" }),
      enc.encode(rec),
    );
    expect(noFlags.ok && noFlags.payload.verbose).toBe(false);
    expect(noFlags.ok && noFlags.payload.disableRequestGeo).toBe(false);
  });
});
