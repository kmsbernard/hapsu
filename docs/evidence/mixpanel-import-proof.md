# Mixpanel import live proof on the seeded day (#246)

Check B and Check D of the protocol verification harness (design §9.2–§9.4) for `hapsu import mixpanel`, run against the closed seeded day `2026-12-12` of the harness `mixpanel/seeded` project. Tracked in [#246](https://github.com/kmsbernard/hapsu/issues/246). Every value in the seed is synthetic. This report still records counts and shapes only: no credentials, project IDs, identifiers or property values.

## Check B (import level 2): PASS

`pnpm harness verify mixpanel import --level 2` on 2026-12-15, read-only on the seeded project.

| Item | Result |
|---|---|
| Day, generator | `2026-12-12`, seed generator `v1` (seeded 2026-12-12T02:31:12Z, closed 2026-12-15T00:00Z) |
| Events | 5 expected, 5 imported, 0 missing, 0 extra, 0 rejected |
| Identity edges | 2 (per row, before the stager's per-day deduplication) |
| Failures | 0 |

The first run that day failed one call fact, and the harness was then changed. The anonymous seed event #1 (`product_viewed`, sent with `distinct_id = $device:<device>` and no `$user_id`) now exported with the seed user ID as both `distinct_id` and `$user_id`. Mixpanel's ID merge had linked the device to the user through seed event #2, which carries both IDs, and rewrote #1 afterwards. The scratch recording made 60 s after sending (`fixtures/mixpanel/export/v2/2026-12-12.*`) still had the `$device:` ID, so the rewrite happens later, at a time Mixpanel chooses. The importer stores the row as exported, as spec `6.9.mixpanel` says, and the Cutover rule already allows a later merge to change the canonical `distinct_id`. The harness expected only the `$device:` form. The owner chose to make the expectation accept either form (`Call.users` on the harness core `Call` type, set only on #1 of the Mixpanel import slice). Any third ID still fails, so a wrong attribution would not pass.

### Event #1 after the merge: does the pre-login device link survive?

One read-only export of the seeded day, normalized with the importer's row code (`normalizeStoredMixpanelEvent`). Shapes only.

| Field on #1 | As exported or stored |
|---|---|
| Export `distinct_id` | the seed user ID (was `$device:<device>` when sent) |
| Export `$user_id` | present, equal to `distinct_id` (not sent by the client) |
| Export `$device_id` | present, the bare device ID as sent |
| Export `$is_reshuffled` | present, boolean |
| Export `$preshuffle_distinct_id` | present, equal to the `$device:<device>` ID that was sent |
| Stored `distinct_id`, `user_id` | the seed user ID |
| Stored `anonymous_id` | `$device:<device>` |
| Stored `distinct_id_kind` | `user` |

Both imported identity edges are `observed` from `$device:<device>` to the seed user, one from #1 and one from #2. The stager keeps the earliest per `(from_id, to_id)` per day. So the pre-login device link survives the merge, and the anonymous event stays tied to its device through `anonymous_id`.

`$is_reshuffled` and `$preshuffle_distinct_id` did not appear on scratch. Spec `6.9.mixpanel` keeps them in `properties` until they are confirmed as server-added, so the import keeps them as they are. That is what it does here. Spec 6.9 now records the observation. Since [#284](https://github.com/kmsbernard/hapsu/issues/284) (2026-12-15) the import drops both, and `$distinct_id_before_identity` with them; this proof ran before that change.

## Check D (import level 3): PASS

`import-verify.yml` with `service=mixpanel`, dispatched on 2026-12-15 on the PR branch at `0af2b64` ([run 49508287921](https://github.com/kmsbernard/hapsu/actions/runs/49508287921)). The run used one disposable instance, created by `hapsu init --disposable` inside the runner and torn down by it. The first dispatch ([run 49426859111](https://github.com/kmsbernard/hapsu/actions/runs/49426859111)) stopped at the secrets gate before any deploy, because `HARNESS_SEED_LEDGER_MIXPANEL_JSON` was empty. It had no cost.

| Stage | Result |
|---|---|
| Provision disposable instance | pass, 116.5 s |
| Wait for tables | pass, 2.7 s |
| `hapsu import mixpanel --from 2026-12-12 --to 2026-12-12` | pass, 99.5 s |
| Verify rows | pass: 5/5 seed events by `event_id` (0 missing, 0 extra), seed marker `v1/2026-12-12`, 0 time-column violations, call facts valid. The report does not say which of the two permitted forms event #1 matched; the merged form is the Check B observation. Identity edges: 2 in the project, a project total with no row provenance (see below). Profile snapshot: 1 expected, 1 snapshot row on day `2026-12-12`, 0 other profiles |
| `hapsu import mixpanel --verify` | pass, 17.9 s (exit 0 and overall success; the report does not show the profile snapshot day being compared) |
| Rerun with `--no-watermark` | pass: events 8 → 8 and edges 2 → 2 physical rows, 0 objects left under `import/staging/` |
| Teardown | pass, 55.3 s, `leftovers: []`; the fallback teardown step found no state file left |

| Item | Value |
|---|---|
| Total runtime | 348.6 s (09:30:25Z to 09:36:14Z) |
| Estimated cost | **0.095 USD** against the 1 USD ceiling. The runner's model: 2 `standard-2` containers for the whole runtime, plus 0.07 USD fixed for requests, R2, catalog and Basin operations, at Cloudflare list prices. This is not a billed amount |
| Teardown | clean by the runner's own check. An independent read-only Cloudflare API listing on 2026-12-15 found nothing of the instance. Hapsu resources remaining: `hapsu-docs` (3 Workers, 1 R2 bucket, 3 container applications, 3 Workflows, 2 pipelines, 2 streams, 2 sinks) and `hapsu-seg-rx-f62435` (1 Worker). Also present: 1 Worker and 2 R2 buckets outside Hapsu. The account has no D1 databases or queues |

### Project totals: init traffic, not row provenance

Check D's whole-project counts include rows from `hapsu init` as well as the import. `hapsu init` runs on the same project (`--project import`, `e2e/src/import-runner.ts`) with a new write key. It then sends one track event (`hapsu_init_check`) and one PostHog `$identify` with `$anon_distinct_id` (`packages/cli/src/cf/init.ts`), and the identify creates one identity edge, between two init IDs. The run log shows `cf_init` passing at 09:32:22Z on a freshly created instance, so both events had receive day 2026-12-15. That is outside the verify window `2026-12-11..2026-12-13`.

- **Events:** 6 in the window (5 seed events and 1 profile snapshot) plus 2 init events gives 8, the project total.
- **Edges:** 1 seed edge after the stager's earliest-per-pair deduplication plus 1 init edge gives 2. The init edge is a different pair from the seed edge (`$device:<device>` → seed user). If the stager had kept both seed candidates, the total would have been 3.

This accounts for exactly the 2 extra events and the 1 extra edge. It comes from the code and the run log, not from row provenance: Check D reports project totals only and asserts no edge contents or expected edge count. The `identity_edges` rule therefore stays Proposed. Asserting imported rows only is [#282](https://github.com/kmsbernard/hapsu/issues/282).

## Check D with imported rows only and `distinct_id_kind` (#282, #283): PASS

`import-verify.yml` with `service=mixpanel`, dispatched on 2026-12-15 on the PR #294 branch at `4c87da8` ([run 49607267229](https://github.com/kmsbernard/hapsu/actions/runs/49607267229)). Same seeded day `2026-12-12`, one disposable instance created and torn down by the runner. Every row and count query now selects imported rows only: project, `source_protocol = mixpanel` and `__ingest_ts` in `[2026-12-11, 2026-12-14)`.

| Stage | Result |
|---|---|
| Provision disposable instance | pass, 104.8 s |
| Wait for tables | pass, 5.6 s |
| `hapsu import mixpanel --from 2026-12-12 --to 2026-12-12` | pass, 111.7 s |
| Verify rows | pass: 5/5 seed events by `event_id` (0 missing, 0 extra), seed marker `v1/2026-12-12`, 0 time-column violations, call facts valid. Imported rows: 6 events (5 seed events and 1 profile snapshot) and 1 identity edge. Stored edges asserted exactly: expected 1, stored 1, 0 duplicate pairs (`$device:<device>` → seed user, `observed`). Profile snapshot: 1 expected, 1 snapshot row, 0 other profiles |
| `distinct_id_kind` per seed event | `#1` `user` (the merged form, as Check B measured), `#2` `user`, `#3` `user`, `#4` `user`, marker `user` |
| `hapsu import mixpanel --verify` | pass, 18.2 s |
| Rerun with `--no-watermark` | pass, 58.7 s: events 6 → 6, edges 1 → 1, profile snapshot rows 1 → 1; the rerun fetched 1 profile (expected at least 1) and loaded 0 new rows; 0 objects left under `import/staging/` |
| Teardown | pass, 40.9 s, `leftovers: []`; the fallback teardown step found no state file left |

| Item | Value |
|---|---|
| Total runtime | 345.2 s (17:50:28Z to 17:56:14Z) |
| Estimated cost | **0.0948 USD** against the 1 USD ceiling and the 0.15 USD stop for this run (same model as above; not a billed amount) |
| Teardown | clean by the runner's own check. An independent read-only Cloudflare API listing afterwards found nothing of the instance; Hapsu resources remaining are `hapsu-docs` and `hapsu-seg-rx-f62435`, as before the run |

The init traffic of the earlier run's project totals (2 events and 1 edge on the run day, other protocol) is now excluded by the query, not explained afterwards.

### The failed run before it

The first dispatch for #282 and #283 ([run 49597567699](https://github.com/kmsbernard/hapsu/actions/runs/49597567699), at `5282164`, 0.1107 USD, clean teardown) failed in `import_run` before any row check: the CLI exited 1 after 394.5 s. This run did not reproduce it; its `import_run` took 111.7 s. The cause is unknown, because that runner kept no import output. The instance's `hapsu-jobs` Worker logged nothing, which suggests, as an inference only, a failure before the ImportWorkflow ran. Among the steps before it, the timing fits the CLI's Mixpanel probe stalling (2-minute idle timeout per request, retried) better than Cloudflare API retries, which stop at 4 attempts and 30 s per call. A later failure now records its failure category and the CLI steps it reached (`cli_failure`, `stderr_context`).

## What was promoted in spec 6.9

Promoted only what Check D checked on live rows; the table headings name it.

- `6.9.mixpanel`: `project_id`; `event_id` from the exported `$insert_id`; `__ingest_ts` equal to `received_at`; `sent_at` `NULL`; time columns that pass the §6.3 invariants.
- `6.9.mixpanel-profiles`: `event_kind` / `event_name`; `distinct_id`; the seed's asserted `$set` traits (`$email`, `$name`, `plan`, `seed_name`; the date-shaped v1 `seed_day` is excluded from expectations); `received_at` and `__ingest_ts` at `S` midnight UTC; `occurred_at` inside `[S - 30 days, S]`. `--verify` passed, but its profile reconciliation stays Proposed.

Everything else stays Proposed, including the following:
- `distinct_id_kind`: the merged form was measured by the Check B shape run. Checks B, C and D now assert it on imported rows ([#283](https://github.com/kmsbernard/hapsu/issues/283)), and live Check D passed it on 2026-12-15 (above). Promoting the row is left to the maintainer.
- `identity_edges`: live Check D asserted the stored edge exactly on 2026-12-15 (above, [#282](https://github.com/kmsbernard/hapsu/issues/282)). Promoting the row is left to the maintainer.
- `received_at = s`: only the invariants were checked, not the exact choice between `s` and `t`.
- Server-key stripping, geo, the timezone guards, and discards.
- Profile push-token removal, deduplication and the incremental marker.
