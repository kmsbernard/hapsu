import rnAndroid from "../../../fixtures/mixpanel/rn-android/4.1.0/recorded-android/baseline-mixpanel-01.json" with {
  type: "json",
};
import rnIos from "../../../fixtures/mixpanel/rn-ios/4.1.0/recorded-ios/baseline-mixpanel-01.json" with {
  type: "json",
};
import web from "../../../fixtures/mixpanel/web/2.87.0/recorded/mixpanel-batching-desktop-09.json" with {
  type: "json",
};
import { bytesToBase64, utf8ToBytes } from "../../core/index.ts";
import type {
  Action,
  DeliveryBatch,
  QualityRenderer,
  RenderedRequest,
  StoredEvent,
} from "../types.ts";
import { clone, recordedEvent } from "./template.ts";

type Json = Record<string, unknown>;

const TOKEN = "FAKE_MIXPANEL_TOKEN_rn0000000001";
const HOST = "lumen.example";
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

const isCustom = (event: Json) => typeof event.event === "string" && !event.event.startsWith("$");
const TEMPLATES = {
  web: recordedEvent(web, isCustom),
  ios: recordedEvent(rnIos, isCustom),
  android: recordedEvent(rnAndroid, isCustom),
};

const referringDomain = (referrer: string) =>
  referrer === "" || referrer === "$direct" ? "$direct" : (referrer.split("/")[2] ?? "$direct");

function formBase64Body(records: readonly Json[]): string {
  const b64 = bytesToBase64(utf8ToBytes(JSON.stringify(records)));
  return new URLSearchParams({ data: b64 }).toString();
}

function formPlainJsonBody(records: readonly Json[], extra: Record<string, string> = {}): string {
  return new URLSearchParams({ data: JSON.stringify(records), ...extra }).toString();
}

function mixpanelDeviceId(anonymousId: string): string {
  return `$device:${anonymousId}`;
}

function buildTrackRecord(action: Action): Json {
  const { device, state } = action;
  const skew = device.clockSkewMs;
  const eventTimeMs = action.at + skew;
  const eventTimeSec = eventTimeMs / 1000;

  let rec: Json;
  let props: Json;

  if (device.type === "server") {
    props = {
      token: TOKEN,
      time: eventTimeSec,
      $insert_id: action.mid,
      mp_lib: "python",
      $lib_version: "5.6.0",
      distinct_id: action.userId,
      $user_id: action.userId,
      // Mixpanel's server-side identity management: an event that carries both `$device_id` and
      // `$user_id` links them. Hapsu stores it as an `observed` edge (spec §6.3 ⑤).
      ...(action.anonymousId ? { $device_id: action.anonymousId } : {}),
    };
    rec = { event: action.name, properties: props };
  } else if (device.type === "web") {
    rec = clone(TEMPLATES.web);
    props = rec.properties as Json;
    for (const key of [
      "hapsu_step",
      "$referrer",
      "$referring_domain",
      "$current_url",
      "current_url_path",
      "current_url_search",
      "current_page_title",
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_term",
      "utm_content",
      "$user_id",
      "$identified_id",
      "$anon_distinct_id",
    ]) {
      delete props[key];
    }
    const page = action.page ?? state.page;
    const url = page?.url ?? `https://${HOST}/`;
    const search = url.includes("?") ? `?${url.split("?")[1]}` : "";
    const anon = action.anonymousId as string;

    Object.assign(props, {
      token: TOKEN,
      time: eventTimeSec,
      $insert_id: action.mid,
      mp_lib: "web",
      $lib_version: "2.87.0",
      $os: "Mac OS X",
      $browser: "Chrome",
      $browser_version: 142,
      $screen_height: 1080,
      $screen_width: 1920,
      $current_url: url,
      current_url_path: page?.path ?? "/",
      ...(search ? { current_url_search: search } : {}),
      $device_id: anon,
      distinct_id: action.userId ?? mixpanelDeviceId(anon),
      ...(action.userId ? { $user_id: action.userId } : {}),
    });

    const entry = state.entry;
    const entryRef = entry?.referrer || "$direct";
    if (entryRef !== "$direct") {
      props.$referrer = entryRef;
      props.$referring_domain = referringDomain(entryRef);
    }
    const initial = state.initial ?? entry;
    const initialRef = initial?.referrer || "$direct";
    props.$initial_referrer = initialRef;
    props.$initial_referring_domain = referringDomain(initialRef);

    if (page?.utm) {
      props.utm_source = page.utm.source;
      props.utm_medium = page.utm.medium;
      props.utm_campaign = page.utm.campaign;
    }
  } else {
    // React Native native mode (iOS Swift / Android native): sends integer ms `time` and NO `$insert_id`.
    rec = clone(TEMPLATES[device.type]);
    props = rec.properties as Json;
    for (const key of [
      "hapsu_step",
      "note",
      "amount",
      "currency",
      "order_id",
      "$user_id",
      "$identified_id",
      "$anon_distinct_id",
      "current_page_title",
    ]) {
      delete props[key];
    }
    const anon = action.anonymousId as string;
    Object.assign(props, {
      token: TOKEN,
      time: eventTimeMs,
      mp_lib: "react-native",
      $lib_version: "4.1.0",
      $app_version_string: device.appVersion,
      $device_id: anon,
      distinct_id: action.userId ?? mixpanelDeviceId(anon),
      ...(action.userId ? { $user_id: action.userId } : {}),
      // Correlation ID for quality `midOf` (RN native has no `$insert_id`, so `event_id` is `h1:`).
      hapsu_mid: action.mid,
    });
  }

  switch (action.kind) {
    case "track":
      rec.event = action.name;
      Object.assign(props, action.props);
      break;
    case "page":
      rec.event = "$mp_web_page_view";
      if (action.page?.title) props.current_page_title = action.page.title;
      break;
    case "screen":
      rec.event = "$mp_page_view";
      props.current_page_title = action.name;
      break;
    case "identify":
      rec.event = "$identify";
      props.distinct_id = action.userId;
      props.$identified_id = action.userId;
      props.$user_id = action.userId;
      if (action.replacedUserId) {
        // Without `reset()` the SDK's previous distinct ID is the other account, and identify
        // sends that (mixpanel-swift / mixpanel-android `identify`; not recorded). Hapsu links
        // nothing for an account-to-account identify from a client (spec §6.3 ⑤).
        props.$anon_distinct_id = action.replacedUserId;
      } else if (action.anonymousId) {
        props.$anon_distinct_id = mixpanelDeviceId(action.anonymousId);
      }
      break;
    default:
      throw new Error(`Unexpected /track action kind: ${action.kind}`);
  }

  return rec;
}

function buildEngageRecord(
  action: Action,
  setObj: Record<string, unknown>,
  includeMid: boolean,
): Json {
  const { device } = action;
  const skew = device.clockSkewMs;
  const eventTimeMs = action.at + skew;
  const isMobile = device.type === "ios" || device.type === "android";
  const includeTime = device.type !== "web";
  return {
    $token: TOKEN,
    $distinct_id: action.userId ?? mixpanelDeviceId(action.anonymousId as string),
    ...(action.userId ? { $user_id: action.userId } : {}),
    ...(action.anonymousId ? { $device_id: action.anonymousId } : {}),
    // Python sends float Unix seconds and RN iOS/Android send integer Unix ms; Web 2.87.0
    // `/engage/` omits `$time` and `$insert_id` (§6.3 -> random `r1:` + `time_basis = received`).
    ...(includeTime ? { $time: isMobile ? eventTimeMs : eventTimeMs / 1000 } : {}),
    $set: {
      ...setObj,
      ...(includeMid ? { hapsu_mid: action.mid } : {}),
    },
  };
}

function buildGroupRecord(action: Action): Json {
  const { device } = action;
  const skew = device.clockSkewMs;
  const eventTimeMs = action.at + skew;
  const isMobile = device.type === "ios" || device.type === "android";
  const includeTime = device.type !== "web";
  return {
    $token: TOKEN,
    $group_key: "company",
    $group_id: action.groupId,
    // Python and RN send `$time`; Web 2.87.0 `/groups/` omits `$time` and `$insert_id`.
    ...(includeTime ? { $time: isMobile ? eventTimeMs : eventTimeMs / 1000 } : {}),
    $set: { ...action.traits },
  };
}

function makeRequest(
  deviceType: DeliveryBatch["device"]["type"],
  endpoint: "/track" | "/engage" | "/groups",
  records: readonly Json[],
): RenderedRequest {
  if (deviceType === "server") {
    return {
      path: endpoint,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "python-requests/2.34.2",
      },
      body: formPlainJsonBody(records, { verbose: "1", ip: "0" }),
    };
  }
  if (deviceType === "web") {
    return {
      path: `${endpoint}/?verbose=1&ip=1`,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: `https://${HOST}`,
        referer: `https://${HOST}/`,
        "user-agent": USER_AGENT,
      },
      body: formBase64Body(records),
    };
  }
  if (deviceType === "ios") {
    return {
      path: `${endpoint}/?ip=1`,
      headers: {
        "content-type": "application/json",
        "user-agent": "Lumen/1 CFNetwork/3896 Darwin/27.2.0",
      },
      body: records,
    };
  }
  // Android native: base64-encoded JSON in form `data=`.
  return {
    path: `${endpoint}/?ip=1`,
    headers: {
      "content-type": "application/x-www-form-urlencoded; charset=utf-8",
      "user-agent": "Dalvik/2.1.0 (Linux; U; Android 16; sdk_gphone64_arm64)",
    },
    body: formBase64Body(records),
  };
}

function render(batch: DeliveryBatch): readonly RenderedRequest[] {
  const { device, actions } = batch;
  const trackRecords: Json[] = [];
  const engageRecords: Json[] = [];
  const groupRecords: Json[] = [];

  for (const action of actions) {
    if (action.kind === "identify") {
      if (device.type === "server") {
        // Server profile update: `/engage` only (no `$identify` link).
        engageRecords.push(buildEngageRecord(action, { ...action.traits }, true));
      } else {
        // Client identify: `/track` `$identify` (links `$device:` → user) + `/engage` `$set` (traits).
        trackRecords.push(buildTrackRecord(action));
        if (Object.keys(action.traits).length > 0) {
          engageRecords.push(buildEngageRecord(action, { ...action.traits }, false));
        }
      }
    } else if (action.kind === "group") {
      // Mixpanel `set_group("company", id)` updates the user's profile on `/engage` with
      // `company: [groupId]`; `get_group("company", id).set(traits)` updates the group on `/groups`.
      engageRecords.push(buildEngageRecord(action, { company: [action.groupId] }, true));
      if (Object.keys(action.traits).length > 0) {
        groupRecords.push(buildGroupRecord(action));
      }
    } else {
      trackRecords.push(buildTrackRecord(action));
    }
  }

  const out: RenderedRequest[] = [];
  if (trackRecords.length > 0) out.push(makeRequest(device.type, "/track", trackRecords));
  if (engageRecords.length > 0) out.push(makeRequest(device.type, "/engage", engageRecords));
  if (groupRecords.length > 0) out.push(makeRequest(device.type, "/groups", groupRecords));
  return out;
}

function midOf(row: StoredEvent): string | null {
  const props = row.properties as Record<string, unknown> | undefined;
  if (typeof props?.hapsu_mid === "string") return props.hapsu_mid;
  const traits = row.traits as Record<string, unknown> | undefined;
  if (typeof traits?.hapsu_mid === "string") return traits.hapsu_mid;
  // Companion `/engage` or `/groups` rows emitted alongside a primary action carry no `hapsu_mid`
  // and no client UUID `event_id` (their `event_id` is `h1:` or `r1:`).
  if (row.event_id.startsWith("h1:") || row.event_id.startsWith("r1:")) return null;
  return row.event_id.slice(-36);
}

export const mixpanelQualityRenderer: QualityRenderer = {
  protocol: "mixpanel",
  writeKey: TOKEN,
  projectId: "proj_mixpanel_rn",
  traits: {
    sessionId: false,
    separateProfileAndGroupEndpoints: true,
    serverAnonymousId: true,
  },
  delivery: (device) =>
    device === "web"
      ? { kind: "window", windowMs: 3000, max: 50, delayMs: 3000 }
      : device === "server"
        ? { kind: "window", windowMs: 1000, max: 50, delayMs: 400 }
        : { kind: "window", windowMs: 30_000, max: 50, delayMs: 1000 },
  render,
  midOf,
};
