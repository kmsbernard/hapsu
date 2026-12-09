# Work tracking with GitHub issues

[GitHub issues](https://github.com/kmsbernard/hapsu/issues) are the task and decision tracker. The brief and specifications remain the product requirements. [Completed work](./completed-work.md) records historical measurements. [Account resources](./account-resources.md) describes protected resources. The v0 source checklist has one copy in the [release runbook](./release-runbook.md#5-production-release-procedure-m3).

## Task identity and completion

Each tracked issue has whole-line `<!-- hapsu-row: ID -->` markers outside fenced examples. Keep these stable. Multi-ID issues carry one marker per ID. Decision IDs are distinct from GitHub issue numbers: decision 8 is issue #53, decision 13 is issue #54.

Each issue has one `kind:task`, `kind:decision`, or `kind:defect` label. Status labels are `status:pending`, `status:in-progress`, `status:blocked`, `status:planned`, `status:undecided`, `status:done`, and `status:dropped`. An open issue without a status label is also open work. Close completed work with `status:done`; close dropped work with `status:dropped`. Other statuses stay open. Only closed + done expires a `task_done` test waiver. Contradictory states fail validation.

Use one `Blocked by #N` line for each prerequisite, with an actual issue number. A closed prerequisite may remain in the graph as evidence of ordering. Unknown blockers, cycles, duplicate markers and unresolved migration references fail validation. `found` retains known-defect coverage; `status:undecided` retains the decision pin until a resolution and corresponding tests land.

## Update protocol

1. Update the issue's remaining work, evidence, status and blockers. Distinguish implemented code from a live verification still needed. Do not close a broader task just because one PR merged.
2. Run `pnpm harness issues snapshot`. It reads GitHub and writes `fixtures/issues/snapshot.json`; it does not edit issues. It uses `GITHUB_TOKEN` / `GH_TOKEN`, or the existing local `gh` login. Tokens never belong in the repository.
3. Commit the snapshot with the change. `pnpm test` consumes it offline for waiver expiry, known-defect pins and protected-name consistency. Do not edit task status in the snapshot by hand.
4. Run `pnpm harness issues snapshot --check` to compare the whole snapshot. API failures and rate limits fail the command. The CI `check` job checks changed rows against live issues; unchanged rows remain offline. The scheduled `Issue Snapshot Drift` workflow checks the whole snapshot and alerts through Ops Alert.

If an issue changes after a branch's snapshot, refresh the snapshot and rerun affected checks. A mismatch is a failed check, never a successful or skipped comparison. Missing API credentials also fail.

The snapshot is test input, not a second editable work plan. `protectedNames` is committed account policy rather than GitHub issue data and is retained by refresh; runtime guards and the account-resource document must agree with it.

## Recorded gate decisions

[Gate G2](https://github.com/kmsbernard/hapsu/issues/52) mirrors `docs/gates.json`, the committed record of the production schema-freeze decision. It currently records open. Changing an issue label alone does not change that decision. Missing or invalid gate data fails validation; it is never inferred to be open.

G2 still needs human approval before production streams are frozen. Record the approval in the issue or PR, change the gate file and issue together, then refresh the snapshot. The mirror and gate file must agree in offline checks and live drift checks. [M3](https://github.com/kmsbernard/hapsu/issues/107) still requires publication approval and N1 completion.

PRs follow the [independent-review workflow](./reviews/README.md). The automated merge gate and SHA-bound approval labels are retired. CI and independent review remain required before merging; substantive gate, release and cost approvals remain recorded decisions.

## Migration record

The pre-migration main SHA was `b4b21ff5d5f2258644f9eb349224184c4dea5465`. All 62 planned issues, 65 row markers and 31 initial dependency directives matched GitHub before cutover. See the [migration verification record](./reviews/issue-migration.md) for corrections and preserved material. Historical migration tests use a frozen text fixture; it is not read by task loaders or CI status checks. The legacy `issues migrate` command requires an explicit historical input and is not the routine update command.
