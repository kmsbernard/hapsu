# @hapsu/cli

CLI for deploying, upgrading, inspecting, and querying self-hosted **Hapsu** — serverless product analytics on Cloudflare Workers, Basin Pipelines, R2 (Apache Iceberg), and Remote MCP.

Hapsu accepts events from existing **Segment**, **PostHog** (legacy and Capture v1), and **Mixpanel** SDKs (React Native, Web, Python, and Node), plus **RevenueCat** webhooks, and exposes them to AI agents over Remote MCP.

**Documentation:** [kmsbernard.github.io/hapsu](https://kmsbernard.github.io/hapsu/) · [Quick Start](https://kmsbernard.github.io/hapsu/start/quick-start/) · [CLI Reference](https://kmsbernard.github.io/hapsu/reference/cli/) · [`llms.txt`](https://kmsbernard.github.io/hapsu/llms.txt)

> **No dashboard to host or maintain.** In MCP Apps-capable clients such as Claude Desktop and `claude.ai`, Hapsu draws interactive charts, funnels, and user timelines directly in the chat (`metric_timeseries`, `funnel`, `get_user_timeline`, `render_chart`).
> Other MCP clients and `hapsu tool call` get the results as structured JSON text. [Try the example prompts](https://kmsbernard.github.io/hapsu/start/connect-agent/).

## Requirements

- **Node.js `>= 22.12`** (Node 24 recommended)
- A **Cloudflare Workers Paid** account ($5/mo, includes Pipelines & Containers) with **R2** enabled and a registered `workers.dev` subdomain

No repository clone or local Docker is required.

## Quickstart

> **Public Prerelease (`@next`):** `@hapsu/cli` is published on npm as a public prerelease under the `@next` dist-tag (`npx @hapsu/cli@next init`), with its matching public `docker.io/kmsbernard/hapsu-jobs` container image. The `latest` dist-tag points to the same release candidate, so plain `npx @hapsu/cli init` installs the same version.

```bash
# Guided setup: walks through Cloudflare token creation, offers to save your
# Deploy token in your OS keychain, and provisions R2, Basin Catalog, Pipelines,
# Workers, and optional Custom Domains / Cloudflare Access
npx @hapsu/cli@next init
```

Or install globally to run the `hapsu` command directly (`hapsu status`, `hapsu upgrade`, `hapsu webhook add`, `hapsu import`, `hapsu teardown`):

```bash
npm install -g @hapsu/cli@next
hapsu init
```

`npx @hapsu/cli@next init` sends verification events (`hapsu_init_check` and `$identify`) and prints your Ingest URL, MCP URL and Write key (not a secret; shown again any time by `hapsu keys list`), the next steps (`hapsu snippets --name <instance>` prints ready-to-paste snippets for Segment, PostHog, Mixpanel, Claude Code, and Cursor), then last the one-time MCP token, the one secret to save. When you are done testing, run `npx @hapsu/cli@next teardown --name <instance>` to remove every provisioned Cloudflare resource cleanly.

## Common Commands

*(If installed globally with `npm install -g @hapsu/cli@next`, replace `npx @hapsu/cli@next` with `hapsu`.)*

### Deployment & Lifecycle

```bash
# Inspect instance health, Custom Domains, Access, webhooks, and Pipelines drop metrics
npx @hapsu/cli@next status

# Upgrade Workers without touching data, secrets, variables, or workers.dev settings
npx @hapsu/cli@next upgrade --source package

# Print the SDK and MCP connection snippets again (the MCP token stays a <MCP_TOKEN> placeholder)
npx @hapsu/cli@next snippets --name <instance>

# Attach Custom Domains later (turns workers.dev off unless --keep-workers-dev)
npx @hapsu/cli@next domains add --name <instance> --ingest events.example.com --mcp mcp.example.com

# Put Cloudflare Access in front of the MCP Custom Domain and set ACCESS_AUD
npx @hapsu/cli@next cf-access enable --name <instance> --allow @example.com

# Replace a lost or leaked MCP token with a new one, printed once (old tokens get 401 at once)
npx @hapsu/cli@next mcp-token rotate --name <instance>

# Permanently remove all Cloudflare resources for an instance
npx @hapsu/cli@next teardown --name <instance>
```

### Local Authentication

```bash
# Manage your local Cloudflare Deploy token (stored in your OS keychain by default)
npx @hapsu/cli@next auth login
npx @hapsu/cli@next auth status
npx @hapsu/cli@next auth logout
```

### Webhooks & History Import (PostHog, Mixpanel)

```bash
# Connect a RevenueCat webhook to <instance>-ingest
npx @hapsu/cli@next webhook add revenuecat

# Import historical PostHog events remotely on Cloudflare (safe to detach; re-runs resume)
npx @hapsu/cli@next import posthog --name <instance> --posthog-project <posthog-project-id>

# Import Mixpanel events and user profiles (service account in MIXPANEL_SERVICE_ACCOUNT_USERNAME/_SECRET;
# --mixpanel-region eu|in for EU or India residency, --no-profiles to skip profiles)
npx @hapsu/cli@next import mixpanel --name <instance> --mixpanel-project <mixpanel-project-id>
```

The Mixpanel importer was measured live on a Mixpanel test project and is tested offline against sanitized live recordings; the seeded-day live end-to-end import check passed on 2026-12-15 ([#246](https://github.com/kmsbernard/hapsu/issues/246)) for subsets of the event and profile rules, while other sub-clauses remain unconfirmed live, including whether Mixpanel's read-only `Consumer` role can read `/engage` profiles, `--verify` profile reconciliation, the same-day profile deduplication fix, and whether incremental `$last_seen` profile filtering is reliable. See the verification note in the [Mixpanel migration guide](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/migrating-from-mixpanel.md).

### Querying & GDPR Deletion

```bash
# List or call any of the read-only MCP tools directly from your terminal
npx @hapsu/cli@next tool list --pretty
npx @hapsu/cli@next tool call get_schema --pretty

# Queue a GDPR user deletion for the next weekly batch
npx @hapsu/cli@next queue-delete-user add <user-id> --project <project-id> --name <instance>
```

Run `npx @hapsu/cli@next --help` or `npx @hapsu/cli@next help <command>` (or `hapsu --help` if installed globally) for every flag and environment variable.

## Documentation

Read the full documentation at **[kmsbernard.github.io/hapsu](https://kmsbernard.github.io/hapsu/)** (also available for AI agents via [`llms.txt`](https://kmsbernard.github.io/hapsu/llms.txt)):

- [Quick Start](https://kmsbernard.github.io/hapsu/start/quick-start/) & [Connect Your Agent](https://kmsbernard.github.io/hapsu/start/connect-agent/) ([GitHub](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/getting-started.md))
- [Connecting SDKs (Segment, PostHog, and Mixpanel) & RevenueCat Webhooks](https://kmsbernard.github.io/hapsu/send/sdks/) ([GitHub](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/sdks.md))
- [Agent & Analyst SQL Guide](https://kmsbernard.github.io/hapsu/analyze/sql-guide/) ([GitHub](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/sql-guide.md))
- [Production Operations](https://kmsbernard.github.io/hapsu/operate/operations/) ([GitHub](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/operations.md))
- [Costs, Ingest Cap & Scaling](https://kmsbernard.github.io/hapsu/operate/costs-and-quotas/) ([GitHub](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/costs-and-quotas.md))
- [Privacy, Security, TTL & GDPR](https://kmsbernard.github.io/hapsu/operate/privacy-security-gdpr/) ([GitHub](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/privacy-security-gdpr.md))
- [Migrating from PostHog](https://kmsbernard.github.io/hapsu/operate/migrating-from-posthog/) ([GitHub](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/migrating-from-posthog.md))
- [Migrating from Mixpanel](https://kmsbernard.github.io/hapsu/operate/migrating-from-mixpanel/) ([GitHub](https://github.com/kmsbernard/hapsu/blob/main/docs/guides/migrating-from-mixpanel.md))
- Reference: [CLI](https://kmsbernard.github.io/hapsu/reference/cli/) · [MCP Tools](https://kmsbernard.github.io/hapsu/reference/mcp-tools/) · [Tables](https://kmsbernard.github.io/hapsu/reference/schema/)

## Security & License

Never paste Cloudflare tokens, R2 keys, write keys, or MCP tokens into public issues or logs. To report a security vulnerability privately, see [SECURITY.md](https://github.com/kmsbernard/hapsu/blob/main/SECURITY.md).

Licensed under the [MIT License](./LICENSE).
