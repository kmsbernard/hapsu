import {
  type Call,
  type RawRequest,
  type RenderContext,
  type Sender,
  utf8ToBytes,
} from "../../core/index.ts";

const IDENTIFY_STYLE_EVENTS = new Set([
  "$identify",
  "$create_alias",
  "$merge_dangerously",
  "$groupidentify",
  "$set",
  "$set_once",
]);

const LEGACY_OPTION_PROPERTIES: readonly (readonly [string, string])[] = [
  ["$cookieless_mode", "cookieless_mode"],
  ["$ignore_sent_at", "disable_skew_correction"],
  ["$product_tour_id", "product_tour_id"],
  ["$process_person_profile", "process_person_profile"],
];

/**
 * Builds the PostHog `/batch/` (v0) or `/i/v1/analytics/events` (Capture v1) renderer from the
 * manifest's single `senders` list so SDK version pins live in one place (§6.1, §6.4).
 *
 * Alias wire direction matches the recorded SDK fixtures:
 * - Python (`posthog` 7.x / 8.x): `distinct_id` = previous ID, `properties.alias` = new user ID.
 * - Node (`posthog-node` 6.x): `distinct_id` = new user ID, `properties.alias` = previous ID.
 */
export function createPostHogRenderer(
  senders: readonly Sender[],
): (calls: readonly Call[], ctx: RenderContext) => RawRequest {
  const senderById = new Map(senders.map((s) => [s.id, s]));

  return (calls: readonly Call[], ctx: RenderContext): RawRequest => {
    const sender = senderById.get(ctx.senderId ?? "python") ?? senders[0];
    const libName = sender?.reportsAs[0] ?? "posthog-python";
    const libVersion = sender?.version ?? "7.91.4";
    const isServer = sender?.class === "server";
    const isCaptureV1 = Boolean(sender?.id.endsWith("-v1"));
    const isNodeV1 = sender?.id === "node-v1";
    const nowIso = ctx.now.toISOString();

    const baseClientProps: Record<string, unknown> = {};
    if (sender?.id === "rn-android" || sender?.id === "rn-android-v1") {
      baseClientProps.$os_name = "Android";
      baseClientProps.$os_version = "16";
      baseClientProps.$app_version = "1.0.0";
    } else if (sender?.id === "rn-ios" || sender?.id === "rn-ios-v1") {
      baseClientProps.$os_name = "iOS";
      baseClientProps.$os_version = "18.1";
      baseClientProps.$app_version = "1.0.0";
    } else if (sender?.id === "web") {
      baseClientProps.$raw_user_agent =
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36";
      baseClientProps.$current_url = "https://example.test/page?extra=keep";
      baseClientProps.$pathname = "/page";
      baseClientProps.$host = "example.test";
      baseClientProps.$referrer = "$direct";
    }

    const batch = calls.map((call, idx) => {
      const uuid =
        ctx.eventIds[idx] ?? `019ac9e2-0000-7000-8000-${String(idx + 1).padStart(12, "0")}`;
      const timestamp = call.timestamp ?? nowIso;
      let distinctId = call.user ?? call.anonymousId ?? `anon-${idx + 1}`;
      const properties: Record<string, unknown> = {
        ...baseClientProps,
        ...(call.properties ?? {}),
        $lib: libName,
        $lib_version: libVersion,
        ...(isServer ? { $geoip_disable: true, $is_server: true } : {}),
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
        case "page": {
          event = "$pageview";
          if (call.name !== undefined) properties.title = call.name;
          if (typeof properties.url === "string") {
            const rawUrl = properties.url;
            delete properties.url;
            properties.$current_url = rawUrl;
            try {
              const parsed = new URL(rawUrl);
              properties.$pathname = parsed.pathname;
              properties.$host = parsed.host;
            } catch {
              // ignore non-URL strings
            }
          }
          break;
        }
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
        case "alias": {
          event = "$create_alias";
          const previousId = call.previousId ?? call.anonymousId ?? `prev-${idx + 1}`;
          const newUserId = call.user ?? `user-${idx + 1}`;
          if (isNodeV1) {
            distinctId = newUserId;
            properties.distinct_id = newUserId;
            properties.alias = previousId;
          } else {
            distinctId = previousId;
            properties.distinct_id = previousId;
            properties.alias = newUserId;
          }
          break;
        }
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

    if (isCaptureV1) {
      const v1Batch = batch.map((item) => {
        const props = { ...item.properties };
        const sessionId = typeof props.$session_id === "string" ? props.$session_id : undefined;
        if ("$session_id" in props) delete props.$session_id;
        const windowId = typeof props.$window_id === "string" ? props.$window_id : undefined;
        if ("$window_id" in props) delete props.$window_id;

        const options: Record<string, unknown> = {};
        for (const [legacyKey, optionKey] of LEGACY_OPTION_PROPERTIES) {
          if (legacyKey in props) {
            if (props[legacyKey] !== undefined) options[optionKey] = props[legacyKey];
            delete props[legacyKey];
          }
        }
        if (IDENTIFY_STYLE_EVENTS.has(item.event) && options.process_person_profile === undefined) {
          options.process_person_profile = true;
        }

        return {
          event: item.event,
          uuid: item.uuid,
          distinct_id: item.distinct_id,
          timestamp: item.timestamp,
          ...(sessionId !== undefined ? { session_id: sessionId } : {}),
          ...(windowId !== undefined ? { window_id: windowId } : {}),
          options,
          properties: props,
        };
      });
      const payload = {
        created_at: nowIso,
        batch: v1Batch,
      };
      const body = utf8ToBytes(JSON.stringify(payload));
      const sdkInfo = `${libName}/${libVersion}`;
      return {
        method: "POST",
        path: "/i/v1/analytics/events",
        query: "",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ctx.key}`,
          "user-agent": sdkInfo,
          "posthog-sdk-info": sdkInfo,
          "posthog-attempt": "1",
          "posthog-request-id": "019ac9e2-0000-7000-8000-000000000000",
          "posthog-request-timestamp": nowIso,
        },
        body,
      };
    }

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
        "user-agent": `${libName}/${libVersion}`,
      },
      body,
    };
  };
}
