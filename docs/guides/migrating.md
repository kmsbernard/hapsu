# Migrating to Hapsu

Hapsu includes remote historical importers for **PostHog** and **Mixpanel** (`hapsu import posthog` and `hapsu import mixpanel`). Both run end-to-end inside `<instance>-jobs` on Cloudflare, normalize rows through the live adapter code, preserve original receive timestamps, and follow the same SQL pruning, TTL, and GDPR rules as live events.

Choose your source:

- **[Migrating from PostHog](./migrating-from-posthog.md)** — historical events and `identity_edges` from PostHog Cloud (US/EU) or public self-hosted PostHog.
- **[Migrating from Mixpanel](./migrating-from-mixpanel.md)** — historical events, `observed` identity links, and optional user profile snapshots from Mixpanel (US, EU, or India).

Segment has no historical importer in v0; do not replay events older than 30 days through live ingest endpoints.

## Recommended cutover sequence

Follow these four steps in order so no events are lost and no user actions are double-counted:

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

- Each SDK instance generates its own `event_id` for the same user action, so query-time deduplication (`COUNT(DISTINCT event_id)`) cannot collapse them — every action, funnel step, and revenue event is double-counted.
- On Mixpanel React Native, live rows get deterministic `h1:` IDs while exported rows carry `$insert_id`, which do not collapse either.
- Instead, send each app release to **one** destination at a time: old releases go to your old provider (imported with original IDs), and new releases go directly to Hapsu.

## Closed partitions only

Both importers accept only closed UTC days inside your retention window:

```text
today(UTC) - retention_days  <=  day(__ingest_ts)  <=  eligible_through(now)
```

- **`eligible_through(now)`** is the latest closed UTC day safe to import: `(now - 48 hours).date() - 1 day` (`today(UTC) - 3 days`).
- Days older than `today(UTC) - retention_days` (365 days by default) are refused because weekly TTL would immediately drop them.
- Days newer than `eligible_through(now)` are refused so imports never race live Pipelines commits; they wait for the next incremental run.
- `--from` or `--to` outside this window exits immediately with code `2`.

## Reruns and deduplication

- **Unchanged chunks are skipped:** `hapsu-jobs` keeps a durable R2 import ledger, so re-running an unchanged window adds zero rows.
- **Changed days drop already-stored IDs:** if a day is re-exported with late-arriving rows or repeated records, the loader drops every row whose `event_id` the project already stores on that receive day (first stored copy wins).
- **Per-day scope limit:** deduplication checks each receive day independently. If an upstream export moves the same `event_id` to a different receive day between runs, it can appear once on each day (full-window `COUNT(DISTINCT event_id)` still counts it once; `--verify` checks per day and does not catch cross-day moves).
- **Pre-existing duplicates from earlier prereleases:** same-day duplicate rows already stored by earlier prereleases (before same-day deduplication shipped) are **not** removed by reruns. They continue to fail `--verify` on those days and remain until dropped by the 365-day TTL job.

## GDPR deletions during migration

> [!IMPORTANT]
> Deleting a user in Hapsu (`hapsu queue-delete-user`) does **not** delete them from PostHog or Mixpanel.

While you are still running incremental imports:

1. **Delete the user in PostHog or Mixpanel first** and wait for that deletion to finish (otherwise a later import re-imports their rows).
2. Queue the deletion in Hapsu (`hapsu queue-delete-user add <user-id> --project <id> --name <instance>`; see [GDPR user deletion](./privacy-security-gdpr.md#gdpr-user-deletion-runbook)).

Imports share the same R2 lease as `GdprWorkflow`, so an import and a GDPR rewrite never overlap. Ephemeral staging files under `import/staging/` are deleted automatically after each batch loads or rolls back.

## Monitoring, detaching, and cleanup

All import credentials are read from environment variables or hidden TTY prompts — never passed as CLI flags or written to logs, Workflow params, or reports. Because storing or deleting a secret deploys a new `<instance>-jobs` version, the CLI refuses while any TTL, GDPR, or import Workflow is running (`hapsu upgrade` also refuses to deploy `jobs` during an active import).

- **Safe to detach:** press `d` or `Ctrl+C` while watching progress (exits `0`); Cloudflare continues running the Workflow remotely.
- **Check status:** `hapsu status --name <instance>` shows live batch progress, the latest watermark day, and whether a temporary import secret is still stored on `<instance>-jobs`.
- **Re-attach:** `hapsu import <source> --name <instance> --attach` (press `Enter` to refresh, `d` to detach, `m` for actions).
- **Cancel cleanly:** `hapsu import <source> --name <instance> --cancel` stops the Workflow, releases the lease, and cleans up `import/staging/`.
- **Remove stored secret:** run `hapsu import <source> --name <instance> --cleanup-secret` after your final `--verify`, then revoke the credential in the vendor's dashboard.
- **Outdated `hapsu-jobs`:** if your instance predates import support, run `hapsu upgrade --name <instance> --only jobs` first.
