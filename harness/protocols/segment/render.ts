import { type Call, type RawRequest, type RenderContext, utf8ToBytes } from "../../core/index.ts";

const SENDER_LIBRARY: Readonly<Record<string, { name: string; version: string }>> = {
  python: { name: "analytics-python", version: "2.4.0" },
  web: { name: "analytics.js", version: "next-1.84.4" },
  "rn-android": { name: "analytics-react-native", version: "2.24.2" },
  "rn-ios": { name: "analytics-react-native", version: "2.24.2" },
  "rn-legacy": { name: "analytics-react-native", version: "2.20.5" },
};

/**
 * Renders neutral harness `Call`s into a Segment `/v1/batch` wire request (§6.4).
 * Single place where Segment requests are constructed without an SDK.
 */
export function renderSegmentBatch(calls: readonly Call[], ctx: RenderContext): RawRequest {
  const lib = SENDER_LIBRARY[ctx.senderId ?? "python"] ?? {
    name: "analytics-python",
    version: "2.4.0",
  };
  const nowIso = ctx.now.toISOString();

  const batch = calls.map((call, idx) => {
    const messageId = ctx.eventIds[idx] ?? `seg-render-${idx + 1}`;
    const timestamp = call.timestamp ?? nowIso;
    const msg: Record<string, unknown> = {
      type: call.kind,
      messageId,
      timestamp,
      integrations: {},
      context: { library: { ...lib } },
    };

    if (call.user !== undefined) msg.userId = call.user;
    if (call.anonymousId !== undefined) msg.anonymousId = call.anonymousId;
    if (call.user === undefined && call.anonymousId === undefined) {
      msg.anonymousId = `anon-${idx + 1}`;
    }

    const props: Record<string, unknown> = { ...(call.properties ?? {}) };
    if (call.marker !== undefined && call.kind !== "identify" && call.kind !== "alias") {
      props.hapsu_step = call.marker;
    }

    switch (call.kind) {
      case "track":
        msg.event = call.name ?? "Custom Event";
        msg.properties = props;
        break;
      case "identify":
        msg.traits = {
          ...(call.traits ?? {}),
          ...(call.marker !== undefined ? { hapsu_step: call.marker } : {}),
        };
        break;
      case "page":
        msg.name = call.name ?? "Page";
        msg.properties = props;
        break;
      case "screen":
        msg.name = call.name ?? "Screen";
        msg.properties = props;
        break;
      case "group":
        msg.groupId = call.groupId ?? "group-1";
        msg.traits = {
          ...(call.traits ?? {}),
          ...(call.marker !== undefined ? { hapsu_step: call.marker } : {}),
        };
        break;
      case "alias":
        msg.previousId = call.previousId ?? call.anonymousId ?? `prev-${idx + 1}`;
        msg.userId = call.user ?? `user-${idx + 1}`;
        break;
      default:
        msg.type = "track";
        msg.event = call.name ?? call.kind;
        msg.properties = props;
        break;
    }
    return msg;
  });

  const payload = {
    batch,
    sentAt: nowIso,
    writeKey: ctx.key,
  };
  const body = utf8ToBytes(JSON.stringify(payload));
  const basic = btoa(`${ctx.key}:`);

  return {
    method: "POST",
    path: "/v1/batch",
    query: "",
    headers: {
      "content-type": "application/json",
      authorization: `Basic ${basic}`,
      "user-agent": `${lib.name}/${lib.version}`,
    },
    body,
  };
}
