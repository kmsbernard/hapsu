# Migrating from PostHog

Move historical events from PostHog Cloud (US/EU) or a publicly reachable self-hosted PostHog instance into Hapsu using `hapsu import posthog`, then cut your SDKs over without losing or double-counting events.

Read [Migrating to Hapsu](./migrating.md) first for the shared cutover sequence, why not to dual-send, the closed-partition window (`eligible_through(now)`), and GDPR ordering (delete in PostHog first).

## What is and is not migrated

| Category | Migrated? | Notes |
|---|---|---|
| Stored events | Yes | Every event in one PostHog project within your retention window (365 days by default, through `eligible_through(now)`), including historical third-party events such as RevenueCat. |
| Identity links (`identity_edges`) | Yes | Built from `$identify` events with usable `$anon_distinct_id`, keeping original `received_at`. |
| Session replay (`$snapshot`) | No | Discarded and counted in the import report (same as live ingest). |
| Persons, cohorts, groups, dashboards, flags, surveys | No | Hapsu stores raw events and per-event `$set` traits; `$group_0..4` server keys are stripped. |
| Live third-party webhooks (RevenueCat) | Manual cutover | Connect Hapsu's native webhook (`hapsu webhook add revenuecat`) and disable PostHog's integration at cutover. The importer detects RevenueCat events and prints the command. |
| Private-network PostHog (`localhost` / RFC 1918) | No | Imports run in Cloudflare Containers and require public `https://`. |

## Credentials and permissions

| Action | Cloudflare token (`CLOUDFLARE_API_TOKEN`) | PostHog credential |
|---|---|---|
| Initial import | `Account > Workers Scripts > Edit` | `POSTHOG_API_KEY` once (scopes: `batch_export:read`, `batch_export:write`, `query:read`) |
| Incremental import, `--verify`, `--cancel`, `--cleanup-secret` | `Account > Workers Scripts > Edit` | None (reuses `POSTHOG_API_KEY` stored on `<instance>-jobs`) |
| `--attach`, `--dry-run` | `Account > Workers Scripts > Read` | None |

`POSTHOG_API_KEY` is injected only into the import stager (never TTL, GDPR, or PyIceberg jobs) and is never forwarded on cross-origin presigned download redirects.

## Step-by-step migration

### Step 1: Run the initial historical import

In an interactive terminal, run with no flags. The wizard detects your Cloudflare account, instance, and `<instance>-ingest` privacy settings, prompts for your PostHog Personal API Key (auto-detecting US vs EU Cloud), shows the plan, and streams progress:

```bash
hapsu import posthog
```

<details>
<summary>Non-interactive / CI invocation</summary>

Non-interactive runs detach with exit `0` once the Workflow starts (add `--wait` to wait for completion):

```bash
export CLOUDFLARE_API_TOKEN="<cf-token-with-workers-scripts-edit>"
export POSTHOG_API_KEY="phx_..."

hapsu import posthog \
  --name "<instance>" \
  --posthog-project "<posthog-project-id>" \
  --posthog-host "https://us.posthog.com" \
  --project "<project-id>" \
  --yes
```

</details>

- **Automatic privacy matching:** the CLI reads `PRIVACY_COLLECT_IP`, `PRIVACY_COLLECT_USER_AGENT`, and `PRIVACY_STRIP_URL_QUERY` from `<instance>-ingest`. Non-interactive runs fail closed if those settings cannot be read or are invalid. Explicit override flags: `--collect-ip`, `--no-user-agent`, `--strip-query-string`.
- **High-volume projects (> 5M events/week):** the default is `--batch-days 5` (one 7-day export per batch). Pass `--batch-days 1` or `--batch-days 2`, and split a 365-day range with `--from` / `--to` if needed to stay under the Workflow step cap.

### Step 2: Point your SDKs at Hapsu

Update `host` (`posthog-react-native`, Python, Node) or `api_host` (`posthog-js`) to `<INGEST_URL>` (ideally a Custom Domain; see [PostHog SDKs](./sdks.md#posthog-sdks)).

- **Optional — reuse your PostHog project key (`phc_...`):** register it with `hapsu keys add <project-id> --key phc_... --name <instance>` (keys accept 8–128 chars from `A-Za-z0-9._~+/=-`). On `posthog-js`, reusing the key keeps browser localStorage intact so returning anonymous visitors keep their `distinct_id` across cutover (`posthog-react-native` storage does not depend on the key).
- **RevenueCat:** connect `hapsu webhook add revenuecat --name <instance> --project <project-id>` and disable PostHog's RevenueCat integration at the same time.
- Confirm live events arrive with `hapsu tool call list_events '{"days": 1}' --pretty`.

### Step 3: Run incremental imports during rollout

While older mobile builds still send to PostHog, re-run periodically (for example weekly, outside Sunday 18:37 UTC):

```bash
export CLOUDFLARE_API_TOKEN="<cf-token>"
hapsu import posthog --name "<instance>" --yes
```

- Hapsu recovers your saved `(PostHog host, PostHog project, Hapsu project)` profile from recent Workflow history (retained 30 days) or R2 profiles, reuses the stored `POSTHOG_API_KEY`, and imports only newly closed days past the watermark. For cron jobs or gaps over 30 days, pass `--posthog-project` and `--project` explicitly.
- If your mobile app queues events offline for more than 1 day, pass `--export-lookback-days <n>` (default `1`, up to `30`) so late-arriving events are included in PostHog's export before Hapsu filters by `created_at` UTC day.
- To replace a rotated PostHog key, run `hapsu import posthog --name <instance> --update-posthog-key`.

### Step 4: Verify, clean up secrets, and retire PostHog

Once traffic from old builds is negligible (an incremental run with 0 rows notes that traffic appears finished):

1. Wait at least **48 hours after your cutoff UTC day** so it reaches `eligible_through(now)`.
2. Run a final import:
   ```bash
   hapsu import posthog --name "<instance>" --yes --wait
   ```
3. Verify counts remotely (runs inside `hapsu-jobs`, needs no local PostHog or Basin SQL token):
   ```bash
   hapsu import posthog --name "<instance>" --verify --wait
   # Expected: Verify (posthog-hogql) [<from>..<to>]: PASS  (or "ok": true with --json)
   ```
4. Check `hapsu tool call get_status '{}' --pretty` to confirm history and live events connect cleanly.
5. Delete `POSTHOG_API_KEY` from `<instance>-jobs`, then revoke the Personal API Key in PostHog (**Settings → Personal API Keys**):
   ```bash
   hapsu import posthog --name "<instance>" --cleanup-secret
   ```

## How `--verify` works

`--verify` compares per-day, per-event-name counts in PostHog (sliced HogQL queries) against `COUNT(DISTINCT event_id)` in Hapsu via Basin SQL:

- **Pass criteria:** zero lost exported rows (`missing_in_hapsu = 0`), every difference from PostHog explained by counted discards/rejections or PostHog's own File Download Batch Export omissions (`<= 2%`), no query truncation, and no imported `event_id` stored twice on the same day.
- **PostHog export omissions (`exportOmissions`):** on windows older than ~3 days, PostHog's `file_download_batch_exports` drops mobile events delivered > 7 days offline (typically ~0.3–0.44% of events). `--verify` reports the exact share and passes when `<= 2%` and `missing_in_hapsu = 0`; larger gaps fail.
- **Surpluses (`surpluses`):** extra rows in Hapsu (for example live traffic already written to that day) are reported without failing.
- **Mismatches:** exits `1` and prints differing `(day, event_name)` rows. For `missing_in_hapsu` or `source_export_mismatch`, re-run that range with `--from` / `--to` (and a larger `--export-lookback-days` on `source_export_mismatch`), then re-run `--verify`. Pre-existing same-day duplicates stored by earlier prereleases cannot be repaired by re-running — they remain until dropped by weekly TTL.

## Known limits

- Live rehearsals loaded up to 883,945 exported events in a 5-day window (up to 6,257 persons). Batches above ~1.22 million **streamed rows** and windows with more than 6,257 persons have not been tested live (there is no enforced row-count cutoff).
- Imported rows bypass `hapsu-ingest` and Pipelines (direct ZSTD Parquet writes), so write-key quotas do not apply and no Pipelines sink bytes are billed.

<details>
<summary>Live vs imported row details (timestamps, stripped server keys, and irreducible differences)</summary>

- **Timestamps:** `received_at` uses PostHog's `created_at` when valid in `[2000, 2200)`, else `timestamp` (rows with neither valid are rejected; wall-clock `now` is never substituted). `original_at = timestamp`, `sent_at = NULL`, `occurred_at` is bounded to `[received_at - 30 days, received_at + 5 minutes]`, and `__ingest_ts = received_at`.
- **Stripped server keys:** `$ip` populates `context.ip` only on client SDK events when IP collection is on, then is dropped. PostHog server-enrichment keys (`$sent_at`, `$geoip_*` except `$geoip_disable`, `$initial_geoip_*`, `$plugins_*`, `$plugin_time_*`, `$transformations_*`, `$group_0..4`, duplicate `$os`, and server-lifted `$set`/`$set_once` keys) are removed.
- **Geo:** client SDK events fill `country_code` and `context.hapsu.geo` from `$geoip_*` fields; server SDK events stay `NULL`.
- **Three irreducible differences:**
  1. **`$autocapture` elements:** PostHog deletes `properties.$elements` on ingest; the importer ignores `elements_chain`.
  2. **Server-SDK `$ip`:** stored `$ip` on a server or unknown-`$lib` event cannot distinguish a forwarded user IP from a datacenter IP, so `context.ip` stays `NULL` even with `--collect-ip`.
  3. **`posthog-js` `$set_once.$initial_*`:** values identical to the event's own property (e.g. `$initial_current_url === $current_url`) cannot be distinguished from PostHog's server lift and are stripped.

</details>
