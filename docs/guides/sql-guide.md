# Agent & Analyst SQL Guide (Basin SQL)

> [!TIP]
> **Using an AI agent?** You only need [Section 1 (Analyzing with an AI Agent)](#1-analyzing-with-an-ai-agent) — call `get_schema` at the start of every session so your agent loads exact table columns, `context` paths, and SQL rules automatically. The rest of this guide is a reference and cookbook for analysts and custom queries.

Hapsu exposes two physical Apache Iceberg tables directly to agents over **Basin SQL** — no virtual views, no `UNION ALL` seams, and no hidden SQL rewriting beyond enforcing safety guardrails.

**Guides (in order):** [1. Getting Started](./getting-started.md) · [2. Connecting SDKs & Webhooks](./sdks.md) · **3. Agent & Analyst SQL Guide** · [4. Production Operations](./operations.md) · [5. Costs & Spend Bounds](./costs-and-quotas.md) · [6. Privacy, Security & GDPR](./privacy-security-gdpr.md) · [7. Migrating from PostHog](./migrating-from-posthog.md) · [8. Migrating from Mixpanel](./migrating-from-mixpanel.md)

**On this page:** [1. AI Agent Workflow](#1-analyzing-with-an-ai-agent) · [2. MCP Tools](#2-mcp-tools-reference) · [3. Canonical Tables](#3-canonical-tables) · [4. Mandatory Rules](#4-mandatory-query-rules) · [5. SQL Cookbook](#5-production-analysis-recipes-cookbook) · [6. Cost Optimization](#6-basin-sql-cost-optimization) · [7. Server Guardrails](#7-server-guardrails--limits) · [8. DuckDB Queries](#8-querying-directly-with-external-engines-duckdb)

---

## 1. Analyzing with an AI Agent

### How an agent investigates a question

Six core MCP tools cover a 4-step exploration loop that keeps query costs low and avoids schema guessing. Four more tools (`render_chart`, `get_user_timeline`, `metric_timeseries`, `funnel`) draw those results in MCP Apps hosts, and `list_projects` lists the `project_id`s that have data. All eleven are read-only.

1. **`get_schema`** (free, static) — loads table columns, enum meanings, `context` paths, and Basin SQL rules.
2. **`get_status`** (5 min cache) — checks data freshness (`latest_ingest_ts`) and retained window.
3. **`list_events` + `list_property_keys`** (10–15 min cache) — discovers exact `event_name` spellings, property key paths, observed types, and the exact typed JSON getter (`json_get_str` / `int` / `float` / `bool`) to copy.
4. **`resolve_identity` or `run_sql`** — fetches a single user's linked IDs (with a ready-to-run `timeline_sql`) or executes a guarded analytical `SELECT`.

### Example prompts that work well

- *"How fresh is our Hapsu data, and what were the top 15 events in `app-prod` over the last 7 days?"*
- *"Build a 30-day ordered funnel for `app-prod`: `product_viewed` (`category = 'electronics'`) → `product_added` → `order_completed`, merging anonymous and logged-in users."*
- *"Pull the last 7 days of events for `user-42` in `app-prod`, including their pre-login anonymous activity."*
- *"What were our top web landing pages and external traffic sources (referrer + `utm_source`) over the last 7 days?"*
- *"Compare gross revenue by `plan` over the last 30 days, deduplicated by `event_id`."*

### Recommended `CLAUDE.md` / agent context snippet

`get_schema` teaches your agent how Hapsu works, **not** your product's business definitions (especially which events count as "active usage" vs SDK bookkeeping events). Add a short block like this to your project's `CLAUDE.md` or agent instructions:

```markdown
## Product Analytics (Hapsu MCP)
- Default `project_id`: `app-prod` (staging data is under `app-staging`).
- Always call `get_schema` first in a new session, then `list_events` / `list_property_keys` before writing SQL.
- **Active user definition:** Merged people (`identity_edges`) who emitted at least one of `Order Completed`, `Product Viewed`, `Feature Used`, `$screen`, or `$pageview` (`event_kind IN ('track', 'screen', 'page')`). Exclude `$identify`, `$groupidentify`, `$create_alias`, and SDK lifecycle/flag events (`$feature_flag_called`, `Application Opened`).
- **Key conversion events:** `Signed Up` → `Onboarding Completed` → `Order Completed` (`properties.amount` is float USD, `properties.plan` is string).
- Prefer `format: "tsv"` on `run_sql` when returning more than ~30 rows to save context tokens.
```

---

## 2. MCP Tools Reference

`hapsu-mcp` (and `hapsu tool call --name <instance>` in a terminal, with the account ID and an R2 SQL read token in the environment; see [Getting Started](./getting-started.md)) provides eleven read-only tools. The first six are core discovery and query tools, `list_projects` lists the projects, and the last four render interactive views in MCP Apps hosts (and still return structured data in text-only clients).

| Tool | Key parameters | Cache TTL (Workers Caching) | Role |
|---|---|---|---|
| `get_schema` | *(none)* | Static (free, offline) | Full schema for `events` and `identity_edges`, enum definitions, documented `context` paths, and verified SQL templates dynamically qualified for your namespace. **Start here.** |
| `get_status` | `project_id?` | 5 min | Data freshness (`latest_ingest_ts`, `latest_received_at`, lag in seconds), 365-day TTL retention window, and approximate row counts (`COUNT(*)`, includes duplicates). With zero rows in both tables, `notes` adds a next step: wait about 120 s, then check the write key and the ingest URL. |
| `list_events` | `days?` (1–365, def `30`), `event_kind?`, `limit?` (1–1000, def `200`), `project_id?` | 10 min | Approximate deduplicated counts (`approx_distinct(event_id)`) and first/last `occurred_at` grouped by `event_kind` and `event_name`. |
| `list_property_keys` | `event_name` (req), `column?` (`properties`\|`traits`\|`context`, def `properties`), `event_kind?`, `sample_size?` (1–1000, def `200`), `days?` (1–30, def `7`), `project_id?` | 15 min | Samples recent rows in the Worker and reports key paths, observed types, **recommended typed JSON getter**, fill rate, and PII-redacted example values. |
| `resolve_identity` | `id` (req), `project_id?` | 5 min | Returns all `distinct_id` values linked to a given `user_id` or `anonymous_id` via `identity_edges`, plus a ready-to-run 7-day `data.timeline_sql` query over person rows only (`distinct_id_kind IN ('user', 'anonymous', 'unknown')` and no shared ID). A shared ID links to no one and gets no `timeline_sql`. |
| `run_sql` | `sql` (req, ≤ 20,000 chars), `format?` (`rows`\|`tsv`, def `rows`) | None | Runs one read-only `SELECT` through the static guard, `EXPLAIN` scan-byte ceiling, 30 s timeout, and row limit, returning rows plus `query.sql`, `query.elapsed_ms`, `query.estimated_bytes`, `query.bytes_scanned`, and `query.files_scanned`. Text-only. |
| `list_projects` | *(none)* | 5 min | The `project_id`s with `events` rows in the retained range, each with `approx_rows` (`COUNT(*)`, includes duplicates) and the oldest and latest `__ingest_ts`, plus `data.default_project_id`. Use it when you do not know the `project_id`, or when a filtered result is empty. A project with a write key but no events yet is not listed. |
| `render_chart` | `title`, `chart_type` (`line`\|`bar`\|`stacked_bar`\|`area`\|`heatmap`\|`table`\|`kpi`), `sql?` or inline `columns`+`rows` (≤ 200 rows / 64 KB), `x?`, `y?`, `series?` | None | Interactive chart. Preferred mode runs read-only `sql` through the same guard and `EXPLAIN` ceiling as `run_sql`. Inline rows are labeled assistant-provided. Text-only hosts still get the result. |
| `get_user_timeline` | `id` (req), `days?` (1–30, def `7`), `limit?` (1–500, def `200`), `before?`, `event_names?`, `include_properties?`, `project_id?` | 5 min | One person's events, newest first: resolves linked `distinct_id`s, then queries `events` over person rows only (`distinct_id_kind IN ('user', 'anonymous', 'unknown')` and no shared ID), deduplicated by `(project_id, event_id)`. Refuses a shared ID such as `$posthog_cookieless` (`invalid_input`, issue code `shared_id`). Interactive timeline in MCP Apps hosts. |
| `metric_timeseries` | `metric` (`active_users`\|`events`\|`revenue`), `interval?` (`hour`\|`day`\|`week`, def `day`), `days?` (1–180, def `30`; hour max 14), `breakdown_by?`, `merge_identity?`, `project_id?` | 10 min | UTC time series with empty buckets filled as zero. `active_users` counts person rows only (`distinct_id_kind IN ('user', 'anonymous', 'unknown')` and no shared ID), reports the shared-ID events it left out in `data.shared_events_excluded`, and defaults to `event_kind IN ('track', 'screen', 'page')`. `revenue` is RevenueCat (`source_protocol = 'revenuecat'`), production by default. Interactive chart in MCP Apps hosts. |
| `funnel` | `steps` (2 or 3, each `event_name` + optional `event_kind`), `days?` (1–180, def `30`), `conversion_window_hours?` (1–720), `merge_identity?` (def `true`), `project_id?` | 10 min | Ordered conversion funnel on the verified 2-scan template (person rows only (`distinct_id_kind IN ('user', 'anonymous', 'unknown')` and no shared ID) on both scans; the left-out shared step-1 events are in `data.shared_events_excluded`). Interactive funnel view in MCP Apps hosts. |

When a `project_id` (or `DEFAULT_PROJECT_ID`) is in effect and nothing matches, the result carries a warning instead of silent zeros: `get_status` adds `unknown_project` when neither table has a row for it in the whole retained range, and `list_events`, `list_property_keys`, `metric_timeseries`, `funnel` and `get_user_timeline` add `no_rows_for_project` when their window is empty. Both point to `list_projects`.

> [!NOTE]
> **Freshness:** Data becomes queryable roughly **2 minutes** after ingestion (60 s Pipelines roll + commit propagation). All timestamps are **UTC**.

---

## 3. Canonical Tables

Both tables live in the `hapsu` Iceberg namespace by default (`HAPSU_NAMESPACE`) and are partitioned by `day(__ingest_ts)` with 365-day TTL retention.

### `hapsu.events` (30 user columns + 1 system column `__ingest_ts`)

<details>
<summary>Expand full <code>hapsu.events</code> column catalog (31 columns) &amp; promoted-column fill rates</summary>

| Column | Iceberg type | Nullable | Description |
|---|---|---|---|
| `__ingest_ts` *(system)* | `timestamp` | `NOT NULL` | Added automatically by Basin Pipelines at write time. Partition key (`day(__ingest_ts)`) and TTL basis. **Required lower bound in every `events` query.** |
| `project_id` | `string` | `NOT NULL` | Project resolved from the write key (organizational label, not a security boundary). |
| `event_id` | `string` | `NOT NULL` | Only deduplication key (per `project_id`). Client-issued (`messageId`/`uuid`, hashed if > 128 chars) or generated (`h1:` deterministic hash, `r1:` random UUID). |
| `received_at` | `timestamp` | `NOT NULL` | UTC time the ingest Worker received the request. Basis for the clock-correction invariant. |
| `occurred_at` | `timestamp` | `NOT NULL` | Corrected UTC event time for analysis. Always satisfies `received_at - 30 days <= occurred_at <= received_at + 5 minutes`. |
| `original_at` | `timestamp` | `NULL` | Raw client event timestamp as sent. |
| `sent_at` | `timestamp` | `NULL` | Client send time (event level first, else batch level). |
| `time_basis` | `string` | `NOT NULL` | `corrected` \| `client` \| `received` \| `reset_future` \| `reset_past` \| `invalid`. |
| `event_kind` | `string` | `NOT NULL` | `track` \| `screen` \| `page` \| `identify` \| `group` \| `alias`. |
| `event_name` | `string` | `NOT NULL` | Original event name for `track`; fixed constants otherwise (`$screen`, `$pageview`, `$identify`, `$groupidentify`, `$create_alias`). |
| `view_name` | `string` | `NULL` | Explicit screen/page name on `screen`/`page` events (`NULL` on PostHog `$pageview`). *(Promoted column)* |
| `page_host` | `string` | `NULL` | Host of the web page the event happened on: lowercase, no port. Set on every event that carries a page. *(Promoted column)* |
| `page_path` | `string` | `NULL` | Path of that page, without query string or fragment. Group by `page_host` and `page_path` together. *(Promoted column)* |
| `referrer_host` | `string` | `NULL` | Host of the referrer as the SDK reports it (`NULL` when there is none). Segment reports the previous document; PostHog repeats the referrer the visit arrived with on every event. *(Promoted column)* |
| `distinct_id` | `string` | `NOT NULL` | **Primary actor key.** The only column to use for user filters, grouping, and joins. |
| `distinct_id_kind` | `string` | `NOT NULL` | `user` \| `anonymous` \| `unknown` \| `group` \| `shared` (`group` marks synthetic group actors from Mixpanel `/groups` and PostHog `$groupidentify` with `$<group_type>_<group_key>`; `shared` marks an ID many visitors share, `$posthog_cookieless` or `$mp_exempt`). |
| `user_id` | `string` | `NULL` | Account ID only when explicitly stated in the payload. **Do not filter on this alone** (PostHog rows are often `NULL`). |
| `anonymous_id` | `string` | `NULL` | Anonymous ID only when explicitly stated. **Do not filter on this alone.** |
| `session_id` | `string` | `NULL` | Session ID the client states (PostHog `$session_id`, Segment `context.sessionId`; Segment SDKs send none by default; always `NULL` on Mixpanel). *(Promoted column)* |
| `platform` | `string` | `NOT NULL` | `ios` \| `android` \| `web` \| `server` \| `unknown`. *(Promoted column)* |
| `os_name` | `string` | `NULL` | Lowercase device OS name (`NULL` for server events and Segment web by default). *(Promoted column)* |
| `os_version` | `string` | `NULL` | Device OS version (`NULL` for server events). *(Promoted column)* |
| `app_version` | `string` | `NULL` | Device app version (`NULL` for server events). *(Promoted column)* |
| `country_code` | `string` | `NULL` | Uppercase ISO 3166-1 alpha-2 from client `request.cf.country` only (`NULL` for server events and `T1`/`XX`). *(Promoted column)* |
| `properties` | `json` | `NOT NULL` | Business event properties JSON object (`{}` when absent). |
| `traits` | `json` | `NULL` | Attribute updates: the group's on `group` events (Segment group traits, PostHog `$group_set`, Mixpanel `/groups` `$set`), the user's elsewhere (Segment identify traits, PostHog `$set`, Mixpanel `/engage` `$set`). |
| `context` | `json` | `NOT NULL` | Device/OS/app/locale/library/page/campaign metadata on Segment's paths (`{}` when absent). Values Hapsu defines or adds live under `hapsu.*`. `get_schema` lists every documented path. |
| `source_protocol` | `string` | `NOT NULL` | `segment` \| `posthog` \| `mixpanel` \| `revenuecat`. |
| `sdk_name` | `string` | `NULL` | Sending SDK library name (`NULL` for direct HTTP calls). |
| `sdk_version` | `string` | `NULL` | Sending SDK version. |
| `normalization_version` | `int32` | `NOT NULL` | Adapter normalization rule version. |

#### Promoted Columns & Observed Fill Rates

`events` includes **10 promoted top-level columns** — 7 core (`session_id`, `view_name`, `platform`, `os_name`, `os_version`, `app_version`, `country_code`) and 3 web (`page_host`, `page_path`, `referrer_host`) — so Parquet reads can filter and group without scanning JSON payloads (`platform` is `string NOT NULL`; the other nine are `string NULL`). Observed eligible-row fill rates across tested SDK profiles:

- **`platform`**: `100%` across all client, web, and server SDKs (`ios`, `android`, `web`, `server`, `unknown`).
- **`country_code`**: `100%` on client & web traffic (`144/144` live Cloudflare `request.cf` Geo); `0%` (`NULL`) on Python server SDK rows (`0/9` live).
- **`os_name`, `os_version`, `app_version`**: `100%` on React Native mobile rows (Android & iOS); `0%` (`NULL`) on Python server rows. On web, `posthog-js` populates `os_name` (`100%`) and `os_version` (`66.7%` local / `100%` live), while `@segment/analytics-next` leaves them `NULL`.
- **`view_name`**: `100%` on mobile `screen` events and PostHog Python `$screen`; `20%` on Segment web (only named `page` calls); `0%` on PostHog web `$pageview` (group web pages by `page_host`, `page_path`).
- **`session_id`**: `100%` on PostHog RN & Web (`7.4%` on PostHog Python when explicitly passed); `0%` on Segment SDKs by default unless `context.sessionId` is set.
- **`page_host`, `page_path`, `referrer_host`**: `100%` `page_host` and `page_path` on web events (Segment & PostHog); `referrer_host` `66.7%–70%` locally (`63.6%–70%` live; `NULL` on direct visits).

</details>

### `hapsu.identity_edges` (9 user columns + 1 system column `__ingest_ts`)

<details>
<summary>Expand full <code>hapsu.identity_edges</code> column catalog (10 columns)</summary>

| Column | Iceberg type | Nullable | Description |
|---|---|---|---|
| `__ingest_ts` *(system)* | `timestamp` | `NOT NULL` | Added by Basin Pipelines at write time. Partition key and TTL basis. |
| `project_id` | `string` | `NOT NULL` | Project label. |
| `from_id` | `string` | `NOT NULL` | Anonymous ID. |
| `to_id` | `string` | `NOT NULL` | Account ID (`from_id <> to_id`), or a GDPR shared-device tombstone `hapsu:erased:<16 hex>`. |
| `received_at` | `timestamp` | `NOT NULL` | Server receive time — decides which link came first (tamper-proof). |
| `occurred_at` | `timestamp` | `NOT NULL` | Corrected event time of the source event. |
| `event_id` | `string` | `NOT NULL` | `event_id` of the source event. |
| `edge_type` | `string` | `NOT NULL` | `identify` \| `observed` \| `alias`. Standard merging uses `identify` and `observed` only. |
| `source_protocol` | `string` | `NOT NULL` | `segment` \| `posthog` \| `mixpanel`. |
| `normalization_version` | `int32` | `NOT NULL` | Normalization version matching the parent event. |

</details>

---

## 4. Mandatory Query Rules

### Rule 1: Always bound `__ingest_ts` on `events` (partition pruning)

Every `SELECT` reading `hapsu.events` — including CTEs and subqueries — **must** include a lower bound on `__ingest_ts` in its own `WHERE` clause. `run_sql` rejects queries without one before calling Basin SQL.

- **Why:** `__ingest_ts` is the only column that triggers Iceberg manifest and partition pruning (`day(__ingest_ts)`). Filtering on `received_at` or `occurred_at` alone scans every manifest.
- **Exact safe window:** Because `received_at - 30 days <= occurred_at <= received_at + 5 minutes`, an analysis range `occurred_at ∈ [a, b)` maps safely to:
  - `__ingest_ts >= a - INTERVAL '5 minutes'`
  - `__ingest_ts <  b + INTERVAL '30 days' + INTERVAL '10 minutes'` (omit the upper bound when querying "last N days" up to `now()`).
- Keep the `occurred_at` predicate alongside `__ingest_ts`: `__ingest_ts` prunes files, while `occurred_at` defines the analytical window.

```sql
-- Example: occurred_at in [2026-11-01, 2026-11-08)
SELECT project_id, COUNT(DISTINCT event_id) AS events
FROM hapsu.events
WHERE __ingest_ts >= TIMESTAMP '2026-10-31 23:55:00'
  AND __ingest_ts < TIMESTAMP '2026-12-08 00:10:00'
  AND occurred_at >= TIMESTAMP '2026-11-01 00:00:00'
  AND occurred_at < TIMESTAMP '2026-11-08 00:00:00'
GROUP BY project_id
```

### Rule 2: Always key users by `(project_id, distinct_id)` and exclude synthetic group actors

Within a project, `distinct_id` is the only universal user identifier. Filtering or joining on `user_id` or `anonymous_id` alone silently drops PostHog events (which frequently leave both columns `NULL`); `run_sql` attaches a static warning whenever you do. Always include `project_id` in `WHERE`, `GROUP BY`, and `JOIN` keys when multiple projects share a deployment.

Synthetic group actors (Mixpanel `/groups` rows and PostHog `$groupidentify` rows whose `distinct_id` is `$<group_type>_<group_key>`) are marked **`distinct_id_kind = 'group'`** at write time. IDs that many visitors share are marked **`distinct_id_kind = 'shared'`**: PostHog `cookieless_mode`'s `$posthog_cookieless`, and `$mp_exempt`, which Hapsu fills in for Mixpanel `consent_mode: 'exempt'` events sent before consent without any ID. Always keep **person kinds only** when filtering, counting, or building timelines for users:

```sql
  AND distinct_id_kind IN ('user', 'anonymous', 'unknown')
  AND distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
```

The first line keeps synthetic group actors and shared IDs out of user counts. The second is the rule for rows stored before the `shared` kind existed (0.1.0-rc.2 and earlier), which keep `$posthog_cookieless` under `'anonymous'`. Those rows may also have `identity_edges` from `$posthog_cookieless`, so every identity-merge reading skips edges with a shared ID on either side (`from_id NOT IN (...) AND to_id NOT IN (...)`, as in the `first_edge` examples below). `shared` rows count as events, but unique users, funnels, retention and sessions are not available for them: answer such a question as "not available for these events" and say how many events there are. `run_sql` warns when a query counts `distinct_id` over `events` without the first line (`distinct_id_count_without_person_kinds`), or with it but without the second (`distinct_id_count_without_shared_id_exclusion`). Both are simple text checks: they look for the filters anywhere in the same `SELECT`'s `WHERE` or join conditions, not on the side being counted, so a filter in a `LEFT JOIN` `ON` or on another alias of a self-join can silence them, and a count over a CTE's output is not checked. (Segment `group` rows and PostHog JS/RN `$groupidentify` rows carry a real person's `distinct_id` and keep their person `distinct_id_kind`.)

- **Backend PostHog rows have `distinct_id_kind = 'unknown'`:** Ordinary backend PostHog events without `$is_identified` (such as `posthog-python` `capture()` and `set()`) are stored with `distinct_id_kind = 'unknown'` and `user_id = NULL` / `anonymous_id = NULL` (while `$identify` explicitly gets `'user'` and synthetic `$groupidentify` gets `'group'`). Never filter `distinct_id_kind = 'user'` when you want all account or backend events — merge via `first_edge` on `distinct_id` and keep person kinds only.
- **`posthog-python` `set()` stores a `track` row named `$set`:** PostHog's Python `set()` call emits an event named `$set`, which Hapsu stores as `event_kind = 'track'`, `event_name = '$set'` with the updated attributes in `traits` (and `platform = 'server'`, `distinct_id_kind = 'unknown'`). Do not filter `event_kind = 'identify'` when reading user `traits` (use `event_kind <> 'group'` instead), and exclude `platform = 'server'` (or list qualifying client events) when measuring client-only activity.

### Rule 3: Handle `at-least-once` delivery correctly

Retries can produce duplicate rows for the same event, and duplicates may differ in `received_at`, `occurred_at`, and `__ingest_ts`. Always deduplicate on `(project_id, event_id)` — **never** `(event_id, occurred_at)`.

| Metric type | Rule |
|---|---|
| **Unique users** (DAU/MAU, funnels, retention) | No deduplication needed: duplicates do not change `COUNT(DISTINCT ...)` (exact) or `approx_distinct(...)` (an estimate: see "Engine scan budget" in [Basin SQL Cost Optimization](#6-basin-sql-cost-optimization)). |
| **Event counts** | Use `COUNT(DISTINCT event_id)` (exact) or `approx_distinct(event_id)` (an estimate). Never `COUNT(*)`. |
| **Sums / revenue** | First reduce to **one row per `(project_id, event_id)`** using `QUALIFY ROW_NUMBER() ... = 1` or a `GROUP BY project_id, event_id` subquery, then `SUM(...)`. |

```sql
-- Exact deduplicated revenue sum using QUALIFY
WITH purchases AS (
  SELECT project_id, event_id, properties
  FROM hapsu.events
  WHERE __ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
    AND occurred_at >= now() - INTERVAL '30 days'
    AND event_kind = 'track'
    AND event_name = 'Purchase'
  QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id ORDER BY received_at) = 1
)
SELECT project_id,
       COUNT(*) AS purchases,
       SUM(json_get_float(properties, 'amount')) AS gross
FROM purchases
GROUP BY project_id
```

### Rule 4: Standard identity-merging CTE (`first_edge`)

To attribute pre-login anonymous events to a user's account ID:

- Keep only `edge_type IN ('identify', 'observed')` (`alias` is stored for audit only, not merged in v0).
- Drop any `from_id` that also appears as the `to_id` of an `identify` or `observed` edge (`NOT EXISTS`) to block user-to-user cycles (`A → B`, `B → A`). An `alias` edge neither merges nor blocks.
- Pick the **first** link per `(project_id, from_id)` by `received_at`, ranking GDPR tombstones (`hapsu:erased:%`) first on ties, then `to_id`.
- **Critical tombstone rule:** Filter `to_id NOT LIKE 'hapsu:erased:%'` **only after** `rn = 1`. Filtering tombstones before ranking would transfer a shared device's anonymous events to another user after a GDPR deletion.
- **Basin SQL note:** `MIN_BY` is **not supported** (`HTTP 400`). Always use `ROW_NUMBER()` as shown below.

```sql
WITH first_edge AS (
  SELECT project_id, from_id, to_id
  FROM (
    SELECT e1.project_id,
           e1.from_id,
           e1.to_id,
           ROW_NUMBER() OVER (
             PARTITION BY e1.project_id, e1.from_id
             ORDER BY e1.received_at,
                      CASE WHEN e1.to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END,
                      e1.to_id
           ) AS rn
    FROM hapsu.identity_edges e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND e1.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND e1.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND NOT EXISTS (
        SELECT 1
        FROM hapsu.identity_edges e2
        WHERE e2.project_id = e1.project_id
          AND e2.to_id = e1.from_id
          AND e2.edge_type IN ('identify', 'observed')
          AND e2.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
          AND e2.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      )
  ) ranked
  WHERE rn = 1
    AND to_id NOT LIKE 'hapsu:erased:%'
)
SELECT e.project_id,
       COALESCE(fe.to_id, e.distinct_id) AS person_id,
       COUNT(DISTINCT e.event_id) AS events
FROM hapsu.events e
LEFT JOIN first_edge fe
  ON fe.project_id = e.project_id
 AND fe.from_id = e.distinct_id
WHERE e.__ingest_ts >= now() - INTERVAL '7 days' - INTERVAL '5 minutes'
  AND e.occurred_at >= now() - INTERVAL '7 days'
  AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
  AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
GROUP BY 1, 2
ORDER BY events DESC
```

### Rule 5: Two-step user timeline (default 7 days)

For debugging a single user's timeline, avoid scanning `identity_edges` in a join:

1. Call `resolve_identity` with `project_id` and any known `user_id` or `anonymous_id` to retrieve all linked `distinct_id` values (plus a ready-to-run `data.timeline_sql`).
2. Query `hapsu.events` with `distinct_id IN (...)` and a bounded `__ingest_ts` window (default last 7 days):

```sql
SELECT occurred_at, event_kind, event_name, view_name, distinct_id, properties
FROM hapsu.events
WHERE __ingest_ts >= now() - INTERVAL '7 days' - INTERVAL '5 minutes'
  AND occurred_at >= now() - INTERVAL '7 days'
  AND project_id = 'app-prod'
  AND distinct_id IN ('anon-123', 'user-42')
  AND distinct_id_kind IN ('user', 'anonymous', 'unknown')
  AND distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
ORDER BY occurred_at
LIMIT 200
```

### Rule 6: Use typed JSON getters and unified `context` paths

`properties`, `traits`, and `context` are JSON objects stored as Iceberg strings. Basin SQL requires the getter that matches the JSON value type:

| Value type | Basin SQL function | Pitfall |
|---|---|---|
| String | `json_get_str(col, 'key', ...)` | Returns **`NULL`** for numeric or boolean values (never throws). |
| Integer | `json_get_int(col, 'key', ...)` | Use for whole numbers. |
| Float / mixed int+float | `json_get_float(col, 'key', ...)` | Use for decimals or keys with both ints and floats. |
| Boolean | `json_get_bool(col, 'key', ...)` | Use for `true`/`false`. |

Call `list_property_keys` first to inspect exact types and copy-paste getter expressions. Nested keys are passed as extra arguments:

```sql
SELECT json_get_str(context, 'os', 'name') AS os,
       json_get_str(context, 'device', 'model') AS device_model,
       json_get_str(properties, 'plan') AS plan,
       json_get_int(properties, 'quantity') AS quantity,
       json_get_float(properties, 'price') AS price,
       json_get_bool(properties, 'is_trial') AS is_trial
FROM hapsu.events
WHERE __ingest_ts >= now() - INTERVAL '7 days' - INTERVAL '5 minutes'
  AND occurred_at >= now() - INTERVAL '7 days'
  AND event_name = 'Purchase'
LIMIT 20
```

- **Unified `context` dialect:** Segment, PostHog, and Mixpanel device/OS/app/screen/library/page/campaign metadata live in `context` using Segment paths (`os.name`, `os.version`, `app.version`, `app.build`, `device.manufacturer`, `device.model`, `locale`, `timezone`, `library.name`, `library.version`, `screen.width`, `screen.height`, `page.*`, `campaign.*`, and Hapsu's own values under `hapsu.*` such as `hapsu.geo.*`, `hapsu.current_view_name`, `hapsu.device_class`, `hapsu.groups`, `hapsu.group_type`). Do **not** search `properties` for PostHog or Mixpanel `$os`, `$app_version` / `$app_version_string`, `$device_model` / `$model`, `$current_url`, etc. — they were moved to `context`. (Mixpanel keys without a documented context path, such as `$browser`, `$carrier`, and `$initial_referrer`, remain in `properties`.)
- **Cheaper promoted columns:** Prefer `platform`, `os_name`, `os_version`, `app_version`, `country_code`, `view_name`, `page_host`, `page_path`, `referrer_host`, and `session_id` over parsing `context` or `properties` when available — Parquet columnar reads skip the JSON column entirely.

---

## 5. Production Analysis Recipes (Cookbook)

**Jump to a recipe:** [RevenueCat Revenue](#revenuecat-subscription--revenue-queries) · [Mixpanel Events & Groups](#mixpanel-events-profiles--groups) · [DAU / MAU](#active-users-dau--mau) · [Client-Only Activity](#client-only-activity-platform--server) · [Web Traffic](#web-pages--traffic-sources) · [First-Touch Attribution](#first-touch-attribution) · [Sessions](#sessions-coverage--30-minute-inferred-fallback) · [Ordered 3-Step Funnel](#ordered-3-step-funnel-two-scan-verified-at-600m-rows) · [Cohort Retention](#cohort-retention-day-1--day-7-two-scan) · [Account-Level Analysis](#account-level-analysis-segment-group-vs-posthog-contexthapsugroups) · [Backend Country](#backend-event-country-from-a-persons-client-events) · [Latest User Traits](#latest-user-traits-per-user)

All queries below follow Hapsu's mandatory rules (`__ingest_ts` pruning, `distinct_id` keying, `at-least-once` deduplication, tombstone-safe `first_edge`, and minimal `events` scans).

### RevenueCat subscription & revenue queries

RevenueCat webhook deliveries are stored in `hapsu.events` with `source_protocol = 'revenuecat'`, `event_kind = 'track'`, `platform = 'server'`, and `country_code` set from the store account's country.

- **Always filter `source_protocol = 'revenuecat'` for trusted revenue:** A public SDK write key can still send an event *named* `rc_initial_purchase_event` through an SDK endpoint. Only requests authenticated with the dedicated `INGEST_WEBHOOK_REVENUECAT` token can produce `source_protocol = 'revenuecat'` rows.
- **Event names** follow the defaults of RevenueCat's PostHog integration (`properties.type` always holds the raw RevenueCat type):
  - `rc_initial_purchase_event` (`INITIAL_PURCHASE`), `rc_trial_started_event` (`INITIAL_PURCHASE` with `period_type = 'TRIAL'`)
  - `rc_renewal_event` (`RENEWAL`), `rc_trial_converted_event` (`RENEWAL` with `is_trial_conversion = true`)
  - `rc_cancellation_event` (`CANCELLATION`; refunds carry `cancel_reason = 'CUSTOMER_SUPPORT'` and a **negative** `price`), `rc_trial_cancelled_event` (`CANCELLATION` with `period_type = 'TRIAL'`)
  - `rc_non_subscription_purchase_event` (`NON_RENEWING_PURCHASE`)
  - Any other type maps to `rc_<type in lowercase>_event` (`rc_expiration_event`, `rc_billing_issue_event`, `rc_product_change_event`, `rc_transfer_event`, …). Dashboard `TEST` events are discarded on receipt and never stored.
- **Deduplicate to one row per `(project_id, event_id)` before summing `price`:** `json_get_float(properties, 'price')` is USD before store commission and tax (`0` for trials, negative for refunds, `NULL` when unknown). `price_in_purchased_currency` and `currency` hold the charged amount; `commission_percentage` and `tax_percentage` hold RevenueCat's estimates.
- **Separate sandbox from production:** `json_get_str(properties, 'environment')` holds `'PRODUCTION'` or `'SANDBOX'`. Filter `= 'PRODUCTION'` for real revenue.
- **Identity & attributes:** `distinct_id` is `subscriber_attributes.$posthogUserId` when set, usable and not a shared ID (`distinct_id_kind = 'unknown'`), else `app_user_id` (or `transferred_to[0]` / `redeemed_by[0]`; `distinct_id_kind` is `'shared'` for a shared ID, `'anonymous'` when starting with `$RCAnonymousID:`, else `'user'`). Regardless of which value became `distinct_id`, the RevenueCat ID is always stored in `anonymous_id` (for `$RCAnonymousID:`) or `user_id` (otherwise), except a shared ID; no `identity_edges` are emitted in v0. `traits` holds flattened `subscriber_attributes` (`{name: value}`) without `$ip` or push tokens (`$apnsTokens`, `$fcmTokens`).

```sql
-- Trusted RevenueCat gross, refunds, and net USD revenue (last 30 days, production only)
WITH rc_events AS (
  SELECT project_id, event_id, event_name, occurred_at, properties
  FROM hapsu.events
  WHERE __ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
    AND occurred_at >= now() - INTERVAL '30 days'
    AND source_protocol = 'revenuecat'
    AND json_get_str(properties, 'environment') = 'PRODUCTION'
  QUALIFY ROW_NUMBER() OVER (PARTITION BY project_id, event_id ORDER BY received_at) = 1
)
SELECT project_id,
       COUNT(*) AS events,
       SUM(CASE WHEN json_get_float(properties, 'price') > 0 THEN json_get_float(properties, 'price') ELSE 0 END) AS gross_usd,
       SUM(CASE WHEN json_get_float(properties, 'price') < 0 THEN json_get_float(properties, 'price') ELSE 0 END) AS refunds_usd,
       SUM(COALESCE(json_get_float(properties, 'price'), 0)) AS net_usd
FROM rc_events
GROUP BY project_id
```

```sql
-- Breakdown by RevenueCat event_name and store (last 30 days, production only)
SELECT project_id,
       event_name,
       store,
       COUNT(*) AS events,
       SUM(COALESCE(price_usd, 0)) AS net_usd
FROM (
  SELECT project_id,
         event_id,
         MAX(event_name) AS event_name,
         MAX(json_get_str(properties, 'store')) AS store,
         MAX(json_get_float(properties, 'price')) AS price_usd
  FROM hapsu.events
  WHERE __ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
    AND occurred_at >= now() - INTERVAL '30 days'
    AND source_protocol = 'revenuecat'
    AND json_get_str(properties, 'environment') = 'PRODUCTION'
  GROUP BY project_id, event_id
) per_event
GROUP BY project_id, event_name, store
ORDER BY net_usd DESC
```

### Mixpanel events, profiles & groups

Mixpanel ingest rows carry `source_protocol = 'mixpanel'` across `/track`, `/engage`, and `/groups` (see [Connecting SDKs](./sdks.md#mixpanel--react-native-mixpanel-react-native-411) and `get_schema`'s `mixpanel` topic):

- **Endpoint mapping:** `/track` maps `$identify` → `identify`/`$identify`, `$create_alias` → `alias`/`$create_alias` (recorded only, not merged), `$mp_web_page_view` → `page`/`$pageview` (title in `context.page.title`, `view_name = NULL`, `$direct` referrer → `NULL`), mobile `$mp_page_view` → `screen`/`$screen` (`view_name` from `current_page_title`), and all other events (including SDK `$ae_*` and `$merge` events) → `track`/raw `event`. `/engage` becomes append-only `identify`/`$identify` rows (`platform = 'unknown'`, `sdk_name = NULL`, `anonymous_id = NULL`, never emits an identity edge); `/groups` becomes append-only `group`/`$groupidentify` rows (`platform = 'unknown'`, `sdk_name = NULL`, `context.hapsu.group_type = $group_key`, `context.groupId = $group_id`).
- **Synthetic group actors & `$device:` IDs:** Mixpanel `/groups` rows use synthetic `distinct_id = '$group:["<group_key>","<group_id>"]'` with **`distinct_id_kind = 'group'`**. Always keep person kinds only on user queries so synthetic group actors (and shared IDs) never count as people. Anonymous client events use `$device:<uuid>` (`distinct_id_kind = 'anonymous'`) and merge via `first_edge`. Group keys attached to `/track` events remain ordinary keys in `properties` (not `context.hapsu.groups`).
- **Profile & group operations:** Overwrite `$set` moves into `traits` (including SDK-attached `$os`/`$browser` keys on `/engage`). Every other operation (`$set_once`, `$add`, `$append`, `$union`, `$remove`, `$unset`, `$delete`) stays in `properties` under its operation name (`$delete` is stored only, not executed).
- **No `sent_at` & `r1:` web profile/group IDs:** Mixpanel sends no wire `sent_at`, so `sent_at` and `session_id` are always `NULL` and client clock skew cannot be corrected (`time_basis = 'client'` within `[received_at - 30 days, received_at + 5 minutes]`, else `reset_past`/`reset_future`). Unchanged `/track` resends (including web `sendBeacon` page-hide resends and RN JS-mode retries) share `$insert_id` or `h1:` `event_id` and deduplicate normally. Web `/engage` and `/groups` omit both `$insert_id` and `$time`, so each delivery receives `time_basis = 'received'` (`occurred_at = received_at`) and a fresh random **`r1:`** `event_id` — use `QUALIFY ROW_NUMBER()` to select the latest received (or earliest) attribute rather than counting `/engage` or `/groups` rows, and note that delayed retries of untimed web profile or group updates receive a newer `received_at` and can reorder apparent updates.

```sql
-- Mixpanel user events & merged active persons (last 30 days)
WITH first_edge AS (
  SELECT project_id, from_id, to_id
  FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id,
           ROW_NUMBER() OVER (
             PARTITION BY e1.project_id, e1.from_id
             ORDER BY e1.received_at,
                      CASE WHEN e1.to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END,
                      e1.to_id
           ) AS rn
    FROM hapsu.identity_edges e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND e1.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND e1.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND NOT EXISTS (
        SELECT 1 FROM hapsu.identity_edges e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
          AND e2.edge_type IN ('identify', 'observed')
          AND e2.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
          AND e2.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      )
  ) ranked
  WHERE rn = 1 AND to_id NOT LIKE 'hapsu:erased:%'
)
SELECT e.project_id,
       e.event_kind,
       e.event_name,
       approx_distinct(e.event_id) AS events,
       approx_distinct(COALESCE(fe.to_id, e.distinct_id)) AS persons
FROM hapsu.events e
LEFT JOIN first_edge fe
  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
WHERE e.__ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
  AND e.occurred_at >= now() - INTERVAL '30 days'
  AND e.source_protocol = 'mixpanel'
  AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
  AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
  AND e.event_kind IN ('track', 'screen', 'page')
GROUP BY 1, 2, 3
ORDER BY events DESC
```

```sql
-- Latest received matching Mixpanel group `plan` $set value in the 30-day window
-- (delayed untimed web /groups retries receive a fresh r1: ID and newer received_at, so they can reorder apparent updates)
SELECT project_id,
       json_get_str(context, 'hapsu', 'group_type') AS group_type,
       json_get_str(context, 'groupId') AS group_id,
       occurred_at AS updated_at,
       json_get_str(traits, 'plan') AS plan
FROM hapsu.events
WHERE __ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
  AND occurred_at >= now() - INTERVAL '30 days'
  AND source_protocol = 'mixpanel'
  AND event_kind = 'group'
  AND json_get_str(traits, 'plan') IS NOT NULL
QUALIFY ROW_NUMBER() OVER (
  PARTITION BY project_id,
               json_get_str(context, 'hapsu', 'group_type'),
               json_get_str(context, 'groupId')
  ORDER BY occurred_at DESC, received_at DESC
) = 1
ORDER BY updated_at DESC
```

```sql
-- First-write-wins Mixpanel /engage `$set_once` attribute per merged person (last 30 days)
WITH first_edge AS (
  SELECT project_id, from_id, to_id
  FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id,
           ROW_NUMBER() OVER (
             PARTITION BY e1.project_id, e1.from_id
             ORDER BY e1.received_at,
                      CASE WHEN e1.to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END,
                      e1.to_id
           ) AS rn
    FROM hapsu.identity_edges e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND e1.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND e1.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND NOT EXISTS (
        SELECT 1 FROM hapsu.identity_edges e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
          AND e2.edge_type IN ('identify', 'observed')
          AND e2.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
          AND e2.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      )
  ) ranked
  WHERE rn = 1 AND to_id NOT LIKE 'hapsu:erased:%'
)
SELECT e.project_id,
       COALESCE(fe.to_id, e.distinct_id) AS person_id,
       e.occurred_at AS first_set_at,
       json_get_str(e.properties, '$set_once', 'first_seen') AS first_seen
FROM hapsu.events e
LEFT JOIN first_edge fe
  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
WHERE e.__ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
  AND e.occurred_at >= now() - INTERVAL '30 days'
  AND e.source_protocol = 'mixpanel'
  AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
  AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
  AND e.event_kind = 'identify'
  AND json_get_str(e.properties, '$set_once', 'first_seen') IS NOT NULL
QUALIFY ROW_NUMBER() OVER (
  PARTITION BY e.project_id, COALESCE(fe.to_id, e.distinct_id)
  ORDER BY e.occurred_at ASC, e.received_at ASC
) = 1
ORDER BY first_set_at DESC
```

### Active users (DAU / MAU)

Counting every row in `events` overstates activity because SDKs emit background events (`$feature_flag_called`, `Application Opened`) and `identify`/`group`/`alias` rows are bookkeeping. Define the qualifying events for your product explicitly and count merged people over the whole window at once:

```sql
WITH first_edge AS (
  SELECT project_id, from_id, to_id
  FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id,
           ROW_NUMBER() OVER (
             PARTITION BY e1.project_id, e1.from_id
             ORDER BY e1.received_at,
                      CASE WHEN e1.to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END,
                      e1.to_id
           ) AS rn
    FROM hapsu.identity_edges e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND e1.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND e1.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND NOT EXISTS (
        SELECT 1 FROM hapsu.identity_edges e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
          AND e2.edge_type IN ('identify', 'observed')
          AND e2.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
          AND e2.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      )
  ) ranked
  WHERE rn = 1 AND to_id NOT LIKE 'hapsu:erased:%'
)
-- Swap `GROUP BY e.project_id` to `DATE_TRUNC('day', e.occurred_at)` for daily DAU
SELECT e.project_id,
       DATE_TRUNC('day', e.occurred_at) AS utc_day,
       approx_distinct(COALESCE(fe.to_id, e.distinct_id)) AS active_persons
FROM hapsu.events e
LEFT JOIN first_edge fe
  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
WHERE e.__ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
  AND e.occurred_at >= now() - INTERVAL '30 days'
  AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
  AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
  AND e.event_kind IN ('track', 'screen', 'page')
  AND e.event_name IN ('Order Completed', 'Product Viewed', '$screen', '$pageview')
GROUP BY 1, 2
ORDER BY 1, 2
```

### Client-only activity (`platform <> 'server'`)

Backend jobs, webhooks (such as RevenueCat renewals), and server SDK calls (`analytics-python`, `posthog-python` — including `posthog-python` `set()`, which is stored as `event_kind = 'track'`, `event_name = '$set'`) all carry `platform = 'server'`. Leaving server events in an activity query counts users who never opened the app or website. Filter **`e.platform <> 'server'`** alongside person kinds only (`e.distinct_id_kind IN ('user', 'anonymous', 'unknown')`) and `e.event_kind IN ('track', 'screen', 'page')` (and exclude SDK bookkeeping events) to measure genuine client-side usage:

```sql
-- Client-only daily active people (excludes server SDK & webhook events, last 30 days)
WITH first_edge AS (
  SELECT project_id, from_id, to_id
  FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id,
           ROW_NUMBER() OVER (
             PARTITION BY e1.project_id, e1.from_id
             ORDER BY e1.received_at,
                      CASE WHEN e1.to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END,
                      e1.to_id
           ) AS rn
    FROM hapsu.identity_edges e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND e1.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND e1.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND NOT EXISTS (
        SELECT 1 FROM hapsu.identity_edges e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
          AND e2.edge_type IN ('identify', 'observed')
          AND e2.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
          AND e2.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      )
  ) ranked
  WHERE rn = 1 AND to_id NOT LIKE 'hapsu:erased:%'
)
SELECT e.project_id,
       DATE_TRUNC('day', e.occurred_at) AS utc_day,
       approx_distinct(COALESCE(fe.to_id, e.distinct_id)) AS client_active_persons
FROM hapsu.events e
LEFT JOIN first_edge fe
  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
WHERE e.__ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
  AND e.occurred_at >= now() - INTERVAL '30 days'
  AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
  AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
  AND e.platform <> 'server'
  AND e.event_kind IN ('track', 'screen', 'page')
  AND e.event_name NOT IN ('$feature_flag_called', 'Application Opened')
GROUP BY 1, 2
ORDER BY 1, 2
```

### Web pages & traffic sources

Web events populate three promoted columns on **every** event carrying a page (not only `$pageview`): `page_host` (lowercase, no port), `page_path` (no query string or fragment), and `referrer_host`.

- **Always group pages by `(page_host, page_path)`** — never by `context.page.path`, which may carry an unnormalized or canonical-differing path.
- **Filter `platform = 'web'`** if you want browser traffic only (a server sending `page` calls also populates these columns).
- **Segment vs PostHog `referrer_host` difference:** Segment reports the **previous document** the browser navigated from (so internal navigations carry your own site's host); PostHog reports the **referrer the visit arrived with** and repeats it on every event of the visit. Because `posthog-js` repeats that arrival referrer after a visitor signs up during the same visit, counting raw `distinct_id` double-counts every signed-up visitor (once under their anonymous ID and again under their account ID). For external traffic sources, filter `e.referrer_host IS NOT NULL AND e.referrer_host <> e.page_host` and count **merged persons** (`approx_distinct(COALESCE(fe.to_id, e.distinct_id))` via `first_edge`, person kinds only), not raw events or raw `distinct_id`. `NULL` means direct traffic or a browser that omitted the referrer.
- Full URLs, titles, and UTM parameters live in `context` (`page.url`, `page.referrer`, `page.title`, `campaign.source`, `campaign.medium`, `campaign.name`).

Count page views and visitors in separate queries. Views count every page view, also those whose `distinct_id` is shared by many visitors (`distinct_id_kind = 'shared'`); visitors count person rows only. One query with the person filter in `WHERE` would drop those views.

```sql
-- Top web pages by views (last 7 days, every page view)
SELECT project_id,
       page_host,
       page_path,
       approx_distinct(event_id) AS views
FROM hapsu.events
WHERE __ingest_ts >= now() - INTERVAL '7 days' - INTERVAL '5 minutes'
  AND occurred_at >= now() - INTERVAL '7 days'
  AND event_kind = 'page'
  AND platform = 'web'
GROUP BY 1, 2, 3
ORDER BY views DESC
LIMIT 50
```

```sql
-- Visitors per web page (last 7 days, person rows only)
SELECT project_id,
       page_host,
       page_path,
       approx_distinct(distinct_id) AS visitors
FROM hapsu.events
WHERE __ingest_ts >= now() - INTERVAL '7 days' - INTERVAL '5 minutes'
  AND occurred_at >= now() - INTERVAL '7 days'
  AND distinct_id_kind IN ('user', 'anonymous', 'unknown')
  AND distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
  AND event_kind = 'page'
  AND platform = 'web'
GROUP BY 1, 2, 3
ORDER BY visitors DESC
LIMIT 50
```

```sql
-- External traffic sources & UTM source (last 7 days, merged persons)
WITH first_edge AS (
  SELECT project_id, from_id, to_id
  FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id,
           ROW_NUMBER() OVER (
             PARTITION BY e1.project_id, e1.from_id
             ORDER BY e1.received_at,
                      CASE WHEN e1.to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END,
                      e1.to_id
           ) AS rn
    FROM hapsu.identity_edges e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND e1.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND e1.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND NOT EXISTS (
        SELECT 1 FROM hapsu.identity_edges e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
          AND e2.edge_type IN ('identify', 'observed')
          AND e2.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
          AND e2.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      )
  ) ranked
  WHERE rn = 1 AND to_id NOT LIKE 'hapsu:erased:%'
)
SELECT e.project_id,
       e.referrer_host,
       json_get_str(e.context, 'campaign', 'source') AS utm_source,
       approx_distinct(COALESCE(fe.to_id, e.distinct_id)) AS visitors
FROM hapsu.events e
LEFT JOIN first_edge fe
  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
WHERE e.__ingest_ts >= now() - INTERVAL '7 days' - INTERVAL '5 minutes'
  AND e.occurred_at >= now() - INTERVAL '7 days'
  AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
  AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
  AND e.event_kind = 'page'
  AND e.platform = 'web'
  AND e.referrer_host IS NOT NULL
  AND e.referrer_host <> e.page_host
GROUP BY 1, 2, 3
ORDER BY visitors DESC
LIMIT 50
```

### First-touch attribution

Both `analytics.js` and `posthog-js` read `utm_*` query parameters from the current page URL into `context.campaign.*`, so only a person's landing page carries the campaign parameters (usually while anonymous, before `identify`). To attribute conversions (`Signed Up`, `Order Completed`, etc.) to each merged person's earliest **external** touch at or before conversion:

- Preserve each merged person's earliest conversion time (`MIN(e.occurred_at) AS signup_at`).
- Restrict candidate touches to **external** web page views: non-empty `context.campaign.source`, or non-empty `referrer_host` different from `page_host` (so direct and self-referring internal pages do not mask a real external landing).
- Join only touches with `t.touch_at <= s.signup_at`, pick the earliest matching external touch per person (`QUALIFY ROW_NUMBER() ... = 1`), and keep conversions with no preceding external touch (including signups followed by a later campaign visit) in the `LEFT JOIN` output as `'(none)'`:

```sql
-- First-touch attribution: signups by each person's earliest external touch at or before conversion (last 30 days)
WITH first_edge AS (
  SELECT project_id, from_id, to_id
  FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id,
           ROW_NUMBER() OVER (
             PARTITION BY e1.project_id, e1.from_id
             ORDER BY e1.received_at,
                      CASE WHEN e1.to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END,
                      e1.to_id
           ) AS rn
    FROM hapsu.identity_edges e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND e1.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND e1.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND NOT EXISTS (
        SELECT 1 FROM hapsu.identity_edges e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
          AND e2.edge_type IN ('identify', 'observed')
          AND e2.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
          AND e2.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      )
  ) ranked
  WHERE rn = 1 AND to_id NOT LIKE 'hapsu:erased:%'
),
signups AS (
  SELECT e.project_id,
         COALESCE(fe.to_id, e.distinct_id) AS person_id,
         MIN(e.occurred_at) AS signup_at
  FROM hapsu.events e
  LEFT JOIN first_edge fe
    ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
  WHERE e.__ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
    AND e.occurred_at >= now() - INTERVAL '30 days'
    AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
    AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
    AND e.event_kind = 'track'
    AND e.event_name = 'Signed Up'
  GROUP BY 1, 2
),
external_touches AS (
  SELECT e.project_id,
         COALESCE(fe.to_id, e.distinct_id) AS person_id,
         e.occurred_at AS touch_at,
         e.received_at,
         e.event_id,
         CASE
           WHEN json_get_str(e.context, 'campaign', 'source') <> ''
           THEN json_get_str(e.context, 'campaign', 'source')
         END AS utm_source,
         CASE
           WHEN e.referrer_host IS NOT NULL
            AND e.referrer_host <> ''
            AND (e.page_host IS NULL OR e.referrer_host <> e.page_host)
           THEN e.referrer_host
         END AS external_referrer
  FROM hapsu.events e
  LEFT JOIN first_edge fe
    ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
  WHERE e.__ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
    AND e.occurred_at >= now() - INTERVAL '30 days'
    AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
    AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
    AND e.event_kind = 'page'
    AND e.platform = 'web'
    AND (
      (json_get_str(e.context, 'campaign', 'source') IS NOT NULL
       AND json_get_str(e.context, 'campaign', 'source') <> '')
      OR (e.referrer_host IS NOT NULL
          AND e.referrer_host <> ''
          AND (e.page_host IS NULL OR e.referrer_host <> e.page_host))
    )
),
attributed AS (
  SELECT s.project_id,
         s.person_id,
         COALESCE(t.utm_source, t.external_referrer, '(none)') AS first_touch_source
  FROM signups s
  LEFT JOIN external_touches t
    ON t.project_id = s.project_id
   AND t.person_id = s.person_id
   AND t.touch_at <= s.signup_at
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY s.project_id, s.person_id
    ORDER BY t.touch_at ASC, t.received_at ASC, t.event_id ASC
  ) = 1
)
SELECT project_id,
       first_touch_source,
       COUNT(*) AS signed_up_persons
FROM attributed
GROUP BY 1, 2
ORDER BY signed_up_persons DESC
```

### Sessions (coverage & 30-minute inferred fallback)

PostHog client SDKs normally populate `session_id`, whereas Segment SDKs send none unless your app sets `context.sessionId` and Mixpanel rows always leave `session_id` as `NULL`. Check stated `session_id` coverage first:

```sql
SELECT project_id,
       source_protocol,
       platform,
       approx_distinct(event_id) AS events,
       approx_distinct(CASE WHEN session_id IS NOT NULL THEN event_id END) AS events_with_session_id
FROM hapsu.events
WHERE __ingest_ts >= now() - INTERVAL '7 days' - INTERVAL '5 minutes'
  AND occurred_at >= now() - INTERVAL '7 days'
GROUP BY 1, 2, 3
```

For client events **without** a stated `session_id`, infer 30-minute inactivity sessions as a fallback (and label the output as inferred). Reduce duplicates per `(project_id, event_id)` **first**, exclude `platform = 'server'` and rows that are not a person's (a shared `distinct_id` has no device), and partition by `COALESCE(anonymous_id, distinct_id)` so two devices of one account stay separated when `anonymous_id` is present. Keep the window to days, not months (window functions over long ranges can hit Basin SQL's scan budget):

```sql
WITH marked AS (
  SELECT project_id,
         device_id,
         CASE
           WHEN LAG(occurred_at) OVER (PARTITION BY project_id, device_id ORDER BY occurred_at, event_id) IS NULL
             OR occurred_at - LAG(occurred_at) OVER (PARTITION BY project_id, device_id ORDER BY occurred_at, event_id) > INTERVAL '30 minutes'
           THEN 1 ELSE 0
         END AS is_start
  FROM (
    SELECT project_id,
           COALESCE(anonymous_id, distinct_id) AS device_id,
           event_id,
           occurred_at,
           session_id,
           platform
    FROM hapsu.events
    WHERE __ingest_ts >= now() - INTERVAL '7 days' - INTERVAL '5 minutes'
      AND occurred_at >= now() - INTERVAL '7 days'
      AND distinct_id_kind IN ('user', 'anonymous', 'unknown')
      AND distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
    QUALIFY ROW_NUMBER() OVER (
      PARTITION BY project_id, event_id
      ORDER BY CASE WHEN session_id IS NOT NULL THEN 0 ELSE 1 END,
               CASE WHEN platform = 'server' THEN 1 ELSE 0 END,
               received_at
    ) = 1
  ) deduped
  WHERE session_id IS NULL
    AND platform <> 'server'
)
SELECT project_id, device_id, SUM(is_start) AS inferred_sessions
FROM marked
GROUP BY project_id, device_id
ORDER BY inferred_sessions DESC
LIMIT 100
```

*(To number every event's session sequence instead, keep `event_id, occurred_at` in `marked` and compute `SUM(is_start) OVER (PARTITION BY project_id, device_id ORDER BY occurred_at, event_id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS session_seq` — see `get_schema`'s `sessions` topic.)*

### Ordered 3-step funnel (two-scan, verified at 600M rows)

Verified at 600M rows over 6 months (0% error under 1% duplicates, **47.5 GB / $0.12** in **5.8 seconds**, vs 142.5 GB / $0.36 for a 3-reference CTE):

```sql
WITH first_edge AS (
  SELECT project_id, from_id, to_id
  FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id,
           ROW_NUMBER() OVER (
             PARTITION BY e1.project_id, e1.from_id
             ORDER BY e1.received_at,
                      CASE WHEN e1.to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END,
                      e1.to_id
           ) AS rn
    FROM hapsu.identity_edges e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND e1.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND e1.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND NOT EXISTS (
        SELECT 1 FROM hapsu.identity_edges e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
          AND e2.edge_type IN ('identify', 'observed')
          AND e2.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
          AND e2.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      )
  ) ranked
  WHERE rn = 1 AND to_id NOT LIKE 'hapsu:erased:%'
),
step1 AS (
  -- Only this scan touches `properties`
  SELECT e.project_id, COALESCE(fe.to_id, e.distinct_id) AS person_id, MIN(e.occurred_at) AS t1
  FROM hapsu.events e
  LEFT JOIN first_edge fe
    ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
  WHERE e.__ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
    AND e.occurred_at >= now() - INTERVAL '30 days'
    AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
    AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
    AND e.event_name = 'product_viewed'
    AND json_get_str(e.properties, 'category') = 'electronics'
  GROUP BY 1, 2
),
per_person AS (
  -- Narrow second scan covers both step 2 and step 3 without reading `properties`
  SELECT s.project_id,
         s.person_id,
         MIN(CASE WHEN x.event_name = 'product_added' AND x.occurred_at >= s.t1 THEN x.occurred_at END) AS t2,
         MAX(CASE WHEN x.event_name = 'order_completed' THEN x.occurred_at END) AS last3
  FROM step1 s
  LEFT JOIN (
    SELECT e.project_id, COALESCE(fe.to_id, e.distinct_id) AS person_id, e.event_name, e.occurred_at
    FROM hapsu.events e
    LEFT JOIN first_edge fe
      ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
    WHERE e.__ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
      AND e.occurred_at >= now() - INTERVAL '30 days'
      AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
      AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND e.event_name IN ('product_added', 'order_completed')
  ) x ON x.project_id = s.project_id AND x.person_id = s.person_id
  GROUP BY s.project_id, s.person_id
)
SELECT COUNT(*) AS step1,
       COUNT(t2) AS step2,
       SUM(CASE WHEN last3 >= t2 THEN 1 ELSE 0 END) AS step3
FROM per_person
```

### Cohort retention (Day-1 & Day-7, two-scan)

Follows the same two-scan pattern as the funnel above so `events` is scanned at most twice: one scan for the signup cohort, one narrow scan for qualifying return events.

```sql
WITH first_edge AS (
  SELECT project_id, from_id, to_id
  FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id,
           ROW_NUMBER() OVER (
             PARTITION BY e1.project_id, e1.from_id
             ORDER BY e1.received_at,
                      CASE WHEN e1.to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END,
                      e1.to_id
           ) AS rn
    FROM hapsu.identity_edges e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND e1.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND e1.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND NOT EXISTS (
        SELECT 1 FROM hapsu.identity_edges e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
          AND e2.edge_type IN ('identify', 'observed')
          AND e2.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
          AND e2.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      )
  ) ranked
  WHERE rn = 1 AND to_id NOT LIKE 'hapsu:erased:%'
),
cohort AS (
  SELECT e.project_id,
         COALESCE(fe.to_id, e.distinct_id) AS person_id,
         DATE_TRUNC('day', MIN(e.occurred_at)) AS cohort_day
  FROM hapsu.events e
  LEFT JOIN first_edge fe
    ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
  WHERE e.__ingest_ts >= now() - INTERVAL '21 days' - INTERVAL '5 minutes'
    AND e.occurred_at >= now() - INTERVAL '21 days'
    AND e.occurred_at < now() - INTERVAL '7 days'
    AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
    AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
    AND e.event_name = 'Signed Up'
  GROUP BY 1, 2
),
per_person AS (
  SELECT c.project_id,
         c.cohort_day,
         c.person_id,
         MAX(CASE WHEN r.activity_day = c.cohort_day + INTERVAL '1 day' THEN 1 ELSE 0 END) AS d1,
         MAX(CASE WHEN r.activity_day = c.cohort_day + INTERVAL '7 days' THEN 1 ELSE 0 END) AS d7
  FROM cohort c
  LEFT JOIN (
    SELECT e.project_id,
           COALESCE(fe.to_id, e.distinct_id) AS person_id,
           DATE_TRUNC('day', e.occurred_at) AS activity_day
    FROM hapsu.events e
    LEFT JOIN first_edge fe
      ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
    WHERE e.__ingest_ts >= now() - INTERVAL '21 days' - INTERVAL '5 minutes'
      AND e.occurred_at >= now() - INTERVAL '21 days'
      AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
      AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND e.event_kind IN ('track', 'screen', 'page')
      AND e.event_name IN ('Order Completed', 'Product Viewed', '$screen', '$pageview')
  ) r ON r.project_id = c.project_id AND r.person_id = c.person_id
  GROUP BY 1, 2, 3
)
SELECT project_id,
       cohort_day,
       COUNT(*) AS cohort_size,
       SUM(d1) AS d1_retained,
       SUM(d7) AS d7_retained
FROM per_person
GROUP BY 1, 2
ORDER BY 1, 2
```

### Account-level analysis (Segment `group` vs PostHog `context.hapsu.groups`)

Protocols record account / company membership differently:

- **PostHog (`context.hapsu.groups`):** PostHog SDKs attach active groups (`$groups`) directly to each event, and Hapsu moves them to `context.hapsu.groups` as `{ "<group_type>": "<group_key>" }`. Read the group directly in one scan with `json_get_str(e.context, 'hapsu', 'groups', 'company')` — no join required.
- **Segment (`source_protocol = 'segment'`, `event_kind = 'group'` join):** Segment's `group()` call stores a row with `source_protocol = 'segment'`, `event_kind = 'group'`, the person's `distinct_id`, and `json_get_str(e.context, 'groupId')`, while subsequent `track` events do not automatically repeat `groupId`. Always restrict the `memberships` CTE to **`e.source_protocol = 'segment'`** so real-person PostHog `$groupidentify` rows (which only update group attributes and do not declare membership) are never misread as Segment membership (and add `e.source_protocol = 'segment'` to `actions` if your project mixes protocols). Deduplicate memberships per `(project_id, person_id, company_id)` with `MIN(e.occurred_at) AS joined_at` so a user belonging to multiple accounts contributes to each account they joined before the event (widen the `memberships` window if users joined earlier; if your product enforces a single active company per user instead, rank by `joined_at DESC` at or before `a.occurred_at` to pick only the latest membership).
- Always keep person kinds only on person scans so synthetic group actors (PostHog server `$groupidentify` and Mixpanel `/groups` rows) and shared IDs are never counted as people. When reading *group* attributes (`traits` on `event_kind = 'group'` rows), key by `(project_id, json_get_str(context, 'groupId'))` on Segment, and also include `json_get_str(context, 'hapsu', 'group_type')` on PostHog and Mixpanel if multiple group types can share the same key (including synthetic `distinct_id_kind = 'group'` rows).

```sql
-- Account-level activity on PostHog (reads context.hapsu.groups directly, 1 scan)
WITH first_edge AS (
  SELECT project_id, from_id, to_id
  FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id,
           ROW_NUMBER() OVER (
             PARTITION BY e1.project_id, e1.from_id
             ORDER BY e1.received_at,
                      CASE WHEN e1.to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END,
                      e1.to_id
           ) AS rn
    FROM hapsu.identity_edges e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND e1.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND e1.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND NOT EXISTS (
        SELECT 1 FROM hapsu.identity_edges e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
          AND e2.edge_type IN ('identify', 'observed')
          AND e2.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
          AND e2.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      )
  ) ranked
  WHERE rn = 1 AND to_id NOT LIKE 'hapsu:erased:%'
)
SELECT e.project_id,
       COALESCE(json_get_str(e.context, 'hapsu', 'groups', 'company'), '(none)') AS company_id,
       approx_distinct(e.event_id) AS events,
       approx_distinct(COALESCE(fe.to_id, e.distinct_id)) AS active_persons
FROM hapsu.events e
LEFT JOIN first_edge fe
  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
WHERE e.__ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
  AND e.occurred_at >= now() - INTERVAL '30 days'
  AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
  AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
  AND e.event_kind = 'track'
  AND e.event_name = 'Note Created'
GROUP BY 1, 2
ORDER BY events DESC
```

```sql
-- Account-level activity on Segment (joins merged persons from event_kind = 'group' rows)
WITH first_edge AS (
  SELECT project_id, from_id, to_id
  FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id,
           ROW_NUMBER() OVER (
             PARTITION BY e1.project_id, e1.from_id
             ORDER BY e1.received_at,
                      CASE WHEN e1.to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END,
                      e1.to_id
           ) AS rn
    FROM hapsu.identity_edges e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND e1.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND e1.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND NOT EXISTS (
        SELECT 1 FROM hapsu.identity_edges e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
          AND e2.edge_type IN ('identify', 'observed')
          AND e2.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
          AND e2.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      )
  ) ranked
  WHERE rn = 1 AND to_id NOT LIKE 'hapsu:erased:%'
),
memberships AS (
  SELECT e.project_id,
         COALESCE(fe.to_id, e.distinct_id) AS person_id,
         json_get_str(e.context, 'groupId') AS company_id,
         MIN(e.occurred_at) AS joined_at
  FROM hapsu.events e
  LEFT JOIN first_edge fe
    ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
  WHERE e.__ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
    AND e.occurred_at >= now() - INTERVAL '30 days'
    AND e.source_protocol = 'segment'
    AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
    AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
    AND e.event_kind = 'group'
    AND json_get_str(e.context, 'groupId') IS NOT NULL
  GROUP BY 1, 2, 3
),
actions AS (
  SELECT e.project_id,
         COALESCE(fe.to_id, e.distinct_id) AS person_id,
         e.event_id,
         MIN(e.occurred_at) AS occurred_at
  FROM hapsu.events e
  LEFT JOIN first_edge fe
    ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
  WHERE e.__ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
    AND e.occurred_at >= now() - INTERVAL '30 days'
    AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
    AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
    AND e.event_kind = 'track'
    AND e.event_name = 'Note Created'
  GROUP BY 1, 2, 3
)
SELECT a.project_id,
       COALESCE(m.company_id, '(none)') AS company_id,
       COUNT(*) AS events,
       approx_distinct(a.person_id) AS active_persons
FROM actions a
LEFT JOIN memberships m
  ON m.project_id = a.project_id
 AND m.person_id = a.person_id
 AND a.occurred_at >= m.joined_at
GROUP BY 1, 2
ORDER BY events DESC
```

### Backend event country from a person's client events

Server SDK events (`platform = 'server'`, such as `analytics-python` or `posthog-python`) always leave `country_code` as `NULL` so the backend data center's location is never mistaken for the user's country. (RevenueCat webhooks are the exception: they fill `country_code` from the store account's country.) Ordinary backend PostHog events without `$is_identified` also carry `distinct_id_kind = 'unknown'` (whereas `$identify` gets `'user'` and synthetic `$groupidentify` gets `'group'`), so keep person kinds only rather than filtering `distinct_id_kind = 'user'`.

To break down backend events (such as server-reported `Subscription Started` revenue) by country, filter `e.platform = 'server'` before deduplicating by `(project_id, event_id)` on merged persons (so client events sharing the same business event name are not mixed into backend revenue), then `LEFT JOIN` to each person's client `country_code` (`ORDER BY e.occurred_at ASC` for first observed country, or `DESC` for most recent):

```sql
-- Backend revenue broken down by each buyer's client country (last 30 days)
WITH first_edge AS (
  SELECT project_id, from_id, to_id
  FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id,
           ROW_NUMBER() OVER (
             PARTITION BY e1.project_id, e1.from_id
             ORDER BY e1.received_at,
                      CASE WHEN e1.to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END,
                      e1.to_id
           ) AS rn
    FROM hapsu.identity_edges e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND e1.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND e1.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND NOT EXISTS (
        SELECT 1 FROM hapsu.identity_edges e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
          AND e2.edge_type IN ('identify', 'observed')
          AND e2.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
          AND e2.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      )
  ) ranked
  WHERE rn = 1 AND to_id NOT LIKE 'hapsu:erased:%'
),
purchases AS (
  SELECT e.project_id,
         COALESCE(fe.to_id, e.distinct_id) AS person_id,
         e.event_id,
         json_get_float(e.properties, 'revenue') AS revenue
  FROM hapsu.events e
  LEFT JOIN first_edge fe
    ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
  WHERE e.__ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
    AND e.occurred_at >= now() - INTERVAL '30 days'
    AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
    AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
    AND e.platform = 'server'
    AND e.event_kind = 'track'
    AND e.event_name = 'Subscription Started'
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY e.project_id, e.event_id
    ORDER BY e.received_at
  ) = 1
),
person_country AS (
  SELECT e.project_id,
         COALESCE(fe.to_id, e.distinct_id) AS person_id,
         e.country_code,
         ROW_NUMBER() OVER (
           PARTITION BY e.project_id, COALESCE(fe.to_id, e.distinct_id)
           ORDER BY e.occurred_at, e.received_at
         ) AS rn
  FROM hapsu.events e
  LEFT JOIN first_edge fe
    ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
  WHERE e.__ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
    AND e.occurred_at >= now() - INTERVAL '30 days'
    AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
    AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
    AND e.platform <> 'server'
    AND e.country_code IS NOT NULL
)
SELECT p.project_id,
       COALESCE(c.country_code, '(unknown)') AS country_code,
       COUNT(*) AS purchases,
       SUM(p.revenue) AS revenue
FROM purchases p
LEFT JOIN person_country c
  ON c.project_id = p.project_id
 AND c.person_id = p.person_id
 AND c.rn = 1
GROUP BY 1, 2
ORDER BY revenue DESC
```

### Latest user `traits` per user

Because Hapsu is append-only (no mutable profile table), each event's `traits` object contains **only the keys sent in that call**. Filtering only on `traits IS NOT NULL` takes each user's most recent row that carried *any* trait — so a later login `$identify` sending `{ "name": "Ada" }` hides an earlier `plan = 'pro'`.

Instead, merge persons with `first_edge` and filter on the **specific key being non-null** (using its typed JSON getter) before taking `ROW_NUMBER() = 1`:

- **Keep `e.event_kind <> 'group'` (not `event_kind = 'identify'`)** and **person kinds only:** `event_kind = 'group'` rows hold *group* traits rather than user traits, while `posthog-python` `set()` stores a **`track` row named `$set`** (with `distinct_id_kind = 'unknown'`, `platform = 'server'`), PostHog `capture(..., $set={...})` writes `traits` on `track` rows, and RevenueCat attaches `subscriber_attributes` to `track` rows.
- **`$set_once` semantics:** `traits` holds only overwrite-semantics updates (Segment `identify` `traits`, PostHog `$set`, Mixpanel `/engage` `$set`, RevenueCat `subscriber_attributes`). PostHog and Mixpanel `$set_once` operations stay in **`properties.$set_once`** because they are first-write-wins: read a `$set_once` key from the **earliest** row where `json_get_str(e.properties, '$set_once', '<key>') IS NOT NULL` (`ORDER BY e.occurred_at ASC, e.received_at ASC`, `rn = 1`).
- **Look back over the full retention window (365 days by default), not 30 days:** a trait is often sent only once, so a shorter window loses it for everyone who has been quiet since. This also keeps imported Mixpanel profile snapshots visible: `hapsu import mixpanel` writes each profile as a `$identify` row with `__ingest_ts` at the snapshot day and `occurred_at` up to 30 days earlier (see [Migrating from Mixpanel](./migrating-from-mixpanel.md#5-user-profiles)). Live rows newer than a profile's `$last_seen` still win under the `occurred_at DESC` ordering below. The `user_traits` recipe in `get_schema` uses the same window.
- **`$unset` semantics:** PostHog and Mixpanel `$unset` operations stay in **`properties.$unset`** (a JSON array of cleared key names) and do not write a row into `traits`. A query that only filters `json_get_str(e.traits, '<key>') IS NOT NULL` does not see a later `$unset`; if your app clears traits with `$unset`, compare the key's latest `traits` timestamp against the latest row whose `properties.$unset` clears that key.

```sql
-- Latest `plan` trait per merged person (full 365-day retention window)
WITH first_edge AS (
  SELECT project_id, from_id, to_id
  FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id,
           ROW_NUMBER() OVER (
             PARTITION BY e1.project_id, e1.from_id
             ORDER BY e1.received_at,
                      CASE WHEN e1.to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END,
                      e1.to_id
           ) AS rn
    FROM hapsu.identity_edges e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND e1.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND e1.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND NOT EXISTS (
        SELECT 1 FROM hapsu.identity_edges e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
          AND e2.edge_type IN ('identify', 'observed')
          AND e2.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
          AND e2.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      )
  ) ranked
  WHERE rn = 1 AND to_id NOT LIKE 'hapsu:erased:%'
)
SELECT e.project_id,
       COALESCE(fe.to_id, e.distinct_id) AS person_id,
       e.occurred_at AS traits_updated_at,
       json_get_str(e.traits, 'plan') AS plan
FROM hapsu.events e
LEFT JOIN first_edge fe
  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
WHERE e.__ingest_ts >= now() - INTERVAL '365 days'
  AND e.project_id = 'app-prod'
  AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
  AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
  AND e.event_kind <> 'group'
  AND json_get_str(e.traits, 'plan') IS NOT NULL
QUALIFY ROW_NUMBER() OVER (
  PARTITION BY e.project_id, COALESCE(fe.to_id, e.distinct_id)
  ORDER BY e.occurred_at DESC, e.received_at DESC
) = 1
ORDER BY traits_updated_at DESC
LIMIT 100
```

---

## 6. Basin SQL Cost Optimization

Basin SQL bills **$0.0025 per GB scanned** (10 MB minimum per query). Empirical benchmarking at 100M–600M rows established four critical engine behaviors:

### 1. CTEs are inlined and re-scanned on every reference

Basin SQL does **not** materialize CTEs. Referencing a CTE over `events` three times scans `events` three times (at 600M rows over 6 months, a 3-reference CTE scanned **142.5 GB / $0.36**, whereas the two-scan funnel above scanned **47.5 GB / $0.12** in **5.8 seconds**). Reference any large-range CTE over `events` once, and compute multiple steps inside one scan with `CASE` aggregates.

### 2. Avoid table-reading scalar subqueries in `SELECT`

Queries like `SELECT (SELECT COUNT(*) FROM hapsu.events WHERE ...)` are **rejected by the static guard** because Basin SQL executes scalar subqueries during planning (hiding their cost from `EXPLAIN`). Put each subquery in `FROM` and join them with `FULL JOIN` or `CROSS JOIN`.

### 3. Engine scan budget (`HTTP 422`, code `40015`) & `approx_distinct`

Basin SQL enforces an internal scan budget and refuses overly heavy plans before execution with `HTTP 422` (`40015`, `"scan budget exceeded"`):

- A single `COUNT(DISTINCT distinct_id)` or `COUNT(DISTINCT event_id)` over 6 months succeeds.
- `COUNT(DISTINCT ...)` over an identity-merge join, multiple `COUNT(DISTINCT ...)` expressions in one `SELECT`, or unbounded window functions over long ranges can be refused.
- **Fix:** Use `approx_distinct(...)` (never refused) or add a `GROUP BY`. `approx_distinct` is an estimate, not an exact count: benchmarks measured 0.3–1.0% error on large tables, 0.5% on ~2,900 distinct values, and an error of 1 on small groups of 38–177 (up to 2.6%). Use `COUNT(DISTINCT ...)` where an exact number matters and the plan is not refused (for example a single distinct count without an identity-merge join).

```sql
WITH first_edge AS (
  SELECT project_id, from_id, to_id
  FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id,
           ROW_NUMBER() OVER (
             PARTITION BY e1.project_id, e1.from_id
             ORDER BY e1.received_at,
                      CASE WHEN e1.to_id LIKE 'hapsu:erased:%' THEN 0 ELSE 1 END,
                      e1.to_id
           ) AS rn
    FROM hapsu.identity_edges e1
    WHERE e1.edge_type IN ('identify', 'observed')
      AND e1.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND e1.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      AND NOT EXISTS (
        SELECT 1 FROM hapsu.identity_edges e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
          AND e2.edge_type IN ('identify', 'observed')
          AND e2.from_id NOT IN ('$posthog_cookieless', '$mp_exempt')
          AND e2.to_id NOT IN ('$posthog_cookieless', '$mp_exempt')
      )
  ) ranked
  WHERE rn = 1 AND to_id NOT LIKE 'hapsu:erased:%'
)
SELECT e.project_id,
       approx_distinct(COALESCE(fe.to_id, e.distinct_id)) AS persons
FROM hapsu.events e
LEFT JOIN first_edge fe
  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
WHERE e.__ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
  AND e.occurred_at >= now() - INTERVAL '30 days'
  AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
  AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
GROUP BY e.project_id
```

### 4. Never split unique-user counts or funnels by month and sum them

Adding monthly unique user counts double-counts users active in multiple months, and splitting funnels by month misses conversions crossing month boundaries (at 600M rows, a summed monthly funnel was **+43% at step 1** and **−30% at step 3**). Query the full time window in one query.

---

## 7. Server Guardrails & Limits

| Guardrail | Default | Configurable via | Behavior |
|---|---|---|---|
| Read-only single statement | Enforced | Fixed | Rejects DDL/DML, multi-statement SQL, and table-reading scalar subqueries. |
| `__ingest_ts` lower bound | Enforced on `events` | Fixed | Rejects any `events` scan without a syntactic `__ingest_ts` lower bound. |
| `user_id` / `anonymous_id` check | Warning | Fixed | Attaches warning if filtered without `distinct_id`. |
| `EXPLAIN` scan-byte ceiling | `200,000,000,000` B (200 GB ≈ `$0.50` worst case) | `MAX_SCAN_BYTES` var / `--max-scan-bytes` | Sums post-pruning file sizes across all table scans (`EXPLAIN` ignores column projection, so it is a 2–10×+ upper bound). Fails closed if the plan omits any scan. Narrow `__ingest_ts` or reduce scans to pass. |
| Row limit | `500` (max `10,000`) | `LIMIT` / `OFFSET` in SQL | Automatically appends `LIMIT 500` when omitted; rejects `LIMIT > 10,000`. |
| Timeout | `30` seconds | Fixed ceiling | Shared deadline across `EXPLAIN` and query execution. |

---

## 8. Querying Directly with External Engines (DuckDB)

Because Hapsu stores standard **Apache Iceberg v2 (Parquet)** on R2 with **$0 egress fees**, analysts and data scientists can query the exact same tables directly from DuckDB, ClickHouse, Trino, or Spark — useful for ad-hoc notebooks, large exports, or BI dashboards outside MCP's 30 s / 10,000-row limits.

Example with **DuckDB** (Iceberg REST catalog):

```sql
INSTALL iceberg;
LOAD iceberg;

CREATE SECRET r2_catalog (
  TYPE iceberg,
  TOKEN '<HAPSU_SQL_TOKEN_OR_DATA_TOKEN>'
);

ATTACH '<account_id>_<instance>' AS hapsu_r2 (
  TYPE iceberg,
  SECRET r2_catalog,
  ENDPOINT 'https://catalog.cloudflarestorage.com/<account_id>/<instance>'
);

SELECT project_id, event_name, COUNT(DISTINCT event_id) AS events
FROM hapsu_r2.hapsu.events
WHERE __ingest_ts >= now() - INTERVAL '7 days'
GROUP BY 1, 2
ORDER BY 3 DESC
LIMIT 20;
```

*(DuckDB syntax uses standard DuckDB JSON functions such as `json_extract_string` instead of Basin SQL's `json_get_str`, and still benefits from filtering on `__ingest_ts` for partition pruning.)*

---

**Next:** Ready to go to production? Follow the [Production operations](./operations.md) hardening checklist (Custom Domains, Cloudflare Access, disabling `workers.dev`, CI/CD upgrades, and credential rotation).
