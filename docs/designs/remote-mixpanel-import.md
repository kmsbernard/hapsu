# Design: Remote Mixpanel History Import (`hapsu import mixpanel`)

> **Architecture design record (v0 approved, implementation in progress):** Approved via Brief Amendment 17 ([project brief](../hapsu-project-brief.md)) and tracked in `#229`–`#233`. Normative `[Proposed]` row contracts live in [spec §6.9](../spec/6.9-posthog-import.md) (`6.9.mixpanel` and `6.9.mixpanel-profiles`) and freeze to `[Confirmed]` after live Check D on a seeded day passes, tracked in `#246`; the §3.8 live scratch measurements ran on 2026-12-12 (§3.8.1) in PR 5 (`#233`). Related design: [remote-posthog-import.md](./remote-posthog-import.md).

Read-only discovery originally conducted on `origin/main` `222233f`, 2026-12-12. Revision 2 added `/engage` user profiles and the owner's three answers (§6); PR 1 (`#229`, based on `888114f` after `#227` and `#228`) locks in the PM decisions in §6 and records the 5-PR issue map (`#229`–`#233`).

**Evidence labels**
- **[code]** read in the repo
- **[measured]** recorded by this project's harness (H0, H5, I14, sample inventory)
- **[run]** checked during discovery by running the live normalizer on synthetic export-shaped records, outside the repo
- **[docs]** Mixpanel's public docs, read 2026-12-12
- **[3rd-party]** Airbyte's Mixpanel connector source, read 2026-12-12
- **[unverified]** must be measured before the rule is frozen (§3.8)

## 0. Summary

The PostHog pipeline can carry Mixpanel with no change to Python, the Iceberg schema, lease handling or `packages/core`. The new code is a source descriptor, a small export client and a stored-event normalizer.

Six facts make this more than "swap the HTTP client":

1. **The export does not contain `$identify`** (0 rows stored, H5 [measured]). The live edge rules therefore give **zero** edges for imported web and mobile events [run]. The import needs its own edge rule (§3.4).
2. **For projects created before 2023, `time` is project-local wall-clock time, not UTC** [docs]. Uncorrected Seoul history silently lands as `reset_future` [run]. We need a timezone input and a guard (§3.3).
3. **The export is windowed by event time, but Hapsu partitions by receive time.** Late mobile events and `/import` backfills are lost or clamped unless `received_at` and the lookback are designed together (§3.2).
4. **The export is one synchronous stream.** There is no job to start or poll, so the event path has fewer steps than PostHog's.
5. **Profiles are a snapshot, not history.** If every profile were stamped with the import time, old Mixpanel values would override newer values Hapsu has already received live. §3.9 orders them by `$last_seen` instead.
6. **Profiles are slow to export.** At 1,000 per page and 60 requests per hour, 1 million profiles take about 17 hours.

Recommendation: **5 PRs** (§5, `#229`–`#233`). Profiles get their own PR. Both the owner decisions (Item 67) and the three PM decisions are locked in (§6).

## 1. Architecture and reuse

```text
hapsu import mixpanel ──(params: no secrets)──► ImportWorkflow (same class, name, lock)
   prepare-run ─► per batch: [posthog only: export-start ─► export-status …]
                             stage ─► plan ─► load <day>… ─► finalize ─► watermark
               ─► profiles (mixpanel): fetch… ─► stage ─► plan ─► load <S> ─► finalize ─► marker
               ─► cleanup-run
                               │
                ImportContainer, node stage.mjs (same image, standard-2)
                GET  data[-eu|-in].mixpanel.com/api/2.0/export ─► normalizeStoredMixpanelEvent   ─► ImportStager
                POST [eu.|in.]mixpanel.com/api/query/engage    ─► normalizeStoredMixpanelProfile ─► ImportStager
```

| Component | Verdict | Change |
|---|---|---|
| `hapsu_jobs/import_load.py` | **As is** | Manifest `source` is already free-form and scopes chunk IDs (`<source>:<project>:<chunk>`). Add one test with `source: "mixpanel"` |
| GDPR lease, TTL, compaction, commit ledger, rollback | **As is** | None |
| `container.ts` lifecycle, `run-job.ts`, `jobs.ts` `classify()` | **As is** | Only env injection and redaction gain a secret |
| `window.ts` (closed days, batching, step budget) | **As is** | Run ID prefix `posthog-` becomes `<source>-` |
| Run lock, staging sweep, R2 store, `net.ts` retry | **As is** | One lock for both sources, so two imports never overlap |
| `scope.ts`, `watermark.ts` | Generalize | `ImportScope` gains `source`. **PostHog hashes, keys and JSON stay byte-identical**, so existing watermarks and profiles survive. Mixpanel uses its own key prefix and `mixpanel_*` fields. Profile lookup must filter by `source` |
| `stage.ts` `ImportStager` | Generalize | Inject `{source, normalize, lossKey}` in place of the hard-coded PostHog calls. Split `addStream()` out of `addFile()`. Keep one `observed` edge per (from, to) per day (§3.4) |
| `stage/cli.ts` | Generalize | `--source`, `--source-host`, `--source-project`. `stage` and `verify` branch on source; the other subcommands only pass the scope through |
| `import-commands.ts`, `import-workflow.ts` | Generalize | Optional `source` param (absent = `posthog`). Mixpanel skips export-start/status and adds a bounded rate-limit wait |
| `commands/import.ts` (2,723 lines, 230 lines naming PostHog) | Generalize | Turn `runImportPostHog` into `runImport(source)` driven by a descriptor (labels, flags, secret name, prompts, probe, next steps). **Do not copy the file** |
| `adapters/mixpanel/stored.ts`, `stored-profile.ts` | **New** | Event → live `normalizeMixpanelTrackRecord`; profile → live `normalizeMixpanelEngageRecord`; then `checkRow` and `__ingest_ts` |
| `import/mixpanel-client.ts` | **New** | Region hosts, Basic auth, streaming GET, `/engage` paging, idle timeout, error classes |
| `import/mixpanel-probe.ts` | **New** | Credential, region and timezone check |

No new Worker, container, Workflow, table, column or package.

## 2. CLI and security contract

### 2.1 Flags

```text
hapsu import mixpanel [options]
      --mixpanel-project <id>          Numeric project ID (optional once a profile exists)
      --mixpanel-region <us|eu|in>     Data residency (default us)
      --mixpanel-timezone <IANA>       Project timezone for projects created before 2023 (default UTC)
      --no-profiles                    Skip user profiles (imported by default)
      --update-mixpanel-credentials    Replace the stored service account
```

Unchanged from PostHog: `--name`, `--account-id`, `--project`, `--from`, `--to`, `--batch-days`, `--retention-days`, `--no-watermark`, `--run-id`, `--now`, `--wait`, `--detach`, `--attach [id]`, `--verify`, `--cancel [id]`, `--dry-run`, `--cleanup-secret`, the privacy overrides, `--yes`, `--json`.

- **No `--mixpanel-host`.** Three fixed hosts remove the private-host checks PostHog needs.
- **No `--export-lookback-days`.** The value is tied to the `received_at` rule (§3.2); changing one without the other loses events.

| Mode | Behavior |
|---|---|
| `--dry-run` | Prints the plan, including the profile count and estimated time when credentials are supplied (1 request to each API). Writes no secret, starts no Workflow |
| `--detach` / `--attach` | Same as PostHog. Attach text must come from the run's own `source`, because both sources share one Workflow |
| Resume | Re-running continues from the watermark; loaded chunks are skipped by the ledger. If only profiles failed, only profiles run |
| `--cancel` | Same rollback: releases the lease and lock, sweeps staging |
| `--verify` | Needs no Mixpanel credential (§2.4) |
| `--cleanup-secret` | Deletes only the Mixpanel secret and reminds the operator to delete the service account in Mixpanel |

### 2.2 Authentication

- **Service account only**: HTTP Basic plus `project_id`, which the docs require for service accounts. The legacy project secret is not supported, so there is one credential path.
- Operator input: `MIXPANEL_SERVICE_ACCOUNT_USERNAME` and `MIXPANEL_SERVICE_ACCOUNT_SECRET`, or a hidden prompt.
- Recommend the read-only `Consumer` role. The harness sample project exports with it [measured]; the docs do not state a minimum role. If the project has classified data, the account also needs permission to read it [docs], so the guide must say so.

### 2.3 Secret guarantees

1. **One** Worker secret, `MIXPANEL_SERVICE_ACCOUNT` = `username:secret`. Each secret write deploys a new Worker version, so two secrets would mean two deploys and a half-updated state.
2. Never in Workflow params, step names, args, R2 profiles, reports or logs. Params carry only source, region, project ID, timezone and the existing fields.
3. Injected only into `node-stage` processes on `ImportContainer`, and **only the selected source's secret**. Today's code injects `POSTHOG_API_KEY` for every `node-stage` call, so this also tightens PostHog.
4. Redaction covers the pair, the secret alone **and the Base64 form**, in `jobs.ts`, `stage/cli.ts`, `commands/import.ts` and `main.ts`.
5. Secret writes keep the existing guard: refused while any TTL, GDPR or import Workflow is running.
6. Requests use `redirect: "error"` so the header cannot follow a redirect. Error bodies are truncated and redacted.

**Version skew.** An older `hapsu-jobs` rejects the unknown `source` param, but only *after* the CLI has stored the secret. Add a plain var `HAPSU_IMPORT_SOURCES="posthog,mixpanel,mixpanel-profiles"` (`mixpanel-profiles` signals profile import support) to both environments in `apps/jobs/wrangler.jsonc`. The CLI checks it before asking for credentials and reuses the `jobs_worker_outdated` blocker.

### 2.4 What `--verify` proves

PostHog's check asks a second API (HogQL). Mixpanel has no equivalent we have tested, and re-exporting spends the hourly quota. So v0 compares the **per-day baselines written while staging** with `COUNT(DISTINCT event_id)` in Hapsu, using the existing `reconcileCounts` with zero tolerance for loss.

- It proves that every distinct event the export delivered, minus counted rejects, is in Hapsu.
- It does **not** prove that Mixpanel exported everything. The output and guide must say so.
- Profiles are checked separately (§3.9.6).
- The Workflow's secret preflight must not apply to a Mixpanel `verify`. That also lets it run after `--cleanup-secret`.

## 3. Wire format, mapping and edge cases

### 3.1 Request

`GET https://{data|data-eu|data-in}.mixpanel.com/api/2.0/export?project_id=…&from_date=…&to_date=…&time_in_ms=true`, with `Accept-Encoding: gzip`.

- `time_in_ms=true` returns millisecond times [docs]. H5's whole-second times came from the default, so spec 6.3:141 ("a `time` cut to whole seconds") needs a note.
- Never send `limit` (maximum 100,000 [docs]); it would truncate silently.
- Stream straight into the stager's compressed spool; no raw file touches disk. Drop rows outside the batch before full normalization.
- **Nothing uploads until the stream ends cleanly.** A gzip error, dropped connection, idle timeout or non-JSON line fails the attempt as `transient`. The docs say nothing about how a broken export looks, so treat anything odd as incomplete.

### 3.2 Receive time, windowing and completeness

`t` = event time in UTC (after §3.3). `s` = `$mp_api_timestamp_ms`, else `mp_processing_time_ms`.

| Case | `received_at` = `__ingest_ts` |
|---|---|
| `-5 min <= s - t <= 5 days` | `s` |
| Otherwise (historical `/import` backfill, odd clock, no `s`) | `t` |
| No usable `t` | `s`; if neither is usable, reject and count |

Why 5 days: Mixpanel's `/track` rejects events older than that [measured], so a larger gap means the event was backfilled. Using `s` there would clamp a 90-day-old event to its import date; using `t` keeps it as `client` time [run].

Each batch `[F, T]` therefore requests `[F - 6, T + 1]`: 5 days of lateness, plus 1 day each side for project-timezone day boundaries. Every event has one receive day, so adjacent batches never both stage it.

- **Cost:** a 5-day batch downloads 12 days (2.4x). Keep 5 as the default until throughput is measured. Ten-day batches cut this to 1.7x.
- **Not covered:** someone calling Mixpanel `/import` with events more than 5 days old for days already imported. Re-run with `--from`/`--to`.
- **Re-import caveat:** the export gives the *canonical* `distinct_id` [docs], which can change after a later merge. Re-importing a loaded day can then add a second copy with the same `event_id` but another `distinct_id`. Event counts stay right; unique-user counts for those days may not. Normal watermark runs do not reload days.

### 3.3 Project timezone

Projects created before 2023 store and export `time` in local time; newer ones use UTC [docs]. (Mixpanel's pages disagree on the cutoff, 1 or 11 January 2023.)

- `--mixpanel-timezone` converts wall-clock time to UTC. In the repeated DST hour, take the earlier instant.
- **Probe guard:** the credential probe requests the two dates ending yesterday by the UTC calendar. It reads the entire export and samples up to 1,000 events at evenly spaced positions in the returned stream, so coverage is not even across dates: a busy date weighs more and a quiet one can be skipped. If the first export returns fewer than 1,000 event rows, the probe also reads the seven-date export and uses its sample. Each export may retry once after a transient failure, so the probe makes at most two export requests before retries and at most four HTTP requests, all counting toward the export quota. The second download can be large if earlier dates were busy. Sampling the whole stream, not its first lines, matters because those can all be late arrivals (#269). Take the median of `s - t`. If it is more than 30 minutes from zero, refuse and print the observed offset. With no recent events, say the timezone was not checked.
- **Run guard:** if more than 1% of rows with both stamps have `t` over 5 minutes ahead of `s`, fail the batch with `timezone_mismatch` before upload. This catches zones east of UTC only; western zones look like late delivery, so the probe is their only guard.

### 3.4 Identity

| Mixpanel concept | In the export? | v0 behavior |
|---|---|---|
| Merged `distinct_id` (Simplified or Original) | Yes, canonical ID [docs] | Stored as exported. Most past stitching is already applied |
| `$device_id` + `$user_id` on an event | Yes; 100% of sampled React Native rows [measured] | **New rule:** one `observed` edge `$device:<$device_id>` → `$user_id` |
| `$identify` | **No** [measured] | Nothing to import |
| `$create_alias`, `$merge` | [unverified] | If present, live mapping applies. `$merge` stays a plain event; user-to-user merging is a non-goal |
| User profiles | **No**; separate `/engage` API | Imported as a snapshot (§3.9). `traits` stays NULL on imported event rows |
| `/groups` profiles, cohorts, lookup tables | **No** | Not imported |

**Why the new edge rule matters.** After cutover, an SDK that keeps its device ID sends logged-out events as `$device:D`. Without an imported edge, those events do not join the user's history until the next live `$identify`.

It needs **no `packages/core` change**: the importer calls `deriveIdentityEdge(row, { isServerSdk: true })` for non-`$identify` rows [run]. `resolve_identity` and the standard query already merge `observed` edges. Without deduplication this would write one edge per event, so the stager keeps the earliest per (from, to) per day; rows are already sorted that way, so it costs no memory.

### 3.5 Columns

Anything not listed follows the live `/track` mapping (spec 6.3) through the same function.

| Column | Rule for an imported row |
|---|---|
| `event_id` | `$insert_id` as exported; it matched the sent value in I14 [measured]. If missing, the live `h1:` hash, counted as `insert_id_missing` |
| `original_at`, `occurred_at`, `time_basis` | `t`, through the live time table against §3.2's `received_at` |
| `sent_at` | NULL |
| `distinct_id_kind` | Live rule. Pre-login events rewritten to a user's canonical ID are `unknown`, not `user` [run] |
| `country_code`, `context.hapsu.geo` | `mp_country_code`, `$region`, `$city`; client senders only |
| `context.ip` | NULL; no sampled or probed row carried an IP |
| `source_protocol` | `mixpanel` |

**Strip after use** (otherwise they stay in `properties` [run]): `$import` (on `/import` rows, measured §3.8.1), `$mp_api_endpoint`, `$mp_api_timestamp_ms`, `$mp_event_size`, `$mp_raw_user_agent`, `mp_processing_time_ms`, `mp_country_code`, `$region`, `$city`. The ID merge keys `$distinct_id_before_identity`, `$is_reshuffled` and `$preshuffle_distinct_id` are stripped as well (confirmed server-added 2026-12-15, #284).

**Deduplication limits**
- React Native SDKs send no `$insert_id`, so live rows get `h1:` IDs while exported rows carry Mixpanel's ID. An event sent to **both** systems does not collapse. As with PostHog, the guide must say: no dual sending.
- Mixpanel deduplicates on event name, `distinct_id`, time and `$insert_id`; Hapsu uses `$insert_id` alone (existing rule, spec 6.3:141).

### 3.6 Rate limits and retries

Limits: 60 requests/hour, 3/second, 100 concurrent; over that, 429 [docs]. A 365-day import at 5-day batches makes 73 requests, one at a time. **A small project can legitimately reach 60 in an hour**, so 429 is a wait, not a failure.

| Response | Action |
|---|---|
| 429 | Return `rate_limited`. The **Workflow** sleeps 15 minutes, at most 8 times, refreshing the 2-hour run lock each time, like the existing `lease_busy` loop. Honor `Retry-After` if sent; the docs do not mention it. Do not retry inside the container |
| 408, 5xx, network, truncated stream | `transient`: the existing step retry (2 retries, 1 minute, exponential, fresh container). H0 saw one real 502 |
| 401, 403 | `mixpanel_auth`: terminal; suggest checking region, project ID and role |
| Other 4xx | `export_failed`: terminal, with redacted detail |

**REL-5** (from the pre-GA audit report). The PostHog code still has the defect; the Mixpanel client must not copy it:

- Every body read (`res.text()`, `res.arrayBuffer()`, gunzip, stream iteration) sits inside the `try` that throws `MixpanelExportError` with `transient: true`. A mid-body `TypeError: terminated` then retries instead of ending the run as `"error"`.
- `ENOTFOUND`, `ECONNREFUSED` and `EHOSTUNREACH` are terminal **only in `prepare-run`**. In every later step they are `transient`, because the host has already answered once.
- `classifyThrownError` in `stage/cli.ts` is shared, so PR 2 fixes the rule once for both sources. If the PostHog REL-5 fix lands first, PR 2 reuses it.

### 3.7 v0 scope

**In:** `/export` events in the retention window, current user profiles from `/engage`, device-to-user edges, US/EU/India, pre-2023 timezones, repeat runs during cutover.
**Out:** **group** profiles (they need a `data_group_id` per group key), past profile revisions, cohorts, reports, session replay, project-secret auth, file or warehouse imports, event filters, Segment. `POST /import` on `hapsu-ingest` **stays refused**: it is a live route and would still clamp old events.

### 3.8 Measure before freezing the spec rows

Measured on `mixpanel/scratch` (synthetic data only) on 2026-12-12 in PR 5 (`#233`); results in §3.8.1. Freezing `6.9.mixpanel` and `6.9.mixpanel-profiles` from `[Proposed]` to `[Confirmed]` waits for live Check D (`#246`). The questions were:

1. Are `$create_alias` and `$merge` exported?
2. Under Original ID Merge, is an anonymous `distinct_id` the bare `$device_id`? The live code then stores it as `unknown`, and the `$device:` edge would not match it [run].
3. Which of the §3.5 keys are server-added, and what do `/import` rows look like?
4. Is `$mp_api_timestamp_ms` always present and true UTC? The sample only covers 2026-05, and scratch cannot show pre-2023 behavior.
5. Export throughput, to confirm the 30-minute stage limit and 5-day batches.

For profiles, also on `mixpanel/scratch` (needs more than 1,000 synthetic profiles to get a second page):

6. How long does a `session_id` survive idle, and what does an expired one return? Is the result set frozen when the session opens?
7. Does every page count toward the 60 per hour, and is that counter separate from `/export`'s?
8. Is `total` the whole result count, and is it sent on every page?
9. Is `$last_seen` in UTC or project time, and does `where=properties["$last_seen"] >= "…"` filter correctly?
10. What does `$distinct_id` look like for anonymous profiles and after a merge? Which server-added keys appear, and does any carry an IP or push token?
11. Can the read-only `Consumer` role call `/engage`?
12. Load, compaction and GDPR-rewrite memory for a day holding 1 million profiles. An early dense-day rewrite peaked at 4,083.9 of 4,096 MiB; the streaming rewrite since then uses far less, but dense days have not been re-measured live (privacy guide). This sets the supported maximum.

#### 3.8.1 Results, 2026-12-12 (`mixpanel/scratch`, US region)

Measured with `pnpm harness measure mixpanel-import` (02:34Z to 03:15Z) and one capture with `harness/services/mixpanel/record-scratch-fixture.ts` (03:16Z). Synthetic data only, sent with `ip=0` and `$ip: "0"`. The sanitized report stays in the harness state directory. These results do **not** freeze the spec rows: Check D has not run (tracked in [#246](https://github.com/kmsbernard/hapsu/issues/246)). The findings marked **differs** were decided by the maintainer on 2026-12-12 (§3.8.2) and are written into spec 6.9.

| # | Question | Measured | Effect |
|---|---|---|---|
| 1 | `$create_alias`, `$merge` exported? | `$identify` and `$create_alias` sent to `/track` were **not** exported. `$merge` was rejected by `/import?strict=1` (400, "some data points in the request failed validation"), so it is **inconclusive** | §3.4 row for `$create_alias` can say "No"; `$merge` stays [unverified] |
| 2 | Anonymous `distinct_id` | `$device:<$device_id>`, not the bare `$device_id`. The ID merge mode of scratch was not read, so Original ID Merge specifically is not confirmed | Live mapping applies |
| 3 | Server-added keys | `$mp_api_endpoint`, `$mp_api_timestamp_ms`, `$mp_event_size`, `$mp_raw_user_agent`, `mp_processing_time_ms` on every row; `$import: true` on `/import` rows only. **differs:** Mixpanel also adds `$user_id` (equal to `distinct_id`) to events sent without one, including the seed marker. `$distinct_id_before_identity`, `$is_reshuffled` and `$preshuffle_distinct_id` did **not** appear, so they cannot be confirmed as server-added here and stay unstripped | `$import` is not in the strip list; a server-added `$user_id` makes the import set `user_id` and `distinct_id_kind = user` where live ingest has neither |
| 3a | **differs:** date-shaped strings | A property value `"2026-12-12"` (also nested, e.g. `hapsu_harness.day`) is exported as `"2026-12-12T00:00:00"`. On a profile the same `$set` value comes back as `"2026-12-11T16:00:00"`, i.e. shifted to project time (UTC−8 here) | Imported rows differ from live rows for any date-shaped string. Not covered by §3.5 or the spec rows |
| 4 | `$mp_api_timestamp_ms` | Present on 14/14 exported rows; `s` minus the send time 0.19 to 0.55 s; `s − t` median 3.8 s, p95 10.0 s, max 10.9 s. Consistent with true UTC on a post-2023 project | Pre-2023 behavior still unmeasured |
| 5 | Throughput | 14 rows, 6,196 bytes in 1.6 s. Too small to judge; no rate-limit headers | 5-day batches and the 30-minute limit unchanged, **inconclusive** |
| 6 | `session_id` idle life | Page 1 still answered 200 with 52 results after 60, 300 and 900 s idle. No expiry observed; whether the result set is frozen was not tested | The 61-second pacing is safe; keep the restart-on-expiry path untested live |
| 7 | Page quota | No rate-limit headers on `/engage` or `/export`; counters not separable from outside | **inconclusive** |
| 8 | `total` | **differs:** `total` (1,052, the whole result count) and `page_size` are sent on page 0 only, not on later pages | Read `total` from the first page |
| 9 | `$last_seen` | ISO without offset for all 1,052 profiles. **differs:** it is in **project time**, not UTC: a profile set at 03:16Z showed `2026-12-11T19:16:13`. The filter `$last_seen >= <UTC now − 1 h>` returned 0, matching a client-side count, so the filter compares in the same (project) clock | Superseded by decision D (§3.8.2): `L` (§3.9.4) keeps the `--mixpanel-timezone` rule, so under the default `UTC` it can be off by the project's offset |
| 10 | `$distinct_id`, server keys | 1,051 plain IDs, 1 `$device:`. Server-added profile keys: `$last_seen`, `$user_id`, `$device_id`, `$ios_devices`, `$android_devices`. No IP key. Push-token keys are named `$ios_devices` and `$android_devices` | Push-token names confirmed; server-added `$user_id` lands in `traits` |
| 11 | `Consumer` role | **NOT RUN**: no Consumer service account is configured for scratch | Unblocked by adding `HAPSU_HARNESS_MIXPANEL_SCRATCH_CONSUMER_USER` and `_SECRET` |
| 12 | Profile memory | Local normalizer only: 100,000 profiles in 3.5 s, heap +80 MiB, RSS +181 MiB. Load, compaction and GDPR rewrite were not run (no Cloudflare in this round) | Keep the 100,000-profile warning |

Other §3 items:

- **Empty gzip body:** `/export` for a future day answered HTTP 400, 73 bytes, no `Content-Encoding`. An empty **past** day was not tested, so how an empty successful export looks is still **inconclusive**.
- **Run-guard floor (§3.3):** 14 rows with both stamps, none with `t` ahead of `s`. Too few rows to set a minimum-row floor; **inconclusive**.
- **Probe guard 30-minute threshold:** the observed `s − t` median (3.8 s) is far inside 30 minutes; the override was not exercised.
- **Seeded day 2026-12-12:** seeded with generator v1, so its marker's `hapsu_harness.day` comes back as `"2026-12-12T00:00:00"`. The harness marker parser now reads that form as the same day, and the v1 profile check no longer asserts `seed_day` (returned shifted to project time). Replaying both scratch captures through the Check B event verifier and the profile snapshot check passes, so the day stays usable for Check B and D without re-seeding.
- **Live recording for Check C:** the first capture (03:16Z, v1) failed Check C on rows 3 and 3a and the profile `$user_id`. After the decisions below, a second capture (03:36Z, v2 seed, no date-shaped string) passes Check C and replaced the synthetic fixture: `fixtures/mixpanel/export/v2/2026-12-12.*`. Its one remaining live-vs-import difference, the marker's server-filled `$user_id`, is a documented parity waiver (`MIXPANEL_IMPORT_PARITY_WAIVERS`, spec `6.9.mixpanel` `distinct_id_kind`).
- **Pager (row 8):** the `/engage` client required `page_size` on every page, so the live page-1 shape (no `total`, no `page_size`) would have raised `session_lost` and a false `profiles_restart`. Fixed: both are read from page 0 only, with a test.
- **Optional empty-day probe:** skipped; no empty closed past day on scratch was evident.

#### 3.8.2 Decisions on the measurements (maintainer, 2026-12-12)

| Finding | Decision | Where |
|---|---|---|
| Date-string coercion (row 3a) | Not reversed in the importer; documented. Future seeds use generator v2, which sends no date-shaped string; the harness marker parser accepts `YYYY-MM-DD`, `YYYY-MM-DDT00:00:00` and the v2 `YYYY-MM-DD#day` | Spec `6.9.mixpanel` "Everything not listed below", `6.9.mixpanel-profiles` `traits`, migration guide §6; `harness/import/check-b.ts` `markerDay`, `harness/services/mixpanel/import-spec.ts` |
| Server-filled `$user_id` on events (row 3) | Kept. Such rows carry `user_id`, `distinct_id_kind = user`, and may emit an import-only `observed` edge when `$device_id` is present | Spec `6.9.mixpanel` `distinct_id_kind`, `identity_edges` |
| Server-added `$user_id`, `$device_id` on profiles (row 10) | Dropped | Spec `6.9.mixpanel-profiles` removed keys; `MIXPANEL_PROFILE_REMOVED_KEYS` |
| `$import` (row 3) | Dropped. The three unconfirmed keys stay unstripped, clause open | Spec `6.9.mixpanel` server keys; `MIXPANEL_SERVER_ADDED_KEYS` |
| `$last_seen` in project time (row 9) | No new input. `--mixpanel-timezone` stays event time; under default `UTC` profile `occurred_at` can be off by the project offset (≤ ±14 h); raw value kept in `traits.$last_seen`; the 48-hour incremental margin absorbs any offset with ≥ 34 h to spare | Spec `6.9.mixpanel-profiles` `occurred_at`, incremental rule; migration guide §5 |
| `total` on page 0 only (row 8) | Read `total` and `page_size` from page 0 only; reworded the short-total restart rule | Spec operational rules, profile paging; `mixpanel-client.ts`, `mixpanel-profiles.ts` |
| Freeze | Both tables stay `[Proposed]`; each freezes only after live Check D passes (`#246`), with unmeasured sub-clauses marked `[unverified]` | Spec 6.9 table headers |
| Unmeasured items (`$merge` export, Original ID Merge, throughput, page quota, session expiry beyond 15 min and result-set freezing, `Consumer` role, dense-day memory, empty-day export, run-guard floor, probe override, filter reliability) | Left open and documented; they do not block PR 5 | This section; `[unverified]` in spec 6.9 |

### 3.9 User profiles (`/engage`)

#### 3.9.1 API contract

| Item | Value |
|---|---|
| Endpoint | `POST https://{mixpanel\|eu.mixpanel\|in.mixpanel}.com/api/query/engage?project_id=…`, form-encoded body [docs] |
| Auth | Same service account, same `MIXPANEL_SERVICE_ACCOUNT` secret. Nothing new to store |
| Paging | First response gives `session_id`, `page: 0`, `page_size`, `total`. Send `session_id` and `page + 1` until a page has fewer than `page_size` results [docs] |
| Limits | Query API: 60 queries/minute, 200/hour, 5 concurrent, per project [docs, rechecked 2026-12-16]. 60/hour is the Raw Data Export limit. Hapsu paces long profile results at one request every 61 s as its own, stricter policy |
| Plan | Available on Free, Growth and Enterprise [docs] |

- **Path differs from the request.** Earlier notes named `/api/2.0/engage`. Today's docs give `/api/query/engage`. The new path answers in all three regions and the old one in the US (401 without credentials), so use the documented one.
- **Versus `/export`:** different host (`mixpanel.com`, not `data.mixpanel.com`), and the docs list its limits separately. Treat the two quotas as separate, but let 429 handling, not that assumption, protect the run.
- **The 60-second session expiry is not in Mixpanel's docs.** Airbyte waits 60 seconds between requests and still pages with one `session_id` [3rd-party], which suggests sessions live longer than that. Design for expiry at any point and measure it (§3.8).

#### 3.9.2 Fetching

Use a fixed sequence, one page at a time:

1. **Fetch steps.** Each container step reads up to 5 pages (25 until #299), normalizes them, applies privacy rules, and writes compressed row files to the run's R2 staging prefix. It returns `{session_id, next_page, total, done}`. Raw profiles never rest on R2.
2. **One stage step** reads those files into `ImportStager`, which sorts them and writes the normal chunks and manifest. Page order therefore cannot change chunk hashes.
3. **plan, load, finalize** run unchanged, for the single day `S` (§3.9.4).

| Situation | Action |
|---|---|
| 50 pages or fewer (up to 50,000 profiles) | No pacing |
| More than 50 pages | One request every 61 seconds, so the run stays under quota and the session stays active. 5 pages take about 5 minutes. Steps of 25 pages (about 26 minutes) were often lost when the call returned (#299) |
| 429 | Wait 60 seconds and retry up to 3 times inside the step, to keep the session alive. Then return `rate_limited`; the Workflow sleeps 15 minutes (§3.6 loop, lock refreshed) and tries the same session |
| Session expired, or fewer rows than `total` at the end | `profiles_restart`: discard the files and start again at page 0 with a new session. At most 2 restarts, like PostHog's `export_restart_required` |
| Restarts used up | Fail with `profiles_incomplete`. **Events stay loaded and the watermark stays advanced**; the next run does profiles only |

Nothing is loaded until every page has arrived, so a restart never leaves part of a snapshot behind. Duplicate profiles across pages collapse by `distinct_id` in the stage step.

| Profiles | Approximate fetch time |
|---|---|
| 50,000 | Minutes |
| 100,000 | 1 h 45 min |
| 1,000,000 | 17 h |

The run lock is refreshed before each step, and the GDPR lease is **not** held while fetching, only from plan to finalize. The CLI shows the estimate before asking for confirmation and suggests `--detach` for long runs.

#### 3.9.3 Mapping

The row is what live `/engage` writes for a `$set` [run]: the importer passes `{$distinct_id, $time, $set: $properties}` to `normalizeMixpanelEngageRecord`. No new `event_name`, column or table.

| Column | Value |
|---|---|
| `event_kind` / `event_name` | `identify` / `$identify` |
| `distinct_id` | `$distinct_id`; numbers become strings (`4` → `"4"`) |
| `distinct_id_kind` | `anonymous` for `$device:…`, otherwise `unknown`. The response does not say which IDs are accounts, so do not guess `user` |
| `user_id`, `anonymous_id`, identity edge | NULL, NULL, none. Same as live `/engage` |
| `traits` | All of `$properties`, names unchanged: `$email`, `$name`, `$first_name`, `$last_name`, `$created`, `$last_seen`, `$transactions`, custom keys |
| `$country_code`, `$region`, `$city`, `$timezone` | **Stay in `traits`**. The `country_code` column stays NULL, as on live `/engage` |
| `properties` | `{}` |
| `platform`, `sdk_*`, `context` | `unknown`, NULL, `{}`. Same as live |
| `source_protocol` | `mixpanel` |

**Removed**
- `$ip` and `ip`, always. The live code already does this [run].
- Push tokens: `$ios_devices` and `$android_devices` (key names to confirm in §3.8). Live `/engage` would keep them [run]. RevenueCat rows already drop push tokens as credentials, and the import does the same (PM decision, §6).
- With `--strip-query-string`, query strings in `$initial_referrer`, `$referrer` and `$current_url`. Already live behavior [run].

**Rejected and counted:** no usable `$distinct_id`, or `traits` over the 256 KB column limit (a profile can hold 2,000 properties). Empty profiles are skipped and counted.

**What a snapshot cannot tell us:** Mixpanel returns final values, so a property set with `$set_once`, `$add` or `$append` arrives as a plain trait. The first-touch recipe, which reads `properties.$set_once`, will not see imported first-touch values.

#### 3.9.4 Time and partition

The loader may write only closed days, so a snapshot cannot be stamped "now". Let `S` be the run's last day (`--to`, default today minus 3) and `L` be `$last_seen`, converted with the same timezone rule as events.

| Column | Value |
|---|---|
| `received_at`, `__ingest_ts` | `S` at 00:00:00 UTC, for every profile |
| `occurred_at`, `original_at` | `L`, limited to the range `[S - 30 days, S]`. `S - 30 days` when `L` is missing or unreadable |
| `time_basis` | `client` |

- **Why not stamp everything at `S`?** The trait recipe keeps the row with the latest `occurred_at`. Suppose cutover was 20 days ago and a user upgraded 10 days ago: the snapshot's old `plan = free` would beat the live `plan = pro`. Ordering by `L` fixes that.
- **Why limit it to 30 days?** Hapsu guarantees `occurred_at >= received_at - 30 days`, and its queries rely on that to prune. Passing an older `L` unchanged makes the live code reset it to `S` [run], which is exactly the bug above. The real value remains in `traits.$last_seen`.
- **Why not use each profile's own day?** That needs up to 363 daily loads, drops profiles older than retention, and expires an active user's traits soon after import.
- **Limit:** ordering holds only if live sending began no earlier than `S - 30 days`. An operator importing later should set `--to` to the cutover day. The CLI should warn when Hapsu already has live rows for the project from before `S - 30 days`.
- **Retention:** snapshot rows expire 365 days after `S`, like any row.

**Query impact**
- `active_users` counts only `track`, `screen` and `page`, so it does not change. The `events` metric will show a one-time `$identify` spike.
- The `user_traits` recipe in `get_schema` looks back 30 days. Profiles placed at `S - 30 days` fall outside that **immediately**. Its text and SQL must use the full retention window for traits.

#### 3.9.5 Idempotency and repeat runs

- **`event_id`** is the standard `h1:` hash, with the raw `$last_seen` string as its time input (a fixed constant when absent). It must not use the limited time, which moves with `S`. An unchanged profile therefore keeps its ID in every run; a changed profile gets a new one.
- **Step retry:** same rows, same chunk hash, skipped by the ledger. No duplicate.
- **Later run:** `S` has moved, so an unchanged profile fetched again would be a second physical row with the same `event_id`. Standard deduplication collapses it, but it wastes space and quota. Therefore:

| Run | Profiles fetched |
|---|---|
| First run, or no marker | All |
| Later run with new days | Only `$last_seen` at or after the previous snapshot, minus 2 days |
| Explicit `--from`, or `--no-watermark` | All |
| Nothing new to import | None (`up_to_date`), unless the marker is missing or an earlier snapshot is unfinished (a separate pending object, written before the first profile request and deleted once the marker is written) |

- The marker is a small R2 object beside the Mixpanel watermark, written after finalize. It is separate so that advancing the event watermark cannot erase it.
- Profile edits made in Mixpanel's UI or with `$ignore_time` do not change `$last_seen` [docs], so only a full run picks them up. A profile deleted in Mixpanel is not removed from Hapsu.
- If §3.8 shows the `$last_seen` filter is unreliable, later runs fetch everything and rely on the stable `event_id`.
- **Erasure:** a user erased in Hapsu but not in Mixpanel comes back on the next import. Spec 6.9 already says this for events; the guide must repeat it for profiles.

#### 3.9.6 Verify

- The profile stage writes its own baseline file for day `S`. The event baseline is one file per day and is overwritten, so the two must not share a key.
- Hapsu side: `COUNT(DISTINCT event_id)` where `source_protocol = 'mixpanel'`, `event_name = '$identify'` and `__ingest_ts` equals **exactly** `S 00:00:00`. That separates imported profiles from live `$identify` rows on the same day, which would otherwise hide missing ones.
- Zero tolerance for loss. Extra rows are reported, not failed.
- `$identify` is excluded from the event comparison on day `S`.

The output says: *"User profiles reflect Mixpanel's state when the import ran. Earlier values of a profile are not available and were not imported."*

#### 3.9.7 Workflow changes to watch

- `prepare-run` returns `up_to_date` before taking the lock, and `parsePreparedBatches` rejects an empty batch list. Both must allow "no event days, profiles pending".
- The profile phase takes the next `-bNNN` number, so the existing staging sweep and rollback cover its files.
- The step budget must include the fetch steps.

## 4. Brief, spec and checks impact

**Brief amendment (17):** `docs/hapsu-project-brief.md`
- Goal 8 (line 29), non-goals (40, 41), architecture diagram (62) and the sentence at 69
- "Mixpanel scope" row (85: "history comes later through an import"), spec index (104), §8 (114), new Decision History row

**Spec**

| File | Change |
|---|---|
| `docs/spec/6.9-posthog-import.md` | Add a "Mixpanel source" section with row tables `6.9.mixpanel` and `6.9.mixpanel-profiles`. Keep the filename, since code cites `brief §6.9` |
| `docs/spec/6.2-adapter-layer.md:72,76` | `/import` stays refused but points to `hapsu import mixpanel`; drop "History import" from out of scope. Line 71 ("keeps no current-state profile") **stays true**: a snapshot is ordinary append-only rows |
| `docs/spec/6.3-event-schema.md:141,207,208` | `time` precision; the import-only `observed` rule; those edges are **not** rebuilt by the live rule. Profile rows: limited `occurred_at`, `h1:` time input, push-token removal |
| `docs/spec/6.4-storage-jobs-query.md:20` | "PostHog history import" becomes both sources |

**Checks**
- `packages/checks/src/spec-trace.ts` `ROW_COVERAGE_IDS`: add `6.9.mixpanel` and `6.9.mixpanel-profiles`. Until PRs 2, 3, and 4, use waivers that expire when the implementing file exists (`stored.ts` in PR 2 `#230` for event rows including `6.9.mixpanel#timezone-run-guard`, `stored-profile.ts` in PR 3 `#231` for profile rows, and `mixpanel-probe.ts` in PR 4 `#232` for `6.9.mixpanel#timezone-probe-guard`). PR 3 therefore puts profiles in their own file, `stored-profile.ts`.
- `docs/gates.json` holds only `G2`; no change. No test in `packages/checks` asserts that Mixpanel has no importer.

**Code and tests that say it today** (updated in PRs 2–5)

| File | Change |
|---|---|
| `apps/mcp/src/tools/get-status.ts:238` | Name both importers; only Segment has none |
| `apps/mcp/test/tools/outputs.test.ts:269` | The one test asserting the old sentence |
| `apps/mcp/src/tools/get-schema.ts` (`user_traits`, Mixpanel topic) | Full-retention lookback; imported snapshot rows. Regenerate the golden `get_schema.json` |
| `harness/services/index.ts` (`mixpanelService.import`) | `no tool` becomes a real `ImportSpec` |
| `harness/protocols/mixpanel/index.ts:605` | Reword the `/import` reason |
| `apps/ingest/test/shell/mixpanel-auxiliary.test.ts` | **Unchanged**; the refusal stays |

**Docs (PR 5):** `docs/guides/sdks.md:249,278,394`; `docs/guides/sql-guide.md` (traits recipes); `docs/guides/privacy-security-gdpr.md` (profiles hold PII, erase in Mixpanel first); `docs/guides/migrating-from-posthog.md:28`; new `migrating-from-mixpanel.md`, registered in `website/scripts/pages.ts`; `harness/README.md:50`; `docs/designs/protocol-verification-harness.md:62-64,850,914`.

**PostHog-only CLI text (PR 4):** `main.ts` (summary, secret list), `cf/status.ts` (stored-key reminder), `cf/upgrade.ts` and `cf/blockers.ts` (commands that assume `import posthog`).

**Tracking:** `#229`–`#233` track the five Mixpanel history import PRs; `#109` remains open for Segment.

## 5. PR sequence

Four PRs no longer fit well. PR 2 was already the largest, and profiles add a second API, a paging state machine and their own time rule. They share only the normalizer file and the stager, so they separate cleanly.

| PR | Issue | Contents | Done when |
|---|---|---|---|
| **1. Decision and contract** (docs) | `#229` | Brief amendment 17, both `6.9.mixpanel*` tables marked `[Proposed]`, spec 6.2/6.3/6.4 edits, this design in `docs/designs/` (with §3.8 live measurement checklist), waiver wiring | PM approves; spec checks and live issue audit pass |
| **2. Event engine** | `#230` | Source descriptor, scope and stager generalization, `stored.ts`, export client, container and Workflow branch, secret injection and redaction, REL-5 rules, `HAPSU_IMPORT_SOURCES` | **Existing PostHog tests pass**; only the REL-5 error-class cases may change. A test pins PostHog scope hashes and chunk IDs. Row-by-row `6.9.mixpanel` tests. Tests for truncated stream, mid-body reset, 429 wait, timezone, edge deduplication, no secret in params or output |
| **3. Profile engine** | `#231` | `stored-profile.ts`, `/engage` paging, fetch steps, snapshot marker, profile baseline and verify, `user_traits` recipe | Row-by-row `6.9.mixpanel-profiles` tests. Tests for expired session, 429 mid-session, short page, restart limit, **live value beats older snapshot**, stable `event_id` across two values of `S`, profile-only resume |
| **4. CLI** | `#232` | `runImport(source)`, probes, flags including `--no-profiles`, all modes, time estimate, status/upgrade/blocker text | CLI tests for both sources (including `6.9.mixpanel#timezone-probe-guard` row coverage); skew blocker fires before any secret write |
| **5. Live proof and launch text** | `#233` | §3.8 live scratch measurements, Mixpanel `ImportSpec`, seed (events and profiles), Check B/C/D wiring, Check C on a sanitized live recording, Check D workflow credentials, `get_status`, guides | Check C passes; user-facing docs say live Check B and Check D are not done yet |
| **Follow-up: live checks and freeze** | `#246` | Live Check B and Check D on seeded day `2026-12-12`, then freeze `6.9.mixpanel*` `[Proposed]` → `[Confirmed]` | Check D passes on a disposable instance |

- PRs 3 and 4 both build on PR 2 and can be written in parallel. Merge 3 first, so the CLI never offers profiles the engine cannot import.
- If PR 2 needs to be smaller, split the pure PostHog refactor out first.
- **Seeding events is easier than PostHog's.** `/import` accepts old events, so a seed dated 10 days back is readable at once under §3.2, with no 3-day wait. The `/import` auth for the seeded project still needs setting up.
- **Seeded profiles are mutable**, so the seed job must own a fixed set of synthetic profiles and nothing else may write them. A paging check needs more than 1,000.
- **Check D is red now** (`#200`). The audit traced it to an invalid staging Cloudflare token. Fix it before PR 5, or a Mixpanel failure cannot be told apart.
- Live Check D (`#246`) creates Cloudflare resources and needs a recorded cost approval first.
- PR `#228` (CLI protected-instances refactor) has merged on `main` (`888114f`); PR 4 starts on top of it.

## 6. Decisions

**Locked in by the owner (Item 67)**
1. Device-to-user links inferred from events: **yes**, as designed (§3.4).
2. User profiles in v0: **yes, included** (§3.9).
3. Pre-2023 timezone support with probe and run guards: **yes**, as designed (§3.3). We still have no confirmed pre-2023 project, so it ships tested on synthetic data only.

**Locked in by the PM (PR 1, `#229`)**
1. Profiles import by default, with `--no-profiles` to opt out. The plan shown before confirmation must say that profiles usually contain names and email addresses.
2. Drop push tokens (`$ios_devices`, `$android_devices`) from imported profiles, although live `/engage` keeps them today. The live gap deserves its own issue.
3. Set a supported profile maximum once §3.8 item 12 is measured. Until then, warn above 100,000 profiles.
