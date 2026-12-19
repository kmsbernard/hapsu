# Migrating from PostHog

Import historical events from PostHog Cloud (US/EU) or a publicly reachable self-hosted instance with `hapsu import posthog`. Read [Migrating to Hapsu](./migrating.md) first for cutover order, no dual-sending, the 48-hour closed-day window (`eligible_through(now)`), and GDPR ordering (delete in PostHog first).

## What is and is not migrated

| Category | Migrated? | Notes |
|---|---|---|
| Stored events | Yes | Every event in one PostHog project inside your retention window (365 days default, through `eligible_through(now)`), including historical RevenueCat events. |
| Identity links (`identity_edges`) | Yes | Built from `$identify` events with usable `$anon_distinct_id`, keeping original `received_at`. |
| Session replay (`$snapshot`) | No | Discarded and counted in the report (same as live ingest). |
| Persons, cohorts, groups, dashboards, flags, surveys | No | Stores raw events and per-event `$set` traits; `$group_0..4` server keys are stripped. |
| Live third-party webhooks (RevenueCat) | Manual cutover | Add `hapsu webhook add revenuecat` and disable PostHog's integration at cutover (importer prints the command when RevenueCat events are seen). |
| Private-network PostHog (`localhost` / RFC 1918) | No | Imports run in Cloudflare Containers and require public `https://`. |

## Credentials and permissions

| Action | Cloudflare token (`CLOUDFLARE_API_TOKEN`) | PostHog credential |
|---|---|---|
| Initial import | `Account > Workers Scripts > Edit` | `POSTHOG_API_KEY` once (`batch_export:read`, `batch_export:write`, `query:read`) |
| Incremental import, `--verify`, `--cancel`, `--cleanup-secret` | `Account > Workers Scripts > Edit` | None (reuses `POSTHOG_API_KEY` on `<instance>-jobs`) |
| `--attach`, `--dry-run` | `Account > Workers Scripts > Read` | None |

`POSTHOG_API_KEY` is injected only into the import stager (never TTL, GDPR, or PyIceberg jobs) and is never sent on cross-origin presigned download redirects.

## Step-by-step migration

### Step 1: Run the initial historical import

Run interactively with no flags (detects your account, instance, and `<instance>-ingest` privacy settings, prompts for your PostHog Personal API Key with US/EU auto-detection, confirms the plan, and streams progress):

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

- **Privacy matching:** reads `PRIVACY_COLLECT_IP`, `PRIVACY_COLLECT_USER_AGENT`, and `PRIVACY_STRIP_URL_QUERY` from `<instance>-ingest`. Non-interactive runs fail closed if unreadable or invalid. Overrides: `--collect-ip`, `--no-user-agent`, `--strip-query-string`.
- **High volume (> 5M events/week):** default is `--batch-days 5` (one 7-day export per batch). Use `--batch-days 1` or `2` and split 365-day ranges with `--from`/`--to` if needed to stay under the Workflow step cap.

### Step 2: Point your SDKs at Hapsu

Point `host` (`posthog-react-native`, Python, Node) or `api_host` (`posthog-js`) at `<INGEST_URL>` (see [PostHog SDKs](./sdks.md#posthog-sdks)).

- **Optional — reuse your PostHog project key (`phc_...`):** register it with `hapsu keys add <project-id> --key phc_... --name <instance>` (8–128 chars from `A-Za-z0-9._~+/=-`). On `posthog-js`, this keeps browser `localStorage` intact so returning anonymous visitors keep their `distinct_id` (`posthog-react-native` storage does not depend on the key).
- **RevenueCat:** connect `hapsu webhook add revenuecat --name <instance> --project <project-id>` and disable PostHog's integration at the same time.
- Verify live events with `hapsu tool call list_events '{"days": 1}' --pretty`.

### Step 3: Run incremental imports during rollout

While older mobile builds still send to PostHog, re-run periodically (outside Sunday 18:37 UTC):

```bash
export CLOUDFLARE_API_TOKEN="<cf-token>"
hapsu import posthog --name "<instance>" --yes
```

- Recovers your `(PostHog host, PostHog project, Hapsu project)` profile from 30-day Workflow history or R2 profiles, reuses stored `POSTHOG_API_KEY`, and imports newly closed days past the watermark. Pass `--posthog-project` and `--project` explicitly for cron jobs or gaps over 30 days.
- If mobile apps queue events offline > 1 day, pass `--export-lookback-days <n>` (default `1`, max `30`) so late-arriving rows are exported before filtering by `created_at` UTC day.
- Rotate a stored PostHog key with `hapsu import posthog --name "<instance>" --update-posthog-key`.

### Step 4: Verify, clean up secrets, and retire PostHog

Once old-build traffic stops (a 0-row incremental run notes traffic appears finished):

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

`--verify` compares per-day, per-event-name PostHog HogQL counts against `COUNT(DISTINCT event_id)` in Hapsu via Basin SQL:

- **Pass:** `missing_in_hapsu = 0`, every gap explained by counted discards/rejections or PostHog File Download Batch Export omissions (`<= 2%` when the window has staged distinct IDs; with none, any unexplained gap fails), no query truncation, and no imported `event_id` stored twice on the same day.
- **Export omissions (`exportOmissions`):** on windows older than ~3 days, PostHog's `file_download_batch_exports` drops mobile events delivered > 7 days offline (typically ~0.3–0.44%). Passes when `<= 2%` (with staged distinct IDs) and `missing_in_hapsu = 0`; larger gaps or gaps with zero staged distinct IDs fail.
- **Surpluses (`surpluses`):** extra Hapsu rows (e.g., live traffic on that day) are reported without failing.
- **Failure (`verify_failed`, exit `1` with `--wait`):** reports differing `(day, event_name)` rows when counts fail the pass criteria. For `missing_in_hapsu` or `source_export_mismatch`, re-run that `--from`/`--to` range (raising `--export-lookback-days` on `source_export_mismatch`) and re-verify. Pre-existing prerelease same-day duplicates cannot be fixed by reruns and clear only at weekly TTL.

## Known limits

- Live rehearsals loaded up to 883,945 exported events in a 5-day window (up to 6,257 persons); batches above ~1.22M **streamed rows** or > 6,257 persons are untested live (no enforced cutoff).
- Historical imports bypass `hapsu-ingest` and Pipelines (direct ZSTD Parquet writes), so write-key ingest caps do not apply and no Pipelines sink bytes are billed.

<details>
<summary>Live vs imported row details (timestamps, stripped server keys, and irreducible differences)</summary>

- **Timestamps:** `received_at` uses PostHog's `created_at` when valid in `[2000, 2200)`, else `timestamp` (invalid rows are rejected; wall-clock `now` is never substituted). `original_at = timestamp`, `sent_at = NULL`, `occurred_at` is bounded to `[received_at - 30 days, received_at + 5 minutes]`, and `__ingest_ts = received_at`.
- **Stripped server keys:** `$ip` populates `context.ip` only on client SDK events when IP collection is on, then is dropped. PostHog server-enrichment keys (`$sent_at`, `$geoip_*` except `$geoip_disable`, `$initial_geoip_*`, `$plugins_*`, `$plugin_time_*`, `$transformations_*`, `$group_0..4`, duplicate `$os`, and server-lifted `$set`/`$set_once` keys) are removed.
- **Geo:** client SDK events fill `country_code` and `context.hapsu.geo` from `$geoip_*`; server SDK events stay `NULL`.
- **Three irreducible differences:**
  1. **`$autocapture` elements:** PostHog drops `properties.$elements` on ingest; the importer ignores `elements_chain`.
  2. **Server-SDK `$ip`:** stored `$ip` on a server or unknown-`$lib` event cannot distinguish a forwarded user IP from a datacenter IP, so `context.ip` stays `NULL` even with `--collect-ip`.
  3. **`posthog-js` `$set_once.$initial_*`:** values equal to the event's own property (e.g. `$initial_current_url === $current_url`) cannot be distinguished from PostHog's server lift and are stripped.

</details>
