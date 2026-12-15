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

`$is_reshuffled` and `$preshuffle_distinct_id` did not appear on scratch. Spec `6.9.mixpanel` keeps them in `properties` until they are confirmed as server-added, so the import keeps them as they are. That is what it does here. They are now seen on a merged row, which is evidence for that open item. The spec text is unchanged.

## Check D (import level 3): PASS

`import-verify.yml` with `service=mixpanel`, dispatched on 2026-12-15 on the PR branch at `0af2b64` ([run 49508287921](https://github.com/kmsbernard/hapsu/actions/runs/49508287921)). The run used one disposable instance, created by `hapsu init --disposable` inside the runner and torn down by it. The first dispatch ([run 49426859111](https://github.com/kmsbernard/hapsu/actions/runs/49426859111)) stopped at the secrets gate before any deploy, because `HARNESS_SEED_LEDGER_MIXPANEL_JSON` was empty. It had no cost.

| Stage | Result |
|---|---|
| Provision disposable instance | pass, 116.5 s |
| Wait for tables | pass, 2.7 s |
| `hapsu import mixpanel --from 2026-12-12 --to 2026-12-12` | pass, 99.5 s |
| Verify rows | pass: 5/5 seed events by `event_id` (0 missing, 0 extra), seed marker `v1/2026-12-12`, 0 time-column violations, 2 identity edges, call facts valid (event #1 in its merged form). Profile snapshot: 1 expected, 1 snapshot row on day `2026-12-12`, 0 other profiles |
| `hapsu import mixpanel --verify` | pass, 17.9 s |
| Rerun with `--no-watermark` | pass: events 8 → 8 and edges 2 → 2 physical rows, 0 objects left under `import/staging/` |
| Teardown | pass, 55.3 s, `leftovers: []`; the fallback teardown step found no state file left |

| Item | Value |
|---|---|
| Total runtime | 348.6 s (09:30:25Z to 09:36:14Z) |
| Estimated cost | **0.095 USD** against the 1 USD ceiling. The runner's model: 2 `standard-2` containers for the whole runtime, plus 0.07 USD fixed for requests, R2, catalog and Basin operations, at Cloudflare list prices. This is not a billed amount |
| Teardown | clean by the runner's own check. An independent read-only Cloudflare API listing on 2026-12-15 found nothing of the instance. Hapsu resources remaining: `hapsu-docs` (3 Workers, 1 R2 bucket, 3 container applications, 3 Workflows, 2 pipelines, 2 streams, 2 sinks) and `hapsu-seg-rx-f62435` (1 Worker). Also present: 1 Worker and 2 R2 buckets outside Hapsu. The account has no D1 databases or queues |

### Open questions from Check D (not failures)

- **Event count.** The verify query, with the window `2026-12-11..2026-12-13` and project `import`, found 6 event rows: 5 seed events plus 1 profile snapshot. The rerun's whole-project count (`__ingest_ts >= 2020-01-01`) found 8. The report does not say what the other 2 rows are, or which receive day they have. The rerun added none.
- **Edge count.** Both edges come from the same pair, `$device:<device>` → seed user, per the Check B shape run. Spec `6.9.mixpanel` `identity_edges` says the stager keeps only the earliest `observed` edge per `(from_id, to_id)` per UTC day, which predicts 1 stored edge. Check D stored 2. Check D asserts only the edge count and schema, not edge contents, so it cannot tell whether the stager kept both or the two edges differ. The `identity_edges` row stays Proposed until this is explained.

## What was promoted in spec 6.9

Promoted only what Check D checked on live rows; the table headings name it.

- `6.9.mixpanel`: `project_id`; `event_id` from the exported `$insert_id`; `__ingest_ts` equal to `received_at`; `sent_at` `NULL`; time columns that pass the §6.3 invariants.
- `6.9.mixpanel-profiles`: `event_kind` / `event_name`; `distinct_id`; `traits` keeping `$set` values; `received_at` and `__ingest_ts` at `S` midnight UTC; `occurred_at` inside `[S - 30 days, S]`; the `--verify` profile check.

Everything else stays Proposed, including the following:
- `distinct_id_kind`: the merged form was measured by the Check B shape run, but Check D does not assert it.
- `identity_edges`: see the edge count above.
- `received_at = s`: only the invariants were checked, not the exact choice between `s` and `t`.
- Server-key stripping, geo, the timezone guards, and discards.
- Profile push-token removal, deduplication and the incremental marker.
