# Design: work plan rows become GitHub issues

Design only. This change adds this file. It does not create, edit, or label an issue, milestone, or label, and it does not change a check.

Parser line numbers are `bb21da4`. On `0e1c990`, `rg -l --hidden work-plan` lists 64 files. That is a file list, not a parser count. It includes this design and `docs/reviews/46.md`. Two tests call the loaders without the string `work-plan` on the load line: `packages/checks/test/spec-trace.test.ts` 30 (`loadAudit`) and `packages/checks/test/row-coverage.test.ts` 207 (`loadRowAudit`). The first draft called 64 an `rg -n` hit count and folded those two loaders into it.

Roles in labels, templates, and this file are maintainer, PM agent, implementer agent, and reviewer agent.

## Recommendation

Decided 2026-12-09. Gate judgments stay in a committed JSON file, read at the pull request base SHA the way `docs/work-plan.md` is read today. The G2 issue is a mirror. Closing or relabeling the mirror does not change the gate. If the file cannot be read, G2 counts as done. The gate file is always on the maintainer-approval list, including before G2 is done, because changing it is the schema freeze. Whether that file is also a contract path is still open (§7).

`pnpm test` reads a committed issue snapshot and does not call the network. A scheduled workflow on `main` diffs that snapshot against live issues and fails closed on a mismatch or an API error. That failure alerts through Ops Alert (§4). A change to the snapshot on a pull request, or on a push to `main`, is checked against live issues in the `check` job (§4.1). A hand edit cannot mark a task done in the snapshot alone.

After readers point at the snapshot and the gate file, delete `docs/work-plan.md`. Do not replace it with a generated index. The same pull request extends the doc-paths test so a living doc cannot still name that file (§5.1). The protected-name list and the v0 source list move to committed data the current checks already compare; they are not issues.

## 1. Reader inventory

Four parsers read the file. `readTaskRow` in `packages/checks/src/spec-trace.ts` covers G2, G-03, and G-04, and `packages/checks/src/merge-gate.ts` calls it for G2. `parseDefectRows` in `packages/checks/src/known-defects.ts` covers Found rows. `protectedNamesFromWorkPlan` in `packages/checks/src/safety.ts` (233–243) parses §7. The marked-region compare in `packages/checks/test/m3-sources.test.ts` is the fourth; it does not parse task status. The other `rg -l` files cite the plan, match an error string, or record history. There is no G-11 row and no G-11 reader. `packages/checks/src/main-health.ts` does not read the file. No file under `docs/runbooks/` contains `work-plan`. The pull request template heading is `Work-plan rows` (capital W), so the search misses it; it is included because the gate requires that heading.

### 1.1 Parsers

| Reader | file:line | Read now | Guarantee now | Read after | Guarantee after |
|---|---|---|---|---|---|
| G2 status | `packages/checks/src/merge-gate.ts` 151–160, 167–178, 181–191, 881–919; `packages/checks/src/spec-trace.ts` 193–224; `.github/workflows/merge-gate.yml` 13, 36–38, 63–68 | Contents API `GET /repos/{repo}/contents/docs/work-plan.md?ref=<base sha>`. `HAPSU_BASE_SHA` must be 40 hex digits and must match the pull request base. `readTaskRow(markdown, "G2")`. The head copy is ignored. | A cell exactly `done` puts `packages/schema/` on the maintainer-approval list. `open` leaves it off. On `bb21da4` the only parseable `G2` row is the §5 row (`docs/work-plan.md` 169); no cell is `done`, so G2 is `open`. Missing, unparseable, or unreadable (including HTTP 403/429) is treated as done: schema changes need maintainer approval, and the reason is logged as `merge-gate: g2-status:`. The job still passes when that approval is present. Editing the work plan is not a contract path (`packages/checks/test/merge-gate.test.ts` 326). | Contents API for the gate file at the same base SHA (§3.3). The value is the string `open` or `done`. | Same four outcomes, decided 2026-12-09. A pull request cannot change the judgment applied to itself. An issue close does not flip it. An unreadable file counts as done. The gate file is always on the maintainer-approval list. |
| Spec trace, task_done (G-03) | `packages/checks/src/spec-trace.ts` 61–65, 75, 193–228, 450–454, 618–640; `packages/checks/test/spec-trace.test.ts` 30 calls `loadAudit` | `readFileSync` of `docs/work-plan.md` in the checkout (the head, when CI checks out the pull request). `taskMarkedDone` is true only when `readTaskRow` is `done`. | A `task_done` waiver in `docs/spec-waivers.json` whose task row has a cell exactly `done` fails the audit until tests cite the id or the waiver is renewed. `in progress`, `planned`, and `blocked` are `open`, so they do not expire a waiver. A missing row does not expire it. Decision numbers are not task ids (`16` is unparseable). | `loadAudit` reads the committed snapshot. `readTaskRow` stays the pure function tests already call with in-memory text. | Same expiry rule, offline inside `pnpm test`. A snapshot `status` of `done` expires a waiver only after §4.1 has checked that row against the live issue. |
| Row coverage (G-04) | `packages/checks/src/spec-trace.ts` 886–891; `packages/checks/test/row-coverage.test.ts` 207 calls `loadRowAudit` | Same file read. Row waivers in `docs/spec-row-waivers.json` use the same `task_done` condition. | An expired row waiver fails `packages/checks/test/row-coverage.test.ts`. The row-id math does not read task status except through that condition. | Same snapshot as G-03. | Same expiry rule, offline. |
| Known defects (G-12) | `packages/checks/src/known-defects.ts` 2, 13, 104–148, 219–225; `packages/checks/test/known-defects.test.ts` 19 | The test reads the file and calls `parseDefectRows`. A Found row is a table row whose cells match `Found YYYY-MM-DD`, or a bullet matching `(found`. `Undecided` is a separate flag. | On `bb21da4` the rows are M10 (54), D14 (55), the shared-anonymous-id bullet (92), and decisions 16, 17, 19 (180, 181, 183; all three undecided). Each id in `packages/checks/known-defects.json` must name one of those rows, and the pin's test must exist (`it.fails` or a plain `it`). An undecided pin whose row loses `Undecided` fails until the pin is reclassified. | The snapshot carries `found` and `undecided` per row id. `defectPinProblems` takes that list. The markdown scan is the fallback tests can still feed with a string. | The same six ids must be pinned. A snapshot that drops `found` or `undecided` fails the same way a rewritten row fails today. |
| Protected names (G-13) | `packages/checks/src/safety.ts` 233–252; `packages/checks/test/safety.test.ts` 89–92, 139–140 | `protectedNamesFromWorkPlan` takes the `## 7.` section, keeps bullets that say not to modify, upgrade, delete, or purge, and extracts `` `hapsu-…` `` names. The test compares the sorted list to `PROTECTED_INSTANCE_NAMES`. | The list is `hapsu-p2-wejnc9`, `hapsu-p6-q1upzm`, `hapsu-seg-rx-f62435`. Teardown, init, and upgrade refuse those names with no network (`packages/cli/src/cf/naming.ts` 85 and 102, `packages/cli/src/commands/cf.ts` 48 and 224, `poc/lib/provision/provision.py` 89). | The snapshot's `protectedNames` array is the documented list. The code list stays the runtime authority. | The check still fails when the documented list and the code list differ. Teardown still does not call GitHub. |
| v0 source list | `packages/checks/test/m3-sources.test.ts` 6–29; markers at `docs/work-plan.md` 73–89 and `docs/release-runbook.md` 160–176 | Both regions between the `hapsu:m3-sources` comments must be byte-identical after indent is stripped. | The 15 source lines cannot diverge between the plan and the runbook. | The runbook region is the only copy. The test reads that file. | The 15 lines still have one committed copy. They are not issues. |

`readTaskRow` (`packages/checks/src/spec-trace.ts` 193–219) is the task_done parse those rows share. A row counts when the first cell is only task ids (`/^[A-Z]+-?\d+$/`, punctuation-separated) and includes the id. It is `done` when any other cell is exactly `done`. Fenced lines are ignored. G-09's item cell contains an unescaped `|`; the status cell is still exactly `done`, and the live parse is `done`. The migration script uses that rule (any cell exactly `done`), not "the third cell".

### 1.2 What does not read the file

| Checked | Result |
|---|---|
| G-11, task completion | No row, no symbol, no match. Completion of a task for a waiver is G-03/G-04 `task_done`. The sentence at `docs/work-plan.md` 14 (move a done row to `docs/completed-work.md`) is not parsed. `docs/completed-work.md` cites the plan at 3, 149, 199, 206, 211 and does not read status. |
| `packages/checks/src/main-health.ts` | No match. It reads Actions `check` runs. After this move it still does. G-01 describes it; that description becomes the G-01 issue body. |
| `docs/runbooks/` prompts | No match for `work-plan`. Nothing in those prompts switches to an API call. |

### 1.3 Tests, instructions, and other matches

Tests that load the file are in §1.1. These matches do not parse status. After the file is deleted, living docs name the row id (the issue title and the marker carry it). Historical files stay, including review records, checkpoints, and PoC reports. Error strings that say `work-plan section 7` change to name the protected list; the refusal behavior stays.

| File | Lines | Class |
|---|---|---|
| `AGENTS.md` | 9, 24 | Instructions. Also "work plan" without the hyphen at 12, 25, 39 (`rg` misses those). Point the reading order at the issue milestones and the gate file. |
| `.github/pull_request_template.md` | 9, 11 | Heading `Work-plan rows`, required by `packages/checks/src/pr-template.ts` 13. The heading stays, so that file is not edited. The section body cites issue numbers or row ids. `None` still counts. |
| `packages/checks/src/merge-gate.ts` | 13, 56, 146, 503 | Comments. The G2 read is §1.1. |
| `packages/checks/src/spec-trace.ts` | 2, 17, 61, 62, 75, 178, 195, 211, 618, 638, 948 | Comments and the task_done errors. Behavior is §1.1. |
| `.github/workflows/merge-gate.yml` | 13, 23 | Comments. Updating them edits a gate contract file. |
| `packages/checks/test/workflows.test.ts` | 372 | Asserts the workflow comment names the file. Moves with that comment. |
| `packages/checks/test/merge-gate.test.ts` | 41, 326 | 326 asserts the work plan is not a contract path and not a maintainer-approval path. The gate file is always on the maintainer-approval list (the array at `packages/checks/src/merge-gate.ts` 120–125), including before G2 is done. Whether that file is also a contract path is an open question for the PM agent (§7). The reviewer recommends adding it to `GATE_CONTRACT_FILES` and `.github/CODEOWNERS` as well. That is a recommendation, not a decision. |
| `packages/checks/test/doc-paths.test.ts` | 16, 22 | Waiver for a future Mixpanel directory, pointed at the work plan. Drop the work-plan entry when the file is deleted. 22 is the Mixpanel design and stays. |
| `packages/checks/test/banned-terms.test.ts` | 19 | Line waiver for a phrase that exists only on the P6 row. Drop it when the file is deleted. The phrase must not be copied into this repo again. |
| `packages/checks/test/known-defects/gdpr.test.ts` | 4 | Comment. The bullet has no task id; the issue marker is the slug in §2.7. |
| `apps/ingest/test/known-defects/decision-16-old-events.test.ts` | 6 | Comment. The row id stays `decision:16`. |
| `apps/ingest/test/known-defects/decision-17-import.test.ts` | 5 | Comment. Same for 17. |
| `apps/ingest/test/known-defects/decision-19-kotlin.test.ts` | 5 | Comment. Same for 19. |
| `packages/cli/src/cf/instance-guard.ts` | 5, 7, 10, 20 | Comments. `TODO(N1)` still names row N1. The list comment names the protected list instead of section 7. |
| `packages/cli/src/cf/naming.ts` | 11, 15, 78, 85, 102 | Comments and the refusal errors. |
| `packages/cli/src/commands/cf.ts` | 48, 224 | Refusal text. |
| `packages/cli/test/cf.test.ts` | 168 | Asserts that text. |
| `packages/cli/test/protected-targets.test.ts` | 101, 113, 139, 200, 271 | Asserts that text. |
| `poc/lib/provision/provision.py` | 49, 51, 89 | Comment and refusal text. |
| `poc/lib/provision/test_provision.py` | 32 | Asserts the refusal names the plan. |
| `docs/hapsu-project-brief.md` | 4, 87, 114, 138, 140, 141, 143 | Living. Point row ids at issues. |
| `docs/release-runbook.md` | 4, 111, 115, 156 | Living. G2 and M3 checklist items link to those issues. The source region stays here. |
| `docs/poc-runbook.md` | 5, 105, 145 | Living. Decision numbers 11 and 7 stay the issue titles. |
| `docs/guides/getting-started.md` | 85 | Living. Task N1. |
| `docs/spec/6.2-adapter-layer.md` | 20, 22 | Living. Tasks B5 and I15, and the Mixpanel design filename (a different file). |
| `docs/spec/6.8-cost-and-gates.md` | 44 | Living. |
| `docs/spec/9-references.md` | 16 | Living. Tasks F7 and I11–I14. |
| `docs/reviews/README.md` | 11, 35, 52 | Living. The G2 sentence cites the base-SHA read; it cites the gate file after the switch. |
| `README.md` | 17, 151 | Living. |
| `harness/README.md` | 7 | Living. |
| `harness/services/posthog/probes.ts` | 4 | Comment naming row H6b. |
| `harness/services/segment/receiver/README.md` | 5, 8, 46 | Living. |
| `harness/services/segment/receiver/wrangler.jsonc` | 3 | Comment. |
| `docs/designs/instance-naming.md` | (no `work-plan` token; the file is the N1 design) | Living. Task N1. |
| `docs/designs/local-auth-and-instance-discovery.md` | 3, 343, 367, 369 | Living. |
| `docs/designs/mixpanel-adapter-work-plan.md` | 3, 160 | Living. The filename stays; it is not the work plan. |
| `docs/designs/protocol-verification-harness.md` | 3 | Living. |
| `docs/designs/remote-posthog-import.md` | 309 | Living. |
| `docs/completed-work.md` | 3, 149, 199, 206, 211 | Historical record. Leave the citations. |
| `docs/checkpoints/2026-11-29-checkpoint-1.md` | 9, 11–13, 20–23, 25 | Historical. |
| `docs/checkpoints/2026-12-03-checkpoint-2-g1.md` | 21 | Historical. |
| `docs/reviews/35.md` through `docs/reviews/44.md` | 35: 9, 11. 36: 9, 11, 23–25, 44. 37: 9, 11, 13, 31, 43. 38: 9, 55. 39: 9, 11, 15, 19, 47, 51. 40: 9, 11. 41: 9, 11, 78. 42: 9, 37. 43: 9, 11, 25, 29, 41, 45, 49. 44: 9, 50, 54. `docs/reviews/README.md` is living and listed above. | Historical review records. Leave them. |
| `docs/work-plan.md` | 139, 144, 145, 174 | The file citing itself. Gone when the file is deleted. |
| `poc/1/report.md` | 299 | Historical. |
| `poc/1/findings_ko.py` | 58 | Historical. |
| `poc/2/report.md` | 10 | Historical. |
| `poc/4/README.md` | 47 | Historical PoC note. |
| `poc/5/rn-recorder/CHECKLIST.md` | 183 | Cites decision 8. |
| `harness/import/h0-report.md` | 37 | Report. |
| `harness/services/mixpanel/h5-observe-report.md` | 9 | Report. |

## 2. Mapping

One table row is one issue. Identity is the row id, repeated in the title and in one or more body markers. A multi-id cell (`I11 · I13 · I14`, `M9 · D13`) is one issue with one marker per id, because the file has one status for that cell. `task_done` of any of those ids is that issue's status, which is the live parse.

```text
<!-- hapsu-row: G-12 -->
<!-- hapsu-row: I11 -->
<!-- hapsu-row: I13 -->
<!-- hapsu-row: I14 -->
```

The marker is the whole line, with one space after the colon. The id is a task id (`/^[A-Z]+-?\d+$/`) or a decision number (`/[0-9]+/`). The script finds markers by listing issues (`state=all`), not the search API.

Title: `<id>: <short name>`, or `<id> · <id>: <short name>` when the cell has several ids. Decisions use `#16: <topic>`. The marker is the identity; the title is for people. GitHub's title limit is 256 characters; the script truncates the short name and leaves the id intact.

### 2.1 Labels

| Label | Source |
|---|---|
| `status:pending`, `status:in-progress`, `status:done`, `status:blocked`, `status:dropped`, `status:planned`, `status:undecided` | A status cell, exactly. The vocabulary is the one in §1 of the work plan. `in progress` becomes `status:in-progress`. A Remaining cell whose entire text is `done` (B6) is `status:done`. Any other prose, including the word Blocked inside H9, does not set a status. No status cell means `status:open` is not used; the issue is open and has no status label, and `task_done` is false. |
| `kind:task`, `kind:decision`, `kind:defect` | Which table the row came from. See the counts. `found` is an extra label when the G-12 predicate matches; it does not replace the primary kind. |
| `found` | The six rows in §1.1. |
| `area:6.2`, `area:6.3`, `area:6.5`, `area:6.6`, `area:6.7`, `area:6.8`, `area:6.9`, `area:5`, `area:harness` | The Spec cell, split on commas. A harness link adds `area:harness`. Several labels are allowed. Tables without a Spec cell get no area label. |
| `owner:maintainer`, `owner:pm-agent`, `owner:implementer-agent`, `owner:reviewer-agent` | No owner column exists. G2 and M3 are `owner:maintainer`. Rows whose Remaining text ends with the word Lead (F7, B5, and M10's "Lead for the design") are `owner:implementer-agent`. The H16–H28 Gate cell names the PM agent as the merger; that stays in the body, and the owner label is `owner:implementer-agent` because the row is work to do. No current row maps to the reviewer agent. The label exists so a later row can use it. |
| `gate` | Rows whose status the merge gate reads. Today that is G2 only. |

`status:done` closes the issue. `status:dropped` closes it. Every other status leaves it open. `task_done` is true only for `status:done` on a closed issue. A closed issue with `status:dropped`, or an open issue with `status:done`, is unparseable: the waiver does not expire, and the snapshot check fails.

There is no priority column. This design adds no priority label.

### 2.2 Milestones

Phases become milestones. A milestone is not an issue.

| Milestone | State | From |
|---|---|---|
| M1 | closed | §1 phase row, Day 0 · M0 · M1, status `done` |
| M2 | open | §1 phase row, status `in progress`. P6 is the task on it. |
| G2 | open | The gate. The G2 issue is on this milestone. |
| M3 | open | §1 phase row, status `pending`. The M3 issue is on it. |
| v1 | open | Decision 14's Gate cell is `v1`. |

H16–H28 and the other open tasks are not in a phase row. Their milestone is empty. Section 4's "not gated on G2" is the absence of a `Blocked by` line for G2, not a milestone.

### 2.3 Dependencies

Grammar, one directive per line, the whole trimmed line:

```text
line        = "Blocked by " target
target      = issue-ref | row-ref
issue-ref   = "#" number
row-ref     = "row:" row-id
number      = [1-9] [0-9]*
row-id      = task-id | decision-id
task-id     = [A-Z]+ "-"? [0-9]+
decision-id = [0-9]+
```

Zero lines means no blocker. `Blocked by none` is invalid. Two blockers are two lines. The parser ignores every other line. `row:` is valid only during migration; the snapshot check fails while any `row:` line remains.

Pass 1 writes `row:`. Pass 2 replaces each `row:` line with `issue-ref` from the marker map. Two row ids that share an issue collapse to one line. A line that already names the right number is left as it is.

Normative sources, in order:

1. The H16–H28 Deps cell. `none` is zero lines. Otherwise split on commas.
2. A Remaining clause `After <ids>` (ids separated by commas or "and"). Those ids block that row. This covers I11·I13·I14 (after F7), M9·D13 (after F7 and I13), and I15 (after B5 and H14).
3. Section 4 arrows `A → B` mean A blocks B: P6 blocks G2; G2 blocks M3. H14 → B5 → I15 means H14 blocks B5 and B5 blocks I15, which agrees with I15's `After` clause.
4. `not gated on G2` and `Feeds G2`: P6 feeds G2, so P6 blocks G2 (same edge as the arrow). The rows section 4 lists as not gated on G2 get no G2 line.
5. A sentence that says `depends on` followed by task ids. Every task id in that phrase is a blocker. `and` and commas separate ids. A PR name in the same sentence (`PR-10`, `PR-15`, `PR-16`) is not a row id and does not become a line. The task ids still do. `docs/work-plan.md` 48 ("depends on H17, H19, H20 and H21") adds those four blockers on the I11 · I13 · I14 issue, on top of `After F7`. `docs/work-plan.md` 63 ("depends on H16") adds H16 on the H12 issue. "Follows the H20 pattern" is not `depends on H20`, and "depends on that runbook" names no task id, so H20 is not a blocker of H12.
6. Other sentences that only mention PR-10, PR-15, or PR-16 stay in the body.

H14's Remaining text says the recordings are what B5 is written from, and also "With B5". The arrow is the blocker (H14 blocks B5). D5's Remaining text waits on PoC 5, G2, and M3, while the arrow draws D5 on the path from G2 to publish. Decided 2026-12-09: P6 and G2 block D5; G2 blocks M3; D5 and M3 do not block each other. The `TODO(M3)` wording stays in the D5 body.

### 2.4 Decision issues

Decisions 14–19 are the §6 table. Decisions 8 and 13 are not in that table; §2 and line 185 cite them as fixed ids, so they are migrated too. The G-12 id `decision:16` is derived from the `#` column (`packages/checks/src/known-defects.ts` 90–96). The marker stays `<!-- hapsu-row: 16 -->`.

```text
<!-- hapsu-row: 16 -->

## Decision
<topic and the stance text>

## Date
2026-12-09

## Approver role
maintainer | pm-agent | implementer-agent | reviewer-agent |

## Gate
<milestone id, or empty>

## Stance
undecided | decided
```

The date is a `Found YYYY-MM-DD` or a `YYYY-MM-DD` already in the stance or in §2. The script does not invent a date. The approver role is the role word the stance starts with (decision 18 starts with the PM agent's role). A recorded decision with no role word uses maintainer. An undecided stance leaves the approver blank. `undecided` sets `status:undecided` and leaves the issue open. `Planned` (decision 15) sets `status:planned` and leaves it open. A recorded decision closes the issue with `status:done`, except decision 14, whose stance is "not in v0" and which §3 also lists under decided-not-to-do: `status:dropped`, closed.

### 2.5 Column map

| Table | Column | Becomes |
|---|---|---|
| §1 Where We Are | Phase | Milestone title (M1, M2, M3). Not an issue. |
| §1 | Status | Milestone state. `done` closes it. `in progress` and `pending` leave it open. |
| §1 | What closes it | Milestone description. |
| §3 Open tasks | ID | Markers and the title prefix. Two multi-id cells stay one issue each. |
| §3 | Task | Title suffix and the body section `## Task`. |
| §3 | Spec | `area:*` labels. |
| §3 | Remaining | Body section `## Remaining`. The whole cell `done` (B6) is `status:done` and a closed issue. |
| H16–H28 | ID | Marker and title prefix. |
| H16–H28 | Scope | Body section `## Scope`. |
| H16–H28 | Deps | `Blocked by` lines. `none` emits nothing. |
| H16–H28 | Gate | Body section `## Gate`. |
| H16–H28 | Status | `status:planned` for every row. Issue stays open. `task_done` is false, matching `readTaskRow` (`open`). |
| G-series | ID | Marker and title prefix. |
| G-series | Item | Title suffix and body. |
| G-series | Status | `done` → `status:done`, closed. `in progress` → `status:in-progress`, open. |
| §5 Action items | For | `G2` and `M3` are those issues. `I10 / H12` is copied into the I10 body and the H12 body. `X5` and `H9` are copied into those issues. No fifth issue. |
| §5 | Action | Body section `## Approval`. |
| §6 Open decisions | # | Marker and `#N` title prefix. |
| §6 | Topic | Title suffix. |
| §6 | Gate | Milestone when the cell is `v1`. A dash is an empty gate. |
| §6 | Stance | Body, plus the status rules in §2.4. |

### 2.6 Rows that do not become their own issue

| Material | Lines | Why | Where it goes |
|---|---|---|---|
| Three phase rows | 10–12 | They are milestones. | Milestone title, state, description. |
| §5 rows for I10/H12, X5, H9 | 166–168 | The task rows already exist. The For cell `I10 / H12` is not one task id. | Body of the existing issues. |
| §7 account resources, four bullets | 191–194 | The safety check and teardown read names, offline. An issue edit must not change what teardown refuses. | `protectedNames` in the snapshot, compared to `PROTECTED_INSTANCE_NAMES`. |
| v0 source lines, 15 bullets | 74–88 | Byte-identical with the release runbook. They are a product list. | Stay in `docs/release-runbook.md`. The work-plan copy goes away. |
| Spec-text bullet | 71 | The spec text it names is already written. The instance-name remainder is N1. | A comment on N1. |
| Mixpanel `mp_lib` bullet | 90 | It says the I11·I13·I14 tasks do this, with no separate sender. | Body of that issue. |
| Superseded paragraph | 102 | It restates I10 and H12. | Comment on those issues. |
| §4 order diagram | 150–158 | Edges, not rows. | `Blocked by` lines. |
| §8 working notes | 196–203 | Operating rules, not work items. | Stay in `AGENTS.md`. |
| Decided-not-to-do Terraform bullet | 110 | The same decision as #14. | Decision 14, `status:dropped`. |
| PR-10, PR-15, PR-16 | inside I11 and H12 | Not row ids. | Body. Task ids in a `depends on` phrase still emit `Blocked by` (§2.3). |

### 2.7 Untagged work

Decided 2026-12-09. An untagged item gets an id only when it is still actionable. The others are folded into an existing issue or dropped. The dry-run lists every item with that disposition (§5).

| Line | Item | Disposition | Id |
|---|---|---|---|
| 71 | Spec text for the 2026-12-08 decisions | fold | N1 |
| 72 | v0 release | issue | M3 (already in the 54) |
| 74–88 | 15 v0 source lines | fold | the release-runbook region, not an issue |
| 90 | `mp_lib` classification | fold | I11 · I13 · I14 |
| 91 | Group actors of the same text | issue | `20` (next free decision number; `kind:decision`, undecided, open). I11 is `Blocked by` 20. |
| 92 | Shared anonymous id | issue | the G-12 slug already in the 54 (`kind:defect`, `found`) |
| 93 | `GdprWorkflow` bounded wait | issue | `D15` (`kind:task`, open). The checker does not treat this as Found. |
| 95 | Identity merge on live Basin SQL | issue | `LC1` |
| 96 | D8 SQL token on the real endpoint | issue | `LC2` |
| 97 | D9 hostname error | issue | `LC3` |
| 98 | D10 Zero Trust service token | issue | `LC4` |
| 99 | H6a v2 seed re-verify | issue | `LC5` |
| 100 | Optional `send()` and release dry-run | drop | not actionable until someone schedules it |
| 102 | Superseded amendment-15 paragraph | fold | I10 and H12 |
| 106 | Parquet footer parallel | drop | decided not to do |
| 107 | TTL under 30s | drop | decided not to do |
| 108 | `send()` latency | drop | decided not to do |
| 109 | PoC 3 scaled rerun | drop | waived |
| 110 | Terraform | fold | decision 14 (`status:dropped`) |

`D15` and `LC1`–`LC5` match the task-id grammar and are unused in `docs/`. `20` is unused as a decision id (the table uses 8, 13, and 14–19).

### 2.8 Counts

Core migration (table rows that become issues, plus decisions 8 and 13, plus the Found bullet G-12 already counts):

| Primary kind | Issues | Composition |
|---|---|---|
| task | 45 | 21 open-task rows, 13 H16–H28 rows, 9 G-rows, G2, M3 |
| decision | 8 | 14, 15, 16, 17, 18, 19, and prose 8 and 13 |
| defect | 1 | The shared-anonymous-id bullet |
| **Total** | **54** | |

`found` is a label on 6 of those 54, not 6 more issues: tasks M10 and D14, decisions 16, 17, and 19, and the defect bullet. `packages/checks/known-defects.json` has 8 pins on those 6 rows (D14 and the bullet have two pins each).

Status of the 45 tasks, using the rules in §2.1: 7 `done` (B6, G-02, G-03, G-05, G-09, G-12, G-13), 3 `in progress` (G-01, G-04, G-07), 13 `planned` (H16–H28), 22 open with no status label (the other 20 open-task rows, G2, M3).

Status of the 8 decisions: 3 undecided and open (16, 17, 19), 1 planned and open (15), 3 done and closed (8, 13, 18), 1 dropped and closed (14).

Not in the 54: 3 phase rows, 3 duplicate §5 rows, 4 protected-resource bullets, 15 source lines, and the fold-ins in §2.6. The actionable untagged items add 7 issues: decision 20, task D15, and tasks LC1–LC5. The rest of §2.7 is folded or dropped and is not an issue.

## 3. Gate safety

### 3.1 What is true today

The merge-gate job is `pull_request_target`. GitHub loads `.github/workflows/merge-gate.yml` from the default branch. The job checks out the base SHA and runs that copy of the gate. Permissions are `contents: read` and `pull-requests: read`. The comment at lines 27–28 says a write token is what `pull_request_target` would otherwise grant, and the job does not take one.

G2 is the base blob. `githubGet` (`packages/checks/src/merge-gate.ts` 739–764) throws on any non-OK status, including 403 and 429. The unreadable path (181–187) then treats G2 as done. That is the shipped fail-closed rule: a schema change needs maintainer approval when the status cannot be read, and the reason is in the job log. The job does not exit 1 for the read failure alone.

### 3.2 If gate state lived on an issue

Who may close or relabel a `gate` issue: the maintainer role only.

The gate would list timeline events for that issue and replay only events whose actor is the maintainer login. A `closed` event counts only when that actor closed it and no later `reopened` event exists. A close or a `status:done` / `gate` label change by any other actor is ignored, and the judgment is the state the maintainer events produce. A following reopen by the maintainer clears the close.

The gate job stays read-only, so it cannot revert. A separate workflow on the default branch, event `issues` (`closed`, `reopened`, `labeled`, `unlabeled`), permission `issues: write`, reopens or restores labels when the actor is not the maintainer and the issue carries `gate`, and comments with the event id. That workflow is loaded from the default branch. It does not run pull-request code.

Each judgment logs one line to the job log and the step summary: issue number, state used, labels used, closing actor, event id, and `ignored` when a non-maintainer event was dropped.

An API error, HTTP 403, HTTP 429, or a timeline that does not end within the existing 20-page cap (`githubList`, line 776) exits 1. The job does not treat that as open and does not treat it as done.

`pull_request_target` plus a read-only token is enough to judge and to fail closed, after `issues: read` is added next to the two permissions the job has now. It is not enough to revert. Revert is the second workflow. Adding `issues: write` on the gate job would undo the read-only rule.

This model still loses the base-SHA property. A maintainer who closes the issue changes G2 for every open pull request immediately, with no diff and no review record. Actor checks do not restore that.

### 3.3 Committed file

The gate file holds the rows the merge gate reads. Today that is one key.

```json
{ "G2": "open" }
```

Repo path of that file, and the snapshot path from §4. Neither file exists yet, so both paths are in a fence (the doc-paths test skips fences):

```text
docs/gates.json
fixtures/issues/snapshot.json
```

`open` and `done` are the only values. Any other value, a missing key, or an unreadable file is the current unparseable path: treated as done, reason logged, schema changes need maintainer approval. Decided 2026-12-09: if the file cannot be read, G2 counts as done. The fetch is the contents API at the base SHA for the path in the fence above, with the SHA checks at `packages/checks/src/merge-gate.ts` 881–901. The head is ignored.

The G2 issue carries `gate` and the same status, for people. The gate does not read the issue. The drift check in §4 fails when they disagree.

Decided 2026-12-09, and the earlier recommendation is rejected. The gate file is always on the maintainer-approval list at `packages/checks/src/merge-gate.ts` 120–125, including while G2 is still `open`. G2 `done` puts `packages/schema/` on that list. G2 `open` leaves it off. The dangerous flip is `done` to `open`: a later pull request that sets G2 back to `open` drops `packages/schema/` off the list for every pull request whose base is that commit. The pull request that adds the gate-file path to the list edits `packages/checks/src/merge-gate.ts`, which is already a gate contract file, so that pull request needs `contract-approved` and the maintainer-approval label. After that, every edit of the gate file needs the maintainer-approval label. The base-SHA read still means the edit does not change the judgment of the pull request that contains it.

Whether the gate file is also its own entry on `GATE_CONTRACT_FILES` and `.github/CODEOWNERS` is open (§7). The reviewer record on `08588ff` recommended adding it there as well. This design does not decide that.

Do not add a module that `packages/checks/src/merge-gate.ts` imports. The new constants live in `packages/checks/src/spec-trace.ts`, which the gate already imports. A new import would have to be added to `GATE_CONTRACT_FILES` and `.github/CODEOWNERS` in the same pull request.

### 3.4 Choice

Decided 2026-12-09. Use the committed file. The G2 issue is a mirror. It keeps the property the base-SHA read was added for: the pull request under judgment cannot change G2, and a GitHub outage takes the shipped fail-closed path without a new write token. The issue model in §3.2 stays specified and is not what gets built.

## 4. Determinism

Decided 2026-12-09. `pnpm test` reads a committed snapshot and does not call the network. The pure functions (`readTaskRow`, `parseDefectRows`, `defectPinProblems`, `protectedNamesFromWorkPlan`) stay, and the loaders pass the snapshot in. The snapshot path is the second line of the fence in §3.3.

```text
pnpm harness issues snapshot
pnpm harness issues snapshot --check
```

The write command replaces the snapshot from live issues. The check command exits 1 when the live issues differ or the API returns an error or a rate limit. It does not report "in sync" on a failed read.

The command lives in the harness CLI (`harness/cli/index.ts` is the current entry). It does not live under `harness/core/`, which is a contract path.

Snapshot shape:

```json
{
  "rows": [
    {
      "ids": ["G-12"],
      "issue": 120,
      "state": "closed",
      "status": "done",
      "kind": "task",
      "found": false,
      "undecided": false,
      "areas": [],
      "owners": ["implementer-agent"],
      "milestone": null,
      "blockedBy": [],
      "gate": false
    }
  ],
  "protectedNames": ["hapsu-p2-wejnc9", "hapsu-p6-q1upzm", "hapsu-seg-rx-f62435"]
}
```

`issue` is the GitHub issue number. `blockedBy` is those numbers, after pass 2. `gate: true` is the mirror flag; the gate file remains the authority for G2.

A scheduled workflow named `Issue Snapshot Drift` runs the check command on `main`, with `issues: read` and `contents: read`, and not `pull_request_target`. A mismatch or an API error (including HTTP 403 and 429) exits 1. It does not report "in sync" on a failed read.

That workflow is how the failure alerts. `.github/workflows/ops-alert.yml` listens with `workflow_run` for completed runs of the named workflows, including every scheduled workflow. `packages/checks/test/workflows.test.ts` fails if a scheduled workflow's `name` is missing from that list, so the drift pull request adds `Issue Snapshot Drift` there. On a failed, timed-out, or start-failed run on `main`, `packages/checks/src/ops-alert.ts` opens or updates one open issue labelled `ci-failure` whose body contains the marker `<!-- ops-alert:Issue Snapshot Drift -->`, and closes that issue on the next success. The alert is that issue. There is no separate chat channel. Ops Alert does not watch its own workflow.

A live read inside `pnpm test` would make the suite depend on the rate limit and on whoever last edited an issue. The snapshot keeps the suite offline. The drift job is the scheduled compare. §4.1 is the compare that runs in the `check` job when the snapshot changed.

### 4.1 Snapshot edits

A pull request can set a row's `status` to `done` in the snapshot, and G-03 then expires a `task_done` waiver, with no change to the issue. Decided inside the 2026-12-09 snapshot decision: stop that with a compare step in CI, not with a bot-author rule.

The step is in the existing `check` job of `.github/workflows/ci.yml` (the job at line 21). It has no `continue-on-error`. On a pull request it runs when the snapshot path is in that pull request's file list, including `previous_filename` when the file was renamed. It skips only when the snapshot is not in that list. A skip means the snapshot did not change. It does not mean the compare succeeded. On a `push` to `main` the same step runs when the snapshot changed versus the previous commit, and skips only when it did not. It fetches the live issues for the changed row ids, compares `state`, `status`, `found`, and `undecided` to the snapshot, and exits 1 when they differ. An API error, including HTTP 403 and 429, exits 1. It does not treat the error as a match and does not skip because the API failed. Rows the diff did not change are not fetched.

A failure fails the `check` job. A pull-request failure is the check on that pull request. A failed compare on a push to `main` is a failed `CI` run, and Ops Alert opens the `ci-failure` issue for that run. The scheduled workflow in §4 still diffs the whole snapshot.

The compare is a pure function. Its unit tests feed fixture JSON and do not call the network. `pnpm test` does not run the step. The step is the only caller of the issues API for this check.

This does not edit `packages/checks/src/merge-gate.ts` and does not add a file to `GATE_CONTRACT_FILES`. It is not a gate contract change. Putting the same check inside the merge gate, or rejecting a snapshot diff unless a bot authored it, would edit that file and would be a gate contract change. A bot-author rule would also block a pull request that finishes the work and updates the snapshot in the same diff. The pull-request compare allows that diff when the issue already matches, and fails it when the snapshot is ahead of the issue. The scheduled drift check still catches a snapshot that is edited on `main` and then diverges.

## 5. Migration

The script is idempotent on the marker. It lists every issue, including closed ones.

- No issue has the marker: create.
- One issue has it: update the title, the labels in §2.1, the milestone, and the body sections the script owns (`## Task`, `## Remaining`, `## Scope`, `## Gate`, `## Decision`, `## Date`, `## Approver role`, `## Stance`, `## Approval`, and the `Blocked by` lines). Comments outside those sections stay.
- Two issues have it: stop, non-zero, and print both numbers. Do not create a third.

Dry-run writes nothing. Output is TSV. Source rows use `action`. Untagged items use `disposition`, one line for every row in §2.7. Dependencies use `edge`. The block below is an excerpt of the three shapes, not the full dry-run.

```text
action	row	issue	status	kind	milestone	title
create	G-12		done	task		G-12: Known-defect pins
update	H17	120	planned	task		H17: Request-aware stub
same	P6	88	open	task	M2	P6: PoC 5
error	I11	4,9	open	task		duplicate marker
disposition	line	target	note
issue	91	20	group actors
drop	100		optional send and release dry-run
fold	90	I11	mp_lib classification
edge	G2	P6
edge	I11	H17
edge	I11	20
edge	H12	H16
```

`disposition` is `issue`, `fold`, or `drop`. An `issue` line names the id from §2.7. A `fold` line names the target id. A `drop` line has an empty target. The dry-run is incomplete if any §2.7 line is missing. Pass 1 creates only the `issue` dispositions.

Pass 1 creates and updates with `Blocked by row:<id>`. Pass 2 rewrites those lines to `Blocked by #<number>` and writes the snapshot. Pass 2 does not run while any edge row is unaccepted. Re-running pass 2 changes nothing once the numbers match.

The script's ledger of created issue numbers stays in the harness state directory, mode `0600`, and is not committed. Rollback closes each issue in that ledger, adds `status:rolled-back`, and comments the marker. It does not delete issues. The work plan file is still in git at that point, so the repo rolls back by reverting the delete pull request, which has not merged yet. A later migrate finds the marker on the closed issue, updates it in place, and sets state from the row.

Order of the implementation pull requests:

1. Readers switch to the snapshot and the gate file. Tests updated. The work plan is still present, and a temporary check asserts the snapshot matches it, so the two cannot diverge before migration.
2. Dry-run reviewed, then the script creates the issues and the snapshot is committed.
3. Living docs, refusal strings, and the two waivers (§1.3) updated. `docs/work-plan.md` deleted. The temporary parity check goes with it. The m3 test reads only the runbook. The doc-paths test is extended in this same pull request (§5.1).

### 5.1 Delete the file

| | Generated index kept in git | File deleted |
|---|---|---|
| What people open | A second copy of the snapshot, which agents will edit | Issues and milestones |
| What tests read | Easy to keep parsing the index by accident | The snapshot |
| Waivers | The banned-term and doc-path waivers stay pointed at a generated file | Those entries are removed with the file |
| Drift | Two snapshots (index and JSON) | One snapshot, one drift job |

Decided 2026-12-09. Delete the file. Do not commit a generated index. The protected names and the v0 source list are the two extracts that stay committed, and neither is a work-plan index.

The same pull request makes `packages/checks/test/doc-paths.test.ts` fail when a living markdown file still names `docs/work-plan.md`. The existing backtick check already fails a living backtick of a missing path, and it misses a markdown link and a path written without backticks. The new assertion scans the same files `markdownFiles` walks, still skipping `isHistoricalFile` (`poc/`, `docs/checkpoints/`, `docs/completed-work.md`) and fenced lines, and fails on the path string, a markdown link whose target ends in `work-plan.md`, and a backtick of the path. `docs/reviews/` is not in `isHistoricalFile`. The assertion skips that directory so a recorded review can keep its citation; every other living doc, including this design, must drop the path. The waiver whose `file` is `docs/work-plan.md` is removed in that pull request, because the file is gone.

## 6. Templates

Sketches only. These files are not added here. Labels use the role names from §2.1. The heading `Work-plan rows` in the pull request template is unchanged.

```yaml
# .github/ISSUE_TEMPLATE/config.yml
blank_issues_enabled: true
contact_links: []
```

```yaml
# .github/ISSUE_TEMPLATE/task.yml
name: Task
description: A work-plan task row.
body:
  - type: textarea
    attributes:
      label: Task
      description: What is left. Include the marker <!-- hapsu-row: ID -->.
    validations:
      required: true
  - type: textarea
    attributes:
      label: Remaining
  - type: textarea
    attributes:
      label: Blocked by
      description: One "Blocked by #N" line per blocker.
```

```yaml
# .github/ISSUE_TEMPLATE/decision.yml
name: Decision
description: A numbered decision.
body:
  - type: textarea
    attributes:
      label: Decision
      description: Marker <!-- hapsu-row: N -->, then the decision text.
    validations:
      required: true
  - type: input
    attributes:
      label: Date
      placeholder: YYYY-MM-DD
  - type: dropdown
    attributes:
      label: Approver role
      options:
        - maintainer
        - pm-agent
        - implementer-agent
        - reviewer-agent
  - type: dropdown
    attributes:
      label: Stance
      options:
        - undecided
        - decided
```

```yaml
# .github/ISSUE_TEMPLATE/defect.yml
name: Defect
description: A Found row.
body:
  - type: textarea
    attributes:
      label: Finding
      description: Marker, the Found date, and whether the row is Undecided.
    validations:
      required: true
```

Label names to create with the migration, and not before: the `status:*` set, the three `kind:*` labels, `found`, the `area:*` set, the four `owner:*` labels, and `gate`. No label name contains an account or a personal name.

## 7. Decisions

Recorded 2026-12-09.

1. **Approved.** The gate file is the G2 authority and the issue is a mirror (§3.4). If the file cannot be read, G2 counts as done.
2. **Approved.** Delete `docs/work-plan.md`. Do not commit a generated index. The same pull request makes the doc-paths test catch a dangling reference (§5.1).
3. **Approved.** A committed snapshot, plus a scheduled drift check that fails on an API error. Drift failures alert through the `ci-failure` issue Ops Alert opens (§4). A pull request that edits the snapshot, and a push to `main` that edits it, is checked against live issues in the `check` job and fails closed on an API error (§4.1).
4. **Approved.** D5 dependencies as recommended: P6 and G2 block D5; G2 blocks M3; D5 and M3 do not block each other.
5. **Approved.** Untagged items get an id only when they are actionable. The others are folded or dropped. The dry-run lists every untagged item with its disposition (§2.7, §5).
6. **Approved.** A multi-id cell stays one issue.
7. **Approved.** Lead maps to `owner:implementer-agent`. G2 and M3 approval map to `owner:maintainer`.
8. **Approved.** The pull request heading stays `Work-plan rows`. `packages/checks/src/pr-template.ts` stays out of the implementation diff.
9. **Rejected.** The earlier recommendation left the gate file off the maintainer-approval list. It goes on that list always, including before G2 is done, because flipping G2 is the schema freeze (§3.3).

Still open, not decided: whether the gate file is also a contract path (`GATE_CONTRACT_FILES` and `.github/CODEOWNERS`). The review of `08588ff` recommended putting it on that list as well as on the maintainer-approval list. Maintainer-approval is decided. Contract-path membership is not.

## 8. Contract files the implementation will touch

This design pull request touches none of these.

Gate contract files (`GATE_CONTRACT_FILES` in `packages/checks/src/merge-gate.ts`, also `.github/CODEOWNERS`). A pull request that edits one needs `contract-approved`:

| File | Why the implementation touches it |
|---|---|
| `packages/checks/src/spec-trace.ts` | Snapshot loader and the gate-file constant. `readTaskRow` stays here. |
| `packages/checks/src/merge-gate.ts` | Base fetch uses the gate file. The maintainer-approval list gains the gate file. No new import. |
| `.github/workflows/merge-gate.yml` | The comment that names `docs/work-plan.md`. Permissions stay read-only. |
| `.github/CODEOWNERS` | Only if the open question in §7 is decided by adding the gate file as its own contract path, or if a new module is imported by the gate. |
| `packages/checks/src/pr-template.ts` | Not touched. Decision 8 keeps the heading. |

Maintainer-approval paths (the list at `packages/checks/src/merge-gate.ts` 120–125). Touching one needs the maintainer-approval label the gate already requires. The implementation adds the gate file to this list. The schema tree is on the list only once G2 is done; the gate file and the three release paths are always on it:

| Path | When it is required |
|---|---|
| `packages/schema/` | After G2 is done on the base. Also a contract path. |
| `.github/workflows/release.yml` | Always. |
| `packages/cli/package.json` | Always. |
| `packages/cli/build.mjs` | Always. |
| gate file (§3.3) | Always, once the implementation pull request adds it. That pull request edits `packages/checks/src/merge-gate.ts`, so it also needs `contract-approved`. |

Not contract paths, and the implementation does edit them: `packages/checks/src/known-defects.ts`, `packages/checks/src/safety.ts`, `packages/checks/test/m3-sources.test.ts`, the waiver tests in §1.3, `packages/cli/src/cf/naming.ts`, `packages/cli/src/cf/instance-guard.ts`, `packages/cli/src/commands/cf.ts`, `poc/lib/provision/provision.py`, and `AGENTS.md`. The migration command goes in the harness CLI, not in `harness/core/`.
