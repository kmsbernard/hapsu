---
title: "MCP tools"
description: "The tools hapsu-mcp offers over Remote MCP: what each one does, its input parameters, caching and MCP Apps view."
editUrl: false
---

<!-- Generated from apps/mcp/src/tools by website/scripts/generate-reference.ts. Do not edit; run `pnpm --filter @hapsu/website generate`. -->

Unknown input fields are rejected.

| Tool | What it does | Required input | Cache | MCP Apps view |
|---|---|---|---|---|
| [`get_schema`](/hapsu/reference/mcp-tools/#get_schema) | Returns both tables' columns (events with its __ingest_ts partition column, and identity_edges) with length limits, personal-data class and an example each, the meaning of every enum value, the documented context paths, and the rules for querying them correctly, each with copy-paste SQL. | — | not cached | — |
| [`get_status`](/hapsu/reference/mcp-tools/#get_status) | Checks whether data is arriving and what range is queryable. | — | 5 minutes | — |
| [`list_events`](/hapsu/reference/mcp-tools/#list_events) | Lists the event names that occurred in the last N days (default 30) with their event_kind, an approximate deduplicated count (approx_distinct(event_id)) and first/last occurred_at, most frequent first. | — | 10 minutes | — |
| [`list_property_keys`](/hapsu/reference/mcp-tools/#list_property_keys) | Shows which JSON keys an event carries, so you can read them with the right getter. | `event_name` | 15 minutes | — |
| [`resolve_identity`](/hapsu/reference/mcp-tools/#resolve_identity) | Finds every distinct_id that belongs to the same person as the given ID, through identity_edges. | `id` | 5 minutes | — |
| [`run_sql`](/hapsu/reference/mcp-tools/#run_sql) | Runs one read-only SELECT on the events and identity_edges tables (Basin SQL, DataFusion dialect). | `sql` | not cached | — |
| [`list_projects`](/hapsu/reference/mcp-tools/#list_projects) | Lists the project_ids that have event rows in the retained range (the last 372 days by __ingest_ts), most recently ingested first, with an approximate row count (COUNT(*), at-least-once duplicates included) and the oldest and latest __ingest_ts. | — | 5 minutes | — |
| [`render_chart`](/hapsu/reference/mcp-tools/#render_chart) | Renders an interactive chart (line, bar, stacked_bar, area, heatmap, table, or kpi) in MCP Apps hosts. | `title`, `chart_type` | not cached | `chart` |
| [`get_user_timeline`](/hapsu/reference/mcp-tools/#get_user_timeline) | Fetches one person's chronological event timeline (newest first) in one call. | `id` | 5 minutes | `timeline` |
| [`metric_timeseries`](/hapsu/reference/mcp-tools/#metric_timeseries) | Computes a UTC time-series for active_users (approx_distinct over person kinds only, distinct_id_kind IN ('user', 'anonymous', 'unknown'), defaulting to event_kind IN ('track', 'screen', 'page'); events whose distinct_id is shared by many visitors are left out and counted in data.shared_events_excluded), events (approx_distinct event_id), or RevenueCat revenue (source_protocol = 'revenuecat', deduplicated by event_id, PRODUCTION by default) at hour/day/week granularity with empty UTC buckets zero-filled. | `metric` | 10 minutes | `timeseries` |
| [`funnel`](/hapsu/reference/mcp-tools/#funnel) | Computes an ordered 2- or 3-step conversion funnel using a verified 2-scan Basin SQL template with optional identity_edges merging (default true), over person kinds only (distinct_id_kind IN ('user', 'anonymous', 'unknown')). | `steps` | 10 minutes | `funnel` |

## get_schema

**Cache:** not cached · **Input:** none

Start here. Returns both tables' columns (events with its __ingest_ts partition column, and identity_edges) with length limits, personal-data class and an example each, the meaning of every enum value, the documented context paths, and the rules for querying them correctly, each with copy-paste SQL:

- the required __ingest_ts range
- distinct_id as the only user key
- at-least-once deduplication (counts vs sums)
- the identity merge CTE
- query cost (CTEs are rescanned per reference)
- the two-scan funnel
- exact vs approximate unique counts
- the context dialect
- the typed JSON getters
- web pages and traffic sources
- sessions
- active users (including client-only activity)
- user traits ($set/$set_once/$unset)
- account/group analysis
- first-touch attribution
- backend event country joins
- RevenueCat webhook revenue queries
- and Mixpanel protocol query guidance.

Static and free; no input.

## get_status

**Cache:** 5 minutes · **Required input:** none (all optional)

Checks whether data is arriving and what range is queryable:

- per table (events, identity_edges) the latest __ingest_ts and received_at
- the lag behind now
- the oldest retained __ingest_ts
- an approximate row count (COUNT(*), so at-least-once duplicates are included)
- retained and recent 7-UTC-calendar-day (including today, __ingest_ts >= UTC midnight 6 days ago) events counts for time_basis = 'reset_past' (>30-day events clamped to arrival time), context.hapsu.sender_inferred = true (unlisted/absent SDKs inferred as mobile clients), and unlisted non-empty sdk_name values
- plus quarantined/discarded ingest event counts per reason and UTC day (last 35 UTC days and recent 7 UTC days).

Use it before analysis when results look empty, stale, missing a class of events, or unexpectedly spiked; new events take about 120 s to become queryable.

### Parameters

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `project_id` | string | no | — | Only this project_id. Defaults to the server's configured project, or every project when none is configured. (1-128 characters) |

## list_events

**Cache:** 10 minutes · **Required input:** none (all optional)

Lists the event names that occurred in the last N days (default 30) with their event_kind, an approximate deduplicated count (approx_distinct(event_id)) and first/last occurred_at, most frequent first.

- Without a project filter, returns a separate row per project_id and event name.
- Use it to find exact event_name spellings before writing SQL.
- Non-track kinds use fixed names: $screen, $pageview, $identify, $groupidentify, $create_alias.

### Parameters

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `days` | integer | no | `30` | Look back this many days of occurred_at (1-365, default 30). |
| `event_kind` | `"track"` \| `"screen"` \| `"page"` \| `"identify"` \| `"group"` \| `"alias"` | no | — | Only this event_kind. |
| `limit` | integer | no | `200` | Most event names to return, most frequent first (1-1000, default 200). |
| `project_id` | string | no | — | Only this project_id. Defaults to the server's configured project, or every project when none is configured. (1-128 characters) |

## list_property_keys

**Cache:** 15 minutes · **Required input:** `event_name`

Shows which JSON keys an event carries, so you can read them with the right getter.

Samples the most recent rows of one event_name and reports per key path:

- observed types with counts
- the getter call to copy (json_get_str / json_get_int / json_get_float / json_get_bool; json_get_str returns NULL for numbers)
- the approximate fill rate in the sample and up to 3 example values.

**Details:**

- Examples of personal or identifying keys and values are redacted.
- column picks properties (default), traits or context.

### Parameters

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `event_name` | string | **yes** | — | Exact event_name to sample (see list_events). (1-200 characters) |
| `event_kind` | `"track"` \| `"screen"` \| `"page"` \| `"identify"` \| `"group"` \| `"alias"` | no | — | Only this event_kind. |
| `column` | `"properties"` \| `"traits"` \| `"context"` | no | `"properties"` | JSON column to inspect (default properties). |
| `sample_size` | integer | no | `200` | Most recent rows to sample (1-1000, default 200). |
| `days` | integer | no | `7` | Sample only rows ingested in the last N days (1-30, default 7). |
| `project_id` | string | no | — | Only this project_id. Defaults to the server's configured project, or every project when none is configured. (1-128 characters) |

## resolve_identity

**Cache:** 5 minutes · **Required input:** `id`

Finds every distinct_id that belongs to the same person as the given ID, through identity_edges: the account ID (role account) and the anonymous IDs first linked to it (role anonymous, with linked_at).

- Works whether you pass the account ID or one of the anonymous IDs.
- Use it before looking at one person's events: data.timeline_sql is a ready run_sql query over the last 7 days for all linked IDs.
- When multiple projects match, data.projects groups the IDs and timeline_sql is omitted; pass project_id to scope it.
- An ID with no links comes back alone.

### Parameters

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `id` | string | **yes** | — | The ID you have: an account ID (user_id), an anonymous ID (anonymous_id) or any distinct_id. (1-256 characters) |
| `project_id` | string | no | — | Only this project_id. Defaults to the server's configured project, or every project when none is configured. (1-128 characters) |

## run_sql

**Cache:** not cached · **Required input:** `sql`

Runs one read-only SELECT on the events and identity_edges tables (Basin SQL, DataFusion dialect).

- Call get_schema first: every SELECT reading events must bound __ingest_ts in its own WHERE clause or the query is refused, and the response explains what to change.
- Count events with COUNT(DISTINCT event_id), reduce to one row per event_id before summing, and filter users on distinct_id.
- Results default to LIMIT 500 (max 10000, page with OFFSET); 30 s timeout.
- Each CTE reference is a new scan, scalar subqueries over tables are refused, and queries whose EXPLAIN upper bound exceeds the per-query limit are refused before running.
- Returns the SQL actually run, elapsed time, estimated and measured bytes, files scanned, and guard warnings.

### Parameters

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `sql` | string | **yes** | — | One read-only SELECT or WITH ... SELECT statement. (1-20000 characters) |
| `format` | `"rows"` \| `"tsv"` | no | `"rows"` | rows: columns + JSON row arrays (default). tsv: one tab-separated string, fewer tokens. |

## list_projects

**Cache:** 5 minutes · **Input:** none

Lists the project_ids that have event rows in the retained range (the last 372 days by __ingest_ts), most recently ingested first, with an approximate row count (COUNT(*), at-least-once duplicates included) and the oldest and latest __ingest_ts.

- data.default_project_id is the server's DEFAULT_PROJECT_ID (null when unset).
- Use it to find the project_id to pass to the other tools, or when a filtered result is unexpectedly empty.
- A project whose write key exists but has never received an event is not listed.

## render_chart

**Cache:** not cached · **MCP Apps view:** `chart` · **Required input:** `title`, `chart_type`

Renders an interactive chart (line, bar, stacked_bar, area, heatmap, table, or kpi) in MCP Apps hosts.

- Preferred mode: pass `sql` (a single read-only SELECT with an __ingest_ts bound on events, executed through the same guard and EXPLAIN ceiling as run_sql) so verified rows and scan metrics are returned and plotted directly.
- Secondary inline mode: pass `columns` + `rows` (≤ 200 rows, ≤ 64 KB) for small already-computed datasets; inline charts are labeled assistant-provided.
- Use run_sql for non-visual exploration.

### Parameters

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `title` | string | **yes** | — | Chart title shown to the user. (1-120 characters) |
| `subtitle` | string | no | — | Optional short subtitle or scope note. (1-200 characters) |
| `chart_type` | `"line"` \| `"bar"` \| `"stacked_bar"` \| `"area"` \| `"heatmap"` \| `"table"` \| `"kpi"` | **yes** | — | Chart layout: line, bar, stacked_bar, area, heatmap, table, or kpi. |
| `x` | string | no | — | Column name for the X axis (required for line, bar, stacked_bar, area, heatmap). (1-128 characters) |
| `y` | array of string | no | — | One to eight numeric column names for values (required for line, bar, stacked_bar, area, heatmap). (1-8 items; each item: 1-128 characters) |
| `series` | string | no | — | Optional grouping column to split into multiple series (exclusive with multiple y columns; required as Y category for heatmap). (1-128 characters) |
| `y_format` | `"number"` \| `"percent"` \| `"currency"` | no | `"number"` | Display format for numeric values: number, percent, or currency (USD). percent expects 0–100 values (e.g. 36.9 for 36.9%), not 0–1 fractions. |
| `kpis` | array of object | no | — | Optional KPI summary cards shown above the chart (or primary content when chart_type is kpi). (1-8 items) |
| `kpis[].label` | string | **yes** | — | (1-60 characters) |
| `kpis[].value` | string | **yes** | — | (1-40 characters) |
| `kpis[].delta` | string | no | — | (1-32 characters) |
| `sql` | string | no | — | Primary mode: one read-only SELECT (or WITH ... SELECT) run through the Basin SQL guard and EXPLAIN ceiling. (1-20000 characters) |
| `columns` | array of string | no | — | Secondary inline mode: column names (must be paired with rows; omit sql). (1-12 items; each item: 1-128 characters) |
| `rows` | array of array of string or number or boolean or null | no | — | Secondary inline mode: at most 200 rows (≤ 64 KB total), tagged as assistant-provided. (at most 200 items; each item: at most 12 items; each item: string value: at most 200 characters) |
| `source_sql` | string | no | — | Inline mode only: optional SQL shown as unverified reference text in the viewer (never executed). (1-20000 characters) |

## get_user_timeline

**Cache:** 5 minutes · **MCP Apps view:** `timeline` · **Required input:** `id`

Fetches one person's chronological event timeline (newest first) in one call:

- resolves every linked distinct_id through identity_edges
- queries person rows (distinct_id_kind IN ('user', 'anonymous', 'unknown')) over the last N days (default 7, max 30)
- and deduplicates at-least-once retries by (project_id, event_id).

**Details:**

- Text output defaults to compact TSV without properties/context (set include_properties: true to include them); MCP Apps hosts render an interactive timeline with a full JSON property inspector.
- Pass data.next_before to `before` to page without dropping same-millisecond ties.
- A distinct_id shared by many visitors (distinct_id_kind = 'shared', such as $posthog_cookieless) has no per-person timeline and is refused with code shared_id.

### Parameters

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `id` | string | **yes** | — | Any ID for the person: account ID (user_id), anonymous ID (anonymous_id), or distinct_id. (1-256 characters) |
| `project_id` | string | no | — | Only this project_id. Defaults to the server's configured project, or every project when none is configured. (1-128 characters) |
| `days` | integer | no | `7` | Lookback window in days (1–30, default 7). |
| `before` | string | no | — | Optional pagination cursor from data.next_before (ISO-8601 UTC timestamp with Z/offset, optionally `<iso>\|<event_id>` for tie-free paging). (1-256 characters) |
| `event_names` | array of string | no | — | Optional allowlist of up to 20 event_name values. (1-20 items; each item: 1-200 characters) |
| `limit` | integer | no | `200` | Maximum deduplicated events returned (1–500, default 200). |
| `include_properties` | boolean | no | `false` | Include properties and context JSON in the text TSV response (default false to save tokens; the UI inspector always receives them). |

## metric_timeseries

**Cache:** 10 minutes · **MCP Apps view:** `timeseries` · **Required input:** `metric`

Computes a UTC time-series for active_users (approx_distinct over person kinds only, distinct_id_kind IN ('user', 'anonymous', 'unknown'), defaulting to event_kind IN ('track', 'screen', 'page'); events whose distinct_id is shared by many visitors are left out and counted in data.shared_events_excluded), events (approx_distinct event_id), or RevenueCat revenue (source_protocol = 'revenuecat', deduplicated by event_id, PRODUCTION by default) at hour/day/week granularity with empty UTC buckets zero-filled.

- Optional promoted-column breakdowns rank the top 8 series in SQL (collapsing the tail into '(other)' for additive metrics).
- Renders an interactive chart and KPI strip in MCP Apps hosts.

### Parameters

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `metric` | `"active_users"` \| `"events"` \| `"revenue"` | **yes** | — | Metric to plot: active_users (approx_distinct), events (approx_distinct event_id), or revenue (RevenueCat USD). |
| `interval` | `"hour"` \| `"day"` \| `"week"` | no | `"day"` | UTC bucket size: hour (max 14 days), day (default), or week (ISO Monday UTC). |
| `days` | integer | no | `30` | Lookback window in UTC days (1–180, default 30; max 14 for hour). |
| `event_name` | string | no | — | Optional event_name filter (for active_users or events; not combined with revenue). (1-200 characters) |
| `event_kind` | `"track"` \| `"screen"` \| `"page"` \| `"identify"` \| `"group"` \| `"alias"` | no | — | Optional event_kind filter (for active_users or events; active_users defaults to track/screen/page when omitted). |
| `breakdown_by` | `"platform"` \| `"country_code"` \| `"os_name"` \| `"app_version"` \| `"event_name"` | no | — | Optional promoted-column breakdown (top 8 series ranked in SQL). |
| `merge_identity` | boolean | no | `false` | For active_users: merge anonymous_id → account via identity_edges (default false). |
| `include_sandbox` | boolean | no | `false` | For revenue: include RevenueCat SANDBOX deliveries (default false, PRODUCTION only). |
| `project_id` | string | no | — | Only this project_id. Defaults to the server's configured project, or every project when none is configured. (1-128 characters) |

## funnel

**Cache:** 10 minutes · **MCP Apps view:** `funnel` · **Required input:** `steps`

Computes an ordered 2- or 3-step conversion funnel using a verified 2-scan Basin SQL template with optional identity_edges merging (default true), over person kinds only (distinct_id_kind IN ('user', 'anonymous', 'unknown')); step-1 events whose distinct_id is shared by many visitors are left out and counted in data.shared_events_excluded.

- Exact without conversion_window_hours; when conversion_window_hours is set, the window is anchored to each person's first step-1 event in the range.
- Steps must be distinct.
- Returns per-step users, conversion rates, and drop-off counts, and renders an interactive horizontal funnel view in MCP Apps hosts.

### Parameters

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `steps` | array of object | **yes** | — | Ordered list of 2 or 3 distinct funnel steps. (2-3 items) |
| `steps[].event_name` | string | **yes** | — | Exact event_name for this step. (1-200 characters) |
| `steps[].event_kind` | `"track"` \| `"screen"` \| `"page"` \| `"identify"` \| `"group"` \| `"alias"` | no | — | Optional event_kind filter for this step. |
| `steps[].label` | string | no | — | Optional human-readable label for display. (1-80 characters) |
| `days` | integer | no | `30` | Lookback window in UTC days (1–180, default 30). |
| `conversion_window_hours` | integer | no | — | Optional maximum hours after each person's first step-1 event in the range for downstream steps to count (1–720). |
| `merge_identity` | boolean | no | `true` | Merge anonymous_id → account via identity_edges (default true). |
| `project_id` | string | no | — | Only this project_id. Defaults to the server's configured project, or every project when none is configured. (1-128 characters) |
