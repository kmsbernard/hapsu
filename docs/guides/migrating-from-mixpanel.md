# Migrating from Mixpanel

> [!NOTE]
> **Verification status:** `hapsu import mixpanel` is implemented and tested offline: unit tests, contract tests, container tests, and the verification harness's offline import checks, which replay `/export` and `/engage` responses recorded live from a Mixpanel test project. The live Mixpanel measurements ran on a Mixpanel test project on 2026-12-12 (design §3.8.1), and their results are on this page; the offline import check (Check C) passes against a sanitized live recording. **Not done yet:** the live import checks on a seeded day (Check B, and Check D on a temporary instance), tracked in [#246](https://github.com/kmsbernard/hapsu/issues/246). Until they pass, the Mixpanel row rules in spec 6.9 (`6.9.mixpanel`, `6.9.mixpanel-profiles`) stay **[Proposed]**, and details on this page may still change. Some details were not measured yet, such as whether the read-only `Consumer` role can read profiles and how large a profile import can be (design §3.8.2).

If your app already sends events to Mixpanel, you can move to Hapsu without rewriting tracking calls:

1. Run `hapsu import mixpanel`. It runs end-to-end on Cloudflare, inside `hapsu-jobs`.
2. Point your Mixpanel SDK's API host at `hapsu-ingest`.
3. Run incremental imports until old app versions stop sending to Mixpanel.

Imported events go through the live Mixpanel adapter's normalization code. Their original receive times are kept in `received_at` and `__ingest_ts`, and every SQL pruning, TTL and GDPR rule applies to them unchanged. Hapsu also imports a snapshot of your user profiles by default.

Hapsu has no standalone dashboard to replace Mixpanel's reports. Your agent queries the data over MCP. In clients that support MCP Apps, it can also show [interactive charts, funnels and user timelines](../../README.md#visualizations-without-a-dashboard) right in the conversation.

**Guides (in order):** [1. Getting Started](./getting-started.md) · [2. Connecting SDKs & Webhooks](./sdks.md) · [3. Agent & Analyst SQL Guide](./sql-guide.md) · [4. Production Operations](./operations.md) · [5. Costs & Spend Bounds](./costs-and-quotas.md) · [6. Privacy, Security & GDPR](./privacy-security-gdpr.md) · [7. Migrating from PostHog](./migrating-from-posthog.md) · **8. Migrating from Mixpanel**

**On this page:** [1. What Is Migrated](#1-what-is-and-is-not-migrated) · [2. Service Account](#2-create-a-mixpanel-service-account) · [3. Region & Timezone](#3-data-residency-and-project-timezone) · [4. Cutover Sequence](#4-recommended-cutover-sequence) · [5. User Profiles](#5-user-profiles) · [6. Live vs Imported Rows](#6-how-imported-rows-compare-to-live-rows) · [7. GDPR](#7-gdpr-deletions-during-migration-delete-in-mixpanel-first) · [8. Verification & Cleanup](#8-verification-recovery--cleanup)

---

## 1. What Is and Is Not Migrated

| Category | Migrated? | Details |
|---|---|---|
| **Raw events** | **Yes** | Every event that Mixpanel's Raw Data Export returns for one project, within your Hapsu retention window (365 days by default, up to the latest closed UTC day). |
| **Device-to-user links (`identity_edges`)** | **Yes, as `observed` edges** | Mixpanel's export does not include `$identify` events. The import adds one `observed` edge, `$device:<$device_id>` → `$user_id`, for each event that carries both IDs. It keeps the earliest such edge per pair per UTC day. |
| **User profiles (`/engage`)** | **Yes, by default** | The current profile values, imported as `$identify` rows whose `traits` hold the profile properties. Skip them with `--no-profiles`. See [§5](#5-user-profiles). |
| **Profile history (`$set_once`, `$add`, `$append`), group profiles, cohorts, lookup tables** | **No** | Mixpanel's API only returns final profile values. Group profiles and cohorts are out of scope for v0. |
| **Reports, dashboards, boards, session replay** | **No** | Query `events` and `identity_edges` over MCP (`run_sql`, `metric_timeseries`, `funnel`, `get_user_timeline`, `render_chart`). |
| **Live replays through `POST /import`** | **No** | `hapsu-ingest` refuses Mixpanel `/import` requests and points to `hapsu import mixpanel`. |
| **Local files, warehouse exports, event filters** | **No** | v0 imports only through Mixpanel's API. |

---

## 2. Create a Mixpanel Service Account

The import authenticates with a Mixpanel **service account**. Legacy project-secret authentication is not supported.

1. In Mixpanel, open **Organization Settings > Service Accounts** and create a service account.
2. Give it access to the project you are importing, with the **Consumer** role (read-only). If the project uses classified data, also allow it to read classified data.
3. Find the numeric **project ID** in **Project Settings**.

Give the credential to the CLI through the environment, or paste it at the hidden TTY prompt. Never pass it as a flag:

```bash
export CLOUDFLARE_API_TOKEN=...                 # Account > Workers Scripts > Edit
export MIXPANEL_SERVICE_ACCOUNT_USERNAME=...
export MIXPANEL_SERVICE_ACCOUNT_SECRET=...

npx @hapsu/cli@next import mixpanel --name <instance> --project <hapsu-project> \
  --mixpanel-project <mixpanel-project-id> --dry-run
```

After you confirm the plan, the CLI stores the pair once, as the Worker secret `MIXPANEL_SERVICE_ACCOUNT` on `<instance>-jobs`. Later runs reuse it, so incremental imports need only `CLOUDFLARE_API_TOKEN`. To replace a rotated credential, pass `--update-mixpanel-credentials` with the new pair in the environment.

- The service account reaches only `ImportContainer`'s Node stager, and only for Mixpanel runs. It never appears in Workflow params, R2 profiles, reports or logs.
- As with PostHog, updating or deleting the secret deploys a new Worker version. The CLI therefore refuses while any TTL, GDPR or import Workflow is running.

---

## 3. Data Residency and Project Timezone

**Region.** Pass `--mixpanel-region us|eu|in` (default `us`) to match where your project's data is stored. The import talks only to that region's fixed Mixpanel hosts. There is no custom-host flag.

**Timezone.** Mixpanel projects created before 2023 may store event times in the project's timezone instead of UTC. For those projects, pass the project timezone as an IANA name:

```bash
npx @hapsu/cli@next import mixpanel --name <instance> --project <hapsu-project> \
  --mixpanel-project <id> --mixpanel-timezone America/Los_Angeles
```

The default is `UTC`. Two guards catch a wrong timezone before any rows are written:

- The credential check requests the two dates ending yesterday by the UTC calendar. It reads the entire export and samples up to 1,000 events at evenly spaced positions in the returned stream, so coverage is not even across dates: a busy date weighs more and a quiet one can be skipped. If the first export returns fewer than 1,000 event rows, the probe also reads the seven-date export and uses its sample. Each export may retry once after a transient failure, so the probe makes at most two export requests before retries and at most four HTTP requests, all counting toward the export quota. The second download can be large if earlier dates were busy. It compares event time with Mixpanel's receive time. If the median gap is more than 30 minutes, it refuses and prints the offset it saw.
  The CLI prints a progress line while it reads. Estimated (not measured): at about 1.6 million events a day the two-date request reads about 4 GB and takes about 35 seconds, up to about twice that when Mixpanel's export repeats rows ([#265](https://github.com/kmsbernard/hapsu/issues/265)). A project with fewer than 1,000 events on those dates also gets the seven-date request. That download is not always small: a weekday-only project checked on a Monday can have an empty weekend and five busy weekdays, about 8 million rows, 9.5 GB and 90 seconds before repeats, on top of the first download.
- During the run, a batch fails with `timezone_mismatch` if more than 1% of its events appear to occur more than 5 minutes after Mixpanel received them, and the error tells you to check `--mixpanel-timezone`. This guard judges only the rows the batch can keep: it counts the events its filtered export returns ([§8](#8-verification-recovery--cleanup)) that carry both an event time and a receive time, and it notices only event times ahead of the receive time, not behind it. A wrong timezone, as an offset from UTC, shifts event times by at most 14 hours, so on its own the guard is a second line of defence, not a full timezone check.
- The credential check above is what checks the timezone. It runs when the service account is in the environment (`MIXPANEL_SERVICE_ACCOUNT_USERNAME` and `MIXPANEL_SERVICE_ACCOUNT_SECRET`) or entered at the prompt, so a first import always runs it. A repeat run that uses only the stored Worker secret cannot read it back, skips the check, and says so in the plan (`Timezone: ... (not checked: ...)`). It reuses the timezone of the earlier run when the CLI finds that run's saved settings. Set the two variables to have it checked again.

Every run prints the timezone it uses and where it came from (`Mixpanel project timezone: ... (from --mixpanel-timezone | from the earlier run of this project | the default ...)`), on stderr without a terminal or with `--json`. The saved settings come from the 5 most recent Workflow runs or, with R2 credentials set, the import profile in R2, so a repeat run long after the first should pass `--mixpanel-timezone` again.

---

## 4. Recommended Cutover Sequence

Do not send to Mixpanel and Hapsu at the same time from one app (see the box below). Follow this sequence instead:

1. **Import history:** run `hapsu import mixpanel` for the instance. The first run imports every closed day in the retention window plus a profile snapshot.
2. **Switch the SDKs:** release your app and servers with the Mixpanel SDK's API host pointing at `hapsu-ingest` (see [Connecting SDKs](./sdks.md)).
3. **Repeat the import** while old app versions still send to Mixpanel. Each run continues from the saved watermark. When nothing is new, profiles are not fetched again.
4. **Pass `--to <cutover day>`** if your app started sending to Hapsu before the days you are importing. Imported profile values are ordered by `$last_seen`. A profile snapshot taken after cutover could override newer live values for users last seen before then. The CLI warns about this case when it can see older live rows (set `HAPSU_SQL_TOKEN` so it can check).
5. **Final import and verification:** when old versions stop sending, run a last import, then `--verify`, then `--cleanup-secret`.

> [!WARNING]
> **Why not send to both at once?** Two SDK instances in one app create different event IDs for the same action, so Hapsu cannot collapse them. Mixpanel's React Native SDKs send no `$insert_id`, so live rows (deterministic `h1:` IDs) and imported rows (`$insert_id`) will not collapse either. Also, if Mixpanel later merges identities, re-importing an already-loaded day can store a second copy under the new canonical `distinct_id`. Event counts stay correct, but unique-user counts for that day may not.

Days newer than the closed-partition line (`today(UTC) - 3 days`) are never imported in that run. They wait for the next one, as with [PostHog](./migrating-from-posthog.md#closed-partitions-only).

---

## 5. User Profiles

By default, each run imports a snapshot of your Mixpanel user profiles, as they stand when the import runs:

- Each profile becomes one `$identify` row. All profile properties keep their names in `traits` (`$email`, `$name`, `$created`, `$last_seen`, custom keys).
- `received_at` and `__ingest_ts` are the run's last closed day `S` at `00:00` UTC. `occurred_at` is `$last_seen`, clamped to `[S - 30 days, S]`.
- **`$last_seen` is in project time.** Mixpanel's `/engage` returns `$last_seen` and date-valued traits in your project's timezone, without an offset, even on projects created after 2023 whose events are in UTC. `--mixpanel-timezone` describes event time only (pass it for pre-2023 projects, where it also converts `$last_seen`); there is no separate profile timezone option. With the default `UTC`, a profile's `occurred_at` can therefore be off from true UTC by up to your project's UTC offset (at most ±14 hours). The raw value stays unchanged in `traits.$last_seen`.
- An unchanged profile keeps the same `event_id` across runs. A changed profile gets a new one. Importing profiles twice was measured once, with two full snapshots on the same day `S` of about 185,000 profiles on 2026-12-16 ([#244](https://github.com/kmsbernard/hapsu/issues/244)). In that full same-day rerun, about 110 profiles had changed, all ten profile chunks changed with them, and the second run appended another copy of the snapshot (185,891 physical rows; [#306](https://github.com/kmsbernard/hapsu/issues/306)). The 185,780 unchanged profiles kept their `event_id`, and the changed or new versions added 111 distinct `event_id`s. Results are right when counting by `event_id`, as the schema guide already tells agents: `list_events`, `metric_timeseries`, `funnel`, `get_user_timeline` and the `user_traits` recipe reduce by `event_id`. Plain row counts include the copies: `get_status` `approx_rows`, the type counts of `list_property_keys`, and raw SQL through `run_sql` or `render_chart` that uses `COUNT(*)`, `SUM` or joins without first reducing to one row per `event_id`. `--verify` counts `COUNT(DISTINCT event_id)`, so it does not see the copies. Compaction does not deduplicate, so the copies stay until the snapshot day expires, 365 days after `S`, when TTL drops that day's rows, originals and copies together. Other reruns can append all, some or none of the chunks: a change confined to one chunk leaves the others skippable, and default incremental runs can fetch only a subset of profiles or none.
- `$ip`, `ip`, push tokens (`$ios_devices`, `$android_devices`), and the `$user_id` and `$device_id` that Mixpanel adds to profiles on its servers are always removed.

**Profiles usually contain personal data** such as names and email addresses. Pass `--no-profiles` to leave them out. If an earlier run of the project used `--no-profiles` and this one does not, the CLI asks you to confirm.

**Incremental profile runs.** After the first snapshot, later runs fetch only profiles whose `$last_seen` is no more than 2 days older than the previous snapshot. A profile changed in Mixpanel without updating `$last_seen` (for example, by a server-side `$set`) is not picked up again. To take a full snapshot, run with `--no-watermark` or an explicit `--from`. Mixpanel evaluates this filter in project time; the 2-day (48-hour) margin covers every timezone offset (at most 14 hours) with at least 34 hours to spare. The 2026-12-12 live measurements could not yet show that `$last_seen` filtering is reliable (on the test project it returned the same empty set as a client-side count); further live checks are tracked in [#246](https://github.com/kmsbernard/hapsu/issues/246). If they show it is not, incremental runs will be changed to fetch all profiles. Today, use `--no-watermark` when you need a full snapshot.

**Reading traits.** Use the full retention window in trait queries, not just the last 30 days, so that profiles stamped at `S - 30 days` stay visible. `get_schema`'s `user_traits` recipe and the [SQL guide](./sql-guide.md#latest-user-traits-per-user) already do this.

---

## 6. How Imported Rows Compare to Live Rows

| Column | Imported event | Imported profile |
|---|---|---|
| `source_protocol` | `mixpanel` | `mixpanel` |
| `event_id` | `$insert_id`, else the live `h1:` hash | `h1:` hash of the profile and its raw `$last_seen` |
| `received_at`, `__ingest_ts` | Mixpanel's receive time when it is within 5 days of the event time, else the event time | Snapshot day `S`, `00:00` UTC |
| `traits` | `NULL` | Profile properties |
| `context.ip` | `NULL` | Not set |
| `country_code` | From Mixpanel's geo keys, client senders only | `NULL` (`$country_code` stays in `traits`) |

Keys that Mixpanel adds on its servers (`$import`, `$mp_api_endpoint`, `$mp_api_timestamp_ms`, `mp_processing_time_ms`, `mp_country_code`, `$region`, `$city`, and similar) are used and then dropped, so they never stay in `properties`.

Two more differences come from Mixpanel itself, and the import keeps what Mixpanel exports:

- **Date strings become datetimes.** A property whose value looks like a date (`"2026-12-12"`) is exported as `"2026-12-12T00:00:00"`. On profiles, `/engage` also shifts it to project time (for example `"2026-12-11T16:00:00"` on a UTC−8 project). The import does not reverse this, so such a value differs from the one Hapsu stored live.
- **`$user_id` is filled in.** Mixpanel adds `$user_id` (equal to `distinct_id`) to exported events that your app sent without one. Those imported events therefore have `user_id` set and `distinct_id_kind = user`, where the live row would be `unknown`, and an event that also carries `$device_id` adds an `observed` device-to-user edge. Spec 6.9 has the authoritative tables. They stay **[Proposed]** until the live checks in the note at the top pass.

---

## 7. GDPR Deletions During Migration: Delete in Mixpanel First

Deleting a user in Hapsu does not delete them in Mixpanel. A later import would bring their events and profile back. While you are still importing:

1. Delete the user in Mixpanel first (Mixpanel's GDPR deletion API or UI).
2. Then run `hapsu queue-delete-user` in Hapsu (see [Privacy, Security & GDPR](./privacy-security-gdpr.md)).

Imported rows match the same deletion predicate as live rows. The import never loads while a GDPR deletion batch is open.

---

## 8. Verification, Recovery & Cleanup

```bash
npx @hapsu/cli@next import mixpanel --name <instance> --verify
npx @hapsu/cli@next import mixpanel --name <instance> --cleanup-secret
```

- `--verify` needs no Mixpanel credentials and works after `--cleanup-secret`. For events, it compares the counts recorded while importing with `COUNT(DISTINCT event_id)` in Hapsu, with zero tolerance for loss. This shows that everything Mixpanel exported reached Hapsu, not that Mixpanel exported everything. For profiles, it checks that every staged profile row from day `S` is present. Extra rows are reported, not failed.
- `--attach`, `--detach`, `--cancel` and `--dry-run` work as in the [PostHog guide](./migrating-from-posthog.md#7-verification-recovery--troubleshooting).
- **Rate limits:** Mixpanel allows 60 export requests per hour. On HTTP `429`, the Workflow waits 15 minutes and retries, up to 8 times. `401`/`403` stop the run as `mixpanel_auth`. Check `--mixpanel-region`, `--mixpanel-project` and the service account's role, then re-run with `--update-mixpanel-credentials`.
- **Transient failures while fetching profiles:** a profile page that fails with a network error, `408` or `5xx` is requested again on the same session up to twice, after about 1 minute and then 2, while the step has time left for the wait and a whole request. When the step cannot retry the page, it saves the pages it already read and the next step starts at the failed page; a step that read no page fails, and the Workflow retries it. If a fetch step fails, for example because its container or host restarted, the Workflow retries that step from its first page, up to 4 times; pages from earlier fetch steps are kept. The configured waits before those retries are 2, 4, 8 and 16 minutes, but they are not guaranteed: in the 2026-12-15 measurement, each retry after an `internal workflows error` started immediately, and the waits were 0, 0, 8 min 3 s and 0 ([#299](https://github.com/kmsbernard/hapsu/issues/299)). In the worst case one fetch step can take about 3 hours before the run fails. `401`, `403` and `429` are not retried this way (see above).
- **Profile import: time, cost and limit (v0).**
  - **Limit:** up to 1,000,000 user profiles per run, the supported target. It is not a cutoff: a project with more is not refused. The largest completed snapshot so far is 185,891 profiles. The CLI warns above 100,000 profiles.
  - **Time:** about 1 h 45 min per 100,000 profiles (the fetch took 3 h 13 min and 3 h 19 min for about 185,900 in two measured runs). Above 50,000 profiles, Hapsu reads one page of 1,000 profiles every 61 seconds. That is Hapsu's own pacing, stricter than Mixpanel's limit. 1,000,000 profiles take about 17 to 18 hours.
  - **Cost:** about 0.10 USD per 100,000 profiles, so about 0.19 USD for 185,000 and about 1 USD for 1,000,000. This assumes the import container (`standard-2`, 6 GiB memory, 12 GB disk) is billed at Cloudflare's list price for the whole fetch, with no free allowance left. Most of that is memory, at about 0.054 USD an hour. The estimate comes from two complete runs measured in [#244](https://github.com/kmsbernard/hapsu/issues/244): 0.188 and 0.196 USD for 185,871 and 185,891 profiles, 3 h 16 min and 3 h 23 min.
  - **How it runs:** profiles are fetched in Workflow steps of at most 5 pages ([#299](https://github.com/kmsbernard/hapsu/issues/299)), about 5 minutes each (251 to 325 s measured for full five-page steps). The run's step estimate reserves 653 of its 6,000 steps for 1,000,000 profiles. It assumes 1,000 profiles a page and full five-page steps, and it is an estimate, not a runtime cutoff.
- **Supported volume (v0): up to 50 million events a month, about 1.6 million a day. Use `--batch-days 1` at that volume.** The default `--batch-days 5` fits up to about 620,000 events a day. Larger volumes are planned after v0. This figure is confirmed only as far as the 2026-12-15 measurement goes ([#268](https://github.com/kmsbernard/hapsu/issues/268), [rehearsal report](../evidence/mixpanel-import-rehearsal.md#filtered-stage-step-2026-12-15)): the stage steps that ran held at most 1.47 million streamed lines and 162,551 distinct events in one day, on a project that repeats rows. At 1.6 million distinct events a day with `--batch-days 1`, a stage step is estimated at 720 to 870 seconds, under the 900-second target by 3 to 20% and about half the 30-minute limit. No import with 1.6 million distinct events in one day has run. If a step still times out, the run stops and names a smaller `--batch-days` (next bullet); at `--batch-days 1` there is no smaller setting, so report it on #268.
- **Stage time limit:** each batch is downloaded and staged in one step with a 30-minute limit. A dense batch can exceed it ([#268](https://github.com/kmsbernard/hapsu/issues/268)). The run then fails at once, without retrying the step, with an error like `stage b066: [step_timeout] timed out at the 30-minute step limit, not retried. Rerun with --batch-days 2 (this run used 5).` Run the same command again with the `--batch-days` value it names, which is half the one you used, at least 1. Batches that finished before the failure keep their rows, and the rerun resumes from the last saved watermark. The watermark does not advance past leading empty days until the first batch with input rows completes, so if the run times out before then, the rerun may read those empty days again. With `--no-watermark` or an explicit `--from`, the rerun covers your range again from its start. A smaller `--batch-days` means more batches, so for a long range the run can need more than the 6,000-step cap, and it is refused before any import starts (by the CLI, or by the first Workflow step as `step_budget_exceeded`). In that case, split the range into shorter runs with `--from` and `--to`. If the run already used `--batch-days 1`, the message says a smaller setting cannot help; report it on #268.
- **Known limitation: repeated rows in the export ([#265](https://github.com/kmsbernard/hapsu/issues/265)).** Some Mixpanel projects return repeated rows. The sample rehearsal saw about five source rows per distinct event ID overall. Mixpanel still sends every copy, so download and parse time per batch are unchanged. Within each batch the importer keeps one copy of each identical normalized event row and reports the dropped copies in `repeated_rows`. Rows with the same event ID and different content are kept.
- **What each batch downloads ([#268](https://github.com/kmsbernard/hapsu/issues/268)).** A batch requests the event dates from 6 days before it to 1 day after it, because an event can reach Mixpanel up to 5 days after it happened. Mixpanel filters that request on its receive time (`$mp_api_timestamp_ms`) before sending it; the filter uses only that receive time. It sends events received from 1 day before the batch to its end, events received at least five days after the batch starts (to keep possible backfills, which Hapsu files by event time), and events whose receive time is missing or not a millisecond timestamp. The importer then picks the batch's rows exactly as before. An event whose device clock ran more than a day ahead of the time Mixpanel received it may not be imported. Measured on Cloudflare on 2026-12-15 with the filter (sample project, which repeats rows): the densest 5-day batch staged in 1,124 s instead of 1,594 s, and its busiest day alone in 235 s with `--batch-days 1`. From those rates, estimated for a project whose export does not repeat rows: a stage step fits in 900 s (half the 30-minute limit) at about 1.66 million events a day with `--batch-days 1`, about 1.17 million with `--batch-days 2`, and about 620,000 with the default `--batch-days 5`. The plan's `Batch size:` hint uses a slightly more cautious model (about 1.58 million a day at `--batch-days 1`). When the credential check's download shows more recent export rows a day than the estimate for your batch size, the plan prints a `Batch size:` warning that names a smaller `--batch-days` meeting the 900-second target, or says plainly that no smaller setting meets it. With both `--from` and `--to`, it judges the run's longest actual batch and says to split the range when that setting would exceed the 6,000-step cap. Otherwise the run's range is not known to the plan, so the advice is for a full batch, and a long range may need `--from` and `--to` to stay under the cap.
- Run `--cleanup-secret` once cutover is finished. `hapsu status` reminds you while `MIXPANEL_SERVICE_ACCOUNT` is still stored.
