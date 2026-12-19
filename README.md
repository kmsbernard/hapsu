# Hapsu

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/brand/hapsu-logo-dark.svg">
  <img src="./assets/brand/hapsu-logo.svg" alt="Hapsu" width="320">
</picture>

**Serverless, self-hosted product analytics built for AI agents.**

Hapsu receives events from existing **Segment**, **PostHog**, and **Mixpanel** SDKs — plus **RevenueCat** webhooks — on Cloudflare Workers, stores them in one canonical **Apache Iceberg** schema on Cloudflare R2 (Basin), and exposes them to AI agents over **Remote MCP** (Streamable HTTP) backed by Basin SQL.

**There is no web dashboard to host or maintain.** In clients that support [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview), Hapsu draws [interactive charts, funnels, and user timelines](#visualizations-without-a-dashboard) directly in the chat.

*Hapsu (合水) is Korean for the confluence where streams merge into one — multiple SDK protocols flowing into a single canonical event schema.*

**[Documentation](https://kmsbernard.github.io/hapsu/)** ([`llms.txt`](https://kmsbernard.github.io/hapsu/llms.txt)) · [Getting Started](./docs/guides/getting-started.md) · [Connecting SDKs](./docs/guides/sdks.md) · [Agent & SQL Guide](./docs/guides/sql-guide.md) · [Production Operations](./docs/guides/operations.md) · [Costs & Quotas](./docs/guides/costs-and-quotas.md) · [Privacy & GDPR](./docs/guides/privacy-security-gdpr.md) · [Migrating from PostHog](./docs/guides/migrating-from-posthog.md) · [Migrating from Mixpanel](./docs/guides/migrating-from-mixpanel.md)

<!-- TODO(demo): Replace this placeholder with a screenshot or GIF of Claude Desktop or claude.ai querying Hapsu and rendering MCP Apps charts (funnel / metric_timeseries / get_user_timeline).
<p align="center">
  <img src="./assets/demo/hapsu-mcp-demo.png" alt="Querying Hapsu from Claude Desktop with interactive MCP Apps charts" width="800">
</p>
-->

> [!NOTE]
> **Public Prerelease (`@next`):** [`@hapsu/cli`](https://www.npmjs.com/package/@hapsu/cli) is available on npm under the **`next`** dist-tag, with its matching versioned public `docker.io/kmsbernard/hapsu-jobs` container image on Docker Hub. Try Hapsu with `npx @hapsu/cli@next init` — no repository clone or local Docker required. See [5-Minute Quickstart](#5-minute-quickstart) for details.

---

## Why Hapsu

- **Built for agents, with no dashboard to host.** Ask questions from Claude Code, Cursor, or any MCP client instead of maintaining a BI frontend. When a picture helps, Hapsu [draws it in the chat](#visualizations-without-a-dashboard).
- **Zero stateful infrastructure.** No Kafka, ClickHouse, Postgres, or database backups to run — everything deploys serverless into your own Cloudflare account in minutes.
- **Drop-in SDK compatibility.** Point existing Segment, PostHog, or Mixpanel SDKs (React Native, Web, Python, Node) — and RevenueCat webhooks — at your ingest URL without rewriting instrumentation.
- **No data lock-in.** Events live as standard **Apache Iceberg v2 (Parquet)** tables in R2 with **$0 egress**, ready for DuckDB, ClickHouse, Trino, or Spark at any time.

---

## Visualizations Without a Dashboard

Hapsu intentionally ships no standalone dashboard. Instead, `hapsu-mcp` serves one self-contained viewer over the same authenticated MCP connection. When your agent calls one of these four tools, an MCP Apps-capable client shows the result as an interactive view in the conversation:

| Tool | What you see | What you can do in the view |
|---|---|---|
| `metric_timeseries` | Active users, event volume, or RevenueCat revenue over time, optionally broken down by platform, country, OS, app version, or event name | Change the time range or interval, focus one series, stack event or revenue breakdowns |
| `funnel` | Ordered 2- or 3-step conversion funnel with the drop-off between steps | Change the time range, which reruns the funnel |
| `get_user_timeline` | One person's events, newest first, including linked anonymous activity | Change the time range, search and filter, expand an event to inspect its properties and context, load older events |
| `render_chart` | A chart of your own SQL query: `line`, `bar`, `stacked_bar`, `area`, `heatmap`, `table`, or `kpi` | For plotted charts, hover for exact values and switch to a data table. To change the query, ask your agent |

- **Verified clients:** all four views were tested live in **Claude Desktop** and **`claude.ai`**. Other MCP Apps clients have not been tested. See [how to connect them](./docs/guides/getting-started.md#see-charts-funnels-and-timelines-in-the-chat).
- **Numbers you can check:** every view built from a Basin query has an **SQL** button that shows the exact query it ran.
- **Everywhere else:** MCP clients without MCP Apps support, and `hapsu tool call` in a terminal, get the tool results as structured JSON text.

See [example prompts](./docs/guides/getting-started.md#see-charts-funnels-and-timelines-in-the-chat) for each view.

---

## 5-Minute Quickstart

**Prerequisites:** **Node.js `>= 22.12`** (Node 24 recommended) and a Cloudflare **Workers Paid** account ($5/mo, includes Pipelines & Containers) with **R2** enabled and a `workers.dev` subdomain. No repository clone or local Docker required.

> [!TIP]
> **Prerelease (`@next`):** [`@hapsu/cli`](https://www.npmjs.com/package/@hapsu/cli) is published as a **public prerelease** on npm under the `@next` dist-tag (`npx @hapsu/cli@next init`), with its matching public `docker.io/kmsbernard/hapsu-jobs` container image. The `latest` dist-tag points to the same release candidate, so plain `npx @hapsu/cli init` installs the same version.

### 1. Run the guided setup

```bash
# Interactive setup: opens pre-filled Cloudflare token links, saves your deploy token
# in your OS keychain, and provisions R2, Basin Catalog, Pipelines, and all 3 Workers (~5 min)
npx @hapsu/cli@next init
```

Or install globally to use the `hapsu` command directly (`hapsu status`, `hapsu upgrade`, `hapsu keys`, `hapsu webhook add`, `hapsu import`, `hapsu teardown`):

```bash
npm install -g @hapsu/cli@next
hapsu init
```

`hapsu init` sends verification events (`hapsu_init_check` and `$identify`) and prints your **Ingest URL**, **MCP URL**, the next steps (`hapsu snippets --name <instance>` prints ready-to-paste SDK/client snippets), then your **Write key** and one-time **MCP token**. To remove every provisioned Cloudflare resource cleanly when you are done testing, run `npx @hapsu/cli@next teardown --name <instance>` (or `hapsu teardown --name <instance>`).

<details>
<summary>Non-interactive / CI setup (using environment variables)</summary>

```bash
export CLOUDFLARE_API_TOKEN="<deploy-token>"
export HAPSU_DATA_TOKEN="<r2-admin-token>"

npx @hapsu/cli@next init --label demo --project app-prod --yes
```

See [Getting Started](./docs/guides/getting-started.md#cloudflare-api-tokens) for the exact Cloudflare token permissions table.

</details>

### 2. Point your SDK (or webhook) at Hapsu

```js
// PostHog Web (posthog-js) — or React Native: new PostHog("<WRITE_KEY>", { host: "https://<ingest-host>" })
posthog.init("<WRITE_KEY>", { api_host: "https://<ingest-host>" });

// Mixpanel Web (mixpanel-browser) — or RN: await mixpanel.init(false, {}, "https://<ingest-host>", false)
mixpanel.init("<WRITE_KEY>", { api_host: "https://<ingest-host>" });
```

```ts
// Segment React Native (@segment/analytics-react-native 2.24.x)
createClient({
  writeKey: "<WRITE_KEY>",
  proxy: "https://<ingest-host>/v1",
  cdnProxy: "https://<ingest-host>/v1",
  useSegmentEndpoints: true,
});
```

<details>
<summary>Python SDKs &amp; RevenueCat webhook snippets</summary>

```python
# PostHog Python (posthog 7.x / 8.x)
Posthog("<WRITE_KEY>", host="https://<ingest-host>")

# Mixpanel Python (mixpanel): api_host is a bare hostname, no scheme
Mixpanel("<WRITE_KEY>", consumer=BufferedConsumer(api_host="<ingest-host>"))
```

```bash
# RevenueCat webhook (generates a dedicated webhook token and prints setup details)
npx @hapsu/cli@next webhook add revenuecat --name hapsu-demo --project app-prod
```

</details>

Full per-SDK setup, pinned versions, Node/Segment Web snippets, and retry caveats are in [Connecting SDKs & Webhooks](./docs/guides/sdks.md).

### 3. Connect your AI agent and run your first query

```bash
claude mcp add --transport http hapsu "https://<mcp-host>/mcp" \
  --header "Authorization: Bearer <mcp-token>"
```

Wait ~2 minutes for Basin Pipelines to flush, then ask Claude Code or Cursor:

> *"Check Hapsu status and list the events we've received today."*

See [Getting Started](./docs/guides/getting-started.md) for Cursor / `mcp-remote` configs, Custom Domains, and terminal `hapsu tool` usage.

---

## Supported Sources & Capabilities

### Ingestion Sources

| Source | Supported SDKs / Endpoints | Notes |
|---|---|---|
| **Segment** | `@segment/analytics-react-native` `2.24.x` (iOS & Android), `@segment/analytics-next` (Web), `segment-analytics-python` `2.4.x` | Also accepts `POST /v1/import` (`analytics-ruby`, `analytics-java`, `Analytics.NET`, classic `analytics-android`). Expo Go not supported. |
| **PostHog (Legacy & Capture v1)** | `posthog-react-native` `4.x` & `5.x` (iOS & Android), `posthog-js` (Web), `posthog` `7.x` & `8.x` (Python), `posthog-node` `6.x` | Supports both legacy (`/batch/`, `/capture/`, `/e/`) and Capture v1 (`/i/v1/analytics/events`, `/i/v1/ai/events`). Current server and React Native SDKs send Capture v1; the V0 `/batch/` path is kept for older SDK versions (`posthog` 7.x, `posthog-react-native` 4.x and earlier). Expo Go is not supported. |
| **Mixpanel** | `mixpanel-react-native` `4.x` (iOS native, Android native, & pure-JS / Expo Go), `mixpanel-browser` `2.87.x` (Web), `mixpanel` `5.6.x` (Python) | Stores `/track`, `/engage`, and `/groups` as rows. Standalone `mixpanel-swift` and `mixpanel-android` apps are also supported. |
| **RevenueCat** | Webhook (`POST /webhooks/revenuecat`) | Authenticated by a dedicated webhook secret (`INGEST_WEBHOOK_REVENUECAT`) + optional HMAC-SHA256 signature verification. |

### Platform Capabilities

| Area | Capabilities |
|---|---|
| **Canonical storage** | Two Apache Iceberg v2 tables on R2 + Basin Catalog: `events` (30 columns + `__ingest_ts`) and `identity_edges` (9 columns + `__ingest_ts`). |
| **Identity merging** | Records anonymous → account links at `identify` time in `identity_edges` for cross-login funnels, retention, and user timelines. |
| **Remote MCP (11 tools)** | Six core read-only tools (`get_schema`, `get_status`, `list_events`, `list_property_keys`, `resolve_identity`, `run_sql`), `list_projects`, plus four tools with [interactive MCP Apps views](#visualizations-without-a-dashboard) (`metric_timeseries`, `funnel`, `get_user_timeline`, `render_chart`). |
| **Retention & GDPR** | Weekly automated 365-day metadata-only TTL drop and batched copy-on-write GDPR user deletion (with shared-device tombstone protection). |
| **PostHog migration** | Remote-only historical backfill (`hapsu import posthog`) running inside Cloudflare Workflows & Containers with incremental watermarks and count verification. |
| **Mixpanel migration** | `hapsu import mixpanel` imports raw events and a user profile snapshot (`--no-profiles` to skip) on the same remote pipeline, for US, EU and India residency. Measured live on a Mixpanel test project and tested offline against sanitized live recordings; the live end-to-end import checks on a seeded day passed on 2026-12-15 ([#246](https://github.com/kmsbernard/hapsu/issues/246)). |
| **Ingest cap** | Per-write-key ingest cap in a Durable Object (`WriteKeyQuota`, default 100 GB/day) on ingest and per-query `EXPLAIN` scan ceiling (default 200 GB) on MCP. |

**Not included:** standalone web dashboards, feature flags, session replay, surveys, CDP routing, historical imports from sources other than PostHog and Mixpanel, group analytics, and multi-tenant security isolation between projects.

---

## Architecture

Four Cloudflare managed services run continuously, plus one private `hapsu-jobs` Worker with no public URL.

```text
[Mobile / Web / Backend SDKs + RevenueCat Webhooks]
                      │ HTTPS
                      ▼
  hapsu-ingest (public Worker, stateless)
    Segment + PostHog + Mixpanel + RevenueCat adapters
    → schema pre-validation → WriteKeyQuota DO
                      │
                      ▼
  Basin Pipelines ×2 (60-second roll)
                      │
                      ▼
  R2 + Basin Catalog (Apache Iceberg v2)
    ├─ events
    └─ identity_edges
        ▲                                     ▲
        │ read-only                           │ weekly (Sun 18:37 UTC) + on-demand import
  hapsu-mcp (private Worker)            hapsu-jobs (no public URL)
    Remote MCP + Basin SQL                365-day TTL drop · GDPR batch delete · PostHog/Mixpanel import
```

- **Strict credential isolation.** `hapsu-ingest`, `hapsu-mcp`, and `hapsu-jobs` deploy as separate Workers with separate credentials. The public ingest Worker holds **zero Cloudflare API tokens** (only its public write keys, the `INGEST_WRITE_KEYS` variable managed with `hapsu keys`, and optional webhook secrets).
- **Two real tables, no hidden views.** Agents inspect and query `events` and `identity_edges` directly with explicit SQL guardrails.
- **Open Iceberg format on R2.** Zero egress fees mean you can attach DuckDB or any Iceberg engine directly whenever you outgrow MCP queries.

---

## Trade-offs & Cost Expectations

Hapsu stays lean and serverless by making a few explicit trade-offs:

- **~2-minute ingestion lag.** Basin Pipelines rolls files every 60 seconds plus commit propagation, so sub-second real-time analytics is not supported.
- **At-least-once delivery.** Unique-user metrics (DAU, funnels, retention) stay accurate; use `COUNT(DISTINCT event_id)` for event counts and deduplicate per `(project_id, event_id)` before summing revenue.
- **One canonical event schema across SDKs.** Events from Segment, PostHog, Mixpanel, and RevenueCat land in the same two tables, keyed by `distinct_id` (see [Query rules](./docs/guides/sql-guide.md#mandatory-query-rules)).
- **Cloudflare-native.** Built specifically on Workers, Durable Objects, Workflows, Containers, and Basin; it does not run on other clouds or on-premises.
- **Pay-as-you-go with no Cloudflare platform spending cap.** Hapsu caps ingest per write key (default 100 GB/day = `$10/day` worst case at Pipelines' `$0.10/GB` combined sink + SQL transform rate) and per query (default 200 GB ≈ `$0.50` worst case). The partial modeled monthly cost at the six-month midpoint (including Pipelines SQL transform — Cloudflare's Pipelines pricing page states "Any query currently counts as a transform", `$0.04/GB` after 50 GB/month — and Cloudflare's 2027 `$0.0185/GB-month` R2 storage rate, excluding automatic R2 Data Catalog compaction and GDPR rewrites) is **$5.52/month** at 10M events, **$8.23–$19.30/month** at 50M events, and **$19.21–$43.86/month** at 100M events. Those figures apply Cloudflare list prices to measured event sizes and Parquet compression from benchmark validation; a 1-week live test stayed within Cloudflare's free allowances (`$0` billed), so no invoice confirms the modeled amounts (including the transform line). See [Costs & Quotas](./docs/guides/costs-and-quotas.md) for the full breakdown and automatic compaction pricing.

---

## Documentation

Browse the live documentation site at **[kmsbernard.github.io/hapsu](https://kmsbernard.github.io/hapsu/)** — including searchable guides, generated [CLI](https://kmsbernard.github.io/hapsu/reference/cli/), [MCP tools](https://kmsbernard.github.io/hapsu/reference/mcp-tools/), and [table schema](https://kmsbernard.github.io/hapsu/reference/schema/) references, plus agent-readable [`llms.txt`](https://kmsbernard.github.io/hapsu/llms.txt).

### Self-Hosting Guides (Recommended Order)

| Step | Guide | What it covers |
|---|---|---|
| **1** | [Getting Started](./docs/guides/getting-started.md) | Prerequisites, Cloudflare token setup, `hapsu init`, sending test events, and connecting Claude Code, Cursor, or `hapsu tool`. |
| **2** | [Connecting SDKs & Webhooks](./docs/guides/sdks.md) | Pinned setup for Segment, PostHog (legacy & Capture v1), Mixpanel (RN, Web, Python, Node), and RevenueCat webhooks, plus instrumentation best practices, normalization, limits, and retry behavior. |
| **3** | [Agent & Analyst SQL Guide](./docs/guides/sql-guide.md) | AI agent workflow & `CLAUDE.md` template, MCP tool reference, canonical schema, production SQL recipes (DAU/MAU, funnels, retention, web traffic, attribution, sessions, revenue), Basin SQL cost optimization, and DuckDB queries. |
| **4** | [Production Operations](./docs/guides/operations.md) | Custom Domains, Cloudflare Access + Service Tokens / MCP Portal, disabling `workers.dev`, `hapsu upgrade` & CI/CD, zero-downtime credential rotation, `hapsu status`, troubleshooting, and `hapsu teardown`. |
| **5** | [Costs, Ingest Cap & Scaling](./docs/guides/costs-and-quotas.md) | Rough monthly cost, unit prices, per-key ingest cap and per-query scan cap, Data Studio SQL, and scaling limits. |
| **6** | [Privacy, Security, TTL & GDPR](./docs/guides/privacy-security-gdpr.md) | Privacy variables (`PRIVACY_*`), IP/Geo policy, PII hygiene, Worker isolation, 365-day TTL, and the `queue-delete-user` GDPR runbook. |
| **7** | [Migrating from PostHog](./docs/guides/migrating-from-posthog.md) | Remote historical backfill (`hapsu import posthog`), zero-loss SDK cutover, incremental imports, remote `--verify`, and credential cleanup. |
| **8** | [Migrating from Mixpanel](./docs/guides/migrating-from-mixpanel.md) | `hapsu import mixpanel`: Service Account setup, EU/IN residency, pre-2023 project timezones, user profiles (`--no-profiles`), cutover with `--to`, and GDPR ordering. |

### Contributing, Security & Architecture Specs

- [CONTRIBUTING.md](./CONTRIBUTING.md) — local dev setup, running checks, repo layout, and pull request workflow.
- [SECURITY.md](./SECURITY.md) — reporting vulnerabilities privately and handling credentials safely.
- [docs/hapsu-project-brief.md](./docs/hapsu-project-brief.md) — product overview, goals, non-goals, and architecture decision history.
- [docs/spec/](./docs/spec/) — normative specifications for adapters, canonical schema, storage/jobs, MCP tools, deployment, cost/validation, and PostHog import.
- [harness/README.md](./harness/README.md) — protocol verification harness and analysis quality checks for contributors.

---

## License

[MIT](./LICENSE)
