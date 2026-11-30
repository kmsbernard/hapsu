# Hapsu (합수)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/brand/hapsu-logo-dark.svg">
  <img src="./assets/brand/hapsu-logo.svg" alt="" width="320">
</picture>

Hapsu is an open-source, serverless, self-hosted event collector that agents analyze over **remote MCP**.
Cloudflare Workers adapters receive events from Segment and PostHog SDKs, store them in one canonical schema on Cloudflare Basin (Apache Iceberg on R2), and query them with Basin SQL.

Hapsu (합수, 合水) is Korean for the point where several streams merge into one. The name comes from the design: several SDK protocols flow into one canonical event schema.

> **Status: pre-release (v0 validation in progress).** The collector, remote MCP server, weekly TTL/GDPR cleanup job, and `hapsu` CLI are implemented and passing automated tests. Final live-account validation gates (PoC 2–5, G1/G2) are underway ahead of the v0 npm and container-image release. See the [work plan](./docs/work-plan.md) for current gate status.

## Why

- We need a self-hosted event collector to replace PostHog, but not a dashboard for people to look at. The main consumer of the data is an agent.
- Existing alternatives either need heavy components to operate, such as Kafka, ClickHouse, and Postgres, or are built around a dashboard.
- Hapsu aims to run in your own Cloudflare account with no stateful server, database, or backup to manage.

## What it does

| Area | v0 scope |
|---|---|
| Ingestion | Segment and PostHog protocol adapters. React Native, web (posthog-js, analytics.js), and Python backend SDKs connect without changes. |
| Storage | Two Iceberg tables in a canonical event schema: `events` (30 columns) and `identity_edges` (9 columns) |
| Identity merging | Records the anonymous ID → account ID link at `identify` time in `identity_edges`. |
| Querying | Six remote MCP (Streamable HTTP) tools: `get_schema`, `get_status`, `list_events`, `list_property_keys`, `resolve_identity`, `run_sql` |
| Retention | 365-day TTL and a weekly GDPR user deletion batch |

Out of scope: web dashboards, feature flags, session replay, surveys, CDP routing, historical backfill, group analytics, and multi-tenant security isolation.

## Architecture

Four Cloudflare managed services run all the time, plus one cleanup job that runs weekly.

```text
[Client SDKs / servers]
        │ HTTPS
        ▼
hapsu-ingest (public Worker, stateless)
  adapters (Segment + PostHog) → schema pre-validation
        │
        ▼
Basin Pipelines ×2 (60-second minimum roll)
        │
        ▼
R2 + Basin Catalog (Apache Iceberg)
  ├─ events
  └─ identity_edges
        ▲                         ▲
        │ read-only               │ weekly cron
hapsu-mcp (private Worker)     hapsu-cleanup
  remote MCP + Basin SQL         365-day TTL drop + GDPR deletion
```

- **Ingestion and querying are separate.** `hapsu-ingest` and `hapsu-mcp` deploy as separate Workers on separate hosts with separate tokens. The public ingestion endpoint never holds the R2 Admin token.
- **Agents query the two real tables directly.** There are no virtual views or `UNION ALL` boundaries.
- **The data format is standard Apache Iceberg.** R2 has no egress fees, so you can query the data directly from DuckDB, ClickHouse, or Spark, or move it elsewhere.

## Trade-offs to know

v0 accepts these constraints to stay simple.

- **Ingestion lag is about 2 minutes.** Sub-second real-time queries are not supported.
- **Delivery is `at-least-once`.** Funnels and retention based on unique users stay accurate. For event counts, use `COUNT(DISTINCT event_id)`. For sums such as revenue, reduce to one row per `event_id` before adding.
- **Filter users by `distinct_id`.** Filtering by `user_id` or `anonymous_id` alone can miss PostHog rows.
- **It is tied to Cloudflare.** Vendor-neutral on-premises deployment is not a goal.
- **Billing is pay-as-you-go with no Cloudflare platform spending cap.** `hapsu-ingest` enforces a per-write-key byte quota via a Durable Object (`WriteKeyQuota`, default 100 GB/day ≈ $6/day worst case per key) and `hapsu-mcp` enforces a per-query `EXPLAIN` scan ceiling (default 200 GB ≈ $0.50 worst case). Estimated steady-state cost is about $6/month for 10M events and $15–$44/month for 100M events *(pending PoC 5 live billing reconciliation)*.

## Deployment (pre-release)

Until `hapsu` is published to npm in M3, build and run the CLI from a repository checkout (Node >= 22.12, pnpm 10):

```bash
pnpm install
pnpm --filter hapsu build

node packages/cli/dist/hapsu.js cf init --label demo --project app-prod
node packages/cli/dist/hapsu.js cf status --name <instance>
node packages/cli/dist/hapsu.js cf upgrade --name <instance>
node packages/cli/dist/hapsu.js queue-delete-user <user-id> --project app-prod
node packages/cli/dist/hapsu.js tool call get_schema --pretty
node packages/cli/dist/hapsu.js cf teardown --name <instance>
```

Prerequisites: a Cloudflare Workers Paid account ($5/month), R2 enabled, a deploy API token, and an R2 Admin Read & Write API token. See [Getting started & lifecycle](./docs/guides/getting-started.md) for the exact token permissions matrix.

## Documentation

### Self-hosting guides (English, pre-v0 draft — follow in order)

1. [Getting started (Quickstart)](./docs/guides/getting-started.md): prerequisites, Cloudflare token setup, `cf init`, test event, and connecting Claude Code, Cursor, or `hapsu tool`.
2. [Connecting SDKs](./docs/guides/sdks.md): pinned setup for Segment (React Native `2.24.x`, Web `@segment/analytics-next`, Python `2.4.x`) and PostHog (React Native `4.x`, Web `posthog-js`, Python `7.x` V0), migration & instrumentation best practices, normalization rules, payload limits, and error retry matrix.
3. [Agent & analyst SQL guide](./docs/guides/sql-guide.md): agent workflow & `CLAUDE.md` template, MCP tool reference, canonical schema, ready-to-run SQL recipes (DAU/MAU, funnels, retention, web traffic, sessions, revenue, timelines), Basin SQL cost optimization, and DuckDB direct access.
4. [Production operations](./docs/guides/operations.md): production hardening (Custom Domains → Cloudflare Access + Service Token / MCP Server Portal → disabling `workers.dev`), `cf upgrade` & CI/CD, credential rotation runbook, `cf status` & cleanup observability, troubleshooting FAQ, and `cf teardown`.
5. [Costs, spend bounds & scaling](./docs/guides/costs-and-quotas.md): monthly cost model, `WriteKeyQuota` DO formulas & Data Studio SQL, `EXPLAIN` spend-bound ceiling, and v1+ scale triggers.
6. [Privacy, security, TTL & GDPR](./docs/guides/privacy-security-gdpr.md): privacy variables (`PRIVACY_*`), IP/Geo policy, PII hygiene, Worker isolation, 365-day TTL, and the `queue-delete-user` GDPR deletion runbook.

### Project design & validation (Korean)

- [docs/hapsu-project-brief.md](./docs/hapsu-project-brief.md): the project brief (full schema, adapter specs, cost simulation, and validation gates).
- [docs/work-plan.md](./docs/work-plan.md): the work plan (task breakdown, dependencies, and G1/G2 gate criteria).

## License

MIT
