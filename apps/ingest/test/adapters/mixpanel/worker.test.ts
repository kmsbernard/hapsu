// spec: 6.2.mixpanel
// spec: 6.2.mixpanel-responses
// spec: 6.2.common.3
// spec: 6.2.common.5
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { mixpanelManifest } from "@hapsu/harness/protocols";
import { eventsRowSchema, identityEdgesRowSchema } from "@hapsu/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mixpanelAdapter } from "../../../src/adapters/mixpanel/index.ts";
import { captureLogs, fakeStreams, gzip, ORIGIN, SEOUL_CF } from "../../shell/helpers.ts";

// biome-ignore lint/suspicious/noExportsInTest: the row checker reads this literal; no test file imports it
export const COVERED_ROWS = [
  "6.2.mixpanel#target-sdks",
  "6.2.mixpanel#routes",
  "6.2.mixpanel#responses",
  "6.2.mixpanel#verbose",
  "6.2.mixpanel#ip",
  "6.2.mixpanel#sender-class",
  "6.2.mixpanel#profile-and-group-updates",
  "6.2.mixpanel#duplicates",
  "6.2.mixpanel#limits",
  "6.2.mixpanel#out-of-scope",
  "6.2.mixpanel#contract-tests",
] as const;

const MIXPANEL_PY_KEY = "FAKE_MIXPANEL_TOKEN_python000001";
const MIXPANEL_WEB_KEY = "FAKE_MIXPANEL_TOKEN_web000000001";
const MIXPANEL_RN_KEY = "FAKE_MIXPANEL_TOKEN_rn0000000001";

const enc = new TextEncoder();

function toBase64Utf8(text: string): string {
  const bytes = enc.encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

afterEach(() => {
  vi.restoreAllMocks();
});

function post(
  path: string,
  body: BodyInit,
  headers: Record<string, string> = { "content-type": "application/json" },
) {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers,
    body,
    cf: SEOUL_CF,
  } as RequestInit);
}

describe("Mixpanel Worker routes & responses (spec 6.2.mixpanel, 6.2.mixpanel-responses)", () => {
  it("6.2.mixpanel#target-sdks accepts Web, Python, RN iOS/Android/JS, and standalone swift/iphone/android senders", async () => {
    const streams = fakeStreams();
    captureLogs();
    const nowSec = Math.floor(Date.now() / 1000);
    const nowMs = Date.now();

    // Web (mixpanel-browser): form-encoded base64 as text/plain (sendBeacon)
    const webRes = await post(
      "/track?ip=1&verbose=1",
      new URLSearchParams({
        data: toBase64Utf8(
          JSON.stringify([
            {
              event: "web_click",
              properties: {
                token: MIXPANEL_WEB_KEY,
                distinct_id: "$device:web-1",
                mp_lib: "web",
                $lib_version: "2.87.0",
                $os: "Mac OS X",
                time: nowSec,
              },
            },
          ]),
        ),
      }).toString(),
      { "content-type": "text/plain" },
    );
    expect(webRes.status).toBe(200);
    expect(await webRes.json()).toEqual({ status: 1, error: null });

    // Python (mixpanel): form-encoded plain JSON with verbose=1&ip=0
    const pyRes = await post(
      "/track",
      new URLSearchParams({
        data: JSON.stringify([
          {
            event: "py_job",
            properties: {
              token: MIXPANEL_PY_KEY,
              distinct_id: "srv-user-1",
              mp_lib: "python",
              $lib_version: "5.6.0",
              time: nowSec,
            },
          },
        ]),
        verbose: "1",
        ip: "0",
      }).toString(),
      { "content-type": "application/x-www-form-urlencoded" },
    );
    expect(pyRes.status).toBe(200);
    expect(await pyRes.json()).toEqual({ status: 1, error: null });

    // RN iOS native: direct JSON array
    const rnIosRes = await post(
      "/track/?ip=1",
      JSON.stringify([
        {
          event: "ios_open",
          properties: {
            token: MIXPANEL_RN_KEY,
            distinct_id: "$device:ios-1",
            mp_lib: "react-native",
            $lib_version: "4.1.0",
            $os: "iOS",
            time: nowMs,
          },
        },
      ]),
    );
    expect(rnIosRes.status).toBe(200);
    expect(await rnIosRes.json()).toBe(1);

    // RN Android native: form-encoded base64
    const rnAndRes = await post(
      "/track/?ip=1",
      new URLSearchParams({
        data: toBase64Utf8(
          JSON.stringify([
            {
              event: "android_open",
              properties: {
                token: MIXPANEL_RN_KEY,
                distinct_id: "$device:and-1",
                mp_lib: "react-native",
                $lib_version: "4.1.0",
                $os: "Android",
                time: nowMs,
              },
            },
          ]),
        ),
      }).toString(),
      { "content-type": "application/x-www-form-urlencoded" },
    );
    expect(rnAndRes.status).toBe(200);
    expect(await rnAndRes.json()).toBe(1);

    // RN JS mode: form-encoded plain JSON + numeric $os_version
    const rnJsRes = await post(
      "/track/?ip=1",
      new URLSearchParams({
        data: JSON.stringify([
          {
            event: "js_open",
            properties: {
              token: MIXPANEL_RN_KEY,
              distinct_id: "$device:js-1",
              mp_lib: "react-native",
              $os: "android",
              $os_version: 36,
              time: nowMs,
            },
          },
        ]),
      }).toString(),
      { "content-type": "application/x-www-form-urlencoded" },
    );
    expect(rnJsRes.status).toBe(200);
    expect(await rnJsRes.json()).toBe(1);

    // Standalone native SDKs (amendment 13): swift, iphone, android
    const nativeRes = await post(
      "/track",
      JSON.stringify([
        {
          event: "native_swift",
          properties: { token: MIXPANEL_RN_KEY, distinct_id: "$device:s1", mp_lib: "swift" },
        },
        {
          event: "native_iphone",
          properties: { token: MIXPANEL_RN_KEY, distinct_id: "$device:s2", mp_lib: "iphone" },
        },
        {
          event: "native_android",
          properties: { token: MIXPANEL_RN_KEY, distinct_id: "$device:s3", mp_lib: "android" },
        },
      ]),
    );
    expect(nativeRes.status).toBe(200);
    expect(await nativeRes.json()).toBe(1);

    expect(streams.eventRows).toHaveLength(8);
    expect(streams.eventRows.map((r) => [r.event_name, r.platform, r.country_code])).toEqual([
      ["web_click", "web", "KR"],
      ["py_job", "server", undefined],
      ["ios_open", "ios", "KR"],
      ["android_open", "android", "KR"],
      ["js_open", "android", "KR"],
      ["native_swift", "ios", "KR"],
      ["native_iphone", "ios", "KR"],
      ["native_android", "android", "KR"],
    ]);
    for (const row of streams.eventRows) {
      expect(eventsRowSchema.safeParse(row).success).toBe(true);
    }
  });

  it("6.2.mixpanel#routes serves POST /track, /engage, /groups with and without trailing slash and returns 404 for legacy GET transports", async () => {
    const streams = fakeStreams();
    captureLogs();

    expect(
      mixpanelAdapter.ingestRoutes.map((r) => `${r.method} ${r.path}:${r.credential}`),
    ).toEqual([
      "POST /track:write_key",
      "POST /track/:write_key",
      "POST /engage:write_key",
      "POST /engage/:write_key",
      "POST /groups:write_key",
      "POST /groups/:write_key",
    ]);

    const trackPayload = JSON.stringify([
      { event: "ev", properties: { token: MIXPANEL_RN_KEY, distinct_id: "u1" } },
    ]);
    const engagePayload = JSON.stringify([
      { $token: MIXPANEL_PY_KEY, $distinct_id: "u1", $set: { plan: "pro" } },
    ]);
    const groupsPayload = JSON.stringify([
      { $token: MIXPANEL_RN_KEY, $group_key: "company", $group_id: "acme", $set: { seats: 5 } },
    ]);

    for (const [path, body] of [
      ["/track", trackPayload],
      ["/track/", trackPayload],
      ["/engage", engagePayload],
      ["/engage/", engagePayload],
      ["/groups", groupsPayload],
      ["/groups/", groupsPayload],
    ] as const) {
      const res = await post(path, body);
      expect(res.status, path).toBe(200);
      expect(await res.json(), path).toBe(1);
    }
    expect(streams.eventRows).toHaveLength(6);

    // Legacy GET transports (?data=, img=1, JSONP callback) are not served -> 404 not_found.
    for (const legacyPath of [
      "/track?data=e30=",
      "/track?data=e30=&img=1",
      "/track?data=e30=&callback=mp_cb",
      "/engage?data=e30=",
      "/groups?data=e30=",
    ]) {
      const res = await SELF.fetch(`${ORIGIN}${legacyPath}`, { method: "GET" });
      expect(res.status, legacyPath).toBe(404);
      expect(await res.json(), legacyPath).toEqual({ error: "not_found" });
    }
  });

  it("6.2.mixpanel#verbose returns {status:1,error:null} only when verbose=1 in query or form body and keeps error bodies unchanged", async () => {
    const streams = fakeStreams();
    captureLogs();

    // Non-verbose JSON -> bare 1
    const quiet = await post(
      "/track",
      JSON.stringify({ event: "e1", properties: { token: MIXPANEL_WEB_KEY, distinct_id: "u1" } }),
    );
    expect(quiet.status).toBe(200);
    expect(await quiet.text()).toBe("1");

    // Verbose via query string -> {"status":1,"error":null}
    const verboseQuery = await post(
      "/track?verbose=1",
      JSON.stringify({ event: "e2", properties: { token: MIXPANEL_WEB_KEY, distinct_id: "u1" } }),
    );
    expect(verboseQuery.status).toBe(200);
    expect(await verboseQuery.json()).toEqual({ status: 1, error: null });

    // Verbose via form body -> {"status":1,"error":null}
    const verboseForm = await post(
      "/engage",
      new URLSearchParams({
        data: JSON.stringify({
          $token: MIXPANEL_PY_KEY,
          $distinct_id: "u1",
          $set: { plan: "pro" },
        }),
        verbose: "1",
      }).toString(),
      { "content-type": "application/x-www-form-urlencoded" },
    );
    expect(verboseForm.status).toBe(200);
    expect(await verboseForm.json()).toEqual({ status: 1, error: null });

    // Non-verbose form body (verbose=0) -> bare 1
    const quietForm = await post(
      "/track",
      new URLSearchParams({
        data: JSON.stringify({
          event: "e3",
          properties: { token: MIXPANEL_PY_KEY, distinct_id: "u1" },
        }),
        verbose: "0",
      }).toString(),
      { "content-type": "application/x-www-form-urlencoded" },
    );
    expect(quietForm.status).toBe(200);
    expect(await quietForm.text()).toBe("1");

    // verbose only changes the success body; errors use {"status":0,"error":...} either way
    const errQuiet = await post("/track", "{bad-json");
    const errVerbose = await post("/track?verbose=1", "{bad-json");
    expect(errQuiet.status).toBe(200);
    expect(errVerbose.status).toBe(200);
    expect(await errQuiet.json()).toEqual({ status: 0, error: "malformed_body" });
    expect(await errVerbose.json()).toEqual({ status: 0, error: "malformed_body" });

    expect(streams.eventRows).toHaveLength(4);
  });

  it("6.2.mixpanel#ip disables Geo and request-IP fallback when ip=0 in query or form body while ip=1 still respects sender class", async () => {
    const streams = fakeStreams();
    captureLogs();

    // Client with ip=1 -> gets Geo from request.cf
    const clientIp1 = await post(
      "/track?ip=1",
      JSON.stringify([
        {
          event: "c_geo",
          properties: { token: MIXPANEL_WEB_KEY, distinct_id: "u1", mp_lib: "web" },
        },
      ]),
    );
    expect(clientIp1.status).toBe(200);

    // Client with ip=0 in query string -> Geo suppressed
    const clientIp0Query = await post(
      "/track?ip=0",
      JSON.stringify([
        {
          event: "c_no_geo_q",
          properties: { token: MIXPANEL_WEB_KEY, distinct_id: "u1", mp_lib: "web" },
        },
      ]),
    );
    expect(clientIp0Query.status).toBe(200);

    // Client with ip=0 in form body -> Geo suppressed
    const clientIp0Form = await post(
      "/track",
      new URLSearchParams({
        data: JSON.stringify([
          {
            event: "c_no_geo_f",
            properties: { token: MIXPANEL_WEB_KEY, distinct_id: "u1", mp_lib: "web" },
          },
        ]),
        ip: "0",
      }).toString(),
      { "content-type": "application/x-www-form-urlencoded" },
    );
    expect(clientIp0Form.status).toBe(200);

    // Server with ip=1 -> still NO Geo (sender class wins)
    const serverIp1 = await post(
      "/track?ip=1",
      JSON.stringify([
        {
          event: "s_no_geo",
          properties: { token: MIXPANEL_PY_KEY, distinct_id: "u1", mp_lib: "python" },
        },
      ]),
    );
    expect(serverIp1.status).toBe(200);

    expect(streams.eventRows).toHaveLength(4);
    expect(streams.eventRows[0]?.country_code).toBe("KR");
    expect((streams.eventRows[0]?.context as Record<string, unknown>)?.hapsu).toEqual({
      geo: { region: "Seoul", city: "Seoul" },
    });
    expect(streams.eventRows[1]?.country_code).toBeUndefined();
    expect((streams.eventRows[1]?.context as Record<string, unknown>)?.hapsu).toBeUndefined();
    expect(streams.eventRows[2]?.country_code).toBeUndefined();
    expect((streams.eventRows[2]?.context as Record<string, unknown>)?.hapsu).toBeUndefined();
    expect(streams.eventRows[3]?.country_code).toBeUndefined();
    expect((streams.eventRows[3]?.context as Record<string, unknown>)?.hapsu).toBeUndefined();
  });

  it("6.2.mixpanel#sender-class classifies client/server/unknown on /track and always unknown without Geo on /engage and /groups", async () => {
    const streams = fakeStreams();
    captureLogs();

    const trackRes = await post(
      "/track?ip=1",
      JSON.stringify([
        {
          event: "rn_ipad",
          properties: {
            token: MIXPANEL_RN_KEY,
            distinct_id: "u1",
            mp_lib: "react-native",
            $os: "iPadOS",
          },
        },
        {
          event: "rn_other",
          properties: {
            token: MIXPANEL_RN_KEY,
            distinct_id: "u1",
            mp_lib: "react-native",
            $os: "Linux",
          },
        },
        {
          event: "server_with_os",
          properties: {
            token: MIXPANEL_RN_KEY,
            distinct_id: "u1",
            $user_id: "u1",
            $device_id: "d-srv",
            mp_lib: "python",
            $os: "iOS",
            $os_version: "18.0",
          },
        },
        {
          event: "unlisted_lib",
          properties: {
            token: MIXPANEL_RN_KEY,
            distinct_id: "u1",
            $user_id: "u1",
            $device_id: "d-unk",
            mp_lib: "custom-sdk",
            $os: "Android",
            $os_version: "15",
          },
        },
      ]),
    );
    expect(trackRes.status).toBe(200);

    const engageRes = await post(
      "/engage?ip=1",
      JSON.stringify([
        {
          $token: MIXPANEL_RN_KEY,
          $distinct_id: "u1",
          $set: { $os: "iOS", mp_lib: "web" },
        },
      ]),
    );
    expect(engageRes.status).toBe(200);

    const groupsRes = await post(
      "/groups?ip=1",
      JSON.stringify([
        {
          $token: MIXPANEL_RN_KEY,
          $group_key: "company",
          $group_id: "acme",
          $set: { plan: "pro" },
        },
      ]),
    );
    expect(groupsRes.status).toBe(200);

    expect(streams.eventRows).toHaveLength(6);
    expect(streams.eventRows[0]).toMatchObject({ platform: "ios", country_code: "KR" });
    expect(streams.eventRows[1]).toMatchObject({ platform: "unknown", country_code: "KR" });
    // Server gets platform=server, device cols NULL, no Geo, and emits an observed edge
    expect(streams.eventRows[2]?.platform).toBe("server");
    expect(streams.eventRows[2]?.os_name).toBeUndefined();
    expect(streams.eventRows[2]?.country_code).toBeUndefined();
    // Unlisted lib gets platform from $os, keeps device cols, no Geo, no observed edge
    expect(streams.eventRows[3]).toMatchObject({
      platform: "android",
      os_name: "android",
      os_version: "15",
    });
    expect(streams.eventRows[3]?.country_code).toBeUndefined();
    expect(streams.edgeRows).toHaveLength(1);
    expect(streams.edgeRows[0]).toMatchObject({
      from_id: "$device:d-srv",
      to_id: "u1",
      edge_type: "observed",
    });
    // /engage and /groups are always unknown with NULL device/SDK columns and no Geo
    for (const row of [streams.eventRows[4], streams.eventRows[5]]) {
      expect(row?.platform).toBe("unknown");
      expect(row?.os_name).toBeUndefined();
      expect(row?.sdk_name).toBeUndefined();
      expect(row?.sdk_version).toBeUndefined();
      expect(row?.country_code).toBeUndefined();
    }
  });

  it("6.2.mixpanel#profile-and-group-updates stores /engage and /groups operations as rows without applying or deleting", async () => {
    const streams = fakeStreams();
    captureLogs();

    const engageRes = await post(
      "/engage",
      JSON.stringify([
        {
          $token: MIXPANEL_PY_KEY,
          $distinct_id: "u-del",
          $user_id: "u-del",
          $set: { plan: "pro" },
          $add: { logins: 1 },
          $delete: "",
        },
      ]),
    );
    expect(engageRes.status).toBe(200);
    expect(await engageRes.json()).toBe(1);

    const groupsRes = await post(
      "/groups",
      JSON.stringify([
        {
          $token: MIXPANEL_PY_KEY,
          $group_key: "company",
          $group_id: "acme",
          $set: { tier: "enterprise" },
          $union: { tags: ["vip"] },
          $delete: "",
        },
      ]),
    );
    expect(groupsRes.status).toBe(200);
    expect(await groupsRes.json()).toBe(1);

    expect(streams.eventRows).toHaveLength(2);
    expect(streams.edgeRows).toHaveLength(0);
    expect(streams.eventRows[0]).toMatchObject({
      event_kind: "identify",
      event_name: "$identify",
      distinct_id: "u-del",
      traits: { plan: "pro" },
      properties: { $add: { logins: 1 }, $delete: "" },
    });
    expect(streams.eventRows[1]).toMatchObject({
      event_kind: "group",
      event_name: "$groupidentify",
      distinct_id: '$group:["company","acme"]',
      distinct_id_kind: "group",
      traits: { tier: "enterprise" },
      properties: { $union: { tags: ["vip"] }, $delete: "" },
    });
  });

  it("6.2.mixpanel#duplicates collapses resent $insert_id and h1: /track records onto identical event_id while assigning distinct r1: IDs to timeless /engage and /groups", async () => {
    const streams = fakeStreams();
    captureLogs();
    const fixedTime = Math.floor(Date.now() / 1000);

    const webEvent = {
      event: "checkout",
      properties: {
        token: MIXPANEL_WEB_KEY,
        distinct_id: "u1",
        time: fixedTime,
        $insert_id: "ins-dup-001",
        mp_lib: "web",
      },
    };
    const rnJsEvent = {
      event: "tap",
      properties: {
        token: MIXPANEL_WEB_KEY,
        distinct_id: "$device:rn-1",
        time: fixedTime * 1000,
        mp_lib: "react-native",
        $os: "iOS",
      },
    };
    const extraEvent = {
      event: "other",
      properties: { token: MIXPANEL_WEB_KEY, distinct_id: "u2", time: fixedTime },
    };

    // First send: [webEvent, rnJsEvent]; resent request holds a different batch set: [extraEvent, webEvent, rnJsEvent]
    expect((await post("/track", JSON.stringify([webEvent, rnJsEvent]))).status).toBe(200);
    expect((await post("/track", JSON.stringify([extraEvent, webEvent, rnJsEvent]))).status).toBe(
      200,
    );

    expect(streams.eventRows).toHaveLength(5);
    expect(streams.eventRows[0]?.event_id).toBe("ins-dup-001");
    expect(streams.eventRows[3]?.event_id).toBe("ins-dup-001");
    expect(streams.eventRows[1]?.event_id).toMatch(/^h1:[0-9a-f]{64}$/);
    expect(streams.eventRows[4]?.event_id).toBe(streams.eventRows[1]?.event_id);

    // Timeless web /engage and /groups resends get distinct r1: IDs
    const webEngage = JSON.stringify([
      { $token: MIXPANEL_WEB_KEY, $distinct_id: "u1", $set: { plan: "pro" } },
    ]);
    expect((await post("/engage", webEngage)).status).toBe(200);
    expect((await post("/engage", webEngage)).status).toBe(200);
    expect(streams.eventRows[5]?.event_id).toMatch(/^r1:/);
    expect(streams.eventRows[6]?.event_id).toMatch(/^r1:/);
    expect(streams.eventRows[6]?.event_id).not.toBe(streams.eventRows[5]?.event_id);

    const webGroup = JSON.stringify([
      { $token: MIXPANEL_WEB_KEY, $group_key: "company", $group_id: "acme", $set: { seats: 3 } },
    ]);
    expect((await post("/groups", webGroup)).status).toBe(200);
    expect((await post("/groups", webGroup)).status).toBe(200);
    expect(streams.eventRows[7]?.event_id).toMatch(/^r1:/);
    expect(streams.eventRows[8]?.event_id).toMatch(/^r1:/);
    expect(streams.eventRows[8]?.event_id).not.toBe(streams.eventRows[7]?.event_id);
  });

  it("6.2.mixpanel#responses enforces Mixpanel's exception to common rule 2 across 200 status:0, 4xx status:0, and unchanged 5xx", async () => {
    const streams = fakeStreams();
    const logs = captureLogs();

    // Unknown/missing/empty-array token -> 200 status:0 invalid token
    const unknown = await post(
      "/track",
      JSON.stringify([
        { event: "e", properties: { token: "FAKE_UNKNOWN_TOKEN", distinct_id: "u" } },
      ]),
    );
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toEqual({ status: 0, error: "invalid token" });

    const emptyArr = await post("/track", "[]");
    expect(emptyArr.status).toBe(200);
    expect(await emptyArr.json()).toEqual({ status: 0, error: "invalid token" });

    const nullFirst = await post(
      "/track",
      JSON.stringify([
        null,
        { event: "e", properties: { token: MIXPANEL_PY_KEY, distinct_id: "u" } },
      ]),
    );
    expect(nullFirst.status).toBe(200);
    expect(await nullFirst.json()).toEqual({ status: 0, error: "invalid token" });

    // Malformed body & bad gzip -> 200 status:0
    const badJson = await post("/track", "{bad-json");
    expect(badJson.status).toBe(200);
    expect(await badJson.json()).toEqual({ status: 0, error: "malformed_body" });

    const badGzip = await post("/track", new Uint8Array([0x1f, 0x8b, 0x08, 0xff]), {
      "content-type": "application/json",
      "content-encoding": "gzip",
    });
    expect(badGzip.status).toBe(200);
    expect(await badGzip.json()).toEqual({ status: 0, error: "bad_gzip" });

    // Valid gzip accepted -> 200 bare 1
    const goodGzip = await post(
      "/track",
      await gzip(
        JSON.stringify([
          {
            event: "gz_ok",
            properties: { token: MIXPANEL_PY_KEY, distinct_id: "u1", mp_lib: "python" },
          },
        ]),
      ),
      { "content-type": "application/json", "content-encoding": "gzip" },
    );
    expect(goodGzip.status).toBe(200);
    expect(await goodGzip.json()).toBe(1);

    // Per-record quarantine still answers 200 accepted with valid row stored
    const partial = await post(
      "/track/",
      JSON.stringify([
        {
          event: "good",
          properties: { token: MIXPANEL_RN_KEY, distinct_id: "u1", mp_lib: "react-native" },
        },
        null,
        { event: "wrong_tok", properties: { token: MIXPANEL_PY_KEY, distinct_id: "u2" } },
      ]),
    );
    expect(partial.status).toBe(200);
    expect(await partial.json()).toBe(1);

    // 503 send_failed keeps unchanged {"error":"send_failed"} body (no status:0)
    vi.spyOn(env.EVENTS_STREAM, "send").mockRejectedValueOnce(new Error("pipeline down"));
    const res503 = await post(
      "/track",
      JSON.stringify([{ event: "e", properties: { token: MIXPANEL_PY_KEY, distinct_id: "u" } }]),
    );
    expect(res503.status).toBe(503);
    expect(await res503.json()).toEqual({ error: "send_failed" });

    expect(streams.eventRows).toHaveLength(2);
    expect(logs.requestLines()[0]?.outcome).toBe("unknown_write_key");
    const partialLog = logs.requestLines().find((l) => Object.keys(l.rejected ?? {}).length > 0);
    expect(partialLog?.rejected).toEqual({
      "mixpanel.record_not_object": 1,
      "mixpanel.token_mismatch": 1,
    });
  });

  it("6.2.mixpanel#limits enforces existing caps unchanged and does not rely on SDK 50-record default (spec 6.2.common.5)", async () => {
    const streams = fakeStreams();
    captureLogs();

    // More than SDK default 50 (e.g. 60) is accepted under the 1,000-record server cap
    const sixty = Array.from({ length: 60 }, (_, i) => ({
      event: "e",
      properties: { token: MIXPANEL_PY_KEY, distinct_id: `u${i}` },
    }));
    const ok60 = await post("/track", JSON.stringify(sixty));
    expect(ok60.status).toBe(200);
    expect(await ok60.json()).toBe(1);
    expect(streams.eventRows).toHaveLength(60);

    // 415 unsupported_encoding
    const enc415 = await post("/track", "[]", {
      "content-type": "application/json",
      "content-encoding": "br",
    });
    expect(enc415.status).toBe(415);
    expect(await enc415.json()).toEqual({ status: 0, error: "unsupported_encoding" });

    // 413 too_many_events (> 1000 records)
    const tooMany = Array.from({ length: 1001 }, (_, i) => ({
      event: "e",
      properties: { token: MIXPANEL_PY_KEY, distinct_id: `u${i}` },
    }));
    const res413 = await post("/track", JSON.stringify(tooMany));
    expect(res413.status).toBe(413);
    expect(await res413.json()).toEqual({ status: 0, error: "too_many_events" });

    // 429 rate_limited via per-key limiter with Retry-After
    vi.spyOn(env.KEY_RATE_LIMITER, "limit").mockResolvedValueOnce({ success: false });
    const res429 = await post(
      "/track",
      JSON.stringify([{ event: "e", properties: { token: MIXPANEL_PY_KEY, distinct_id: "u" } }]),
    );
    expect(res429.status).toBe(429);
    expect(res429.headers.get("retry-after")).toBeTruthy();
    expect(await res429.json()).toEqual({ status: 0, error: "rate_limited" });

    // 429 byte_limited via per-key byte limiter with Retry-After
    vi.spyOn(env.KEY_BYTES_LIMITER, "limit").mockResolvedValueOnce({ success: false });
    const byte429 = await post(
      "/track",
      JSON.stringify([{ event: "e", properties: { token: MIXPANEL_PY_KEY, distinct_id: "u" } }]),
    );
    expect(byte429.status).toBe(429);
    expect(byte429.headers.get("retry-after")).toBeTruthy();
    expect(await byte429.json()).toEqual({ status: 0, error: "byte_limited" });
  });

  it("6.2.mixpanel#out-of-scope records $create_alias and $merge only and keeps group keys on /track events as ordinary properties", async () => {
    const streams = fakeStreams();
    captureLogs();

    const res = await post(
      "/track",
      JSON.stringify([
        {
          event: "$create_alias",
          properties: {
            token: MIXPANEL_WEB_KEY,
            distinct_id: "$device:d-1",
            alias: "acct-1",
            mp_lib: "web",
          },
        },
        {
          event: "$merge",
          properties: {
            token: MIXPANEL_WEB_KEY,
            distinct_id: "acct-1",
            $identifiers: { $canonical_id: "acct-1", $alias: "acct-2" },
            mp_lib: "python",
          },
        },
        {
          event: "invoice_paid",
          properties: {
            token: MIXPANEL_WEB_KEY,
            distinct_id: "acct-1",
            $user_id: "acct-1",
            company: ["acme"],
            mp_lib: "web",
          },
        },
      ]),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toBe(1);
    expect(streams.eventRows).toHaveLength(3);

    expect(streams.eventRows[0]).toMatchObject({
      event_kind: "alias",
      event_name: "$create_alias",
      properties: { alias: "acct-1" },
    });
    expect(streams.eventRows[1]).toMatchObject({
      event_kind: "track",
      event_name: "$merge",
    });
    // Group key on a /track event stays an ordinary property; actor remains the person
    expect(streams.eventRows[2]).toMatchObject({
      event_kind: "track",
      event_name: "invoice_paid",
      distinct_id: "acct-1",
      distinct_id_kind: "user",
      properties: { company: ["acme"] },
    });
    expect(streams.edgeRows).toHaveLength(1);
    expect(streams.edgeRows[0]).toMatchObject({
      from_id: "$device:d-1",
      to_id: "acct-1",
      edge_type: "alias",
    });
  });

  it("6.2.mixpanel#contract-tests registers all five recorded H3 senders, documents python:alias as uncovered, and emits schema-valid rows across all endpoints", async () => {
    const streams = fakeStreams();
    captureLogs();

    expect(mixpanelManifest.senders.map((s) => s.id).sort()).toEqual([
      "python",
      "rn-android",
      "rn-ios",
      "rn-js",
      "web",
    ]);
    expect(
      mixpanelManifest.uncovered?.some((u) => u.kind === "journey" && u.target === "python:alias"),
    ).toBe(true);

    // Verify end-to-end Worker output passes both events and identity_edges stream schemas (spec 6.2.common.3).
    const res = await post(
      "/track?verbose=1",
      JSON.stringify([
        {
          event: "$identify",
          properties: {
            token: MIXPANEL_WEB_KEY,
            distinct_id: "user-contract-1",
            $anon_distinct_id: "$device:dev-contract-1",
            mp_lib: "web",
            $lib_version: "2.87.0",
            time: Date.now() / 1000,
          },
        },
      ]),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 1, error: null });
    expect(streams.eventRows).toHaveLength(1);
    expect(streams.edgeRows).toHaveLength(1);
    for (const row of streams.eventRows) {
      expect(eventsRowSchema.safeParse(row).success).toBe(true);
    }
    for (const edge of streams.edgeRows) {
      expect(identityEdgesRowSchema.safeParse(edge).success).toBe(true);
    }
  });
});
