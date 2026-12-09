import rnAndroid from "../../../fixtures/segment/rn-android/2.24.2/recorded-android/baseline-segment-2.json" with {
  type: "json",
};
import rnIos from "../../../fixtures/segment/rn-ios/2.24.2/recorded-ios/baseline-segment-2.json" with {
  type: "json",
};
import web from "../../../fixtures/segment/web/1.84.4/recorded/segment-android-19.json" with {
  type: "json",
};
import { isoMs } from "../scenario.ts";
import type { Action, DeliveryBatch, QualityRenderer, RenderedRequest } from "../types.ts";
import { clone, recordedEvent } from "./template.ts";

type Json = Record<string, unknown>;

const WRITE_KEY = "FAKE_WRITE_KEY_rn";
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const isTrack = (event: Json) => event.type === "track";
const TEMPLATES = {
  web: recordedEvent(web, isTrack),
  ios: recordedEvent(rnIos, isTrack),
  android: recordedEvent(rnAndroid, isTrack),
};

/** analytics.js (web), analytics-react-native (iOS, Android) and analytics-python (backend). */
function event(action: Action, sendAt: number): Json {
  const { device } = action;
  const skew = device.clockSkewMs;
  let e: Json;
  if (device.type === "server") {
    // analytics-python: the account ID, and the device's anonymous ID when the backend knows it
    // (`track(user_id=..., anonymous_id=...)`). A non-identify call with both yields an
    // `observed` edge (spec §6.3 ②).
    e = {
      type: action.kind,
      messageId: action.mid,
      timestamp: isoMs(action.at).replace("Z", "+00:00"),
      integrations: {},
      context: { library: { name: "analytics-python", version: "2.4.0" } },
      userId: action.userId,
      anonymousId: action.anonymousId,
    };
  } else if (device.type === "web") {
    e = clone(TEMPLATES.web);
    for (const key of ["event", "properties", "userId", "anonymousId"]) delete e[key];
    e.type = action.kind;
    e.timestamp = isoMs(action.at + skew);
    e.sentAt = isoMs(sendAt + skew);
    e.messageId = `ajs-next-${action.at}-${action.mid}`;
    e.anonymousId = action.anonymousId;
    e.userId = action.userId;
    e.writeKey = WRITE_KEY;
    const page = action.state.page;
    const url = page?.url ?? "";
    const context = e.context as Json;
    context.userAgent = USER_AGENT;
    context.userAgentData = {
      brands: [{ brand: "Chromium", version: "142" }],
      mobile: false,
      platform: "macOS",
    };
    context.timezone = "Asia/Seoul";
    context.page = {
      path: page?.path ?? "/",
      referrer: page?.referrer ?? "",
      search: url.includes("?") ? `?${url.split("?")[1]}` : "",
      title: page?.title ?? "",
      url,
    };
    // analytics.js reads the campaign from the current URL, so only the landing page has one.
    context.campaign = page?.utm
      ? { source: page.utm.source, medium: page.utm.medium, name: page.utm.campaign }
      : {};
  } else {
    e = clone(TEMPLATES[device.type]);
    for (const key of ["event", "properties", "userId", "anonymousId"]) delete e[key];
    e.type = action.kind;
    e.timestamp = isoMs(action.at + skew);
    e.messageId = action.mid;
    e.anonymousId = action.anonymousId;
    if (action.userId) e.userId = action.userId;
    const context = e.context as Json;
    Object.assign(context.app as Json, {
      name: "Lumen",
      namespace: "example.lumen",
      version: device.appVersion,
    });
    (context.device as Json).id = device.hardwareId;
    context.instanceId = device.hardwareId.toLowerCase();
    // 2.24.x sends an empty object here (all recordings do); older versions repeated the traits.
    context.traits = {};
  }
  switch (action.kind) {
    case "track":
      e.event = action.name;
      e.properties = { ...action.props };
      break;
    case "page": {
      const page = action.page;
      e.properties = {
        path: page?.path,
        referrer: page?.referrer,
        search: ((e.context as Json).page as Json | undefined)?.search ?? "",
        title: page?.title,
        url: page?.url,
      };
      break;
    }
    case "screen":
      e.name = action.name;
      e.properties = {};
      break;
    case "identify":
      e.traits = { ...action.traits };
      break;
    case "group":
      e.groupId = action.groupId;
      e.traits = { ...action.traits };
      break;
  }
  return e;
}

const WEB_PATH = { track: "t", page: "p", identify: "i", group: "g", screen: "s" } as const;

function render(batch: DeliveryBatch): RenderedRequest {
  const { device, sendAt } = batch;
  const events = batch.actions.map((action) => event(action, sendAt));
  if (device.type === "web") {
    return {
      path: `/v1/${WEB_PATH[(batch.actions[0] as Action).kind]}`,
      headers: {
        "content-type": "text/plain",
        authorization: `Basic ${btoa(`${WRITE_KEY}:`)}`,
        origin: "https://lumen.example",
        referer: "https://lumen.example/",
        "user-agent": USER_AGENT,
      },
      body: events[0],
    };
  }
  if (device.type === "server") {
    return {
      path: "/v1/batch",
      headers: {
        "content-type": "application/json",
        "user-agent": "analytics-python/2.4.0",
        authorization: `Basic ${btoa(`${WRITE_KEY}:`)}`,
      },
      body: {
        batch: events,
        sentAt: isoMs(sendAt).replace("Z", "000+00:00"),
        writeKey: WRITE_KEY,
      },
    };
  }
  return {
    path: "/v1/b",
    headers: {
      "content-type": "application/json; charset=utf-8",
      "user-agent": "Lumen/1 CFNetwork/3896 Darwin/27.2.0",
    },
    body: { batch: events, sentAt: isoMs(sendAt + device.clockSkewMs), writeKey: WRITE_KEY },
  };
}

export const segmentQualityRenderer: QualityRenderer = {
  protocol: "segment",
  writeKey: WRITE_KEY,
  projectId: "proj_segment_rn",
  traits: { sessionId: false, serverAnonymousId: true },
  delivery: (device) =>
    device === "web"
      ? { kind: "each", delayMs: 120 }
      : device === "server"
        ? { kind: "window", windowMs: 1000, max: 100, delayMs: 400 }
        : { kind: "window", windowMs: 30_000, max: 20, delayMs: 1000 },
  render,
};
