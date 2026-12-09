import pythonV1 from "../../../fixtures/posthog/python-v1/8.15.2/recorded/all-call-types-01.json" with {
  type: "json",
};
import rnAndroidV1 from "../../../fixtures/posthog/rn-android-v1/5.1.0/recorded-android/baseline-posthog-2.json" with {
  type: "json",
};
import rnIosV1 from "../../../fixtures/posthog/rn-ios-v1/5.1.0/recorded-ios/baseline-posthog-2.json" with {
  type: "json",
};
import web from "../../../fixtures/posthog/web/1.455.4/recorded/posthog-batching-iphone-19.json" with {
  type: "json",
};
import { isoMs } from "../scenario.ts";
import type { Action, DeliveryBatch, QualityRenderer, RenderedRequest } from "../types.ts";
import { clone, recordedEvent } from "./template.ts";

type Json = Record<string, unknown>;

const API_KEY = "phc_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE00";
const HOST = "lumen.example";
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const isCustom = (event: Json) => typeof event.event === "string" && !event.event.startsWith("$");
const TEMPLATES = {
  web: recordedEvent(web, isCustom),
  ios: recordedEvent(rnIosV1, isCustom),
  android: recordedEvent(rnAndroidV1, isCustom),
  server: recordedEvent(pythonV1, isCustom),
};

/** What posthog-react-native 5.1.0 puts inside `properties` on every Capture v1 event. */
const RN_V1_KEYS = new Set([
  "$active_feature_flags",
  "$lib",
  "$lib_version",
  "$device_type",
  "$app_build",
  "$app_name",
  "$app_namespace",
  "$app_version",
  "$device_manufacturer",
  "$device_name",
  "$os_name",
  "$os_version",
  "$is_emulator",
  "$locale",
  "$timezone",
  "$screen_height",
  "$screen_width",
  "$screen_name",
  "$is_identified",
  "$recording_status",
]);

/** What posthog-python 8.15.2 puts inside `properties` on every Capture v1 event. */
const PYTHON_V1_KEYS = new Set([
  "$python_runtime",
  "$python_version",
  "$os",
  "$os_version",
  "$is_server",
  "$geoip_disable",
  "$lib",
  "$lib_version",
]);

const EVENT_NAME = {
  page: "$pageview",
  screen: "$screen",
  identify: "$identify",
  group: "$groupidentify",
} as const;

const referringDomain = (referrer: string) =>
  referrer === "$direct" ? "$direct" : (referrer.split("/")[2] ?? "$direct");

/**
 * PostHog Capture v1 deployment:
 * - `posthog-react-native` 5.1.0 (iOS, Android) -> `POST /i/v1/analytics/events`
 * - `posthog` 8.15.2 (Python backend) -> `POST /i/v1/analytics/events`
 * - `posthog-js` 1.455.4 (web) -> legacy `POST /batch/` (web SDK remains on legacy capture)
 */
function event(action: Action): Json {
  const { device, state } = action;
  const skew = device.clockSkewMs;
  const name = action.kind === "track" ? action.name : EVENT_NAME[action.kind];
  let e: Json;
  let p: Json;
  if (device.type === "server") {
    e = clone(TEMPLATES.server);
    p = e.properties as Json;
    for (const key of Object.keys(p)) if (!PYTHON_V1_KEYS.has(key)) delete p[key];
    e.uuid = action.mid;
    e.event = name;
    // `posthog` 8.x `capture()` has no anonymous-ID field either (see posthog.ts).
    e.distinct_id = action.userId;
    e.timestamp = isoMs(action.at).replace("Z", "000+00:00");
    e.options = {};
    if (state.groupId) p.$groups = { company: state.groupId };
  } else if (device.type === "web") {
    e = clone(TEMPLATES.web);
    p = e.properties as Json;
    e.uuid = action.mid;
    e.event = name;
    e.timestamp = isoMs(action.at + skew);
    const page = state.page;
    const url = page?.url ?? `https://${HOST}/`;
    Object.assign(p, {
      $os: "Mac OS X",
      $os_version: "10.15.7",
      $browser: "Chrome",
      $device_type: "Desktop",
      $timezone: "Asia/Seoul",
      $timezone_offset: -540,
      $current_url: url,
      $host: HOST,
      $pathname: page?.path ?? "/",
      $raw_user_agent: USER_AGENT,
      $browser_version: 142,
      $screen_height: 1080,
      $screen_width: 1920,
      $viewport_height: 900,
      $viewport_width: 1440,
      $time: (action.at + skew) / 1000,
      $device_id: action.anonymousId,
      $session_id: action.sessionId,
      $window_id: action.sessionId,
      $lib_custom_api_host: "https://ingest.hapsu.test",
      $browser_type: "browser",
      $insert_id: action.mid.replaceAll("-", "").slice(0, 16),
      $pageview_id: action.sessionId,
    });
    delete p.$device;
    const entry = state.entry;
    const entryReferrer = entry?.referrer || "$direct";
    p.$referrer = entryReferrer;
    p.$referring_domain = referringDomain(entryReferrer);
    p.$session_entry_referrer = entryReferrer;
    p.$session_entry_referring_domain = referringDomain(entryReferrer);
    p.$session_entry_url = entry?.url ?? url;
    p.$session_entry_host = HOST;
    p.$session_entry_pathname = "/";
    if (entry?.utm) {
      for (const [key, value] of Object.entries(entry.utm)) p[`$session_entry_utm_${key}`] = value;
    }
    if (page?.utm) for (const [key, value] of Object.entries(page.utm)) p[`utm_${key}`] = value;
    if (action.userId) {
      p.distinct_id = action.userId;
      p.$user_id = action.userId;
      p.$is_identified = true;
    } else {
      p.distinct_id = action.anonymousId;
      delete p.$user_id;
      p.$is_identified = false;
    }
    delete p.$groups;
    if (state.groupId) p.$groups = { company: state.groupId };
    if (action.userId && (action.kind === "page" || action.kind === "identify")) {
      const initial = state.initial ?? entry;
      const initialReferrer = initial?.referrer || "$direct";
      e.$set_once = {
        $initial_referrer: initialReferrer,
        $initial_referring_domain: referringDomain(initialReferrer),
        $initial_current_url: initial?.url ?? url,
        $initial_host: HOST,
        $initial_pathname: "/",
        $initial_utm_source: initial?.utm?.source ?? null,
        $initial_utm_medium: initial?.utm?.medium ?? null,
        $initial_utm_campaign: initial?.utm?.campaign ?? null,
      };
    }
  } else {
    e = clone(TEMPLATES[device.type]);
    p = e.properties as Json;
    for (const key of Object.keys(p)) if (!RN_V1_KEYS.has(key)) delete p[key];
    e.uuid = action.mid;
    e.event = name;
    e.timestamp = isoMs(action.at + skew);
    e.distinct_id = action.userId ?? action.anonymousId;
    if (action.sessionId !== null) e.session_id = action.sessionId;
    else delete e.session_id;
    e.options = action.userId !== null ? {} : { process_person_profile: false };
    Object.assign(p, {
      $app_name: "Lumen",
      $app_namespace: "example.lumen",
      $app_version: device.appVersion,
      $is_identified: action.userId !== null,
      $is_emulator: false,
      $screen_name: state.screen,
    });
    if (state.groupId) p.$groups = { company: state.groupId };
  }
  switch (action.kind) {
    case "track":
      Object.assign(p, action.props);
      break;
    case "page":
      p.title = action.page?.title;
      break;
    case "screen":
      p.$screen_name = action.name;
      break;
    case "identify":
      if (device.type === "server") {
        e.event = "$set";
        e.options = { process_person_profile: true };
        p.$set = { ...action.traits };
      } else if (device.type === "web") {
        p.$anon_distinct_id = action.anonymousId;
        e.$set = { ...action.traits };
      } else {
        p.$anon_distinct_id = action.anonymousId;
        p.$set = { ...action.traits };
        delete p.$is_identified;
        e.options = {};
      }
      break;
    case "group":
      p.$group_type = "company";
      p.$group_key = action.groupId;
      if (Object.keys(action.traits).length > 0) p.$group_set = { ...action.traits };
      p.$groups = { company: action.groupId };
      if (device.type !== "web") {
        e.options = device.type === "server" ? { process_person_profile: true } : {};
      }
      break;
  }
  return e;
}

function render(batch: DeliveryBatch): RenderedRequest {
  const { device, sendAt, retry } = batch;
  const events = batch.actions.map(event);
  const requestId = batch.actions[0]?.mid ?? "01a25a14-0000-7000-8000-000000000000";
  if (device.type === "server") {
    const reqTs = isoMs(sendAt).replace("Z", "000+00:00");
    return {
      path: "/i/v1/analytics/events",
      headers: {
        authorization: `Bearer ${API_KEY}`,
        "content-type": "application/json",
        "user-agent": "posthog-python/8.15.2",
        "posthog-sdk-info": "posthog-python/8.15.2",
        "posthog-attempt": retry ? "2" : "1",
        "posthog-request-id": requestId,
        "posthog-request-timestamp": reqTs,
      },
      body: {
        created_at: reqTs,
        batch: events,
      },
    };
  }
  if (device.type === "web") {
    return {
      path: "/batch/",
      headers: {
        "content-type": "application/json",
        origin: `https://${HOST}`,
        referer: `https://${HOST}/`,
        "user-agent": USER_AGENT,
      },
      body: { api_key: API_KEY, batch: events, sent_at: isoMs(sendAt + device.clockSkewMs) },
    };
  }
  // On a retry, `created_at` keeps the original batch timestamp (15 s earlier in scenario.ts)
  // while `PostHog-Request-Timestamp` reflects the actual attempt time.
  const createdMs = retry ? sendAt - 15_000 + device.clockSkewMs : sendAt + device.clockSkewMs;
  const requestTs = isoMs(sendAt + device.clockSkewMs);
  return {
    path: "/i/v1/analytics/events",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
      "user-agent": "posthog-react-native/5.1.0",
      "posthog-sdk-info": "posthog-react-native/5.1.0",
      "posthog-attempt": retry ? "2" : "1",
      "posthog-request-id": requestId,
      "posthog-request-timestamp": requestTs,
    },
    body: {
      created_at: isoMs(createdMs),
      batch: events,
    },
  };
}

export const posthogV1QualityRenderer: QualityRenderer = {
  protocol: "posthog-v1",
  writeKey: API_KEY,
  projectId: "proj_posthog",
  traits: { sessionId: true },
  delivery: (device) =>
    device === "web"
      ? { kind: "window", windowMs: 3000, max: 50, delayMs: 3000 }
      : device === "server"
        ? { kind: "window", windowMs: 1000, max: 100, delayMs: 400 }
        : { kind: "window", windowMs: 30_000, max: 20, delayMs: 1000 },
  render,
};
