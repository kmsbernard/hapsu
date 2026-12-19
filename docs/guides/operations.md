# Production operations

Take a working Hapsu instance from [Quick start](./getting-started.md) to a hardened production deployment, then manage upgrades, credential rotation, monitoring, troubleshooting, and teardown.

## 1. Production hardening checklist

Apply these steps in order before pointing production mobile or web apps at your instance.

### Step 1: Attach Custom Domains

Attach Custom Domains to `<instance>-ingest` (e.g. `events.example.com`) and `<instance>-mcp` (e.g. `mcp.example.com`) with `hapsu domains add`:

```bash
# Non-interactive: attaches both domains, verifies /healthz, and disables workers.dev
hapsu domains add --name <instance> \
  --ingest events.example.com \
  --mcp mcp.example.com \
  --yes

# Or run interactively to pick hostnames from your active Cloudflare zones
hapsu domains add --name <instance>
```

Disabling `workers.dev` breaks clients that still use those URLs: give them the new ones (`hapsu snippets --name <instance>`). Pass `--keep-workers-dev` to leave `workers.dev` enabled. `hapsu status` checks `/healthz` on Custom Domains, and `hapsu teardown` detaches them automatically (Cloudflare does not auto-delete zone Advanced Certificates).

Custom Domains keep mobile SDK endpoints stable across migrations, improve first-party web collection, and are required to put Cloudflare Access in front of `<instance>-mcp` and disable its `workers.dev` route.

<details>
<summary>DNS propagation wait and manual Cloudflare Dashboard setup</summary>

After attaching a new Custom Domain, `hapsu domains add` (and the optional domain step of `hapsu init`) waits 5 seconds and queries Cloudflare DNS over HTTPS (`cloudflare-dns.com`) for up to 60 seconds (or `--verify-timeout` if shorter) before requesting `/healthz`, avoiding negative caching in your local resolver. `--verify-timeout 0` skips the wait. If you interrupt it during the wait, pause about 10 seconds before retrying so the domain is treated as already attached.

If a new domain still returns `ENOTFOUND` on your machine only, flush your local DNS cache or switch networks and re-run the retry command that was printed.

To attach manually instead, open **Cloudflare Dashboard > Workers & Pages > `<worker>` > Settings > Domains & Routes > Add > Custom Domain**.

</details>

### Step 2: Protect `hapsu-mcp` with Cloudflare Access

By default, `hapsu-mcp` authenticates callers with Bearer tokens (`MCP_AUTH_TOKENS`). For teams or web connectors, put Cloudflare Access in front of `mcp.example.com` with `hapsu cf-access enable` (requires Zero Trust enabled and `Account > Access: Apps and Policies > Edit` on your deploy token):

```bash
# Attach domains and disable workers.dev, then create the Access app with an email Allow policy and set ACCESS_AUD
hapsu domains add --name <instance> \
  --ingest events.example.com \
  --mcp mcp.example.com \
  --yes && \
hapsu cf-access enable --name <instance> --allow @example.com --yes

# Or run interactively on an instance that already has an MCP Custom Domain
hapsu cf-access enable --name <instance>
```

- **Service Token policy:** the Access app always gets a policy allowing any valid Service Token (`non_identity`); without `--allow` it is Service-Token-only. Narrow it to specific tokens in **Zero Trust > Access > Applications** if other apps share the account.
- **Existing Access apps:** `--allow` applies only on creation; run `hapsu cf-access enable` without `--allow` on later runs to preserve Zero Trust policies. Under Service-Token-only policies, missing tokens return `403`, wrong tokens return `401`, and new tokens can return `401` for a few seconds.
- **Runtime verification:** `hapsu-mcp` verifies `ctx.access.aud` (never trusting raw `Cf-Access-*` headers) and accepts Access callers without a Bearer token. `hapsu status` checks `ACCESS_AUD`, `hapsu upgrade` handles Access challenges on `/healthz`, and `hapsu teardown` deletes the Access app.
- **Missing permission:** without `Access: Apps and Policies > Edit`, Cloudflare returns an empty list rather than an error (`hapsu status` reports "could not be checked"; `hapsu teardown` warns you to delete the Access app manually).

#### Connecting MCP clients behind Cloudflare Access

Without credentials, Access answers with `302` (login redirect), `403` (Service-Token-only), or `401` (Managed OAuth). Choose one pattern:

- **Access Service Token (Claude Code, Cursor, `mcp-remote`, CI):**
  1. Create a Service Token in **Zero Trust > Access > Service Auth > Service Tokens** and attach a Service Auth policy to `mcp.example.com`.
  2. Send the Service Token headers (no Bearer token needed when `ACCESS_AUD` is set):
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
  Requires an Allow policy (`--allow`). Enable it once in Zero Trust:
  1. Edit `<instance>-mcp` under **Zero Trust > Access controls > Applications** → **Advanced settings** and enable [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/).
  2. Add `https://claude.ai/api/mcp/auth_callback` under **Allowed redirect URIs** (used by both `claude.ai` and Claude Desktop).
  3. In Claude Desktop, open **Settings > Connectors > Add custom connector**, enter `https://mcp.example.com/mcp`, leave OAuth client fields empty, and connect.
- **Bearer tokens only (solo / small team):** leave `ACCESS_AUD` unset and use `MCP_AUTH_TOKENS`.

Native OAuth on the Worker is not supported.

<details>
<summary>Manual Dashboard Access setup, Managed OAuth API payload, verification limits, and untested MCP Server Portal</summary>

**Manual Dashboard Access setup:** create a Self-hosted Access application for `mcp.example.com` in **Zero Trust > Access > Applications**, copy its Application Audience (AUD) tag, and set the plain variable `ACCESS_AUD` on `<instance>-mcp`.

**Managed OAuth verification limits:** live login and all four MCP Apps views were tested on macOS Claude Desktop; renewing a session after access-token expiry has not been observed, and CLI detection of Managed OAuth `401` responses in `hapsu status`/`upgrade` has been tested offline only.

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

`hapsu domains add` (and the optional domain step of `hapsu init`) disables `workers.dev` on each Worker whose Custom Domain passes `/healthz` (unless `--keep-workers-dev` is set). If you attached domains manually, verify both endpoints and disable `workers.dev` under **Workers & Pages > `<worker>` > Settings > Domains & Routes**.

- Leaving `<instance>-mcp.<subdomain>.workers.dev` enabled lets callers bypass Cloudflare Access on `mcp.example.com`.
- `<instance>-jobs` is always private (`workers_dev: false`, `preview_urls: false`).
- `hapsu upgrade` preserves each Worker's remote `workers.dev` state (failing closed if unreadable).

### Step 4: Tune the ingest cap, privacy variables, and write keys

| Setting | Worker | Recommendation |
|---|---|---|
| `QUOTA_DAILY_BYTES` / `QUOTA_HOURLY_BYTES` | `<instance>-ingest` | Default `100GB`/`12GB` per key (`~$10/day` per key for Pipelines at the daily cap). Adjust without redeploying via `hapsu quota set` ([Costs & quotas](./costs-and-quotas.md#how-to-tune-write-key-budgets)). |
| `INGEST_WRITE_KEYS` | `<instance>-ingest` | Plain-text variable managed with `hapsu keys add` / `remove`. Use separate keys per platform and environment ([Write keys](./sdks.md#write-keys-and-multi-project-routing)). |
| `PRIVACY_COLLECT_IP`, `PRIVACY_COLLECT_USER_AGENT`, `PRIVACY_STRIP_URL_QUERY` | `<instance>-ingest` | Defaults: `false`, `true`, `false`. Must be `"true"` or `"false"` (case/spaces ignored; anything else, including empty string, returns `503`). See [Privacy, security & retention](./privacy-security-gdpr.md#ip-address-and-geolocation-policy). |
| `DEFAULT_PROJECT_ID` | `<instance>-mcp` | Optional default `project_id` for convenience tools; not a security boundary. |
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

In an interactive terminal, `--name` is optional when Hapsu can discover your instance (with several instances, the picker preselects only the one last set up on this machine, never for `teardown`). Non-interactive mutations always require `--name`.

### What `hapsu upgrade` preserves and checks

- **Secrets and plain variables:** preserves all Worker Secrets (`INGEST_WEBHOOK_*`, `MCP_AUTH_TOKENS`, `BASIN_SQL_TOKEN`, `HAPSU_CATALOG_TOKEN`) and plain variables (`INGEST_WRITE_KEYS`, `QUOTA_*`, `PRIVACY_*`, `MAX_SCAN_BYTES`, `HAPSU_NAMESPACE`, `ACCESS_AUD`, `DEFAULT_PROJECT_ID`) via `wrangler deploy --keep-vars`. Running `wrangler deploy` manually on `<instance>-ingest` without `--keep-vars` deletes `INGEST_WRITE_KEYS` (`503 config_error`) until restored with `hapsu keys migrate`. Apply any changed release defaults manually in the Dashboard or Wrangler.
- **`workers.dev` state:** preserved automatically (fails closed if unreadable). Pass `--skip-verify` only if private ingress blocks unauthenticated `/healthz`.
- **Stream schema guard (no bypass):** Pipelines stream schemas cannot change after creation. `hapsu upgrade` verifies both remote stream schemas (`events`, `identity_edges`) against the target release and stops on any mismatch or read error; incompatible instances require matching assets or a new `hapsu init`.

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

`INGEST_WRITE_KEYS` is a plain-text Worker variable (`{"<write-key>": "<project-id>"}`) updated without redeploying (new isolates pick up changes within seconds).

- **Run one `hapsu keys` or `hapsu init` command at a time per instance.** `hapsu keys` re-checks the setting before writing and fails if it changed; if two runs may have overlapped or a write fails, verify with `hapsu keys list --name <instance>`.
- `hapsu keys list` prints every key in full (text and `--json`) — do not paste its output into shared logs.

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
   Removed keys return `401` on Segment/PostHog and `200 {"status": 0, "error": "invalid token"}` on Mixpanel. `hapsu keys remove` refuses to delete the last remaining key.

### Webhook tokens and HMAC signing secrets (`INGEST_WEBHOOK_<SOURCE>`)

Each webhook source uses a JSON-array Worker secret (e.g. `INGEST_WEBHOOK_REVENUECAT`: `[{"project":"...","token":"...","signing_secret":"..."}]`).

- **Zero-downtime token rotation:** Worker secrets cannot be read back, so keep your bearer token and RevenueCat HMAC signing secret in a secret manager. Write both old and new entries via `npx wrangler secret put INGEST_WEBHOOK_REVENUECAT --name <instance>-ingest`, update the `Authorization` header in RevenueCat, then remove the old entry.
- **HMAC signing secret rotation:** RevenueCat invalidates the previous signing secret immediately; deliveries return `401` until `INGEST_WEBHOOK_REVENUECAT` is updated, and RevenueCat retries recover them (~80 minutes).

### MCP bearer tokens (`MCP_AUTH_TOKENS`)

`MCP_AUTH_TOKENS` accepts comma- or whitespace-separated tokens (each `>= 32` characters; empty secret fails closed).

**One-step rotation with the CLI (also recovers a lost token):**

```bash
hapsu mcp-token rotate --name <instance>
```

Replaces `MCP_AUTH_TOKENS` with one new token without redeploying, verifies it via `tools/list` (skipped behind Access or with no public URL), and prints it once. Previous tokens stop working immediately (`401`). Pass `--yes` and `--name` in scripts, or `--dry-run` to preview.

Automation `--json` output (`{ok, instance, mcp_token, mcp_url, verified, replaced}`):

| Exit | JSON fields | Meaning |
|---|---|---|
| `0` | `ok: true` | Replaced (`verified: false` behind Access or with no public URL). |
| `1` | `ok: false`, `mcp_token` set, `replaced: true` | Replaced, but verification timed out. Keep the printed token; old tokens no longer work. |
| `1` | `ok: false`, `error` only | Nothing written or outcome unknown. Safe to re-run. |

**Zero-downtime rotation with Wrangler:**

1. Generate a token: `openssl rand -hex 32`.
2. Write both tokens: `npx wrangler secret put MCP_AUTH_TOKENS --name <instance>-mcp` (`<new-token>,<old-token>`).
3. Update all MCP clients.
4. Run `npx wrangler secret put MCP_AUTH_TOKENS --name <instance>-mcp` again with `<new-token>` only.

### Basin SQL read token (`BASIN_SQL_TOKEN`)

Use these steps **only** when `HAPSU_SQL_TOKEN` was set separately at init. On a **shared-token instance** (reusing the data or deploy token), follow [R2 Data / Catalog Token](#4-r2-data--catalog-token-hapsudatatoken--multi-location-update) instead so you do not break sinks, catalog maintenance, and `hapsu-jobs`.

1. Create a replacement token with **Workers R2 SQL Read**, **Workers R2 Data Catalog Read**, and **Workers R2 Storage Read**.
2. Update `<instance>-mcp`:
   ```bash
   npx wrangler secret put BASIN_SQL_TOKEN --name <instance>-mcp
   ```
3. Verify through the **remote MCP endpoint** with an uncached query (e.g. `run_sql` from your MCP client — not `hapsu tool call`, which bypasses `<instance>-mcp`), then revoke the old token.

### 4. R2 Data / Catalog Token (`HAPSU_DATA_TOKEN`) — Multi-Location Update

`hapsu init` stores `HAPSU_DATA_TOKEN` in up to four places (on a **shared-token instance** — `--single-token`, "Reuse the deploy token", or `HAPSU_DATA_TOKEN` equal to the deploy token — the deploy token is stored in all of them too):

| Location | Stored as |
|---|---|
| Pipelines sinks `<prefix>_events_sink` and `<prefix>_identity_edges_sink` (`<prefix>` = `<instance>` with `-` → `_`) | `--catalog-token` |
| Basin Catalog maintenance (compaction & snapshot expiration) on bucket `<instance>` | `--token` |
| `<instance>-jobs` | `HAPSU_CATALOG_TOKEN` secret |
| `<instance>-mcp` (only if no separate `HAPSU_SQL_TOKEN` was set at init) | `BASIN_SQL_TOKEN` secret |

No `hapsu` command replaces this token (`init` and `upgrade` leave existing sinks, maintenance credentials, and secrets untouched). Update each location in place without recreating resources.

> [!WARNING]
> **Testing limits:** Verified live only on one `--single-token` instance while the old token was still valid. Untested live: separate `HAPSU_DATA_TOKEN` instances; recovery after the old token expires or is revoked (records arriving while sink tokens are invalid may be lost — complete promptly); a scheduled compaction or snapshot-expiration run post-rotation (only the credential probe was checked); and repeating a step after failure.

**Before you start:** create the replacement token, keep the old token active until step 8, and export `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

- **Shared-token instance:** grant Workers Scripts Write, Workers R2 Storage Write, Workers R2 Data Catalog Write, **Workers R2 SQL Read**, Pipelines Write, Workers Containers Write, Billing Read, and Account Analytics Read. Use it as both `CLOUDFLARE_API_TOKEN` and `<new-data-token>`.
- **Separate data token:** run commands with `CLOUDFLARE_API_TOKEN`, and use as `<new-data-token>` an account token with Workers R2 Storage Write, Workers R2 Data Catalog Write, and **Workers R2 SQL Read** (or an R2 Admin Read & Write token).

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
7. **Optional check before revoking (untested):** `GET .../pipelines/v1/pipelines/<pipeline-id>` should show `"outdated": false` on both pipelines. Missed locations fail only after step 8.
8. **Revoke or delete the old token** in Cloudflare Dashboard.
9. **Verify with the new token alone:**
   - `hapsu status --name <instance>` — Pipelines drops stay `0` (24-hour window, so earlier drops still appear).
   - Send a test track + identify event (`200`), wait ~2 minutes, and query via MCP (`run_sql`).
   - Run a TTL dry run to verify `HAPSU_CATALOG_TOKEN`:
     ```bash
     npx wrangler workflows trigger <instance>-jobs-ttl '{"dryRun":true}'
     npx wrangler workflows instances describe <instance>-jobs-ttl latest   # Status: Completed, Success: Yes
     ```
   - Probe the catalog maintenance credential:
     ```bash
     curl "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/basin-catalog/<instance>/credential/status" \
       -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"
     # Expected: "result": {"status": "valid"}
     ```
   Repeating a sink `PATCH` creates another version and requires running `update_tables` again.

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

Rows show `complete` (bucket and all three Workers exist — not a health check), `partial — missing <part>`, or `partial — bucket only, unverified`, with `default` on the saved default. Missing bucket/Worker read permissions fail the command rather than reporting parts missing.

Check one instance's resources, domains, Access, webhooks, version, imports, and Pipelines drops:

```bash
hapsu status --name <instance>                # last 24 hours (default)
hapsu status --name <instance> --hours 168    # up to 720 hours (30 days)
hapsu status --name <instance> --json
```

What `hapsu status` checks:

- **Core resources & imports:** R2 bucket, Basin Catalog, streams, sinks, pipelines, all three Workers (Custom Domains, Access, webhook names), and active import progress or the latest available completed-day watermark.
- **URLs, version & import keys:** public URLs, deployed vs. CLI version, and an `Import key` reminder whenever `POSTHOG_API_KEY` or `MIXPANEL_SERVICE_ACCOUNT` is still stored on `<instance>-jobs`.
- **Pipelines drops:** sampled 24h (or `--hours`) counts for `events` and `identity_edges` (may read `0` at low volume; `unavailable` without `Account Analytics Read`).
- **`Config` & `Health`:** `Config: complete` (governs exit code) requires all core resources and Worker ownership markers (the bucket marker stays unverified and still exits `0` when only the deploy token is available); advisory warnings (such as non-default compaction target or `ACCESS_AUD` mismatch) do not mark it incomplete. `Health:` probes `/healthz` (an Access challenge such as HTTP `302` counts as reachable).

### Runtime signals

| Signal | Where | What to watch |
|---|---|---|
| `GET /healthz` | `<instance>-ingest`, `<instance>-mcp` | Unauthenticated liveness probe (`{"ok":true,"service":"..."}`). `<instance>-jobs` has no public URL. |
| `ingest.quarantine_sample` | `npx wrangler tail <instance>-ingest` | Rejected events: logs `(stage, stream, reason)`, schema issue codes, counts, `project_id`, and `key_id` — never payloads, user IDs, keys, or IPs. Sampled at `QUARANTINE_SAMPLE_RATE` (default `0.1`; when `> 0`, always logs the first per isolate). |
| `ingest.not_found` | `npx wrangler tail <instance>-ingest` | One `warn` line per `404` with `method` and a sanitized path (no headers, query string, body, or IP). |
| `get_status` | MCP / `hapsu tool call` | Freshness (`latest_ingest_ts`), lag, 365-day retention, approximate row counts, quarantine counts, `reset_past` warnings, and unknown/inferred SDK counts. |
| `serverInfo.version` | MCP `initialize` response | Deployed version (`0.0.0` if deployed without the CLI; set by `hapsu upgrade`). |
| Pipelines drop metrics | `hapsu status` | Should stay `0` (ingest validates before `send()`). Non-zero drops signal schema drift or sink token issues. |

<details>
<summary>How <code>ingest.not_found</code> sanitizes paths</summary>

Every path segment is logged as `<N chars>` except when the path ends with a known Hapsu route shape (for example `/<6 chars>/v1/batch` reveals an extra prefix, and `/<2 chars>/v1/batch` reveals a doubled `/v1`). Key/token slots and anything after `/webhooks/<provider>/` stay masked as `<N chars>`, and paths truncate at 200 characters (`path_truncated: true`).

</details>

### MCP tool result caching

Activates MCP metadata caching automatically on both `*.workers.dev` and Custom Domains, using Cloudflare Workers Caching.
It caches `get_status` (5 min), `resolve_identity` (5 min), `get_user_timeline` (5 min), `list_projects` (5 min), `list_events` (10 min), `metric_timeseries` (10 min), `funnel` (10 min), and `list_property_keys` (15 min).
`get_schema`, `run_sql`, and `render_chart` are not cached.

- Only successful, non-empty responses are cached (`max-age=<ttl>`); errors and empty/all-zero results use `no-store` (a non-empty `get_status` result can be cached for up to 5 minutes).
- Auth and MCP transport responses are never cached; deploys start cold, and caching is off in local dev and `hapsu tool call`.

### Monitoring weekly TTL and GDPR jobs

- **Schedule:** `TtlWorkflow` runs every **Sunday at 18:37 UTC** and chains `GdprWorkflow`.
- **Workflow runs:** inspect `<instance>-jobs-ttl` and `<instance>-jobs-gdpr` in **Cloudflare Dashboard > Workflows** or with `npx wrangler workflows instances list <instance>-jobs-ttl`.
- **GDPR audit reports:** `hapsu queue-delete-user history --name <instance>` (`--json` for full identifier-free reports).
- **Self-healing compaction:** if a GDPR batch crashes while compaction is paused, the next `GdprWorkflow` run restores the saved compaction setting.

## 5. Troubleshooting FAQ

### Events returned `200`, but do not appear in MCP or SQL

Common causes: ~2-minute ingestion lag, a `__ingest_ts` window missing write time, wrong `project_id` (`unknown_project` / `no_rows_for_project`), or per-event quarantine (batches still return `200`).

1. Wait ~2 minutes and call `get_status` to check `latest_ingest_ts` and quarantine counters.
2. Run `npx wrangler tail <instance>-ingest` for `ingest.quarantine_sample`.
3. Run `hapsu status --name <instance>` to confirm `Pipeline drops (24h):` shows `events 0` and `identity_edges 0`.
4. Call `list_projects` to check stored `project_id` values.

### SDK gets `404 {"error":"not_found"}` or events never arrive

Usually an extra `/v1` or path prefix in `host` / `api_host`, or an unsupported legacy transport (e.g. Mixpanel `GET ?data=` or JSONP). Tail `npx wrangler tail <instance>-ingest` for `ingest.not_found`, compare the sanitized `path` against [Supported HTTP routes](./sdks.md#supported-http-routes), and fix the SDK host.

### `401 unknown_write_key` or `missing_write_key`

Verify the key with `hapsu keys list --name <instance>`. On `@segment/analytics-next` (Web), confirm `integrations["Segment.io"].apiKey` is set ([Segment Web](./sdks.md#web-segmentanalytics-next)).

### `429 quota_exceeded` or leaked write key

The key hit its UTC hourly (`QUOTA_HOURLY_BYTES`) or daily (`QUOTA_DAILY_BYTES`) ingest cap.

1. Find the `key_id` via `hapsu keys list --name <instance>` (or `ingest.request` logs).
2. Inspect or raise the cap with `hapsu quota show` / `hapsu quota set`.
3. To inspect, reset, or block a single key (`budget = 0`), run Data Studio SQL on `<instance>-ingest_WriteKeyQuota` ([How to tune write-key budgets](./costs-and-quotas.md#how-to-tune-write-key-budgets)), then rotate via `hapsu keys add` and `hapsu keys remove`.

### `503 config_error` on ingest

Caused by missing `INGEST_WRITE_KEYS` (e.g. manual `wrangler deploy` without `--keep-vars`), missing `WRITE_KEY_QUOTA` binding, or an invalid `PRIVACY_*` variable (must be `"true"`, `"false"`, or unset). Check `hapsu status --name <instance>` and `<instance>-ingest` variables; restore lost write keys with `hapsu keys migrate --name <instance>`.

### New Custom Domain answers `ENOTFOUND` locally

Your local resolver cached the missing name before propagation finished. Flush local DNS cache, switch networks, or wait, then re-run the retry command that was printed.

### MCP query rejected by `EXPLAIN` ceiling or `HTTP 422 (40015)`

Narrow `__ingest_ts`, reference each `events` CTE only once (Basin SQL inlines CTEs), and replace heavy `COUNT(DISTINCT ...)` with `approx_distinct(...)` ([Basin SQL cost optimization](./sql-guide.md#basin-sql-cost-optimization)).

### `hapsu init` preflight fails or `hapsu upgrade` reports stream schema mismatch

- **Preflight failure:** fix each `FAIL` line (permission, `workers.dev`, or Docker for `--source repo`) and re-run `hapsu init --name <instance>`.
- **Stream schema mismatch:** Pipelines stream schemas cannot change in place; deploy matching assets or create a new instance with `hapsu init`.

## 6. Tearing Down an Instance

> [!CAUTION]
> **Teardown permanently deletes all collected event data and cannot be undone.**

`hapsu teardown` verifies `_hapsu/instance.json` and `HAPSU_INSTANCE=<instance>` ownership markers, removes every instance resource (containers, Access apps, Custom Domains, Workers/DOs, Workflows, registry images, pipelines, sinks, streams, Iceberg tables, R2 Data Catalog record, all R2 objects with `_hapsu/instance.json` last, and the R2 bucket), and re-lists the account to confirm nothing remains. Cloudflare does not auto-delete zone Advanced Certificates; if deleting the catalog record fails (e.g. `HTTP 409` while busy; needs `Workers R2 Data Catalog > Edit`), teardown continues and warns.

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

List instances by full name in either or both sources:

- **Environment variable:** `HAPSU_PROTECTED_INSTANCES="hapsu-prod,hapsu-eu"`
- **Local file:** `protected-instances.json` in `~/.config/hapsu/` (macOS/Linux, or `$XDG_CONFIG_HOME/hapsu/`), `%APPDATA%\hapsu\` (Windows), or `$HAPSU_CONFIG_DIR`:

```bash
mkdir -p ~/.config/hapsu
echo '{ "protectedInstances": ["hapsu-prod"] }' > ~/.config/hapsu/protected-instances.json
chmod 600 ~/.config/hapsu/protected-instances.json
```

`hapsu teardown`, `hapsu init`, and `hapsu upgrade` refuse any protected instance (even with `--dry-run`) and name the source. Remove the name temporarily to upgrade or reconfigure, then add it back. A malformed, symlinked, or (on POSIX) other-user-readable file makes these commands refuse every instance until fixed. Protection applies only to the machine or CI job where it is set.
