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

# Queue a GDPR user deletion for the next weekly batch
npx hapsu queue-delete-user --bucket <instance> --user-id <id>

# Invoke any of the 10 MCP tools directly from your terminal
npx hapsu tool list
npx hapsu tool call get_schema --pretty

# Permanently remove all Cloudflare resources for an instance
npx hapsu teardown --name <instance>
```

## Documentation

Full guides (getting started, SDK setup, agent SQL guide, production operations, costs & quotas, privacy & GDPR) live in the Hapsu repository under `docs/guides/`.

## License

[MIT](./LICENSE)
