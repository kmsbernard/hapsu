# Privacy, security, and retention

Need to erase a user? Go to the [GDPR user deletion runbook](#gdpr-user-deletion-runbook).

## IP address and geolocation policy

- **No IP collection by default.** `<instance>-ingest` reads `CF-Connecting-IP` only in memory for rate limiting; payload IPs (`context.ip`, `$ip`, `ip`) are stripped and never written to `identity_edges`, the quota store, or logs.
- **Three variables** on `<instance>-ingest` control personal data stored in `events`. Each must be `"true"` or `"false"` (case/spaces ignored); any other value (including empty) returns `503`. Changes affect new events only and never change `event_id`.

| Variable | Default | When changed |
|---|---|---|
| `PRIVACY_COLLECT_IP` | `false` | `true`: stores IP in `context.ip` (payload IP, else client request IP unless Mixpanel `ip=0`; never a server SDK's datacenter IP). |
| `PRIVACY_COLLECT_USER_AGENT` | `true` | `false`: drops browser User-Agent and client hints (`context.userAgent`, `userAgentData`, PostHog `$raw_user_agent`). Parsed values like `$browser` stay; Segment Web loses browser breakdowns. |
| `PRIVACY_STRIP_URL_QUERY` | `false` | `true`: strips query strings and fragments from page/referrer URLs (hosts, paths, and extracted UTMs stay). Does not strip path segments (`/reset/<token>`) or app-defined properties. |

- **Client-only geolocation:** Stores `country_code` (uppercase ISO 3166-1 alpha-2; Tor `T1` and `XX` become `NULL`) and `context.hapsu.geo` (`region`, `city`) — never latitude or longitude. Applies **only to client SDK traffic** (never server SDKs, PostHog `$geoip_disable: true`, or Mixpanel `ip=0`).

<details>
<summary>Exact SDK fields inspected (and not covered) by <code>PRIVACY_*</code></summary>

- **IP:** Segment `context.ip`; PostHog `$ip` in `properties`, `$set`, `$set_once`, `traits`; Mixpanel `ip` / `$ip`; RevenueCat `$ip`.
- **User-Agent:** Segment `context.userAgent`, `userAgentData`; PostHog `$raw_user_agent`, `$initial_raw_user_agent`.
- **URLs:** `context.page`; Segment page `url`/`path`/`referrer`/`search`; PostHog current, session-entry, and first-touch URL/path keys, `$web_vitals` page URLs, `$$heatmap` URL keys; Mixpanel `$current_url` and `$referrer`.
- **Not covered:** non-page URLs (autocapture link targets, element chains, web-vitals resource URLs) and app-defined `properties`, `traits`, or custom `context` keys. Do not send sensitive data you cannot retain.

</details>

## PII and payload hygiene

| Layer | Built-in protection |
|---|---|
| No `raw` column | Avoids duplicating unparsed PII or doubling Pipelines volume. |
| Segment RN `context.traits` | Always dropped, so profile PII lands only on explicit `identify`/`group` calls. |
| PostHog `$snapshot` | Session replay payloads are discarded at ingest. |
| RevenueCat webhooks | `TEST` events are discarded (`200`); `$apnsTokens` and `$fcmTokens` are stripped; `$ip` follows `PRIVACY_COLLECT_IP`. Other `subscriber_attributes` (`$email`, `$phoneNumber`, `$idfa`) store in `traits` as sent. |
| Mixpanel profile imports | `hapsu import mixpanel` imports profiles into `traits` by default (usually names/emails) and strips `$ip`, `ip`, `$ios_devices`, `$android_devices`. Pass `--no-profiles` for events only. |
| Credential stripping | Body `writeKey`, `api_key`, `token`, and `$token` are stripped before normalization; logs record only a non-secret `key_id` hash prefix. |
| Quarantine logs | `ingest.quarantine_sample` logs only `(stage, stream, reason)`, schema issue codes, counts, `project_id`, and `key_id` — never payloads, names, IDs, keys, or IPs. |
| MCP `list_property_keys` | Returns **key paths in clear text** and redacts **example values**: suppresses examples for sensitive keys, replaces all `traits` string examples with `"<redacted:traits>"`, redacts PII-shaped values, and strips URL query strings and fragments. |

Do not place secrets, passwords, or regulated identifiers you cannot retain into `properties`, `traits`, `distinct_id`, or **property key names** (`list_property_keys` returns key names verbatim).

<details>
<summary>Exact <code>list_property_keys</code> redaction rules</summary>

- Suppresses example values for sensitive key names (`email`, `phone`, `address`, `ip`, `password`, `token`, `id`, `user`, `device`, `name`, etc.), excluding non-personal context paths (`device.model`, `os.name`, `app.name`, `library.name`).
- Replaces all `traits` string examples with `"<redacted:traits>"`.
- Redacts PII-shaped values (email, JWT, UUID, IP, 9+ digit numbers, 24+ char tokens) and strips URL query strings and fragments.

</details>

## Security isolation boundaries

| Worker | Network exposure | Credentials held | Access control |
|---|---|---|---|
| `<instance>-ingest` | Public HTTPS | `INGEST_WRITE_KEYS` (public) + optional `INGEST_WEBHOOK_<SOURCE>` secrets (**zero Cloudflare API tokens**) | Separate write keys vs webhook tokens (+ optional HMAC), per-key ingest cap, rate limits, streaming gzip/size caps. |
| `<instance>-mcp` | Private / restricted HTTPS | `BASIN_SQL_TOKEN` (`HAPSU_DATA_TOKEN` by default, or optional read-only `HAPSU_SQL_TOKEN`), `MCP_AUTH_TOKENS` | Bearer tokens (`>= 32` chars, fail-closed) and/or Cloudflare Access (`ACCESS_AUD`); read-only SQL guard + scan ceiling. |
| `<instance>-jobs` | **No public URL** (`workers_dev: false`, `preview_urls: false`) | `HAPSU_CATALOG_TOKEN` (`HAPSU_DATA_TOKEN`; permissions in [Cloudflare API tokens](./getting-started.md#cloudflare-api-tokens)) | Weekly schedule (`37 18 * * SUN`), `hapsu import`, or authenticated `wrangler workflows trigger`. |

### Multi-project is NOT a security boundary

`project_id` organizes apps (`app-prod`, `app-staging`) and scopes GDPR deletions, **not** tenant access control:

- Any authenticated `<instance>-mcp` client can query every `project_id` (`DEFAULT_PROJECT_ID` is only a default).
- For hard tenant isolation between customers or teams, deploy separate Hapsu instances.

## Data retention (365-day TTL)

- **Retention window:** **365 days** on `events` and `identity_edges` based on `day(__ingest_ts)`. Setting `HAPSU_TTL_RETENTION_DAYS` as a Worker variable has no effect; pass `retentionDays` in a [manual trigger](#manual-trigger-advanced) for a one-off cutoff.
- **Schedule:** `TtlWorkflow` runs **Sunday at 18:37 UTC** (`37 18 * * SUN`).
- **Metadata-only drop:** drops closed partitions strictly older than `as_of - 365 days` via Iceberg metadata deletes without rewriting Parquet files (refuses to commit if a file rewrite is needed).
- **Chained GDPR:** the scheduled weekly `TtlWorkflow` triggers `GdprWorkflow` last so TTL and GDPR never race on table commits.

---

## GDPR user deletion runbook

Hapsu batches deletion requests in an R2 queue and runs them **once per week** (chained after Sunday's 18:37 UTC TTL job) in a single copy-on-write pass.

- **Covered:** in the target `project_id`, deletes `events` where `user_id = U`, `distinct_id = U`, or anonymous `user_id IS NULL` rows whose anonymous ID is solely linked to `U` via an `identify` or `observed` link (alias-only anonymous IDs keep their rows), plus deletes or tombstones `U`'s `identity_edges`. Sole ownership is decided when the first batch resolves and stays sticky across carry-over even if another account links that ID later.
- **Excluded:** shared IDs (`$posthog_cookieless`, `$mp_exempt` — refused as targets) and synthetic group actors (Mixpanel `/groups`, PostHog server `$groupidentify`, **even for solo workspaces** — do not store regulated personal data in synthetic group traits; real-person calls like Segment `group` and PostHog client `$groupidentify` **are** erased).
- **Shared devices:** anonymous `user_id IS NULL` rows linked to multiple accounts (or already tombstoned) are preserved when erasing one user, and shared-device edges become tombstones rather than being deleted. To erase them explicitly, queue the anonymous ID itself (`hapsu queue-delete-user add "<anonymous-id>" --project <id> --name <instance>`).

### Step 1: Stop sending events for the user (and delete in source tools first)

- `<instance>-ingest` is stateless with no blocklist. **Stop sending events for the deleted `user_id` before or when you queue deletion** — later events are ingested normally.
- Call your SDK's **`reset()`** on logout and deletion so the next person on a shared device gets a fresh anonymous ID.
- **Migrating from PostHog or Mixpanel:** delete the user there **first** and wait for it to finish, or a later incremental import re-introduces their rows.

### Step 2: Queue the deletion request

```bash
export CLOUDFLARE_API_TOKEN="<token-with-r2-read-write>"
# Or use R2 S3 keys directly:
# export HAPSU_R2_ACCESS_KEY_ID="..."
# export HAPSU_R2_SECRET_ACCESS_KEY="..."

export CLOUDFLARE_ACCOUNT_ID="<account-id>"

# Preview without writing (pass --name <instance> explicitly to avoid targeting an unexpected bucket)
hapsu queue-delete-user add "user-42" --project app-prod --name <instance> --dry-run

# Queue interactively (asks you to re-type the user ID)
hapsu queue-delete-user add "user-42" --project app-prod --name <instance>

# Non-interactive (scripts / automation)
hapsu queue-delete-user add "user-42" --project app-prod --name <instance> --yes

# User ID starting with "-": put "--" immediately before the ID
hapsu queue-delete-user add --project app-prod --name <instance> --yes -- "-legacy-id-9"
```

> [!IMPORTANT]
> - **Exact ID match:** Pass `<user-id>` verbatim as stored in `events.user_id` / `distinct_id` and `identity_edges.to_id` (case, leading zeros, punctuation; max 200 chars, no surrounding whitespace).
> - **Bucket precedence:** `--name` or `--bucket` wins (do not combine them); otherwise `HAPSU_BUCKET` wins over `HAPSU_INSTANCE`. Always pass `--name <instance>` explicitly or verify `HAPSU_BUCKET` is unset.

`queue-delete-user` checks `_hapsu/instance.json` and refuses a bucket marked for another instance or with a malformed marker, while accepting unmarked buckets (such as via `--bucket`) as given. Writes to `r2://<bucket>/hapsu-jobs/gdpr/queue.json` use conditional PUTs (`If-Match`) to prevent concurrent overwrites.

### Inspect, cancel, and view deletion history

```bash
# List pending requests and any running batch
hapsu queue-delete-user list --name <instance>
hapsu queue-delete-user list --name <instance> --project app-prod --json

# Cancel a pending request (only before the weekly job claims it)
hapsu queue-delete-user cancel req_01J... --name <instance>

# View the latest 20 batches in the index, newest first (including claiming/running batches)
hapsu queue-delete-user history --name <instance>
hapsu queue-delete-user history --name <instance> --json
```

Sample `history` output:

```text
BATCH_ID   FINISHED_AT           REQUESTS  EVENTS_DELETED  EDGES_DELETED  CARRY_OVER
b_01J...   2026-12-13T18:52:10Z  2         1,204           6              no
```

- `REQUESTS` counts newly claimed requests; a carry-only batch shows `0` alongside deleted rows (`carried_from` in `--json`).
- Claiming or running batches show `(running)`; missing reports show `(no report)` (`"report": null` in JSON).
- `CARRY_OVER: yes` means matching rows in open (`< 48 h`) partitions will be erased next week.
- Job reports contain **no user IDs** and are safe to archive; a corrupt `report.json` fails the command by design.

### Step 3: Physical erasure timeline

| Stage | Timing | What happens |
|---|---|---|
| Closed-partition cutoff | Ended `>= 48 h` before `plan` | Rewrites only closed partitions so live Pipelines writes never conflict. |
| Physical R2 file removal | **>= 1 day** after commit (longer on quiet tables) | Basin Catalog snapshot expiration (1-day age, 5-snapshot minimum) removes expired snapshots and unreferenced Parquet files; on quiet tables an old file stays referenced until 5 newer snapshots exist. |
| Recent (`< 48 h`) rows (`carry_over`) | Next weekly run (~7 days) | Deferred and rewritten once closed (inside the 30-day GDPR window). Carried over at most once; later rows log as `reingested_after_deletion`. |
| Identifier scrubbing | At `finalize` (`<= 2` weekly runs) | `state.json` scrubs user and anonymous IDs (keeping `request_id`, counts, tombstones); `index.json` and `report.json` never store user IDs. |

### Manual trigger (advanced)

Run TTL or GDPR outside the Sunday 18:37 UTC schedule with Wrangler:

```bash
# Preview TTL drops (or override retentionDays / asOf / tables for a one-off run)
npx wrangler workflows trigger <instance>-jobs-ttl '{"dryRun":true}'
npx wrangler workflows trigger <instance>-jobs-ttl '{"dryRun":true,"retentionDays":90}'

# Execute TTL or GDPR immediately
npx wrangler workflows trigger <instance>-jobs-ttl '{}'
npx wrangler workflows trigger <instance>-jobs-gdpr '{}'
```

> [!NOTE]
> A manually triggered `TtlWorkflow` does **not** chain into `GdprWorkflow`. Trigger `<instance>-jobs-gdpr` separately when running GDPR ad hoc.

<details>
<summary>How the weekly GDPR batch works: 5 stages, row-matching predicate, and shared-device tombstones</summary>

#### 5-stage workflow

`GdprWorkflow` runs with `concurrency: { limit: 1 }` and a shared R2 lease so no two GDPR runs or imports overlap:

1. **`plan`:** claims pending requests from `queue.json` and resolves linked anonymous IDs from `identity_edges`.
2. **`pause`:** saves and temporarily disables Basin Catalog auto-compaction on both tables and waits for in-flight compaction to finish (prevents row resurrection).
3. **`rewrite`:** durable per-partition step writing filtered replacement Parquet files (resumes from the unfinished partition if evicted).
4. **`commit`:** verifies unchanged closed-partition files and commits atomic Iceberg overwrites — **`events` first, then `identity_edges`** (so identity links outlive the `events` rewrite). Cleans up orphan files on failure.
5. **`finalize`:** removes claimed requests from `queue.json`, scrubs IDs from `state.json`, restores saved compaction settings (self-healed on the next `plan` if a run crashed), and writes an identifier-free `report.json`.

*Verification note:* a streaming Parquet rewrite reduced container peak memory substantially in local benchmarks and passed a sparse 75-day live rehearsal; dense 365-day scale has not been re-measured live after that rewrite.

#### Which rows are deleted

For each queued `(project_id = P, user_id = U)`, `events` deletes rows matching:

```sql
project_id = P
AND distinct_id_kind IS DISTINCT FROM 'group'
AND distinct_id_kind IS DISTINCT FROM 'shared'
AND distinct_id NOT IN ('$posthog_cookieless', '$mp_exempt')
AND (
  distinct_id = U
  OR user_id = U
  OR (distinct_id IN sole(P, U) AND user_id IS NULL)
)
```

- **Shared-ID edges:** any edge linking `$posthog_cookieless` or `$mp_exempt` to `U` is deleted with `U`'s edges (not tombstoned) and never resolves sole anonymous IDs.
- **Order-independent tombstones:** erasing any owner of a shared anonymous ID replaces their `identity_edges` row with a random tombstone `hapsu:erased:<16 hex>` so erasure order (A then B, B then A, or together) produces the same result and never transfers anonymous rows to another user. Once resolved as solely owned by `U`, an anonymous ID stays sticky across carry-over.
- **Explicit erasure of shared-device anonymous rows:** queuing the anonymous ID itself (`hapsu queue-delete-user add "<anonymous-id>" --project app-prod --name <instance> --yes`) deletes rows where `distinct_id = <anonymous-id>` (or `user_id = <anonymous-id>`) and edges referencing `<anonymous-id>` (including tombstones) without touching other users' account-ID rows.

</details>

<details>
<summary>Upgrading from earlier prereleases (rc.2 and rc.5)</summary>

- **From `0.1.0-rc.5` or earlier:** `queue-delete-user` now uses subcommands (`add <user-id>`, `list`, `cancel <id>`, `history`). Old flag forms (`--list`, `--cancel`, `--history`) exit 2 with the updated command.
- **From `0.1.0-rc.2` or earlier:** ensure no GDPR Workflow instance is running (`npx wrangler workflows instances list <instance>-jobs-gdpr`) and that `open_batch` is `null` in the job's `status` action (`npx wrangler workflows trigger <instance>-jobs-gdpr '{"action":"status"}'`) before upgrading; older planned batches are not migrated to shared-ID rules. Downgrading is not supported.

</details>
