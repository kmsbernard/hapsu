# Work-plan migration dry run

Generated from `docs/work-plan.md` by `pnpm harness issues migrate --out docs/designs/work-plan-migration-dry-run.md`.

This file is a plan. The command that writes it does not create, edit, or close a GitHub issue, label, or milestone.

Pass 1 bodies use `Blocked by row:<id>`. Pass 2, under `--apply`, rewrites each of those lines to `Blocked by #<number>` after the marker map exists. Issue numbers in the TSV are empty because this dry run does not read GitHub. The action column is `create` for every row for the same reason.

## Summary

| | Count |
|---|---:|
| Core issues | 55 |
| Core tasks | 46 |
| Core decisions | 8 |
| Core defects | 1 |
| `found` on those issues | 6 |
| New issues (20, D15, LC1–LC5) | 7 |
| Total issues | 62 |
| Core tasks done | 9 |
| Core tasks in progress | 3 |
| Core tasks planned | 12 |
| Core tasks open, no status label | 22 |
| Core decisions undecided | 3 |
| Core decisions planned | 1 |
| Core decisions done | 3 |
| Core decisions dropped | 1 |
| Milestones | 5 |
| Labels | 25 |
| Untagged rows | 19 |
| Dependency edges | 31 |
| Cycles | 0 |
| Unresolved references | 0 |

Core task status follows the current file. A cell whose whole text is `done` is `status:done` and the issue is closed. That is 9 done, 3 in progress, 12 planned, and 22 open with no status label. H17 and P6 are both done. The design's 7 done and 13 planned described the file before H17's status cell changed. Kind counts: 46 tasks, 8 decisions, 1 defect, `found` on 6, plus 7 new ids. R6 is the open task added for the spec 6.8 regression tests. The design's 45 tasks and 54 core issues described the file before that row.

## Labels to create

- `status:pending`
- `status:in-progress`
- `status:done`
- `status:blocked`
- `status:dropped`
- `status:planned`
- `status:undecided`
- `kind:task`
- `kind:decision`
- `kind:defect`
- `found`
- `area:6.2`
- `area:6.3`
- `area:6.5`
- `area:6.6`
- `area:6.7`
- `area:6.8`
- `area:6.9`
- `area:5`
- `area:harness`
- `owner:maintainer`
- `owner:pm-agent`
- `owner:implementer-agent`
- `owner:reviewer-agent`
- `gate`

## Milestones to create

| Milestone | State | Source | Description |
|---|---|---:|---|
| M1 | closed | 10 | G1 approved with exceptions on 2026-12-03 (Checkpoint 2) |
| M2 | open | 11 | PoC 5 (P6) is done (PASS). Then **G2** (maintainer) |
| G2 | open | 170 | Approve the freeze of the promoted columns and production stream schemas, and confirm the cost table's final numbers (the rest was decided on 2026-12-08, Section 2) |
| M3 | open | 12 | Gated on G2. Its tasks that do not depend on G2 are under way (Section 3). Human approval to publish |
| v1 | open | 179 | Decision 14. Full-stack Terraform is not in v0. |

M1, M2, and M3 are the phase rows. They are milestones, not issues. P6 is the task on M2. The G2 issue is on the G2 milestone. The M3 issue is on the M3 milestone. Decision 14 is on v1. Every other issue has no milestone.

## Untagged dispositions

| Line | Item | Disposition | Target | Reason |
|---:|---|---|---|---|
| 72 | Spec text for the 2026-12-08 decisions | fold | N1 | The spec text is already written. The instance-name remainder is N1. |
| 73 | v0 release | issue | M3 | Already the M3 issue in the core 55. The bullet is that issue's task. |
| 75–89 | 15 v0 source lines | fold | release-runbook | A product list. It stays in the release runbook and is not an issue. |
| 91 | mp_lib classification | fold | I11 | I11 · I13 · I14 do this. There is no separate sender. |
| 92 | Group actors of the same text | issue | 20 | Still actionable. 20 is the next free decision number. I11 is blocked by 20. |
| 93 | Shared anonymous id | issue | gdpr-erasure-of-a-shared-anonymous-id-depends-on-the-order-of-the-requests | Already the found defect in the core 55. The marker is the G-12 slug. |
| 94 | GdprWorkflow bounded wait | issue | D15 | Actionable follow-up. The checker does not treat this bullet as Found. |
| 96 | Identity merge on live Basin SQL | issue | LC1 | Actionable live check a finished task left for the next real run. |
| 97 | D8 SQL token on the real endpoint | issue | LC2 | Actionable live check a finished task left for the next real run. |
| 98 | D9 hostname error | issue | LC3 | Actionable live check a finished task left for the next real run. |
| 99 | D10 Zero Trust service token | issue | LC4 | Actionable live check a finished task left for the next real run. |
| 100 | H6a v2 seed re-verify | issue | LC5 | Actionable live check a finished task left for the next real run. |
| 101 | Optional send() and release dry-run | drop | — | Not actionable until someone schedules it. |
| 103 | Superseded amendment-15 paragraph | fold | I10 · H12 | It restates I10 and H12. |
| 107 | Parquet footer parallel | drop | — | Decided not to do. |
| 108 | TTL under 30s | drop | — | Decided not to do. |
| 109 | send() latency | drop | — | Decided not to do. |
| 110 | PoC 3 scaled rerun | drop | — | Waived. |
| 111 | Terraform | fold | 14 | The same decision as #14, which is status:dropped. |

The Live checks bullet is a group heading and is not a row in this table. Its children are LC1–LC5.

## Dependencies

### Cycles

None.

### Unresolved references

None.

### Edges

Arrow direction in the diagram is blocker to blocked. `P6 --> G2` means P6 blocks G2. P6 is closed (`status:done`) and the edge stays. Pass 1 writes `Blocked by row:P6` on G2. Pass 2 writes `Blocked by #<number>` of that closed issue.

```mermaid
flowchart LR
  H14["H14"]
  B5["B5"]
  G2["G2"]
  D5["D5"]
  P6["P6"]
  H16["H16"]
  H12["H12"]
  H18["H18"]
  H17["H17"]
  H19["H19"]
  H20["H20"]
  H21["H21"]
  H22["H22"]
  H23["H23"]
  H24["H24"]
  H25["H25"]
  H27["H27"]
  H28["H28"]
  H26["H26"]
  F7["F7"]
  I11["I11"]
  d20["20"]
  I15["I15"]
  M3["M3"]
  M9["M9"]
  H14 --> B5
  G2 --> D5
  P6 --> D5
  P6 --> G2
  H16 --> H12
  H16 --> H18
  H17 --> H19
  H18 --> H19
  H16 --> H20
  H18 --> H20
  H18 --> H21
  H22 --> H23
  H18 --> H24
  H20 --> H24
  H21 --> H24
  H22 --> H24
  H24 --> H25
  H25 --> H27
  H20 --> H28
  H26 --> H28
  F7 --> I11
  H17 --> I11
  H19 --> I11
  H20 --> I11
  H21 --> I11
  d20 --> I11
  B5 --> I15
  H14 --> I15
  G2 --> M3
  F7 --> M9
  I11 --> M9
```

| Blocked | Blocker |
|---|---|
| B5 | H14 |
| D5 | G2 |
| D5 | P6 |
| G2 | P6 |
| H12 | H16 |
| H18 | H16 |
| H19 | H17 |
| H19 | H18 |
| H20 | H16 |
| H20 | H18 |
| H21 | H18 |
| H23 | H22 |
| H24 | H18 |
| H24 | H20 |
| H24 | H21 |
| H24 | H22 |
| H25 | H24 |
| H27 | H25 |
| H28 | H20 |
| H28 | H26 |
| I11 | F7 |
| I11 | H17 |
| I11 | H19 |
| I11 | H20 |
| I11 | H21 |
| I11 | 20 |
| I15 | B5 |
| I15 | H14 |
| M3 | G2 |
| M9 | F7 |
| M9 | I11 |

```text
edge	B5	H14
edge	D5	G2
edge	D5	P6
edge	G2	P6
edge	H12	H16
edge	H18	H16
edge	H19	H17
edge	H19	H18
edge	H20	H16
edge	H20	H18
edge	H21	H18
edge	H23	H22
edge	H24	H18
edge	H24	H20
edge	H24	H21
edge	H24	H22
edge	H25	H24
edge	H27	H25
edge	H28	H20
edge	H28	H26
edge	I11	F7
edge	I11	H17
edge	I11	H19
edge	I11	H20
edge	I11	H21
edge	I11	20
edge	I15	B5
edge	I15	H14
edge	M3	G2
edge	M9	F7
edge	M9	I11
```

## Spec 6.8 waiver expiry

Read from `docs/spec-waivers.json`. The three 6.8 entries were renewed onto R6. `packages/checks/src/spec-trace.ts` is unchanged.

| Waiver | Task | Expires when |
|---|---|---|
| `6.8.cost` | R6 | task_done R6 |
| `6.8.day0` | R6 | task_done R6 |
| `6.8.pocs` | R6 | task_done R6 |

`readTaskRow` in `packages/checks/src/spec-trace.ts` marks a task done when another cell is exactly `done`. `taskMarkedDone` is true only for that result. `conditionHolds` is what `loadAudit` uses. `packages/checks/test/spec-trace.test.ts` fails when a waiver's condition is already true.

The planned P6 issue is `done` and closed. P6's Remaining cell is exactly `done`, so `readTaskRow` returns done for P6. These three waivers no longer expire on P6.

They expire on `task_done` R6. The planned R6 issue is `open` and open, with no status label. R6's row has no cell that is exactly `done`, so `readTaskRow` returns open and `conditionHolds` is false. `packages/checks/test/spec-trace.test.ts` stays green. The waivers expire when R6 gains a cell that is exactly `done`.

The reader-switch pull request is the later change that makes `loadAudit` read the committed issue snapshot instead of `docs/work-plan.md` (`docs/designs/work-plan-to-issues.md`). After that switch, a snapshot status of `done` on R6 is the same expiry. P6 staying `done` does not expire these waivers.

## Protected names

Section 7 is not issues. These names are the snapshot's `protectedNames` list, compared with the code list. They are already in the work plan.

- `hapsu-p2-wejnc9`
- `hapsu-p6-q1upzm`
- `hapsu-seg-rx-f62435`

## Planned issues

### G2: Freeze Production Stream Schemas

- Source: `docs/work-plan.md:18` (§2)
- Kind: task
- State: open
- Status label: (none)
- Milestone: G2
- Labels: `kind:task`, `owner:maintainer`, `gate`
- Blocked by: P6
- Markers: `<!-- hapsu-row: G2 -->`

Body summary:

- **Task.** **Decided ahead of the gate (human, 2026-12-08).** The evidence for these did not depend on the rest of PoC 5. - **Error responses** (Open Decisions #8 and #13): keep 401 for revoked or unregistered write keys. Keep 429 quota_exceeded with Retry-After capped at 60 s, and document what each SDK does with it. - **Default byte quota**: 100 GB/day and 12 GB/hour stay (about $6/day worst case). Isolates reserve in proportion to what they spend (64 KB first, doubling), up to a chunk of min(QUOTA_CHUNK_BYTES, hourly /…
- **Approval.** Approve the freeze of the promoted columns and production stream schemas, and confirm the cost table's final numbers (the rest was decided on 2026-12-08, Section 2)
- **Blocked by.** `row:P6`

### #8: Keep 401 for revoked or unregistered write keys

- Source: `docs/work-plan.md:22` (§2)
- Kind: decision
- State: closed
- Status label: `status:done`
- Milestone: (none)
- Labels: `status:done`, `kind:decision`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: 8 -->`

Body summary:

- **Decision.** **Error responses** (Open Decisions #8 and #13): keep 401 for revoked or unregistered write keys. #8 and #13 were decided on 2026-12-08 (Section 2). Evidence behind each stance: completed-work.md §6.
- **Date.** 2026-12-08
- **Approver role.** maintainer
- **Gate.** (empty)
- **Stance.** decided

### #13: Keep 429 quota_exceeded with Retry-After capped at 60 s

- Source: `docs/work-plan.md:22` (§2)
- Kind: decision
- State: closed
- Status label: `status:done`
- Milestone: (none)
- Labels: `status:done`, `kind:decision`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: 13 -->`

Body summary:

- **Decision.** Keep 429 quota_exceeded with Retry-After capped at 60 s, and document what each SDK does with it. #8 and #13 were decided on 2026-12-08 (Section 2). Evidence behind each stance: completed-work.md §6.
- **Date.** 2026-12-08
- **Approver role.** maintainer
- **Gate.** (empty)
- **Stance.** decided

### P6: PoC 5: live traffic from four SDKs, retries, promoted-column fill rates, leaked-key quota attack, 1-week bill reconciliation (poc/5/report.md). PASS across all 7 criteria on hapsu-p6-q1upzm (2026-12-02 01:45 UTC → 12-09 01:45 UTC; decision evidence in…

- Source: `docs/work-plan.md:45` (§3 open tasks)
- Kind: task
- State: closed
- Status label: `status:done`
- Milestone: M2
- Labels: `status:done`, `kind:task`, `area:6.8`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: P6 -->`

Body summary:

- **Task.** **PoC 5**: live traffic from four SDKs, retries, promoted-column fill rates, leaked-key quota attack, 1-week bill reconciliation (poc/5/report.md). PASS across all 7 criteria on hapsu-p6-q1upzm (2026-12-02 01:45 UTC → 12-09 01:45 UTC; decision evidence in Section 2). Torn down in 63.91 s (0 leftovers, 0 DO namespaces); offline selftest.test.ts 10/10 PASS. The committed report is unchanged. The harness reads the Format 2 fixture directories so that self-test runs. #8 merged as fab23a80.
- **Remaining.** done

### R6: Spec 6.8 regression tests: add a regression test for spec 6.8.cost against poc/5/report.json (the 10M / 50M / 100M dollar table), a regression test for spec 6.8.day0 against docs/day0-smoke-report.json (the nine Day 0 checks), and a regression test…

- Source: `docs/work-plan.md:46` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:6.8`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: R6 -->`

Body summary:

- **Task.** **Spec 6.8 regression tests**: add a regression test for spec 6.8.cost against poc/5/report.json (the 10M / 50M / 100M dollar table), a regression test for spec 6.8.day0 against docs/day0-smoke-report.json (the nine Day 0 checks), and a regression test for spec 6.8.pocs against poc/5/report.json (the PoC 1–5 pass criteria). Each test asserts that table. poc/5/test/selftest.test.ts does not.
- **Remaining.** Not started

### N1: One instance name form, hapsu-<label>

- Source: `docs/work-plan.md:47` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:6.6`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: N1 -->`

Body summary:

- **Task.** One instance name form, hapsu-<label>
- **Remaining.** Human decision 2026-12-08: every instance is named hapsu-<label>, and a disposable instance puts a random string in its label. **Until this task lands, the current rule (hapsu-<label>-<6 chars>, AGENTS.md) stays in force.** Design: ownership by exact name instead of by prefix, an instance marker in the bucket and on the Workers in place of the name shape, a refusal when init --label hits an existing instance, and --disposable for automated runs. The human approved it and answered its four choices on 2026-12-08…

### F7: Mixpanel: sourceprotocol = 'mixpanel'

- Source: `docs/work-plan.md:48` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:6.3`, `owner:implementer-agent`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: F7 -->`

Body summary:

- **Task.** Mixpanel: source_protocol = 'mixpanel'
- **Remaining.** The spec text is written (B1, 2026-12-09). Add the value to both table files, add the Mixpanel source to the context paths and column descriptions the 6.3 Mixpanel table names (no new path), pnpm generate, and verify both generated stream schemas stay byte-identical. The value cannot land alone: the two exhaustive source_protocol switches in packages/core/src/identity-edges.ts stop compiling until they have a mixpanel case (the 6.3 edge rules, with tests that derive each edge from a stored row), and a context…

### I11 · I13 · I14: Mixpanel: shell changes, adapter, auxiliary routes

- Source: `docs/work-plan.md:49` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:6.2`, `area:6.3`
- Blocked by: F7, H17, H19, H20, H21, 20
- Markers: `<!-- hapsu-row: I11 -->`, `<!-- hapsu-row: I13 -->`, `<!-- hapsu-row: I14 -->`

Body summary:

- **Task.** Mixpanel: shell changes, adapter, auxiliary routes
- **Remaining.** After F7. Per-route error bodies, the unknown-token answer, 200 with status: 0 for a body that cannot be decoded, and a success body that depends on verbose (the route's success() needs the request); the recorders' stub answers 1 to a request without verbose=1, which needs a request-aware stub lookup (findStubResponse in harness/core/fixture.ts sees only method and path; both harness/cli/recorder-proxy.ts and poc/5/rn-recorder/recorder/upstream.ts call it), and on the Worker the parsed payload has to carry the…
- **Blocked by.** `row:F7`, `row:H17`, `row:H19`, `row:H20`, `row:H21`, `row:20`

### M9 · D13: Mixpanel: getschema guide topic and SDK setup guide

- Source: `docs/work-plan.md:50` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:6.5`, `area:6.7`
- Blocked by: F7, I11
- Markers: `<!-- hapsu-row: M9 -->`, `<!-- hapsu-row: D13 -->`

Body summary:

- **Task.** Mixpanel: get_schema guide topic and SDK setup guide
- **Remaining.** After F7 (M9) and I13 (D13). D13 also says what a prolonged 429 does to the Python SDK: it waits out each Retry-After for 5 attempts (measured: 4 s at Retry-After: 1), so a synchronous Consumer call can block for minutes at the quota's 60 s cap (extrapolated, not measured)
- **Blocked by.** `row:F7`, `row:I11`

### B6: Segment context.traits: repeated context.traits is always dropped, with no setting

- Source: `docs/work-plan.md:51` (§3 open tasks)
- Kind: task
- State: closed
- Status label: `status:done`
- Milestone: (none)
- Labels: `status:done`, `kind:task`, `area:6.2`, `area:6.3`, `area:6.7`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: B6 -->`

Body summary:

- **Task.** **Segment context.traits**: repeated context.traits is always dropped, with no setting
- **Remaining.** done

### B5: PostHog Capture v1: spec amendment

- Source: `docs/work-plan.md:52` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:6.2`, `area:6.3`, `owner:implementer-agent`
- Blocked by: H14
- Markers: `<!-- hapsu-row: B5 -->`

Body summary:

- **Task.** **PostHog Capture v1**: spec amendment
- **Remaining.** In v0 by human decision 2026-12-09 (brief amendment 12); it was deferred before. posthog 8.15.0 and posthog-node 6.8.2 were run against a local stub on 2026-12-09: both post only to /i/v1/analytics/events with Authorization: Bearer <key> and a body of created_at + batch, and the Worker has no such route, so every event from a current install is answered 404. posthog-react-native 5.x and the current iOS, Android, Flutter and Go SDKs are reported to do the same, from their source only. Write into spec 6.2 the route,…
- **Blocked by.** `row:H14`

### H14: Capture v1 recordings

- Source: `docs/work-plan.md:53` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:6.2`, `area:harness`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: H14 -->`

Body summary:

- **Task.** Capture v1 recordings
- **Remaining.** With B5. Add the v1 senders (posthog 8.x, posthog-node, posthog-react-native 5.x) to the PostHog manifest and record payloads and faults against the stub; RN runs on the Mac agent (simulator or emulator). These recordings are what B5 is written from

### I15: Capture v1 route and adapter

- Source: `docs/work-plan.md:54` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:6.2`, `area:6.3`
- Blocked by: B5, H14
- Markers: `<!-- hapsu-row: I15 -->`

Body summary:

- **Task.** Capture v1 route and adapter
- **Remaining.** After B5 and H14. POST /i/v1/analytics/events on the PostHog adapter with row-by-row tests of the amended mapping and replay of the H14 recordings in every-commit CI; then update the pins in docs/guides/sdks.md and spec 6.2, and add a Capture v1 renderer to the analysis quality check (H15)
- **Blocked by.** `row:B5`, `row:H14`

### M10: Quarantined and discarded events are visible to the operator

- Source: `docs/work-plan.md:55` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `found`, `area:6.2`, `area:6.5`, `owner:implementer-agent`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: M10 -->`

Body summary:

- **Task.** **Quarantined and discarded events are visible to the operator**
- **Remaining.** Found 2026-12-09: an event the Worker quarantines is answered 200, is not stored, and is counted only in Workers Logs; apps/mcp/src does not mention quarantine, so neither the SDK nor an agent can tell that a class of events (no actor, an ID over 200 characters, properties over 256 KB, a distinct_id property that disagrees with the top level) is missing. Decide where the counts live so get_status can report them per reason and day without giving hapsu-ingest a storage token, amend spec 6.5, implement. Lead for the…

### D14: SQL guide and getschema: two wrong recipes and four missing ones

- Source: `docs/work-plan.md:56` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `found`, `area:6.5`, `area:6.7`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: D14 -->`

Body summary:

- **Task.** SQL guide and get_schema: two wrong recipes and four missing ones
- **Remaining.** Found 2026-12-09 by the analysis quality check. (1) "Latest user traits per user" (docs/guides/sql-guide.md, and the same template in get_schema if it has one) answers "users on plan X" wrongly: it takes the latest row that has any traits, and a later identify without that key (every login sends one) hides it. Measured on the simulated app: 42 instead of 70 for both protocols; choosing the latest row in which the key is set gives 70. Rewrite it per key and on merged persons, and say what $set_once and $unset (left…

### H15: Analysis quality check (pnpm harness quality, README)

- Source: `docs/work-plan.md:57` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:6.2`, `area:6.3`, `area:6.5`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: H15 -->`

Body summary:

- **Task.** **Analysis quality check** (pnpm harness quality, README)
- **Remaining.** Built 2026-12-09: a simulated app rendered as Segment and PostHog SDK traffic, replayed through the real Worker, 11 row checks in every-commit CI and 21 product questions answered with the guide's SQL on DuckDB (39 pass, 3 known gap: D14), also run in CI. Reviewed once by another model, whose findings are applied (the main one: the PostHog web renderer sent the previous page as referrer and hid the second wrong recipe of D14). Not merged yet. Remaining: the two situations the scenario leaves out (a phone handed…

### D5: Official docs in docs/guides/ and README.md

- Source: `docs/work-plan.md:58` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:6.7`
- Blocked by: G2, P6
- Markers: `<!-- hapsu-row: D5 -->`

Body summary:

- **Task.** Official docs in docs/guides/ and README.md
- **Remaining.** Drafts are written. Resolve the remaining TODO(G2) and TODO(M3) markers once PoC 5, G2 and M3 supply the values. Written from the 2026-12-08 decisions: the frozen 401 and 429 quota_exceeded policy (spec 6.2, docs/guides/sdks.md, docs/guides/costs-and-quotas.md; PostHog RN and Python discard a prolonged 429 after 4 attempts) and the statement that the cost table's amounts are list prices on measured inputs (spec 6.8, docs/guides/costs-and-quotas.md, README.md). Still open under those markers: promoted columns,…
- **Blocked by.** `row:G2`, `row:P6`

### I10: RevenueCat adapter (POST /webhooks/revenuecat)

- Source: `docs/work-plan.md:59` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:6.2`, `area:6.3`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: I10 -->`

Body summary:

- **Task.** RevenueCat adapter (POST /webhooks/revenuecat)
- **Remaining.** Implemented, 66 unit/Worker tests (incl. independent Python reference HMAC vector), and cross-checked on 2026-12-07 against official RevenueCat docs (webhooks.md, sample-events.md, event-types-and-fields.md, posthog.md, customer-attributes.md). **Live delivery recording (level 2) is in scope on a throwaway RevenueCat project (brief amendment 15; this supersedes the 2026-12-07 Option A deferral for recording).** The PM approves creating the project, opening a tunnel, and vendor cost while the hapsu total stays at…
- **Approval.** Live deliveries are in scope on a throwaway RevenueCat project (brief amendment 15; this supersedes the 2026-12-07 Option A deferral for recording). Start with the dashboard control that sends a test event; a sandbox purchase comes later. The PM approves creating the project, opening a tunnel, and vendor cost while the hapsu total stays at or under $100/month; above that, the maintainer approves first. The account is believed to be on Pro; that is not verified. recorded-deliveries stays unverified until the recording…

### M7: getschema RevenueCat revenue guide

- Source: `docs/work-plan.md:60` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:6.5`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: M7 -->`

Body summary:

- **Task.** get_schema RevenueCat revenue guide
- **Remaining.** Guide, SQL templates and golden tests are done. Run both templates on live Basin SQL against a refund (negative price), a trial (price: 0) and a whole-number price, to confirm json_get_float

### D11: hapsu webhook add revenuecat

- Source: `docs/work-plan.md:61` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:6.6`, `area:6.7`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: D11 -->`

Body summary:

- **Task.** hapsu webhook add revenuecat
- **Remaining.** CLI, tests and docs are done. On a temporary instance, verify that hapsu upgrade leaves INGEST_WEBHOOK_REVENUECAT intact

### M8: MCP Apps: viewer and 4 UI-bound tools

- Source: `docs/work-plan.md:62` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:5`, `area:6.5`, `area:6.6`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: M8 -->`

Body summary:

- **Task.** MCP Apps: viewer and 4 UI-bound tools
- **Remaining.** Verified over Bearer on a live instance and in a claude.ai web connector. Open: the OAuth path for web connectors through Cloudflare Access (Managed OAuth / MCP portal on a custom domain), including whether the portal passes _meta and resources/read through. Claude Desktop has not been tried separately

### X5: PostHog import rehearsal (poc/6/), the gate of §6.9

- Source: `docs/work-plan.md:63` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:6.9`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: X5 -->`

Body summary:

- **Task.** **PostHog import rehearsal** (poc/6/), the gate of §6.9
- **Remaining.** The harness runs the remote-only CLI since d086537 (2026-12-05, offline self-test 16/16). Live runs made while building it (2026-12-04 and 12-05) produced no committed report. Remaining (Step 6 of remote-posthog-import.md): import the last 365 days of a real PostHog project into a temporary instance that also receives live traffic (estimated under $0.50, needs approval) and report the five checks. Use the result to fix the default of --export-lookback-days
- **Approval.** The run is approved (2026-12-08) with a $0.50 ceiling, to start after the PoC 5 week ends (2026-12-09 01:45 UTC) so nothing has to be excluded from its reconciliation. Still needed: a PostHog personal API key (environment variable only), and the instances and time windows of the live runs already made on 2026-12-04 and 12-05, so Section 7 can list them for exclusion

### H12: RevenueCat on the verification harness

- Source: `docs/work-plan.md:64` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:6.2`, `area:harness`
- Blocked by: H16
- Markers: `<!-- hapsu-row: H12 -->`

Body summary:

- **Task.** RevenueCat on the verification harness
- **Remaining.** Manifest, signed renderer, 11 constructed Format 2 fixtures (+ golden rows covering TEST, INITIAL_PURCHASE, RENEWAL, trial start/convert/cancel, refund CANCELLATION, TRANSFER, PURCHASE_REDEEMED, INVOICE_ISSUANCE, unknown type), and local webhook recorder done. **Live delivery recording (level 2) is in scope on a throwaway RevenueCat project (brief amendment 15; this supersedes the 2026-12-07 Option A deferral for recording).** recorded-deliveries stays an unverified exception in revenuecatManifest.uncovered until…
- **Approval.** Live deliveries are in scope on a throwaway RevenueCat project (brief amendment 15; this supersedes the 2026-12-07 Option A deferral for recording). Start with the dashboard control that sends a test event; a sandbox purchase comes later. The PM approves creating the project, opening a tunnel, and vendor cost while the hapsu total stays at or under $100/month; above that, the maintainer approves first. The account is believed to be on Pro; that is not verified. recorded-deliveries stays unverified until the recording…
- **Blocked by.** `row:H16`

### H9: Seeded import on a temporary instance (Check D)

- Source: `docs/work-plan.md:65` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:6.9`, `area:harness`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: H9 -->`

Body summary:

- **Task.** Seeded import on a temporary instance (Check D)
- **Remaining.** Protocol-agnostic runner (e2e/src/import-runner.ts), .github/workflows/import-verify.yml, and offline unit tests done; closed seed day 2026-12-05 (v1) is verified via H6a Check B. Blocked on writing the approved ceiling into approvals.json (Section 5) and waiting for the PoC 5 week to end (2026-12-09 01:45 UTC) for the first measured live run (runtime + cost)
- **Approval.** Approved on 2026-12-08 at $1 per run, for the first measured run and as the standing ceiling, to start after the PoC 5 week ends. The approval takes effect only once a person writes it into approvals.json in the harness state directory. Add vendor secrets and the project list, approval, and seed ledger (HARNESS_PROJECTS_JSON, HARNESS_APPROVALS_JSON, HARNESS_SEED_LEDGER_JSON) as GitHub Actions repository secrets, not variables, if running import-verify.yml in CI

### H7: Weekly SDK drift checker

- Source: `docs/work-plan.md:66` (§3 open tasks)
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`, `area:harness`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: H7 -->`

Body summary:

- **Task.** Weekly SDK drift checker
- **Remaining.** Version check, normalized comparison engine, Format 2 snapshot builder (all protocols now on Format 2 with aligned web journey scenarios), and weekly workflow (.github/workflows/harness-drift.yml) done. Remaining: for web and Python, automated CI scratch re-recording of unpinned latest SDK versions; for React Native, a candidate comparison from the Mac instead of stopping at NATIVE_UPDATE_DUE (brief amendment 15). The weekly CI schedule stays version-only. The Mac records a candidate when that job reports a new…

### #20: Mixpanel group actors and accounts of the same text

- Source: `docs/work-plan.md:92` (§2.7), new id
- Kind: decision
- State: open
- Status label: `status:undecided`
- Milestone: (none)
- Labels: `status:undecided`, `kind:decision`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: 20 -->`

Body summary:

- **Decision.** **Mixpanel group actors and accounts of the same text** (spec 6.3, before the adapter is enabled): the GDPR event predicate, the resolve_identity timeline and active_users select by distinct_id alone, so a /groups row's made-up actor and an account spelled the same are one ID to them. Decide the rule (by source_protocol and event_kind) and test it. The PostHog Python SDK's $<type>_<key> group actor has the same exposure today.
- **Date.** (empty)
- **Approver role.** (empty)
- **Gate.** (empty)
- **Stance.** undecided

### gdpr-erasure-of-a-shared-anonymous-id-depends-on-the-order-of-the-requests: GDPR erasure of a shared anonymous ID depends on the order of the requests

- Source: `docs/work-plan.md:93` (§3 found bullet)
- Kind: defect
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:defect`, `found`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: gdpr-erasure-of-a-shared-anonymous-id-depends-on-the-order-of-the-requests -->`

Body summary:

- **Task.** **GDPR erasure of a shared anonymous ID depends on the order of the requests** (found in the second B1 review, 2026-12-09; on main too): with d → A then d → B, erasing A first leaves a tombstone and keeps d's user_id IS NULL events for good, while erasing B first deletes B's edge without a trace, so a later erasure of A finds d solely A's and deletes them. Likewise an ID carried from an earlier batch whose edges are gone, and which a new account links before the open partition closes, is neither deleted nor…

### D15: GdprWorkflow bounded wait

- Source: `docs/work-plan.md:94` (§2.7), new id
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: D15 -->`

Body summary:

- **Task.** **GdprWorkflow bounded wait** when the lease is held by an import (lease.kind === "import"): follow-up PR to the import track.

### LC1: Identity merge on live Basin SQL

- Source: `docs/work-plan.md:96` (§2.7), new id
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: LC1 -->`

Body summary:

- **Task.** The identity merge queries whose cycle check changed on 2026-12-09 (firstEdgeCte, resolve_identity, the get_schema examples) have run on local SQLite only; run each once on live Basin SQL.

### LC2: D8 SQL token on the real endpoint

- Source: `docs/work-plan.md:97` (§2.7), new id
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: LC2 -->`

Body summary:

- **Task.** D8: the SQL token created from the pre-filled dashboard link queries Basin SQL end to end.

### LC3: D9 hostname error

- Source: `docs/work-plan.md:98` (§2.7), new id
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: LC3 -->`

Body summary:

- **Task.** D9: the exact error code when the hostname already has an A/AAAA record.

### LC4: D10 Zero Trust service token

- Source: `docs/work-plan.md:99` (§2.7), new id
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: LC4 -->`

Body summary:

- **Task.** D10: the exact error payload when Zero Trust is not initialized, and the response code for an unauthenticated request under a service-token-only policy.

### LC5: H6a v2 seed re-verify

- Source: `docs/work-plan.md:100` (§2.7), new id
- Kind: task
- State: open
- Status label: (none)
- Milestone: (none)
- Labels: `kind:task`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: LC5 -->`

Body summary:

- **Task.** H6a: once the 2026-12-07 (v2) seeded day closes on 2026-12-10 UTC, re-run pnpm harness verify posthog import --level 2 to verify v2 live and replace the remaining constructed fixtures/posthog/export/v2/2026-12-05.jsonl with real v2/2026-12-07.jsonl export lines.

### H16: Mac agent kit: runbooks for the recording agent, the prompts handed to it, and a read-only environment check that prints a JSON report of the machine checks and changes nothing. The runbooks and the check landed in PR #19. The first Mac run still…

- Source: `docs/work-plan.md:119` (H16–H28)
- Kind: task
- State: open
- Status label: `status:planned`
- Milestone: (none)
- Labels: `status:planned`, `kind:task`, `owner:implementer-agent`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: H16 -->`

Body summary:

- **Scope.** Mac agent kit: runbooks for the recording agent, the prompts handed to it, and a read-only environment check that prints a JSON report of the machine checks and changes nothing. The runbooks and the check landed in PR #19. The first Mac run still waits on the PM's approval of the tools and the command allowlist
- **Gate.** PM approves the Mac tools and the command allowlist before the first Mac run (brief amendment 15). The merge of the kit is a separate step

### H17: Request-aware stub and response-body control on the harness/core contract. StubMatch on StubResponse is data-only (query, form, headers). findStubResponseFor in harness/core/fixture.ts returns the first entry whose method, path, and match all hold.…

- Source: `docs/work-plan.md:120` (H16–H28)
- Kind: task
- State: closed
- Status label: `status:done`
- Milestone: (none)
- Labels: `status:done`, `kind:task`, `owner:implementer-agent`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: H17 -->`

Body summary:

- **Scope.** Request-aware stub and response-body control on the harness/core contract. StubMatch on StubResponse is data-only (query, form, headers). findStubResponseFor in harness/core/fixture.ts returns the first entry whose method, path, and match all hold. findStubResponse stays a three-argument wrapper and ignores match, so the first method-and-path entry is unchanged. Mixpanel POST /track, /engage, and /groups (with and without a trailing slash) answer {"status": 1, "error": null} when verbose=1 is in the query or the…
- **Gate.** PM reviews and merges the contract change (brief amendment 15)

### H18: Segment and PostHog React Native scenario steps gain step markers, and an in-app driver covers those actions as well as Mixpanel, behind an environment flag, while the existing Mixpanel drive flag keeps working. The check is static; a Mac run is…

- Source: `docs/work-plan.md:121` (H16–H28)
- Kind: task
- State: open
- Status label: `status:planned`
- Milestone: (none)
- Labels: `status:planned`, `kind:task`, `owner:implementer-agent`
- Blocked by: H16
- Markers: `<!-- hapsu-row: H18 -->`

Body summary:

- **Scope.** Segment and PostHog React Native scenario steps gain step markers, and an in-app driver covers those actions as well as Mixpanel, behind an environment flag, while the existing Mixpanel drive flag keeps working. The check is static; a Mac run is what shows the markers on the wire
- **Gate.** PM reviews and merges (brief amendment 15)
- **Blocked by.** `row:H16`

### H19: The RN recorder adopts the request-aware stub (findStubResponseFor), and gains Mixpanel scenarios for status 0, verbose, and a resent record, on iOS, Android, and JS mode. The proxy planned step already waits delayMs (H17). The resent-record delay…

- Source: `docs/work-plan.md:122` (H16–H28)
- Kind: task
- State: open
- Status label: `status:planned`
- Milestone: (none)
- Labels: `status:planned`, `kind:task`, `owner:implementer-agent`
- Blocked by: H17, H18
- Markers: `<!-- hapsu-row: H19 -->`

Body summary:

- **Scope.** The RN recorder adopts the request-aware stub (findStubResponseFor), and gains Mixpanel scenarios for status 0, verbose, and a resent record, on iOS, Android, and JS mode. The proxy planned step already waits delayMs (H17). The resent-record delay is added on the RN recorder here if that recorder cannot already delay a response
- **Gate.** PM reviews and merges (brief amendment 15)
- **Blocked by.** `row:H17`, `row:H18`

### H20: Unattended mode on the record command. It stays planned and is not accepted by the CLI. No flag stays BLOCKEDNEEDSHUMAN. Interactive stays the attended spawn. Unattended runs the environment probe, then spawns the recorder with the in-app driver. A…

- Source: `docs/work-plan.md:123` (H16–H28)
- Kind: task
- State: open
- Status label: `status:planned`
- Milestone: (none)
- Labels: `status:planned`, `kind:task`, `owner:implementer-agent`
- Blocked by: H16, H18
- Markers: `<!-- hapsu-row: H20 -->`

Body summary:

- **Scope.** Unattended mode on the record command. It stays planned and is not accepted by the CLI. No flag stays BLOCKED_NEEDS_HUMAN. Interactive stays the attended spawn. Unattended runs the environment probe, then spawns the recorder with the in-app driver. A missing tool, or a host that is not macOS, ends BLOCKED_ENV, names the tool, and exits 2. A hung simulator ends BLOCKED_ENV through a session timeout
- **Gate.** PM reviews and merges the verdict-path change (brief amendment 15). record --unattended stays planned
- **Blocked by.** `row:H16`, `row:H18`

### H21: A generic generator writes one calls file per React Native scenario for every protocol, from the run timeline and the step markers. The Mixpanel baseline summary stays for that summary and stops being the only generator. Call files regenerated from…

- Source: `docs/work-plan.md:124` (H16–H28)
- Kind: task
- State: open
- Status label: `status:planned`
- Milestone: (none)
- Labels: `status:planned`, `kind:task`, `owner:implementer-agent`
- Blocked by: H18
- Markers: `<!-- hapsu-row: H21 -->`

Body summary:

- **Scope.** A generic generator writes one calls file per React Native scenario for every protocol, from the run timeline and the step markers. The Mixpanel baseline summary stays for that summary and stops being the only generator. Call files regenerated from the existing Mixpanel recordings must match the committed files
- **Gate.** PM reviews and merges (brief amendment 15)
- **Blocked by.** `row:H18`

### H22: Replace the archived Python captures for Segment and PostHog, and for Mixpanel Python where that archived shape is among the reencoded files, with the all-call-types journey, its call files, and goldens. Remove the replaced entries from the…

- Source: `docs/work-plan.md:125` (H16–H28)
- Kind: task
- State: open
- Status label: `status:planned`
- Milestone: (none)
- Labels: `status:planned`, `kind:task`, `owner:implementer-agent`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: H22 -->`

Body summary:

- **Scope.** Replace the archived Python captures for Segment and PostHog, and for Mixpanel Python where that archived shape is among the reencoded files, with the all-call-types journey, its call files, and goldens. Remove the replaced entries from the reencoded-wire list. No Mac
- **Gate.** PM reviews and merges (brief amendment 15)

### H23: Confirm the Segment and PostHog web drivers emit step markers, re-record the twelve web scenarios against the stub, and commit the web call files

- Source: `docs/work-plan.md:126` (H16–H28)
- Kind: task
- State: open
- Status label: `status:planned`
- Milestone: (none)
- Labels: `status:planned`, `kind:task`, `owner:implementer-agent`
- Blocked by: H22
- Markers: `<!-- hapsu-row: H23 -->`

Body summary:

- **Scope.** Confirm the Segment and PostHog web drivers emit step markers, re-record the twelve web scenarios against the stub, and commit the web call files
- **Gate.** PM reviews and merges (brief amendment 15)
- **Blocked by.** `row:H22`

### H24: Re-record PostHog React Native and Segment React Native on iOS and Android: the recorded RN scenarios that lack call files, plus the Android and iOS journeys. Regenerate call files, record any golden change with a reason, and remove the replaced…

- Source: `docs/work-plan.md:127` (H16–H28)
- Kind: task
- State: open
- Status label: `status:planned`
- Milestone: (none)
- Labels: `status:planned`, `kind:task`, `owner:implementer-agent`
- Blocked by: H18, H20, H21, H22
- Markers: `<!-- hapsu-row: H24 -->`

Body summary:

- **Scope.** Re-record PostHog React Native and Segment React Native on iOS and Android: the recorded RN scenarios that lack call files, plus the Android and iOS journeys. Regenerate call files, record any golden change with a reason, and remove the replaced entries from the reencoded-wire list
- **Gate.** PM reviews and merges (brief amendment 15). Mac recording
- **Blocked by.** `row:H18`, `row:H20`, `row:H21`, `row:H22`

### H25: Re-record the nine constructed PostHog and Segment React Native scenarios where automation can do it. A Segment legacy pin that will not build may need a second sample app on the old SDK. Constructed fixtures that are replaced are deleted in the…

- Source: `docs/work-plan.md:128` (H16–H28)
- Kind: task
- State: open
- Status label: `status:planned`
- Milestone: (none)
- Labels: `status:planned`, `kind:task`, `owner:implementer-agent`
- Blocked by: H24
- Markers: `<!-- hapsu-row: H25 -->`

Body summary:

- **Scope.** Re-record the nine constructed PostHog and Segment React Native scenarios where automation can do it. A Segment legacy pin that will not build may need a second sample app on the old SDK. Constructed fixtures that are replaced are deleted in the same change
- **Gate.** PM reviews and merges (brief amendment 15). Mac recording
- **Blocked by.** `row:H24`

### H26: When a candidate directory is supplied for a non-automated React Native sender, compare the two snapshots instead of returning NATIVEUPDATEDUE. With no candidate, keep today's verdict. If that verdict is added to the issue list, the workflow's…

- Source: `docs/work-plan.md:129` (H16–H28)
- Kind: task
- State: open
- Status label: `status:planned`
- Milestone: (none)
- Labels: `status:planned`, `kind:task`, `owner:implementer-agent`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: H26 -->`

Body summary:

- **Scope.** When a candidate directory is supplied for a non-automated React Native sender, compare the two snapshots instead of returning NATIVE_UPDATE_DUE. With no candidate, keep today's verdict. If that verdict is added to the issue list, the workflow's pinned verdict list changes in the same pull request. This is the harness side of the candidate comparison H7 still lists as remaining
- **Gate.** PM reviews and merges the verdict semantics and the issue rule (brief amendment 15)

### H27: Manifest uncovered entries for the scenarios that stay waived. Each recording waiver references a reason in harness/recording-waivers.json. A check that every constructed fixture is either listed with a reason or absent

- Source: `docs/work-plan.md:130` (H16–H28)
- Kind: task
- State: open
- Status label: `status:planned`
- Milestone: (none)
- Labels: `status:planned`, `kind:task`, `owner:implementer-agent`
- Blocked by: H25
- Markers: `<!-- hapsu-row: H27 -->`

Body summary:

- **Scope.** Manifest uncovered entries for the scenarios that stay waived. Each recording waiver references a reason in harness/recording-waivers.json. A check that every constructed fixture is either listed with a reason or absent
- **Gate.** A maintainer approves the waiver reasons and the golden-row reasons (brief amendment 15). The PM reviews and merges the pull request
- **Blocked by.** `row:H25`

### H28: A Mac script copies the sample app to a scratch directory, installs the latest published React Native SDK there, records with the unattended flag, and runs the candidate comparison. It commits nothing into fixtures. A version bump stays a separate…

- Source: `docs/work-plan.md:131` (H16–H28)
- Kind: task
- State: open
- Status label: `status:planned`
- Milestone: (none)
- Labels: `status:planned`, `kind:task`, `owner:implementer-agent`
- Blocked by: H20, H26
- Markers: `<!-- hapsu-row: H28 -->`

Body summary:

- **Scope.** A Mac script copies the sample app to a scratch directory, installs the latest published React Native SDK there, records with the unattended flag, and runs the candidate comparison. It commits nothing into fixtures. A version bump stays a separate step. The unattended flag stays planned until H20
- **Gate.** PM reviews and merges (brief amendment 15). Mac recording
- **Blocked by.** `row:H20`, `row:H26`

### G-02: Failure surfacing: ops-alert.yml opens or updates one ci-failure issue per watched workflow (CI, Nightly Staging E2E, Check D, Weekly SDK Drift Check on main) and closes it on the next success; BLOCKED counts as failure; PR #23

- Source: `docs/work-plan.md:139` (G-series)
- Kind: task
- State: closed
- Status label: `status:done`
- Milestone: (none)
- Labels: `status:done`, `kind:task`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: G-02 -->`

Body summary:

- **Task.** Failure surfacing: ops-alert.yml opens or updates one ci-failure issue per watched workflow (CI, Nightly Staging E2E, Check D, Weekly SDK Drift Check on main) and closes it on the next success; BLOCKED_* counts as failure; PR #23

### G-03: Spec IDs and the expiring waiver ledger (E1, E2). Every table and every Common rule in docs/spec 6.2–6.9 has a <!-- spec-id: --> marker. An id is the section number plus a slug (6.3.time; a Common rule is 6.2.common.2). # stays free so a later row…

- Source: `docs/work-plan.md:140` (G-series)
- Kind: task
- State: closed
- Status label: `status:done`
- Milestone: (none)
- Labels: `status:done`, `kind:task`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: G-03 -->`

Body summary:

- **Task.** Spec IDs and the expiring waiver ledger (E1, E2). Every table and every Common rule in docs/spec 6.2–6.9 has a <!-- spec-id: --> marker. An id is the section number plus a slug (6.3.time; a Common rule is 6.2.common.2). # stays free so a later row id can be <id>#<row>. packages/checks/src/spec-trace.ts fails an unmarked table or Common rule, a duplicate id, or a marker that is not the line before its table or rule. Every id is cited by a whole-line // spec: comment (# spec: in Python) or has one entry in…

### G-04: Decision-table row coverage. A row id is <spec-id>#<row>, the slug of the table's first cell (packages/checks/src/spec-trace.ts). For 6.2.webhooks, 6.3.time, 6.3.segment-posthog, 6.3.revenuecat, 6.3.revenuecat-names, and 6.9.rows, parsed doc rows…

- Source: `docs/work-plan.md:141` (G-series)
- Kind: task
- State: open
- Status label: `status:in-progress`
- Milestone: (none)
- Labels: `status:in-progress`, `kind:task`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: G-04 -->`

Body summary:

- **Task.** Decision-table row coverage. A row id is <spec-id>#<row>, the slug of the table's first cell (packages/checks/src/spec-trace.ts). For 6.2.webhooks, 6.3.time, 6.3.segment-posthog, 6.3.revenuecat, 6.3.revenuecat-names, and 6.9.rows, parsed doc rows equal the union of exercised COVERED_ROWS and docs/spec-row-waivers.json. A missing row, an orphan, a waiver that is also covered or names no row, and an expired waiver all fail packages/checks/test/row-coverage.test.ts. Mixpanel's tables, including…

### G-05: Skip and flake guard (2026-12-09, PR #20). A Vitest skip fails CI unless packages/checks/skip-allowlist.json names it (packages/checks/src/skip-guard.ts). Every test script and every test.py / test.py runs in .github/workflows/ci.yml, or is listed…

- Source: `docs/work-plan.md:142` (G-series)
- Kind: task
- State: closed
- Status label: `status:done`
- Milestone: (none)
- Labels: `status:done`, `kind:task`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: G-05 -->`

Body summary:

- **Task.** Skip and flake guard (2026-12-09, PR #20). A Vitest skip fails CI unless packages/checks/skip-allowlist.json names it (packages/checks/src/skip-guard.ts). Every test script and every test_*.py / *_test.py runs in .github/workflows/ci.yml, or is listed in packages/checks/ci-allowlist.json with a reason and expires_when (packages/checks/test/ci-coverage.test.ts). python-parity fails when GITHUB_ACTIONS is set and neither uv nor python3 can run (packages/cli/test/python-parity.test.ts); a local run without Python may…

### G-01: Workflow side of the main check backstop, merged in #27. A push to main does not cancel an in-progress CI run, because the concurrency group is the commit unless the event is a pull request. main-health runs on a push to main, after CI completes on…

- Source: `docs/work-plan.md:143` (G-series)
- Kind: task
- State: open
- Status label: `status:in-progress`
- Milestone: (none)
- Labels: `status:in-progress`, `kind:task`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: G-01 -->`

Body summary:

- **Task.** Workflow side of the main check backstop, merged in #27. A push to main does not cancel an in-progress CI run, because the concurrency group is the commit unless the event is a pull request. main-health runs on a push to main, after CI completes on main, and daily. It judges the latest 20 first-parent commits on main that are strictly newer than 0837ee055c7f42bd20fdba4c38eaee6c2a80d28c (the #27 merge, where the check started). Commits at or before that SHA are not judged: they had cancelled or missing check runs…

### G-09: Seed freshness (C4). The effective horizon is the oldest Check D age that has passed (observedHorizonDays in harness/import/seed-age.ts). The only measured read is age 3 (run 48131106549). POSTHOGSEEDHORIZONASSUMPTION is { days: 365, measured:…

- Source: `docs/work-plan.md:144` (G-series)
- Kind: task
- State: closed
- Status label: `status:done`
- Milestone: (none)
- Labels: `status:done`, `kind:task`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: G-09 -->`

Body summary:

- **Task.** Seed freshness (C4). The effective horizon is the oldest Check D age that has passed (observedHorizonDays in harness/import/seed-age.ts). The only measured read is age 3 (run 48131106549). POSTHOG_SEED_HORIZON_ASSUMPTION is { days: 365, measured: false } from free-plan retention, which is not the readableDays window; seed-age prints horizon unverified while measured is false. A measured horizon still fails at horizon − 1 day. Missing, unparseable, or mismatched ledgers stay BLOCKED_STALE_SEED. If Check D fails…

### G-12: Known-defect pins. A defect row is a table row whose cells contain Found and a YYYY-MM-DD date, or a bullet that records the finding as (found ...). Each such row has one or more entries in packages/checks/known-defects.json (kind of defect or…

- Source: `docs/work-plan.md:145` (G-series)
- Kind: task
- State: closed
- Status label: `status:done`
- Milestone: (none)
- Labels: `status:done`, `kind:task`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: G-12 -->`

Body summary:

- **Task.** Known-defect pins. A defect row is a table row whose cells contain Found and a YYYY-MM-DD date, or a bullet that records the finding as (found ...). Each such row has one or more entries in packages/checks/known-defects.json (kind of defect or undecided, plus id, row, one-line description, layer, test, and an optional one-line note). A defect entry is Vitest it.fails of the correct behavior, so the suite stays green while the assertion fails and goes red when the assertion passes and the pin is still there. An…

### G-13: Safety tests for autonomous operation. (a) apps/ingest/wrangler.jsonc has no R2 bucket binding and no R2 token secret. (b) The stream HTTP endpoint stays off: packages/cli/src/cf/init.ts passes --http-enabled false, and…

- Source: `docs/work-plan.md:146` (G-series)
- Kind: task
- State: closed
- Status label: `status:done`
- Milestone: (none)
- Labels: `status:done`, `kind:task`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: G-13 -->`

Body summary:

- **Task.** Safety tests for autonomous operation. (a) apps/ingest/wrangler.jsonc has no R2 bucket binding and no R2 token secret. (b) The stream HTTP endpoint stays off: packages/cli/src/cf/init.ts passes --http-enabled false, and poc/lib/provision/provision.py turns it on only with --http-ingest (default off). (c) hapsu teardown and the nightly and Check D fallbacks refuse a name that fails hapsu-<label>-<6 chars> or is named in section 7. The list is PROTECTED_INSTANCE_NAMES in packages/cli/src/cf/instance-guard.ts, and…

### G-07: Independent-review gate (B1, B2, B3). .github/pullrequesttemplate.md requires Summary, Spec deviations, Work-plan rows, Checks not run, and Review record, each non-empty. .github/CODEOWNERS names @kmsbernard for packages/schema/, the public…

- Source: `docs/work-plan.md:147` (G-series)
- Kind: task
- State: open
- Status label: `status:in-progress`
- Milestone: (none)
- Labels: `status:in-progress`, `kind:task`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: G-07 -->`

Body summary:

- **Task.** Independent-review gate (B1, B2, B3). .github/pull_request_template.md requires Summary, Spec deviations, Work-plan rows, Checks not run, and Review record, each non-empty. .github/CODEOWNERS names @kmsbernard for packages/schema/, the public @hapsu/core files, harness/core/, and the gate's own files (packages/checks/src/merge-gate.ts, where isContractPath, GATE_CONTRACT_FILES, and MAINTAINER_APPROVAL_PATHS are defined; .github/workflows/merge-gate.yml; .github/CODEOWNERS; and the helpers that file imports,…

### M3: v0 Release

- Source: `docs/work-plan.md:171` (§5)
- Kind: task
- State: open
- Status label: (none)
- Milestone: M3
- Labels: `kind:task`, `owner:maintainer`
- Blocked by: G2
- Markers: `<!-- hapsu-row: M3 -->`

Body summary:

- **Task.** **v0 release (M3, after G2)**: after N1 lands, publish the hapsu-jobs container image and the npm hapsu package (release-runbook.md); final check on a fresh account: hapsu init → ingest from each v0 source below, and confirm it is visible to a query → MCP queries → hapsu upgrade → hapsu teardown.
- **Approval.** Approve publishing the hapsu-jobs container image, the npm hapsu package and the v0 release
- **Blocked by.** `row:G2`

### #14: Full-stack Terraform

- Source: `docs/work-plan.md:179` (§6 decisions)
- Kind: decision
- State: closed
- Status label: `status:dropped`
- Milestone: v1
- Labels: `status:dropped`, `kind:decision`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: 14 -->`

Body summary:

- **Decision.** Full-stack Terraform Not in v0: provider v5.29.0 has no Containers Application resource and cloudflare_r2_data_catalog.maintenance_config is read-only. Re-evaluate when both change, or when enough external requests are blocked by a mandatory Terraform policy ### Folded from the work plan Full-stack Terraform waits for v1 (Open Decision #14).
- **Date.** (empty)
- **Approver role.** maintainer
- **Gate.** v1
- **Stance.** decided

### #15: History imports from Mixpanel and Segment

- Source: `docs/work-plan.md:180` (§6 decisions)
- Kind: decision
- State: open
- Status label: `status:planned`
- Milestone: (none)
- Labels: `status:planned`, `kind:decision`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: 15 -->`

Body summary:

- **Decision.** History imports from Mixpanel and Segment Planned (2026-12-05), not designed or scheduled. Each needs a brief amendment (§5 lists non-PostHog backfills as a non-goal) and its own design. The verification harness already provides import cells for both; the implementing task adds its ImportSpec and starts seeding
- **Date.** 2026-12-05
- **Approver role.** (empty)
- **Gate.** (empty)
- **Stance.** planned

### #16: Events older than 30 days sent through an SDK or the HTTP API

- Source: `docs/work-plan.md:181` (§6 decisions)
- Kind: decision
- State: open
- Status label: `status:undecided`
- Milestone: (none)
- Labels: `status:undecided`, `kind:decision`, `found`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: 16 -->`

Body summary:

- **Decision.** Events older than 30 days sent through an SDK or the HTTP API Undecided. Found 2026-12-09: such an event is answered 200 and stored at the arrival time (time_basis = 'reset_past'; original_at keeps the real time), also in a PostHog batch marked historical_migration: true. Segment's HTTP API documents timestamp as the way to import history, and PostHog has no age limit, so a user replaying history gets it all on today's date without being told. Options: keep and document it prominently; refuse or flag such batches;…
- **Date.** 2026-12-09
- **Approver role.** (empty)
- **Gate.** (empty)
- **Stance.** undecided

### #17: Segment POST /v1/import

- Source: `docs/work-plan.md:182` (§6 decisions)
- Kind: decision
- State: open
- Status label: `status:undecided`
- Milestone: (none)
- Labels: `status:undecided`, `kind:decision`, `found`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: 17 -->`

Body summary:

- **Decision.** Segment POST /v1/import Undecided. Found 2026-12-09: the route does not exist (404), and analytics-ruby, analytics-java, Analytics.NET and the classic Android SDK are reported to post there (from their source; no such SDK was run). apps/ingest/src/adapters/segment/libraries.ts already lists three of them as known server libraries
- **Date.** 2026-12-09
- **Approver role.** (empty)
- **Gate.** (empty)
- **Stance.** undecided

### #18: Segment context.traits

- Source: `docs/work-plan.md:183` (§6 decisions)
- Kind: decision
- State: closed
- Status label: `status:done`
- Milestone: (none)
- Labels: `status:done`, `kind:decision`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: 18 -->`

Body summary:

- **Decision.** Segment context.traits PM 2026-12-09: spec aligned to code; always dropped.
- **Date.** 2026-12-09
- **Approver role.** pm-agent
- **Gate.** (empty)
- **Stance.** decided

### #19: Sender classification by library name

- Source: `docs/work-plan.md:184` (§6 decisions)
- Kind: decision
- State: open
- Status label: `status:undecided`
- Milestone: (none)
- Labels: `status:undecided`, `kind:decision`, `found`
- Blocked by: (none)
- Markers: `<!-- hapsu-row: 19 -->`

Body summary:

- **Decision.** Sender classification by library name Undecided. Found 2026-12-09: a library not on the list in libraries.ts is neither client nor server, so it gets no country_code and no observed edge. analytics-kotlin, Segment's current Android SDK, is not on it (a constructed payload was run; no real install)
- **Date.** 2026-12-09
- **Approver role.** (empty)
- **Gate.** (empty)
- **Stance.** undecided

## Resolutions

1. H17's status cell on current main is `done`. The design's count of 13 planned rows described the file when every H16–H28 status cell was `planned`. The script follows the cell rule: a cell that is exactly `done` is `status:done` and the issue is closed. H17 still blocks I11 and H19.

2. P6's Remaining cell is exactly `done` (PM decision, PM agent). The former Remaining detail is in the Task cell verbatim: the seven criteria PASS on hapsu-p6-q1upzm, the 2026-12-02 01:45 UTC to 12-09 01:45 UTC window, decision evidence in Section 2, teardown in 63.91 s with 0 leftovers and 0 DO namespaces, selftest 10/10, the report unchanged, the Format 2 fixture note, and #8 merged as fab23a80. That text is the issue body. P6 is `status:done` and closed. It stays on milestone M2. M2's phase status cell is still `in progress`, so that milestone stays open. The section 4 arrow still makes the closed P6 issue block G2.

3. This file spells four SDKs where the P6 cell says the digit form. The living-doc check allows that digit form only on the work-plan line. The issue title the script would send still uses the cell text. Body summaries drop markdown links to their text, because those links are written relative to the work plan.

4. Decision 8 is the 401 response for a revoked or unregistered write key. Decision 13 is the 429 quota_exceeded response with Retry-After capped at 60 s. They share one Section 2 bullet and are two issues. The date is 2026-12-08 from that section. The word human is not a role, so the approver is maintainer.

5. Decision 15 is Planned. The Stance section records `planned`, and the approver is blank. Planned is not a recorded approval and not undecided.

6. Decision 14 is a recorded decision whose status is `status:dropped` and whose Stance section is `decided`. The stance has no date. The Date section is empty. The script does not invent one. Decision 20 and any other row without a date are the same.

7. The shared-anonymous-id marker is the G-12 slug from the bold title. That slug is not a task id. The design says this bullet's marker is that slug.

8. The For cell `I10 / H12` is copied into the I10 issue and the H12 issue. It is not one issue. X5 and H9 are copied into those issues. G2 and M3 are those issues. M3's source line is the §5 approval row. Its task text is the v0 bullet.

9. Ids in parentheses in an After clause are not blockers. `After F7 (M9) and I13 (D13)` blocks on F7 and I13. `Retry-After` is not an After clause. `depends on verbose` has no task id. `PR-10`, `PR-15`, and `PR-16` are not row ids. `Follows the H20 pattern` and `depends on that runbook` do not block H12.

10. D5 is blocked by P6 and G2. M3 is blocked by G2. D5 and M3 do not block each other. `after N1 lands` in the v0 bullet is not a Remaining `After` clause, so N1 does not block M3.

11. Folded text is written into an owned body section, under `### Folded from the work plan`. A GitHub comment would be added again on a second run. The design's comment is that body text.

12. The snapshot example shows G-12 with owner implementer-agent. The owner rules name G2, M3, rows whose Remaining text ends with Lead (F7, B5, and M10), and H16–H28. G-12 has no owner label.

13. The Live checks bullet is a group heading. It is not its own issue. Its five children are LC1–LC5. The 15 v0 source lines are one fold into the release-runbook region. The v0 bullet and the found bullet are issue dispositions that point at M3 and the defect slug, both already in the core set. R6 is the open task added for the spec 6.8 regression tests. It has no blocker.

14. Title suffixes are the plain task, scope, item, or topic text, truncated only so the title stays within 256 characters. Untagged LC titles use the design's item names. The TSV sample in the design shows the column shape, not those full names.

15. `status:open` is not a label. The TSV status column says `open` when the issue has no status label. `owner:reviewer-agent`, `status:pending`, and `status:blocked` are created because the design lists them. No current row uses them.

16. A plan with an unresolved blocker does pass 1 and then stops. Pass 2 does not rewrite `Blocked by` lines until every blocker has an issue number. A duplicate marker stops before any issue is created.

17. Snapshot `status` is the label suffix (`done`, `in-progress`, `planned`, `undecided`, `dropped`) or null when there is no status label. `blockedBy` in the snapshot is issue numbers, written only by `--apply` after pass 2.

## TSV

```text
action	row	issue	status	kind	milestone	title
create	G2		open	task	G2	G2: Freeze Production Stream Schemas
create	8		done	decision		#8: Keep 401 for revoked or unregistered write keys
create	13		done	decision		#13: Keep 429 quota_exceeded with Retry-After capped at 60 s
create	P6		done	task	M2	P6: PoC 5: live traffic from four SDKs, retries, promoted-column fill rates, leaked-key quota attack, 1-week bill reconciliation (poc/5/report.md). PASS across all 7 criteria on hapsu-p6-q1upzm (2026-12-02 01:45 UTC → 12-09 01:45 UTC; decision evidence in…
create	R6		open	task		R6: Spec 6.8 regression tests: add a regression test for spec 6.8.cost against poc/5/report.json (the 10M / 50M / 100M dollar table), a regression test for spec 6.8.day0 against docs/day0-smoke-report.json (the nine Day 0 checks), and a regression test…
create	N1		open	task		N1: One instance name form, hapsu-<label>
create	F7		open	task		F7: Mixpanel: sourceprotocol = 'mixpanel'
create	I11 · I13 · I14		open	task		I11 · I13 · I14: Mixpanel: shell changes, adapter, auxiliary routes
create	M9 · D13		open	task		M9 · D13: Mixpanel: getschema guide topic and SDK setup guide
create	B6		done	task		B6: Segment context.traits: repeated context.traits is always dropped, with no setting
create	B5		open	task		B5: PostHog Capture v1: spec amendment
create	H14		open	task		H14: Capture v1 recordings
create	I15		open	task		I15: Capture v1 route and adapter
create	M10		open	task		M10: Quarantined and discarded events are visible to the operator
create	D14		open	task		D14: SQL guide and getschema: two wrong recipes and four missing ones
create	H15		open	task		H15: Analysis quality check (pnpm harness quality, README)
create	D5		open	task		D5: Official docs in docs/guides/ and README.md
create	I10		open	task		I10: RevenueCat adapter (POST /webhooks/revenuecat)
create	M7		open	task		M7: getschema RevenueCat revenue guide
create	D11		open	task		D11: hapsu webhook add revenuecat
create	M8		open	task		M8: MCP Apps: viewer and 4 UI-bound tools
create	X5		open	task		X5: PostHog import rehearsal (poc/6/), the gate of §6.9
create	H12		open	task		H12: RevenueCat on the verification harness
create	H9		open	task		H9: Seeded import on a temporary instance (Check D)
create	H7		open	task		H7: Weekly SDK drift checker
create	20		undecided	decision		#20: Mixpanel group actors and accounts of the same text
create	gdpr-erasure-of-a-shared-anonymous-id-depends-on-the-order-of-the-requests		open	defect		gdpr-erasure-of-a-shared-anonymous-id-depends-on-the-order-of-the-requests: GDPR erasure of a shared anonymous ID depends on the order of the requests
create	D15		open	task		D15: GdprWorkflow bounded wait
create	LC1		open	task		LC1: Identity merge on live Basin SQL
create	LC2		open	task		LC2: D8 SQL token on the real endpoint
create	LC3		open	task		LC3: D9 hostname error
create	LC4		open	task		LC4: D10 Zero Trust service token
create	LC5		open	task		LC5: H6a v2 seed re-verify
create	H16		planned	task		H16: Mac agent kit: runbooks for the recording agent, the prompts handed to it, and a read-only environment check that prints a JSON report of the machine checks and changes nothing. The runbooks and the check landed in PR #19. The first Mac run still…
create	H17		done	task		H17: Request-aware stub and response-body control on the harness/core contract. StubMatch on StubResponse is data-only (query, form, headers). findStubResponseFor in harness/core/fixture.ts returns the first entry whose method, path, and match all hold.…
create	H18		planned	task		H18: Segment and PostHog React Native scenario steps gain step markers, and an in-app driver covers those actions as well as Mixpanel, behind an environment flag, while the existing Mixpanel drive flag keeps working. The check is static; a Mac run is…
create	H19		planned	task		H19: The RN recorder adopts the request-aware stub (findStubResponseFor), and gains Mixpanel scenarios for status 0, verbose, and a resent record, on iOS, Android, and JS mode. The proxy planned step already waits delayMs (H17). The resent-record delay…
create	H20		planned	task		H20: Unattended mode on the record command. It stays planned and is not accepted by the CLI. No flag stays BLOCKEDNEEDSHUMAN. Interactive stays the attended spawn. Unattended runs the environment probe, then spawns the recorder with the in-app driver. A…
create	H21		planned	task		H21: A generic generator writes one calls file per React Native scenario for every protocol, from the run timeline and the step markers. The Mixpanel baseline summary stays for that summary and stops being the only generator. Call files regenerated from…
create	H22		planned	task		H22: Replace the archived Python captures for Segment and PostHog, and for Mixpanel Python where that archived shape is among the reencoded files, with the all-call-types journey, its call files, and goldens. Remove the replaced entries from the…
create	H23		planned	task		H23: Confirm the Segment and PostHog web drivers emit step markers, re-record the twelve web scenarios against the stub, and commit the web call files
create	H24		planned	task		H24: Re-record PostHog React Native and Segment React Native on iOS and Android: the recorded RN scenarios that lack call files, plus the Android and iOS journeys. Regenerate call files, record any golden change with a reason, and remove the replaced…
create	H25		planned	task		H25: Re-record the nine constructed PostHog and Segment React Native scenarios where automation can do it. A Segment legacy pin that will not build may need a second sample app on the old SDK. Constructed fixtures that are replaced are deleted in the…
create	H26		planned	task		H26: When a candidate directory is supplied for a non-automated React Native sender, compare the two snapshots instead of returning NATIVEUPDATEDUE. With no candidate, keep today's verdict. If that verdict is added to the issue list, the workflow's…
create	H27		planned	task		H27: Manifest uncovered entries for the scenarios that stay waived. Each recording waiver references a reason in harness/recording-waivers.json. A check that every constructed fixture is either listed with a reason or absent
create	H28		planned	task		H28: A Mac script copies the sample app to a scratch directory, installs the latest published React Native SDK there, records with the unattended flag, and runs the candidate comparison. It commits nothing into fixtures. A version bump stays a separate…
create	G-02		done	task		G-02: Failure surfacing: ops-alert.yml opens or updates one ci-failure issue per watched workflow (CI, Nightly Staging E2E, Check D, Weekly SDK Drift Check on main) and closes it on the next success; BLOCKED counts as failure; PR #23
create	G-03		done	task		G-03: Spec IDs and the expiring waiver ledger (E1, E2). Every table and every Common rule in docs/spec 6.2–6.9 has a <!-- spec-id: --> marker. An id is the section number plus a slug (6.3.time; a Common rule is 6.2.common.2). # stays free so a later row…
create	G-04		in-progress	task		G-04: Decision-table row coverage. A row id is <spec-id>#<row>, the slug of the table's first cell (packages/checks/src/spec-trace.ts). For 6.2.webhooks, 6.3.time, 6.3.segment-posthog, 6.3.revenuecat, 6.3.revenuecat-names, and 6.9.rows, parsed doc rows…
create	G-05		done	task		G-05: Skip and flake guard (2026-12-09, PR #20). A Vitest skip fails CI unless packages/checks/skip-allowlist.json names it (packages/checks/src/skip-guard.ts). Every test script and every test.py / test.py runs in .github/workflows/ci.yml, or is listed…
create	G-01		in-progress	task		G-01: Workflow side of the main check backstop, merged in #27. A push to main does not cancel an in-progress CI run, because the concurrency group is the commit unless the event is a pull request. main-health runs on a push to main, after CI completes on…
create	G-09		done	task		G-09: Seed freshness (C4). The effective horizon is the oldest Check D age that has passed (observedHorizonDays in harness/import/seed-age.ts). The only measured read is age 3 (run 48131106549). POSTHOGSEEDHORIZONASSUMPTION is { days: 365, measured:…
create	G-12		done	task		G-12: Known-defect pins. A defect row is a table row whose cells contain Found and a YYYY-MM-DD date, or a bullet that records the finding as (found ...). Each such row has one or more entries in packages/checks/known-defects.json (kind of defect or…
create	G-13		done	task		G-13: Safety tests for autonomous operation. (a) apps/ingest/wrangler.jsonc has no R2 bucket binding and no R2 token secret. (b) The stream HTTP endpoint stays off: packages/cli/src/cf/init.ts passes --http-enabled false, and…
create	G-07		in-progress	task		G-07: Independent-review gate (B1, B2, B3). .github/pullrequesttemplate.md requires Summary, Spec deviations, Work-plan rows, Checks not run, and Review record, each non-empty. .github/CODEOWNERS names @kmsbernard for packages/schema/, the public…
create	M3		open	task	M3	M3: v0 Release
create	14		dropped	decision	v1	#14: Full-stack Terraform
create	15		planned	decision		#15: History imports from Mixpanel and Segment
create	16		undecided	decision		#16: Events older than 30 days sent through an SDK or the HTTP API
create	17		undecided	decision		#17: Segment POST /v1/import
create	18		done	decision		#18: Segment context.traits
create	19		undecided	decision		#19: Sender classification by library name
disposition	line	target	note
disposition	72	N1	The spec text is already written. The instance-name remainder is N1.
disposition	73	M3	Already the M3 issue in the core 55. The bullet is that issue's task.
disposition	75	release-runbook	A product list. It stays in the release runbook and is not an issue.
disposition	91	I11	I11 · I13 · I14 do this. There is no separate sender.
disposition	92	20	Still actionable. 20 is the next free decision number. I11 is blocked by 20.
disposition	93	gdpr-erasure-of-a-shared-anonymous-id-depends-on-the-order-of-the-requests	Already the found defect in the core 55. The marker is the G-12 slug.
disposition	94	D15	Actionable follow-up. The checker does not treat this bullet as Found.
disposition	96	LC1	Actionable live check a finished task left for the next real run.
disposition	97	LC2	Actionable live check a finished task left for the next real run.
disposition	98	LC3	Actionable live check a finished task left for the next real run.
disposition	99	LC4	Actionable live check a finished task left for the next real run.
disposition	100	LC5	Actionable live check a finished task left for the next real run.
disposition	101		Not actionable until someone schedules it.
disposition	103	I10 · H12	It restates I10 and H12.
disposition	107		Decided not to do.
disposition	108		Decided not to do.
disposition	109		Decided not to do.
disposition	110		Waived.
disposition	111	14	The same decision as #14, which is status:dropped.
edge	B5	H14
edge	D5	G2
edge	D5	P6
edge	G2	P6
edge	H12	H16
edge	H18	H16
edge	H19	H17
edge	H19	H18
edge	H20	H16
edge	H20	H18
edge	H21	H18
edge	H23	H22
edge	H24	H18
edge	H24	H20
edge	H24	H21
edge	H24	H22
edge	H25	H24
edge	H27	H25
edge	H28	H20
edge	H28	H26
edge	I11	F7
edge	I11	H17
edge	I11	H19
edge	I11	H20
edge	I11	H21
edge	I11	20
edge	I15	B5
edge	I15	H14
edge	M3	G2
edge	M9	F7
edge	M9	I11
```
