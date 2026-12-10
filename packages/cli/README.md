# @hapsu/cli

CLI for deploying, upgrading, inspecting, and querying self-hosted **Hapsu** — serverless product analytics on Cloudflare Workers, Basin Pipelines, R2 (Apache Iceberg), and Remote MCP.

Hapsu accepts events from existing **Segment**, **PostHog** (legacy and Capture v1), and **Mixpanel** SDKs (React Native, Web, Python, and Node), plus **RevenueCat** webhooks, and exposes them to AI agents over Remote MCP.

> **No dashboard to host or maintain.** In MCP Apps-capable clients such as Claude Desktop and `claude.ai`, Hapsu draws interactive charts, funnels, and user timelines directly in the chat (`metric_timeseries`, `funnel`, `get_user_timeline`, `render_chart`).
> Other MCP clients and `hapsu tool call` get the results as structured JSON text. [Try the example prompts](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/getting-started.md).

## Requirements

- **Node.js `>= 22.12`** (Node 24 recommended)
- A **Cloudflare Workers Paid** account ($5/mo) with **R2** enabled and a registered `workers.dev` subdomain

## Quickstart

```bash
# Guided setup: walks through Cloudflare token creation, offers to save your
# Deploy token in your OS keychain, and provisions R2, Basin Catalog, Pipelines,
# Workers, and optional Custom Domains / Cloudflare Access
npx @hapsu/cli init
```

`npx @hapsu/cli init` prints your Ingest URL, MCP URL, one-time Write key and MCP token, and ready-to-paste setup snippets for Segment, PostHog, Mixpanel, Claude Code, and Cursor.

## Common Commands

### Deployment & Lifecycle

```bash
# Inspect instance health, Custom Domains, Access, webhooks, and Pipelines drop metrics
npx @hapsu/cli status

# Upgrade Workers without touching data, secrets, variables, or workers.dev settings
npx @hapsu/cli upgrade --source package

# Permanently remove all Cloudflare resources for an instance
npx @hapsu/cli teardown --name <instance>
```

### Local Authentication

```bash
# Manage your local Cloudflare Deploy token (stored in your OS keychain by default)
npx @hapsu/cli auth login
npx @hapsu/cli auth status
npx @hapsu/cli auth logout
```

### Webhooks & PostHog History Import

```bash
# Connect a RevenueCat webhook to <instance>-ingest
npx @hapsu/cli webhook add revenuecat

# Import historical PostHog events remotely on Cloudflare (safe to detach; re-runs resume)
npx @hapsu/cli import posthog --name <instance> --posthog-project <posthog-project-id>
```

### Querying & GDPR Deletion

```bash
# List or call any of the 10 read-only MCP tools directly from your terminal
npx @hapsu/cli tool list --pretty
npx @hapsu/cli tool call get_schema --pretty

# Queue a GDPR user deletion for the next weekly batch (--bucket is your instance name)
npx @hapsu/cli queue-delete-user <user-id> --project <project-id> --bucket <instance>
```

Run `npx @hapsu/cli --help` or `npx @hapsu/cli help <command>` for every flag and environment variable.

## Documentation

Full self-hosting guides live in the Hapsu repository:

- [Getting Started](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/getting-started.md)
- [Connecting SDKs (Segment, PostHog, and Mixpanel) & RevenueCat Webhooks](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/sdks.md)
- [Agent & Analyst SQL Guide](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/sql-guide.md)
- [Production Operations](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/operations.md)
- [Costs, Spend Bounds & Scaling](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/costs-and-quotas.md)
- [Privacy, Security, TTL & GDPR](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/privacy-security-gdpr.md)
- [Migrating from PostHog](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/migrating-from-posthog.md)

## Security & License

Never paste Cloudflare tokens, R2 keys, write keys, or MCP tokens into public issues or logs. To report a security vulnerability privately, see [SECURITY.md](https://github.com/kmsbernard/hapsu/blob/main/SECURITY.md).

Licensed under the [MIT License](./LICENSE).
