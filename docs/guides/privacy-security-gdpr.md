# Privacy, Security, Retention (TTL) & GDPR Deletion

This guide covers Hapsu's default IP/geolocation behavior, PII hygiene rules, Worker isolation boundaries, 365-day automatic retention, and the GDPR user deletion runbook.

**Guides (in order):** [1. Getting Started](./getting-started.md) · [2. Connecting SDKs & Webhooks](./sdks.md) · [3. Agent & Analyst SQL Guide](./sql-guide.md) · [4. Production Operations](./operations.md) · [5. Costs & Spend Bounds](./costs-and-quotas.md) · **6. Privacy, Security & GDPR** · [7. Migrating from PostHog](./migrating-from-posthog.md) · [8. Migrating from Mixpanel](./migrating-from-mixpanel.md)

**On this page:** [1. IP & Geolocation](#1-ip-address--geolocation-policy) · [2. PII Hygiene](#2-pii--payload-hygiene-policy) · [3. Security Isolation](#3-security-architecture--isolation-boundaries) · [4. 365-Day Retention (TTL)](#4-data-retention-365-day-ttl) · [5. GDPR Deletion Runbook](#5-gdpr-user-deletion-runbook)

---

## 1. IP Address & Geolocation Policy

- **The client's IP address is not collected by default.** `hapsu-ingest` reads `CF-Connecting-IP` in memory as the transient key for `IP_RATE_LIMITER`. IP addresses are never written to `identity_edges`, the `WriteKeyQuota` Durable Object, or Workers logs, and an IP carried in a payload (Segment `context.ip`, PostHog `properties.$ip`, Mixpanel `ip`/`$ip`, RevenueCat `$ip`) is removed.
- **Three Worker variables decide what personal data `events` keeps.** Set them on `hapsu-ingest` as `"true"` or `"false"` (case and surrounding spaces are ignored); anything else, an empty value included, makes the Worker answer `503` rather than guess.

  | Variable | Default | Effect |
  |---|---|---|
  | `PRIVACY_COLLECT_IP` | `false` | When `true`, an IP address is stored in `context.ip`: the one the payload states, else, for events from a client SDK (unless Mixpanel `ip=0`), the address the request came from. A server SDK's own address is never used (it is the data center's). |
  | `PRIVACY_COLLECT_USER_AGENT` | `true` | When `false`, the browser User-Agent string and client hints are dropped (Segment `context.userAgent` / `userAgentData`, PostHog `$raw_user_agent`). Parsed values such as PostHog's `$browser` stay. Segment's web SDK reports the browser only through the User-Agent, so turning this off removes browser breakdowns for Segment web traffic. |
  | `PRIVACY_STRIP_URL_QUERY` | `false` | When `true`, query strings and fragments are removed from stored page and referrer URLs, including PostHog's session-entry and first-touch URLs. Hosts, paths, and extracted UTM values stay. It does not help when a secret is part of the path (`/reset/<token>`), and it does not touch URLs an app puts in its own event properties. |

  The settings apply to events ingested after the change; they do not rewrite stored rows. They never change an `event_id`.

- **Client-only Cloudflare geolocation (`request.cf`):** Hapsu extracts only `country` (stored in `country_code`, uppercase ISO 3166-1 alpha-2) and `region`/`city` (stored in `context.hapsu.geo.*`). Coordinates (`latitude`/`longitude`) are never read.
  - Special Cloudflare country codes `T1` (Tor) and `XX` (unknown) are normalized to `NULL`.
  - Geo enrichment is applied **only to client SDK traffic** (determined from Segment `context.library`, PostHog `$lib`, or Mixpanel `mp_lib`, unless `$geoip_disable: true` or Mixpanel `ip=0`). Python, Node, and other server SDK requests always leave `country_code` as `NULL` so server events are not misattributed to a cloud datacenter's country.

<details>
<summary>Exact SDK fields inspected (and not covered) by <code>PRIVACY_*</code></summary>

The settings target only the specific fields supported SDKs write:

- **IP:** Segment `context.ip`; PostHog `$ip` in `properties`, `$set`, `$set_once`, and `traits`; Mixpanel `ip` and `$ip`; RevenueCat `$ip`.
- **User-Agent:** Segment `context.userAgent` and `userAgentData`; PostHog `$raw_user_agent` and `$initial_raw_user_agent` in the same four places.
- **Page and referrer URLs:** `context.page`; a Segment page call's own `url`, `path`, `referrer`, and `search`; PostHog's current, session-entry, and first-touch URL and path keys in the same four places; the page URL repeated inside `$web_vitals` metrics; the page URLs that key `$$heatmap` data; Mixpanel `$current_url` and `$referrer`.

**Not covered:** URLs of things other than the page (link targets and element chains from autocapture, resource URLs in web-vitals attribution), and what an app puts in its own event properties, traits, or custom context keys. If sensitive data must not be stored, do not send it.

</details>

---

## 2. PII & Payload Hygiene Policy

Hapsu minimizes incidental PII collection and exposure across ingestion, logging, and MCP schema inspection:

| Layer | Built-in hygiene |
|---|---|
| **No raw payload storage** | There is no `raw` JSON column in `events`, preventing unparsed PII duplication and avoiding 2× Pipelines sink costs. |
| **Segment RN `context.traits` always dropped, with no setting** | Segment React Native SDKs attach cached user `traits` onto every subsequent `track`/`screen` event under `context.traits`. Hapsu always drops `context.traits`, with no setting, so profile PII (email, name, phone) is stored only on explicit `identify`/`group` calls in the `traits` column. |
| **PostHog `$snapshot` discarded** | Session replay events (`$snapshot`) are dropped immediately at ingestion and never written to R2. |
| **RevenueCat webhook hygiene** | Dashboard `TEST` events are discarded (`200`, never stored). Push-token subscriber attributes (`$apnsTokens`, `$fcmTokens`) are stripped and never stored. `$ip` is removed from `traits` and stored in `context.ip` only when `PRIVACY_COLLECT_IP=true`. Other subscriber attributes (`$email`, `$phoneNumber`, `$idfa`, custom keys) are stored in `traits` as sent by RevenueCat — if you do not want them in Hapsu, stop setting them in RevenueCat. |
| **Imported Mixpanel profiles** | `hapsu import mixpanel` imports user profiles by default. They usually hold names and email addresses, which land in `traits` on `$identify` rows. `$ip`, `ip` and push tokens (`$ios_devices`, `$android_devices`) are always removed. Pass `--no-profiles` to import events only. See [Migrating from Mixpanel — User Profiles](./migrating-from-mixpanel.md#5-user-profiles). |
| **Credential stripping** | Body `writeKey` / `api_key` / Mixpanel `token` / `$token` fields are stripped before normalization, and neither write keys nor `Authorization` webhook headers are logged. Logs record only a non-secret 32-hex SHA-256 prefix (`key_id`). |
| **Quarantine logs contain no user data** | `ingest.quarantine_sample` logs record only `(stage, stream, reason)`, schema column/issue codes, counts, `project_id`, and `key_id` — never event payloads, event names, user IDs, write keys, or IPs. |
| **MCP `list_property_keys` PII redaction** | Over-redacts sensitive key names, all `traits` strings, PII-shaped values (email, JWT, UUID, IP, 9+ digit numbers, 24+ char tokens), and URL query strings. |

<details>
<summary>Detailed <code>list_property_keys</code> redaction rules</summary>

When sampling rows to infer JSON schemas for agents, `list_property_keys` reports types, getters, and fill rates while over-redacting example values:
1. Sensitive key names (`email`, `phone`, `address`, `ip`, `password`, `token`, `id`, `user`, `device`, `name`, etc. — excluding non-personal context paths like `device.model`, `os.name`, `app.name`, `library.name`) emit no examples (`examples_redacted: "key"`).
2. All string examples in `traits` become `"<redacted:traits>"`.
3. Values matching email, JWT, UUID, IPv4/IPv6, phone/card/account numbers (9+ digits), or 24+ char opaque tokens become `"<redacted:<kind>>"`; URLs strip query strings and fragments.

</details>

> [!IMPORTANT]
> **Application responsibility:** Do not place secrets, passwords, or regulated identifiers you cannot retain into `properties`, `traits`, or `distinct_id`.

---

## 3. Security Architecture & Isolation Boundaries

Hapsu isolates its three Workers by role, hostname, and credential scope:

| Worker | Network exposure | Credentials held | Access control |
|---|---|---|---|
| `<instance>-ingest` | Public HTTPS | `INGEST_WRITE_KEYS` plain-text variable (write keys are public: they ship in apps, and anyone with Workers read access on the account can read them) + optional per-source `INGEST_WEBHOOK_<SOURCE>` secrets (**zero Cloudflare API tokens**) | Write keys and webhook tokens are strictly separated (write keys never work on `/webhooks/*`; webhook tokens are scoped to one source + optional HMAC), `WriteKeyQuota` DO spend bound, Rate Limiting (IP limit on failed webhook tokens only), streaming gzip & size caps |
| `<instance>-mcp` | Private / restricted HTTPS (separate host) | `BASIN_SQL_TOKEN` (read-only Basin SQL + Catalog), `MCP_AUTH_TOKENS` | Bearer tokens (`>= 32` chars, fail-closed) and/or Cloudflare Access (`ACCESS_AUD` via runtime `ctx.access.aud`); read-only SQL static guard + `EXPLAIN` ceiling |
| `<instance>-jobs` | **No public URL** (`workers_dev: false`, `preview_urls: false`) | `HAPSU_CATALOG_TOKEN` (R2 Admin Read & Write Secret) | Triggered only by the weekly Workflow schedule (`37 18 * * SUN`), `hapsu import posthog`, `hapsu import mixpanel`, or authenticated `npx wrangler workflows trigger` |

### Multi-project is NOT a security boundary

`project_id` separates apps (e.g. `app-prod`, `app-staging`) for querying convenience and scopes GDPR deletions, **not** for multi-tenant security isolation:

- Any client authenticated to `hapsu-mcp` can query every `project_id` stored in that instance's Iceberg tables (`DEFAULT_PROJECT_ID` only sets a default for convenience tools).
- If you require hard tenant isolation (different customers or teams that must not see each other's events), deploy **separate Hapsu instances** with separate buckets, tokens, and Workers.

---

## 4. Data Retention (365-Day TTL)

- **Retention:** **365 days** on the scheduled weekly `TtlWorkflow`, applied to both `events` and `identity_edges` based on `day(__ingest_ts)` (also reported by `get_status` and `get_schema`). The `hapsu-jobs` Worker forwards only `HAPSU_CATALOG_URI`, `HAPSU_CATALOG_WAREHOUSE`, `HAPSU_CATALOG_TOKEN`, and `HAPSU_NAMESPACE` to the container, so setting `HAPSU_TTL_RETENTION_DAYS` as a Worker variable has no effect; to run a one-off TTL drop with a different cutoff, pass `retentionDays` in a manual Workflow trigger (see [Manual Trigger (Advanced)](#manual-trigger-advanced)).
- **Schedule:** `TtlWorkflow` runs every **Sunday at 18:37 UTC** (`37 18 * * SUN`) inside a `basic` Cloudflare Container (1/4 vCPU, 1 GiB RAM).
- **Metadata-only drop:** Partitions strictly older than `as_of - 365 days` (always closed partitions) are removed via Iceberg metadata-only deletes — zero Parquet files are rewritten (`39.3 s` measured at 365-day scale prior to parallel manifest/cache optimization; `~$0` cost). The job refuses to commit if PyIceberg indicates a file rewrite would be required.
- **Chained GDPR execution:** Once `TtlWorkflow` completes, it triggers `GdprWorkflow` as its final step so TTL and GDPR never compete to commit against the same tables.

---

## 5. GDPR User Deletion Runbook

Because Iceberg tables in Lean Basin are unsorted, deleting one active user across 365 days can touch many partitions. Hapsu therefore batches GDPR deletion requests in an R2 queue and executes them **once per week** in a single copy-on-write (CoW) pass.

### Step 1: Stop Ingesting Events for the User in Your App

Hapsu's collector is stateless and maintains no per-user blocklist. **Your application must stop sending events for the deleted `user_id` before or at the same time you queue deletion.** Events sent after deletion are ingested normally. Also call your SDK's **`reset()`** on logout and account deletion so a subsequent user on the same browser or device gets a fresh anonymous ID instead of sharing the previous user's anonymous ID. If you are migrating from PostHog, also delete the user in PostHog **before** running `hapsu queue-delete-user` so a later import does not re-introduce them — see [Migrating from PostHog — GDPR Deletions](./migrating-from-posthog.md#6-gdpr-deletions-during-migration-delete-in-posthog-first). The same applies to Mixpanel: delete the user in Mixpanel first, or a later `hapsu import mixpanel` brings back their events and profile ([Migrating from Mixpanel — GDPR](./migrating-from-mixpanel.md#7-gdpr-deletions-during-migration-delete-in-mixpanel-first)).

### Step 2: Queue the Deletion Request

```bash
export CLOUDFLARE_API_TOKEN="<token-with-r2-read-write>"
# Or use R2 S3 keys directly:
# export HAPSU_R2_ACCESS_KEY_ID="..."
# export HAPSU_R2_SECRET_ACCESS_KEY="..."

export CLOUDFLARE_ACCOUNT_ID="<account-id>"
export HAPSU_INSTANCE="<instance>"   # or pass --name <instance>; --bucket / HAPSU_BUCKET still work and win over it

# Preview without writing
hapsu queue-delete-user add "user-42" --project app-prod --dry-run

# Queue interactively (asks you to re-type the user ID)
hapsu queue-delete-user add "user-42" --project app-prod

# Non-interactive (scripts / automation)
hapsu queue-delete-user add "user-42" --project app-prod --yes

# If a user ID starts with "-", put the options first and "--" right before the ID
hapsu queue-delete-user add --project app-prod --yes -- "-legacy-id-9"
```

The instance's bucket is its name, so `--name <instance>` is all the CLI needs to find the queue; `--name` together with `--bucket` is refused. `HAPSU_INSTANCE` is used only when no `--name`, `--bucket` or `HAPSU_BUCKET` is given. Before it reads or writes, `queue-delete-user` checks the bucket's `_hapsu/instance.json` marker and refuses a bucket whose marker names another instance (or is not a valid marker). A bucket with no marker, such as one you named yourself with `--bucket`, is used as given.

> [!NOTE]
> **Upgrading from 0.1.0-rc.5 or earlier:** `queue-delete-user` now takes subcommands. `hapsu queue-delete-user <user-id>` is now `add <user-id>`, and `--list`, `--cancel <id>` and `--history` are now `list`, `cancel <id>` and `history`. The old forms exit 2 with the new form in the message; update scripts that call them.

> [!IMPORTANT]
> **Exact ID matching:** Pass `<user-id>` **exactly** as stored in `events.user_id` / `distinct_id` and `identity_edges.to_id` (case, leading zeros, and punctuation matter; max 200 chars, no surrounding whitespace).

### Inspecting and Cancelling Queued Requests

```bash
# List pending requests and any currently running batch
hapsu queue-delete-user list
hapsu queue-delete-user list --project app-prod --json

# Cancel a pending request (only possible before the weekly job claims it)
hapsu queue-delete-user cancel req_01J...
```

### Viewing Past Deletion Batches

```bash
# The latest 20 batches, newest first
hapsu queue-delete-user history

# Each batch's request IDs and its full identifier-free report
hapsu queue-delete-user history --json
```

```text
BATCH_ID   FINISHED_AT           REQUESTS  EVENTS_DELETED  EDGES_DELETED  CARRY_OVER
b_…        2026-12-13T18:52:10Z  2         1,204           6              no
Requests of a batch: hapsu queue-delete-user history --json (request_ids per batch).
```

`history` reads `hapsu-jobs/gdpr/index.json` and each batch's `batches/<batch_id>/report.json`, which the weekly job already writes; nothing new is stored. `EVENTS_DELETED` and `EDGES_DELETED` are `rows_deleted` of `events` and `identity_edges` in the report (tombstones and per-partition counts are in `--json`). `REQUESTS` counts the requests the batch newly claimed from the queue; requests carried over from an earlier batch are listed in the report's `requests` (`carried_from`), so a carry-only run can show `0` requests next to deleted rows. A batch the job is still claiming or running shows `(running)`, and a batch without a report shows `(no report)` (`"report": null` in JSON). `CARRY_OVER: yes` means matching rows in partitions that were still open are deleted by a following weekly run. A `report.json` that is not JSON fails the command by design, naming the object, so a damaged report is never mistaken for a missing one. The CLI prints a report as stored; reports the job writes carry no user IDs, so that output is safe to keep.

Requests are stored in `r2://<bucket>/hapsu-jobs/gdpr/queue.json` using strongly consistent R2 conditional PUTs (`If-None-Match: *` / strong `If-Match` ETag) so concurrent CLI invocations and the cleanup job never overwrite each other.

<details>
<summary>Step 3 internals: 5-stage GDPR batch workflow, row-matching predicate &amp; shared-device tombstones</summary>

### Step 3: How the Weekly GDPR Batch Runs

`GdprWorkflow` runs inside a `standard-1` Cloudflare Container (1/2 vCPU, 4 GiB RAM) with `concurrency: { limit: 1 }` and an R2 compare-and-swap lease (`hapsu-jobs/gdpr/lease.json`, 900 s TTL, renewed every 300 s) so no two runs can overlap:

1. **`plan`:** Claims pending requests from `queue.json` into `index.json` and `batches/<batch_id>/state.json`, resolving all linked anonymous IDs from every partition of `identity_edges`.
2. **`pause`:** Saves each table's current compaction config, temporarily disables Basin Catalog auto-compaction on `events` and `identity_edges`, and waits for any in-flight compaction to finish (prevents compaction races or row resurrection).
3. **`rewrite` (durable step per closed partition):** Reads each closed partition and writes filtered replacement Parquet files under `<table location>/data/hapsu-gdpr-<batch>/<day>/g<gen>-NNNNN.parquet`. If a container is evicted mid-run, Workflows resumes from the unfinished partition step.
4. **`commit` (two-phase atomic overwrite):** Refreshes the table snapshot, verifies every rewritten partition still holds the exact files that were read, and commits one atomic Iceberg `overwrite` snapshot — **`events` first, then `identity_edges`** (so identity links justifying deletion outlive the `events` rewrite). Because concurrency checks are scoped to closed partitions, ongoing Basin Pipelines appends to today's partition do not conflict. On failure, unreferenced replacement files are deleted immediately.
5. **`finalize`:** Removes claimed requests from `queue.json`, scrubs user and anonymous IDs from `state.json`, restores each table's saved compaction setting (also self-healed on the next `plan` if a run crashed), and writes an identifier-free `batches/<batch_id>/report.json`.

### Which Rows Are Deleted (and Shared-Device Protection)

For each queued `(project_id = P, user_id = U)`:

- **`events`:** Deletes rows where:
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
  For validated rows the kind lines keep the person kinds (`user`, `anonymous`, `unknown`). They are written as an exclusion on purpose: a matching row with a NULL or unexpected kind is erased, because for erasure under-deletion is the worse error. (Counting tools keep the person kinds only.)
  Including `user_id IS NULL` for solely owned anonymous IDs ensures PostHog events captured after identification (which frequently omit `user_id`) are completely removed.
- **IDs shared by many visitors (`distinct_id_kind = 'shared'`):** PostHog `cookieless_mode` sends every visitor as `$posthog_cookieless`, and Hapsu stores Mixpanel exempt events that arrive without an ID as `$mp_exempt`. These rows belong to no one, so a user's erasure never deletes them, also when they were stored before the `shared` kind existed (0.1.0-rc.2 and earlier kept `$posthog_cookieless` under `anonymous`).
  - A shared ID links no one: `identity_edges` rows with a shared ID on either side are never used to find a user's sole anonymous IDs or conflicts. An erased user's own such edge (for example `$posthog_cookieless → U` from an identify in cookieless mode) is deleted with the user's other edges, not tombstoned.
  - `hapsu queue-delete-user` refuses a shared ID as the target, and the job refuses a queue entry that names one, so the batch fails closed instead of deleting every visitor's rows.
  - An identified user's own rows (`distinct_id = U` or `user_id = U`) are erased as usual, except a row whose `distinct_id` is itself a shared ID: it stays even when its `user_id` is U. No adapter stores such a row; only rows written by Hapsu `0.1.0-rc.3` or earlier through the RevenueCat webhook can have one. Events sent before identification under the shared ID cannot be told apart from other visitors' and stay; they carry no ID that names the user.
  - **Upgrading from 0.1.0-rc.2 or earlier:** first make sure no erase request is in progress. `npx wrangler workflows instances list <instance>-jobs-gdpr` must show no running instance. Then run the job's `status` action with `npx wrangler workflows trigger <instance>-jobs-gdpr '{"action":"status"}'`, which prints only the new instance ID. When that instance has completed, inspect it with `npx wrangler workflows instances describe <instance>-jobs-gdpr <id> --json` and check that `open_batch` in its output is `null`. A batch the older job planned is not migrated to these rules; its commit refuses only if one of its targets or sole anonymous IDs is a shared ID. If the guard refuses an old batch, stop retries and seek manual recovery or start a fresh prerelease instance. Downgrading is not supported before 1.0.
- **Group actors (`distinct_id_kind = 'group'`):**
  - **Synthetic group actors are excluded from individual user erasure:** Mixpanel `/groups` rows (synthetic `$group:["<$group_key>","<$group_id>"]` actor) and PostHog `$groupidentify` rows whose `distinct_id` is `$<group_type>_<group_key>` (such as PostHog server SDK `group_identify` calls) are marked `distinct_id_kind = 'group'` at write time. Excluding `distinct_id_kind = 'group'` ensures that erasing a user account whose `distinct_id` happens to match a synthetic group actor never deletes the group's row.
  - **Real-person group calls ARE erased:** Segment `group` rows and PostHog JS/RN `$groupidentify` rows carry a real person's `distinct_id`, keep a person `distinct_id_kind` (`user`, `anonymous`, or `unknown`), and are deleted alongside the user's other events.
  - **Single-person company / group profile traits:** Because synthetic group actors (`distinct_id_kind = 'group'`) represent organizations or workspaces rather than individuals, group profile traits stored on synthetic group rows are **outside individual user erasure** — including for single-person companies or solo workspaces. Do not store regulated personal data in synthetic group profile traits if it must be removed by per-user GDPR deletion.
- **Shared devices (order-independent conflict tombstones):** If an anonymous ID is linked to multiple accounts (e.g. two people shared a device without calling SDK `reset()` on logout) or already has a tombstone, its `user_id IS NULL` events are **preserved** while each erased user's own `user_id = U` / `distinct_id = U` rows are deleted.
  - When erasing **any** owner of a shared anonymous ID (whether the first owner, a later owner, or multiple owners in the same batch), Hapsu rewrites that owner's `identity_edges` row to a random tombstone `hapsu:erased:<16 hex>` instead of deleting it (`to_id` and `event_id` on `anon → user` rows; `from_id` and `event_id` on reverse `user → anon` `alias` rows).
  - Because every erased owner leaves a tombstone, erasure is **order-independent**: erasing A then B, erasing B then A, and erasing A and B together produce the same deterministic outcome — shared `user_id IS NULL` rows remain protected and removing one owner never reinterprets another as the sole owner.
  - Standard MCP queries (`first_edge` CTE) order by `(received_at, tombstone-first, to_id)` and filter tombstones out only **after** `rn = 1`: erasing an earlier owner leaves the shared anonymous ID unattributed rather than transferring it to a later user, while erasing a strictly later owner keeps the earlier surviving owner's attribution intact.
  - **Carried sole anonymous IDs:** Once an earlier batch resolves an anonymous ID as solely owned by `U`, that ID stays sticky across carry-over while open partitions close — even if another account links or targets the same anonymous ID in the meantime — so deferred `user_id IS NULL` rows of `U` are still deleted and never pass to the new account.
  - **Explicit erasure of shared-device anonymous rows:** Because shared `user_id IS NULL` rows are preserved by default, if you explicitly need to erase them (and clear the shared ID's tombstones), submit the anonymous ID itself as a deletion target:
    ```bash
    hapsu queue-delete-user add "<anonymous-id>" --project app-prod --yes
    ```
    Targeting the anonymous ID deletes every `events` row where `distinct_id = <anonymous-id>` (or `user_id = <anonymous-id>`) and every `identity_edges` row where `from_id = <anonymous-id>` or `to_id = <anonymous-id>` (including forward and reverse-alias tombstones), without touching other users' rows whose `distinct_id` is their account ID. To avoid shared anonymous IDs in the first place, always call your analytics SDK's `reset()` on logout and account deletion.

</details>

### Physical Erasure Timeline & Carry-Over

| Stage | Timing | Details |
|---|---|---|
| **Closed-partition cutoff** | Partitions ended `>= 48 hours` before `plan` | Only closed partitions are rewritten to avoid racing live Pipelines writes. |
| **Physical R2 file removal** | **~1 day** after commit (~3 days from cutoff) | Basin Catalog snapshot expiration is configured to **`1d`** (platform minimum), which expires old snapshots and removes unreferenced Parquet files from R2. |
| **Recent (< 48 h) rows (`carry_over`)** | Next weekly run (~7 days later) | Matching rows in open partitions are automatically recorded as `deferred` / `carry_over` and rewritten once those partitions close, well inside the 30-day GDPR window. A user is carried over at most once; rows arriving later are logged as `reingested_after_deletion`. |
| **Queue / state identifier scrubbing** | At `finalize` (`<= 2` weekly runs if carried over) | `state.json` is overwritten to scrub user and anonymous IDs while retaining `request_id`, counts, and tombstones. `index.json` and `report.json` never store user IDs. |

<details>
<summary>Observed 365-day scale &amp; erasure verification benchmarks</summary>

### Observed 365-Day Scale & Erasure Verification

- **365-day GDPR rewrite (`standard-1`, 4 GiB container):** Deleting 1 user active across 363 closed partitions (`1,443` `events` files + `3` `identity_edges` files, including `1,745` PostHog `user_id IS NULL` rows) rewrote **`14.50 GB`** in **`7,809.8 s`** (~2.17 h) of active unit execution (`13,403.8 s` total Workflow elapsed including a `2,464.8 s` manual pause). The `events` atomic overwrite committed in **`516.7 s`** (`526.0 s` step wall) across `151` concurrent live Pipelines commits with `0` orphans and `0` lost kept rows. Linear extrapolation to worst-case full 100M events/month density across all 365 days is **`~187.9 GB` rewritten** and **`~6.96 h` total**.
- **Memory profile:** Dense-day rewrites peaked at **`4,083.9 / 4,096 MiB` (`99.7%`)** during the initial scaled benchmark. A subsequent streaming Parquet rewrite reduced peak RSS `4.9×` in a local 800K-row benchmark (`1,867.6 → 381.1 MiB`, `9.3%` of `standard-1`) and passed end-to-end on a live sparse 75-day rehearsal (`199.1 MiB` peak RSS, `0` target rows, exact kept rows), though dense 365-day scale has not yet been re-measured live.
- **Physical erasure & Pipelines-origin verification:** Post-expiration checks confirmed all **`1,601` removed files disappeared from R2** after `1d` snapshot expiration (`38.4 h` post-commit) with `0` target rows remaining and `0` row-count drift across `360` verified days, and confirmed rewriting a Pipelines-origin compacted partition (`2,230 → 2,210` rows exact). *(Both checks ran prior to the streaming Parquet rewrite.)*

</details>

### Manual Trigger (Advanced)

Operators can run TTL or GDPR outside the Sunday 18:37 UTC schedule via Wrangler (authenticated with your Cloudflare login):

```bash
# Preview TTL drops (or override retentionDays / asOf / tables for a one-off run)
npx wrangler workflows trigger <instance>-jobs-ttl '{"dryRun":true}'
npx wrangler workflows trigger <instance>-jobs-ttl '{"dryRun":true,"retentionDays":90}'

# Execute TTL or GDPR immediately
npx wrangler workflows trigger <instance>-jobs-ttl '{}'
npx wrangler workflows trigger <instance>-jobs-gdpr '{}'
```

> [!NOTE]
> A manually triggered `TtlWorkflow` does **not** chain into `GdprWorkflow` (only the weekly scheduled run chains TTL → GDPR). Trigger `<instance>-jobs-gdpr` separately when running GDPR ad hoc.

---

**Related guides:** [Getting Started](./getting-started.md) · [Connecting SDKs & Webhooks](./sdks.md) · [Agent & Analyst SQL Guide](./sql-guide.md) · [Production Operations](./operations.md) · [Costs & Spend Bounds](./costs-and-quotas.md)
