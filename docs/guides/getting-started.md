# Quick start

Deploy Hapsu into your Cloudflare account (~5 minutes to provision; ~10 minutes end-to-end including prerequisites, ~2 minutes of ingestion lag, and your first query).

## Prerequisites

- **Node.js 22.12 or later** (Node 24 recommended).
- A **Cloudflare Workers Paid** account ($5/month, includes Pipelines and Containers) with **R2 enabled** (requires a payment method on file) and a **`workers.dev` subdomain**.

No repository clone or local Docker is needed (`@hapsu/cli` bundles the Workers and uses the public `docker.io/kmsbernard/hapsu-jobs` image).

## Deploy with `hapsu init`

Run the guided setup:

```bash
npx @hapsu/cli@next init
```

Or install globally to run `hapsu` directly:

```bash
npm install -g @hapsu/cli@next
hapsu init
```

> [!NOTE]
> **Prerelease (`@next`):** [`@hapsu/cli`](https://www.npmjs.com/package/@hapsu/cli) is published as a prerelease under the `@next` dist-tag; `latest` points to the same release candidate.

In an interactive terminal, `hapsu init` guides you through every step:

1. Opens a pre-filled Cloudflare Dashboard link for the deploy token, reads it without echo, and checks permissions read-only before creating anything.
2. Checks Workers Paid, R2, and `workers.dev`. If any are missing, it opens the exact Dashboard page (or registers `workers.dev` via API), waits for activation, checks again, and continues.
3. Offers to save a freshly pasted deploy token in your OS keychain (optional; environment-variable tokens are never saved).
4. When `HAPSU_DATA_TOKEN` is not set, opens a pre-filled link for the R2 data token (needs R2 enabled first) and checks it read-only.
5. Prompts for an instance label (1–18 lowercase letters or digits, such as `demo` → `hapsu-demo`), project ID, and ingest cap (shown as capacity only on the wizard screens), confirms the plan, deploys, and verifies the instance.

`HAPSU_DATA_TOKEN` and `HAPSU_SQL_TOKEN` are never stored locally. For CI, manual tokens, keychain management, or resuming an interrupted setup, see [Manual & CI setup](#manual-and-ci-setup) and [Resuming and failure recovery](#resuming-and-failure-recovery).

<details id="what-hapsu-init-creates">
<summary>What <code>hapsu init</code> creates</summary>

- An **R2 bucket** with R2 Data Catalog (Basin Catalog) enabled, automatic compaction on, 1-day snapshot expiration, and an ownership marker (`_hapsu/instance.json`).
- **Two Pipelines sets** for the `events` and `identity_edges` Iceberg tables.
- **Three separate Workers**, each tagged with `HAPSU_INSTANCE=<instance>`:
  - `<instance>-ingest` — public event collector with a per-key ingest cap and rate limits. It holds **zero Cloudflare API tokens**, only public write keys and optional webhook secrets.
  - `<instance>-mcp` — private Remote MCP server.
  - `<instance>-jobs` — private Worker with no public URL for weekly TTL, GDPR deletion, and PostHog/Mixpanel imports.
- **Post-deploy verification** — probes `/healthz`, sends a `hapsu_init_check` track event and an `$identify` event so both tables initialize on first flush, checks authenticated MCP `tools/list`, and confirms unauthenticated requests return `401`.

</details>

<a id="what-hapsu-init-prints"></a>

### Save your output

After verification, `hapsu init` may ask optional Custom Domain (skipped with no active zones) and Cloudflare Access (skipped without an MCP custom domain) questions — both default to No — then prints one short screen: URLs, a **Next** list (`hapsu snippets`, connecting an agent, optional RevenueCat, and `hapsu status`), and credentials **last** so no prompt follows the one-time MCP token.

- **Ingest URL** (`<INGEST_URL>`) and **MCP URL** (`<MCP_URL>`, ending in `/mcp`).
- **Write key** (`<WRITE_KEY>`, `hk_...`): ships in client apps and is not secret (anyone with Workers read access can view it). List keys anytime with `hapsu keys list --name <instance>`.
- **MCP token** (`<MCP_TOKEN>`): **shown only in this output**, once. Save it in your secret manager immediately — Hapsu keeps no local copy and the Worker cannot read it back. If lost, replace it with `hapsu mcp-token rotate --name <instance>` ([Credential rotation](./operations.md#3-credential-rotation-runbook)).
- **Snippets:** run `hapsu snippets --name <instance>` for SDK and client configs (pass `--key <key_id>` with multiple write keys; MCP snippets use `<MCP_TOKEN>` for bearer auth or Cloudflare Access client ID/secret placeholders behind Access).
- **RevenueCat (optional):** shown under **Next** only while no RevenueCat webhook is configured; re-running `hapsu webhook add revenuecat --name <instance>` replaces the secret, so deliveries fail until the new header is pasted into RevenueCat.

## Send a test event (optional)

`hapsu init` already sent `hapsu_init_check` and `$identify`. To verify a specific protocol right away, send one request with `curl`:

```bash
# Segment (HTTP Basic Auth: write key as username, empty password)
curl -i -u "<WRITE_KEY>:" \
  -H "content-type: application/json" \
  "<INGEST_URL>/v1/track" \
  -d '{"event":"Signed Up","userId":"user-1","properties":{"plan":"pro"}}'
# Expected: HTTP/2 200 ... {"success":true}

# PostHog Capture v1 (Authorization: Bearer write key)
curl -i -H "authorization: Bearer <WRITE_KEY>" \
  -H "content-type: application/json" \
  "<INGEST_URL>/i/v1/analytics/events" \
  -d '{"created_at":"2026-12-10T00:00:00Z","batch":[{"event":"signed_up","distinct_id":"user-1","properties":{"plan":"pro"}}]}'
# Expected: HTTP/2 200 ... {"results":{}}

# Mixpanel /track (token inside properties)
curl -i -H "content-type: application/json" \
  "<INGEST_URL>/track?verbose=1" \
  -d '[{"event":"Signed Up","properties":{"token":"<WRITE_KEY>","distinct_id":"user-1","plan":"pro"}}]'
# Expected: HTTP/2 200 ... {"status":1,"error":null}
```

> [!NOTE]
> **Ingestion lag (~2 minutes):** Pipelines rolls files every 60 seconds plus commit propagation. Newly sent events become queryable after about 2 minutes.

Next, [connect your agent](#connect-your-agent) to run your first query.

---

## Connect your agent

`<instance>-mcp` serves a stateless Streamable HTTP MCP endpoint at `/mcp`. Every route except `GET /healthz` requires authentication.

Use the **`<MCP_URL>`** (`https://<mcp-host>/mcp`) and **`<MCP_TOKEN>`** printed by `hapsu init`. To reprint the URL, run `hapsu snippets --name <instance>` (add `--key <key_id>` if the instance has multiple write keys). If you lost the token, run `hapsu mcp-token rotate --name <instance>`.

### Claude Code

```bash
claude mcp add --transport http hapsu "<MCP_URL>" \
  --header "Authorization: Bearer <MCP_TOKEN>"
```

### Cursor and other `mcp.json` clients

```json
{
  "mcpServers": {
    "hapsu": {
      "url": "<MCP_URL>",
      "headers": {
        "Authorization": "Bearer <MCP_TOKEN>"
      }
    }
  }
}
```

<details>
<summary>Local stdio-only MCP clients (via <code>mcp-remote</code>)</summary>

```json
{
  "mcpServers": {
    "hapsu": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "<MCP_URL>",
        "--header",
        "Authorization: Bearer <MCP_TOKEN>"
      ]
    }
  }
}
```

</details>

For team access or web connectors protected by Cloudflare Access (Service Tokens or Managed OAuth), see [Production hardening](./operations.md#1-production-hardening-checklist). Native OAuth on the Worker is not supported.

### Run your first prompt

Once about 2 minutes have passed since `hapsu init` (or your `curl` test), ask your agent:

> *"Check Hapsu status and list the events we've received today."*

Your agent calls `get_status` and `list_events`, returning `hapsu_init_check` plus any test event you sent.

### See charts, funnels, and timelines in the chat

Hapsu has no standalone dashboard. Instead, in an **MCP Apps-capable client** (a client that supports the [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) UI extension), four tools render interactive views directly inside the conversation:

- **Time series (`metric_timeseries`):** *"Chart daily event volume for the last 7 days, broken down by event name."*
- **User timeline (`get_user_timeline`):** *"Show the event timeline for `user-1`."* Expand an event to inspect properties, or click **Load older events** to page back.
- **Custom SQL chart (`render_chart`):** *"Write SQL that counts today's events by platform, and render it as a bar chart."*
- **Funnel (`funnel`):** *"Show a 30-day funnel from `Signed Up` to `Order Completed`."* Use your own event names; the range buttons rerun the funnel in place.

**Tested clients:** all four views were verified live in **`claude.ai`** and **Claude Desktop**. Other MCP Apps clients have not been tested.

- **`claude.ai`:** add `<MCP_URL>` as a custom connector with a static request header `Authorization: Bearer <MCP_TOKEN>`.
- **Claude Desktop:** add a Custom Domain with [Cloudflare Access Managed OAuth](./operations.md#connecting-mcp-clients-behind-cloudflare-access) and connect `<MCP_URL>` as a custom connector.

In MCP clients without MCP Apps support, the same prompts still work and return structured JSON text.

### Query from a terminal (`hapsu tool`)

You can call every read-only MCP tool from your shell with the same SQL guard and scan-byte ceiling used by the Worker:

```bash
export BASIN_SQL_TOKEN="<basin-sql-read-token>"   # or CLOUDFLARE_API_TOKEN
export CLOUDFLARE_ACCOUNT_ID="<account-id>"
export HAPSU_INSTANCE="<instance>"                # or pass --name <instance>; --bucket / HAPSU_BUCKET win over it

hapsu tool list --pretty
hapsu tool call get_schema --pretty               # offline, no credentials required
hapsu tool call get_status --pretty
hapsu tool call list_events '{"days": 1}' --pretty
```

With `--pretty`, `get_status` prints a 2-row table (`events` and `identity_edges`) showing `approx_rows`, `oldest_ingest_ts`, `latest_ingest_ts`, and `latest_received_at`, followed by `(2 rows)`, a `data:` JSON block (with `freshness.<table_name>.ingest_lag_seconds` and `retention.ttl_days`), any `warning` or `note` lines, and the executed `query:` stats and SQL. Omit `--pretty` to print the raw JSON response envelope.

### Next steps

- **Instrument your apps:** [Connect SDKs & webhooks](./sdks.md)
- **Write queries and configure your agent:** [Agent & SQL guide](./sql-guide.md)
- **Harden for production or tear down:** [Production operations](./operations.md)

---

## Manual and CI setup

Use this page when running Hapsu non-interactively in CI, on a headless server, or from a local repository checkout.

### Non-interactive deployment

Pass `-y` / `--yes` or `--json` (interactive prompts also turn off automatically without a TTY, or when `CI=true` or `HAPSU_NON_INTERACTIVE=1`):

```bash
export CLOUDFLARE_API_TOKEN="<deploy-token>"
export HAPSU_DATA_TOKEN="<r2-admin-token>"
export HAPSU_SQL_TOKEN="<basin-sql-read-token>"         # optional; defaults to HAPSU_DATA_TOKEN
export HAPSU_ANALYTICS_TOKEN="<analytics-read-token>"   # optional; defaults to CLOUDFLARE_API_TOKEN

# Preview the plan without changing anything
npx @hapsu/cli@next init --label demo --project app-prod --dry-run

# Provision the instance
npx @hapsu/cli@next init --label demo --project app-prod --yes
```

Environment variables always override stored keychain credentials. Set `HAPSU_NO_STORED_AUTH=1` in CI to disable reading or writing local auth completely.

- **OS keychain storage:** interactive `hapsu init` can save a pasted deploy token in macOS Keychain, Windows Credential Manager, or Linux Secret Service so later commands work without re-exporting tokens. Manage stored credentials with `hapsu auth status`, `hapsu auth login`, and `hapsu auth logout`.
- **Headless Linux/POSIX hosts without a keyring:** run `hapsu auth login --insecure-storage` to store the deploy token in a `0600` file at `$XDG_STATE_HOME/hapsu/credentials.json`.
- **Non-interactive teardown safety:** `hapsu teardown --yes` never uses stored credentials. It always requires `CLOUDFLARE_API_TOKEN` in the environment plus `--name <instance>`.
- **Evaluation shortcut (`--single-token`):** for disposable evaluation instances only, `--single-token` reuses `CLOUDFLARE_API_TOKEN` as both data and SQL token. For production, create dedicated `HAPSU_DATA_TOKEN` and `HAPSU_SQL_TOKEN` credentials so the deploy token is never stored in a Worker.

### Cloudflare API tokens

Hapsu separates tokens by blast radius. Tokens are never passed as CLI flags and never written to repository files or logs.

| Variable | Needed for | Stored in Workers? | Where to create |
|---|---|---|---|
| `CLOUDFLARE_API_TOKEN` (or `CF_API_TOKEN`) | `init`, `upgrade`, `status`, `keys`, `mcp-token`, `snippets`, `quota`, `instances`, `webhook`, `import`, `teardown` (not offline `get_schema`, SQL calls using `BASIN_SQL_TOKEN`, or `queue-delete-user` using R2 S3 keys) | No | Account API Tokens → Custom Token |
| `HAPSU_DATA_TOKEN` | `init` (unless `--single-token`) | Yes (sinks, catalog maintenance, `hapsu-jobs`) | Account API Tokens → Custom Token (the wizard opens a pre-filled page) |
| `HAPSU_SQL_TOKEN` | Optional (recommended for production) | Yes (`hapsu-mcp`) | Account API Tokens → Custom Token (defaults to `HAPSU_DATA_TOKEN`) |
| `HAPSU_ANALYTICS_TOKEN` | Optional (`status` drop metrics) | No | Account API Tokens → Custom Token (defaults to `CLOUDFLARE_API_TOKEN`) |
| `CLOUDFLARE_ACCOUNT_ID` (or `CF_ACCOUNT_ID`) | **Always required** for SQL-backed `hapsu tool call` (accepts `BASIN_ACCOUNT_ID`, `CLOUDFLARE_ACCOUNT_ID`, `CF_ACCOUNT_ID`, or `--account-id`) and `hapsu queue-delete-user` (even with one account in a terminal). For commands with account discovery (`init`, `upgrade`, `status`, `keys`, `import`, `teardown`, etc.), required in non-interactive runs if your token sees multiple accounts (unless `--account-id` is passed); optional otherwise. | No | Account Overview (interactive discovery commands show an account picker) |

**Required permissions:**

- **`CLOUDFLARE_API_TOKEN` (Account scope):**
  - *Minimum:* Workers Scripts **Edit**, Workers R2 Storage **Edit**, Workers R2 Data Catalog **Edit**, Pipelines **Edit**, Containers **Edit**.
  - *Recommended (included in the interactive link):* Billing **Read** (Workers Paid preflight check), Access: Apps and Policies **Edit** (optional Cloudflare Access setup).
  - *Optional:* Zone **Read** (interactive Custom Domain zone listing).
- **`HAPSU_DATA_TOKEN` (Account scope):** Workers R2 Storage **Write**, Workers R2 Data Catalog **Write**, and Workers R2 SQL **Read** (SQL Read lets the MCP Worker reuse it when no `HAPSU_SQL_TOKEN` is set). Hapsu derives the S3 credentials from the token itself. An existing R2 **Admin Read & Write** token from R2 → Manage R2 API Tokens also works.
- **`HAPSU_SQL_TOKEN`:** **Workers R2 SQL Read** (Basin SQL Read), **Workers R2 Data Catalog Read**, and **Workers R2 Storage Read**.
- **`HAPSU_ANALYTICS_TOKEN`:** **Account Analytics Read**. If neither `HAPSU_ANALYTICS_TOKEN` nor your deploy token has this permission, `hapsu status` prints `unavailable` for Pipelines drop metrics rather than reporting `0`.

### Instance naming

Every instance name has the form:

```text
hapsu-<label>   # e.g. hapsu-prod, hapsu-demo
```

- `<label>` is 1–18 lowercase letters or digits (no hyphens or underscores) and cannot be a reserved Worker suffix (`ingest`, `mcp`, `jobs`).
- There is no default label. Non-interactive `hapsu init` requires `--label <label>`, `--name <instance>`, or `--disposable`.
- Every resource derives from the instance name, so multiple instances can coexist in one Cloudflare account. Hapsu checks `_hapsu/instance.json` and `HAPSU_INSTANCE=<instance>` before modifying or deleting resources and refuses any resource whose marker is missing or belongs to another instance.
- **Disposable instances (`--disposable`):** generates a random 6-character suffix (or `hapsu-<tag><6 chars>` with a 1–12 character `--label <tag>`) and marks `_hapsu/instance.json` with `"disposable": true`. Non-interactive `hapsu teardown` refuses non-disposable instances unless `--allow-non-disposable` is passed.

### Resuming and failure recovery

- **Account steps vs. token faults:** during deploy-token verification, two responses mean the account needs activation rather than a different token — R2 not enabled (HTTP 403, code `10042`, "Please enable R2") and no Workers Paid (Containers HTTP 401, code `1000`, "requires the Workers Paid plan"). The wizard keeps the token and proceeds to the prerequisite check.
- **Declining the plan:** answering No at the plan confirmation creates no instance resources (earlier account changes, such as a registered `workers.dev` subdomain, remain). Run `hapsu init` again to re-answer prompts, or run the CLI command printed in the plan to skip them.
- **Step failures and recovery menu:** in interactive mode, if a step fails (missing permission, unactivated service, DNS conflict), `hapsu init` opens an inline recovery menu so you can fix the issue and retry without restarting. If post-deploy verification fails after Workers are deployed, Hapsu prints any newly issued credentials not yet shown before the recovery menu so they are never lost (a resume cannot reprint a kept MCP token).
- **Interrupting with `Ctrl+C`:** interrupting a deploy lists the resources confirmed so far, warns that the step in progress may also have completed, and prints commands to resume (`hapsu init --name <instance>`) or remove it (`hapsu teardown --name <instance>`).
- **Resuming a partial instance:** after a network error or unfinished run, re-run `hapsu init --name <instance>` (or type the partial instance's label in the wizard). It offers to continue without recreating existing resources, lists steps already done, and still confirms the plan before changing anything. When the ingest Worker is not deployed yet, the ingest-cap prompt has nothing preselected — choose it again (pressing Enter on the first line asks again). If the printed resume command carries `--quota-daily` or `--quota-hourly`, reuse those flags; it prints only sizes that differ from the default, so choose any missing size when prompted.
- **Re-running on a finished instance:** typing a finished instance's label says it is already set up and points to `hapsu status --name <instance>`. Running `hapsu init --name <instance>` on a finished instance says it is already complete; a no-op rerun leaves the saved default instance unchanged, while applying a Custom Domain or Access change can make that instance the default.
- **Replacing an env token mid-session:** if you replace an environment-provided token during recovery, update your shell environment before running `status`, `upgrade`, or `teardown`.
- **CI cleanup:** pass `--teardown-on-failure` in CI to delete partial resources automatically when an init step fails (skips an existing non-disposable instance on resume).

### Deploying from a local checkout

To deploy unreleased commits instead of the npm package (requires **pnpm 10** and **Docker** running locally):

```bash
git clone https://github.com/kmsbernard/hapsu.git
cd hapsu
pnpm install
pnpm --filter @hapsu/cli build
node packages/cli/dist/hapsu.js init --source repo --label demo
```

Override the packaged jobs container image with `HAPSU_JOBS_IMAGE` when using `--source package`.

### Key `hapsu init` options

For the full list of flags and defaults, see [`hapsu init` in the CLI reference](https://kmsbernard.github.io/hapsu/reference/cli/#hapsu-init). Common flags:

| Flag | Default | Purpose |
|---|---|---|
| `--label <label>` / `--name <instance>` / `--disposable` | prompted | Choose or generate the instance name. |
| `--project <id>` | `default` | Initial `project_id` mapped to the first write key (1–64 chars: `A-Za-z0-9._-`). |
| `--quota-daily` / `--quota-hourly` | `100GB` / `12GB` | Per-write-key ingest cap per UTC day / hour. On an existing instance that `init` does not redeploy, change caps with `hapsu quota set`. |
| `--ingest-domain` / `--mcp-domain` | off | Attach Custom Domains, wait for public DNS, verify `/healthz`, and disable `workers.dev` (add `--keep-workers-dev` to keep it). |
| `--access` / `--access-allow <rules>` | off | Protect the MCP Custom Domain with Cloudflare Access (`--access-allow @example.com` adds an email Allow policy). |
| `--verify-timeout <s>` | `120` | Whole seconds (`0`–`3600`) to wait for deployed URLs to pass verification checks. |
| `--dry-run` / `--json` / `--yes` | off | Preview, emit JSON on stdout (progress on stderr), or skip prompts. |
