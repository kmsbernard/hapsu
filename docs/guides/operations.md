# Production Operations & Lifecycle

Use this guide to take a working Hapsu instance from [Getting Started](./getting-started.md) to a hardened production deployment and operate it day to day: Custom Domains, Cloudflare Access, disabling `workers.dev`, upgrades & CI/CD, zero-downtime credential rotation, monitoring, troubleshooting, and teardown.

**Guides (in order):** [1. Getting Started](./getting-started.md) · [2. Connecting SDKs & Webhooks](./sdks.md) · [3. Agent & Analyst SQL Guide](./sql-guide.md) · **4. Production Operations** · [5. Costs & Spend Bounds](./costs-and-quotas.md) · [6. Privacy, Security & GDPR](./privacy-security-gdpr.md) · [7. Migrating from PostHog](./migrating-from-posthog.md) · [8. Migrating from Mixpanel](./migrating-from-mixpanel.md)

**On this page:** [1. Hardening Checklist](#1-production-hardening-checklist) · [2. Upgrades & CI/CD](#2-upgrading-workers--cicd) · [3. Credential Rotation](#3-credential-rotation-runbook) · [4. Observability](#4-observability--cleanup-monitoring) · [5. Troubleshooting FAQ](#5-troubleshooting-faq) · [6. Teardown](#6-tearing-down-an-instance)

---

## 1. Production Hardening Checklist

Apply these steps **in order** before pointing production mobile or web apps at your instance.

### Step 1: Attach Custom Domains (Strongly Recommended)

Attach Custom Domains to `<instance>-ingest` (e.g. `events.example.com`) and `<instance>-mcp` (e.g. `mcp.example.com`) directly with `hapsu init` (both during initial setup and on an existing instance):

```bash
# Non-interactive (attaches both domains, verifies /healthz, and disables workers.dev)
hapsu init --name <instance> \
  --ingest-domain events.example.com \
  --mcp-domain mcp.example.com \
  --yes

# Or run interactively to pick hostnames from your active Cloudflare zones
hapsu init --name <instance>
```

Pass `--keep-workers-dev` if you want to leave `workers.dev` enabled after attaching. (`hapsu status --name <instance>` shows attached Custom Domains and checks `/healthz` against them; `hapsu teardown --name <instance>` detaches them automatically, though Cloudflare does not automatically delete associated Advanced Certificates on your zone.)

<details>
<summary>Public DNS propagation wait &amp; manual Dashboard alternative</summary>

#### Public DNS Propagation Wait

After attaching a new Custom Domain, `hapsu init` pauses 5 seconds and then queries Cloudflare's public DNS over HTTPS (`cloudflare-dns.com`) for the hostname before requesting `/healthz`. This keeps your local resolver from looking the name up too early and negatively caching it as missing. The whole wait takes at most 60 seconds (or `--verify-timeout` if shorter). On a network that blocks DNS over HTTPS, it pauses slightly longer instead and continues.

This protection is best effort: `--verify-timeout 0` skips the wait, and 5 seconds or less leaves no time for a DNS query. If you interrupt `hapsu init` during the wait, give it about 10 seconds before running it again — the domain then counts as already attached, so the retry does not wait.

> [!TIP]
> **If a new Custom Domain still answers `ENOTFOUND` on your computer only:** Your local DNS resolver likely cached the missing name (for up to 30 minutes). Flush your local DNS cache, try another network, or wait, then run the retry command `hapsu init` printed.

#### Manual Cloudflare Dashboard setup

You can also attach domains manually in **Cloudflare Dashboard > Workers & Pages > `<worker>` > Settings > Domains & Routes > Add > Custom Domain**.

</details>

#### Why Custom Domains Matter in Production

- **Stable SDK endpoint:** Mobile apps keep sending to `events.example.com` even if you later rotate to a new Hapsu instance.
- **First-party web collection:** Serving `events.example.com` under your own domain reduces ad-blocker interference compared to third-party endpoints.
- **Enables Cloudflare Access:** Required to place a Self-hosted Cloudflare Access application in front of `<instance>-mcp` (Step 2 below) and retire its public `workers.dev` route.

#### MCP Tool Result Caching (Workers Caching)

**Activates MCP metadata caching automatically on both `*.workers.dev` and Custom Domains:** `hapsu-mcp` uses **Cloudflare Workers Caching** (not the legacy Workers Cache API), so tool-result caching works out of the box with no Custom Domain prerequisite. After authentication on the public `default` entrypoint (where caching is disabled so auth and MCP transport responses are never cached), cacheable tool calls make an internal `ctx.exports` loopback `GET` request to the dedicated `ToolResultCache` entrypoint (where caching is enabled, with tiered caching by default). Workers Caching keys on the entrypoint, path/query, `ctx.props`, and Worker version — not on the public hostname or request headers — and caches `get_status` (5 min), `resolve_identity` (5 min), `get_user_timeline` (5 min), `list_projects` (5 min), `list_events` (10 min), `metric_timeseries` (10 min), `funnel` (10 min), and `list_property_keys` (15 min), while `get_schema`, `run_sql`, and `render_chart` are not cached. Only successful, non-empty responses are stored (`max-age=<ttl>`); errors and empty results (no rows, or zero in every row of `funnel` `users`, `metric_timeseries` `value` and `get_status` `approx_rows`) use `no-store`, so a first event appears on the next call instead of after the TTL; new deploys start cold because the Worker version is part of the key, and caching is inactive in local dev or CLI `hapsu tool call`. (On a cache miss, scan volume depends on the tool and queried time window — from small metadata probes to multi-month funnels.)

> **Measured cache latency:** Warm MCP tool cache hits measured **p50 4 ms / p95 34 ms** inside Worker `ToolResultCache.fetch` (`cache.lookup_ms`) versus **2,165 ms** on a cold Basin SQL miss.

### Step 2: Protect `hapsu-mcp` with Cloudflare Access (Recommended for Teams)

By default, `hapsu-mcp` authenticates callers with static Bearer tokens (`MCP_AUTH_TOKENS`). For shared team access or web connectors, put Cloudflare Access in front of `mcp.example.com` directly with `hapsu init` (requires Cloudflare Zero Trust enabled on your account and `Account > Access: Apps and Policies > Edit` on your deploy token):

```bash
# Non-interactive (attaches domains, disables workers.dev, creates Access app + policies, sets ACCESS_AUD)
hapsu init --name <instance> \
  --ingest-domain events.example.com \
  --mcp-domain mcp.example.com \
  --access-allow @example.com \
  --yes

# Or add Access to an existing instance that already has an MCP Custom Domain
hapsu init --name <instance> --access-allow @example.com --yes

# Or run interactively to configure Custom Domains and Access step by step
hapsu init --name <instance>
```

- **Service-Token-only policy:** Pass `--access` without `--access-allow` to create a `non_identity` (`any_valid_service_token`) policy. If other internal apps share your Zero Trust account, narrow it to specific Service Tokens in **Zero Trust > Access > Applications**.
- **Existing Access apps & responses:** `--access-allow` applies on creation; pass `--access` on later runs to preserve policies managed in Zero Trust. Under a Service-Token-only policy, requests without a token get HTTP `403`, wrong tokens get `401`, and newly created tokens can answer `401` for a few seconds.
- **Lifecycle & verification:** `hapsu status` checks `ACCESS_AUD` alignment, `hapsu upgrade` handles Access challenges on `/healthz`, and `hapsu teardown` deletes the Access app automatically. At runtime, `hapsu-mcp` verifies `ctx.access.aud` (never trusting raw `Cf-Access-*` headers) and accepts authenticated Access callers without a Bearer token.

> [!NOTE]
> **If `hapsu init --access` says the token may not read Access applications:** Cloudflare returns an empty list rather than an error when a token lacks Access read permission. Add `Account > Access: Apps and Policies > Edit` to your deploy token and re-run (`hapsu status` reports "could not be checked"; `hapsu teardown` warns you to delete the Access app manually).

<details>
<summary>Manual Cloudflare Access setup &amp; connecting MCP clients behind Access</summary>

#### Manual Dashboard setup

1. In **Cloudflare Zero Trust > Access > Applications**, create a **Self-hosted** application for `mcp.example.com` and define who is allowed to reach it.
2. Copy the application's **Application Audience (AUD)** tag.
3. On `<instance>-mcp`, add the plain Worker variable `ACCESS_AUD` set to that AUD tag (via **Workers & Pages > `<instance>-mcp` > Settings > Variables and Secrets**, or Wrangler).

#### Connecting MCP Clients Behind Cloudflare Access

With only the setup above, Access answers a client that has no credentials with a login redirect (HTTP `302`), or `403` under a Service-Token-only policy. MCP clients cannot log in from either. Choose one of these patterns:

- **Option A — Access Service Token (Claude Code, Cursor, `mcp-remote`, CI):**
  1. Create a **Service Token** in *Zero Trust > Access > Service Auth > Service Tokens* and add a **Service Auth** policy to your `mcp.example.com` Access application.
  2. Pass the Service Token headers from your MCP client (when `ACCESS_AUD` is configured on `hapsu-mcp`, no static Bearer token is required):
     ```bash
     claude mcp add --transport http hapsu "https://mcp.example.com/mcp" \
       --header "CF-Access-Client-Id: <client-id>" \
       --header "CF-Access-Client-Secret: <client-secret>"
     ```
     Or in `mcp.json`:
     ```json
     {
       "mcpServers": {
         "hapsu": {
           "url": "https://mcp.example.com/mcp",
           "headers": {
             "CF-Access-Client-Id": "<client-id>",
             "CF-Access-Client-Secret": "<client-secret>"
           }
         }
       }
     }
     ```
- **Option B — Access Managed OAuth (Claude Desktop and other OAuth connectors):**
  People log in through Access, and the client needs no token or header. This needs an Allow policy for those people (`--access-allow`). `hapsu init` does not turn Managed OAuth on, so do it once after Access is set up:
  1. In **Zero Trust > Access controls > Applications**, edit the `<instance>-mcp` application, open **Advanced settings**, and turn on **[Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)**.
  2. Under **Allowed redirect URIs**, add `https://claude.ai/api/mcp/auth_callback`. Claude Desktop uses this URL too. Access refuses to register a client whose redirect URI is not allowed.
  3. In Claude Desktop, open **Settings > Connectors > Add custom connector**, enter `https://mcp.example.com/mcp`, leave the OAuth client fields empty, and connect.

  To use the API instead, send `GET` and then `PUT` to `/accounts/<account-id>/access/apps/<app-id>`. `PUT` replaces the application, so send back the fields from `GET` and add:
  ```json
  {
    "oauth_configuration": {
      "enabled": true,
      "dynamic_client_registration": {
        "enabled": true,
        "allowed_uris": ["https://claude.ai/api/mcp/auth_callback"]
      },
      "grant": { "access_token_lifetime": "15m", "session_duration": "24h" }
    }
  }
  ```
  **Tested live on 2026-12-10** with the API method and the Claude Desktop app on macOS: the login worked and all four MCP Apps tools showed interactive views ([details](../evidence/mcp-apps-managed-oauth.md)). **NOT OBSERVED**: renewing the login after the access token expires.

  > **Fixed ([#192](https://github.com/kmsbernard/hapsu/issues/192), [PR #195](https://github.com/kmsbernard/hapsu/pull/195)):** With Managed OAuth on, Access answers requests without credentials with HTTP `401` instead of `302`. `hapsu init`, `hapsu status` and `hapsu upgrade` now recognize that `401` when its `WWW-Authenticate` header has a `Bearer` challenge whose `resource_metadata` URL is Access's own and on the probed hostname. `hapsu status` then shows `HTTP 401 (Access-protected)`. CLI builds without this fix show a plain `/healthz HTTP 401` for `<instance>-mcp` even though the instance is healthy. The fix was tested offline only; it has **not** been re-run against a live instance with Managed OAuth.
- **Option C — Cloudflare Zero Trust MCP Server Portal (NOT OBSERVED):**
  A [portal](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/) puts several MCP servers behind one URL. Hapsu has not been tested behind one, so it is not known whether a portal passes `_meta` and `resources/read` through, which the interactive views need. Cloudflare's docs say MCP Apps are available through portals. How the portal signs in to Hapsu depends on your setup:
  - **Access does not protect `mcp.example.com`:** the portal can send a Bearer token from `MCP_AUTH_TOKENS`.
  - **Access protects `mcp.example.com`:** a Hapsu Bearer token alone is stopped by Access before it reaches the Worker. Cloudflare documents two ways that should fit: the portal signs in through Managed OAuth (Option B, with the portal's callback URLs also allowed), or it sends the two Service Token headers from Option A as custom headers.
- **Option D — Bearer tokens only (solo / small team):**
  Leave `ACCESS_AUD` unset and distribute rotated tokens via `MCP_AUTH_TOKENS`.

*Native OAuth (`OAuthResourceServer`) on the Worker is out of scope for v0.*

</details>

### Step 3: Disable `workers.dev` After Verifying Your Custom Domains

`hapsu init` disables `workers.dev` automatically on each Worker whose Custom Domain verifies `/healthz` (unless `--keep-workers-dev` is passed). If you attached Custom Domains manually in the dashboard, verify `https://events.example.com/healthz` and `https://mcp.example.com/mcp` work, then **disable the `workers.dev` route** on `<instance>-mcp` (and optionally `<instance>-ingest`) under **Workers & Pages > `<worker>` > Settings > Domains & Routes**.

- **Why:** If Cloudflare Access protects `mcp.example.com` while `<instance>-mcp.<subdomain>.workers.dev` remains enabled, callers could still hit the `workers.dev` hostname directly.
- **`hapsu-jobs` is always private** (`workers_dev: false`, `preview_urls: false`) and never has a public URL.
- **`hapsu upgrade` preserves your `workers.dev` setting:** Before deploying, `hapsu upgrade` queries each Worker's remote `workers.dev` state (failing closed if unreadable) so future upgrades never accidentally re-enable `workers.dev`.

### Step 4: Tune Spend Bounds, Privacy Variables & Project Keys

Before sending production traffic, review these Worker settings:

| Setting | Worker | Production recommendation |
|---|---|---|
| `QUOTA_DAILY_BYTES` / `QUOTA_HOURLY_BYTES` | `<instance>-ingest` | Default `100GB`/`12GB` per key (worst case ~$6/day ≈ $180/mo per key). For smaller apps, lower to e.g. `10GB`/`2GB` (~$0.60/day cap). See them with `hapsu quota show --name <instance>` and change them with `hapsu quota set --daily <size> --hourly <size> --name <instance>` (one settings call that keeps the write keys and secrets; nothing is redeployed). See [Costs & Spend Bounds](./costs-and-quotas.md#how-to-tune-write-key-budgets). |
| `INGEST_WRITE_KEYS` | `<instance>-ingest` | A plain-text variable, changed with `hapsu keys add <project>` and `hapsu keys remove <key>`. Create separate keys per app/platform (mobile, web, backend) and per environment (`app-prod`, `app-staging`) so you can revoke one key without touching others. Anyone with Workers read access on the account can see the keys, so a backend-only key is not private either. See [Connecting SDKs](./sdks.md#5-write-keys--multi-project-routing). |
| `PRIVACY_COLLECT_IP`, `PRIVACY_COLLECT_USER_AGENT`, `PRIVACY_STRIP_URL_QUERY` | `<instance>-ingest` | Defaults: `false`, `true`, `false`. Must be exact `"true"` or `"false"` (anything else, including empty string, returns `503`). See [Privacy, Security & GDPR](./privacy-security-gdpr.md#1-ip-address--geolocation-policy). |
| `DEFAULT_PROJECT_ID` | `<instance>-mcp` | Optional. Sets the default `project_id` filter for convenience tools (`get_status`, `list_events`, `list_property_keys`, `resolve_identity`, `get_user_timeline`, `metric_timeseries`, `funnel`). Remember `project_id` is **not** a security boundary. |
| `MAX_SCAN_BYTES` | `<instance>-mcp` | Default `200000000000` (200 GB ≈ `$0.50` worst case per query). Lower if you want stricter per-query cost control. |
| Cloudflare Billing Notifications | Account | Set up monthly usage alerts in **Cloudflare Dashboard > Notifications** (Cloudflare has no account-wide hard spending cap). |

---

## 2. Upgrading Workers & CI/CD

Redeploy updated Worker code without touching R2 buckets, Basin Catalog, Pipelines, secrets, or custom variables:

```bash
export CLOUDFLARE_API_TOKEN="<deploy-token>"

# Preview what will be redeployed (also validates remote stream schemas)
hapsu upgrade --name <instance> --dry-run

# Upgrade all three Workers (ingest, mcp, jobs)
hapsu upgrade --name <instance>

# Or upgrade a single Worker
hapsu upgrade --name <instance> --only ingest
```

*(In an interactive terminal, `--name` is optional when Hapsu can auto-discover your instance; non-interactive mutations always require `--name`.)*

### What `hapsu upgrade` Preserves and Checks

- **Secrets:** Preserves all existing Worker Secrets (`INGEST_WEBHOOK_*`, `MCP_AUTH_TOKENS`, `BASIN_SQL_TOKEN`, `HAPSU_CATALOG_TOKEN`, etc.).
- **Plain variables:** Preserves all operator-configured plain variables (`INGEST_WRITE_KEYS`, `QUOTA_*`, `PRIVACY_*`, `MAX_SCAN_BYTES`, `HAPSU_NAMESPACE`, `ACCESS_AUD`, `DEFAULT_PROJECT_ID`, etc.). Every Hapsu redeploy of an existing ingest Worker (`hapsu upgrade`, an `hapsu init` resume or repair) runs `wrangler deploy --keep-vars`; only the first `hapsu init` deploy, which creates the Worker, sends the new map in its config without the flag. A manual `wrangler deploy` of `<instance>-ingest` without `--keep-vars` deletes `INGEST_WRITE_KEYS`, and ingest then answers `503 config_error` until the map is restored (`hapsu keys migrate`). After any `hapsu keys` change, a manual `wrangler deploy` in a terminal also asks to confirm, because the Worker was last updated through the API; that prompt is expected. If a new Hapsu release changes a default variable value, apply it explicitly in the Cloudflare Dashboard or via Wrangler if you want the new default.
- **`workers.dev` setting:** Preserves each Worker's remote `workers.dev` enabled/disabled state (fails closed if Cloudflare's API cannot be read). When `workers.dev` is disabled, `hapsu upgrade` still verifies the active deployment and checks `/healthz` on any attached Custom Domain. Pass `--skip-verify` only if private ingress blocks unauthenticated `/healthz`.
- **Instances made before 0.1.0-rc.6:** their write keys are a Worker secret, which cannot be read back. Run `hapsu keys migrate --name <instance>` once to move the keys to the `INGEST_WRITE_KEYS` variable ([#320](https://github.com/kmsbernard/hapsu/issues/320)). Older releases did not print the map itself: `hapsu init` printed the write key and the project separately (`credentials.write_key` and `project` with `--json`). Build the map from them as `{"<write key>":"<project>"}`, add an entry for every other key the secret holds (for example ones set with `wrangler secret put`), and paste that. The import replaces the secret with exactly the map you paste: any key left out stops working. Each pasted key is checked against the live Worker, and the import refuses when the Worker has no public URL, but passing checks do not prove the paste holds every key the secret had. Until then the keys keep working, but `hapsu keys list`, `add` and `remove` refuse.
- **Upgrading from 0.1.0-rc.2 or earlier:** make sure no GDPR erase request is in progress first (no running `<instance>-jobs-gdpr` instance and no `open_batch` in the job's `status`); a batch the older job planned is not migrated to the shared-ID erase rules ([privacy guide](./privacy-security-gdpr.md), #252). Downgrading is not supported before 1.0.
- **History imports after upgrading from 0.1.0-rc.4 or earlier:** the import stager now drops rows identical to one already staged in the same batch ([#265](https://github.com/kmsbernard/hapsu/issues/265)). A day that was imported with repeated rows (seen on some Mixpanel projects) gets new chunk IDs for the chunks whose contents change the first time a later run stages it again, and that run loads those chunks once more. The loader skips chunk IDs it already knows, so unchanged chunks do not reload. Queries collapse the extra rows by `event_id`. Re-runs after that skip the day as before.
- **Stream schema guard (no bypass):** Basin Pipelines stream schemas cannot be modified in place after creation. Before deploying any Worker, `hapsu upgrade` compares both remote stream schemas (`events`, `identity_edges`) against the selected checkout or npm package (column names, types, required flags). Any mismatch or unreadable schema stops the upgrade across `--dry-run`, `--only`, and `--skip-verify`.
  - **Example:** Instances created with an older schema cannot be upgraded in place to a release with new columns. Either keep deploying matching assets, or provision a new instance with `hapsu init`, migrate SDK traffic, and retire the old instance with `hapsu teardown` once its data is no longer needed.

### CI/CD Automation Example (GitHub Actions)

<details>
<summary>Expand GitHub Actions workflow template (daily status checks &amp; manual upgrades)</summary>

With the published `@hapsu/cli` npm package (`--source package`), you can automate upgrades and daily health checks in CI without Docker or a Hapsu repo checkout:

```yaml
# .github/workflows/hapsu-ops.yml
name: Hapsu Operations

on:
  workflow_dispatch:
    inputs:
      action:
        type: choice
        options: [status, upgrade-dry-run, upgrade]
        default: status
      hapsu_version:
        description: "npm version or dist-tag of @hapsu/cli to deploy (pin a specific version for production, or use 'next' during v0 prerelease)"
        default: "next"
  schedule:
    - cron: "15 1 * * *" # daily status check (UTC)

jobs:
  run:
    runs-on: ubuntu-latest
    env:
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
      HAPSU_ANALYTICS_TOKEN: ${{ secrets.HAPSU_ANALYTICS_TOKEN }}
      CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
      HAPSU_INSTANCE: ${{ vars.HAPSU_INSTANCE }}
      HAPSU_NO_STORED_AUTH: "1"
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 24

      - name: Check instance status & Pipelines drops
        if: github.event_name == 'schedule' || inputs.action == 'status'
        run: npx -y "@hapsu/cli@${{ inputs.hapsu_version || 'next' }}" status --name "$HAPSU_INSTANCE" --hours 24

      - name: Upgrade dry-run
        if: inputs.action == 'upgrade-dry-run'
        run: npx -y "@hapsu/cli@${{ inputs.hapsu_version }}" upgrade --name "$HAPSU_INSTANCE" --source package --dry-run

      - name: Upgrade Workers
        if: inputs.action == 'upgrade'
        run: npx -y "@hapsu/cli@${{ inputs.hapsu_version }}" upgrade --name "$HAPSU_INSTANCE" --source package
```

> [!NOTE]
> During the v0 prerelease, use the `next` dist-tag (or pin an exact prerelease version from [`@hapsu/cli` on npm](https://www.npmjs.com/package/@hapsu/cli)) rather than `latest`, which still points to the `0.1.0-rc.0` bootstrap stub without a matching container image. For reproducible production CI upgrades, pin an exact published version rather than a moving dist-tag. To deploy unreleased commits from a local checkout instead, run `node packages/cli/dist/hapsu.js` with `--source repo`.

</details>

---

## 3. Credential Rotation Runbook

Rotate credentials without downtime using the procedures below. Never commit tokens to git.

> **Note on Terraform token management:** If you manage Cloudflare Account API Tokens with Terraform, be aware that token values are stored in `terraform.tfstate`. Only do so with encrypted, strictly access-controlled remote state — otherwise prefer creating and rotating tokens manually in the Cloudflare Dashboard.

### 1. Ingest Write Keys (`INGEST_WRITE_KEYS`) — Zero Downtime

`INGEST_WRITE_KEYS` on `<instance>-ingest` is a plain-text Worker variable holding a JSON map of `{"<write-key>": "<project-id>"}`. Write keys ship inside client apps, so they are not secret: anyone with Workers read access on the account can read them, including a key used only by your backend. Each `hapsu keys` change is one Workers settings call that keeps every other key and binding; nothing is redeployed, and new isolates use the new map within seconds.

> **One write-key change at a time (pre-v0 limit).** Do not run `hapsu keys` commands or `hapsu init` against one instance from two places at once: two concurrent changes to the map are not detected, and the later one can drop the other's key. If a command reports that the settings write failed, check `hapsu keys list --name <instance>` before running it again.

1. Add a new key for the same project. The other keys are unchanged:
   ```bash
   hapsu keys add app-prod --name <instance>
   ```
   It prints the new key, its `key_id`, and the SDK snippets.
2. Roll out the new key to your apps and servers.
3. Once traffic on the old key stops (or immediately if leaked — see [Troubleshooting FAQ](#5-troubleshooting-faq)), remove it by the key or its `key_id`:
   ```bash
   hapsu keys list --name <instance>      # every key, its project and key_id
   hapsu keys remove <old key or key_id> --name <instance>
   ```
   Ingest refuses the old key from then on and drops what apps still send with it: Segment and PostHog clients get `401`, while Mixpanel clients get `200` with `{"status": 0, "error": "invalid token"}` (watch for that, not for a 401). Pass the key or `key_id` exactly as `hapsu keys list` shows it; a value that matches more than one key is refused. `hapsu keys remove` never removes the last key.

On an instance made before 0.1.0-rc.6 the map is still a secret: run `hapsu keys migrate --name <instance>` once first (see [What `hapsu upgrade` Preserves and Checks](#what-hapsu-upgrade-preserves-and-checks)).

### 1b. Webhook Source Tokens & HMAC Signing Secrets (`INGEST_WEBHOOK_<SOURCE>`)

Each webhook source has its own optional JSON-array secret on `<instance>-ingest` (for example `INGEST_WEBHOOK_REVENUECAT`, holding `[{"project":"...","token":"...","signing_secret":"..."}]`). `hapsu status` reports which sources have a secret configured (never values), and `hapsu upgrade` preserves them.

- **Token rotation (zero downtime):** Worker secrets cannot be read back, so keep the token (and signing secret, if set) printed by `hapsu webhook add` in a secret manager. To rotate without downtime, write both the old and new `{project, token, signing_secret?}` entries with `npx wrangler secret put INGEST_WEBHOOK_REVENUECAT --name <instance>-ingest`, update the `Authorization` header in RevenueCat, then remove the old entry.
- **HMAC signing secret rotation:** RevenueCat invalidates the previous signing secret immediately when rotated; deliveries return `401` until `INGEST_WEBHOOK_REVENUECAT` is updated and are recovered automatically by RevenueCat's retries (up to ~80 minutes).

### 2. MCP Bearer Tokens (`MCP_AUTH_TOKENS`)

`MCP_AUTH_TOKENS` on `<instance>-mcp` accepts multiple comma- or whitespace-separated tokens (each must be `>= 32` characters; shorter tokens are ignored, and an empty secret fails closed). The secret cannot be read back, and Hapsu stores no copy of the token.

**One step, with the CLI (also for a lost token):**

```bash
hapsu mcp-token rotate --name <instance>
```

It replaces `MCP_AUTH_TOKENS` with one new token (no redeploy), checks it with an authenticated MCP `tools/list`, and prints it once; save it in your secret manager. Every previous token stops working at once: MCP clients get `401` until you give them the new token. It asks first (`--yes` without a terminal, where `--name` is also required, even with `--dry-run`). Behind Cloudflare Access (an Access application or `ACCESS_AUD` on its Custom Domain), or when the MCP Worker has no public URL, it still replaces the token but skips the check and says so. `--dry-run` changes nothing and issues no token. If the answer to the write is lost, the new token is checked with `tools/list`: accepted, the run succeeds as usual; otherwise the outcome is unknown, no token is printed, and running the command again is safe (it issues another token).

`--json` prints `{ok, instance, mcp_token, mcp_url, verified, replaced}` at the end. For automation:

| Exit | JSON | Meaning |
|---|---|---|
| 0 | `ok: true` | Replaced; `verified: false` when it could not be checked (Access or no public URL). |
| 1 | `ok: false`, `mcp_token` set, `replaced: true` | Replaced, but the new token was not accepted in time. Keep it: the old tokens no longer work. |
| 1 | `ok: false`, `error` only | Nothing was written, or the outcome is unknown. Run it again. |

**Zero downtime, with Wrangler** (old and new token accepted together while you update clients):

1. Generate a new token (`openssl rand -hex 32`).
2. Add the new token alongside the old one:
   ```bash
   npx wrangler secret put MCP_AUTH_TOKENS --name <instance>-mcp
   # Paste: <new-token>,<old-token>
   ```
3. Update your MCP clients (Claude Code, Cursor, MCP Server Portal).
4. Run `npx wrangler secret put MCP_AUTH_TOKENS --name <instance>-mcp` again with `<new-token>` only.

### 3. Basin SQL Read Token (`HAPSU_SQL_TOKEN` → `BASIN_SQL_TOKEN`) — Zero Downtime

These steps apply only when `BASIN_SQL_TOKEN` holds a token of its own (`HAPSU_SQL_TOKEN` was set at init). Without one, `BASIN_SQL_TOKEN` holds the data token, and on a shared-token instance (see §4 below) that is also the deploy token. Replacing only the MCP secret and then revoking that token breaks the sinks, catalog maintenance and the jobs Worker, so follow §4 below (R2 Data / Catalog Token) instead.

1. Create a new token with **Basin SQL Read**, **Basin Catalog Read**, and **R2 Storage Read**.
2. Update the secret on `<instance>-mcp`:
   ```bash
   npx wrangler secret put BASIN_SQL_TOKEN --name <instance>-mcp
   ```
3. Verify a query (`get_status` via MCP or `hapsu tool call get_status`), then revoke the old token in the Cloudflare Dashboard.

### 4. R2 Data / Catalog Token (`HAPSU_DATA_TOKEN`) — Multi-Location Update

`hapsu init` stores `HAPSU_DATA_TOKEN` (R2 Admin Read & Write + Basin Catalog write) in the places below. An explicit `HAPSU_DATA_TOKEN` always wins: if it is set, it is the data token, even with `--single-token`. `hapsu init` reuses the deploy token as the data token (a **shared-token instance**) when no `HAPSU_DATA_TOKEN` was set and either `--single-token` was passed or the guided setup's "Reuse the deploy token" choice was picked, or when `HAPSU_DATA_TOKEN` was set to the deploy token itself. The data token is then the deploy token that `hapsu init` ran with: `CLOUDFLARE_API_TOKEN` (or `CF_API_TOKEN`) if set, otherwise the token pasted in the guided setup or saved by `hapsu auth login`. That deploy token is then in the first three places, and also in the MCP Worker unless a separate `HAPSU_SQL_TOKEN` was set. A deploy token you saved later, or one that differs from the one init used, is not in any of them.

| Where | Set by `hapsu init` as |
|---|---|
| Pipelines sinks `<prefix>_events_sink` and `<prefix>_identity_edges_sink`, where `<prefix>` is the instance name with `-` replaced by `_` (for `hapsu-demo`: `hapsu_demo_events_sink`, `hapsu_demo_identity_edges_sink`) | `--catalog-token` when the sink is created |
| Basin Catalog maintenance (compaction and snapshot expiration) on bucket `<instance>` | `--token` when maintenance is enabled |
| `HAPSU_CATALOG_TOKEN` on `<instance>-jobs` | Worker secret |
| `BASIN_SQL_TOKEN` on `<instance>-mcp`, when no separate `HAPSU_SQL_TOKEN` was given at init | Worker secret |

No `hapsu` command replaces this token. `hapsu init --name <instance>` on an existing instance leaves sinks, maintenance credentials and Worker secrets unchanged, and `hapsu upgrade` preserves secrets. Replace it by hand with the steps below. Every step changes the existing resource in place: nothing is deleted or recreated, and no stored data is touched.

> **Verified on 2026-12-17 on one `--single-token` instance only** (rc.5, Wrangler 4.169.0). What that run did and saw, and nothing more:
> - With the new token as the deploy token and the old token still valid, it ran the commands of steps 1, 2 and 3, then the two calls of step 5, then the two calls of step 6, in that order. Every call succeeded and nothing had to be recreated. Both sinks went from version 1 to 2, and each `update_tables` response showed `"outdated": false`.
> - It read the sink and pipeline IDs from the API listings (`GET .../pipelines/v1/sinks` and `GET .../pipelines/v1/pipelines`). It also confirmed that the `wrangler ... get` commands of step 4 print the same IDs.
> - 255 track and 12 identify events were sent before, during and after steps 5 and 6, about one per second for six and a half minutes. Every one landed exactly once, and data stored before the change stayed queryable.
> - It then deleted the old token. With the new token alone, it confirmed: 5 track and 2 identify events were accepted and landed; an MCP `run_sql` query worked; a TTL dry run completed with exit code 0; the credential status probe answered `valid`; and `hapsu status` showed 0 Pipelines drops on both pipelines.
>
> **Not tested:**
> - An instance with a separate `HAPSU_DATA_TOKEN`. The same places and commands apply, but that case was not run.
> - Recovering after the old token has already expired or been revoked. The steps are the same, but what the sinks do with records that arrive while their token is invalid was not observed, so those records may be lost. Finish the steps as soon as you can.
> - An actual compaction run and an actual snapshot-expiration run with the new credential. Only the stored credential was probed (step 9).
> - Repeating a step after a failed check: in the verified run no step and no check failed.

**The replacement token.** On a shared-token instance the new token replaces the old one everywhere: it becomes the deploy token you run these steps with and the token stored in all four places. The verified run gave it these permissions, all on the account:

- Workers Scripts Write
- Workers R2 Storage Write
- Workers R2 Data Catalog Write
- Workers R2 SQL Read (needed because it also becomes `BASIN_SQL_TOKEN`; the ordinary deploy token template does not include it)
- Pipelines Write
- Workers Containers Write
- Billing Read
- Account Analytics Read (for the Pipelines drop metrics in `hapsu status`; without it, or a separate `HAPSU_ANALYTICS_TOKEN`, drops show as unavailable)

On an instance with a separate data token, keep the two apart. Run the steps with your deploy token, and put only the new data token (R2 Admin Read & Write and Basin Catalog write) in the places below. `BASIN_SQL_TOKEN` gets the data token only if no separate `HAPSU_SQL_TOKEN` was set.

Set `CLOUDFLARE_API_TOKEN` (the token the steps run with) and `CLOUDFLARE_ACCOUNT_ID` in the shell. `<new-data-token>` below is the new token that goes into the instance. Create it first, and revoke the old one only at step 8.

1. **`BASIN_SQL_TOKEN` on the MCP Worker** (skip if a separate `HAPSU_SQL_TOKEN` was given at init). The Worker keeps its other secrets and bindings:
   ```bash
   npx wrangler secret put BASIN_SQL_TOKEN --name <instance>-mcp
   ```
2. **`HAPSU_CATALOG_TOKEN` on the jobs Worker.** The Worker keeps its other secrets, bindings, Workflows and containers:
   ```bash
   npx wrangler secret put HAPSU_CATALOG_TOKEN --name <instance>-jobs
   ```
3. **Basin Catalog maintenance credential.** Run both `enable` commands again with `--token`, as `hapsu init` does; this replaces the stored credential:
   ```bash
   npx wrangler basin catalog compaction enable <instance> --target-size 128 --token "<new-data-token>"
   npx wrangler basin catalog snapshot-expiration enable <instance> --older-than-days 1 --retain-last 5 --token "<new-data-token>"
   ```
   Wrangler prints no credential field. The catalog details API (`GET /accounts/{account_id}/r2-catalog/<instance>`) reports `credential_status: "present"` both before and after, so it does not show which token is stored. Step 9 checks that.
4. **Look up the sink and pipeline IDs.** Wrangler has no sink update command, but `get` prints each `ID`. `<prefix>` is the instance name with `-` replaced by `_`. The API listings `GET .../pipelines/v1/sinks` and `GET .../pipelines/v1/pipelines` give the same IDs:
   ```bash
   npx wrangler basin pipelines sinks get <prefix>_events_sink            # ID:
   npx wrangler basin pipelines get <prefix>_events_pipeline              # ID:
   npx wrangler basin pipelines sinks get <prefix>_identity_edges_sink
   npx wrangler basin pipelines get <prefix>_identity_edges_pipeline
   ```
5. **Events sink: update the token, then move its pipeline.** [Update Sink](https://developers.cloudflare.com/api/pipelines/sinks/methods/update/) changes the token in place and creates a new sink version. The pipeline keeps using the old version, and the API reports it as `"outdated": true`, until [Update Pipeline Tables](https://developers.cloudflare.com/api/pipelines/methods/update-tables/) moves it. Run the two calls one after the other:
   ```bash
   curl -X PATCH "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/pipelines/v1/sinks/<events-sink-id>" \
     -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
     -d '{"config":{"token":"<new-data-token>"}}'
   # response: "version" one higher than before (2 for a sink never updated); the token is never returned

   curl -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/pipelines/v1/pipelines/<events-pipeline-id>/update_tables" \
     -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"
   # response: "outdated": false, the sink at the new version, "status": "running"
   ```
   In the verified run the events pipeline still showed `running` in the two minutes it was polled after `update_tables`, ingest kept answering `200`, and no record was lost or duplicated.
6. **Identity_edges sink: the same two calls** with `<identity-edges-sink-id>` and `<identity-edges-pipeline-id>`.
7. **Optional check before revoking (not part of the verified run).** `GET .../pipelines/v1/pipelines/<pipeline-id>` should show `"outdated": false` for both pipelines. The verified run saw this only in the `update_tables` responses. Checks made while the old token is still valid cannot show that a place was missed; step 9 can.
8. **Revoke or delete the old token.**
9. **Check with the new token only.** Do this after step 8: a place still holding the old token fails only now. The verified run made each check below after deleting the old token:
   - `hapsu status --name <instance>`: Pipelines drops stay `0` for both pipelines.
   - Ingest: send a test event (track and identify); ingest answers `200`.
   - MCP: about two minutes later, query the event through MCP (for example `run_sql`). This exercises `BASIN_SQL_TOKEN` and the sinks.
   - Jobs: start a TTL dry run. It starts the jobs container, which loads both tables through the catalog with `HAPSU_CATALOG_TOKEN` and commits nothing:
     ```bash
     npx wrangler workflows trigger <instance>-jobs-ttl '{"dryRun":true}'
     npx wrangler workflows instances describe <instance>-jobs-ttl latest   # Status: Completed, Success: Yes
     ```
     The verified run read the result through the Workflows API (`status: complete`, exit code 0). `instances describe` is another way to read it.
   - Catalog maintenance credential: the [credential status probe](https://developers.cloudflare.com/api/basin-catalog/credentials/methods/status/) tests the stored credential against the catalog:
     ```bash
     curl "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/basin-catalog/<instance>/credential/status" \
       -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"   # "result": {"status": "valid"}
     ```
   If a check fails, read its error and when it started before changing anything. A place still holding the old token is one possible cause; others include the ones under [Troubleshooting FAQ](#5-troubleshooting-faq). Note the limits of the checks:
   - `hapsu status` counts drops over the last 24 hours, so drops from before the fix still show after it.
   - Repeating a sink PATCH creates another sink version and needs `update_tables` again.
   - Re-running a step after a failed check was not tested.

### 5. Deploy & Analytics Tokens (`CLOUDFLARE_API_TOKEN`, `HAPSU_ANALYTICS_TOKEN`)

On an instance where `hapsu init` did not reuse the deploy token as the data token, neither token is stored inside any Worker, sink or catalog setting. Create a replacement token with the same permissions in the Cloudflare Dashboard, update your local keychain (`hapsu auth login`) or shell / CI secrets, verify with `hapsu status --name <instance>`, and revoke the old token.

On a shared-token instance (`hapsu init` reused the deploy token as the data token; see §4 above), the deploy token `hapsu init` ran with is also the data token. It is stored in the sinks, the catalog maintenance credential and the jobs Worker, and in the MCP Worker unless `HAPSU_SQL_TOKEN` was set. Revoking it after only the steps above breaks ingestion into the tables, MCP queries and jobs. Replace it in every place with §4 above (R2 Data / Catalog Token) before revoking it. A separate `HAPSU_ANALYTICS_TOKEN` is never stored in the instance.

---

## 4. Observability & Cleanup Monitoring

### Listing Instances (`hapsu instances`)

```bash
hapsu instances                 # every Hapsu instance in the account, read-only
hapsu instances --json
```

It lists each name with Workers carrying its `HAPSU_INSTANCE` marker, or a `hapsu-<label>` R2 bucket, and its state: `complete` (the three Workers and the bucket exist; not a health check), `partial — missing <part>`, or `partial — bucket only, unverified` (for example a half-finished `hapsu init` or a `provision.py` stack). `default` marks the default instance stored by `hapsu init`. If the token may not list the R2 buckets or read a Worker's settings, the command fails rather than report that part as missing (R2 not enabled on the account counts as no buckets). Nothing is kept locally, and the full account ID is never printed (`--json` gives `account_id_short`). Inspect one with `hapsu status --name <instance>`.

### Instance Health & Pipelines Drop Metrics (`hapsu status`)

```bash
export CLOUDFLARE_API_TOKEN="<deploy-token>"
# Optional if deploy token lacks Account Analytics Read:
export HAPSU_ANALYTICS_TOKEN="<analytics-read-token>"

hapsu status --name <instance>                # last 24 hours (default)
hapsu status --name <instance> --hours 168    # up to 720 hours (30 days)
hapsu status --name <instance> --json
```

`hapsu status` checks:
- R2 bucket, Basin Catalog, compaction & snapshot expiration (`1d`) settings.
- Both streams, sinks, and pipelines (`events`, `identity_edges`).
- All three Workers, attached Custom Domains, Cloudflare Access status, configured webhook source names, and all `hapsu-jobs` Workflows (TTL, GDPR, and `ImportWorkflow` — including live batch progress while a PostHog import is running, the latest watermark day when complete, and a reminder if temporary `POSTHOG_API_KEY` is still stored on `<instance>-jobs`).
- **Deployed version**: the line `Version     deployed <version>, CLI <version>` shows the Hapsu release `<instance>-mcp` was deployed from (its `HAPSU_VERSION` variable) beside the running CLI's version, so a mismatch is visible; `--json` has it as `version: {"deployed": ..., "cli": ...}`. An instance deployed before the version was recorded shows `deployed unknown` (`null` in JSON) and status still succeeds; `hapsu upgrade` records it.
- **Pipelines drop metrics** (`pipelinesOperatorAdaptiveGroups` + `pipelinesUserErrorsAdaptiveGroups`): `records_in`, `decode_errors`, `dropped`, and per-`errorFamily/errorType` breakdown. Cloudflare samples these counts, so they are estimates and may read `0` at low volume even when every event was stored.

### Runtime Signals

| Signal | Where | What to watch |
|---|---|---|
| `GET /healthz` | `<instance>-ingest`, `<instance>-mcp` | Unauthenticated liveness probe (`{"ok":true,"service":"..."}`). `<instance>-jobs` has no public URL. |
| `ingest.quarantine_sample` | `<instance>-ingest` Workers Logs (`npx wrangler tail <instance>-ingest`) | Primary indicator for rejected/invalid events. Emitted on the first occurrence of every `(stage, stream, reason)` per isolate and at `QUARANTINE_SAMPLE_RATE` (default `0.1`, `0` disables, `1` logs every request) thereafter. Logs only stage, stream, reason, schema column/issue codes, counts, `project_id`, and non-secret `key_id` — **never** payload values, event names, user IDs, write keys, or IPs. |
| `ingest.not_found` | `<instance>-ingest` Workers Logs (`npx wrangler tail <instance>-ingest`) | One `warn` line per request that matched no route (the answer stays `404 {"error":"not_found"}`). Logs only `method` and a sanitized `path`: no header, body, query string or IP. Every segment is logged as `<N chars>`, slashes kept, except one case: when the end of the path has the shape of one Hapsu route (for example `/v1/batch` or `/v1/projects/:writeKey/settings`), that route's fixed words are shown in place, so `/<6 chars>/v1/batch` shows an extra path prefix and `/<2 chars>/v1/batch` a doubled `/v1`. A route's key or token slot, and anything after a webhook endpoint (`/webhooks/<provider>/...`), is always `<N chars>`, even when the value spells a route word, and a path that matches no route or two equally long routes shows lengths only, because a misconfigured SDK can put a write key, a webhook token or user data in the path. The path is cut at 200 characters (`path_truncated: true`). |
| `get_status` tool | `hapsu-mcp` / `hapsu tool call --name <instance>` | Data freshness (latest `__ingest_ts` / `received_at`), lag in seconds, 365-day TTL retention window, approximate row counts, quarantine counters, `reset_past` warnings, and unknown/inferred SDK counts. |
| `serverInfo.version` | MCP `initialize` response | The Hapsu release `<instance>-mcp` was deployed from. `0.0.0` means it was deployed without the CLI, or by a CLI that did not set the version yet (`hapsu upgrade` sets it). |
| Pipelines drop metrics | `hapsu status` | Should stay `0` because `hapsu-ingest` pre-validates every record before `send()`. Non-zero drops indicate schema drift or sink credential issues. |

### Monitoring Weekly TTL & GDPR Jobs (`hapsu-jobs`)

- **Schedule:** `TtlWorkflow` runs every **Sunday at 18:37 UTC** and chains `GdprWorkflow` as its final step.
- **Workflow execution history:** Inspect `<instance>-jobs-ttl` and `<instance>-jobs-gdpr` runs in **Cloudflare Dashboard > Workflows** (or `npx wrangler workflows instances list <instance>-jobs-ttl`).
- **GDPR batch audit reports:** Every completed GDPR batch writes an identifier-free report to `r2://<instance>/hapsu-jobs/gdpr/batches/<batch_id>/report.json` with counts of deleted rows, tombstones, rewritten files, `deferred` partitions, `reingested_after_deletion`, `duration_ms`, and `peak_memory_mb`. `hapsu queue-delete-user history --name <instance>` lists the latest 20 batches with their deleted-row counts, and `history --json` prints each report in full ([privacy guide](./privacy-security-gdpr.md#viewing-past-deletion-batches)).
- **Self-healing compaction:** If a GDPR batch crashes while Basin Catalog compaction is paused, the next `GdprWorkflow` `plan` step automatically detects and restores the saved compaction setting before proceeding.

---

## 5. Troubleshooting FAQ

| Symptom | Likely cause | How to diagnose & fix |
|---|---|---|
| **Events returned `200`, but do not appear in MCP / SQL** | 1. Ingestion lag (~2 min).<br>2. Query `__ingest_ts` window missed the write time.<br>3. Wrong `project_id` filter (the result carries an `unknown_project` or `no_rows_for_project` warning).<br>4. Event was **quarantined** (batch still returns `200`). | 1. Wait ~2 minutes and call `get_status` to check `latest_ingest_ts` and quarantine counters.<br>2. Stream live logs with `npx wrangler tail <instance>-ingest` and look for `ingest.quarantine_sample` (shows exact schema column/reason).<br>3. Run `hapsu status --name <instance>` to verify `dropped = 0`.<br>4. Call `list_projects` to see the `project_id`s that have data. |
| **SDK gets `404 {"error":"not_found"}`, or sends and nothing arrives** | The SDK points at a path or method Hapsu does not serve: a wrong `host` / `api_host` / `apiHost` (an extra `/v1` or path prefix, a vendor proxy path), a legacy transport (Mixpanel `GET ?data=`, JSONP), or a route the Worker does not have yet. Many SDKs drop a `404` without telling you. | Stream `npx wrangler tail <instance>-ingest` (or open **Dashboard > Workers & Pages > `<instance>-ingest` > Logs** for recent requests; Workers Logs are on for `<instance>-ingest`) while the app sends, and look for `ingest.not_found`. Its `method` and `path` show the shape of what the SDK called (unknown segments appear as `<N chars>`, for example `/<6 chars>/v1/batch` for an extra prefix); compare them with the routes in [Connecting SDKs](./sdks.md) and fix the SDK host setting. |
| **`401 unknown_write_key` or `missing_write_key`** | Key typo, revoked key, or Segment Web SDK missing `apiKey` inside `integrations["Segment.io"]`. | Confirm the key is listed by `hapsu keys list --name <instance>`. For `@segment/analytics-next`, ensure `integrations["Segment.io"].apiKey` is set (see [Connecting SDKs](./sdks.md#segment--web-segmentanalytics-next)). |
| **`429 quota_exceeded` or leaked write key** | Key hit its UTC hourly (`QUOTA_HOURLY_BYTES`) or daily (`QUOTA_DAILY_BYTES`) output byte budget, or a key is under abuse. | Find the key's `key_id` (printed by `hapsu init` and `hapsu keys list`, logged in `ingest.request`, or first 32 hex chars of `SHA-256(write_key)`). Check the deployment budget with `hapsu quota show --name <instance>` (raise it for every key with `hapsu quota set`). Open **Dashboard > Durable Objects > `<instance>-ingest_WriteKeyQuota` > Data Studio** for that `key_id` to inspect `usage`, raise/reset the budget, or set `budget` to `0` to immediately block the key while rotating it (`hapsu keys add`, then `hapsu keys remove`). Exact SQL in [Costs & Spend Bounds](./costs-and-quotas.md#how-to-tune-write-key-budgets). |
| **`503 config_error` on ingest** | Missing `INGEST_WRITE_KEYS` (for example after a manual `wrangler deploy` without `--keep-vars`), missing `WRITE_KEY_QUOTA` binding, or invalid value on `PRIVACY_COLLECT_IP` / `PRIVACY_COLLECT_USER_AGENT` / `PRIVACY_STRIP_URL_QUERY` (empty string or typo). | Run `hapsu status --name <instance>` (its `write keys` row) and check `<instance>-ingest` variables in Cloudflare Dashboard. Restore a lost map with `hapsu keys migrate --name <instance>`. Every `PRIVACY_*` variable must be strictly `"true"` or `"false"` (or unset). |
| **New Custom Domain answers `ENOTFOUND` locally** | Your local DNS resolver negatively cached the hostname before propagation finished. | Flush your local DNS cache, try another network, or wait, then re-run the retry command printed by `hapsu init`. |
| **`hapsu init --access` says token may not read Access apps** | Deploy token lacks `Account > Access: Apps and Policies > Edit` (Cloudflare returns an empty list instead of 403). | Add `Account > Access: Apps and Policies > Edit` to your deploy token and re-run `hapsu init --name <instance> --access`. |
| **MCP query rejected by `EXPLAIN` ceiling or `HTTP 422 (40015)`** | Query scans too many days, references a CTE over `events` multiple times, or runs `COUNT(DISTINCT ...)` over an identity-merge join. | Narrow `__ingest_ts`, avoid referencing an `events` CTE more than once (Basin SQL inlines CTEs), and replace heavy `COUNT(DISTINCT ...)` with `approx_distinct(...)`. See [Basin SQL Cost Optimization](./sql-guide.md#6-basin-sql-cost-optimization). |
| **`hapsu init` preflight fails** | Missing API token permission, `workers.dev` subdomain never registered, or Docker not running (repo checkout). | Fix every `FAIL` line printed by preflight (each prints the exact permission or dashboard step) and re-run `hapsu init --name <instance>`. |
| **`hapsu upgrade` refuses with stream schema mismatch** | Remote stream columns differ from the selected checkout/package schema. | Basin Pipelines streams are immutable. Deploy matching assets, or stand up a new instance with `hapsu init` and migrate traffic. |

---

## 6. Tearing Down an Instance

`hapsu teardown` permanently deletes every resource belonging to an instance: container applications, Cloudflare Access applications, Custom Domains, Workers (including their Durable Object namespaces), Workflows, registry images, pipelines, sinks, streams, Iceberg tables, the bucket's R2 Data Catalog record, **every object in the R2 bucket** (deleting `_hapsu/instance.json` last), and the R2 bucket itself, then re-lists the account to confirm nothing remains. (Cloudflare does not auto-delete Advanced Certificates on your zone.)

The catalog record is deleted (with `force=true`, so it goes even if a table drop failed; the bucket is deleted right after) after the tables and the `hapsu` namespace are dropped and the catalog is disabled, before the bucket is emptied. If Cloudflare refuses the delete (for example HTTP 409 while the catalog is busy), teardown carries on and warns that the record is still there; it needs the deploy token's `Workers R2 Data Catalog > Edit` permission.

> [!WARNING]
> Teardown deletes all collected event data and cannot be undone.

```bash
# Preview everything that would be deleted
hapsu teardown --name <instance> --dry-run

# Interactive teardown (prompts you to type the instance name for non-disposable instances)
hapsu teardown --name <instance>

# Non-interactive teardown (for disposable CI / test instances; requires CLOUDFLARE_API_TOKEN in env)
export CLOUDFLARE_API_TOKEN="<deploy-token>"
hapsu teardown --name <disposable-instance> --yes
```

Non-interactive teardown (`--yes` or non-TTY without `--dry-run`) never uses stored keychain credentials, always requires `CLOUDFLARE_API_TOKEN` in the environment plus `--name <instance>`, and refuses instances not marked `"disposable": true` unless `--allow-non-disposable` is also passed.

### Protecting an Instance from Teardown

List the instances you never want to lose by full name. Either source works, and both apply when both are set:

- **Environment variable:** `HAPSU_PROTECTED_INSTANCES="hapsu-prod,hapsu-eu"`
- **Local file:** `protected-instances.json` in the Hapsu config directory: `~/.config/hapsu/` on macOS and Linux (or `$XDG_CONFIG_HOME/hapsu/`), `%APPDATA%\hapsu\` on Windows, or `$HAPSU_CONFIG_DIR` when set.

```bash
mkdir -p ~/.config/hapsu
echo '{ "protectedInstances": ["hapsu-prod"] }' > ~/.config/hapsu/protected-instances.json
chmod 600 ~/.config/hapsu/protected-instances.json
```

`hapsu teardown`, `hapsu init`, and `hapsu upgrade` refuse a protected instance, including with `--dry-run`, and say which source lists it. Take the name off the list while you upgrade or reconfigure that instance, then put it back. If the list is malformed, a symbolic link, or readable by other users, these commands refuse every instance until you fix it. A missing file protects nothing. Protection is local to the computer or CI job that has the setting.

### Standing Instances

The project keeps one standing instance of its own: `hapsu-docs` (label `docs`, project `docs`), which counts page views, a few named clicks and search queries of the docs site ([Visitor counts](https://github.com/kmsbernard/hapsu/blob/main/website/README.md#visitor-counts), [#250](https://github.com/kmsbernard/hapsu/issues/250)). It is on the maintainer's protected list, so no harness or cleanup job can tear it down. To upgrade it, take `hapsu-docs` off the protected list, run `hapsu upgrade --name hapsu-docs`, and put it back on the list straight afterwards.

---

**Next:** Review [Costs, Spend Bounds & Scaling](./costs-and-quotas.md) and [Privacy, Security, TTL & GDPR](./privacy-security-gdpr.md) before launching to production.
