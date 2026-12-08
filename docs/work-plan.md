# Hapsu v0 Work Plan

> What is left to do, in what order, and what must not be touched meanwhile. Requirements live in the [brief](./hapsu-project-brief.md) and [`docs/spec/`](./spec/), which win over this document. Finished tasks, gate evidence and measurements are in [completed-work.md](./completed-work.md).
> Updated: 2026-12-08.

## 1. Where We Are

| Phase | Status | What closes it |
|---|---|---|
| Day 0 · M0 Foundation · M1 Implementation + PoC 1–3 | done | G1 approved with exceptions on 2026-12-03 ([Checkpoint 2](./checkpoints/2026-12-03-checkpoint-2-g1.md)) |
| **M2 Integration + PoC 4–5** | in progress | Only PoC 5 (P6) is open. Then **G2** (human) |
| **M3 v0 Release** | pending | Gated on G2. Its tasks that do not depend on G2 are under way (Section 3). Human approval to publish |

Status values: `pending`, `in progress`, `done`, `blocked`, `dropped`. When a task is done, move its row to [completed-work.md](./completed-work.md) with what was verified and how.

Every stream and table created before G2 is disposable (`hapsu-<label>-<6 chars>`). Production names are created only after G2, with human approval.

## 2. Gate G2 — Freeze Production Stream Schemas (Human)

**Decided ahead of the gate (human, 2026-12-08).** The evidence for these did not depend on the rest of PoC 5.

- **Error responses** (Open Decisions #8 and #13): keep `401` for revoked or unregistered write keys. Keep `429 quota_exceeded` with `Retry-After` capped at 60 s, and document what each SDK does with it.
- **Default byte quota**: 100 GB/day and 12 GB/hour stay (about $6/day worst case). The chunk an isolate reserves becomes the hourly budget / 1,500, capped at 8 MB (task Q1).
- **Monthly cost table**: adopted as a model. Bytes per event, batch sizes, compression and usage counts are measured. The dollar amounts are list prices applied to them, because the PoC 5 week stays inside the free allowances and bills $0, and the docs must say so. The final inputs come from `poc/5/report.json`.
- **Instance names**: one form, `hapsu-<label>`, for every instance (task N1).

**Still to decide at G2**

1. Freeze the production stream schemas: `events` (30 columns + `__ingest_ts`) and `identity_edges` (9 columns). Keep or adjust the 7 promoted columns (`session_id`, `view_name`, `platform`, `os_name`, `os_version`, `app_version`, `country_code`), and freeze the 3 web columns (`page_host`, `page_path`, `referrer_host`).
2. Confirm the final numbers of the cost table.

**Evidence still missing: PoC 5** (`poc/5/report.json`)

- The per-status retry matrix across all 4 live SDKs.
- Fill rates of the 7 promoted columns on eligible rows, per SDK. This is the direct basis for the schema freeze.
- No Geo on Python server events; bytes per event, batch sizes, auxiliary calls; reconciliation against one week of the real Cloudflare invoice. This is the basis for the cost table.
- A leaked-key attack simulation showing the byte quota caps the bill within the configured budget.

Evidence already in (PoC 4, the RN retry recordings of I8, PoC 3 follow-ups): [completed-work.md §3](./completed-work.md#3-g2-evidence-already-collected).

## 3. Open Tasks

| ID | Task | Spec | Remaining |
|---|---|---|---|
| P6 | **PoC 5**: live traffic from 4 SDKs, retries, promoted-column fill rates, leaked-key quota attack, 1-week bill reconciliation | 6.8 | Running since 2026-12-02 01:45 UTC on `hapsu-p6-q1upzm`; the week ends 2026-12-09 01:45 UTC. Harness in open draft PR #8 (last pushed 2026-12-07 UTC, interim report at 134 h; no review and no CI run yet). Its only merge conflict with `main` is this file, but `poc/5/lib/evidence.ts` reads six fixture directories that `main` has since removed (`recorded-android` and `recorded-ios` of both RN SDKs, both Python `*-contract` directories, `apps/ingest/test/fixtures/recorded-web`), so the fill rates and bytes per event have to be regenerated on `main`'s Format 2 fixtures. Finish the week, reconcile the usage, tear the instance down, write `poc/5/report.md` and `report.json`. The final report also has to explain why the attack's bytes differ between the Worker's count (309.3 MB) and Pipelines `bytes_in`. Feeds G2 |
| Q1 | Derive the quota chunk from the hourly budget | 6.2, 6.8 | Human decision 2026-12-08. The chunk becomes the hourly budget / 1,500, capped at 8 MB, so a lowered budget no longer answers false `429`s (PoC 5: a 2 GB/day budget was spent in 4.57 h by 46.8 MB of traffic, because a reserved chunk that is not used is lost). The defaults keep 8 MB, so the PoC 5 attack result stands. How an explicit `QUOTA_CHUNK_BYTES` interacts is for the task to propose. Update spec 6.2 common rule 5, `docs/guides/costs-and-quotas.md` and the tests. Not measured: whether 1,500 chunks an hour is enough for traffic spread over many locations (PoC 5 sent from one, about 47 isolates an hour) |
| N1 | One instance name form, `hapsu-<label>` | 6.6 | Human decision 2026-12-08: every instance is named `hapsu-<label>`, and a disposable instance puts a random string in its label. **Until this task lands, the current rule (`hapsu-<label>-<6 chars>`, `AGENTS.md`) stays in force.** [Design](./designs/instance-naming.md): ownership by exact name instead of by prefix, an instance marker in the bucket and on the Workers in place of the name shape, a refusal when `init --label` hits an existing instance, and `--disposable` for automated runs. The human approved it and answered its four choices on 2026-12-08 (bucket object plus Worker var; `--allow-non-disposable` for a teardown without a terminal; label up to 18 characters; no default label). Next: the check of its §6 step 2 on a temporary instance, that an object under `_hapsu/` in the bucket does not disturb the Data Catalog or the jobs (estimated at a few cents; the run was approved by the human on 2026-12-08 and starts after the PoC 5 week ends), then code together with `AGENTS.md`, spec 6.6, `docs/guides/getting-started.md` and the release runbook |
| B1 | **Mixpanel adapter**: spec amendment | 6.2, 6.3 | In v0 by human decision 2026-12-08 (brief amendment 9). Write the Mixpanel section and the exception to common rule 2 into spec 6.2 and the mapping table into spec 6.3, from the [design](./designs/mixpanel-adapter-work-plan.md) §3–4 and the three decisions recorded there. Lead |
| F7 | Mixpanel: `source_protocol = 'mixpanel'` | 6.3 | After B1. Add the value to both table files, `pnpm generate`, and verify both generated stream schemas stay byte-identical. Lead |
| I11 · I13 · I14 | Mixpanel: shell changes, adapter, auxiliary routes | 6.2, 6.3 | After F7. Per-route error bodies and the unknown-token answer; `apps/ingest/src/adapters/mixpanel/` with row-by-row tests of the mapping table and replay of the H3 recordings in every-commit CI; `/flags`, `/flags/definitions`, `/record/`, `/settings/` without breaking the PostHog routes on the same paths. Then `pnpm harness verify mixpanel ingest` in `diff` mode |
| M9 · D13 | Mixpanel: `get_schema` guide topic and SDK setup guide | 6.5, 6.7 | After F7 (M9) and I13 (D13) |
| D5 | Official docs in `docs/guides/` and `README.md` | 6.7 | Drafts are written. Resolve the remaining `TODO(G2)` and `TODO(M3)` markers once PoC 5, G2 and M3 supply the values. From the 2026-12-08 decisions (Section 2), these can be written now: the frozen `401` and `429` policy with each SDK's behavior on a prolonged `429` (PostHog RN and Python discard after 4 attempts), and the statement that the cost table's amounts are modeled from measured inputs. The matching spec text is listed under "Remaining work without a task ID" |
| I10 | RevenueCat adapter (`POST /webhooks/revenuecat`) | 6.2, 6.3 | Implemented, 66 unit/Worker tests (incl. independent Python reference HMAC vector), and cross-checked on 2026-12-07 against official RevenueCat docs (`webhooks.md`, `sample-events.md`, `event-types-and-fields.md`, `posthog.md`, `customer-attributes.md`). **Live delivery recording deferred as an explicit `unverified` exception (human decision 2026-12-07, Option A)**; trial rows remain unverified on live wire until a real project is recorded |
| M7 | `get_schema` RevenueCat revenue guide | 6.5 | Guide, SQL templates and golden tests are done. Run both templates on live Basin SQL against a refund (negative `price`), a trial (`price: 0`) and a whole-number price, to confirm `json_get_float` |
| D11 | `hapsu webhook add revenuecat` | 6.6, 6.7 | CLI, tests and docs are done. On a temporary instance, verify that `hapsu upgrade` leaves `INGEST_WEBHOOK_REVENUECAT` intact |
| M8 | MCP Apps: viewer and 4 UI-bound tools | 5, 6.5, 6.6 | Verified over Bearer on a live instance and in a claude.ai web connector. Open: the OAuth path for web connectors through Cloudflare Access (Managed OAuth / MCP portal on a custom domain), including whether the portal passes `_meta` and `resources/read` through. Claude Desktop has not been tried separately |
| X5 | **PostHog import rehearsal** (`poc/6/`), the gate of §6.9 | 6.9 | The harness runs the remote-only CLI since `d086537` (2026-12-05, offline self-test 16/16). Live runs made while building it (2026-12-04 and 12-05) produced no committed report. Remaining (Step 6 of [remote-posthog-import.md](./designs/remote-posthog-import.md)): import the last 365 days of a real PostHog project into a temporary instance that also receives live traffic (estimated under $0.50, needs approval) and report the five checks. Use the result to fix the default of `--export-lookback-days` |
| H12 | RevenueCat on the verification harness | 6.2 · [harness](./designs/protocol-verification-harness.md) §6.1, §6.4 | Manifest, signed renderer, 11 constructed Format 2 fixtures (+ golden rows covering `TEST`, `INITIAL_PURCHASE`, `RENEWAL`, trial start/convert/cancel, refund `CANCELLATION`, `TRANSFER`, `PURCHASE_REDEEMED`, `INVOICE_ISSUANCE`, unknown type), and local webhook recorder done. **Live delivery recording deferred as an explicit `unverified` exception (`revenuecatManifest.uncovered`, human decision 2026-12-07, Option A)** |
| H6a | PostHog import checks, local (Checks B & C) | 6.2, 6.9 · [harness](./designs/protocol-verification-harness.md) §6.2, §9.2–9.4 | `ImportSpec`, protocol-agnostic `seed` CLI (`v2` on `render`), Check B/C runners, and constructed Check C fixtures + live-Worker parity tests done; `2026-12-07` UTC `v2` slice (9/9 UUIDs) seeded & HogQL-verified alongside `2026-12-05` `v1` (10/10). Blocked (`BLOCKED_STALE_SEED`) until `2026-12-08` UTC when Day 1 (`2026-12-05`, `v1`) closes its 48 h window (`2026-12-07` `v2` closes `2026-12-10` UTC): run live Check B (`verify posthog import --level 2`) and replace constructed Check C fixtures with real export lines |
| H9 | Seeded import on a temporary instance (Check D) | 6.9 · [harness](./designs/protocol-verification-harness.md) §9.4 | Protocol-agnostic runner (`e2e/src/import-runner.ts`), `.github/workflows/import-verify.yml`, and offline unit tests done. Blocked on human cost approval in `approvals.json` (Section 5) and `2026-12-08` UTC closed seed day for the first measured live run (runtime + cost) |
| H7 | Weekly SDK drift checker | [harness](./designs/protocol-verification-harness.md) §11 | Version check, normalized comparison engine, Format 2 snapshot builder (all protocols now on Format 2 with aligned web journey scenarios), and weekly workflow (`.github/workflows/harness-drift.yml`) done. Remaining: automated CI scratch re-recording of unpinned latest SDK versions, baseline/candidate scenario-coverage alignment check on same-pin fresh recordings, and candidate Worker row/fault replay |

What each open task has already verified: [completed-work.md §5](./completed-work.md#5-progress-detail-of-tasks-still-open-as-of-2026-12-07).

**Remaining work without a task ID**

- **Spec text for the 2026-12-08 decisions**: spec 6.2 common rule 2 still carries the caution to record retry behavior "before freezing policy"; replace it with the frozen policy. Spec 6.8 has to state the basis of the cost table. The chunk wording (6.2 rule 5) and the instance name (6.6) change with Q1 and N1.
- **v0 release (M3, after G2)**: N1 has landed; publish the `hapsu-jobs` container image and the npm `hapsu` package ([release-runbook.md](./release-runbook.md)); final check on a fresh account: `hapsu init` → 4 SDKs ingest → a signed RevenueCat delivery is stored → MCP queries → `hapsu upgrade` → `hapsu teardown`.
- **`GdprWorkflow` bounded wait** when the lease is held by an import (`lease.kind === "import"`): follow-up PR to the import track.
- **Live checks that finished tasks left for the next real run**:
  - D8: the SQL token created from the pre-filled dashboard link queries Basin SQL end to end.
  - D9: the exact error code when the hostname already has an A/AAAA record.
  - D10: the exact error payload when Zero Trust is not initialized, and the response code for an unauthenticated request under a service-token-only policy.
- **Optional**: confirm that `send()` on a deleted stream throws and the Worker answers `503`; a dry-run rehearsal of `release.yml`.

**Decided not to do now.** Do not start these without a new human decision.

- Parallelizing the Parquet footer reads in the GDPR commit (2026-12-03). Revisit only if a real workload approaches the 30-minute commit cap.
- TTL under 30 s: the exception recorded at G1 stays open and no work is scheduled (2026-12-03).
- The ingest Worker's `send()` latency (p50 about 0.7–0.8 s per stream) is accepted as is (2026-12-04).
- A scaled rerun of PoC 3 is waived (2026-12-03).
- Full-stack Terraform waits for v1 (Open Decision #14).
- Live RevenueCat webhook recording (`I10` / `H12`) is deferred for now (human decision 2026-12-07, Option A): cross-verified against official RevenueCat docs + 11 constructed Format 2 fixtures + independent Python HMAC vector, while `recorded-deliveries` stays explicitly `unverified` in `revenuecatManifest.uncovered` until a real RevenueCat project is recorded.

## 4. Order

```text
P6 (PoC 5, one week of billing) ──→ G2 (human) ──→ D5 final · publish · fresh-account check ──→ v0
I10 · M7 · D11 · M8 · X5 · Q1 · N1   not gated on G2: none of them changes a stream schema (X5 runs after the PoC 5 week)
B1 ──→ F7 ──→ I11 · I13 · I14 ──→ M9 · D13   Mixpanel adapter (not gated on G2; needed for v0)
H12 · H6a ──→ H9 · H7             verification harness (not gated on G2; H6a/H9 wait for 2026-12-08 UTC closed seed day)
```

Do not deploy other work to the PoC 5 instance while its bill reconciliation is running.

## 5. Human Action Items

| For | Action |
|---|---|
| I10 / H12 | *(Live fixture recording deferred 2026-12-07, Option A)* Optional when a real RevenueCat project is available: record live deliveries via `pnpm harness record revenuecat` to close the `unverified` `recorded-deliveries` exception (the M3 release check in Section 3 still requires a signed RevenueCat delivery unless separately waived at M3) |
| X5 | The run is approved (2026-12-08) with a $0.50 ceiling, to start after the PoC 5 week ends (2026-12-09 01:45 UTC) so nothing has to be excluded from its reconciliation. Still needed: a PostHog personal API key (environment variable only), and the instances and time windows of the live runs already made on 2026-12-04 and 12-05, so Section 7 can list them for exclusion |
| H9 | Approved on 2026-12-08 at $1 per run, for the first measured run and as the standing ceiling, to start after the PoC 5 week ends. The approval takes effect only once a person writes it into `approvals.json` in the harness state directory. Add vendor secrets / project list variable to GitHub Actions if running `import-verify.yml` in CI |
| G2 | Approve the freeze of the promoted columns and production stream schemas, and confirm the cost table's final numbers (the rest was decided on 2026-12-08, Section 2) |
| M3 | Approve publishing the `hapsu-jobs` container image, the npm `hapsu` package and the v0 release |

## 6. Open Decisions

The numbers are fixed IDs. Checkpoints and runbooks cite them as "work-plan §8 #N".

| # | Topic | Gate | Stance |
|---|---|---|---|
| 14 | Full-stack Terraform | v1 | Not in v0: provider `v5.29.0` has no Containers Application resource and `cloudflare_r2_data_catalog.maintenance_config` is read-only. Re-evaluate when both change, or when enough external requests are blocked by a mandatory Terraform policy |
| 15 | History imports from Mixpanel and Segment | — | Planned (2026-12-05), not designed or scheduled. Each needs a brief amendment (§5 lists non-PostHog backfills as a non-goal) and its own design. The verification harness already provides import cells for both; the implementing task adds its `ImportSpec` and starts seeding |

#8 and #13 were decided on 2026-12-08 (Section 2). Evidence behind each stance: [completed-work.md §6](./completed-work.md#6-decisions).

## 7. Account Resources — Do Not Touch

Last confirmed by listing the account on 2026-12-03. Entries added since then (`hapsu-seg-rx-f62435`) are recorded from their deployment and have not been re-listed. Check with `uv run --script poc/lib/provision/provision.py list`.

- **PoC 5 live instance `hapsu-p6-q1upzm`**: running and receiving traffic for the 1-week bill reconciliation. Do not modify, upgrade or delete it. The PoC 6 harness also names its instances `hapsu-p6-<6 chars>`; they are different instances.
- **PoC 1 stack `hapsu-p2-wejnc9`** (`poc/1/STACK`): bucket and tables with 100M rows, about 18 GB. Do not purge-drop `events_x6`; it shares data files with `events`.
- **H13 standing Segment webhook receiver `hapsu-seg-rx-f62435`** (`harness/services/segment/receiver/`): approved standing exception (2026-12-07) because Segment Free has no Export API or Public API to rotate webhook URLs. Lightweight serverless Worker + SQLite Durable Object (`SegmentReceiverInbox`, 24h TTL auto-pruning; $0 idle). Do not delete unless retiring Segment ingest L3.
- **For the PoC 5 bill**: exclude the usage of `hapsu-p4-d5jw20` (PoC 3 rehearsal, 2026-12-03 01:56–02:50 UTC: three Workers, Pipelines, R2 and about 24 minutes of `standard-1` container time) and `hapsu-seg-rx-f62435` (deployed 2026-12-06 15:54 UTC, negligible Worker/DO smoke requests). Any later run on the same account during the PoC 5 week has to be excluded the same way; the X5 live runs of 2026-12-04 and 12-05 are not listed yet (Section 5).

## 8. Working Notes

- **Roles**: the lead assigns tasks, merges changes to `packages/schema`, `packages/core`, and `harness/core`, reviews, and prepares gate decisions. Review by a different model than the implementer is kept.
- **Commit and push**: after review and tests pass, the lead commits and pushes at their discretion and reports afterward (user instruction, 2026-11-29). Deleting Cloudflare instances and runs that cost money still need approval first.
- **One deployment at a time**: concurrent instance deployments collide on the account.
- **Cloudflare API from Python**: `urllib` is blocked as a bot (403, code 1010). Use `curl` or Node `fetch`.
- **GitHub Actions logs**: `gh run view --log` truncates lines over 64 KiB. Fetch raw logs with `gh api repos/<owner>/<repo>/actions/jobs/<id>/logs`.
- **Nightly E2E**: the schedule starts 6 to 20 hours after its cron time. By design it does not exercise the TTL drop or the GDPR rewrite (the data is minutes old), only that both Workflows and the container start and finish.
