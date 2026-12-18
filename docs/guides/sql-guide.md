# Agent and SQL guide

Hapsu exposes two physical Apache Iceberg tables (`hapsu.events` and `hapsu.identity_edges`) directly to AI agents over **Basin SQL** — no virtual views and no hidden query rewriting beyond safety guardrails.

> [!TIP]
> **Using an AI agent?** You only need this page. At the start of a session your agent calls `get_schema` to load table columns, `context` paths, and SQL rules automatically. Use [Mandatory query rules](#mandatory-query-rules), [SQL recipes](#sql-recipes), and [Query performance, limits, and DuckDB](#query-performance-limits-and-duckdb) when writing custom SQL yourself.

## How an agent investigates a question

`hapsu-mcp` (and `hapsu tool call --name <instance>` in a terminal) provides eleven read-only tools. See the [MCP tools reference](https://kmsbernard.github.io/hapsu/reference/mcp-tools/) for every tool and parameter, and the [Tables reference](https://kmsbernard.github.io/hapsu/reference/schema/) for every column and `context` path.

Agents typically follow a four-step loop that keeps query costs low and avoids schema guessing:

1. **`get_schema`** (static, free) — loads table columns, enum meanings, `context` paths, and SQL rules.
2. **`get_status`** (5-minute cache) — checks data freshness (`latest_ingest_ts`), retention window (365 days), and quarantine/warning counts.
3. **`list_events` and `list_property_keys`** (10–15 minute cache) — finds exact `event_name` spellings, observed property types, fill rates, and the exact typed JSON getter (`json_get_str` / `int` / `float` / `bool`) to copy.
4. **`resolve_identity`, `run_sql`, or a chart tool** — pulls a user's linked IDs and timeline, runs a guarded `SELECT`, or renders an interactive view (`metric_timeseries`, `funnel`, `get_user_timeline`, `render_chart`).

When a `project_id` filter matches no rows, tools return an explicit warning (`unknown_project` on `get_status`, or `no_rows_for_project` on discovery and chart tools) pointing to `list_projects` rather than silent zeros. Newly ingested events become queryable after about **2 minutes** (60-second Pipelines roll plus commit propagation); all timestamps are **UTC**.

## Example prompts

- *"How fresh is our Hapsu data, and what were the top 15 events in `app-prod` over the last 7 days?"*
- *"Build a 30-day ordered funnel for `app-prod`: `product_viewed` (`category = 'electronics'`) → `product_added` → `order_completed`, merging anonymous and logged-in users."*
- *"Pull the last 7 days of events for `user-42` in `app-prod`, including their pre-login anonymous activity."*
- *"What were our top web landing pages and external traffic sources (referrer + `utm_source`) over the last 7 days?"*
- *"Compare gross revenue by `plan` over the last 30 days, deduplicated by `event_id`."*

## Recommended `CLAUDE.md` template

`get_schema` teaches your agent Hapsu's tables and SQL rules, not your product's business definitions. Add a short block like this to your project's `CLAUDE.md` or agent instructions:

```markdown
## Product Analytics (Hapsu MCP)
- Default `project_id`: `app-prod` (staging data is under `app-staging`).
- Call `get_schema` first in a new session, then `list_events` / `list_property_keys` before writing SQL.
- Active users: merged people (`identity_edges`) who emitted at least one of `Order Completed`, `Product Viewed`, `Feature Used`, `$screen`, or `$pageview` (`event_kind IN ('track', 'screen', 'page')`). Exclude `$identify`, `$groupidentify`, `$create_alias`, and SDK lifecycle events (`$feature_flag_called`, `Application Opened`).
- Key conversion events: `Signed Up` → `Onboarding Completed` → `Order Completed` (`properties.amount` is float USD, `properties.plan` is string).
- Prefer `format: "tsv"` on `run_sql` when returning more than ~30 rows to save context tokens.
```

---

## Mandatory query rules

Both tables live in the `hapsu` namespace (`HAPSU_NAMESPACE`), partitioned by `day(__ingest_ts)` with 365-day retention. Every column, enum value, and `context` path is documented in the [Tables reference](https://kmsbernard.github.io/hapsu/reference/schema/).

Before reading the rules, three terms used throughout:

- **Person rows:** events belonging to an individual person — rows where `distinct_id_kind IN ('user', 'anonymous', 'unknown')`. Excludes synthetic group actors (`'group'`) and shared visitor IDs (`'shared'`).
- **Shared ID:** a fixed `distinct_id` shared by many anonymous visitors — `$posthog_cookieless` (PostHog `cookieless_mode`) or `$mp_exempt` (Mixpanel `consent_mode: 'exempt'` before consent). Marked `distinct_id_kind = 'shared'`.
- **Tombstone:** a random placeholder `hapsu:erased:<16 hex>` written into `identity_edges` when one owner of a shared device is erased under GDPR, so that device's anonymous events are not reassigned to another user.

### Rule 1: Bound `__ingest_ts` on every `events` scan

Every `SELECT` reading `hapsu.events` (including CTEs and subqueries) must include a lower bound on `__ingest_ts` in its own `WHERE` clause. `run_sql` rejects queries without one.

`__ingest_ts` is the partition key (`day(__ingest_ts)`); filtering only on `occurred_at` or `received_at` scans every manifest. Because `received_at - 30 days <= occurred_at <= received_at + 5 minutes`, an analytical window `occurred_at IN [a, b)` maps safely to:

- `__ingest_ts >= a - INTERVAL '5 minutes'`
- `__ingest_ts < b + INTERVAL '30 days' + INTERVAL '10 minutes'` (omit the upper bound for "last N days" up to `now()`)

Keep both predicates: `__ingest_ts` prunes Parquet files, and `occurred_at` defines the analytical window.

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

Sample output:

| `project_id` | `events` |
|---|---|
| `app-prod` | `142890` |

### Rule 2: Key users by `(project_id, distinct_id)` and keep person rows only

Within a project, `distinct_id` is the only universal actor key. Filtering on `user_id` or `anonymous_id` alone silently drops PostHog and Mixpanel rows where those columns are `NULL`; `run_sql` warns whenever a query does so. Include `project_id` in `WHERE`, `GROUP BY`, and `JOIN` keys whenever multiple projects share an instance.

When counting, filtering, or following people, always keep **person rows only** and exclude shared IDs explicitly:

```sql
  AND distinct_id_kind IN ('user', 'anonymous', 'unknown')
  AND distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
```

- The first predicate excludes synthetic group actors (Mixpanel `/groups` and PostHog server `$groupidentify` rows marked `'group'`) and shared IDs (`'shared'`). Segment `group` rows and PostHog client `$groupidentify` rows carry a real person's `distinct_id` and keep a person kind.
- The second predicate also excludes `$posthog_cookieless` rows stored by early prereleases (`0.1.0-rc.2` and earlier) under `'anonymous'`.
- Shared-ID events count as events (such as page views), but unique users, funnels, retention, and sessions cannot be computed for them.
- `run_sql` attaches static warnings (`distinct_id_count_without_person_kinds`, `distinct_id_count_without_shared_id_exclusion`) when a `SELECT` counts `distinct_id` on `events` without these filters. These checks inspect the `SELECT`'s own `WHERE`/`ON` clauses and do not check counts over a CTE's output.
- **Backend PostHog rows:** ordinary `posthog-python` `capture()` and `set()` rows have `distinct_id_kind = 'unknown'` and `user_id = NULL`. Never filter `distinct_id_kind = 'user'` when you want all account or server events. Also note that `posthog-python` `set()` stores a `track` event named `$set` with traits in `traits` (`platform = 'server'`), so read user traits with `event_kind <> 'group'` rather than `event_kind = 'identify'`.

### Rule 3: Deduplicate `at-least-once` delivery

Retries can produce duplicate rows for the same event with different `received_at`, `occurred_at`, or `__ingest_ts`. Always deduplicate on `(project_id, event_id)` — never on `(event_id, occurred_at)`.

| Metric | Rule |
|---|---|
| Unique users (DAU/MAU, funnels, retention) | No extra deduplication needed (`COUNT(DISTINCT ...)` or `approx_distinct(...)`). |
| Event counts | Use `COUNT(DISTINCT event_id)` (exact) or `approx_distinct(event_id)` (estimate). Never `COUNT(*)`. |
| Sums and revenue | Reduce to one row per `(project_id, event_id)` first with `QUALIFY ROW_NUMBER() ... = 1` or `GROUP BY`, then `SUM(...)`. |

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

Sample output:

| `project_id` | `purchases` | `gross` |
|---|---|---|
| `app-prod` | `318` | `15896.82` |

### Rule 4: Standard identity merge (`first_edge` CTE)

To attribute pre-login anonymous events to a user's account ID, join `events` to `first_edge`:

- Keep only `edge_type IN ('identify', 'observed')` (`alias` is stored for audit only, not merged in v0).
- Skip any edge carrying a shared ID on either side (`from_id` or `to_id`).
- Drop any `from_id` that also appears as a `to_id` of an `identify`/`observed` edge (`NOT EXISTS`) to block user-to-user cycles.
- Pick the earliest link per `(project_id, from_id)` by `received_at`, ranking GDPR tombstones (`hapsu:erased:%`) first on ties, then `to_id`.
- Use `ROW_NUMBER()` — Basin SQL does not support `MIN_BY` (`HTTP 400`).

> [!CAUTION]
> **Tombstone filter order:** Always filter `to_id NOT LIKE 'hapsu:erased:%'` **after** `rn = 1`, never inside the ranking `WHERE`. Filtering tombstones before ranking would reassign a shared device's anonymous events to another user after a GDPR deletion.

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
       COALESCE(fe.to_id, e.distinct_id) AS person_id,
       COUNT(DISTINCT e.event_id) AS events
FROM hapsu.events e
LEFT JOIN first_edge fe
  ON fe.project_id = e.project_id AND fe.from_id = e.distinct_id
WHERE e.__ingest_ts >= now() - INTERVAL '7 days' - INTERVAL '5 minutes'
  AND e.occurred_at >= now() - INTERVAL '7 days'
  AND e.distinct_id_kind IN ('user', 'anonymous', 'unknown')
  AND e.distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
GROUP BY 1, 2
ORDER BY events DESC
```

### Rule 5: Two-step user timeline (7-day default)

To inspect one person's activity without scanning `identity_edges` in a join:

1. Call `resolve_identity` with `project_id` and any known `user_id` or `anonymous_id` (returns all linked IDs plus a ready-to-run `data.timeline_sql`).
2. Query `hapsu.events` with `distinct_id IN (...)` and a bounded `__ingest_ts` window:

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

### Rule 6: Typed JSON getters, unified `context`, and promoted columns

`properties`, `traits`, and `context` are JSON strings. Basin SQL requires the getter matching each value's type; a wrong getter silently returns `NULL`. Call `list_property_keys` first to inspect exact types and copy-paste getter expressions.

| Value type | Basin SQL function | Notes |
|---|---|---|
| String | `json_get_str(col, 'key', ...)` | Returns `NULL` for numbers or booleans. |
| Integer | `json_get_int(col, 'key', ...)` | Whole numbers only. |
| Float or mixed int/float | `json_get_float(col, 'key', ...)` | Use for decimals or mixed numeric keys. |
| Boolean | `json_get_bool(col, 'key', ...)` | `true` / `false`. |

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

- **Unified `context` paths:** Segment, PostHog, and Mixpanel device, OS, app, screen, library, page, and campaign metadata live in `context` on Segment paths (`os.name`, `app.version`, `device.model`, `page.url`, `campaign.source`, and Hapsu-defined keys under `hapsu.*`). Do not query `properties` for PostHog or Mixpanel `$os`, `$app_version`, `$device_model`, or `$current_url` — they moved to `context`. (Mixpanel keys without a context path, such as `$browser`, `$carrier`, and `$initial_referrer`, stay in `properties`.)
- **Prefer promoted columns:** `events` promotes 10 top-level columns (`platform`, `os_name`, `os_version`, `app_version`, `country_code`, `view_name`, `session_id`, `page_host`, `page_path`, `referrer_host`) so Parquet reads skip the JSON columns entirely. Note that server SDKs leave device columns and `country_code` as `NULL`; Segment web leaves `os_name`/`os_version` and `session_id` `NULL` by default; PostHog web `$pageview` leaves `view_name` `NULL` (group web pages by `(page_host, page_path)`).

---

## SQL recipes

Every recipe below is a complete, copy-paste Basin SQL statement (including the tombstone-safe `first_edge` CTE where identity merging is needed) that obeys all six [Mandatory query rules](#mandatory-query-rules).

### RevenueCat subscription and revenue queries

RevenueCat webhooks land with `source_protocol = 'revenuecat'`, `event_kind = 'track'`, `platform = 'server'`, and `country_code` from the store account.

- **Filter `source_protocol = 'revenuecat'` for trusted revenue:** public write keys can emit any `event_name`, but only `INGEST_WEBHOOK_REVENUECAT` can produce `source_protocol = 'revenuecat'` rows.
- **Filter `json_get_str(properties, 'environment') = 'PRODUCTION'`** to exclude sandbox purchases.
- **Deduplicate by `(project_id, event_id)` before summing `price`:** `price` is USD before commission and tax (`0` for trials, negative for refunds, `NULL` if unknown). `price_in_purchased_currency`, `currency`, `commission_percentage`, and `tax_percentage` are also in `properties`.
- **Event names:** `rc_initial_purchase_event`, `rc_trial_started_event`, `rc_renewal_event`, `rc_trial_converted_event`, `rc_cancellation_event` (refunds have `cancel_reason = 'CUSTOMER_SUPPORT'` and negative `price`), `rc_trial_cancelled_event`, `rc_non_subscription_purchase_event`, and `rc_<type_lowercase>_event` for other types (`properties.type` keeps the raw RevenueCat type). Dashboard `TEST` events are discarded.
- **Identity & attributes:** `distinct_id` uses `subscriber_attributes.$posthogUserId` when valid and non-shared (`distinct_id_kind = 'unknown'`), else `app_user_id` (`transferred_to[0]` / `redeemed_by[0]`; `$RCAnonymousID:` → `'anonymous'`, shared → `'shared'`, else `'user'`). `traits` holds flattened `subscriber_attributes` minus `$ip` and push tokens. No `identity_edges` are emitted in v0.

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

Sample output:

| `project_id` | `events` | `gross_usd` | `refunds_usd` | `net_usd` |
|---|---|---|---|---|
| `app-prod` | `184` | `2490.00` | `-49.99` | `2440.01` |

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

### Mixpanel events, profiles, and groups

Mixpanel rows carry `source_protocol = 'mixpanel'` across `/track`, `/engage` (`event_kind = 'identify'`, `platform = 'unknown'`, `sdk_name = NULL`, no edges), and `/groups` (`event_kind = 'group'`, synthetic `distinct_id_kind = 'group'`, `context.hapsu.group_type = $group_key`, `context.groupId = $group_id`). See [Mixpanel SDKs](./sdks.md#mixpanel-sdks) for endpoint mapping and `r1:` ID caveats on untimed web `/engage` and `/groups`.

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

### Active users (DAU and MAU)

Explicitly list your qualifying user-action events so SDK bookkeeping (`$feature_flag_called`, `Application Opened`, `identify`/`group`/`alias`) does not inflate active user counts:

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
-- Drop DATE_TRUNC('day', e.occurred_at) from SELECT/GROUP BY for 30-day MAU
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

Sample output:

| `project_id` | `utc_day` | `active_persons` |
|---|---|---|
| `app-prod` | `2026-12-16 00:00:00` | `1248` |
| `app-prod` | `2026-12-17 00:00:00` | `1310` |

### Client-only activity (`platform <> 'server'`)

Exclude `platform = 'server'` (backend SDKs, webhooks, and `posthog-python` `$set` calls) so users who never opened your app or site are not counted as active:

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

### Web pages and traffic sources

- Group pages by `(page_host, page_path)` rather than `context.page.path`, and filter `platform = 'web'` for browser traffic only.
- **Count page views and visitors separately:** page views include `shared`-ID events (`$posthog_cookieless`, `$mp_exempt`), while visitor counts restrict to person rows only.
- **Referrer differences:** Segment puts the previous document in `referrer_host` (often your own host on internal clicks); PostHog repeats the arrival referrer on every event in the visit. For external traffic sources, filter `e.referrer_host IS NOT NULL AND e.referrer_host <> e.page_host` and count merged persons via `first_edge` (otherwise a PostHog visitor who signs up mid-visit is counted twice). `NULL` means direct traffic or a stripped referrer.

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

Attributes each merged person's earliest conversion (`Signed Up`) to their earliest **external** web touch (`context.campaign.source` or external `referrer_host`) at or before conversion. Conversions with no preceding external touch (including signups followed by a later campaign click) report `'(none)'`:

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

### Sessions (coverage and 30-minute inferred fallback)

PostHog client SDKs send `session_id`; Segment SDKs leave it `NULL` unless you set `context.sessionId`, and Mixpanel always leaves it `NULL`. Check coverage first:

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

For client events without a stated `session_id`, infer 30-minute inactivity sessions over a short window (days, not months, to stay within Basin SQL's scan budget). Deduplicate per `(project_id, event_id)` first and partition by `COALESCE(anonymous_id, distinct_id)` so separate devices stay separate:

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

### Ordered 3-step funnel (two-scan pattern)

Scans `events` only twice — once for step 1 (reading `properties`), and a second narrow scan covering both step 2 and step 3 without reading `properties`:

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

Sample output:

| `step1` | `step2` | `step3` |
|---|---|---|
| `4820` | `1640` | `512` |

### Cohort retention (Day-1 and Day-7)

Uses the same two-scan pattern: one scan for the signup cohort, one narrow scan for qualifying return events:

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

### Account-level analysis (PostHog vs Segment)

- **PostHog:** SDKs attach active groups to every event, stored in `context.hapsu.groups`. Read `json_get_str(e.context, 'hapsu', 'groups', 'company')` in a single scan.
- **Segment:** `group()` writes a separate `event_kind = 'group'` row carrying `context.groupId`; later `track` events do not repeat it. Restrict the `memberships` CTE to `e.source_protocol = 'segment'` so PostHog `$groupidentify` rows (which update group traits rather than membership) are not mixed in. Widen the `memberships` window if users joined earlier.
- When reading *group* traits (`event_kind = 'group'`), key by `(project_id, json_get_str(context, 'groupId'))` on Segment, and include `json_get_str(context, 'hapsu', 'group_type')` on PostHog and Mixpanel.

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

Server SDK events always leave `country_code = NULL` (RevenueCat webhooks are the exception, taking country from the store account). To break down backend events by country, filter `e.platform = 'server'` before deduplicating, then `LEFT JOIN` to each merged person's client `country_code`:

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

Because Hapsu is append-only, each event's `traits` object holds only the keys sent in that call. Filter on the specific key being non-null before taking `ROW_NUMBER() = 1`:

- **Use `e.event_kind <> 'group'`** (not `event_kind = 'identify'`): `posthog-python` `set()`, PostHog `capture(..., $set={...})`, and RevenueCat subscriber attributes all write user traits on `track` rows.
- **Query the full 365-day retention window:** traits are often set once; a 30-day window drops quiet users and imported Mixpanel profile snapshots (stamped up to 30 days before snapshot day `S`; live rows with newer `occurred_at` still win).
- **`$set_once` and `$unset`:** PostHog and Mixpanel `$set_once` and `$unset` stay in `properties` (`properties.$set_once` and `properties.$unset`). Read `$set_once` with `ORDER BY occurred_at ASC`; if your app clears keys with `$unset`, compare the key's latest `traits` timestamp against the latest `$unset` timestamp.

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

## Query performance, limits, and DuckDB

### Basin SQL cost optimization

Basin SQL bills **$0.0025 per GB scanned** (10 MB minimum per query). Four engine rules keep queries fast and cheap:

1. **CTEs are inlined on every reference.** Basin SQL does not materialize CTEs: referencing a CTE over `events` three times scans `events` three times. Reference any large `events` CTE once and compute multiple steps inside one scan with `CASE` aggregates.
2. **Avoid table-reading scalar subqueries in `SELECT`.** `run_sql` rejects scalar subqueries over tables because Basin SQL executes them during planning, hiding their scan cost from `EXPLAIN`. Put each subquery in `FROM` and join them.
3. **Engine scan budget (`HTTP 422`, code `40015`) and `approx_distinct`.** Basin SQL refuses heavy plans before execution (such as `COUNT(DISTINCT ...)` over an identity-merge join, multiple `COUNT(DISTINCT ...)` expressions in one query, or long-range window functions).
   - Switch to `approx_distinct(...)` (never refused) or add a `GROUP BY`.
   - `approx_distinct` is an estimate: expect roughly 0.3–1.0% error on large groups and up to ±1 on small groups (38–177). Use exact `COUNT(DISTINCT ...)` when an exact number matters and the plan is accepted.
4. **Never split unique-user counts or funnels by month and sum them.** Summing monthly unique users double-counts people active across months, and splitting funnels misses conversions crossing month boundaries. Query the full window in one statement.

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

### MCP server guardrails and limits

| Guardrail | Default | Configurable via | Behavior |
|---|---|---|---|
| Read-only single statement | Enforced | Fixed | Rejects DDL/DML, multi-statement SQL, and table-reading scalar subqueries. |
| `__ingest_ts` lower bound | Enforced on `events` | Fixed | Rejects any `events` scan missing a syntactic `__ingest_ts` lower bound. |
| `user_id` / `anonymous_id` check | Warning | Fixed | Warns when filtered without `distinct_id`. |
| `EXPLAIN` scan-byte ceiling | `200 GB` (`~$0.50` worst case) | `MAX_SCAN_BYTES` / `--max-scan-bytes` | Sums post-pruning file sizes across all scans (upper bound since `EXPLAIN` ignores column projection); fails closed if a scan is missing. |
| Row limit | `500` (max `10,000`) | `LIMIT` / `OFFSET` | Appends `LIMIT 500` when omitted; rejects `LIMIT > 10,000`. |
| Timeout | `30` seconds | Fixed | Shared across `EXPLAIN` and execution. |

### Querying Directly with External Engines (DuckDB)

Because Hapsu stores standard **Apache Iceberg v2 (Parquet)** on R2 with **$0 egress**, you can query the exact same tables directly from DuckDB, ClickHouse, Trino, or Spark for notebooks, large exports, or BI dashboards outside MCP's 30-second / 10,000-row limits:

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

DuckDB uses standard JSON functions such as `json_extract_string` instead of Basin SQL's `json_get_str`, and still benefits from filtering on `__ingest_ts` for partition pruning.
