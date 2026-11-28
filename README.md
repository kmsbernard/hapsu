# Hapsu (합수)

Hapsu is an open-source, serverless, self-hosted event collector that agents analyze over **remote MCP**.
Cloudflare Workers adapters receive events from Segment and PostHog SDKs, store them in one canonical schema on Cloudflare Basin (Apache Iceberg on R2), and query them with Basin SQL.

Hapsu (합수, 合水) is Korean for the point where several streams merge into one. The name comes from the design: several SDK protocols flow into one canonical event schema.

> **Status: design and validation.** The collector and the MCP server are not implemented yet.
> The CLI commands and tools described below are the planned design. The validation gates and task breakdown are in the [work plan](./docs/work-plan.md).

## Why

- We need a self-hosted event collector to replace PostHog, but not a dashboard for people to look at. The main consumer of the data is an agent.
- Existing alternatives either need heavy components to operate, such as Kafka, ClickHouse, and Postgres, or are built around a dashboard.
- Hapsu aims to run in your own Cloudflare account with no stateful server, database, or backup to manage.

## What it does

| Area | v0 scope |
|---|---|
| Ingestion | Segment and PostHog protocol adapters. React Native apps and Python backend SDKs connect without changes. |
| Storage | Two Iceberg tables in a canonical event schema: `events` (27 columns) and `identity_edges` (9 columns) |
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
- **Billing is pay-as-you-go with no spending cap.** The estimate is about $6 a month for 10 million events and about $15 to $44 for 100 million. These figures are estimates.

## Running the Day 0 smoke test

[`day0-smoke/`](./day0-smoke/) creates temporary resources in a Cloudflare account, checks the nine items, and removes everything afterward. It needs a Workers Paid account and an API token with R2 Admin and Basin permissions.

```bash
export CF_API_TOKEN="<token with R2 Storage Admin Read & Write + Basin Pipelines/Catalog/SQL permissions>"
./day0-smoke/run_day0.sh
```

Exit codes, the verdict contract, and partial-run options are in [day0-smoke/README.md](./day0-smoke/README.md) (Korean).

## Planned deployment

These commands are not implemented yet.

```bash
npx hapsu cf init                    # create the R2 bucket, Basin Catalog, and two Pipelines; deploy both Workers
npx hapsu cf teardown                # remove everything
npx hapsu queue-delete-user <id>     # queue a GDPR deletion request
```

Prerequisites: a Cloudflare Workers Paid account ($5/month), R2 enabled, and an R2 Admin Read & Write API token.

## Documents

Both documents are written in Korean.

- [docs/hapsu-project-brief.md](./docs/hapsu-project-brief.md): the project brief. It has the full schema, adapter specs, cost simulation, and validation gates.
- [docs/work-plan.md](./docs/work-plan.md): the work plan. It has the task breakdown, dependencies, and gates.

## License

MIT
