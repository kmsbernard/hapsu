# Production operations

Harden your Hapsu instance for production, then manage upgrades, credential rotation, monitoring, and teardown.

## 1. Production hardening checklist

Apply these steps before pointing production apps at your instance.

### Step 1: Attach Custom Domains

Attach Custom Domains to `<instance>-ingest` and `<instance>-mcp` with `hapsu domains add` (requires **Zone Read** on your deploy token in both forms; keeps SDK URLs stable across migrations and is required for Cloudflare Access and disabling `workers.dev`):

```bash
# Non-interactive: attaches both domains, verifies /healthz, and disables workers.dev
hapsu domains add --name <instance> \
  --ingest events.example.com \
  --mcp mcp.example.com \
  --yes
```

Or run interactively to pick hostnames from your active Cloudflare zones:

```bash
hapsu domains add --name <instance>
```

Disabling `workers.dev` breaks clients still using those URLs: give them the new ones (`hapsu snippets --name <instance>`). Pass `--keep-workers-dev` to keep `workers.dev` enabled. `hapsu status` checks `/healthz` on Custom Domains, and `hapsu teardown` detaches them automatically (Cloudflare does not auto-delete zone Advanced Certificates).

<details>
<summary>DNS propagation wait and manual Cloudflare Dashboard setup</summary>

After attaching a new Custom Domain, `hapsu domains add` (and the optional domain step of `hapsu init`) waits 5 seconds and queries Cloudflare DNS over HTTPS (`cloudflare-dns.com`) for up to 60 seconds (or `--verify-timeout` if shorter) before requesting `/healthz`, avoiding negative caching in your local resolver. `--verify-timeout 0` skips the wait. If you interrupt it during the wait, pause about 10 seconds before retrying so the domain is treated as already attached.

If a new domain still returns `ENOTFOUND` on your machine only, flush your local DNS cache or switch networks and re-run the retry command that was printed.

To attach manually instead, open **Cloudflare Dashboard > Workers & Pages > `<worker>` > Settings > Domains & Routes > Add > Custom Domain**.

</details>

### Step 2: Protect `hapsu-mcp` with Cloudflare Access

For teams or web connectors, put Cloudflare Access in front of `mcp.example.com` with `hapsu cf-access enable` (requires Zero Trust enabled, an MCP Custom Domain, and `Account > Access: Apps and Policies > Edit` on your deploy token):

```bash
# Attach domains and disable workers.dev, then create the Access app with an email Allow policy and set ACCESS_AUD
hapsu domains add --name <instance> \
  --ingest events.example.com \
  --mcp mcp.example.com \
  --yes && \
hapsu cf-access enable --name <instance> --allow @example.com --yes
```

Or run interactively on an instance that already has an MCP Custom Domain:

```bash
hapsu cf-access enable --name <instance>
```

- **Service Token policy:** the Access app always gets a policy allowing any valid Service Token (`non_identity`). For Service Tokens only on a new app, leave the email prompt blank, or use `--yes` without `--allow`. Narrow it to specific tokens in **Zero Trust > Access > Applications** if other apps share the account.
- **Existing Access apps:** `--allow` applies only on creation; run `hapsu cf-access enable` without `--allow` on later runs to preserve Zero Trust policies.

#### Connecting MCP clients behind Cloudflare Access

- **Service Token (Claude Code, Cursor, `mcp-remote`, CI):** create a token in **Zero Trust > Access > Service Auth > Service Tokens**, attach a Service Auth policy to `mcp.example.com`, and send its headers (no Bearer token needed when `ACCESS_AUD` is set):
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
- **Managed OAuth (Claude Desktop & OAuth connectors):** requires an Allow policy (`--allow`). In **Zero Trust > Access controls > Applications** → `<instance>-mcp` → **Advanced settings**, enable [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/) and add `https://claude.ai/api/mcp/auth_callback` to **Allowed redirect URIs**. Then add `https://mcp.example.com/mcp` in Claude Desktop (**Settings > Connectors > Add custom connector**, leaving OAuth client fields empty).
- **Bearer tokens only (solo / small team):** leave `ACCESS_AUD` unset and use `MCP_AUTH_TOKENS`. Native OAuth on the Worker is not supported.

<details>
<summary>Access runtime details, manual setup, Managed OAuth API payload, and verification limits</summary>

- **Runtime & HTTP codes:** `hapsu-mcp` verifies `ctx.access.aud` (never trusting raw `Cf-Access-*` headers). Unauthenticated callers get `302` (login redirect), `403` (Service-Token-only), or `401` (Managed OAuth); under Service-Token-only policies, wrong or newly created tokens can return `401` (new tokens for a few seconds). `hapsu status` checks `ACCESS_AUD`, `hapsu upgrade` handles Access challenges on `/healthz`, and `hapsu teardown` deletes the Access app.
- **Missing permission:** without `Access: Apps and Policies > Edit`, Cloudflare returns an empty list rather than an error (`hapsu status` reports "could not be checked"; `hapsu teardown` warns you to delete the Access app manually).
- **Manual Dashboard setup:** create a Self-hosted Access application for `mcp.example.com` in **Zero Trust > Access > Applications**, copy its AUD tag, and set plain variable `ACCESS_AUD` on `<instance>-mcp`.
- **Managed OAuth verification limits:** live login and all four MCP Apps views were tested on macOS Claude Desktop; session renewal after access-token expiry has not been observed, and CLI detection of Managed OAuth `401` responses in `hapsu status`/`upgrade` has been tested offline only.
- **Enabling Managed OAuth via API:** `GET` `/accounts/<account-id>/access/apps/<app-id>`, then `PUT` back all existing fields with:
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
- **Cloudflare Zero Trust MCP Server Portal (not tested):** whether a [Zero Trust MCP Server Portal](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/) forwards `_meta` and `resources/read` for MCP Apps views is unverified. Without Access, a portal can send a Bearer token from `MCP_AUTH_TOKENS`; with Access, use Managed OAuth (allowing the portal's callback URLs) or Service Token headers.

</details>

### Step 3: Disable `workers.dev`

`hapsu domains add` (and the optional domain step of `hapsu init`) disables `workers.dev` on each Worker whose Custom Domain passes `/healthz` (unless `--keep-workers-dev` is set). If attaching domains manually, verify both custom endpoints work before disabling `workers.dev` under **Workers & Pages > `<worker>` > Settings > Domains & Routes**.

- Leaving `<instance>-mcp.<subdomain>.workers.dev` enabled lets callers bypass Cloudflare Access.
- `<instance>-jobs` is always private (`workers_dev: false`, `preview_urls: false`). `hapsu upgrade` preserves each Worker's remote `workers.dev` state (failing closed if unreadable).

### Step 4: Tune the ingest cap, privacy variables, and write keys

| Setting | Worker | Recommendation |
|---|---|---|
| `QUOTA_DAILY_BYTES` / `QUOTA_HOURLY_BYTES` | `<instance>-ingest` | Default `100GB`/`12GB` (`~$10/day` per key for Pipelines at the daily cap). Tune via `hapsu quota set` ([Costs & quotas](./costs-and-quotas.md#how-to-tune-write-key-budgets)). |
| `INGEST_WRITE_KEYS` | `<instance>-ingest` | Plain-text variable managed via `hapsu keys add` / `remove`; use separate keys per platform and env ([Write keys](./sdks.md#write-keys-and-multi-project-routing)). |
| `PRIVACY_COLLECT_IP`, `PRIVACY_COLLECT_USER_AGENT`, `PRIVACY_STRIP_URL_QUERY` | `<instance>-ingest` | Defaults: `false`, `true`, `false`. Must be `"true"` or `"false"` (case/spaces ignored; anything else returns `503`). See [Privacy](./privacy-security-gdpr.md#ip-address-and-geolocation-policy). |
| `DEFAULT_PROJECT_ID` / `MAX_SCAN_BYTES` | `<instance>-mcp` | Optional default project (not a security boundary); `MAX_SCAN_BYTES` defaults to `200000000000` (200 GB ≈ `$0.50`/query). |
| Billing alerts | Account | Enable usage alerts in **Cloudflare Dashboard > Notifications** (no Cloudflare account-wide spending cap). |

---

## 2. Upgrading Workers and CI/CD

Redeploy updated Worker code without touching R2, Basin Catalog, Pipelines, secrets, or custom variables:

```bash
export CLOUDFLARE_API_TOKEN="<deploy-token>"
hapsu upgrade --name <instance> --dry-run   # preview & validate stream schemas
```

```bash
hapsu upgrade --name <instance>             # upgrade ingest, mcp, and jobs
# Single Worker:
# hapsu upgrade --name <instance> --only ingest
```

Non-interactive upgrade changes require `--name` (`--dry-run` can select the sole eligible instance).

### What `hapsu upgrade` preserves and checks

- **Secrets & variables:** keeps all Worker secrets and plain variables via `wrangler deploy --keep-vars`. Each upgraded Worker gets its `HAPSU_INSTANCE` marker, and `<instance>-mcp` gets the release's `HAPSU_VERSION`. Any release variable missing from the deployed Worker is restored with the release's value unless a binding or secret holds that name, so a default you removed on purpose comes back on the next upgrade. An existing value is never changed. If the Worker's secret list cannot be read and a variable would be restored, the upgrade stops before any deploy. Running `wrangler deploy` manually on `<instance>-ingest` without `--keep-vars` deletes `INGEST_WRITE_KEYS` (`503 config_error`) until restored with `hapsu keys migrate`.
- **`workers.dev` state:** preserved automatically (fails closed if unreadable). Pass `--skip-verify` only if private ingress blocks `/healthz`.
- **Stream schema guard (no bypass):** Pipelines stream schemas cannot change after creation. `hapsu upgrade` checks both remote stream schemas (`events`, `identity_edges`) against the target release and stops on mismatch or read error; incompatible instances need matching assets or a new `hapsu init`.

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
        description: "Exact @hapsu/cli version (recommended for production) or 'latest'"
        default: "latest"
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
        run: npx -y "@hapsu/cli@${{ inputs.hapsu_version || 'latest' }}" status --name "$HAPSU_INSTANCE" --hours 24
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

Never commit tokens to git (encrypt Terraform remote state if managing Cloudflare tokens there).

### Ingest write keys (`INGEST_WRITE_KEYS`)

Plain-text variable updated without redeploying (new isolates pick up changes within seconds). **Run one `hapsu keys` or `hapsu init` command at a time per instance**; if runs may have overlapped or a write fails, verify with `hapsu keys list --name <instance>` (prints keys in full — keep out of shared logs).

1. Look up `<old-key-project>` with `hapsu keys list --name <instance>` and add a replacement key for the same project (existing keys stay active):
   ```bash
   hapsu keys add <old-key-project> --name <instance>
   ```
2. Ship the new key to your apps and servers.
3. Remove the old key once traffic stops (or immediately if leaked); `hapsu keys remove` refuses to delete the last key:
   ```bash
   hapsu keys remove <old-key-or-key-id> --name <instance>
   ```

Removed keys return `401` on Segment/PostHog and `200 {"status": 0, "error": "invalid token"}` on Mixpanel.

### Webhook tokens and HMAC signing secrets (`INGEST_WEBHOOK_<SOURCE>`)

JSON-array Worker secret (e.g. `[{"project":"...","token":"...","signing_secret":"..."}]`, unreadable once stored — keep copies in a secret manager).

- **Token rotation (zero downtime):** write both old and new entries via `npx wrangler secret put INGEST_WEBHOOK_REVENUECAT --name <instance>-ingest`, update RevenueCat's `Authorization` header, then remove the old entry.
- **HMAC signing secret:** RevenueCat invalidates the old secret immediately (`401` until `INGEST_WEBHOOK_REVENUECAT` is updated; RevenueCat retries recover for ~80 minutes).

### MCP bearer tokens (`MCP_AUTH_TOKENS`)

Comma- or whitespace-separated tokens (`>= 32` chars each; empty fails closed).

**Immediate cutover with the CLI (also recovers a lost token):**

```bash
hapsu mcp-token rotate --name <instance>
```

Replaces `MCP_AUTH_TOKENS` without redeploying, verifies via `tools/list` (skipped behind Access or without a public URL), and prints the new token once. Previous tokens return `401` immediately. Use `--yes --name` in scripts, or `--dry-run` to preview.

**Zero-downtime rotation with Wrangler:**

1. Generate a token (`openssl rand -hex 32`) and put both: `npx wrangler secret put MCP_AUTH_TOKENS --name <instance>-mcp` (`<new-token>,<old-token>`).
2. Update all MCP clients, then put `<new-token>` only.

<details>
<summary>Automation (<code>--json</code>) exit codes for <code>hapsu mcp-token rotate</code></summary>

`{ok, instance, mcp_token, mcp_url, verified, replaced}`:

| Exit | JSON fields | Meaning |
|---|---|---|
| `0` | `ok: true` | Replaced (`verified: false` behind Access or with no public URL). |
| `1` | `ok: false`, `mcp_token` set, `replaced: true` | Replaced, but verification timed out. Keep the printed token; old tokens no longer work. |
| `1` | `ok: false`, `error` only | Nothing written or outcome unknown. Safe to re-run. |

</details>

### Basin SQL read token (`BASIN_SQL_TOKEN`)

Use **only** when `HAPSU_SQL_TOKEN` was set separately at init. On a **shared-token instance** (reusing the data or deploy token), use [R2 Data / Catalog Token](#4-r2-data--catalog-token-hapsudatatoken--multi-location-update) instead.

1. Create a token with **Workers R2 SQL Read**, **Workers R2 Data Catalog Read**, and **Workers R2 Storage Read**.
2. Run `npx wrangler secret put BASIN_SQL_TOKEN --name <instance>-mcp`.
3. Verify via the **remote MCP endpoint** with an uncached query (`run_sql`, not `hapsu tool call`), then revoke the old token.

### 4. R2 Data / Catalog Token (`HAPSU_DATA_TOKEN`) — Multi-Location Update

`hapsu init` stores `HAPSU_DATA_TOKEN` (and the deploy token on a **shared-token instance**) in up to four places. **Recommended:** `hapsu data-token rotate` writes the new token into all of them and then checks them. Use it before you revoke the old token, or to recover after the old token expired or was revoked:

1. Create the replacement token ([Cloudflare API tokens](./getting-started.md#cloudflare-api-tokens)). On a shared-token instance, export it as `CLOUDFLARE_API_TOKEN`. Otherwise keep your deploy token there and export the new token as `HAPSU_DATA_TOKEN`.
   BASIN_SQL_TOKEN rule: `HAPSU_SQL_TOKEN` if it is set, otherwise the data token (as `hapsu init`).
   - The token that ends up in `BASIN_SQL_TOKEN` needs **Workers R2 SQL Read**.
   - If `HAPSU_DATA_TOKEN` is unset, the deploy token becomes the data token.
   - If `HAPSU_SQL_TOKEN` is unset, the resolved data token overwrites `BASIN_SQL_TOKEN`, including a previously separate SQL secret.
   - If both are unset, the deploy token is written everywhere.
   - Unlike the manual steps below, which leave a separate `BASIN_SQL_TOKEN` alone, the command always writes `BASIN_SQL_TOKEN`.
2. Run `npx @hapsu/cli data-token rotate --name <instance>`.
   - **Initial checks:** it first checks the token: it is active and can list R2 buckets and the catalog (and the same for a separate `HAPSU_SQL_TOKEN`). If those initial checks fail, nothing is written. They do not prove every write permission.
   - **Writes:** it then writes both sinks (Update Sink, then Update Pipeline Tables), `HAPSU_CATALOG_TOKEN` on `<instance>-jobs`, `BASIN_SQL_TOKEN` on `<instance>-mcp` and the catalog maintenance credential. Compaction (128 MB) and snapshot expiration (1d, keep 5) stay on.
   - **Failures:** a write counts only when Cloudflare confirms it. A refusal (such as the measured `422` / `1012`, which leaves that sink unchanged) or an unconfirmed answer stops the run, and the output lists what was acknowledged and what is not done yet. Fix the credentials before you run it again.
3. It then verifies that:
   - the catalog credential status is valid;
   - the maintenance settings read back as above;
   - both pipelines report running and not outdated (it waits up to 180 s);
   - one uncached R2 SQL query succeeds with the `BASIN_SQL_TOKEN` value.

   The SQL check ran directly against R2 SQL with the token written to BASIN_SQL_TOKEN, not through the MCP Worker. To confirm the MCP Worker, ask a connected agent to run a fresh run_sql query bounded to the last hour (get_status answers from a 5-minute cache).
4. Revoke the old token only when it prints `Revoke the old token now`. A re-run is not a no-op: it writes every place again, which is a safe re-sync.

The manual steps below do the same by hand. Update each location in place without recreating any sink or pipeline:

| Location | Stored as |
|---|---|
| Pipelines sinks `<prefix>_events_sink`, `<prefix>_identity_edges_sink` (`-` → `_`) | `--catalog-token` |
| Basin Catalog maintenance (compaction & snapshot expiration) on `<instance>` | `--token` |
| `<instance>-jobs` | `HAPSU_CATALOG_TOKEN` secret |
| `<instance>-mcp` (if no separate `HAPSU_SQL_TOKEN` was set at init) | `BASIN_SQL_TOKEN` secret |

Measured behavior for an in-place swap (`PATCH` the sink with the new token, then `POST .../update_tables`):

- **No resource recreation:** the sink `version` increments, and each pipeline keeps its ID and stays `running` (`"outdated": false`) while the old token is valid.
- **No loss or duplication during the swap:** events sent during a swap were delivered exactly once.
- **Revoking the old token afterwards:** revoking the old token after the swap had no effect on ingest, pipelines, MCP SQL, the catalog credential, or a jobs TTL dry run.
- **Revoked-token validation:** Update Sink (`PATCH .../pipelines/v1/sinks/<sink-id>`) rejected the revoked token with HTTP `422`, code `1012`, and left the sink unchanged.

> [!WARNING]
> Keep the old token active until step 8. Although Pipelines held and later delivered records during a measured 5.5-minute invalid-token outage, how long Pipelines holds records for a failed sink was not measured — records arriving during a longer outage may be lost.

Create the replacement token ([Cloudflare API tokens](./getting-started.md#cloudflare-api-tokens)) and export `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. On a **shared-token instance**, create one replacement with both deploy and data permissions (including **Workers R2 SQL Read**) and use it as both `CLOUDFLARE_API_TOKEN` and `<new-data-token>` (do not keep the old deploy token exported past step 8); otherwise keep your deploy token in `CLOUDFLARE_API_TOKEN` and use the new data token as `<new-data-token>`.

> [!WARNING]
> Steps 3, 5, and 6 pass `<new-data-token>` on the command line (and the shell expands `$CLOUDFLARE_API_TOKEN` into `curl`'s arguments in steps 5, 6, and 9). Command-line token values can be recorded in shell history and exposed in local process listings — run these commands in a private shell with history disabled (or clear history afterwards) and never paste them into shared logs.

1. **Update `<instance>-mcp`** (skip if separate `HAPSU_SQL_TOKEN`):
   ```bash
   npx wrangler secret put BASIN_SQL_TOKEN --name <instance>-mcp
   ```
2. **Update `<instance>-jobs`:**
   ```bash
   npx wrangler secret put HAPSU_CATALOG_TOKEN --name <instance>-jobs
   ```
3. **Update Basin Catalog maintenance:**
   ```bash
   npx wrangler basin catalog compaction enable <instance> --target-size 128 --token "<new-data-token>"
   npx wrangler basin catalog snapshot-expiration enable <instance> --older-than-days 1 --retain-last 5 --token "<new-data-token>"
   ```
4. **Look up sink and pipeline IDs** (`<prefix>` replaces `-` with `_`):
   ```bash
   npx wrangler basin pipelines sinks get <prefix>_events_sink
   npx wrangler basin pipelines get <prefix>_events_pipeline
   npx wrangler basin pipelines sinks get <prefix>_identity_edges_sink
   npx wrangler basin pipelines get <prefix>_identity_edges_pipeline
   ```
5. **Update `events` sink and roll its pipeline** (each successful `PATCH` increments `version` and requires `update_tables`; Update Sink rejected the revoked token with HTTP `422`, code `1012`, leaving the sink unchanged; check that both requests succeed before revoking the old token):
   ```bash
   curl --fail-with-body -X PATCH "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/pipelines/v1/sinks/<events-sink-id>" \
     -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
     -d '{"config":{"token":"<new-data-token>"}}' &&
   curl --fail-with-body -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/pipelines/v1/pipelines/<events-pipeline-id>/update_tables" \
     -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"
   # Verify both responses: "success": true, incremented "version", "outdated": false.
   # A failed pipeline may still show "failed" in the update response. Check both pipelines again in step 7.
   ```
6. **Repeat step 5 for `identity_edges`.**
7. **Check pipeline status:** inspect both pipelines in the Cloudflare dashboard or via `GET .../pipelines/v1/pipelines/<pipeline-id>` and confirm `"outdated": false` and `"status": "running"`.
8. **Revoke the old token** in Cloudflare Dashboard.
9. **Verify with the new token alone:** check `hapsu status --name <instance>` (`Pipeline drops` stays `0`), send a test track + identify event and query via MCP (`run_sql`) after ~2 minutes, and verify jobs + catalog credentials:
   ```bash
   npx wrangler workflows trigger <instance>-jobs-ttl '{"dryRun":true}'
   npx wrangler workflows instances describe <instance>-jobs-ttl latest   # Completed, Success: Yes

   curl "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/basin-catalog/<instance>/credential/status" \
     -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"
   # Expected: "result": {"status": "valid"}
   ```

#### Recovery after early revocation

If the current token has already been revoked, run steps 1–6 with a valid replacement, then verify in steps 7 and 9. Skip step 8. (`PATCH` and `update_tables` succeeded even while the pipelines were `failed`.)

- Ingest continued to answer `200`, but no records landed during the outage. Both pipelines reported `status: failed` with a `failure_reason`. We saw this on `identity_edges` within about a minute. Check each pipeline in the Cloudflare dashboard or with `GET .../pipelines/v1/pipelines/<pipeline-id>`. MCP `run_sql` returned an auth error because `BASIN_SQL_TOKEN` used the revoked token.
- In this run, both pipelines returned to `status: running` within about a minute after the swap. All records held during the 5.5-minute outage were visible within about 3 minutes and 15 seconds after the swap.
- This recovery behavior was measured for a 5.5-minute outage only; how long Pipelines holds records for a failed sink was not measured.

#### Measurement limits

The rotation and recovery behavior above was measured in one run on one `--single-token` instance using a deleted (not expired) token. Untested live: separate `HAPSU_DATA_TOKEN` instances, expired tokens, outages longer than 5.5 minutes (how long records are held was not measured), and a scheduled compaction or snapshot-expiration run after rotation (only the `credential/status` probe was checked).

### Deploy and analytics tokens (`CLOUDFLARE_API_TOKEN`, `HAPSU_ANALYTICS_TOKEN`)

If your deploy token was **not** reused as the data token, neither token is stored in Cloudflare resources: create a replacement, update `hapsu auth login` or CI secrets, verify with `hapsu status --name <instance>`, and revoke the old token. On a **shared-token instance**, complete [R2 Data / Catalog Token](#4-r2-data--catalog-token-hapsudatatoken--multi-location-update) before revoking the deploy token.

---

## 4. Monitoring, troubleshooting, and teardown

### List instances and check health

```bash
hapsu instances                               # list all instances (read-only; --json available)
hapsu status --name <instance>                # health, resources, imports, 24h drops (--hours up to 720, --json)
```

What `hapsu status` checks:

- **Resources, endpoints & imports:** R2 bucket, Basin Catalog, streams, sinks, pipelines, all three Workers (Custom Domains, Access, webhook names, deployed vs. CLI version), active import progress or latest completed-day watermark, and an `Import key` reminder if `POSTHOG_API_KEY` or `MIXPANEL_SERVICE_ACCOUNT` is still stored on `<instance>-jobs`.
- **Pipelines drops:** sampled counts for `events` and `identity_edges` (`unavailable` without `Account Analytics Read`).
- **`Config` & `Health`:** `Config: complete` (governs exit code) requires all core resources and Worker ownership markers (the bucket marker stays unverified and still exits `0` when only the deploy token is available); advisory warnings do not mark it incomplete. `Health:` probes `/healthz` (an Access challenge such as `302` counts as reachable).

### Runtime signals

| Signal | Where | What to watch |
|---|---|---|
| `GET /healthz` | `<instance>-ingest`, `<instance>-mcp` | Unauthenticated liveness probe (`{"ok":true}`). `<instance>-jobs` has no public URL. |
| `ingest.quarantine_sample` | `npx wrangler tail <instance>-ingest` | Rejected events: logs `(stage, stream, reason)`, schema issue codes, counts, `project_id`, `key_id` — never payloads, IDs, keys, or IPs. Sampled at `QUARANTINE_SAMPLE_RATE` (default `0.1`; when `> 0`, always logs first per isolate). |
| `ingest.not_found` | `npx wrangler tail <instance>-ingest` | One `warn` per `404` with `method` and sanitized path (no headers, query, body, or IP). |
| `get_status` | MCP / `hapsu tool call` | Freshness (`latest_ingest_ts`), lag, 365-day retention, row/quarantine counts, `reset_past`, unknown/inferred SDK counts. |
| `serverInfo.version` | MCP `initialize` | Deployed version (`0.0.0` if not deployed via CLI; updated by `hapsu upgrade`). |
| Pipelines drop metrics | `hapsu status` | Should stay `0`; non-zero drops signal schema drift or sink token issues. |
| Pipeline state | `hapsu status` | Each pipeline row should read `yes` (running). `yes (FAILED: <reason>)` means no data lands, often a dead sink token, while ingest keeps answering `200`; `status unknown` means the state could not be read. Either makes Health `not healthy`. |

<details>
<summary>How <code>ingest.not_found</code> sanitizes paths and <code>hapsu instances</code> states</summary>

- **`ingest.not_found`:** every path segment logs as `<N chars>` except known Hapsu route suffixes (e.g. `/<6 chars>/v1/batch` reveals an extra prefix, `/<2 chars>/v1/batch` a doubled `/v1`). Key/token slots and anything after `/webhooks/<provider>/` stay masked as `<N chars>`; paths truncate at 200 chars (`path_truncated: true`).
- **`hapsu instances`:** shows `complete` (bucket + all three Workers exist — not a health check), `partial — missing <part>`, or `partial — bucket only, unverified`, with `default` on the saved default. Missing read permissions fail the command rather than reporting parts missing.

</details>

### MCP tool result caching

Activates MCP metadata caching automatically via Cloudflare Workers Caching on `*.workers.dev` and Custom Domains.
It caches `get_status` (5 min), `resolve_identity` (5 min), `get_user_timeline` (5 min), `list_projects` (5 min), `list_events` (10 min), `metric_timeseries` (10 min), `funnel` (10 min), and `list_property_keys` (15 min).
`get_schema`, `run_sql`, and `render_chart` are not cached.

Only successful, non-empty responses are cached (`max-age=<ttl>`); errors and empty/all-zero results use `no-store` (a non-empty `get_status` result can be cached for up to 5 minutes). Auth/transport responses are never cached; deploys start cold, and caching is off in local dev and `hapsu tool call`.

### Monitoring weekly TTL and GDPR jobs

`TtlWorkflow` runs **Sunday at 18:37 UTC** and chains `GdprWorkflow`. Inspect runs via `npx wrangler workflows instances list <instance>-jobs-ttl` (or **Dashboard > Workflows**) and GDPR audit reports via `hapsu queue-delete-user history --name <instance>` (`--json` for full identifier-free reports). If a GDPR batch crashes while compaction is paused, the next run self-heals compaction.

## 5. Troubleshooting FAQ

| Symptom | Cause & fix |
|---|---|
| Events returned `200` but missing in MCP / SQL | Wait ~2 min for ingestion lag, then check `get_status` (`latest_ingest_ts`, quarantine counts), `npx wrangler tail <instance>-ingest` (`ingest.quarantine_sample`), `hapsu status` (`Pipeline drops` = `0`), and `list_projects` (`project_id`). |
| `404 {"error":"not_found"}` or events never arrive | Extra `/v1` or path prefix in `host`/`api_host`, or unsupported transport (e.g. Mixpanel `GET ?data=` / JSONP). Tail `ingest.not_found` and compare against [Supported HTTP routes](./sdks.md#supported-http-routes). |
| `401 unknown_write_key` / `missing_write_key` | Check `hapsu keys list --name <instance>`. On Segment Web, verify `integrations["Segment.io"].apiKey` ([Segment Web](./sdks.md#web-segmentanalytics-next)). |
| `429 quota_exceeded` or leaked write key | Hit hourly/daily ingest cap. Find `key_id` via `hapsu keys list`, adjust with `hapsu quota show`/`set`, or stop grants for one key via Data Studio SQL ([How to tune write-key budgets](./costs-and-quotas.md#how-to-tune-write-key-budgets)), then rotate with `hapsu keys add` / `remove`. |
| `503 config_error` on ingest | Missing `INGEST_WRITE_KEYS` (e.g. manual `wrangler deploy` without `--keep-vars`), missing `WRITE_KEY_QUOTA`, or invalid `PRIVACY_*`. Check `hapsu status` and variables; restore keys via `hapsu keys migrate --name <instance>`. |
| New Custom Domain returns `ENOTFOUND` locally | Local DNS negative cache. Flush DNS cache or switch networks and re-run the retry command that was printed. |
| MCP query rejected (`EXPLAIN` ceiling or `HTTP 422 40015`) | Narrow `__ingest_ts`, reference each `events` CTE once, and use `approx_distinct(...)` ([Basin SQL cost optimization](./sql-guide.md#basin-sql-cost-optimization)). |
| `hapsu init` preflight fails or `hapsu upgrade` schema mismatch | Fix each `FAIL` line (permission, `workers.dev`, or Docker for `--source repo`) and re-run `hapsu init --name <instance>`. Stream schemas cannot change in place; deploy matching assets or run a new `hapsu init`. |

## 6. Tearing Down an Instance

> [!CAUTION]
> **Teardown permanently deletes all collected event data and cannot be undone.**

`hapsu teardown` verifies `_hapsu/instance.json` and `HAPSU_INSTANCE=<instance>` ownership markers, removes every instance resource and the R2 bucket, and re-lists the account to confirm nothing remains.

```bash
hapsu teardown --name <instance> --dry-run    # preview everything to be deleted
```

```bash
hapsu teardown --name <instance>              # interactive (prompts to re-type non-disposable name)
```

Non-interactive teardown (disposable instances only; requires `CLOUDFLARE_API_TOKEN` in env, never uses stored keychain credentials, and refuses instances not marked `"disposable": true` unless `--allow-non-disposable` is passed):

```bash
export CLOUDFLARE_API_TOKEN="<deploy-token>"
hapsu teardown --name <disposable-instance> --yes
```

<details>
<summary>Exact resources removed by teardown and edge-case warnings</summary>

Removes containers, Access apps, Custom Domains, Workers/DOs, Workflows, registry images, pipelines, sinks, streams, Iceberg tables, the R2 Data Catalog record, all R2 objects (`_hapsu/instance.json` last), and the R2 bucket. Cloudflare does not auto-delete zone Advanced Certificates; if deleting the catalog record fails (e.g. `HTTP 409` while busy; requires `Workers R2 Data Catalog > Edit`), teardown continues and warns. On interactive confirmation, a wrong name asks again and an empty answer deletes nothing.

</details>

### Protecting an instance from teardown

List instances by full name in either or both sources (applies only to that machine or CI job):

- **Environment variable:** `HAPSU_PROTECTED_INSTANCES="hapsu-prod,hapsu-eu"`
- **Local file:** `protected-instances.json` in `~/.config/hapsu/` (macOS/Linux, or `$XDG_CONFIG_HOME/hapsu/`), `%APPDATA%\hapsu\` (Windows), or `$HAPSU_CONFIG_DIR`. Merge into the existing `protectedInstances` array (do not overwrite existing names) and set mode `600` on POSIX (`chmod 600 ~/.config/hapsu/protected-instances.json`):

```json
{ "protectedInstances": ["hapsu-prod"] }
```

`hapsu teardown`, `hapsu init`, and `hapsu upgrade` refuse any protected instance (even with `--dry-run`) and name the source — temporarily remove the name to upgrade or reconfigure, then add it back. A malformed, symlinked, or (on POSIX) other-user-readable file makes these commands refuse every instance until fixed.
