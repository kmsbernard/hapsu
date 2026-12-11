# Work Plan Draft: Mixpanel Protocol Adapter

> **Historical architecture design record (implemented):** For current Mixpanel setup, see [Connecting SDKs & Webhooks](../guides/sdks.md#mixpanel--react-native-mixpanel-react-native-410); for normative behavior, see [`docs/spec/6.2-adapter-layer.md`](../spec/6.2-adapter-layer.md) and [`docs/spec/6.3-event-schema.md`](../spec/6.3-event-schema.md).

- **Status:** Approved for v0 (human, 2026-12-08; brief amendment 9). The three decisions in §3 were answered as recommended: (1) an unknown token gets `200` with `{"status": 0, "error": "invalid token"}`, every non-5xx error body has that shape, `429` and `503` stay; (2) `/engage` and `/groups` are stored as rows; (3) `/import` is left out and answers `{"status": 0, "error": "..."}`. The tasks are [F7 #58](https://github.com/kmsbernard/hapsu/issues/58), [I11 #59](https://github.com/kmsbernard/hapsu/issues/59) / [#123](https://github.com/kmsbernard/hapsu/issues/123), [I13 #124](https://github.com/kmsbernard/hapsu/issues/124), and [I14 #125](https://github.com/kmsbernard/hapsu/issues/125). **The contract is now spec 6.2 ("Mixpanel Adapter") and spec 6.3 ("Mixpanel Mapping Table"), written in task B1 on 2026-12-09; where they differ from §4 below, the spec holds** (context keys, the event ID, group rows and the server-library list were settled there). The rest of this document is the 2026-12-05 draft as written.
- **Goal:** An app that sends to Mixpanel moves to Hapsu by changing its SDK host, the same way Segment and PostHog apps do today.
- **Scope:** Live ingestion from the Mixpanel **web, Python and React Native** SDKs. History import from a Mixpanel project is wanted later and is **out of scope** here (§7).
- **Stream schemas:** unchanged. The only schema edit is a new `source_protocol` value, which is enforced by the Worker's pre-validation and is not part of a stream schema (brief §6.3, "What the freeze does not cover"). Nothing here is gated on G2.

---

## 1. How This Was Researched

Read on 2026-12-05 from the official docs (`docs.mixpanel.com`, including the ingestion OpenAPI spec) and from the SDK source at the tags below. **No SDK was run.** Everything about retry behaviour is a reading of source code, not a measurement, and is confirmed or corrected by task I12.

| Target | Package and version read | Notes |
|---|---|---|
| Web | `mixpanel-browser` 2.87.0 | |
| Python | `mixpanel` 5.6.0 | |
| React Native | `mixpanel-react-native` 4.1.0 | Native mode pins `mixpanel-swift` 7.1.0 and `mixpanel-android` 8.12.0. Without the native module (Expo Go, RN web) it runs a separate pure-JS implementation |

React Native is therefore **three implementations** (iOS native, Android native, JS mode) with different request formats and retry rules. Together with web and Python there are **five senders** to record and test.

Where the Mixpanel docs contradict themselves (the `/track` content type, the 413 byte limit, the `/engage` `ip` default), the recorded SDK behaviour is the reference, not the docs.

---

## 2. What the SDKs Put on the Wire

### 2.1 Requests

All five send `POST` to `/track`, `/engage` and `/groups`. Python uses no trailing slash; the others use one. Events are batched up to 50 per request.

| Sender | Content-Type | Body | Gzip | `verbose` |
|---|---|---|---|---|
| Web | `application/x-www-form-urlencoded`; `text/plain` when sent by `sendBeacon` on page hide | `data=<URL-encoded base64 of JSON>` on any host that is not `*.mixpanel.com`; a JSON array when batched, one object when not | never | `verbose=1` in the query on batches |
| Python | `application/x-www-form-urlencoded` | `data=<URL-encoded plain JSON>&verbose=1&ip=0`; one object from `Consumer`, an array from `BufferedConsumer` | never | always, as a form field |
| RN JS mode | `application/x-www-form-urlencoded` | `data=<URL-encoded plain JSON array>` | never | never |
| RN iOS (Swift) | `application/json` | raw JSON array | optional on `/track/` only (off through RN) | never |
| RN Android | `application/x-www-form-urlencoded; charset=utf-8` | `data=<URL-encoded base64 of JSON array>` | optional; compresses the whole form body (off through RN) | only in debug builds |

Consequences:

- The parser decides by content, not by `Content-Type`: a JSON array or object, or a `data=` field whose value is JSON or base64 of JSON.
- The project token is **inside each event** (`properties.token`; `$token` on profile and group updates), not in a header.
- Web uses credentialed XHR. The shell's CORS setup (origin echoed, credentials allowed) already satisfies it.
- Extra top-level keys appear next to `event` and `properties`: `$mp_metadata` (all three RN implementations) and `id` (Swift, a local row ID).

### 2.2 Responses and Retries (from source; to be measured in I12)

| Status | Web | Python | RN JS mode | RN iOS | RN Android |
|---|---|---|---|---|---|
| 200 | batch removed | body must be a JSON object with `"status": 1` | body must parse as JSON | removed (exactly 200) | removed (any 2xx) |
| 400 | dropped | no retry | drops the first record, retries the rest | retried without limit | retried until the rows expire (5 days) |
| 401 | dropped | no retry | retried without limit | retried without limit | retried for 5 days |
| 413 | batch halved; a single event is dropped | no retry | retried | retried | retried |
| 429 | backoff retry | retried only with `Retry-After` | retried | retried, honours `Retry-After` | retried |
| 5xx | backoff retry | 4 retries | retried | retried, honours `Retry-After` | retried, honours `Retry-After` |

- Python never looks at the HTTP status below 500. It parses the body and reads `status` and `error`; a body without those keys raises `KeyError` or `TypeError` instead of `MixpanelException`.
- A plain `1` is valid JSON, so `200` with body `1` satisfies web, RN JS mode, iOS and Android. Python needs `{"status": 1}`.
- A `0` body with a 2xx status removes the batch in every mobile implementation.
- A CORS failure makes the web SDK drop the batch with no retry.

### 2.3 Events

- **Time:** `properties.time`, with no send time. Web and Python send float seconds; all three RN implementations send integer milliseconds. Mixpanel says the unit is "detected automatically" and does not document the rule.
- **Event ID:** web and Python send `$insert_id`. None of the RN implementations do; they carry `$mp_metadata.$mp_event_id` instead.
- **Duplicates are routine:** the web SDK resends the events it flushed with `sendBeacon` on the next page load, and RN JS mode can send a batch twice when the server answers slowly.
- **Identity:** before login `distinct_id` is `$device:<uuid>` and `$device_id` is `<uuid>`. After `identify()`, `distinct_id` and `$user_id` are the account ID and `$device_id` stays. `identify()` also sends a `$identify` event with `$anon_distinct_id` set to the previous `distinct_id`, prefix included. `alias()` sends `$create_alias` with `alias` and `distinct_id`. `reset()` sends nothing.
- **The project's ID-merge mode is not visible on the wire.** The SDKs send the same thing in Simplified, Original and Legacy projects, so one rule covers all three.
- **Server events** may arrive with an empty `distinct_id` and only `$device_id` / `$user_id`; Mixpanel's own docs show this for Python.
- **Profile and group updates** are separate calls: `/engage` (`$set`, `$set_once`, `$add`, `$append`, `$union`, `$remove`, `$unset`, `$delete`) and `/groups`. They carry no event ID. Client SDKs hold `/engage` updates until the user is identified.
- **Group membership** is an ordinary event property named after the group key, so it cannot be told apart from any other property.

### 2.4 Other Calls on the Same Host

| Call | When | Minimal healthy response |
|---|---|---|
| `GET /flags` or `/flags/` | Only when feature flags are enabled (off by default everywhere) | `200` `{"code": 200, "flags": {}}` |
| `GET /flags/definitions` | Python local flag evaluation, opt-in | `200` `{"flags": []}` |
| `POST /record/` | Web session replay, when sampled | `200` `{}`; the body does not need to be read |
| `GET /settings/` | Web, only with `remote_settings_mode` set | `200` `{"sdk_config": {"config": {}}}` |

There is no `/decide` call in any current SDK.

**Path collisions with the PostHog adapter** (`apps/ingest/src/adapters/posthog/aux.ts`): `/flags` is `POST` for PostHog and `GET` for Mixpanel, so the method separates them. `GET /flags/definitions` is the same method and path for both; either one response must satisfy both SDKs or the route must branch on the query (`mp_lib`). I14 settles this with tests.

---

## 3. Decisions Needed Before the Brief Is Amended

### Decision 1 — Error responses on Mixpanel routes

The current policy (brief §6.2 common rule 2, `apps/ingest/src/shell/responses.ts`) answers an unknown write key with `401` and uses `{"error": "..."}` bodies. On Mixpanel routes that has two problems:

- The mobile SDKs keep and resend a batch that gets a `401`. An app shipped with a revoked key would resend indefinitely.
- The Python SDK raises `KeyError` on a body without `status` and `error`.

**Recommendation:**

1. Unknown token on a Mixpanel route: `200` with `{"status": 0, "error": "invalid token"}`. Mobile senders drop the batch; Python raises `MixpanelException`. Mixpanel's own API also answers `200` to an invalid token.
2. Every non-5xx error body on a Mixpanel route has the shape `{"status": 0, "error": "<code>"}`.
3. `429` with `Retry-After` and `503` stay as they are; all five senders retry them.

This deviates from common rule 2, so it is decided after I12's measurements, by the lead or a human.

### Decision 2 — Profile and group updates (`/engage`, `/groups`)

**Recommendation:** store them as rows. `/engage` becomes an `identify` row (`$set` into `traits`, the other operations kept in `properties`), `/groups` a `group` row. This matches how Segment `identify` traits and PostHog `$set` are stored today. With no event ID, these rows take an `h1:` hash.

The alternative is to answer `200` and discard them, which is less work and loses every user property. Materialized latest-property views stay a non-goal either way (brief §5).

### Decision 3 — `/import`

Python's `import_data()` exists to send events older than 5 days. The live path resets anything older than 30 days to arrival time (`reset_past`), so accepting `/import` would pile a backfill onto today's date.

**Recommendation:** leave `/import` out of this work and handle it with the history import (§7). Until then the route answers `{"status": 0, "error": "..."}` so the Python SDK fails with a clear `MixpanelException`.

---

## 4. Proposed Mapping (Input to the Brief §6.3 Table)

These are proposals for the lead to turn into the row-by-row table. Each row gets a test.

| Topic | Proposed rule |
|---|---|
| Routes | `POST /track`, `/engage`, `/groups`, each with and without a trailing slash; credential kind `write_key` |
| Body | Decode by content (§2.1). `Content-Encoding: gzip` is handled by the shell before parsing. Legacy `GET ?data=`, `img=1` and JSONP transports are not supported |
| Write key | The first event's `properties.token` (`$token` on profile and group updates) resolves the project. An event whose token differs is quarantined. No shell change |
| `event_id` | `$insert_id` as sent; otherwise the existing `h1:` rule (a resend has identical content, so it collapses). Whether `$mp_metadata.$mp_event_id` should be used instead is decided from I12's recordings |
| Time | `original_at` from `properties.time`; no `sent_at`, so row 2 of the time decision table applies (`client`, or `reset_*`). Unit by value range: the years 2000–2200 are about 9.5e8–7.3e9 in seconds and 9.5e11–7.3e12 in milliseconds, which do not overlap. An ISO 8601 string is also accepted |
| `distinct_id` | As sent. When empty: `$user_id`, else `$device:<$device_id>`; when none of the three is usable the event is quarantined |
| `distinct_id_kind` | `anonymous` when the ID starts with `$device:`; `user` when it equals `$user_id`; otherwise `unknown` |
| `user_id`, `anonymous_id` | `$user_id`; `$device:<$device_id>`, the form anonymous events carry in `distinct_id` |
| `event_kind` | `$identify` → `identify`; `$create_alias` → `alias`; `$mp_web_page_view` → `page`; mobile `$mp_page_view` → `screen` with `view_name` from `current_page_title`; everything else → `track` |
| `identity_edges` | `$identify` with `$anon_distinct_id` (or the HTTP API's `$anon_id`): an `identify` edge from that value, **prefix kept**, to `distinct_id` (or `$identified_id`). Server senders' other events carrying both `$device_id` and `$user_id`: an `observed` edge, suppressed like the Segment one. `$create_alias`: an `alias` edge, not used by the standard merge |
| Sender class | From `mp_lib`: `web`, `react-native`, `swift`, `iphone`, `android` are clients (Geo applied); `python` and the other server libraries are servers (`platform = 'server'`, no Geo); absent is unknown. After RN `reset()` native events report `swift` / `android` until the next init, which is still a client |
| Context | An allowlist table like PostHog's `context-keys.ts`: `$os`, `$os_version`, `$model`, `$manufacturer`, `$brand`, `$app_version_string`, `$app_build_number`, `$screen_height`, `$screen_width`, `$carrier`, `$wifi`, `$radio`, `$browser`, `$browser_version`, `mp_lib`, `$lib_version`, UTM keys and click IDs move out of `properties` into `context` |
| Page columns | `page_host` and `page_path` from `$current_url`; `referrer_host` from `$referring_domain`, else `$referrer` |
| Dropped keys | `token` / `$token`, Swift's top-level `id`, and `$mp_metadata` (apart from any use as an event ID). `properties.ip` follows `PrivacySettings.collectIp` |
| `session_id` | `NULL`. RN JS mode generates a new `$mp_session_id` per record, so the value cannot be trusted across implementations |
| Limits | The existing caps apply unchanged. The SDKs send at most 50 events per request |

---

## 5. Tasks

IDs are provisional and follow the RevenueCat sequence (F6 → I9/I10 → M7 → D11).

| ID | Track | Task | Prereqs |
|---|---|---|---|
| B1 | Lead · Human | Brief amendment: add the Mixpanel adapter to §4 and §6.2, the Mixpanel mapping table to §6.3, and record Decisions 1–3 | — |
| F7 | Lead | Add `mixpanel` to `source_protocol` in `packages/schema/tables/events.json` and `identity_edges.json`, add the Mixpanel source to the affected column descriptions, `pnpm generate`; verify both generated stream schemas are byte-identical | B1 |
| I11 | Ingest | Shell: pass the request and parsed payload to `success()` so a route can answer `verbose` callers differently; a per-route error-body formatter; the unknown-token branch from Decision 1 | B1 |
| I12 | Ingest | Record real payloads and per-status retry behaviour (`200` / `400` / `401` / `413` / `429` / `503`) for all five senders and freeze them as fixtures. Web through a headless browser (XHR batch, unbatched, `sendBeacon`); Python through the live contract tests; RN iOS, Android and JS mode through `harness/recorders/rn` | — |
| I13 | Ingest | `apps/ingest/src/adapters/mixpanel/`: parser, normalizer, context-key table, edge rules, quarantine reasons; row-by-row tests of the §6.3 Mixpanel table; replay of the I12 fixtures in every-commit CI | F7, I11, I12 |
| I14 | Ingest | Auxiliary routes (`/flags`, `/flags/definitions`, `/record/`, `/settings/`) and tests that the PostHog routes on the same paths still answer what PostHog SDKs need | I11 |
| M9 | Query | `get_schema`: a `mixpanel` guide topic (SDK-generated event names, `$device:` IDs, no clock correction, duplicates from the web SDK); golden tests; `docs/guides/sql-guide.md` | F7 |
| D13 | Docs | `docs/guides/sdks.md`: setup for the three SDKs and the cautions in §6 | I13 |

- **I12 is carried out as task H3 of the verification harness** (2026-12-05; `docs/completed-work.md` track H, `docs/designs/protocol-verification-harness.md`). It follows H1a, H2a and H2b there, and records against a stub upstream because no Mixpanel adapter exists yet. If those tasks stall, I12 falls back to adding Mixpanel to the existing recorders as first written here. The device and emulator recordings are the longest step.
- **The evidence for Decision 1 comes from two places.** How each SDK reacts to a status is measured by I12. What Mixpanel itself answers and keeps (an unknown token, time units, duplicates) is measured against a real project by harness task H5, which does not wait for I12.
- Do not deploy any of this to the PoC 5 instance while its bill reconciliation is running.

---

## 6. Cautions for the SDK Guide (D13)

- **Python `alias()` never reaches Hapsu.** The SDK sends it to `api.mixpanel.com` regardless of the configured consumer.
- **Python `api_host` is a bare host and always https.** A scheme in the value produces a broken URL. Plain http for local testing needs the per-endpoint `events_url` / `people_url` / `groups_url` arguments, and the SDK's retry adapter is not mounted for http.
- **Web needs only `api_host`.** The session-replay bundle is still fetched from Mixpanel's CDN, and replay payloads sent to Hapsu are discarded.
- **React Native: pass `serverURL` at `init`, without a trailing slash.** A runtime `setServerURL` does not reach the feature-flag calls on iOS or Android, and a trailing slash produces `//track/` on iOS and in JS mode.
- **Android sends nothing when the server host resolves to a loopback address** (it treats the host as ad-blocked). Local testing needs `10.0.2.2` or a LAN address, not `adb reverse`. This also applies to the I12 recordings.
- **The web SDK resends events it flushed on page hide.** Duplicates are expected; count with `event_id` as the existing rules say.
- **Event times are the device's clock.** Mixpanel sends no send time, so skew cannot be corrected (`time_basis = 'client'`).

---

## 7. Out of Scope

- **History import from Mixpanel.** Wanted, not scheduled. The brief (§5) currently lists bulk backfill from anything other than PostHog as a non-goal, so it needs its own amendment and design. `/import` (Decision 3) belongs with it.
- **Feature flags, session replay and remote settings.** Answered with fixed empty responses so the SDKs stay healthy, as for PostHog.
- **User-to-user merging.** `$create_alias` and `$merge` are recorded only, consistent with the existing non-goal.
- **Group analytics.** Group keys stay ordinary properties.
- **`hierarchicalGroups` mode (`$company_id`).** Present in the newest Python, Swift and Android SDKs, undocumented, and not exposed by `mixpanel-react-native` 4.1.0.

---

## 8. Not Verified

- All retry and backoff behaviour in §2.2 is from reading source. I12 measures it.
- Whether Android's `setLoggingEnabled` turns on the `verbose=1` form field was not traced. The Android SDK does not read the response body, so the answer does not change the design.
- The length and stability of `$mp_metadata.$mp_event_id` across resends was not checked; I12's recordings decide whether it can serve as an event ID.
- Whether one `GET /flags/definitions` response can satisfy both the PostHog and the Mixpanel Python SDK was not tested (I14).
