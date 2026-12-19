# Migrating to Hapsu

Hapsu includes remote historical importers for **PostHog** and **Mixpanel** (`hapsu import posthog`, `hapsu import mixpanel`). Both run on Cloudflare inside `<instance>-jobs`, use the live normalizers, preserve receive timestamps, follow standard SQL/TTL/GDPR rules, and write ZSTD Parquet directly to R2 — bypassing `hapsu-ingest`, Pipelines, write-key ingest caps, and Pipelines sink charges.

- **[Migrating from PostHog](./migrating-from-posthog.md)** — events and `identity_edges` from PostHog Cloud (US/EU) or public self-hosted PostHog.
- **[Migrating from Mixpanel](./migrating-from-mixpanel.md)** — events, `observed` identity links, and optional user profiles from Mixpanel (US, EU, or India).

Segment has no historical importer; do not replay events older than 30 days through live ingest.

## Recommended cutover sequence

```text
1. Initial import      Run hapsu import <source> (runs remotely on Cloudflare; safe to detach)
         │
         ▼
2. Switch SDK host     Ship web, backend, and mobile updates pointing at hapsu-ingest
         │             (+ connect RevenueCat webhook if applicable)
         ▼
3. Repeat imports      Re-run hapsu import <source> --name <instance> --yes while old
         │             mobile builds still send to the old provider (watermark picks up new days;
         │             for Mixpanel events-only runs, pass --no-profiles on every rerun)
         ▼
4. Verify & clean up   Wait >= 48 h after your cutoff UTC day, run final import + --verify,
                       run --cleanup-secret, and revoke the vendor credential
```

## Why you must not dual-send

> [!WARNING]
> Do not run two SDK instances (one to PostHog/Mixpanel, one to Hapsu) in the same app during cutover.

- Each SDK generates a different `event_id`, so `COUNT(DISTINCT event_id)` cannot deduplicate them (Mixpanel RN live `h1:` IDs and exported `$insert_id`s also do not collapse).
- Send each release to **one** destination: old releases to your old provider, new releases to Hapsu.

## Closed partitions only

Both importers accept only closed UTC days inside your retention window (`--from` or `--to` outside exits `2`):

```text
today(UTC) - retention_days  <=  day(__ingest_ts)  <=  eligible_through(now)
```

- **`eligible_through(now)`:** `(now - 48 hours).date() - 1 day` (`today(UTC) - 3 days`), avoiding races with live Pipelines commits.
- Days older than `today(UTC) - retention_days` (365 days default) are refused because weekly TTL would drop them.

## Reruns and deduplication

- **Unchanged chunks are skipped:** a durable R2 ledger skips unchanged windows (zero rows added).
- **Changed days drop stored IDs:** re-exported days drop any row whose `event_id` the project already stores on that receive day (first copy wins).

<details>
<summary>Per-day deduplication scope and earlier prereleases</summary>

- **Per-day scope:** deduplication checks each receive day independently. If an upstream export moves an `event_id` to another receive day, it can appear once per day (full-window `COUNT(DISTINCT event_id)` still counts once; `--verify` checks per day and does not detect cross-day moves).
- **Pre-existing prerelease duplicates:** same-day duplicates stored by earlier prereleases are not removed by reruns; they continue to fail `--verify` until dropped by 365-day TTL.

</details>

## GDPR deletions during migration

> [!IMPORTANT]
> `hapsu queue-delete-user` does **not** delete users from PostHog or Mixpanel.

1. **Delete the user in PostHog or Mixpanel first** and wait for completion (otherwise a later import re-adds their rows).
2. Let in-flight imports finish — or `--cancel` them — before queuing deletion in Hapsu ([GDPR user deletion](./privacy-security-gdpr.md#gdpr-user-deletion-runbook)), because the shared R2 lease serializes only each batch's load with `GdprWorkflow` (export and staging can overlap).

## Monitoring, detaching, and cleanup

Import credentials come only from env vars or hidden TTY prompts — never flags, logs, params, or reports. Secret changes deploy `<instance>-jobs` and are refused while any TTL, GDPR, or import Workflow runs (`hapsu upgrade` also refuses `jobs` during an active import).

- **Detach:** press `d` or `Ctrl+C` (exits `0`); the Workflow keeps running on Cloudflare.
- **Status & re-attach:** `hapsu status --name <instance>` shows active progress or latest completed watermark, plus stored-key reminders; re-attach with `hapsu import <source> --name <instance> --attach`.
- **Cancel:** `hapsu import <source> --name <instance> --cancel` stops the Workflow, releases the lease, and cleans `import/staging/`.
- **Clean up secret:** run `hapsu import <source> --name <instance> --cleanup-secret` after final `--verify`, then revoke the vendor credential. (If your instance predates imports, run `hapsu upgrade --name <instance> --only jobs` first.)
