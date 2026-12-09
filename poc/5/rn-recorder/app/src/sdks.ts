import AsyncStorage from "@react-native-async-storage/async-storage";
import { createClient, type SegmentClient } from "@segment/analytics-react-native";
import { Mixpanel } from "mixpanel-react-native";
import PostHog from "posthog-react-native";
import { MIXPANEL_TOKEN, POSTHOG_API_KEY, SEGMENT_WRITE_KEY } from "./config";

export interface Sdks {
  segment: SegmentClient;
  posthog: PostHog;
  mixpanel: Mixpanel;
}

/**
 * All three SDKs pointed at the recorder, configured only through documented options. Flush
 * settings stay at the SDK defaults (Segment: 20 events / 30 s; PostHog: 20 events / 10 s;
 * Mixpanel: 50 events / 60 s), because the retry recordings must show what an app with default
 * settings does.
 */
export async function createSdks(base: string): Promise<Sdks> {
  // `allowInsecureProxy` exists from 2.24.1; the legacy variant (2.20.5, `variants/segment-legacy`)
  // has no such option and never rejects http:// proxies. A typed variable (not an inline literal)
  // keeps both pins type-checking against the same source.
  const segmentConfig: Parameters<typeof createClient>[0] & { allowInsecureProxy?: boolean } = {
    writeKey: SEGMENT_WRITE_KEY,
    // brief 6.2: `proxy` + `useSegmentEndpoints` → POST <base>/v1/b; `cdnProxy` → GET
    // <base>/v1/projects/<key>/settings; `defaultSettings` covers a failed settings call.
    // 2.24.1+ rejects http:// proxies by default; allow it for the local HTTP recorder.
    proxy: `${base}/v1`,
    cdnProxy: `${base}/v1`,
    allowInsecureProxy: base.startsWith("http://"),
    useSegmentEndpoints: true,
    defaultSettings: { integrations: { "Segment.io": {} } },
    // Off by default; on here so background / foreground produce events to record.
    trackAppLifecycleEvents: true,
    debug: true,
  };
  const segment = createClient(segmentConfig);
  const posthog = new PostHog(POSTHOG_API_KEY, {
    host: base,
    // The 4.x default; stated so the recording does not depend on it changing.
    captureAppLifecycleEvents: true,
    enableSessionReplay: false,
  });
  const jsMode = process.env.EXPO_PUBLIC_MIXPANEL_JS_MODE === "1";
  // mixpanel-plan §6: pass serverURL at init without trailing slash (avoids `//track/`).
  const mixpanel = jsMode
    ? new Mixpanel(MIXPANEL_TOKEN, true, false, AsyncStorage)
    : new Mixpanel(MIXPANEL_TOKEN, true, true);
  await mixpanel.init(false, {}, base.replace(/\/$/, ""), false);
  return { segment, posthog, mixpanel };
}
