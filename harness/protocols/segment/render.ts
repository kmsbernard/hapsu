import {
  type Call,
  type RawRequest,
  type RenderContext,
  type Sender,
  utf8ToBytes,
} from "../../core/index.ts";

/**
 * Builds the Segment `/v1/batch` (or `/v1/b` for client mobile/web batches) renderer from the
 * manifest's single `senders` list so SDK version pins live in one place (§6.1, §6.4).
 */
export function createSegmentRenderer(
  senders: readonly Sender[],
): (calls: readonly Call[], ctx: RenderContext) => RawRequest {
  const senderById = new Map(senders.map((s) => [s.id, s]));

  return (calls: readonly Call[], ctx: RenderContext): RawRequest => {
    const sender = senderById.get(ctx.senderId ?? "python") ?? senders[0];
    const libName = sender?.reportsAs[0] ?? "analytics-python";
    const libVersion =
      sender?.id === "web" ? `next-${sender.version}` : (sender?.version ?? "2.4.0");
    const isClient = sender?.class === "client";
    const nowIso = ctx.now.toISOString();

    const baseContext: Record<string, unknown> = {
      library: { name: libName, version: libVersion },
    };
    if (sender?.id === "rn-android" || sender?.id === "rn-legacy") {
      baseContext.os = { name: "Android", version: "16" };
      baseContext.app = { version: "1.0.0" };
    } else if (sender?.id === "rn-ios") {
      baseContext.os = { name: "iOS", version: "18.1" };
      baseContext.app = { version: "1.0.0" };
    } else if (sender?.id === "web") {
      baseContext.userAgent =
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36";
      baseContext.page = {
        url: "https://example.test/page?extra=keep",
        path: "/page",
        search: "?extra=keep",
        title: "Example Page",
        referrer: "",
      };
    }

    const batch = calls.map((call, idx) => {
      const messageId = ctx.eventIds[idx] ?? `seg-render-${idx + 1}`;
      const timestamp = call.timestamp ?? nowIso;
      const msgContext: Record<string, unknown> = structuredClone(baseContext);
      const msg: Record<string, unknown> = {
        type: call.kind,
        messageId,
        timestamp,
        integrations: {},
        context: msgContext,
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
        case "page": {
          msg.name = call.name ?? "Page";
          if (typeof props.url === "string") {
            try {
              const parsed = new URL(props.url);
              msgContext.page = {
                url: parsed.href,
                path: parsed.pathname,
                search: parsed.search,
                title: call.name ?? "Page",
                referrer: "",
              };
            } catch {
              // keep default page context
            }
          }
          msg.properties = props;
          break;
        }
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
    const path = isClient ? "/v1/b" : "/v1/batch";
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": `${libName}/${libVersion}`,
    };
    if (!isClient) {
      headers.authorization = `Basic ${btoa(`${ctx.key}:`)}`;
    }

    return {
      method: "POST",
      path,
      query: "",
      headers,
      body,
    };
  };
}
