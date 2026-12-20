<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/brand/hapsu-logo-dark.svg">
  <img src="./assets/brand/hapsu-logo.svg" alt="Hapsu" width="320">
</picture>

**Serverless, self-hosted product analytics built for AI agents.**

[Docs](https://kmsbernard.github.io/hapsu/) · [Quick start](https://kmsbernard.github.io/hapsu/start/quick-start/) · [SDKs](https://kmsbernard.github.io/hapsu/send/sdks/) · [MCP tools](https://kmsbernard.github.io/hapsu/reference/mcp-tools/) · [Costs](https://kmsbernard.github.io/hapsu/operate/costs-and-quotas/)

[![npm version](https://img.shields.io/npm/v/%40hapsu%2Fcli)](https://www.npmjs.com/package/@hapsu/cli) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Hapsu receives events from Segment, PostHog, and Mixpanel SDKs — plus RevenueCat webhooks — on Cloudflare Workers and stores them in Apache Iceberg tables on Cloudflare R2 (Basin). AI agents query those tables over Remote MCP backed by Basin SQL from Claude Code, Cursor, or any MCP client. There is no standalone dashboard: in [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) clients, Hapsu draws [interactive charts, funnels, and user timelines](https://kmsbernard.github.io/hapsu/analyze/visualizations/) right in the chat.

<!-- Demo screenshot placeholder (assets/demo/hapsu-mcp-demo.png):
<p align="center">
  <img src="./assets/demo/hapsu-mcp-demo.png" alt="Querying Hapsu from Claude Desktop with interactive MCP Apps charts" width="800">
</p>
-->

## Features

- **Charts in the chat.** Four [MCP Apps](https://kmsbernard.github.io/hapsu/analyze/visualizations/) views show time series, funnels, timelines, and custom SQL charts. Verified in Claude Desktop and `claude.ai`. Clients without MCP Apps get JSON.
- **Zero always-on servers.** Deploys on Cloudflare Workers, Pipelines, R2, Workflows, and Containers — no Kafka, ClickHouse, or Postgres to run.
- **Drop-in SDK compatibility.** Point existing Segment, PostHog, or Mixpanel SDKs — and RevenueCat webhooks — at your ingest URL without rewriting calls.
- **Open Iceberg tables, $0 egress.** Events and identity links live as Apache Iceberg v2 Parquet files in R2, readable by [DuckDB](https://kmsbernard.github.io/hapsu/analyze/cost-and-duckdb/) or any Iceberg engine.
- **Retention, GDPR, and imports built in.** Weekly 365-day TTL drops, batched [GDPR deletion](https://kmsbernard.github.io/hapsu/operate/gdpr-deletion/), and remote imports from [PostHog](https://kmsbernard.github.io/hapsu/operate/migrating-from-posthog/) and [Mixpanel](https://kmsbernard.github.io/hapsu/operate/migrating-from-mixpanel/).
- **Isolated Workers and usage limits.** Ingest, MCP, and jobs have separate credentials. Hapsu limits ingest per write key and bytes scanned per query.

## Quick start

Requires Node.js 22.12+ (Node 24 recommended) and a Cloudflare Workers Paid account ($5/mo) with R2 enabled and a `workers.dev` subdomain — no repo clone or local Docker.

```bash
npx @hapsu/cli init
```

- **[Connect an SDK](https://kmsbernard.github.io/hapsu/send/sdks/)** using your ingest URL and write key. For [RevenueCat](https://kmsbernard.github.io/hapsu/send/revenuecat/), use the webhook URL and Authorization header from `hapsu webhook add revenuecat`.
- **[Connect your agent](https://kmsbernard.github.io/hapsu/start/connect-agent/)** with the MCP URL and bearer token in Claude Code, Cursor, or `claude.ai`. For Claude Desktop's custom connector, set up Cloudflare Access Managed OAuth on a custom domain.

## Works with

Segment, PostHog, Mixpanel, and RevenueCat — see [Supported SDK versions](https://kmsbernard.github.io/hapsu/send/supported-versions/).

## How it works

```text
SDKs & Webhooks ─▶ hapsu-ingest (public Worker, no R2 token)
                         │
                         ▼
                 Basin Pipelines ×2 (60s roll)
                         │
                         ▼
                 R2 + Basin Catalog (events, identity_edges)
                   ▲                        ▲
                   │ read-only              │ weekly + on-demand
             hapsu-mcp (Remote MCP)   hapsu-jobs (TTL, GDPR, imports)
```

Three separate Workers with isolated credentials share two Apache Iceberg v2 tables ([architecture and trade-offs](https://kmsbernard.github.io/hapsu/start/how-it-works/)).

## Good to know

- **~2-minute ingestion lag:** Basin Pipelines rolls files every 60 seconds, so new events appear after about 2 minutes.
- **Cloudflare only:** runs on Cloudflare Workers, Durable Objects, Pipelines, R2, Workflows, and Containers, not other clouds or on-premises.
- **No dashboard:** charts, funnels, and user timelines render in the chat through [MCP Apps](https://kmsbernard.github.io/hapsu/analyze/visualizations/) instead of a web UI.
- **Cost** — modeled monthly cost starts at $5.52 for 10M events. See [Costs & quotas](https://kmsbernard.github.io/hapsu/operate/costs-and-quotas/) for assumptions and usage limits.

## More

- **Docs:** [kmsbernard.github.io/hapsu](https://kmsbernard.github.io/hapsu/) and [`llms.txt`](https://kmsbernard.github.io/hapsu/llms.txt).
- **Contributing:** [CONTRIBUTING.md](./CONTRIBUTING.md) (local setup, specs, harness checks, PR workflow).
- **Security:** report vulnerabilities privately per [SECURITY.md](./SECURITY.md).
- **License:** [MIT](./LICENSE).

---

*Hapsu (合水) is Korean for the confluence where streams merge into one.*
