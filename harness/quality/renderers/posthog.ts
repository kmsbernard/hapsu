import rnAndroid from "../../../fixtures/posthog/rn-android/4.87.3/recorded-android/baseline-posthog-2.json" with {
  type: "json",
};
import rnIos from "../../../fixtures/posthog/rn-ios/4.87.3/recorded-ios/baseline-posthog-2.json" with {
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
  ios: recordedEvent(rnIos, isCustom),
  android: recordedEvent(rnAndroid, isCustom),
};
/** What posthog-react-native 4.x puts on every event; anything else in the recording is dropped. */
const RN_KEYS = new Set([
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
  "$session_id",
  "$process_person_profile",
  "$is_identified",
  "$recording_status",
]);
const EVENT_NAME = {
  page: "$pageview",
  screen: "$screen",
  identify: "$identify",
  group: "$groupidentify",
} as const;

const referringDomain = (referrer: string) =>
  referrer === "$direct" ? "$direct" : (referrer.split("/")[2] ?? "$direct");

/** posthog-js (web), posthog-react-native 4.x (iOS, Android) and posthog-python 7.x (backend). */
function event(action: Action): Json {
  const { device, state } = action;
  const skew = device.clockSkewMs;
  const name = action.kind === "track" ? action.name : EVENT_NAME[action.kind];
  let e: Json;
  let p: Json;
  if (device.type === "server") {
    p = {
      $lib: "posthog-python",
      $lib_version: "7.91.4",
      $geoip_disable: true,
      $is_server: true,
      $python_runtime: "CPython",
      $python_version: "3.12.13",
      $os: "Linux",
      $os_version: "6.8.0",
    };
    // posthog-python `capture()` has no anonymous-ID field: a device's anonymous ID the backend
    // knows never reaches the wire, and PostHog has no `observed` edge (spec §6.3).
    // The app passes `groups=` once the account has a company.
    if (state.groupId) p.$groups = { company: state.groupId };
    e = {
      properties: p,
      timestamp: isoMs(action.at).replace("Z", "000+00:00"),
      distinct_id: action.userId,
      event: name,
      uuid: action.mid,
    };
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
    // posthog-js repeats the referrer the visit arrived with on every event of the visit
    // (recorded; spec 6.3), not the previous page.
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
    // posthog-js reads the campaign from the current URL.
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
    // Sent with page views and identifies once the browser is identified (as recorded).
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
    for (const key of Object.keys(p)) if (!RN_KEYS.has(key)) delete p[key];
    e.uuid = action.mid;
    e.event = name;
    e.timestamp = isoMs(action.at + skew);
    e.distinct_id = action.userId ?? action.anonymousId;
    Object.assign(p, {
      $app_name: "Lumen",
      $app_namespace: "example.lumen",
      $app_version: device.appVersion,
      $session_id: action.sessionId,
      $is_identified: action.userId !== null,
      $process_person_profile: action.userId !== null,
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
        // posthog-python `set()`: person properties, no identity link.
        e.event = "$set";
        p.$set = { ...action.traits };
      } else {
        p.$anon_distinct_id = action.anonymousId;
        // posthog-js puts `$set` beside `properties`, React Native inside it (both recorded).
        if (device.type === "web") e.$set = { ...action.traits };
        else {
          p.$set = { ...action.traits };
          delete p.$is_identified;
          delete p.$process_person_profile;
        }
      }
      break;
    case "group":
      p.$group_type = "company";
      p.$group_key = action.groupId;
      if (Object.keys(action.traits).length > 0) p.$group_set = { ...action.traits };
      p.$groups = { company: action.groupId };
      break;
  }
  return e;
}

function render(batch: DeliveryBatch): RenderedRequest {
  const { device, sendAt } = batch;
  const events = batch.actions.map(event);
  if (device.type === "server") {
    return {
      path: "/batch/",
      headers: { "content-type": "application/json", "user-agent": "posthog-python/7.91.4" },
      body: {
        api_key: API_KEY,
        batch: events,
        historical_migration: false,
        sent_at: isoMs(sendAt).replace("Z", "000+00:00"),
      },
    };
  }
  const headers: Record<string, string> =
    device.type === "web"
      ? {
          "content-type": "application/json",
          origin: `https://${HOST}`,
          referer: `https://${HOST}/`,
          "user-agent": USER_AGENT,
        }
      : { "content-type": "application/json", "user-agent": "posthog-react-native/4.87.3" };
  return {
    path: "/batch/",
    headers,
    body: { api_key: API_KEY, batch: events, sent_at: isoMs(sendAt + device.clockSkewMs) },
  };
}

export const posthogQualityRenderer: QualityRenderer = {
  protocol: "posthog",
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
