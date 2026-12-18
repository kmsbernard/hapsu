---
title: "Tables"
description: "Every column of the events and identity_edges Iceberg tables, with types, nullability, allowed values and context paths."
editUrl: false
---

<!-- Generated from packages/schema/tables/*.json by website/scripts/generate-reference.ts. Do not edit; run `pnpm --filter @hapsu/website generate`. -->

Hapsu stores data in two Apache Iceberg tables (default namespace `hapsu`). The MCP tool `get_schema` returns the same table, column, enum, and context-path metadata to agents, plus SQL query rules. See the [Agent & SQL guide](/hapsu/analyze/sql-guide/) for query rules and recipes; notes referencing "the source's guide topic" refer to the protocol sections under [Connect SDKs & webhooks](/hapsu/send/sdks/) and [SQL recipes](/hapsu/analyze/sql-recipes/).

## `events` table

One row per ingested event, in the canonical schema shared by every adapter. Delivery is at-least-once: deduplicate on (project_id, event_id). All timestamps are UTC with microsecond precision.

| Column | Type | Nullable | Description |
|---|---|---|---|
| `__ingest_ts` *(system)* | `timestamp` | `NOT NULL` | Added by Basin Pipelines at write time. Partition key (day(__ingest_ts)) and TTL basis. Every query on events must bound this column: for occurred_at in [a, b), use __ingest_ts >= a - 5 minutes AND __ingest_ts < b + 30 days + 10 minutes. (example: `2026-11-29T08:15:40.000000Z`) |
| `project_id` | `string` | `NOT NULL` | Project resolved from the authenticated write key or webhook token. A convenience label, not a security boundary. Every other ID (event_id, distinct_id, session_id) is unique only within a project. (example: `my-app`) |
| `event_id` | `string` | `NOT NULL` | The only deduplication key, unique per project_id. [Details](/hapsu/reference/schema/#eventsevent_id) |
| `received_at` | `timestamp` | `NOT NULL` | Server clock: when the ingest Worker received the request. Cannot be forged by the client. Basis for the clock-correction invariant. (example: `2026-11-29T08:15:02.418000Z`) |
| `occurred_at` | `timestamp` | `NOT NULL` | When the event happened: the time to use for analysis. Derived from the client's clock and corrected against the server's (see time_basis). Always within received_at - 30 days and received_at + 5 minutes. (example: `2026-11-29T08:14:58.120000Z`) |
| `original_at` | `timestamp` | `NULL` | Event time as the sender reported it (Segment originalTimestamp or timestamp, PostHog timestamp, Mixpanel time / $time, or a webhook source's event timestamp), uncorrected. NULL when none was sent or it was unparseable. Kept for audit; analyse with occurred_at. (example: `2026-11-29T08:14:57.902000Z`) |
| `sent_at` | `timestamp` | `NULL` | Client clock when the request was sent: the event's own value first, then the batch's. received_at - sent_at is the client's clock skew, which the 'corrected' time_basis removes. NULL when absent or unparseable, and always NULL on Mixpanel rows (the protocol has no send time). (example: `2026-11-29T08:15:02.200000Z`) |
| `time_basis` | `string` | `NOT NULL` | `corrected` / `client` / `received` / `reset_future` / `reset_past` / `invalid`. How occurred_at was derived. Rows with reset_future, reset_past or invalid carry the arrival time, not the real event time: exclude them when exact timing matters. (example: `corrected`) [Values](/hapsu/reference/schema/#eventstime_basis-values) |
| `event_kind` | `string` | `NOT NULL` | `track` / `screen` / `page` / `identify` / `group` / `alias`. Event category, the same six values across all protocols. (example: `track`) [Values](/hapsu/reference/schema/#eventsevent_kind-values) |
| `event_name` | `string` | `NOT NULL` | For track events, the name the client sent (case preserved) or the webhook adapter's mapped name (see the source's guide topic). [Details](/hapsu/reference/schema/#eventsevent_name) |
| `view_name` | `string` | `NULL` | Name of the screen or page a screen/page event shows: Segment screen/page name, PostHog $screen_name on $screen, Mixpanel current_page_title on $mp_page_view. [Details](/hapsu/reference/schema/#eventsview_name) |
| `page_host` | `string` | `NULL` | Host of the page the event happened on: lowercase, without port or trailing dot; an IPv6 address in brackets. [Details](/hapsu/reference/schema/#eventspage_host) |
| `page_path` | `string` | `NULL` | Path of the page the event happened on, starting with '/', without query string or fragment. [Details](/hapsu/reference/schema/#eventspage_path) |
| `referrer_host` | `string` | `NULL` | Host of the referrer as the SDK reports it: lowercase, without port or trailing dot (Segment context.page.referrer; PostHog and Mixpanel $referring_domain, else $referrer). [Details](/hapsu/reference/schema/#eventsreferrer_host) |
| `distinct_id` | `string` | `NOT NULL` | Primary actor identifier, unique per project_id, and the only column to use for user filters, aggregation and joins. [Details](/hapsu/reference/schema/#eventsdistinct_id) |
| `distinct_id_kind` | `string` | `NOT NULL` | `user` / `anonymous` / `unknown` / `group` / `shared`. Whether distinct_id is an account ID, an anonymous ID, an unknown person ID (the person kinds), a synthetic group actor, or a value many visitors share. [Details](/hapsu/reference/schema/#eventsdistinct_id_kind) · [Values](/hapsu/reference/schema/#eventsdistinct_id_kind-values) |
| `user_id` | `string` | `NULL` | Account ID, only when the payload states it. [Details](/hapsu/reference/schema/#eventsuser_id) |
| `anonymous_id` | `string` | `NULL` | Anonymous ID, only when the payload states it. [Details](/hapsu/reference/schema/#eventsanonymous_id) |
| `session_id` | `string` | `NULL` | Session ID as the client states it: PostHog $session_id, Segment context.sessionId. Segment's SDKs send none by default, so Segment rows are NULL unless the app sets that path. Always NULL on Mixpanel rows. (personal data: quasi_identifier; example: `019ac2f4-5b00-7e11-a2c4-1d3e5f7a9b0c`) |
| `platform` | `string` | `NOT NULL` | `ios` / `android` / `web` / `server` / `unknown`. Where the event was sent from. Never NULL: server traffic is 'server'. (example: `ios`) [Values](/hapsu/reference/schema/#eventsplatform-values) |
| `os_name` | `string` | `NULL` | Device OS name, lowercased and trimmed but otherwise as the SDK reports it (for example 'ios', 'ipados', 'android'). NULL for server events. Not a closed list. (example: `ios`) |
| `os_version` | `string` | `NULL` | Device OS version as the SDK reports it. A string: compare for equality, not order. NULL for server events. (personal data: quasi_identifier; example: `18.1`) |
| `app_version` | `string` | `NULL` | App version as the SDK reports it. A string: compare for equality, not order. NULL for server events. (example: `3.2.0`) |
| `country_code` | `string` | `NULL` | ISO 3166-1 alpha-2, uppercase. [Details](/hapsu/reference/schema/#eventscountry_code) |
| `properties` | `json` | `NOT NULL` | Event properties as a JSON object ({} when absent), as the client or webhook source sent them. [Details](/hapsu/reference/schema/#eventsproperties) |
| `traits` | `json` | `NULL` | Attributes the event sets on the user or group, as a change, not the current state. [Details](/hapsu/reference/schema/#eventstraits) |
| `context` | `json` | `NOT NULL` | Where and how the event was sent, as a JSON object ({} when absent). [Details](/hapsu/reference/schema/#eventscontext) · [Paths](/hapsu/reference/schema/#eventscontext-paths) |
| `source_protocol` | `string` | `NOT NULL` | `segment` / `posthog` / `mixpanel` / `revenuecat`. Protocol or webhook source the event arrived on. Decides which source fields the other columns were mapped from. SDK protocols accept public write keys; webhook sources such as 'revenuecat' accept only their dedicated webhook token. (example: `posthog`) [Values](/hapsu/reference/schema/#eventssource_protocol-values) |
| `sdk_name` | `string` | `NULL` | Sending library or webhook adapter name (Segment context.library.name, PostHog $lib, Mixpanel mp_lib on /track, or '&lt;source>-webhook' for webhook sources). NULL for direct HTTP calls and Mixpanel /engage or /groups records. (example: `posthog-react-native`) |
| `sdk_version` | `string` | `NULL` | Sending library version (or webhook API version). NULL for direct HTTP calls and Mixpanel /engage or /groups records. (example: `4.0.0`) |
| `normalization_version` | `int32` | `NOT NULL` | Version of the mapping rules that produced the row. It increases when the way source fields map to these columns changes, so rows with different versions may differ in how a column was filled. (example: `2`) |

### `events` column details

#### `events.event_id`

`string` · `NOT NULL` · max 128 characters · personal data: `free_form`

The only deduplication key, unique per project_id.

- The client or webhook source's ID (Segment messageId, PostHog uuid, Mixpanel $insert_id, or a webhook event ID) as sent, or a generated one with a prefix: 'c1:' SHA-256 of an ID longer than 128 characters, 'h1:' deterministic hash of the event content when an event time was sent with no ID, 'r1:' random UUID when neither was sent.
- A client-issued ID is stored exactly as sent, so it holds whatever the sender put in it.

**Example:** `019ac2f4-6d1e-7c3a-9b0e-4f5a6b7c8d9e`

#### `events.event_name`

`string` · `NOT NULL`

For track events, the name the client sent (case preserved) or the webhook adapter's mapped name (see the source's guide topic).

- For the other kinds a fixed constant, never NULL: $screen, $pageview, $identify, $groupidentify, $create_alias.
- PostHog's and Mixpanel's SDKs name the events they generate themselves with a leading '$', but an app can use that prefix too, so it is a hint, not a guarantee.

**Example:** `Order Completed`

#### `events.view_name`

`string` · `NULL` · personal data: `free_form`

Name of the screen or page a screen/page event shows: Segment screen/page name, PostHog $screen_name on $screen, Mixpanel current_page_title on $mp_page_view.

- NULL on every other kind, on unnamed Segment pages, on PostHog $pageview and on Mixpanel $mp_web_page_view.
- The screen a track event happened on is in context.hapsu.current_view_name, and a web page's address in page_host and page_path.

**Example:** `Checkout`

#### `events.page_host`

`string` · `NULL` · max 253 characters · personal data: `quasi_identifier`

Host of the page the event happened on: lowercase, without port or trailing dot; an IPv6 address in brackets.

- From the page URL (Segment context.page.url, or a page call's own url property; PostHog $current_url, else $host; Mixpanel $current_url).
- Set on every event that carries a page, on any platform: a browser's events, and a server's page calls when it states the page.
- NULL when the event carries no page, as app events do.

**Example:** `app.example.com`

#### `events.page_path`

`string` · `NULL` · personal data: `free_form`

Path of the page the event happened on, starting with '/', without query string or fragment.

- It is the path of the page URL, in the URL parser's one spelling ('/a/../b' is '/b'), so it always goes with page_host; when there is no usable URL it is the path the client states (Segment context.page.path, or a page call's own path property; PostHog $pathname; Mixpanel current_url_path).
- Set under the same conditions as page_host; a server page call that states only a path has a path and no host.
- Group by page_host and page_path together: the same path on two hosts is two pages.
- The full URL is in context.page.url (without its query string when the deployment strips them).

**Example:** `/pricing`

#### `events.referrer_host`

`string` · `NULL` · max 253 characters · personal data: `quasi_identifier`

Host of the referrer as the SDK reports it: lowercase, without port or trailing dot (Segment context.page.referrer; PostHog and Mixpanel $referring_domain, else $referrer).

- NULL when there is none.
- The two protocols mean different things by it.
- Segment reports the document the browser came from, so after the first page of a visit it is the site itself.
- PostHog reports the referrer the visit arrived with and repeats it on every event of that visit.
- For traffic sources keep rows where it differs from page_host and count visitors, not events.

**Example:** `www.google.com`

#### `events.distinct_id`

`string` · `NOT NULL` · max 200 characters · personal data: `identifier`

Primary actor identifier, unique per project_id, and the only column to use for user filters, aggregation and joins.

- Segment: userId, else anonymousId.
- PostHog: distinct_id.
- Mixpanel: distinct_id (or $distinct_id on /engage), else $user_id, else $identified_id on $identify, else $device:<$device_id>; /groups rows use a synthetic $group:["<$group_key>","<$group_id>"] actor with distinct_id_kind = 'group' (as do PostHog $groupidentify rows whose distinct_id is $&lt;group_type>_&lt;group_key>).
- PostHog cookieless_mode sends the one value $posthog_cookieless for every visitor, and Mixpanel consent_mode 'exempt' events before consent carry no ID, so Hapsu fills in $mp_exempt; both are stored with distinct_id_kind = 'shared' (a client sending either value itself is stored the same way).
- Keep person kinds only (distinct_id_kind IN ('user', 'anonymous', 'unknown')) when filtering, counting or following people.
- Webhook sources: see the source's guide topic.
- One person usually has several values (an anonymous ID before login, an account ID after): to count or follow people rather than IDs, merge through identity_edges.

**Example:** `user-42`

#### `events.distinct_id_kind`

`string` · `NOT NULL` · [Allowed values](/hapsu/reference/schema/#eventsdistinct_id_kind-values)

**Allowed values:** `user` / `anonymous` / `unknown` / `group` / `shared`

Whether distinct_id is an account ID, an anonymous ID, an unknown person ID (the person kinds), a synthetic group actor, or a value many visitors share.

- Use it to split logged-in from logged-out activity and keep person kinds only (distinct_id_kind IN ('user', 'anonymous', 'unknown')) in user queries, so neither group actors nor shared IDs count as people.

**Example:** `user`

#### `events.user_id`

`string` · `NULL` · max 200 characters · personal data: `identifier`

Account ID, only when the payload states it:

- Segment userId
- PostHog distinct_id on $identify or when $is_identified = true
- Mixpanel $user_id (or distinct_id on $identify when not a $device: ID)
- or a webhook source's account ID (see the source's guide topic).

Do not filter on this column alone: PostHog and Mixpanel rows are often NULL. Use distinct_id.

**Example:** `user-42`

#### `events.anonymous_id`

`string` · `NULL` · max 200 characters · personal data: `identifier`

Anonymous ID, only when the payload states it:

- Segment anonymousId
- PostHog $anon_distinct_id on $identify, or distinct_id when $is_identified = false
- Mixpanel $anon_distinct_id / $anon_id on $identify (non-$device: values from non-server senders are ignored) or $device:<$device_id> on other /track events (NULL on /engage and /groups)
- or a webhook source's anonymous ID (see the source's guide topic).

Do not filter on this column alone. Use distinct_id.

**Example:** `0c9f2b7e-51d4-4c1a-8a3e-7d2f9b6e4a10`

#### `events.country_code`

`string` · `NULL` · max 2 characters · personal data: `quasi_identifier`

ISO 3166-1 alpha-2, uppercase.

- On SDK rows, taken from the network location of the client's request and set only for known client SDKs (NULL for server SDKs, unrecognised senders, Tor and unknown locations, PostHog events with $geoip_disable = true, and Mixpanel requests with ip=0; region and city are in context.hapsu.geo).
- On webhook rows, never taken from the request location; filled only when the delivery itself states a country (see the source's guide topic).

**Example:** `KR`

#### `events.properties`

`json` · `NOT NULL` · max 262144 bytes, max depth 32 · personal data: `free_form`

Event properties as a JSON object ({} when absent), as the client or webhook source sent them.

- Stored as a string: use json_get_str / json_get_int / json_get_float / json_get_bool by value type; json_get_str returns NULL for numeric values.
- PostHog and Mixpanel keys that have a documented context path (device, OS, app, library, page, campaign, groups) are moved there and are not here (when two PostHog keys map to one path, as $os_name and $os do, the first is moved and the other stays); $set is moved to traits (except PostHog $set on a group event, where it stays), while other update operations ($set_once, $unset, Mixpanel $add/$append/$union/$remove/$delete) stay here.
- PostHog's $ip and Mixpanel's ip / $ip are never kept here.
- Webhook sources keep the event payload fields not promoted to columns or traits (see the source's guide topic).
- Hapsu does not inspect an app's own properties.

**Example:**

```json
{
  "revenue": 19.99,
  "currency": "USD",
  "quantity": 2
}
```

#### `events.traits`

`json` · `NULL` · max 262144 bytes, max depth 32 · personal data: `free_form`

Attributes the event sets on the user or group, as a change, not the current state.

- On a group event they are the group's attributes (Segment group traits, PostHog $group_set, Mixpanel /groups $set); on every other event the user's (Segment identify traits, PostHog $set, Mixpanel /engage $set, or a webhook source's customer attributes — see the source's guide topic).
- PostHog $set_once and $unset and non-$set Mixpanel profile/group operations stay in properties.
- Commonly holds names and e-mail addresses.

**Example:**

```json
{
  "plan": "pro",
  "company": "Acme"
}
```

#### `events.context`

`json` · `NOT NULL` · max 262144 bytes, max depth 32 · personal data: `free_form` · [Documented paths](/hapsu/reference/schema/#eventscontext-paths)

Where and how the event was sent, as a JSON object ({} when absent).

- All adapters use Segment's paths, listed under paths; hapsu.* holds what Hapsu defines or adds itself and cannot be set by a client.
- Values are as the SDK or source sent them and are not validated.
- A null segment, posthog or mixpanel source means that protocol's SDKs do not fill the path.
- PostHog and Mixpanel rows hold only the listed paths; webhook rows set library.* (and ip when IP collection is on); Segment rows hold the client's whole context object except traits, so other keys, and listed paths the SDK does not fill, may be present.
- Three deployment settings decide what personal data is kept: an IP address is stored only when the deployment turns collection on (off by default), the User-Agent unless it turns that off, and URLs with their query strings unless it strips them.

**Example:**

```json
{
  "os": {
    "name": "iOS",
    "version": "18.1"
  },
  "app": {
    "version": "3.2.0",
    "build": "412"
  },
  "device": {
    "manufacturer": "Apple",
    "model": "iPhone16,2"
  },
  "locale": "ko-KR",
  "timezone": "Asia/Seoul",
  "library": {
    "name": "posthog-react-native",
    "version": "4.0.0"
  },
  "hapsu": {
    "device_class": "Mobile",
    "geo": {
      "region": "Seoul",
      "city": "Seoul"
    }
  }
}
```

### `events.time_basis` values

| Value | Meaning |
|---|---|
| `corrected` | original_at and sent_at were both usable: occurred_at = received_at - (sent_at - original_at), so the client's clock skew is removed. The most reliable basis. |
| `client` | original_at was usable but sent_at was not (absent, unparseable, or PostHog $ignore_sent_at): occurred_at = original_at, trusting the client clock. |
| `received` | The client sent no event time: occurred_at = received_at. |
| `reset_future` | The computed time was in the future (after received_at when corrected, after received_at + 5 minutes otherwise): occurred_at = received_at. The client's value stays in original_at. |
| `reset_past` | The computed time was more than 30 days before received_at, typically an event queued offline for a long time or a device with a wrong date: occurred_at = received_at, so these events pile up at arrival time. The client's value stays in original_at. |
| `invalid` | The client sent an event time that could not be parsed or was outside 2000-2200: occurred_at = received_at and original_at is NULL. |

### `events.event_kind` values

| Value | Meaning |
|---|---|
| `track` | A named action. Segment track calls, every PostHog or Mixpanel /track event that is not one of the five kinds below (which includes $-prefixed SDK events), and webhook source events. |
| `screen` | A mobile screen view (Segment screen, PostHog $screen, Mixpanel $mp_page_view). The screen is in view_name. |
| `page` | A web page view (Segment page, PostHog $pageview, Mixpanel $mp_web_page_view). |
| `identify` | Links an anonymous ID to an account and/or sets user attributes in traits (Segment identify, PostHog $identify, Mixpanel $identify and /engage profile updates). |
| `group` | Describes a group such as a company: its ID is in context.groupId and its attributes in traits (Segment group, PostHog $groupidentify, Mixpanel /groups updates). A Segment group call also says the actor belongs to the group; PostHog and Mixpanel group rows only update the group (PostHog states membership via context.hapsu.groups on the actor's other events). |
| `alias` | Declares that two IDs are the same actor (Segment alias, PostHog $create_alias, Mixpanel $create_alias). Recorded, but not used by the standard identity merge. |

### `events.distinct_id_kind` values

| Value | Meaning |
|---|---|
| `user` | distinct_id is an account ID: Segment userId was present, the PostHog event is $identify or carries $is_identified = true (other than synthetic group actors), a Mixpanel non-$device: ID on $identify or matching $user_id, or a webhook source identified an account ID. |
| `anonymous` | distinct_id is an anonymous (device, browser, or service-generated anonymous) ID: Segment anonymousId without userId, PostHog $is_identified = false (other than synthetic group actors), a Mixpanel $device: ID, or a webhook source's anonymous ID. |
| `unknown` | A PostHog event without $is_identified (other than synthetic group actors), a Mixpanel non-$device: ID that is neither $identify nor $user_id (and not a /groups row), or a webhook event whose actor came from an external ID whose role cannot be told. Never occurs on Segment rows. |
| `group` | distinct_id is a synthetic group actor, not a person: a Mixpanel /groups row ($group:["<$group_key>","<$group_id>"]) or a PostHog $groupidentify row whose distinct_id equals "$" + $group_type + "_" + $group_key (with non-empty $group_type and $group_key). Keep person kinds only (distinct_id_kind IN ('user', 'anonymous', 'unknown')) when filtering, counting, or erasing users; Segment group rows and PostHog $groupidentify rows carrying a real person's distinct_id keep their person distinct_id_kind. |
| `shared` | distinct_id is a value many visitors share, so it does not identify one person: PostHog $posthog_cookieless (cookieless_mode), or $mp_exempt, which Hapsu fills in for Mixpanel events marked $mp_exempt = true that arrive without any ID (consent_mode 'exempt' before consent). The events count as events, but they are excluded from user counts, funnels, retention, identity resolution and identity_edges; user_id and anonymous_id are NULL, and the SDK modes that send these IDs send no session ID. Rows stored before Hapsu knew this kind keep $posthog_cookieless under 'anonymous': exclude distinct_id = '$posthog_cookieless' as well. |

### `events.platform` values

| Value | Meaning |
|---|---|
| `ios` | A client whose device OS is iOS or iPadOS, or Segment's or Mixpanel's native iOS library. |
| `android` | A client whose device OS is Android, or Segment's or Mixpanel's native Android library. |
| `web` | A browser SDK on any device OS (Segment analytics.js / analytics-next, PostHog's web library, Mixpanel web). The OS is in os_name. |
| `server` | A known server SDK (for example analytics-python, posthog-python, Mixpanel Python) or a webhook source. Device columns are NULL; country_code is NULL for server SDKs, while a webhook source may fill it from the delivery itself. |
| `unknown` | None of the above: a direct HTTP call, an unlisted library, a Mixpanel /engage or /groups record, or a client on another OS such as a desktop app. |

### `events.context` paths

| Path | Type | Personal data | Mapped from | Description |
|---|---|---|---|---|
| `os.name` | `string` | `free_form` | **Segment:** context.os.name<br>**PostHog:** $os_name, else $os<br>**Mixpanel:** $os | Device OS name in the SDK's own casing. The os_name column is the lowercased form. |
| `os.version` | `string` | `free_form` | **Segment:** context.os.version<br>**PostHog:** $os_version<br>**Mixpanel:** $os_version | Device OS version. Also the os_version column. |
| `os.distro` | `string` | `free_form` | **PostHog:** $os_distro | Linux distribution of a server host. |
| `app.name` | `string` | `free_form` | **Segment:** context.app.name<br>**PostHog:** $app_name | App display name. |
| `app.version` | `string` | `free_form` | **Segment:** context.app.version<br>**PostHog:** $app_version<br>**Mixpanel:** $app_version_string | App version. Also the app_version column. |
| `app.build` | `string` | `free_form` | **Segment:** context.app.build<br>**PostHog:** $app_build<br>**Mixpanel:** $app_build_number | App build number. |
| `app.namespace` | `string` | `free_form` | **Segment:** context.app.namespace<br>**PostHog:** $app_namespace | Bundle ID or package name. |
| `app.language` | `string` | `free_form` | **PostHog:** $app_language | The app's UI language. |
| `device.id` | `string` | `identifier` | **Segment:** context.device.id<br>**PostHog:** $device_id<br>**Mixpanel:** $device_id | Device or install identifier. |
| `device.type` | `string` | `free_form` | **Segment:** context.device.type | Device platform as Segment's SDKs report it, for example 'ios' or 'android'. PostHog's device class is a different vocabulary and lives in hapsu.device_class. |
| `device.manufacturer` | `string` | `free_form` | **Segment:** context.device.manufacturer<br>**PostHog:** $device_manufacturer<br>**Mixpanel:** $manufacturer | Device maker. |
| `device.model` | `string` | `free_form` | **Segment:** context.device.model<br>**PostHog:** $device_model<br>**Mixpanel:** $model | Device model identifier. |
| `device.name` | `string` | `free_form` | **Segment:** context.device.name<br>**PostHog:** $device_name | Device name as the OS reports it. |
| `locale` | `string` | `free_form` | **Segment:** context.locale<br>**PostHog:** $locale | Device locale, for example 'ko-KR'. |
| `timezone` | `string` | `free_form` | **Segment:** context.timezone<br>**PostHog:** $timezone | IANA time zone of the device, for example 'Asia/Seoul'. |
| `screen.width` | `number` | `free_form` | **Segment:** context.screen.width<br>**PostHog:** $screen_width<br>**Mixpanel:** $screen_width | Screen width. |
| `screen.height` | `number` | `free_form` | **Segment:** context.screen.height<br>**PostHog:** $screen_height<br>**Mixpanel:** $screen_height | Screen height. |
| `screen.density` | `number` | `free_form` | **Segment:** context.screen.density<br>**PostHog:** $screen_density | Screen pixel density. |
| `library.name` | `string` | `free_form` | **Segment:** context.library.name<br>**PostHog:** $lib<br>**Mixpanel:** mp_lib | Sending SDK. Also the sdk_name column. |
| `library.version` | `string` | `free_form` | **Segment:** context.library.version<br>**PostHog:** $lib_version<br>**Mixpanel:** $lib_version | Sending SDK version. Also the sdk_version column. |
| `groupId` | `string` | `free_form` | **Segment:** groupId (top level)<br>**PostHog:** $group_key on $groupidentify<br>**Mixpanel:** $group_id on /groups | The group a group event describes. On other Segment events, the group the client attached. Segment groups are untyped; a PostHog or Mixpanel group's type is in hapsu.group_type. |
| `previousId` | `string` | `identifier` | **Segment:** previousId (top level) | The ID an alias event replaces. PostHog keeps it in properties.alias; Mixpanel keeps its new alias in properties.alias. |
| `category` | `string` | `free_form` | **Segment:** category (top level) | Category of a page or screen call. |
| `ip` | `string` | `identifier` | **Segment:** context.ip, else the request's address (client SDKs)<br>**PostHog:** $ip, else the request's address (client SDKs)<br>**Mixpanel:** ip (/track) or $ip (/engage, /groups), else the request's address (client SDKs without ip=0) | IP address. Present only when the deployment collects IP addresses, which is off by default. It is the address the payload states, or for events from a client SDK the address the request came from; a server SDK's own address is never used. |
| `userAgent` | `string` | `quasi_identifier` | **Segment:** context.userAgent<br>**PostHog:** $raw_user_agent | Browser User-Agent string. Absent when the deployment turns User-Agent collection off. |
| `userAgentData` | `object` | `quasi_identifier` | **Segment:** context.userAgentData | User-Agent client hints (brands, mobile, platform), sent by Chromium browsers only. Absent when the deployment turns User-Agent collection off. |
| `sessionId` | `string` | `free_form` | **Segment:** context.sessionId | Session ID set by the app. The source of the session_id column for Segment. |
| `page.url` | `string` | `free_form` | **Segment:** context.page.url<br>**PostHog:** $current_url<br>**Mixpanel:** $current_url | Full URL of the page, as the SDK reports it. On a Segment page call that states a path or a search of its own that the URL does not already have (a virtual page view), an http(s) URL is rewritten to that path and query on the same origin; any other URL is left as it is. Includes the query string unless the deployment strips query strings. |
| `page.path` | `string` | `free_form` | **Segment:** context.page.path<br>**PostHog:** $pathname<br>**Mixpanel:** current_url_path | Path of the page as the SDK reports it. Usually the same as the page_path column, but not always: page_path is taken from the page URL, while this is the SDK's own value, which can be a logical or unmasked path the URL does not have (PostHog $pathname beside a masked $current_url) or the browser's path beside a canonical link's URL (Segment). Group pages by the column. |
| `page.referrer` | `string` | `free_form` | **Segment:** context.page.referrer<br>**PostHog:** $referrer<br>**Mixpanel:** $referrer | Full URL of the referrer, with the same per-protocol meaning as the referrer_host column. Absent when there is none. |
| `page.title` | `string` | `free_form` | **Segment:** context.page.title<br>**PostHog:** title on $pageview<br>**Mixpanel:** current_page_title on $mp_web_page_view | Title of the page. PostHog and Mixpanel send it on page views only. |
| `page.search` | `string` | `free_form` | **Segment:** context.page.search<br>**Mixpanel:** current_url_search | Query string of the page as the SDK reports it, in the client's spelling (normally with its leading '?'). It can differ from the query in page.url, for example when the URL is a canonical link's. Absent when the deployment strips query strings. |
| `campaign.source` | `string` | `free_form` | **Segment:** context.campaign.source<br>**PostHog:** utm_source<br>**Mixpanel:** utm_source | UTM source the visit arrived with. |
| `campaign.medium` | `string` | `free_form` | **Segment:** context.campaign.medium<br>**PostHog:** utm_medium<br>**Mixpanel:** utm_medium | UTM medium. |
| `campaign.name` | `string` | `free_form` | **Segment:** context.campaign.name<br>**PostHog:** utm_campaign<br>**Mixpanel:** utm_campaign | UTM campaign name. |
| `campaign.term` | `string` | `free_form` | **Segment:** context.campaign.term<br>**PostHog:** utm_term<br>**Mixpanel:** utm_term | UTM term. |
| `campaign.content` | `string` | `free_form` | **Segment:** context.campaign.content<br>**PostHog:** utm_content<br>**Mixpanel:** utm_content | UTM content. |
| `hapsu.geo.region` | `string` | `quasi_identifier` | Added by Hapsu (Segment, PostHog, Mixpanel) | Region of the client's network location. Set under the same conditions as country_code. |
| `hapsu.geo.city` | `string` | `quasi_identifier` | Added by Hapsu (Segment, PostHog, Mixpanel) | City of the client's network location. Same conditions as hapsu.geo.region. |
| `hapsu.current_view_name` | `string` | `free_form` | **PostHog:** $screen_name on events other than $screen | The screen a non-screen event happened on. |
| `hapsu.device_class` | `string` | `free_form` | **PostHog:** $device_type | Device class as PostHog reports it, for example 'Mobile'. |
| `hapsu.groups` | `object` | `free_form` | **PostHog:** $groups | Groups the event belongs to, as { group type: group key }. Read one with json_get_str(context, 'hapsu', 'groups', '&lt;type>'). |
| `hapsu.group_type` | `string` | `free_form` | **PostHog:** $group_type on $groupidentify<br>**Mixpanel:** $group_key on /groups | Type of the group a group event describes; its key is in groupId. |
| `hapsu.sender_inferred` | `boolean` | `none` | Added by Hapsu (Segment, PostHog) | True when an unlisted or absent SDK library was inferred as a mobile client from payload OS and device fields (never HTTP User-Agent); absent otherwise. Read with json_get_bool(context, 'hapsu', 'sender_inferred'). |

### `events.source_protocol` values

| Value | Meaning |
|---|---|
| `segment` | Sent with a Segment-compatible SDK or the Segment HTTP API (public write key). |
| `posthog` | Sent with a PostHog-compatible SDK or the PostHog capture API (public write key). |
| `mixpanel` | Sent with a Mixpanel-compatible SDK or the Mixpanel HTTP ingestion API (public write key). |
| `revenuecat` | Delivered by RevenueCat webhooks, authenticated by its own webhook token (never a public write key). Filter on source_protocol = 'revenuecat' for trusted revenue queries. |

## `identity_edges` table

Links between two IDs of the same actor, one row each time an event states one: usually an anonymous ID and the account it logged in to. Small, and can be rebuilt from events. To merge a person's IDs, take the first edge per from_id by received_at. All timestamps are UTC with microsecond precision.

| Column | Type | Nullable | Description |
|---|---|---|---|
| `__ingest_ts` *(system)* | `timestamp` | `NOT NULL` | Added by Basin Pipelines at write time. Partition key (day(__ingest_ts)) and TTL basis. The table is small, so queries need not bound it. (example: `2026-11-29T08:15:40.000000Z`) |
| `project_id` | `string` | `NOT NULL` | Project of the source event. IDs are unique only within a project: always match project_id together with from_id / to_id. (example: `my-app`) |
| `from_id` | `string` | `NOT NULL` | The ID being linked. [Details](/hapsu/reference/schema/#identity_edgesfrom_id) |
| `to_id` | `string` | `NOT NULL` | For identify and observed edges, the account ID that from_id belongs to. [Details](/hapsu/reference/schema/#identity_edgesto_id) |
| `received_at` | `timestamp` | `NOT NULL` | Server receive time of the source event. Decides which link came first, because the client cannot forge it. (example: `2026-11-29T08:15:02.418000Z`) |
| `occurred_at` | `timestamp` | `NOT NULL` | Corrected event time of the source event (events.occurred_at). (example: `2026-11-29T08:14:58.120000Z`) |
| `event_id` | `string` | `NOT NULL` | event_id of the source event in events: the client's ID as sent, or the ID Hapsu generated for it. Delivery is at-least-once: the same edge can appear more than once. (max 128 characters; personal data: free_form; example: `019ac2f4-6d1e-7c3a-9b0e-4f5a6b7c8d9e`) |
| `edge_type` | `string` | `NOT NULL` | `identify` / `observed` / `alias`. How the link was stated. The standard merge uses identify and observed only. (example: `identify`) [Values](/hapsu/reference/schema/#identity_edgesedge_type-values) |
| `source_protocol` | `string` | `NOT NULL` | `segment` / `posthog` / `mixpanel`. Protocol the source event arrived on. (example: `posthog`) [Values](/hapsu/reference/schema/#identity_edgessource_protocol-values) |
| `normalization_version` | `int32` | `NOT NULL` | Version of the mapping rules that produced the row, the same as on the source event. (example: `2`) |

### `identity_edges` column details

#### `identity_edges.from_id`

`string` · `NOT NULL` · max 200 characters · personal data: `identifier`

The ID being linked.

- For identify and observed edges, the anonymous ID; joins to events.distinct_id.
- For alias edges the direction is the protocol's own and must not be read as anonymous to account: Segment gives previousId here, PostHog the event's alias property (with posthog-python's alias(previous_id, distinct_id) that is the new ID), and Mixpanel the event's distinct_id (existing ID).

**Example:** `0c9f2b7e-51d4-4c1a-8a3e-7d2f9b6e4a10`

#### `identity_edges.to_id`

`string` · `NOT NULL` · max 200 characters · personal data: `identifier`

For identify and observed edges, the account ID that from_id belongs to.

For alias edges the other ID of the pair:

- on Segment the event's userId, else its anonymousId
- on PostHog its distinct_id (with posthog-python's alias() the previous ID)
- on Mixpanel its alias property (new name).

Never equal to from_id. A value starting with 'hapsu:erased:' is the placeholder of a user deleted on request, not a person.

**Example:** `user-42`

### `identity_edges.edge_type` values

| Value | Meaning |
|---|---|
| `identify` | An identify event that carried both IDs: Segment identify with userId and anonymousId, PostHog $identify with $anon_distinct_id, or Mixpanel $identify with anonymous_id and a non-$device: distinct_id. |
| `observed` | A Segment or Mixpanel server-SDK event other than identify or alias that carried both user_id and anonymous_id. Recovers links for backends that never call identify. |
| `alias` | An alias event (Segment alias, PostHog $create_alias, Mixpanel $create_alias) stating that two IDs are the same actor. Which of the two is from_id depends on the protocol (see from_id), so treat the pair as unordered. Recorded for reference and left out of the standard merge. |

### `identity_edges.source_protocol` values

| Value | Meaning |
|---|---|
| `segment` | Sent with a Segment-compatible SDK or the Segment HTTP API. |
| `posthog` | Sent with a PostHog-compatible SDK or the PostHog capture API. |
| `mixpanel` | Sent with a Mixpanel-compatible SDK or the Mixpanel HTTP ingestion API. |
