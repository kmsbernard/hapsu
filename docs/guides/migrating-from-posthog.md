# Migrating from PostHog

Import historical events from PostHog Cloud (US/EU) or public self-hosted PostHog with `hapsu import posthog`. Read [Migrating to Hapsu](./migrating.md) first for cutover order, no dual-sending, the 48-hour closed-day rule (`eligible_through(now)`), and GDPR ordering.

## What is and is not migrated

| Category | Migrated? | Notes |
|---|---|---|
| Stored events | Yes | One PostHog project within retention (365 days default, through `eligible_through(now)`), including historical RevenueCat events. |
| Identity links (`identity_edges`) | Yes | From `$identify` events with usable `$anon_distinct_id`, keeping original `received_at`. |
| Session replay (`$snapshot`) | No | Discarded and counted in the report. |
| Persons, cohorts, groups, dashboards, flags, surveys | No | Stores raw events and `$set` traits; `$group_0..4` server keys are stripped. |
| RevenueCat webhooks | Manual | Add `hapsu webhook add revenuecat` and disable PostHog's integration at cutover. |
| Private-network PostHog (`localhost` / RFC 1918) | No | Requires public `https://` for Cloudflare Containers. |

## Credentials and permissions

| Action | Cloudflare token (`CLOUDFLARE_API_TOKEN`) | PostHog credential |
|---|---|---|
| Initial import | `Account > Workers Scripts > Edit` | `POSTHOG_API_KEY` once (`batch_export:read`, `batch_export:write`, `query:read`) |
| Incremental, `--verify`, `--cancel`, `--cleanup-secret` | `Account > Workers Scripts > Edit` | None (reuses `POSTHOG_API_KEY` on `<instance>-jobs`) |
| `--attach`, `--dry-run` | `Account > Workers Scripts > Read` | None |

`POSTHOG_API_KEY` is injected only into the import stager (never TTL, GDPR, or PyIceberg jobs) and never sent on cross-origin presigned download redirects.

## Step-by-step migration

### Step 1: Run the initial historical import

Run interactively with no flags; the wizard prompts for your PostHog Personal API Key and shows the plan before starting:

```bash
hapsu import posthog
```

<details>
<summary>Non-interactive / CI invocation</summary>

Non-interactive runs detach with exit `0` once started (add `--wait` to wait for completion):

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

- **Privacy matching:** reads `PRIVACY_*` from `<instance>-ingest` (non-interactive fails closed if unreadable/invalid). Overrides: `--collect-ip`, `--no-user-agent`, `--strip-query-string`.
- **High volume (> 5M events/week):** default is `--batch-days 5` (7-day export per batch); use `--batch-days 1` or `2` and split 365-day ranges with `--from`/`--to` if needed.

### Step 2: Point your SDKs at Hapsu

Point `host` (`posthog-react-native`, Python, Node) or `api_host` (`posthog-js`) at `<INGEST_URL>` ([PostHog SDKs](./sdks.md#posthog-sdks)).

- **Optional key reuse:** register your `phc_...` key with `hapsu keys add <project-id> --key phc_... --name <instance>` (8–128 chars `A-Za-z0-9._~+/=-`) so `posthog-js` preserves browser `localStorage` `distinct_id` across cutover.
- **RevenueCat:** add `hapsu webhook add revenuecat --name <instance> --project <project-id>` and disable PostHog's integration at the same time.
- Verify live arrival: `hapsu tool call list_events '{"days": 1}' --pretty`.

### Step 3: Run incremental imports during rollout

Re-run periodically while old mobile builds still send to PostHog (outside Sunday 18:37 UTC):

```bash
export CLOUDFLARE_API_TOKEN="<cf-token>"
hapsu import posthog --name "<instance>" --yes
```

- Reuses stored `POSTHOG_API_KEY` and your saved profile from 30-day Workflow history or R2 profiles; pass `--posthog-project` and `--project` explicitly for cron jobs or gaps > 30 days.
- Pass `--export-lookback-days <n>` (default `1`, max `30`) if mobile apps queue offline > 1 day; rotate a stored key with `--update-posthog-key`.

### Step 4: Verify, clean up secrets, and retire PostHog

Once old-build traffic stops:

1. Wait **>= 48 hours after your cutoff UTC day** so it reaches `eligible_through(now)`.
2. Run final import, verify remotely (needs no local PostHog or Basin SQL token), and check `get_status`:
   ```bash
   hapsu import posthog --name "<instance>" --yes --wait &&
   hapsu import posthog --name "<instance>" --verify --wait &&
   hapsu tool call get_status '{}' --pretty
   ```
   Confirm `Verify (posthog-hogql) [<from>..<to>]: PASS` covers your final window (`--verify` defaults to the saved watermark and can pass for an earlier window). Even with `--wait`, a timeout exits `0` with `"ok": true` and `"status": "detached"` — re-attach (`--attach`) on timeout, and in automation require `"status": "verified"` before cleanup.
3. After a `PASS` covering the final window, delete `POSTHOG_API_KEY` from `<instance>-jobs` and revoke it in PostHog (**Settings → Personal API Keys**):
   ```bash
   hapsu import posthog --name "<instance>" --cleanup-secret
   ```

## How `--verify` works

Compares per-day, per-event-name PostHog HogQL counts against `COUNT(DISTINCT event_id)` in Hapsu via Basin SQL:

- **Pass:** `missing_in_hapsu = 0`, every gap explained by counted discards/rejections or PostHog File Download Batch Export omissions (`<= 2%` when the window has staged distinct IDs; with none, any unexplained gap fails), no query truncation, and no imported `event_id` stored twice on the same day. Extra Hapsu rows (`surpluses`, e.g. live traffic) do not fail verification.
- **Failure (`verify_failed`, exit `1` with `--wait`):** prints differing `(day, event_name)` rows. For `missing_in_hapsu` or `source_export_mismatch`, re-run that `--from`/`--to` range (raising `--export-lookback-days` on `source_export_mismatch`) and re-verify.

## Known limits

Historical imports bypass `hapsu-ingest` and Pipelines (direct ZSTD Parquet writes), so write-key ingest caps and Pipelines sink billing do not apply.

<details>
<summary>Live rehearsal scale, export omissions, and live vs imported row details</summary>

- **Live rehearsal limits:** loaded up to 883,945 exported events in a 5-day window (up to 6,257 persons); batches above ~1.22M **streamed rows** or > 6,257 persons are untested live (no enforced cutoff).
- **PostHog export omissions (`exportOmissions`):** on windows older than ~3 days, PostHog's `file_download_batch_exports` drops mobile events delivered > 7 days offline (typically ~0.3–0.44%).
- **Pre-existing prerelease duplicates:** same-day duplicates stored by earlier prereleases cannot be fixed by reruns and clear only at weekly TTL.
- **Timestamps:** `received_at` uses PostHog's `created_at` when valid in `[2000, 2200)`, else `timestamp` (invalid rows are rejected; wall-clock `now` is never substituted). `original_at = timestamp`, `sent_at = NULL`, `occurred_at` is bounded to `[received_at - 30 days, received_at + 5 minutes]`, and `__ingest_ts = received_at`.
- **Stripped server keys & geo:** `$ip` populates `context.ip` only on client SDK events when IP collection is on, then is dropped. PostHog server-enrichment keys (`$sent_at`, `$geoip_*` except `$geoip_disable`, `$initial_geoip_*`, `$plugins_*`, `$plugin_time_*`, `$transformations_*`, `$group_0..4`, duplicate `$os`, server-lifted `$set`/`$set_once`) are removed. Client SDK events fill `country_code` and `context.hapsu.geo` from `$geoip_*`; server SDK events stay `NULL`.
- **Three irreducible differences:** (1) `$autocapture` elements: PostHog drops `properties.$elements` on ingest and the importer ignores `elements_chain`; (2) Server-SDK `$ip`: cannot distinguish forwarded user IP from datacenter IP, so `context.ip` stays `NULL` even with `--collect-ip`; (3) `posthog-js` `$set_once.$initial_*` equal to the event's own property is stripped as indistinguishable from server lift.

</details>
