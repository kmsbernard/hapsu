// Served only on the synthetic site. The two SDK bundles are served from npm on loopback.
window.startRecorder = async ({ protocol, capture, key, batching, automatic }) => {
  if (protocol === "segment") {
    const destination = {
      apiKey: key,
      apiHost: `${new URL(capture).host}/v1`,
      protocol: "http",
    };
    if (batching) {
      destination.deliveryStrategy = { strategy: "batching", config: { timeout: 250 } };
    }
    const sdk = window.AnalyticsNext.AnalyticsBrowser.load(
      { writeKey: key, cdnURL: capture },
      { integrations: { "Segment.io": destination } },
    );
    await sdk.ready();
    window.actions = {
      page: (name, marker) =>
        sdk.page(undefined, name ?? undefined, marker ? { hapsu_step: marker } : undefined),
      track: (name, marker) => sdk.track(name, marker ? { hapsu_step: marker } : undefined),
      identify: () => sdk.identify("synthetic-web-user", { tier: "example" }),
      group: () => sdk.group("synthetic-web-group", { plan: "example" }),
    };
  } else if (protocol === "posthog") {
    const { default: sdk } = await import("/posthog.mjs");
    sdk.init(key, {
      api_host: capture,
      flags_api_host: capture,
      asset_host: capture,
      ui_host: capture,
      disable_compression: batching,
      autocapture: false,
      opt_out_useragent_filter: true,
      capture_pageview: automatic,
      capture_pageleave: false,
      disable_external_dependency_loading: true,
      request_queue_config: { flush_interval_ms: 250 },
    });
    // A public class field in this pinned SDK, set before the first capture.
    if (batching) sdk.analyticsDefaultEndpoint = "/batch/";
    window.actions = {
      page: (_name, marker) =>
        sdk.capture("$pageview", marker ? { hapsu_step: marker } : undefined),
      track: (name, marker) => sdk.capture(name, marker ? { hapsu_step: marker } : undefined),
      identify: () => sdk.identify("synthetic-web-user", { tier: "example" }),
      group: () => sdk.group("company", "synthetic-web-group", { plan: "example" }),
    };
  } else if (protocol === "mixpanel") {
    const { default: mixpanel } = await import("/mixpanel.mjs");
    mixpanel.init(key, {
      api_host: capture,
      batch_requests: Boolean(batching),
      batch_flush_interval_ms: 250,
      track_pageview: Boolean(automatic),
      persistence: "localStorage",
      autocapture: false,
      ignore_dnt: true,
    });
    window.actions = {
      page: (_name, marker) => mixpanel.track_pageview(marker ? { hapsu_step: marker } : undefined),
      track: (name, marker) => mixpanel.track(name, marker ? { hapsu_step: marker } : undefined),
      // The batched track callback fires once the event is in the SDK's queue.
      ...(batching && {
        trackBeforePageHide: (name, marker) =>
          new Promise((resolve, reject) =>
            mixpanel.track(name, { hapsu_step: marker }, (ok) =>
              ok ? resolve() : reject(new Error("Mixpanel enqueue failed")),
            ),
          ),
      }),
      alias: (alias, original) => mixpanel.alias(alias, original),
      identify: () => {
        mixpanel.identify("synthetic-web-user");
        mixpanel.people.set({ tier: "example" });
      },
      group: () => {
        mixpanel.set_group("company", "synthetic-web-group");
        mixpanel.get_group("company", "synthetic-web-group").set({ plan: "example" });
      },
    };
  } else {
    throw new Error(`Unsupported web recorder protocol in client.js: ${String(protocol)}`);
  }
};
