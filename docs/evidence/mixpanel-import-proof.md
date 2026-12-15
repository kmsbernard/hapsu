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

## Check D (import level 3): pending

Not run yet. The dispatch of `import-verify.yml` with `service=mixpanel` on 2026-12-15 ([run](https://github.com/kmsbernard/hapsu/actions/runs/49426859111)) stopped at the secrets gate before any deploy, because the repository secret `HARNESS_SEED_LEDGER_MIXPANEL_JSON` is empty. It had no Cloudflare cost and nothing to tear down. Cost, teardown, idempotency, `--verify` and profile results are recorded here once the run passes.
