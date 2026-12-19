# Production operations

Take a working Hapsu instance from [Quick start](./getting-started.md) to a hardened production deployment, then manage upgrades, credential rotation, monitoring, troubleshooting, and teardown.

## 1. Production hardening checklist

Apply these steps in order before pointing production mobile or web apps at your instance.

### Step 1: Attach Custom Domains

Attach Custom Domains to `<instance>-ingest` (such as `events.example.com`) and `<instance>-mcp` (such as `mcp.example.com`) with `hapsu init`:

```bash
# Non-interactive: attaches both domains, verifies /healthz, and disables workers.dev
hapsu init --name <instance> \
  --ingest-domain events.example.com \
  --mcp-domain mcp.example.com \
  --yes

# Or run interactively to pick hostnames from your active Cloudflare zones
hapsu init --name <instance>
```

Pass `--keep-workers-dev` if you want to leave `workers.dev` enabled. `hapsu status` checks `/healthz` against attached Custom Domains, and `hapsu teardown` detaches them automatically (Cloudflare does not auto-delete zone Advanced Certificates).

Why Custom Domains matter in production:

- **Stable SDK endpoint:** mobile apps keep sending to `events.example.com` even if you migrate to a new instance.
- **First-party web collection:** serving under your own domain reduces ad-blocker interference.
- **Required for Cloudflare Access:** needed to put Cloudflare Access in front of `<instance>-mcp` and disable its `workers.dev` route.

<details>
<summary>DNS propagation wait and manual Cloudflare Dashboard setup</summary>

After attaching a new Custom Domain, `hapsu init` waits 5 seconds and queries Cloudflare DNS over HTTPS (`cloudflare-dns.com`) for up to 60 seconds (or `--verify-timeout` if shorter) before requesting `/healthz`, avoiding negative caching in your local resolver. `--verify-timeout 0` skips the wait. If you interrupt `hapsu init` during the wait, pause about 10 seconds before retrying so the domain is treated as already attached.

If a new domain still returns `ENOTFOUND` on your machine only, flush your local DNS cache or switch networks and re-run the retry command `hapsu init` printed.

To attach manually instead, open **Cloudflare Dashboard > Workers & Pages > `<worker>` > Settings > Domains & Routes > Add > Custom Domain**.

</details>

### Step 2: Protect `hapsu-mcp` with Cloudflare Access

By default, `hapsu-mcp` authenticates callers with static Bearer tokens (`MCP_AUTH_TOKENS`). For teams or web connectors, put Cloudflare Access in front of `mcp.example.com` (requires Zero Trust enabled and `Account > Access: Apps and Policies > Edit` on your deploy token):

```bash
# Attach domains, disable workers.dev, create Access app with email Allow policy, set ACCESS_AUD
hapsu init --name <instance> \
  --ingest-domain events.example.com \
  --mcp-domain mcp.example.com \
  --access-allow @example.com \
  --yes

# Or add Access to an instance that already has an MCP Custom Domain
hapsu init --name <instance> --access-allow @example.com --yes
```

- **Service-Token-only policy:** pass `--access` without `--access-allow` to allow any valid Service Token (`non_identity`). Narrow it to specific Service Tokens in **Zero Trust > Access > Applications** if other apps share the account.
- **Existing Access apps:** `--access-allow` applies on creation; pass `--access` on later runs to preserve policies edited in Zero Trust. Under a Service-Token-only policy, missing tokens return `403`, wrong tokens return `401`, and newly created tokens can return `401` for a few seconds.
- **Runtime verification:** `hapsu-mcp` verifies `ctx.access.aud` (never trusting raw `Cf-Access-*` headers) and accepts authenticated Access callers without a Bearer token. `hapsu status` checks `ACCESS_AUD`, `hapsu upgrade` handles Access challenges on `/healthz`, and `hapsu teardown` deletes the Access app.
- **Permission note:** if your deploy token lacks `Access: Apps and Policies > Edit`, Cloudflare returns an empty list rather than an error. Add that permission and re-run (`hapsu status` reports "could not be checked"; `hapsu teardown` warns you to delete the Access app manually).

#### Connecting MCP clients behind Cloudflare Access

Without client credentials, Access answers with a login redirect (`302`), `403` (Service-Token-only), or `401` (Managed OAuth). Choose one connection pattern:

- **Access Service Token (Claude Code, Cursor, `mcp-remote`, CI):**
  1. Create a Service Token in **Zero Trust > Access > Service Auth > Service Tokens** and attach a Service Auth policy to your `mcp.example.com` application.
  2. Pass the Service Token headers from your client (no Bearer token needed when `ACCESS_AUD` is set):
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
- **Access Managed OAuth (Claude Desktop and OAuth connectors):**
  Requires an Allow policy (`--access-allow`). `hapsu init` does not turn Managed OAuth on; enable it once in Zero Trust:
  1. Edit the `<instance>-mcp` application under **Zero Trust > Access controls > Applications**, open **Advanced settings**, and enable [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/).
  2. Under **Allowed redirect URIs**, add `https://claude.ai/api/mcp/auth_callback` (used by both `claude.ai` and Claude Desktop).
  3. In Claude Desktop, open **Settings > Connectors > Add custom connector**, enter `https://mcp.example.com/mcp`, leave OAuth client fields empty, and connect.
  - *Verification limits:* live login and all four MCP Apps views were tested on macOS Claude Desktop; renewing a session after access-token expiry has not been observed, and CLI detection of Managed OAuth `401` responses in `hapsu status`/`upgrade` has been tested offline only.
- **Bearer tokens only (solo / small team):** leave `ACCESS_AUD` unset and authenticate with `MCP_AUTH_TOKENS`.

Native OAuth on the Worker is not supported.

<details>
<summary>Manual Dashboard Access setup, Managed OAuth API payload, and untested MCP Server Portal</summary>

**Manual Dashboard Access setup:** create a Self-hosted Access application for `mcp.example.com` in **Zero Trust > Access > Applications**, copy its Application Audience (AUD) tag, and set the plain variable `ACCESS_AUD` on `<instance>-mcp`.

**Enabling Managed OAuth via API:** `GET` `/accounts/<account-id>/access/apps/<app-id>`, then `PUT` back all existing fields with:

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

**Cloudflare Zero Trust MCP Server Portal (not tested):** Hapsu has not been tested behind a [Zero Trust MCP Server Portal](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/), so whether a portal forwards `_meta` and `resources/read` for MCP Apps views is unverified. Without Access on `mcp.example.com`, a portal can send a Bearer token from `MCP_AUTH_TOKENS`; with Access enabled, Cloudflare documents connecting via Managed OAuth (allowing the portal's callback URLs) or Service Token custom headers.

</details>

### Step 3: Disable `workers.dev`

`hapsu init` disables `workers.dev` automatically on each Worker whose Custom Domain verifies `/healthz` (unless `--keep-workers-dev` is set). If you attached Custom Domains manually, verify both endpoints and disable `workers.dev` under **Workers & Pages > `<worker>` > Settings > Domains & Routes**.

- Leaving `<instance>-mcp.<subdomain>.workers.dev` enabled lets callers bypass Cloudflare Access on `mcp.example.com`.
- `<instance>-jobs` is always private (`workers_dev: false`, `preview_urls: false`).
- `hapsu upgrade` reads each Worker's remote `workers.dev` state before deploying (failing closed if unreadable) so upgrades never re-enable it.

### Step 4: Tune the ingest cap, privacy variables, and write keys

| Setting | Worker | Recommendation |
|---|---|---|
| `QUOTA_DAILY_BYTES` / `QUOTA_HOURLY_BYTES` | `<instance>-ingest` | The ingest cap. Default `100GB`/`12GB` per key ($10/day worst case at Pipelines' $0.10/GB combined sink + SQL transform rate). Lower for smaller apps with `hapsu quota set --daily <size> --hourly <size> --name <instance>` (no redeploy). See [Costs & quotas](./costs-and-quotas.md#how-to-tune-write-key-budgets). |
| `INGEST_WRITE_KEYS` | `<instance>-ingest` | Plain-text variable managed with `hapsu keys add` / `remove`. Create separate keys per platform and environment. See [Write keys](./sdks.md#write-keys-and-multi-project-routing). |
| `PRIVACY_COLLECT_IP`, `PRIVACY_COLLECT_USER_AGENT`, `PRIVACY_STRIP_URL_QUERY` | `<instance>-ingest` | Defaults: `false`, `true`, `false`. Must be exact `"true"` or `"false"` (any other value, including empty string, returns `503`). See [Privacy, security & retention](./privacy-security-gdpr.md#ip-address-and-geolocation-policy). |
| `DEFAULT_PROJECT_ID` | `<instance>-mcp` | Optional default `project_id` for convenience tools. Not a security boundary. |
| `MAX_SCAN_BYTES` | `<instance>-mcp` | Default `200000000000` (200 GB ≈ `$0.50` worst case per query). |
| Billing notifications | Account | Enable usage alerts in **Cloudflare Dashboard > Notifications** (Cloudflare has no account-wide spending cap). |

---

## 2. Upgrading Workers and CI/CD

Redeploy updated Worker code without touching R2 buckets, Basin Catalog, Pipelines, secrets, or custom variables:

```bash
export CLOUDFLARE_API_TOKEN="<deploy-token>"

# Preview changes and validate remote stream schemas
hapsu upgrade --name <instance> --dry-run

# Upgrade all three Workers (ingest, mcp, jobs)
hapsu upgrade --name <instance>

# Or upgrade a single Worker
hapsu upgrade --name <instance> --only ingest
```

In an interactive terminal, `--name` is optional when Hapsu can auto-discover your instance. Non-interactive mutations always require `--name`. With several instances, the picker (also the one in `hapsu import`) preselects only the instance last set up with `hapsu init` on this machine (never for `teardown`); otherwise its first row is "Choose an instance", and Enter on that row asks again.

### What `hapsu upgrade` preserves and checks

- **Secrets and plain variables:** preserves all Worker Secrets (`INGEST_WEBHOOK_*`, `MCP_AUTH_TOKENS`, `BASIN_SQL_TOKEN`, `HAPSU_CATALOG_TOKEN`) and plain variables (`INGEST_WRITE_KEYS`, `QUOTA_*`, `PRIVACY_*`, `MAX_SCAN_BYTES`, `HAPSU_NAMESPACE`, `ACCESS_AUD`, `DEFAULT_PROJECT_ID`) using `wrangler deploy --keep-vars`.
  - **Manual `wrangler deploy` caution:** running `wrangler deploy` manually on `<instance>-ingest` without `--keep-vars` deletes `INGEST_WRITE_KEYS`, causing `503 config_error` until restored with `hapsu keys migrate`.
  - If a new release changes a default variable value, apply it explicitly in the Dashboard or Wrangler.
- **`workers.dev` state:** preserved automatically (fails closed if unreadable). Pass `--skip-verify` only if private ingress blocks unauthenticated `/healthz`.
- **Stream schema guard (no bypass):** Pipelines stream schemas are immutable after creation. Before deploying, `hapsu upgrade` checks both remote stream schemas (`events`, `identity_edges`) against the target release and stops on any mismatch or unreadable schema. Instances created on an older incompatible schema cannot be upgraded in place — deploy matching assets or provision a new instance with `hapsu init`.

<details>
<summary>Upgrading from earlier prereleases (rc.1, rc.2, rc.4, rc.5)</summary>

- **From `0.1.0-rc.5` or earlier (`INGEST_WRITE_KEYS` migration):** earlier releases stored write keys as a Worker secret. Existing keys keep working, but `hapsu keys list|add|remove` refuse until you run `hapsu keys migrate --name <instance>` once. Paste the full `{"<write-key>":"<project>"}` map — it replaces the secret with exactly what you paste, so any omitted key stops working. Each pasted key is checked against the live Worker (refuses if the Worker has no public URL), though passing checks cannot prove no secret key was omitted.
- **From `0.1.0-rc.2` or earlier (GDPR shared-ID rules):** verify no GDPR run is active (`npx wrangler workflows instances list <instance>-jobs-gdpr`) and that `open_batch` is `null` in the job's `status` action before upgrading; older planned batches are not migrated. Downgrading is not supported.
- **From `0.1.0-rc.1` (Mixpanel import):** `<instance>-jobs` has no `HAPSU_IMPORT_SOURCES` variable, so `hapsu import mixpanel` refuses with `jobs_worker_outdated`. `hapsu upgrade --name <instance>` (or `--only jobs`) adds it with the release's value. It never changes a value that is already set.
- **From `0.1.0-rc.4` or earlier (history imports):** the import stager now deduplicates identical rows within a batch. Re-running a previously imported Mixpanel day with repeated rows reloads changed chunks once; queries collapse duplicates by `event_id`.

</details>

<details>
<summary>GitHub Actions workflow template (daily status checks &amp; manual upgrades)</summary>

Automate status checks and upgrades without Docker or a repository checkout:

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
        description: "Exact @hapsu/cli version (recommended for production) or 'next'"
        default: "next"
  schedule:
    - cron: "15 1 * * *"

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

Pin an exact published npm version for reproducible production upgrades.

</details>

## 3. Credential Rotation Runbook

Rotate credentials without downtime using the procedures below. Never commit tokens to git. If you manage Cloudflare tokens with Terraform, use encrypted, restricted remote state (tokens are written into `terraform.tfstate`).

### Ingest write keys (`INGEST_WRITE_KEYS`)

`INGEST_WRITE_KEYS` is a plain-text Worker variable (`{"<write-key>": "<project-id>"}`). Each write (`add`, `remove`, `migrate`) updates settings without redeploying, and new isolates use the new map within seconds; `list` only reads. Run only one `hapsu keys` or `hapsu init` command at a time per instance. Before writing, `hapsu keys` checks the setting again; if its kind or its readable map changed since the command first read it, it writes nothing and fails, and you run it again. Two changes sent within moments of each other can still overwrite one another, and both commands may report success, so after runs that may have overlapped, check the result with `hapsu keys list --name <instance>`. `hapsu keys list` prints every key in full (text and `--json`), so do not paste its output into shared logs. If a command reports that the settings write failed, check `hapsu keys list --name <instance>` before retrying.

1. Add a new key for the same project (existing keys stay active):
   ```bash
   hapsu keys add app-prod --name <instance>
   ```
2. Roll out the new key to your apps and servers.
3. Once traffic on the old key stops (or immediately if leaked), remove it by key or `key_id`:
   ```bash
   hapsu keys list --name <instance>
   hapsu keys remove <old-key-or-key-id> --name <instance>
   ```
   Segment and PostHog clients using the removed key receive `401`; Mixpanel clients receive `200 {"status": 0, "error": "invalid token"}`. `hapsu keys remove` refuses to delete the last remaining key.

### Webhook tokens and HMAC signing secrets (`INGEST_WEBHOOK_<SOURCE>`)

Each webhook source uses a JSON-array Worker secret (such as `INGEST_WEBHOOK_REVENUECAT`, holding `[{"project":"...","token":"...","signing_secret":"..."}]`).

- **Zero-downtime token rotation:** Worker secrets cannot be read back, so save the generated bearer token printed by `hapsu webhook add` — and, if you enabled HMAC signing, save the signing secret when RevenueCat reveals it (the CLI reads it via hidden prompt or env var and never prints it back) — in a secret manager. To rotate without downtime, write both old and new entries with `npx wrangler secret put INGEST_WEBHOOK_REVENUECAT --name <instance>-ingest`, update the `Authorization` header in RevenueCat, then remove the old entry.
- **HMAC signing secret rotation:** RevenueCat invalidates the previous signing secret immediately; deliveries return `401` until you update `INGEST_WEBHOOK_REVENUECAT`, and RevenueCat retries recover them (up to ~80 minutes).

### MCP bearer tokens (`MCP_AUTH_TOKENS`)

`MCP_AUTH_TOKENS` accepts comma- or whitespace-separated tokens (each `>= 32` characters; empty secret fails closed).

**One-step rotation with the CLI (also recovers a lost token):**

```bash
hapsu mcp-token rotate --name <instance>
```

Replaces `MCP_AUTH_TOKENS` with one new token without redeploying, verifies it with `tools/list` (skipped behind Cloudflare Access or when the MCP Worker has no public URL), and prints it once. Previous tokens stop working immediately (`401`). Pass `--yes` and `--name` in non-interactive runs, or `--dry-run` to preview without writing.

For automation (`--json` prints `{ok, instance, mcp_token, mcp_url, verified, replaced}`):

| Exit | JSON fields | Meaning |
|---|---|---|
| `0` | `ok: true` | Replaced (`verified: false` when behind Access or no public URL). |
| `1` | `ok: false`, `mcp_token` set, `replaced: true` | Replaced, but verification timed out. Keep the printed token; old tokens no longer work. |
| `1` | `ok: false`, `error` only | Nothing written or outcome unknown. Safe to re-run. |

**Zero-downtime rotation with Wrangler:**

1. Generate a token: `openssl rand -hex 32`.
2. Write both tokens: `npx wrangler secret put MCP_AUTH_TOKENS --name <instance>-mcp` and paste `<new-token>,<old-token>`.
3. Update all MCP clients.
4. Run `npx wrangler secret put MCP_AUTH_TOKENS --name <instance>-mcp` again with `<new-token>` only.

### Basin SQL read token (`BASIN_SQL_TOKEN`)

Use these steps **only** when `HAPSU_SQL_TOKEN` was set separately at init. If your instance reused the data token (or deploy token — a **shared-token instance**), follow [R2 Data / Catalog Token](#4-r2-data--catalog-token-hapsudatatoken--multi-location-update) instead so you do not break sinks, catalog maintenance, and `hapsu-jobs`.

1. Create a replacement token with **Workers R2 SQL Read**, **Workers R2 Data Catalog Read**, and **Workers R2 Storage Read**.
2. Update `<instance>-mcp`:
   ```bash
   npx wrangler secret put BASIN_SQL_TOKEN --name <instance>-mcp
   ```
3. Verify through the **remote MCP endpoint** with an uncached query (such as `run_sql` via your MCP client — not `hapsu tool call`, which queries Basin SQL directly using local credentials and bypasses `<instance>-mcp`), then revoke the old token.

### 4. R2 Data / Catalog Token (`HAPSU_DATA_TOKEN`) — Multi-Location Update

`hapsu init` stores `HAPSU_DATA_TOKEN` in up to four places. On a **shared-token instance** (initialized with `--single-token`, the guided "Reuse the deploy token" option, or `HAPSU_DATA_TOKEN` equal to the deploy token), the deploy token used at init is stored in all of those places too.

| Location | Stored as |
|---|---|
| Pipelines sinks `<prefix>_events_sink` and `<prefix>_identity_edges_sink` (`<prefix>` = `<instance>` with `-` → `_`) | `--catalog-token` |
| Basin Catalog maintenance (compaction & snapshot expiration) on bucket `<instance>` | `--token` |
| `<instance>-jobs` | `HAPSU_CATALOG_TOKEN` secret |
| `<instance>-mcp` (only if no separate `HAPSU_SQL_TOKEN` was set at init) | `BASIN_SQL_TOKEN` secret |

No `hapsu` command replaces this token (`hapsu init` and `hapsu upgrade` leave existing sinks, maintenance credentials, and secrets untouched). Update each location in place without deleting or recreating resources.

> [!WARNING]
> **Testing limits of this procedure:** Verified live only on a single `--single-token` instance while the old token was still valid. The following cases have **not** been tested live: instances with a separate `HAPSU_DATA_TOKEN`; recovering after the old token has already expired or been revoked (records arriving while sink tokens are invalid may be lost — complete the steps promptly); an actual scheduled compaction or snapshot-expiration run after rotation (only the credential status probe was checked); and repeating a step after a failed check.

**Before you start:** create the replacement token, keep the old token active until step 8, and export `CLOUDFLARE_API_TOKEN` (the token running the commands) and `CLOUDFLARE_ACCOUNT_ID`.

- **Shared-token instance:** give the new token account permissions for Workers Scripts Write, Workers R2 Storage Write, Workers R2 Data Catalog Write, **Workers R2 SQL Read**, Pipelines Write, Workers Containers Write, Billing Read, and Account Analytics Read. Use it as both `CLOUDFLARE_API_TOKEN` and `<new-data-token>`.
- **Separate data token:** run the commands with your deploy token (`CLOUDFLARE_API_TOKEN`), and use as `<new-data-token>` a new account API token with Workers R2 Storage Write, Workers R2 Data Catalog Write and **Workers R2 SQL Read** (the page `hapsu init` opens for the data token pre-selects these). An R2 Admin Read & Write token also works.

1. **Update `BASIN_SQL_TOKEN` on `<instance>-mcp`** (skip if a separate `HAPSU_SQL_TOKEN` was set at init):
   ```bash
   npx wrangler secret put BASIN_SQL_TOKEN --name <instance>-mcp
   ```
2. **Update `HAPSU_CATALOG_TOKEN` on `<instance>-jobs`:**
   ```bash
   npx wrangler secret put HAPSU_CATALOG_TOKEN --name <instance>-jobs
   ```
3. **Update Basin Catalog maintenance credentials:**
   ```bash
   npx wrangler basin catalog compaction enable <instance> --target-size 128 --token "<new-data-token>"
   npx wrangler basin catalog snapshot-expiration enable <instance> --older-than-days 1 --retain-last 5 --token "<new-data-token>"
   ```
4. **Look up sink and pipeline IDs** (`<prefix>` replaces `-` with `_`, e.g. `hapsu_demo`):
   ```bash
   npx wrangler basin pipelines sinks get <prefix>_events_sink            # ID:
   npx wrangler basin pipelines get <prefix>_events_pipeline              # ID:
   npx wrangler basin pipelines sinks get <prefix>_identity_edges_sink
   npx wrangler basin pipelines get <prefix>_identity_edges_pipeline
   ```
5. **Update the `events` sink token and roll its pipeline to the new sink version:**
   ```bash
   curl -X PATCH "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/pipelines/v1/sinks/<events-sink-id>" \
     -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
     -d '{"config":{"token":"<new-data-token>"}}'
   # Expected: "version" increments by 1 (token is never returned)

   curl -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/pipelines/v1/pipelines/<events-pipeline-id>/update_tables" \
     -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"
   # Expected: "outdated": false, new sink version, "status": "running"
   ```
6. **Repeat step 5 for `identity_edges`** using `<identity-edges-sink-id>` and `<identity-edges-pipeline-id>`.
7. **Optional check before revoking (not part of the verified run):** `GET .../pipelines/v1/pipelines/<pipeline-id>` should show `"outdated": false` on both pipelines. The verified run checked `"outdated": false` only in the `update_tables` responses, and checks made while the old token is still valid cannot catch a missed location (step 9 does).
8. **Revoke or delete the old token** in Cloudflare Dashboard.
9. **Verify with the new token alone** (missed locations fail only after step 8):
   - `hapsu status --name <instance>` — Pipelines drops stay `0` (note: counts cover the last 24 hours, so earlier drops still appear).
   - Send a test track + identify event (`200`), wait ~2 minutes, and query it through MCP (`run_sql`).
   - Run a TTL dry run to verify `HAPSU_CATALOG_TOKEN`:
     ```bash
     npx wrangler workflows trigger <instance>-jobs-ttl '{"dryRun":true}'
     npx wrangler workflows instances describe <instance>-jobs-ttl latest   # Status: Completed, Success: Yes
     ```
   - Probe the stored catalog maintenance credential:
     ```bash
     curl "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/basin-catalog/<instance>/credential/status" \
       -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"
     # Expected: "result": {"status": "valid"}
     ```
   Note: repeating a sink `PATCH` creates another sink version and requires running `update_tables` again.

### Deploy and analytics tokens (`CLOUDFLARE_API_TOKEN`, `HAPSU_ANALYTICS_TOKEN`)

When your deploy token was **not** reused as the data token, neither token is stored in Cloudflare resources. Create a replacement token, update your keychain (`hapsu auth login`) or CI secrets, verify with `hapsu status --name <instance>`, and revoke the old token.

On a **shared-token instance**, follow [R2 Data / Catalog Token](#4-r2-data--catalog-token-hapsudatatoken--multi-location-update) before revoking the deploy token. A separate `HAPSU_ANALYTICS_TOKEN` is never stored in the instance.

---

## 4. Monitoring, troubleshooting, and teardown

### List instances and check health

List every Hapsu instance in your Cloudflare account (read-only; never prints the full account ID):

```bash
hapsu instances
hapsu instances --json
```

Each row reports its state: `complete` (all three Workers and bucket exist — not a health check), `partial — missing <part>`, or `partial — bucket only, unverified`. `default` marks the saved default instance. If your token lacks permission to list buckets or read Worker settings, the command fails rather than reporting parts as missing.

Inspect one instance's health, domains, Access, webhooks, deployed vs CLI version, import progress, and Pipelines drop metrics:

```bash
hapsu status --name <instance>                # last 24 hours (default)
hapsu status --name <instance> --hours 168    # up to 720 hours (30 days)
hapsu status --name <instance> --json
```

What `hapsu status` prints:

- A resource table covering the R2 bucket, Basin Catalog, streams, sinks, pipelines, all three Workers (with attached Custom Domains, Access status, and configured webhook names), and an `import` row: `none` on a fresh instance, live progress (or the run ID) while active, and `<status> (watermark YYYY-MM-DD)` (or `<status> (<run-id>)` when no watermark is readable) after a run.
- `Ingest URL` and `MCP URL` lines when public URLs are present, plus `Version     deployed <version>, CLI <version>` (`deployed unknown` on older instances until `hapsu upgrade` runs).
- An `Import key` reminder line whenever temporary `POSTHOG_API_KEY` or `MIXPANEL_SERVICE_ACCOUNT` is still stored on `<instance>-jobs`.
- `Pipeline drops (24h): events 0 (records_in ..., decode_errors ...); identity_edges 0 (records_in ..., decode_errors ...)` followed by Cloudflare's sampling note (counts are sampled estimates and may read `0` at low volume; shows `unavailable` if your token lacks `Account Analytics Read`).
- `Config: complete` when all required core resources and ownership markers pass (`incomplete` when a required resource is missing or an ownership marker problem is found). Advisory diagnostics — such as a non-default catalog compaction target size (for example 512 MB instead of 128 MB) or an `ACCESS_AUD` mismatch row — appear in the table or warnings without marking `Config` incomplete.
- A last line, `Health: healthy (every resource present; ingest /healthz HTTP 200, mcp /healthz HTTP 200)`, or `Health: not healthy (...)` naming the failed check. It names the status it saw: an Access-protected `/healthz` counts as reachable and reads, for example, `mcp /healthz reachable (HTTP 302, Access)`. The exit code still follows `Config`.

### Runtime signals

| Signal | Where | What to watch |
|---|---|---|
| `GET /healthz` | `<instance>-ingest`, `<instance>-mcp` | Unauthenticated liveness probe (`{"ok":true,"service":"..."}`). `<instance>-jobs` has no public URL. |
| `ingest.quarantine_sample` | `npx wrangler tail <instance>-ingest` | Rejected events: logs `(stage, stream, reason)`, schema column/issue codes, counts, `project_id`, and `key_id` — never payloads, user IDs, keys, or IPs. Emitted on first occurrence per isolate and at `QUARANTINE_SAMPLE_RATE` (default `0.1`). |
| `ingest.not_found` | `npx wrangler tail <instance>-ingest` | One `warn` line per unmatched route (`404`). Logs only `method` and a sanitized path (no headers, query string, body, or IP). |
| `get_status` | MCP / `hapsu tool call` | Freshness (`latest_ingest_ts`), lag, 365-day retention window, approximate row counts, quarantine counts, `reset_past` warnings, and unknown/inferred SDK counts. |
| `serverInfo.version` | MCP `initialize` response | Deployed Hapsu version (`0.0.0` if deployed without the CLI; `hapsu upgrade` sets it). |
| Pipelines drop metrics | `hapsu status` | Should stay `0` (ingest validates every record before `send()`). Non-zero drops signal schema drift or sink token issues. |

**How `ingest.not_found` sanitizes paths:** every path segment is logged as `<N chars>` except when the path ends with a known Hapsu route shape (for example `/<6 chars>/v1/batch` reveals an extra prefix, and `/<2 chars>/v1/batch` reveals a doubled `/v1`). Key/token slots and anything after `/webhooks/<provider>/` stay masked as `<N chars>`, and paths truncate at 200 characters (`path_truncated: true`).

### MCP tool result caching

Activates MCP metadata caching automatically on both `*.workers.dev` and Custom Domains, using Cloudflare Workers Caching.
It caches `get_status` (5 min), `resolve_identity` (5 min), `get_user_timeline` (5 min), `list_projects` (5 min), `list_events` (10 min), `metric_timeseries` (10 min), `funnel` (10 min), and `list_property_keys` (15 min).
`get_schema`, `run_sql`, and `render_chart` are not cached.

- Only successful, non-empty responses are cached (`max-age=<ttl>`). Errors and empty results (zero rows, or all-zero `funnel`, `metric_timeseries`, or `get_status` counts) use `no-store` so your first event appears immediately on the next call.
- Auth and MCP transport responses are never cached. New deploys start cold, and caching is inactive in local dev or `hapsu tool call`.

### Monitoring weekly TTL and GDPR jobs

- **Schedule:** `TtlWorkflow` runs every **Sunday at 18:37 UTC** and chains `GdprWorkflow` on completion.
- **Workflow runs:** inspect `<instance>-jobs-ttl` and `<instance>-jobs-gdpr` in **Cloudflare Dashboard > Workflows** or with `npx wrangler workflows instances list <instance>-jobs-ttl`.
- **GDPR audit reports:** run `hapsu queue-delete-user history --name <instance>` (`--json` for full identifier-free reports from `r2://<instance>/hapsu-jobs/gdpr/batches/<batch_id>/report.json`).
- **Self-healing compaction:** if a GDPR batch crashes while compaction is paused, the next `GdprWorkflow` run restores the saved compaction setting automatically.

## 5. Troubleshooting FAQ

### Events returned `200`, but do not appear in MCP or SQL

Common causes: ~2-minute ingestion lag, a `__ingest_ts` window that missed the write time, a wrong `project_id` filter (`unknown_project` / `no_rows_for_project` warning), or per-event quarantine (batches still return `200`).

1. Wait ~2 minutes and call `get_status` to check `latest_ingest_ts` and quarantine counters.
2. Run `npx wrangler tail <instance>-ingest` and look for `ingest.quarantine_sample`.
3. Run `hapsu status --name <instance>` to confirm the `Pipeline drops (24h):` line reports `events 0` and `identity_edges 0`.
4. Call `list_projects` to see which `project_id`s have stored events.

### SDK gets `404 {"error":"not_found"}` or events never arrive

Usually caused by an extra `/v1` or path prefix in the SDK's `host` / `api_host`, or an unsupported legacy transport (such as Mixpanel `GET ?data=` or JSONP).

Stream `npx wrangler tail <instance>-ingest` (or open Workers Logs in Dashboard) and look for `ingest.not_found`. Compare its sanitized `path` (e.g. `/<6 chars>/v1/batch`) with [Supported HTTP routes](./sdks.md#supported-http-routes) and fix the SDK host setting.

### `401 unknown_write_key` or `missing_write_key`

Verify the key with `hapsu keys list --name <instance>`. For `@segment/analytics-next` (Web), confirm `integrations["Segment.io"].apiKey` is set (see [Segment Web](./sdks.md#web-segmentanalytics-next)).

### `429 quota_exceeded` or leaked write key

The key reached its UTC hourly (`QUOTA_HOURLY_BYTES`) or daily (`QUOTA_DAILY_BYTES`) byte cap.

1. Find the key's `key_id` via `hapsu keys list --name <instance>` (or `ingest.request` logs).
2. Check or raise the deployment budget with `hapsu quota show` / `hapsu quota set`.
3. To inspect, reset, or immediately block a single key (`budget = 0`), run Data Studio SQL on `<instance>-ingest_WriteKeyQuota` (see [How to tune write-key budgets](./costs-and-quotas.md#how-to-tune-write-key-budgets)), then rotate the key with `hapsu keys add` and `hapsu keys remove`.

### `503 config_error` on ingest

Caused by missing `INGEST_WRITE_KEYS` (such as a manual `wrangler deploy` without `--keep-vars`), a missing `WRITE_KEY_QUOTA` binding, or an invalid `PRIVACY_*` variable (must be strictly `"true"`, `"false"`, or unset). Run `hapsu status --name <instance>` and check `<instance>-ingest` variables in Cloudflare Dashboard; restore a lost write-key map with `hapsu keys migrate --name <instance>`.

### New Custom Domain answers `ENOTFOUND` locally

Your local DNS resolver cached the missing name before propagation finished. Flush your local DNS cache, try another network, or wait, then re-run the retry command printed by `hapsu init`.

### MCP query rejected by `EXPLAIN` ceiling or `HTTP 422 (40015)`

Narrow `__ingest_ts`, avoid referencing a CTE over `events` more than once (Basin SQL inlines CTEs), and replace heavy `COUNT(DISTINCT ...)` with `approx_distinct(...)`. See [Basin SQL cost optimization](./sql-guide.md#basin-sql-cost-optimization).

### `hapsu init` preflight fails or `hapsu upgrade` reports stream schema mismatch

- **Preflight failure:** fix each `FAIL` line (permission, `workers.dev` subdomain, or Docker for `--source repo`) and re-run `hapsu init --name <instance>`.
- **Stream schema mismatch:** Pipelines stream schemas cannot change in place. Deploy assets matching the instance's schema, or create a new instance with `hapsu init` and migrate traffic.

## 6. Tearing Down an Instance

> [!CAUTION]
> **Teardown permanently deletes all collected event data and cannot be undone.**

`hapsu teardown` removes every resource belonging to an instance — containers, Access applications, Custom Domains, Workers and Durable Objects, Workflows, registry images, pipelines, sinks, streams, Iceberg tables, the R2 Data Catalog record, all R2 objects (deleting `_hapsu/instance.json` last), and the R2 bucket — then re-lists the account to confirm nothing remains. Cloudflare does not auto-delete zone Advanced Certificates.

If Cloudflare refuses the catalog record deletion (for example `HTTP 409` while busy; requires `Workers R2 Data Catalog > Edit`), teardown continues and warns that the record remains.

```bash
# Preview everything that will be deleted
hapsu teardown --name <instance> --dry-run

# Interactive teardown (prompts you to type the instance name for non-disposable instances;
# a wrong name asks again, an empty answer deletes nothing)
hapsu teardown --name <instance>

# Non-interactive teardown (disposable instances only; requires CLOUDFLARE_API_TOKEN in env)
export CLOUDFLARE_API_TOKEN="<deploy-token>"
hapsu teardown --name <disposable-instance> --yes
```

Non-interactive teardown never uses stored keychain credentials, always requires `CLOUDFLARE_API_TOKEN` plus `--name <instance>`, and refuses instances not marked `"disposable": true` unless `--allow-non-disposable` is passed.

### Protecting an instance from teardown

List instances you never want to lose by full name using either or both sources:

- **Environment variable:** `HAPSU_PROTECTED_INSTANCES="hapsu-prod,hapsu-eu"`
- **Local file:** `protected-instances.json` in `~/.config/hapsu/` (macOS/Linux, or `$XDG_CONFIG_HOME/hapsu/`), `%APPDATA%\hapsu\` (Windows), or `$HAPSU_CONFIG_DIR`:

```bash
mkdir -p ~/.config/hapsu
echo '{ "protectedInstances": ["hapsu-prod"] }' > ~/.config/hapsu/protected-instances.json
chmod 600 ~/.config/hapsu/protected-instances.json
```

`hapsu teardown`, `hapsu init`, and `hapsu upgrade` refuse any protected instance (even with `--dry-run`) and name the source that listed it. Remove the name temporarily while upgrading or reconfiguring, then add it back. If the file is malformed, a symbolic link, or readable by other users, these commands refuse every instance until fixed. Protection applies only to the machine or CI job where it is configured.
