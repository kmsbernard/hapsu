# Account resources — do not touch

> **Internal maintainer reference:** Lists protected resources on the maintainers' shared development Cloudflare account. Self-hosters deploying Hapsu into their own Cloudflare account do not need this file.

Last confirmed by listing the account on 2026-12-03. Entries added since then (`hapsu-seg-rx-f62435`) are recorded from their deployment and have not been re-listed. Check with `uv run --script poc/lib/provision/provision.py list`.

- **PoC 5 instance `hapsu-p6-q1upzm`**: torn down on 2026-12-09 in 63.91 s (0 leftovers, 0 DO namespaces). Do not modify, upgrade or delete a resource of this name. The PoC 6 harness also names its instances `hapsu-p6-<6 chars>`; they are different instances.
- **PoC 1 stack `hapsu-p2-wejnc9`** (`poc/1/STACK`): bucket and tables with 100M rows, about 18 GB. Do not purge-drop `events_x6`; it shares data files with `events`.
- **H13 standing Segment webhook receiver `hapsu-seg-rx-f62435`** (`harness/services/segment/receiver/`): approved standing exception (2026-12-07) because Segment Free has no Export API or Public API to rotate webhook URLs. Lightweight serverless Worker + SQLite Durable Object (`SegmentReceiverInbox`, 24h TTL auto-pruning; $0 idle). Do not delete unless retiring Segment ingest L3.
- **For the PoC 5 bill**: exclude the usage of `hapsu-p4-d5jw20` (PoC 3 rehearsal, 2026-12-03 01:56–02:50 UTC: three Workers, Pipelines, R2 and about 24 minutes of `standard-1` container time) and `hapsu-seg-rx-f62435` (deployed 2026-12-06 15:54 UTC, negligible Worker/DO smoke requests). Any later run on the same account during the PoC 5 week has to be excluded the same way; the X5 live runs of 2026-12-04 and 12-05 are not listed yet ([X5 issue](https://github.com/kmsbernard/hapsu/issues/73)).

The authoritative runtime protected-name list lives in `packages/cli/src/cf/instance-guard.ts` (`PROTECTED_INSTANCE_NAMES`), and `packages/checks/test/safety.test.ts` compares this document against it. Updating a GitHub issue cannot change the teardown guard.
