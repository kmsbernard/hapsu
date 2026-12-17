# Connecting SDKs & Webhooks (Segment, PostHog, Mixpanel & RevenueCat)

Hapsu exposes protocol-compatible adapters on `hapsu-ingest` so existing **Segment**, **PostHog** (legacy and Capture v1), and **Mixpanel** SDKs — across **React Native, Web, Python, and Node** — plus **RevenueCat webhooks** can send events into one canonical Apache Iceberg schema without rewriting application tracking calls. Standalone `mixpanel-swift` and `mixpanel-android` apps are supported by the same Mixpanel adapter and covered by the React Native native-mode checks.

**Guides (in order):** [1. Getting Started](./getting-started.md) · **2. Connecting SDKs & Webhooks** · [3. Agent & Analyst SQL Guide](./sql-guide.md) · [4. Production Operations](./operations.md) · [5. Costs & Spend Bounds](./costs-and-quotas.md) · [6. Privacy, Security & GDPR](./privacy-security-gdpr.md) · [7. Migrating from PostHog](./migrating-from-posthog.md) · [8. Migrating from Mixpanel](./migrating-from-mixpanel.md)

**On this page:** [1. Supported Versions](#1-supported--pinned-sdk-versions-v0) · [2. Setup Snippets](#2-quick-setup-snippets) · [3. Best Practices](#3-instrumentation-best-practices--migration-notes) · [4. Verification](#4-verifying-your-integration-end-to-end) · [5. Write Keys](#5-write-keys--multi-project-routing) · [6. HTTP Routes](#6-supported-http-routes) · [7. Normalization](#7-normalization--mapping-highlights) · [8. Limits & Retries](#8-payload-limits--error-response-policy) · [9. RevenueCat Webhooks](#9-webhook-sources-revenuecat)

---

## 1. Supported & Pinned SDK Versions (v0)

Pin your SDKs to the tested major/minor ranges below. Wire format, normalization, and retry behavior were contract-tested against these versions.

| Protocol | Platform | Package | Supported v0 version | Notes |
|---|---|---|---|---|
| **Segment** | React Native | `@segment/analytics-react-native` (MIT) | **`2.24.x`** (tested `2.24.2`) | Native modules required (**Expo Go not supported**). Tested on both iOS and Android. **Do not use `<= 2.22.x`**: older versions retry `401` indefinitely on revoked write keys. |
| **Segment** | Web | `@segment/analytics-next` (MIT) | recorded with `1.84.4` | Default one-call-per-event transport and the batching strategy both work. Sends no session ID. **Verification scope:** Playwright recordings (Desktop Chromium, emulated Pixel 7 Chromium, emulated iPhone 15 WebKit) replayed locally as exact wire requests and through a live Cloudflare stack as rewritten JSON payloads; direct browser-to-deployed-Worker E2E and physical mobile browser tests remain ahead of the v0 release. |
| **Segment** | Python server | `segment-analytics-python` (MIT) | **`2.4.x`** (tested `2.4.0`) | Supports `gzip=True`. Numeric `user_id` values are converted to strings losslessly. |
| **PostHog** | React Native (Legacy v0) | `posthog-react-native` (MIT) | **`4.x`** (tested `4.90.1`) | Bare/dev builds on iOS and Android (`host` only; posts to `/batch/`). **Expo Go is out of scope in v0.** |
| **PostHog** | React Native (Capture v1) | `posthog-react-native` (MIT) | **`5.x`** (tested `5.2.4`) | Bare/dev builds on iOS and Android (`host` only; posts to `/i/v1/analytics/events` with `Authorization: Bearer`). Retries `429` (honoring `Retry-After`) and `503` with exponential backoff, persists across app restarts, and halves batches on `413`. **Expo Go is out of scope in v0.** |
| **PostHog** | Web | `posthog-js` (MIT) | recorded with `1.462.0` | Default transport (`/e/`, headerless gzip) works as is. Feature flags, session replay, and surveys are answered as disabled. **Verification scope:** Playwright recordings across Desktop Chromium, emulated Pixel 7 Chromium, and emulated iPhone 15 WebKit replayed locally as exact wire requests and through a live Cloudflare stack as rewritten JSON payloads; direct browser-to-deployed-Worker E2E and physical mobile browser tests remain ahead of the v0 release. |
| **PostHog** | Python server (Legacy v0) | `posthog` (MIT) | **`7.x` (V0 mode, tested `7.91.4`)** | Legacy `/batch/` and `/i/v0/ai/batch/` capture (`api_key` in body). |
| **PostHog** | Python server (Capture v1) | `posthog` (MIT) | **`8.x` (Capture v1, tested `8.17.4`)** | Current Capture v1 protocol (`/i/v1/analytics/events` and `/i/v1/ai/events`, `Authorization: Bearer`). Supports uncompressed JSON (default) and `capture_compression="gzip"`. |
| **PostHog** | Node server (Capture v1) | `posthog-node` (MIT) | **`6.x` (Capture v1, tested `6.10.0`)** | Current Capture v1 protocol (`/i/v1/analytics/events` and `/i/v1/ai/events`, `Authorization: Bearer`, `Content-Encoding: gzip` by default). |
| **Mixpanel** | React Native (iOS native, Android native, & pure-JS / Expo Go) | `mixpanel-react-native` (Apache-2.0) | **`4.x`** (tested `4.1.1`) | Three senders: iOS native (`mixpanel-swift` 7.1.0), Android native (`mixpanel-android` 8.12.0), and pure-JS mode (`AsyncStorage`, works in Expo Go). Standalone `mixpanel-swift` and `mixpanel-android` apps are supported by the same native-mode contract. Pass `serverURL` at `init()` with no trailing slash. |
| **Mixpanel** | Web | `mixpanel-browser` (Apache-2.0) | recorded with `2.87.0` | Batched (default, `verbose=1`) and unbatched transports both work, including `sendBeacon` on `pagehide`. Sends no `sent_at` or `session_id`; `/engage` and `/groups` omit `$insert_id` and `$time` (receive `r1:` IDs). Verified via Playwright recordings across Desktop Chromium, emulated Pixel 7 Chromium, and emulated iPhone 15 WebKit replayed as exact wire requests in CI. |
| **Mixpanel** | Python server | `mixpanel` (Apache-2.0) | **`5.x`** (tested `5.6.0`) | `Consumer` and `BufferedConsumer` over HTTPS (`api_host` bare hostname, no scheme). `alias()` is hardcoded to `api.mixpanel.com` in the SDK and never reaches Hapsu; `import_data()` (`/import`) is not supported; import history with `hapsu import mixpanel` instead (measured live on a Mixpanel test project and tested offline against sanitized live recordings; the seeded-day live check is tracked in [#246](https://github.com/kmsbernard/hapsu/issues/246), see [Migrating from Mixpanel](./migrating-from-mixpanel.md)). See the synchronous `429` blocking caution below. |

> **PostHog protocol versions:** Current PostHog server and React Native SDKs (`posthog` 8.x, `posthog-node` 6.x, `posthog-react-native` 5.x) send Capture v1 (`/i/v1/analytics/events`). The legacy V0 `/batch/` path is kept for older SDK versions (`posthog` 7.x, `posthog-react-native` 4.x and earlier); `posthog-js` still posts to the legacy `/e/` route.

> **Additional Segment SDKs accepted via `POST /v1/import`:** `analytics-ruby`, `analytics-java`, `Analytics.NET`, and classic `analytics-android` post batches to `POST /v1/import`. Hapsu serves `POST /v1/import` as an alias of `POST /v1/batch` (same Basic Auth / body `writeKey`, batch parsing, quota/rate-limiting, and timestamp normalization rules). These SDKs are **accepted, not verified by live recording in v0**.

---

## 2. Quick Setup Snippets

**Jump to your SDK:**
- **Segment:** [React Native](#segment--react-native-segmentanalytics-react-native-224x) · [Web](#segment--web-segmentanalytics-next) · [Python](#segment--python-segment-analytics-python-24x)
- **PostHog:** [React Native](#posthog--react-native-posthog-react-native-4x--5x) · [Web](#posthog--web-posthog-js) · [Python](#posthog--python-posthog-8x-capture-v1--7x-v0) · [Node](#posthog--node-posthog-node-6x-capture-v1)
- **Mixpanel:** [React Native](#mixpanel--react-native-mixpanel-react-native-411) · [Web](#mixpanel--web-mixpanel-browser-2870) · [Python](#mixpanel--python-mixpanel-560)
- **Webhooks:** [RevenueCat](#9-webhook-sources-revenuecat)

Replace `<INGEST_URL>` with your `hapsu-ingest` origin (no trailing slash, e.g. `https://events.example.com` or `https://hapsu-demo-ingest.<subdomain>.workers.dev`) and `<WRITE_KEY>` with a key configured in `INGEST_WRITE_KEYS` (`hapsu keys list --name <instance>` shows them).

### Segment — React Native (`@segment/analytics-react-native` 2.24.x)

```ts
import { createClient } from "@segment/analytics-react-native";

export const analytics = createClient({
  writeKey: "<WRITE_KEY>",
  proxy: "<INGEST_URL>/v1",
  cdnProxy: "<INGEST_URL>/v1",
  useSegmentEndpoints: true,
  // Optional: avoids a startup GET /v1/projects/:writeKey/settings round-trip.
  defaultSettings: {
    integrations: {
      "Segment.io": {},
    },
  },
});
```

- `proxy` + `useSegmentEndpoints: true` causes the SDK to post batches to `<INGEST_URL>/v1/b` and fetch settings from `<INGEST_URL>/v1/projects/<WRITE_KEY>/settings`.
- By default, `@segment/analytics-react-native` only allows `https://` proxies. For local HTTP development against `wrangler dev`, add `allowInsecureProxy: true` (never enable in production).
- Providing `defaultSettings` lets the SDK flush immediately on cold start while `GET /v1/projects/:writeKey/settings` still returns `{"integrations":{"Segment.io":{}}}` if fetched.

### Segment — Web (`@segment/analytics-next`)

```js
import { AnalyticsBrowser } from "@segment/analytics-next";

const analytics = AnalyticsBrowser.load(
  // cdnURL: where the SDK fetches /v1/projects/<writeKey>/settings.
  { writeKey: "<SEGMENT_WRITE_KEY>", cdnURL: "https://<ingest-host>" },
  // apiKey is required here: Hapsu's settings response carries none, and without it the SDK
  // sends no write key and every upload is answered 401.
  {
    integrations: {
      "Segment.io": {
        apiKey: "<SEGMENT_WRITE_KEY>",
        apiHost: "<ingest-host>/v1",
        protocol: "https",
      },
    },
  },
);
analytics.page();
analytics.track("Order Completed", { revenue: 49.99, currency: "USD" });
```

- **`disableClientPersistence: true`:** a new random `anonymousId` on every page load, stored as an ordinary `anonymous` ID, so unique-visitor counts come close to page loads. Segment has no mode that sends one fixed ID or no ID. See [modes that keep no visitor ID](#posthog--web-posthog-js).

### Segment — Python (`segment-analytics-python` 2.4.x)

```python
import segment.analytics as analytics

analytics.write_key = "<WRITE_KEY>"
analytics.host = "<INGEST_URL>"   # posts to <INGEST_URL>/v1/batch
analytics.gzip = True             # recommended; reduces bandwidth and egress

analytics.identify("user-42", {"plan": "pro"})
analytics.track("user-42", "Order Completed", {"amount": 49.99, "currency": "USD"})
analytics.flush()
```

### PostHog — React Native (`posthog-react-native` 4.x / 5.x)

```ts
import PostHog from "posthog-react-native";

export const posthog = new PostHog("<WRITE_KEY>", {
  host: "<INGEST_URL>",           // 5.x posts to /i/v1/analytics/events; 4.x posts to /batch/
  enableSessionReplay: false,     // Hapsu discards $snapshot payloads
});
```

- Hapsu answers startup remote config (`GET /array/:token/config`) with `hasFeatureFlags: false`, `sessionRecording: false`, `surveys: false`, and `supportedCompression: ["gzip", "gzip-js"]` so the SDK skips unnecessary feature-flag / replay polling.

### PostHog — Web (`posthog-js`)

```js
import posthog from "posthog-js";

posthog.init("<POSTHOG_PROJECT_KEY>", {
  api_host: "https://<ingest-host>",
  disable_external_dependency_loading: true, // no lazy-loaded scripts from PostHog's CDN
});
posthog.capture("order_completed", { amount: 49.99, currency: "USD" });
```

The ingest host may be on a different origin from your site: every route answers CORS preflights and echoes the request's `Origin`. Web events get `platform = 'web'` on every device, and populate `page_host`, `page_path`, and `referrer_host` (see [Web pages & traffic sources](./sql-guide.md#web-pages--traffic-sources) for how protocols differ on the referrer).

**Modes that keep no visitor ID ([#252](https://github.com/kmsbernard/hapsu/issues/252)).** Browser SDKs can run without client storage, and Hapsu stores what they send in one of two ways. Recorded on posthog-js 1.458.9, `@segment/analytics-next` 1.84.4 and `mixpanel-browser` 2.87.0:

- **A new random ID on every page load.** posthog-js `persistence: 'memory'`, Segment `disableClientPersistence: true` and Mixpanel `disable_persistence: true` keep a random ID in memory only. Hapsu stores these as ordinary `anonymous` IDs, because nothing in the payload says that persistence is off. Each page load counts as a new visitor: unique-visitor counts come close to the number of page loads, and a visit that spans pages cannot be followed. The Segment point rests on the SDK source, because Segment's documentation page could not be read when this was checked (2026-12-12).
- **One ID shared by every visitor.** Hapsu stores these rows with `distinct_id_kind = 'shared'`, so they never count as a person:
  - posthog-js `cookieless_mode: "always"`, or `"on_reject"` after `opt_out_capturing()`, sends `$posthog_cookieless` for every visitor. PostHog's servers count visitors with a daily visitor hash; Hapsu does not compute that hash ([#253](https://github.com/kmsbernard/hapsu/issues/253)). Hapsu accepts these events but cannot count visitors for them. To count visitors, use the default persistence or `persistence: 'localStorage'` (after consent where your consent rules require it).
  - `mixpanel-browser` `consent_mode: 'exempt'` sends events with no ID at all before consent. Hapsu stores them under `$mp_exempt`; see [Mixpanel — Web](#mixpanel--web-mixpanel-browser-2870).

What `shared` rows mean for queries:

- Events are counted as events (page views, clicks), but unique visitors, funnels, retention and sessions are not available for them. `metric_timeseries` `active_users` and `funnel` leave them out and report how many events they left out (`data.shared_events_excluded`). `get_user_timeline` refuses a shared ID, and `resolve_identity` links it to no one.
- Hapsu never links a shared ID to an account. posthog-js still sends `$identify` with `$anon_distinct_id: "$posthog_cookieless"` when `identify()` is called in this mode. Hapsu stores that row with `anonymous_id` NULL and writes no identity edge, and a `$create_alias` that involves a shared ID writes no edge either. The identified user's own later events are stored under the user's ID as usual.
- A GDPR erase never deletes `shared` rows, and `hapsu queue-delete-user` refuses a shared ID ([privacy guide](./privacy-security-gdpr.md#which-rows-are-deleted-and-shared-device-protection)).
- Rows stored by Hapsu `0.1.0-rc.2` or earlier keep `$posthog_cookieless` under `distinct_id_kind = 'anonymous'`, with it in `anonymous_id` on `$identify`, and may have identity edges from it. They are not rewritten. The MCP tools apply a query-time rule instead: every per-person selection also requires `distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')`, and identity readings skip edges with a shared ID on either side. Use the same filters in your own SQL ([SQL guide](./sql-guide.md)).
- With `cookieless_mode: "on_reject"`, nothing is sent until the visitor opts in or out. After `opt_in_capturing()`, events carry an ordinary random ID and are counted as usual.

### PostHog — Python (`posthog` 8.x Capture v1 / 7.x V0)

```python
from posthog import Posthog

posthog = Posthog(
    "<WRITE_KEY>",
    host="<INGEST_URL>",          # 8.x posts to /i/v1/analytics/events; 7.x posts to /batch/
    feature_flags_request_timeout_seconds=1,
)

posthog.set(distinct_id="user-42", properties={"plan": "pro"})
posthog.capture("order_completed", distinct_id="user-42", properties={"amount": 49.99, "currency": "USD"})
# To link an anonymous ID to an account ID (writes an identity_edges row):
# posthog.capture("$identify", distinct_id="user-42", properties={"$anon_distinct_id": "anon-1"})
posthog.flush()
```

### PostHog — Node (`posthog-node` 6.x Capture v1)

```ts
import { PostHog } from "posthog-node";

const posthog = new PostHog("<WRITE_KEY>", {
  host: "<INGEST_URL>",           // posts gzip batches to /i/v1/analytics/events
});

posthog.capture({ distinctId: "user-42", event: "order_completed", properties: { amount: 49.99 } });
await posthog.shutdown();
```

### Mixpanel — React Native (`mixpanel-react-native` 4.1.1)

```ts
import { Mixpanel } from "mixpanel-react-native";

// Native mode (iOS mixpanel-swift 7.1.0 / Android mixpanel-android 8.12.0):
const trackAutomaticEvents = true;
const useNative = true;
export const mixpanel = new Mixpanel("<WRITE_KEY>", trackAutomaticEvents, useNative);

// Pass serverURL at init without a trailing slash (avoids `//track/` on iOS & JS mode).
await mixpanel.init(false, {}, "<INGEST_URL>", false);

mixpanel.track("Order Completed", { amount: 49.99, currency: "USD" });
mixpanel.autocapture.trackScreenView("Home", { tab: "feed" });
await mixpanel.identify("user-42");
mixpanel.getPeople().set({ plan: "pro" });
mixpanel.setGroup("company", "acme");
mixpanel.getGroup("company", "acme").set("tier", "enterprise");
mixpanel.flush();
```

For **Expo Go / pure-JS mode** (no native module), pass `useNative = false` and `AsyncStorage`:

```ts
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Mixpanel } from "mixpanel-react-native";

export const mixpanel = new Mixpanel("<WRITE_KEY>", true, false, AsyncStorage);
await mixpanel.init(false, {}, "<INGEST_URL>", false);
```

- **Pass `serverURL` at `init()` with no trailing slash:** Calling `setServerURL()` after `init()` does not reach feature-flag requests on iOS or Android, and a trailing slash produces `//track/` on iOS and in JS mode.
- **Android loopback caveat:** `mixpanel-android` treats loopback addresses (`127.0.0.1` / `localhost`) as ad-blocked and sends nothing. For local emulator testing, use `10.0.2.2` or a LAN IP instead of `adb reverse`.
- **Group property updates:** `mixpanel.getGroup(groupKey, groupId).set(prop, value)` takes one key/value pair per call on `mixpanel-react-native` 4.1.0 and 4.1.1 (unlike `mixpanel.getPeople().set({ ... })`).
- **Standalone native apps:** Standalone `mixpanel-swift` and `mixpanel-android` apps point their server URL at `<INGEST_URL>` (no trailing slash) and are classified as client senders (`mp_lib` `swift`, `iphone`, `android`).

### Mixpanel — Web (`mixpanel-browser` 2.87.0)

```js
import mixpanel from "mixpanel-browser";

mixpanel.init("<WRITE_KEY>", {
  api_host: "<INGEST_URL>",
  track_pageview: true,
});

mixpanel.identify("user-42");
mixpanel.people.set({ plan: "pro" });
mixpanel.track("Order Completed", { amount: 49.99, currency: "USD" });
mixpanel.set_group("company", "acme");
mixpanel.get_group("company", "acme").set({ tier: "enterprise" });
```

- Only `api_host` is required (uses credentialed XHR and `sendBeacon` on `pagehide`; Hapsu answers CORS preflights echoing `Origin` with credentials allowed).
- **Session replay:** Keep replay disabled (`record_sessions_percent` unset). Hapsu accepts replay batches on `POST /record` and discards them unread (`200 {}`), but an enabled recorder still fetches its replay bundle from Mixpanel's CDN.
- **Expected duplicates & `r1:` IDs:** `mixpanel-browser` resends events flushed with `sendBeacon` on the next page load. `/track` records include `$insert_id` and deduplicate cleanly by `(project_id, event_id)`. Web `/engage` (`people.*`) and `/groups` (`get_group(...).set(...)`) omit both `$insert_id` and `$time`, so Hapsu assigns `time_basis = 'received'` (`occurred_at = received_at`) and a fresh random `r1:` `event_id` on every delivery — select attributes with `QUALIFY ROW_NUMBER()` rather than counting profile/group rows, and note that delayed retries of untimed web updates receive a newer `received_at` and can reorder apparent latest values.
- **`disable_persistence: true`:** a new random `$device:` ID on every page load, stored as an ordinary `anonymous` ID, so unique-visitor counts come close to page loads. See [modes that keep no visitor ID](#posthog--web-posthog-js).
- **`consent_mode: 'exempt'`.** This was observed in the `mixpanel-browser` 2.87.0 source and recorded locally, not tested against Mixpanel's servers. Mixpanel's documentation did not describe it when checked (2026-12-12).
  - The source describes `'exempt'` as CNIL's audience-measurement exemption.
  - Before consent, it sends only `$mp_web_page_view`, `$mp_click`, `$mp_scroll` and `$mp_page_leave`.
  - Those events carry a fixed allowlist of properties (`src/exempt-events.js`). The list contains no `distinct_id` and no `$device_id`. The SDK adds `$mp_exempt: true` and rounds `time` down to the hour.
  - Hapsu stores these events with `distinct_id = '$mp_exempt'` and `distinct_id_kind = 'shared'`, which it fills in for an event marked `$mp_exempt: true` that arrives with no ID. A client that sends `$mp_exempt` as its own ID is stored as `shared` too. The rows count as events, never as a visitor or user (see [modes that keep no visitor ID](#posthog--web-posthog-js)). An event without `$insert_id` gets a random `r1:` `event_id`, because two such events would otherwise hash alike.
  - Up to `0.1.0-rc.2`, Hapsu quarantined these events as `mixpanel.missing_distinct_id` and stored nothing, while `/track` still answered `200 1`, so the SDK did not resend them.
  - Events sent after `opt_in_tracking()` carry the usual IDs and are stored normally.
- **Batching vs unbatched retries:** Batching is enabled by default (`batch_requests: true`), with default `batch_flush_interval_ms: 5000` (first retry after ~10 s, exponential backoff thereafter, ignoring `Retry-After`) and batch halving on `413`. Setting `batch_requests: false` disables all retries.

### Mixpanel — Python (`mixpanel` 5.6.0)

```python
from mixpanel import BufferedConsumer, Mixpanel

# api_host must be a bare hostname (no "https://" scheme); Consumer always uses HTTPS.
# Prefer BufferedConsumer or a background worker over synchronous Consumer on request paths
# (see the 429 blocking caution below).
consumer = BufferedConsumer(api_host="<INGEST_HOST>")
mp = Mixpanel("<WRITE_KEY>", consumer=consumer)

mp.track("user-42", "Order Completed", {"amount": 49.99, "currency": "USD"})
mp.people_set("user-42", {"plan": "pro"})
mp.people_set_once("user-42", {"first_seen": "2026-12-09"})
mp.group_set("company", "acme", {"tier": "enterprise"})
# Link an anonymous ID to an account ID (writes an identity_edges row):
mp.track(
    "user-42",
    "$identify",
    {"$identified_id": "user-42", "$anon_distinct_id": "$device:<anon-uuid>"},
)
consumer.flush()
```

- **`api_host` is a bare hostname and always HTTPS:** Pass `"events.example.com"`, never `"https://events.example.com"` (a scheme produces a broken URL). For plain `http://` local testing against `wrangler dev`, pass `events_url`, `people_url`, and `groups_url` directly — note that `Consumer` mounts its `urllib3` retry adapter only on `https://`, so plain `http://` will not retry.
- **Prolonged `429` blocking caution:** On HTTP `429` with `Retry-After` (which Hapsu always sends on `rate_limited`, `byte_limited`, and `quota_exceeded`), `mixpanel` 5.6.0's `Consumer` (and `BufferedConsumer.flush()`) waits out each `Retry-After` for **5 attempts** (`1` try + default `retry_limit=4` retries) before raising `MixpanelException`. At `Retry-After: 1`, that measured `4,027 ms` (~4 s); extrapolated to Hapsu's `60 s` `quota_exceeded` `Retry-After` cap, 4 sleeps of 60 s can block a synchronous `Consumer` call for **~4 minutes** before failing. Avoid calling synchronous `Consumer` inline on latency-sensitive request handlers, or lower `retry_limit` / send asynchronously via a background queue.
- **`alias()` never reaches Hapsu:** `mixpanel` 5.6.0's `mp.alias()` instantiates an internal default `Consumer()` pointed at `api.mixpanel.com`, ignoring your configured `consumer` / `api_host`. Emit `$identify` via `mp.track(...)` instead.
- **`import_data()` is not supported:** Live ingest never replays Mixpanel history. Use **[8. Migrating from Mixpanel](./migrating-from-mixpanel.md)** (`hapsu import mixpanel`) instead. `POST /import` answers `400 {"status":0,"error":"import_not_supported"}` without reading the body, so `mp.import_data()` raises `MixpanelException`.

---

## 3. Instrumentation Best Practices & Migration Notes

Because Hapsu stores events directly in Apache Iceberg and queries them with Basin SQL, a few small habits in your application code dramatically improve analysis accuracy.

### Instrumentation Checklist

- **Always call `reset()` on logout:** On a shared device, if your app does not call `analytics.reset()` / `posthog.reset()` / `mixpanel.reset()` when a user logs out, anonymous events emitted before the next login stay tied to the previous anonymous ID and attribute to the first user under Hapsu's `first_edge` merge rule.
- **Call `identify()` right at signup and login:** `identity_edges` is populated when an `identify` / `$identify` event links an anonymous ID to an account ID. Calling it immediately on authentication ensures pre-login onboarding funnels stitch cleanly to the signed-in account.
- **Keep property value types consistent:** Basin SQL requires typed JSON getters (`json_get_str`, `json_get_int`, `json_get_float`, `json_get_bool`), and a mismatched getter silently returns `NULL`. Never send `amount: "49.99"` on one screen and `amount: 49.99` on another.
- **Keep IDs clean and secrets out of URLs:**
  - `distinct_id` / `user_id` / `anonymous_id` must be non-blank and `<= 200` characters (longer IDs are quarantined, never truncated).
  - Never put secrets or tokens inside URL path segments (e.g. `/reset/<token>`): `PRIVACY_STRIP_URL_QUERY=true` strips query strings and fragments, not path segments.
- **Understand client vs server SDK differences (and unlisted SDKs):**
  - **Strict server allowlist:** Known server SDKs (e.g. `analytics-python`, `analytics-node`, `posthog-python`, `posthog-node`, and Mixpanel `mp_lib` values `python`, `node`, `ruby`, `jdk`, `go`, `php`) always receive `platform = 'server'`, `country_code = NULL`, and `NULL` device columns — even if the payload contains OS or device fields — preventing cloud datacenter Geo pollution. Unlisted libraries are **never** inferred as server SDKs.
  - **Mixpanel client/unknown classification & `ip=0`:** On Mixpanel `/track`, `mp_lib` values `web`, `react-native`, `swift`, `iphone`, and `android` are classified as clients (Geo enabled unless the request sets `ip=0`, which disables Geo and request-IP fallback for any sender). Mixpanel `/engage` and `/groups` carry no reliable sender marker and are always stored as `platform = 'unknown'`, `sdk_name = NULL`, no Geo.
  - **Android-guarded `analytics-kotlin` (Segment):** `analytics-kotlin` is classified as a client SDK (`platform = 'android'`, with Cloudflare Geo) only when `context.os.name` is Android (case-insensitive); on JVM servers or when `context.os.name` is missing/non-Android it is treated as `unknown` (no Geo, no `observed` edges).
  - **Unlisted SDK mobile-payload fallback:** For unlisted or omitted library names (Segment or PostHog), Hapsu infers a client sender **only** when the payload proves a mobile device — iOS/iPadOS/Android OS plus a non-empty string device model or device ID (`context.device.model` / `context.device.id` in Segment; `$device_model` / `$model` / `$device_id` in PostHog, and not `$geoip_disable: true`). Hapsu **never** uses HTTP `User-Agent` headers for sender classification. Rows classified via this fallback are stamped with `context.hapsu.sender_inferred = true` for auditability; unlisted payloads without mobile proof stay `unknown` (no Geo).
  - **Monitoring unlisted & inferred SDKs:** MCP `get_status` reports retained and 7-UTC-calendar-day counts (with warnings when non-zero) for both `context.hapsu.sender_inferred = true` (`data.sender_inferred`) and unlisted non-empty `sdk_name` values (`data.unknown_sdk`). Inspect any flagged traffic via `run_sql` (`GROUP BY source_protocol, sdk_name, platform`). Runtime env-var allowlist overrides for custom SDK names are intentionally out of scope in v0 so live ingest, `hapsu-mcp` `get_status`, and `hapsu import posthog` always agree on the canonical allowlists.
  - Segment server events that carry both `userId` and `anonymousId`, and Mixpanel server events (other than `$identify`/`$create_alias`) that carry both `$device_id` and `$user_id`, automatically emit an `observed` edge into `identity_edges`.
  - PostHog server SDKs do not generate `session_id` automatically unless you pass `$session_id` explicitly; Mixpanel rows always leave `session_id` as `NULL`.
- **Stop tracking deleted users on GDPR erasure:** `hapsu-ingest` is stateless and keeps no user blocklist; stop sending events for a deleted `user_id` in your app at the same time you run `hapsu queue-delete-user`.

### Migrating from PostHog, Segment, or Mixpanel

- **Moving an existing PostHog project (history + cutover):** See **[7. Migrating from PostHog](./migrating-from-posthog.md)** for the full zero-loss cutover sequence (`hapsu import posthog` → switch SDK `host` → incremental imports → final verified import), why not to dual-send, what is not migrated, and GDPR deletion ordering. Do **not** replay PostHog history over live ingest: authenticated PostHog requests with `historical_migration: true` (on both legacy and Capture v1 routes) are rejected with HTTP `400` (PostHog validation error `{type, code, detail, attr}`) pointing to `hapsu import posthog`, with zero rows stored.
- **Moving an existing Mixpanel project (history + cutover):** See **[8. Migrating from Mixpanel](./migrating-from-mixpanel.md)** for `hapsu import mixpanel` (events plus user profiles, `--no-profiles` to skip them), the cutover sequence and GDPR deletion ordering. The import was measured live on a Mixpanel test project and is tested offline against sanitized live recordings; the seeded-day live check is tracked in [#246](https://github.com/kmsbernard/hapsu/issues/246) (see the note at the top of that guide).
- **No Segment historical importer in v0:** Hapsu does **not** ship a historical importer for Segment in v0. Do not replay >30-day history through live endpoints (`/v1/batch`, `/v1/import`, `/track`, `/engage`, `/groups`) — any event older than 30 days clamps `occurred_at` to `received_at` (`time_basis = 'reset_past'`, `original_at` preserved), and MCP `get_status` surfaces retained and 7-UTC-calendar-day `reset_past` counts (with a warning when non-zero) so accidental replays are immediately visible.
- **Mixpanel event times are the device's clock (no `sent_at`):** Mixpanel sends no wire `sent_at`, so client clock skew cannot be corrected (`time_basis = 'client'` within `[received_at - 30 days, received_at + 5 minutes]`, or `reset_past`/`reset_future` outside it).
- **Out-of-scope product features are safely stubbed:** Hapsu returns `200` with disabled/empty payloads for PostHog feature flags (`/flags/`, `/decide/`), remote config (`/array/:token/config`), surveys (`/api/surveys/`), Mixpanel flags/settings/replay (`/flags`, `/settings`, `/record`), and Segment settings (`/v1/projects/:writeKey/settings`), and discards PostHog `$snapshot` session-replay events. If your app depends on feature flags or session replay, keep a dedicated provider for those features.
- **PostHog and Mixpanel `$` context keys move to `context`:** Do not query `properties` for `$os`, `$app_version` / `$app_version_string`, `$device_model` / `$model`, `$current_url`, or `utm_*` — Hapsu moves them into Segment-style paths in `context` and into promoted top-level columns (`os_name`, `app_version`, `page_host`, `page_path`, `referrer_host`). Mixpanel keys without a documented context path (`$browser`, `$carrier`, `$brand`, `$wifi`, `$radio`, `$initial_referrer`, `$referring_domain`) stay in `properties`.
- **Use a Custom Domain (`events.example.com`) for web and mobile:** Pointing SDKs at your own hostname lets you switch or upgrade Hapsu instances without shipping a new mobile release, and improves first-party reliability in browsers.

---

## 4. Verifying Your Integration End-to-End

After wiring an SDK into your app, verify the full path from device to Iceberg before shipping:

1. **Watch live ingest logs while exercising your app:**
   ```bash
   npx wrangler tail <instance>-ingest
   ```
   Confirm requests succeed (`200`) and look for any `ingest.quarantine_sample` or `ingest.not_found` warnings. An `ingest.not_found` line means the SDK called a path Hapsu does not serve; its `path` shows the shape (for example `/<6 chars>/v1/batch` for an extra prefix in the SDK host setting). Quarantine logs tell you the exact `(stage, stream, reason)` and schema column/issue code if an event is being dropped (without logging user PII).
2. **Wait ~2 minutes** for Basin Pipelines to roll and commit, then confirm your new event names appear:
   ```bash
   hapsu tool call list_events '{"days": 1}' --pretty
   ```
   *(Or ask your connected MCP agent: "List events received in the last day.")*
3. **Inspect property types and fill rates** for each key business event:
   ```bash
   hapsu tool call list_property_keys '{"event_name": "Order Completed", "days": 1}' --pretty
   ```
   Verify every expected property appears with a single clean type (not mixed `string` + `float`) and a high fill rate.
4. **Confirm zero Pipelines drops:**
   ```bash
   hapsu status --name <instance> --hours 1
   ```

<details>
<summary>Quick smoke test with <code>curl</code> (Segment, PostHog v1/legacy, Mixpanel)</summary>

```bash
# Segment single-event endpoint (HTTP Basic Auth: write key as username, empty password)
curl -i -u "<WRITE_KEY>:" \
  -H "content-type: application/json" \
  "<INGEST_URL>/v1/track" \
  -d '{"event":"Smoke Check","userId":"user-1","properties":{"source":"curl"}}'

# PostHog Capture v1 endpoint (Authorization: Bearer write key)
curl -i -H "authorization: Bearer <WRITE_KEY>" \
  -H "content-type: application/json" \
  "<INGEST_URL>/i/v1/analytics/events" \
  -d '{"created_at":"2026-12-10T00:00:00Z","batch":[{"event":"smoke_check","distinct_id":"user-1","properties":{"source":"curl"}}]}'

# PostHog legacy capture endpoint (api_key in body)
curl -i -H "content-type: application/json" \
  "<INGEST_URL>/capture/" \
  -d '{"api_key":"<WRITE_KEY>","event":"smoke_check","distinct_id":"user-1","properties":{"source":"curl"}}'

# Mixpanel /track endpoint (project token in properties.token; verbose=1 returns JSON object)
curl -i -H "content-type: application/json" \
  "<INGEST_URL>/track?verbose=1" \
  -d '[{"event":"Smoke Check","properties":{"token":"<WRITE_KEY>","distinct_id":"user-1","source":"curl"}}]'
```

</details>

---

## 5. Write Keys & Multi-Project Routing

`hapsu-ingest` authenticates SDK requests using `INGEST_WRITE_KEYS`, a plain-text Worker variable holding a JSON object that maps each write key to a `project_id`:

```json
{
  "wk_live_mobile_...": "app-prod",
  "wk_live_backend_...": "app-prod",
  "wk_staging_...": "app-staging"
}
```

- **Segment** accepts the write key via HTTP Basic Auth (`Authorization: Basic base64("<key>:")`) or in the JSON body (`writeKey`).
- **PostHog** accepts the write key via `Authorization: Bearer <write_key>` on Capture v1 routes (`/i/v1/analytics/events`, `/i/v1/ai/events`), and in the JSON body (`api_key`) on legacy routes (`/batch/`, `/i/v0/ai/batch/`, `/capture/`, `/e/`).
- **Mixpanel** accepts the write key inside each record (`properties.token` on `/track`, top-level `$token` on `/engage` and `/groups`). The first record's token resolves the project; a missing or unknown first token returns `200 {"status": 0, "error": "invalid token"}` with zero rows stored (logged as `unknown_write_key`), and any subsequent record in a batch whose token is missing or differs is quarantined individually.
- Multiple keys can map to the same `project_id` (for example, separate keys for mobile vs web vs backend, or during zero-downtime key rotation).
- **Write keys are not secret.** They ship inside your apps, and anyone with Workers read access on the Cloudflare account can read the variable, so a key used only by your backend is not private either. The per-key byte quota, not secrecy, bounds what a leaked key can cost.
- **List, add, rotate or remove write keys** with `hapsu keys`. Each command changes only the key it names; the other keys keep working and nothing is redeployed:

  ```bash
  hapsu keys list --name <instance>                     # every key, its project and key_id
  hapsu keys add app-prod --name <instance>             # issue a new key (prints it and the SDK snippets)
  hapsu keys remove <key or key_id> --name <instance>   # apps still sending it are refused
  hapsu snippets --name <instance> --key <key_id>       # print the SDK and MCP snippets again for one key
  ```

  `hapsu snippets` only reads. With one write key it uses that key; with several, pass `--key` (the full key or its `key_id`, matched exactly). The MCP token is a secret and always shows as the `<MCP_TOKEN>` placeholder; replace it with yours, or issue a new one with `hapsu mcp-token rotate --name <instance>`.

  A removed key is refused: Segment and PostHog clients get `401`, and Mixpanel clients get `200 {"status": 0, "error": "invalid token"}`. Rotation is `add`, ship the new key, then `remove` the old one ([runbook](./operations.md#3-credential-rotation-runbook)). On an instance made before 0.1.0-rc.6 the map is a secret: run `hapsu keys migrate --name <instance>` once first. It replaces the secret with exactly the map you paste, so any key left out stops working. Run one `hapsu keys` command at a time per instance.

- Write keys in request bodies are stripped before normalization and are never logged. Request logs record only a non-secret 32-hex SHA-256 prefix (`key_id`).
- **Reminder:** `project_id` is an organizational label, **not** a multi-tenant security boundary. See [Privacy, Security & GDPR](./privacy-security-gdpr.md).

---

## 6. Supported HTTP Routes

### Ingestion Routes (Authenticated, Rate-Limited, Quota-Enforced)

| Protocol | Routes | Success response |
|---|---|---|
| Segment | `POST /v1/b`, `POST /v1/batch`, `POST /v1/import` (alias of `/v1/batch` for `analytics-ruby`, `analytics-java`, `Analytics.NET`, and classic `analytics-android`; accepted, not verified by live recording in v0), `POST /v1/track`, `POST /v1/identify`, `POST /v1/screen`, `POST /v1/page`, `POST /v1/group`, `POST /v1/alias`, and the web SDK's one-letter forms `POST /v1/t`, `/v1/i`, `/v1/p`, `/v1/s`, `/v1/g`, `/v1/a` | `200 {"success": true}` |
| PostHog (Legacy v0) | `POST /batch/`, `POST /batch`, `POST /i/v0/ai/batch/`, `POST /i/v0/ai/batch`, `POST /capture/`, `POST /capture`, and `posthog-js`'s `POST /e/`, `POST /e` (gzip bodies are recognized from their first bytes when no `Content-Encoding` or `compression` names them) | `200 {"status": 1}` |
| PostHog (Capture v1) | `POST /i/v1/analytics/events`, `POST /i/v1/analytics/events/`, `POST /i/v1/ai/events`, `POST /i/v1/ai/events/` (`Authorization: Bearer <write_key>`, optional `Content-Encoding: gzip` / `x-gzip`) | `200 {"results": {}}` |
| Mixpanel | `POST /track`, `POST /track/`, `POST /engage`, `POST /engage/`, `POST /groups`, `POST /groups/` (JSON object/array or form `data=` plain/base64 JSON, optional `Content-Encoding: gzip`; project token inside each record) | `200 {"status": 1, "error": null}` when `verbose=1`, else `200 1` |
| RevenueCat (webhook) | `POST /webhooks/revenuecat` (authenticated by `INGEST_WEBHOOK_REVENUECAT` + optional `X-RevenueCat-Webhook-Signature` HMAC; uncompressed JSON only) | `200 {"ok": true}` |

<details>
<summary>Auxiliary routes (fixed responses, no body read, no quota consumed)</summary>

| Protocol | Routes | Fixed response |
|---|---|---|
| Segment | `GET /v1/projects/:writeKey/settings` | `200 {"integrations":{"Segment.io":{}}}` |
| PostHog | `GET /array/:token/config` | `200` (`supportedCompression: ["gzip","gzip-js"]`, flags/replay/surveys disabled) |
| PostHog | `POST /flags/`, `POST /flags`, `POST /decide/`, `POST /decide` | `200` (empty flags, replay/surveys disabled) |
| PostHog | `GET /flags/definitions`, `GET /api/feature_flag/local_evaluation`, `GET /api/surveys/`, `GET /api/projects/:projectId/feature_flags/:key/remote_config` | `200` (empty definitions / empty surveys / `null`) |
| Mixpanel | `GET /flags`, `GET /flags/` | `200 {"code":200,"flags":{}}` |
| Mixpanel | `POST /record`, `POST /record/` (web session replay; body discarded) | `200 {}` |
| Mixpanel | `GET /settings`, `GET /settings/` | `200 {"sdk_config":{"config":{}}}` |
| Mixpanel + PostHog | `GET /flags/definitions`, `GET /flags/definitions/` (shared; `mixpanel` 5.6.0 local flags read only `flags`) | `200 {"flags":[],"group_type_mapping":{},"cohorts":{}}` |
| Mixpanel | `POST /import`, `POST /import/` (refusal; import history with `hapsu import mixpanel`) | `400 {"status":0,"error":"import_not_supported"}` |
| Health | `GET /healthz` | `200 {"ok":true,"service":"hapsu-ingest"}` |

Unknown paths and methods return `404 {"error":"not_found"}` without reading the request body. Each one leaves an `ingest.not_found` warning in the `<instance>-ingest` Workers Logs with the method and a sanitized path: every segment as `<N chars>`, except the fixed words of a Hapsu route the path ends with (key and token slots, and anything after `/webhooks/<provider>`, stay masked), no query string or headers; see [Troubleshooting](./operations.md#5-troubleshooting-faq).

</details>

---

## 7. Normalization & Mapping Highlights

All three SDK protocols land in the exact same `events` and `identity_edges` tables.

<details>
<summary>Expand full Segment / PostHog / Mixpanel normalization comparison table</summary>

| Behavior | Segment | PostHog | Mixpanel |
|---|---|---|---|
| **Event categories (`event_kind` / `event_name`)** | `track` keeps original `event`; `screen` → `$screen`, `page` → `$pageview`, `identify` → `$identify`, `group` → `$groupidentify`, `alias` → `$create_alias`. | General events → `track`; `$screen`, `$pageview`, `$identify`, `$groupidentify`, `$create_alias` map to matching `event_kind`. | `/track`: `$identify` → `identify`/`$identify`, `$create_alias` → `alias`/`$create_alias`, `$mp_web_page_view` → `page`/`$pageview`, `$mp_page_view` → `screen`/`$screen`, others → `track`/raw `event`. `/engage` → `identify`/`$identify`; `/groups` → `group`/`$groupidentify`. |
| **Screen / page name (`view_name`)** | `screen` / `page` `name` field. | `$screen` `properties.$screen_name`. On non-`$screen` events, `$screen_name` moves to `context.hapsu.current_view_name`. | `$mp_page_view` `current_page_title` (`NULL` on `$mp_web_page_view`, whose title moves to `context.page.title`). |
| **Actor identity (`distinct_id`)** | `userId` if present (`distinct_id_kind='user'`), else `anonymousId` (`'anonymous'`). | Top-level `distinct_id` (fallback `properties.distinct_id`; mismatch quarantines the event). `$identify` sets `user_id=distinct_id`, `anonymous_id=$anon_distinct_id`. | `/track`: `distinct_id` (fallback `$user_id`, `$identified_id` on `$identify`, `$device:<$device_id>`); `$device:` prefix → `'anonymous'`, `$identify` or matching `$user_id` → `'user'`, else `'unknown'`. `/engage`: `$distinct_id` (fallback `$user_id`, `$device:<$device_id>`); `$device:` prefix → `'anonymous'`, matching `$user_id` → `'user'`, else `'unknown'`. `/groups`: synthetic `$group:["<$group_key>","<$group_id>"]` with `distinct_id_kind = 'group'`. |
| **Identity edges (`identity_edges`)** | Written on `identify` (`edge_type='identify'`) and on server SDK non-identify events carrying both `userId` & `anonymousId` (`edge_type='observed'`, isolate LRU-deduplicated). | Written on `$identify` when `$anon_distinct_id` is present (`edge_type='identify'`). | `/track` `$identify` writes `identify` edge from `$anon_distinct_id` / `$anon_id` (keeping `$device:` prefix; non-server senders require `$device:`) → `distinct_id`; known server SDKs write `observed` edges when non-identify events carry both `$device_id` and `$user_id`; `$create_alias` writes `alias` edge (`distinct_id` → `properties.alias`, not merged). `/engage` and `/groups` emit no edges. |
| **User & group traits (`traits`)** | `identify` / `group` `traits`. Repeated `context.traits` attached by RN SDKs are **always dropped, with no setting**. | `properties.$set` is moved into `traits` (not duplicated in `properties`). `$set_once` and `$unset` remain in `properties`. | `/engage` `$set` → user `traits` (stored as sent); `/groups` `$set` → group `traits`. Other operations (`$set_once`, `$add`, `$append`, `$union`, `$remove`, `$unset`, `$delete`) stay in `properties` under their operation name; `$delete` is stored only, not executed. |
| **Device/OS/App metadata (`context`)** | Kept in Segment's native `context` structure (minus `traits`, `ip`, and any client-sent `hapsu`) + `hapsu.geo` (client senders only) + `hapsu.sender_inferred` (when inferred via mobile-payload fallback). | Allowlisted `$` keys (`$os*`, `$app_*`, `$device_*`, `$locale`, `$timezone`, `$screen_*`, `$lib*`) are **moved** out of `properties` into `context` under Segment paths (e.g. `$os_name` → `context.os.name`, `$device_model` → `context.device.model`). Page, campaign, and group keys move too (`$current_url` → `context.page.url`, `utm_source` → `context.campaign.source`, `$groups` → `context.hapsu.groups`); `$device_type` goes to `context.hapsu.device_class`; `hapsu.sender_inferred = true` is stamped when an unlisted `$lib` is inferred as a mobile client. | Allowlisted `/track` keys (`$os`, `$os_version`, `$app_version_string`, `$app_build_number`, `$device_id`, `$manufacturer`, `$model`, `$screen_*`, `mp_lib`, `$lib_version`, page & `utm_*` keys) **move** into `context` on Segment paths; keys without a path (`$browser`, `$carrier`, etc.) stay in `properties`. `/engage` moves `$device_id` → `context.device.id`; `/groups` moves `$group_id` → `context.groupId` and `$group_key` → `context.hapsu.group_type`. |
| **Dropped payloads** | `_metadata`, per-event `integrations`, repeated `context.traits` (always, with no setting), body `writeKey`, and `context.ip` unless `PRIVACY_COLLECT_IP` is on. | `$snapshot` (session replay), body `api_key`, and `properties.$ip` unless `PRIVACY_COLLECT_IP` is on (it is then stored as `context.ip`, never in `properties`). | `token` / `$token`, top-level `$mp_metadata`, Swift top-level `id`, and `ip` / `$ip` (stored as `context.ip` only when `PRIVACY_COLLECT_IP` is on). |
| **Server vs client Geo** | `request.cf` (`country_code`, `context.hapsu.geo.*`) is enriched **only for client senders** (known client SDKs, Android-guarded `analytics-kotlin`, or unlisted mobile-payload inferred clients), never known server SDKs and never via HTTP `User-Agent` headers. | Same (and never when `$geoip_disable: true`). | Client `/track` senders only (`web`, `react-native`, `swift`, `iphone`, `android`), and never when the request sets `ip=0`. `/engage`, `/groups`, server, and unknown senders get no Geo. |
| **Clock invariant (`occurred_at`)** | Always UTC and bounded to `[received_at - 30 days, received_at + 5 minutes]`. Out-of-bounds timestamps reset to `received_at` (`time_basis` records `reset_future` / `reset_past` / `invalid`; `original_at` is preserved). `get_status` surfaces retained and 7-UTC-calendar-day `reset_past` counts. Segment has **no historical importer in v0**. | Same for ordinary events (`historical_migration: false` or omitted). Authenticated live requests with `historical_migration: true` are rejected with HTTP `400` pointing to `hapsu import posthog` on both legacy and Capture v1 routes. Capture v1 prefers `PostHog-Request-Timestamp` over `created_at` for `sent_at` and supports `options.disable_skew_correction`; legacy `offset` (ms) is converted as `sent_at - offset` when `timestamp` is absent and `$ignore_sent_at=true` skips drift correction. | Same `[received_at - 30 days, received_at + 5 minutes]` clamp, with **no wire `sent_at`** (`sent_at = NULL`, so skew is never corrected: `time_basis` is `client`, `received`, `reset_past`, `reset_future`, or `invalid`). Unix seconds and milliseconds are auto-detected over `[2000, 2200)` with microsecond precision; ISO 8601 strings also accepted. Mixpanel history goes through `hapsu import mixpanel`, never through live endpoints. |
| **IDs & string hygiene** | Numeric IDs are stringified losslessly; non-safe integers, objects/arrays, blank IDs, or `distinct_id` > 200 chars are **quarantined** (never truncated). Invalid UTF-8 / lone surrogates / NUL bytes become `U+FFFD`. | Same. | Same. Web/Python `/track` use `$insert_id` as `event_id`; RN `/track` and timed Python/RN `/engage` & `/groups` get deterministic `h1:` hashes; untimed web `/engage` & `/groups` get random `r1:` IDs. |

</details>

---

## 8. Payload Limits & Error Response Policy

### Input & Serialization Limits

| Limit | Default | Configurable var | Exceeded behavior |
|---|---|---|---|
| Wire body size (before decompression) | `5,000,000` B (5 MB) | `MAX_WIRE_BYTES` | `413 wire_too_large` |
| Decompressed body size (streaming gzip guard) | `5,000,000` B (5 MB, hard ceiling) | `MAX_BODY_BYTES` | `413 body_too_large` |
| Events per batch | `1,000` | `MAX_BATCH_EVENTS` | `413 too_many_events` |
| Total serialized output bytes per request | `10,485,760` B (10 MiB) | `MAX_OUTPUT_BYTES` | `413 output_too_large` |
| Single serialized Iceberg row | `1,000,000` B (1 MB) | fixed | Event quarantined (`200` batch response) |
| Single JSON column (`properties` / `traits` / `context`) | `262,144` B (256 KiB), depth `32` | fixed | Event quarantined (`200` batch response) |

> [!NOTE]
> **Per-event quarantine:** If one event in a batch fails validation (missing/overlong `distinct_id`, invalid JSON depth/size, schema mismatch), Hapsu quarantines **only that event**, emits a sampled `ingest.quarantine_sample` log, and still returns **HTTP `200`** so valid events in the same batch are delivered and bad events do not trigger infinite retry loops.

### HTTP Error Responses & Measured SDK Retry Behavior

> [!NOTE]
> **Retry summary:** Revoked/unknown keys return `401`, and keys over byte quota return `429` (`quota_exceeded`, `Retry-After <= 60 s`). PostHog legacy RN (`4.87.3` / `4.90.1`), Python (`7.91.4` / `8.15.2` / `8.17.4`), and `posthog-node` (`6.8.3` / `6.10.0`) drop after 4 attempts; `posthog-react-native` (`5.1.0` / `5.2.4`) honors `Retry-After` and persists across restarts. Segment RN `2.24.2` retries up to its cap; Segment Python re-queues for up to 30 min. **Do not use Segment RN `<= 2.22.x`** (retries `401` indefinitely).

<details>
<summary>Expand Segment &amp; PostHog HTTP error &amp; retry matrix</summary>

Shell error responses return a stable JSON code `{"error":"<code>"}` with no echoed request content. PostHog live ingest rejection of `historical_migration: true` (evaluated only after write-key authentication succeeds) returns a PostHog-shaped `400` validation error `{"type":"validation_error","code":"historical_migration_not_supported","detail":"...","attr":"historical_migration"}` directing operators to `hapsu import posthog`.

| HTTP | Error code(s) | Cause | Segment RN `2.24.2` (Android & iOS) | Segment Python `2.4.0` | PostHog RN `4.87.3` / `4.90.1` (Android & iOS) | PostHog Python `7.91.4` |
|---|---|---|---|---|---|---|
| `400` | `malformed_body`, `bad_gzip`, `read_failed`, `historical_migration_not_supported` | Invalid JSON, missing batch array, corrupt gzip, or PostHog `historical_migration: true` on live ingest | Dropped on 1st attempt | Dropped | Dropped on 1st attempt | Dropped |
| `401` | `missing_write_key`, `unknown_write_key` | Missing or revoked/unknown key | Dropped on 1st attempt (Android: 0 retries over 608 s) | Dropped | Dropped on 1st attempt | Dropped |
| `413` | `body_too_large`, `wire_too_large`, `output_too_large`, `too_many_events` | Request exceeds size or batch count limit | Dropped on 1st attempt | Dropped | Halves batch (`4.87.3`: `8→4→2→1`, `4.90.1`: `9→4→2→1`), drops a single event that is still refused | Dropped |
| `415` | `unsupported_encoding` | Unsupported `Content-Encoding` / `compression` | Dropped (SDK source) | Dropped | Dropped (SDK source) | Dropped |
| `429` | `rate_limited`, `byte_limited` | Per-IP or per-key rate limit (`Retry-After: 10`) | Retried across restarts (~30 s / ~60 s); 0 duplicates | Re-queued up to 30 min (`Retry-After` capped 300 s) | 3 retries ~3 s apart (ignores `Retry-After`), then dropped | 3 retries w/ backoff (`Retry-After` as min), then dropped |
| `429` | `quota_exceeded` | Write key exceeded UTC daily or hourly byte budget (`Retry-After` <= 60 s) | Retried up to SDK default cap (100 retries / 12 h) | Re-queued up to 30 min | 3 retries ~3 s apart, then dropped | 3 retries w/ backoff, then dropped |
| `503` | `send_failed`, `quota_unavailable`, `config_error` | Pipelines transient failure, DO outage past fail-open allowance, missing secret | Retried across restarts; 0 duplicates | Retried (exp. backoff, 10 retries / 12 h) | 3 retries ~3 s apart, then dropped | 3 retries w/ backoff, then dropped |
| `500` | `internal_error` | Unexpected Worker exception | Retried per SDK policy | Retried per SDK policy | Retried per SDK policy | Retried per SDK policy |

</details>

### Mixpanel Response Exception & Measured SDK Retry Behavior

Mixpanel routes (`/track`, `/engage`, `/groups`) return `{"status": 0, "error": "<code>"}` for non-5xx errors — and **`200`** for unknown tokens or undecodable bodies — so mobile SDKs drop bad batches cleanly while Python raises `MixpanelException`.

> [!WARNING]
> **Python `429` blocking caution:** Because `mixpanel` 5.6.0's `Consumer` waits out each `Retry-After` header across 5 total attempts, a prolonged `429 quota_exceeded` at Hapsu's `60 s` cap can block a synchronous `Consumer` call (or `BufferedConsumer.flush()`) for **~4 minutes** before raising `MixpanelException`. Dispatch via a background worker or lower `retry_limit` on latency-sensitive paths.

<details>
<summary>Expand Mixpanel measured SDK retry matrix</summary>

| Case | Hapsu response | Web `2.87.0` (batched / unbatched) | Python `5.6.0` | RN iOS `4.1.0` / `4.1.1` (66 s window) | RN Android `4.1.0` / `4.1.1` (66 s window) | RN JS `4.1.0` / `4.1.1` (66 s window) |
|---|---|---|---|---|---|---|
| Unknown/missing token or undecodable body (`malformed_body`, `bad_gzip`) | `200` `{"status": 0, "error": "..."}` | Dropped on 1st attempt / Dropped on 1st attempt | 1 attempt, raises `MixpanelException` | Dropped on 1st attempt (0 resends over 65 s) | Dropped on 1st attempt (0 resends over 65 s) | Dropped on 1st attempt (0 resends over 65 s) |
| Truncated upload (`read_failed`) | `400` `{"status": 0, "error": "read_failed"}` | Dropped on 1st attempt / Dropped | 1 attempt, raises `MixpanelException` | Retried (2 attempts; recovers on transient) | Retried (2 attempts; recovers on transient) | 1 attempt (drops 1st record, keeps rest) |
| Body or batch over cap (`413`) | `413` `{"status": 0, "error": "<code>"}` | Halves batch (`2→1+1`), drops single oversize / Dropped | 1 attempt, raises `MixpanelException` | Retried (2 attempts in 66 s) | Retried (2 attempts in 66 s) | Retried (32 attempts in 66 s) |
| Rate limit or byte quota (`429` + `Retry-After`) | `429` `{"status": 0, "error": "<code>"}` + `Retry-After` (10 s rate limit; <= 60 s quota) | 4 attempts in 5 s (~0.5 s doubling, ignores `Retry-After`; measured with `batch_flush_interval_ms: 250` — default `5000` starts at ~10 s) / 1 attempt (no retry) | Retries only when `Retry-After` present: **5 attempts**, waiting out each `Retry-After` (measured: `4,027 ms` at `Retry-After: 1`), then `MixpanelException` | Retried (2 attempts; recovers on transient) | Retried (2 attempts; recovers on transient) | Retried (32 attempts; recovers on transient) |
| Transient outage (`503` / `500`) | `503` / `500` `{"error": "<code>"}` | 4 attempts in 5 s (~0.5 s doubling; measured with `batch_flush_interval_ms: 250` — default `5000` starts at ~10 s) / 1 attempt (no retry) | 5 attempts (`retry_limit=4` backoff), then `MixpanelException` | Retried (2 attempts; recovers on transient) | Retried (6 attempts; recovers on transient) | Retried (32 attempts; recovers on transient) |

</details>

---

## 9. Webhook Sources: RevenueCat

In addition to SDK protocols, `hapsu-ingest` accepts third-party service webhooks. Each webhook source uses its own Worker secret (`INGEST_WEBHOOK_<SOURCE>`) rather than a public SDK write key, so public app keys can never forge `source_protocol = 'revenuecat'` rows.

### Connecting RevenueCat

1. Run the CLI helper against your deployed instance:

   ```bash
   hapsu webhook add revenuecat --name <instance> --project app-prod
   ```

   The command generates a fresh webhook token (`hwh_...`) and prints the endpoint URL (`https://<ingest-host>/webhooks/revenuecat`) and `Authorization: Bearer <token>` header.
2. In your **RevenueCat project's webhook settings**:
   - Paste the **Webhook URL** and **Authorization header value** printed by the CLI.
   - Choose **Production events only** (recommended), or create a second webhook mapped to a separate staging `project_id` if you want sandbox purchases too.
   - Enable HMAC webhook signing (recommended) and copy the signing secret shown once.
3. Paste the signing secret into the CLI's hidden prompt (or press Enter to skip HMAC; in scripts/CI pass it via `HAPSU_WEBHOOK_SIGNING_SECRET`, never a flag). The CLI writes `INGEST_WEBHOOK_REVENUECAT` to `<instance>-ingest` in one step.
4. Wait 5–15 seconds for the new secret to reach Cloudflare's edge (deliveries can get `401` until then), then click **Send test event** in RevenueCat: Hapsu answers `200`, does not store the `TEST` event, and counts it as `discarded.revenuecat_test` in Workers Logs.
5. Verify configured webhook sources at any time with `hapsu status --name <instance>` (shows source names only, never values). `hapsu upgrade` preserves optional webhook secrets.

### Secret Format, Rotation & Multiple Projects

Worker secrets cannot be read back, so re-running `hapsu webhook add revenuecat` replaces the entire `INGEST_WEBHOOK_REVENUECAT` secret. To keep multiple tokens (zero-downtime rotation, or separate production and sandbox projects), write the full JSON array directly with Wrangler:

```bash
npx wrangler secret put INGEST_WEBHOOK_REVENUECAT --name <instance>-ingest
# Paste a JSON array of {project, token, signing_secret?} entries:
# [
#   {"project":"app-prod","token":"hwh_prod...","signing_secret":"<your-signing-secret>"},
#   {"project":"app-sandbox","token":"hwh_sandbox..."}
# ]
```

### Delivery & Identity Notes

- **Retry window:** RevenueCat treats only HTTP `200` as delivered and retries failed deliveries up to 5 times over ~80 minutes. A quota refusal (`429`) or outage longer than that loses events unless you resend them manually from the RevenueCat dashboard (safe: RevenueCat preserves `event.id`, so standard `(project_id, event_id)` deduplication collapses resends).
- **Analytics only:** Hapsu stores webhook deliveries as analytics events; it never calls RevenueCat's API back and must not be used as the system of record to grant or revoke entitlements.
- **Actor matching:** Set RevenueCat's `$posthogUserId` subscriber attribute if your app uses PostHog IDs — Hapsu uses `$posthogUserId` as `distinct_id` when set and usable (else `app_user_id`), while still recording the RevenueCat ID in `user_id` or `anonymous_id`. If the app copies `posthog.get_distinct_id()` while posthog-js runs in `cookieless_mode`, the attribute is `$posthog_cookieless`, a shared ID: Hapsu ignores it and uses `app_user_id`. A shared RevenueCat ID never fills `user_id` or `anonymous_id`: with a shared `app_user_id` and a real `$posthogUserId`, the row has the PostHog ID as `distinct_id` (kind `unknown`), neither person column, and no identity edge. See [Agent & Analyst SQL Guide](./sql-guide.md) for trusted revenue query patterns.

---

**Next:** Once events are flowing from your apps, continue to the [Agent & Analyst SQL Guide](./sql-guide.md) to configure your AI agent and run production analyses, or [Production Operations](./operations.md) to harden your deployment before launch.
