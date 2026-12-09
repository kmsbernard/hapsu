# Hapsu (합수)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/brand/hapsu-logo-dark.svg">
  <img src="./assets/brand/hapsu-logo.svg" alt="Hapsu" width="320">
</picture>

**Serverless, self-hosted product analytics built for AI agents.**

Hapsu receives events from existing **Segment**, **PostHog**, and **Mixpanel** SDKs on Cloudflare Workers, stores them in one canonical **Apache Iceberg** schema on Cloudflare Basin (R2), and exposes them to AI agents over **remote MCP** (Streamable HTTP) backed by Basin SQL.

*Hapsu (합수, 合水) is Korean for the confluence where streams merge into one — multiple SDK protocols flowing into a single canonical event schema.*

[Getting Started](./docs/guides/getting-started.md) · [Connecting SDKs](./docs/guides/sdks.md) · [Agent & SQL Guide](./docs/guides/sql-guide.md) · [Production Operations](./docs/guides/operations.md) · [Costs & Quotas](./docs/guides/costs-and-quotas.md) · [Privacy & GDPR](./docs/guides/privacy-security-gdpr.md) · [Migrating from PostHog](./docs/guides/migrating-from-posthog.md)

> [!NOTE]
> **Pre-release (G2 complete; preparing v0 M3 release).** The collector (Segment, PostHog legacy v0 and Capture v1, Mixpanel `/track` / `/engage` / `/groups`, and RevenueCat webhook), remote MCP server, weekly TTL/GDPR cleanup job, and guided `hapsu` CLI are implemented and passing automated tests. PoC 1–5, architecture gate G1, and schema/cost gate G2 (2026-12-09) are complete; single-form instance naming (`#57`), and the v0 npm/container-image release (`#107`) remain ahead of M3. See the [issue tracker](https://github.com/kmsbernard/hapsu/issues) for current status.

---

## Why Hapsu

- **Built for agents, not dashboards.** Instead of maintaining a human BI frontend, your team queries product data directly from Claude Code, Cursor, or any MCP client.
- **Zero stateful infrastructure.** No Kafka, ClickHouse, Postgres, or backups to run — everything runs serverless inside your own Cloudflare account.
- **Drop-in SDK compatibility.** Point existing Segment, PostHog, or Mixpanel SDKs (React Native, Web, Python) at your ingest URL without rewriting instrumentation.
- **No data lock-in.** Events live as standard Apache Iceberg (Parquet) in R2 with **$0 egress**, ready for DuckDB, ClickHouse, Trino, or Spark at any time.

---

## What it does (v0)

| Area | Scope |
|---|---|
| **Ingestion** | Protocol-compatible Segment, PostHog, and Mixpanel adapters for React Native (`@segment/analytics-react-native` 2.24.x, `posthog-react-native` 4.x and 5.x, `mixpanel-react-native` 4.x, tested 4.1.0), Web (`@segment/analytics-next`, `posthog-js`, `mixpanel-browser` 2.87.0), Python (`segment-analytics-python` 2.4.x, `posthog` 7.x and 8.x, `mixpanel` 5.6.0), and Node (`posthog-node` 6.x), plus a RevenueCat webhook adapter (`POST /webhooks/revenuecat`). Mixpanel `/track`, `/engage`, and `/groups` are all stored as rows. Standalone `mixpanel-swift` and `mixpanel-android` apps are supported and covered by the React Native native-mode checks (brief amendment 13). PostHog Expo Go is out of v0. |
| **Storage** | Two canonical Apache Iceberg tables on R2 + Basin Catalog: `events` (30 columns + `__ingest_ts`) and `identity_edges` (9 columns + `__ingest_ts`). |
| **Identity merging** | Captures anonymous → account links at `identify` time in `identity_edges` for cross-login funnels, retention, and user timelines. |
| **Agent querying** | Ten read-only remote MCP (Streamable HTTP) tools: six core tools (`get_schema`, `get_status`, `list_events`, `list_property_keys`, `resolve_identity`, `run_sql`) and four MCP Apps tools (`render_chart`, `get_user_timeline`, `metric_timeseries`, `funnel`). |
| **Retention & GDPR** | Weekly automated 365-day metadata-only TTL drop and batched copy-on-write GDPR user deletion (with shared-device tombstone protection). |
| **Spend bounds** | Per-write-key Durable Object byte quota (`WriteKeyQuota`, default 100 GB/day) on ingest and per-query `EXPLAIN` scan ceiling (default 200 GB) on MCP. |

**Out of scope:** web dashboards, feature flags, session replay, surveys, CDP routing, historical backfill from sources other than PostHog, group analytics, and multi-tenant security isolation.

---

## Architecture

Four Cloudflare managed services run continuously, plus one private `hapsu-jobs` Worker triggered weekly.

```text
[Mobile / Web / Backend SDKs]
              │ HTTPS
              ▼
  hapsu-ingest (public Worker, stateless)
    Segment + PostHog + Mixpanel adapters → schema pre-validation → WriteKeyQuota DO
              │
              ▼
  Basin Pipelines ×2 (60-second roll)
              │
              ▼
  R2 + Basin Catalog (Apache Iceberg v2)
    ├─ events
    └─ identity_edges
        ▲                             ▲
        │ read-only                   │ weekly schedule (Sun 18:37 UTC)
  hapsu-mcp (private Worker)     hapsu-jobs (no public URL)
    remote MCP + Basin SQL         365-day TTL drop → GDPR batch delete
```

- **Strict credential isolation.** `hapsu-ingest`, `hapsu-mcp`, and `hapsu-jobs` deploy as separate Workers with separate tokens. The public ingest Worker holds **zero Cloudflare API tokens** (only `INGEST_WRITE_KEYS`).
- **Two real tables, no magic views.** Agents inspect and query `events` and `identity_edges` directly with explicit SQL guardrails.
- **Standard Apache Iceberg on R2.** Zero egress fees mean you can attach DuckDB or any Iceberg engine directly whenever you outgrow MCP queries.

---

## Quickstart (pre-release)

**Prerequisites:** Cloudflare Workers Paid account ($5/mo), R2 enabled, a registered `workers.dev` subdomain, Node.js `>= 22.12`, pnpm 10, and Docker (until the v0 npm package and container image ship in M3).

### 1. Build the CLI and provision your stack

```bash
pnpm install
pnpm --filter hapsu build

export CLOUDFLARE_API_TOKEN="<deploy-token>"
export HAPSU_DATA_TOKEN="<r2-admin-token>"

# Provision R2, Basin Catalog, Pipelines, and all 3 Workers (~5 min)
node packages/cli/dist/hapsu.js init --label demo --project app-prod
```

*(Once M3 `#107` publishes the `hapsu` npm package and `hapsu-jobs` container image, replace the local checkout/build steps with `npx hapsu init --label demo --project app-prod`.)*

`hapsu init` prints your **Ingest URL**, **MCP URL**, and one-time **Write key** + **MCP token**, and sends one verification event (`hapsu_init_check`).

### 2. Point your SDK at Hapsu

```js
// PostHog Web (posthog-js)
posthog.init("<WRITE_KEY>", { api_host: "https://<ingest-host>" });
// PostHog React Native (posthog-react-native)
new PostHog("<WRITE_KEY>", { host: "https://<ingest-host>" });
```

```python
# PostHog Python (posthog)
Posthog("<WRITE_KEY>", host="https://<ingest-host>")
```

```ts
// Segment React Native
createClient({ writeKey: "<WRITE_KEY>", proxy: "https://<ingest-host>/v1", cdnProxy: "https://<ingest-host>/v1", useSegmentEndpoints: true });
```

```js
// Mixpanel Web (mixpanel-browser)
mixpanel.init("<WRITE_KEY>", { api_host: "https://<ingest-host>" });
// Mixpanel React Native (mixpanel-react-native): pass serverURL at init, no trailing slash
await mixpanel.init(false, {}, "https://<ingest-host>", false);
```

```python
# Mixpanel Python (mixpanel): api_host is a bare hostname, no scheme
Mixpanel("<WRITE_KEY>", consumer=BufferedConsumer(api_host="<ingest-host>"))
```

The full per-SDK setup, including pinned versions and retry caveats, is in [Connecting SDKs](./docs/guides/sdks.md).

### 3. Connect your AI agent and ask a question

```bash
claude mcp add --transport http hapsu "https://<mcp-host>/mcp" \
  --header "Authorization: Bearer <mcp-token>"
```

Wait ~2 minutes for Basin Pipelines to commit, then ask Claude Code or Cursor:
*"Check Hapsu status and list the events we've received today."*

See [Getting started](./docs/guides/getting-started.md) for the exact token permissions table, Cursor/`mcp-remote` configs, and terminal `hapsu tool` usage.

---

## Trade-offs to know

v0 accepts these constraints to stay lean and serverless:

- **~2-minute ingestion lag.** Basin Pipelines rolls every 60 s plus commit propagation; sub-second real-time analytics is out of scope.
- **`at-least-once` delivery.** Unique-user metrics (DAU, funnels, retention) stay accurate; use `COUNT(DISTINCT event_id)` for event counts and deduplicate per `(project_id, event_id)` before summing revenue.
- **Always key users by `distinct_id`.** Filtering by `user_id` or `anonymous_id` alone can miss PostHog rows.
- **Cloudflare-native.** Built specifically on Workers, Durable Objects, Workflows, Containers, and Basin; vendor-neutral on-prem deployment is not a goal.
- **Pay-as-you-go with no Cloudflare platform spending cap.** Hapsu bounds spend per write key (`WriteKeyQuota` DO, default 100 GB/day ≈ `$6/day` worst case) and per query (`EXPLAIN` ceiling, default 200 GB ≈ `$0.50` worst case). Confirmed G2 modeled monthly cost at the six-month midpoint is **$5.51/month** at 10M events, **$8.07–$14.71/month** at 50M events, and **$17.86–$32.65/month** at 100M events. Those dollar amounts are Cloudflare list prices applied to measured inputs from `poc/5/report.json` (adopted 2026-12-08, confirmed at G2 on 2026-12-09); the 1-week PoC 5 run stayed inside the free allowances and billed `$0`, so no invoice confirms the amounts.

---

## Documentation

### Self-hosting guides (follow in order)

| Step | Guide | What it covers |
|---|---|---|
| **1** | [Getting started (Quickstart)](./docs/guides/getting-started.md) | Prerequisites, Cloudflare token setup, `hapsu init`, test events, and connecting Claude Code, Cursor, or `hapsu tool`. |
| **2** | [Connecting SDKs](./docs/guides/sdks.md) | Pinned setup for Segment, PostHog, and Mixpanel (RN, Web, Python). Also covers instrumentation, the verification loop, normalization, limits, and the retry matrix. |
| **3** | [Agent & analyst SQL guide](./docs/guides/sql-guide.md) | AI agent workflow & `CLAUDE.md` template, MCP tool reference, schema, recipes (DAU/MAU, funnels, retention, web traffic, sessions, revenue, timelines), Basin SQL cost optimization, and DuckDB direct queries. |
| **4** | [Production operations](./docs/guides/operations.md) | Production hardening (Custom Domains → Cloudflare Access + Service Token / MCP Portal → disabling `workers.dev`), `hapsu upgrade` & CI/CD, credential rotation runbook, `hapsu status` & cleanup monitoring, troubleshooting FAQ, and `hapsu teardown`. |
| **5** | [Costs, spend bounds & scaling](./docs/guides/costs-and-quotas.md) | Monthly cost model, `WriteKeyQuota` DO formulas & Data Studio SQL, `EXPLAIN` ceiling, and v1+ scale triggers. |
| **6** | [Privacy, security, TTL & GDPR](./docs/guides/privacy-security-gdpr.md) | Privacy variables (`PRIVACY_*`), IP/Geo policy, PII hygiene, Worker isolation, 365-day TTL, and the `queue-delete-user` GDPR runbook. |
| **7** | [Migrating from PostHog](./docs/guides/migrating-from-posthog.md) | Remote historical backfill (`hapsu import posthog`), zero-loss SDK cutover, weekly incremental imports, remote `--verify`, and `--cleanup-secret`. |

### Project design & validation

- [docs/hapsu-project-brief.md](./docs/hapsu-project-brief.md) — what Hapsu is, goals and non-goals, architecture, and the decisions made so far.
- [docs/spec/](./docs/spec/) — the detailed contracts: adapters, canonical schema, storage and jobs, MCP tools, deployment, cost and validation gates, PostHog import.
- [issue tracking](docs/issue-tracking.md) — open tasks, the G2 gate, and open decisions.
- [docs/completed-work.md](./docs/completed-work.md) — finished tasks, gate records, and PoC measurements.

---

## License

[MIT](./LICENSE)
