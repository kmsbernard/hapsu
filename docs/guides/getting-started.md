# Getting Started (Quickstart)

> **Pre-M3 Release Guide (G2 Frozen).** Stream schemas and error/cost policies are frozen at Gate G2 (2026-12-09). Until the `hapsu` npm package and `hapsu-jobs` container image are published in M3 (`#107`), build the CLI from a repository checkout as shown below.

Go from zero to querying live events with an AI agent over remote MCP in about **10 minutes**:

1. Create your Cloudflare API tokens
2. Provision the stack with `hapsu init`
3. Verify event ingestion (takes ~2 minutes to become queryable)
4. Connect Claude Code, Cursor, or another MCP client and run your first query

For production hardening (Custom Domains, Cloudflare Access, disabling `workers.dev`), CI/CD upgrades, token rotation, troubleshooting, and teardown, continue to [Production operations](./operations.md).

**Guides (in order):** **1. Getting started** · [2. Connecting SDKs](./sdks.md) · [3. Agent & analyst SQL guide](./sql-guide.md) · [4. Production operations](./operations.md) · [5. Costs & spend bounds](./costs-and-quotas.md) · [6. Privacy, security & GDPR](./privacy-security-gdpr.md) · [7. Migrating from PostHog](./migrating-from-posthog.md)

---

## 1. Prerequisites

- A **Cloudflare Workers Paid** account ($5/month).
- **R2** enabled on the account (requires a payment method on file).
- A **`workers.dev` subdomain** registered on your account.
- **Node.js >= 22.12** (Node 24 recommended; see `.nvmrc`).
- If deploying from a repository checkout before npm publishing: **pnpm 10** and **Docker** running locally (needed to build the `hapsu-jobs` container image).

> **Interactive guided setup:** If your account is not yet on Workers Paid, does not have R2 enabled, or does not have a `workers.dev` subdomain, interactive `hapsu init` detects each prerequisite during preflight, opens the exact Cloudflare Dashboard page (or registers `workers.dev` directly via API), waits for activation, and continues automatically without restarting.

> **CLI invocation (`hapsu`):** The npm package name is **`hapsu`** (`packages/cli/package.json`), so once M3 (`#107`) publishes the v0 npm package and `hapsu-jobs` container image, run any command below directly via **`npx hapsu <command>`** with no repository checkout or local Docker required (for example, `npx hapsu init --label demo --project app-prod`).
>
> **Until M3 (`#107`) publishes**, build the CLI from a repository checkout and alias `hapsu` for the commands below:
>
> ```bash
> pnpm install
> pnpm --filter hapsu build
> alias hapsu="node packages/cli/dist/hapsu.js"
> ```

---

## 2. Create Cloudflare API Tokens

Hapsu separates credentials by blast radius. Tokens are never passed as CLI flags and are never written to repository files or logs.

- **Interactive quickstart (`hapsu init` in a terminal):** If `CLOUDFLARE_API_TOKEN` or `HAPSU_DATA_TOKEN` is unset, `hapsu init` prints (and optionally opens) pre-filled Cloudflare dashboard links, reads each pasted token without echo, and verifies permissions read-only before creating anything. After verifying a newly pasted Deploy token, `hapsu init` offers to save **only the Deploy token** in your OS keychain (macOS Keychain, Windows Credential Manager, or Linux Secret Service) so follow-up commands (`hapsu status`, `hapsu upgrade`, `hapsu webhook add`, `hapsu import posthog`) work without re-exporting tokens or typing `--name`. Manage saved credentials anytime with `hapsu auth status` / `hapsu auth login` / `hapsu auth logout` (on headless POSIX hosts without a keyring daemon, `hapsu auth login --insecure-storage` opts into a `0600` file under `$XDG_STATE_HOME/hapsu/credentials.json`). `HAPSU_DATA_TOKEN` and `HAPSU_SQL_TOKEN` are never stored locally.
- **CI, scripts, and AI agents (non-interactive):** Provide tokens via the environment variables below, and pass `-y` or `--json` (or run without a TTY / with `CI=true`). Environment variables always take precedence over stored credentials; set `HAPSU_NO_STORED_AUTH=1` to disable local auth completely. For safety, non-interactive `hapsu teardown` never uses stored credentials and always requires `CLOUDFLARE_API_TOKEN` in the environment plus `--name <instance>`.

| Environment variable | Required for | Stored in Workers? | Where to create & minimum permissions |
|---|---|---|---|
| `CLOUDFLARE_API_TOKEN` (or `CF_API_TOKEN`) | `init`, `upgrade`, `status`, `teardown` | **No** (CLI / Wrangler only) | **Manage Account > Account API Tokens** (or *My Profile > API Tokens*) → *Create Custom Token*:<br>**Minimum (Account):** Workers Scripts *Edit*, Workers R2 Storage *Edit*, Workers R2 Data Catalog (Basin Catalog) *Edit*, Pipelines *Edit*, Containers *Edit*<br>**Included in interactive template / Recommended:** Billing *Read* (Workers Paid preflight check), Access: Apps and Policies *Edit* (optional Cloudflare Access setup)<br>**Optional:** Zone *Read* (interactive Custom Domain zone listing) |
| `HAPSU_DATA_TOKEN` | `init` (unless `--single-token`) | Yes (`sinks`, Basin Catalog maintenance, `hapsu-jobs`) | **R2 Object Storage > Manage R2 API Tokens** → *Create Account API token*:<br>**Admin Read & Write** (also includes Basin Catalog write and S3 credentials) |
| `HAPSU_SQL_TOKEN` | Optional (recommended for production) | Yes (`hapsu-mcp`) | **Account API Tokens** → *Create Custom Token*:<br>**Basin SQL Read**, **Basin Catalog Read**, and **R2 Storage Read**. Defaults to `HAPSU_DATA_TOKEN` if unset. |
| `HAPSU_ANALYTICS_TOKEN` | Optional (`status` Pipelines drop metrics) | **No** (CLI only) | **Account API Tokens** → *Create Custom Token*:<br>**Account > Account Analytics > Read**. Defaults to `CLOUDFLARE_API_TOKEN` if unset. |
| `CLOUDFLARE_ACCOUNT_ID` (or `CF_ACCOUNT_ID`) | Optional | — | Only needed in non-interactive runs if your deploy token can access more than one Cloudflare account (can also be passed via `--account-id`; interactive `hapsu init` shows an account picker). |

### Key security properties

- **`hapsu-ingest` holds zero Cloudflare API tokens.** The public collector Worker only receives `INGEST_WRITE_KEYS` and Cloudflare Pipelines bindings. Even a full compromise of `hapsu-ingest` cannot read R2 or run Basin SQL.
- **Account Analytics Read (`hapsu status`):** If neither `HAPSU_ANALYTICS_TOKEN` nor your deploy token has `Account > Account Analytics > Read`, `hapsu status` explicitly prints `unavailable` for Pipelines drop metrics rather than misreporting `0` drops.
- **Fast evaluation shortcut (`--single-token`):** For disposable evaluation instances only, pass `--single-token` to `hapsu init` to reuse `CLOUDFLARE_API_TOKEN` as both data and SQL token. Because the default deploy token template includes `Billing Read` and account-wide `Access: Apps and Policies Edit`, using `--single-token` stores those permissions inside sinks and Workers (`hapsu-mcp`, `hapsu-jobs`). For production, create dedicated `HAPSU_DATA_TOKEN` and `HAPSU_SQL_TOKEN` credentials so the deploy token is never stored inside a Worker.

---

## 3. Provision with `hapsu init`

One command provisions the entire stack in your Cloudflare account:

1. An R2 bucket with Basin Catalog enabled (automatic binpacking compaction ON, snapshot expiration `1d`).
2. Two Basin Pipelines sets (`events` and `identity_edges` streams, sinks, and pipelines).
3. Three Workers:
   - `<instance>-ingest` (public collector + `WriteKeyQuota` Durable Object + Rate Limiting bindings)
   - `<instance>-mcp` (private remote MCP server)
   - `<instance>-jobs` (private Worker with no public URL; weekly TTL & GDPR and PostHog import Workflows + Containers)
4. Post-deploy verification: `/healthz` probes, one test `track` event (`hapsu_init_check`) and one `$identify` event (so both `events` and `identity_edges` tables are created on first flush) sent through ingest with your newly generated write key, and an authenticated MCP `tools/list` check (plus verifying unauthenticated requests get `401`).

### Instance naming

Every Hapsu instance uses a single name form:

```text
hapsu-<label>   # e.g. hapsu-prod, hapsu-demo
```

`<label>` is 1–18 lowercase letters or digits (no hyphen, no underscore) and cannot be one of the reserved Worker names (`ingest`, `mcp`, `jobs`). There is no default label: guided `hapsu init` prompts for one and checks that it is available, while non-interactive `hapsu init` requires `--label <label>`, `--name <instance>`, or `--disposable`.

Every resource created by `hapsu init` derives from the instance name so multiple instances can safely coexist in one account. Hapsu writes two explicit ownership markers — `_hapsu/instance.json` in the R2 bucket and `HAPSU_INSTANCE=<instance>` on all three Workers — and refuses to modify or delete any resource whose marker is missing or belongs to another instance. For CI or disposable test runs, pass `--disposable` (optionally with `--label <tag>` of 1–12 characters, generating `hapsu-<tag><6 random chars>` and marking `_hapsu/instance.json` with `"disposable": true`); non-interactive `hapsu teardown` refuses non-disposable instances unless `--allow-non-disposable` is passed.

### Preview and deploy

```bash
export CLOUDFLARE_API_TOKEN="<deploy-token>"
export HAPSU_DATA_TOKEN="<r2-admin-token>"
export HAPSU_SQL_TOKEN="<basin-sql-read-token>"         # optional; defaults to HAPSU_DATA_TOKEN
export HAPSU_ANALYTICS_TOKEN="<analytics-read-token>"   # optional; defaults to CLOUDFLARE_API_TOKEN

# 1. Inspect the plan without changing anything (also runs read-only preflight checks)
hapsu init --label demo --dry-run

# 2. Provision the instance (typically under 5 minutes)
hapsu init --label demo --project app-prod
```

> **Measured end-to-end timing (PoC 4, 2026-12-01):** From a local checkout, `hapsu init` (formerly `cf init`) completed in **71.2 s** (excluding the 5 one-time prerequisites: Paid account/R2/`workers.dev`, Node 24/pnpm/Docker, dependency install & CLI build, token env setup, and optional custom domain), events became queryable in Basin SQL in **87.2 s**, and `hapsu teardown` removed all resources in **31.2 s** with **0** leftovers and **0** remaining Custom Domains.

`hapsu init` is idempotent and resilient: if a step fails in interactive mode (for example due to missing permissions, an unactivated service, or a DNS conflict), `hapsu init` offers an inline recovery menu to fix the blocker and retry without losing your progress. If verification fails after Workers are deployed, Hapsu prints your Write key and MCP token once before opening the recovery menu so credentials are never lost. If you replace an environment-provided token mid-session, Hapsu prints a reminder to update your shell environment before running `status`, `upgrade`, or `teardown`. If a network error still interrupts a run, re-run with `--name <instance>` to resume without recreating existing resources.

At the end of a successful `hapsu init`, Hapsu prints:
- The **Ingest URL** and **MCP URL** (`https://<instance>-mcp.<subdomain>.workers.dev/mcp`).
- **Shown once only:** the initial **Write key** (`hk_...`) and **MCP token**, along with copy-paste snippets for Segment, PostHog, `curl`, Claude Code, and Cursor. **Save both credentials in your secret manager immediately** — Hapsu stores no local copy. (If lost, replace them via `wrangler secret put`; see [Credential rotation](./operations.md#3-credential-rotation-runbook).)

### Useful `hapsu init` options

| Option | Default | Description |
|---|---|---|
| `--name <instance>` | — | Create or resume a specific instance (`hapsu-<label>`). |
| `--label <label>` | none (prompted in TTY) | Create `hapsu-<label>` (1–18 lowercase letters or digits; refuses if taken). With `--disposable`, a 1–12 char tag generating `hapsu-<tag><6 chars>`. Cannot be combined with `--name`. |
| `--disposable` | off | Generate a disposable instance with a random label and mark `_hapsu/instance.json` `disposable: true` (for CI / automated runs). |
| `--project <id>` | `default` | `project_id` mapped to the initial write key (1–64 chars: `A-Z`, `a-z`, `0-9`, `.`, `_`, `-`). |
| `--quota-daily <size>` | `100GB` | Per-write-key UTC daily output byte cap (decimal `B`/`KB`/`MB`/`GB`/`TB`; worst case ~$6/day at default). See [Costs & spend bounds](./costs-and-quotas.md). |
| `--quota-hourly <size>` | `12GB` | Per-write-key UTC hourly output byte cap. |
| `--single-token` | off | Reuse `CLOUDFLARE_API_TOKEN` as data and SQL token (staging/evaluation only). |
| `--source package\|repo` | auto | Deploy bundled package assets (`package`) or a local checkout (`repo` / `--repo <path>`). Override the packaged cleanup container image with `HAPSU_JOBS_IMAGE`. |
| `--verify-timeout <s>` | `120` | Seconds to wait for newly deployed Workers to answer verification checks (`0`–`3600`). |
| `--teardown-on-failure` | off | Automatically delete the entire instance if any init step fails in non-interactive/CI runs (in guided interactive mode, the recovery menu still runs first; only explicitly choosing **Stop here and tear down** deletes resources without re-prompting). |
| `--ingest-domain <host>` | off | Attach a Worker Custom Domain to `<instance>-ingest` (e.g. `events.example.com`), verify `/healthz`, and disable `workers.dev` unless `--keep-workers-dev` is set. |
| `--mcp-domain <host>` | off | Attach a Worker Custom Domain to `<instance>-mcp` (e.g. `mcp.example.com`). Must differ from `--ingest-domain`. |
| `--keep-workers-dev` | off | Keep `workers.dev` enabled after Custom Domains verify. |
| `--access` | off | Protect the MCP Custom Domain with a Self-hosted Cloudflare Access application (Service Token policy) and set `ACCESS_AUD` on `<instance>-mcp`. |
| `--access-allow <rules>` | off | Comma-separated emails or email domains for the Access Allow policy (e.g. `@example.com,alice@example.com`). Implies `--access`. |
| `--yes` / `-y` | off | Skip interactive prompts and run non-interactively using flags and environment variables (also automatic with `--json`, `CI=true`, `HAPSU_NON_INTERACTIVE=1`, or non-TTY). |
| `--dry-run` / `--json` | off | Preview changes or output machine-readable JSON on stdout (progress stays on stderr). Failed `--json` runs include a structured `remediation` object (`{ code, title, fix, url? }`) with account-ID-free dashboard links. |

---

## 4. Send a Test Event (Optional)

`hapsu init` already sent a verification `track` event (`hapsu_init_check`) and a `$identify` event (initializing `identity_edges`). You can send an additional test event with `curl` to verify either protocol right away:

```bash
# Segment single-event endpoint (HTTP Basic Auth: write key as username, empty password)
curl -i -u "<WRITE_KEY>:" \
  -H "content-type: application/json" \
  "https://<ingest-host>/v1/track" \
  -d '{"event":"Signed Up","userId":"user-1","properties":{"plan":"pro"}}'

# PostHog capture endpoint (api_key in body)
curl -i -H "content-type: application/json" \
  "https://<ingest-host>/capture/" \
  -d '{"api_key":"<WRITE_KEY>","event":"signed_up","distinct_id":"user-1","properties":{"plan":"pro"}}'
```

> **Ingestion lag (~2 minutes):** Basin Pipelines rolls files every 60 seconds plus commit propagation, so newly sent events become queryable in Basin SQL / MCP after about **2 minutes**. While those 2 minutes pass, connect your MCP client below.

---

## 5. Connect Your MCP Client & Run Your First Query

`hapsu-mcp` serves a stateless **Streamable HTTP** MCP endpoint at `/mcp`. Every route except `GET /healthz` requires authentication.

### Claude Code

```bash
claude mcp add --transport http hapsu "https://<mcp-host>/mcp" \
  --header "Authorization: Bearer <mcp-token>"
```

### Cursor & other `mcp.json` clients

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

### Local stdio-only MCP clients (via `mcp-remote`)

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

> **Team access / web connectors:** To protect `hapsu-mcp` with **Cloudflare Access** (including Access Service Tokens or a Cloudflare Zero Trust MCP Server Portal), see [Production hardening](./operations.md#1-production-hardening-checklist). OAuth (`OAuthResourceServer`) is out of scope for v0.

### Verify end-to-end with your first prompt

Once ~2 minutes have elapsed since `hapsu init` (or your `curl` call), ask your agent:

> *"Check Hapsu status and list the events we've received today."*

Your agent will call `get_status` and `list_events` and report `hapsu_init_check` (and any `curl` test event you sent).

### Or verify from your terminal (`hapsu tool`)

You can also invoke all ten MCP tools directly from a shell through the exact same `ToolRegistry`, SQL guard, and `EXPLAIN` scan ceiling used by the Worker:

```bash
export BASIN_SQL_TOKEN="<basin-sql-read-token>"   # or CLOUDFLARE_API_TOKEN
export CLOUDFLARE_ACCOUNT_ID="<account-id>"
export HAPSU_BUCKET="<instance>"

hapsu tool list --pretty
hapsu tool call get_schema --pretty               # offline, no credentials required
hapsu tool call get_status --pretty
hapsu tool call list_events '{"days": 1}' --pretty
```

---

## Next Steps

Now that events are flowing end-to-end from ingest to MCP:

1. **Connect your apps:** [Connecting SDKs (Segment, PostHog, and Mixpanel)](./sdks.md) — pinned React Native, Web, and Python setup for Segment and PostHog (Mixpanel is planned for v0 and not available yet), instrumentation best practices, and live verification.
2. **Analyze data effectively:** [Agent & analyst SQL guide](./sql-guide.md) — configuring your agent (`CLAUDE.md` template), ready-to-run SQL recipes (DAU/MAU, funnels, retention, web traffic, sessions), and cost rules.
3. **Harden before going live:** [Production operations](./operations.md) — attaching Custom Domains, enabling Cloudflare Access, disabling `workers.dev`, setting up CI/CD upgrades, rotating credentials, and troubleshooting.
