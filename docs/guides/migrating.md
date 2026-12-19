# Migrating to Hapsu

Hapsu includes remote historical importers for **PostHog** and **Mixpanel** (`hapsu import posthog`, `hapsu import mixpanel`). Both run inside `<instance>-jobs` on Cloudflare, normalize rows through the live adapter code, preserve original receive timestamps, follow the same SQL pruning, TTL, and GDPR rules, and write ZSTD Parquet directly to R2 — bypassing `hapsu-ingest`, Pipelines, write-key ingest caps, and Pipelines sink charges.

Choose your source:

- **[Migrating from PostHog](./migrating-from-posthog.md)** — historical events and `identity_edges` from PostHog Cloud (US/EU) or public self-hosted PostHog.
- **[Migrating from Mixpanel](./migrating-from-mixpanel.md)** — historical events, `observed` identity links, and optional user profile snapshots from Mixpanel (US, EU, or India).

Segment has no historical importer; do not replay events older than 30 days through live ingest.

## Recommended cutover sequence

Follow these four steps in order so no events are lost or double-counted:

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
> Do not initialize two SDK instances in the same app (one sending to PostHog or Mixpanel, one sending to Hapsu) during cutover.

- Each SDK instance generates its own `event_id`, so `COUNT(DISTINCT event_id)` cannot collapse them — actions, funnels, and revenue double-count.
- Mixpanel React Native live rows get deterministic `h1:` IDs while exported rows carry `$insert_id`, which also do not collapse.
- Send each app release to **one** destination: old releases to your old provider (imported with original IDs), new releases directly to Hapsu.

## Closed partitions only

Both importers accept only closed UTC days inside your retention window:

```text
today(UTC) - retention_days  <=  day(__ingest_ts)  <=  eligible_through(now)
```

- **`eligible_through(now)`** is the latest closed UTC day safe to import: `(now - 48 hours).date() - 1 day` (`today(UTC) - 3 days`).
- Days older than `today(UTC) - retention_days` (365 days default) are refused because weekly TTL would drop them; newer days are refused so imports never race live Pipelines commits.
- `--from` or `--to` outside this window exits with code `2`.

## Reruns and deduplication

- **Unchanged chunks are skipped:** `hapsu-jobs` keeps a durable R2 ledger, so re-running an unchanged window adds zero rows.
- **Changed days drop stored IDs:** re-exported days drop every row whose `event_id` the project already stores on that receive day (first copy wins).
- **Per-day scope:** deduplication checks each receive day independently. If an upstream export moves an `event_id` to another receive day, it can appear once per day (full-window `COUNT(DISTINCT event_id)` still counts it once; `--verify` checks per day and does not detect cross-day moves).
- **Pre-existing prerelease duplicates:** same-day duplicates stored by earlier prereleases are **not** removed by reruns; they continue to fail `--verify` until dropped by 365-day TTL.

## GDPR deletions during migration

> [!IMPORTANT]
> Deleting a user in Hapsu (`hapsu queue-delete-user`) does **not** delete them from PostHog or Mixpanel.

While still running incremental imports:

1. **Delete the user in PostHog or Mixpanel first** and wait for it to finish (otherwise a later import re-adds their rows).
2. Queue the deletion in Hapsu (`hapsu queue-delete-user add <user-id> --project <id> --name <instance>`; see [GDPR user deletion](./privacy-security-gdpr.md#gdpr-user-deletion-runbook)).

The shared R2 lease serializes only each batch's load with `GdprWorkflow` (export and staging can overlap), so let in-flight imports finish — or cancel them — before queuing a deletion. Ephemeral `import/staging/` files are deleted after each batch loads or rolls back.

## Monitoring, detaching, and cleanup

Import credentials come only from environment variables or hidden TTY prompts — never CLI flags, logs, Workflow params, or reports. Because saving or deleting a secret deploys a new `<instance>-jobs` version, the CLI refuses while any TTL, GDPR, or import Workflow is running (`hapsu upgrade` also refuses `jobs` during an active import).

- **Detach:** press `d` or `Ctrl+C` while watching (exits `0`); the Workflow keeps running on Cloudflare.
- **Status:** `hapsu status --name <instance>` shows active import progress or the latest watermark day, plus any stored import secret on `<instance>-jobs`.
- **Re-attach:** `hapsu import <source> --name <instance> --attach` (`Enter` refresh, `d` detach, `m` actions).
- **Cancel:** `hapsu import <source> --name <instance> --cancel` stops the Workflow, releases the lease, and cleans `import/staging/`.
- **Clean up secret:** run `hapsu import <source> --name <instance> --cleanup-secret` after final `--verify`, then revoke the credential in the vendor's dashboard.
- **Outdated `hapsu-jobs`:** run `hapsu upgrade --name <instance> --only jobs` first if your instance predates import support.
