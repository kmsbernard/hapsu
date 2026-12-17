# Getting Started (Quickstart)

Go from zero to querying live product events with an AI agent over Remote MCP in about **10 minutes**:

1. Check prerequisites and run or install the `hapsu` CLI
2. Set up your Cloudflare API tokens (guided interactively or via env vars)
3. Provision the stack with `hapsu init`
4. Verify event ingestion (~2 minutes to become queryable)
5. Connect Claude Code, Cursor, or another MCP client and run your first query

For production hardening (Custom Domains, Cloudflare Access, disabling `workers.dev`), CI/CD upgrades, token rotation, troubleshooting, and teardown, continue to [Production Operations](./operations.md).

**Guides (in order):** **1. Getting Started** · [2. Connecting SDKs & Webhooks](./sdks.md) · [3. Agent & Analyst SQL Guide](./sql-guide.md) · [4. Production Operations](./operations.md) · [5. Costs & Spend Bounds](./costs-and-quotas.md) · [6. Privacy, Security & GDPR](./privacy-security-gdpr.md) · [7. Migrating from PostHog](./migrating-from-posthog.md) · [8. Migrating from Mixpanel](./migrating-from-mixpanel.md)

**On this page:** [1. Prerequisites](#1-prerequisites) · [2. API Tokens](#2-create-cloudflare-api-tokens) · [3. Provision (`hapsu init`)](#3-provision-with-hapsu-init) · [4. Test Event](#4-send-a-test-event-optional) · [5. Connect MCP Client](#5-connect-your-mcp-client--run-your-first-query)

---

## 1. Prerequisites

- A **Cloudflare Workers Paid** account ($5/month, includes Pipelines & Containers).
- **R2** enabled on the account (requires a payment method on file).
- A **`workers.dev` subdomain** registered on your account.
- **Node.js `>= 22.12`** (Node 24 recommended; see `.nvmrc`).

No repository clone or local Docker is required when installing from npm — `@hapsu/cli` bundles the Worker assets and references the public `docker.io/kmsbernard/hapsu-jobs` container image. (**pnpm 10** and **Docker** are only needed if you deploy unreleased commits from a local repository checkout with `--source repo`.)

> [!TIP]
> **Interactive guided setup:** If your account is not yet on Workers Paid, does not have R2 enabled, or does not have a `workers.dev` subdomain, running `npx @hapsu/cli@next init` (or `hapsu init`) in a terminal detects each missing prerequisite during preflight, opens the exact Cloudflare Dashboard page (or registers `workers.dev` directly via API), waits for activation, and continues automatically without restarting.

### CLI Invocation

> [!NOTE]
> **v0 Public Prerelease (`@next`):** [`@hapsu/cli`](https://www.npmjs.com/package/@hapsu/cli) is currently available as a public prerelease on npm under the `@next` dist-tag (`npx @hapsu/cli@next init`). Use `@next` for now so npm installs the current release candidate (with its matching public `docker.io/kmsbernard/hapsu-jobs` container image) instead of the `0.1.0-rc.0` bootstrap stub on `latest`; once `0.1.0` GA ships, plain `npx @hapsu/cli init` will become the default.

Run any command directly with `npx`:

```bash
npx @hapsu/cli@next init
```

Or install globally so you can run the `hapsu` command directly (`hapsu status`, `hapsu upgrade`, `hapsu webhook add`, `hapsu import`, `hapsu teardown`) as shown throughout these guides:

```bash
npm install -g @hapsu/cli@next
hapsu --help
```

<details>
<summary>Optional: running from a local repository checkout (<code>--source repo</code>)</summary>

To deploy unreleased commits from a local checkout (requires **pnpm 10** and **Docker** running locally):

```bash
git clone https://github.com/kmsbernard/hapsu.git
cd hapsu
pnpm install
pnpm --filter @hapsu/cli build
alias hapsu="node $PWD/packages/cli/dist/hapsu.js"
```

</details>

---

## 2. Create Cloudflare API Tokens

Hapsu separates credentials by blast radius. Tokens are **never** passed as CLI flags and are never written to repository files or logs.

### Recommended: Interactive setup (no manual env vars required)

You do **not** need to pre-create tokens before running `hapsu init`. When `CLOUDFLARE_API_TOKEN` or `HAPSU_DATA_TOKEN` is unset in a terminal, `hapsu init`:

1. Prints (and optionally opens) pre-filled Cloudflare Dashboard links with the exact required permissions.
2. Reads each pasted token without echo and verifies permissions read-only before creating resources.
3. Offers to save **only your Deploy token** in your OS keychain (macOS Keychain, Windows Credential Manager, or Linux Secret Service) so follow-up commands (`hapsu status`, `hapsu upgrade`, `hapsu webhook add`, `hapsu import posthog`) work without re-exporting tokens or retyping `--name`.

Manage saved credentials anytime with `hapsu auth status`, `hapsu auth login`, and `hapsu auth logout`. `HAPSU_DATA_TOKEN` and `HAPSU_SQL_TOKEN` are never stored locally.

> [!NOTE]
> **`hapsu-ingest` holds zero Cloudflare API tokens.** The public collector Worker only receives its write keys (the plain-text `INGEST_WRITE_KEYS` variable, plus optional webhook secrets) and Cloudflare Pipelines bindings. Even a full compromise of `hapsu-ingest` cannot read R2 or run Basin SQL.

<details>
<summary>Manual token permissions table, CI / non-interactive setup &amp; security details</summary>

For CI, scripts, and AI agents, provide tokens via the environment variables below and pass `-y` / `--yes` or `--json` (or run without a TTY / with `CI=true` or `HAPSU_NON_INTERACTIVE=1`). Environment variables always override stored credentials; set `HAPSU_NO_STORED_AUTH=1` to disable local auth completely.

- **Headless POSIX hosts without a keyring daemon:** Run `hapsu auth login --insecure-storage` to opt into a `0600` file under `$XDG_STATE_HOME/hapsu/credentials.json`.
- **Non-interactive teardown safety:** Never uses stored credentials — always requires `CLOUDFLARE_API_TOKEN` in the environment plus `--name <instance>`.
- **Honest drop metrics (`hapsu status`):** If neither `HAPSU_ANALYTICS_TOKEN` nor your deploy token has `Account > Account Analytics > Read`, `hapsu status` prints `unavailable` for Pipelines drop metrics rather than misreporting `0` drops.
- **Evaluation shortcut (`--single-token`):** For disposable evaluation instances only, pass `--single-token` to reuse `CLOUDFLARE_API_TOKEN` as both data and SQL token. For production, create dedicated `HAPSU_DATA_TOKEN` and `HAPSU_SQL_TOKEN` credentials so the deploy token is never stored in a Worker.

| Environment variable | Required for | Stored in Workers? | Where to create & minimum permissions |
|---|---|---|---|
| `CLOUDFLARE_API_TOKEN` (or `CF_API_TOKEN`) | `init`, `upgrade`, `status`, `webhook`, `import`, `teardown` | **No** (CLI / Wrangler only) | **Manage Account > Account API Tokens** (or *My Profile > API Tokens*) → *Create Custom Token*:<br>**Minimum (Account):** Workers Scripts *Edit*, Workers R2 Storage *Edit*, Workers R2 Data Catalog (Basin Catalog) *Edit*, Pipelines *Edit*, Containers *Edit*<br>**Recommended (included in interactive link):** Billing *Read* (Workers Paid preflight check), Access: Apps and Policies *Edit* (optional Cloudflare Access setup)<br>**Optional:** Zone *Read* (interactive Custom Domain zone listing) |
| `HAPSU_DATA_TOKEN` | `init` (unless `--single-token`) | Yes (sinks, Basin Catalog maintenance, `hapsu-jobs`) | **R2 Object Storage > Manage R2 API Tokens** → *Create Account API token*:<br>**Admin Read & Write** (also includes Basin Catalog write and S3 credentials) |
| `HAPSU_SQL_TOKEN` | Optional (recommended for production) | Yes (`hapsu-mcp`) | **Account API Tokens** → *Create Custom Token*:<br>**Basin SQL Read**, **Basin Catalog Read**, and **R2 Storage Read**. Defaults to `HAPSU_DATA_TOKEN` if unset. |
| `HAPSU_ANALYTICS_TOKEN` | Optional (`status` Pipelines drop metrics) | **No** (CLI only) | **Account API Tokens** → *Create Custom Token*:<br>**Account > Account Analytics > Read**. Defaults to `CLOUDFLARE_API_TOKEN` if unset. |
| `CLOUDFLARE_ACCOUNT_ID` (or `CF_ACCOUNT_ID`) | Optional | — | Only needed in non-interactive runs if your deploy token can access more than one Cloudflare account (can also be passed via `--account-id`; interactive `hapsu init` shows an account picker). |

</details>

---

## 3. Provision with `hapsu init`

One command provisions the entire stack in your Cloudflare account:

1. An **R2 bucket** with Basin Catalog enabled (automatic binpacking compaction ON, snapshot expiration `1d`) and an ownership marker (`_hapsu/instance.json`).
2. **Two Basin Pipelines sets** (`events` and `identity_edges` streams, sinks, and pipelines).
3. **Three Workers**, each tagged with `HAPSU_INSTANCE=<instance>`:
   - `<instance>-ingest` — public collector + `WriteKeyQuota` & `QuarantineCounters` Durable Objects + Rate Limiting bindings
   - `<instance>-mcp` — private Remote MCP server
   - `<instance>-jobs` — private Worker with no public URL (weekly TTL & GDPR and on-demand PostHog import Workflows + Containers)
4. **Post-deploy verification:** `/healthz` probes, one test `track` event (`hapsu_init_check`) and one `$identify` event (so both `events` and `identity_edges` tables are initialized on first flush), and an authenticated MCP `tools/list` check (plus confirming unauthenticated requests get `401`).

### Instance Naming

Every Hapsu instance uses a single name form:

```text
hapsu-<label>   # e.g. hapsu-prod, hapsu-demo
```

`<label>` is 1–18 lowercase letters or digits (no hyphen, no underscore) and cannot be one of the reserved Worker names (`ingest`, `mcp`, `jobs`). There is no default label: interactive `hapsu init` prompts for one and checks availability, while non-interactive `hapsu init` requires `--label <label>`, `--name <instance>`, or `--disposable`.

Every resource created by `hapsu init` derives from the instance name so multiple instances can coexist safely in one account. Hapsu checks `_hapsu/instance.json` and `HAPSU_INSTANCE=<instance>` before modifying or deleting anything, refusing resources whose markers are missing or belong to another instance. For CI or temporary test runs, pass `--disposable` (optionally with `--label <tag>` of 1–12 characters, generating `hapsu-<tag><6 random chars>` and marking `_hapsu/instance.json` with `"disposable": true`); non-interactive `hapsu teardown` refuses non-disposable instances unless `--allow-non-disposable` is passed.

### Preview and Deploy

**Interactive (recommended for first-time setup):**

```bash
npx @hapsu/cli@next init
# Or, if installed globally (`npm install -g @hapsu/cli@next`):
# hapsu init
```

**Non-interactive (scripts & CI):**

```bash
export CLOUDFLARE_API_TOKEN="<deploy-token>"
export HAPSU_DATA_TOKEN="<r2-admin-token>"
export HAPSU_SQL_TOKEN="<basin-sql-read-token>"         # optional; defaults to HAPSU_DATA_TOKEN
export HAPSU_ANALYTICS_TOKEN="<analytics-read-token>"   # optional; defaults to CLOUDFLARE_API_TOKEN

# 1. Inspect the plan without changing anything (runs read-only preflight checks)
npx @hapsu/cli@next init --label demo --dry-run

# 2. Provision the instance (typically under 5 minutes)
npx @hapsu/cli@next init --label demo --project app-prod --yes
```

> **Measured end-to-end timing:** From a local checkout (excluding one-time prerequisites), `hapsu init` completed in **71.2 s**, events became queryable in Basin SQL in **87.2 s**, and `hapsu teardown` removed all resources in **31.2 s** with **0** leftovers.

`hapsu init` is idempotent and resilient: if a step fails in interactive mode (for example due to missing permissions, an unactivated service, or a DNS conflict), it opens an inline recovery menu so you can fix the blocker and retry without losing progress. If verification fails after Workers are deployed, Hapsu prints your Write key and MCP token before opening the recovery menu so credentials are never lost. If you replace an environment-provided token mid-session, Hapsu reminds you to update your shell environment before running `status`, `upgrade`, or `teardown`. If a network error interrupts a run, re-run with `--name <instance>` to resume without recreating existing resources.

At the end of a successful `hapsu init`, Hapsu prints:
- Your **Ingest URL** and **MCP URL** (`https://<instance>-mcp.<subdomain>.workers.dev/mcp` or your Custom Domain).
- The initial **Write key** (`hk_...`) and **MCP token**, along with copy-paste snippets for Segment, PostHog, Mixpanel, `curl`, Claude Code, and Cursor.
  - The **MCP token is shown once**: save it in your secret manager immediately. Hapsu stores no local copy, and the Worker keeps it as a secret that cannot be read back. If lost, issue a new one with `hapsu mcp-token rotate --name <instance>`; every client using the old token then gets `401` until you update it ([Credential Rotation Runbook](./operations.md#3-credential-rotation-runbook), which also has the zero-downtime path).
  - Print the snippets again any time with `hapsu snippets --name <instance>` (pass `--key <key_id>` when the instance has several write keys). The MCP token appears there only as the `<MCP_TOKEN>` placeholder.
  - The **write key** can be shown again any time with `hapsu keys list --name <instance>`. Write keys ship inside your apps and are not secret: anyone with Workers read access on the account can see them. Add more keys (one per app or environment) with `hapsu keys add <project>`, and rotate with `add` then `remove` ([Connecting SDKs](./sdks.md#5-write-keys--multi-project-routing)).
- Later, `hapsu instances` lists every Hapsu instance in the account (read-only; inspect one with `hapsu status --name <instance>`), and `hapsu quota show` / `hapsu quota set --name <instance>` show or change the spend bound per write key without redeploying ([Costs & Spend Bounds](./costs-and-quotas.md#how-to-tune-write-key-budgets)).

### `hapsu init` Options Reference

<details>
<summary>Expand all <code>hapsu init</code> CLI flags (18 options)</summary>

| Option | Default | Description |
|---|---|---|
| `--name <instance>` | — | Create or resume a specific instance (`hapsu-<label>`). |
| `--label <label>` | none (prompted in TTY) | Create `hapsu-<label>` (1–18 lowercase letters or digits; refuses if taken). With `--disposable`, a 1–12 char tag generating `hapsu-<tag><6 chars>`. Cannot be combined with `--name`. |
| `--disposable` | off | Generate a disposable instance with a random label and mark `_hapsu/instance.json` `disposable: true` (for CI / automated runs). |
| `--project <id>` | `default` | `project_id` mapped to the initial write key (1–64 chars: `A-Z`, `a-z`, `0-9`, `.`, `_`, `-`). |
| `--quota-daily <size>` | `100GB` | Per-write-key UTC daily output byte cap (decimal `B`/`KB`/`MB`/`GB`/`TB`; worst case ~$6/day at default). See [Costs & Spend Bounds](./costs-and-quotas.md). |
| `--quota-hourly <size>` | `12GB` | Per-write-key UTC hourly output byte cap. On an existing instance whose ingest Worker init does not redeploy (for example a complete one), both flags do not apply: change the caps with `hapsu quota set --daily <size> --hourly <size> --name <instance>`. |
| `--single-token` | off | Reuse `CLOUDFLARE_API_TOKEN` as data and SQL token (evaluation/staging only). |
| `--ingest-domain <host>` | off | Attach a Worker Custom Domain to `<instance>-ingest` (e.g. `events.example.com`), wait for public DNS, verify `/healthz`, and disable `workers.dev` unless `--keep-workers-dev` is set. |
| `--mcp-domain <host>` | off | Attach a Worker Custom Domain to `<instance>-mcp` (e.g. `mcp.example.com`). Must differ from `--ingest-domain`. |
| `--keep-workers-dev` | off | Keep `workers.dev` enabled after Custom Domains verify. |
| `--access` | off | Protect the MCP Custom Domain with a Self-hosted Cloudflare Access application (Service Token policy) and set `ACCESS_AUD` on `<instance>-mcp`. |
| `--access-allow <rules>` | off | Comma-separated emails or email domains for the Access Allow policy (e.g. `@example.com,alice@example.com`). Implies `--access`. |
| `--source package\|repo` | auto | Deploy bundled package assets (`package`) or a local checkout (`repo` / `--repo <path>`). Override the packaged jobs image with `HAPSU_JOBS_IMAGE`. |
| `--account-id <id>` | auto | Target Cloudflare account ID (or `CLOUDFLARE_ACCOUNT_ID` / `CF_ACCOUNT_ID`). |
| `--verify-timeout <s>` | `120` | Seconds to wait for newly deployed URLs to answer verification checks (`0`–`3600`). |
| `--teardown-on-failure` | off | Automatically delete the entire instance if any init step fails in non-interactive/CI runs (in interactive mode, the recovery menu still runs first). |
| `-y`, `--yes` | off | Skip interactive prompts and run non-interactively using flags and environment variables (also automatic with `--json`, `CI=true`, `HAPSU_NON_INTERACTIVE=1`, or non-TTY). |
| `--dry-run` / `--json` | off | Preview changes or print one machine-readable JSON object on stdout (progress stays on stderr). Failed `--json` runs include a structured `remediation` object (`{ code, title, fix, url? }`). |

</details>

---

## 4. Send a Test Event (Optional)

`hapsu init` already sent a verification `track` event (`hapsu_init_check`) and an `$identify` event (initializing `identity_edges`). You can send an extra test event with `curl` to test any SDK protocol right away:

```bash
# Segment single-event endpoint (HTTP Basic Auth: write key as username, empty password)
curl -i -u "<WRITE_KEY>:" \
  -H "content-type: application/json" \
  "https://<ingest-host>/v1/track" \
  -d '{"event":"Signed Up","userId":"user-1","properties":{"plan":"pro"}}'

# PostHog Capture v1 endpoint (Authorization: Bearer write key)
curl -i -H "authorization: Bearer <WRITE_KEY>" \
  -H "content-type: application/json" \
  "https://<ingest-host>/i/v1/analytics/events" \
  -d '{"created_at":"2026-12-10T00:00:00Z","batch":[{"event":"signed_up","distinct_id":"user-1","properties":{"plan":"pro"}}]}'

# Mixpanel /track endpoint (token inside properties)
curl -i -H "content-type: application/json" \
  "https://<ingest-host>/track?verbose=1" \
  -d '[{"event":"Signed Up","properties":{"token":"<WRITE_KEY>","distinct_id":"user-1","plan":"pro"}}]'
```

> [!NOTE]
> **Ingestion lag (~2 minutes):** Basin Pipelines rolls files every 60 seconds plus commit propagation, so newly sent events become queryable in Basin SQL and MCP after about **2 minutes**. While those 2 minutes pass, connect your MCP client below.

---

## 5. Connect Your MCP Client & Run Your First Query

`hapsu-mcp` serves a stateless **Streamable HTTP** MCP endpoint at `/mcp`. Every route except `GET /healthz` requires authentication.

### Claude Code

```bash
claude mcp add --transport http hapsu "https://<mcp-host>/mcp" \
  --header "Authorization: Bearer <mcp-token>"
```

### Cursor & Other `mcp.json` Clients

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
        "https://<mcp-host>/mcp",
        "--header",
        "Authorization: Bearer <mcp-token>"
      ]
    }
  }
}
```

</details>

> [!TIP]
> **Team access & web connectors:** To protect `hapsu-mcp` with **Cloudflare Access** (including Access Service Tokens or a Cloudflare Zero Trust MCP Server Portal), see [Production Hardening Checklist](./operations.md#1-production-hardening-checklist). Native OAuth (`OAuthResourceServer`) on the Worker is out of scope for v0.

### Run Your First Prompt

Once ~2 minutes have elapsed since `hapsu init` (or your `curl` call), ask your agent:

> *"Check Hapsu status and list the events we've received today."*

Your agent will call `get_status` and `list_events` and report `hapsu_init_check` (plus any `curl` test event you sent).

### See Charts, Funnels & Timelines in the Chat

Hapsu has no dashboard to open. In an MCP Apps-capable client, four tools show their results as interactive views inside the conversation. Try:

- **Time series** (`metric_timeseries`): *"Chart daily event volume for the last 7 days, broken down by event name."*
- **User timeline** (`get_user_timeline`): *"Show the event timeline for `user-1`."* This uses the `curl` test events from step 4. Expand an event to inspect it. If there are more events, **Load older events** adds them.
- **Your own SQL** (`render_chart`): *"Write SQL that counts today's events by platform, and render it as a bar chart."*
- **Funnel** (`funnel`), once your app sends events: *"Show a 30-day funnel from `Signed Up` to `Order Completed`."* Use your own event names. The range buttons rerun the funnel in place.

> [!NOTE]
> **Which clients show the views:** all four were tested live in **`claude.ai`** and **Claude Desktop**. Add `https://<mcp-host>/mcp` as a custom connector:
> - **`claude.ai`** was tested with a static request header, `Authorization: Bearer <mcp-token>`.
> - **Claude Desktop** was tested with a Custom Domain and [Access Managed OAuth](./operations.md#connecting-mcp-clients-behind-cloudflare-access) (Option B).
>
> In MCP clients without MCP Apps support, the same prompts work and the agent gets the results as structured JSON text. `hapsu tool call` prints the same kind of JSON.

<details>
<summary>Or query directly from your terminal (<code>hapsu tool</code>)</summary>

You can also call every read-only MCP tool directly from a shell through the exact same `ToolRegistry`, SQL guard, and `EXPLAIN` scan ceiling used by the Worker:

```bash
export BASIN_SQL_TOKEN="<basin-sql-read-token>"   # or CLOUDFLARE_API_TOKEN
export CLOUDFLARE_ACCOUNT_ID="<account-id>"
export HAPSU_INSTANCE="<instance>"                # or pass --name <instance>; --bucket / HAPSU_BUCKET win over it

hapsu tool list --pretty
hapsu tool call get_schema --pretty               # offline, no credentials required
hapsu tool call get_status --pretty
hapsu tool call list_events '{"days": 1}' --pretty
```

</details>

---

## Next Steps

Now that events are flowing end-to-end from ingest to MCP:

1. **Connect your apps & webhooks:** [Connecting SDKs & Webhooks](./sdks.md) — pinned React Native, Web, Python, and Node setup for Segment, PostHog, and Mixpanel, plus RevenueCat webhooks, instrumentation best practices, and live verification.
2. **Analyze data effectively:** [Agent & Analyst SQL Guide](./sql-guide.md) — configuring your agent (`CLAUDE.md` template), ready-to-run SQL recipes (DAU/MAU, funnels, retention, web traffic, attribution, sessions, revenue), and Basin SQL cost rules.
3. **Harden or clean up:** [Production Operations](./operations.md) — Custom Domains, Cloudflare Access, disabling `workers.dev`, CI/CD upgrades, zero-downtime credential rotation, troubleshooting, and clean teardown (`npx @hapsu/cli@next teardown --name <instance>`).
