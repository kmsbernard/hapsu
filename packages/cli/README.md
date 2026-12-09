# hapsu

CLI for deploying, upgrading, inspecting, and querying self-hosted **Hapsu** — serverless product analytics on Cloudflare Workers, Basin Pipelines, R2 (Apache Iceberg), and Remote MCP.

## Requirements

- Node.js `>= 22.12` (Node 24 recommended)
- A Cloudflare Workers Paid account with R2 enabled and a registered `workers.dev` subdomain

## Usage

```bash
# Guided setup: creates R2 bucket, Basin Catalog, Pipelines, and Workers,
# plus optional Custom Domains and Cloudflare Access (offers to save your Deploy token in your OS keychain)
npx hapsu init

# Manage local Cloudflare Deploy token authentication (OS keychain by default)
npx hapsu auth status
npx hapsu auth login
npx hapsu auth logout

# Check instance health, Custom Domains, Access, and Pipelines drop metrics (--name auto-discovered)
npx hapsu status

# Upgrade Workers without touching data, secrets, variables, or workers.dev settings
npx hapsu upgrade --source package

# Configure a RevenueCat webhook secret on <instance>-ingest
npx hapsu webhook add revenuecat

# Import PostHog history remotely on Cloudflare (safe to detach; re-runs resume)
npx hapsu import posthog --name <instance> --posthog-project <posthog-project-id>

# Queue a GDPR user deletion for the next weekly batch (--bucket is your data bucket, named after the instance)
npx hapsu queue-delete-user <user-id> --project <project-id> --bucket <instance>

# Invoke any of the 10 MCP tools directly from your terminal
npx hapsu tool list
npx hapsu tool call get_schema --pretty

# Permanently remove all Cloudflare resources for an instance
npx hapsu teardown --name <instance>
```

## Documentation

Hapsu accepts events from existing **Segment**, **PostHog**, and **Mixpanel** SDKs (React Native, web, and Python). `npx hapsu init` prints copy-paste setup snippets for each.

Full guides live in the Hapsu repository:

- [Getting started](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/getting-started.md)
- [Connecting SDKs (Segment, PostHog, and Mixpanel)](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/sdks.md)
- [Agent SQL guide](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/sql-guide.md)
- [Production operations](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/operations.md)
- [Costs & quotas](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/costs-and-quotas.md)
- [Privacy, security & GDPR](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/privacy-security-gdpr.md)
- [Migrating from PostHog](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/migrating-from-posthog.md)

## License

[MIT](./LICENSE)
