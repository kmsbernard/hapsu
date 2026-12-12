// Served only on the synthetic site by record-no-storage.mjs (#252). Starts one SDK with a
// configuration that keeps no identity in the browser and exposes the calls each scenario makes.
window.startNoStorage = async ({ protocol, capture, key, mode }) => {
  if (protocol === "mixpanel") {
    const { default: mixpanel } = await import("/mixpanel.mjs");
    const base = {
      api_host: capture,
      batch_requests: false,
      ignore_dnt: true,
    };
    const config =
      mode === "exempt"
        ? {
            ...base,
            consent_mode: "exempt",
            autocapture: {
              pageview: "full-url",
              click: true,
              scroll: true,
              page_leave: true,
              input: false,
              submit: false,
              dead_click: false,
              rage_click: false,
            },
          }
        : { ...base, disable_persistence: true, track_pageview: true, autocapture: false };
    mixpanel.init(key, config);
    window.sdk = {
      track: (name, marker) => mixpanel.track(name, { hapsu_step: marker }),
      optIn: () => mixpanel.opt_in_tracking(),
      state: () => ({
        distinct_id: mixpanel.get_distinct_id() ?? null,
        device_id: mixpanel.get_property("$device_id") ?? null,
      }),
    };
  } else if (protocol === "segment") {
    const sdk = window.AnalyticsNext.AnalyticsBrowser.load(
      { writeKey: key, cdnURL: capture },
      {
        disableClientPersistence: true,
        integrations: {
          "Segment.io": { apiKey: key, apiHost: `${new URL(capture).host}/v1`, protocol: "http" },
        },
      },
    );
    const [analytics] = await sdk;
    window.sdk = {
      page: (marker) => sdk.page(undefined, undefined, { hapsu_step: marker }),
      track: (name, marker) => sdk.track(name, { hapsu_step: marker }),
      state: () => ({ anonymous_id: analytics.user().anonymousId() ?? null }),
    };
  } else if (protocol === "posthog") {
    const { default: posthog } = await import("/posthog-current.mjs");
    posthog.init(key, {
      api_host: capture,
      flags_api_host: capture,
      asset_host: capture,
      ui_host: capture,
      persistence: "memory",
      autocapture: false,
      opt_out_useragent_filter: true,
      capture_pageview: false,
      capture_pageleave: false,
      disable_session_recording: true,
      disable_external_dependency_loading: true,
      request_queue_config: { flush_interval_ms: 250 },
    });
    window.sdk = {
      page: (marker) => posthog.capture("$pageview", { hapsu_step: marker }),
      track: (name, marker) => posthog.capture(name, { hapsu_step: marker }),
      state: () => ({
        distinct_id: posthog.get_distinct_id(),
        device_id: posthog.get_property("$device_id") ?? null,
      }),
    };
  } else {
    throw new Error(`Unsupported protocol in no-storage-client.js: ${String(protocol)}`);
  }
};
