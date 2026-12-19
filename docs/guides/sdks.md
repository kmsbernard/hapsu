# Connect SDKs and webhooks

Point existing **Segment**, **PostHog**, and **Mixpanel** SDKs — or **RevenueCat** webhooks — at `<INGEST_URL>` without rewriting tracking calls. Every source lands in the same `events` and `identity_edges` Iceberg tables.

Choose your integration:

- **[Segment SDKs](#2-segment-sdks)** — React Native, Web, Python, plus `POST /v1/import`
- **[PostHog SDKs](#posthog-sdks)** — React Native (v0 & Capture v1), Web, Python, Node
- **[Mixpanel SDKs](#mixpanel-sdks)** — React Native (native & Expo Go), Web, Python, standalone Swift/Android
- **[RevenueCat webhooks](#revenuecat-webhooks)** — authenticated subscription and revenue events
- **[Supported SDK versions](#1-supported-sdk-versions)** — pinned versions and verification coverage
- **[Ingest reference](#ingest-reference)** — instrumentation checklist, cookieless modes, HTTP routes, normalization, limits, and retry matrices

## Write keys and multi-project routing

Before configuring an SDK, get your `<INGEST_URL>` (no trailing slash, such as `https://events.example.com`) and a `<WRITE_KEY>` for your project.

`<instance>-ingest` reads `INGEST_WRITE_KEYS`, a plain-text Worker variable mapping each write key to a `project_id`:

```json
{
  "wk_live_mobile_...": "app-prod",
  "wk_live_backend_...": "app-prod",
  "wk_staging_...": "app-staging"
}
```

- **Write keys are not secret.** They ship inside client apps, and anyone with Workers read access on your Cloudflare account can view them (including backend-only keys). The per-key ingest cap, not secrecy, bounds what a leaked key can cost.
- **Multiple keys per project:** create separate keys per platform (mobile, web, backend) and environment (`app-prod`, `app-staging`) so you can revoke one key without disrupting others.
- **Not a security boundary:** `project_id` organizes data and scopes GDPR deletions, but any authenticated MCP client can query every project in the instance. See [Privacy, security & retention](./privacy-security-gdpr.md).
- **No logging of keys:** request bodies strip `writeKey`, `api_key`, `token`, and `$token` before normalization; logs record only a non-secret 32-hex SHA-256 prefix (`key_id`).

Manage keys without redeploying (new isolates pick up changes within seconds):

```bash
hapsu keys list --name <instance>                     # list keys, projects, and key_ids
hapsu keys add app-prod --name <instance>             # issue a new key and print SDK snippets
hapsu keys remove <key-or-key-id> --name <instance>   # stop accepting an old key
hapsu snippets --name <instance> --key <key_id>       # reprint SDK and MCP snippets for one key
```

Run one `hapsu keys` command at a time per instance. When you remove a key, Segment and PostHog SDKs receive `401`, and Mixpanel SDKs receive `200 {"status": 0, "error": "invalid token"}`. For zero-downtime key rotation, see [Credential rotation](./operations.md#3-credential-rotation-runbook).

How each protocol sends its write key:

- **Segment:** HTTP Basic Auth (`Authorization: Basic base64("<WRITE_KEY>:")`) or body `writeKey`.
- **PostHog:** `Authorization: Bearer <WRITE_KEY>` on Capture v1 routes; body `api_key` on legacy v0 routes.
- **Mixpanel:** inside each record (`properties.token` on `/track`, `$token` on `/engage` and `/groups`). The first record resolves the project; an unknown first token returns `200 {"status": 0, "error": "invalid token"}` with zero rows stored, and later records in the batch with a different or missing token are quarantined individually.

## Verify your integration

After pointing an SDK at `<INGEST_URL>`, check the full path from device to Iceberg:

1. **Stream live ingest logs while exercising your app:**
   ```bash
   npx wrangler tail <instance>-ingest
   ```
   Confirm `200` responses and watch for `ingest.quarantine_sample` (shows the exact rejected column/reason with no PII) or `ingest.not_found` (shows a sanitized path such as `/<6 chars>/v1/batch` if your SDK host has an extra prefix).
2. **Wait ~2 minutes** for Pipelines to roll and commit, then confirm your events appear:
   ```bash
   hapsu tool call list_events '{"days": 1}' --pretty
   ```
3. **Check property types and fill rates** for key business events:
   ```bash
   hapsu tool call list_property_keys '{"event_name": "Order Completed", "days": 1}' --pretty
   ```
   Verify each property has one consistent type (not mixed `string` and `float`) and the expected fill rate.
4. **Confirm zero Pipelines drops:**
   ```bash
   hapsu status --name <instance> --hours 1
   ```
   Confirm the `Pipeline drops (1h):` line reports `events 0 (...)` and `identity_edges 0 (...)`.

<details>
<summary>Quick <code>curl</code> smoke tests for each protocol</summary>

```bash
# Segment (HTTP Basic Auth)
curl -i -u "<WRITE_KEY>:" \
  -H "content-type: application/json" \
  "<INGEST_URL>/v1/track" \
  -d '{"event":"Smoke Check","userId":"user-1","properties":{"source":"curl"}}'
# Expected: HTTP/2 200  {"success":true}

# PostHog Capture v1 (Authorization: Bearer)
curl -i -H "authorization: Bearer <WRITE_KEY>" \
  -H "content-type: application/json" \
  "<INGEST_URL>/i/v1/analytics/events" \
  -d '{"created_at":"2026-12-10T00:00:00Z","batch":[{"event":"smoke_check","distinct_id":"user-1","properties":{"source":"curl"}}]}'
# Expected: HTTP/2 200  {"results":{}}

# PostHog legacy v0 (api_key in body)
curl -i -H "content-type: application/json" \
  "<INGEST_URL>/capture/" \
  -d '{"api_key":"<WRITE_KEY>","event":"smoke_check","distinct_id":"user-1","properties":{"source":"curl"}}'
# Expected: HTTP/2 200  {"status":1}

# Mixpanel /track (token inside properties)
curl -i -H "content-type: application/json" \
  "<INGEST_URL>/track?verbose=1" \
  -d '[{"event":"Smoke Check","properties":{"token":"<WRITE_KEY>","distinct_id":"user-1","source":"curl"}}]'
# Expected: HTTP/2 200  {"status":1,"error":null}

# RevenueCat webhook (Authorization: Bearer from hapsu webhook add revenuecat)
curl -i -H "authorization: Bearer <WEBHOOK_TOKEN>" \
  -H "content-type: application/json" \
  "<INGEST_URL>/webhooks/revenuecat" \
  -d '{"api_version":"1.0","event":{"id":"<EVENT_ID>","type":"INITIAL_PURCHASE","period_type":"NORMAL","app_user_id":"<USER_ID>","environment":"SANDBOX","product_id":"<PRODUCT_ID>"}}'
# Expected: HTTP/2 200  {"ok":true}  (stored as rc_initial_purchase_event)
```

If `signing_secret` is configured in `INGEST_WEBHOOK_REVENUECAT`, also send `X-RevenueCat-Webhook-Signature: t=<unix-seconds>,v1=<hmac-sha256-hex>` (HMAC-SHA256 of `<unix-seconds>.<raw-body>`, with `t` within ±300 s of the Worker's clock), or the request returns `401`.

</details>

## 1. Supported SDK versions

Pin your SDKs to the contract-tested versions below.

| Protocol | Platform | Package | Supported version | Key notes |
|---|---|---|---|---|
| **Segment** | React Native | `@segment/analytics-react-native` | `2.24.x` (tested `2.24.2`) | iOS & Android; Expo Go not supported. Avoid `<= 2.22.x` (infinite `401` retries). |
| **Segment** | Web | `@segment/analytics-next` | recorded with `1.84.4` | Single-event and batched transports supported; sends no `session_id`. |
| **Segment** | Python server | `segment-analytics-python` | `2.4.x` (tested `2.4.0`) | Supports `gzip=True`; numeric `user_id` stringified losslessly. |
| **PostHog** | React Native (Legacy v0) | `posthog-react-native` | `4.x` (tested `4.90.1`) | iOS & Android bare/dev builds (`/batch/`); Expo Go not supported. |
| **PostHog** | React Native (Capture v1) | `posthog-react-native` | `5.x` (tested `5.2.4`) | iOS & Android (`/i/v1/analytics/events`); honors `Retry-After`, halves on `413`; Expo Go not supported. |
| **PostHog** | Web | `posthog-js` | recorded with `1.462.0` | Default `/e/` headerless gzip transport; flags, replay, and surveys disabled. |
| **PostHog** | Python server (Legacy v0) | `posthog` | `7.x` (tested `7.91.4`) | Legacy `/batch/` and `/i/v0/ai/batch/` (`api_key` in body). |
| **PostHog** | Python server (Capture v1) | `posthog` | `8.x` (tested `8.17.4`) | Capture v1 (`Authorization: Bearer`); supports `capture_compression="gzip"`. |
| **PostHog** | Node server (Capture v1) | `posthog-node` | `6.x` (tested `6.10.0`) | Capture v1 (`Authorization: Bearer`, gzip by default). |
| **Mixpanel** | React Native | `mixpanel-react-native` | `4.x` (tested `4.1.1`) | iOS (`mixpanel-swift` 7.1.0), Android (`mixpanel-android` 8.12.0), and Expo Go pure-JS. |
| **Mixpanel** | Web | `mixpanel-browser` | recorded with `2.87.0` | Batched and unbatched transports, including `sendBeacon`; no `sent_at` or `session_id`. |
| **Mixpanel** | Python server | `mixpanel` | `5.x` (tested `5.6.0`) | Bare `api_host` over HTTPS; `alias()` and `import_data()` unsupported. |

- **Web SDK verification coverage:** ordinary journeys for `@segment/analytics-next` (`1.84.4`), `posthog-js` (`1.462.0`), and `mixpanel-browser` (`2.87.0`) were verified via Playwright recordings (Desktop Chromium, emulated Pixel 7 Chromium, emulated iPhone 15 WebKit) replayed as exact wire requests. Cookieless and no-persistence browser modes were recorded separately on Desktop Chromium only using `posthog-js` `1.458.9`, `@segment/analytics-next` `1.84.4`, and `mixpanel-browser` `2.87.0`. Direct browser-to-deployed-Worker E2E and physical mobile browser tests have not been run.
- **Additional Segment SDKs:** `analytics-ruby`, `analytics-java`, `Analytics.NET`, and classic `analytics-android` post to `POST /v1/import`, which Hapsu serves as an alias of `POST /v1/batch`. These SDKs are accepted, not verified by live recording.
- **Standalone Mixpanel native apps:** standalone `mixpanel-swift` and `mixpanel-android` apps are supported under the same contract as Mixpanel React Native native mode.

---

## 2. Segment SDKs

Replace `<INGEST_URL>` (no trailing slash) and `<WRITE_KEY>` with the values from `hapsu init` or `hapsu keys list`.

### React Native (`@segment/analytics-react-native` 2.24.x)

> [!WARNING]
> **Do not use `@segment/analytics-react-native` `<= 2.22.x`.** Older versions retry HTTP `401` indefinitely on revoked write keys. Expo Go is not supported (native modules required).

```ts
import { createClient } from "@segment/analytics-react-native";

export const analytics = createClient({
  writeKey: "<WRITE_KEY>",
  proxy: "<INGEST_URL>/v1",
  cdnProxy: "<INGEST_URL>/v1",
  useSegmentEndpoints: true,
  // Optional: skips startup GET /v1/projects/:writeKey/settings round-trip.
  defaultSettings: {
    integrations: {
      "Segment.io": {},
    },
  },
});
```

- `proxy` with `useSegmentEndpoints: true` sends batches to `<INGEST_URL>/v1/b` and fetches settings from `<INGEST_URL>/v1/projects/<WRITE_KEY>/settings`.
- For local HTTP testing against `wrangler dev`, add `allowInsecureProxy: true` (never enable in production).
- `defaultSettings` lets the SDK flush immediately on cold start; Hapsu also serves `GET /v1/projects/:writeKey/settings` returning `{"integrations":{"Segment.io":{}}}`.

### Web (`@segment/analytics-next`)

```js
import { AnalyticsBrowser } from "@segment/analytics-next";

const analytics = AnalyticsBrowser.load(
  { writeKey: "<WRITE_KEY>", cdnURL: "<INGEST_URL>" },
  {
    integrations: {
      "Segment.io": {
        apiKey: "<WRITE_KEY>",
        apiHost: "<INGEST_HOST>/v1",
        protocol: "https",
      },
    },
  },
);

analytics.page();
analytics.track("Order Completed", { revenue: 49.99, currency: "USD" });
```

- **`apiKey` is required inside `integrations["Segment.io"]`:** Hapsu's settings stub omits keys, so without `apiKey` (called `<SEGMENT_WRITE_KEY>` in Segment's docs) the SDK sends no write key and every upload returns `401`.
- **`disableClientPersistence: true`:** sends a fresh random `anonymousId` on every page load, stored as an ordinary `anonymous` ID. Unique-visitor counts then approach page loads. See [Modes that keep no visitor ID](#modes-that-keep-no-visitor-id).

### Python (`segment-analytics-python` 2.4.x)

```python
import segment.analytics as analytics

analytics.write_key = "<WRITE_KEY>"
analytics.host = "<INGEST_URL>"   # posts to <INGEST_URL>/v1/batch
analytics.gzip = True             # recommended; reduces bandwidth

analytics.identify("user-42", {"plan": "pro"})
analytics.track("user-42", "Order Completed", {"amount": 49.99, "currency": "USD"})
analytics.flush()
```

### Segment-specific notes

- **No historical importer:** do not replay events older than 30 days through `/v1/batch` or `/v1/import`. Older timestamps clamp `occurred_at` to `received_at` (`time_basis = 'reset_past'`, `original_at` preserved), which `get_status` flags with a warning.
- **`POST /v1/import`:** served as an alias of `POST /v1/batch` for `analytics-ruby`, `analytics-java`, `Analytics.NET`, and classic `analytics-android` (accepted, not verified by live recording).
- **`analytics-kotlin`:** classified as a client SDK (`platform = 'android'`, with Cloudflare Geo) only when `context.os.name` is Android (case-insensitive). On JVM servers or without an Android OS name, it is treated as `unknown` (no Geo, no `observed` edges).
- **Repeated `context.traits` dropped:** Segment React Native attaches cached traits to every event under `context.traits`. Hapsu always drops `context.traits` (with no setting) so user PII lands only on explicit `identify`/`group` calls.

---

## PostHog SDKs

Current PostHog server and React Native SDKs (`posthog` 8.x, `posthog-node` 6.x, `posthog-react-native` 5.x) use Capture v1 (`/i/v1/analytics/events` with `Authorization: Bearer`). Legacy v0 (`/batch/`, `/e/`) stays supported for `posthog-js`, `posthog` 7.x, and `posthog-react-native` 4.x.

### React Native (`posthog-react-native` 4.x / 5.x)

Expo Go is not supported; use bare or dev builds on iOS and Android.

```ts
import PostHog from "posthog-react-native";

export const posthog = new PostHog("<WRITE_KEY>", {
  host: "<INGEST_URL>",           // 5.x -> /i/v1/analytics/events; 4.x -> /batch/
  enableSessionReplay: false,     // Hapsu discards $snapshot payloads
});
```

Hapsu answers startup remote config (`GET /array/:token/config`) with flags, session recording, and surveys disabled and `supportedCompression: ["gzip", "gzip-js"]`.

### Web (`posthog-js`)

```js
import posthog from "posthog-js";

posthog.init("<WRITE_KEY>", {
  api_host: "<INGEST_URL>",
  disable_external_dependency_loading: true, // stops lazy script loads from PostHog's CDN
});

posthog.capture("order_completed", { amount: 49.99, currency: "USD" });
```

- **CORS:** `<INGEST_URL>` can be on a different origin from your site; every route answers CORS preflights and echoes `Origin`.
- **Cookieless and memory-only modes:** `cookieless_mode: "always"` (and `"on_reject"` after opt-out) sends the shared ID `$posthog_cookieless`, which counts events but cannot count unique visitors, funnels, or retention. See [Modes that keep no visitor ID](#modes-that-keep-no-visitor-id) for full behavior.

### Python (`posthog` 8.x Capture v1 / 7.x v0)

```python
from posthog import Posthog

posthog = Posthog(
    "<WRITE_KEY>",
    host="<INGEST_URL>",          # 8.x -> /i/v1/analytics/events; 7.x -> /batch/
    feature_flags_request_timeout_seconds=1,
)

posthog.set(distinct_id="user-42", properties={"plan": "pro"})
posthog.capture("order_completed", distinct_id="user-42", properties={"amount": 49.99, "currency": "USD"})
# Link an anonymous ID to an account ID (writes an identity_edges row):
# posthog.capture("$identify", distinct_id="user-42", properties={"$anon_distinct_id": "anon-1"})
posthog.flush()
```

### Node (`posthog-node` 6.x Capture v1)

```ts
import { PostHog } from "posthog-node";

const posthog = new PostHog("<WRITE_KEY>", {
  host: "<INGEST_URL>",           // posts gzip batches to /i/v1/analytics/events
});

posthog.capture({ distinctId: "user-42", event: "order_completed", properties: { amount: 49.99 } });
await posthog.shutdown();
```

### PostHog-specific notes

- **History migration:** do not replay PostHog history over live ingest. Authenticated requests with `historical_migration: true` return HTTP `400` with zero rows stored; use [Migrating from PostHog](./migrating-from-posthog.md) (`hapsu import posthog`).
- **Stubbed features:** feature flags (`/flags/`, `/decide/`), remote config (`/array/:token/config`), and surveys (`/api/surveys/`) return `200` empty/disabled stubs; `$snapshot` session-replay events are discarded.
- **Where `$` keys live:** `$os`, `$app_version`, `$device_model`, `$current_url`, and `utm_*` move out of `properties` into `context` (Segment paths) and promoted columns (`os_name`, `app_version`, `page_host`, `page_path`, `referrer_host`). `$set` moves into `traits`; `$set_once` and `$unset` stay in `properties`.
- **Server `session_id`:** PostHog server SDKs leave `session_id` as `NULL` unless you pass `$session_id` explicitly.

---

## Mixpanel SDKs

Hapsu accepts Mixpanel `/track`, `/engage`, and `/groups` requests. Mixpanel sends no wire `sent_at` (so client clock skew cannot be corrected) and leaves `session_id` as `NULL`.

### React Native (`mixpanel-react-native` 4.x)

Native mode uses `mixpanel-swift` 7.1.0 (iOS) and `mixpanel-android` 8.12.0 (Android). Standalone `mixpanel-swift` and `mixpanel-android` apps follow the same contract.

```ts
import { Mixpanel } from "mixpanel-react-native";

const trackAutomaticEvents = true;
const useNative = true;
export const mixpanel = new Mixpanel("<WRITE_KEY>", trackAutomaticEvents, useNative);

// Pass serverURL at init with no trailing slash (avoids `//track/` on iOS & JS mode).
await mixpanel.init(false, {}, "<INGEST_URL>", false);

mixpanel.track("Order Completed", { amount: 49.99, currency: "USD" });
mixpanel.autocapture.trackScreenView("Home", { tab: "feed" });
await mixpanel.identify("user-42");
mixpanel.getPeople().set({ plan: "pro" });
mixpanel.setGroup("company", "acme");
mixpanel.getGroup("company", "acme").set("tier", "enterprise");
mixpanel.flush();
```

For **Expo Go / pure-JS mode**, set `useNative = false` and pass `AsyncStorage`:

```ts
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Mixpanel } from "mixpanel-react-native";

export const mixpanel = new Mixpanel("<WRITE_KEY>", true, false, AsyncStorage);
await mixpanel.init(false, {}, "<INGEST_URL>", false);
```

- **No trailing slash on `serverURL`, and pass it at `init()`:** calling `setServerURL()` after `init()` misses feature-flag requests on iOS/Android, and a trailing slash produces `//track/`.
- **Android emulator loopback:** `mixpanel-android` treats `127.0.0.1` / `localhost` as ad-blocked and drops requests. Use `10.0.2.2` or a LAN IP instead of `adb reverse`.
- **Group properties:** `mixpanel.getGroup(groupKey, groupId).set(prop, value)` takes one key/value pair per call on `4.1.x` (unlike `getPeople().set({ ... })`).

### Web (`mixpanel-browser` 2.87.x)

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

- **CORS & replay:** Hapsu echoes `Origin` with credentials allowed (for XHR and `sendBeacon` on `pagehide`). Leave `record_sessions_percent` unset — Hapsu discards `POST /record` unread, but enabling replay still downloads Mixpanel's recorder bundle from Mixpanel's CDN.
- **Retries and `r1:` IDs:** `mixpanel-browser` resends `sendBeacon` events on the next page load. `/track` carries `$insert_id` and deduplicates normally. Web `/engage` (`people.*`) and `/groups` omit `$insert_id` and `$time`, so Hapsu assigns `time_basis = 'received'` and a fresh random `r1:` `event_id` on every delivery — read latest attributes with `QUALIFY ROW_NUMBER()` rather than counting rows, and note that delayed retries can reorder apparent updates.
- **Batching:** enabled by default (`batch_requests: true`, 5 s flush interval; first retry ~10 s, exponential backoff ignoring `Retry-After`; halves batches on `413`). Setting `batch_requests: false` disables retries.
- **No-persistence and exempt consent modes:** `disable_persistence: true` generates a new random `$device:` ID per page load. `consent_mode: 'exempt'` (observed in `mixpanel-browser` 2.87.0 source, not tested against Mixpanel's servers) sends events without an ID before consent (`$mp_web_page_view`, `$mp_click`, `$mp_scroll`, `$mp_page_leave`, with `$mp_exempt: true` and hourly rounded time); Hapsu stores them under `$mp_exempt` with `distinct_id_kind = 'shared'` and a random `r1:` `event_id`. See [Modes that keep no visitor ID](#modes-that-keep-no-visitor-id).

### Python (`mixpanel` 5.6.x)

```python
from mixpanel import BufferedConsumer, Mixpanel

# api_host must be a bare hostname (no "https://" scheme); Consumer always uses HTTPS.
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

> [!WARNING]
> **Synchronous `429` blocking in `mixpanel` Python 5.6.x:** on HTTP `429` with `Retry-After` (sent by Hapsu on rate limits and quota limits, up to 60 s), `Consumer` and `BufferedConsumer.flush()` wait out each `Retry-After` across 5 attempts (`retry_limit=4`) before raising `MixpanelException` — up to **~4 minutes** on a quota refusal. Send from a background worker or lower `retry_limit` on request-handling paths.

- **Bare hostname only:** pass `"events.example.com"`, never `"https://events.example.com"`. For local plain `http://` testing against `wrangler dev`, pass `events_url`, `people_url`, and `groups_url` (note that `urllib3` retries mount only on `https://`).
- **`alias()` never reaches Hapsu:** `mp.alias()` creates an internal default `Consumer()` hardcoded to `api.mixpanel.com`. Emit `$identify` via `mp.track(...)` instead.
- **`import_data()` is refused:** `POST /import` returns `400 {"status":0,"error":"import_not_supported"}`. Import history with [Migrating from Mixpanel](./migrating-from-mixpanel.md) (`hapsu import mixpanel`).
- **Where keys live:** `$os`, `$app_version_string`, `$model`, `$current_url`, and `utm_*` move to `context` and promoted columns; keys without a context path (`$browser`, `$carrier`, `$brand`, `$wifi`, `$radio`, `$initial_referrer`, `$referring_domain`) stay in `properties`. Setting `ip=0` on a request disables Geo and IP fallback.

---

## RevenueCat webhooks

Webhook sources use a dedicated Worker secret (`INGEST_WEBHOOK_<SOURCE>`) rather than a public SDK write key, so public app keys cannot forge `source_protocol = 'revenuecat'` rows.

### Connect RevenueCat

1. Run the CLI helper:
   ```bash
   hapsu webhook add revenuecat --name <instance> --project app-prod
   ```
   It generates a webhook token (`hwh_...`) and prints the endpoint (`<INGEST_URL>/webhooks/revenuecat`) and `Authorization: Bearer <token>` header.
2. In your **RevenueCat project's webhook settings**:
   - Paste the **Webhook URL** and **Authorization** header value.
   - Choose **Production events only** (recommended), or map sandbox deliveries to a second staging `project_id`.
   - Enable HMAC webhook signing (recommended) and copy the signing secret shown once.
3. Paste the signing secret into the CLI prompt (or press Enter to skip HMAC; in scripts pass `HAPSU_WEBHOOK_SIGNING_SECRET`, never a flag). The CLI writes `INGEST_WEBHOOK_REVENUECAT` to `<instance>-ingest`.
4. Wait 5–15 seconds for the secret to propagate, then click **Send test event** in RevenueCat. Hapsu returns `200`, discards the `TEST` event without storing it, and logs `discarded.revenuecat_test`.
5. Confirm configured webhook sources anytime with `hapsu status --name <instance>` (names only, never values). `hapsu upgrade` preserves webhook secrets.

### Rotation and multiple projects

Worker secrets cannot be read back, so re-running `hapsu webhook add revenuecat` replaces `INGEST_WEBHOOK_REVENUECAT`. For zero-downtime rotation or separate production and sandbox projects, write the full JSON array with Wrangler:

```bash
npx wrangler secret put INGEST_WEBHOOK_REVENUECAT --name <instance>-ingest
# Paste a JSON array of {project, token, signing_secret?} entries:
# [
#   {"project":"app-prod","token":"hwh_prod...","signing_secret":"<your-signing-secret>"},
#   {"project":"app-sandbox","token":"hwh_sandbox..."}
# ]
```

### Delivery, retries, and actor matching

- **Retries:** RevenueCat treats only HTTP `200` as delivered and retries up to 5 times over ~80 minutes. Longer outages or quota refusals (`429`) require resending manually from the RevenueCat dashboard (safe: `event.id` deduplicates resends).
- **Analytics only:** Hapsu never calls RevenueCat's API back and must not be used as the system of record for entitlements.
- **Actor matching:** if your app uses PostHog IDs, set RevenueCat's `$posthogUserId` subscriber attribute. Hapsu uses `$posthogUserId` as `distinct_id` when set and usable (else `app_user_id`), while recording the RevenueCat ID in `user_id` or `anonymous_id`. If the app copies `$posthog_cookieless` (a shared ID) into `$posthogUserId`, Hapsu ignores it and falls back to `app_user_id`. A shared RevenueCat ID never populates `user_id` or `anonymous_id` and creates no identity edge. For trusted revenue SQL, see [RevenueCat queries](./sql-guide.md#revenuecat-subscription-and-revenue-queries).

---

## Ingest reference

### Instrumentation checklist

- **Call `reset()` on logout and account deletion:** without `analytics.reset()` / `posthog.reset()` / `mixpanel.reset()` on a shared device, pre-login events from the next person stay tied to the previous user under `first_edge` identity merging.
- **Call `identify()` right at signup and login:** links the pre-login anonymous ID to the account ID in `identity_edges` so onboarding funnels stitch cleanly.
- **Keep property value types consistent:** Basin SQL uses typed JSON getters (`json_get_str`, `json_get_int`, `json_get_float`, `json_get_bool`), and a mismatched getter returns `NULL`. Do not send `amount: "49.99"` on one screen and `amount: 49.99` on another.
- **Keep IDs valid and secrets out of URL paths:** `distinct_id`, `user_id`, and `anonymous_id` must be non-blank and `<= 200` characters (longer IDs are quarantined, never truncated). Never put tokens in URL path segments (`/reset/<token>`); `PRIVACY_STRIP_URL_QUERY=true` strips query strings and fragments, not path segments.
- **Stop sending events for erased users:** `hapsu-ingest` is stateless and keeps no blocklist; stop sending for a user when you queue a GDPR deletion.
- **Use a Custom Domain in production:** pointing mobile and web SDKs at `https://events.example.com` lets you switch instances without shipping a new app release and improves first-party browser reliability.

### Client vs server sender classification

Hapsu classifies each event as a client, server, or unknown sender to decide whether to attach Cloudflare geolocation (`country_code`, `context.hapsu.geo.*`) and device metadata:

- **Known server SDKs** (`analytics-python`, `analytics-node`, `posthog-python`, `posthog-node`, Mixpanel `mp_lib` `python`/`node`/`ruby`/`jdk`/`go`/`php`): always stored with `platform = 'server'`, `country_code = NULL`, and `NULL` device columns — even if the payload contains OS or device fields — so cloud datacenter locations never pollute country metrics.
  - Segment server events with both `userId` and `anonymousId`, and Mixpanel server non-identify/non-alias events with both `$device_id` and `$user_id`, emit an `observed` edge into `identity_edges`.
- **Known client SDKs:** receive Cloudflare Geo (unless PostHog `$geoip_disable: true` or Mixpanel `ip=0`). Mixpanel `/engage` and `/groups` have no sender marker and always store `platform = 'unknown'`, `sdk_name = NULL`, and no Geo.
- **Segment `analytics-kotlin`:** treated as a client SDK (`platform = 'android'`, with Geo) only when `context.os.name` is Android; otherwise treated as `unknown` (no Geo, no `observed` edges).
- **Unlisted SDKs:** never inferred as server SDKs, and HTTP `User-Agent` is never used for classification. Hapsu infers a client sender **only** when a Segment or PostHog payload proves a mobile device (iOS/iPadOS/Android OS plus a non-empty device model or device ID, and not `$geoip_disable: true`), stamping `context.hapsu.sender_inferred = true`. All other unlisted payloads stay `unknown` (no Geo).
- **Monitoring:** MCP `get_status` reports retained and 7-day counts (with warnings when non-zero) for both `sender_inferred` rows and unlisted `sdk_name` values. Custom runtime allowlist overrides are not supported so ingest, MCP, and imports stay consistent.

### Modes that keep no visitor ID

Browser SDKs can run without persistent storage (recorded on Desktop Chromium with `posthog-js` `1.458.9`, `@segment/analytics-next` `1.84.4`, and `mixpanel-browser` `2.87.0`). Hapsu handles the two patterns differently:

1. **Memory-only random IDs (new ID per page load):** `posthog-js` `persistence: 'memory'`, Segment `disableClientPersistence: true`, and Mixpanel `disable_persistence: true` send a fresh random ID on each page load. Because nothing in the payload marks persistence as disabled, Hapsu stores them as ordinary `anonymous` IDs — unique-visitor counts approach page views, and multi-page visits cannot be linked.
2. **One ID shared by every visitor (`distinct_id_kind = 'shared'`):**
   - `posthog-js` `cookieless_mode: "always"` (or `"on_reject"` after `opt_out_capturing()`) sends `$posthog_cookieless` for every visitor. Hapsu does not compute PostHog's server-side daily visitor hash. (With `"on_reject"`, nothing is sent until opt-in or opt-out; after `opt_in_capturing()`, events use a normal random ID.)
   - `mixpanel-browser` `consent_mode: 'exempt'` sends pre-consent events with no ID and `$mp_exempt: true`; Hapsu stores them under `$mp_exempt` with `distinct_id_kind = 'shared'` and a random `r1:` `event_id`. Events after `opt_in_tracking()` use normal IDs.

**How `shared` rows behave:**

- **Queries:** counted as events (page views, clicks), but excluded from unique users, funnels, retention, and sessions. `metric_timeseries` (`active_users`) and `funnel` leave them out and report the count in `data.shared_events_excluded`. `get_user_timeline` refuses a shared ID; `resolve_identity` links it to no one.
- **Identity edges:** Hapsu never links a shared ID to an account. A `$identify` or `$create_alias` carrying a shared ID writes no edge and leaves `anonymous_id` `NULL` (the user's own later events store normally).
- **GDPR:** individual user erasures never delete `shared` rows, and `hapsu queue-delete-user` refuses a shared ID.
- **Query filter:** in custom SQL, filter both `distinct_id_kind IN ('user', 'anonymous', 'unknown')` and `distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')` (also covers rows stored by early prereleases before the `shared` kind existed).

### Supported HTTP routes

#### Ingestion routes (authenticated, rate-limited, quota-enforced)

| Protocol | Routes | Success response |
|---|---|---|
| Segment | `POST /v1/b`, `/v1/batch`, `/v1/import`, `/v1/track`, `/v1/identify`, `/v1/screen`, `/v1/page`, `/v1/group`, `/v1/alias`, and `/v1/t`, `/v1/i`, `/v1/p`, `/v1/s`, `/v1/g`, `/v1/a` | `200 {"success": true}` |
| PostHog (v0) | `POST /batch`, `/i/v0/ai/batch`, `/capture`, `/e` (with or without trailing `/`; detects headerless gzip) | `200 {"status": 1}` |
| PostHog (Capture v1) | `POST /i/v1/analytics/events`, `/i/v1/ai/events` (optional trailing `/`, `Bearer` auth, optional gzip) | `200 {"results": {}}` |
| Mixpanel | `POST /track`, `/engage`, `/groups` (optional trailing `/`; JSON or form `data=`, optional gzip) | `200 {"status": 1, "error": null}` (`verbose=1`) or `200 1` |
| RevenueCat | `POST /webhooks/revenuecat` (`INGEST_WEBHOOK_REVENUECAT` + optional HMAC; uncompressed JSON) | `200 {"ok": true}` |

<details>
<summary>Auxiliary routes (fixed responses, no body read, no quota consumed)</summary>

| Protocol | Routes | Fixed response |
|---|---|---|
| Segment | `GET /v1/projects/:writeKey/settings` | `200 {"integrations":{"Segment.io":{}}}` |
| PostHog | `GET /array/:token/config` | `200` (gzip supported; flags, replay, surveys off) |
| PostHog | `POST /flags`, `/decide` (optional trailing `/`) | `200` (empty flags, replay/surveys off) |
| PostHog | `GET /flags/definitions`, `/api/feature_flag/local_evaluation`, `/api/surveys/`, `/api/projects/:projectId/feature_flags/:key/remote_config` | `200` (empty definitions / surveys / `null`) |
| Mixpanel | `GET /flags`, `/settings` (optional trailing `/`) | `200` (empty flags / `sdk_config`) |
| Mixpanel | `POST /record` (optional trailing `/`; replay discarded) | `200 {}` |
| Mixpanel + PostHog | `GET /flags/definitions` (optional trailing `/`) | `200 {"flags":[],"group_type_mapping":{},"cohorts":{}}` |
| Mixpanel | `POST /import` (optional trailing `/`) | `400 {"status":0,"error":"import_not_supported"}` |
| Health | `GET /healthz` | `200 {"ok":true,"service":"hapsu-ingest"}` |

Unknown routes return `404 {"error":"not_found"}` without reading the body and log a sanitized `ingest.not_found` warning (see [Troubleshooting](./operations.md#5-troubleshooting-faq)).

</details>

### Normalization highlights

All three SDK protocols map into the same `events` and `identity_edges` schema (see the [Tables reference](https://kmsbernard.github.io/hapsu/reference/schema/) for every column and `context` path).

<details>
<summary>Segment / PostHog / Mixpanel mapping comparison</summary>

| Field | Segment | PostHog | Mixpanel |
|---|---|---|---|
| `event_kind` / `event_name` | `track` keeps name; `screen`→`$screen`, `page`→`$pageview`, `identify`→`$identify`, `group`→`$groupidentify`, `alias`→`$create_alias`. | General→`track`; `$screen`, `$pageview`, `$identify`, `$groupidentify`, `$create_alias` map to matching kinds. | `/track`: `$identify`, `$create_alias`, `$mp_web_page_view`→`page`/`$pageview`, `$mp_page_view`→`screen`/`$screen`, others→`track`. `/engage`→`identify`; `/groups`→`group`. |
| `view_name` | `screen` / `page` `name`. | `$screen` `$screen_name` (non-`$screen` moves to `context.hapsu.current_view_name`). | `$mp_page_view` `current_page_title` (`NULL` on web `$mp_web_page_view`). |
| `distinct_id` & kind | `userId` (`user`), else `anonymousId` (`anonymous`). | `distinct_id` (fallback `properties.distinct_id`; mismatch quarantines). `$identify` sets `user_id` & `anonymous_id`. | `/track` & `/engage`: `distinct_id`/`$distinct_id` (`$device:`→`anonymous`, `$identify`/matching `$user_id`→`user`, else `unknown`). `/groups`: synthetic `$group:[key,id]` (`group`). |
| `identity_edges` | `identify` on `identify`; `observed` on server events with both IDs. | `identify` on `$identify` with `$anon_distinct_id`. | `identify` on `$identify` (`$device:` required for non-server); `observed` on server events with `$device_id` + `$user_id`; `alias` on `$create_alias` (not merged). None on `/engage` or `/groups`. |
| `traits` | `identify`/`group` traits (`context.traits` always dropped). | `$set` moves to `traits`; `$set_once`/`$unset` stay in `properties`. | `/engage` & `/groups` `$set` → `traits`; other operations stay in `properties` (`$delete` stored only). |
| `context` | Native `context` (minus `traits`, `ip`, client `hapsu`) + `hapsu.geo`. | Allowlisted `$` keys move into Segment paths (`$os_name`→`os.name`, `$current_url`→`page.url`, `utm_*`→`campaign.*`, `$groups`→`hapsu.groups`). | Allowlisted `/track` keys move into Segment paths; unlisted keys stay in `properties`. `/groups` sets `groupId` & `hapsu.group_type`. |
| Dropped fields | `_metadata`, `integrations`, `context.traits`, body `writeKey`, `context.ip` (unless `PRIVACY_COLLECT_IP`). | `$snapshot`, body `api_key`, `$ip` (stored as `context.ip` only if `PRIVACY_COLLECT_IP`). | `token`/`$token`, `$mp_metadata`, Swift `id`, `ip`/`$ip` (stored as `context.ip` only if `PRIVACY_COLLECT_IP`). |
| Timestamps (`occurred_at`) | UTC, clamped to `[received_at - 30d, received_at + 5m]`; skew corrected via `sent_at`. | Same; Capture v1 prefers `PostHog-Request-Timestamp` over `created_at`; rejects `historical_migration: true`. | Same clamp; no wire `sent_at` (no skew correction). Auto-detects Unix s/ms and ISO 8601. |
| IDs & hygiene | Lossless numeric IDs; invalid/blank/>200-char IDs quarantined; invalid UTF-8 → `U+FFFD`. | Same. | Same. `$insert_id`, deterministic `h1:`, or random `r1:` (untimed web `/engage` & `/groups`). |

</details>

### Payload limits and error handling

| Limit | Default | Worker var | When exceeded |
|---|---|---|---|
| Wire body (before decompression) | `5,000,000` B (5 MB) | `MAX_WIRE_BYTES` | `413 wire_too_large` |
| Decompressed body (streaming guard) | `5,000,000` B (5 MB hard cap) | `MAX_BODY_BYTES` | `413 body_too_large` |
| Events per batch | `1,000` | `MAX_BATCH_EVENTS` | `413 too_many_events` |
| Serialized output per request | `10,485,760` B (10 MiB) | `MAX_OUTPUT_BYTES` | `413 output_too_large` |
| Single serialized Iceberg row | `1,000,000` B (1 MB) | fixed | Event quarantined (`200` batch) |
| Single JSON column (`properties`/`traits`/`context`) | `262,144` B (256 KiB), depth `32` | fixed | Event quarantined (`200` batch) |

**Per-event quarantine:** if one event in a batch fails validation (missing/overlong `distinct_id`, invalid JSON depth/size, schema mismatch), Hapsu drops only that event, emits a sampled `ingest.quarantine_sample` log, and still returns `200` so valid events succeed and bad events never trigger retry loops.

**Retry summary:**

- Revoked/unknown keys return `401` (or `200 {"status": 0, "error": "invalid token"}` on Mixpanel). Keys over the ingest cap return `429` (`quota_exceeded`, `Retry-After <= 60 s`).
- `posthog-react-native` 5.x honors `Retry-After` and persists across restarts; PostHog 4.x RN, Python, and Node drop after 4 attempts.
- Segment RN `2.24.x` retries up to its cap (never use `<= 2.22.x`); Segment Python re-queues for up to 30 minutes.
- Mixpanel `/track`, `/engage`, and `/groups` return `{"status": 0, "error": "<code>"}` for non-5xx errors (`200` for bad token/body so mobile drops cleanly while Python raises `MixpanelException`).

<details>
<summary>Segment and PostHog HTTP error &amp; retry matrix</summary>

Shell errors return `{"error":"<code>"}` with no echoed request content. PostHog `historical_migration: true` returns a `400` PostHog validation error pointing to `hapsu import posthog`.

| HTTP | Error code(s) | Cause | Segment RN `2.24.2` | Segment Python `2.4.0` | PostHog RN `4.90.1` | PostHog Python `7.91.4` |
|---|---|---|---|---|---|---|
| `400` | `malformed_body`, `bad_gzip`, `read_failed`, `historical_migration_not_supported` | Bad JSON/gzip or PostHog `historical_migration` | Dropped | Dropped | Dropped | Dropped |
| `401` | `missing_write_key`, `unknown_write_key` | Missing or revoked key | Dropped (0 retries) | Dropped | Dropped | Dropped |
| `413` | `body_too_large`, `wire_too_large`, `output_too_large`, `too_many_events` | Over size or batch cap | Dropped | Dropped | Halves batch, drops single oversize | Dropped |
| `415` | `unsupported_encoding` | Unsupported compression | Dropped | Dropped | Dropped | Dropped |
| `429` | `rate_limited`, `byte_limited` | Rate limit (`Retry-After: 10`) | Retried across restarts | Re-queued <= 30 min (`Retry-After` capped at 300 s) | 3 retries (~3 s), then dropped | 3 retries w/ backoff, then dropped |
| `429` | `quota_exceeded` | Write-key byte cap (`Retry-After <= 60 s`) | Retried (up to 100 / 12 h) | Re-queued <= 30 min (`Retry-After` capped at 300 s) | 3 retries (~3 s), then dropped | 3 retries w/ backoff, then dropped |
| `503` | `send_failed`, `quota_unavailable`, `config_error` | Pipelines/DO outage or bad config | Retried across restarts | Retried (10 retries / 12 h) | 3 retries (~3 s), then dropped | 3 retries w/ backoff, then dropped |
| `500` | `internal_error` | Unexpected Worker error | Retried per SDK policy | Retried per SDK policy | Retried per SDK policy | Retried per SDK policy |

</details>

<details>
<summary>Mixpanel HTTP error &amp; retry matrix</summary>

Mobile/RN retry counts below reflect observations within a 66-second test window and are not indefinite retry guarantees.

| Case | Hapsu response | Web `2.87.0` (batched / unbatched) | Python `5.6.0` | RN iOS `4.1.x` (66 s window) | RN Android `4.1.x` (66 s window) | RN JS `4.1.x` (66 s window) |
|---|---|---|---|---|---|---|
| Bad token or body (`malformed_body`, `bad_gzip`) | `200` `{"status":0,"error":"..."}` | Dropped / Dropped | 1 attempt (`MixpanelException`) | Dropped | Dropped | Dropped |
| Truncated upload (`read_failed`) | `400` `{"status":0,"error":"read_failed"}` | Dropped / Dropped | 1 attempt (`MixpanelException`) | Retried (2 attempts) | Retried (2 attempts) | Drops 1st record, keeps rest |
| Over size/batch cap (`413`) | `413` `{"status":0,"error":"..."}` | Halves batch / Dropped | 1 attempt (`MixpanelException`) | Retried (2 attempts) | Retried (2 attempts) | Retried (32 attempts) |
| Rate or quota limit (`429` + `Retry-After`) | `429` `{"status":0,"error":"..."}` | Exponential backoff (ignores `Retry-After`) / No retry | 5 attempts waiting out `Retry-After` (up to ~4 min), then `MixpanelException` | Retried (2 attempts) | Retried (2 attempts) | Retried (32 attempts) |
| Outage (`503` / `500`) | `503` / `500` `{"error":"..."}` | Exponential backoff / No retry | 5 attempts (`retry_limit=4`), then `MixpanelException` | Retried (2 attempts) | Retried (6 attempts) | Retried (32 attempts) |

</details>
