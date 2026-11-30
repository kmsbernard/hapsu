# Getting Started & Lifecycle

> **Pre-v0 Draft.** This guide documents the current implementation ahead of the v0 release gates (G1/G2). Items marked **`TODO(G1)`** or **`TODO(G2)`** will be finalized once validation gates and npm publishing complete.

This guide covers deploying Hapsu into your Cloudflare account, configuring API tokens, connecting MCP clients, upgrading Workers, checking deployment health, and tearing everything down.

**Related guides:** [SDK integration](./sdks.md) · [Agent SQL guide](./sql-guide.md) · [Costs & spend bounds](./costs-and-quotas.md) · [Privacy, security & GDPR](./privacy-security-gdpr.md)

---

## 1. Prerequisites

- A **Cloudflare Workers Paid** account ($5/month).
- **R2** enabled on the account (requires a payment method on file).
- **Node.js >= 22.12** (Node 24 recommended; see `.nvmrc`).
- If deploying from a repository checkout before npm publishing: **pnpm 10** and **Docker** (only needed when building the `hapsu-cleanup` container image locally).

> **Note on running the CLI (pre-release):** Until `hapsu` is published to npm in M3, build the CLI from a repo checkout and invoke it with Node:
>
> ```bash
> pnpm install
> pnpm --filter hapsu build
> alias hapsu="node packages/cli/dist/hapsu.js"
> ```
>
> After the v0 npm release, replace `hapsu` below with `npx hapsu`. <!-- TODO(M3): switch examples to `npx hapsu` after npm publish and container image registry release -->

---

## 2. Cloudflare API Tokens & Permissions

Hapsu separates credentials by blast radius. Tokens are read **only from environment variables**, never CLI flags, and are never written to repository files or logs.

| Environment variable | Required for | Stored in Workers? | Minimum Cloudflare permissions |
|---|---|---|---|
| `CLOUDFLARE_API_TOKEN` (or `CF_API_TOKEN`) | `cf init`, `cf upgrade`, `cf status`, `cf teardown` | **No** (CLI / Wrangler only) | **Account:** Workers Scripts Edit, Workers R2 Storage Edit, Workers R2 Data Catalog (Basin Catalog) Edit, Pipelines Edit, Containers Edit |
| `HAPSU_DATA_TOKEN` | `cf init` (unless `--single-token`) | Yes (`sinks`, Basin Catalog maintenance, `hapsu-cleanup`) | **R2 Admin Read & Write** (created under *R2 > Manage R2 API Tokens*) with Basin Catalog write |
| `HAPSU_SQL_TOKEN` | Optional (recommended for production) | Yes (`hapsu-mcp`) | **Basin SQL Read**, **Basin Catalog Read**, and R2 storage access. Defaults to `HAPSU_DATA_TOKEN` if unset. |
| `HAPSU_ANALYTICS_TOKEN` | Optional (`cf status` Pipelines drop metrics) | **No** (CLI only) | **Account > Account Analytics > Read**. Defaults to `CLOUDFLARE_API_TOKEN` if unset. |
| `CLOUDFLARE_ACCOUNT_ID` (or `CF_ACCOUNT_ID`) | Optional | — | Needed only if your deploy token can access more than one Cloudflare account (can also be passed via `--account-id`). |

### Key security properties

- **`hapsu-ingest` holds zero Cloudflare API tokens.** The public collector Worker only receives `INGEST_WRITE_KEYS` and Cloudflare Pipelines bindings. Even a full compromise of `hapsu-ingest` cannot read R2 or run Basin SQL.
- **Account Analytics Read (`cf status`):** If neither `HAPSU_ANALYTICS_TOKEN` nor your deploy token has `Account > Account Analytics > Read`, `hapsu cf status` explicitly prints `unavailable` for Pipelines drop metrics rather than misreporting `0` drops.
- **Quick staging shortcut (`--single-token`):** For disposable test instances, you can pass `--single-token` to `cf init` to reuse `CLOUDFLARE_API_TOKEN` as both the data and SQL token. For production, create dedicated `HAPSU_DATA_TOKEN` and `HAPSU_SQL_TOKEN` credentials.

---

## 3. Provisioning with `hapsu cf init`

One command provisions the full stack in your Cloudflare account:

1. An R2 bucket with Basin Catalog enabled (automatic binpacking compaction ON, snapshot expiration `1d`).
2. Two Basin Pipelines sets (`events` and `identity_edges` streams, sinks, and pipelines).
3. Three Workers:
   - `<instance>-ingest` (public collector + `WriteKeyQuota` Durable Object + Rate Limiting bindings)
   - `<instance>-mcp` (private remote MCP server)
   - `<instance>-cleanup` (private Worker with no public URL; weekly TTL & GDPR Workflows + Containers)
4. Post-deploy verification: `/healthz` checks, sending one verification event (`hapsu_cf_init_check`) through ingest with the newly generated write key, and an authenticated MCP `tools/list` call.

### Instance naming (pre-G2 policy)

Until the operational stream schema freeze (gate G2), `hapsu cf` only creates and deletes disposable instances matching:

```text
hapsu-<label>-<6 random lowercase alphanumeric chars>   # e.g. hapsu-prod-k3x9qa
```

`<label>` is 1–12 lowercase letters or digits. Every resource created by `cf init` derives from the instance name so multiple instances can safely coexist in one account, and `cf teardown` refuses any non-matching name.

<!-- TODO(G2): document production instance naming policy once operational streams are frozen at G2 -->

### Preview and deploy

```bash
export CLOUDFLARE_API_TOKEN="<deploy-token>"
export HAPSU_DATA_TOKEN="<r2-admin-token>"
export HAPSU_SQL_TOKEN="<basin-sql-read-token>"         # optional; defaults to HAPSU_DATA_TOKEN
export HAPSU_ANALYTICS_TOKEN="<analytics-read-token>"   # optional; defaults to CLOUDFLARE_API_TOKEN

# 1. Inspect the plan without changing anything
hapsu cf init --label demo --dry-run

# 2. Provision the instance (typically under 5 minutes)
hapsu cf init --label demo --project app-prod
```

<!-- TODO(G2): add PoC 4 measured end-to-end provisioning time and prerequisite step count -->

`cf init` is idempotent: if a network error interrupts a step, re-run with `--name <instance>` to resume without recreating existing resources.

At the end of a successful `cf init`, Hapsu prints:
- The `ingest` URL and `mcp` URL (`https://<instance>-mcp.<subdomain>.workers.dev/mcp`).
- **Once only:** the generated initial write key and MCP Bearer token, along with copy-paste snippets for Segment, PostHog, `curl`, Claude Code, and Cursor. Save both credentials immediately.

### Useful `cf init` options

| Option | Default | Description |
|---|---|---|
| `--name <instance>` | auto-generated | Create or resume a specific instance name. |
| `--label <label>` | `cf` | Generate `hapsu-<label>-<6 chars>`. Cannot be combined with `--name`. |
| `--project <id>` | `default` | `project_id` mapped to the initial write key (1–64 chars: `A-Z`, `a-z`, `0-9`, `.`, `_`, `-`). |
| `--quota-daily <size>` | `100GB` | Per-write-key UTC daily output byte cap (decimal `B`/`KB`/`MB`/`GB`/`TB`; worst case ~$6/day at default). See [Costs & spend bounds](./costs-and-quotas.md). |
| `--quota-hourly <size>` | `12GB` | Per-write-key UTC hourly output byte cap. |
| `--single-token` | off | Reuse `CLOUDFLARE_API_TOKEN` as data and SQL token. |
| `--source package\|repo` | auto | Deploy bundled package assets (`package`) or a local checkout (`repo` / `--repo <path>`). Override the packaged cleanup container image with `HAPSU_CLEANUP_IMAGE`. |
| `--verify-timeout <s>` | `120` | Seconds to wait for newly deployed Workers to answer verification checks (`0`–`3600`). |
| `--teardown-on-failure` | off | Automatically delete the entire instance if any init step fails (intended for CI). |
| `--dry-run` / `--json` | off | Preview changes or output machine-readable JSON on stdout (progress stays on stderr). |

---

## 4. Connecting MCP Clients

`hapsu-mcp` serves a stateless **Streamable HTTP** MCP endpoint at `/mcp`. Every route except `GET /healthz` requires authentication.

### Bearer token authentication (default)

`cf init` sets the `MCP_AUTH_TOKENS` Worker secret to a generated Bearer token.

**Claude Code:**

```bash
claude mcp add --transport http hapsu "https://<mcp-host>/mcp" \
  --header "Authorization: Bearer <mcp-token>"
```

**Cursor & other `mcp.json` clients:**

```json
{
  "mcpServers": {
    "hapsu": {
      "url": "https://<mcp-host>/mcp",
      "headers": {
        "Authorization": "Bearer <mcp-token>"
      }
    }
  }
}
```

**Local stdio-only MCP clients (via `mcp-remote`):**

```json
{
  "mcpServers": {
    "hapsu": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://<mcp-host>/mcp",
        "--header",
        "Authorization: Bearer <mcp-token>"
      ]
    }
  }
}
```

**Zero-downtime Bearer token rotation:** `MCP_AUTH_TOKENS` accepts multiple tokens separated by commas or whitespace (each must be at least 32 characters; shorter tokens are ignored, and an empty secret fails closed). Add the new token alongside the old one, update clients, then remove the old token:

```bash
wrangler secret put MCP_AUTH_TOKENS --name <instance>-mcp
# Paste: <new-token>,<old-token>
```

### Optional: Cloudflare Access authentication

To protect `hapsu-mcp` with Cloudflare Access (recommended for shared team access or web connectors without distributing static Bearer tokens):

1. Attach a custom domain to `<instance>-mcp` (or enable Worker-level Access).
2. Create a Cloudflare Access application for that hostname and copy its **Application Audience (AUD)** tag.
3. Set the plain Worker variable `ACCESS_AUD` on `<instance>-mcp` to that AUD tag (via Cloudflare Dashboard or Wrangler).

When `ACCESS_AUD` is set, `hapsu-mcp` reads Cloudflare's runtime-verified `ctx.access.aud` (never trusting raw `Cf-Access-*` request headers) and accepts requests authenticated for that audience without a Bearer token.

> **Note:** OAuth (`OAuthResourceServer`) is out of scope for v0; use Bearer tokens or Cloudflare Access.

### Terminal access (`hapsu tool`)

You can invoke all six MCP tools directly from a terminal through the same `ToolRegistry`, SQL guard, and `EXPLAIN` scan-byte ceiling used by the Worker:

```bash
export BASIN_SQL_TOKEN="<basin-sql-read-token>"
export CLOUDFLARE_ACCOUNT_ID="<account-id>"
export HAPSU_BUCKET="<instance>"

hapsu tool list --pretty
hapsu tool call get_schema --pretty                  # offline, no credentials required
hapsu tool call get_status --pretty
hapsu tool call list_events '{"days": 7}' --pretty
hapsu tool call run_sql '{"sql": "SELECT event_name, COUNT(DISTINCT event_id) AS n FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '\''7 days'\'' GROUP BY 1 ORDER BY 2 DESC"}' --pretty
```

---

## 5. Custom Domains & Metadata Caching

Attaching custom domains to `<instance>-ingest` (e.g. `events.example.com`) and `<instance>-mcp` (e.g. `mcp.example.com`) is strongly recommended for production:

- **Stable SDK endpoint:** Your mobile apps keep the same ingest hostname even if you swap instances.
- **Workers Cache API activation:** `hapsu-mcp` caches metadata tool responses (`get_status` 5 min, `resolve_identity` 5 min, `list_events` 10 min, `list_property_keys` 15 min) via the Cloudflare Workers Cache API. **The Workers Cache API is inactive on `*.workers.dev` hostnames** and only caches per Cloudflare data center on custom domains. Without a custom domain, tools still work normally (each metadata query scans ~10 MB, under $0.0001).

<!-- TODO(G2): add PoC 4 measured custom-domain warm cache latency (target p95 < 50ms) -->

---

## 6. Upgrading an Existing Deployment

Redeploy updated Worker code without touching R2 buckets, Pipelines, secrets, or existing variables:

```bash
export CLOUDFLARE_API_TOKEN="<deploy-token>"

# Preview what will be redeployed
hapsu cf upgrade --name <instance> --dry-run

# Upgrade all three Workers (ingest, mcp, cleanup)
hapsu cf upgrade --name <instance>

# Or upgrade a single Worker
hapsu cf upgrade --name <instance> --only ingest
```

### What `cf upgrade` preserves

- All existing Worker **Secrets** (`INGEST_WRITE_KEYS`, `MCP_AUTH_TOKENS`, `BASIN_SQL_TOKEN`, `HAPSU_CATALOG_TOKEN`, etc.).
- All existing plain **Variables** (`QUOTA_DAILY_BYTES`, `QUOTA_HOURLY_BYTES`, `MAX_SCAN_BYTES`, `HAPSU_NAMESPACE`, `ACCESS_AUD`, `DEFAULT_PROJECT_ID`, etc.). If a new Hapsu release changes a default variable value, apply it explicitly in the Cloudflare Dashboard or via Wrangler if you want the new default.
- After each deploy, `cf upgrade` checks the active deployment and probes `/healthz` on public Workers. If your Workers sit behind custom domains or Cloudflare Access where `workers.dev` is disabled, pass `--skip-verify`.

> **Schema immutability:** Basin Pipelines stream schemas cannot be modified in place after creation. `cf upgrade` updates Worker code only; stream schema changes require a new stream/instance.
>
> **`cf upgrade` checks both stream schemas before deploying any Worker.** It compares the remote fields with the schema files of the selected checkout or npm package, including column names, types and required flags. Missing, extra or changed fields stop the upgrade with a description of the differences. An unreadable or unsupported schema also stops the upgrade. This check applies to `--dry-run`, every `--only` target and `--skip-verify`; there is no bypass. Field order does not matter, and omitted `required: false` and an explicit `sql_name` equal to the field name are treated as equivalent.
>
> **Instances with the old 27-column `events` schema cannot receive the new 30-column release in place.** Use deployment assets that match the existing schema, or create a fresh instance with `cf init` and plan the data transition. `cf upgrade` does not migrate existing data or delete the old instance. Retire it with `cf teardown` only when its data and pending work are no longer needed.

---

## 7. Checking Status & Observability

### `hapsu cf status`

Inspect every resource belonging to an instance and fetch Basin Pipelines drop metrics from Cloudflare's GraphQL Analytics API:

```bash
export CLOUDFLARE_API_TOKEN="<deploy-token>"
# Optional if deploy token lacks Account Analytics Read:
export HAPSU_ANALYTICS_TOKEN="<analytics-read-token>"

hapsu cf status --name <instance>                # last 24 hours (default)
hapsu cf status --name <instance> --hours 168    # up to 720 hours (30 days)
hapsu cf status --name <instance> --json
```

`cf status` checks:
- R2 bucket, Basin Catalog, compaction & snapshot expiration (`1d`) settings.
- Both streams, sinks, and pipelines (`events`, `identity_edges`).
- All three Workers and both cleanup Workflows.
- **Pipelines drop metrics** (`pipelinesOperatorAdaptiveGroups` + `pipelinesUserErrorsAdaptiveGroups`): `records_in`, `decode_errors`, `dropped`, and per-`errorFamily/errorType` breakdown.

### Runtime signals

| Signal | Where | Purpose |
|---|---|---|
| `GET /healthz` | `hapsu-ingest`, `hapsu-mcp` | Unauthenticated liveness probe (`{"ok":true,"service":"..."}`). `hapsu-cleanup` has no public URL (`workers_dev: false`). |
| `ingest.quarantine_sample` | `hapsu-ingest` Workers Logs (warn level) | Primary indicator for rejected/invalid events. Emitted on the first occurrence of every `(stage, stream, reason)` per isolate and at `QUARANTINE_SAMPLE_RATE` (default `0.1`, set `0` to disable, `1` for every request) thereafter. Contains stage, stream, reason, schema column/issue codes, counts, `project_id`, and a non-secret 32-hex SHA-256 `key_id` — **never** payload values, event names, user IDs, write keys, or IPs. |
| `get_status` tool | `hapsu-mcp` / `hapsu tool call` | Data freshness (latest `__ingest_ts` and `received_at`), 365-day TTL retention window, and approximate event counts. |
| Pipelines drop metrics | `hapsu cf status` | Catches any unexpected silent drops in Basin Pipelines (should stay `0` because `hapsu-ingest` pre-validates every record before `send()`). |

---

## 8. Tearing Down an Instance

`hapsu cf teardown` permanently deletes every resource belonging to an instance: container applications, Workers (including their Durable Object namespaces), Workflows, registry images, pipelines, sinks, streams, Iceberg tables, **every object in the R2 bucket**, and the R2 bucket itself, then re-lists the account to confirm nothing remains.

> **Warning:** Teardown deletes all collected event data and cannot be undone.

```bash
# Preview everything that would be deleted
hapsu cf teardown --name <instance> --dry-run

# Interactive teardown (prompts you to type the instance name)
hapsu cf teardown --name <instance>

# Non-interactive teardown (for CI / scripts)
hapsu cf teardown --name <instance> --yes
```
