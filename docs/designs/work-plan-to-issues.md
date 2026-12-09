# Design: GitHub issue tracking

Implemented by the [issue tracking workflow](../issue-tracking.md). Tasks and decisions live in GitHub issues. Offline tests read a committed issue snapshot. Schema-freeze approval stays in a committed gate file, read at the PR base SHA. Protected account resources stay documented separately and are checked against runtime guards.

The [migration record](../reviews/issue-migration.md) records fidelity, corrections and deviations from the original design. The original full design is in Git history at `b4b21ff5d5f2258644f9eb349224184c4dea5465`; the [historical dry run](../reviews/work-plan-migration-dry-run.md) is retained for audit.

## Decisions made during cutover

- Add `docs/gates.json` to both the contract and unconditional maintainer-approval paths. Add its parser to the gate contract and CODEOWNERS. The gate state stays open; the migration grants no production approval.
- CI compares every field of a changed issue row, including identity and dependencies. The original minimum was state, status, found and undecided. Unchanged rows need no API read in ordinary CI. Gate-only edits also check the mirror. Scheduled drift compares all tracked issues.
- Preserve the old source solely as a frozen parser test fixture. Operational loaders never read that fixture; no generated work-plan index replaces the deleted document.
- Correct the release dependency to include N1: the source explicitly required N1 before publication. Parser grammar is not a reason to discard this condition.
- Historical review citations can refer to the retired source. Living documents cannot link to it or name its retired path.
