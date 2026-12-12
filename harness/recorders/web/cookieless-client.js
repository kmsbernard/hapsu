// Served only on the synthetic site by record-cookieless.mjs (#252). Loads the pinned
// current posthog-js bundle and exposes the calls each cookieless scenario makes.
window.startCookieless = async ({ capture, key, cookielessMode }) => {
  const { default: sdk } = await import("/posthog-current.mjs");
  sdk.init(key, {
    api_host: capture,
    flags_api_host: capture,
    asset_host: capture,
    ui_host: capture,
    cookieless_mode: cookielessMode,
    autocapture: false,
    opt_out_useragent_filter: true,
    capture_pageview: false,
    capture_pageleave: false,
    disable_session_recording: true,
    disable_external_dependency_loading: true,
    request_queue_config: { flush_interval_ms: 250 },
  });
  window.ph = {
    page: (marker) => sdk.capture("$pageview", { hapsu_step: marker }),
    track: (name, marker) => sdk.capture(name, { hapsu_step: marker }),
    identify: () => sdk.identify("synthetic-web-user", { tier: "example" }),
    alias: () => sdk.alias("synthetic-web-alias"),
    optIn: () => sdk.opt_in_capturing(),
    optOut: () => sdk.opt_out_capturing(),
    state: () => ({
      distinct_id: sdk.get_distinct_id(),
      device_id: sdk.get_property("$device_id") ?? null,
      opted_in: sdk.has_opted_in_capturing(),
      opted_out: sdk.has_opted_out_capturing(),
    }),
  };
};
