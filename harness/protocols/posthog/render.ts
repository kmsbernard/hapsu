import { type Call, type RawRequest, type RenderContext, utf8ToBytes } from "../../core/index.ts";

const SENDER_LIB: Readonly<Record<string, { name: string; version: string; server: boolean }>> = {
  python: { name: "posthog-python", version: "7.91.4", server: true },
  web: { name: "web", version: "1.455.4", server: false },
  "rn-android": { name: "posthog-react-native", version: "4.87.3", server: false },
  "rn-ios": { name: "posthog-react-native", version: "4.87.3", server: false },
};

/**
 * Renders neutral harness `Call`s into a PostHog `/batch/` wire request (§6.4).
 * Single place where PostHog requests are constructed without an SDK.
 */
export function renderPostHogBatch(calls: readonly Call[], ctx: RenderContext): RawRequest {
  const lib = SENDER_LIB[ctx.senderId ?? "python"] ?? {
    name: "posthog-python",
    version: "7.91.4",
    server: true,
  };
  const nowIso = ctx.now.toISOString();

  const batch = calls.map((call, idx) => {
    const uuid =
      ctx.eventIds[idx] ?? `019ac9e2-0000-7000-8000-${String(idx + 1).padStart(12, "0")}`;
    const timestamp = call.timestamp ?? nowIso;
    const distinctId = call.user ?? call.anonymousId ?? `anon-${idx + 1}`;
    const properties: Record<string, unknown> = {
      ...(call.properties ?? {}),
      $lib: lib.name,
      $lib_version: lib.version,
      ...(lib.server ? { $geoip_disable: true, $is_server: true } : {}),
      ...(call.marker !== undefined ? { hapsu_step: call.marker } : {}),
    };

    let event: string;
    switch (call.kind) {
      case "track":
        event = call.name ?? "custom_event";
        break;
      case "identify":
        event = "$identify";
        if (call.anonymousId !== undefined) properties.$anon_distinct_id = call.anonymousId;
        if (call.traits !== undefined) properties.$set = call.traits;
        break;
      case "page":
        event = "$pageview";
        if (call.name !== undefined) properties.title = call.name;
        if (properties.$current_url === undefined && typeof properties.url === "string") {
          properties.$current_url = properties.url;
        }
        break;
      case "screen":
        event = "$screen";
        properties.$screen_name = call.name ?? "Screen";
        break;
      case "group":
        event = "$groupidentify";
        properties.$group_type = call.groupType ?? "company";
        properties.$group_key = call.groupId ?? "group-1";
        if (call.traits !== undefined) properties.$group_set = call.traits;
        break;
      case "alias":
        event = "$create_alias";
        properties.distinct_id = distinctId;
        properties.alias = call.previousId ?? call.anonymousId ?? `prev-${idx + 1}`;
        break;
      default:
        event = call.name ?? call.kind;
        break;
    }

    return {
      event,
      distinct_id: distinctId,
      uuid,
      timestamp,
      properties,
    };
  });

  const payload = {
    api_key: ctx.key,
    historical_migration: false,
    sent_at: nowIso,
    batch,
  };
  const body = utf8ToBytes(JSON.stringify(payload));

  return {
    method: "POST",
    path: "/batch/",
    query: "",
    headers: {
      "content-type": "application/json",
      "user-agent": `${lib.name}/${lib.version}`,
    },
    body,
  };
}
