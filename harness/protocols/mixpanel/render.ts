import { type Call, type RawRequest, type RenderContext, utf8ToBytes } from "../../core/index.ts";

/**
 * Renders neutral `Call[]` into a Mixpanel wire request (`POST /track?verbose=1`,
 * `POST /engage?verbose=1`, or `POST /groups?verbose=1`) (H5, §6.4; registered into
 * the Mixpanel protocol manifest in H3).
 */
export function renderMixpanel(calls: readonly Call[], ctx: RenderContext): RawRequest {
  if (calls.length === 0) {
    throw new Error("renderMixpanel requires at least one call");
  }

  const first = calls[0] as Call;
  if (first.kind === "set_profile") {
    if (calls.some((c) => c.kind !== "set_profile")) {
      throw new Error(
        "renderMixpanel cannot mix set_profile (/engage) with other call kinds in one request",
      );
    }
    const records = calls.map((call) => {
      const setObj: Record<string, unknown> = { ...(call.traits ?? call.properties ?? {}) };
      if (call.marker !== undefined) setObj.hapsu_step = call.marker;
      return {
        $token: ctx.key,
        $distinct_id: call.user ?? call.anonymousId ?? "mp-user-1",
        $set: setObj,
      };
    });
    return {
      method: "POST",
      path: "/engage",
      query: "verbose=1",
      headers: { "content-type": "application/json", accept: "text/plain" },
      body: utf8ToBytes(JSON.stringify(records)),
    };
  }

  if (first.kind === "group") {
    if (calls.some((c) => c.kind !== "group")) {
      throw new Error(
        "renderMixpanel cannot mix group (/groups) with other call kinds in one request",
      );
    }
    const records = calls.map((call) => {
      const setObj: Record<string, unknown> = { ...(call.traits ?? call.properties ?? {}) };
      if (call.marker !== undefined) setObj.hapsu_step = call.marker;
      return {
        $token: ctx.key,
        $group_key: call.groupType ?? "company",
        $group_id: call.groupId ?? "org-1",
        $set: setObj,
      };
    });
    return {
      method: "POST",
      path: "/groups",
      query: "verbose=1",
      headers: { "content-type": "application/json", accept: "text/plain" },
      body: utf8ToBytes(JSON.stringify(records)),
    };
  }

  if (calls.some((c) => c.kind === "set_profile" || c.kind === "group")) {
    throw new Error(
      "renderMixpanel cannot mix /track calls with set_profile (/engage) or group (/groups) in one request",
    );
  }

  const baseSec = Math.floor(ctx.now.getTime() / 1000);
  const events = calls.map((call, idx) => {
    const eventId = ctx.eventIds[idx] ?? `mp-render-${idx + 1}`;
    const timeVal = call.timestamp
      ? Math.floor(Date.parse(call.timestamp) / 1000)
      : baseSec - Math.max(0, calls.length - 1 - idx);

    const mpLib =
      ctx.senderId === "web" ? "web" : ctx.senderId?.startsWith("rn-") ? "react-native" : "python";
    const props: Record<string, unknown> = {
      token: ctx.key,
      time: timeVal,
      $insert_id: eventId,
      mp_lib: mpLib,
      ...(call.properties ?? {}),
    };
    if (call.marker !== undefined) {
      props.hapsu_step = call.marker;
    }

    if (call.kind === "identify") {
      const userId = call.user ?? "mp-user-1";
      const anonId = call.anonymousId ?? "$device:mp-anon-1";
      return {
        event: "$identify",
        properties: {
          ...props,
          distinct_id: userId,
          $identified_id: userId,
          $anon_id: anonId,
          $anon_distinct_id: anonId,
          ...(call.traits ?? {}),
        },
      };
    }

    if (call.kind === "alias") {
      return {
        event: "$create_alias",
        properties: {
          ...props,
          distinct_id: call.previousId ?? call.anonymousId ?? "mp-prev-1",
          alias: typeof props.alias === "string" ? props.alias : (call.user ?? "mp-user-1"),
        },
      };
    }

    if (call.kind === "page") {
      const pageProps: Record<string, unknown> = { ...props };
      let currentUrl =
        typeof pageProps.$current_url === "string"
          ? pageProps.$current_url
          : "https://synthetic.example.test/pricing";
      if (typeof pageProps.url === "string") {
        currentUrl = pageProps.url;
        delete pageProps.url;
        try {
          const parsed = new URL(currentUrl);
          if (pageProps.current_url_path === undefined) {
            pageProps.current_url_path = parsed.pathname;
          }
          if (pageProps.current_url_search === undefined && parsed.search.length > 0) {
            pageProps.current_url_search = parsed.search;
          }
        } catch {
          // ignore non-URL strings
        }
      }
      if (call.name !== undefined && pageProps.current_page_title === undefined) {
        pageProps.current_page_title = call.name;
      }
      return {
        event: "$mp_web_page_view",
        properties: {
          ...pageProps,
          distinct_id: call.user ?? call.anonymousId ?? "$device:mp-anon-1",
          $current_url: currentUrl,
        },
      };
    }

    if (call.kind === "screen") {
      return {
        event: "$mp_page_view",
        properties: {
          ...props,
          distinct_id: call.user ?? call.anonymousId ?? "$device:mp-anon-1",
          current_page_title: call.name ?? "Home",
        },
      };
    }

    return {
      event: call.name ?? "Synthetic Event",
      properties: {
        ...props,
        distinct_id: call.user ?? call.anonymousId ?? "$device:mp-anon-1",
      },
    };
  });

  return {
    method: "POST",
    path: "/track",
    query: "verbose=1",
    headers: { "content-type": "application/json", accept: "text/plain" },
    body: utf8ToBytes(JSON.stringify(events)),
  };
}
