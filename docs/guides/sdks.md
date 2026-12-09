# Connecting SDKs (Segment, PostHog, and Mixpanel)

> **G2 Schema & Policy Frozen (2026-12-09).** Production stream schemas and the `401` / `429 quota_exceeded` response policy (frozen 2026-12-08) are finalized. PostHog Capture v1 (`posthog` 8.x, `posthog-node` 6.x, `posthog-react-native` 5.x) is implemented alongside legacy PostHog capture; the Mixpanel adapter remains in progress ahead of the v0 release (M3).

Hapsu exposes protocol-compatible adapters on `hapsu-ingest` so existing **Segment** and **PostHog** SDKs — across **React Native mobile apps, web browsers, and Python backend servers** — can send events into one canonical Apache Iceberg schema without rewriting application tracking calls.

**Mixpanel is planned for v0 and is not available yet.** The contract (Mixpanel-shaped bodies, `200` for an unknown token, `/engage` and `/groups` stored as rows, `/import` refused) is in spec 6.2 and 6.3 (brief amendment 9, written in task B1 on 2026-12-09). Standalone `mixpanel-swift` and `mixpanel-android` apps are supported and covered by the React Native native-mode checks, with no separate sender, fixture, or version pin (brief amendment 13). The adapter itself is still open (work plan F7, I11–I14). This guide has no Mixpanel setup until that lands.

**Guides (in order):** [1. Getting started](./getting-started.md) · **2. Connecting SDKs** · [3. Agent & analyst SQL guide](./sql-guide.md) · [4. Production operations](./operations.md) · [5. Costs & spend bounds](./costs-and-quotas.md) · [6. Privacy, security & GDPR](./privacy-security-gdpr.md) · [7. Migrating from PostHog](./migrating-from-posthog.md)

---

## 1. Supported & Pinned SDK Versions (v0)

Pin your SDKs to the tested major/minor ranges below. Protocol and retry behavior were contract-tested against these exact lines.

| Protocol | Platform | Package | Supported v0 version | Notes |
|---|---|---|---|---|
| **Segment** | React Native | `@segment/analytics-react-native` (MIT) | **`2.24.x`** (tested `2.24.2`) | Native modules required (**Expo Go not supported**). The v0 check covers both iOS and Android (brief amendment 13). **Do not use `<= 2.22.x`**: older versions retry `401` indefinitely on revoked write keys. |
| **Segment** | Web | `@segment/analytics-next` (MIT) | recorded with `1.84.4` | Default one-call-per-event transport and the batching strategy both work. Sends no session ID. **Verification scope:** Playwright recordings (Desktop Chromium, emulated Pixel 7 Chromium, emulated iPhone 15 WebKit) replayed as exact recorded wire requests locally (`apps/ingest/test/shell/recorded-web.test.ts`), and as rewritten fixture-derived JSON payloads (fresh IDs, timestamps, auth, and run tags) through the live Cloudflare stack in PoC 5 (`20` rows verified in Basin SQL); direct browser-to-deployed-Worker E2E and physical Mobile Safari / Android Chrome testing remain for M3 (`#107`). |
| **Segment** | Python server | `segment-analytics-python` (MIT) | **`2.4.x`** (tested `2.4.0`) | Supports `gzip=True`. Numeric `user_id` values are converted to strings losslessly. |
| **PostHog** | React Native (Legacy v0) | `posthog-react-native` (MIT) | **`4.x`** (tested `4.87.3`) | Bare/dev builds on iOS and Android (`host` only; posts to `/batch/`). **Expo Go is out of v0** (brief amendment 13). |
| **PostHog** | React Native (Capture v1) | `posthog-react-native` (MIT) | **`5.x`** (tested `5.1.0`) | Bare/dev builds on iOS and Android (`host` only; posts to `/i/v1/analytics/events` with `Authorization: Bearer`). Retries `429` (honoring `Retry-After`) and `503` with exponential backoff and persists across app restarts; halves batches on `413`. **Expo Go is out of v0** (brief amendment 13). |
| **PostHog** | Web | `posthog-js` (MIT) | recorded with `1.455.4` | Default transport (`/e/`, headerless gzip) works as is. Feature flags, session replay and surveys are answered as "off". **Verification scope:** Playwright recordings across the same three browser profiles replayed as exact recorded wire requests locally (`apps/ingest/test/shell/recorded-web.test.ts`), and as rewritten fixture-derived JSON payloads through the live Cloudflare stack in PoC 5 (`22` rows verified in Basin SQL — not live headerless-gzip browser requests); direct browser-to-deployed-Worker E2E and physical mobile browser testing remain for M3 (`#107`). |
| **PostHog** | Python server (Legacy v0) | `posthog` (MIT) | **`7.x` (V0 mode, tested `7.91.4`)** | Legacy `/batch/` and `/i/v0/ai/batch/` capture (`api_key` in body). |
| **PostHog** | Python server (Capture v1) | `posthog` (MIT) | **`8.x` (Capture v1, tested `8.15.2`)** | Current Capture v1 protocol (`/i/v1/analytics/events` and `/i/v1/ai/events`, `Authorization: Bearer`). Supports uncompressed JSON (default) and `capture_compression="gzip"`. |
| **PostHog** | Node server (Capture v1) | `posthog-node` (MIT) | **`6.x` (Capture v1, tested `6.8.3`)** | Current Capture v1 protocol (`/i/v1/analytics/events` and `/i/v1/ai/events`, `Authorization: Bearer`, `Content-Encoding: gzip` by default). |

> **Additional Segment SDKs accepted via `POST /v1/import`:** `analytics-ruby`, `analytics-java`, `Analytics.NET`, and classic `analytics-android` post batches to `POST /v1/import`. Hapsu serves `POST /v1/import` as an alias of `POST /v1/batch` (same Basic Auth / body `writeKey`, batch parsing, quota/rate-limiting, and timestamp normalization rules). These SDKs are **accepted, not verified by live recording in v0**.

---

## 2. Quick Setup Snippets

Replace `<INGEST_URL>` with your `hapsu-ingest` origin (no trailing slash, e.g. `https://events.example.com` or `https://hapsu-demo-abc123-ingest.<subdomain>.workers.dev`) and `<WRITE_KEY>` with a key configured in `INGEST_WRITE_KEYS`.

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

posthog.init("<POSTHOG_PROJECT_KEY>", { api_host: "https://<ingest-host>" });
posthog.capture("order_completed", { amount: 49.99, currency: "USD" });
```

The ingest host may be a different origin from your site: every route answers CORS preflights and echoes the request's `Origin`. Web events get `platform = 'web'` on every device, and the page they happened on in `page_host`, `page_path` and `referrer_host` (see [Web pages & traffic sources](./sql-guide.md#web-pages--traffic-sources) for how the two protocols differ on the referrer).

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

---

## 3. Instrumentation Best Practices & Migration Notes

Because Hapsu stores events directly in Apache Iceberg and queries them with Basin SQL, a few small habits in your application code dramatically improve analysis accuracy.

### Instrumentation checklist

- **Always call `reset()` on logout:** On a shared device, if your app does not call `analytics.reset()` / `posthog.reset()` when a user logs out, anonymous events emitted before the next login stay tied to the previous anonymous ID and attribute to the first user under Hapsu's `first_edge` merge rule.
- **Call `identify()` right at signup and login:** `identity_edges` is populated when an `identify` / `$identify` event links an anonymous ID to an account ID. Calling it immediately on authentication ensures pre-login onboarding funnels stitch cleanly to the signed-in account.
- **Keep property value types consistent:** Basin SQL requires typed JSON getters (`json_get_str`, `json_get_int`, `json_get_float`, `json_get_bool`), and a mismatched getter silently returns `NULL`. Never send `amount: "49.99"` on one screen and `amount: 49.99` on another.
- **Keep IDs clean and secrets out of URLs:**
  - `distinct_id` / `user_id` / `anonymous_id` must be non-blank and ≤ 200 characters (longer IDs are quarantined, never truncated).
  - Never put secrets or tokens inside URL path segments (e.g. `/reset/<token>`): `PRIVACY_STRIP_URL_QUERY=true` strips query strings and fragments, not path segments.
- **Understand client vs server SDK differences (and unlisted SDKs):**
  - **Strict server allowlist:** Known server SDKs (e.g. `analytics-python`, `analytics-node`, `posthog-python`, `posthog-node`) always receive `platform = 'server'`, `country_code = NULL`, and `NULL` device columns — even if the payload contains OS or device fields — preventing cloud datacenter Geo pollution. Unlisted libraries are **never** inferred as server SDKs.
  - **Android-guarded `analytics-kotlin` (Segment):** `analytics-kotlin` is classified as a client SDK (`platform = 'android'`, with Cloudflare Geo) only when `context.os.name` is Android (case-insensitive); on JVM servers or when `context.os.name` is missing/non-Android it is treated as `unknown` (no Geo, no `observed` edges).
  - **Unlisted SDK mobile-payload fallback:** For unlisted or omitted library names (Segment or PostHog), Hapsu infers a client sender **only** when the payload proves a mobile device — iOS/iPadOS/Android OS plus a non-empty string device model or device ID (`context.device.model` / `context.device.id` in Segment; `$device_model` / `$model` / `$device_id` in PostHog, and not `$geoip_disable: true`). Hapsu **never** uses HTTP `User-Agent` headers for sender classification. Rows classified via this fallback are stamped with `context.hapsu.sender_inferred = true` for auditability; unlisted payloads without mobile proof stay `unknown` (no Geo).
  - **Monitoring unlisted & inferred SDKs (no runtime override in v0):** MCP `get_status` reports retained and 7-UTC-calendar-day counts (with warnings when non-zero) for both `context.hapsu.sender_inferred = true` (`data.sender_inferred`) and unlisted non-empty `sdk_name` values (`data.unknown_sdk`). Inspect any flagged traffic via `run_sql` (`GROUP BY source_protocol, sdk_name, platform`). Runtime env-var allowlist overrides for custom SDK names are intentionally out of scope in v0 so live ingest, `hapsu-mcp` `get_status`, and `hapsu import posthog` always agree on the canonical allowlists.
  - Segment server events that carry both `userId` and `anonymousId` automatically emit an `observed` edge into `identity_edges`.
  - PostHog server SDKs do not generate `session_id` automatically unless you pass `$session_id` explicitly.
- **Stop tracking deleted users on GDPR erasure:** `hapsu-ingest` is stateless and keeps no user blocklist; stop sending events for a deleted `user_id` in your app at the same time you run `hapsu queue-delete-user`.

### Migrating from PostHog or Segment

- **Moving an existing PostHog project (history + cutover):** See **[7. Migrating from PostHog](./migrating-from-posthog.md)** for the full zero-loss cutover sequence (`hapsu import posthog` → switch SDK `host` → incremental imports → final verified import), why not to dual-send, what is not migrated, and GDPR deletion ordering. Do **not** replay PostHog history over live ingest: authenticated PostHog requests with `historical_migration: true` (on both legacy and Capture v1 routes) are rejected with HTTP `400` (PostHog validation error `{type, code, detail, attr}`) pointing to `hapsu import posthog`, with zero rows stored.
- **No Segment historical importer in v0:** Hapsu does **not** ship a historical importer for Segment in v0. Do not replay >30-day Segment history through `/v1/batch`, `/v1/import`, or single-event endpoints — any event older than 30 days clamps `occurred_at` to `received_at` (`time_basis = 'reset_past'`, `original_at` preserved), and MCP `get_status` surfaces retained and 7-UTC-calendar-day (including today) `reset_past` counts (with a warning when non-zero) so accidental replays are immediately visible.
- **Out-of-scope product features are safely stubbed:** Hapsu returns `200` with disabled/empty payloads for PostHog feature flags (`/flags/`, `/decide/`), remote config (`/array/:token/config`), surveys (`/api/surveys/`), and Segment settings (`/v1/projects/:writeKey/settings`), and discards PostHog `$snapshot` session-replay events. If your app depends on feature flags or session replay, keep a dedicated provider for those features.
- **PostHog `$` context keys move to `context`:** Do not query `properties` for `$os`, `$app_version`, `$device_model`, `$current_url`, or `utm_*` — Hapsu moves them into Segment-style paths in `context` and into promoted top-level columns (`os_name`, `app_version`, `page_host`, `page_path`, `referrer_host`).
- **Use a Custom Domain (`events.example.com`) for web and mobile:** Pointing SDKs at your own hostname lets you switch or upgrade Hapsu instances without shipping a new mobile release, and improves first-party reliability in browsers.

---

## 4. Verifying Your Integration End-to-End

After wiring an SDK into your app, verify the full path from device to Iceberg before shipping:

1. **Watch live ingest logs while exercising your app:**
   ```bash
   wrangler tail <instance>-ingest
   ```
   Confirm requests succeed (`200`) and look for any `ingest.quarantine_sample` warnings. Quarantine logs tell you the exact `(stage, stream, reason)` and schema column/issue code if an event is being dropped (without logging user PII).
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

### Quick verification with `curl`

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
  -d '{"created_at":"2026-12-09T00:00:00Z","batch":[{"event":"smoke_check","distinct_id":"user-1","properties":{"source":"curl"}}]}'

# PostHog legacy capture endpoint (api_key in body)
curl -i -H "content-type: application/json" \
  "<INGEST_URL>/capture/" \
  -d '{"api_key":"<WRITE_KEY>","event":"smoke_check","distinct_id":"user-1","properties":{"source":"curl"}}'
```

---

## 5. Write Keys & Multi-Project Routing

`hapsu-ingest` authenticates ingestion requests using the `INGEST_WRITE_KEYS` Worker secret, a JSON object mapping each write key to a `project_id`:

```json
{
  "wk_live_mobile_...": "app-prod",
  "wk_live_backend_...": "app-prod",
  "wk_staging_...": "app-staging"
}
```

- **Segment** accepts the write key via HTTP Basic Auth (`Authorization: Basic base64("<key>:")`) or in the JSON body (`writeKey`).
- **PostHog** accepts the write key via `Authorization: Bearer <write_key>` on Capture v1 routes (`/i/v1/analytics/events`, `/i/v1/ai/events`), and in the JSON body (`api_key`) on legacy routes (`/batch/`, `/i/v0/ai/batch/`, `/capture/`, `/e/`).
- Multiple keys can map to the same `project_id` (for example, separate keys for mobile vs web vs backend, or during zero-downtime key rotation).
- **Rotate or add write keys:**

  ```bash
  wrangler secret put INGEST_WRITE_KEYS --name <instance>-ingest
  # Paste the full updated JSON map (old + new keys during migration)
  ```

- Write keys in request bodies are stripped before normalization and are never logged. Request logs record only a non-secret 32-hex SHA-256 prefix (`key_id`).
- **Reminder:** `project_id` is an organizational label, **not** a multi-tenant security boundary. See [Privacy, security & GDPR](./privacy-security-gdpr.md).

---

## 6. Supported HTTP Routes

### Ingestion routes (authenticated, rate-limited, quota-enforced)

| Protocol | Routes | Success response |
|---|---|---|
| Segment | `POST /v1/b`, `POST /v1/batch`, `POST /v1/import` (alias of `/v1/batch` for `analytics-ruby`, `analytics-java`, `Analytics.NET`, and classic `analytics-android`; accepted, not verified by live recording in v0), `POST /v1/track`, `POST /v1/identify`, `POST /v1/screen`, `POST /v1/page`, `POST /v1/group`, `POST /v1/alias`, and the web SDK's one-letter forms `POST /v1/t`, `/v1/i`, `/v1/p`, `/v1/s`, `/v1/g`, `/v1/a` | `200 {"success": true}` |
| PostHog (Legacy v0) | `POST /batch/`, `POST /batch`, `POST /i/v0/ai/batch/`, `POST /i/v0/ai/batch`, `POST /capture/`, `POST /capture`, and posthog-js's `POST /e/`, `POST /e` (gzip bodies are recognised from their first bytes when no `Content-Encoding` or `compression` names them) | `200 {"status": 1}` |
| PostHog (Capture v1) | `POST /i/v1/analytics/events`, `POST /i/v1/analytics/events/`, `POST /i/v1/ai/events`, `POST /i/v1/ai/events/` (`Authorization: Bearer <write_key>`, optional `Content-Encoding: gzip` / `x-gzip`) | `200 {"results": {}}` |
| RevenueCat (webhook) | `POST /webhooks/revenuecat` (authenticated by `INGEST_WEBHOOK_REVENUECAT` + optional `X-RevenueCat-Webhook-Signature` HMAC; uncompressed JSON only) | `200 {"ok": true}` |

### Auxiliary routes (fixed responses, no body read, no quota consumed)

| Protocol | Routes | Fixed response |
|---|---|---|
| Segment | `GET /v1/projects/:writeKey/settings` | `200 {"integrations":{"Segment.io":{}}}` |
| PostHog | `GET /array/:token/config` | `200` (`supportedCompression: ["gzip","gzip-js"]`, flags/replay/surveys disabled) |
| PostHog | `POST /flags/`, `POST /flags`, `POST /decide/`, `POST /decide` | `200` (empty flags, replay/surveys disabled) |
| PostHog | `GET /flags/definitions`, `GET /api/feature_flag/local_evaluation`, `GET /api/surveys/`, `GET /api/projects/:projectId/feature_flags/:key/remote_config` | `200` (empty definitions / empty surveys / `null`) |
| Health | `GET /healthz` | `200 {"ok":true,"service":"hapsu-ingest"}` |

Unknown paths and methods return `404 {"error":"not_found"}` without reading the request body.

---

## 7. Normalization & Mapping Highlights

Both protocols land in the exact same `events` and `identity_edges` tables. Key rules to keep in mind when instrumenting your apps:

| Behavior | Segment | PostHog |
|---|---|---|
| **Event categories (`event_kind` / `event_name`)** | `track` keeps original `event`; `screen` → `$screen`, `page` → `$pageview`, `identify` → `$identify`, `group` → `$groupidentify`, `alias` → `$create_alias`. | General events → `track`; `$screen`, `$pageview`, `$identify`, `$groupidentify`, `$create_alias` map to matching `event_kind`. |
| **Screen / page name (`view_name`)** | `screen` / `page` `name` field. | `$screen` `properties.$screen_name`. On non-`$screen` events, `$screen_name` moves to `context.hapsu.current_view_name`. |
| **Actor identity (`distinct_id`)** | `userId` if present (`distinct_id_kind='user'`), else `anonymousId` (`'anonymous'`). | Top-level `distinct_id` (fallback `properties.distinct_id`; mismatch quarantines the event). `$identify` sets `user_id=distinct_id`, `anonymous_id=$anon_distinct_id`. |
| **Identity edges (`identity_edges`)** | Written on `identify` (`edge_type='identify'`) and on server SDK non-identify events carrying both `userId` & `anonymousId` (`edge_type='observed'`, isolate LRU-deduplicated). | Written on `$identify` when `$anon_distinct_id` is present (`edge_type='identify'`). |
| **User traits (`traits`)** | `identify` / `group` `traits`. Repeated `context.traits` attached by RN SDKs are **always dropped, with no setting**. | `properties.$set` is moved into `traits` (not duplicated in `properties`). `$set_once` and `$unset` remain in `properties`. |
| **Device/OS/App metadata (`context`)** | Kept in Segment's native `context` structure (minus `traits`, `ip` and any client-sent `hapsu`) + `hapsu.geo` (client senders only) + `hapsu.sender_inferred` (when inferred via mobile-payload fallback). | Allowlisted `$` keys (`$os*`, `$app_*`, `$device_*`, `$locale`, `$timezone`, `$screen_*`, `$lib*`) are **moved** out of `properties` into `context` under Segment paths (e.g. `$os_name` → `context.os.name`, `$device_model` → `context.device.model`). Page, campaign and group keys move too (`$current_url` → `context.page.url`, `utm_source` → `context.campaign.source`, `$groups` → `context.hapsu.groups`); `$device_type` goes to `context.hapsu.device_class`; `hapsu.sender_inferred = true` is stamped when an unlisted `$lib` is inferred as a mobile client. |
| **Dropped payloads** | `_metadata`, per-event `integrations`, repeated `context.traits` (always, with no setting), body `writeKey`, and `context.ip` unless `PRIVACY_COLLECT_IP` is on. | `$snapshot` (session replay), body `api_key`, and `properties.$ip` unless `PRIVACY_COLLECT_IP` is on (it is then stored as `context.ip`, never in `properties`). |
| **Server vs client Geo** | `request.cf` (`country_code`, `context.hapsu.geo.*`) is enriched **only for client senders** (known client SDKs, Android-guarded `analytics-kotlin`, or unlisted mobile-payload inferred clients), never known server SDKs and never via HTTP `User-Agent` headers. | Same (and never when `$geoip_disable: true`). |
| **Clock invariant (`occurred_at`)** | Always UTC and bounded to `[received_at - 30 days, received_at + 5 minutes]`. Out-of-bounds timestamps reset to `received_at` (`time_basis` records `reset_future` / `reset_past` / `invalid`; `original_at` is preserved). `get_status` surfaces retained and 7-UTC-calendar-day (including today) `reset_past` counts. Segment has **no historical importer in v0**. | Same for ordinary events (`historical_migration: false` or omitted). Authenticated live requests with `historical_migration: true` are rejected with HTTP `400` pointing to `hapsu import posthog` on both legacy and Capture v1 routes. Capture v1 prefers `PostHog-Request-Timestamp` over `created_at` for `sent_at` and supports `options.disable_skew_correction`; legacy `offset` (ms) is converted as `sent_at - offset` when `timestamp` is absent and `$ignore_sent_at=true` skips drift correction. |
| **IDs & string hygiene** | Numeric IDs are stringified losslessly; non-safe integers, objects/arrays, blank IDs, or `distinct_id` > 200 chars are **quarantined** (never truncated). Invalid UTF-8 / lone surrogates / NUL bytes become `U+FFFD`. | Same. |

---

## 8. Payload Limits & Error Response Policy

### Input & serialization limits

| Limit | Default | Configurable var | Exceeded behavior |
|---|---|---|---|
| Wire body size (before decompression) | `5,000,000` B (5 MB) | `MAX_WIRE_BYTES` | `413 wire_too_large` |
| Decompressed body size (streaming gzip guard) | `5,000,000` B (5 MB, hard ceiling) | `MAX_BODY_BYTES` | `413 body_too_large` |
| Events per batch | `1,000` | `MAX_BATCH_EVENTS` | `413 too_many_events` |
| Total serialized output bytes per request | `10,485,760` B (10 MiB) | `MAX_OUTPUT_BYTES` | `413 output_too_large` |
| Single serialized Iceberg row | `1,000,000` B (1 MB) | fixed | Event quarantined (`200` batch response) |
| Single JSON column (`properties` / `traits` / `context`) | `262,144` B (256 KiB), depth `32` | fixed | Event quarantined (`200` batch response) |

> **Per-event quarantine:** If one event in a batch fails validation (missing/overlong `distinct_id`, invalid JSON depth/size, schema mismatch), Hapsu quarantines **only that event**, emits a sampled `ingest.quarantine_sample` log, and still returns **HTTP `200`** so valid events in the same batch are delivered and bad events do not trigger infinite retry loops.

### HTTP error responses & measured SDK retry behavior

Shell error responses return a stable JSON code `{"error":"<code>"}` with no echoed request content. PostHog live ingest rejection of `historical_migration: true` (evaluated only after write-key authentication succeeds) returns a PostHog-shaped `400` validation error `{"type":"validation_error","code":"historical_migration_not_supported","detail":"...","attr":"historical_migration"}` directing operators to `hapsu import posthog`.

| HTTP | Error code(s) | Cause | Segment RN `2.24.2` (Android & iOS) | Segment Python `2.4.0` | PostHog RN `4.87.3` (Android & iOS) | PostHog Python `7.91.4` |
|---|---|---|---|---|---|---|
| `400` | `malformed_body`, `bad_gzip`, `read_failed`, `historical_migration_not_supported` | Invalid JSON, missing batch array, corrupt gzip, or PostHog `historical_migration: true` on live ingest | Dropped on 1st attempt | Dropped | Dropped on 1st attempt | Dropped |
| `401` | `missing_write_key`, `unknown_write_key` | Missing or revoked/unknown key | Dropped on 1st attempt (Android: 0 retries over 608 s) | Dropped | Dropped on 1st attempt | Dropped |
| `413` | `body_too_large`, `wire_too_large`, `output_too_large`, `too_many_events` | Request exceeds size or batch count limit | Dropped on 1st attempt | Dropped | Halves batch (`8→4→2→1`), drops single oversize event | Dropped |
| `415` | `unsupported_encoding` | Unsupported `Content-Encoding` / `compression` | Dropped (SDK source) | Dropped | Dropped (SDK source) | Dropped |
| `429` | `rate_limited`, `byte_limited` | Per-IP or per-key rate limit (`Retry-After: 10`) | Retried across restarts (~30 s / ~60 s); 0 duplicates | Re-queued up to 30 min (`Retry-After` capped 300 s) | 3 retries ~3 s apart (ignores `Retry-After`), then dropped | 3 retries w/ backoff (`Retry-After` as min), then dropped |
| `429` | `quota_exceeded` | Write key exceeded UTC daily or hourly byte budget (`Retry-After` ≤ 60 s) | Retried up to SDK default cap (100 retries / 12 h) | Re-queued up to 30 min | 3 retries ~3 s apart, then dropped | 3 retries w/ backoff, then dropped |
| `503` | `send_failed`, `quota_unavailable`, `config_error` | Pipelines transient failure, DO outage past fail-open allowance, missing secret | Retried across restarts; 0 duplicates | Retried (exp. backoff, 10 retries / 12 h) | 3 retries ~3 s apart, then dropped | 3 retries w/ backoff, then dropped |
| `500` | `internal_error` | Unexpected Worker exception | Retried per SDK policy | Retried per SDK policy | Retried per SDK policy | Retried per SDK policy |

> **Frozen on 2026-12-08, ahead of G2.** A revoked or unregistered write key stays `401`. A key over its byte quota stays `429` `quota_exceeded` with `Retry-After` capped at 60 s. Android (13/13), iOS required scenarios (12/12), and both Python SDKs are the measurements behind that decision; the optional iOS long-401 run was not done. PostHog RN and PostHog Python discard a prolonged `429` after 4 attempts (one try plus 3 retries), so they lose those events when the window has not reset yet. Segment RN `2.24.2` keeps retrying (up to its own cap); Segment Python re-queues for up to 30 minutes. Older Segment RN (`<= 2.22.x`) retries `401` indefinitely — do not use it. On connection loss (distinct from HTTP `429`/`503`), both RN SDKs retained recorded events across app restarts and delivered them once after recovery.

---

## 9. Webhook Sources: RevenueCat

In addition to SDK protocols, `hapsu-ingest` accepts third-party service webhooks. Each webhook source uses its own Worker secret (`INGEST_WEBHOOK_<SOURCE>`) rather than a public SDK write key, so public app keys can never forge `source_protocol = 'revenuecat'` rows.

### Connecting RevenueCat

1. Run the CLI helper against your deployed instance:

   ```bash
   npx hapsu webhook add revenuecat --name <instance> --project app-prod
   ```

   The command generates a fresh webhook token (`hwh_...`) and prints the endpoint URL (`https://<ingest-host>/webhooks/revenuecat`) and `Authorization: Bearer <token>` header.
2. In your **RevenueCat project's webhook settings**:
   - Paste the **Webhook URL** and **Authorization header value** printed by the CLI.
   - Choose **Production events only** (recommended), or create a second webhook mapped to a separate staging `project_id` if you want sandbox purchases too.
   - Enable HMAC webhook signing (recommended) and copy the signing secret shown once.
3. Paste the signing secret into the CLI's hidden prompt (or press Enter to skip HMAC; in scripts/CI pass it via `HAPSU_WEBHOOK_SIGNING_SECRET`, never a flag). The CLI writes `INGEST_WEBHOOK_REVENUECAT` to `<instance>-ingest` in one step.
4. Click **Send test event** in RevenueCat: Hapsu answers `200`, does not store the `TEST` event, and counts it as `discarded.revenuecat_test` in Workers Logs.
5. Verify configured webhook sources at any time with `npx hapsu status --name <instance>` (shows source names only, never values). `npx hapsu upgrade` preserves optional webhook secrets.

### Secret format, rotation & multiple projects

Worker secrets cannot be read back, so re-running `hapsu webhook add revenuecat` replaces the entire `INGEST_WEBHOOK_REVENUECAT` secret. To keep multiple tokens (zero-downtime rotation, or separate production and sandbox projects), write the full JSON array directly with Wrangler:

```bash
wrangler secret put INGEST_WEBHOOK_REVENUECAT --name <instance>-ingest
# Paste a JSON array of {project, token, signing_secret?} entries:
# [
#   {"project":"app-prod","token":"hwh_prod...","signing_secret":"<your-signing-secret>"},
#   {"project":"app-sandbox","token":"hwh_sandbox..."}
# ]
```

### Delivery & identity notes

- **Retry window:** RevenueCat treats only HTTP `200` as delivered and retries failed deliveries up to 5 times over ~80 minutes. A quota refusal (`429`) or outage longer than that loses events unless you resend them manually from the RevenueCat dashboard (safe: RevenueCat preserves `event.id`, so standard `(project_id, event_id)` deduplication collapses resends).
- **Analytics only:** Hapsu stores webhook deliveries as analytics events; it never calls RevenueCat's API back and must not be used as the system of record to grant or revoke entitlements.
- **Actor matching:** Set RevenueCat's `$posthogUserId` subscriber attribute if your app uses PostHog IDs — Hapsu uses `$posthogUserId` as `distinct_id` when set and usable (else `app_user_id`), while still recording the RevenueCat ID in `user_id` or `anonymous_id`. See [SQL guide](./sql-guide.md) for trusted revenue query patterns.

---

**Next:** Once events are flowing from your apps, continue to the [Agent & analyst SQL guide](./sql-guide.md) to configure your AI agent and run production analyses, or [Production operations](./operations.md) to harden your deployment before launch.
